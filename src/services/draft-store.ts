import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type {
  CapturedFrame,
  DouyinComment,
  DraftCandidate,
  DraftItem,
  DraftKind,
  DraftStatus,
  DraftStyleSettings,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { writeFileAtomic } from '../config/paths.js';
import { classifyLlmError, extractJsonObject, type LlmBridge } from './llm-bridge.js';

interface DraftsFileSchema {
  items: DraftItem[];
}

export interface CreateDraftInput {
  kind: DraftKind;
  video: {
    videoId: string;
    title: string;
    author: string;
    url: string;
    tags: string[];
    comments?: DouyinComment[];
  };
  targetComment?: Pick<DouyinComment, 'commentId' | 'author' | 'content'>;
  shareAudience?: string;
  customInstruction?: string;
  explicitCandidates?: Array<{ text: string; angle?: string }>;
  frames?: CapturedFrame[];
  useModel?: boolean;
  signal?: AbortSignal;
}

const FEATURE_MAP: Record<DraftKind, { key: 'draftComment' | 'draftReply' | 'draftShare'; label: string }> = {
  comment: { key: 'draftComment', label: '生成公开评论草稿' },
  reply: { key: 'draftReply', label: '生成评论回复草稿' },
  share: { key: 'draftShare', label: '生成分享文案草稿' },
};

function cleanDraft(text: string, maxLen = 220): string {
  return text.replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function buildFallback(input: CreateDraftInput, style: DraftStyleSettings): DraftCandidate[] {
  const title = input.video.title || '这条视频';
  if (input.kind === 'comment') {
    return [
      {
        id: randomUUID().slice(0, 8),
        angle: '画面细节共鸣',
        text: `这段关于「${title.slice(0, 30)}」的呈现很直观，节奏和细节都很舒服，值得收藏回看。`,
      },
      {
        id: randomUUID().slice(0, 8),
        angle: '简短互动提问',
        text: `看下来很有启发，想请教一下后面还有更详细的实操分享吗？`,
      },
    ].slice(0, style.candidatesPerRequest);
  }
  if (input.kind === 'reply') {
    const snippet = input.targetComment?.content.slice(0, 36) || '你的观点';
    return [
      {
        id: randomUUID().slice(0, 8),
        angle: '补充回应',
        text: `很赞同你说的「${snippet}」，结合视频里的演示确实挺有参考价值。`,
      },
    ];
  }
  const audience = input.shareAudience || style.defaultShareAudience;
  return [
    {
      id: randomUUID().slice(0, 8),
      angle: `面向「${audience}」的推荐语`,
      text: `分享一条抖音视频：《${title.slice(0, 60)}》（作者：${input.video.author}）\n链接：${input.video.url}`,
    },
  ];
}

export class DraftStore {
  private readonly filePath: string;
  private readonly settingsStore: SettingsStore;
  private readonly llmBridge: LlmBridge;
  private items: DraftItem[];

  constructor(options: { filePath: string; settingsStore: SettingsStore; llmBridge: LlmBridge }) {
    this.filePath = options.filePath;
    this.settingsStore = options.settingsStore;
    this.llmBridge = options.llmBridge;
    this.items = this.load();
  }

  private load(): DraftItem[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DraftsFileSchema>;
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    if (this.items.length > 500) this.items = this.items.slice(-500);
    writeFileAtomic(this.filePath, JSON.stringify({ items: this.items }, null, 2));
  }

  list(options: { kind?: DraftKind; status?: DraftStatus; videoId?: string; limit?: number } = {}): DraftItem[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    return this.items
      .filter((item) => {
        if (options.kind && item.kind !== options.kind) return false;
        if (options.status && item.status !== options.status) return false;
        if (options.videoId && item.videoId !== options.videoId) return false;
        return true;
      })
      .slice(-limit)
      .reverse()
      .map((item) => structuredClone(item));
  }

  getById(id: string): DraftItem | null {
    const found = this.items.find((i) => i.id === id);
    return found ? structuredClone(found) : null;
  }

  async createDraft(input: CreateDraftInput): Promise<DraftItem> {
    const feat = FEATURE_MAP[input.kind];
    this.settingsStore.assertFeatureEnabled(feat.key, feat.label);

    const style = this.settingsStore.get().draftStyle;
    let candidates: DraftCandidate[] = [];
    let modelUsed: string | undefined;
    let fallbackReason: string | undefined;

    if (input.explicitCandidates && input.explicitCandidates.length > 0) {
      candidates = input.explicitCandidates
        .map((c, idx) => ({
          id: randomUUID().slice(0, 8),
          text: cleanDraft(c.text, input.kind === 'share' ? 500 : 200),
          angle: (c.angle || `候选版本 ${idx + 1}`).trim().slice(0, 60),
        }))
        .filter((c) => c.text.length > 0);
    } else if (input.useModel !== false && this.llmBridge.isConfigured()) {
      const generated = await this.generateWithModel(input, style);
      candidates = generated.candidates;
      modelUsed = generated.modelKey;
      fallbackReason = generated.fallbackReason;
    }

    if (candidates.length === 0) {
      candidates = buildFallback(input, style);
    }

    const nowIso = new Date().toISOString();
    const item: DraftItem = {
      id: `dr_${randomUUID().slice(0, 12)}`,
      kind: input.kind,
      status: 'pending',
      videoId: input.video.videoId,
      videoTitle: input.video.title || '(无标题作品)',
      videoAuthor: input.video.author || '未知作者',
      videoUrl: input.video.url,
      targetCommentId: input.targetComment?.commentId,
      targetCommentAuthor: input.targetComment?.author,
      targetCommentSnippet: input.targetComment?.content.slice(0, 140),
      shareAudience: input.kind === 'share' ? (input.shareAudience || style.defaultShareAudience) : undefined,
      tone: style.tone,
      candidates,
      selectedText: candidates[0]?.text ?? '',
      createdAt: nowIso,
      updatedAt: nowIso,
      modelUsed,
      ...(fallbackReason ? { fallbackReason } : {}),
    };

    this.items.push(item);
    this.save();
    return structuredClone(item);
  }

  private async generateWithModel(
    input: CreateDraftInput,
    style: DraftStyleSettings,
  ): Promise<{ candidates: DraftCandidate[]; modelKey?: string; fallbackReason?: string }> {
    const kindHint =
      input.kind === 'comment'
        ? '抖音公开视频评论草稿（最多 160 字，自然克制，不含 @ 他人、链接或隐私信息）'
        : input.kind === 'reply'
          ? '针对指定评论的回复草稿（最多 150 字，紧扣对方观点，礼貌自然）'
          : `面向「${input.shareAudience || style.defaultShareAudience}」的视频分享推荐文案（概括亮点并附带原链接）`;

    const system = [
      '你是抖音内容草稿助手，输出仅供用户人工审核使用，不会自动发布。',
      `语气风格：${style.tone}`,
      style.personaNote ? `表达习惯：${style.personaNote}` : '',
      style.avoidPhrases.length > 0 ? `避免套话：${style.avoidPhrases.join('、')}` : '',
      '必须严格输出单个 JSON 对象：{"candidates":[{"angle":"角度","text":"正文"}]}。',
    ]
      .filter(Boolean)
      .join('\n');

    const commentsPreview = (input.video.comments ?? [])
      .slice(0, 5)
      .map((c) => `- ${c.author}: ${c.content.slice(0, 90)}`)
      .join('\n');

    const prompt = [
      `请生成 ${style.candidatesPerRequest} 条不同角度的${kindHint}。`,
      `作品标题：${input.video.title}`,
      `作者：${input.video.author}`,
      `链接：${input.video.url}`,
      `标签：${input.video.tags.join('、') || '无'}`,
      commentsPreview ? `评论区氛围：\n${commentsPreview}` : '',
      input.targetComment ? `目标评论（${input.targetComment.author}）：${input.targetComment.content}` : '',
      input.customInstruction ? `额外要求：${input.customInstruction}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await this.llmBridge.generateText({
        system,
        prompt,
        frames: input.frames,
        maxTokens: 650,
        signal: input.signal,
      });
      const parsed = extractJsonObject<{ candidates?: Array<{ angle?: string; text?: string }> }>(res.text);
      if (parsed && Array.isArray(parsed.candidates)) {
        const candidates = parsed.candidates
          .map((c, idx) => ({
            id: randomUUID().slice(0, 8),
            angle: String(c.angle || `版本 ${idx + 1}`).trim().slice(0, 60),
            text: cleanDraft(String(c.text || ''), input.kind === 'share' ? 500 : 200),
          }))
          .filter((c) => c.text.length > 0)
          .slice(0, 3);
        if (candidates.length > 0) return { candidates, modelKey: res.modelKey };
      }
      return {
        candidates: [{ id: randomUUID().slice(0, 8), angle: '模型生成', text: cleanDraft(res.text, 240) }],
        modelKey: res.modelKey,
      };
    } catch (err) {
      return { candidates: [], fallbackReason: classifyLlmError(err) };
    }
  }

  updateDraft(id: string, patch: { selectedText?: string; status?: DraftStatus; notes?: string }): DraftItem {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) throw new Error(`未找到草稿记录：${id}`);
    const prev = this.items[idx]!;
    const updated: DraftItem = {
      ...prev,
      selectedText:
        typeof patch.selectedText === 'string' && patch.selectedText.trim()
          ? cleanDraft(patch.selectedText, prev.kind === 'share' ? 600 : 240)
          : prev.selectedText,
      status: patch.status ?? prev.status,
      notes: typeof patch.notes === 'string' ? patch.notes.trim().slice(0, 300) : prev.notes,
      updatedAt: new Date().toISOString(),
    };
    this.items[idx] = updated;
    this.save();
    return structuredClone(updated);
  }

  deleteDraft(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.items.length !== before) {
      this.save();
      return true;
    }
    return false;
  }
}
