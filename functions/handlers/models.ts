/**
 * 模型槽位状态、开源供应商目录代理（models.dev）与按需拉取 /models 端点。
 * 只回报来源（request/env/none），绝不回报或打印任何 API Key 内容。
 */

import { ApiError } from '../_shared/http.ts';
import {
  isLocalSentenceTransformersUrl,
  isUnsupportedDimensionError,
  LLM_STAGES,
  parsePositiveInt,
  shouldDisableThinking,
} from '../_shared/llm_router.ts';
import type { HandlerCtx } from '../context.ts';

type CatalogModelKind = 'chat' | 'vision' | 'asr' | 'tts' | 'embedding';

export interface CatalogModelItem {
  model: string;
  kind: CatalogModelKind;
  contextWindow?: number;
}

export interface CatalogProviderItem {
  id: string;
  label: string;
  group: '国内云' | '海外' | '本地自托管';
  baseUrl: string;
  envPrefix: string;
  suggestions: CatalogModelItem[];
  source: 'models.dev';
}

const MODELS_DEV_URL = 'https://models.dev/api.json';
const CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

const CN_PROVIDER_HINT = /(dashscope|alibaba|aliyun|deepseek|zhipu|bigmodel|moonshot|kimi|volces|ark|doubao|hunyuan|tencent|qianfan|baidu|stepfun|minimax|lingyi|siliconflow|modelscope|baichuan|iflytek|spark)/i;
const LOCAL_PROVIDER_HINT = /(ollama|lmstudio|vllm|sglang|localai|xinference)/i;

const KNOWN_API_FALLBACK: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  xai: 'https://api.x.ai/v1',
  togetherai: 'https://api.together.xyz/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  perplexity: 'https://api.perplexity.ai',
  moonshotai: 'https://api.moonshot.cn/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  alibaba: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  zhipuai: 'https://open.bigmodel.cn/api/paas/v4',
  minimax: 'https://api.minimaxi.com/v1',
  stepfun: 'https://api.stepfun.com/v1',
  cerebras: 'https://api.cerebras.ai/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
};

let catalogCache: { fetchedAt: string; expiresAt: number; providers: CatalogProviderItem[] } | null = null;

function inferModelKind(
  modelId: string,
  modalities?: { input?: unknown; output?: unknown },
): CatalogModelKind {
  const lower = modelId.toLowerCase();
  if (/(embedding|embed-|bge-|text-embedding|e5-|jina-embed|m3e)/i.test(lower)) {
    return 'embedding';
  }
  if (/(whisper|paraformer|sensevoice|asr|stt|speech-to-text)/i.test(lower)) {
    return 'asr';
  }
  if (/(tts|cosyvoice|speech-1|kokoro|bark)/i.test(lower)) {
    return 'tts';
  }
  const inputs = Array.isArray(modalities?.input)
    ? modalities.input.map((v) => String(v).toLowerCase())
    : [];
  if (inputs.includes('image') || /(^|[-_/])(vl|vision|omni)($|[-_/:])|gpt-4o|gemini-2|claude-3|claude-sonnet-4|claude-opus-4/i.test(lower)) {
    // 兼顾视觉与对话模型：纯 VL/Vision 标为 vision，通用多模态旗舰若显式含 vl/vision 标 vision，其余留 chat
    if (/(vl|vision|qvq|4v|pixtral|llava|internvl|minicpm-v)/i.test(lower)) {
      return 'vision';
    }
  }
  return 'chat';
}

function inferGroup(id: string, baseUrl: string): '国内云' | '海外' | '本地自托管' {
  if (LOCAL_PROVIDER_HINT.test(id) || /127\.0\.0\.1|localhost/i.test(baseUrl)) {
    return '本地自托管';
  }
  if (CN_PROVIDER_HINT.test(id) || CN_PROVIDER_HINT.test(baseUrl) || /\.cn(\/|$)/i.test(baseUrl)) {
    return '国内云';
  }
  return '海外';
}

function parseModelsDevPayload(raw: unknown): CatalogProviderItem[] {
  if (!raw || typeof raw !== 'object') return [];
  const out: CatalogProviderItem[] = [];

  for (const [key, entryRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!entryRaw || typeof entryRaw !== 'object') continue;
    const entry = entryRaw as {
      id?: unknown;
      name?: unknown;
      api?: unknown;
      env?: unknown;
      models?: unknown;
    };
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : key;
    const apiRaw = typeof entry.api === 'string' ? entry.api.trim() : '';
    const baseUrl = apiRaw || KNOWN_API_FALLBACK[id.toLowerCase()] || '';
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) continue;

    const modelsObj = entry.models && typeof entry.models === 'object'
      ? (entry.models as Record<string, unknown>)
      : {};
    const suggestions: CatalogModelItem[] = [];
    for (const [mKey, mRaw] of Object.entries(modelsObj)) {
      if (!mRaw || typeof mRaw !== 'object') continue;
      const m = mRaw as {
        id?: unknown;
        modalities?: { input?: unknown; output?: unknown };
        limit?: { context?: unknown };
      };
      const modelId = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : mKey;
      if (!modelId) continue;
      const ctx = typeof m.limit?.context === 'number' && m.limit.context > 0 ? m.limit.context : undefined;
      const inputs = Array.isArray(m.modalities?.input)
        ? m.modalities.input.map((v) => String(v).toLowerCase())
        : [];
      const primaryKind = inferModelKind(modelId, m.modalities);
      suggestions.push({ model: modelId, kind: primaryKind, contextWindow: ctx });
      // 如果模型支持图片输入但主类是 chat（如 gpt-4o / claude-sonnet-4），同时补充一条 vision 能力标注供视觉槽位选用
      if (primaryKind === 'chat' && inputs.includes('image')) {
        suggestions.push({ model: modelId, kind: 'vision', contextWindow: ctx });
      }
    }
    if (suggestions.length === 0) continue;

    const envArr = Array.isArray(entry.env) ? entry.env : [];
    const envFirst = typeof envArr[0] === 'string' ? envArr[0] : '';
    const envPrefix = envFirst
      ? envFirst.replace(/_API_KEY$/i, '').toUpperCase()
      : id.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();

    out.push({
      id: id.toLowerCase(),
      label: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id,
      group: inferGroup(id, baseUrl),
      baseUrl: baseUrl.replace(/\/+$/, ''),
      envPrefix,
      suggestions: suggestions.slice(0, 80),
      source: 'models.dev',
    });
  }

  return out;
}

export async function modelsStatus(ctx: HandlerCtx): Promise<unknown> {
  const stages = ctx.llm.status();
  const embedding = stages.find((s) => s.stage === 'embedding');
  return {
    mode: ctx.llm.mode,
    /** stub 模式下的响应均由服务端确定性生成器产生，不是模型输出，前端必须标出来 */
    stubbed: ctx.llm.mode === 'stub',
    stages: stages.map((stage) => ({
      stage: stage.stage,
      baseUrl: stage.baseUrl,
      model: stage.model,
      temperature: stage.temperature,
      hasKey: stage.hasKey,
      keySource: stage.keySource,
      overridden: stage.overridden,
      required: stage.stage !== 'default',
    })),
    embedding: {
      ready: ctx.llm.mode === 'real' && Boolean(embedding?.baseUrl && embedding.model && embedding.hasKey),
      keySource: embedding?.keySource ?? 'none',
      /** 未就绪时检索层退化为纯 BM25，前端按 degraded 展示而不是隐藏 */
      fallback: 'bm25',
    },
    stageOrder: LLM_STAGES,
  };
}

/** 代理拉取并缓存 models.dev 开源模型供应商目录 */
export async function modelsCatalog(ctx: HandlerCtx): Promise<unknown> {
  const forceRefresh = ctx.req.query.refresh === '1' || ctx.req.query.refresh === 'true';
  const now = Date.now();
  if (!forceRefresh && catalogCache && catalogCache.expiresAt > now) {
    return {
      source: 'models.dev',
      cached: true,
      fetchedAt: catalogCache.fetchedAt,
      providers: catalogCache.providers,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(MODELS_DEV_URL, {
      headers: { Accept: 'application/json', 'User-Agent': 'OfferSpec/1.0' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new ApiError('LLM_UPSTREAM_ERROR', `models.dev 返回 HTTP ${res.status}`, { status: 502 });
    }
    const raw = (await res.json()) as unknown;
    const providers = parseModelsDevPayload(raw);
    const fetchedAt = new Date().toISOString();
    catalogCache = { fetchedAt, expiresAt: now + CATALOG_CACHE_TTL_MS, providers };
    return {
      source: 'models.dev',
      cached: false,
      fetchedAt,
      providers,
    };
  } catch (err) {
    if (catalogCache) {
      return {
        source: 'models.dev',
        cached: true,
        stale: true,
        fetchedAt: catalogCache.fetchedAt,
        providers: catalogCache.providers,
      };
    }
    if (err instanceof ApiError) throw err;
    throw new ApiError('LLM_UPSTREAM_ERROR', `同步 models.dev 目录失败：${(err as Error).message}`, {
      status: 502,
    });
  } finally {
    clearTimeout(timer);
  }
}

function validateDiscoverUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'Base URL 格式无效');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiError('VALIDATION_FAILED', '仅支持 http / https 协议的 Base URL');
  }
  const host = parsed.hostname.toLowerCase();
  // 拦截云厂商元数据内网地址，允许公网 HTTPS 与本机 Ollama/LM Studio/vLLM
  if (
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === '0.0.0.0'
  ) {
    throw new ApiError('VALIDATION_FAILED', '不允许访问该目标主机');
  }
  return parsed;
}

function sanitizeApiKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n]+/g, '')
    .trim()
    .replace(/^(?:Bearer\s+)+/i, '')
    .trim();
}

function normalizeUrlKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\/+$/, '');
}

function isLocalUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function envValue(name: string): string {
  // Deno 运行时没有 process；Sites 环境下统一回退为空，BYOK 仍以请求头为准
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.[name] ?? '';
}

function resolveEffectiveApiKey(baseUrl: string, rawKey: unknown): string {
  const cleaned = sanitizeApiKey(rawKey);
  if (cleaned) return cleaned;
  const envBase = envValue('LLM_BASE_URL');
  const envKey = sanitizeApiKey(envValue('LLM_API_KEY'));
  if (envKey && envBase && normalizeUrlKey(envBase) === normalizeUrlKey(baseUrl)) {
    return envKey;
  }
  return '';
}

function buildAuthHeaders(parsed: URL, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (!apiKey) return headers;
  const host = parsed.hostname.toLowerCase();
  if (host.includes('anthropic.com')) {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (host.endsWith('.openai.azure.com')) {
    headers['api-key'] = apiKey;
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

async function extractUpstreamError(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text.trim()) return '';
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: unknown; code?: unknown } | string;
        message?: unknown;
        msg?: unknown;
      };
      if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim().slice(0, 140);
      if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
        return parsed.error.message.trim().slice(0, 140);
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim().slice(0, 140);
      if (typeof parsed.msg === 'string' && parsed.msg.trim()) return parsed.msg.trim().slice(0, 140);
    } catch {
      return text.trim().slice(0, 140);
    }
  } catch {
    return '';
  }
  return '';
}

function formatUpstreamHttpError(status: number, detail: string, scene: 'discover' | 'test'): string {
  const suffix = detail ? `：${detail}` : '';
  if (status === 401 || status === 403) {
    return `鉴权失败 (HTTP ${status})：请检查「连接设置」中的 API Key 是否正确、是否与当前厂商 Base URL 匹配${suffix}`;
  }
  if (status === 404) {
    return scene === 'discover'
      ? `该厂商未开放标准 /models 列表接口 (HTTP 404)，请直接手动输入模型名${suffix}`
      : `模型或端点不存在 (HTTP 404)，请核对模型 ID 与 Base URL${suffix}`;
  }
  if (status === 429) {
    return `触发限流或余额不足 (HTTP 429)${suffix}`;
  }
  return `上游返回 HTTP ${status}${suffix}`;
}

/**
 * qwen-mt 系列是百炼的翻译专用模型：走多模态翻译接口，必须携带 input.target_lang（或 translation_options），
 * 不实现 OpenAI 对话协议，无法用于简历分析/面试等对话阶段。
 */
const TRANSLATION_MODEL_HINT = /(^|[-_/])qwen-mt([-_]|$)/i;
const TRANSLATION_PARAM_ERROR = /translation_options|missing required field:\s*input\.(target_lang|source_texts)/i;

function translationModelMessage(model: string): string {
  return `${model} 是专用翻译模型（上游要求 input.target_lang / translation_options 等翻译参数），不支持通用对话协议，无法用于简历分析、模拟面试等阶段；请改用通用对话模型（如 qwen-plus、qwen3-max、deepseek-chat）`;
}

function describeFetchError(err: unknown, endpoint: string): string {
  const e = err instanceof Error ? err : new Error(String(err));
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const causePart = cause
    ? [cause.code, cause.message].filter(Boolean).join(': ')
    : '';
  const detail = causePart ? `${e.message}（${causePart}）` : e.message;
  return `${detail} [目标: ${endpoint}]`;
}

/** 按用户手动触发：向指定供应商的 OpenAI 兼容 /models 端点拉取可用模型列表 */
export async function discoverProviderModels(ctx: HandlerCtx): Promise<unknown> {
  const body = (ctx.req.body && typeof ctx.req.body === 'object' ? ctx.req.body : {}) as {
    baseUrl?: unknown;
    apiKey?: unknown;
  };
  const baseUrlRaw = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
  if (!baseUrlRaw) {
    throw new ApiError('VALIDATION_FAILED', '请先在「连接设置」填写 API 地址 (Base URL)');
  }
  if (isLocalSentenceTransformersUrl(baseUrlRaw)) {
    return {
      endpoint: baseUrlRaw,
      count: 3,
      models: [
        { model: 'BAAI/bge-small-zh-v1.5', kind: 'embedding' },
        { model: 'BAAI/bge-m3', kind: 'embedding' },
        { model: 'BAAI/bge-large-zh-v1.5', kind: 'embedding' },
      ],
    };
  }

  const parsed = validateDiscoverUrl(baseUrlRaw);
  const cleanBase = parsed.toString().replace(/\/+$/, '');
  const apiKey = resolveEffectiveApiKey(cleanBase, body.apiKey);

  if (!apiKey && !isLocalUrl(parsed)) {
    throw new ApiError('VALIDATION_FAILED', '当前厂商尚未填写 API Key，请先切换到「连接设置」填入 Key');
  }

  const endpoint = cleanBase.endsWith('/models') ? cleanBase : `${cleanBase}/models`;
  const headers = buildAuthHeaders(parsed, apiKey);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let res = await fetch(endpoint, { method: 'GET', headers, signal: controller.signal });
    // Ollama 原生兼容：若 /v1/models 失败，自动回退探测 /api/tags
    if (!res.ok && isLocalUrl(parsed) && parsed.port === '11434') {
      const tagsUrl = `${parsed.origin}/api/tags`;
      res = await fetch(tagsUrl, { method: 'GET', headers, signal: controller.signal });
    }
    if (!res.ok) {
      const detail = await extractUpstreamError(res);
      throw new ApiError('LLM_UPSTREAM_ERROR', formatUpstreamHttpError(res.status, detail, 'discover'), {
        status: 502,
      });
    }
    const raw = (await res.json()) as {
      data?: Array<{ id?: unknown }>;
      models?: Array<{ id?: unknown; name?: unknown }>;
    };
    const rawList = Array.isArray(raw?.data)
      ? raw.data.map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
      : Array.isArray(raw?.models)
        ? raw.models.map((item) =>
            typeof item?.id === 'string'
              ? item.id.trim()
              : typeof item?.name === 'string'
                ? item.name.trim()
                : '',
          )
        : [];

    const seen = new Set<string>();
    const models: CatalogModelItem[] = [];
    for (const id of rawList) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({ model: id, kind: inferModelKind(id) });
    }
    models.sort((a, b) => a.model.localeCompare(b.model));

    return { endpoint, count: models.length, models };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    throw new ApiError(
      isAbort ? 'LLM_TIMEOUT' : 'LLM_UPSTREAM_ERROR',
      isAbort ? `拉取供应商模型列表超时 [目标: ${endpoint}]` : `无法连接供应商模型列表：${describeFetchError(err, endpoint)}`,
      { status: isAbort ? 504 : 502 },
    );
  } finally {
    clearTimeout(timer);
  }
}

/** 按用户手动点击「检测连接」触发：按模型类型发最小连通性探活，返回耗时与结果 */
export async function testProviderModel(ctx: HandlerCtx): Promise<unknown> {
  const body = (ctx.req.body && typeof ctx.req.body === 'object' ? ctx.req.body : {}) as {
    baseUrl?: unknown;
    apiKey?: unknown;
    model?: unknown;
    kind?: unknown;
    tokenParam?: unknown;
    embedDim?: unknown;
    embedNorm?: unknown;
  };
  const baseUrlRaw = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const kind = (typeof body.kind === 'string' ? body.kind : 'chat') as CatalogModelKind;
  const tokenParam = body.tokenParam === 'max_tokens' ? 'max_tokens' : 'max_completion_tokens';
  const embedDim = parsePositiveInt(body.embedDim);
  const embedNorm = body.embedNorm !== false;

  if (!baseUrlRaw) {
    throw new ApiError('VALIDATION_FAILED', '请先在「连接设置」填写 API 地址');
  }
  if (!model) {
    throw new ApiError('VALIDATION_FAILED', '请先选择或输入模型名称（本机模型可填文件夹绝对路径）');
  }
  if ((kind === 'chat' || kind === 'vision') && TRANSLATION_MODEL_HINT.test(model)) {
    throw new ApiError('VALIDATION_FAILED', translationModelMessage(model));
  }

  // 本机直读权重目录（Python sentence-transformers）
  if (isLocalSentenceTransformersUrl(baseUrlRaw)) {
    if (!ctx.services.localEmbed) {
      throw new ApiError(
        'VALIDATION_FAILED',
        '当前服务端环境未启用本机 Python 向量引擎（仅本地 server/ 支持 local://sentence-transformers）',
      );
    }
    try {
      const out = await ctx.services.localEmbed.test(model, {
        ...(embedDim ? { dim: embedDim } : {}),
        normalize: embedNorm,
      });
      return {
        ok: true,
        latencyMs: Math.max(1, out.latencyMs),
        endpoint: baseUrlRaw,
        model,
        kind: 'embedding',
        dim: out.dim,
        device: out.device,
      };
    } catch (err) {
      throw new ApiError(
        'LLM_UPSTREAM_ERROR',
        `本机向量模型加载失败：${err instanceof Error ? err.message : String(err)}`,
        { status: 502 },
      );
    }
  }

  const parsed = validateDiscoverUrl(baseUrlRaw);
  const cleanBase = parsed.toString().replace(/\/+$/, '');
  const apiKey = resolveEffectiveApiKey(cleanBase, body.apiKey);

  if (!apiKey && !isLocalUrl(parsed)) {
    throw new ApiError('VALIDATION_FAILED', '当前厂商尚未填写 API Key，请先切换到「连接设置」填入 Key');
  }

  const headers: Record<string, string> = {
    ...buildAuthHeaders(parsed, apiKey),
    'Content-Type': 'application/json',
  };

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  let endpoint = cleanBase;

  let dimFallback = false;

  try {
    let res: Response;

    if (kind === 'embedding') {
      endpoint = `${cleanBase}/embeddings`;
      const makeEmbedBody = (withDim: boolean) =>
        JSON.stringify(withDim && embedDim ? { model, input: 'ping', dimensions: embedDim } : { model, input: 'ping' });
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: makeEmbedBody(Boolean(embedDim)),
        signal: controller.signal,
      });
      // 若上游模型不支持自定义 dimensions（常见 400），自动去掉 dimensions 重试一次
      if (res.status === 400 && embedDim) {
        const errText = await extractUpstreamError(res);
        if (isUnsupportedDimensionError(errText)) {
          dimFallback = true;
          res = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: makeEmbedBody(false),
            signal: controller.signal,
          });
        } else {
          throw new ApiError('LLM_UPSTREAM_ERROR', formatUpstreamHttpError(400, errText, 'test'), {
            status: 502,
          });
        }
      }
    } else if (kind === 'asr' || kind === 'tts') {
      endpoint = `${cleanBase}/models`;
      res = await fetch(endpoint, {
        method: 'GET',
        headers: buildAuthHeaders(parsed, apiKey),
        signal: controller.signal,
      });
    } else {
      endpoint = `${cleanBase}/chat/completions`;
      const thinkingModel = shouldDisableThinking(model, cleanBase);
      let withThinkingOff = thinkingModel;
      let limitKey: 'max_completion_tokens' | 'max_tokens' = tokenParam;
      const makeChatBody = () =>
        JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          [limitKey]: 1,
          stream: false,
          ...(withThinkingOff ? { enable_thinking: false } : {}),
        });
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: makeChatBody(),
        signal: controller.signal,
      });
      // 兼容层可能不认 enable_thinking 或 max_completion_tokens：按上游报错逐项降级重试
      for (let attempt = 0; res.status === 400 && attempt < 2; attempt += 1) {
        const chatErrText = await extractUpstreamError(res);
        if (TRANSLATION_PARAM_ERROR.test(chatErrText)) {
          throw new ApiError('VALIDATION_FAILED', translationModelMessage(model), { status: 400 });
        }
        if (withThinkingOff && /enable_thinking/i.test(chatErrText)) {
          withThinkingOff = false;
        } else if (
          limitKey === 'max_completion_tokens' &&
          /max_completion_tokens|unknown|unrecognized|unsupported/i.test(chatErrText)
        ) {
          limitKey = 'max_tokens';
        } else {
          throw new ApiError('LLM_UPSTREAM_ERROR', formatUpstreamHttpError(400, chatErrText, 'test'), {
            status: 502,
          });
        }
        res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: makeChatBody(),
          signal: controller.signal,
        });
      }
    }

    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (!res.ok) {
      const detail = await extractUpstreamError(res);
      // 厂商在 OpenAI 兼容层里没有该模型（常见于翻译/图像等原生接口专用模型）：报错原文容易误导成 Base URL 填错
      if (res.status === 404 && /openai compatibility mode|unsupported model/i.test(detail)) {
        throw new ApiError(
          'VALIDATION_FAILED',
          `${model} 不在该厂商的 OpenAI 兼容层中（上游：${detail}），这类模型通常只开放厂商原生接口，无法作为对话模型用于简历分析、模拟面试等阶段；请改用兼容层支持的通用模型（如 qwen-plus、qwen3-max、deepseek-chat）`,
          { status: 400 },
        );
      }
      throw new ApiError('LLM_UPSTREAM_ERROR', formatUpstreamHttpError(res.status, detail, 'test'), {
        status: 502,
      });
    }

    let dim: number | undefined;
    if (kind === 'embedding') {
      const json = (await res.json().catch(() => null)) as { data?: Array<{ embedding?: number[] }> } | null;
      const vec = json?.data?.[0]?.embedding;
      if (Array.isArray(vec) && vec.length > 0) dim = vec.length;
    }

    return {
      ok: true,
      latencyMs,
      endpoint,
      model,
      kind,
      ...(dim ? { dim } : {}),
      ...(dimFallback ? { dimFallback: true } : {}),
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    throw new ApiError(
      isAbort ? 'LLM_TIMEOUT' : 'LLM_UPSTREAM_ERROR',
      isAbort ? `连接检测超时（12s）[目标: ${endpoint}]` : `连接失败：${describeFetchError(err, endpoint)}`,
      { status: isAbort ? 504 : 502 },
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function pickLocalModelFolder(ctx: HandlerCtx): Promise<unknown> {
  const rawBody = (ctx.req.body && typeof ctx.req.body === 'object' ? ctx.req.body : {}) as {
    folderName?: unknown;
    files?: unknown;
  };
  const folderName = typeof rawBody.folderName === 'string' ? rawBody.folderName.trim() : '';
  const files = Array.isArray(rawBody.files)
    ? rawBody.files
        .filter((f): f is { relativePath: string; size: number } =>
          Boolean(f && typeof f === 'object' && typeof (f as { relativePath?: unknown }).relativePath === 'string'),
        )
        .map((f) => ({
          relativePath: f.relativePath.replace(/\\/g, '/').replace(/^\/+/, ''),
          size: typeof f.size === 'number' && Number.isFinite(f.size) ? f.size : -1,
        }))
        .slice(0, 80)
    : undefined;

  if (!ctx.services.pickLocalFolder) {
    if (folderName) {
      return {
        cancelled: false,
        path: folderName,
        name: folderName,
        hasModelFiles: Boolean(files && files.length > 0),
        detectedFiles: (files ?? []).map((f) => f.relativePath).slice(0, 8),
        resolvedOnDisk: false,
      };
    }
    throw new ApiError(
      'LLM_CONFIG_INVALID',
      '当前运行环境不支持调用本机文件夹选择器（请在本机启动后端服务）',
      { status: 400 },
    );
  }
  return ctx.services.pickLocalFolder(folderName ? { folderName, files } : undefined);
}
