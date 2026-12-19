import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DouyinComment, DouyinPageState, DshLlmService, GateStatus } from '../src/types.js';
import { ensureRuntimeDirectories, resolveRuntimePaths } from '../src/config/paths.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { UsageLedger } from '../src/config/usage-ledger.js';
import { LlmBridge } from '../src/services/llm-bridge.js';
import { PersonaStore } from '../src/services/persona-store.js';
import { MemoryStore } from '../src/services/memory-store.js';
import { MediaService } from '../src/services/media-service.js';
import { AutoCommentService } from '../src/services/comment-service.js';
import { ChatShareService } from '../src/services/chat-share-service.js';
import { NotesStore } from '../src/services/notes-store.js';
import { DraftStore } from '../src/services/draft-store.js';
import { ReportService } from '../src/services/report-service.js';
import { WatchEngine } from '../src/services/watch-engine.js';
import { DiagnosticsService } from '../src/services/diagnostics-service.js';
import { StoryboardService } from '../src/services/storyboard-service.js';
import {
  computeChatMessageId,
  DouyinSession,
  type DouyinBrowserAdapter,
} from '../src/browser/douyin-session.js';
import { SettingsApiController } from '../src/plugin/settings-transport.js';
import {
  createDouyinToolDefinitions,
  DOUYIN_TOOL_SPECS,
  validateToolArgs,
} from '../src/plugin/tool-registry.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePageState(overrides: Partial<DouyinPageState> = {}): DouyinPageState {
  const gate: GateStatus = { loginRequired: false, verificationRequired: false, privateChatVisible: false };
  return {
    browserOpen: true,
    url: 'https://www.douyin.com/video/7500000000000000001',
    pageTitle: '抖音测试',
    pageKind: 'video',
    video: {
      id: '7500000000000000001',
      url: 'https://www.douyin.com/video/7500000000000000001',
      title: '测试视频',
      author: '测试作者',
      tags: ['测试'],
      time: 3,
      duration: 30,
      paused: false,
      muted: true,
      ended: false,
      readyState: 4,
      width: 720,
      height: 1280,
    },
    imagePost: null,
    liveRoomId: null,
    searchResults: [],
    gate,
    unsupportedPage: false,
    observedAt: new Date().toISOString(),
    ...overrides,
  };
}

function createFakeBrowser(overrides: Partial<DouyinBrowserAdapter> = {}): DouyinBrowserAdapter {
  const state = makePageState();
  const gate = state.gate;
  return {
    isOpen: () => true,
    openBrowser: async () => ({ opened: true, state, message: 'ok' }),
    getState: async () => state,
    getLastState: () => ({ ...state, profileInitialized: false }),
    getLastComments: () => [],
    isProfileInitialized: () => false,
    search: async ({ query }) => ({ query, state, results: [] }),
    openVideo: async () => ({ state }),
    nextVideo: async () => ({ changed: false, previousId: state.video!.id, currentId: state.video!.id, state }),
    previousVideo: async () => ({ changed: false, previousId: state.video!.id, currentId: state.video!.id, state }),
    play: async () => ({ state }),
    pause: async () => ({ state }),
    observe: async () => ({ state, frames: [], watchedSeconds: 3, playbackProgressed: true, observationSummary: 'ok' }),
    captureScreenshot: async () => ({ state, frames: [] }),
    readComments: async () => ({ videoId: state.video!.id, gate, comments: [] }),
    assistFillComment: async () => ({ filled: true, submitted: false as const, gate, message: 'ok' }),
    submitPublicComment: async () => ({ outcome: 'confirmed', gate, message: 'ok' }),
    forwardVideoCard: async () => ({ outcome: 'confirmed', gate, message: 'ok' }),
    composeStoryboard: async () => null,
    recordVideoAudio: async () => ({
      audioBase64: '',
      mimeType: 'audio/webm',
      durationSec: 1,
      videoId: state.video!.id,
      gate,
    }),
    listChatContacts: async () => ({ gate, contacts: [] }),
    readChatMessages: async () => ({ gate, found: false, messages: [] }),
    sendChatReply: async () => ({ outcome: 'confirmed', gate, message: 'ok' }),
    applySilentMode: async (silent) => ({ applied: true, silent, minimized: silent, windowState: silent ? 'minimized' : 'normal', message: 'ok' }),
    close: async () => {},
    ...overrides,
  };
}

function createHarness(options: {
  browser?: DouyinBrowserAdapter;
  llm?: DshLlmService;
  configureModel?: boolean;
} = {}) {
  const root = makeTempDir('douyin-v021-transport-');
  const paths = resolveRuntimePaths(root);
  ensureRuntimeDirectories(paths);

  const settingsStore = new SettingsStore(paths.settingsFile);
  if (options.configureModel !== false) {
    settingsStore.update({ model: { provider: 'openai', model: 'gpt-4o-mini' } });
  }
  const ledger = new UsageLedger(paths.ledgerFile);
  const browser = options.browser ?? createFakeBrowser();
  const llmBridge = new LlmBridge({
    getLlm: () => options.llm,
    getAttachments: () => undefined,
    settingsStore,
    ledger,
  });
  const personaStore = new PersonaStore(paths);
  const memoryStore = new MemoryStore(paths.memoriesFile);
  const mediaService = new MediaService(paths, settingsStore);
  const commentService = new AutoCommentService({ filePath: paths.commentReceiptsFile, settingsStore, llmBridge });
  const chatShareService = new ChatShareService({
    shareFile: paths.shareReceiptsFile,
    chatFile: paths.chatStateFile,
    settingsStore,
    getBrowser: () => browser,
    llmBridge,
    personaStore,
    memoryStore,
  });
  const notesStore = new NotesStore(paths);
  const draftStore = new DraftStore({ filePath: paths.draftsFile, settingsStore, llmBridge });
  const reportService = new ReportService({ paths, settingsStore, ledger, personaStore, notesStore, draftStore });
  const watchEngine = new WatchEngine({
    paths,
    settingsStore,
    ledger,
    browser,
    llmBridge,
    personaStore,
    notesStore,
    draftStore,
    reportService,
    commentService,
    chatShareService,
  });
  const diagnosticsService = new DiagnosticsService({
    paths,
    settingsStore,
    ledger,
    browser,
    llmBridge,
    watchEngine,
    getTransportStatus: () => ({ webServer: true, connectionFetch: true, connectionRpc: true }),
  });

  const controller = new SettingsApiController({
    settingsStore,
    ledger,
    getBrowser: () => browser,
    llmBridge,
    personaStore,
    memoryStore,
    mediaService,
    commentService,
    chatShareService,
    notesStore,
    draftStore,
    reportService,
    watchEngine,
    diagnosticsService,
  });

  return {
    root,
    paths,
    settingsStore,
    ledger,
    browser,
    llmBridge,
    personaStore,
    memoryStore,
    mediaService,
    commentService,
    chatShareService,
    notesStore,
    draftStore,
    reportService,
    watchEngine,
    diagnosticsService,
    controller,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

describe('v0.2.1 transport & session fixes', () => {
  it('POST /watch/start returns immediately via startBackground without binding request.signal', async () => {
    const h = createHarness();
    try {
      let calledWith: Record<string, unknown> | null = null;
      (h.watchEngine as unknown as { startBackground: (opts: Record<string, unknown>) => unknown }).startBackground = (
        opts,
      ) => {
        calledWith = opts;
        return h.watchEngine.state();
      };

      const reqAbort = new AbortController();
      const res = await h.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/watch/start',
        body: { maxVideos: 10, ignoreWindow: true },
        token: h.controller.getCsrfToken(),
        signal: reqAbort.signal,
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.ok(res.body.watch);
      assert.ok(calledWith);
      assert.equal((calledWith as Record<string, unknown>).maxVideos, 10);
      assert.equal((calledWith as Record<string, unknown>).ignoreWindow, true);
      assert.equal((calledWith as Record<string, unknown>).signal, undefined);
    } finally {
      h.cleanup();
    }
  });

  it('POST /watch/start falls back to fire-and-forget runOnce without request.signal', async () => {
    const h = createHarness();
    try {
      let receivedSignal: AbortSignal | undefined;
      let resolveRun!: () => void;
      const runPromise = new Promise<void>((r) => {
        resolveRun = r;
      });
      (h.watchEngine as unknown as { startBackground?: unknown }).startBackground = undefined;
      h.watchEngine.runOnce = async (opts) => {
        receivedSignal = opts?.signal;
        await runPromise;
        return {
          runId: 'test',
          trigger: 'manual',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          status: 'completed',
          stopReason: 'done',
          watchedCount: 0,
          skippedCount: 0,
          archivedCount: 0,
          invalidDecisions: 0,
          notesSaved: 0,
          draftsCreated: 0,
          commentsPosted: 0,
          sharesSent: 0,
          items: [],
        };
      };

      const reqAbort = new AbortController();
      const res = await h.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/watch/start',
        body: { maxVideos: 3 },
        token: h.controller.getCsrfToken(),
        signal: reqAbort.signal,
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(receivedSignal, undefined);
      reqAbort.abort();
      resolveRun();
    } finally {
      h.cleanup();
    }
  });

  it('GET /state is non-blocking (skips browser.getState) and returns readiness', async () => {
    let getStateCalls = 0;
    const browser = createFakeBrowser({
      getState: async () => {
        getStateCalls += 1;
        throw new Error('must not call blocking getState in GET /state');
      },
      getLastState: () => ({ ...makePageState(), profileInitialized: true }),
    });
    const llm: DshLlmService = {
      listProviders: async () => [{ id: 'openai', name: 'OpenAI' }],
      listModels: async () => [{ id: 'gpt-4o-mini', name: 'GPT-4o mini', provider: 'openai', inputModalities: ['text', 'image'] }],
      resolveModelInfo: async () => ({ id: 'gpt-4o-mini', provider: 'openai', inputModalities: ['text', 'image'] }),
      stream: async function* () {},
    };
    const h = createHarness({ browser, llm });
    try {
      const res = await h.controller.dispatch({ method: 'GET', pathWithQuery: '/state' });
      assert.equal(res.status, 200);
      assert.equal(getStateCalls, 0);
      const readiness = res.body.readiness as Record<string, unknown>;
      assert.equal(readiness.browserReady, true);
      assert.equal(readiness.profileInitialized, true);
      assert.equal(readiness.modelConfigured, true);
      assert.equal(readiness.supportsImages, true);
      assert.equal(readiness.pendingReceipts, 0);
    } finally {
      h.cleanup();
    }
  });

  it('POST /notes/list, GET /notes, and POST /notes/delete work with query/tag/deleteNote', async () => {
    const h = createHarness();
    try {
      const n1 = h.notesStore.saveNote({
        videoId: 'v1',
        title: 'AI 编程实战',
        author: 'A',
        url: 'https://www.douyin.com/video/1',
        kind: 'video',
        tags: ['AI', '编程'],
        summary: '总结一',
      });
      h.notesStore.saveNote({
        videoId: 'v2',
        title: '旅行美食Vlog',
        author: 'B',
        url: 'https://www.douyin.com/video/2',
        kind: 'video',
        tags: ['美食'],
        summary: '总结二',
      });

      const listRes = await h.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/notes/list',
        body: { tag: '编程' },
        token: h.controller.getCsrfToken(),
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.count, 1);
      assert.equal((listRes.body.notes as Array<{ id: string }>)[0]?.id, n1.id);

      const getRes = await h.controller.dispatch({
        method: 'GET',
        pathWithQuery: `/notes?query=${encodeURIComponent('美食')}`,
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.count, 1);

      let deletedId = '';
      (h.notesStore as unknown as { deleteNote: (id: string) => boolean }).deleteNote = (id: string) => {
        deletedId = id;
        return id === n1.id;
      };
      const delRes = await h.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/notes/delete',
        body: { id: n1.id },
        token: h.controller.getCsrfToken(),
      });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.body.deleted, true);
      assert.equal(deletedId, n1.id);

      const badDel = await h.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/notes/delete',
        body: {},
        token: h.controller.getCsrfToken(),
      });
      assert.equal(badDel.status, 400);
    } finally {
      h.cleanup();
    }
  });

  it('POST /models/test reports ok on success and readable error on failure', async () => {
    const llmOk: DshLlmService = {
      stream: async function* () {
        yield { type: 'text-delta', text: 'OK', index: 0 };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const h1 = createHarness({ llm: llmOk });
    try {
      const res = await h1.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/models/test',
        body: {},
        token: h1.controller.getCsrfToken(),
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.reply, 'OK');
    } finally {
      h1.cleanup();
    }

    const h2 = createHarness({ configureModel: false });
    try {
      const res = await h2.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/models/test',
        body: {},
        token: h2.controller.getCsrfToken(),
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, false);
      assert.ok(String(res.body.error).length > 0);
    } finally {
      h2.cleanup();
    }
  });

  it('POST /watch/clear-block re-inspects gate and re-applies silentWatch when clear', async () => {
    let silentApplied = 0;
    let gated = true;
    const browser = createFakeBrowser({
      getState: async () =>
        makePageState({
          gate: {
            loginRequired: gated,
            verificationRequired: false,
            privateChatVisible: false,
            message: gated ? '请先登录' : undefined,
          },
        }),
      applySilentMode: async (silent) => {
        silentApplied += 1;
        return { applied: true, silent, minimized: silent, windowState: 'minimized', message: 'ok' };
      },
    });
    const h = createHarness({ browser });
    h.settingsStore.update({ switches: { silentWatch: true } });
    try {
      const blockedRes = await h.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/watch/clear-block',
        body: {},
        token: h.controller.getCsrfToken(),
      });
      assert.equal(blockedRes.status, 200);
      assert.equal(blockedRes.body.cleared, false);
      assert.equal(silentApplied, 0);

      gated = false;
      const clearedRes = await h.controller.dispatch({
        method: 'POST',
        pathWithQuery: '/watch/clear-block',
        body: {},
        token: h.controller.getCsrfToken(),
      });
      assert.equal(clearedRes.status, 200);
      assert.equal(clearedRes.body.cleared, true);
      assert.equal(silentApplied, 1);
    } finally {
      h.cleanup();
    }
  });

  it('douyin_watch_start schema maxVideos allows 200 and rejects 201', () => {
    const spec = DOUYIN_TOOL_SPECS.find((s) => s.name === 'douyin_watch_start');
    assert.ok(spec);
    assert.equal(spec.parameters.properties.maxVideos?.maximum, 200);
    assert.deepEqual(validateToolArgs(spec, { maxVideos: 200 }), { maxVideos: 200 });
    assert.throws(() => validateToolArgs(spec, { maxVideos: 201 }));
  });

  it('douyin_draft_create passes current videoId to getLastComments', async () => {
    let passedVideoId: string | null | undefined;
    const browser = createFakeBrowser({
      getLastComments: (videoId) => {
        passedVideoId = videoId;
        return [];
      },
    });
    const h = createHarness({ browser });
    try {
      const tools = createDouyinToolDefinitions({
        ctx: { tools: { register: () => {} } },
        settingsStore: h.settingsStore,
        ledger: h.ledger,
        getBrowser: () => browser,
        personaStore: h.personaStore,
        notesStore: h.notesStore,
        draftStore: h.draftStore,
        reportService: h.reportService,
        watchEngine: h.watchEngine,
        diagnosticsService: h.diagnosticsService,
        storyboardService: new StoryboardService(h.settingsStore),
        memoryStore: h.memoryStore,
        mediaService: h.mediaService,
        chatShareService: h.chatShareService,
      });
      const draftTool = tools.find((t) => t.name === 'douyin_draft_create');
      assert.ok(draftTool);
      await draftTool.execute({ kind: 'comment', draftText: '测试草稿' });
      assert.equal(passedVideoId, '7500000000000000001');
    } finally {
      h.cleanup();
    }
  });

  it('computeChatMessageId is stable without array index drift', () => {
    const msg = { direction: 'incoming', senderName: '小明', text: '晚上好' };
    const id1 = computeChatMessageId('群聊A', msg);
    const id2 = computeChatMessageId('群聊A', msg);
    const idOther = computeChatMessageId('群聊A', { ...msg, text: '早上好' });
    assert.equal(id1, id2);
    assert.notEqual(id1, idOther);
    assert.match(id1, /^msg:[a-f0-9]{24}$/);
  });

  it('DouyinSession isolates comments by videoId and exposes profileInitialized', () => {
    const root = makeTempDir('douyin-session-unit-');
    const paths = resolveRuntimePaths(root);
    ensureRuntimeDirectories(paths);
    try {
      const settingsStore = new SettingsStore(paths.settingsFile);
      const session = new DouyinSession(paths, settingsStore);
      assert.equal(session.isProfileInitialized(), false);
      assert.equal(session.getLastState(), null);

      fs.writeFileSync(path.join(paths.browserProfileDir, 'Preferences'), '{}', 'utf8');
      assert.equal(session.isProfileInitialized(), true);

      const internals = session as unknown as {
        lastState: DouyinPageState | null;
        lastComments: DouyinComment[];
        lastCommentsVideoId: string | null;
      };
      internals.lastState = makePageState();
      internals.lastCommentsVideoId = '7500000000000000001';
      internals.lastComments = [{ commentId: 'c1', author: '用户', content: '不错', likesText: '1', timeText: '刚刚' }];

      assert.equal(session.getLastState()?.profileInitialized, true);
      assert.equal(session.getLastComments().length, 1);
      assert.equal(session.getLastComments('7500000000000000001').length, 1);
      assert.equal(session.getLastComments('different-video').length, 0);

      internals.lastState = makePageState({
        video: { ...makePageState().video!, id: '7500000000000000002' },
      });
      assert.equal(session.getLastComments().length, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
