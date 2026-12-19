import type {
  DshAttachmentsService,
  DshCordisContext,
  DshCordisFiber,
  DshLlmService,
} from './types.js';
import { ensureRuntimeDirectories, resolveRuntimePaths } from './config/paths.js';
import { SettingsStore } from './config/settings-store.js';
import { UsageLedger } from './config/usage-ledger.js';
import { DouyinSession, type DouyinBrowserAdapter } from './browser/douyin-session.js';
import { LlmBridge } from './services/llm-bridge.js';
import { PersonaStore } from './services/persona-store.js';
import { NotesStore } from './services/notes-store.js';
import { DraftStore } from './services/draft-store.js';
import { ReportService } from './services/report-service.js';
import { WatchEngine } from './services/watch-engine.js';
import { DiagnosticsService } from './services/diagnostics-service.js';
import { StoryboardService } from './services/storyboard-service.js';
import { MemoryStore } from './services/memory-store.js';
import { MediaService } from './services/media-service.js';
import { AutoCommentService } from './services/comment-service.js';
import { ChatShareService } from './services/chat-share-service.js';
import { createDouyinToolDefinitions } from './plugin/tool-registry.js';
import { createDouyinOpenCommand } from './plugin/command-registry.js';
import { bindSettingsTransport, SettingsApiController } from './plugin/settings-transport.js';

export const name = 'douyin-agent';
export const inject = ['tools'];

export interface DouyinPluginConfig {
  dataDir?: string;
  browserFactory?: () => DouyinBrowserAdapter;
  enableScheduler?: boolean;
}

function optionalService<T>(ctx: DshCordisContext, service: string): T | undefined {
  try {
    return (ctx.get?.(service) ?? (ctx as unknown as Record<string, unknown>)[service]) as T | undefined;
  } catch {
    return undefined;
  }
}

export async function apply(ctx: DshCordisContext, config: DouyinPluginConfig = {}): Promise<void> {
  const paths = resolveRuntimePaths(config.dataDir);
  ensureRuntimeDirectories(paths);

  const settingsStore = new SettingsStore(paths.settingsFile);
  const ledger = new UsageLedger(paths.ledgerFile);

  let browserInstance: DouyinBrowserAdapter | null = null;
  let disposed = false;

  const getBrowser = (): DouyinBrowserAdapter => {
    if (disposed) throw new Error('dsh-plugin-douyin 插件已卸载。');
    if (!browserInstance) {
      browserInstance = config.browserFactory
        ? config.browserFactory()
        : new DouyinSession(paths, settingsStore);
    }
    return browserInstance;
  };

  const browserProxy = new Proxy({} as DouyinBrowserAdapter, {
    get(_target, prop) {
      const inst = getBrowser();
      const val = Reflect.get(inst, prop, inst);
      return typeof val === 'function' ? val.bind(inst) : val;
    },
  });

  const llmBridge = new LlmBridge({
    getLlm: () => optionalService<DshLlmService>(ctx, 'llm'),
    getAttachments: () => optionalService<DshAttachmentsService>(ctx, 'attachments'),
    settingsStore,
    ledger,
  });

  const personaStore = new PersonaStore(paths);
  const memoryStore = new MemoryStore(paths.memoriesFile);
  const storyboardService = new StoryboardService(settingsStore);
  const mediaService = new MediaService(paths, settingsStore);
  const notesStore = new NotesStore(paths);
  const draftStore = new DraftStore({
    filePath: paths.draftsFile,
    settingsStore,
    llmBridge,
  });
  const commentService = new AutoCommentService({
    filePath: paths.commentReceiptsFile,
    settingsStore,
    llmBridge,
  });
  const chatShareService = new ChatShareService({
    shareFile: paths.shareReceiptsFile,
    chatFile: paths.chatStateFile,
    settingsStore,
    getBrowser,
    llmBridge,
    personaStore,
    memoryStore,
  });
  const reportService = new ReportService({
    paths,
    settingsStore,
    personaStore,
    notesStore,
    draftStore,
    ledger,
  });

  const watchEngine = new WatchEngine({
    paths,
    settingsStore,
    ledger,
    browser: browserProxy,
    llmBridge,
    personaStore,
    notesStore,
    draftStore,
    reportService,
    storyboardService,
    mediaService,
    commentService,
    chatShareService,
  });

  let transportBinding: ReturnType<typeof bindSettingsTransport> | null = null;

  const diagnosticsService = new DiagnosticsService({
    paths,
    settingsStore,
    ledger,
    browser: browserProxy,
    llmBridge,
    watchEngine,
    mediaService,
    commentService,
    chatShareService,
    getTransportStatus: () =>
      transportBinding?.status() ?? { webServer: false, connectionFetch: false, connectionRpc: false },
  });

  const apiController = new SettingsApiController({
    settingsStore,
    ledger,
    getBrowser,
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

  const tools = createDouyinToolDefinitions({
    ctx,
    settingsStore,
    ledger,
    getBrowser,
    personaStore,
    notesStore,
    draftStore,
    reportService,
    watchEngine,
    diagnosticsService,
    storyboardService,
    memoryStore,
    mediaService,
    chatShareService,
  });

  const disposers: Array<(() => void) | void> = [];
  const lifetime = new AbortController();
  let commandFiber: DshCordisFiber | undefined;
  let cleanupPromise: Promise<void> | undefined;

  const teardown = (): Promise<void> =>
    (cleanupPromise ??= (async () => {
      disposed = true;
      watchEngine.stopScheduler();
      chatShareService.stop();
      storyboardService.clear();
      await watchEngine.stop('抖音插件正在卸载。').catch(() => {});
      lifetime.abort(new Error('抖音插件已卸载。'));
      await commandFiber?.dispose();
      await transportBinding?.dispose();
      for (const dispose of disposers.reverse()) dispose?.();
      if (browserInstance) {
        await browserInstance.close().catch(() => {});
        browserInstance = null;
      }
    })());

  try {
    for (const tool of tools) disposers.push(ctx.tools.register(tool));

    const openCmd = createDouyinOpenCommand({
      getBrowser,
      settingsStore,
      lifetimeSignal: lifetime.signal,
    });

    if (typeof ctx.inject === 'function') {
      commandFiber = ctx.inject(['commands'], (cmdCtx) => {
        if (!cmdCtx.commands?.register) return;
        const dispose = cmdCtx.commands.register(openCmd);
        cmdCtx.effect?.(() => dispose);
      });
      if (optionalService(ctx, 'commands')) await commandFiber.await?.();

      transportBinding = bindSettingsTransport(ctx, apiController);
      await transportBinding.ready();
    } else if (ctx.commands?.register) {
      disposers.push(ctx.commands.register(openCmd));
    }

    if (config.enableScheduler !== false) {
      watchEngine.startScheduler();
    }

    ctx.effect?.(() => teardown);
  } catch (error) {
    await teardown();
    throw error;
  }
}

export * from './types.js';
export { resolveRuntimePaths, ensureRuntimeDirectories, shanghaiDateString } from './config/paths.js';
export { SettingsStore, createDefaultSettings } from './config/settings-store.js';
export { UsageLedger, isWithinScheduleWindows } from './config/usage-ledger.js';
export { PersonaStore } from './services/persona-store.js';
export { MemoryStore } from './services/memory-store.js';
export { StoryboardService } from './services/storyboard-service.js';
export { MediaService } from './services/media-service.js';
export { AutoCommentService } from './services/comment-service.js';
export { ChatShareService } from './services/chat-share-service.js';
export { NotesStore, renderDouyinNoteMarkdown } from './services/notes-store.js';
export { DraftStore } from './services/draft-store.js';
export { ReportService } from './services/report-service.js';
export { WatchEngine } from './services/watch-engine.js';
export { DiagnosticsService } from './services/diagnostics-service.js';
export { SettingsApiController } from './plugin/settings-transport.js';

export default { name, inject, apply };
