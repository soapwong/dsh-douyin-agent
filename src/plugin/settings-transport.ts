import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  DraftKind,
  DraftStatus,
  DshConnectionService,
  DshCordisContext,
  DshCordisFiber,
  DshWebRoute,
  MediaBackend,
} from '../types.js';
import type { SettingsPatch, SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString } from '../config/paths.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import { canonicalDouyinVideoUrl } from '../browser/douyin-helpers.js';
import type { LlmBridge } from '../services/llm-bridge.js';
import type { PersonaStore } from '../services/persona-store.js';
import type { MemoryStore } from '../services/memory-store.js';
import type { MediaService } from '../services/media-service.js';
import type { AutoCommentService } from '../services/comment-service.js';
import type { ChatShareService } from '../services/chat-share-service.js';
import type { NotesStore } from '../services/notes-store.js';
import type { DraftStore } from '../services/draft-store.js';
import type { ReportService } from '../services/report-service.js';
import type { WatchEngine } from '../services/watch-engine.js';
import type { DiagnosticsService } from '../services/diagnostics-service.js';

export const SETTINGS_API_PREFIX = '/api/douyin-agent';
export const SETTINGS_RPC_CHANNEL = '/douyin-agent-settings';
export const CSRF_HEADER = 'x-douyin-csrf-token';
const MAX_BODY_BYTES = 262_144;

const GET_ROUTES = new Set(['/state', '/notes', '/notes/read', '/reports/read']);
const POST_ROUTES = new Set([
  '/settings/update',
  '/models/refresh',
  '/models/test',
  '/persona/save',
  '/memory/remember',
  '/memory/delete',
  '/media/credentials',
  '/browser/open',
  '/watch/start',
  '/watch/stop',
  '/watch/clear-block',
  '/notes/list',
  '/notes/delete',
  '/drafts/generate',
  '/drafts/update',
  '/drafts/delete',
  '/drafts/assist-fill',
  '/comments/resolve',
  '/friends/contacts',
  '/friends/start',
  '/friends/stop',
  '/friends/unpause',
  '/friends/share-resolve',
  '/friends/forward',
  '/reports/generate',
  '/diagnostics',
  '/diagnostics/repair',
]);

export interface SettingsApiDeps {
  settingsStore: SettingsStore;
  ledger: UsageLedger;
  getBrowser: () => DouyinBrowserAdapter;
  llmBridge: LlmBridge;
  personaStore: PersonaStore;
  memoryStore: MemoryStore;
  mediaService: MediaService;
  commentService: AutoCommentService;
  chatShareService: ChatShareService;
  notesStore: NotesStore;
  draftStore: DraftStore;
  reportService: ReportService;
  watchEngine: WatchEngine;
  diagnosticsService: DiagnosticsService;
}

export interface ApiDispatchOutcome {
  status: number;
  body: Record<string, unknown>;
}

export class SettingsApiController {
  private readonly deps: SettingsApiDeps;
  private readonly csrfToken = randomBytes(24).toString('hex');

  constructor(deps: SettingsApiDeps) {
    this.deps = deps;
  }

  getCsrfToken(): string {
    return this.csrfToken;
  }

  private verifyCsrf(token: string | null | undefined): boolean {
    return typeof token === 'string' && token.length > 0 && token === this.csrfToken;
  }

  async dispatch(options: {
    method: 'GET' | 'POST';
    pathWithQuery: string;
    body?: Record<string, unknown>;
    token?: string | null;
    signal?: AbortSignal;
  }): Promise<ApiDispatchOutcome> {
    const parsedUrl = new URL(options.pathWithQuery, 'http://localhost');
    const pathname = parsedUrl.pathname;

    if (options.method === 'GET' && !GET_ROUTES.has(pathname)) {
      return { status: 404, body: { error: `未知的只读设置接口：${pathname}` } };
    }
    if (options.method === 'POST' && !POST_ROUTES.has(pathname)) {
      return { status: 404, body: { error: `未知的写入设置接口：${pathname}` } };
    }
    if (options.method === 'POST' && !this.verifyCsrf(options.token)) {
      return { status: 403, body: { error: '设置会话令牌无效，请先刷新状态后重试。' } };
    }

    const input = options.body ?? {};
    const signal = options.signal;

    try {
      if (options.method === 'GET' && pathname === '/state') {
        const settings = this.deps.settingsStore.get();
        const browser = this.deps.getBrowser();
        const cachedState = browser.getLastState?.() ?? null;
        const browserState = browser.isOpen()
          ? (cachedState ?? {
              browserOpen: true,
              url: '',
              pageTitle: '',
              pageKind: 'unknown' as const,
              video: null,
              imagePost: null,
              liveRoomId: null,
              searchResults: [],
              gate: { loginRequired: false, verificationRequired: false, privateChatVisible: false },
              unsupportedPage: false,
              observedAt: new Date().toISOString(),
            })
          : {
              browserOpen: false,
              url: '',
              pageTitle: '',
              pageKind: 'unknown' as const,
              video: null,
              imagePost: null,
              liveRoomId: null,
              searchResults: cachedState?.searchResults ?? [],
              gate: { loginRequired: false, verificationRequired: false, privateChatVisible: false },
              unsupportedPage: false,
              observedAt: cachedState?.observedAt ?? new Date().toISOString(),
            };
        const modelCatalog = await this.deps.llmBridge.getCatalog(signal);
        const today = shanghaiDateString();
        const commentState = this.deps.commentService.state();
        const friendState = this.deps.chatShareService.state();
        const watchState = this.deps.watchEngine.state();
        const profileInitialized = Boolean(
          (cachedState as { profileInitialized?: boolean } | null)?.profileInitialized ??
            browser.isProfileInitialized?.() ??
            false,
        );
        const pendingReceipts =
          (commentState.needsReview?.length ?? 0) +
          (friendState.shareNeedsReview?.length ?? 0);
        const readiness = {
          browserReady: Boolean(
            browserState.browserOpen &&
              !browserState.gate.loginRequired &&
              !browserState.gate.verificationRequired,
          ),
          profileInitialized,
          modelConfigured: Boolean(modelCatalog.configured),
          supportsImages: modelCatalog.supportsImages,
          blockedReason: watchState.blockedReason || browserState.gate.message || null,
          pendingReceipts,
        };
        return {
          status: 200,
          body: {
            token: this.csrfToken,
            today,
            settings,
            browser: browserState,
            modelCatalog,
            readiness,
            persona: this.deps.personaStore.snapshot(20),
            memories: this.deps.memoryStore.recall(undefined, 20),
            media: this.deps.mediaService.status(),
            autoComments: commentState,
            friends: friendState,
            watch: watchState,
            scheduleWindow: isWithinScheduleWindows(settings.schedule),
            quota: this.deps.ledger.checkQuota(settings.schedule),
            usage: {
              today: this.deps.ledger.today(),
              inFlight: this.deps.ledger.inFlight(),
            },
            notes: this.deps.notesStore.list({ limit: 40 }),
            drafts: this.deps.draftStore.list({ limit: 60 }),
            reports: {
              today,
              availableDates: this.deps.reportService.listAvailableDates(),
            },
          },
        };
      }

      if (options.method === 'GET' && pathname === '/notes') {
        const query = parsedUrl.searchParams.get('query') || undefined;
        const tag = parsedUrl.searchParams.get('tag') || undefined;
        const date = parsedUrl.searchParams.get('date') || undefined;
        const limitRaw = parsedUrl.searchParams.get('limit');
        const limit = limitRaw && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined;
        const listFn = this.deps.notesStore.list.bind(this.deps.notesStore) as (opts: {
          query?: string;
          tag?: string;
          date?: string;
          limit?: number;
        }) => ReturnType<typeof this.deps.notesStore.list>;
        let notes = listFn({ query, tag, date, limit });
        if (tag && tag.trim()) {
          const needle = tag.trim().replace(/^#/, '').toLowerCase();
          notes = notes.filter((n) => n.tags.some((t) => t.toLowerCase() === needle || t.toLowerCase().includes(needle)));
        }
        return { status: 200, body: { count: notes.length, notes } };
      }

      if (options.method === 'GET' && pathname === '/notes/read') {
        const id = parsedUrl.searchParams.get('id') || '';
        if (!id) return { status: 400, body: { error: '缺少笔记 id。' } };
        const found = this.deps.notesStore.readMarkdown(id);
        if (!found) return { status: 404, body: { error: `未找到结构化笔记：${id}` } };
        return { status: 200, body: found };
      }

      if (options.method === 'GET' && pathname === '/reports/read') {
        const date = parsedUrl.searchParams.get('date') || shanghaiDateString();
        return { status: 200, body: this.deps.reportService.read(date) };
      }

      if (pathname === '/settings/update') {
        const patch = input as SettingsPatch;
        const updated = this.deps.settingsStore.update(patch);
        if (typeof patch.switches?.silentWatch === 'boolean') {
          await this.deps
            .getBrowser()
            .applySilentMode(patch.switches.silentWatch, { minimizeWindow: patch.switches.silentWatch, signal })
            .catch(() => {});
        }
        if (patch.switches?.friendInteractions === false || updated.friendPolicy.allowlist.length === 0) {
          this.deps.chatShareService.stop();
        }
        return { status: 200, body: { settings: updated } };
      }

      if (pathname === '/models/refresh') {
        const modelCatalog = await this.deps.llmBridge.getCatalog(signal, { force: true });
        return { status: 200, body: { modelCatalog } };
      }

      if (pathname === '/models/test') {
        const provider = typeof input.provider === 'string' && input.provider.trim() ? input.provider.trim() : undefined;
        const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
        const route = this.deps.llmBridge.resolveRoute({ provider, model });
        if (!route.provider || !route.model) {
          return {
            status: 200,
            body: { ok: false, provider: route.provider, model: route.model, error: '尚未选择模型提供商或模型名称。' },
          };
        }
        const started = Date.now();
        const probeController = new AbortController();
        const timeoutId = setTimeout(() => probeController.abort(new Error('模型连通性探测超时（20秒）。')), 20_000);
        const onOuterAbort = () => probeController.abort(signal?.reason);
        signal?.addEventListener('abort', onOuterAbort, { once: true });
        try {
          const probe = await this.deps.llmBridge.generateText({
            system: '你是连通性探测助手，只需简短回复 OK。',
            prompt: '请回复 OK',
            maxTokens: 16,
            overrideRoute: { provider: route.provider, model: route.model },
            signal: probeController.signal,
          });
          return {
            status: 200,
            body: {
              ok: true,
              provider: route.provider,
              model: route.model,
              modelKey: probe.modelKey,
              latencyMs: Date.now() - started,
              reply: probe.text.slice(0, 80),
            },
          };
        } catch (err) {
          return {
            status: 200,
            body: {
              ok: false,
              provider: route.provider,
              model: route.model,
              latencyMs: Date.now() - started,
              error: err instanceof Error ? err.message : String(err),
            },
          };
        } finally {
          clearTimeout(timeoutId);
          signal?.removeEventListener('abort', onOuterAbort);
        }
      }

      if (pathname === '/persona/save') {
        const md = typeof input.roleCardMarkdown === 'string' ? input.roleCardMarkdown : '';
        const saved = this.deps.personaStore.saveRoleCard(md);
        return { status: 200, body: { roleCardMarkdown: saved } };
      }

      if (pathname === '/memory/remember') {
        const content = typeof input.content === 'string' ? input.content : '';
        const kind = typeof input.kind === 'string' ? input.kind : 'general';
        const item = this.deps.memoryStore.remember(content, kind);
        return { status: 200, body: { item } };
      }

      if (pathname === '/memory/delete') {
        const id = typeof input.id === 'string' ? input.id : '';
        if (!id) return { status: 400, body: { error: '缺少记忆 id。' } };
        return { status: 200, body: { deleted: this.deps.memoryStore.delete(id) } };
      }

      if (pathname === '/media/credentials') {
        const backend = String(input.backend || '') as MediaBackend;
        if (backend !== 'openai-compatible' && backend !== 'mimo' && backend !== 'minimax') {
          return { status: 400, body: { error: `不支持保存该音频后端密钥：${backend}` } };
        }
        const apiKey = typeof input.apiKey === 'string' ? input.apiKey : '';
        const res = this.deps.mediaService.saveCredential(backend, apiKey);
        return { status: 200, body: { ...res, media: this.deps.mediaService.status() } };
      }

      if (pathname === '/browser/open') {
        this.deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
        const res = await this.deps.getBrowser().openBrowser(signal);
        if (!res.state.gate.loginRequired && !res.state.gate.verificationRequired) {
          this.deps.watchEngine.clearBlock?.();
        }
        return { status: 200, body: res };
      }

      if (pathname === '/watch/start') {
        const maxVideos = typeof input.maxVideos === 'number' ? input.maxVideos : undefined;
        const ignoreWindow = input.ignoreWindow === true;
        const opts = {
          trigger: 'manual' as const,
          maxVideos,
          ignoreWindow,
        };
        const engine = this.deps.watchEngine as unknown as {
          startBackground?: (o: typeof opts) => unknown;
        };
        if (typeof engine.startBackground === 'function') {
          engine.startBackground(opts);
        } else {
          void this.deps.watchEngine.runOnce(opts).catch(() => {});
        }
        return { status: 200, body: { ok: true, watch: this.deps.watchEngine.state() } };
      }

      if (pathname === '/watch/stop') {
        return { status: 200, body: { watch: await this.deps.watchEngine.stop() } };
      }

      if (pathname === '/watch/clear-block') {
        const browser = this.deps.getBrowser();
        const state = await browser.getState(signal);
        if (state.gate.loginRequired || state.gate.verificationRequired) {
          return {
            status: 200,
            body: {
              cleared: false,
              browser: state,
              watch: this.deps.watchEngine.state(),
              message: state.gate.message || '当前仍检测到登录或安全验证，请在专用浏览器窗口手动完成后重试。',
            },
          };
        }
        if (this.deps.settingsStore.get().switches.silentWatch) {
          await browser.applySilentMode(true, { minimizeWindow: true, signal }).catch(() => {});
        }
        this.deps.watchEngine.clearBlock();
        return {
          status: 200,
          body: {
            cleared: true,
            browser: state,
            watch: this.deps.watchEngine.state(),
          },
        };
      }

      if (pathname === '/notes/list') {
        const query = typeof input.query === 'string' && input.query.trim() ? input.query.trim() : undefined;
        const tag = typeof input.tag === 'string' && input.tag.trim() ? input.tag.trim() : undefined;
        const date = typeof input.date === 'string' && input.date.trim() ? input.date.trim() : undefined;
        const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? input.limit : undefined;
        const listFn = this.deps.notesStore.list.bind(this.deps.notesStore) as (opts: {
          query?: string;
          tag?: string;
          date?: string;
          limit?: number;
        }) => ReturnType<typeof this.deps.notesStore.list>;
        let notes = listFn({ query, tag, date, limit });
        if (tag) {
          const needle = tag.replace(/^#/, '').toLowerCase();
          notes = notes.filter((n) => n.tags.some((t) => t.toLowerCase() === needle || t.toLowerCase().includes(needle)));
        }
        return { status: 200, body: { count: notes.length, notes } };
      }

      if (pathname === '/notes/delete') {
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        if (!id) return { status: 400, body: { error: '缺少笔记 id。' } };
        const store = this.deps.notesStore as unknown as { deleteNote?: (noteId: string) => boolean };
        if (typeof store.deleteNote !== 'function') {
          return { status: 400, body: { error: '当前笔记存储未实现删除功能。' } };
        }
        const deleted = store.deleteNote(id);
        return { status: 200, body: { deleted: Boolean(deleted) } };
      }

      if (pathname === '/drafts/generate') {
        const kind = String(input.kind || 'comment') as DraftKind;
        if (!['comment', 'reply', 'share'].includes(kind)) {
          return { status: 400, body: { error: '无效的草稿类型。' } };
        }
        const browser = this.deps.getBrowser();
        const st = browser.getLastState();
        const videoId = st?.video?.id ?? st?.imagePost?.id;
        if (!st || !videoId) {
          return { status: 400, body: { error: '当前专用浏览器未识别到正在观看的抖音作品，请先打开或观察一条视频。' } };
        }
        const comments = browser.getLastComments(videoId);
        let frames: Awaited<ReturnType<typeof browser.captureScreenshot>>['frames'] = [];
        if (
          browser.isOpen() &&
          !st.gate.loginRequired &&
          !st.gate.verificationRequired &&
          !st.gate.privateChatVisible
        ) {
          const shot = await browser.captureScreenshot(signal).catch(() => null);
          if (
            shot &&
            !shot.state.gate.loginRequired &&
            !shot.state.gate.verificationRequired &&
            !shot.state.gate.privateChatVisible
          ) {
            frames = shot.frames;
          }
        }
        const draft = await this.deps.draftStore.createDraft({
          kind,
          video: {
            videoId,
            title: st.video?.title || st.imagePost?.title || '(无标题作品)',
            author: st.video?.author || st.imagePost?.author || '未知作者',
            url: st.video?.url || st.imagePost?.url || canonicalDouyinVideoUrl(videoId),
            tags: st.video?.tags ?? [],
            comments,
          },
          frames: frames.length > 0 ? frames : undefined,
          targetComment:
            kind === 'reply' && typeof input.targetCommentText === 'string' && input.targetCommentText.trim()
              ? { commentId: 'ui', author: '评论用户', content: input.targetCommentText.trim() }
              : kind === 'reply'
                ? comments[0]
                : undefined,
          shareAudience: typeof input.shareAudience === 'string' ? input.shareAudience : undefined,
          customInstruction: typeof input.instruction === 'string' ? input.instruction : undefined,
          signal,
        });
        return { status: 200, body: { draft } };
      }

      if (pathname === '/drafts/update') {
        const id = String(input.id || '');
        if (!id) return { status: 400, body: { error: '缺少草稿 id。' } };
        const updated = this.deps.draftStore.updateDraft(id, {
          selectedText: typeof input.selectedText === 'string' ? input.selectedText : undefined,
          status: typeof input.status === 'string' ? (input.status as DraftStatus) : undefined,
          notes: typeof input.notes === 'string' ? input.notes : undefined,
        });
        return { status: 200, body: { draft: updated } };
      }

      if (pathname === '/drafts/delete') {
        const id = String(input.id || '');
        if (!id) return { status: 400, body: { error: '缺少草稿 id。' } };
        return { status: 200, body: { deleted: this.deps.draftStore.deleteDraft(id) } };
      }

      if (pathname === '/drafts/assist-fill') {
        this.deps.settingsStore.assertFeatureEnabled('assistFillComment', '人工确认辅助填入评论框');
        this.deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
        const id = String(input.id || '');
        const draft = this.deps.draftStore.getById(id);
        if (!draft) return { status: 404, body: { error: `未找到草稿：${id}` } };
        const text = typeof input.text === 'string' && input.text.trim() ? input.text.trim() : draft.selectedText;
        const fillResult = await this.deps.getBrowser().assistFillComment({ text, signal });
        if (fillResult.filled) {
          this.deps.draftStore.updateDraft(id, { status: 'applied', selectedText: text });
        }
        return { status: 200, body: fillResult };
      }

      if (pathname === '/comments/resolve') {
        const operationId = typeof input.operationId === 'string' ? input.operationId : '';
        const outcome = input.outcome === 'confirmed' ? 'confirmed' : input.outcome === 'not-sent' ? 'not-sent' : null;
        if (!operationId || !outcome) {
          return { status: 400, body: { error: '请提供有效的 operationId 与核对结论（confirmed / not-sent）。' } };
        }
        const receipt = this.deps.commentService.resolveReceipt(operationId, outcome);
        return { status: 200, body: { receipt, autoComments: this.deps.commentService.state() } };
      }

      if (pathname === '/friends/contacts') {
        const res = await this.deps.chatShareService.discoverContacts(signal);
        return { status: 200, body: { ...res, friends: this.deps.chatShareService.state() } };
      }

      if (pathname === '/friends/start') {
        return { status: 200, body: { friends: this.deps.chatShareService.start() } };
      }

      if (pathname === '/friends/stop') {
        return { status: 200, body: { friends: this.deps.chatShareService.stop() } };
      }

      if (pathname === '/friends/unpause') {
        const recipientId = typeof input.recipientId === 'string' ? input.recipientId : '';
        if (!recipientId) return { status: 400, body: { error: '缺少 recipientId。' } };
        this.deps.chatShareService.unpauseContact(recipientId);
        return { status: 200, body: { friends: this.deps.chatShareService.state() } };
      }

      if (pathname === '/friends/share-resolve') {
        const operationId = typeof input.operationId === 'string' ? input.operationId : '';
        const outcome = input.outcome === 'confirmed' ? 'confirmed' : input.outcome === 'not-sent' ? 'not-sent' : null;
        if (!operationId || !outcome) {
          return { status: 400, body: { error: '请提供有效的 operationId 与核对结论（confirmed / not-sent）。' } };
        }
        const receipt = this.deps.chatShareService.resolveShareReceipt(operationId, outcome);
        return { status: 200, body: { receipt, friends: this.deps.chatShareService.state() } };
      }

      if (pathname === '/friends/forward') {
        const recipientId = typeof input.recipientId === 'string' ? input.recipientId : '';
        if (!recipientId) return { status: 400, body: { error: '请选择许可名单中的目标好友或群聊。' } };
        const res = await this.deps.chatShareService.forwardVideo({
          recipientId,
          videoId: typeof input.videoId === 'string' ? input.videoId : undefined,
          url: typeof input.url === 'string' ? input.url : undefined,
          videoTitle: typeof input.videoTitle === 'string' ? input.videoTitle : undefined,
          autonomous: false,
          signal,
        });
        return { status: 200, body: { ...res, friends: this.deps.chatShareService.state() } };
      }

      if (pathname === '/reports/generate') {
        const date = typeof input.date === 'string' && input.date ? input.date : shanghaiDateString();
        return { status: 200, body: this.deps.reportService.generate({ date, force: input.force === true }) };
      }

      if (pathname === '/diagnostics') {
        return { status: 200, body: { report: await this.deps.diagnosticsService.run(signal) } };
      }

      if (pathname === '/diagnostics/repair') {
        const reportId = typeof input.reportId === 'string' ? input.reportId : '';
        const action = input.action === 'reapply_silent' ? 'reapply_silent' : null;
        if (!reportId || !action) {
          return { status: 400, body: { error: '请提供有效的自检报告编号与修复动作。' } };
        }
        const res = await this.deps.diagnosticsService.repair(reportId, action, signal);
        return { status: 200, body: res };
      }

      return { status: 404, body: { error: '接口不存在。' } };
    } catch (error) {
      return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  }
}

function isAllowedOrigin(requestOrigin: string | undefined, requestHost: string | undefined): boolean {
  if (!requestOrigin) return true;
  try {
    const parsed = new URL(requestOrigin);
    if (['dsh-app:', 'dsh:'].includes(parsed.protocol) && parsed.hostname === 'app') return true;
    if (['http:', 'https:'].includes(parsed.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      if (!requestHost) return true;
      return parsed.host === requestHost || ['localhost', '127.0.0.1', '[::1]'].includes(requestHost.split(':')[0] || '');
    }
    return false;
  } catch {
    return false;
  }
}

async function readNodeJson(req: IncomingMessage): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) return { ok: false, status: 413, error: '请求体过大。' };
    chunks.push(buf);
  }
  if (total === 0) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: '请求体必须是 JSON 对象。' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: '无法解析 JSON 请求体。' };
  }
}

export function createWebServerRoute(controller: SettingsApiController): DshWebRoute {
  return {
    kind: 'prefix',
    path: SETTINGS_API_PREFIX,
    async handler(req: IncomingMessage, res: ServerResponse) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const secFetch = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : '';
      if (!isAllowedOrigin(origin, host) || secFetch === 'cross-site') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '拒绝跨来源访问设置接口。' }));
        return;
      }
      const method = req.method === 'POST' ? 'POST' : req.method === 'GET' ? 'GET' : null;
      if (!method) {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '不支持的 HTTP 方法。' }));
        return;
      }
      const rawUrl = req.url || '';
      const subPath = rawUrl.startsWith(SETTINGS_API_PREFIX) ? rawUrl.slice(SETTINGS_API_PREFIX.length) : rawUrl;
      let body: Record<string, unknown> | undefined;
      if (method === 'POST') {
        const parsed = await readNodeJson(req);
        if (!parsed.ok) {
          res.writeHead(parsed.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: parsed.error }));
          return;
        }
        body = parsed.value;
      }
      const tokenHeader = req.headers[CSRF_HEADER];
      const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      const outcome = await controller.dispatch({ method, pathWithQuery: subPath || '/', body, token });
      res.writeHead(outcome.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify(outcome.body));
    },
  };
}

export function createConnectionFetchHandler(controller: SettingsApiController): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${SETTINGS_API_PREFIX}/`)) {
      return Response.json({ error: '设置地址不存在。' }, { status: 404 });
    }
    const local = ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    const desktop = ['dsh-app:', 'dsh:'].includes(url.protocol) && url.hostname === 'app';
    const origin = request.headers.get('origin') ?? undefined;
    if ((!local && !desktop) || !isAllowedOrigin(origin, url.host)) {
      return Response.json({ error: '拒绝跨来源访问设置接口。' }, { status: 403 });
    }
    const method = request.method === 'POST' ? 'POST' : request.method === 'GET' ? 'GET' : null;
    if (!method) return Response.json({ error: '不支持的 HTTP 方法。' }, { status: 405 });
    let body: Record<string, unknown> | undefined;
    if (method === 'POST') {
      const text = await request.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return Response.json({ error: '请求体过大。' }, { status: 413 });
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Response.json({ error: '请求体必须是 JSON 对象。' }, { status: 400 });
          body = parsed as Record<string, unknown>;
        } catch {
          return Response.json({ error: '无法解析 JSON 请求体。' }, { status: 400 });
        }
      } else {
        body = {};
      }
    }
    const outcome = await controller.dispatch({
      method,
      pathWithQuery: url.pathname.slice(SETTINGS_API_PREFIX.length) + url.search,
      body,
      token: request.headers.get(CSRF_HEADER),
      signal: request.signal,
    });
    return Response.json(outcome.body, {
      status: outcome.status,
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  };
}

export function createRpcWebRoute(connection: DshConnectionService, controller: SettingsApiController): DshWebRoute {
  return {
    kind: 'prefix',
    path: SETTINGS_RPC_CHANNEL,
    async handler(req: IncomingMessage, res: ServerResponse) {
      const admission =
        typeof connection.admit === 'function'
          ? connection.admit(req)
          : { rejection: connection.requestRejection?.(req) };
      if (admission.rejection !== undefined) {
        res.writeHead(admission.rejection);
        res.end('unauthorized');
        return;
      }
      if (admission.peer?.principal && admission.peer.principal.kind !== 'owner') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '只允许宿主所有者访问设置。' }));
        return;
      }
      if (req.method !== 'POST' || (req.url || '').split('?')[0] !== `${SETTINGS_RPC_CHANNEL}/request`) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const parsed = await readNodeJson(req);
      if (!parsed.ok) {
        res.writeHead(parsed.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: parsed.error }));
        return;
      }
      const msg = parsed.value;
      const payload = (msg.payload ?? {}) as { path?: string; input?: Record<string, unknown>; token?: string };
      if (msg.type !== 'client-request' || msg.method !== 'request' || typeof msg.rpcId !== 'string') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 RPC 请求。' }));
        return;
      }
      const outcome = await controller.dispatch({
        method: payload.input !== undefined ? 'POST' : 'GET',
        pathWithQuery: String(payload.path || '/state'),
        body: payload.input,
        token: payload.token,
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: outcome } }));
    },
  };
}

export function bindSettingsTransport(
  ctx: DshCordisContext,
  controller: SettingsApiController,
): {
  status: () => { webServer: boolean; connectionFetch: boolean; connectionRpc: boolean };
  dispose: () => Promise<void>;
  ready: () => Promise<void>;
} {
  const fibers: DshCordisFiber[] = [];
  const state = { webServer: false, connectionFetch: false, connectionRpc: false };

  if (typeof ctx.inject === 'function') {
    fibers.push(
      ctx.inject(['webServer'], (owner) => {
        if (!owner.webServer?.register) return;
        state.webServer = true;
        owner.effect?.(() => owner.webServer!.register(createWebServerRoute(controller)));
      }),
    );
    fibers.push(
      ctx.inject(['connection'], (owner) => {
        const fetchReg = owner.connection?.fetch?.register;
        if (typeof fetchReg !== 'function') return;
        state.connectionFetch = true;
        const handler = createConnectionFetchHandler(controller);
        const disposers: Array<(() => void) | void> = [];
        for (const p of GET_ROUTES) {
          disposers.push(fetchReg({ path: SETTINGS_API_PREFIX + p, methods: ['GET'], requestBody: 'buffered', fetch: handler }));
        }
        for (const p of POST_ROUTES) {
          disposers.push(fetchReg({ path: SETTINGS_API_PREFIX + p, methods: ['POST'], requestBody: 'buffered', fetch: handler }));
        }
        owner.effect?.(() => () => {
          for (const d of disposers) d?.();
        });
      }),
    );
    fibers.push(
      ctx.inject(['connection', 'webServer'], (owner) => {
        if (!owner.connection || !owner.webServer?.register) return;
        state.connectionRpc = true;
        owner.effect?.(() => owner.webServer!.register(createRpcWebRoute(owner.connection!, controller)));
      }),
    );
  }

  return {
    status: () => ({ ...state }),
    async ready() {
      const has = (s: string) => {
        try {
          return Boolean(ctx.get?.(s));
        } catch {
          return false;
        }
      };
      if (has('webServer')) await fibers[0]?.await?.();
      if (has('connection')) await fibers[1]?.await?.();
      if (has('connection') && has('webServer')) await fibers[2]?.await?.();
    },
    async dispose() {
      await Promise.all(fibers.map((f) => f.dispose()));
    },
  };
}
