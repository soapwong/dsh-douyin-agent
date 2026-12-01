import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CapturedFrame,
  DouyinChatMessage,
  DouyinPageState,
  DshLlmService,
  GateStatus,
} from '../src/types.js';
import { ensureRuntimeDirectories, resolveRuntimePaths } from '../src/config/paths.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { UsageLedger } from '../src/config/usage-ledger.js';
import { LlmBridge } from '../src/services/llm-bridge.js';
import { PersonaStore } from '../src/services/persona-store.js';
import { MemoryStore } from '../src/services/memory-store.js';
import { StoryboardService } from '../src/services/storyboard-service.js';
import { MediaService } from '../src/services/media-service.js';
import { AutoCommentService } from '../src/services/comment-service.js';
import { ChatShareService } from '../src/services/chat-share-service.js';
import { NotesStore } from '../src/services/notes-store.js';
import { DraftStore } from '../src/services/draft-store.js';
import { ReportService } from '../src/services/report-service.js';
import { WatchEngine } from '../src/services/watch-engine.js';
import { DiagnosticsService } from '../src/services/diagnostics-service.js';
import type { DouyinBrowserAdapter } from '../src/browser/douyin-session.js';

const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeBrowser(overrides: Partial<DouyinBrowserAdapter> = {}): DouyinBrowserAdapter {
  const gate: GateStatus = { loginRequired: false, verificationRequired: false, privateChatVisible: false };
  const state: DouyinPageState = {
    browserOpen: true,
    url: 'https://www.douyin.com/video/7500000000000000001',
    pageTitle: '抖音测试',
    pageKind: 'video',
    video: {
      id: '7500000000000000001',
      url: 'https://www.douyin.com/video/7500000000000000001',
      title: '测试视频：极简桌面改造',
      author: '桌面玩家',
      tags: ['极简桌面'],
      time: 5,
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

  return {
    isOpen: () => true,
    openBrowser: async () => ({ opened: true, state, message: 'ok' }),
    getState: async () => state,
    search: async ({ query }) => ({ query, state, results: [] }),
    openVideo: async () => ({ state }),
    nextVideo: async () => ({ changed: false, previousId: state.video!.id, currentId: state.video!.id, state }),
    previousVideo: async () => ({ changed: false, previousId: state.video!.id, currentId: state.video!.id, state }),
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
    readComments: async () => ({ videoId: state.video!.id, gate, comments: [] }),
    assistFillComment: async () => ({ filled: true, submitted: false as const, gate, message: 'ok' }),
    submitPublicComment: async () => ({ outcome: 'confirmed', gate, message: '已确认发表评论' }),
    forwardVideoCard: async () => ({ outcome: 'confirmed', gate, message: '已确认转发视频' }),
    composeStoryboard: async (frames) => ({
      frame: { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '分镜拼图', index: 1, videoId: frames[0]?.videoId ?? null },
      cols: 2,
      rows: 1,
    }),
    recordVideoAudio: async ({ seconds = 4 } = {}) => ({
      audioBase64: Buffer.from('fake-webm').toString('base64'),
      mimeType: 'audio/webm',
      durationSec: seconds,
      videoId: state.video!.id,
      gate,
    }),
    listChatContacts: async () => ({ gate, contacts: [] }),
    readChatMessages: async () => ({ gate, found: true, messages: [] }),
    sendChatReply: async () => ({ outcome: 'confirmed', gate, message: 'ok' }),
    applySilentMode: async (silent, options) => ({
      applied: true,
      silent,
      minimized: Boolean(silent && options?.minimizeWindow),
      windowState: silent && options?.minimizeWindow ? 'minimized' : 'normal',
      message: '静默设置已重新应用。',
    }),
    getLastState: () => state,
    getLastComments: () => [],
    close: async () => {},
    ...overrides,
  };
}

function createFakeLlm(replyText: string): DshLlmService {
  return {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: () => [{ id: 'mock-vl', name: 'Mock VL', provider: 'mock', inputModalities: ['text', 'image'] }],
    resolveModelInfo: async () => ({ id: 'mock-vl', provider: 'mock', inputModalities: ['text', 'image'] }),
    async *stream() {
      yield { type: 'text-delta', index: 0, text: replyText };
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
}

describe('v0.2.0 feature parity suites', () => {
  it('packs storyboard frames and enforces videoId match on zoom', async () => {
    const tmp = makeTempDir('douyin-sb-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const settings = new SettingsStore(paths.settingsFile);
      const browser = createFakeBrowser();
      const sb = new StoryboardService(settings);

      const frames: CapturedFrame[] = [
        { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '第1帧', index: 1, videoId: 'vid-A', playbackTimeSec: 1 },
        { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '第2帧', index: 2, videoId: 'vid-A', playbackTimeSec: 4 },
      ];
      const packed = await sb.packFrames(browser, frames);
      assert.equal(packed.manifest.status, 'storyboard');
      assert.equal(packed.frames.length, 1);
      assert.ok(packed.manifest.sampleId);

      const zoomed = sb.zoom({
        sampleId: packed.manifest.sampleId!,
        cell: 2,
        videoId: 'vid-A',
        activeVideoId: 'vid-A',
      });
      assert.equal(zoomed.cell, 2);
      assert.equal(zoomed.frame.playbackTimeSec, 4);

      assert.throws(
        () =>
          sb.zoom({
            sampleId: packed.manifest.sampleId!,
            cell: 1,
            videoId: 'vid-A',
            activeVideoId: 'vid-OTHER',
          }),
        /已切换/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stores local shared memories and rejects secret-like content', () => {
    const tmp = makeTempDir('douyin-mem-');
    try {
      const store = new MemoryStore(path.join(tmp, 'memories.json'));
      const saved = store.remember('我喜欢桌面极简美学和摄影教程', 'preference');
      assert.equal(store.count(), 1);
      const hits = store.recall('摄影', 5);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.id, saved.id);

      assert.throws(() => store.remember('我的密钥是 sk-1234567890abcdef12345678'), /拒绝/);
      assert.throws(() => store.remember('api_key=supersecretvalue123'), /拒绝/);
      assert.equal(store.delete(saved.id), true);
      assert.equal(store.count(), 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stores cloud audio API key write-only without ever echoing secret', () => {
    const tmp = makeTempDir('douyin-media-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const settings = new SettingsStore(paths.settingsFile);
      const media = new MediaService(paths, settings);

      const secret = 'sk-never-echo-this-secret-token-9999';
      const saveRes = media.saveCredential('openai-compatible', secret);
      assert.equal(saveRes.configured, true);
      assert.equal(JSON.stringify(saveRes).includes(secret), false);

      const status = media.status();
      assert.equal(status.enabled, false);
      assert.equal(status.credentials['openai-compatible'].configured, true);
      assert.equal(status.credentials['openai-compatible'].source, 'file');
      assert.equal(JSON.stringify(status).includes(secret), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces auto public comment switch, dedupe, daily limit, uncertain pause, and manual resolve', async () => {
    const tmp = makeTempDir('douyin-cmt-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const settings = new SettingsStore(paths.settingsFile);
      settings.update({ model: { provider: 'mock', model: 'mock-vl' }, autoComment: { dailyLimit: 2, perRunLimit: 2 } });
      const ledger = new UsageLedger(paths.ledgerFile);
      const llmBridge = new LlmBridge({
        getLlm: () => createFakeLlm('这个桌面线槽走线太干净了，学到了！'),
        getAttachments: () => undefined,
        settingsStore: settings,
        ledger,
      });

      let nextOutcome: 'confirmed' | 'uncertain' = 'confirmed';
      const browser = createFakeBrowser({
        submitPublicComment: async () => ({
          outcome: nextOutcome,
          gate: { loginRequired: false, verificationRequired: false, privateChatVisible: false },
          message: nextOutcome === 'confirmed' ? '已回读确认' : '页面未确认送达',
        }),
      });
      const svc = new AutoCommentService({ filePath: paths.commentReceiptsFile, settingsStore: settings, llmBridge });

      // Default OFF
      const offRes = await svc.maybeCommentCurrentVideo({
        browser,
        videoId: 'v1',
        title: 't1',
        author: 'a1',
        frames: [],
        runAttemptsSoFar: 0,
      });
      assert.equal(offRes.attempted, false);

      // Turn ON -> first comment confirmed
      settings.update({ switches: { autoPublicComment: true } });
      const r1 = await svc.maybeCommentCurrentVideo({
        browser,
        videoId: 'v1',
        title: 't1',
        author: 'a1',
        frames: [],
        runAttemptsSoFar: 0,
      });
      assert.equal(r1.attempted, true);
      assert.equal(r1.receipt?.status, 'confirmed');

      // Permanent dedupe on same video
      const dup = await svc.maybeCommentCurrentVideo({
        browser,
        videoId: 'v1',
        title: 't1',
        author: 'a1',
        frames: [],
        runAttemptsSoFar: 1,
      });
      assert.equal(dup.attempted, false);
      assert.ok(dup.reason.includes('重复'));

      // Second comment returns uncertain -> pauses further commenting until manually resolved
      nextOutcome = 'uncertain';
      const r2 = await svc.maybeCommentCurrentVideo({
        browser,
        videoId: 'v2',
        title: 't2',
        author: 'a2',
        frames: [],
        runAttemptsSoFar: 1,
      });
      assert.equal(r2.attempted, true);
      assert.equal(r2.receipt?.status, 'uncertain');
      assert.equal(svc.needsReview().length, 1);

      const paused = await svc.maybeCommentCurrentVideo({
        browser,
        videoId: 'v3',
        title: 't3',
        author: 'a3',
        frames: [],
        runAttemptsSoFar: 0,
      });
      assert.equal(paused.attempted, false);
      assert.ok(paused.reason.includes('未核对'));

      const resolved = svc.resolveReceipt(r2.receipt!.operationId, 'confirmed');
      assert.equal(resolved.status, 'resolved-confirmed');
      assert.equal(svc.needsReview().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces friend allowlist, first-poll baseline, group @mention, and permanent share dedupe', async () => {
    const tmp = makeTempDir('douyin-chat-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const settings = new SettingsStore(paths.settingsFile);
      settings.update({
        model: { provider: 'mock', model: 'mock-vl' },
        switches: { friendInteractions: true, autoShare: true },
        friendPolicy: {
          allowlist: [
            {
              id: 'group:dev',
              displayName: 'AI极客群',
              isGroup: true,
              identityKind: 'dom-binding',
              addedAt: new Date().toISOString(),
            },
          ],
          groupMentionNames: ['助手'],
          pollIntervalSec: 15,
        },
      });
      const ledger = new UsageLedger(paths.ledgerFile);
      const llmBridge = new LlmBridge({
        getLlm: () => createFakeLlm('收到啦，这个视频挺有意思！'),
        getAttachments: () => undefined,
        settingsStore: settings,
        ledger,
      });
      const personaStore = new PersonaStore(paths);
      const memoryStore = new MemoryStore(paths.memoriesFile);

      let pollRound = 0;
      const sentReplies: string[] = [];
      const gate: GateStatus = { loginRequired: false, verificationRequired: false, privateChatVisible: false };
      const browser = createFakeBrowser({
        readChatMessages: async () => {
          pollRound += 1;
          const msgs: DouyinChatMessage[] =
            pollRound === 1
              ? [{ messageId: 'm1', direction: 'incoming', senderName: '老张', text: '@助手 历史消息', timeText: '昨天', mentionsSelf: true }]
              : pollRound === 2
                ? [
                    { messageId: 'm1', direction: 'incoming', senderName: '老张', text: '@助手 历史消息', timeText: '昨天', mentionsSelf: true },
                    { messageId: 'm2', direction: 'incoming', senderName: '小李', text: '大家晚上吃啥', timeText: '刚刚', mentionsSelf: false },
                  ]
                : [
                    { messageId: 'm1', direction: 'incoming', senderName: '老张', text: '@助手 历史消息', timeText: '昨天', mentionsSelf: true },
                    { messageId: 'm2', direction: 'incoming', senderName: '小李', text: '大家晚上吃啥', timeText: '刚刚', mentionsSelf: false },
                    { messageId: 'm3', direction: 'incoming', senderName: '小李', text: '@助手 怎么看这条', timeText: '刚刚', mentionsSelf: true },
                  ];
          return { gate, found: true, messages: msgs };
        },
        sendChatReply: async ({ text }) => {
          sentReplies.push(text);
          return { outcome: 'confirmed', gate, message: 'ok' };
        },
      });

      const chatSvc = new ChatShareService({
        shareFile: paths.shareReceiptsFile,
        chatFile: paths.chatStateFile,
        settingsStore: settings,
        getBrowser: () => browser,
        llmBridge,
        personaStore,
        memoryStore,
      });

      // Reject unauthorized recipient
      await assert.rejects(() => chatSvc.forwardVideo({ recipientId: 'stranger' }), /不在许可名单/);

      // Forward video once -> confirmed; second time same (videoId, recipientId) -> skipped
      const sh1 = await chatSvc.forwardVideo({ recipientId: 'group:dev', videoId: '7500000000000000001' });
      assert.equal(sh1.skipped, false);
      assert.equal(sh1.receipt?.status, 'confirmed');

      const sh2 = await chatSvc.forwardVideo({ recipientId: 'group:dev', videoId: '7500000000000000001' });
      assert.equal(sh2.skipped, true);

      // Start polling: round 1 builds baseline (0 replies); stop interval right away and call pollOnce manually for rounds 2 & 3
      chatSvc.start();
      // Give initial void pollOnce() a tick to complete round 1
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sentReplies.length, 0);

      // Round 2: group message without @mention -> ignored
      const p2 = await chatSvc.pollOnce();
      assert.equal(p2.replied, 0);
      assert.equal(sentReplies.length, 0);

      // Round 3: group message with @mention -> replies once
      const p3 = await chatSvc.pollOnce();
      assert.equal(p3.replied, 1);
      assert.equal(sentReplies.length, 1);

      chatSvc.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports one-shot diagnostics repair for silent watch and rejects replay', async () => {
    const tmp = makeTempDir('douyin-diag-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const settings = new SettingsStore(paths.settingsFile);
      settings.update({ switches: { silentWatch: true } });
      const ledger = new UsageLedger(paths.ledgerFile);
      const browser = createFakeBrowser();
      const llmBridge = new LlmBridge({
        getLlm: () => undefined,
        getAttachments: () => undefined,
        settingsStore: settings,
        ledger,
      });
      const personaStore = new PersonaStore(paths);
      const notesStore = new NotesStore(paths);
      const draftStore = new DraftStore({ filePath: paths.draftsFile, settingsStore: settings, llmBridge });
      const reportService = new ReportService({
        paths,
        settingsStore: settings,
        personaStore,
        notesStore,
        draftStore,
        ledger,
      });
      const watchEngine = new WatchEngine({
        paths,
        settingsStore: settings,
        ledger,
        browser,
        llmBridge,
        personaStore,
        notesStore,
        draftStore,
        reportService,
      });
      const diag = new DiagnosticsService({
        paths,
        settingsStore: settings,
        ledger,
        browser,
        llmBridge,
        watchEngine,
        getTransportStatus: () => ({ webServer: true, connectionFetch: true, connectionRpc: true }),
      });

      const report = await diag.run();
      assert.ok(report.repairableActions.some((a) => a.id === 'reapply_silent'));

      const repaired = await diag.repair(report.reportId, 'reapply_silent');
      assert.equal(repaired.repaired, true);
      assert.ok(repaired.after.reportId && repaired.after.reportId !== report.reportId);

      // Replay with the same consumed reportId must fail
      await assert.rejects(() => diag.repair(report.reportId, 'reapply_silent'), /无效|过期/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
