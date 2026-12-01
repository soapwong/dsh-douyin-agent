import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { CapturedFrame, OutboundReceipt } from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { shanghaiDateString, writeFileAtomic } from '../config/paths.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import type { LlmBridge } from './llm-bridge.js';

interface ReceiptStoreFile {
  items: OutboundReceipt[];
}

function sanitizePublicComment(raw: string): string {
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[@＠]\S+/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 180);
}

export class AutoCommentService {
  private readonly filePath: string;
  private readonly settingsStore: SettingsStore;
  private readonly llmBridge: LlmBridge;
  private receipts: OutboundReceipt[];
  private busy = false;

  constructor(options: { filePath: string; settingsStore: SettingsStore; llmBridge: LlmBridge }) {
    this.filePath = options.filePath;
    this.settingsStore = options.settingsStore;
    this.llmBridge = options.llmBridge;
    this.receipts = this.load();
  }

  private load(): OutboundReceipt[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<ReceiptStoreFile>;
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    if (this.receipts.length > 500) this.receipts = this.receipts.slice(-500);
    writeFileAtomic(this.filePath, JSON.stringify({ items: this.receipts }, null, 2));
  }

  private todayAttempts(date = shanghaiDateString()): number {
    return this.receipts.filter((r) => shanghaiDateString(new Date(r.createdAt)) === date).length;
  }

  hasCommentedVideo(videoId: string): boolean {
    return this.receipts.some(
      (r) => r.videoId === videoId && !['not-sent', 'resolved-not-sent'].includes(r.status),
    );
  }

  needsReview(): OutboundReceipt[] {
    return this.receipts
      .filter((r) => r.status === 'uncertain' || r.status === 'reserved')
      .map((r) => structuredClone(r));
  }

  state() {
    const settings = this.settingsStore.get();
    const today = shanghaiDateString();
    return {
      enabled: settings.switches.autoPublicComment,
      busy: this.busy,
      policy: settings.autoComment,
      daily: { date: today, attempts: this.todayAttempts(today) },
      needsReview: this.needsReview(),
      recent: this.receipts.slice(-20).reverse().map((r) => structuredClone(r)),
    };
  }

  resolveReceipt(operationId: string, outcome: 'confirmed' | 'not-sent'): OutboundReceipt {
    const idx = this.receipts.findIndex((r) => r.operationId === operationId);
    if (idx < 0) throw new Error(`未找到待核对评论收据：${operationId}`);
    const target = this.receipts[idx]!;
    if (target.status !== 'uncertain' && target.status !== 'reserved') {
      throw new Error('该评论收据已完成核对，无需重复处理。');
    }
    const updated: OutboundReceipt = {
      ...target,
      status: outcome === 'confirmed' ? 'resolved-confirmed' : 'resolved-not-sent',
      updatedAt: new Date().toISOString(),
    };
    this.receipts[idx] = updated;
    this.save();
    return structuredClone(updated);
  }

  async maybeCommentCurrentVideo(options: {
    browser: DouyinBrowserAdapter;
    videoId: string;
    title: string;
    author: string;
    frames: CapturedFrame[];
    runAttemptsSoFar: number;
    signal?: AbortSignal;
  }): Promise<{ attempted: boolean; receipt?: OutboundReceipt; reason: string }> {
    const settings = this.settingsStore.get();
    if (!settings.switches.autoPublicComment) {
      return { attempted: false, reason: '自主公开评论开关已关闭。' };
    }
    if (this.busy) return { attempted: false, reason: '已有公开评论正在处理。' };
    if (this.needsReview().length > 0) {
      return { attempted: false, reason: '存在未核对的评论收据，已暂停自动评论，请在「公开评论」人工核对。' };
    }
    if (this.hasCommentedVideo(options.videoId)) {
      return { attempted: false, reason: '同作品已保留评论记录，跳过重复评论。' };
    }
    if (options.runAttemptsSoFar >= settings.autoComment.perRunLimit) {
      return { attempted: false, reason: `已达到本轮公开评论上限（${settings.autoComment.perRunLimit} 次）。` };
    }
    if (this.todayAttempts() >= settings.autoComment.dailyLimit) {
      return { attempted: false, reason: `已达到今日公开评论上限（${settings.autoComment.dailyLimit} 次）。` };
    }
    if (!this.llmBridge.isConfigured()) {
      return { attempted: false, reason: '未配置 DSH 主模型，无法生成公开评论。' };
    }

    this.busy = true;
    try {
      // Dedicated isolated prompt: only uses observed video title, author, and frames (no persona secrets or private chats)
      const gen = await this.llmBridge.generateText({
        system:
          '请基于当前抖音作品的真实画面和标题写一句自然、真诚、简短的中文公开评论。要求：不超过 120 字；不得包含 @ 他人、网址链接或个人隐私；直接输出评论正文，不要加引号或前缀。',
        prompt: `作品标题：${options.title}\n作者：${options.author}\n请仅根据实际观察到的内容写一条自然短评。`,
        frames: options.frames,
        maxTokens: 160,
        signal: options.signal,
      });

      const commentText = sanitizePublicComment(gen.text);
      if (commentText.length < 4) {
        return { attempted: false, reason: '模型生成的评论正文无效或过短，已跳过。' };
      }

      const nowIso = new Date().toISOString();
      const receipt: OutboundReceipt = {
        operationId: `cmt_${randomUUID().slice(0, 12)}`,
        kind: 'comment',
        status: 'reserved',
        videoId: options.videoId,
        textPreview: commentText,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.receipts.push(receipt);
      this.save();

      const submit = await options.browser.submitPublicComment({
        text: commentText,
        expectedVideoId: options.videoId,
        signal: options.signal,
      });

      receipt.status = submit.outcome;
      receipt.reason = submit.message;
      receipt.updatedAt = new Date().toISOString();
      this.save();

      return { attempted: true, receipt: structuredClone(receipt), reason: submit.message };
    } finally {
      this.busy = false;
    }
  }
}
