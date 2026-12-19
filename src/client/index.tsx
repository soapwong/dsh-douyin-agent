import React, { useEffect, useRef, useState } from 'react';
import type {
  AuthorizedContact,
  DiagnosticsReport,
  DouyinChatContact,
  DouyinPageState,
  DouyinSettings,
  DraftItem,
  DraftKind,
  DraftStatus,
  FeatureSwitches,
  MediaBackend,
  MemoryItem,
  OutboundReceipt,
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

interface WatchEventItem {
  id: string;
  timestamp: string;
  kind: 'phase' | 'decision' | 'skip' | 'error' | 'note' | 'draft' | 'audio';
  phase?: string;
  videoId?: string;
  title?: string;
  message: string;
  noteId?: string;
}

interface StatePayload {
  token?: string;
  today: string;
  settings: DouyinSettings;
  browser: DouyinPageState;
  readiness?: {
    browserReady?: boolean;
    profileInitialized?: boolean;
    modelConfigured?: boolean;
    supportsImages?: boolean | null;
    blockedReason?: string;
    pendingReceipts?: number;
  };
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
  memories: MemoryItem[];
  media: {
    enabled: boolean;
    backend: MediaBackend;
    whisperModel: string;
    whisperCommand: string;
    customBaseUrl: string;
    customModel: string;
    credentials: Record<Exclude<MediaBackend, 'local-whisper'>, { configured: boolean; source: 'env' | 'file' | 'none' }>;
  };
  autoComments: {
    enabled: boolean;
    busy: boolean;
    policy: { dailyLimit: number; perRunLimit: number };
    daily: { date: string; attempts: number };
    needsReview: OutboundReceipt[];
    recent: OutboundReceipt[];
  };
  friends: {
    enabled: boolean;
    autoShareEnabled: boolean;
    running: boolean;
    busy: boolean;
    lastError: string;
    allowlist: AuthorizedContact[];
    groupMentionNames: string[];
    pollIntervalSec: number;
    discoveredContacts: DouyinChatContact[];
    pausedContacts: Record<string, string>;
    todayReplies: number;
    todayShares: number;
    shareNeedsReview: OutboundReceipt[];
    recentShares: OutboundReceipt[];
    recentReplies: OutboundReceipt[];
  };
  watch: {
    running: boolean;
    schedulerActive: boolean;
    currentRun: WatchRunSummary | null;
    lastRun: WatchRunSummary | null;
    blockedReason: string;
    nextCheckAt: string | null;
    currentPhase?: string;
    currentWork?: { videoId?: string; title?: string; author?: string; url?: string } | null;
    recentEvents?: WatchEventItem[];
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

    const signal = AbortSignal.timeout(30_000);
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
        throw new Error(`设置接口未返回 JSON（HTTP ${res.status}），请确认 dsh-plugin-douyin 后端已启用。`);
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

function safeExternalUrl(url?: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (!globalThis.navigator?.clipboard?.writeText) {
    throw new Error('当前环境不支持剪贴板 API，请手动选中文本复制。');
  }
  await globalThis.navigator.clipboard.writeText(text);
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

type TabKey =
  | 'overview'
  | 'watch'
  | 'persona'
  | 'friends'
  | 'comments'
  | 'drafts'
  | 'notes'
  | 'reports'
  | 'media'
  | 'model'
  | 'diagnostics';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '总览与开关' },
  { key: 'watch', label: '观看与时段' },
  { key: 'persona', label: '人格与记忆' },
  { key: 'friends', label: '好友互动' },
  { key: 'comments', label: '公开评论' },
  { key: 'drafts', label: '草稿工坊' },
  { key: 'notes', label: '结构化笔记' },
  { key: 'reports', label: '观看日报' },
  { key: 'media', label: '音频与密钥' },
  { key: 'model', label: '模型与风格' },
  { key: 'diagnostics', label: '自检与用量' },
];

const SWITCH_ITEMS: Array<{
  key: keyof FeatureSwitches;
  label: string;
  desc: string;
  group: 'core' | 'interaction' | 'draft';
}> = [
  { key: 'browserControl', label: '专用浏览器控制', desc: '通过独立持久化 Edge/Chrome 浏览抖音电脑版，隔离日常浏览器数据。', group: 'core' },
  { key: 'autoWatch', label: '允许自主刷抖音', desc: '在允许时段与每日额度内自主挑片、采样画面、停留或换片。', group: 'core' },
  { key: 'silentWatch', label: '静默观看模式', desc: '强制网页视频静音并尝试通过 CDP 最小化窗口（不改系统音量，有登录/验证弹窗时不最小化）。', group: 'core' },
  { key: 'storyboardGrid', label: '多帧分镜拼图', desc: '将单条视频的多帧采样拼为带编号分镜图以节省多模态 Token，可按需放大单格细节。', group: 'core' },
  { key: 'audioTranscribe', label: '视频音轨转写（默认关闭）', desc: '仅录制当前播放视频音轨（绝不录麦克风），通过本机 Whisper 或云端 ASR 转写对白。', group: 'core' },
  { key: 'interestMemory', label: '证据型兴趣记忆', desc: '依据真实播放进度、停留与跳过行为动态更新兴趣画像，看到主题不等于喜欢。', group: 'core' },
  { key: 'structuredNotes', label: '结构化 Markdown 笔记', desc: '将高价值视频按统一模板沉淀到本地知识库目录。', group: 'core' },
  { key: 'dailyReport', label: '每日观看日报', desc: '按北京时间汇总真实观看记录与高频标签，不额外消耗模型额度。', group: 'core' },
  { key: 'autoPublicComment', label: '自主公开评论（默认关闭）', desc: '对高兴趣作品用隔离提示词发表简短公开评论，受每日/单轮限额、同作品去重与未确认收据暂停保护。', group: 'interaction' },
  { key: 'friendInteractions', label: '好友与群聊许可互动（默认关闭）', desc: '仅读取和回复你显式勾选的许可私信/群聊会话；群聊仅在 @ 或昵称点名时回复。', group: 'interaction' },
  { key: 'autoShare', label: '观看中自主分享视频卡片（需开启好友互动）', desc: '观看命中高契合度视频时向许可好友/群聊转发卡片，同作品同收件人永久去重。', group: 'interaction' },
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
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [readinessOpen, setReadinessOpen] = useState(true);
  const [modelTestStatus, setModelTestStatus] = useState<{ ok: boolean; message: string } | null>(null);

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
  const [memoryForm, setMemoryForm] = useState({ content: '', kind: 'general' });
  const [commentForm, setCommentForm] = useState({ dailyLimit: '3', perRunLimit: '1' });
  const [friendForm, setFriendForm] = useState({
    groupMentionNamesText: '助手\nAI',
    pollIntervalSec: '15',
    forwardRecipientId: '',
    forwardUrl: '',
  });
  const [mediaForm, setMediaForm] = useState({
    backend: 'local-whisper' as MediaBackend,
    whisperModel: 'base',
    whisperCommand: 'whisper',
    customBaseUrl: '',
    customModel: 'whisper-1',
    credBackend: 'openai-compatible' as Exclude<MediaBackend, 'local-whisper'>,
    credKey: '',
  });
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
  const [draftFallbackReasons, setDraftFallbackReasons] = useState<Record<string, string>>({});
  const [noteQuery, setNoteQuery] = useState('');
  const [noteTag, setNoteTag] = useState('');
  const [notesFiltered, setNotesFiltered] = useState<StructuredNoteRecord[] | null>(null);
  const [notesFilterHint, setNotesFilterHint] = useState('');
  const [selectedNote, setSelectedNote] = useState<{ id: string; title: string; filePath: string; url?: string; markdown: string } | null>(null);
  const [reportDate, setReportDate] = useState('');
  const [reportMd, setReportMd] = useState('');
  const [reportConflict, setReportConflict] = useState<{ conflict: boolean; message: string }>({ conflict: false, message: '' });
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);

  const hydratedRef = useRef(false);
  const aliveRef = useRef(true);
  const prevAllReadyRef = useRef(false);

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
        setCommentForm({
          dailyLimit: String(s.autoComment.dailyLimit),
          perRunLimit: String(s.autoComment.perRunLimit),
        });
        setFriendForm((prev) => ({
          ...prev,
          groupMentionNamesText: s.friendPolicy.groupMentionNames.join('\n'),
          pollIntervalSec: String(s.friendPolicy.pollIntervalSec),
          forwardRecipientId: prev.forwardRecipientId || s.friendPolicy.allowlist[0]?.id || '',
        }));
        setMediaForm((prev) => ({
          ...prev,
          backend: s.media.backend,
          whisperModel: s.media.whisperModel,
          whisperCommand: s.media.whisperCommand,
          customBaseUrl: s.media.customBaseUrl,
          customModel: s.media.customModel,
        }));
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

  const watchRunning = Boolean(state?.watch.running);

  useEffect(() => {
    aliveRef.current = true;
    void refresh(true);
    return () => {
      aliveRef.current = false;
    };
  }, [api]);

  useEffect(() => {
    const intervalMs = watchRunning ? 1500 : 4000;
    const timer = setInterval(() => {
      void refresh(false);
    }, intervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [api, watchRunning]);

  const isBusy = (key: string) => Boolean(busyKeys[key]);
  const anyBusy = Object.keys(busyKeys).some((k) => busyKeys[k]);

  async function runAction(key: string, label: string, fn: () => Promise<any>, syncForms = false) {
    if (busyKeys[key]) return;
    setBusyKeys((prev) => ({ ...prev, [key]: true }));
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
      if (aliveRef.current) {
        setBusyKeys((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  }

  async function loadFilteredNotes(query: string, tag: string) {
    const q = query.trim();
    const t = tag.trim();
    if (!q && !t) {
      setNotesFiltered(null);
      setNotesFilterHint('');
      return;
    }
    try {
      const res = await api.request<{ notes?: StructuredNoteRecord[]; items?: StructuredNoteRecord[] }>('/notes/list', {
        ...(q ? { query: q } : {}),
        ...(t ? { tag: t } : {}),
      });
      if (!aliveRef.current) return;
      const list = Array.isArray(res?.notes) ? res.notes : Array.isArray(res?.items) ? res.items : null;
      if (list) {
        setNotesFiltered(list);
        setNotesFilterHint('');
        return;
      }
      throw new Error('接口返回格式不兼容');
    } catch {
      if (!aliveRef.current) return;
      setNotesFiltered(null);
      setNotesFilterHint('服务端筛选接口不可用，已自动切换为本地实时筛选。');
    }
  }

  async function openNoteById(noteId: string) {
    setTab('notes');
    await runAction(`read:${noteId}`, '读取笔记', async () => {
      const res = await api.request<{ record: StructuredNoteRecord; markdown: string }>(
        `/notes/read?id=${encodeURIComponent(noteId)}`,
      );
      setSelectedNote({
        id: res.record.id,
        title: res.record.title,
        filePath: res.record.filePath,
        url: res.record.url,
        markdown: res.markdown,
      });
    });
  }

  const switches = state?.settings.switches;
  const activeWorkTitle = state?.browser.video?.title || state?.browser.imagePost?.title || '';
  const activeWorkAuthor = state?.browser.video?.author || state?.browser.imagePost?.author || '';
  const activeWorkUrl = state?.browser.video?.url || state?.browser.imagePost?.url || '';
  const pendingReviewCount =
    state?.readiness?.pendingReceipts ??
    (state?.autoComments.needsReview.length ?? 0) + (state?.friends.shareNeedsReview.length ?? 0);

  const modelConfigured = Boolean(state?.readiness?.modelConfigured ?? state?.modelCatalog.configured);
  const supportsImages = state?.readiness?.supportsImages ?? state?.modelCatalog.supportsImages ?? null;
  const browserReady = Boolean(state?.readiness?.browserReady ?? state?.browser.browserOpen);
  const profileInitialized = state?.readiness?.profileInitialized;
  const blockedReason = state?.readiness?.blockedReason || state?.watch.blockedReason || '';
  const allStepsReady = Boolean(state && modelConfigured && supportsImages !== false && browserReady && !blockedReason);

  useEffect(() => {
    if (allStepsReady && !prevAllReadyRef.current) {
      setReadinessOpen(false);
    }
    prevAllReadyRef.current = allStepsReady;
  }, [allStepsReady]);

  const mergedContacts = (() => {
    const map = new Map<string, { id: string; displayName: string; isGroup: boolean; identityKind: string; lastSnippet?: string; unreadCount?: number }>();
    for (const c of state?.friends.allowlist ?? []) {
      map.set(c.id, { id: c.id, displayName: c.displayName, isGroup: c.isGroup, identityKind: c.identityKind });
    }
    for (const c of state?.friends.discoveredContacts ?? []) {
      map.set(c.id, {
        id: c.id,
        displayName: c.displayName,
        isGroup: c.isGroup,
        identityKind: c.identityKind,
        lastSnippet: c.lastSnippet,
        unreadCount: c.unreadCount,
      });
    }
    return [...map.values()];
  })();

  function toggleAllowlistContact(contact: { id: string; displayName: string; isGroup: boolean; identityKind: string }, checked: boolean) {
    const current = state?.friends.allowlist ?? [];
    const nextList: AuthorizedContact[] = checked
      ? current.some((c) => c.id === contact.id)
        ? current
        : [
            ...current,
            {
              id: contact.id,
              displayName: contact.displayName,
              isGroup: contact.isGroup,
              identityKind: contact.identityKind,
              addedAt: new Date().toISOString(),
            },
          ]
      : current.filter((c) => c.id !== contact.id);
    void runAction(`allow:${contact.id}`, checked ? '加入许可名单' : '移出许可名单', () =>
      api.request('/settings/update', { friendPolicy: { allowlist: nextList } }),
    );
  }

  const filteredDrafts = (state?.drafts ?? []).filter((d) => {
    if (draftFilter.kind !== 'all' && d.kind !== draftFilter.kind) return false;
    if (draftFilter.status !== 'all' && d.status !== draftFilter.status) return false;
    return true;
  });

  const filteredNotes = (notesFiltered ?? state?.notes ?? []).filter((n) => {
    if (notesFiltered) return true;
    const q = noteQuery.trim().toLowerCase();
    const t = noteTag.trim().toLowerCase().replace(/^#/, '');
    if (t && !n.tags.some((item) => item.toLowerCase().includes(t))) return false;
    if (!q) return true;
    return [n.title, n.author, n.summary, ...n.tags].join(' ').toLowerCase().includes(q);
  });

  const reportReferencedNotes = (() => {
    if (!reportMd) return [] as Array<{ id: string; label: string }>;
    const byId = new Map<string, string>();
    for (const n of state?.notes ?? []) {
      if (reportMd.includes(n.id) || (reportDate && n.date === reportDate && reportMd.includes(n.title))) {
        byId.set(n.id, n.title);
      }
    }
    const idMatches = reportMd.match(/note-[a-zA-Z0-9_-]+/g) ?? [];
    for (const id of idMatches) {
      if (!byId.has(id)) byId.set(id, id);
    }
    return [...byId.entries()].map(([id, label]) => ({ id, label }));
  })();

  return (
    <div style={styles.container}>
      <div style={styles.col}>
        <h2 style={{ margin: 0 }}>DSH 抖音助手（dsh-plugin-douyin）</h2>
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
        {state?.friends.running && <span style={styles.badge}>● 好友回复在线</span>}
        {pendingReviewCount > 0 && (
          <span style={{ ...styles.badge, borderColor: '#d97706', color: '#d97706' }}>
            ▲ 待人工核对收据 {pendingReviewCount} 条
          </span>
        )}
      </div>
      {!state?.watch.running && state?.watch.lastRun?.stopReason && (
        <p style={styles.muted}>上次观看结束原因：{state.watch.lastRun.stopReason}</p>
      )}

      {state && (
        <section style={{ ...styles.card, borderColor: allStepsReady ? '#16a34a' : '#d97706', padding: 10 }}>
          <div style={{ ...styles.row, justifyContent: 'space-between' }}>
            <span style={{ fontSize: 13 }}>
              <strong>{allStepsReady ? '✓ 就绪检查通过' : '▲ 启动前 3 步就绪检查'}</strong>
              <span style={{ ...styles.muted, marginLeft: 8 }}>
                {modelConfigured ? (supportsImages === false ? '纯文本模型（无识图）' : '模型已就绪') : '① 待选模型'} ·{' '}
                {browserReady ? '窗口在线' : '② 待开窗口'} ·{' '}
                {blockedReason ? '③ 需处理验证/登录' : switches?.autoWatch ? '观看已启用' : '③ 自主观看未开启'}
              </span>
            </span>
            <ActionButton
              label={readinessOpen ? '收起' : '展开检查'}
              onClick={() => setReadinessOpen((v) => !v)}
            />
          </div>
          {readinessOpen && (
            <div style={styles.col}>
              <div style={{ ...styles.row, justifyContent: 'space-between' }}>
                <div>
                  <strong>1. 多模态模型</strong>{' '}
                  <span style={styles.muted}>
                    {modelConfigured
                      ? `当前：${state.modelCatalog.provider}/${state.modelCatalog.model}`
                      : '尚未在「模型与风格」中选择模型'}
                  </span>
                  {modelConfigured && supportsImages === false && (
                    <div style={{ color: '#d97706', fontSize: 12 }}>
                      警告：当前模型不支持识图（supportsImages=false），观看时无法理解视频画面分镜，建议切换多模态模型。
                    </div>
                  )}
                  {modelTestStatus && (
                    <div style={{ color: modelTestStatus.ok ? '#16a34a' : '#dc2626', fontSize: 12 }}>
                      连通测试：{modelTestStatus.message}
                    </div>
                  )}
                </div>
                <div style={styles.row}>
                  <ActionButton
                    label="测试连通"
                    disabled={!modelConfigured || isBusy('testModel')}
                    onClick={() =>
                      void runAction('testModel', '测试模型连通', async () => {
                        try {
                          const res = await api.request<{ ok?: boolean; message?: string; error?: string; latencyMs?: number }>(
                            '/models/test',
                            {},
                          );
                          const ok = res?.ok !== false;
                          const msg = res?.message || res?.error || (ok ? `响应正常${res?.latencyMs ? `（${res.latencyMs}ms）` : ''}` : '连通失败');
                          setModelTestStatus({ ok, message: msg });
                        } catch (err) {
                          const msg = err instanceof Error ? err.message : String(err);
                          setModelTestStatus({ ok: false, message: msg });
                          throw err;
                        }
                      })
                    }
                  />
                  {!modelConfigured && <ActionButton label="去选择模型" onClick={() => setTab('model')} />}
                </div>
              </div>

              <div style={{ ...styles.row, justifyContent: 'space-between' }}>
                <div>
                  <strong>2. 抖音专用窗口</strong>{' '}
                  <span style={styles.muted}>
                    {browserReady
                      ? '窗口已在线'
                      : profileInitialized === true
                        ? '窗口待机（已检测到历史登录目录，点击恢复）'
                        : profileInitialized === false
                          ? '窗口待机（首次使用请打开后扫码登录）'
                          : '窗口待机'}
                  </span>
                </div>
                <ActionButton
                  label={browserReady ? '恢复窗口' : '打开抖音窗口'}
                  disabled={!switches?.browserControl || isBusy('openBrowser')}
                  onClick={() => void runAction('openBrowser', '打开抖音窗口', () => api.request('/browser/open', {}))}
                />
              </div>

              <div style={{ ...styles.row, justifyContent: 'space-between' }}>
                <div>
                  <strong>3. 开始观看 / 解除阻塞</strong>{' '}
                  <span style={styles.muted}>
                    {blockedReason
                      ? `已暂停：${blockedReason}`
                      : switches?.autoWatch
                        ? state.watch.running
                          ? '自主观看运行中'
                          : '已就绪，可随时启动'
                        : '需先在「总览与开关」启用自主观看'}
                  </span>
                </div>
                <div style={styles.row}>
                  {blockedReason ? (
                    <ActionButton
                      label="解除阻塞并重检"
                      disabled={isBusy('clearBlock')}
                      onClick={() => void runAction('clearBlock', '解除暂停', () => api.request('/watch/clear-block', {}))}
                    />
                  ) : switches?.autoWatch ? (
                    <ActionButton
                      label={state.watch.running ? '观看进行中…' : '开始自主观看'}
                      disabled={isBusy('watchStart') || state.watch.running}
                      onClick={() =>
                        void runAction('watchStart', '执行自主刷抖音', () => api.request('/watch/start', { ignoreWindow: true }))
                      }
                    />
                  ) : (
                    <ActionButton label="去开启开关" onClick={() => setTab('overview')} />
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      <div style={styles.row}>
        <ActionButton label="刷新状态" onClick={() => void refresh(false)} disabled={isBusy('refresh')} />
        <ActionButton
          label="打开抖音窗口"
          primary
          disabled={!state || isBusy('openBrowser') || !switches?.browserControl}
          onClick={() => void runAction('openBrowser', '打开抖音窗口', () => api.request('/browser/open', {}))}
        />
        <ActionButton
          label={state?.watch.running ? '观看进行中…' : '开始自主观看'}
          disabled={!state || isBusy('watchStart') || state.watch.running || !switches?.autoWatch}
          onClick={() =>
            void runAction('watchStart', '执行自主刷抖音', () => api.request('/watch/start', { ignoreWindow: true }))
          }
        />
        {state?.watch.running && (
          <ActionButton
            label={isBusy('watchStop') ? '正在停止…' : '停止观看'}
            disabled={isBusy('watchStop')}
            onClick={() => void runAction('watchStop', '停止观看', () => api.request('/watch/stop', {}))}
          />
        )}
        {state?.watch.blockedReason && (
          <ActionButton
            label="已完成登录/验证，解除暂停"
            disabled={isBusy('clearBlock')}
            onClick={() => void runAction('clearBlock', '解除暂停', () => api.request('/watch/clear-block', {}))}
          />
        )}
      </div>

      {(state?.watch.running || state?.watch.currentPhase || (state?.watch.recentEvents?.length ?? 0) > 0) && (
        <section style={{ ...styles.card, padding: 12, borderColor: state?.watch.running ? '#2563eb' : undefined }}>
          <div style={{ ...styles.row, justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 13 }}>
              {state?.watch.running ? '◉ 实时观看进度' : '○ 最近观看轨迹'}
              {state?.watch.currentPhase ? ` · ${state.watch.currentPhase}` : ''}
            </strong>
            {state?.watch.running && state.watch.currentRun && (
              <span style={styles.muted}>
                已看 {state.watch.currentRun.watchedCount} · 跳过 {state.watch.currentRun.skippedCount} · 笔记 {state.watch.currentRun.archivedCount}
              </span>
            )}
          </div>
          {state?.watch.currentWork?.title && (
            <div style={styles.row}>
              <span style={{ fontSize: 13 }}>
                当前作品：<strong>{state.watch.currentWork.title}</strong>
                {state.watch.currentWork.author ? `（${state.watch.currentWork.author}）` : ''}
              </span>
              {safeExternalUrl(state.watch.currentWork.url) && (
                <a
                  href={safeExternalUrl(state.watch.currentWork.url)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ fontSize: 12.5 }}
                >
                  打开原视频
                </a>
              )}
            </div>
          )}
          {(state?.watch.recentEvents?.length ?? 0) > 0 && (
            <div style={{ maxHeight: 150, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {state!.watch.recentEvents!.slice(-8).reverse().map((ev) => (
                <div key={ev.id} style={{ fontSize: 12, color: ev.kind === 'error' ? '#dc2626' : 'var(--dsw-alias-label-secondary, #4b5563)' }}>
                  <span style={styles.muted}>[{ev.timestamp.slice(11, 19) || ev.timestamp}]</span> [{ev.kind}] {ev.message}
                  {ev.noteId && (
                    <button
                      type="button"
                      onClick={() => void openNoteById(ev.noteId!)}
                      style={{ marginLeft: 6, fontSize: 12, cursor: 'pointer', border: 'none', background: 'transparent', textDecoration: 'underline', color: '#2563eb' }}
                    >
                      查看笔记
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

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
                  disabled={isBusy(`sw:${item.key}`)}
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
            <h3 style={{ margin: 0 }}>外发与许可互动开关（默认全部关闭）</h3>
            {SWITCH_ITEMS.filter((i) => i.group === 'interaction').map((item) => {
              const disabled = isBusy(`sw:${item.key}`) || (item.key === 'autoShare' && !switches.friendInteractions);
              return (
                <label
                  key={item.key}
                  style={{ display: 'flex', alignItems: 'flex-start', gap: 10, opacity: disabled ? 0.6 : 1, cursor: disabled ? 'not-allowed' : 'pointer' }}
                >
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

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>草稿工坊与人工确认开关</h3>
            {SWITCH_ITEMS.filter((i) => i.group === 'draft').map((item) => {
              const disabled = isBusy(`sw:${item.key}`) || (item.key !== 'draftStudio' && !switches.draftStudio);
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
            <label style={{ ...styles.col, width: 220 }}>
              <span>单条视频最多读取评论数（1–40）</span>
              <input
                type="number"
                min={1}
                max={40}
                style={styles.input}
                value={watchForm.maxCommentsPerVideo}
                onChange={(e) => setWatchForm((p) => ({ ...p, maxCommentsPerVideo: e.target.value }))}
              />
            </label>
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
                disabled={anyBusy}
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
                disabled={anyBusy}
                onClick={() =>
                  void runAction('savePersona', '保存人格卡', () =>
                    api.request('/persona/save', { roleCardMarkdown: roleCardDraft }),
                  )
                }
              />
            </div>
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>本地共享记忆（共 {state?.memories.length ?? 0} 条）</h3>
            <p style={styles.muted}>
              可跨会话、跨工具沉淀偏好与事实记忆（自动拦截疑似 API Key/密码/Cookie）。
            </p>
            <div style={styles.row}>
              <select
                style={{ ...styles.input, width: 'auto' }}
                value={memoryForm.kind}
                onChange={(e) => setMemoryForm((p) => ({ ...p, kind: e.target.value }))}
              >
                <option value="general">通用记忆</option>
                <option value="preference">偏好</option>
                <option value="fact">事实</option>
                <option value="friend">好友背景</option>
              </select>
              <input
                style={{ ...styles.input, flex: '1 1 280px' }}
                placeholder="输入一条需要长期记住的信息…"
                value={memoryForm.content}
                onChange={(e) => setMemoryForm((p) => ({ ...p, content: e.target.value }))}
              />
              <ActionButton
                label="记住这条"
                primary
                disabled={anyBusy || !memoryForm.content.trim()}
                onClick={() =>
                  void runAction('mem:add', '写入本地记忆', async () => {
                    await api.request('/memory/remember', {
                      content: memoryForm.content.trim(),
                      kind: memoryForm.kind,
                    });
                    setMemoryForm((p) => ({ ...p, content: '' }));
                  })
                }
              />
            </div>
            {state?.memories.length ? (
              state.memories.map((m) => (
                <div key={m.id} style={styles.card}>
                  <div style={styles.row}>
                    <span style={styles.badge}>{m.kind}</span>
                    <span style={{ flex: 1 }}>{m.content}</span>
                    <ActionButton
                      label="删除"
                      disabled={anyBusy}
                      onClick={() =>
                        void runAction(`mem:del:${m.id}`, '删除本地记忆', () => api.request('/memory/delete', { id: m.id }))
                      }
                    />
                  </div>
                </div>
              ))
            ) : (
              <p style={styles.muted}>暂无本地共享记忆。</p>
            )}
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

      {tab === 'friends' && switches && state && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>好友与群聊许可互动</h3>
            <p style={styles.muted}>
              默认关闭。开启后仅处理下方显式勾选的许可会话：首次接管先建立基线不追回旧消息，群聊仅在被 @ 或叫到设定昵称时回复；未确认送达的会话会自动暂停防重发。
            </p>
            <div style={styles.row}>
              <label style={styles.row}>
                <input
                  type="checkbox"
                  checked={switches.friendInteractions}
                  disabled={anyBusy}
                  onChange={(e) =>
                    void runAction('sw:friendInteractions', '切换好友互动总开关', () =>
                      api.request('/settings/update', { switches: { friendInteractions: e.target.checked } }),
                    )
                  }
                />
                <strong>启用好友与群聊许可互动</strong>
              </label>
              <label style={{ ...styles.row, opacity: switches.friendInteractions ? 1 : 0.6 }}>
                <input
                  type="checkbox"
                  checked={switches.autoShare}
                  disabled={anyBusy || !switches.friendInteractions}
                  onChange={(e) =>
                    void runAction('sw:autoShare', '切换自主分享开关', () =>
                      api.request('/settings/update', { switches: { autoShare: e.target.checked } }),
                    )
                  }
                />
                观看中自主分享视频卡片给许可好友/群聊
              </label>
            </div>
            <div style={styles.row}>
              <span style={styles.badge}>{state.friends.running ? '● 回复轮询运行中' : '○ 回复轮询已停止'}</span>
              <span style={styles.badge}>许可会话 {state.friends.allowlist.length} 个</span>
              <span style={styles.badge}>
                今日回复 {state.friends.todayReplies} 条 · 今日转发 {state.friends.todayShares} 次
              </span>
            </div>
            {state.friends.lastError && <p style={{ ...styles.muted, color: '#dc2626' }}>最近错误：{state.friends.lastError}</p>}
            <div style={styles.row}>
              <ActionButton
                label="读取当前抖音消息会话列表"
                primary
                disabled={anyBusy || !switches.browserControl}
                onClick={() => void runAction('friends:contacts', '读取当前消息会话', () => api.request('/friends/contacts', {}))}
              />
              {state.friends.running ? (
                <ActionButton
                  label="停止好友回复服务"
                  disabled={anyBusy}
                  onClick={() => void runAction('friends:stop', '停止好友回复服务', () => api.request('/friends/stop', {}))}
                />
              ) : (
                <ActionButton
                  label="启动好友回复服务"
                  disabled={anyBusy || !switches.friendInteractions || state.friends.allowlist.length === 0}
                  onClick={() => void runAction('friends:start', '启动好友回复服务', () => api.request('/friends/start', {}))}
                />
              )}
            </div>
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>许可名单（需先点击上方「读取当前抖音消息会话列表」）</h3>
            {mergedContacts.length === 0 ? (
              <p style={styles.muted}>尚未读取到会话；请先在专用抖音窗口登录后点击「读取当前抖音消息会话列表」。</p>
            ) : (
              <div style={styles.col}>
                {[
                  { title: '个人私信会话', isGroup: false },
                  { title: '群聊会话（仅 @ 或点名触发）', isGroup: true },
                ].map((group) => {
                  const list = mergedContacts.filter((c) => c.isGroup === group.isGroup);
                  if (list.length === 0) return null;
                  return (
                    <div key={group.title} style={styles.col}>
                      <strong>{group.title}</strong>
                      {list.map((c) => {
                        const checked = state.friends.allowlist.some((a) => a.id === c.id);
                        return (
                          <label key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={anyBusy}
                              onChange={(e) => toggleAllowlistContact(c, e.target.checked)}
                            />
                            <span>
                              <strong>{c.displayName}</strong>
                              {c.unreadCount ? `（未读 ${c.unreadCount}）` : ''}
                              {c.lastSnippet ? <span style={styles.muted}> · {c.lastSnippet}</span> : null}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}

            <div style={styles.row}>
              <label style={{ ...styles.col, flex: '1 1 260px' }}>
                <span>群聊触发昵称 / 称呼（每行一个，命中 @ 或包含即回应）</span>
                <textarea
                  rows={2}
                  style={styles.input}
                  value={friendForm.groupMentionNamesText}
                  onChange={(e) => setFriendForm((p) => ({ ...p, groupMentionNamesText: e.target.value }))}
                />
              </label>
              <label style={{ ...styles.col, width: 180 }}>
                <span>轮询间隔（秒，5–300）</span>
                <input
                  type="number"
                  min={5}
                  max={300}
                  style={styles.input}
                  value={friendForm.pollIntervalSec}
                  onChange={(e) => setFriendForm((p) => ({ ...p, pollIntervalSec: e.target.value }))}
                />
              </label>
            </div>
            <div style={styles.row}>
              <ActionButton
                label="保存群聊触发与轮询设置"
                primary
                disabled={anyBusy}
                onClick={() =>
                  void runAction(
                    'friends:savePolicy',
                    '保存好友互动策略',
                    () =>
                      api.request('/settings/update', {
                        friendPolicy: {
                          groupMentionNames: splitLines(friendForm.groupMentionNamesText),
                          pollIntervalSec: Number(friendForm.pollIntervalSec || 15),
                        },
                      }),
                    true,
                  )
                }
              />
            </div>
          </section>

          {state.friends.allowlist.length > 0 && (
            <section style={styles.card}>
              <h3 style={{ margin: 0 }}>手动转发视频卡片给许可对象</h3>
              <div style={styles.row}>
                <select
                  style={{ ...styles.input, width: 'auto', minWidth: 200 }}
                  value={friendForm.forwardRecipientId || state.friends.allowlist[0]?.id || ''}
                  onChange={(e) => setFriendForm((p) => ({ ...p, forwardRecipientId: e.target.value }))}
                >
                  {state.friends.allowlist.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.displayName}（{c.isGroup ? '群聊' : '好友'}）
                    </option>
                  ))}
                </select>
                <input
                  style={{ ...styles.input, flex: '1 1 240px' }}
                  placeholder="可选：留空则转发当前观看视频，或填写抖音视频链接"
                  value={friendForm.forwardUrl}
                  onChange={(e) => setFriendForm((p) => ({ ...p, forwardUrl: e.target.value }))}
                />
                <ActionButton
                  label="立即转发视频卡片"
                  disabled={anyBusy || !switches.browserControl}
                  onClick={() => {
                    const targetId = friendForm.forwardRecipientId || state.friends.allowlist[0]?.id || '';
                    if (!targetId) return;
                    void runAction('friends:forward', '转发视频卡片', () =>
                      api.request('/friends/forward', {
                        recipientId: targetId,
                        ...(friendForm.forwardUrl.trim() ? { url: friendForm.forwardUrl.trim() } : {}),
                      }),
                    );
                  }}
                />
              </div>
            </section>
          )}

          {Object.keys(state.friends.pausedContacts).length > 0 && (
            <section style={{ ...styles.card, borderColor: '#d97706' }}>
              <h3 style={{ margin: 0 }}>已暂停的会话（防重发保护）</h3>
              {Object.entries(state.friends.pausedContacts).map(([recipientId, reason]) => {
                const contact = state.friends.allowlist.find((c) => c.id === recipientId);
                return (
                  <div key={recipientId} style={styles.row}>
                    <span style={{ flex: 1 }}>
                      <strong>{contact?.displayName || recipientId}</strong>：{reason}
                    </span>
                    <ActionButton
                      label="已核对，解除暂停"
                      disabled={anyBusy}
                      onClick={() =>
                        void runAction(`unpause:${recipientId}`, '解除会话暂停', () =>
                          api.request('/friends/unpause', { recipientId }),
                        )
                      }
                    />
                  </div>
                );
              })}
            </section>
          )}

          {state.friends.shareNeedsReview.length > 0 && (
            <section style={{ ...styles.card, borderColor: '#d97706' }}>
              <h3 style={{ margin: 0 }}>待人工核对的分享收据（核对前禁止继续转发）</h3>
              {state.friends.shareNeedsReview.map((r) => (
                <div key={r.operationId} style={styles.card}>
                  <div>
                    <strong>→ {r.recipientName || r.recipientId}</strong> · {r.textPreview}（视频 {r.videoId}）
                  </div>
                  <p style={styles.muted}>{r.reason || '页面未明确确认分享结果，请到聊天窗核实。'}</p>
                  <div style={styles.row}>
                    <ActionButton
                      label="已核对：确实已发送"
                      primary
                      disabled={anyBusy}
                      onClick={() =>
                        void runAction(`shr:ok:${r.operationId}`, '确认分享收据', () =>
                          api.request('/friends/share-resolve', { operationId: r.operationId, outcome: 'confirmed' }),
                        )
                      }
                    />
                    <ActionButton
                      label="已核对：未发送"
                      disabled={anyBusy}
                      onClick={() =>
                        void runAction(`shr:no:${r.operationId}`, '标记分享未发送', () =>
                          api.request('/friends/share-resolve', { operationId: r.operationId, outcome: 'not-sent' }),
                        )
                      }
                    />
                  </div>
                </div>
              ))}
            </section>
          )}

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>最近转发与回复审计记录</h3>
            {state.friends.recentShares.length === 0 && state.friends.recentReplies.length === 0 ? (
              <p style={styles.muted}>暂无好友转发或回复记录。</p>
            ) : (
              <div style={styles.col}>
                {state.friends.recentShares.slice(0, 8).map((r) => (
                  <p key={r.operationId} style={styles.muted}>
                    [分享 · {r.status}] → {r.recipientName || r.recipientId}：{r.textPreview}
                  </p>
                ))}
                {state.friends.recentReplies.slice(0, 8).map((r) => (
                  <p key={r.operationId} style={styles.muted}>
                    [回复 · {r.status}] → {r.recipientName || r.recipientId}：{r.textPreview}
                  </p>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {tab === 'comments' && switches && state && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>自主公开评论与发评护栏</h3>
            <p style={styles.muted}>
              默认关闭。开启后在自主刷抖音遇到高兴趣视频时，通过隔离提示词（仅基于当前视频画面与标题，不注入私信和密钥）发表自然短评；严格受每日/单轮上限与同作品永久去重约束，未确认送达时自动暂停等待核对。
            </p>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={switches.autoPublicComment}
                disabled={anyBusy}
                onChange={(e) =>
                  void runAction('sw:autoPublicComment', '切换自主公开评论开关', () =>
                    api.request('/settings/update', { switches: { autoPublicComment: e.target.checked } }),
                  )
                }
              />
              <strong>启用自主公开评论</strong>
            </label>
            <div style={styles.row}>
              <span style={styles.badge}>
                今日尝试：{state.autoComments.daily.attempts} / {state.autoComments.policy.dailyLimit} 次
              </span>
              <span style={styles.badge}>单轮上限：{state.autoComments.policy.perRunLimit} 次</span>
            </div>
            <div style={styles.row}>
              <label style={{ ...styles.col, width: 180 }}>
                <span>每日公开评论上限（1–20）</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  style={styles.input}
                  value={commentForm.dailyLimit}
                  onChange={(e) => setCommentForm((p) => ({ ...p, dailyLimit: e.target.value }))}
                />
              </label>
              <label style={{ ...styles.col, width: 180 }}>
                <span>单轮最多公开评论（1–3）</span>
                <input
                  type="number"
                  min={1}
                  max={3}
                  style={styles.input}
                  value={commentForm.perRunLimit}
                  onChange={(e) => setCommentForm((p) => ({ ...p, perRunLimit: e.target.value }))}
                />
              </label>
            </div>
            <div style={styles.row}>
              <ActionButton
                label="保存公开评论限额"
                primary
                disabled={anyBusy}
                onClick={() =>
                  void runAction(
                    'saveCommentPolicy',
                    '保存公开评论限额',
                    () =>
                      api.request('/settings/update', {
                        autoComment: {
                          dailyLimit: Number(commentForm.dailyLimit || 3),
                          perRunLimit: Number(commentForm.perRunLimit || 1),
                        },
                      }),
                    true,
                  )
                }
              />
            </div>
          </section>

          {state.autoComments.needsReview.length > 0 && (
            <section style={{ ...styles.card, borderColor: '#d97706' }}>
              <h3 style={{ margin: 0 }}>待人工核对的公开评论收据（核对前已暂停自动评论）</h3>
              {state.autoComments.needsReview.map((r) => (
                <div key={r.operationId} style={styles.card}>
                  <div>
                    <strong>视频 {r.videoId}</strong>：{r.textPreview}
                  </div>
                  <p style={styles.muted}>{r.reason || '评论发布后未能回读确认，请到抖音作品页核实。'}</p>
                  <div style={styles.row}>
                    <ActionButton
                      label="已核对：已发出"
                      primary
                      disabled={anyBusy}
                      onClick={() =>
                        void runAction(`cmt:ok:${r.operationId}`, '核对评论已发出', () =>
                          api.request('/comments/resolve', { operationId: r.operationId, outcome: 'confirmed' }),
                        )
                      }
                    />
                    <ActionButton
                      label="已核对：未发出"
                      disabled={anyBusy}
                      onClick={() =>
                        void runAction(`cmt:no:${r.operationId}`, '核对评论未发出', () =>
                          api.request('/comments/resolve', { operationId: r.operationId, outcome: 'not-sent' }),
                        )
                      }
                    />
                  </div>
                </div>
              ))}
            </section>
          )}

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>近期公开评论审计记录（{state.autoComments.recent.length} 条）</h3>
            {state.autoComments.recent.length === 0 ? (
              <p style={styles.muted}>暂无自主公开评论记录。</p>
            ) : (
              state.autoComments.recent.map((r) => (
                <div key={r.operationId} style={styles.card}>
                  <div style={styles.row}>
                    <span style={styles.badge}>{r.status}</span>
                    <strong>视频 {r.videoId}</strong>
                  </div>
                  <div>{r.textPreview}</div>
                  {r.reason && <p style={styles.muted}>{r.reason}</p>}
                </div>
              ))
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
                  disabled={!activeWorkTitle || !switches?.draftStudio || !enabled || anyBusy}
                  onClick={() =>
                    void runAction(`gen:${kind}`, label, async () => {
                      const res = await api.request<{ draft?: DraftItem; id?: string; fallbackReason?: string }>(
                        '/drafts/generate',
                        {
                          kind,
                          instruction: draftPrompt.instruction,
                          shareAudience: draftPrompt.audience,
                          targetCommentText: draftPrompt.replyTarget,
                        },
                      );
                      const draftId = res?.draft?.id || res?.id;
                      if (draftId && res?.fallbackReason) {
                        setDraftFallbackReasons((prev) => ({ ...prev, [draftId]: res.fallbackReason! }));
                      }
                    })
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
                const fallbackReason = (draft as DraftItem & { fallbackReason?: string }).fallbackReason || draftFallbackReasons[draft.id];
                return (
                  <div key={draft.id} style={styles.card}>
                    <div style={styles.row}>
                      <span style={styles.badge}>{draft.kind}</span>
                      <span style={styles.badge}>{draft.status}</span>
                      <strong>{draft.videoTitle}</strong>
                      <span style={styles.muted}>（{draft.videoAuthor}）</span>
                    </div>
                    {fallbackReason && (
                      <div style={{ fontSize: 12.5, color: '#d97706' }}>
                        ▲ 模型生成回退为模板草稿：{fallbackReason}
                      </div>
                    )}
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
                        disabled={isBusy(`cp:${draft.id}`)}
                        onClick={() => {
                          void runAction(`cp:${draft.id}`, '复制草稿', async () => {
                            await copyTextToClipboard(textVal);
                            await api.request('/drafts/update', {
                              id: draft.id,
                              selectedText: textVal,
                              status: 'copied' as DraftStatus,
                            });
                          });
                        }}
                      />
                      <ActionButton
                        label="保存修改"
                        disabled={anyBusy}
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
                          disabled={anyBusy}
                          onClick={() =>
                            void runAction(`fill:${draft.id}`, '辅助填入评论框', () =>
                              api.request('/drafts/assist-fill', { id: draft.id, text: textVal }),
                            )
                          }
                        />
                      )}
                      <ActionButton
                        label="忽略"
                        disabled={anyBusy}
                        onClick={() =>
                          void runAction(`dis:${draft.id}`, '忽略草稿', () =>
                            api.request('/drafts/update', { id: draft.id, status: 'dismissed' as DraftStatus }),
                          )
                        }
                      />
                      <ActionButton
                        label="删除"
                        disabled={anyBusy}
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
            <div style={styles.row}>
              <input
                style={{ ...styles.input, flex: '2 1 240px' }}
                placeholder="按标题、作者、摘要或标签搜索…"
                value={noteQuery}
                onChange={(e) => setNoteQuery(e.target.value)}
              />
              <input
                style={{ ...styles.input, flex: '1 1 140px' }}
                placeholder="标签筛选（可选）"
                value={noteTag}
                onChange={(e) => setNoteTag(e.target.value)}
              />
              <ActionButton
                label="筛选"
                disabled={isBusy('notesFilter')}
                onClick={() => void loadFilteredNotes(noteQuery, noteTag)}
              />
              {(noteQuery || noteTag || notesFiltered) && (
                <ActionButton
                  label="清空"
                  onClick={() => {
                    setNoteQuery('');
                    setNoteTag('');
                    setNotesFiltered(null);
                    setNotesFilterHint('');
                  }}
                />
              )}
            </div>
            {notesFilterHint && <p style={styles.muted}>{notesFilterHint}</p>}
            {filteredNotes.length === 0 ? (
              <p style={styles.muted}>暂无沉淀记录。</p>
            ) : (
              filteredNotes.map((n) => {
                const noteUrl = safeExternalUrl(n.url);
                return (
                  <div key={n.id} style={styles.card}>
                    <div style={styles.row}>
                      <strong>{n.title}</strong>
                      <span style={styles.muted}>
                        {n.author} · {n.date} · {n.id}
                      </span>
                    </div>
                    <p style={styles.muted}>{n.summary}</p>
                    <div style={styles.row}>
                      <ActionButton
                        label="查看 Markdown 原文"
                        disabled={isBusy(`read:${n.id}`)}
                        onClick={() =>
                          void runAction(`read:${n.id}`, '读取笔记', async () => {
                            const res = await api.request<{ record: StructuredNoteRecord; markdown: string }>(
                              `/notes/read?id=${encodeURIComponent(n.id)}`,
                            );
                            setSelectedNote({
                              id: res.record.id,
                              title: res.record.title,
                              filePath: res.record.filePath,
                              url: res.record.url,
                              markdown: res.markdown,
                            });
                          })
                        }
                      />
                      {noteUrl && (
                        <a href={noteUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12.5 }}>
                          打开抖音原视频
                        </a>
                      )}
                      <ActionButton
                        label="删除"
                        disabled={isBusy(`delNote:${n.id}`)}
                        onClick={() => {
                          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
                            if (!window.confirm(`确定删除笔记《${n.title}》吗？`)) return;
                          }
                          void runAction(`delNote:${n.id}`, '删除笔记', async () => {
                            await api.request('/notes/delete', { id: n.id });
                            setSelectedNote((prev) => (prev?.id === n.id ? null : prev));
                            setNotesFiltered((prev) => (prev ? prev.filter((item) => item.id !== n.id) : null));
                          });
                        }}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </section>
          {selectedNote && (
            <section style={styles.card}>
              <div style={styles.row}>
                <h3 style={{ margin: 0, flex: 1 }}>{selectedNote.title}</h3>
                {safeExternalUrl(selectedNote.url) && (
                  <a href={safeExternalUrl(selectedNote.url)!} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12.5 }}>
                    打开抖音原视频
                  </a>
                )}
                <ActionButton
                  label="复制 Markdown"
                  disabled={isBusy('copyNote')}
                  onClick={() =>
                    void runAction('copyNote', '复制笔记 Markdown', async () => {
                      await copyTextToClipboard(selectedNote.markdown);
                    })
                  }
                />
                <ActionButton label="关闭预览" onClick={() => setSelectedNote(null)} />
              </div>
              <p style={styles.muted}>
                ID：{selectedNote.id} · {selectedNote.filePath}
              </p>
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
              disabled={!switches?.dailyReport || isBusy('genRep')}
              onClick={() =>
                void runAction('genRep', '生成观看日报', async () => {
                  const res = await api.request<{ markdown: string; conflict?: boolean; message?: string }>('/reports/generate', {
                    date: reportDate,
                  });
                  setReportMd(res.markdown || '');
                  setReportConflict({
                    conflict: Boolean(res.conflict),
                    message: res.message || '检测到该日期日报存在手工修改，为避免覆盖已保留原文件。',
                  });
                })
              }
            />
            <ActionButton
              label="读取日报"
              disabled={isBusy('readRep')}
              onClick={() =>
                void runAction('readRep', '读取观看日报', async () => {
                  const res = await api.request<{ exists: boolean; markdown: string }>(
                    `/reports/read?date=${encodeURIComponent(reportDate)}`,
                  );
                  setReportConflict({ conflict: false, message: '' });
                  setReportMd(res.exists ? res.markdown : '所选日期暂无日报记录。');
                })
              }
            />
          </div>
          {reportConflict.conflict && (
            <div style={{ ...styles.card, borderColor: '#d97706' }}>
              <div style={{ fontSize: 13, color: '#d97706' }}>
                ▲ {reportConflict.message}
              </div>
              <div style={styles.row}>
                <ActionButton
                  label="强制重建日报"
                  disabled={isBusy('forceRep')}
                  onClick={() => {
                    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
                      if (!window.confirm(`确定强制覆盖重建 ${reportDate} 的日报吗？`)) return;
                    }
                    void runAction('forceRep', '强制重建日报', async () => {
                      const res = await api.request<{ markdown: string; conflict?: boolean; message?: string }>(
                        '/reports/generate',
                        { date: reportDate, force: true },
                      );
                      setReportMd(res.markdown || '');
                      setReportConflict({ conflict: false, message: '' });
                    });
                  }}
                />
              </div>
            </div>
          )}
          {state?.reports.availableDates.length ? (
            <p style={styles.muted}>已有日报：{state.reports.availableDates.slice(0, 10).join('、')}</p>
          ) : null}
          {reportReferencedNotes.length > 0 && (
            <div style={styles.row}>
              <span style={styles.muted}>关联笔记：</span>
              {reportReferencedNotes.map((ref) => (
                <ActionButton
                  key={ref.id}
                  label={ref.label}
                  onClick={() => void openNoteById(ref.id)}
                />
              ))}
            </div>
          )}
          {reportMd && <pre style={styles.pre}>{reportMd}</pre>}
        </section>
      )}

      {tab === 'media' && switches && state && (
        <div style={styles.col}>
          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>视频音轨转写（ASR）</h3>
            <p style={styles.muted}>
              默认关闭。开启后通过页面 video.captureStream() 仅录制当前抖音视频的 1–10 秒音轨进行转写，绝不申请或录制本机麦克风，转写后自动清理临时音频文件。
            </p>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={switches.audioTranscribe}
                disabled={anyBusy}
                onChange={(e) =>
                  void runAction('sw:audioTranscribe', '切换视频音轨转写开关', () =>
                    api.request('/settings/update', { switches: { audioTranscribe: e.target.checked } }),
                  )
                }
              />
              <strong>启用视频音轨转写（douyin_listen）</strong>
            </label>
            <label style={styles.col}>
              <span>转写后端</span>
              <select
                style={styles.input}
                value={mediaForm.backend}
                onChange={(e) => setMediaForm((p) => ({ ...p, backend: e.target.value as MediaBackend }))}
              >
                <option value="local-whisper">本机 Whisper CLI（离线免费，需本机已安装 whisper + ffmpeg）</option>
                <option value="openai-compatible">OpenAI 兼容接口（自定义地址与模型）</option>
                <option value="mimo">小米 MiMo 音频转写</option>
                <option value="minimax">MiniMax 音频转写</option>
              </select>
            </label>
            {mediaForm.backend === 'local-whisper' && (
              <div style={styles.row}>
                <label style={{ ...styles.col, flex: '1 1 200px' }}>
                  <span>Whisper 模型（tiny / base / small / medium）</span>
                  <input
                    style={styles.input}
                    value={mediaForm.whisperModel}
                    onChange={(e) => setMediaForm((p) => ({ ...p, whisperModel: e.target.value }))}
                  />
                </label>
                <label style={{ ...styles.col, flex: '1 1 240px' }}>
                  <span>Whisper 命令或路径</span>
                  <input
                    style={styles.input}
                    value={mediaForm.whisperCommand}
                    onChange={(e) => setMediaForm((p) => ({ ...p, whisperCommand: e.target.value }))}
                  />
                </label>
              </div>
            )}
            {mediaForm.backend === 'openai-compatible' && (
              <div style={styles.row}>
                <label style={{ ...styles.col, flex: '2 1 280px' }}>
                  <span>自定义转写接口 URL（留空默认 OpenAI）</span>
                  <input
                    style={styles.input}
                    placeholder="https://api.openai.com/v1/audio/transcriptions"
                    value={mediaForm.customBaseUrl}
                    onChange={(e) => setMediaForm((p) => ({ ...p, customBaseUrl: e.target.value }))}
                  />
                </label>
                <label style={{ ...styles.col, flex: '1 1 180px' }}>
                  <span>转写模型名</span>
                  <input
                    style={styles.input}
                    placeholder="whisper-1"
                    value={mediaForm.customModel}
                    onChange={(e) => setMediaForm((p) => ({ ...p, customModel: e.target.value }))}
                  />
                </label>
              </div>
            )}
            <div style={styles.row}>
              <ActionButton
                label="保存音频转写配置"
                primary
                disabled={anyBusy}
                onClick={() =>
                  void runAction(
                    'media:save',
                    '保存音频转写配置',
                    () =>
                      api.request('/settings/update', {
                        media: {
                          backend: mediaForm.backend,
                          whisperModel: mediaForm.whisperModel,
                          whisperCommand: mediaForm.whisperCommand,
                          customBaseUrl: mediaForm.customBaseUrl,
                          customModel: mediaForm.customModel,
                        },
                      }),
                    true,
                  )
                }
              />
            </div>
          </section>

          <section style={styles.card}>
            <h3 style={{ margin: 0 }}>云端音频 API Key（只写不回显）</h3>
            <p style={styles.muted}>
              密钥以只写方式保存在本机 media-keys.env 中（POSIX 系统设 0600 权限，Windows NTFS 依赖本机用户目录 ACL），保存后接口与页面永不回显明文；也支持通过环境变量（DOUYIN_ASR_API_KEY / XIAOMI_API_KEY / MINIMAX_API_KEY）注入。
            </p>
            <div style={styles.row}>
              {(['openai-compatible', 'mimo', 'minimax'] as const).map((b) => {
                const st = state.media.credentials[b];
                return (
                  <span key={b} style={styles.badge}>
                    {b}：{st.configured ? `已配置（${st.source === 'env' ? '环境变量' : '本机凭据'}）` : '未配置'}
                  </span>
                );
              })}
            </div>
            <div style={styles.row}>
              <select
                style={{ ...styles.input, width: 'auto' }}
                value={mediaForm.credBackend}
                onChange={(e) =>
                  setMediaForm((p) => ({
                    ...p,
                    credBackend: e.target.value as Exclude<MediaBackend, 'local-whisper'>,
                  }))
                }
              >
                <option value="openai-compatible">openai-compatible (DOUYIN_ASR_API_KEY)</option>
                <option value="mimo">mimo (XIAOMI_API_KEY)</option>
                <option value="minimax">minimax (MINIMAX_API_KEY)</option>
              </select>
              <input
                type="password"
                autoComplete="off"
                style={{ ...styles.input, flex: '1 1 260px' }}
                placeholder="粘贴 API Key（保存后立即清空且永不回显）"
                value={mediaForm.credKey}
                onChange={(e) => setMediaForm((p) => ({ ...p, credKey: e.target.value }))}
              />
              <ActionButton
                label="安全保存密钥"
                primary
                disabled={anyBusy || !mediaForm.credKey.trim()}
                onClick={() =>
                  void runAction('media:cred', '安全保存音频 API Key', async () => {
                    await api.request('/media/credentials', {
                      backend: mediaForm.credBackend,
                      apiKey: mediaForm.credKey.trim(),
                    });
                    setMediaForm((p) => ({ ...p, credKey: '' }));
                  })
                }
              />
            </div>
          </section>
        </div>
      )}

      {tab === 'model' && (
        <div style={styles.col}>
          <section style={styles.card}>
            <div style={styles.row}>
              <h3 style={{ margin: 0, flex: 1 }}>DSH 主模型路由</h3>
              <ActionButton
                label="测试连通"
                disabled={!modelConfigured || isBusy('testModel')}
                onClick={() =>
                  void runAction('testModel', '测试模型连通', async () => {
                    const res = await api.request<{ ok?: boolean; message?: string; error?: string; latencyMs?: number }>(
                      '/models/test',
                      {},
                    );
                    const ok = res?.ok !== false;
                    setModelTestStatus({
                      ok,
                      message: res?.message || res?.error || (ok ? `响应正常${res?.latencyMs ? `（${res.latencyMs}ms）` : ''}` : '连通失败'),
                    });
                  })
                }
              />
              <ActionButton
                label="刷新模型目录"
                disabled={isBusy('refreshModels')}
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
            <div style={styles.row}>
              <label style={{ ...styles.col, flex: '0 0 220px' }}>
                <span>每次生成候选条数（1–3）</span>
                <input
                  type="number"
                  min={1}
                  max={3}
                  style={styles.input}
                  value={styleForm.candidatesPerRequest}
                  onChange={(e) => setStyleForm((p) => ({ ...p, candidatesPerRequest: e.target.value }))}
                />
              </label>
              <label style={{ ...styles.col, flex: '1 1 260px' }}>
                <span>默认分享对象 / 场景</span>
                <input
                  style={styles.input}
                  placeholder="例如：好友私信 / 摄影交流群"
                  value={styleForm.defaultShareAudience}
                  onChange={(e) => setStyleForm((p) => ({ ...p, defaultShareAudience: e.target.value }))}
                />
              </label>
            </div>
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
                disabled={anyBusy}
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
                disabled={anyBusy}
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
                {diagnostics.repairableActions?.length > 0 && (
                  <div style={styles.row}>
                    {diagnostics.repairableActions.map((act) => (
                      <ActionButton
                        key={act.id}
                        label={`一键修复：${act.label}`}
                        disabled={anyBusy}
                        onClick={() =>
                          void runAction(`repair:${act.id}`, act.label, async () => {
                            const res = await api.request<{ after: DiagnosticsReport; message: string }>(
                              '/diagnostics/repair',
                              { reportId: diagnostics.reportId, action: act.id },
                            );
                            if (res.after) setDiagnostics(res.after);
                          })
                        }
                      />
                    ))}
                  </div>
                )}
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
