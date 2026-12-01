import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { DiagnosticCheckItem, DiagnosticsReport, RuntimePaths } from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { detectBrowserExecutable } from '../browser/browser-finder.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import type { LlmBridge } from './llm-bridge.js';
import type { WatchEngine } from './watch-engine.js';

export class DiagnosticsService {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private readonly ledger: UsageLedger;
  private readonly browser: DouyinBrowserAdapter;
  private readonly llmBridge: LlmBridge;
  private readonly watchEngine: WatchEngine;
  private readonly getTransportStatus: () => {
    webServer: boolean;
    connectionFetch: boolean;
    connectionRpc: boolean;
  };

  constructor(options: {
    paths: RuntimePaths;
    settingsStore: SettingsStore;
    ledger: UsageLedger;
    browser: DouyinBrowserAdapter;
    llmBridge: LlmBridge;
    watchEngine: WatchEngine;
    getTransportStatus: () => { webServer: boolean; connectionFetch: boolean; connectionRpc: boolean };
  }) {
    this.paths = options.paths;
    this.settingsStore = options.settingsStore;
    this.ledger = options.ledger;
    this.browser = options.browser;
    this.llmBridge = options.llmBridge;
    this.watchEngine = options.watchEngine;
    this.getTransportStatus = options.getTransportStatus;
  }

  async run(signal?: AbortSignal): Promise<DiagnosticsReport> {
    const checks: DiagnosticCheckItem[] = [];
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

    // 3. Browser session & gate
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
        win.reason,
        quota.reason,
        watchState.blockedReason ? `暂停原因：${watchState.blockedReason}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    });

    return {
      reportId: randomUUID(),
      generatedAt: new Date().toISOString(),
      summary: {
        pass: checks.filter((c) => c.status === 'pass').length,
        warning: checks.filter((c) => c.status === 'warning').length,
        fail: checks.filter((c) => c.status === 'fail').length,
      },
      checks,
      paths: this.paths,
    };
  }
}
