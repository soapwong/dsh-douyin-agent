import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CapturedFrame,
  DouyinPageState,
  InterestSignal,
  RuntimePaths,
  WatchEngineState,
  WatchEventItem,
  WatchRunSummary,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString } from '../config/paths.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import { canonicalDouyinVideoUrl, matchesWatchTopicScope } from '../browser/douyin-helpers.js';
import { classifyLlmError, extractJsonObject, type LlmBridge } from './llm-bridge.js';
import type { PersonaStore } from './persona-store.js';
import type { NotesStore } from './notes-store.js';
import type { DraftStore } from './draft-store.js';
import type { ReportService } from './report-service.js';
import type { StoryboardService } from './storyboard-service.js';
import type { MediaService } from './media-service.js';
import type { AutoCommentService } from './comment-service.js';
import type { ChatShareService } from './chat-share-service.js';

export type { WatchEngineState } from '../types.js';

interface WatchDecision {
  action: 'watch_more' | 'next' | 'stop';
  summary: string;
  keyTakeaways: string[];
  visualHighlights: string[];
  interestTopic?: string;
  interestSignal?: InterestSignal;
  reflection?: string;
  shouldArchive: boolean;
  shouldComment?: boolean;
  shareToIds?: string[];
}

export interface WatchRunOptions {
  trigger?: 'manual' | 'scheduled' | 'tool';
  maxVideos?: number;
  ignoreWindow?: boolean;
  signal?: AbortSignal;
}

const MAX_RECENT_EVENTS = 20;
const MAX_CONSECUTIVE_DUP_SKIPS = 10;

function extractWorkIdFromUrl(url: string): string | null {
  const m = /\/(?:video|note)\/(\d+)/.exec(url);
  return m?.[1] ?? null;
}

export class WatchEngine {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private readonly ledger: UsageLedger;
  private readonly browser: DouyinBrowserAdapter;
  private readonly llmBridge: LlmBridge;
  private readonly personaStore: PersonaStore;
  private readonly notesStore: NotesStore;
  private readonly draftStore: DraftStore;
  private readonly reportService: ReportService;
  private readonly storyboardService?: StoryboardService;
  private readonly mediaService?: MediaService;
  private readonly commentService?: AutoCommentService;
  private readonly chatShareService?: ChatShareService;

  private activeController: AbortController | null = null;
  private currentRun: WatchRunSummary | null = null;
  private lastRun: WatchRunSummary | null = null;
  private blockedReason = '';
  private schedulerTimer: NodeJS.Timeout | null = null;
  private lastScheduledMs = 0;
  private nextCheckAt: string | null = null;
  private currentPhase = '';
  private currentWork: { videoId?: string; title?: string; author?: string; url?: string } | null = null;
  private recentEvents: WatchEventItem[] = [];

  constructor(options: {
    paths: RuntimePaths;
    settingsStore: SettingsStore;
    ledger: UsageLedger;
    browser: DouyinBrowserAdapter;
    llmBridge: LlmBridge;
    personaStore: PersonaStore;
    notesStore: NotesStore;
    draftStore: DraftStore;
    reportService: ReportService;
    storyboardService?: StoryboardService;
    mediaService?: MediaService;
    commentService?: AutoCommentService;
    chatShareService?: ChatShareService;
  }) {
    this.paths = options.paths;
    this.settingsStore = options.settingsStore;
    this.ledger = options.ledger;
    this.browser = options.browser;
    this.llmBridge = options.llmBridge;
    this.personaStore = options.personaStore;
    this.notesStore = options.notesStore;
    this.draftStore = options.draftStore;
    this.reportService = options.reportService;
    this.storyboardService = options.storyboardService;
    this.mediaService = options.mediaService;
    this.commentService = options.commentService;
    this.chatShareService = options.chatShareService;
    this.lastRun = this.loadLastRun();
  }

  private loadLastRun(): WatchRunSummary | null {
    if (!fs.existsSync(this.paths.watchLogFile)) return null;
    try {
      const lines = fs
        .readFileSync(this.paths.watchLogFile, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const last = lines[lines.length - 1];
      return last ? (JSON.parse(last) as WatchRunSummary) : null;
    } catch {
      return null;
    }
  }

  private appendRunLog(run: WatchRunSummary): void {
    try {
      fs.mkdirSync(path.dirname(this.paths.watchLogFile), { recursive: true });
      fs.appendFileSync(this.paths.watchLogFile, `${JSON.stringify(run)}\n`, 'utf8');
    } catch {
      // Ignore audit log IO errors
    }
  }

  private pushEvent(event: Omit<WatchEventItem, 'id' | 'timestamp'>): void {
    const item: WatchEventItem = {
      id: `evt_${randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      ...event,
    };
    this.recentEvents.push(item);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
    }
  }

  private setPhase(phase: string, message?: string): void {
    this.currentPhase = phase;
    if (message) {
      this.pushEvent({
        kind: 'phase',
        phase,
        videoId: this.currentWork?.videoId,
        title: this.currentWork?.title,
        message,
      });
    }
  }

  state(): WatchEngineState {
    return {
      running: Boolean(this.currentRun && this.currentRun.status === 'running'),
      schedulerActive: Boolean(this.schedulerTimer),
      currentRun: this.currentRun ? structuredClone(this.currentRun) : null,
      lastRun: this.lastRun ? structuredClone(this.lastRun) : null,
      blockedReason: this.blockedReason,
      nextCheckAt: this.nextCheckAt,
      currentPhase: this.currentPhase,
      currentWork: this.currentWork ? { ...this.currentWork } : null,
      recentEvents: this.recentEvents.map((e) => ({ ...e })),
    };
  }

  clearBlock(): void {
    this.blockedReason = '';
  }

  startScheduler(): void {
    if (this.schedulerTimer) return;
    this.nextCheckAt = new Date(Date.now() + 60_000).toISOString();
    this.schedulerTimer = setInterval(() => {
      this.nextCheckAt = new Date(Date.now() + 60_000).toISOString();
      void this.maybeRunScheduled();
    }, 60_000);
    this.schedulerTimer.unref?.();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.nextCheckAt = null;
  }

  private async maybeRunScheduled(): Promise<void> {
    if (this.currentRun?.status === 'running' || this.blockedReason) return;
    const settings = this.settingsStore.get();
    if (!settings.switches.autoWatch || !settings.switches.browserControl) return;
    if (Date.now() - this.lastScheduledMs < settings.schedule.intervalMinutes * 60_000) return;
    if (!isWithinScheduleWindows(settings.schedule).allowed) return;
    if (!this.ledger.checkQuota(settings.schedule).ok) return;
    if (!this.llmBridge.isConfigured()) return;

    this.lastScheduledMs = Date.now();
    await this.runOnce({ trigger: 'scheduled' }).catch(() => {});
  }

  async stop(reason = '用户已停止自主观看。'): Promise<WatchEngineState> {
    if (this.activeController) {
      this.activeController.abort(new Error(reason));
    }
    await this.browser.pause().catch(() => {});
    return this.state();
  }

  private prepareRun(options: WatchRunOptions): {
    run: WatchRunSummary;
    controller: AbortController;
    signal: AbortSignal;
  } {
    const settings = this.settingsStore.get();
    this.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
    this.settingsStore.assertFeatureEnabled('autoWatch', '自主刷抖音');

    if (!this.llmBridge.isConfigured()) {
      const msg = '尚未配置可用的 DSH 模型，请先在「设置 → 抖音助手 → 模型与风格」选择提供商与模型后再启动自主观看。';
      this.blockedReason = msg;
      this.pushEvent({ kind: 'error', message: msg });
      throw new Error(msg);
    }

    if (!options.ignoreWindow) {
      const win = isWithinScheduleWindows(settings.schedule);
      if (!win.allowed) throw new Error(win.reason);
    }

    const quota = this.ledger.checkQuota(settings.schedule);
    if (!quota.ok) throw new Error(quota.reason);

    const controller = new AbortController();
    this.activeController = controller;
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

    const run: WatchRunSummary = {
      runId: `watch_${randomUUID().slice(0, 10)}`,
      trigger: options.trigger ?? 'manual',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: 'running',
      watchedCount: 0,
      skippedCount: 0,
      archivedCount: 0,
      draftsCreated: 0,
      invalidDecisions: 0,
      stopReason: '',
    };
    this.currentRun = run;
    this.blockedReason = '';
    this.recentEvents = [];
    this.currentWork = null;
    this.setPhase('starting', `正在启动自主观看（模式：${settings.watchScope.mode === 'topic' ? '主题探索' : '推荐流'}）`);

    return { run, controller, signal };
  }

  startBackground(options: WatchRunOptions = {}): WatchEngineState {
    if (this.currentRun?.status === 'running') {
      return this.state();
    }
    const { run, signal } = this.prepareRun(options);
    void this.executeRun(run, options, signal).catch(() => {
      // executeRun handles status, stopReason, and cleanup internally
    });
    return this.state();
  }

  async runOnce(options: WatchRunOptions = {}): Promise<WatchRunSummary> {
    if (this.currentRun?.status === 'running') {
      throw new Error('已有抖音自主观看在运行，请先停止后再启动。');
    }
    const { run, signal } = this.prepareRun(options);
    return this.executeRun(run, options, signal);
  }

  private async executeRun(
    run: WatchRunSummary,
    options: WatchRunOptions,
    signal: AbortSignal,
  ): Promise<WatchRunSummary> {
    const settings = this.settingsStore.get();
    const targetVideos =
      options.maxVideos !== undefined
        ? Math.max(1, Math.min(200, options.maxVideos))
        : settings.schedule.videosPerRun !== null
          ? Math.max(1, Math.min(200, settings.schedule.videosPerRun))
          : 200;
    const today = shanghaiDateString();
    const seenIds = new Set<string>();

    try {
      // Check model vision capability once at run start
      let supportsImages: boolean | null = null;
      try {
        const catalog = await this.llmBridge.getCatalog(signal);
        supportsImages = catalog.supportsImages;
      } catch {
        supportsImages = null;
      }
      if (supportsImages === false) {
        this.pushEvent({
          kind: 'phase',
          phase: 'starting',
          message: '当前模型为纯文本模式（不支持图像输入），决策将仅依据标题、标签、评论与可选音轨转写，不会声称看到画面。',
        });
      }

      this.setPhase('opening_browser', '正在准备专用抖音浏览器窗口');
      const opened = await this.browser.openBrowser(signal, {
        focus: false,
        ensureRecommend: settings.watchScope.mode === 'recommend',
      });
      if (opened.state.gate.loginRequired || opened.state.gate.verificationRequired) {
        run.status = 'blocked';
        run.stopReason = opened.state.gate.message || '抖音需要登录或安全验证，自主观看已暂停。';
        this.blockedReason = run.stopReason;
        this.pushEvent({ kind: 'error', message: run.stopReason });
      } else {
        // Topic search mode: gather unwatched search URLs first (never silently fall back to recommend feed)
        const topicQueue: string[] = [];
        if (settings.watchScope.mode === 'topic') {
          this.setPhase('searching_topics', `正在搜索主题关键词：${settings.watchScope.topics.join('、') || '(未填)'}`);
          if (settings.watchScope.topics.length === 0) {
            run.status = 'completed';
            run.stopReason = '主题模式未配置搜索关键词，已停止本轮观看（不会自动回退到推荐流）。';
            this.pushEvent({ kind: 'skip', message: run.stopReason });
          } else {
            const rawUrls: string[] = [];
            for (const topic of settings.watchScope.topics.slice(0, 3)) {
              signal.throwIfAborted();
              const searchRes = await this.browser.search({ query: topic, limit: 8, signal });
              if (searchRes.state.gate.loginRequired || searchRes.state.gate.verificationRequired) {
                run.status = 'blocked';
                run.stopReason = searchRes.state.gate.message || '搜索时触发登录或安全验证，已暂停。';
                this.blockedReason = run.stopReason;
                this.pushEvent({ kind: 'error', message: run.stopReason });
                break;
              }
              for (const card of searchRes.results) {
                if (card.url && !rawUrls.includes(card.url)) {
                  rawUrls.push(card.url);
                }
              }
            }
            if (run.status === 'running') {
              for (const url of rawUrls) {
                const candidateId = extractWorkIdFromUrl(url);
                if (candidateId && this.personaStore.hasWatchedToday(candidateId, today)) {
                  run.skippedCount += 1;
                  this.pushEvent({
                    kind: 'skip',
                    videoId: candidateId,
                    message: `主题队列跳过今日已看作品：${candidateId}`,
                  });
                  continue;
                }
                topicQueue.push(url);
              }
              if (topicQueue.length === 0) {
                run.status = 'completed';
                run.stopReason = '主题搜索未找到今日未看的新作品，已停止本轮观看（不会自动回退到推荐流）。';
                this.pushEvent({ kind: 'skip', message: run.stopReason });
              }
            }
          }
        }

        if (run.status === 'running' && settings.switches.silentWatch) {
          await this.browser.applySilentMode(true, { minimizeWindow: true, signal }).catch(() => {});
        }

        let consecutiveInvalid = 0;
        let consecutiveSwitchFailures = 0;
        let consecutiveDupSkips = 0;
        let topicCursor = 0;
        let runCommentAttempts = 0;
        let lastLlmError = '';

        while (run.status === 'running' && run.watchedCount < targetVideos) {
          signal.throwIfAborted();

          const liveQuota = this.ledger.checkQuota(settings.schedule);
          if (!liveQuota.ok) {
            run.stopReason = liveQuota.reason;
            this.pushEvent({ kind: 'phase', phase: 'quota', message: liveQuota.reason });
            break;
          }

          if (settings.watchScope.mode === 'topic') {
            if (topicCursor >= topicQueue.length) {
              run.stopReason = '本轮主题队列中的视频已全部浏览完毕。';
              break;
            }
            const nextUrl = topicQueue[topicCursor++]!;
            this.setPhase('navigating', `正在打开主题作品 ${topicCursor}/${topicQueue.length}`);
            await this.browser.openVideo({ url: nextUrl, signal });
          }

          this.setPhase('observing', '正在观察当前作品并采样画面');
          const observed = await this.browser.observe({ seconds: 4, maxFrames: 3, signal });
          const st = observed.state;

          if (st.gate.loginRequired || st.gate.verificationRequired) {
            run.status = 'blocked';
            run.stopReason = st.gate.message || '观看过程中触发登录或安全验证，已暂停。';
            this.blockedReason = run.stopReason;
            this.pushEvent({ kind: 'error', message: run.stopReason });
            break;
          }

          // Skip live preview / live room if configured
          if ((st.pageKind === 'live-preview' || st.pageKind === 'live-room') && settings.watchScope.skipLive) {
            run.skippedCount += 1;
            this.pushEvent({ kind: 'skip', message: '跳过直播卡片/直播间' });
            if (settings.watchScope.mode !== 'topic') {
              const sw = await this.browser.nextVideo(signal);
              if (!sw.changed) {
                consecutiveSwitchFailures += 1;
                if (consecutiveSwitchFailures >= 3) {
                  run.stopReason = '连续三次切换直播卡片失败，已安全停止本轮观看。';
                  break;
                }
              } else {
                consecutiveSwitchFailures = 0;
              }
            }
            continue;
          }

          const workId = st.video?.id ?? st.imagePost?.id;
          if (!workId) {
            run.skippedCount += 1;
            this.pushEvent({ kind: 'skip', message: `未识别到作品 ID（pageKind=${st.pageKind}），跳过` });
            if (settings.watchScope.mode !== 'topic') {
              const sw = await this.browser.nextVideo(signal);
              if (!sw.changed) {
                consecutiveSwitchFailures += 1;
                if (consecutiveSwitchFailures >= 3) {
                  run.stopReason = `未能识别当前抖音作品且连续切视频失败（pageKind=${st.pageKind}, url=${st.url}），请确认专用浏览器处于抖音推荐视频播放页。`;
                  break;
                }
              } else {
                consecutiveSwitchFailures = 0;
              }
            }
            continue;
          }

          const title = st.video?.title || st.imagePost?.title || '(无标题作品)';
          const author = st.video?.author || st.imagePost?.author || '未知作者';
          const url = st.video?.url || st.imagePost?.url || canonicalDouyinVideoUrl(workId);
          const tags = st.video?.tags ?? [];
          const kind = st.pageKind === 'image-post' ? 'image-post' : 'video';

          this.currentWork = { videoId: workId, title, author, url };

          // Deduplicate against per-run seenIds and today's watched history before burning LLM quota
          if (seenIds.has(workId) || this.personaStore.hasWatchedToday(workId, today)) {
            run.skippedCount += 1;
            consecutiveDupSkips += 1;
            this.pushEvent({
              kind: 'skip',
              videoId: workId,
              title,
              message: `跳过重复或今日已看作品：《${title.slice(0, 36)}》`,
            });
            if (settings.watchScope.mode !== 'topic') {
              if (consecutiveDupSkips >= MAX_CONSECUTIVE_DUP_SKIPS) {
                run.stopReason = `连续跳过 ${MAX_CONSECUTIVE_DUP_SKIPS} 条今日已看或重复作品，已安全停止本轮观看。`;
                break;
              }
              const sw = await this.browser.nextVideo(signal);
              if (!sw.changed) {
                consecutiveSwitchFailures += 1;
                if (consecutiveSwitchFailures >= 3) {
                  run.stopReason = '跳过重复作品后连续三次切视频失败，已停止本轮观看。';
                  break;
                }
              } else {
                consecutiveSwitchFailures = 0;
              }
            }
            continue;
          }
          consecutiveDupSkips = 0;

          // Check exclude / topic scope
          const scopeCheck = matchesWatchTopicScope({ title, author, tags }, settings.watchScope);
          if (!scopeCheck.matched) {
            run.skippedCount += 1;
            this.pushEvent({
              kind: 'skip',
              videoId: workId,
              title,
              message: `按范围规则跳过：《${title.slice(0, 30)}》（${scopeCheck.reason}）`,
            });
            this.personaStore.recordEvidence({
              videoId: workId,
              url,
              title,
              author,
              kind,
              tags,
              watchedSeconds: observed.watchedSeconds,
              durationSeconds: st.video?.duration ?? null,
              action: 'skipped',
              summary: scopeCheck.reason,
              source: settings.watchScope.mode,
            });
            if (settings.watchScope.mode !== 'topic') {
              await this.browser.nextVideo(signal);
            }
            continue;
          }

          // Optional comment reading (auto-close comment drawer afterward so feed switching stays unobstructed)
          const comments = settings.watchScope.readComments
            ? (await this.browser.readComments({ maxCount: settings.watchScope.maxCommentsPerVideo, closeAfter: true, signal })).comments
            : [];

          // Optional short audio clip ASR (graceful fallback on failure, never blocks watch loop)
          let audioTranscript: string | undefined;
          if (settings.switches.audioTranscribe && this.mediaService) {
            this.setPhase('transcribing', `正在尝试转写视频前段音轨：《${title.slice(0, 30)}》`);
            try {
              const asr = await this.mediaService.listenAndTranscribe(this.browser, { seconds: 6, signal });
              if (asr.transcript.trim()) {
                audioTranscript = asr.transcript.trim().slice(0, 600);
                this.pushEvent({
                  kind: 'audio',
                  videoId: workId,
                  title,
                  message: `已获取音轨转写摘录（${audioTranscript.length} 字）`,
                });
              } else {
                this.pushEvent({
                  kind: 'audio',
                  videoId: workId,
                  title,
                  message: '音轨片段未识别到明确对白，继续基于画面与文字决策。',
                });
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              this.pushEvent({
                kind: 'audio',
                videoId: workId,
                title,
                message: `音轨转写失败已优雅降级（${msg.slice(0, 80)}），继续观看。`,
              });
            }
          }

          // Pack frames into a single numbered storyboard grid when enabled to save multimodal token budget
          const framesForModel = supportsImages === false ? [] : observed.frames;
          const packed = this.storyboardService && framesForModel.length > 0
            ? await this.storyboardService.packFrames(this.browser, framesForModel, signal)
            : { frames: framesForModel, manifest: { status: 'original' as const, inputImages: framesForModel.length, outputImages: framesForModel.length }, summary: '' };

          // Model decision (model guard ensures llmBridge is configured)
          this.setPhase('deciding', `正在评估作品：《${title.slice(0, 36)}》`);
          const decisionOutcome = await this.decideOnWork(
            st,
            packed.frames,
            comments.map((c) => `${c.author}: ${c.content}`),
            packed.summary,
            signal,
            {
              textOnly: supportsImages === false,
              audioTranscript,
            },
          );
          if (!decisionOutcome.valid || !decisionOutcome.decision) {
            consecutiveInvalid += 1;
            run.invalidDecisions += 1;
            if (decisionOutcome.errorMessage) {
              lastLlmError = decisionOutcome.errorMessage;
              this.pushEvent({
                kind: 'error',
                videoId: workId,
                title,
                message: decisionOutcome.errorMessage,
              });
            }
            if (consecutiveInvalid >= 3) {
              run.stopReason = lastLlmError
                ? `连续三次模型决策失败，已安全停止。最近原因：${lastLlmError}`
                : '连续三次模型观看决策无效或截断，已按安全策略停止本轮观看。';
              break;
            }
            continue;
          }
          consecutiveInvalid = 0;
          seenIds.add(workId);

          // Verify video hasn't changed while model was thinking
          const postDecisionState = await this.browser.getState(signal);
          const currentIdNow = postDecisionState.video?.id ?? postDecisionState.imagePost?.id;
          if (currentIdNow && currentIdNow !== workId) {
            this.pushEvent({
              kind: 'skip',
              videoId: workId,
              title,
              message: '等待模型决策期间视频已切换，已丢弃过期决策。',
            });
            continue;
          }

          let decision = decisionOutcome.decision;
          let totalWatchedSec = observed.watchedSeconds;

          // Bounded 1-shot re-decision for watch_more using extra.frames (respecting daily request quota)
          if (decision.action === 'watch_more') {
            this.setPhase('watching_more', `模型选择继续观看：《${title.slice(0, 30)}》`);
            const extra = await this.browser.observe({ seconds: 4, maxFrames: 2, signal });
            totalWatchedSec += extra.watchedSeconds;

            const extraQuota = this.ledger.checkQuota(settings.schedule);
            if (extra.frames.length > 0 && extraQuota.ok) {
              const extraFramesInput = supportsImages === false ? [] : extra.frames;
              const extraPacked = this.storyboardService && extraFramesInput.length > 0
                ? await this.storyboardService.packFrames(this.browser, extraFramesInput, signal)
                : { frames: extraFramesInput, manifest: { status: 'original' as const, inputImages: extraFramesInput.length, outputImages: extraFramesInput.length }, summary: '' };

              this.setPhase('re_deciding', `正在基于补充观察画面重新评估：《${title.slice(0, 30)}》`);
              const reOutcome = await this.decideOnWork(
                extra.state,
                extraPacked.frames,
                comments.map((c) => `${c.author}: ${c.content}`),
                extraPacked.summary,
                signal,
                {
                  textOnly: supportsImages === false,
                  audioTranscript,
                  followUpNote: '这是你选择 watch_more 后的补充观察（单次封顶复评），请直接给出最终 action（next 或 stop）、更完整的摘要与是否归档/评论。',
                },
              );
              if (reOutcome.valid && reOutcome.decision) {
                decision = {
                  ...reOutcome.decision,
                  action: reOutcome.decision.action === 'watch_more' ? 'next' : reOutcome.decision.action,
                };
              } else if (reOutcome.errorMessage) {
                this.pushEvent({
                  kind: 'error',
                  videoId: workId,
                  title,
                  message: `补充复评失败（沿用初次判断）：${reOutcome.errorMessage}`,
                });
              }
            }
          }

          this.pushEvent({
            kind: 'decision',
            videoId: workId,
            title,
            message: `决策=${decision.action}${decision.shouldArchive ? ' · 归档' : ''}${decision.shouldComment ? ' · 建议评论' : ''}：${decision.summary.slice(0, 60)}`,
          });

          this.ledger.recordWatchedVideo();
          this.ledger.recordWatchedSeconds(totalWatchedSec);
          run.watchedCount += 1;

          let archivedNoteId: string | undefined;
          if (settings.switches.structuredNotes && settings.watchScope.autoArchiveNotes && decision.shouldArchive) {
            const savedNote = this.notesStore.saveNote({
              videoId: workId,
              title,
              author,
              url,
              kind,
              tags,
              summary: decision.summary,
              keyTakeaways: decision.keyTakeaways,
              visualHighlights: decision.visualHighlights,
              commentInsights: comments.slice(0, 4).map((c) => `${c.author}：${c.content.slice(0, 80)}`),
              personalReflection: decision.reflection || '',
              audioTranscript,
              watchedSeconds: totalWatchedSec,
              durationSeconds: st.video?.duration ?? null,
            });
            archivedNoteId = savedNote.id;
            run.archivedCount += 1;
            this.pushEvent({
              kind: 'note',
              videoId: workId,
              title,
              noteId: savedNote.id,
              message: `已沉淀结构化笔记：${savedNote.id}`,
            });
          }

          const generatedDraftIds: string[] = [];
          if (settings.switches.draftStudio && settings.watchScope.autoGenerateDrafts && decision.shouldArchive) {
            if (settings.switches.draftComment) {
              const d = await this.draftStore.createDraft({
                kind: 'comment',
                video: { videoId: workId, title, author, url, tags, comments },
                frames: packed.frames,
                signal,
              });
              generatedDraftIds.push(d.id);
              run.draftsCreated += 1;
              this.pushEvent({
                kind: 'draft',
                videoId: workId,
                title,
                message: `已生成评论草稿${d.fallbackReason ? `（已降级模板：${d.fallbackReason}）` : ''}`,
              });
            }
            if (settings.switches.draftShare) {
              const d = await this.draftStore.createDraft({
                kind: 'share',
                video: { videoId: workId, title, author, url, tags, comments },
                frames: packed.frames,
                signal,
              });
              generatedDraftIds.push(d.id);
              run.draftsCreated += 1;
              this.pushEvent({
                kind: 'draft',
                videoId: workId,
                title,
                message: `已生成分享草稿${d.fallbackReason ? `（已降级模板：${d.fallbackReason}）` : ''}`,
              });
            }
          }

          // Optional controlled autonomous public comment (default OFF; tightened to decision.shouldComment === true)
          if (this.commentService && settings.switches.autoPublicComment && decision.shouldComment === true) {
            const cRes = await this.commentService
              .maybeCommentCurrentVideo({
                browser: this.browser,
                videoId: workId,
                title,
                author,
                frames: packed.frames,
                runAttemptsSoFar: runCommentAttempts,
                signal,
              })
              .catch(() => ({ attempted: false, reason: 'comment-error' }));
            if (cRes.attempted) runCommentAttempts += 1;
          }

          // Optional autonomous video card sharing to allowlisted friends/groups (default OFF)
          if (
            this.chatShareService &&
            settings.switches.friendInteractions &&
            settings.switches.autoShare &&
            Array.isArray(decision.shareToIds) &&
            decision.shareToIds.length > 0
          ) {
            for (const recipientId of decision.shareToIds.slice(0, 3)) {
              signal.throwIfAborted();
              await this.chatShareService
                .forwardVideo({
                  recipientId,
                  videoId: workId,
                  videoTitle: title,
                  autonomous: true,
                  signal,
                })
                .catch(() => {});
            }
          }

          const evidence = this.personaStore.recordEvidence({
            videoId: workId,
            url,
            title,
            author,
            kind,
            tags,
            watchedSeconds: totalWatchedSec,
            durationSeconds: st.video?.duration ?? null,
            action: archivedNoteId ? 'archived' : decision.action === 'next' ? 'skipped' : 'watched',
            summary: decision.summary,
            source: settings.watchScope.mode,
            archivedNoteId,
            generatedDraftIds,
          });

          if (
            settings.switches.interestMemory &&
            decision.interestTopic &&
            decision.interestSignal &&
            decision.reflection
          ) {
            this.personaStore.recordInterest({
              evidenceId: evidence.evidenceId,
              topic: decision.interestTopic,
              signal: decision.interestSignal,
              reflection: decision.reflection,
            });
          }

          if (decision.action === 'stop') {
            run.stopReason = '模型根据当前内容与兴趣判断主动结束本轮观看。';
            break;
          }

          if (run.watchedCount < targetVideos && settings.watchScope.mode !== 'topic') {
            const sw = await this.browser.nextVideo(signal);
            if (!sw.changed) {
              consecutiveSwitchFailures += 1;
              if (consecutiveSwitchFailures >= 3) {
                run.stopReason = '推荐流连续三次换片未确认成功，已停止本轮观看。';
                break;
              }
            } else {
              consecutiveSwitchFailures = 0;
            }
          }
        }

        if (run.status === 'running') {
          run.status = 'completed';
          if (!run.stopReason) {
            run.stopReason = `本轮观看完成：共浏览 ${run.watchedCount} 条，沉淀 ${run.archivedCount} 篇笔记，生成 ${run.draftsCreated} 条草稿。`;
          }
        }
      }

      if (settings.switches.dailyReport && run.watchedCount > 0) {
        this.reportService.generate({ date: today });
      }
    } catch (err) {
      if (signal.aborted) {
        run.status = 'stopped';
        run.stopReason = err instanceof Error ? err.message : '自主观看已手动停止。';
      } else {
        run.status = 'failed';
        run.stopReason = err instanceof Error ? err.message : String(err);
        this.pushEvent({ kind: 'error', message: run.stopReason });
      }
    } finally {
      await this.browser.pause().catch(() => {});
      run.finishedAt = new Date().toISOString();
      this.currentPhase = '';
      this.currentWork = null;
      this.lastRun = structuredClone(run);
      this.currentRun = null;
      this.activeController = null;
      this.appendRunLog(run);
    }

    return structuredClone(run);
  }

  private async decideOnWork(
    state: DouyinPageState,
    frames: CapturedFrame[],
    commentSnippets: string[],
    storyboardNote: string,
    signal: AbortSignal,
    options: {
      textOnly?: boolean;
      audioTranscript?: string;
      followUpNote?: string;
    } = {},
  ): Promise<{ valid: boolean; decision?: WatchDecision; errorMessage?: string }> {
    const title = state.video?.title || state.imagePost?.title || '(无标题作品)';
    const author = state.video?.author || state.imagePost?.author || '未知作者';

    if (!this.llmBridge.isConfigured()) {
      return {
        valid: false,
        errorMessage: '尚未配置可用的 DSH 模型，已拒绝在无模型状态下回退为启发式判断。',
      };
    }

    const settings = this.settingsStore.get();
    const allowlistHint =
      settings.switches.friendInteractions && settings.switches.autoShare && settings.friendPolicy.allowlist.length > 0
        ? `可选自主分享对象（仅从以下精确 id 中按内容相关性挑选，无合适则留空数组）：${settings.friendPolicy.allowlist.map((c) => `${c.id}(${c.displayName}${c.isGroup ? ',群' : ''})`).join('、')}`
        : '';

    const system = options.textOnly
      ? [
          '你正在受控本地浏览器中观看抖音电脑版。当前模型为纯文本模式，未附带视频画面帧，请仅依据标题、作者、标签、评论与可选音轨转写摘录做出客观观看决策。',
          '严禁编造或声称你看到了视频画面、构图、人物衣着或字幕截图；visualHighlights 必须返回空数组 []。看到主题不等于喜欢。',
          '必须严格输出单个 JSON 对象：',
          '{"action":"watch_more|next|stop","summary":"80字内摘要","keyTakeaways":["要点1"],"visualHighlights":[],"interestTopic":"主题词(可选)","interestSignal":"like|dislike|neutral","reflection":"简短依据(可选)","shouldArchive":true,"shouldComment":false,"shareToIds":[]}',
        ].join('\n')
      : [
          '你正在受控本地浏览器中观看抖音电脑版。请结合提供的人格卡、真实采样画面和文字信息做出客观观看决策。',
          '不要编造未看到的画面或未听到的音轨内容；看到主题不等于喜欢。',
          '必须严格输出单个 JSON 对象：',
          '{"action":"watch_more|next|stop","summary":"80字内摘要","keyTakeaways":["要点1"],"visualHighlights":["画面要素1"],"interestTopic":"主题词(可选)","interestSignal":"like|dislike|neutral","reflection":"简短依据(可选)","shouldArchive":true,"shouldComment":false,"shareToIds":[]}',
        ].join('\n');

    const prompt = [
      this.personaStore.buildPromptContext(),
      options.followUpNote || '',
      `当前作品标题：${title}`,
      `作者：${author}`,
      `播放进度：${state.video ? `${state.video.time.toFixed(1)}s / ${state.video.duration ? state.video.duration.toFixed(1) + 's' : '未知'}` : '图文作品'}`,
      !options.textOnly && storyboardNote ? `分镜说明：${storyboardNote}` : '',
      options.audioTranscript
        ? `视频音轨转写摘录（仅限前数秒采样片段，非完整字幕）：\n${options.audioTranscript}`
        : '',
      allowlistHint,
      commentSnippets.length > 0 ? `热门评论参考：\n${commentSnippets.slice(0, 6).map((c) => `- ${c}`).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await this.llmBridge.generateText({
        system,
        prompt,
        frames: options.textOnly ? [] : frames,
        maxTokens: 780,
        signal,
      });
      const parsed = extractJsonObject<Partial<WatchDecision>>(res.text);
      if (!parsed || !['watch_more', 'next', 'stop'].includes(String(parsed.action))) {
        return {
          valid: false,
          errorMessage: '模型返回内容不是合法 JSON 或缺少有效 action 字段，无法解析观看决策。',
        };
      }
      const sig =
        parsed.interestSignal && ['like', 'dislike', 'neutral'].includes(parsed.interestSignal)
          ? parsed.interestSignal
          : undefined;
      return {
        valid: true,
        decision: {
          action: parsed.action as WatchDecision['action'],
          summary: String(parsed.summary || title).trim().slice(0, 300),
          keyTakeaways: Array.isArray(parsed.keyTakeaways)
            ? parsed.keyTakeaways.map(String).filter(Boolean).slice(0, 6)
            : [],
          visualHighlights: options.textOnly
            ? []
            : Array.isArray(parsed.visualHighlights)
              ? parsed.visualHighlights.map(String).filter(Boolean).slice(0, 5)
              : [],
          interestTopic: typeof parsed.interestTopic === 'string' ? parsed.interestTopic.trim().slice(0, 60) : undefined,
          interestSignal: sig,
          reflection: typeof parsed.reflection === 'string' ? parsed.reflection.trim().slice(0, 300) : undefined,
          shouldArchive: parsed.shouldArchive === true,
          shouldComment: parsed.shouldComment === true,
          shareToIds: Array.isArray(parsed.shareToIds) ? parsed.shareToIds.map(String).filter(Boolean).slice(0, 3) : [],
        },
      };
    } catch (err) {
      return {
        valid: false,
        errorMessage: classifyLlmError(err),
      };
    }
  }
}
