import type {
  CapturedFrame,
  DraftKind,
  DraftStatus,
  DshAttachmentsService,
  DshCordisContext,
  DshLlmService,
  DshToolDefinition,
  DshToolExecContext,
  GateStatus,
  InterestSignal,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { isWithinScheduleWindows, type UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString } from '../config/paths.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import { canonicalDouyinVideoUrl } from '../browser/douyin-helpers.js';
import type { PersonaStore } from '../services/persona-store.js';
import type { NotesStore } from '../services/notes-store.js';
import type { DraftStore } from '../services/draft-store.js';
import type { ReportService } from '../services/report-service.js';
import type { WatchEngine } from '../services/watch-engine.js';
import type { DiagnosticsService } from '../services/diagnostics-service.js';
import type { StoryboardService } from '../services/storyboard-service.js';
import type { MemoryStore } from '../services/memory-store.js';
import type { MediaService } from '../services/media-service.js';
import type { ChatShareService } from '../services/chat-share-service.js';

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const VALID_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface FieldSpec {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  enum?: string[];
  items?: { type: string };
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, FieldSpec>;
    required?: string[];
    additionalProperties: false;
  };
}

const emptyParams = (): ToolSpec['parameters'] => ({
  type: 'object',
  properties: {},
  additionalProperties: false,
});

export const DOUYIN_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'douyin_open',
    description: '打开抖音网页版推荐流（专用持久化 Edge/Chrome 窗口）。如遇登录或安全验证交由用户手动处理。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_status',
    description: '读取抖音当前页面类型、视频/图文元数据、播放进度、登录验证门禁、功能开关与今日观看配额。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_search',
    description: '在抖音网页版搜索关键词并返回当前可见作品列表。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: '搜索关键词，不能为空。' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回结果数量上限，默认 15。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_open_video',
    description: '打开最近搜索结果中的指定索引（index）或公开抖音作品链接（url）。',
    parameters: {
      type: 'object',
      properties: {
        index: { type: 'integer', minimum: 0, maximum: 50, description: '搜索结果索引。' },
        url: { type: 'string', maxLength: 600, description: 'https://www.douyin.com/video/作品ID 公开链接。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_next',
    description: '切换到下一条抖音视频，并核对切换后的作品 ID 与状态。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_previous',
    description: '切换到上一条抖音视频，并核对切换后的作品 ID 与状态。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_play',
    description: '播放当前抖音视频并返回实际播放状态。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_pause',
    description: '暂停当前抖音视频并返回实际暂停状态。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_observe',
    description: '观察当前抖音作品 1–10 秒，校验播放进度并采集多帧真实画面送入支持图像输入的 DSH 模型（自动拦截登录/验证/私信画面）。',
    parameters: {
      type: 'object',
      properties: {
        seconds: { type: 'number', minimum: 1, maximum: 10, description: '观察秒数，默认 4 秒，范围 1–10。' },
        maxFrames: { type: 'integer', minimum: 1, maximum: 5, description: '最多采样帧数，默认 3，范围 1–5。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_screenshot',
    description: '获取当前抖音页面的可见画面（自动拦截登录、验证码与私信区域）。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_read_comments',
    description: '展开并读取当前抖音视频评论区的可见热门评论。',
    parameters: {
      type: 'object',
      properties: {
        maxCount: { type: 'integer', minimum: 1, maximum: 40, description: '最多读取条数，默认 15。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_persona_status',
    description: '读取本机抖音观察人格卡、已验证兴趣列表与最近真实观看证据记录。人格与记忆不赋予额外外发权限。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_interest_record',
    description: '基于真实观看证据（evidenceId）记录对某主题的兴趣信号（like/dislike/neutral）与简短反思；看到主题不等于喜欢。',
    parameters: {
      type: 'object',
      properties: {
        evidenceId: { type: 'string', minLength: 1, maxLength: 80, description: '真实观看记录返回的 evidenceId。' },
        topic: { type: 'string', minLength: 1, maxLength: 60, description: '主题关键词。' },
        signal: { type: 'string', enum: ['like', 'dislike', 'neutral'], description: '兴趣倾向。' },
        reflection: { type: 'string', minLength: 1, maxLength: 500, description: '基于真实播放/画面的简短理由。' },
      },
      required: ['evidenceId', 'topic', 'signal', 'reflection'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_watch_status',
    description: '读取自主观看开关、主题范围、允许时段、今日观看时长与请求配额以及最近停止原因。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_watch_start',
    description: '在自主刷抖音开关、时段与每日配额允许时，启动一轮自主观看（按人格与画面决策停留、换片、可选沉淀笔记和草稿）。',
    parameters: {
      type: 'object',
      properties: {
        maxVideos: { type: 'integer', minimum: 1, maximum: 200, description: '本轮最多浏览作品数（默认使用设置值）。' },
        ignoreWindow: { type: 'boolean', description: '手动触发时是否忽略允许时段检查，默认 false。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_watch_stop',
    description: '立即停止当前正在运行的自主观看并暂停视频。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_save_note',
    description: '将当前观看的抖音作品整理为结构化 Markdown 笔记归档到本地知识库（受「结构化笔记」开关控制）。',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: 1000, description: '核心摘要。' },
        keyTakeaways: { type: 'array', items: { type: 'string' }, description: '关键要点列表。' },
        visualHighlights: { type: 'array', items: { type: 'string' }, description: '真实画面拆解要点。' },
        commentInsights: { type: 'array', items: { type: 'string' }, description: '评论区观点摘要。' },
        personalReflection: { type: 'string', maxLength: 1000, description: '延伸思考。' },
        extraTags: { type: 'array', items: { type: 'string' }, description: '补充标签。' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_list_notes',
    description: '按关键词或日期检索本地已沉淀的抖音结构化 Markdown 笔记。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 120, description: '可选搜索词。' },
        date: { type: 'string', maxLength: 10, description: '可选日期 YYYY-MM-DD。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回上限，默认 20。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_draft_create',
    description: '基于当前观看的抖音作品生成评论草稿、回复草稿或分享文案草稿并保存到草稿工坊（受对应开关控制，绝不自动发送）。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['comment', 'reply', 'share'], description: '草稿类型。' },
        targetCommentIndex: { type: 'integer', minimum: 0, maximum: 40, description: 'kind=reply 时可选评论索引。' },
        targetCommentText: { type: 'string', maxLength: 300, description: 'kind=reply 时可选评论正文片段。' },
        shareAudience: { type: 'string', maxLength: 100, description: 'kind=share 时可选分享场景。' },
        instruction: { type: 'string', maxLength: 300, description: '补充写作角度要求。' },
        draftText: { type: 'string', maxLength: 500, description: '直接保存自定义草稿正文。' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_draft_list',
    description: '列出草稿工坊中的评论、回复与分享文案草稿。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['comment', 'reply', 'share'], description: '按类型过滤。' },
        status: { type: 'string', enum: ['pending', 'copied', 'applied', 'dismissed'], description: '按状态过滤。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_draft_update',
    description: '修改草稿正文或状态；当「人工确认辅助填入评论框」开启且显式传 fillIntoComposer=true 时，将草稿填入抖音评论框（绝不自动发送）。',
    parameters: {
      type: 'object',
      properties: {
        draftId: { type: 'string', minLength: 1, maxLength: 80, description: '草稿 ID。' },
        selectedText: { type: 'string', maxLength: 500, description: '更新后的正文。' },
        status: { type: 'string', enum: ['pending', 'copied', 'applied', 'dismissed'], description: '新状态。' },
        fillIntoComposer: { type: 'boolean', description: '仅在用户明确要求且已开启辅助填入开关时传 true；只填入不发布。' },
      },
      required: ['draftId'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_report_generate',
    description: '基于本机已留存的真实观看证据生成今日或指定日期 Markdown 日报（不额外消耗模型额度；防覆盖手工编辑）。',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', maxLength: 10, description: '日报日期 YYYY-MM-DD，默认今日。' },
        force: { type: 'boolean', description: '手工修改冲突时是否强制重建，默认 false。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_diagnostics',
    description: '运行只读本机一键自检（数据目录、Edge/Chrome 浏览器、抖音会话门禁、DSH 多模态模型、设置通道及配额状态）。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_diagnostics_repair',
    description: '按最近 5 分钟内自检报告返回的 reportId 执行限定修复动作（目前仅支持 reapply_silent 重新应用静默最小化设置）。',
    parameters: {
      type: 'object',
      properties: {
        reportId: { type: 'string', minLength: 10, maxLength: 64, description: 'douyin_diagnostics 返回的 reportId。' },
        action: { type: 'string', enum: ['reapply_silent'], description: '报告中列出的允许修复动作。' },
      },
      required: ['reportId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_video_zoom',
    description: '按格放大查看最近 60 秒内分镜拼图的原始单帧画面，用于看清小字或细节；必须与当前作品 videoId 一致。',
    parameters: {
      type: 'object',
      properties: {
        sampleId: { type: 'string', minLength: 10, maxLength: 64, description: '前次 douyin_observe 返回的 storyboard.sampleId。' },
        cell: { type: 'integer', minimum: 1, maximum: 16, description: '分镜格编号（从 1 开始）。' },
        videoId: { type: 'string', minLength: 1, maxLength: 80, description: '同一作品的 videoId。' },
      },
      required: ['sampleId', 'cell', 'videoId'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_remember',
    description: '将用户明确要求记住的事实、偏好或约定写入本机持久化记忆库（拒绝保存凭据或密钥）。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', minLength: 1, maxLength: 4000, description: '需要记住的内容。' },
        kind: { type: 'string', maxLength: 40, description: '可选记忆分类标签，默认 general。' },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_recall',
    description: '按关键词检索本机持久化的共享记忆条目。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: '可选检索词，留空返回最近记忆。' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数上限，默认 10。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_media_status',
    description: '只读视频音轨转写开关、所选后端及凭据配置状态（永不返回密钥原文）。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_listen',
    description: '当音频转写开关开启时，仅录制当前播放抖音视频 1–10 秒纯音轨并转写对白（绝不录麦克风）。',
    parameters: {
      type: 'object',
      properties: {
        seconds: { type: 'number', minimum: 1, maximum: 10, description: '录取秒数，默认 6 秒，范围 1–10。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_chat_contacts',
    description: '读取抖音消息页当前可见个人会话和群聊的身份元数据，不读取未许可会话正文。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_chat_status',
    description: '读取好友/群聊许可互动的开关状态、许可名单、运行状态、今日回复/分享次数及待核对收据。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_chat_start',
    description: '按本机已勾选的许可名单启动好友/群聊自动回复，首次启动建立旧消息基线不补发历史消息。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_chat_stop',
    description: '停止正在运行的好友/群聊自动回复轮询。',
    parameters: emptyParams(),
  },
  {
    name: 'douyin_chat_read',
    description: '读取许可名单内指定个人会话或群聊的近期消息；名单外拒绝读取。',
    parameters: {
      type: 'object',
      properties: {
        recipientId: { type: 'string', minLength: 1, maxLength: 260, description: '由 douyin_chat_contacts 返回并已在许可名单中的会话 ID。' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '读取消息上限，默认 15。' },
      },
      required: ['recipientId'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_forward_video',
    description: '通过抖音官方分享面板将当前作品或指定公开视频转发给许可名单中的好友/群聊（同作品同收件人永久去重）。',
    parameters: {
      type: 'object',
      properties: {
        recipientId: { type: 'string', minLength: 1, maxLength: 260, description: '许可名单中的收件人会话 ID。' },
        url: { type: 'string', maxLength: 600, description: '可选公开视频链接；留空则分享当前正在观看的作品。' },
      },
      required: ['recipientId'],
      additionalProperties: false,
    },
  },
];

export const NATIVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tool: { type: 'string' },
    result: { type: 'object', additionalProperties: true },
    images: { type: 'array', items: { type: 'object', additionalProperties: true } },
    imageStatus: { type: 'string' },
  },
  required: ['tool', 'result', 'images', 'imageStatus'],
};

function sanitizeSchemaForDsh(schema: ToolSpec['parameters']): Record<string, unknown> {
  return {
    type: schema.type,
    additionalProperties: schema.additionalProperties,
    ...(schema.required ? { required: schema.required } : {}),
    properties: Object.fromEntries(
      Object.entries(schema.properties).map(([key, spec]) => {
        const clean: Record<string, unknown> = { type: spec.type };
        if (spec.description) clean.description = spec.description;
        if (spec.enum) clean.enum = spec.enum;
        if (spec.items) clean.items = spec.items;
        return [key, clean];
      }),
    ),
  };
}

export function validateToolArgs(spec: ToolSpec, args: unknown): Record<string, unknown> {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('工具参数必须是 JSON 对象。');
  }
  const obj = args as Record<string, unknown>;
  for (const reqKey of spec.parameters.required ?? []) {
    if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined) {
      throw new TypeError(`缺少必填参数：${reqKey}`);
    }
  }
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    const field = spec.parameters.properties[key];
    if (!field) throw new TypeError(`不支持的参数：${key}`);

    if (field.type === 'integer') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError(`参数 ${key} 必须是整数。`);
    } else if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`参数 ${key} 必须是有限数字。`);
    } else if (field.type === 'array') {
      if (!Array.isArray(value) || value.some((i) => typeof i !== 'string')) throw new TypeError(`参数 ${key} 必须是字符串数组。`);
    } else if (typeof value !== field.type) {
      throw new TypeError(`参数 ${key} 类型错误。`);
    }

    if (typeof value === 'string') {
      if (field.minLength !== undefined && value.trim().length < field.minLength) throw new RangeError(`参数 ${key} 不能为空。`);
      if (field.maxLength !== undefined && [...value].length > field.maxLength) throw new RangeError(`参数 ${key} 超过最大长度 ${field.maxLength}。`);
      if (field.enum && !field.enum.includes(value)) throw new TypeError(`参数 ${key} 必须是 ${field.enum.join(' / ')} 之一。`);
    }
    if (typeof value === 'number') {
      if (field.minimum !== undefined && value < field.minimum) throw new RangeError(`参数 ${key} 不能小于 ${field.minimum}。`);
      if (field.maximum !== undefined && value > field.maximum) throw new RangeError(`参数 ${key} 不能大于 ${field.maximum}。`);
    }
  }
  if (spec.name === 'douyin_open_video' && obj.index === undefined && !obj.url) {
    throw new TypeError('打开作品需要提供 index 或 url。');
  }
  if (typeof obj.date === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(obj.date)) {
    throw new TypeError('日期格式须为 YYYY-MM-DD。');
  }
  return obj;
}

function getOptionalService<T>(ctx: DshCordisContext, name: string): T | undefined {
  try {
    return (ctx.get?.(name) ?? (ctx as unknown as Record<string, unknown>)[name]) as T | undefined;
  } catch {
    return undefined;
  }
}

async function projectSafeFrames(
  ctx: DshCordisContext,
  exec: DshToolExecContext | undefined,
  gate: GateStatus | undefined,
  frames: CapturedFrame[],
): Promise<{ images: Array<Record<string, unknown>>; imageStatus: string }> {
  if (gate?.loginRequired || gate?.verificationRequired || gate?.privateChatVisible || frames.some((f) => f.sensitive)) {
    return {
      images: [],
      imageStatus: '检测到登录、安全验证或私信界面，为保护隐私未将画面送入模型，请在专用浏览器手动处理。',
    };
  }
  if (frames.length === 0) {
    return { images: [], imageStatus: '本次操作未采集画面帧。' };
  }

  try {
    const decoded = frames.map((frame) => {
      if (!IMAGE_MIMES.has(frame.mimeType) || !frame.data || !VALID_BASE64.test(frame.data)) {
        throw new Error('画面编码或格式无效。');
      }
      return { data: Buffer.from(frame.data, 'base64'), mediaType: frame.mimeType };
    });

    const attachments = getOptionalService<DshAttachmentsService>(ctx, 'attachments');
    const llm = getOptionalService<DshLlmService>(ctx, 'llm');
    if (typeof attachments?.saveImages !== 'function') {
      throw new Error('当前 DSH 未挂载图片附件存储。');
    }

    const headerCfg = exec?.agent?.session?.requestHeader?.()?.config;
    const provider = headerCfg?.provider ?? exec?.agent?.options?.provider;
    const model = headerCfg?.model ?? exec?.agent?.options?.model;
    if (provider && model && typeof llm?.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(provider, model, exec?.signal);
      if (info && !info.inputModalities?.includes('image')) {
        throw new Error(`当前会话模型 ${model} 未声明支持图像输入。`);
      }
    }

    exec?.signal?.throwIfAborted();
    const saved = await attachments.saveImages(decoded);
    if (!Array.isArray(saved) || saved.length !== decoded.length) {
      throw new Error('DSH 图片附件存储返回引用不完整。');
    }
    return {
      images: saved as Array<Record<string, unknown>>,
      imageStatus: `已向模型提供 ${saved.length} 张抖音真实采样画面。`,
    };
  } catch (error) {
    if (exec?.signal?.aborted) throw error;
    return {
      images: [],
      imageStatus: `画面未送入模型（${error instanceof Error ? error.message : String(error)}）；仍可依据播放状态和可见文字继续判断。`,
    };
  }
}

function renderNativeOutput(_args: Record<string, unknown>, value: unknown): Array<Record<string, unknown>> {
  const payload = value as {
    tool: string;
    result: Record<string, unknown>;
    images: Array<Record<string, unknown>>;
    imageStatus: string;
  };
  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: JSON.stringify({ tool: payload.tool, ...payload.result, imageStatus: payload.imageStatus }, null, 2),
    },
  ];
  for (const attachment of payload.images) {
    blocks.push({ type: 'image', attachment });
  }
  return blocks;
}

export interface ToolRegistryDeps {
  ctx: DshCordisContext;
  settingsStore: SettingsStore;
  ledger: UsageLedger;
  getBrowser: () => DouyinBrowserAdapter;
  personaStore: PersonaStore;
  notesStore: NotesStore;
  draftStore: DraftStore;
  reportService: ReportService;
  watchEngine: WatchEngine;
  diagnosticsService: DiagnosticsService;
  storyboardService: StoryboardService;
  memoryStore: MemoryStore;
  mediaService: MediaService;
  chatShareService: ChatShareService;
}

function activeWorkFromState(browser: DouyinBrowserAdapter) {
  const st = browser.getLastState();
  const id = st?.video?.id ?? st?.imagePost?.id;
  if (!st || !id) return null;
  return {
    videoId: id,
    title: st.video?.title || st.imagePost?.title || '(无标题作品)',
    author: st.video?.author || st.imagePost?.author || '未知作者',
    url: st.video?.url || st.imagePost?.url || canonicalDouyinVideoUrl(id),
    kind: st.pageKind === 'image-post' ? ('image-post' as const) : ('video' as const),
    tags: st.video?.tags ?? [],
    durationSeconds: st.video?.duration ?? null,
    watchedSeconds: st.video?.time ?? 0,
  };
}

export function createDouyinToolDefinitions(deps: ToolRegistryDeps): DshToolDefinition[] {
  return DOUYIN_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: sanitizeSchemaForDsh(spec.parameters),
    timeoutMs: 90_000,
    output: { schema: NATIVE_OUTPUT_SCHEMA, render: renderNativeOutput },
    async execute(rawArgs: Record<string, unknown>, exec?: DshToolExecContext) {
      const args = validateToolArgs(spec, rawArgs);
      exec?.signal?.throwIfAborted();
      const signal = exec?.signal;

      let result: Record<string, unknown> = {};
      let frames: CapturedFrame[] = [];
      let gate: GateStatus | undefined;

      switch (spec.name) {
        case 'douyin_open': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().openBrowser(signal);
          gate = res.state.gate;
          result = res;
          break;
        }
        case 'douyin_status': {
          const settings = deps.settingsStore.get();
          const state = await deps.getBrowser().getState(signal);
          gate = state.gate;
          result = {
            page: state,
            switches: settings.switches,
            watchScope: settings.watchScope,
            scheduleWindow: isWithinScheduleWindows(settings.schedule),
            quota: deps.ledger.checkQuota(settings.schedule),
            watch: deps.watchEngine.state(),
          };
          break;
        }
        case 'douyin_search': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().search({
            query: String(args.query),
            limit: args.limit as number | undefined,
            signal,
          });
          gate = res.state.gate;
          result = res;
          break;
        }
        case 'douyin_open_video': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().openVideo({
            index: args.index as number | undefined,
            url: args.url as string | undefined,
            signal,
          });
          gate = res.state.gate;
          result = res;
          break;
        }
        case 'douyin_next': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().nextVideo(signal);
          gate = res.state.gate;
          result = res;
          break;
        }
        case 'douyin_previous': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().previousVideo(signal);
          gate = res.state.gate;
          result = res;
          break;
        }
        case 'douyin_play': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().play(signal);
          gate = res.state.gate;
          result = res;
          break;
        }
        case 'douyin_pause': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().pause(signal);
          gate = res.state.gate;
          result = res;
          break;
        }
        case 'douyin_observe': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().observe({
            seconds: args.seconds as number | undefined,
            maxFrames: args.maxFrames as number | undefined,
            signal,
          });
          gate = res.state.gate;
          const packed = await deps.storyboardService.packFrames(deps.getBrowser(), res.frames, signal);
          frames = packed.frames;
          const workId = res.state.video?.id ?? res.state.imagePost?.id;
          let evidenceId: string | undefined;
          if (workId) {
            deps.ledger.recordWatchedSeconds(res.watchedSeconds);
            const ev = deps.personaStore.recordEvidence({
              videoId: workId,
              url: res.state.video?.url || res.state.imagePost?.url || canonicalDouyinVideoUrl(workId),
              title: res.state.video?.title || res.state.imagePost?.title || '(无标题作品)',
              author: res.state.video?.author || res.state.imagePost?.author || '未知作者',
              kind: res.state.pageKind === 'image-post' ? 'image-post' : 'video',
              tags: res.state.video?.tags ?? [],
              watchedSeconds: res.watchedSeconds,
              durationSeconds: res.state.video?.duration ?? null,
              action: 'watched',
              summary: res.observationSummary,
              source: 'manual',
            });
            evidenceId = ev.evidenceId;
          }
          result = {
            state: res.state,
            watchedSeconds: res.watchedSeconds,
            playbackProgressed: res.playbackProgressed,
            observationSummary: res.observationSummary,
            frameCount: res.frames.length,
            evidenceId,
            ...(packed.manifest.status === 'storyboard'
              ? { storyboard: packed.manifest, storyboardNote: packed.summary }
              : {}),
          };
          break;
        }
        case 'douyin_screenshot': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().captureScreenshot(signal);
          gate = res.state.gate;
          frames = res.frames;
          result = { state: res.state };
          break;
        }
        case 'douyin_read_comments': {
          deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
          const res = await deps.getBrowser().readComments({
            maxCount: args.maxCount as number | undefined,
            signal,
          });
          gate = res.gate;
          result = res;
          break;
        }
        case 'douyin_persona_status': {
          result = { persona: deps.personaStore.snapshot() };
          break;
        }
        case 'douyin_interest_record': {
          deps.settingsStore.assertFeatureEnabled('interestMemory', '人格兴趣记忆');
          const item = deps.personaStore.recordInterest({
            evidenceId: String(args.evidenceId),
            topic: String(args.topic),
            signal: args.signal as InterestSignal,
            reflection: String(args.reflection),
          });
          result = { interest: item };
          break;
        }
        case 'douyin_watch_status': {
          const settings = deps.settingsStore.get();
          result = {
            autoWatchEnabled: settings.switches.autoWatch,
            watchScope: settings.watchScope,
            schedule: settings.schedule,
            scheduleWindow: isWithinScheduleWindows(settings.schedule),
            quota: deps.ledger.checkQuota(settings.schedule),
            watch: deps.watchEngine.state(),
          };
          break;
        }
        case 'douyin_watch_start': {
          const run = await deps.watchEngine.runOnce({
            trigger: 'tool',
            maxVideos: args.maxVideos as number | undefined,
            ignoreWindow: args.ignoreWindow === true,
            signal,
          });
          result = { run };
          break;
        }
        case 'douyin_watch_stop': {
          const state = await deps.watchEngine.stop('通过工具指令停止了抖音自主观看。');
          result = { watch: state };
          break;
        }
        case 'douyin_save_note': {
          deps.settingsStore.assertFeatureEnabled('structuredNotes', '结构化笔记沉淀');
          const work = activeWorkFromState(deps.getBrowser());
          if (!work) {
            throw new Error('当前未识别到打开中的抖音作品，请先调用 douyin_open / douyin_observe。');
          }
          const saved = deps.notesStore.saveNote({
            videoId: work.videoId,
            title: work.title,
            author: work.author,
            url: work.url,
            kind: work.kind,
            tags: [...work.tags, ...((args.extraTags as string[] | undefined) ?? [])],
            summary: String(args.summary),
            keyTakeaways: args.keyTakeaways as string[] | undefined,
            visualHighlights: args.visualHighlights as string[] | undefined,
            commentInsights: args.commentInsights as string[] | undefined,
            personalReflection: args.personalReflection as string | undefined,
            watchedSeconds: work.watchedSeconds,
            durationSeconds: work.durationSeconds,
          });
          result = { saved, message: `已沉淀结构化视频笔记到 ${saved.filePath}` };
          break;
        }
        case 'douyin_list_notes': {
          const notes = deps.notesStore.list({
            query: args.query as string | undefined,
            date: args.date as string | undefined,
            limit: args.limit as number | undefined,
          });
          result = { count: notes.length, notes };
          break;
        }
        case 'douyin_draft_create': {
          const work = activeWorkFromState(deps.getBrowser());
          if (!work) {
            throw new Error('当前未识别到打开中的抖音作品，请先观察一条抖音视频再生成草稿。');
          }
          const kind = args.kind as DraftKind;
          const comments = deps.getBrowser().getLastComments(work.videoId);
          let targetComment;
          if (kind === 'reply') {
            if (typeof args.targetCommentIndex === 'number' && comments[args.targetCommentIndex]) {
              targetComment = comments[args.targetCommentIndex];
            } else if (typeof args.targetCommentText === 'string' && args.targetCommentText.trim()) {
              targetComment = { commentId: 'custom', author: '评论用户', content: args.targetCommentText.trim() };
            } else if (comments[0]) {
              targetComment = comments[0];
            }
          }
          const explicit =
            typeof args.draftText === 'string' && args.draftText.trim()
              ? [{ text: args.draftText.trim(), angle: '指定草稿' }]
              : undefined;
          const draft = await deps.draftStore.createDraft({
            kind,
            video: { ...work, comments },
            targetComment,
            shareAudience: args.shareAudience as string | undefined,
            customInstruction: args.instruction as string | undefined,
            explicitCandidates: explicit,
            signal,
          });
          result = { draft, notice: '草稿已存入本机草稿工坊，未执行任何自动公开发送。' };
          break;
        }
        case 'douyin_draft_list': {
          const drafts = deps.draftStore.list({
            kind: args.kind as DraftKind | undefined,
            status: args.status as DraftStatus | undefined,
            limit: args.limit as number | undefined,
          });
          result = { count: drafts.length, drafts };
          break;
        }
        case 'douyin_draft_update': {
          const draftId = String(args.draftId);
          const updated = deps.draftStore.updateDraft(draftId, {
            selectedText: args.selectedText as string | undefined,
            status: args.status as DraftStatus | undefined,
          });
          let assistFill: Record<string, unknown> | undefined;
          if (args.fillIntoComposer === true) {
            deps.settingsStore.assertFeatureEnabled('assistFillComment', '人工确认辅助填入评论框');
            deps.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');
            assistFill = await deps.getBrowser().assistFillComment({ text: updated.selectedText, signal });
          }
          result = { draft: updated, ...(assistFill ? { assistFill } : {}) };
          break;
        }
        case 'douyin_report_generate': {
          result = deps.reportService.generate({
            date: (args.date as string | undefined) || shanghaiDateString(),
            force: args.force === true,
          });
          break;
        }
        case 'douyin_diagnostics': {
          result = { report: await deps.diagnosticsService.run(signal) };
          break;
        }
        case 'douyin_diagnostics_repair': {
          result = await deps.diagnosticsService.repair(
            String(args.reportId),
            args.action as 'reapply_silent',
            signal,
          );
          break;
        }
        case 'douyin_video_zoom': {
          const st = await deps.getBrowser().getState(signal);
          gate = st.gate;
          if (st.gate.loginRequired || st.gate.verificationRequired || st.gate.privateChatVisible) {
            throw new Error(st.gate.message || '当前界面存在门禁遮挡，拒绝放大查看分镜。');
          }
          const zoomed = deps.storyboardService.zoom({
            sampleId: String(args.sampleId),
            cell: Number(args.cell),
            videoId: String(args.videoId),
            activeVideoId: st.video?.id ?? st.imagePost?.id ?? null,
          });
          frames = [zoomed.frame];
          result = {
            sampleId: args.sampleId,
            videoId: zoomed.videoId,
            cell: zoomed.cell,
            totalCells: zoomed.totalCells,
            note: `已提取分镜第 ${zoomed.cell}/${zoomed.totalCells} 格原始画面（不增加观看进度）。`,
          };
          break;
        }
        case 'douyin_remember': {
          const saved = deps.memoryStore.remember(
            String(args.content),
            typeof args.kind === 'string' ? args.kind : 'general',
          );
          result = { memory: saved, totalMemories: deps.memoryStore.count() };
          break;
        }
        case 'douyin_recall': {
          const items = deps.memoryStore.recall(
            typeof args.query === 'string' ? args.query : undefined,
            typeof args.limit === 'number' ? args.limit : 10,
          );
          result = { count: items.length, memories: items };
          break;
        }
        case 'douyin_media_status': {
          result = { media: deps.mediaService.status() };
          break;
        }
        case 'douyin_listen': {
          result = await deps.mediaService.listenAndTranscribe(deps.getBrowser(), {
            seconds: args.seconds as number | undefined,
            signal,
          });
          break;
        }
        case 'douyin_chat_contacts': {
          const res = await deps.chatShareService.discoverContacts(signal);
          gate = res.gate;
          result = res;
          break;
        }
        case 'douyin_chat_status': {
          result = { chat: deps.chatShareService.state() };
          break;
        }
        case 'douyin_chat_start': {
          result = { chat: deps.chatShareService.start() };
          break;
        }
        case 'douyin_chat_stop': {
          result = { chat: deps.chatShareService.stop() };
          break;
        }
        case 'douyin_chat_read': {
          const res = await deps.chatShareService.readAuthorizedChat(
            String(args.recipientId),
            typeof args.limit === 'number' ? args.limit : 15,
            signal,
          );
          gate = res.gate;
          result = res;
          break;
        }
        case 'douyin_forward_video': {
          result = await deps.chatShareService.forwardVideo({
            recipientId: String(args.recipientId),
            url: typeof args.url === 'string' ? args.url : undefined,
            autonomous: false,
            signal,
          });
          break;
        }
        default:
          throw new Error(`未知工具：${spec.name}`);
      }

      const projected = await projectSafeFrames(deps.ctx, exec, gate, frames);
      return {
        tool: spec.name,
        result: JSON.parse(JSON.stringify(result)),
        ...projected,
      };
    },
  }));
}
