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
  | 'embedding';

export const LLM_STAGES: LlmStage[] = [
  'default',
  'vision_ocr',
  'resume_analysis',
  'interviewer',
  'evaluator',
  'copilot',
  'embedding',
];

export interface StageSlot {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  temperature?: number;
  enabledOverride?: boolean;
  params?: {
    maxTokens?: string | number;
    tokenParam?: 'max_completion_tokens' | 'max_tokens';
    visionDetail?: 'auto' | 'high' | 'low';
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
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'high' | 'low' } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface ChatRequest {
  stage: LlmStage;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** 要求模型返回严格 JSON 时置真：real 模式会带 response_format，stub 模式由生成器保证 */
  jsonMode?: boolean;
  timeoutMs?: number;
  /**
   * 交给确定性 stub 生成器的结构化输入。real 模式忽略此字段（内容只来自 messages），
   * 有它就不必反过来解析 prompt 文本，stub 与真调用能共用同一条 handler 代码路径。
   */
  meta?: unknown;
}

export interface ChatResponse {
  text: string;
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

export interface EmbedResponse {
  /** 与 inputs 一一对应；null 表示 Embedding 槽位未配置，检索层据此降级纯 BM25 */
  vectors: number[][] | null;
  dim: number | null;
  engine: 'stub' | 'openai_compatible';
  model: string;
}

export type LlmErrorCode = 'LLM_TIMEOUT' | 'RATE_LIMITED' | 'LLM_CONFIG_INVALID' | 'LLM_UPSTREAM_ERROR';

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

export interface LlmRouter {
  mode: 'stub' | 'real';
  resolve(stage: LlmStage): ResolvedStage;
  chat(req: ChatRequest): Promise<ChatResponse>;
  /** 真 SSE 流式对话：使用模式直连上游 stream=true 实时吐字，展示模式按短片模拟 */
  chatStream(req: ChatRequest): AsyncIterable<string>;
  embed(req: EmbedRequest): Promise<EmbedResponse>;
  /** 供 /models/status 回报每个槽位的生效配置与 Key 来源 */
  status(): ResolvedStage[];
}

const DEFAULT_TIMEOUT_MS = 20_000;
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
}

export function createLlmRouter(
  env: LlmEnvDefaults,
  clientConfig: LlmConfigMap = {},
  stubs: StubRegistry = { chat: new Map(), embed: new Map() },
  options: LlmRouterOptions = {},
): LlmRouter {
  const guardDefaultKeyRate = (resolved: ResolvedStage) => {
    if (resolved.keySource === 'env' && options.defaultKeyLimiter) {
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
    const temperature = Number.isFinite(slot?.temperature) ? (slot?.temperature as number) : 0.2;
    return {
      stage,
      baseUrl,
      model,
      temperature,
      keySource: rawKey ? 'request' : envKey ? 'env' : 'none',
      hasKey: Boolean(rawKey || envKey),
      overridden: Boolean(slot?.enabledOverride),
    };
  };

  const post = async (url: string, apiKey: string, body: unknown, timeoutMs: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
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

  return {
    mode: env.mode,
    resolve,
    status: () => LLM_STAGES.map(resolve),
    async chat(req) {
      const resolved = resolve(req.stage);
      const timeoutMs = req.timeoutMs ?? env.requestTimeoutMs;
      // 使用模式优先：客户端为该阶段提供了完整 API 配置时，即使服务端默认 LLM_MODE=stub 也发起真实调用
      const hasRequestConfig =
        resolved.keySource === 'request' && Boolean(resolved.baseUrl && resolved.model);

      if (env.mode === 'stub' && !hasRequestConfig) {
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
      if (!resolved.baseUrl || !resolved.model || !key) {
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
      const payload: Record<string, unknown> = {
        model: resolved.model,
        messages: req.messages,
        temperature: req.temperature ?? resolved.temperature,
      };
      if (maxTokens) payload[tokenParam] = maxTokens;
      if (req.jsonMode) payload.response_format = { type: 'json_object' };
      const json = (await post(`${trimSlash(resolved.baseUrl)}/chat/completions`, key, payload, timeoutMs)) as {
        choices?: { message?: { content?: string } }[];
        model?: string;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = json.choices?.[0]?.message?.content ?? '';
      if (!text) throw new LlmError('LLM_UPSTREAM_ERROR', '上游模型返回空内容', { status: 502, retryable: true });
      return {
        text,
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
      const hasRequestConfig =
        resolved.keySource === 'request' && Boolean(resolved.baseUrl && resolved.model);

      if (env.mode === 'stub' && !hasRequestConfig) {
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
      if (!resolved.baseUrl || !resolved.model || !key) {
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
      const payload: Record<string, unknown> = {
        model: resolved.model,
        messages: req.messages,
        temperature: req.temperature ?? resolved.temperature,
        stream: true,
      };
      if (maxTokens) payload[tokenParam] = maxTokens;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 45_000));
      try {
        const res = await fetch(`${trimSlash(resolved.baseUrl)}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${key}`,
          },
          body: JSON.stringify(payload),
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
        const ct = res.headers.get('content-type') ?? '';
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
    async embed(req) {
      const stage: LlmStage = 'embedding';
      const resolved = resolve(stage);
      const timeoutMs = req.timeoutMs ?? env.requestTimeoutMs;
      const hasRequestConfig =
        resolved.keySource === 'request' && Boolean(resolved.baseUrl && resolved.model);

      if (env.mode === 'stub' && !hasRequestConfig) {
        const gen = stubs.embed.get(stage);
        if (!gen) {
          // 未注册向量 stub 时按「Embedding 未配置」处理，检索层据此降级为纯 BM25
          return { vectors: null, dim: null, engine: 'stub', model: 'stub:embedding' };
        }
        const { vectors, dim } = gen(req, resolved);
        return { vectors, dim, engine: 'stub', model: `stub:embedding` };
      }

      const key = clientKeyFor(stage, clientConfig, env, resolved);
      if (!resolved.baseUrl || !resolved.model || !key) {
        return { vectors: null, dim: null, engine: 'openai_compatible', model: resolved.model || '' };
      }
      guardDefaultKeyRate(resolved);
      const json = (await post(`${trimSlash(resolved.baseUrl)}/embeddings`, key, {
        model: resolved.model,
        input: req.inputs,
      }, timeoutMs)) as {
        data?: { embedding: number[] }[];
        model?: string;
      };
      const vectors = (json.data ?? []).map((d) => d.embedding);
      if (vectors.length !== req.inputs.length || vectors.some((v) => !Array.isArray(v) || v.length === 0)) {
        throw new LlmError('LLM_UPSTREAM_ERROR', 'Embedding 返回条数或维度不合法', { status: 502, retryable: true });
      }
      return {
        vectors,
        dim: vectors[0]?.length ?? null,
        engine: 'openai_compatible',
        model: json.model ?? resolved.model,
      };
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
