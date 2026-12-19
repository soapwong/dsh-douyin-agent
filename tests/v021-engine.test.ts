import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CapturedFrame,
  DouyinPageState,
  DshLlmService,
  GateStatus,
} from '../src/types.js';
import { ensureRuntimeDirectories, resolveRuntimePaths } from '../src/config/paths.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { UsageLedger } from '../src/config/usage-ledger.js';
import { classifyLlmError, LlmBridge } from '../src/services/llm-bridge.js';
import { PersonaStore } from '../src/services/persona-store.js';
import { NotesStore } from '../src/services/notes-store.js';
import { DraftStore } from '../src/services/draft-store.js';
import { ReportService } from '../src/services/report-service.js';
import { StoryboardService } from '../src/services/storyboard-service.js';
import { MediaService } from '../src/services/media-service.js';
import { AutoCommentService } from '../src/services/comment-service.js';
import { WatchEngine } from '../src/services/watch-engine.js';
import { DiagnosticsService } from '../src/services/diagnostics-service.js';
import type { DouyinBrowserAdapter } from '../src/browser/douyin-session.js';

const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeState(id: string, title = `测试视频 ${id}`, author = '作者A'): DouyinPageState {
  const gate: GateStatus = { loginRequired: false, verificationRequired: false, privateChatVisible: false };
  return {
    browserOpen: true,
    url: `https://www.douyin.com/video/${id}`,
    pageTitle: '抖音测试',
    pageKind: 'video',
    video: {
      id,
      url: `https://www.douyin.com/video/${id}`,
      title,
      author,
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
  };
}

function createFakeBrowser(state: DouyinPageState, overrides: Partial<DouyinBrowserAdapter> = {}): DouyinBrowserAdapter {
  const gate: GateStatus = { loginRequired: false, verificationRequired: false, privateChatVisible: false };
  return {
    isOpen: () => true,
    openBrowser: async () => ({ opened: true, state, message: 'ok' }),
    getState: async () => state,
    search: async ({ query }) => ({ query, state, results: [] }),
    openVideo: async () => ({ state }),
    nextVideo: async () => ({ changed: false, previousId: state.video?.id ?? null, currentId: state.video?.id ?? null, state }),
    previousVideo: async () => ({ changed: false, previousId: state.video?.id ?? null, currentId: state.video?.id ?? null, state }),
    play: async () => ({ state }),
    pause: async () => ({ state }),
    observe: async () => ({
      state,
      frames: [],
      watchedSeconds: 3,
      playbackProgressed: true,
      observationSummary: 'ok',
    }),
    captureScreenshot: async () => ({ state, frames: [] }),
    readComments: async () => ({ videoId: state.video?.id ?? null, gate, comments: [] }),
    assistFillComment: async () => ({ filled: true, submitted: false as const, gate, message: 'ok' }),
    submitPublicComment: async () => ({ outcome: 'confirmed', gate, message: '已确认' }),
    forwardVideoCard: async () => ({ outcome: 'confirmed', gate, message: '已确认' }),
    composeStoryboard: async (frames) => ({
      frame: { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '分镜拼图', index: 1, videoId: frames[0]?.videoId ?? null },
      cols: 2,
      rows: 1,
    }),
    recordVideoAudio: async ({ seconds = 4 } = {}) => ({
      audioBase64: Buffer.from('fake-webm').toString('base64'),
      mimeType: 'audio/webm',
      durationSec: seconds,
      videoId: state.video?.id ?? null,
      gate,
    }),
    listChatContacts: async () => ({ gate, contacts: [] }),
    readChatMessages: async () => ({ gate, found: true, messages: [] }),
    sendChatReply: async () => ({ outcome: 'confirmed', gate, message: 'ok' }),
    applySilentMode: async (silent) => ({
      applied: true,
      silent,
      minimized: silent,
      windowState: silent ? 'minimized' : 'normal',
      message: 'ok',
    }),
    getLastState: () => state,
    getLastComments: () => [],
    close: async () => {},
    ...overrides,
  };
}

function createHarness(tmp: string, options: {
  llm?: DshLlmService;
  browser?: DouyinBrowserAdapter;
  configureModel?: boolean;
  supportsImages?: boolean;
} = {}) {
  const paths = resolveRuntimePaths(tmp);
  ensureRuntimeDirectories(paths);
  const settingsStore = new SettingsStore(paths.settingsFile);
  settingsStore.update({
    switches: {
      browserControl: true,
      autoWatch: true,
      structuredNotes: true,
      dailyReport: true,
      draftStudio: true,
      draftComment: true,
      draftShare: false,
      storyboardGrid: true,
      silentWatch: false,
    },
    watchScope: {
      mode: 'recommend',
      topics: [],
      excludeKeywords: [],
      skipLive: true,
      readComments: false,
      autoArchiveNotes: true,
      autoGenerateDrafts: true,
    },
    schedule: {
      windows: ['00:00-23:59'],
      weekendAllDay: true,
      videosPerRun: 5,
    },
    ...(options.configureModel !== false ? { model: { provider: 'mock', model: 'mock-model' } } : {}),
  });

  const ledger = new UsageLedger(paths.ledgerFile);
  const llmBridge = new LlmBridge({
    getLlm: () => options.llm,
    getAttachments: () => ({
      saveImages: async (imgs) => imgs.map((_i, idx) => ({ attachmentId: `att_${idx}` })),
    }),
    settingsStore,
    ledger,
  });
  const personaStore = new PersonaStore(paths);
  const notesStore = new NotesStore(paths);
  const draftStore = new DraftStore({ filePath: paths.draftsFile, settingsStore, llmBridge });
  const reportService = new ReportService({ paths, settingsStore, personaStore, notesStore, draftStore, ledger });
  const storyboardService = new StoryboardService(settingsStore);
  const mediaService = new MediaService(paths, settingsStore);
  const commentService = new AutoCommentService({ filePath: paths.commentReceiptsFile, settingsStore, llmBridge });
  const browser = options.browser ?? createFakeBrowser(makeState('7500000000000000101'));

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
    storyboardService,
    mediaService,
    commentService,
  });

  return {
    paths,
    settingsStore,
    ledger,
    llmBridge,
    personaStore,
    notesStore,
    draftStore,
    reportService,
    storyboardService,
    mediaService,
    commentService,
    browser,
    watchEngine,
  };
}

describe('v0.2.1 backend engine upgrades', () => {
  it('blocks watch start when model is unconfigured (no heuristic fallback)', () => {
    const tmp = makeTempDir('douyin-v021-guard-');
    try {
      const h = createHarness(tmp, { configureModel: false });
      assert.throws(() => h.watchEngine.startBackground({ ignoreWindow: true }), /尚未配置可用的 DSH 模型/);
      assert.ok(h.watchEngine.state().blockedReason.includes('尚未配置可用的 DSH 模型'));
      assert.ok((h.watchEngine.state().recentEvents?.length ?? 0) >= 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('startBackground returns immediately and prevents double-start', async () => {
    const tmp = makeTempDir('douyin-v021-bg-');
    try {
      let releaseObserve!: () => void;
      const observeGate = new Promise<void>((resolve) => {
        releaseObserve = resolve;
      });
      const state = makeState('7500000000000000201');
      const browser = createFakeBrowser(state, {
        observe: async () => {
          await observeGate;
          return { state, frames: [], watchedSeconds: 2, playbackProgressed: true, observationSummary: 'ok' };
        },
      });
      const llm: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text', 'image'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text', 'image'] }),
        async *stream() {
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({ action: 'stop', summary: '测试结束', keyTakeaways: [], visualHighlights: [], shouldArchive: false }),
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };

      const h = createHarness(tmp, { browser, llm });
      const s1 = h.watchEngine.startBackground({ ignoreWindow: true, maxVideos: 1 });
      assert.equal(s1.running, true);
      assert.ok(s1.currentRun?.runId);

      // Calling again while running must be safe and return same runId
      const s2 = h.watchEngine.startBackground({ ignoreWindow: true, maxVideos: 1 });
      assert.equal(s2.running, true);
      assert.equal(s2.currentRun?.runId, s1.currentRun?.runId);

      releaseObserve();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(h.watchEngine.state().running, false);
      assert.equal(h.watchEngine.state().lastRun?.status, 'completed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('deduplicates via hasWatchedToday without burning LLM quota', async () => {
    const tmp = makeTempDir('douyin-v021-dedup-');
    try {
      const seenId = '7500000000000000301';
      const freshId = '7500000000000000302';
      let current = makeState(seenId);
      let llmCalls = 0;

      const browser = createFakeBrowser(current, {
        openBrowser: async () => ({ opened: true, state: current, message: 'ok' }),
        getState: async () => current,
        observe: async () => ({ state: current, frames: [], watchedSeconds: 2, playbackProgressed: true, observationSummary: 'ok' }),
        nextVideo: async () => {
          const prev = current.video!.id;
          current = makeState(freshId);
          return { changed: true, previousId: prev, currentId: freshId, state: current };
        },
      });
      const llm: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text', 'image'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text', 'image'] }),
        async *stream() {
          llmCalls += 1;
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({ action: 'stop', summary: '新视频', keyTakeaways: [], visualHighlights: [], shouldArchive: false }),
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };

      const h = createHarness(tmp, { browser, llm });
      h.personaStore.recordEvidence({
        videoId: seenId,
        url: `https://www.douyin.com/video/${seenId}`,
        title: '今日已看',
        author: 'A',
        kind: 'video',
        watchedSeconds: 10,
        durationSeconds: 30,
        action: 'watched',
        summary: '看过',
        source: 'recommend',
      });

      const run = await h.watchEngine.runOnce({ ignoreWindow: true, maxVideos: 2 });
      assert.equal(run.skippedCount, 1);
      assert.equal(run.watchedCount, 1);
      assert.equal(llmCalls, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stops cleanly in topic mode when 0 unwatched works exist (no recommend fallback)', async () => {
    const tmp = makeTempDir('douyin-v021-topic-');
    try {
      const seenId = '7500000000000000401';
      let openVideoCalled = false;
      const browser = createFakeBrowser(makeState(seenId), {
        search: async ({ query }) => ({
          query,
          state: makeState(seenId),
          results: [{ index: 0, videoId: seenId, url: `https://www.douyin.com/video/${seenId}`, title: '旧视频', author: 'A', likesText: '10' }],
        }),
        openVideo: async () => {
          openVideoCalled = true;
          return { state: makeState(seenId) };
        },
      });
      const llm: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text', 'image'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text', 'image'] }),
        async *stream() {
          throw new Error('should not call llm');
        },
      };

      const h = createHarness(tmp, { browser, llm });
      h.settingsStore.update({ watchScope: { mode: 'topic', topics: ['摄影'] } });
      h.personaStore.recordEvidence({
        videoId: seenId,
        url: `https://www.douyin.com/video/${seenId}`,
        title: '旧视频',
        author: 'A',
        kind: 'video',
        watchedSeconds: 5,
        durationSeconds: 30,
        action: 'watched',
        summary: '看过',
        source: 'topic',
      });

      const run = await h.watchEngine.runOnce({ ignoreWindow: true });
      assert.equal(run.status, 'completed');
      assert.equal(run.watchedCount, 0);
      assert.equal(openVideoCalled, false);
      assert.ok(run.stopReason.includes('不会自动回退到推荐流'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('uses text-only prompt without claiming vision when supportsImages === false', async () => {
    const tmp = makeTempDir('douyin-v021-textonly-');
    try {
      const state = makeState('7500000000000000501');
      const frames: CapturedFrame[] = [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '第1帧', index: 1, videoId: state.video!.id }];
      let capturedSystem = '';
      let capturedContentTypes: string[] = [];

      const browser = createFakeBrowser(state, {
        observe: async () => ({ state, frames, watchedSeconds: 3, playbackProgressed: true, observationSummary: 'ok' }),
      });
      const llm: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text'] }),
        async *stream(opts) {
          capturedSystem = opts.system ?? '';
          capturedContentTypes = opts.messages[0]?.content.map((c) => c.type) ?? [];
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({ action: 'stop', summary: '仅文本评估', keyTakeaways: [], visualHighlights: ['fake'], shouldArchive: false }),
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };

      const h = createHarness(tmp, { browser, llm });
      const run = await h.watchEngine.runOnce({ ignoreWindow: true, maxVideos: 1 });
      assert.equal(run.watchedCount, 1);
      assert.ok(capturedSystem.includes('纯文本模式'));
      assert.ok(capturedSystem.includes('严禁编造'));
      assert.deepEqual(capturedContentTypes, ['text']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles audio ASR injection on success and graceful fallback on failure', async () => {
    const tmp = makeTempDir('douyin-v021-asr-');
    try {
      const state = makeState('7500000000000000601');
      let seenPrompt = '';
      const llm: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text', 'image'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text', 'image'] }),
        async *stream(opts) {
          const textBlock = opts.messages[0]?.content.find((c) => c.type === 'text');
          seenPrompt = textBlock && textBlock.type === 'text' ? textBlock.text : '';
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({ action: 'stop', summary: '带转写评估', keyTakeaways: ['k1'], visualHighlights: [], shouldArchive: true }),
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };

      const h = createHarness(tmp, { browser: createFakeBrowser(state), llm });
      h.settingsStore.update({ switches: { audioTranscribe: true }, watchScope: { autoGenerateDrafts: false } });
      // Stub listenAndTranscribe directly for unit test determinism
      h.mediaService.listenAndTranscribe = async () => ({
        videoId: state.video!.id,
        backend: 'local-whisper',
        durationSec: 6,
        transcript: '今天教你三步搭建极简桌面。',
        hasSpeech: true,
        note: 'ok',
      });

      const run = await h.watchEngine.runOnce({ ignoreWindow: true, maxVideos: 1 });
      assert.equal(run.archivedCount, 1);
      assert.ok(seenPrompt.includes('音轨转写摘录'));
      assert.ok(seenPrompt.includes('三步搭建极简桌面'));
      const notes = h.notesStore.list();
      assert.equal(notes.length, 1);
      assert.equal(notes[0]?.audioTranscript, '今天教你三步搭建极简桌面。');
      const md = h.notesStore.readMarkdown(notes[0]!.id)?.markdown ?? '';
      assert.ok(md.includes('## 音轨转写摘录'));

      // Failure fallback must NOT abort the watch loop
      h.personaStore.recordEvidence({ videoId: 'dummy', url: 'https://www.douyin.com/video/dummy', title: 'd', author: 'a', kind: 'video', watchedSeconds: 1, durationSeconds: 10, action: 'watched', summary: 's', source: 'recommend' });
      const state2 = makeState('7500000000000000602');
      const h2 = createHarness(makeTempDir('douyin-v021-asr-fail-'), { browser: createFakeBrowser(state2), llm });
      h2.settingsStore.update({ switches: { audioTranscribe: true }, watchScope: { autoGenerateDrafts: false } });
      h2.mediaService.listenAndTranscribe = async () => {
        throw new Error('whisper not found');
      };
      const run2 = await h2.watchEngine.runOnce({ ignoreWindow: true, maxVideos: 1 });
      assert.equal(run2.status, 'completed');
      assert.equal(run2.watchedCount, 1);
      assert.ok(h2.watchEngine.state().recentEvents?.some((e) => e.kind === 'audio' && e.message.includes('优雅降级')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('performs 1 bounded re-decision for watch_more, passes packed.frames to draftStore, and tightens autoPublicComment', async () => {
    const tmp = makeTempDir('douyin-v021-wm-');
    try {
      const state = makeState('7500000000000000701');
      const frame1: CapturedFrame = { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: 'f1', index: 1, videoId: state.video!.id };
      const frame2: CapturedFrame = { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: 'f2', index: 2, videoId: state.video!.id };
      const extraFrame: CapturedFrame = { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: 'extra', index: 3, videoId: state.video!.id };

      let observeCount = 0;
      let llmDecisionCalls = 0;
      let commentAttempted = false;
      const browser = createFakeBrowser(state, {
        observe: async () => {
          observeCount += 1;
          return {
            state,
            frames: observeCount === 1 ? [frame1, frame2] : [extraFrame],
            watchedSeconds: 3,
            playbackProgressed: true,
            observationSummary: 'ok',
          };
        },
        submitPublicComment: async () => {
          commentAttempted = true;
          return { outcome: 'confirmed', gate: { loginRequired: false, verificationRequired: false, privateChatVisible: false }, message: 'ok' };
        },
      });
      const llm: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text', 'image'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text', 'image'] }),
        async *stream() {
          llmDecisionCalls += 1;
          const payload =
            llmDecisionCalls === 1
              ? { action: 'watch_more', summary: '先继续看', keyTakeaways: [], visualHighlights: [], shouldArchive: false, shouldComment: false }
              : { action: 'stop', summary: '复评后归档但不评论', keyTakeaways: ['k'], visualHighlights: [], shouldArchive: true, shouldComment: false };
          yield { type: 'text-delta', index: 0, text: JSON.stringify(payload) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };

      const h = createHarness(tmp, { browser, llm });
      h.settingsStore.update({ switches: { autoPublicComment: true, storyboardGrid: true, draftComment: true }, watchScope: { autoGenerateDrafts: true } });

      let draftFramesCount = -1;
      const origCreateDraft = h.draftStore.createDraft.bind(h.draftStore);
      h.draftStore.createDraft = async (input) => {
        draftFramesCount = input.frames?.length ?? 0;
        return origCreateDraft(input);
      };

      const run = await h.watchEngine.runOnce({ ignoreWindow: true, maxVideos: 1 });
      assert.equal(observeCount, 2);
      assert.ok(llmDecisionCalls >= 2);
      assert.equal(run.archivedCount, 1);
      // Storyboard packed 2 observed frames into 1 storyboard frame
      assert.equal(draftFramesCount, 1);
      // shouldArchive is true, shouldComment is false -> must NOT auto-comment
      assert.equal(commentAttempted, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('categorizes LLM errors cleanly and records them in recentEvents and stopReason', async () => {
    assert.ok(classifyLlmError(new Error('HTTP 401 Unauthorized')).includes('鉴权'));
    assert.ok(classifyLlmError(new Error('429 Too Many Requests')).includes('限流'));
    assert.ok(classifyLlmError(new Error('Request timed out')).includes('超时'));
    assert.ok(classifyLlmError(new Error('SyntaxError: Unexpected token in JSON')).includes('JSON'));
    assert.ok(classifyLlmError(new Error('Model does not support image input')).includes('图像'));

    const tmp = makeTempDir('douyin-v021-err-');
    try {
      const llm: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text', 'image'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text', 'image'] }),
        async *stream() {
          throw new Error('429 rate limit exceeded');
        },
      };
      const h = createHarness(tmp, { llm });
      const run = await h.watchEngine.runOnce({ ignoreWindow: true, maxVideos: 1 });
      assert.equal(run.invalidDecisions, 3);
      assert.ok(run.stopReason.includes('限流'));
      assert.ok(h.watchEngine.state().recentEvents?.some((e) => e.kind === 'error' && e.message.includes('限流')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports NotesStore.deleteNote, DraftStore.fallbackReason, ReportService noteId, and DiagnosticsService audio probe', async () => {
    const tmp = makeTempDir('douyin-v021-misc-');
    try {
      const llmFail: DshLlmService = {
        listProviders: () => [{ id: 'mock', name: 'Mock' }],
        listModels: () => [{ id: 'mock-model', name: 'Mock', provider: 'mock', inputModalities: ['text'] }],
        resolveModelInfo: async () => ({ id: 'mock-model', provider: 'mock', inputModalities: ['text'] }),
        async *stream() {
          throw new Error('401 unauthorized');
        },
      };
      const h = createHarness(tmp, { llm: llmFail });

      // NotesStore audioTranscript + deleteNote
      const saved = h.notesStore.saveNote({
        videoId: 'vid_note_1',
        title: '笔记测试',
        author: '作者',
        url: 'https://www.douyin.com/video/vid_note_1',
        kind: 'video',
        summary: '这是一段用于日报展示的摘要',
        keyTakeaways: ['要点1'],
        audioTranscript: '采样转写句子',
      });
      assert.ok(fs.existsSync(saved.filePath));
      assert.ok(h.notesStore.readMarkdown(saved.id)?.markdown.includes('## 音轨转写摘录'));

      // ReportService readable noteId reference
      const rep = h.reportService.generate({ force: true });
      assert.ok(rep.markdown.includes(saved.id));
      assert.ok(rep.markdown.includes('这是一段用于日报展示的摘要'));

      assert.equal(h.notesStore.deleteNote(saved.id), true);
      assert.equal(h.notesStore.deleteNote(saved.id), false);
      assert.equal(fs.existsSync(saved.filePath), false);

      // DraftStore fallbackReason
      const draft = await h.draftStore.createDraft({
        kind: 'comment',
        video: { videoId: 'vid_d_1', title: '草稿测试', author: '作者', url: 'https://www.douyin.com/video/vid_d_1', tags: [] },
      });
      assert.ok(draft.fallbackReason?.includes('鉴权'));
      assert.ok(draft.selectedText.length > 0);

      // DiagnosticsService audio probe (local-whisper missing binary)
      h.settingsStore.update({
        switches: { audioTranscribe: true },
        media: { backend: 'local-whisper', whisperCommand: 'definitely-nonexistent-whisper-bin-v021' },
      });
      const diag = new DiagnosticsService({
        paths: h.paths,
        settingsStore: h.settingsStore,
        ledger: h.ledger,
        browser: h.browser,
        llmBridge: h.llmBridge,
        watchEngine: h.watchEngine,
        mediaService: h.mediaService,
        getTransportStatus: () => ({ webServer: true, connectionFetch: false, connectionRpc: false }),
      });
      const localReport = await diag.run();
      const localCheck = localReport.checks.find((c) => c.id === 'audio-asr');
      assert.ok(localCheck);
      assert.equal(localCheck.status, 'warning');
      assert.equal(localCheck.code, 'ASR_LOCAL_MISSING');

      // DiagnosticsService audio probe (cloud backend key missing -> pass after saving key)
      h.settingsStore.update({ media: { backend: 'openai-compatible' } });
      const cloudMissing = await diag.run();
      assert.equal(cloudMissing.checks.find((c) => c.id === 'audio-asr')?.code, 'ASR_CLOUD_KEY_MISSING');

      h.mediaService.saveCredential('openai-compatible', 'sk-test-key-v021-probe');
      const cloudReady = await diag.run();
      assert.equal(cloudReady.checks.find((c) => c.id === 'audio-asr')?.code, 'ASR_CLOUD_READY');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
