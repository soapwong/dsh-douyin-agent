import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type {
  AuthorizedContact,
  DouyinChatContact,
  DouyinChatMessage,
  OutboundReceipt,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { shanghaiDateString, writeFileAtomic } from '../config/paths.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import type { LlmBridge } from './llm-bridge.js';
import type { PersonaStore } from './persona-store.js';
import type { MemoryStore } from './memory-store.js';

interface ShareFileSchema {
  receipts: OutboundReceipt[];
}

interface ChatStateFileSchema {
  baselines: Record<string, string[]>;
  pausedContacts: Record<string, string>;
  receipts: OutboundReceipt[];
}

export class ChatShareService {
  private readonly shareFile: string;
  private readonly chatFile: string;
  private readonly settingsStore: SettingsStore;
  private readonly getBrowser: () => DouyinBrowserAdapter;
  private readonly llmBridge: LlmBridge;
  private readonly personaStore: PersonaStore;
  private readonly memoryStore: MemoryStore;

  private shareReceipts: OutboundReceipt[];
  private chatData: ChatStateFileSchema;
  private running = false;
  private busy = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastError = '';
  private lastDiscovered: DouyinChatContact[] = [];

  constructor(options: {
    shareFile: string;
    chatFile: string;
    settingsStore: SettingsStore;
    getBrowser: () => DouyinBrowserAdapter;
    llmBridge: LlmBridge;
    personaStore: PersonaStore;
    memoryStore: MemoryStore;
  }) {
    this.shareFile = options.shareFile;
    this.chatFile = options.chatFile;
    this.settingsStore = options.settingsStore;
    this.getBrowser = options.getBrowser;
    this.llmBridge = options.llmBridge;
    this.personaStore = options.personaStore;
    this.memoryStore = options.memoryStore;
    this.shareReceipts = this.loadShares();
    this.chatData = this.loadChatData();
  }

  private loadShares(): OutboundReceipt[] {
    if (!fs.existsSync(this.shareFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.shareFile, 'utf8')) as Partial<ShareFileSchema>;
      return Array.isArray(parsed.receipts) ? parsed.receipts : [];
    } catch {
      return [];
    }
  }

  private saveShares(): void {
    if (this.shareReceipts.length > 600) this.shareReceipts = this.shareReceipts.slice(-600);
    writeFileAtomic(this.shareFile, JSON.stringify({ receipts: this.shareReceipts }, null, 2));
  }

  private loadChatData(): ChatStateFileSchema {
    if (!fs.existsSync(this.chatFile)) return { baselines: {}, pausedContacts: {}, receipts: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.chatFile, 'utf8')) as Partial<ChatStateFileSchema>;
      return {
        baselines: parsed.baselines && typeof parsed.baselines === 'object' ? parsed.baselines : {},
        pausedContacts: parsed.pausedContacts && typeof parsed.pausedContacts === 'object' ? parsed.pausedContacts : {},
        receipts: Array.isArray(parsed.receipts) ? parsed.receipts : [],
      };
    } catch {
      return { baselines: {}, pausedContacts: {}, receipts: [] };
    }
  }

  private saveChatData(): void {
    if (this.chatData.receipts.length > 500) this.chatData.receipts = this.chatData.receipts.slice(-500);
    writeFileAtomic(this.chatFile, JSON.stringify(this.chatData, null, 2));
  }

  findAuthorizedContact(recipientId: string): AuthorizedContact | null {
    return this.settingsStore.get().friendPolicy.allowlist.find((c) => c.id === recipientId) ?? null;
  }

  hasShared(videoId: string, recipientId: string): boolean {
    return this.shareReceipts.some(
      (r) =>
        r.videoId === videoId &&
        r.recipientId === recipientId &&
        !['not-sent', 'resolved-not-sent'].includes(r.status),
    );
  }

  shareNeedsReview(): OutboundReceipt[] {
    return this.shareReceipts
      .filter((r) => r.status === 'uncertain' || r.status === 'reserved')
      .map((r) => structuredClone(r));
  }

  state() {
    const settings = this.settingsStore.get();
    const today = shanghaiDateString();
    return {
      enabled: settings.switches.friendInteractions,
      autoShareEnabled: settings.switches.friendInteractions && settings.switches.autoShare,
      running: this.running,
      busy: this.busy,
      lastError: this.lastError,
      allowlist: settings.friendPolicy.allowlist,
      groupMentionNames: settings.friendPolicy.groupMentionNames,
      pollIntervalSec: settings.friendPolicy.pollIntervalSec,
      discoveredContacts: structuredClone(this.lastDiscovered),
      pausedContacts: structuredClone(this.chatData.pausedContacts),
      todayReplies: this.chatData.receipts.filter((r) => shanghaiDateString(new Date(r.createdAt)) === today).length,
      todayShares: this.shareReceipts.filter((r) => shanghaiDateString(new Date(r.createdAt)) === today).length,
      shareNeedsReview: this.shareNeedsReview(),
      recentShares: this.shareReceipts.slice(-20).reverse().map((r) => structuredClone(r)),
      recentReplies: this.chatData.receipts.slice(-20).reverse().map((r) => structuredClone(r)),
    };
  }

  async discoverContacts(signal?: AbortSignal) {
    this.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
    const res = await this.getBrowser().listChatContacts(signal);
    if (!res.gate.loginRequired && !res.gate.verificationRequired) {
      this.lastDiscovered = res.contacts;
    }
    return res;
  }

  async readAuthorizedChat(recipientId: string, maxCount = 15, signal?: AbortSignal) {
    this.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
    const contact = this.findAuthorizedContact(recipientId);
    if (!contact) {
      throw new Error(`会话 ${recipientId} 不在已核对许可名单内，已拒绝读取。`);
    }
    const mentions = this.settingsStore.get().friendPolicy.groupMentionNames;
    return this.getBrowser().readChatMessages({
      contactName: contact.displayName,
      isGroup: contact.isGroup,
      groupMentionNames: mentions,
      maxCount,
      signal,
    });
  }

  resolveShareReceipt(operationId: string, outcome: 'confirmed' | 'not-sent'): OutboundReceipt {
    const idx = this.shareReceipts.findIndex((r) => r.operationId === operationId);
    if (idx < 0) throw new Error(`未找到待核对分享收据：${operationId}`);
    const item = this.shareReceipts[idx]!;
    if (item.status !== 'uncertain' && item.status !== 'reserved') {
      throw new Error('该分享收据已完成核对。');
    }
    const updated: OutboundReceipt = {
      ...item,
      status: outcome === 'confirmed' ? 'resolved-confirmed' : 'resolved-not-sent',
      updatedAt: new Date().toISOString(),
    };
    this.shareReceipts[idx] = updated;
    this.saveShares();
    return structuredClone(updated);
  }

  unpauseContact(recipientId: string): void {
    delete this.chatData.pausedContacts[recipientId];
    this.saveChatData();
  }

  async forwardVideo(options: {
    recipientId: string;
    videoId?: string;
    url?: string;
    videoTitle?: string;
    autonomous?: boolean;
    signal?: AbortSignal;
  }): Promise<{ skipped: boolean; receipt?: OutboundReceipt; message: string }> {
    this.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
    if (options.autonomous) {
      this.settingsStore.assertFeatureEnabled('autoShare', '自主向许可好友分享视频');
    }
    const contact = this.findAuthorizedContact(options.recipientId);
    if (!contact) {
      throw new Error(`收件人 ${options.recipientId} 不在许可名单中，拒绝转发。`);
    }
    if (this.shareNeedsReview().length > 0) {
      throw new Error('存在送达结果待人工核对的分享记录，请先在「好友互动」核对后再继续转发。');
    }

    const browser = this.getBrowser();
    if (options.url) {
      await browser.openVideo({ url: options.url, signal: options.signal });
    }
    const state = await browser.getState(options.signal);
    const activeVideoId = options.videoId || state.video?.id || state.imagePost?.id;
    if (!activeVideoId) {
      throw new Error('当前未识别到可转发的抖音作品。');
    }

    if (this.hasShared(activeVideoId, contact.id)) {
      return {
        skipped: true,
        message: `作品 ${activeVideoId} 已向「${contact.displayName}」发送过，按永久去重规则跳过。`,
      };
    }

    const nowIso = new Date().toISOString();
    const receipt: OutboundReceipt = {
      operationId: `shr_${randomUUID().slice(0, 12)}`,
      kind: 'share',
      status: 'reserved',
      videoId: activeVideoId,
      recipientId: contact.id,
      recipientName: contact.displayName,
      textPreview: options.videoTitle || state.video?.title || `作品 ${activeVideoId}`,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.shareReceipts.push(receipt);
    this.saveShares();

    const forwardRes = await browser.forwardVideoCard({
      recipientName: contact.displayName,
      isGroup: contact.isGroup,
      expectedVideoId: activeVideoId,
      signal: options.signal,
    });

    receipt.status = forwardRes.outcome;
    receipt.reason = forwardRes.message;
    receipt.updatedAt = new Date().toISOString();
    this.saveShares();

    return { skipped: false, receipt: structuredClone(receipt), message: forwardRes.message };
  }

  start(): ReturnType<ChatShareService['state']> {
    this.settingsStore.assertFeatureEnabled('friendInteractions', '好友与群聊许可互动');
    const policy = this.settingsStore.get().friendPolicy;
    if (policy.allowlist.length === 0) {
      throw new Error('许可名单为空，请先读取当前会话列表并勾选至少一位许可好友或群聊。');
    }
    if (this.running) return this.state();

    this.running = true;
    this.lastError = '';
    const intervalMs = Math.max(5_000, policy.pollIntervalSec * 1000);
    void this.pollOnce();
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
    this.pollTimer.unref?.();
    return this.state();
  }

  stop(): ReturnType<ChatShareService['state']> {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    return this.state();
  }

  async pollOnce(signal?: AbortSignal): Promise<{ checked: number; replied: number }> {
    if (!this.running || this.busy) return { checked: 0, replied: 0 };
    const settings = this.settingsStore.get();
    if (!settings.switches.friendInteractions || !settings.switches.browserControl) {
      this.stop();
      return { checked: 0, replied: 0 };
    }
    if (!this.llmBridge.isConfigured()) {
      this.lastError = '未选择 DSH 主模型，好友自动回复等待模型就绪。';
      return { checked: 0, replied: 0 };
    }

    this.busy = true;
    let checked = 0;
    let replied = 0;
    try {
      for (const contact of settings.friendPolicy.allowlist) {
        signal?.throwIfAborted();
        if (!this.running) break;
        if (this.chatData.pausedContacts[contact.id]) continue;

        const read = await this.getBrowser().readChatMessages({
          contactName: contact.displayName,
          isGroup: contact.isGroup,
          groupMentionNames: settings.friendPolicy.groupMentionNames,
          maxCount: 15,
          signal,
        });
        if (read.gate.loginRequired || read.gate.verificationRequired) {
          this.lastError = read.gate.message || '抖音消息页需要登录或验证，自动回复暂缓。';
          break;
        }
        if (!read.found) continue;
        checked += 1;

        const msgIds = read.messages.map((m) => m.messageId);
        // First time seeing this contact: build baseline without retroactively replying to old messages
        if (!this.chatData.baselines[contact.id]) {
          this.chatData.baselines[contact.id] = msgIds;
          this.saveChatData();
          continue;
        }

        const known = new Set(this.chatData.baselines[contact.id]);
        const newIncoming = read.messages.filter((m) => m.direction === 'incoming' && !known.has(m.messageId));
        this.chatData.baselines[contact.id] = msgIds.slice(-60);
        this.saveChatData();

        if (newIncoming.length === 0) continue;

        // Group chat guardrail: only reply when @mentioned or called by configured nickname
        const actionable = contact.isGroup ? newIncoming.filter((m) => m.mentionsSelf) : newIncoming;
        if (actionable.length === 0) continue;

        const replyText = await this.generateReply(contact, read.messages, actionable, signal);
        if (!replyText) continue;

        const nowIso = new Date().toISOString();
        const receipt: OutboundReceipt = {
          operationId: `rep_${randomUUID().slice(0, 12)}`,
          kind: 'chat-reply',
          status: 'reserved',
          recipientId: contact.id,
          recipientName: contact.displayName,
          textPreview: replyText,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.chatData.receipts.push(receipt);
        this.saveChatData();

        const sendRes = await this.getBrowser().sendChatReply({
          contactName: contact.displayName,
          isGroup: contact.isGroup,
          text: replyText,
          signal,
        });
        receipt.status = sendRes.outcome;
        receipt.reason = sendRes.message;
        receipt.updatedAt = new Date().toISOString();

        if (sendRes.outcome === 'uncertain') {
          this.chatData.pausedContacts[contact.id] = '上次回复送达未确认，已暂停该会话防重发，核对后可解除暂停。';
        } else if (sendRes.outcome === 'confirmed') {
          replied += 1;
        }
        this.saveChatData();
      }
      this.lastError = '';
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.busy = false;
    }

    return { checked, replied };
  }

  private async generateReply(
    contact: AuthorizedContact,
    history: DouyinChatMessage[],
    newIncoming: DouyinChatMessage[],
    signal?: AbortSignal,
  ): Promise<string> {
    const memories = this.memoryStore.recall(newIncoming.map((m) => m.text).join(' '), 5);
    const system = [
      '你正在抖音许可会话中自然回复好友或群聊消息。只输出直接发送的回复正文，不加「自动回复」前缀。',
      '不要虚构未读取的文件、网页或现实承诺；如对方询问是否为 AI 请如实回答。',
      this.personaStore.buildPromptContext(),
      memories.length > 0 ? `【允许共享的相关记忆】\n${memories.map((m) => `- ${m.content}`).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const transcript = history
      .slice(-10)
      .map((m) => `${m.direction === 'outgoing' ? '我' : m.senderName}: ${m.text}`)
      .join('\n');

    const prompt = [
      `当前会话：${contact.displayName}（${contact.isGroup ? '群聊' : '个人私信'}）`,
      `近期上下文：\n${transcript}`,
      `需要回应的新消息：\n${newIncoming.map((m) => `- ${m.senderName}: ${m.text}`).join('\n')}`,
    ].join('\n\n');

    const res = await this.llmBridge.generateText({
      system,
      prompt,
      maxTokens: 280,
      signal,
    });
    return res.text.replace(/\r?\n+/g, ' ').trim().slice(0, 320);
  }
}
