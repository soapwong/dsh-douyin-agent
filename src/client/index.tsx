import React, { useEffect, useRef, useState } from 'react';
import type {
  DiagnosticsReport,
  DouyinPageState,
  DouyinSettings,
  DraftItem,
  DraftKind,
  DraftStatus,
  FeatureSwitches,
  PersonaSnapshot,
  StructuredNoteRecord,
  WatchMode,
  WatchRunSummary,
} from '../types.js';

declare function require(id: string): any;

interface UiPrimitives {
  Button?: React.ComponentType<any>;
  Input?: React.ComponentType<any>;
}

const primitives: UiPrimitives = (() => {
  try {
    return require('@deepseek-ai/dsh-client-ui-primitives') as UiPrimitives;
  } catch {
    return {};
  }
})();

const PREFIX = '/api/douyin-agent';
const RPC_CHANNEL = '/douyin-agent-settings';
const CSRF_HEADER = 'x-douyin-csrf-token';

interface StatePayload {
  token?: string;
  today: string;
  settings: DouyinSettings;
  browser: DouyinPageState;
  modelCatalog: {
    available: boolean;
    configured: boolean;
    provider: string;
    model: string;
    supportsImages: boolean | null;
    providers: Array<{ id: string; name: string }>;
    models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }>;
    catalogErrors?: Array<{ provider: string; message: string }>;
  };
  persona: PersonaSnapshot;
  watch: {
    running: boolean;
    schedulerActive: boolean;
    currentRun: WatchRunSummary | null;
    lastRun: WatchRunSummary | null;
    blockedReason: string;
    nextCheckAt: string | null;
  };
  scheduleWindow: { allowed: boolean; reason: string; date: string };
  quota: { ok: boolean; reason: string };
  usage: {
    today: {
      date: string;
      watchedVideos: number;
      watchedSeconds: number;
      modelRequests: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      unknownTokenRequests: number;
      byModel: Record<string, { requests: number; inputTokens: number; outputTokens: number; totalTokens: number }>;
    };
    inFlight: number;
  };
  notes: StructuredNoteRecord[];
  drafts: DraftItem[];
  reports: { today: string; availableDates: string[] };
}

interface TransportRpc {
  call?: (channel: string, method: string, payload: Record<string, unknown>, signal?: AbortSignal) => Promise<any>;
}

function createApiClient(rpc?: TransportRpc) {
  let csrfToken = '';

  async function request<T = any>(route: string, body?: Record<string, unknown>): Promise<T> {
    const carrier = (globalThis as any).__DSH_TRANSPORT__;
    const loc = globalThis.location;
    const isLocalHttp =
      loc && ['http:', 'https:'].includes(loc.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(loc.hostname);
    const isDesktopApp = loc && ['dsh-app:', 'dsh:'].includes(loc.protocol) && loc.hostname === 'app';
    const fetcher: typeof fetch | null =
      typeof carrier?.fetch === 'function'
        ? carrier.fetch.bind(carrier)
        : (isLocalHttp || isDesktopApp) && typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;

    const effectiveRpc: TransportRpc | undefined = rpc ?? carrier?.rpc;
    const isWrite = body !== undefined;
    if (isWrite && !csrfToken) {
      throw new Error('请先点击「刷新状态」获取当前会话令牌。');
    }

    const signal = AbortSignal.timeout(route === '/watch/start' ? 180_000 : 30_000);
    let status = 200;
    let payload: any;

    if (!fetcher && typeof effectiveRpc?.call === 'function') {
      const reply = await effectiveRpc.call(
        RPC_CHANNEL,
        'request',
        { path: route, ...(isWrite ? { input: body, token: csrfToken } : {}) },
        signal,
      );
      if (!reply?.ok || !reply.value) throw new Error(reply?.error?.message || 'DSH 设置 RPC 通信失败。');
      status = reply.value.status;
      payload = reply.value.body;
    } else if (fetcher) {
      const res = await fetcher(PREFIX + route, {
        method: isWrite ? 'POST' : 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
        headers: {
          'content-type': 'application/json',
          ...(isWrite ? { [CSRF_HEADER]: csrfToken } : {}),
        },
        ...(isWrite ? { body: JSON.stringify(body) } : {}),
      });
      status = res.status;
      payload = await res.json().catch(() => {
        throw new Error(`设置接口未返回 JSON（HTTP ${res.status}），请确认 dsh-douyin-agent 后端已启用。`);
      });
    } else {
      throw new Error('当前 DSH 页面没有可用的设置通信通道，请完全退出后重启 DSH。');
    }

    if (status < 200 || status >= 300) {
      throw new Error(payload?.error || `操作失败（HTTP ${status}）。`);
    }
    if (route === '/state' && typeof payload?.token === 'string') {
      csrfToken = payload.token;
    }
    return payload as T;
  }

  return { request };
}

function splitLines(text: string): string[] {
  return text
    .split(/[\n,;，；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

const styles = {
  container: { display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 940, paddingBottom: 36 } as React.CSSProperties,
  row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } as React.CSSProperties,
  col: { display: 'flex', flexDirection: 'column', gap: 8 } as React.CSSProperties,
  card: {
    border: '1px solid var(--dsw-alias-border-l2, #d8dce3)',
    borderRadius: 10,
    padding: 14,
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    background: 'var(--dsw-alias-bg-base, transparent)',
  } as React.CSSProperties,
  muted: { color: 'var(--dsw-alias-label-tertiary, #6b7280)', fontSize: 12.5, margin: 0 } as React.CSSProperties,
  input: {
    font: 'inherit',
    color: 'var(--dsw-alias-label-primary, inherit)',
    background: 'var(--dsw-alias-bg-base, transparent)',
    border: '1px solid var(--dsw-alias-border-l2, #d8dce3)',
    borderRadius: 8,
    padding: '8px 10px',
    width: '100%',
    boxSizing: 'border-box',
  } as React.CSSProperties,
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    border: '1px solid var(--dsw-alias-border-l2, #d8dce3)',
    borderRadius: 999,
    padding: '4px 10px',
    fontSize: 12.5,
  } as React.CSSProperties,
  pre: {
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    background: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,0.08))',
    padding: 12,
    borderRadius: 8,
    fontSize: 12.5,
    maxHeight: 420,
    overflow: 'auto',
    margin: 0,
  } as React.CSSProperties,
};

type TabKey = 'overview' | 'watch' | 'persona' | 'drafts' | 'notes' | 'reports' | 'model' | 'diagnostics';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '总览与开关' },
  { key: 'watch', label: '观看与时段' },
  { key: 'persona', label: '人格与兴趣' },
  { key: 'drafts', label: '草稿工坊' },
  { key: 'notes', label: '结构化笔记' },
  { key: 'reports', label: '观看日报' },
  { key: 'model', label: '模型与风格' },
  { key: 'diagnostics', label: '自检与用量' },
];

const SWITCH_ITEMS: Array<{
  key: keyof FeatureSwitches;
  label: string;
  desc: string;
  group: 'core' | 'draft';
}> = [
  { key: 'browserControl', label: '专用浏览器控制', desc: '通过独立持久化 Edge/Chrome 浏览抖音电脑版，隔离日常浏览器数据。', group: 'core' },
  { key: 'autoWatch', label: '允许自主刷抖音', desc: '在允许时段与每日额度内自主挑片、采样画面、停留或换片。', group: 'core' },
  { key: 'silentWatch', label: '静默观看模式', desc: '强制网页视频保持静音，减少打扰（仍为有窗口浏览器，非无头模式）。', group: 'core' },
  { key: 'interestMemory', label: '证据型兴趣记忆', desc: '依据真实播放进度、停留与跳过行为动态更新兴趣画像，看到主题不等于喜欢。', group: 'core' },
  { key: 'structuredNotes', label: '结构化 Markdown 笔记', desc: '将高价值视频按统一模板沉淀到本地知识库目录。', group: 'core' },
  { key: 'dailyReport', label: '每日观看日报', desc: '按北京时间汇总真实观看记录与高频标签，不额外消耗模型额度。', group: 'core' },
  { key: 'draftStudio', label: '草稿工坊总开关', desc: '生成公开评论、评论回复或分享推荐文案草稿，全部保留在草稿箱待人工核对。', group: 'draft' },
  { key: 'draftComment', label: '生成公开评论草稿', desc: '基于真实视频画面和标题生成克制、有信息增量的评论候选。', group: 'draft' },
  { key: 'draftReply', label: '生成评论回复草稿', desc: '针对指定评论内容生成回复候选。', group: 'draft' },
  { key: 'draftShare', label: '生成分享文案草稿', desc: '提炼视频亮点并附规范链接，供复制到好友或群聊分享。', group: 'draft' },
  { key: 'assistFillComment', label: '人工确认辅助填入评论框（不发送）', desc: '仅在你点击「填入评论框」时将选定草稿写入输入框，绝不自动点击发布。', group: 'draft' },
];

function ActionButton({
  label,
  onClick,
  disabled,
  primary,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  const HostButton = primitives.Button;
  if (HostButton) {
    return (
      <HostButton
        type="button"
        size="sm"
        variant={primary ? 'primary' : 'outline'}
        disabled={disabled}
        onClick={onClick}
      >
        {label}
      </HostButton>
    );
  }
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{
        padding: '6px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, #cbd5e1)',
        background: primary ? '#111827' : 'transparent',
        color: primary ? '#fff' : 'inherit',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
      }}
    >
      {label}
    </button>
  );
}

export function DouyinSettingsPage(props: { rpc?: TransportRpc }) {
  const { rpc } = props;
  const [api] = useState(() => createApiClient(rpc));
  const [state, setState] = useState<StatePayload | null>(null);
  const [tab, setTab] = useState<TabKey>('overview');
  const [busyKey, setBusyKey] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const [watchForm, setWatchForm] = useState({
    mode: 'recommend' as WatchMode,
    topicsText: '',
    excludeText: '',
    skipLive: true,
    readComments: true,
    maxCommentsPerVideo: '15',
    autoArchiveNotes: true,
    autoGenerateDrafts: false,
    windowsText: '09:00-23:00',
    weekendAllDay: false,
    intervalMinutes: '60',
    videosPerRun: '',
    dailyMaxMinutes: '10',
    dailyMaxRequests: '30',
    dailyMaxVideos: '30',
  });

  const [roleCardDraft, setRoleCardDraft] = useState('');
  const [styleForm, setStyleForm] = useState({
    provider: '',
    model: '',
    tone: '',
    personaNote: '',
    avoidPhrasesText: '',
    candidatesPerRequest: '2',
    defaultShareAudience: '',
    browserExecutablePath: '',
  });

  const [draftFilter, setDraftFilter] = useState({ kind: 'all', status: 'all' });
  const [draftPrompt, setDraftPrompt] = useState({ instruction: '', audience: '', replyTarget: '' });
  const [editingDraftText, setEditingDraftText] = useState<Record<string, string>>({});
  const [noteQuery, setNoteQuery] = useState('');
  const [selectedNote, setSelectedNote] = useState<{ title: string; filePath: string; markdown: string } | null>(null);
  const [reportDate, setReportDate] = useState('');
  const [reportMd, setReportMd] = useState('');
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);

  const hydratedRef = useRef(false);
  const aliveRef = useRef(true);

  async function refresh(syncForms = false) {
    try {
      const next = await api.request<StatePayload>('/state');
      if (!aliveRef.current) return;
      setState(next);
      setError('');
      if (!reportDate && next.today) setReportDate(next.today);

      if (!hydratedRef.current || syncForms) {
        hydratedRef.current = true;
        const s = next.settings;
        setWatchForm({
          mode: s.watchScope.mode,
          topicsText: s.watchScope.topics.join('\n'),
          excludeText: s.watchScope.excludeKeywords.join('\n'),
          skipLive: s.watchScope.skipLive,
          readComments: s.watchScope.readComments,
          maxCommentsPerVideo: String(s.watchScope.maxCommentsPerVideo),
          autoArchiveNotes: s.watchScope.autoArchiveNotes,
          autoGenerateDrafts: s.watchScope.autoGenerateDrafts,
          windowsText: s.schedule.windows.join('\n'),
          weekendAllDay: s.schedule.weekendAllDay,
          intervalMinutes: String(s.schedule.intervalMinutes),
          videosPerRun: s.schedule.videosPerRun === null ? '' : String(s.schedule.videosPerRun),
          dailyMaxMinutes: s.schedule.dailyMaxMinutes === null ? '' : String(s.schedule.dailyMaxMinutes),
          dailyMaxRequests: s.schedule.dailyMaxRequests === null ? '' : String(s.schedule.dailyMaxRequests),
          dailyMaxVideos: s.schedule.dailyMaxVideos === null ? '' : String(s.schedule.dailyMaxVideos),
        });
        setRoleCardDraft(next.persona.roleCardMarkdown);
        setStyleForm({
          provider: s.model.provider,
          model: s.model.model,
          tone: s.draftStyle.tone,
          personaNote: s.draftStyle.personaNote,
          avoidPhrasesText: s.draftStyle.avoidPhrases.join('\n'),
          candidatesPerRequest: String(s.draftStyle.candidatesPerRequest),
          defaultShareAudience: s.draftStyle.defaultShareAudience,
          browserExecutablePath: s.browser.executablePath,
        });
      }
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    aliveRef.current = true;
    void refresh(true);
    const timer = setInterval(() => {
      void refresh(false);
    }, 4000);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
    };
  }, [api]);

  async function runAction(key: string, label: string, fn: () => Promise<any>, syncForms = false) {
    if (busyKey) return;
    setBusyKey(key);
    setNotice('');
    setError('');
    try {
      const res = await fn();
      if (aliveRef.current) setNotice(`${label}已完成。`);
      await refresh(syncForms);
      return res;
    } catch (err) {
      if (aliveRef.current) setError(`${label}失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (aliveRef.current) setBusyKey('');
    }
  }

  const switches = state?.settings.switches;
  const activeWorkTitle = state?.browser.video?.title || state?.browser.imagePost?.title || '';
  const activeWorkAuthor = state?.browser.video?.author || state?.browser.imagePost?.author || '';
  const activeWorkUrl = state?.browser.video?.url || state?.browser.imagePost?.url || '';

  const filteredDrafts = (state?.drafts ?? []).filter((d) => {
    if (draftFilter.kind !== 'all' && d.kind !== draftFilter.kind) return false;
    if (draftFilter.status !== 'all' && d.status !== draftFilter.status) return false;
    return true;
  });

  const filteredNotes = (state?.notes ?? []).filter((n) => {
    const q = noteQuery.trim().toLowerCase();
    if (!q) return true;
    return [n.title, n.author, n.summary, ...n.tags].join(' ').toLowerCase().includes(q);
  });

  return (
    <div style={styles.container}>
      <div style={styles.col}>
        <h2 style={{ margin: 0 }}>DSH 抖音助手（dsh-douyin-agent）</h2>
        <p style={styles.muted}>
          在专用持久化 Edge/Chrome 中受控浏览抖音电脑版，多模态采样画面、按真实观看证据维护兴趣、沉淀结构化笔记、生成每日简报与人工确认草稿。
        </p>
      </div>

      {error && (
        <div role="alert" style={{ ...styles.card, borderColor: '#dc2626', color: '#dc2626' }}>
          {error}
        </div>
      )}
      {notice && (
        <div role="status" style={{ ...styles.card, borderColor: '#16a34a' }}>
          {notice}
        </div>
      )}

      <div style={styles.row}>
        <span style={styles.badge}>{state?.browser.browserOpen ? '● 抖音窗口在线' : '○ 抖音窗口待机'}</span>
        <span style={styles.badge}>
          {state?.watch.running
            ? '◉ 自主观看中'
            : state?.watch.blockedReason
              ? '▲ 需处理登录/验证'
              : switches?.autoWatch
                ? '● 自主观看已开启'
                : '○ 自主观看已关闭'}
        </span>
        <span style={styles.badge}>
          今日观看 {Math.floor((state?.usage.today.watchedSeconds ?? 0) / 60)} 分 {(state?.usage.today.watchedSeconds ?? 0) % 60} 秒 · {state?.usage.today.watchedVideos ?? 0} 条 · 模型 {state?.usage.today.modelRequests ?? 0} 次
        </span>
        <span style={styles.badge}>
          {state?.modelCatalog.configured
            ? `模型：${state.modelCatalog.model}${state.modelCatalog.supportsImages ? '（支持识图）' : ''}`
            : '模型未选择'}
        </span>
      </div>
      {!state?.watch.running && state?.watch.lastRun?.stopReason && (
        <p style={styles.muted}>上次观看结束原因：{state.watch.lastRun.stopReason}</p>
      )}

      <div style={styles.row}>
        <ActionButton label="刷新状态" onClick={() => void refresh(false)} disabled={Boolean(busyKey)} />
        <ActionButton
          label="打开抖音窗口"
          primary
          disabled={!state || Boolean(busyKey) || !switches?.browserControl}
          onClick={() => void runAction('openBrowser', '打开抖音窗口', () => api.request('/browser/open', {}))}
        />
        <ActionButton
          label={state?.watch.running ? '观看进行中…' : '开始自主观看'}
          disabled={!state || Boolean(busyKey) || state.watch.running || !switches?.autoWatch}
          onClick={() =>
            void runAction('watchStart', '执行自主刷抖音', () => api.request('/watch/start', { ignoreWindow: true }))
          }
        />
        {state?.watch.running && (
          <ActionButton
            label="停止观看"
            onClick={() => void runAction('watchStop', '停止观看', () => api.request('/watch/stop', {}))}
          />
        )}
        {state?.watch.blockedReason && (
          <ActionButton
            label="已完成登录/验证，解除暂停"
            onClick={() => void runAction('clearBlock', '解除暂停', () => api.request('/watch/clear-block', {}))}
          />
        )}
      </div>

      <div role="tablist" aria-label="抖音助手设置栏目" style={styles.row}>
        {TABS.map((t) => (
          <ActionButton key={t.key} label={t.label} primary={tab === t.key} onClick={() => setTab(t.key)} />
        ))}
      </div>

      {tab === 'overview' && switches && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>核心观看与记忆开关</h3>
            {SWITCH_ITEMS.filter((i) => i.group === 'core').map((item) => (
              <label key={item.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={switches[item.key]}
                  disabled={Boolean(busyKey)}
                  onChange={(e) =>
                    void runAction(`sw:${item.key}`, '更新功能开关', () =>
                      api.request('/settings/update', { switches: { [item.key]: e.target.checked } }),
                    )
                  }
                />
                <span>
                  <strong>{item.label}</strong>
                  <div style={styles.muted}>{item.desc}</div>
                </span>
              </label>
            ))}
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>草稿工坊与人工确认开关</h3>
            {SWITCH_ITEMS.filter((i) => i.group === 'draft').map((item) => {
              const disabled = Boolean(busyKey) || (item.key !== 'draftStudio' && !switches.draftStudio);
              return (
                <label key={item.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, opacity: disabled ? 0.6 : 1 }}>
                  <input
                    type="checkbox"
                    checked={switches[item.key]}
                    disabled={disabled}
                    onChange={(e) =>
                      void runAction(`sw:${item.key}`, '更新功能开关', () =>
                        api.request('/settings/update', { switches: { [item.key]: e.target.checked } }),
                      )
                    }
                  />
                  <span>
                    <strong>{item.label}</strong>
                    <div style={styles.muted}>{item.desc}</div>
                  </span>
                </label>
              );
            })}
          </section>

          {activeWorkTitle && (
            <section style={styles.card}>
              <h3 style={{ margin: 0 }}>当前抖音作品</h3>
              <div>
                <strong>{activeWorkTitle}</strong>（{activeWorkAuthor || '未知作者'}）
              </div>
              <p style={styles.muted}>{activeWorkUrl}</p>
            </section>
          )}

          {state?.watch.lastRun && (
            <section style={styles.card}>
              <h3 style={{ margin: 0 }}>最近一轮自主观看</h3>
              <p style={styles.muted}>
                状态：{state.watch.lastRun.status} · 浏览 {state.watch.lastRun.watchedCount} 条 · 跳过 {state.watch.lastRun.skippedCount} 条 · 沉淀 {state.watch.lastRun.archivedCount} 篇 · 草稿 {state.watch.lastRun.draftsCreated} 条
              </p>
              <p style={styles.muted}>停止说明：{state.watch.lastRun.stopReason}</p>
            </section>
          )}
        </div>
      )}

      {tab === 'watch' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>观看主题与内容筛选</h3>
            <label style={styles.col}>
              <span>观看方式</span>
              <select
                style={styles.input}
                value={watchForm.mode}
                onChange={(e) => setWatchForm((p) => ({ ...p, mode: e.target.value as WatchMode }))}
              >
                <option value="recommend">推荐流自主挑片</option>
                <option value="topic">围绕指定主题搜索与观看</option>
              </select>
            </label>
            <label style={styles.col}>
              <span>想看的主题关键词（每行一个）</span>
              <textarea
                rows={3}
                style={styles.input}
                placeholder="例如：AI 工具&#10;摄影剪辑&#10;极简桌面"
                value={watchForm.topicsText}
                onChange={(e) => setWatchForm((p) => ({ ...p, topicsText: e.target.value }))}
              />
            </label>
            <label style={styles.col}>
              <span>排除关键词（标题或作者命中则自动跳过）</span>
              <textarea
                rows={2}
                style={styles.input}
                value={watchForm.excludeText}
                onChange={(e) => setWatchForm((p) => ({ ...p, excludeText: e.target.value }))}
              />
            </label>
            <div style={styles.row}>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={watchForm.skipLive}
                  onChange={(e) => setWatchForm((p) => ({ ...p, skipLive: e.target.checked }))}
                />
                自动跳过直播卡片
              </label>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={watchForm.readComments}
                  onChange={(e) => setWatchForm((p) => ({ ...p, readComments: e.target.checked }))}
                />
                观看时读取热门评论
              </label>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={watchForm.autoArchiveNotes}
                  onChange={(e) => setWatchForm((p) => ({ ...p, autoArchiveNotes: e.target.checked }))}
                />
                自动沉淀高价值结构化笔记
              </label>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={watchForm.autoGenerateDrafts}
                  onChange={(e) => setWatchForm((p) => ({ ...p, autoGenerateDrafts: e.target.checked }))}
                />
                自动生成草稿候选
              </label>
            </div>
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>允许观看时段与每日额度（北京时间）</h3>
            <div style={styles.row}>
              <ActionButton
                label="谷时段（DeepSeek）"
                onClick={() =>
                  setWatchForm((p) => ({ ...p, windowsText: '00:00-09:00\n12:00-14:00\n18:00-24:00', weekendAllDay: true }))
                }
              />
              <ActionButton
                label="日间 09:00-23:00"
                onClick={() => setWatchForm((p) => ({ ...p, windowsText: '09:00-23:00', weekendAllDay: false }))}
              />
              <ActionButton
                label="晚间 20:00-22:30"
                onClick={() => setWatchForm((p) => ({ ...p, windowsText: '20:00-22:30', weekendAllDay: false }))}
              />
              <ActionButton
                label="全天 00:00-24:00"
                onClick={() => setWatchForm((p) => ({ ...p, windowsText: '00:00-24:00', weekendAllDay: false }))}
              />
            </div>
            <label style={styles.row}>
              <input
                type="checkbox"
                checked={watchForm.weekendAllDay}
                onChange={(e) => setWatchForm((p) => ({ ...p, weekendAllDay: e.target.checked }))}
              />
              周末全天允许
            </label>
            <label style={styles.col}>
              <span>每日允许时段（每行一条 HH:MM-HH:MM，支持跨午夜）</span>
              <textarea
                rows={3}
                style={styles.input}
                value={watchForm.windowsText}
                onChange={(e) => setWatchForm((p) => ({ ...p, windowsText: e.target.value }))}
              />
            </label>
            <div style={styles.row}>
              <label style={styles.col}>
                <span>调度间隔（分钟）</span>
                <input
                  type="number"
                  min={15}
                  max={720}
                  style={styles.input}
                  value={watchForm.intervalMinutes}
                  onChange={(e) => setWatchForm((p) => ({ ...p, intervalMinutes: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>单轮最多浏览条数（留空持续刷到日上限）</span>
                <input
                  type="number"
                  min={1}
                  max={200}
                  placeholder="不限（按日上限）"
                  style={styles.input}
                  value={watchForm.videosPerRun}
                  onChange={(e) => setWatchForm((p) => ({ ...p, videosPerRun: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>每日观看上限（分钟，留空不限）</span>
                <input
                  type="number"
                  min={1}
                  placeholder="不限"
                  style={styles.input}
                  value={watchForm.dailyMaxMinutes}
                  onChange={(e) => setWatchForm((p) => ({ ...p, dailyMaxMinutes: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>每日模型请求上限（留空不限）</span>
                <input
                  type="number"
                  min={1}
                  placeholder="不限"
                  style={styles.input}
                  value={watchForm.dailyMaxRequests}
                  onChange={(e) => setWatchForm((p) => ({ ...p, dailyMaxRequests: e.target.value }))}
                />
              </label>
              <label style={styles.col}>
                <span>每日视频数上限（留空不限）</span>
                <input
                  type="number"
                  min={1}
                  placeholder="不限"
                  style={styles.input}
                  value={watchForm.dailyMaxVideos}
                  onChange={(e) => setWatchForm((p) => ({ ...p, dailyMaxVideos: e.target.value }))}
                />
              </label>
            </div>
            <div style={styles.row}>
              <ActionButton
                label="保存观看与时段设置"
                primary
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction(
                    'saveWatch',
                    '保存观看与时段设置',
                    () =>
                      api.request('/settings/update', {
                        watchScope: {
                          mode: watchForm.mode,
                          topics: splitLines(watchForm.topicsText),
                          excludeKeywords: splitLines(watchForm.excludeText),
                          skipLive: watchForm.skipLive,
                          readComments: watchForm.readComments,
                          maxCommentsPerVideo: Number(watchForm.maxCommentsPerVideo || 15),
                          autoArchiveNotes: watchForm.autoArchiveNotes,
                          autoGenerateDrafts: watchForm.autoGenerateDrafts,
                        },
                        schedule: {
                          windows: splitLines(watchForm.windowsText),
                          weekendAllDay: watchForm.weekendAllDay,
                          intervalMinutes: Number(watchForm.intervalMinutes || 60),
                          videosPerRun: watchForm.videosPerRun.trim() === '' ? null : Number(watchForm.videosPerRun),
                          dailyMaxMinutes: watchForm.dailyMaxMinutes.trim() === '' ? null : Number(watchForm.dailyMaxMinutes),
                          dailyMaxRequests: watchForm.dailyMaxRequests.trim() === '' ? null : Number(watchForm.dailyMaxRequests),
                          dailyMaxVideos: watchForm.dailyMaxVideos.trim() === '' ? null : Number(watchForm.dailyMaxVideos),
                        },
                      }),
                    true,
                  )
                }
              />
            </div>
          </section>
        </div>
      )}

      {tab === 'persona' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>观察人格卡（Markdown）</h3>
            <p style={styles.muted}>文件路径：{state?.persona.roleCardPath}</p>
            <textarea
              rows={10}
              style={styles.input}
              value={roleCardDraft}
              onChange={(e) => setRoleCardDraft(e.target.value)}
            />
            <div style={styles.row}>
              <ActionButton
                label="保存人格卡"
                primary
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction('savePersona', '保存人格卡', () =>
                    api.request('/persona/save', { roleCardMarkdown: roleCardDraft }),
                  )
                }
              />
            </div>
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>已验证兴趣画像（共 {state?.persona.interests.length ?? 0} 项）</h3>
            {state?.persona.interests.length ? (
              state.persona.interests.map((item) => (
                <div key={item.topic} style={styles.card}>
                  <div style={styles.row}>
                    <strong>{item.topic}</strong>
                    <span style={styles.badge}>
                      {item.signal === 'like' ? '偏好' : item.signal === 'dislike' ? '不感兴趣' : '中性'}（分值 {item.score} · 证据 {item.evidenceCount} 次）
                    </span>
                  </div>
                  <p style={styles.muted}>{item.lastReflection}</p>
                </div>
              ))
            ) : (
              <p style={styles.muted}>暂无兴趣记录；兴趣仅在真实观看并记录证据后才会动态沉淀。</p>
            )}
          </section>
        </div>
      )}

      {tab === 'drafts' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>为当前抖音作品生成草稿</h3>
            <p style={styles.muted}>
              {activeWorkTitle ? `当前目标：《${activeWorkTitle}》（${activeWorkAuthor || '未知作者'}）` : '尚未识别到打开中的抖音视频，请先打开或观察一条作品。'}
            </p>
            <div style={styles.row}>
              <input
                style={{ ...styles.input, flex: '1 1 220px' }}
                placeholder="可选：补充写作角度要求"
                value={draftPrompt.instruction}
                onChange={(e) => setDraftPrompt((p) => ({ ...p, instruction: e.target.value }))}
              />
              <input
                style={{ ...styles.input, flex: '1 1 180px' }}
                placeholder="可选：分享场景（如 好友/群聊）"
                value={draftPrompt.audience}
                onChange={(e) => setDraftPrompt((p) => ({ ...p, audience: e.target.value }))}
              />
            </div>
            <input
              style={styles.input}
              placeholder="可选（回复草稿）：粘贴要回复的评论正文片段"
              value={draftPrompt.replyTarget}
              onChange={(e) => setDraftPrompt((p) => ({ ...p, replyTarget: e.target.value }))}
            />
            <div style={styles.row}>
              {(
                [
                  ['comment', '生成公开评论草稿', switches?.draftComment],
                  ['reply', '生成评论回复草稿', switches?.draftReply],
                  ['share', '生成分享文案草稿', switches?.draftShare],
                ] as Array<[DraftKind, string, boolean | undefined]>
              ).map(([kind, label, enabled]) => (
                <ActionButton
                  key={kind}
                  label={label}
                  disabled={!activeWorkTitle || !switches?.draftStudio || !enabled || Boolean(busyKey)}
                  onClick={() =>
                    void runAction(`gen:${kind}`, label, () =>
                      api.request('/drafts/generate', {
                        kind,
                        instruction: draftPrompt.instruction,
                        shareAudience: draftPrompt.audience,
                        targetCommentText: draftPrompt.replyTarget,
                      }),
                    )
                  }
                />
              ))}
            </div>
          </section>

          <section style={styles.card}>
            <div style={styles.row}>
              <h3 style={{ margin: 0, flex: 1 }}>草稿箱（{filteredDrafts.length} 条）</h3>
              <select
                style={{ ...styles.input, width: 'auto' }}
                value={draftFilter.kind}
                onChange={(e) => setDraftFilter((p) => ({ ...p, kind: e.target.value }))}
              >
                <option value="all">全部类型</option>
                <option value="comment">评论草稿</option>
                <option value="reply">回复草稿</option>
                <option value="share">分享文案</option>
              </select>
              <select
                style={{ ...styles.input, width: 'auto' }}
                value={draftFilter.status}
                onChange={(e) => setDraftFilter((p) => ({ ...p, status: e.target.value }))}
              >
                <option value="all">全部状态</option>
                <option value="pending">待处理</option>
                <option value="copied">已复制</option>
                <option value="applied">已采用/填入</option>
                <option value="dismissed">已忽略</option>
              </select>
            </div>
            {filteredDrafts.length === 0 ? (
              <p style={styles.muted}>暂无草稿记录。</p>
            ) : (
              filteredDrafts.map((draft) => {
                const textVal = editingDraftText[draft.id] ?? draft.selectedText;
                return (
                  <div key={draft.id} style={styles.card}>
                    <div style={styles.row}>
                      <span style={styles.badge}>{draft.kind}</span>
                      <span style={styles.badge}>{draft.status}</span>
                      <strong>{draft.videoTitle}</strong>
                      <span style={styles.muted}>（{draft.videoAuthor}）</span>
                    </div>
                    {draft.candidates.length > 1 && (
                      <div style={styles.row}>
                        <span style={styles.muted}>候选版本：</span>
                        {draft.candidates.map((cand) => (
                          <ActionButton
                            key={cand.id}
                            label={cand.angle}
                            onClick={() => setEditingDraftText((prev) => ({ ...prev, [draft.id]: cand.text }))}
                          />
                        ))}
                      </div>
                    )}
                    <textarea
                      rows={3}
                      style={styles.input}
                      value={textVal}
                      onChange={(e) => setEditingDraftText((prev) => ({ ...prev, [draft.id]: e.target.value }))}
                    />
                    <div style={styles.row}>
                      <ActionButton
                        label="复制"
                        onClick={() => {
                          void navigator.clipboard?.writeText(textVal);
                          void runAction(`cp:${draft.id}`, '标记已复制', () =>
                            api.request('/drafts/update', { id: draft.id, selectedText: textVal, status: 'copied' as DraftStatus }),
                          );
                        }}
                      />
                      <ActionButton
                        label="保存修改"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction(`upd:${draft.id}`, '保存修改', () =>
                            api.request('/drafts/update', { id: draft.id, selectedText: textVal }),
                          )
                        }
                      />
                      {switches?.assistFillComment && draft.kind !== 'share' && (
                        <ActionButton
                          label="辅助填入评论框（不发送）"
                          primary
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void runAction(`fill:${draft.id}`, '辅助填入评论框', () =>
                              api.request('/drafts/assist-fill', { id: draft.id, text: textVal }),
                            )
                          }
                        />
                      )}
                      <ActionButton
                        label="忽略"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction(`dis:${draft.id}`, '忽略草稿', () =>
                            api.request('/drafts/update', { id: draft.id, status: 'dismissed' as DraftStatus }),
                          )
                        }
                      />
                      <ActionButton
                        label="删除"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void runAction(`del:${draft.id}`, '删除草稿', () => api.request('/drafts/delete', { id: draft.id }))
                        }
                      />
                    </div>
                  </div>
                );
              })
            )}
          </section>
        </div>
      )}

      {tab === 'notes' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>结构化视频笔记（{filteredNotes.length} 篇）</h3>
            <input
              style={styles.input}
              placeholder="按标题、作者、摘要或标签搜索…"
              value={noteQuery}
              onChange={(e) => setNoteQuery(e.target.value)}
            />
            {filteredNotes.length === 0 ? (
              <p style={styles.muted}>暂无沉淀记录。</p>
            ) : (
              filteredNotes.map((n) => (
                <div key={n.id} style={styles.card}>
                  <div style={styles.row}>
                    <strong>{n.title}</strong>
                    <span style={styles.muted}>
                      {n.author} · {n.date}
                    </span>
                  </div>
                  <p style={styles.muted}>{n.summary}</p>
                  <ActionButton
                    label="查看 Markdown 原文"
                    onClick={() =>
                      void runAction(`read:${n.id}`, '读取笔记', async () => {
                        const res = await api.request<{ record: StructuredNoteRecord; markdown: string }>(
                          `/notes/read?id=${encodeURIComponent(n.id)}`,
                        );
                        setSelectedNote({ title: res.record.title, filePath: res.record.filePath, markdown: res.markdown });
                      })
                    }
                  />
                </div>
              ))
            )}
          </section>
          {selectedNote && (
            <section style={styles.card}>
              <div style={styles.row}>
                <h3 style={{ margin: 0, flex: 1 }}>{selectedNote.title}</h3>
                <ActionButton label="关闭预览" onClick={() => setSelectedNote(null)} />
              </div>
              <p style={styles.muted}>{selectedNote.filePath}</p>
              <pre style={styles.pre}>{selectedNote.markdown}</pre>
            </section>
          )}
        </div>
      )}

      {tab === 'reports' && (
        <section style={styles.card}>
          <h3 style={{ margin: 0 }}>抖音观看日报（Markdown）</h3>
          <div style={styles.row}>
            <input
              type="date"
              style={{ ...styles.input, width: 'auto' }}
              value={reportDate}
              onChange={(e) => setReportDate(e.target.value)}
            />
            <ActionButton
              label="生成 / 刷新日报"
              primary
              disabled={!switches?.dailyReport || Boolean(busyKey)}
              onClick={() =>
                void runAction('genRep', '生成观看日报', async () => {
                  const res = await api.request<{ markdown: string }>('/reports/generate', { date: reportDate });
                  setReportMd(res.markdown || '');
                })
              }
            />
            <ActionButton
              label="读取日报"
              disabled={Boolean(busyKey)}
              onClick={() =>
                void runAction('readRep', '读取观看日报', async () => {
                  const res = await api.request<{ exists: boolean; markdown: string }>(
                    `/reports/read?date=${encodeURIComponent(reportDate)}`,
                  );
                  setReportMd(res.exists ? res.markdown : '所选日期暂无日报记录。');
                })
              }
            />
          </div>
          {state?.reports.availableDates.length ? (
            <p style={styles.muted}>已有日报：{state.reports.availableDates.slice(0, 10).join('、')}</p>
          ) : null}
          {reportMd && <pre style={styles.pre}>{reportMd}</pre>}
        </section>
      )}

      {tab === 'model' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <div style={styles.row}>
              <h3 style={{ margin: 0, flex: 1 }}>DSH 主模型路由</h3>
              <ActionButton
                label="刷新模型目录"
                disabled={Boolean(busyKey)}
                onClick={() => void runAction('refreshModels', '刷新模型目录', () => api.request('/models/refresh', {}))}
              />
            </div>
            <p style={styles.muted}>直接复用 DeepSeek Harness 已配置提供商，不单独保存 API Key；建议选择支持图像理解的模型。</p>
            <div style={styles.row}>
              <label style={{ ...styles.col, flex: '1 1 220px' }}>
                <span>模型提供商</span>
                <select
                  style={styles.input}
                  value={styleForm.provider}
                  onChange={(e) => setStyleForm((p) => ({ ...p, provider: e.target.value, model: '' }))}
                >
                  <option value="">请选择 DSH 提供商</option>
                  {(state?.modelCatalog.providers ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ ...styles.col, flex: '1 1 260px' }}>
                <span>模型名称</span>
                <select
                  style={styles.input}
                  value={styleForm.model}
                  onChange={(e) => setStyleForm((p) => ({ ...p, model: e.target.value }))}
                >
                  <option value="">请选择模型</option>
                  {(state?.modelCatalog.models ?? [])
                    .filter((m) => !styleForm.provider || m.provider === styleForm.provider)
                    .map((m) => (
                      <option key={`${m.provider}:${m.id}`} value={m.id}>
                        {m.name} {m.supportsImages ? '（支持识图）' : '（纯文本）'}
                      </option>
                    ))}
                </select>
              </label>
            </div>
            {styleForm.provider &&
              (state?.modelCatalog.models ?? []).filter((m) => m.provider === styleForm.provider).length === 0 && (
                <p style={styles.muted}>
                  {state?.modelCatalog.catalogErrors?.find((e) => e.provider === styleForm.provider)?.message ||
                    '当前提供商下未读取到模型，请点击「刷新模型目录」或检查 DSH「模型」页。'}
                </p>
              )}
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>草稿风格与浏览器路径</h3>
            <label style={styles.col}>
              <span>默认语气</span>
              <input
                style={styles.input}
                value={styleForm.tone}
                onChange={(e) => setStyleForm((p) => ({ ...p, tone: e.target.value }))}
              />
            </label>
            <label style={styles.col}>
              <span>表达偏好说明</span>
              <textarea
                rows={3}
                style={styles.input}
                value={styleForm.personaNote}
                onChange={(e) => setStyleForm((p) => ({ ...p, personaNote: e.target.value }))}
              />
            </label>
            <label style={styles.col}>
              <span>禁用套话（每行一个）</span>
              <textarea
                rows={2}
                style={styles.input}
                value={styleForm.avoidPhrasesText}
                onChange={(e) => setStyleForm((p) => ({ ...p, avoidPhrasesText: e.target.value }))}
              />
            </label>
            <label style={styles.col}>
              <span>自定义 Edge/Chrome 路径（留空自动探测）</span>
              <input
                style={styles.input}
                placeholder="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
                value={styleForm.browserExecutablePath}
                onChange={(e) => setStyleForm((p) => ({ ...p, browserExecutablePath: e.target.value }))}
              />
            </label>
            <div style={styles.row}>
              <ActionButton
                label="保存模型与风格配置"
                primary
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction(
                    'saveStyle',
                    '保存模型与风格配置',
                    () =>
                      api.request('/settings/update', {
                        model: { provider: styleForm.provider, model: styleForm.model },
                        draftStyle: {
                          tone: styleForm.tone,
                          personaNote: styleForm.personaNote,
                          avoidPhrases: splitLines(styleForm.avoidPhrasesText),
                          candidatesPerRequest: Number(styleForm.candidatesPerRequest || 2),
                          defaultShareAudience: styleForm.defaultShareAudience,
                        },
                        browser: { executablePath: styleForm.browserExecutablePath },
                      }),
                    true,
                  )
                }
              />
            </div>
          </section>
        </div>
      )}

      {tab === 'diagnostics' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <div style={styles.row}>
              <h3 style={{ margin: 0, flex: 1 }}>一键自检</h3>
              <ActionButton
                label="运行自检"
                primary
                disabled={Boolean(busyKey)}
                onClick={() =>
                  void runAction('diag', '运行一键自检', async () => {
                    const res = await api.request<{ report: DiagnosticsReport }>('/diagnostics', {});
                    setDiagnostics(res.report);
                  })
                }
              />
            </div>
            {diagnostics && (
              <div style={styles.col}>
                <p style={styles.muted}>
                  通过 {diagnostics.summary.pass} · 提醒 {diagnostics.summary.warning} · 失败 {diagnostics.summary.fail}
                </p>
                {diagnostics.checks.map((c) => (
                  <div key={c.id} style={styles.card}>
                    <strong>
                      [{c.status.toUpperCase()}] {c.label}（{c.code}）
                    </strong>
                    <p style={styles.muted}>{c.message}</p>
                    {c.steps?.map((s, idx) => (
                      <p key={idx} style={styles.muted}>
                        建议：{s}
                      </p>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>今日用量账本（{state?.usage.today.date || '-'}）</h3>
            <p style={styles.muted}>
              观看作品：{state?.usage.today.watchedVideos ?? 0} 条 · 累计观看：{state?.usage.today.watchedSeconds ?? 0} 秒 · 模型响应：{state?.usage.today.modelRequests ?? 0} 次（进行中 {state?.usage.inFlight ?? 0} 次）
            </p>
            <p style={styles.muted}>
              Token 统计：总计 {state?.usage.today.totalTokens ?? 0}（输入 {state?.usage.today.inputTokens ?? 0} / 输出 {state?.usage.today.outputTokens ?? 0}）
            </p>
            {state?.usage.today.byModel &&
              Object.entries(state.usage.today.byModel).map(([k, v]) => (
                <p key={k} style={styles.muted}>
                  · {k}：{v.requests} 次请求 · {v.totalTokens} Token
                </p>
              ))}
          </section>
        </div>
      )}
    </div>
  );
}

export const name = 'douyin-agent-settings';
export const inject = ['slots', 'connection'];

export function apply(ctx: any) {
  let rpc: TransportRpc | undefined;
  try {
    rpc = (ctx.get?.('connection') || ctx.connection)?.rpc;
  } catch {
    rpc = undefined;
  }
  const Page = () => React.createElement(DouyinSettingsPage, { rpc });
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'douyin-agent',
        order: 16,
        label: () => '抖音助手',
      },
      Page,
    ),
  );
}

export default { name, inject, apply, DouyinSettingsPage };
