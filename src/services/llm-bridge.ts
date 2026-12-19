import { randomUUID } from 'node:crypto';
import type {
  CapturedFrame,
  DshAttachmentsService,
  DshLlmService,
  DshModelInfo,
  ModelRouteSettings,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import type { UsageLedger } from '../config/usage-ledger.js';

export interface LlmCatalogSnapshot {
  available: boolean;
  configured: boolean;
  provider: string;
  model: string;
  supportsImages: boolean | null;
  providers: Array<{ id: string; name: string }>;
  models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }>;
  catalogErrors: Array<{ provider: string; message: string }>;
}

export interface LlmGenerateResult {
  text: string;
  modelKey: string;
  usedImages: number;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
  };
}

const CATALOG_CACHE_TTL_MS = 30_000;
const PER_PROVIDER_TIMEOUT_MS = 6_000;

export class LlmBridge {
  private readonly getLlm: () => DshLlmService | undefined;
  private readonly getAttachments: () => DshAttachmentsService | undefined;
  private readonly settingsStore: SettingsStore;
  private readonly ledger: UsageLedger;
  private readonly sessionId = `douyin-agent:${randomUUID()}`;
  private cachedModels: {
    key: string;
    fetchedAt: number;
    models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }>;
    errors: Array<{ provider: string; message: string }>;
  } | null = null;

  constructor(options: {
    getLlm: () => DshLlmService | undefined;
    getAttachments: () => DshAttachmentsService | undefined;
    settingsStore: SettingsStore;
    ledger: UsageLedger;
  }) {
    this.getLlm = options.getLlm;
    this.getAttachments = options.getAttachments;
    this.settingsStore = options.settingsStore;
    this.ledger = options.ledger;
  }

  resolveRoute(override?: Partial<ModelRouteSettings>): ModelRouteSettings {
    const saved = this.settingsStore.get().model;
    return {
      provider: (override?.provider || saved.provider || '').trim(),
      model: (override?.model || saved.model || '').trim(),
    };
  }

  isConfigured(override?: Partial<ModelRouteSettings>): boolean {
    const route = this.resolveRoute(override);
    return Boolean(route.provider && route.model && typeof this.getLlm()?.stream === 'function');
  }

  private async fetchModelsForProvider(
    llm: DshLlmService,
    providerId: string,
  ): Promise<{
    models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }>;
    error?: { provider: string; message: string };
  }> {
    if (typeof llm.listModels !== 'function') {
      return { models: [], error: { provider: providerId, message: 'DSH 模型目录服务尚未就绪。' } };
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const raw = await Promise.race([
        Promise.resolve().then(() => llm.listModels!(providerId)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('查询该提供商模型目录超时')), PER_PROVIDER_TIMEOUT_MS);
        }),
      ]);
      if (!Array.isArray(raw)) {
        return { models: [], error: { provider: providerId, message: '模型目录返回格式无效。' } };
      }
      const seen = new Set<string>();
      const models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }> = [];
      for (const m of raw) {
        if (!m || typeof m.id !== 'string' || !m.id.trim()) continue;
        const id = m.id.trim();
        const provider = (typeof m.provider === 'string' && m.provider.trim()) || providerId;
        const dedupeKey = `${provider}:${id}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        models.push({
          id,
          name: (m.name || m.displayName || id).trim(),
          provider,
          supportsImages: Array.isArray(m.inputModalities) ? m.inputModalities.includes('image') : false,
        });
      }
      return {
        models,
        ...(models.length === 0
          ? { error: { provider: providerId, message: '该提供商下暂无可用模型，请先在 DSH「模型」页启用模型。' } }
          : {}),
      };
    } catch (err) {
      return {
        models: [],
        error: { provider: providerId, message: err instanceof Error ? err.message : '读取模型列表失败。' },
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async getCatalog(signal?: AbortSignal, options: { force?: boolean } = {}): Promise<LlmCatalogSnapshot> {
    const llm = this.getLlm();
    const saved = this.settingsStore.get().model;
    if (!llm) {
      return {
        available: false,
        configured: false,
        provider: saved.provider,
        model: saved.model,
        supportsImages: null,
        providers: [],
        models: [],
        catalogErrors: [],
      };
    }

    let providers: Array<{ id: string; name: string }> = [];
    try {
      const rawProviders = (await llm.listProviders?.()) ?? [];
      providers = rawProviders
        .filter((p): p is { id: string; name?: string; displayName?: string } => Boolean(p?.id))
        .map((p) => ({ id: p.id, name: (p.name || p.displayName || p.id).trim() }));
    } catch {
      providers = [];
    }

    const cacheKey = JSON.stringify(providers.map((p) => p.id).sort());
    const now = Date.now();
    let models: Array<{ id: string; name: string; provider: string; supportsImages: boolean }> = [];
    let catalogErrors: Array<{ provider: string; message: string }> = [];

    if (
      !options.force &&
      this.cachedModels &&
      this.cachedModels.key === cacheKey &&
      now - this.cachedModels.fetchedAt < CATALOG_CACHE_TTL_MS
    ) {
      models = this.cachedModels.models;
      catalogErrors = this.cachedModels.errors;
    } else if (providers.length > 0) {
      const groups = await Promise.all(providers.map((p) => this.fetchModelsForProvider(llm, p.id)));
      models = groups.flatMap((g) => g.models);
      catalogErrors = groups.flatMap((g) => (g.error ? [g.error] : []));
      this.cachedModels = { key: cacheKey, fetchedAt: now, models, errors: catalogErrors };
    } else if (typeof llm.listModels === 'function') {
      try {
        const rawModels = (await llm.listModels()) ?? [];
        models = rawModels
          .filter((m): m is { id: string; name?: string; displayName?: string; provider?: string; inputModalities?: string[] } => Boolean(m?.id))
          .map((m) => ({
            id: m.id,
            name: (m.name || m.displayName || m.id).trim(),
            provider: m.provider || '',
            supportsImages: Array.isArray(m.inputModalities) ? m.inputModalities.includes('image') : false,
          }));
      } catch {
        models = [];
      }
    }

    let supportsImages: boolean | null = null;
    if (saved.provider && saved.model && typeof llm.resolveModelInfo === 'function') {
      try {
        const info = await llm.resolveModelInfo(saved.provider, saved.model, signal);
        supportsImages = Boolean(info?.inputModalities?.includes('image'));
      } catch {
        const matched = models.find((m) => m.provider === saved.provider && m.id === saved.model);
        supportsImages = matched ? matched.supportsImages : null;
      }
    }

    return {
      available: typeof llm.stream === 'function',
      configured: Boolean(saved.provider && saved.model && typeof llm.stream === 'function'),
      provider: saved.provider,
      model: saved.model,
      supportsImages,
      providers,
      models,
      catalogErrors,
    };
  }

  async generateText(options: {
    system: string;
    prompt: string;
    frames?: CapturedFrame[];
    maxTokens?: number;
    overrideRoute?: Partial<ModelRouteSettings>;
    signal?: AbortSignal;
  }): Promise<LlmGenerateResult> {
    const llm = this.getLlm();
    const attachments = this.getAttachments();
    const route = this.resolveRoute(options.overrideRoute);

    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('当前 DSH 宿主未提供可用的 llm 服务。');
    }
    if (!route.provider || !route.model) {
      throw new Error('请先在「设置 → 抖音助手 → 模型与风格」选择已配置的 DSH 提供商与模型。');
    }

    options.signal?.throwIfAborted();

    let modelInfo: DshModelInfo | undefined;
    if (typeof llm.resolveModelInfo === 'function') {
      try {
        modelInfo = await llm.resolveModelInfo(route.provider, route.model, options.signal);
      } catch {
        modelInfo = undefined;
      }
    }

    const canSendImages =
      Boolean(options.frames?.length) &&
      Boolean(modelInfo?.inputModalities?.includes('image')) &&
      typeof attachments?.saveImages === 'function';

    const contentBlocks: Array<{ type: 'text'; text: string } | { type: 'image'; attachment: { attachmentId: string } }> = [
      { type: 'text', text: options.prompt },
    ];

    let usedImages = 0;
    if (canSendImages && options.frames && attachments) {
      const safeFrames = options.frames.filter((f) => !f.sensitive && f.data.length > 0).slice(0, 5);
      if (safeFrames.length > 0) {
        const buffers = safeFrames.map((f) => ({
          data: Buffer.from(f.data, 'base64'),
          mediaType: f.mimeType,
        }));
        const refs = await attachments.saveImages(buffers);
        for (const ref of refs) {
          if (ref?.attachmentId) {
            contentBlocks.push({ type: 'image', attachment: ref });
            usedImages += 1;
          }
        }
      }
    }

    const shortReasoning =
      Array.isArray(modelInfo?.reasoning?.efforts) && modelInfo.reasoning.efforts.some((e) => e.id === 'off')
        ? { reasoningEffort: 'off' }
        : {};

    const release = this.ledger.beginRequest();
    let text = '';
    let finishKind = '';
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let totalTokens: number | null = null;
    const seenDeltaIndexes = new Set<number>();

    try {
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        system: options.system,
        messages: [
          {
            id: randomUUID(),
            role: 'user',
            content: contentBlocks,
            source: { kind: 'plugin', plugin: 'douyin-agent', form: 'snapshot', sections: [] },
          },
        ],
        maxTokens: Math.min(1800, Math.max(128, options.maxTokens ?? 900)),
        ...shortReasoning,
        signal: options.signal,
        sessionId: this.sessionId,
      })) {
        options.signal?.throwIfAborted();
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          if (typeof chunk.index === 'number') seenDeltaIndexes.add(chunk.index);
          text += chunk.text;
        } else if (
          chunk.type === 'block-end' &&
          chunk.block?.type === 'text' &&
          typeof chunk.block.text === 'string' &&
          (typeof chunk.index !== 'number' || !seenDeltaIndexes.has(chunk.index))
        ) {
          text += chunk.block.text;
        } else if (chunk.type === 'usage' && chunk.usage) {
          inputTokens = chunk.usage.inputTokens ?? inputTokens;
          outputTokens = chunk.usage.outputTokens ?? outputTokens;
          totalTokens = chunk.usage.totalTokens ?? totalTokens;
        } else if (chunk.type === 'finish') {
          finishKind = chunk.reason?.kind ?? '';
        }
      }
    } finally {
      release();
    }

    const modelKey = `${route.provider}/${route.model}`;
    this.ledger.recordModelUsage(modelKey, { inputTokens, outputTokens, totalTokens });

    if (!text.trim()) {
      throw new Error(`模型返回为空（finish=${finishKind || 'unknown'}）。`);
    }

    return {
      text: text.trim(),
      modelKey,
      usedImages,
      usage: { inputTokens, outputTokens, totalTokens },
    };
  }
}

export function extractJsonObject<T>(rawText: string): T | null {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() || trimmed;
  const first = candidate.indexOf('{');
  const last = candidate.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) return null;
  try {
    return JSON.parse(candidate.slice(first, last + 1)) as T;
  } catch {
    return null;
  }
}

export function classifyLlmError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const lower = raw.toLowerCase();

  if (
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('invalid api key') ||
    lower.includes('invalid_api_key') ||
    lower.includes('auth') ||
    raw.includes('鉴权') ||
    raw.includes('密钥无效')
  ) {
    return '模型鉴权失败（401/403），请检查 DSH 提供商 API Key 或登录状态。';
  }
  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('quota') ||
    lower.includes('too many requests') ||
    raw.includes('限流')
  ) {
    return '模型请求触发限流或配额不足（429），请稍后重试或调整配额。';
  }
  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('aborterror') ||
    lower.includes('etimedout') ||
    raw.includes('超时')
  ) {
    return '模型请求超时，请检查网络连接或切换响应更快的模型。';
  }
  if (
    lower.includes('vision') ||
    lower.includes('image') ||
    lower.includes('modality') ||
    lower.includes('multimodal') ||
    raw.includes('不支持图像') ||
    raw.includes('纯文本')
  ) {
    return '当前模型不支持图像输入（非视觉模型），请切换支持图像的多模态模型或使用纯文本模式。';
  }
  if (
    lower.includes('json') ||
    lower.includes('syntaxerror') ||
    raw.includes('格式无效') ||
    raw.includes('解析失败')
  ) {
    return '模型返回内容不是合法 JSON，无法解析观看决策。';
  }
  if (raw.includes('模型返回为空')) {
    return raw;
  }
  return `模型调用失败：${raw.slice(0, 120) || '未知错误'}`;
}
