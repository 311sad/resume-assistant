import { getActiveDataClientId, getOrCreateClientId } from '../stores/workspace';
import {
  BaguChunk,
  DiffSuggestion,
  ExemplarChunk,
  InterviewQuestionItem,
  InterviewSession,
  InterviewSkill,
  LinkedBaguEvalItem,
  ModelConfigMap,
  ModelStageKey,
  PracticeFlag,
  QuestionEvalResult,
  QuestionStyle,
  RadarDetail,
  RadarPage,
  ResumeModules,
  TargetJd,
  UserPersona,
} from '../types';

const LOCAL_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/;
const DEFAULT_API_BASE =
  typeof window !== 'undefined' && !LOCAL_HOSTS.test(window.location.hostname)
    ? '/functions/v1/app/api/v1'
    : '/api/v1';
const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined)?.trim() || DEFAULT_API_BASE;
const MAX_IDEMPOTENT_RETRIES = 2;

export type ApiErrorCode =
  | 'CLIENT_ID_INVALID'
  | 'VALIDATION_FAILED'
  | 'STRICT_MODE_FORBIDDEN'
  | 'NOT_FOUND'
  | 'ROUTE_NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'OP_ALREADY_APPLIED'
  | 'RATE_LIMITED'
  | 'LLM_TIMEOUT'
  | 'LLM_UPSTREAM_ERROR'
  | 'LLM_CONFIG_INVALID'
  | 'STORAGE_UNAVAILABLE'
  | 'INTERNAL_ERROR'
  | 'NETWORK_ERROR'
  | 'UNEXPECTED_RESPONSE';

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
  readonly detail?: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, retryable: boolean, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.detail = detail;
  }
}

export function newOpId(prefix = 'op'): string {
  const cryptoObj = window.crypto as Crypto | undefined;
  const rand = cryptoObj?.randomUUID
    ? cryptoObj.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}:${rand}`;
}

/** 仅编码当前阶段（+ default 兜底与必要辅助槽位，如双路 RAG 的 embedding），避免把无关阶段 API Key 打包外发 */
function encodeLlmConfig(
  config: ModelConfigMap | null,
  stage?: ModelStageKey,
  extraStages?: ModelStageKey[],
): string | null {
  if (!config) return null;
  let subset: Partial<ModelConfigMap>;
  if (stage) {
    subset = { default: config.default };
    if (stage !== 'default') subset[stage] = config[stage];
    if (extraStages) {
      for (const extra of extraStages) {
        if (extra && extra !== 'default') subset[extra] = config[extra];
      }
    }
  } else {
    subset = config;
  }
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(subset));
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  } catch {
    return null;
  }
}

export interface BackendProbeInfo {
  live: boolean;
  llmMode: 'stub' | 'real';
}

/** 站点探测：同时识别后端存活与服务端 LLM 模式，便于前端区分「使用模式」与「展示模式」 */
let backendInfoProbe: Promise<BackendProbeInfo> | null = null;

export function probeBackendInfo(): Promise<BackendProbeInfo> {
  if (!backendInfoProbe) {
    backendInfoProbe = fetch(`${API_BASE}/health`)
      .then(async (res) => {
        if (!res.ok) return { live: false, llmMode: 'stub' as const };
        const data = (await res.json().catch(() => ({}))) as { llmMode?: string };
        return {
          live: true,
          llmMode: data.llmMode === 'real' ? ('real' as const) : ('stub' as const),
        };
      })
      .catch(() => ({ live: false, llmMode: 'stub' as const }));
  }
  return backendInfoProbe;
}

export function probeBackend(): Promise<boolean> {
  return probeBackendInfo().then((info) => info.live);
}

export function resetBackendProbe(): void {
  backendInfoProbe = null;
}

export function isBackendLive(): Promise<boolean> {
  return probeBackend();
}

/** 判断是否为本机直读权重协议或本机/局域网 HTTP 模型地址（免 API Key） */
export function isLocalBaseUrl(url: string | undefined | null): boolean {
  const raw = (url ?? '').trim().toLowerCase();
  if (!raw) return false;
  if (raw.startsWith('local://')) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|192\.168\.|10\.)/.test(raw);
}

/** 判断指定阶段在前端是否已配置可用于真实调用的凭据（本地模型免 API Key） */
export function hasStageApiConfigured(config: ModelConfigMap, stage: ModelStageKey = 'default'): boolean {
  const slot = stage !== 'default' && config[stage]?.enabledOverride ? config[stage] : config.default;
  const baseUrl = (slot?.baseUrl || config.default?.baseUrl || '').trim();
  const model = (slot?.model || config.default?.model || '').trim();
  const apiKey = (slot?.apiKey || config.default?.apiKey || '').trim();
  if (!baseUrl || !model) return false;
  if (isLocalBaseUrl(baseUrl)) return true;
  return Boolean(apiKey);
}

function clientHeaders(): Record<string, string> {
  // 示例模式走独立分区，避免误读写用户本机真实数据
  return { 'X-Client-ID': getActiveDataClientId() };
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  opId?: string;
  modelConfig?: ModelConfigMap | null;
  stage?: ModelStageKey;
  extraStages?: ModelStageKey[];
  interviewMode?: 'strict' | 'practice';
  signal?: AbortSignal;
}

async function parseError(res: Response): Promise<ApiError> {
  let raw: {
    error?: { code?: string; message?: string; retryable?: boolean; detail?: unknown };
    code?: string;
    message?: string;
    retryable?: boolean;
    detail?: unknown;
  } = {};
  try {
    raw = (await res.json()) as typeof raw;
  } catch {
    // 非 JSON 错误体按状态码归类
  }
  const errObj = raw.error ?? raw;
  const codeMap: Record<number, ApiErrorCode> = {
    400: 'CLIENT_ID_INVALID',
    403: 'STRICT_MODE_FORBIDDEN',
    404: 'NOT_FOUND',
    409: 'OP_ALREADY_APPLIED',
    429: 'RATE_LIMITED',
    504: 'LLM_TIMEOUT',
  };
  const code = (errObj.code as ApiErrorCode) ?? codeMap[res.status] ?? 'UNEXPECTED_RESPONSE';
  const retryable =
    typeof errObj.retryable === 'boolean'
      ? errObj.retryable
      : code === 'LLM_TIMEOUT' || code === 'RATE_LIMITED' || code === 'NETWORK_ERROR';
  return new ApiError(res.status, code, errObj.message ?? `请求失败（HTTP ${res.status}）`, retryable, errObj.detail);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function attachOpIdToBody(body: unknown, opId?: string): unknown {
  if (!opId || body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const obj = body as Record<string, unknown>;
  return 'op_id' in obj ? obj : { ...obj, op_id: opId };
}

export async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...clientHeaders() };
  const llmConfig = encodeLlmConfig(options.modelConfig ?? null, options.stage, options.extraStages);
  if (llmConfig) headers['X-LLM-Config'] = llmConfig;
  if (options.opId) headers['X-Op-ID'] = options.opId;
  if (options.interviewMode) headers['X-Interview-Mode'] = options.interviewMode;
  const bodyPayload = attachOpIdToBody(options.body, options.opId);
  if (bodyPayload !== undefined) headers['Content-Type'] = 'application/json';

  const maxAttempts = options.opId ? MAX_IDEMPOTENT_RETRIES + 1 : 1;
  let lastError: ApiError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: bodyPayload === undefined ? undefined : JSON.stringify(bodyPayload),
        signal: options.signal,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      lastError = new ApiError(0, 'NETWORK_ERROR', '后端不可达，已切换本地演示模式', true);
      if (attempt < maxAttempts) {
        await sleep(300 * attempt);
        continue;
      }
      throw lastError;
    }

    if (res.ok) {
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    }

    lastError = await parseError(res);
    const shouldRetry =
      lastError.retryable && lastError.status !== 504 && lastError.code !== 'LLM_TIMEOUT';
    if (shouldRetry && attempt < maxAttempts) {
      await sleep(400 * attempt);
      continue;
    }
    throw lastError;
  }

  throw lastError ?? new ApiError(0, 'UNEXPECTED_RESPONSE', '未知请求异常', false);
}

export interface ListEnvelope<T> {
  items: T[];
  total: number;
}

export interface VisionOcrPayload {
  storage_keys: string[];
  file_name: string;
  target_kind?: 'resume' | 'general';
}

export const api = {
  health: () =>
    requestJson<{ ok: boolean; baguChunks: number; embeddingReady: number; llmMode: string }>('/health'),
  models: {
    catalog: (refresh = false) =>
      requestJson<{
        source: string;
        cached: boolean;
        fetchedAt: string;
        providers: Array<{
          id: string;
          label: string;
          group: '国内云' | '海外' | '本地自托管';
          baseUrl: string;
          envPrefix: string;
          suggestions: Array<{
            model: string;
            kind: 'chat' | 'vision' | 'asr' | 'tts' | 'embedding';
            contextWindow?: number;
          }>;
          source: 'models.dev';
        }>;
      }>(`/models/catalog${refresh ? '?refresh=1' : ''}`),
    discover: (payload: { baseUrl: string; apiKey?: string }) =>
      requestJson<{
        endpoint: string;
        count: number;
        models: Array<{ model: string; kind: 'chat' | 'vision' | 'asr' | 'tts' | 'embedding' }>;
      }>('/models/discover', {
        method: 'POST',
        body: payload,
      }),
    test: (payload: {
      baseUrl: string;
      apiKey?: string;
      model: string;
      kind?: 'chat' | 'vision' | 'asr' | 'tts' | 'embedding';
      tokenParam?: 'max_completion_tokens' | 'max_tokens';
      embedDim?: string;
      embedNorm?: boolean;
      ttsVoice?: string;
      ttsSpeed?: number;
      asrLang?: 'auto' | 'zh' | 'en';
    }) =>
      requestJson<{
        ok: boolean;
        latencyMs: number;
        endpoint: string;
        model: string;
        kind: string;
        dim?: number;
        dimFallback?: boolean;
        device?: string;
        transcript?: string;
      }>('/models/test', {
        method: 'POST',
        body: payload,
      }),
    pickFolder: (payload?: {
      folderName: string;
      files?: Array<{ relativePath: string; size: number }>;
    }) =>
      requestJson<{
        cancelled: boolean;
        path: string;
        name: string;
        hasModelFiles: boolean;
        detectedFiles: string[];
        resolvedOnDisk?: boolean;
      }>('/models/pick-folder', {
        method: 'POST',
        body: payload ?? {},
      }),
  },
  persona: {
    get: () => requestJson<{ persona: UserPersona }>('/persona'),
    save: (persona: Partial<UserPersona>, opId: string) =>
      requestJson<{ persona: UserPersona; replayed: boolean }>('/persona', {
        method: 'PUT',
        body: persona,
        opId,
      }),
    clear: () => requestJson<{ persona: UserPersona; cleared: boolean }>('/persona', { method: 'DELETE' }),
  },
  knowledge: {
    listBagu: (params?: { jobRole?: string; category?: string; limit?: number; offset?: number }) => {
      const qs = new URLSearchParams();
      if (params?.jobRole && params.jobRole !== '全部') qs.set('job_role', params.jobRole);
      if (params?.category && params.category !== '全部') qs.set('category', params.category);
      if (params?.limit) qs.set('limit', String(params.limit));
      if (params?.offset) qs.set('offset', String(params.offset));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return requestJson<ListEnvelope<BaguChunk>>(`/knowledge/bagu${suffix}`);
    },
    getBagu: (id: string) => requestJson<{ item: BaguChunk }>(`/knowledge/bagu/${encodeURIComponent(id)}`),
    importBagu: (
      payload: { job_role: string; source_doc: string; markdown: string; default_category?: string },
      opId: string,
    ) =>
      requestJson<{ chunkCount: number; items: BaguChunk[]; replayed: boolean }>('/knowledge/bagu/import', {
        method: 'POST',
        body: payload,
        opId,
      }),
    deleteBagu: (id: string) =>
      requestJson<{ deleted: boolean }>(`/knowledge/bagu/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    searchBagu: (payload: { query: string; job_role: string; top_k?: number }, modelConfig?: ModelConfigMap) =>
      requestJson<{ hits: Array<BaguChunk & { score: number; matchedTerms: string[] }>; degraded: boolean }>(
        '/knowledge/search',
        { method: 'POST', body: payload, modelConfig, stage: 'embedding' },
      ),
    embeddingStatus: (modelConfig?: ModelConfigMap) =>
      requestJson<{
        bagu: { total: number; ready: number; pending: number };
        exemplars: { total: number; ready: number; pending: number };
        total: number;
        ready: number;
        pending: number;
        dims: number[];
        embeddingReadyForSync: boolean;
        configuredModel: string;
        configuredBaseUrl: string;
      }>('/knowledge/embeddings/status', { modelConfig, stage: 'embedding' }),
    syncEmbeddings: (
      payload: {
        force?: boolean;
        scope?: 'all' | 'bagu' | 'exemplars';
        limit?: number;
        afterBaguId?: string;
        afterExemplarId?: string;
      },
      modelConfig: ModelConfigMap,
    ) =>
      requestJson<{
        ok: boolean;
        force: boolean;
        scope: string;
        processedBagu: number;
        processedExemplars: number;
        processedTotal: number;
        hasMore?: boolean;
        nextCursor?: { baguId?: string; exemplarId?: string };
        dim: number;
        engine: string;
        model: string;
        stats: {
          bagu: { total: number; ready: number; pending: number };
          exemplars: { total: number; ready: number; pending: number };
          total: number;
          ready: number;
          pending: number;
          dims: number[];
        };
      }>('/knowledge/embeddings/sync', {
        method: 'POST',
        body: payload,
        modelConfig,
        stage: 'embedding',
      }),
    syncEmbeddingsBatched: async (
      payload: { force?: boolean; scope?: 'all' | 'bagu' | 'exemplars'; batchLimit?: number },
      modelConfig: ModelConfigMap,
      onProgress?: (progress: {
        processedBagu: number;
        processedExemplars: number;
        processedTotal: number;
        dim: number;
        model: string;
        stats: {
          bagu: { total: number; ready: number; pending: number };
          exemplars: { total: number; ready: number; pending: number };
          total: number;
          ready: number;
          pending: number;
          dims: number[];
        };
      }) => void,
    ) => {
      const limit = payload.batchLimit ?? 24;
      let afterBaguId: string | undefined;
      let afterExemplarId: string | undefined;
      let processedBagu = 0;
      let processedExemplars = 0;
      let lastRes: Awaited<ReturnType<typeof api.knowledge.syncEmbeddings>> | null = null;

      for (let round = 0; round < 200; round += 1) {
        const res = await api.knowledge.syncEmbeddings(
          {
            force: payload.force,
            scope: payload.scope,
            limit,
            afterBaguId,
            afterExemplarId,
          },
          modelConfig,
        );
        lastRes = res;
        processedBagu += res.processedBagu;
        processedExemplars += res.processedExemplars;
        onProgress?.({
          processedBagu,
          processedExemplars,
          processedTotal: processedBagu + processedExemplars,
          dim: res.dim,
          model: res.model,
          stats: res.stats,
        });
        if (!res.hasMore || res.processedTotal === 0) break;
        afterBaguId = res.nextCursor?.baguId;
        afterExemplarId = res.nextCursor?.exemplarId;
      }

      if (!lastRes) {
        throw new Error('未收到向量化响应');
      }
      return {
        ...lastRes,
        processedBagu,
        processedExemplars,
        processedTotal: processedBagu + processedExemplars,
      };
    },
    listExemplars: (jobRole?: string) => {
      const suffix = jobRole && jobRole !== '全部' ? `?job_role=${encodeURIComponent(jobRole)}` : '';
      return requestJson<ListEnvelope<ExemplarChunk>>(`/knowledge/exemplars${suffix}`);
    },
    importExemplars: (payload: { items: unknown[] }, opId: string) =>
      requestJson<{ written: number; items: ExemplarChunk[] }>('/knowledge/exemplars', {
        method: 'POST',
        body: payload,
        opId,
      }),
    toggleExemplar: (id: string, isEnabled: boolean, opId: string) =>
      requestJson<{ item: ExemplarChunk }>(`/knowledge/exemplars/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { isEnabled },
        opId,
      }),
    deleteExemplar: (id: string) =>
      requestJson<{ deleted: boolean }>(`/knowledge/exemplars/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    listSkills: (jobRole?: string) => {
      const suffix = jobRole && jobRole !== '全部' ? `?job_role=${encodeURIComponent(jobRole)}` : '';
      return requestJson<ListEnvelope<InterviewSkill>>(`/knowledge/skills${suffix}`);
    },
    importSkills: (payload: unknown, opId: string) =>
      requestJson<{ item: InterviewSkill }>('/knowledge/skills', { method: 'POST', body: payload, opId }),
    updateSkill: (id: string, payload: unknown) =>
      requestJson<{ item: InterviewSkill; updated: boolean }>(`/knowledge/skills/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: payload,
      }),
    distillSkill: (
      payload: { name: string; company: string; jobRole: string; postsMd: string },
      modelConfig: ModelConfigMap,
    ) =>
      requestJson<{
        skill: {
          projectWeight: number;
          baguWeight: number;
          styleTone: string;
          followupRules: string[];
          hotTopics: string[];
          questionExamples?: string[];
        };
        engine: 'stub' | 'openai_compatible';
        model: string;
      }>('/knowledge/skills/distill', {
        method: 'POST',
        body: payload,
        modelConfig,
        stage: 'resume_analysis',
      }),
    deleteSkill: (id: string) =>
      requestJson<{ deleted: boolean }>(`/knowledge/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  },
  jds: {
    list: () => requestJson<ListEnvelope<TargetJd>>('/target_jds'),
    create: (payload: { title: string; job_role: string; content_md: string }, opId: string) =>
      requestJson<{ item: TargetJd }>('/target_jds', { method: 'POST', body: payload, opId }),
    update: (id: string, payload: { title?: string; content_md?: string; job_role?: string }, opId: string) =>
      requestJson<{ item: TargetJd }>(`/target_jds/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: payload,
        opId,
      }),
    remove: (id: string, opId: string) =>
      requestJson<{ deleted: boolean }>(`/target_jds/${encodeURIComponent(id)}`, { method: 'DELETE', opId }),
  },
  radar: {
    list: (params: { channel?: string; q?: string; batch?: string; city?: string; page?: number }) => {
      const qs = new URLSearchParams();
      if (params.channel) qs.set('channel', params.channel);
      if (params.q) qs.set('q', params.q);
      if (params.batch) qs.set('batch', params.batch);
      if (params.city) qs.set('city', params.city);
      if (params.page) qs.set('page', String(params.page));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return requestJson<RadarPage>(`/radar/jobs${suffix}`);
    },
    refresh: (params: { channel?: string; q?: string; batch?: string; city?: string; page?: number }) =>
      requestJson<RadarPage>('/radar/refresh', { method: 'POST', body: params }),
    detail: (upstreamId: string, company: string) =>
      requestJson<RadarDetail>(
        `/radar/jobs/${encodeURIComponent(upstreamId)}?company=${encodeURIComponent(company)}`,
      ),
  },
  resumes: {
    list: () =>
      requestJson<
        ListEnvelope<{
          id: string;
          title: string;
          currentVersionId: string | null;
          sourceStorageKey: string | null;
          createdAt: string;
        }>
      >('/resumes'),
    create: (
      payload: {
        title: string;
        modules: ResumeModules;
        changeSummary?: string;
        source_storage_key?: string | null;
      },
      opId: string,
    ) =>
      requestJson<{
        resume: { id: string; title: string; current_version_id: string | null; created_at: string };
        version: {
          id: string;
          resumeId: string;
          versionNo: number;
          label: string;
          contentMd: string;
          modules: ResumeModules;
          changeSummary: string;
          lastAnalysisReport?: unknown;
          createdAt: string;
        };
        replayed: boolean;
      }>('/resumes', { method: 'POST', body: payload, opId }),
    get: (resumeId: string) =>
      requestJson<{
        resume: { id: string; title: string; currentVersionId: string | null; createdAt: string };
        versions: Array<{
          id: string;
          resumeId: string;
          versionNo: number;
          label: string;
          contentMd: string;
          modules: ResumeModules;
          changeSummary: string;
          lastAnalysisReport?: unknown;
          createdAt: string;
        }>;
      }>(`/resumes/${encodeURIComponent(resumeId)}`),
    rename: (resumeId: string, title: string) =>
      requestJson<{ resume: { id: string; title: string } }>(`/resumes/${encodeURIComponent(resumeId)}`, {
        method: 'PATCH',
        body: { title },
      }),
    remove: (resumeId: string) =>
      requestJson<{ deleted: boolean; id: string }>(`/resumes/${encodeURIComponent(resumeId)}`, {
        method: 'DELETE',
      }),
    extract: (markdown: string, modelConfig: ModelConfigMap, signal?: AbortSignal) =>
      requestJson<{
        modules: ResumeModules;
        contentMd: string;
        fallbackToExtras: boolean;
        issues: Array<{ path: string; message: string }>;
        engine: 'stub' | 'openai_compatible';
        model: string;
      }>('/resumes/extract', {
        method: 'POST',
        body: { markdown },
        modelConfig,
        stage: 'resume_analysis',
        signal,
      }),
    createVersion: (
      resumeId: string,
      payload: {
        modules: ResumeModules;
        changeSummary?: string;
        parentVersionId?: string | null;
        analysisMode?: string;
        targetJdText?: string;
        usedExemplarRag?: boolean;
        report?: unknown;
      },
      opId: string,
    ) =>
      requestJson<{
        version: {
          id: string;
          resumeId: string;
          versionNo: number;
          label: string;
          contentMd: string;
          modules: ResumeModules;
          changeSummary: string;
          lastAnalysisReport?: unknown;
          createdAt: string;
        };
        replayed: boolean;
      }>(`/resumes/${encodeURIComponent(resumeId)}/versions`, {
        method: 'POST',
        body: payload,
        opId,
      }),
    updateVersion: (
      resumeId: string,
      versionId: string,
      payload: {
        modules?: ResumeModules;
        lastAnalysisReport?: unknown;
        analysisMode?: string;
        targetJdText?: string;
        usedExemplarRag?: boolean;
      },
    ) =>
      requestJson<{
        version: {
          id: string;
          resumeId: string;
          versionNo: number;
          contentMd: string;
          modules: ResumeModules;
          lastAnalysisReport?: unknown;
        };
      }>(`/resumes/${encodeURIComponent(resumeId)}/versions/${encodeURIComponent(versionId)}`, {
        method: 'PATCH',
        body: payload,
      }),
    deleteVersion: (resumeId: string, versionId: string) =>
      requestJson<{
        deleted: boolean;
        resumeId: string;
        versionId: string;
        nextCurrentVersionId: string | null;
      }>(`/resumes/${encodeURIComponent(resumeId)}/versions/${encodeURIComponent(versionId)}`, {
        method: 'DELETE',
      }),
    recallExemplars: (
      resumeId: string,
      payload: {
        versionId: string;
        items: Array<{ moduleKey: string; itemId: string }>;
        jdId?: string | null;
        targetJdText?: string;
      },
      modelConfig: ModelConfigMap,
      signal?: AbortSignal,
    ) =>
      requestJson<{
        matches: Record<string, { exemplarIds: string[]; engine: 'bm25+vector' | 'bm25' | 'none' }>;
        totalHits: number;
        engine: 'bm25+vector' | 'bm25' | 'none';
        pendingVectors: number;
        durationMs: number;
      }>(`/resumes/${encodeURIComponent(resumeId)}/analyze/recall`, {
        method: 'POST',
        body: payload,
        modelConfig,
        stage: 'embedding',
        signal,
      }),
    analyzeGlobal: (
      resumeId: string,
      payload: {
        versionId: string;
        analysisMode: 'general' | 'jd_targeted';
        jdId?: string | null;
        targetJdText?: string;
      },
      opId: string,
      modelConfig: ModelConfigMap,
      signal?: AbortSignal,
    ) =>
      requestJson<{
        versionId: string;
        mode: 'general' | 'jd_targeted';
        engine: 'stub' | 'openai_compatible';
        model: string;
        report: {
          overallScore?: number;
          summary?: Array<{ moduleKey?: string; text?: string }>;
          strengths?: string[];
          gaps?: string[];
          rawText?: string;
        };
      }>(`/resumes/${encodeURIComponent(resumeId)}/analyze/global`, {
        method: 'POST',
        body: payload,
        opId,
        modelConfig,
        stage: 'resume_analysis',
        signal,
      }),
    analyzeItem: (
      resumeId: string,
      payload: {
        versionId: string;
        moduleKey: string;
        itemId: string;
        analysisMode: 'general' | 'jd_targeted';
        jdId?: string | null;
        targetJdText?: string;
        useExemplarRag: boolean;
        exemplarIds?: string[];
        exemplarSearchEngine?: 'bm25+vector' | 'bm25' | 'none';
      },
      opId: string,
      modelConfig: ModelConfigMap,
      signal?: AbortSignal,
    ) =>
      requestJson<{
        moduleKey: string;
        moduleLabel: string;
        itemId: string;
        itemTitle: string;
        engine: 'stub' | 'openai_compatible';
        model: string;
        suggestions?: DiffSuggestion[];
        suggestion: DiffSuggestion | null;
      }>(`/resumes/${encodeURIComponent(resumeId)}/analyze/section`, {
        method: 'POST',
        body: payload,
        opId,
        modelConfig,
        stage: 'resume_analysis',
        extraStages: ['embedding'],
        signal,
      }),
  },
  interviews: {
    list: () => requestJson<ListEnvelope<InterviewSession>>('/interviews'),
    create: (
      payload: {
        resumeVersionId: string;
        jdId?: string | null;
        targetJdText?: string;
        skillIds?: string[];
        sourceMode?: 'skill_project' | 'original_questions';
        originalQuestions?: string[];
        collectionName?: string;
        mode: 'strict' | 'practice';
        analysisMode?: 'general' | 'jd_targeted';
        jobRole?: string;
        questionCount: number;
        followupLimit: number;
      },
      opId: string,
    ) =>
      requestJson<{
        session: InterviewSession;
        questions: InterviewQuestionItem[];
        op_id: string;
        replayed: boolean;
      }>('/interviews', { method: 'POST', body: payload, opId }),
    get: (sid: string) =>
      requestJson<{
        session: InterviewSession;
        questions: InterviewQuestionItem[];
      }>(`/interviews/${encodeURIComponent(sid)}`),
    remove: (sid: string) =>
      requestJson<{ deleted: boolean; id: string }>(`/interviews/${encodeURIComponent(sid)}`, {
        method: 'DELETE',
      }),
    prepare: (sid: string, qid: string, opId: string, modelConfig: ModelConfigMap, mode?: 'strict' | 'practice') =>
      requestJson<{
        question: InterviewQuestionItem;
        engine?: string;
        baguSearchEngine?: string;
        op_id?: string;
        replayed?: boolean;
      }>(`/interviews/${encodeURIComponent(sid)}/questions/${encodeURIComponent(qid)}/prepare`, {
        method: 'POST',
        body: {},
        opId,
        modelConfig,
        stage: 'interviewer',
        extraStages: ['embedding'],
        interviewMode: mode,
      }),
    answer: (
      sid: string,
      qid: string,
      content: string,
      opId: string,
      modelConfig: ModelConfigMap,
      mode?: 'strict' | 'practice',
    ) =>
      requestJson<{
        action: 'FOLLOW_UP' | 'NEXT_QUESTION' | 'COMPLETED';
        fuseHit: boolean;
        followupText?: string;
        followupRound?: number;
        nextQuestionId?: string | null;
        question: InterviewQuestionItem;
        op_id: string;
        replayed?: boolean;
      }>(`/interviews/${encodeURIComponent(sid)}/answer`, {
        method: 'POST',
        body: { question_id: qid, content },
        opId,
        modelConfig,
        stage: 'interviewer',
        interviewMode: mode,
      }),
    skip: (sid: string, qid: string, opId: string, mode?: 'strict' | 'practice') =>
      requestJson<{
        action?: 'NEXT_QUESTION' | 'COMPLETED';
        nextQuestionId?: string | null;
        question: InterviewQuestionItem;
      }>(`/interviews/${encodeURIComponent(sid)}/skip`, {
        method: 'POST',
        body: { question_id: qid },
        opId,
        interviewMode: mode,
      }),
    viewAnalysis: (sid: string, qid: string, mode?: 'strict' | 'practice') =>
      requestJson<{
        questionId: string;
        practiceFlags: PracticeFlag[];
        baguChunk: {
          id: string;
          title: string;
          category: string;
          contentMd: string;
          sourceDoc: string | null;
        } | null;
        analysisPack?: {
          questionStyle: QuestionStyle;
          keyPoints: string[];
          referenceAnswerMd: string;
          linkedBaguTopics: LinkedBaguEvalItem[];
        } | null;
      }>(`/interviews/${encodeURIComponent(sid)}/questions/${encodeURIComponent(qid)}/analysis`, {
        interviewMode: mode,
      }),
  },
  evaluations: {
    evaluateQuestion: (sid: string, qid: string, opId: string, modelConfig: ModelConfigMap) =>
      requestJson<{
        questionId: string;
        evalResult: QuestionEvalResult;
        engine?: string;
        op_id: string;
        replayed?: boolean;
      }>(`/evaluations/${encodeURIComponent(sid)}/questions/${encodeURIComponent(qid)}`, {
        method: 'POST',
        body: {},
        opId,
        modelConfig,
        stage: 'evaluator',
      }),
    finalize: (sid: string, opId: string) =>
      requestJson<
        | {
            status: 'partial';
            sessionId: string;
            missing_question_ids: string[];
          }
        | {
            status: 'ok';
            sessionId: string;
            overallScore: number;
            rawScore: number;
            maxScore: number;
            recommendedMistakeIds: string[];
          }
      >(`/evaluations/${encodeURIComponent(sid)}/finalize`, {
        method: 'POST',
        body: {},
        opId,
      }),
    get: (sid: string) =>
      requestJson<{
        session: InterviewSession;
        questions: InterviewQuestionItem[];
      }>(`/evaluations/${encodeURIComponent(sid)}`),
  },
  mistakes: {
    list: () => requestJson<ListEnvelope<unknown>>('/mistakes'),
    commitBatch: (
      payload: { question_ids?: string[]; session_id?: string; items?: unknown[] },
      opId: string,
    ) => requestJson<unknown>('/mistakes/batch', { method: 'POST', body: payload, opId }),
    updateMastery: (id: string, masteryStatus: string, opId: string) =>
      requestJson<unknown>(`/mistakes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { mastery_status: masteryStatus },
        opId,
      }),
    remove: (id: string, opId: string) =>
      requestJson<void>(`/mistakes/${encodeURIComponent(id)}`, { method: 'DELETE', opId }),
  },
  storage: {
    upload: (file: File, opId: string) => {
      const form = new FormData();
      form.append('file', file);
      form.append('op_id', opId);
      return fetch(`${API_BASE}/storage/upload`, {
        method: 'POST',
        headers: { ...clientHeaders(), 'X-Op-ID': opId },
        body: form,
      }).then(async (res) => {
        if (!res.ok) throw await parseError(res);
        return (await res.json()) as { storage_key: string };
      });
    },
  },
  parse: {
    visionOcr: (payload: VisionOcrPayload, opId: string, modelConfig: ModelConfigMap) =>
      requestJson<{ markdown: string; structured?: boolean }>('/parse/vision-ocr', {
        method: 'POST',
        body: payload,
        opId,
        modelConfig,
        stage: 'vision_ocr',
      }),
  },
  audio: {
    speech: (
      payload: { text: string; voice?: string; speed?: number; format?: 'mp3' | 'wav' | 'pcm' | 'opus'; style?: string },
      modelConfig: ModelConfigMap | null,
    ) =>
      requestJson<{
        audio_base64: string;
        content_type: string;
        bytes: number;
        model: string;
        engine: 'openai_compatible' | 'dashscope_native';
      }>('/audio/speech', { method: 'POST', body: payload, modelConfig, stage: 'tts' }),
    transcribe: async (
      file: Blob,
      options: { filename?: string; language?: 'auto' | 'zh' | 'en'; modelConfig: ModelConfigMap | null; signal?: AbortSignal },
    ) => {
      const headers: Record<string, string> = { ...clientHeaders() };
      const llmConfig = encodeLlmConfig(options.modelConfig ?? null, 'asr');
      if (llmConfig) headers['X-LLM-Config'] = llmConfig;
      const form = new FormData();
      form.append('file', file, options.filename ?? 'answer.webm');
      if (options.language && options.language !== 'auto') form.append('language', options.language);
      const res = await fetch(`${API_BASE}/audio/transcriptions`, {
        method: 'POST',
        headers,
        body: form,
        signal: options.signal,
      });
      if (!res.ok) throw await parseError(res);
      return (await res.json()) as { text: string; model: string; engine: string };
    },
  },
};

export interface CopilotActionEvent {
  type: 'refresh_mistakes' | 'refresh_persona' | 'refresh_exemplars' | 'propose_resume_diff';
  detail?: Record<string, unknown>;
}

export interface CopilotToolStartEvent {
  id: string;
  name: string;
  label: string;
}

export interface CopilotToolEndEvent {
  id: string;
  name: string;
  label: string;
  durationMs: number;
  ok: boolean;
  result: string;
}

export interface CopilotStreamHandlers {
  onDelta: (text: string) => void;
  onTool?: (tool: { id?: string; name: string; label: string }) => void;
  onToolStart?: (tool: CopilotToolStartEvent) => void;
  onToolEnd?: (tool: CopilotToolEndEvent) => void;
  onAction?: (action: CopilotActionEvent) => void;
  onDone: (fullText: string) => void;
  onLocked: (message: string) => void;
  onError: (err: ApiError) => void;
}

/** 常驻助手走 SSE；携带 copilot + embedding 槽位以支持八股双路 RAG 与资产工具调用，实战锁态由服务端裁决 */
export async function streamCopilot(
  payload: unknown,
  modelConfig: ModelConfigMap,
  handlers: CopilotStreamHandlers,
  options?: { signal?: AbortSignal; interviewMode?: 'strict' | 'practice' },
): Promise<void> {
  const headers: Record<string, string> = {
    ...clientHeaders(),
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (options?.interviewMode) headers['X-Interview-Mode'] = options.interviewMode;
  const llmConfig = encodeLlmConfig(modelConfig, 'copilot', ['embedding']);
  if (llmConfig) headers['X-LLM-Config'] = llmConfig;

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/copilot/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: options?.signal,
    });
  } catch (err) {
    handlers.onError(new ApiError(0, 'NETWORK_ERROR', (err as Error).message, true));
    return;
  }

  if (res.status === 403) {
    const err = await parseError(res);
    handlers.onLocked(err.message || '当前处于实战模式考场，专业知识答疑已锁定');
    return;
  }
  if (!res.ok || !res.body) {
    handlers.onError(await parseError(res));
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
      if (!dataLine) continue;
      const raw = dataLine.slice(5).trim();
      if (raw === '[DONE]') {
        handlers.onDone(full);
        return;
      }
      try {
        const evt = JSON.parse(raw) as {
          delta?: string;
          locked?: boolean;
          message?: string;
          tool?: { id?: string; name: string; label: string };
          tool_start?: CopilotToolStartEvent;
          tool_end?: CopilotToolEndEvent;
          action?: CopilotActionEvent;
        };
        if (evt.locked) {
          handlers.onLocked(evt.message ?? '专业知识答疑已锁定');
          return;
        }
        if (evt.tool_start?.id) {
          handlers.onToolStart?.(evt.tool_start);
        }
        if (evt.tool?.label) {
          handlers.onTool?.(evt.tool);
        }
        if (evt.tool_end?.id) {
          handlers.onToolEnd?.(evt.tool_end);
        }
        if (evt.action?.type) {
          handlers.onAction?.(evt.action);
        }
        if (evt.delta) {
          full += evt.delta;
          handlers.onDelta(evt.delta);
        }
      } catch {
        // 忽略无法解析的心跳帧
      }
    }
  }
  handlers.onDone(full);
}
