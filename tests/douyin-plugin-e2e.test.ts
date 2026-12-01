import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DouyinComment,
  DouyinPageState,
  DshCommandDefinition,
  DshCordisContext,
  DshLlmService,
  DshToolDefinition,
  DshWebRoute,
  GateStatus,
} from '../src/types.js';
import type { DouyinBrowserAdapter } from '../src/browser/douyin-session.js';
import { apply, name as pluginName } from '../src/index.js';
import { CSRF_HEADER, SETTINGS_API_PREFIX } from '../src/plugin/settings-transport.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function createMockDouyinBrowser(): DouyinBrowserAdapter & {
  setGate: (gate: GateStatus) => void;
  fillCalls: string[];
} {
  let gate: GateStatus = { loginRequired: false, verificationRequired: false, privateChatVisible: false };
  let open = false;
  let feedIdx = 0;
  let silent = false;
  const fillCalls: string[] = [];

  const feed: Array<{
    pageKind: DouyinPageState['pageKind'];
    id: string | null;
    title: string | null;
    author: string | null;
    duration: number | null;
    liveRoomId: string | null;
  }> = [
    { pageKind: 'live-preview', id: null, title: null, author: null, duration: null, liveRoomId: '99887766' },
    {
      pageKind: 'video',
      id: '7411111111111111111',
      title: '广告推广：免费领剪辑资料',
      author: '营销号',
      duration: 20,
      liveRoomId: null,
    },
    {
      pageKind: 'video',
      id: '7422222222222222222',
      title: '独立开发者用 AI 构建桌面效率工作流 #AI #效率',
      author: '极客阿哲',
      duration: 45,
      liveRoomId: null,
    },
  ];

  const comments: DouyinComment[] = [
    { commentId: 'dy-1', author: '观众小陈', content: '这个本地插件思路太清晰了，求开源地址！', likesText: '56', timeText: '2小时前' },
  ];

  const buildState = (): DouyinPageState => {
    const item = feed[feedIdx] ?? feed[feed.length - 1]!;
    return {
      browserOpen: open,
      url: item.id ? `https://www.douyin.com/video/${item.id}` : 'https://www.douyin.com/?recommend=1',
      pageTitle: '抖音-记录美好生活',
      pageKind: item.pageKind,
      video: item.id
        ? {
            id: item.id,
            url: `https://www.douyin.com/video/${item.id}`,
            title: item.title,
            author: item.author,
            tags: item.title?.includes('#AI') ? ['AI', '效率'] : [],
            time: 6.5,
            duration: item.duration,
            paused: false,
            muted: silent,
            ended: false,
            readyState: 4,
            width: 720,
            height: 1280,
          }
        : null,
      imagePost: null,
      liveRoomId: item.liveRoomId,
      searchResults: [],
      gate: structuredClone(gate),
      unsupportedPage: false,
      observedAt: new Date().toISOString(),
    };
  };

  return {
    fillCalls,
    setGate(next) {
      gate = next;
    },
    isOpen: () => open,
    getLastState: () => (open ? buildState() : null),
    getLastComments: () => structuredClone(comments),
    async openBrowser() {
      open = true;
      return { opened: true, state: buildState(), message: '已打开测试抖音窗口。' };
    },
    async getState() {
      return buildState();
    },
    async search({ query }) {
      open = true;
      const results = [
        {
          index: 0,
          videoId: '7422222222222222222',
          url: 'https://www.douyin.com/video/7422222222222222222',
          title: `关于 ${query} 的实战分享`,
          author: '极客阿哲',
          likesText: '1200',
        },
      ];
      return { query, state: buildState(), results };
    },
    async openVideo() {
      open = true;
      feedIdx = 2;
      return { state: buildState() };
    },
    async nextVideo() {
      const prev = buildState().video?.id ?? buildState().liveRoomId;
      if (feedIdx < feed.length - 1) feedIdx += 1;
      const curr = buildState().video?.id ?? buildState().liveRoomId;
      return { changed: curr !== prev, previousId: prev, currentId: curr, state: buildState() };
    },
    async previousVideo() {
      const prev = buildState().video?.id ?? buildState().liveRoomId;
      if (feedIdx > 0) feedIdx -= 1;
      const curr = buildState().video?.id ?? buildState().liveRoomId;
      return { changed: curr !== prev, previousId: prev, currentId: curr, state: buildState() };
    },
    async play() {
      return { state: buildState() };
    },
    async pause() {
      const st = buildState();
      if (st.video) st.video.paused = true;
      return { state: st };
    },
    async observe() {
      const st = buildState();
      const gated = gate.loginRequired || gate.verificationRequired || gate.privateChatVisible;
      return {
        state: st,
        frames: gated
          ? []
          : [
              { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '第1帧', index: 1, videoId: st.video?.id ?? null, playbackTimeSec: 2 },
              { mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '第2帧', index: 2, videoId: st.video?.id ?? null, playbackTimeSec: 5 },
            ],
        watchedSeconds: gated ? 0 : 4.2,
        playbackProgressed: !gated,
        observationSummary: '已采样 2 帧真实画面。',
      };
    },
    async captureScreenshot() {
      const st = buildState();
      return {
        state: st,
        frames: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64, label: '截图', index: 1 }],
      };
    },
    async readComments() {
      return { videoId: buildState().video?.id ?? null, gate, comments };
    },
    async assistFillComment({ text }) {
      fillCalls.push(text);
      return { filled: true, submitted: false as const, gate, message: '已填入评论框（未发送）。' };
    },
    async submitPublicComment({ text }) {
      return { outcome: 'confirmed' as const, gate, message: `已确认发表评论：${text}` };
    },
    async forwardVideoCard({ recipientName }) {
      return { outcome: 'confirmed' as const, gate, message: `已向 ${recipientName} 转发视频卡片。` };
    },
    async composeStoryboard(frames) {
      if (frames.length < 2) return null;
      return {
        frame: {
          mimeType: 'image/jpeg' as const,
          data: TINY_JPEG_B64,
          label: `分镜拼图(${frames.length}帧)`,
          index: 1,
          videoId: frames[0]?.videoId ?? null,
        },
        cols: 2,
        rows: 1,
      };
    },
    async recordVideoAudio({ seconds = 5 } = {}) {
      return {
        audioBase64: Buffer.from('mock-audio').toString('base64'),
        mimeType: 'audio/webm',
        durationSec: seconds,
        videoId: buildState().video?.id ?? null,
        gate,
      };
    },
    async listChatContacts() {
      return {
        gate,
        contacts: [
          {
            id: 'dm:alice',
            displayName: '好友小王',
            isGroup: false,
            identityKind: 'dom-binding',
            lastSnippet: '在吗',
            unreadCount: 1,
          },
          {
            id: 'group:dev',
            displayName: 'AI极客群',
            isGroup: true,
            identityKind: 'dom-binding',
            lastSnippet: '@助手 看看这个',
            unreadCount: 0,
          },
        ],
      };
    },
    async readChatMessages() {
      return { gate, found: true, messages: [] };
    },
    async sendChatReply() {
      return { outcome: 'confirmed' as const, gate, message: '已确认发出回复。' };
    },
    async applySilentMode(nextSilent, options) {
      silent = nextSilent;
      const minimized = Boolean(nextSilent && options?.minimizeWindow && !gate.loginRequired && !gate.verificationRequired);
      return {
        applied: true,
        silent,
        minimized,
        windowState: minimized ? 'minimized' : 'normal',
        message: minimized ? '已静音并最小化窗口。' : '已更新静音状态。',
      };
    },
    async close() {
      open = false;
    },
  };
}

describe('DSH Douyin Agent Plugin E2E', () => {
  it('registers 35 tools, per-provider model catalog, autonomous watch loop, drafts, and privacy gates', async () => {
    const tmp = makeTempDir('douyin-e2e-');
    const mockBrowser = createMockDouyinBrowser();
    const registeredTools = new Map<string, DshToolDefinition>();
    const registeredCommands = new Map<string, DshCommandDefinition>();
    const fetchHandlers = new Map<string, (req: Request) => Promise<Response>>();
    const cleanups: Array<() => void | Promise<void>> = [];
    let savedImages = 0;

    const mockLlm: DshLlmService = {
      listProviders: () => [
        { id: 'workbuddy', displayName: 'WorkBuddy' },
        { id: 'deepseek', name: 'DeepSeek' },
      ],
      listModels: (provider) => {
        if (!provider) throw new Error('DSH host requires provider argument in listModels(provider)');
        if (provider === 'workbuddy') {
          return [{ id: 'wb-vision', displayName: 'WorkBuddy Vision', inputModalities: ['text', 'image'] }];
        }
        return [{ id: 'deepseek-vl', name: 'DeepSeek VL', provider: 'deepseek', inputModalities: ['text', 'image'] }];
      },
      async resolveModelInfo(provider, model) {
        return { id: model, provider, inputModalities: ['text', 'image'] };
      },
      async *stream({ system }) {
        if (system?.includes('草稿助手')) {
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              candidates: [{ angle: '细节共鸣', text: '把本地插件和工作流解耦讲得很透彻，收藏慢慢琢磨！' }],
            }),
          };
        } else {
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              action: 'stop',
              summary: '分享了独立开发者用 AI 插件优化桌面效率的实践方案。',
              keyTakeaways: ['本地持久化会话', '开关分层与护栏'],
              visualHighlights: ['屏幕演示了清晰的分层目录结构'],
              interestTopic: 'AI工作流',
              interestSignal: 'like',
              reflection: '信息密度高且画面清晰，值得重点归档。',
              shouldArchive: true,
            }),
          };
        }
        yield { type: 'usage', usage: { inputTokens: 180, outputTokens: 95, totalTokens: 275 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };

    const services: Record<string, unknown> = {
      llm: mockLlm,
      attachments: {
        async saveImages(images: Array<{ data: Buffer; mediaType: string }>) {
          savedImages += images.length;
          return images.map((_, i) => ({ attachmentId: `att-${savedImages}-${i}` }));
        },
      },
      commands: {
        register(cmd: DshCommandDefinition) {
          registeredCommands.set(cmd.name, cmd);
          return () => registeredCommands.delete(cmd.name);
        },
      },
      webServer: {
        register(_route: DshWebRoute) {
          return () => {};
        },
      },
      connection: {
        fetch: {
          register(spec: { path: string; methods: string[]; fetch: (req: Request) => Promise<Response> }) {
            fetchHandlers.set(spec.path, spec.fetch);
            return () => fetchHandlers.delete(spec.path);
          },
        },
      },
    };

    const ctx: DshCordisContext = {
      tools: {
        register(tool) {
          registeredTools.set(tool.name, tool);
          return () => registeredTools.delete(tool.name);
        },
      },
      get: (s) => services[s],
      inject(deps, cb) {
        const sub: DshCordisContext = {
          ...ctx,
          commands: services.commands as DshCordisContext['commands'],
          webServer: services.webServer as DshCordisContext['webServer'],
          connection: services.connection as DshCordisContext['connection'],
          effect(fn) {
            const c = fn();
            if (c) cleanups.push(c);
          },
        };
        if (deps.every((d) => Boolean(services[d]))) cb(sub);
        return { dispose: () => {}, await: async () => {} };
      },
      effect(fn) {
        const c = fn();
        if (c) cleanups.push(c);
      },
    };

    try {
      assert.equal(pluginName, 'douyin-agent');
      await apply(ctx, { dataDir: tmp, browserFactory: () => mockBrowser, enableScheduler: false });

      assert.equal(registeredTools.size, 35);
      assert.ok(registeredCommands.has('douyin-open'));

      // Check per-provider model catalog loaded WorkBuddy + DeepSeek models
      const stateFetch = fetchHandlers.get(`${SETTINGS_API_PREFIX}/state`)!;
      const stRes = await stateFetch(new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/state`, { method: 'GET' }));
      assert.equal(stRes.status, 200);
      const stJson = (await stRes.json()) as {
        token: string;
        modelCatalog: {
          providers: Array<{ id: string; name: string }>;
          models: Array<{ id: string; provider: string; supportsImages: boolean }>;
        };
      };
      assert.equal(stJson.modelCatalog.providers.length, 2);
      assert.ok(stJson.modelCatalog.models.some((m) => m.provider === 'workbuddy' && m.id === 'wb-vision'));

      // CSRF protection on writes
      const updFetch = fetchHandlers.get(`${SETTINGS_API_PREFIX}/settings/update`)!;
      const unauth = await updFetch(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/settings/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ switches: { autoWatch: true } }),
        }),
      );
      assert.equal(unauth.status, 403);

      // Enable autonomous watch + exclude "广告" + WorkBuddy model
      const okUpd = await updFetch(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/settings/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({
            switches: { autoWatch: true, structuredNotes: true, draftStudio: true, draftComment: true, draftShare: true },
            watchScope: { mode: 'recommend', excludeKeywords: ['广告'], skipLive: true, autoArchiveNotes: true, autoGenerateDrafts: true },
            model: { provider: 'workbuddy', model: 'wb-vision' },
          }),
        }),
      );
      assert.equal(okUpd.status, 200);

      // Run autonomous watch: skips live preview (idx 0) and excluded ad (idx 1), watches & archives video 2, creates 2 drafts, updates interest
      const watchStart = registeredTools.get('douyin_watch_start')!;
      const watchOut = (await watchStart.execute({ maxVideos: 5, ignoreWindow: true })) as {
        result: { run: { status: string; watchedCount: number; skippedCount: number; archivedCount: number; draftsCreated: number } };
      };
      assert.equal(watchOut.result.run.status, 'completed');
      assert.equal(watchOut.result.run.skippedCount, 2);
      assert.equal(watchOut.result.run.watchedCount, 1);
      assert.equal(watchOut.result.run.archivedCount, 1);
      assert.equal(watchOut.result.run.draftsCreated, 2);

      // Verify assistFillComment guard & never-submit invariant
      const draftsOut = (await registeredTools.get('douyin_draft_list')!.execute({ kind: 'comment' })) as {
        result: { drafts: Array<{ id: string }> };
      };
      const draftId = draftsOut.result.drafts[0]!.id;
      await assert.rejects(
        () => registeredTools.get('douyin_draft_update')!.execute({ draftId, fillIntoComposer: true }),
        /人工确认辅助填入评论框/,
      );

      await updFetch(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/settings/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({ switches: { assistFillComment: true } }),
        }),
      );
      const fillOut = (await registeredTools.get('douyin_draft_update')!.execute({
        draftId,
        fillIntoComposer: true,
      })) as { result: { assistFill: { filled: boolean; submitted: boolean } } };
      assert.equal(fillOut.result.assistFill.filled, true);
      assert.equal(fillOut.result.assistFill.submitted, false);

      // Verify v0.2.0 transport endpoints: memory, write-only media key, friend discovery, diagnostics repair
      const memRes = await fetchHandlers.get(`${SETTINGS_API_PREFIX}/memory/remember`)!(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/memory/remember`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({ content: '我偏好效率工具类内容', kind: 'preference' }),
        }),
      );
      assert.equal(memRes.status, 200);

      const mediaKeySecret = 'sk-e2e-write-only-secret-0001';
      const credRes = await fetchHandlers.get(`${SETTINGS_API_PREFIX}/media/credentials`)!(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/media/credentials`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({ backend: 'mimo', apiKey: mediaKeySecret }),
        }),
      );
      assert.equal(credRes.status, 200);
      const credText = await credRes.text();
      assert.equal(credText.includes(mediaKeySecret), false);

      const contactsRes = await fetchHandlers.get(`${SETTINGS_API_PREFIX}/friends/contacts`)!(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/friends/contacts`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({}),
        }),
      );
      assert.equal(contactsRes.status, 200);
      const contactsJson = (await contactsRes.json()) as { contacts: Array<{ id: string }> };
      assert.equal(contactsJson.contacts.length, 2);

      // Enable silentWatch -> run diagnostics -> one-shot repair
      await updFetch(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/settings/update`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({ switches: { silentWatch: true } }),
        }),
      );
      const diagRes = await fetchHandlers.get(`${SETTINGS_API_PREFIX}/diagnostics`)!(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/diagnostics`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({}),
        }),
      );
      assert.equal(diagRes.status, 200);
      const diagJson = (await diagRes.json()) as { report: { reportId: string; repairableActions: Array<{ id: string }> } };
      assert.ok(diagJson.report.repairableActions.some((a) => a.id === 'reapply_silent'));

      const repairRes = await fetchHandlers.get(`${SETTINGS_API_PREFIX}/diagnostics/repair`)!(
        new Request(`http://127.0.0.1${SETTINGS_API_PREFIX}/diagnostics/repair`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: stJson.token },
          body: JSON.stringify({ reportId: diagJson.report.reportId, action: 'reapply_silent' }),
        }),
      );
      assert.equal(repairRes.status, 200);

      // Verify douyin_observe returns storyboard manifest & douyin_video_zoom succeeds
      const obs = (await registeredTools.get('douyin_observe')!.execute(
        { seconds: 2 },
        { agent: { options: { provider: 'workbuddy', model: 'wb-vision' } } },
      )) as { result: { storyboard: { status: string; sampleId?: string; videoId?: string } } };
      assert.equal(obs.result.storyboard.status, 'storyboard');
      assert.ok(obs.result.storyboard.sampleId);
      const zoomOut = (await registeredTools.get('douyin_video_zoom')!.execute(
        {
          sampleId: obs.result.storyboard.sampleId,
          cell: 2,
          videoId: obs.result.storyboard.videoId,
        },
        { agent: { options: { provider: 'workbuddy', model: 'wb-vision' } } },
      )) as { images: unknown[]; result: { cell: number } };
      assert.equal(zoomOut.result.cell, 2);
      assert.equal(zoomOut.images.length, 1);

      // Privacy gate check: private chat visible blocks screenshots from reaching attachments
      const beforeImgs = savedImages;
      mockBrowser.setGate({ loginRequired: false, verificationRequired: false, privateChatVisible: true, message: '私信面板可见' });
      const shot = (await registeredTools.get('douyin_screenshot')!.execute(
        {},
        { agent: { options: { provider: 'workbuddy', model: 'wb-vision' } } },
      )) as { images: unknown[]; imageStatus: string };
      assert.equal(shot.images.length, 0);
      assert.equal(savedImages, beforeImgs);
      assert.ok(shot.imageStatus.includes('私信'));
    } finally {
      for (const c of cleanups.reverse()) await c();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
