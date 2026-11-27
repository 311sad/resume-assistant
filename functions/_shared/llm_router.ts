/**
 * 分阶段模型路由：槽位配置解析 + stub/真调用切换 + 统一错误语义。
 *
 * 口径来源：系统架构设计文档.md 3.6（分阶段模型配置）、第五节（错误码）、第七节（重试只在 retryable 上发生）
 * - 默认走确定性 stub：零成本、离线可跑通全链路，且响应打 engine='stub' 标记，UI 必须如实展示，不能伪装成模型输出；
 * - real 模式走 OpenAI SDK / LiteLLM 兼容的 /chat/completions 与 /embeddings，只读服务端环境变量里的 Key；
 * - 客户端透传的 Key 仅用于本次请求，不落库、不打日志。
 *
 * 运行时无关：只用 fetch / AbortController / TextEncoder，Node 18+ 与 Deno 都可用。
 */

export type LlmStage =
  | 'default'
  | 'vision_ocr'
  | 'resume_analysis'
  | 'interviewer'
  | 'evaluator'
  | 'copilot'
  | 'tts'
  | 'asr'
  | 'embedding';

export const LLM_STAGES: LlmStage[] = [
  'default',
  'vision_ocr',
  'resume_analysis',
  'interviewer',
  'evaluator',
  'copilot',
  'tts',
  'asr',
  'embedding',
];

export type VoiceFormat = 'mp3' | 'wav' | 'pcm' | 'opus';
export type AsrLanguage = 'auto' | 'zh' | 'en';

export interface StageSlot {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  temperature?: number;
  enabledOverride?: boolean;
  params?: {
    maxTokens?: string | number;
    tokenParam?: 'max_completion_tokens' | 'max_tokens';
    topP?: number;
    stream?: boolean;
    visionDetail?: 'auto' | 'high' | 'low';
    embedDim?: string | number;
    embedNorm?: boolean;
    ttsVoice?: string;
    ttsSpeed?: number;
    ttsStyle?: string;
    ttsFormat?: VoiceFormat;
    asrLang?: AsrLanguage;
    asrTimestamps?: boolean;
  };
}

export type LlmConfigMap = Partial<Record<LlmStage, StageSlot>>;

export interface LlmEnvDefaults {
  /** 'stub' | 'real'，缺省 stub */
  mode: 'stub' | 'real';
  baseUrl: string;
  apiKey: string;
  /** 按槽位的环境变量覆盖，缺省回落到 LLM_MODEL_DEFAULT / baseUrl / apiKey */
  models: Partial<Record<LlmStage, string>>;
  requestTimeoutMs: number;
  /** 服务端默认环境变量 Key 的每分钟限流次数（用户自带 Key 不受限） */
  defaultKeyRpm?: number;
}

export interface ResolvedStage {
  stage: LlmStage;
  baseUrl: string;
  model: string;
  temperature: number;
  /** Key 来源，只回报来源不回报内容，供 /models/status 如实展示 */
  keySource: 'request' | 'env' | 'none';
  hasKey: boolean;
  overridden: boolean;
  visionDetail?: 'auto' | 'high' | 'low';
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'high' | 'low' } };

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallItem {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: ToolCallItem[];
}

export interface ChatRequest {
  stage: LlmStage;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** 要求模型返回严格 JSON 时置真：real 模式会带 response_format，stub 模式由生成器保证 */
  jsonMode?: boolean;
  /** OpenAI 兼容 Function Calling 工具声明 */
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none';
  timeoutMs?: number;
  /**
   * 交给确定性 stub 生成器的结构化输入。real 模式忽略此字段（内容只来自 messages），
   * 有它就不必反过来解析 prompt 文本，stub 与真调用能共用同一条 handler 代码路径。
   */
  meta?: unknown;
}

export interface ChatResponse {
  text: string;
  toolCalls?: ToolCallItem[];
  stage: LlmStage;
  model: string;
  engine: 'stub' | 'openai_compatible';
  /** stub 模式下 token 计数为 0，不能被当成真实用量上报 */
  usage: { promptTokens: number; completionTokens: number };
}

export interface EmbedRequest {
  stage?: LlmStage;
  inputs: string[];
  timeoutMs?: number;
}

export interface SpeakRequest {
  stage?: 'tts';
  /** 待朗读文本（已由调用方去除 Markdown 标记），建议 ≤ 600 字 */
  text: string;
  /** 覆盖模型配置中的音色；缺省用槽位参数 */
  voice?: string;
  /** 覆盖语速 0.5–2；缺省用槽位参数 */
  speed?: number;
  format?: VoiceFormat;
  /** 风格指令（OpenAI gpt-4o-mini-tts 等支持），仅 OpenAI 兼容路径下发 */
  style?: string;
  timeoutMs?: number;
}

export interface SpeakResponse {
  audio: Uint8Array;
  contentType: string;
  model: string;
  /** dashscope_native 时语速由客户端 playbackRate 生效 */
  engine: 'openai_compatible' | 'dashscope_native';
}

export interface TranscribeRequest {
  stage?: 'asr';
  audio: Uint8Array;
  filename: string;
  contentType: string;
  language?: AsrLanguage;
  timestamps?: boolean;
  timeoutMs?: number;
}

export interface TranscribeResponse {
  text: string;
  model: string;
  engine: 'openai_compatible' | 'dashscope_chat' | 'dashscope_native';
}

/** 百炼 TTS（qwen3-tts / qwen-audio-tts / cosyvoice）走 DashScope 原生合成接口（返回音频 URL），而非 OpenAI 兼容 /audio/speech */
export function isDashScopeNativeTts(baseUrl: string, model: string): boolean {
  if (!/qwen3?-tts|qwen-tts|qwen[\w.\-]*audio[\w.\-]*tts|cosyvoice/i.test(model)) return false;
  return isDashScopeHost(baseUrl);
}

/** qwen-audio-3.x-tts / cosyvoice v3+ 走 SpeechSynthesizer；qwen3-tts-flash 走 multimodal-generation */
export function usesDashScopeSpeechSynthesizer(model: string): boolean {
  return /qwen[\w.\-]*audio[\w.\-]*tts|cosyvoice/i.test(model);
}

export function dashScopeTtsEndpoint(baseUrl: string, model = ''): string {
  if (usesDashScopeSpeechSynthesizer(model)) {
    try {
      return `${new URL(baseUrl).origin}/api/v1/services/audio/tts/SpeechSynthesizer`;
    } catch {
      return `${trimSlash(baseUrl)}/api/v1/services/audio/tts/SpeechSynthesizer`;
    }
  }
  return dashScopeGenerationEndpoint(baseUrl);
}

const OPENAI_TTS_VOICES = new Set(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']);
const QWEN3_TTS_VOICES = new Set(['cherry', 'serena', 'ethan', 'dylan', 'jada', 'sunny']);

/** 各合成接口音色不通用：没填或填了别家预设时回落到该接口的默认音色，避免上游 400 */
export function normalizeDashScopeTtsVoice(model: string, voice: string): string {
  const v = (voice ?? '').trim();
  if (usesDashScopeSpeechSynthesizer(model)) {
    if (!v || OPENAI_TTS_VOICES.has(v.toLowerCase()) || QWEN3_TTS_VOICES.has(v.toLowerCase())) {
      return 'longanhuan_v3';
    }
    return v;
  }
  if (!v || OPENAI_TTS_VOICES.has(v.toLowerCase())) return 'Cherry';
  return v;
}

/** 原生 TTS 404 常见于模型名已下线/拼错（如 qwen-tts）或域名不匹配（业务空间模型要求私有域名） */
export function dashScopeTtsNotFoundMessage(model: string, endpoint: string, detail?: string): string {
  return `百炼语音合成返回 404（${endpoint}${detail ? `，上游：${detail}` : ''}）：请确认模型名可用——Qwen3-TTS 为 qwen3-tts-flash（共享域名即可）；qwen-audio-3.1-tts-flash / cosyvoice-v3-flash 等需使用业务空间域名（{WorkspaceId}.cn-beijing.maas.aliyuncs.com）；qwen-tts、cosyvoice-v1/v2 已下线，不能再用（当前填写：${model}）`;
}

export function dashScopeGenerationEndpoint(baseUrl: string): string {
  try {
    return `${new URL(baseUrl).origin}/api/v1/services/aigc/multimodal-generation/generation`;
  } catch {
    return `${trimSlash(baseUrl)}/api/v1/services/aigc/multimodal-generation/generation`;
  }
}

export function isDashScopeHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return /(^|\.)dashscope(-intl)?\.aliyuncs\.com$/.test(host) || /\.maas\.aliyuncs\.com$/.test(host);
  } catch {
    return false;
  }
}

/**
 * 百炼千问 ASR（qwen3-asr-flash 等）没有 /audio/transcriptions 路由，
 * 走兼容层 /chat/completions 的 input_audio 消息体；自托管 vLLM 的同名模型则仍用标准转写接口。
 */
export function isDashScopeQwenAsr(baseUrl: string, model: string): boolean {
  if (!/qwen.*asr/i.test(model)) return false;
  return isDashScopeHost(baseUrl);
}

/** qwen-audio-3.x-asr-flash（非实时）走 DashScope 原生 multimodal-generation HTTP 接口，不支持 OpenAI 兼容层 */
export function isDashScopeNativeAudioAsr(baseUrl: string, model: string): boolean {
  if (!/qwen[\w.\-]*audio[\w.\-]*asr/i.test(model)) return false;
  return isDashScopeHost(baseUrl);
}

/** 实时/流式语音模型只提供 WebSocket/WebRTC 推流，无法用于录音后一次性转写或整段文本合成 */
export function isRealtimeOnlyVoiceModel(model: string): boolean {
  return /realtime|streaming/i.test(model) || /audio[\w.\-]*live/i.test(model);
}

/** *-filetrans 是百炼异步长音频转写（提交任务后轮询结果文件），不适合同步语音输入 */
export function isAsyncFiletransAsr(model: string): boolean {
  return /filetrans/i.test(model);
}

export function asyncFiletransUnsupportedMessage(model: string): string {
  return `${model} 是异步长音频转写模型（先提交任务、再轮询下载结果），而本应用的语音输入需要同步返回文本；请改用 qwen-audio-3.1-asr-flash 或 qwen3-asr-flash`;
}

export function realtimeVoiceUnsupportedMessage(kind: 'tts' | 'asr', model: string): string {
  return kind === 'asr'
    ? `${model} 是实时/流式语音模型，只支持 WebSocket/WebRTC 推流，而本应用的语音输入是「录音结束后一次性转写」，无法直接使用；请改填非实时模型，如 qwen3-asr-flash 或 qwen-audio-3.1-asr-flash`
    : `${model} 是实时/流式语音模型，只支持 WebSocket 推流，而本应用的朗读是「整段文本一次性合成」，无法直接使用；请改填非实时模型，如 qwen3-tts-flash 或 qwen-audio-3.1-tts-flash`;
}

export function dashScopeBypassedAudioEndpoint(kind: 'tts' | 'asr', model: string): string {
  return kind === 'tts'
    ? `上游没有 /audio/speech 接口（${model} 不是 OpenAI 兼容 TTS）；百炼请改用 qwen3-tts-flash，或 qwen-audio-3.1-tts-flash / cosyvoice-v3-flash（需业务空间域名），也可改为支持该端点的自托管 TTS 服务`
    : `上游没有 /audio/transcriptions 接口（${model} 可能只支持厂商原生识别）；百炼请改用 qwen3-asr-flash / qwen-audio-3.1-asr-flash，或改为支持该端点的自托管 ASR 服务`;
}

function audioFormatFromContentType(contentType?: string, filename?: string): string {
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const byMime: Record<string, string> = {
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mp4': 'mp4',
    'audio/m4a': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/wav': 'wav',
    'audio/wave': 'wav',
    'audio/x-wav': 'wav',
    'audio/opus': 'opus',
    'audio/flac': 'flac',
    'audio/x-flac': 'flac',
    'audio/aac': 'aac',
    'audio/amr': 'amr',
  };
  if (byMime[ct]) return byMime[ct];
  const ext = (filename ?? '').split('.').pop()?.toLowerCase();
  if (ext && /^[a-z0-9]{2,5}$/.test(ext)) return ext;
  const subtype = ct.split('/')[1];
  if (subtype && /^[a-z0-9.+-]{2,10}$/.test(subtype)) return subtype.split('+')[0];
  return 'wav';
}

export const LOCAL_SENTENCE_TRANSFORMERS_URL = 'local://sentence-transformers';

export function isLocalSentenceTransformersUrl(baseUrl: string | undefined | null): boolean {
  return (baseUrl ?? '').trim().toLowerCase().startsWith('local://');
}

export function isLocalHttpUrl(baseUrl: string | undefined | null): boolean {
  const raw = (baseUrl ?? '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]' ||
      host.startsWith('192.168.') ||
      host.startsWith('10.')
    );
  } catch {
    return false;
  }
}

export function isLocalModelUrl(baseUrl: string | undefined | null): boolean {
  return isLocalSentenceTransformersUrl(baseUrl) || isLocalHttpUrl(baseUrl);
}

export interface LocalEmbedOptions {
  dim?: number;
  normalize?: boolean;
}

/** 本机直读向量权重引擎端口（由 server/src/local_embed.ts 提供，云端无状态环境可不注入） */
export interface LocalEmbedPort {
  test(model: string, opts?: LocalEmbedOptions): Promise<{ dim: number; device: string; latencyMs: number }>;
  embed(
    model: string,
    inputs: string[],
    opts?: LocalEmbedOptions,
  ): Promise<{ vectors: number[][]; dim: number; device: string }>;
}

export function parsePositiveInt(val: unknown): number | undefined {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val > 0 ? val : undefined;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

export function isUnsupportedDimensionError(detail: string): boolean {
  return /\bdimensions?\b|unknown.{0,24}param|unrecognized.{0,24}(?:param|field|argument)|unsupported.{0,24}(?:param|field|argument)|extra_forbidden|additional properties/i.test(
    detail,
  );
}

/** 云端 /embeddings 单次请求最大条数（兼容 DashScope/通义千问单批上限 10 条等主流厂商限制） */
const CLOUD_EMBED_MAX_BATCH = 10;

/**
 * DashScope 的通义千问 3 系默认开启思考模式，单次调用会先输出数千推理 token；
 * 平台单次请求上限约 60s，所有阶段统一显式关闭思考换取速度
 */
export function shouldDisableThinking(model: string, baseUrl: string): boolean {
  if (!/qwen3|qwen-(plus|flash|turbo)/i.test(model)) return false;
  try {
    return /(^|\.)dashscope\.aliyuncs\.com$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) sumSq += vec[i] * vec[i];
  if (sumSq <= 0) return vec;
  const norm = Math.sqrt(sumSq);
  if (Math.abs(norm - 1) < 1e-6) return vec;
  return vec.map((v) => v / norm);
}

export interface EmbedResponse {
  /** 与 inputs 一一对应；null 表示 Embedding 槽位未配置，检索层据此降级纯 BM25 */
  vectors: number[][] | null;
  dim: number | null;
  engine: 'stub' | 'openai_compatible' | 'local_python';
  model: string;
}

export type LlmErrorCode = 'LLM_TIMEOUT' | 'RATE_LIMITED' | 'LLM_CONFIG_INVALID' | 'LLM_UPSTREAM_ERROR' | 'VALIDATION_FAILED';

export class LlmError extends Error {
  readonly status: number;
  readonly code: LlmErrorCode;
  readonly retryable: boolean;

  constructor(code: LlmErrorCode, message: string, options?: { status?: number; retryable?: boolean }) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = options?.status ?? defaultStatus(code);
    this.retryable = options?.retryable ?? code === 'LLM_TIMEOUT';
  }
}

function defaultStatus(code: LlmErrorCode): number {
  if (code === 'LLM_TIMEOUT') return 504;
  if (code === 'RATE_LIMITED') return 429;
  if (code === 'LLM_CONFIG_INVALID') return 400;
  return 502;
}

/** stub 生成器：由各 handler 注入确定性业务逻辑（出题、批改等），保证离线可复现 */
export type StubChatGenerator = (req: ChatRequest, resolved: ResolvedStage) => string;
export type StubEmbedGenerator = (req: EmbedRequest, resolved: ResolvedStage) => { vectors: number[][]; dim: number };

export interface StubRegistry {
  chat: Map<LlmStage, StubChatGenerator>;
  embed: Map<LlmStage, StubEmbedGenerator>;
}

export type ChatStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; text: string; toolCalls?: ToolCallItem[]; engine: 'stub' | 'openai_compatible' };

export interface LlmRouter {
  mode: 'stub' | 'real';
  resolve(stage: LlmStage): ResolvedStage;
  /** 当前请求是否已具备可运行的向量模型（本地权重目录 / 本地 HTTP / 云端 API） */
  canEmbed(): boolean;
  chat(req: ChatRequest): Promise<ChatResponse>;
  /** 真 SSE 流式对话：使用模式直连上游 stream=true 实时吐字，展示模式按短片模拟 */
  chatStream(req: ChatRequest): AsyncIterable<string>;
  /** 支持 Tool Calling 的真 SSE 流式对话：实时吐出 delta.content 并增量拼装 delta.tool_calls */
  chatStreamWithTools?(req: ChatRequest): AsyncIterable<ChatStreamEvent>;
  embed(req: EmbedRequest): Promise<EmbedResponse>;
  /** 语音合成：OpenAI 兼容 /audio/speech，百炼 Qwen-TTS 走原生接口并回拉音频 */
  speak(req: SpeakRequest): Promise<SpeakResponse>;
  /** 语音识别：OpenAI 兼容 /audio/transcriptions multipart */
  transcribe(req: TranscribeRequest): Promise<TranscribeResponse>;
  /** 供 /models/status 回报每个槽位的生效配置与 Key 来源 */
  status(): ResolvedStage[];
}

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_KEY_RPM = 20;

export interface RateLimiter {
  /** 检查并记录一次调用；超限时抛出 429 RATE_LIMITED */
  consume(key: string): void;
}

/** 轻量滑动窗口限流器：仅用于保护服务端默认环境变量 Key，用户自带 Key 不受限 */
export function createRateLimiter(rpm = DEFAULT_KEY_RPM, windowMs = 60_000): RateLimiter {
  const limit = Number.isFinite(rpm) && rpm > 0 ? Math.floor(rpm) : DEFAULT_KEY_RPM;
  const buckets = new Map<string, number[]>();
  return {
    consume(key: string) {
      const now = Date.now();
      const cutoff = now - windowMs;
      const list = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
      if (list.length >= limit) {
        buckets.set(key, list);
        throw new LlmError(
          'RATE_LIMITED',
          `服务端默认 API 额度已触发保护限流（${limit} 次/分钟），请稍后再试或在「模型配置」中填入自定义 API Key`,
          { status: 429, retryable: true },
        );
      }
      list.push(now);
      buckets.set(key, list);
    },
  };
}

export function readEnvDefaults(read: (key: string) => string | undefined): LlmEnvDefaults {
  const mode = read('LLM_MODE') === 'real' ? 'real' : 'stub';
  const models: Partial<Record<LlmStage, string>> = {};
  for (const stage of LLM_STAGES) {
    const upper = stage.toUpperCase();
    const value = read(`LLM_MODEL_${upper}`);
    if (value) models[stage] = value;
  }
  const timeout = Number(read('LLM_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS);
  const rpm = Number(read('DEFAULT_KEY_RPM') ?? DEFAULT_KEY_RPM);
  return {
    mode,
    baseUrl: read('LLM_BASE_URL') ?? '',
    apiKey: read('LLM_API_KEY') ?? '',
    models,
    requestTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    defaultKeyRpm: Number.isFinite(rpm) && rpm > 0 ? Math.floor(rpm) : DEFAULT_KEY_RPM,
  };
}

export interface LlmRouterOptions {
  rateLimitKey?: string;
  defaultKeyLimiter?: RateLimiter;
  localEmbed?: LocalEmbedPort;
}

export function createLlmRouter(
  env: LlmEnvDefaults,
  clientConfig: LlmConfigMap = {},
  stubs: StubRegistry = { chat: new Map(), embed: new Map() },
  options: LlmRouterOptions = {},
): LlmRouter {
  const guardDefaultKeyRate = (resolved: ResolvedStage) => {
    if (resolved.keySource === 'env' && !isLocalModelUrl(resolved.baseUrl) && options.defaultKeyLimiter) {
      options.defaultKeyLimiter.consume(options.rateLimitKey || 'default');
    }
  };
  const resolve = (stage: LlmStage): ResolvedStage => {
    const slot = clientConfig[stage];
    const global = clientConfig.default ?? {};
    const useOverride = stage === 'default' || slot?.enabledOverride === true;
    // 未开启独立覆盖的槽位整体跟随 default，符合前端「独立覆盖全局默认模型」开关语义
    const baseUrl = (useOverride ? slot?.baseUrl?.trim() : '') || global.baseUrl?.trim() || env.baseUrl;
    const model =
      (useOverride ? slot?.model?.trim() : '') ||
      global.model?.trim() ||
      env.models[stage] ||
      env.models.default ||
      '';
    const rawKey = (useOverride ? slot?.apiKey?.trim() : '') || global.apiKey?.trim() || '';
    const envKey = env.apiKey;
    const effectiveSlot = useOverride ? slot : global;
    const temperature = Number.isFinite(effectiveSlot?.temperature)
      ? (effectiveSlot?.temperature as number)
      : Number.isFinite(slot?.temperature)
        ? (slot?.temperature as number)
        : 0.2;
    const rawDetail = effectiveSlot?.params?.visionDetail;
    const visionDetail = rawDetail === 'auto' || rawDetail === 'high' || rawDetail === 'low' ? rawDetail : undefined;
    return {
      stage,
      baseUrl,
      model,
      temperature,
      keySource: rawKey ? 'request' : envKey ? 'env' : 'none',
      hasKey: Boolean(rawKey || envKey || isLocalModelUrl(baseUrl)),
      overridden: Boolean(slot?.enabledOverride),
      ...(visionDetail ? { visionDetail } : {}),
    };
  };

  /** 读取当前生效槽位的高级参数（未独立覆盖时跟随全局默认） */
  const stageParams = (stage: LlmStage): NonNullable<StageSlot['params']> => {
    const slot = clientConfig[stage];
    const useSlot = stage === 'default' || slot?.enabledOverride === true;
    return (useSlot ? slot?.params : undefined) ?? clientConfig.default?.params ?? {};
  };

  const post = async (url: string, apiKey: string, body: unknown, timeoutMs: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.status === 429) throw new LlmError('RATE_LIMITED', '上游模型限流', { status: 429, retryable: true });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        throw new LlmError('LLM_UPSTREAM_ERROR', `上游模型返回 ${res.status}：${detail}`, {
          status: 502,
          retryable: res.status >= 500,
        });
      }
      return await res.json();
    } catch (err) {
      if (err instanceof LlmError) throw err;
      const aborted = (err as Error)?.name === 'AbortError';
      if (aborted) throw new LlmError('LLM_TIMEOUT', `模型调用超过 ${timeoutMs}ms 未返回`, { status: 504 });
      throw new LlmError('LLM_UPSTREAM_ERROR', `模型调用失败：${(err as Error)?.message ?? String(err)}`, {
        status: 502,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const canRunStageReal = (stage: LlmStage): boolean => {
    const resolved = resolve(stage);
    if (!resolved.baseUrl || !resolved.model) return false;
    if (isLocalSentenceTransformersUrl(resolved.baseUrl)) {
      return stage === 'embedding' && Boolean(options.localEmbed);
    }
    if (isLocalHttpUrl(resolved.baseUrl)) return true;
    return resolved.keySource === 'request' || (env.mode === 'real' && resolved.keySource === 'env');
  };

  return {
    mode: env.mode,
    resolve,
    canEmbed: () => canRunStageReal('embedding'),
    status: () => LLM_STAGES.map(resolve),
    async chat(req) {
      const resolved = resolve(req.stage);
      const timeoutMs = req.timeoutMs ?? env.requestTimeoutMs;
      const isLocalHttp = isLocalHttpUrl(resolved.baseUrl);
      const hasClientReady =
        Boolean(resolved.baseUrl && resolved.model) && (resolved.keySource === 'request' || isLocalHttp);

      if (env.mode === 'stub' && !hasClientReady) {
        const gen = stubs.chat.get(req.stage) ?? stubs.chat.get('default');
        if (!gen) {
          throw new LlmError('LLM_CONFIG_INVALID', `槽位 ${req.stage} 未注册确定性 stub 生成器`, { status: 500 });
        }
        return {
          text: gen(req, resolved),
          stage: req.stage,
          model: `stub:${req.stage}`,
          engine: 'stub',
          usage: { promptTokens: 0, completionTokens: 0 },
        };
      }

      const key = clientKeyFor(req.stage, clientConfig, env, resolved);
      if (!resolved.baseUrl || !resolved.model || (!key && !isLocalHttp)) {
        throw new LlmError(
          'LLM_CONFIG_INVALID',
          `槽位 ${req.stage} 缺少 baseUrl / model / API Key，无法发起真实模型调用`,
          { status: 400 },
        );
      }
      guardDefaultKeyRate(resolved);
      const slot = req.stage === 'default' || clientConfig[req.stage]?.enabledOverride
        ? clientConfig[req.stage]
        : clientConfig.default;
      const tokenParam = slot?.params?.tokenParam === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
      const configuredMaxTokens = Number(slot?.params?.maxTokens ?? 0);
      const maxTokens = req.maxTokens ?? (Number.isFinite(configuredMaxTokens) && configuredMaxTokens > 0 ? configuredMaxTokens : undefined);
      const configuredTopP = Number(slot?.params?.topP);
      const payload: Record<string, unknown> = {
        model: resolved.model,
        messages: req.messages,
        temperature: req.temperature ?? resolved.temperature,
      };
      if (Number.isFinite(configuredTopP) && configuredTopP >= 0 && configuredTopP < 1) {
        payload.top_p = configuredTopP;
      }
      if (maxTokens) payload[tokenParam] = maxTokens;
      if (req.jsonMode) payload.response_format = { type: 'json_object' };
      if (req.tools && req.tools.length > 0) {
        payload.tools = req.tools;
        if (req.toolChoice) payload.tool_choice = req.toolChoice;
      }
      const disableThinking = shouldDisableThinking(resolved.model, resolved.baseUrl);
      if (disableThinking) payload.enable_thinking = false;
      const url = `${trimSlash(resolved.baseUrl)}/chat/completions`;
      let json: {
        choices?: { message?: { content?: string | null; tool_calls?: ToolCallItem[] } }[];
        model?: string;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      try {
        json = (await post(url, key, payload, timeoutMs)) as typeof json;
      } catch (err) {
        // 少数兼容层不认 enable_thinking，去掉后重试一次，不让时延优化拖垮诊断
        const retryable =
          disableThinking &&
          err instanceof LlmError &&
          err.code === 'LLM_UPSTREAM_ERROR' &&
          /\b400\b/.test(err.message) &&
          /enable_thinking/i.test(err.message);
        if (!retryable) throw err;
        delete payload.enable_thinking;
        json = (await post(url, key, payload, timeoutMs)) as typeof json;
      }
      const msg = json.choices?.[0]?.message;
      const text = typeof msg?.content === 'string' ? msg.content : '';
      const toolCalls = Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0 ? msg.tool_calls : undefined;
      if (!text && !toolCalls) {
        throw new LlmError('LLM_UPSTREAM_ERROR', '上游模型返回空内容', { status: 502, retryable: true });
      }
      return {
        text,
        ...(toolCalls ? { toolCalls } : {}),
        stage: req.stage,
        model: json.model ?? resolved.model,
        engine: 'openai_compatible',
        usage: {
          promptTokens: json.usage?.prompt_tokens ?? 0,
          completionTokens: json.usage?.completion_tokens ?? 0,
        },
      };
    },
    async *chatStream(req) {
      const resolved = resolve(req.stage);
      const timeoutMs = req.timeoutMs ?? env.requestTimeoutMs;
      const isLocalHttp = isLocalHttpUrl(resolved.baseUrl);
      const hasClientReady =
        Boolean(resolved.baseUrl && resolved.model) && (resolved.keySource === 'request' || isLocalHttp);

      if (env.mode === 'stub' && !hasClientReady) {
        const gen = stubs.chat.get(req.stage) ?? stubs.chat.get('default');
        if (!gen) {
          throw new LlmError('LLM_CONFIG_INVALID', `槽位 ${req.stage} 未注册确定性 stub 生成器`, { status: 500 });
        }
        const text = gen(req, resolved);
        for (let i = 0; i < text.length; i += 18) {
          yield text.slice(i, i + 18);
        }
        return;
      }

      const key = clientKeyFor(req.stage, clientConfig, env, resolved);
      if (!resolved.baseUrl || !resolved.model || (!key && !isLocalHttp)) {
        throw new LlmError(
          'LLM_CONFIG_INVALID',
          `槽位 ${req.stage} 缺少 baseUrl / model / API Key，无法发起流式模型调用`,
          { status: 400 },
        );
      }
      guardDefaultKeyRate(resolved);

      const slot =
        req.stage === 'default' || clientConfig[req.stage]?.enabledOverride
          ? clientConfig[req.stage]
          : clientConfig.default;
      const tokenParam = slot?.params?.tokenParam === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
      const configuredMaxTokens = Number(slot?.params?.maxTokens ?? 0);
      const maxTokens =
        req.maxTokens ?? (Number.isFinite(configuredMaxTokens) && configuredMaxTokens > 0 ? configuredMaxTokens : undefined);
      const configuredTopP = Number(slot?.params?.topP);
      const streamEnabled = slot?.params?.stream !== false;
      const payload: Record<string, unknown> = {
        model: resolved.model,
        messages: req.messages,
        temperature: req.temperature ?? resolved.temperature,
        stream: streamEnabled,
      };
      if (Number.isFinite(configuredTopP) && configuredTopP >= 0 && configuredTopP < 1) {
        payload.top_p = configuredTopP;
      }
      if (maxTokens) payload[tokenParam] = maxTokens;
      const disableThinking = shouldDisableThinking(resolved.model, resolved.baseUrl);
      if (disableThinking) payload.enable_thinking = false;

      if (!streamEnabled) {
        const url = `${trimSlash(resolved.baseUrl)}/chat/completions`;
        let json: { choices?: { message?: { content?: string | null } }[] };
        try {
          json = (await post(url, key, payload, Math.max(timeoutMs, 45_000))) as typeof json;
        } catch (err) {
          const retryable =
            disableThinking &&
            err instanceof LlmError &&
            err.code === 'LLM_UPSTREAM_ERROR' &&
            /\b400\b/.test(err.message) &&
            /enable_thinking/i.test(err.message);
          if (!retryable) throw err;
          delete payload.enable_thinking;
          json = (await post(url, key, payload, Math.max(timeoutMs, 45_000))) as typeof json;
        }
        const text = typeof json.choices?.[0]?.message?.content === 'string' ? json.choices[0].message.content : '';
        if (!text) {
          throw new LlmError('LLM_UPSTREAM_ERROR', '上游模型返回空内容', { status: 502, retryable: true });
        }
        yield text;
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 45_000));
      try {
        const reqHeaders: Record<string, string> = { 'content-type': 'application/json' };
        if (key) reqHeaders.authorization = `Bearer ${key}`;
        const url = `${trimSlash(resolved.baseUrl)}/chat/completions`;
        let res = await fetch(url, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (res.status === 400 && disableThinking) {
          const errText = await res.text().catch(() => '');
          if (/enable_thinking/i.test(errText)) {
            delete payload.enable_thinking;
            res = await fetch(url, {
              method: 'POST',
              headers: reqHeaders,
              body: JSON.stringify(payload),
              signal: controller.signal,
            });
          } else {
            throw new LlmError('LLM_UPSTREAM_ERROR', `上游模型返回 400：${errText.slice(0, 300)}`, {
              status: 502,
            });
          }
        }
        if (res.status === 429) throw new LlmError('RATE_LIMITED', '上游模型限流', { status: 429, retryable: true });
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          throw new LlmError('LLM_UPSTREAM_ERROR', `上游模型返回 ${res.status}：${detail}`, {
            status: 502,
            retryable: res.status >= 500,
          });
        }
        const ct = (res.headers.get('content-type') ?? '').toLowerCase();
        if (!res.body || !ct.includes('text/event-stream')) {
          const json = (await res.json().catch(() => ({}))) as {
            choices?: { message?: { content?: string } }[];
          };
          const full = json.choices?.[0]?.message?.content ?? '';
          if (full) yield full;
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data) as {
                choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
              };
              const delta = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content ?? '';
              if (delta) yield delta;
            } catch {
              // 忽略非 JSON 心跳帧
            }
          }
        }
      } catch (err) {
        if (err instanceof LlmError) throw err;
        if ((err as Error)?.name === 'AbortError') {
          throw new LlmError('LLM_TIMEOUT', `流式模型调用超时`, { status: 504 });
        }
        throw new LlmError('LLM_UPSTREAM_ERROR', `流式模型调用失败：${(err as Error)?.message ?? String(err)}`, {
          status: 502,
          retryable: true,
        });
      } finally {
        clearTimeout(timer);
      }
    },
    async *chatStreamWithTools(req) {
      const resolved = resolve(req.stage);
      const timeoutMs = req.timeoutMs ?? env.requestTimeoutMs;
      const isLocalHttp = isLocalHttpUrl(resolved.baseUrl);
      const hasClientReady =
        Boolean(resolved.baseUrl && resolved.model) && (resolved.keySource === 'request' || isLocalHttp);

      if (env.mode === 'stub' && !hasClientReady) {
        const gen = stubs.chat.get(req.stage) ?? stubs.chat.get('default');
        if (!gen) {
          throw new LlmError('LLM_CONFIG_INVALID', `槽位 ${req.stage} 未注册确定性 stub 生成器`, { status: 500 });
        }
        const text = gen(req, resolved);
        for (let i = 0; i < text.length; i += 18) {
          yield { type: 'delta', text: text.slice(i, i + 18) };
        }
        yield { type: 'done', text, engine: 'stub' };
        return;
      }

      const key = clientKeyFor(req.stage, clientConfig, env, resolved);
      if (!resolved.baseUrl || !resolved.model || (!key && !isLocalHttp)) {
        throw new LlmError(
          'LLM_CONFIG_INVALID',
          `槽位 ${req.stage} 缺少 baseUrl / model / API Key，无法发起流式模型调用`,
          { status: 400 },
        );
      }
      guardDefaultKeyRate(resolved);

      const slot =
        req.stage === 'default' || clientConfig[req.stage]?.enabledOverride
          ? clientConfig[req.stage]
          : clientConfig.default;
      const tokenParam = slot?.params?.tokenParam === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
      const configuredMaxTokens = Number(slot?.params?.maxTokens ?? 0);
      const maxTokens =
        req.maxTokens ?? (Number.isFinite(configuredMaxTokens) && configuredMaxTokens > 0 ? configuredMaxTokens : undefined);
      const configuredTopP = Number(slot?.params?.topP);
      const streamEnabled = slot?.params?.stream !== false;

      const payload: Record<string, unknown> = {
        model: resolved.model,
        messages: req.messages,
        temperature: req.temperature ?? resolved.temperature,
        stream: streamEnabled,
      };
      if (Number.isFinite(configuredTopP) && configuredTopP >= 0 && configuredTopP < 1) {
        payload.top_p = configuredTopP;
      }
      if (maxTokens) payload[tokenParam] = maxTokens;
      if (req.tools && req.tools.length > 0) {
        payload.tools = req.tools;
        if (req.toolChoice) payload.tool_choice = req.toolChoice;
      }
      const disableThinking = shouldDisableThinking(resolved.model, resolved.baseUrl);
      if (disableThinking) payload.enable_thinking = false;

      const url = `${trimSlash(resolved.baseUrl)}/chat/completions`;
      if (!streamEnabled) {
        let json: {
          choices?: { message?: { content?: string | null; tool_calls?: ToolCallItem[] } }[];
        };
        try {
          json = (await post(url, key, payload, Math.max(timeoutMs, 45_000))) as typeof json;
        } catch (err) {
          const retryable =
            disableThinking &&
            err instanceof LlmError &&
            err.code === 'LLM_UPSTREAM_ERROR' &&
            /\b400\b/.test(err.message) &&
            /enable_thinking/i.test(err.message);
          if (!retryable) throw err;
          delete payload.enable_thinking;
          json = (await post(url, key, payload, Math.max(timeoutMs, 45_000))) as typeof json;
        }
        const msg = json.choices?.[0]?.message;
        const text = typeof msg?.content === 'string' ? msg.content : '';
        const toolCalls = Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0 ? msg.tool_calls : undefined;
        if (text) yield { type: 'delta', text };
        yield { type: 'done', text, ...(toolCalls ? { toolCalls } : {}), engine: 'openai_compatible' };
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 45_000));
      try {
        const reqHeaders: Record<string, string> = { 'content-type': 'application/json' };
        if (key) reqHeaders.authorization = `Bearer ${key}`;
        let res = await fetch(url, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (res.status === 400 && disableThinking) {
          const errText = await res.text().catch(() => '');
          if (/enable_thinking/i.test(errText)) {
            delete payload.enable_thinking;
            res = await fetch(url, {
              method: 'POST',
              headers: reqHeaders,
              body: JSON.stringify(payload),
              signal: controller.signal,
            });
          } else {
            throw new LlmError('LLM_UPSTREAM_ERROR', `上游模型返回 400：${errText.slice(0, 300)}`, {
              status: 502,
            });
          }
        }
        if (res.status === 429) throw new LlmError('RATE_LIMITED', '上游模型限流', { status: 429, retryable: true });
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          throw new LlmError('LLM_UPSTREAM_ERROR', `上游模型返回 ${res.status}：${detail}`, {
            status: 502,
            retryable: res.status >= 500,
          });
        }

        const ct = (res.headers.get('content-type') ?? '').toLowerCase();
        if (!res.body || !ct.includes('text/event-stream')) {
          const json = (await res.json().catch(() => ({}))) as {
            choices?: { message?: { content?: string | null; tool_calls?: ToolCallItem[] } }[];
          };
          const msg = json.choices?.[0]?.message;
          const text = typeof msg?.content === 'string' ? msg.content : '';
          const toolCalls = Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0 ? msg.tool_calls : undefined;
          if (text) yield { type: 'delta', text };
          yield { type: 'done', text, ...(toolCalls ? { toolCalls } : {}), engine: 'openai_compatible' };
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';
        const toolCallAcc = new Map<number, { id: string; name: string; arguments: string }>();

        const processLine = (rawLine: string): string => {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) return '';
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') return '';
          try {
            const parsed = JSON.parse(data) as {
              choices?: Array<{
                delta?: {
                  content?: string | null;
                  tool_calls?: Array<{
                    index?: number;
                    id?: string;
                    function?: { name?: string; arguments?: string };
                  }>;
                };
                message?: {
                  content?: string | null;
                  tool_calls?: Array<{
                    id?: string;
                    function?: { name?: string; arguments?: string };
                  }>;
                };
              }>;
            };
            const choice = parsed.choices?.[0];
            if (!choice) return '';
            const deltaCalls = choice.delta?.tool_calls;
            if (Array.isArray(deltaCalls)) {
              for (let i = 0; i < deltaCalls.length; i += 1) {
                const tc = deltaCalls[i];
                const idx = typeof tc.index === 'number' && Number.isFinite(tc.index) ? tc.index : i;
                const entry = toolCallAcc.get(idx) ?? { id: '', name: '', arguments: '' };
                if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
                if (typeof tc.function?.name === 'string' && tc.function.name) entry.name += tc.function.name;
                if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
                  entry.arguments += tc.function.arguments;
                }
                toolCallAcc.set(idx, entry);
              }
            } else if (Array.isArray(choice.message?.tool_calls)) {
              for (let i = 0; i < choice.message.tool_calls.length; i += 1) {
                const tc = choice.message.tool_calls[i];
                toolCallAcc.set(i, {
                  id: tc.id || `call_${i}`,
                  name: tc.function?.name ?? '',
                  arguments: tc.function?.arguments ?? '{}',
                });
              }
            }
            const textChunk =
              typeof choice.delta?.content === 'string'
                ? choice.delta.content
                : typeof choice.message?.content === 'string'
                  ? choice.message.content
                  : '';
            return textChunk;
          } catch {
            // 忽略非 JSON 心跳帧
            return '';
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.trim()) {
              for (const tail of buffer.split(/\r?\n/)) {
                const chunk = processLine(tail);
                if (chunk) {
                  fullText += chunk;
                  yield { type: 'delta', text: chunk };
                }
              }
            }
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const chunk = processLine(rawLine);
            if (chunk) {
              fullText += chunk;
              yield { type: 'delta', text: chunk };
            }
          }
        }

        const toolCalls: ToolCallItem[] = [...toolCallAcc.entries()]
          .sort((a, b) => a[0] - b[0])
          .filter(([, item]) => item.name.trim().length > 0)
          .map(([idx, item]) => ({
            id: item.id || `call_${idx}`,
            type: 'function' as const,
            function: {
              name: item.name.trim(),
              arguments: item.arguments.trim() || '{}',
            },
          }));

        yield {
          type: 'done',
          text: fullText,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          engine: 'openai_compatible',
        };
      } catch (err) {
        if (err instanceof LlmError) throw err;
        if ((err as Error)?.name === 'AbortError') {
          throw new LlmError('LLM_TIMEOUT', '流式模型调用超时', { status: 504 });
        }
        throw new LlmError('LLM_UPSTREAM_ERROR', `流式模型调用失败：${(err as Error)?.message ?? String(err)}`, {
          status: 502,
          retryable: true,
        });
      } finally {
        clearTimeout(timer);
      }
    },
    async embed(req) {
      const stage: LlmStage = 'embedding';
      const resolved = resolve(stage);
      const timeoutMs = req.timeoutMs ?? env.requestTimeoutMs;
      const slot = clientConfig.embedding?.enabledOverride ? clientConfig.embedding : clientConfig.default;
      const embedDim = parsePositiveInt(slot?.params?.embedDim);
      const embedNorm = slot?.params?.embedNorm !== false;

      // 优先：本机直读权重目录（Python sentence-transformers）
      if (isLocalSentenceTransformersUrl(resolved.baseUrl) && resolved.model) {
        if (!options.localEmbed) {
          throw new LlmError(
            'LLM_CONFIG_INVALID',
            '当前运行环境未启用本机 Python 向量推理引擎（仅本地 server/ 支持 local://sentence-transformers）',
            { status: 400 },
          );
        }
        try {
          const out = await options.localEmbed.embed(resolved.model, req.inputs, {
            ...(embedDim ? { dim: embedDim } : {}),
            normalize: embedNorm,
          });
          return {
            vectors: out.vectors,
            dim: out.dim,
            engine: 'local_python',
            model: resolved.model,
          };
        } catch (err) {
          throw new LlmError(
            'LLM_UPSTREAM_ERROR',
            `本机向量模型推理失败：${err instanceof Error ? err.message : String(err)}`,
            { status: 502, retryable: false },
          );
        }
      }

      const isLocalHttp = isLocalHttpUrl(resolved.baseUrl);
      const hasClientReady =
        Boolean(resolved.baseUrl && resolved.model) && (resolved.keySource === 'request' || isLocalHttp);

      if (env.mode === 'stub' && !hasClientReady) {
        const gen = stubs.embed.get(stage);
        if (!gen) {
          // 未注册向量 stub 时按「Embedding 未配置」处理，检索层据此降级为纯 BM25
          return { vectors: null, dim: null, engine: 'stub', model: 'stub:embedding' };
        }
        const { vectors, dim } = gen(req, resolved);
        return { vectors, dim, engine: 'stub', model: `stub:embedding` };
      }

      const key = clientKeyFor(stage, clientConfig, env, resolved);
      if (!resolved.baseUrl || !resolved.model || (!key && !isLocalHttp)) {
        return { vectors: null, dim: null, engine: 'openai_compatible', model: resolved.model || '' };
      }
      guardDefaultKeyRate(resolved);
      const endpoint = `${trimSlash(resolved.baseUrl)}/embeddings`;
      const allRawVectors: number[][] = [];
      let useDimensions = Boolean(embedDim);
      let reportedModel = resolved.model;

      for (let offset = 0; offset < req.inputs.length; offset += CLOUD_EMBED_MAX_BATCH) {
        const chunk = req.inputs.slice(offset, offset + CLOUD_EMBED_MAX_BATCH);
        const baseBody: Record<string, unknown> = {
          model: resolved.model,
          input: chunk,
        };
        let json: { data?: { embedding: number[] }[]; model?: string };
        if (useDimensions && embedDim) {
          try {
            json = (await post(endpoint, key, { ...baseBody, dimensions: embedDim }, timeoutMs)) as {
              data?: { embedding: number[] }[];
              model?: string;
            };
          } catch (err) {
            if (err instanceof LlmError && /返回 400/.test(err.message) && isUnsupportedDimensionError(err.message)) {
              useDimensions = false;
              json = (await post(endpoint, key, baseBody, timeoutMs)) as {
                data?: { embedding: number[] }[];
                model?: string;
              };
            } else {
              throw err;
            }
          }
        } else {
          json = (await post(endpoint, key, baseBody, timeoutMs)) as {
            data?: { embedding: number[] }[];
            model?: string;
          };
        }
        if (json.model) reportedModel = json.model;
        const chunkVectors = (json.data ?? []).map((d) => d.embedding);
        if (chunkVectors.length !== chunk.length || chunkVectors.some((v) => !Array.isArray(v) || v.length === 0)) {
          throw new LlmError('LLM_UPSTREAM_ERROR', 'Embedding 返回条数或维度不合法', { status: 502, retryable: true });
        }
        allRawVectors.push(...chunkVectors);
      }

      const vectors = embedNorm ? allRawVectors.map(l2Normalize) : allRawVectors;
      return {
        vectors,
        dim: vectors[0]?.length ?? null,
        engine: 'openai_compatible',
        model: reportedModel,
      };
    },
    async speak(req) {
      const stage: LlmStage = 'tts';
      const resolved = resolve(stage);
      if (!canRunStageReal(stage)) {
        throw new LlmError(
          'LLM_CONFIG_INVALID',
          '未就绪的语音合成模型：请在「模型配置 → 业务阶段」为「语音合成」绑定 TTS 模型与密钥',
          { status: 400 },
        );
      }
      guardDefaultKeyRate(resolved);
      const params = stageParams(stage);
      const text = req.text.trim();
      if (!text) throw new LlmError('VALIDATION_FAILED', '语音合成文本为空', { status: 400 });
      const voice = (req.voice ?? params.ttsVoice ?? '').trim() || 'alloy';
      const speedRaw = req.speed ?? params.ttsSpeed;
      const speed = Number.isFinite(Number(speedRaw)) ? Math.min(2, Math.max(0.5, Number(speedRaw))) : 1;
      const format: VoiceFormat = req.format ?? params.ttsFormat ?? 'mp3';
      const style = (req.style ?? params.ttsStyle ?? '').trim();
      const key = clientKeyFor(stage, clientConfig, env, resolved);
      const timeoutMs = Math.min(req.timeoutMs ?? env.requestTimeoutMs, 55_000);
      if (isRealtimeOnlyVoiceModel(resolved.model)) {
        throw new LlmError('VALIDATION_FAILED', realtimeVoiceUnsupportedMessage('tts', resolved.model), {
          status: 400,
        });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        if (isDashScopeNativeTts(resolved.baseUrl, resolved.model)) {
          const ttsEndpoint = dashScopeTtsEndpoint(resolved.baseUrl, resolved.model);
          const nativeVoice = normalizeDashScopeTtsVoice(resolved.model, voice);
          const nativeInput = usesDashScopeSpeechSynthesizer(resolved.model)
            ? { text, voice: nativeVoice, format, sample_rate: 24000 }
            : { text, voice: nativeVoice };
          if (!usesDashScopeSpeechSynthesizer(resolved.model) && text.length > 600) {
            throw new LlmError(
              'VALIDATION_FAILED',
              `qwen3-tts-flash 单次合成上限 600 字（当前 ${text.length} 字），请缩短文本或分段朗读；需要更长文本可改用 qwen-audio-3.1-tts-flash`,
              { status: 400 },
            );
          }
          const res = await fetch(ttsEndpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(key ? { authorization: `Bearer ${key}` } : {}),
            },
            body: JSON.stringify({ model: resolved.model, input: nativeInput }),
            signal: controller.signal,
          });
          if (res.status === 429) {
            throw new LlmError('RATE_LIMITED', '语音合成上游限流', { status: 429, retryable: true });
          }
          if (!res.ok) {
            const detail = (await res.text().catch(() => '')).slice(0, 300);
            if (res.status === 404) {
              throw new LlmError(
                'VALIDATION_FAILED',
                dashScopeTtsNotFoundMessage(resolved.model, ttsEndpoint, detail),
                { status: 400 },
              );
            }
            throw new LlmError('LLM_UPSTREAM_ERROR', `百炼语音合成返回 ${res.status}：${detail}`, {
              status: 502,
              retryable: res.status >= 500,
            });
          }
          const json = (await res.json().catch(() => null)) as {
            output?: { audio?: { url?: string } };
            message?: string;
          } | null;
          const audioUrl = json?.output?.audio?.url;
          if (!audioUrl) {
            const detail = JSON.stringify(json ?? {}).slice(0, 200);
            throw new LlmError('LLM_UPSTREAM_ERROR', `百炼语音合成未返回音频地址：${detail}`, { status: 502 });
          }
          const audioRes = await fetch(audioUrl, { signal: controller.signal });
          if (!audioRes.ok) {
            throw new LlmError('LLM_UPSTREAM_ERROR', `合成音频下载失败（HTTP ${audioRes.status}）`, {
              status: 502,
              retryable: true,
            });
          }
          const audio = new Uint8Array(await audioRes.arrayBuffer());
          if (audio.length === 0) {
            throw new LlmError('LLM_UPSTREAM_ERROR', '语音合成返回空音频', { status: 502, retryable: true });
          }
          return {
            audio,
            contentType: inferAudioContentType(audioRes.headers.get('content-type'), format),
            model: resolved.model,
            engine: 'dashscope_native',
          };
        }

        const endpoint = `${trimSlash(resolved.baseUrl)}/audio/speech`;
        const payload: Record<string, unknown> = {
          model: resolved.model,
          input: text,
          voice,
          speed,
          response_format: format,
        };
        if (style) payload.instructions = style;
        const send = () =>
          fetch(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(key ? { authorization: `Bearer ${key}` } : {}),
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
        let res = await send();
        if (res.status === 400 && style) {
          const detail = await res.text().catch(() => '');
          if (/instruction/i.test(detail)) {
            delete payload.instructions;
            res = await send();
          } else {
            throw new LlmError('LLM_UPSTREAM_ERROR', `语音合成返回 400：${detail.slice(0, 300)}`, { status: 502 });
          }
        }
        if (res.status === 429) {
          throw new LlmError('RATE_LIMITED', '语音合成上游限流', { status: 429, retryable: true });
        }
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          if (res.status === 404) {
            throw new LlmError(
              'VALIDATION_FAILED',
              `语音合成接口返回 404：${dashScopeBypassedAudioEndpoint('tts', resolved.model)}（${endpoint}）`,
              { status: 400 },
            );
          }
          throw new LlmError('LLM_UPSTREAM_ERROR', `语音合成返回 ${res.status}：${detail}`, {
            status: 502,
            retryable: res.status >= 500,
          });
        }
        const audio = new Uint8Array(await res.arrayBuffer());
        if (audio.length === 0) {
          throw new LlmError('LLM_UPSTREAM_ERROR', '语音合成返回空音频', { status: 502, retryable: true });
        }
        return {
          audio,
          contentType: inferAudioContentType(res.headers.get('content-type'), format),
          model: resolved.model,
          engine: 'openai_compatible',
        };
      } catch (err) {
        if (err instanceof LlmError) throw err;
        if ((err as Error)?.name === 'AbortError') {
          throw new LlmError('LLM_TIMEOUT', `语音合成超过 ${timeoutMs}ms 未返回`, { status: 504 });
        }
        throw new LlmError('LLM_UPSTREAM_ERROR', `语音合成失败：${(err as Error)?.message ?? String(err)}`, {
          status: 502,
          retryable: true,
        });
      } finally {
        clearTimeout(timer);
      }
    },
    async transcribe(req) {
      const stage: LlmStage = 'asr';
      const resolved = resolve(stage);
      if (!canRunStageReal(stage)) {
        throw new LlmError(
          'LLM_CONFIG_INVALID',
          '未就绪的语音识别模型：请在「模型配置 → 业务阶段」为「语音识别」绑定 OpenAI 兼容 ASR 模型与密钥',
          { status: 400 },
        );
      }
      guardDefaultKeyRate(resolved);
      const params = stageParams(stage);
      if (req.audio.length === 0) throw new LlmError('VALIDATION_FAILED', '音频为空，无法识别', { status: 400 });
      const language: AsrLanguage = req.language ?? params.asrLang ?? 'auto';
      const timestamps = req.timestamps ?? params.asrTimestamps === true;
      const key = clientKeyFor(stage, clientConfig, env, resolved);
      const timeoutMs = Math.min(req.timeoutMs ?? env.requestTimeoutMs, 55_000);
      if (isRealtimeOnlyVoiceModel(resolved.model) || isAsyncFiletransAsr(resolved.model)) {
        const message = isRealtimeOnlyVoiceModel(resolved.model)
          ? realtimeVoiceUnsupportedMessage('asr', resolved.model)
          : asyncFiletransUnsupportedMessage(resolved.model);
        throw new LlmError('VALIDATION_FAILED', message, { status: 400 });
      }
      const dashScopeNative = isDashScopeNativeAudioAsr(resolved.baseUrl, resolved.model);
      const dashScopeChat = !dashScopeNative && isDashScopeQwenAsr(resolved.baseUrl, resolved.model);
      const endpoint = dashScopeNative
        ? dashScopeGenerationEndpoint(resolved.baseUrl)
        : dashScopeChat
          ? `${trimSlash(resolved.baseUrl)}/chat/completions`
          : `${trimSlash(resolved.baseUrl)}/audio/transcriptions`;
      const authHeaders: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const send = (verbose: boolean): Promise<Response> => {
          if (dashScopeNative) {
            const audioData = `data:${req.contentType || 'audio/webm'};base64,${bytesToBase64(req.audio)}`;
            return fetch(endpoint, {
              method: 'POST',
              headers: { ...authHeaders, 'content-type': 'application/json', 'X-DashScope-SSE': 'disable' },
              body: JSON.stringify({
                model: resolved.model,
                input: {
                  messages: [
                    {
                      role: 'user',
                      content: [{ type: 'input_audio', input_audio: { data: audioData } }],
                    },
                  ],
                },
                parameters: {
                  format: audioFormatFromContentType(req.contentType, req.filename),
                  ...(language !== 'auto' ? { language_hints: [language] } : {}),
                },
              }),
              signal: controller.signal,
            });
          }
          if (dashScopeChat) {
            return fetch(endpoint, {
              method: 'POST',
              headers: { ...authHeaders, 'content-type': 'application/json' },
              body: JSON.stringify({
                model: resolved.model,
                messages: [
                  {
                    role: 'user',
                    content: [
                      {
                        type: 'input_audio',
                        input_audio: {
                          data: `data:${req.contentType || 'audio/webm'};base64,${bytesToBase64(req.audio)}`,
                        },
                      },
                    ],
                  },
                ],
                stream: false,
                ...(language !== 'auto' ? { asr_options: { language } } : {}),
              }),
              signal: controller.signal,
            });
          }
          const form = new FormData();
          form.append(
            'file',
            new Blob([req.audio], { type: req.contentType || 'application/octet-stream' }),
            req.filename || 'audio.webm',
          );
          form.append('model', resolved.model);
          if (language !== 'auto') form.append('language', language);
          form.append('response_format', verbose ? 'verbose_json' : 'json');
          return fetch(endpoint, { method: 'POST', headers: authHeaders, body: form, signal: controller.signal });
        };
        let res = await send(timestamps);
        if (!dashScopeChat && !dashScopeNative && res.status === 400 && timestamps) {
          const detail = await res.text().catch(() => '');
          if (/verbose_json|response_format|timestamp/i.test(detail)) {
            res = await send(false);
          } else {
            throw new LlmError('LLM_UPSTREAM_ERROR', `语音识别返回 400：${detail.slice(0, 300)}`, { status: 502 });
          }
        }
        if (res.status === 429) {
          throw new LlmError('RATE_LIMITED', '语音识别上游限流', { status: 429, retryable: true });
        }
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          if (res.status === 404) {
            throw new LlmError(
              'VALIDATION_FAILED',
              `语音识别接口返回 404：${dashScopeBypassedAudioEndpoint('asr', resolved.model)}（${endpoint}）`,
              { status: 400 },
            );
          }
          throw new LlmError('LLM_UPSTREAM_ERROR', `语音识别返回 ${res.status}：${detail}`, {
            status: 502,
            retryable: res.status >= 500,
          });
        }
        const json = (await res.json().catch(() => null)) as {
          text?: string;
          model?: string;
          code?: string;
          message?: string;
          choices?: Array<{ message?: { content?: unknown } }>;
          output?: { text?: string; sentence?: { text?: string } };
        } | null;
        if (dashScopeNative) {
          const out = json?.output;
          const text =
            (typeof out?.text === 'string' ? out.text : '') ||
            (typeof out?.sentence?.text === 'string' ? out.sentence.text : '');
          if (!text.trim() && typeof json?.code === 'string') {
            throw new LlmError(
              'VALIDATION_FAILED',
              `语音识别返回 ${json.code}：${json.message ?? '上游拒绝请求'}`,
              { status: 400 },
            );
          }
          return {
            text: text.trim(),
            model: resolved.model,
            engine: 'dashscope_native',
          };
        }
        if (dashScopeChat) {
          const content = json?.choices?.[0]?.message?.content;
          const text = typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content
                  .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
                    ? (part as { text: string }).text
                    : ''))
                  .join('')
              : '';
          return {
            text: text.trim(),
            model: json?.model ?? resolved.model,
            engine: 'dashscope_chat',
          };
        }
        return {
          text: typeof json?.text === 'string' ? json.text.trim() : '',
          model: json?.model ?? resolved.model,
          engine: 'openai_compatible',
        };
      } catch (err) {
        if (err instanceof LlmError) throw err;
        if ((err as Error)?.name === 'AbortError') {
          throw new LlmError('LLM_TIMEOUT', `语音识别超过 ${timeoutMs}ms 未返回`, { status: 504 });
        }
        throw new LlmError('LLM_UPSTREAM_ERROR', `语音识别失败：${(err as Error)?.message ?? String(err)}`, {
          status: 502,
          retryable: true,
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Key 只在调用瞬间取出，日志与状态接口都不返回其内容 */
function clientKeyFor(
  stage: LlmStage,
  clientConfig: LlmConfigMap,
  env: LlmEnvDefaults,
  resolved: ResolvedStage,
): string {
  if (resolved.keySource === 'env') return env.apiKey;
  if (resolved.keySource === 'none') return '';
  const slot = clientConfig[stage];
  const useSlot = stage === 'default' || slot?.enabledOverride === true;
  return (useSlot ? slot?.apiKey?.trim() : '') || clientConfig.default?.apiKey?.trim() || '';
}

const AUDIO_CONTENT_TYPE: Record<VoiceFormat, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  pcm: 'audio/L16',
  opus: 'audio/ogg',
};

/** 部分供应商返回 application/octet-stream，按请求格式兜底，避免前端无法播放 */
function inferAudioContentType(header: string | null, format: VoiceFormat): string {
  const ct = (header ?? '').split(';')[0].trim().toLowerCase();
  if (ct && ct !== 'application/octet-stream' && ct.startsWith('audio/')) return ct;
  return AUDIO_CONTENT_TYPE[format];
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** 解析前端 X-LLM-Config 头（UTF-8 → base64 的 JSON）；解不出来按空配置回落服务端环境变量 */
export function decodeClientConfig(raw: string | undefined | null): LlmConfigMap {
  if (!raw) return {};
  try {
    const atobFn = (globalThis as { atob?: (input: string) => string }).atob;
    if (!atobFn) return {};
    const bytes = Uint8Array.from(atobFn(raw), (c) => c.charCodeAt(0));
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = JSON.parse(json) as Record<string, StageSlot>;
    const out: LlmConfigMap = {};
    for (const stage of LLM_STAGES) {
      const slot = parsed[stage];
      if (slot && typeof slot === 'object') out[stage] = slot;
    }
    return out;
  } catch {
    return {};
  }
}

/** 确定性伪随机：同一输入永远同一输出，stub 结果可复现、可回归对比 */
export function deterministicUnit(seed: string): number {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  return ((h1 >>> 0) / 0xffffffff + ((h2 >>> 0) / 0xffffffff)) / 2;
}
