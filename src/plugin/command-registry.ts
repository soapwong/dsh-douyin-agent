import type { DshCommandDefinition } from '../types.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import type { SettingsStore } from '../config/settings-store.js';

export function createDouyinOpenCommand(options: {
  getBrowser: () => DouyinBrowserAdapter;
  settingsStore: SettingsStore;
  lifetimeSignal?: AbortSignal;
}): DshCommandDefinition {
  return {
    name: 'douyin-open',
    description: '打开抖音专用持久化窗口供登录或核对（不开始或延长刷视频轮次）',
    recordInput: false,
    async handler({ rawInput, attachments, signal }) {
      if (rawInput.trim() || attachments.length > 0) {
        return { kind: 'error', text: '/douyin-open 不接收参数或附件。' };
      }
      try {
        options.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
        const signals = [signal, options.lifetimeSignal].filter(Boolean) as AbortSignal[];
        const merged = signals.length > 0 ? AbortSignal.any(signals) : undefined;
        const res = await options.getBrowser().openBrowser(merged);
        if (!res.opened) return { kind: 'error', text: '未确认抖音专用窗口已打开，请运行自检排查。' };
        return { kind: 'success', text: res.message };
      } catch (err) {
        return { kind: 'error', text: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
