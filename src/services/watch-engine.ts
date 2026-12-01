import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CapturedFrame,
  DouyinPageState,
  InterestSignal,
  RuntimePaths,
  WatchRunSummary,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString } from '../config/paths.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import { canonicalDouyinVideoUrl, matchesWatchTopicScope } from '../browser/douyin-helpers.js';
import { extractJsonObject, type LlmBridge } from './llm-bridge.js';
import type { PersonaStore } from './persona-store.js';
import type { NotesStore } from './notes-store.js';
import type { DraftStore } from './draft-store.js';
import type { ReportService } from './report-service.js';
import type { StoryboardService } from './storyboard-service.js';
import type { AutoCommentService } from './comment-service.js';
import type { ChatShareService } from './chat-share-service.js';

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

export interface WatchEngineState {
  running: boolean;
  schedulerActive: boolean;
  currentRun: WatchRunSummary | null;
  lastRun: WatchRunSummary | null;
  blockedReason: string;
  nextCheckAt: string | null;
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
  private readonly commentService?: AutoCommentService;
  private readonly chatShareService?: ChatShareService;

  private activeController: AbortController | null = null;
  private currentRun: WatchRunSummary | null = null;
  private lastRun: WatchRunSummary | null = null;
  private blockedReason = '';
  private schedulerTimer: NodeJS.Timeout | null = null;
  private lastScheduledMs = 0;
  private nextCheckAt: string | null = null;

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

  state(): WatchEngineState {
    return {
      running: Boolean(this.currentRun && this.currentRun.status === 'running'),
      schedulerActive: Boolean(this.schedulerTimer),
      currentRun: this.currentRun ? structuredClone(this.currentRun) : null,
      lastRun: this.lastRun ? structuredClone(this.lastRun) : null,
      blockedReason: this.blockedReason,
      nextCheckAt: this.nextCheckAt,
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

  async runOnce(options: {
    trigger?: 'manual' | 'scheduled' | 'tool';
    maxVideos?: number;
    ignoreWindow?: boolean;
    signal?: AbortSignal;
  } = {}): Promise<WatchRunSummary> {
    if (this.currentRun?.status === 'running') {
      throw new Error('已有抖音自主观看在运行，请先停止后再启动。');
    }

    const settings = this.settingsStore.get();
    this.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
    this.settingsStore.assertFeatureEnabled('autoWatch', '自主刷抖音');

    if (!options.ignoreWindow) {
      const win = isWithinScheduleWindows(settings.schedule);
      if (!win.allowed) throw new Error(win.reason);
    }

    const quota = this.ledger.checkQuota(settings.schedule);
    if (!quota.ok) throw new Error(quota.reason);

    const controller = new AbortController();
    this.activeController = controller;
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

    const runStartMs = Date.now();
    const run: WatchRunSummary = {
      runId: `watch_${randomUUID().slice(0, 10)}`,
      trigger: options.trigger ?? 'manual',
      startedAt: new Date(runStartMs).toISOString(),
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

    const targetVideos =
      options.maxVideos !== undefined
        ? Math.max(1, Math.min(200, options.maxVideos))
        : settings.schedule.videosPerRun !== null
          ? Math.max(1, Math.min(200, settings.schedule.videosPerRun))
          : 200;
    const today = shanghaiDateString();

    try {
      const opened = await this.browser.openBrowser(signal, {
        focus: false,
        ensureRecommend: settings.watchScope.mode === 'recommend',
      });
      if (opened.state.gate.loginRequired || opened.state.gate.verificationRequired) {
        run.status = 'blocked';
        run.stopReason = opened.state.gate.message || '抖音需要登录或安全验证，自主观看已暂停。';
        this.blockedReason = run.stopReason;
      } else {
        // Topic search mode: if topics are set, gather search URLs first
        const topicQueue: string[] = [];
        if (settings.watchScope.mode === 'topic' && settings.watchScope.topics.length > 0) {
          for (const topic of settings.watchScope.topics.slice(0, 3)) {
            signal.throwIfAborted();
            const searchRes = await this.browser.search({ query: topic, limit: 8, signal });
            if (searchRes.state.gate.loginRequired || searchRes.state.gate.verificationRequired) {
              run.status = 'blocked';
              run.stopReason = searchRes.state.gate.message || '搜索时触发登录或安全验证，已暂停。';
              this.blockedReason = run.stopReason;
              break;
            }
            for (const card of searchRes.results) {
              if (card.url && !topicQueue.includes(card.url)) {
                topicQueue.push(card.url);
              }
            }
          }
        }

        if (settings.switches.silentWatch) {
          await this.browser.applySilentMode(true, { minimizeWindow: true, signal }).catch(() => {});
        }

        let consecutiveInvalid = 0;
        let consecutiveSwitchFailures = 0;
        let topicCursor = 0;
        let runCommentAttempts = 0;

        while (run.status === 'running' && run.watchedCount < targetVideos) {
          signal.throwIfAborted();

          const liveQuota = this.ledger.checkQuota(settings.schedule);
          if (!liveQuota.ok) {
            run.stopReason = liveQuota.reason;
            break;
          }

          if (settings.watchScope.mode === 'topic' && topicQueue.length > 0) {
            if (topicCursor >= topicQueue.length) {
              run.stopReason = '本轮主题队列中的视频已全部浏览完毕。';
              break;
            }
            const nextUrl = topicQueue[topicCursor++]!;
            await this.browser.openVideo({ url: nextUrl, signal });
          }

          const observed = await this.browser.observe({ seconds: 4, maxFrames: 3, signal });
          const st = observed.state;

          if (st.gate.loginRequired || st.gate.verificationRequired) {
            run.status = 'blocked';
            run.stopReason = st.gate.message || '观看过程中触发登录或安全验证，已暂停。';
            this.blockedReason = run.stopReason;
            break;
          }

          // Skip live preview / live room if configured
          if ((st.pageKind === 'live-preview' || st.pageKind === 'live-room') && settings.watchScope.skipLive) {
            run.skippedCount += 1;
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
            continue;
          }

          const workId = st.video?.id ?? st.imagePost?.id;
          if (!workId) {
            run.skippedCount += 1;
            if (settings.watchScope.mode !== 'topic' || topicQueue.length === 0) {
              const sw = await this.browser.nextVideo(signal);
              if (!sw.changed) {
                consecutiveSwitchFailures += 1;
                if (consecutiveSwitchFailures >= 3) {
                  run.stopReason = `未能识别当前抖音作品且连续切视频失败（pageKind=${st.pageKind}, url=${st.url}），请确认专用浏览器处于抖音推荐视频播放页。`;
                  break;
                }
              }
            }
            continue;
          }

          const title = st.video?.title || st.imagePost?.title || '(无标题作品)';
          const author = st.video?.author || st.imagePost?.author || '未知作者';
          const url = st.video?.url || st.imagePost?.url || canonicalDouyinVideoUrl(workId);
          const tags = st.video?.tags ?? [];
          const kind = st.pageKind === 'image-post' ? 'image-post' : 'video';

          // Check exclude / topic scope
          const scopeCheck = matchesWatchTopicScope({ title, author, tags }, settings.watchScope);
          if (!scopeCheck.matched) {
            run.skippedCount += 1;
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
            if (settings.watchScope.mode !== 'topic' || topicQueue.length === 0) {
              await this.browser.nextVideo(signal);
            }
            continue;
          }

          // Optional comment reading (auto-close comment drawer afterward so feed switching stays unobstructed)
          const comments = settings.watchScope.readComments
            ? (await this.browser.readComments({ maxCount: settings.watchScope.maxCommentsPerVideo, closeAfter: true, signal })).comments
            : [];

          // Pack frames into a single numbered storyboard grid when enabled to save multimodal token budget
          const packed = this.storyboardService
            ? await this.storyboardService.packFrames(this.browser, observed.frames, signal)
            : { frames: observed.frames, manifest: { status: 'original' as const, inputImages: observed.frames.length, outputImages: observed.frames.length }, summary: '' };

          // Model decision (or heuristic if no model configured)
          const decisionOutcome = await this.decideOnWork(
            st,
            packed.frames,
            comments.map((c) => `${c.author}: ${c.content}`),
            packed.summary,
            signal,
          );
          if (!decisionOutcome.valid || !decisionOutcome.decision) {
            consecutiveInvalid += 1;
            run.invalidDecisions += 1;
            if (consecutiveInvalid >= 3) {
              run.stopReason = '连续三次模型观看决策无效或截断，已按安全策略停止本轮观看。';
              break;
            }
            continue;
          }
          consecutiveInvalid = 0;

          // Verify video hasn't changed while model was thinking
          const postDecisionState = await this.browser.getState(signal);
          const currentIdNow = postDecisionState.video?.id ?? postDecisionState.imagePost?.id;
          if (currentIdNow && currentIdNow !== workId) {
            // Video drifted while waiting for LLM; discard stale decision without acting on new video
            continue;
          }

          const decision = decisionOutcome.decision;
          let totalWatchedSec = observed.watchedSeconds;

          if (decision.action === 'watch_more') {
            const extra = await this.browser.observe({ seconds: 4, maxFrames: 2, signal });
            totalWatchedSec += extra.watchedSeconds;
          }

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
              watchedSeconds: totalWatchedSec,
              durationSeconds: st.video?.duration ?? null,
            });
            archivedNoteId = savedNote.id;
            run.archivedCount += 1;
          }

          const generatedDraftIds: string[] = [];
          if (settings.switches.draftStudio && settings.watchScope.autoGenerateDrafts && decision.shouldArchive) {
            if (settings.switches.draftComment) {
              const d = await this.draftStore.createDraft({
                kind: 'comment',
                video: { videoId: workId, title, author, url, tags, comments },
                frames: observed.frames,
                signal,
              });
              generatedDraftIds.push(d.id);
              run.draftsCreated += 1;
            }
            if (settings.switches.draftShare) {
              const d = await this.draftStore.createDraft({
                kind: 'share',
                video: { videoId: workId, title, author, url, tags, comments },
                frames: observed.frames,
                signal,
              });
              generatedDraftIds.push(d.id);
              run.draftsCreated += 1;
            }
          }

          // Optional controlled autonomous public comment (default OFF; guarded by limits, dedupe & review receipts)
          if (this.commentService && settings.switches.autoPublicComment && (decision.shouldComment || decision.shouldArchive)) {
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

          if (run.watchedCount < targetVideos && (settings.watchScope.mode !== 'topic' || topicQueue.length === 0)) {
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
      }
    } finally {
      await this.browser.pause().catch(() => {});
      run.finishedAt = new Date().toISOString();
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
  ): Promise<{ valid: boolean; decision?: WatchDecision }> {
    const title = state.video?.title || state.imagePost?.title || '(无标题作品)';
    const author = state.video?.author || state.imagePost?.author || '未知作者';

    if (!this.llmBridge.isConfigured()) {
      return {
        valid: true,
        decision: {
          action: 'next',
          summary: `观看了 ${author} 的作品《${title.slice(0, 80)}》。`,
          keyTakeaways: [title.slice(0, 100)],
          visualHighlights: frames.length > 0 ? [`采样了 ${frames.length} 帧真实画面`] : [],
          shouldArchive: title.length >= 25,
        },
      };
    }

    const settings = this.settingsStore.get();
    const allowlistHint =
      settings.switches.friendInteractions && settings.switches.autoShare && settings.friendPolicy.allowlist.length > 0
        ? `可选自主分享对象（仅从以下精确 id 中按内容相关性挑选，无合适则留空数组）：${settings.friendPolicy.allowlist.map((c) => `${c.id}(${c.displayName}${c.isGroup ? ',群' : ''})`).join('、')}`
        : '';

    const system = [
      '你正在受控本地浏览器中观看抖音电脑版。请结合提供的人格卡、真实采样画面和文字信息做出客观观看决策。',
      '不要编造未看到的画面或未听到的音轨内容；看到主题不等于喜欢。',
      '必须严格输出单个 JSON 对象：',
      '{"action":"watch_more|next|stop","summary":"80字内摘要","keyTakeaways":["要点1"],"visualHighlights":["画面要素1"],"interestTopic":"主题词(可选)","interestSignal":"like|dislike|neutral","reflection":"简短依据(可选)","shouldArchive":true,"shouldComment":false,"shareToIds":[]}',
    ].join('\n');

    const prompt = [
      this.personaStore.buildPromptContext(),
      `当前作品标题：${title}`,
      `作者：${author}`,
      `播放进度：${state.video ? `${state.video.time.toFixed(1)}s / ${state.video.duration ? state.video.duration.toFixed(1) + 's' : '未知'}` : '图文作品'}`,
      storyboardNote ? `分镜说明：${storyboardNote}` : '',
      allowlistHint,
      commentSnippets.length > 0 ? `热门评论参考：\n${commentSnippets.slice(0, 6).map((c) => `- ${c}`).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await this.llmBridge.generateText({
        system,
        prompt,
        frames,
        maxTokens: 780,
        signal,
      });
      const parsed = extractJsonObject<Partial<WatchDecision>>(res.text);
      if (!parsed || !['watch_more', 'next', 'stop'].includes(String(parsed.action))) {
        return { valid: false };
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
          visualHighlights: Array.isArray(parsed.visualHighlights)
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
    } catch {
      return { valid: false };
    }
  }
}
