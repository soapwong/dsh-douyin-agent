import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import type { DiagnosticCheckItem, DiagnosticsReport, RuntimePaths } from '../types.js';

const execFileAsync = promisify(execFile);

async function probeBinary(command: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(command, args, { timeout: 5_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { detectBrowserExecutable } from '../browser/browser-finder.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import type { LlmBridge } from './llm-bridge.js';
import type { WatchEngine } from './watch-engine.js';
import type { MediaService } from './media-service.js';
import type { AutoCommentService } from './comment-service.js';
import type { ChatShareService } from './chat-share-service.js';

const REPORT_TTL_MS = 5 * 60_000;

export class DiagnosticsService {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private readonly ledger: UsageLedger;
  private readonly browser: DouyinBrowserAdapter;
  private readonly llmBridge: LlmBridge;
  private readonly watchEngine: WatchEngine;
  private readonly mediaService?: MediaService;
  private readonly commentService?: AutoCommentService;
  private readonly chatShareService?: ChatShareService;
  private readonly getTransportStatus: () => {
    webServer: boolean;
    connectionFetch: boolean;
    connectionRpc: boolean;
  };
  private readonly issuedReports = new Map<string, { report: DiagnosticsReport; expiresAtMs: number }>();

  constructor(options: {
    paths: RuntimePaths;
    settingsStore: SettingsStore;
    ledger: UsageLedger;
    browser: DouyinBrowserAdapter;
    llmBridge: LlmBridge;
    watchEngine: WatchEngine;
    mediaService?: MediaService;
    commentService?: AutoCommentService;
    chatShareService?: ChatShareService;
    getTransportStatus: () => { webServer: boolean; connectionFetch: boolean; connectionRpc: boolean };
  }) {
    this.paths = options.paths;
    this.settingsStore = options.settingsStore;
    this.ledger = options.ledger;
    this.browser = options.browser;
    this.llmBridge = options.llmBridge;
    this.watchEngine = options.watchEngine;
    this.mediaService = options.mediaService;
    this.commentService = options.commentService;
    this.chatShareService = options.chatShareService;
    this.getTransportStatus = options.getTransportStatus;
  }

  private pruneReports(): void {
    const now = Date.now();
    for (const [id, entry] of this.issuedReports.entries()) {
      if (now > entry.expiresAtMs) this.issuedReports.delete(id);
    }
  }

  async run(signal?: AbortSignal): Promise<DiagnosticsReport> {
    this.pruneReports();
    const checks: DiagnosticCheckItem[] = [];
    const repairableActions: DiagnosticsReport['repairableActions'] = [];
    const settings = this.settingsStore.get();

    // 1. Storage
    try {
      fs.accessSync(this.paths.rootDir, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        id: 'storage',
        label: '本机数据与人格目录',
        status: 'pass',
        code: 'STORAGE_OK',
        message: `目录可正常读写：${this.paths.rootDir}`,
      });
    } catch {
      checks.push({
        id: 'storage',
        label: '本机数据与人格目录',
        status: 'fail',
        code: 'STORAGE_UNWRITABLE',
        message: `无法读写目录：${this.paths.rootDir}`,
        steps: ['检查目录权限，或通过 DSH_DOUYIN_HOME 环境变量指定可写路径。'],
      });
    }

    // 2. Browser executable
    const detected = detectBrowserExecutable(settings.browser.executablePath);
    if (detected) {
      checks.push({
        id: 'browser-binary',
        label: '专用浏览器程序',
        status: 'pass',
        code: 'BROWSER_FOUND',
        message: `已定位 ${detected.brand}：${detected.executablePath}`,
      });
    } else {
      checks.push({
        id: 'browser-binary',
        label: '专用浏览器程序',
        status: 'fail',
        code: 'BROWSER_NOT_FOUND',
        message: '未检测到 Microsoft Edge 或 Google Chrome 可执行文件。',
        steps: ['安装 Edge 或 Chrome，或在「模型与风格」填写浏览器绝对路径。'],
      });
    }

    // 3. Browser session & silent status
    const state = await this.browser.getState(signal);
    if (!state.browserOpen) {
      checks.push({
        id: 'browser-session',
        label: '抖音浏览器会话',
        status: 'warning',
        code: 'BROWSER_IDLE',
        message: '专用浏览器当前待机（按需启动，首次使用请打开抖音窗口完成登录）。',
        steps: ['点击顶部「打开抖音窗口」或输入 /douyin-open 登录抖音电脑版。'],
      });
    } else if (state.gate.loginRequired || state.gate.verificationRequired) {
      checks.push({
        id: 'browser-session',
        label: '抖音浏览器会话',
        status: 'warning',
        code: state.gate.verificationRequired ? 'VERIFICATION_REQUIRED' : 'LOGIN_REQUIRED',
        message: state.gate.message || '检测到登录或安全验证。',
        steps: ['请在专用浏览器窗口手动完成登录或验证后刷新状态。'],
      });
    } else {
      checks.push({
        id: 'browser-session',
        label: '抖音浏览器会话',
        status: 'pass',
        code: 'BROWSER_READY',
        message: `专用窗口在线（pageKind=${state.pageKind}）：${state.url}`,
      });
      if (settings.switches.silentWatch) {
        repairableActions.push({
          id: 'reapply_silent',
          label: '重新应用静默静音与窗口最小化',
          description: '在无登录/验证阻挡时重新静音网页视频并尝试最小化专用窗口。',
        });
      }
    }

    // 4. DSH LLM catalog & vision
    const catalog = await this.llmBridge.getCatalog(signal);
    if (!catalog.available) {
      checks.push({
        id: 'model',
        label: 'DSH 主模型服务',
        status: 'warning',
        code: 'LLM_UNAVAILABLE',
        message: '当前宿主未挂载 llm 服务；浏览器基础控制与确定性日报仍可用。',
      });
    } else if (!catalog.configured) {
      checks.push({
        id: 'model',
        label: 'DSH 主模型服务',
        status: 'warning',
        code: 'MODEL_UNSELECTED',
        message: `已发现 ${catalog.providers.length} 个提供商、${catalog.models.length} 个模型，但尚未选定默认模型。`,
        steps: ['打开「模型与风格」选择 DSH 提供商和支持图像输入的模型。'],
      });
    } else if (catalog.supportsImages === false) {
      checks.push({
        id: 'model',
        label: 'DSH 主模型服务',
        status: 'warning',
        code: 'MODEL_TEXT_ONLY',
        message: `已选定 ${catalog.provider}/${catalog.model}（纯文本模型，暂无法理解视频采样帧）。`,
        steps: ['如需结合视频画面做自主观看决策，请切换为支持图像输入的多模态模型。'],
      });
    } else {
      checks.push({
        id: 'model',
        label: 'DSH 主模型服务',
        status: 'pass',
        code: 'MODEL_READY',
        message: `已选定 ${catalog.provider}/${catalog.model}${catalog.supportsImages ? '（支持图像输入）' : ''}。`,
      });
    }

    // 5. Settings transport
    const transport = this.getTransportStatus();
    const activeChannels = [
      transport.webServer ? 'webServer' : '',
      transport.connectionFetch ? 'connection.fetch' : '',
      transport.connectionRpc ? 'connection.rpc' : '',
    ].filter(Boolean);
    checks.push({
      id: 'transport',
      label: 'DSH 设置通信通道',
      status: activeChannels.length > 0 ? 'pass' : 'warning',
      code: activeChannels.length > 0 ? 'TRANSPORT_READY' : 'TRANSPORT_NONE',
      message: activeChannels.length > 0 ? `已挂载通道：${activeChannels.join('、')}` : '当前以无头/纯工具宿主运行。',
    });

    // 6. Schedule & quota
    const win = isWithinScheduleWindows(settings.schedule);
    const quota = this.ledger.checkQuota(settings.schedule);
    const watchState = this.watchEngine.state();
    checks.push({
      id: 'watch-policy',
      label: '自主观看开关、时段与配额',
      status: watchState.blockedReason ? 'warning' : quota.ok ? 'pass' : 'warning',
      code: watchState.blockedReason ? 'WATCH_BLOCKED' : quota.ok ? 'POLICY_OK' : 'QUOTA_REACHED',
      message: [
        `自主刷抖音：${settings.switches.autoWatch ? '已开启' : '已关闭'}`,
        `分镜拼图：${settings.switches.storyboardGrid ? '开启' : '关闭'}`,
        win.reason,
        quota.reason,
        watchState.blockedReason ? `暂停原因：${watchState.blockedReason}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    });

    // 7. Outbound receipts & optional audio check
    const pendingCommentReviews = this.commentService?.needsReview().length ?? 0;
    const pendingShareReviews = this.chatShareService?.shareNeedsReview().length ?? 0;
    const mediaStatus = this.mediaService?.status();
    checks.push({
      id: 'interactions-and-audio',
      label: '互动护栏、待核对收据与音频转写',
      status: pendingCommentReviews > 0 || pendingShareReviews > 0 ? 'warning' : 'pass',
      code: pendingCommentReviews > 0 || pendingShareReviews > 0 ? 'RECEIPTS_NEED_REVIEW' : 'GUARDRAILS_OK',
      message: [
        `好友互动：${settings.switches.friendInteractions ? `开启（许可 ${settings.friendPolicy.allowlist.length} 个会话）` : '关闭'}`,
        `自主公开评论：${settings.switches.autoPublicComment ? '开启' : '关闭'}`,
        pendingCommentReviews > 0 ? `待核对评论收据 ${pendingCommentReviews} 条` : '',
        pendingShareReviews > 0 ? `待核对分享收据 ${pendingShareReviews} 条` : '',
        mediaStatus ? `视频音轨转写：${mediaStatus.enabled ? `开启（${mediaStatus.backend}）` : '关闭'}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
      ...(pendingCommentReviews > 0 || pendingShareReviews > 0
        ? { steps: ['前往「公开评论」或「好友互动」核对未确认送达的收据，核对前不会自动重发。'] }
        : {}),
    });

    // 8. Audio ASR backend availability probe when audioTranscribe is enabled
    if (settings.switches.audioTranscribe) {
      if (settings.media.backend === 'local-whisper') {
        const whisperCmd = settings.media.whisperCommand?.trim() || 'whisper';
        const [whisperOk, ffmpegOk] = await Promise.all([
          probeBinary(whisperCmd, ['--help']),
          probeBinary('ffmpeg', ['-version']),
        ]);
        const missing = [!whisperOk ? `whisper 命令（${whisperCmd}）` : '', !ffmpegOk ? 'ffmpeg' : ''].filter(Boolean);
        checks.push({
          id: 'audio-asr',
          label: '音频转写后端可用性（本机 Whisper）',
          status: missing.length === 0 ? 'pass' : 'warning',
          code: missing.length === 0 ? 'ASR_LOCAL_READY' : 'ASR_LOCAL_MISSING',
          message:
            missing.length === 0
              ? `本机 Whisper（${whisperCmd}）与 ffmpeg 均已就绪。`
              : `已开启视频音轨转写，但未检测到：${missing.join('、')}。`,
          ...(missing.length > 0
            ? {
                steps: [
                  '请确认已安装 whisper CLI 与 ffmpeg 并加入系统 PATH，或在「音频与密钥」填写 whisper 绝对路径。',
                ],
              }
            : {}),
        });
      } else {
        const backend = settings.media.backend;
        const cred = mediaStatus?.credentials[backend];
        const keyReady = Boolean(cred?.configured);
        checks.push({
          id: 'audio-asr',
          label: `音频转写后端可用性（${backend}）`,
          status: keyReady ? 'pass' : 'warning',
          code: keyReady ? 'ASR_CLOUD_READY' : 'ASR_CLOUD_KEY_MISSING',
          message: keyReady
            ? `已检测到 ${backend} 的 API Key（来源：${cred?.source === 'env' ? '环境变量' : '本机凭据文件'}）。`
            : `已开启视频音轨转写，但尚未配置 ${backend} 的 API Key。`,
          ...(!keyReady
            ? { steps: ['请前往「设置 → 抖音助手 → 音频与密钥」保存对应后端的 API Key。'] }
            : {}),
        });
      }
    }

    const nowMs = Date.now();
    const report: DiagnosticsReport = {
      reportId: randomUUID(),
      generatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + REPORT_TTL_MS).toISOString(),
      summary: {
        pass: checks.filter((c) => c.status === 'pass').length,
        warning: checks.filter((c) => c.status === 'warning').length,
        fail: checks.filter((c) => c.status === 'fail').length,
      },
      checks,
      repairableActions,
      paths: this.paths,
    };

    this.issuedReports.set(report.reportId, { report, expiresAtMs: nowMs + REPORT_TTL_MS });
    return structuredClone(report);
  }

  async repair(
    reportId: string,
    action: 'reapply_silent',
    signal?: AbortSignal,
  ): Promise<{ repaired: boolean; action: string; message: string; after: DiagnosticsReport }> {
    this.pruneReports();
    const record = this.issuedReports.get(reportId);
    if (!record) {
      throw new Error('自检报告编号无效或已超过 5 分钟有效期，请重新运行一键自检。');
    }
    if (!record.report.repairableActions.some((item) => item.id === action)) {
      throw new Error(`该自检报告未列出修复动作 ${action}，已拒绝执行。`);
    }
    if (action !== 'reapply_silent') {
      throw new Error(`不支持的限定修复动作：${String(action)}`);
    }
    if (!this.settingsStore.get().switches.silentWatch) {
      throw new Error('静默观看开关未开启，不能执行重新应用静默窗口动作。');
    }

    // Consume report so the same reportId cannot loop repairs
    this.issuedReports.delete(reportId);
    const applied = await this.browser.applySilentMode(true, { minimizeWindow: true, signal });
    const after = await this.run(signal);
    return {
      repaired: applied.applied,
      action,
      message: applied.message,
      after,
    };
  }
}
