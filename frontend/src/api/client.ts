import { getOrCreateClientId } from '../stores/workspace';
import {
  BaguChunk,
  ExemplarChunk,
  InterviewSkill,
  ModelConfigMap,
  ModelStageKey,
  TargetJd,
  UserPersona,
} from '../types';

const API_BASE = '/api/v1';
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

  constructor(status: number, code: ApiErrorCode, message: string, retryable: boolean) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function newOpId(prefix = 'op'): string {
  const cryptoObj = window.crypto as Crypto | undefined;
  const rand = cryptoObj?.randomUUID
    ? cryptoObj.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}:${rand}`;
}

/** 仅编码当前阶段（+ default 兜底槽位），避免把全部 7 个阶段的 API Key 打包发往无关接口 */
function encodeLlmConfig(config: ModelConfigMap | null, stage?: ModelStageKey): string | null {
  if (!config) return null;
  const subset: Partial<ModelConfigMap> = stage
    ? stage === 'default'
      ? { default: config.default }
      : { default: config.default, [stage]: config[stage] }
    : config;
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(subset));
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  } catch {
    return null;
  }
}

/** 站点探测：后端未部署时前端整体回落本地演示模式，不阻断任何交互 */
let backendProbe: Promise<boolean> | null = null;

export function probeBackend(): Promise<boolean> {
  if (!backendProbe) {
    backendProbe = fetch(`${API_BASE}/health`)
      .then((res) => res.ok)
      .catch(() => false);
  }
  return backendProbe;
}

export function resetBackendProbe(): void {
  backendProbe = null;
}

export function isBackendLive(): Promise<boolean> {
  return probeBackend();
}

function clientHeaders(): Record<string, string> {
  return { 'X-Client-ID': getOrCreateClientId() };
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  opId?: string;
  modelConfig?: ModelConfigMap | null;
  stage?: ModelStageKey;
  interviewMode?: 'strict' | 'practice';
  signal?: AbortSignal;
}

async function parseError(res: Response): Promise<ApiError> {
  let raw: {
    error?: { code?: string; message?: string; retryable?: boolean };
    code?: string;
    message?: string;
    retryable?: boolean;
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
  return new ApiError(res.status, code, errObj.message ?? `请求失败（HTTP ${res.status}）`, retryable);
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
  const llmConfig = encodeLlmConfig(options.modelConfig ?? null, options.stage);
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
    if (lastError.retryable && attempt < maxAttempts) {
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
    }) =>
      requestJson<{
        ok: boolean;
        latencyMs: number;
        endpoint: string;
        model: string;
        kind: string;
      }>('/models/test', {
        method: 'POST',
        body: payload,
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
  resumes: {
    list: () => requestJson<ListEnvelope<unknown>>('/resumes'),
    create: (payload: unknown, opId: string) =>
      requestJson<unknown>('/resumes', { method: 'POST', body: payload, opId }),
    get: (resumeId: string) => requestJson<unknown>(`/resumes/${encodeURIComponent(resumeId)}`),
    createVersion: (resumeId: string, payload: unknown, opId: string) =>
      requestJson<unknown>(`/resumes/${encodeURIComponent(resumeId)}/versions`, {
        method: 'POST',
        body: payload,
        opId,
      }),
    analyzeGlobal: (resumeId: string, payload: unknown, opId: string, modelConfig: ModelConfigMap) =>
      requestJson<unknown>(`/resumes/${encodeURIComponent(resumeId)}/analyze/global`, {
        method: 'POST',
        body: payload,
        opId,
        modelConfig,
        stage: 'resume_analysis',
      }),
    analyzeItem: (resumeId: string, payload: unknown, opId: string, modelConfig: ModelConfigMap) =>
      requestJson<unknown>(`/resumes/${encodeURIComponent(resumeId)}/analyze/section`, {
        method: 'POST',
        body: payload,
        opId,
        modelConfig,
        stage: 'resume_analysis',
      }),
  },
  interviews: {
    create: (payload: unknown, opId: string) =>
      requestJson<unknown>('/interviews', { method: 'POST', body: payload, opId }),
    get: (sid: string) => requestJson<unknown>(`/interviews/${encodeURIComponent(sid)}`),
    prepare: (sid: string, qid: string, opId: string, modelConfig: ModelConfigMap, mode?: 'strict' | 'practice') =>
      requestJson<unknown>(`/interviews/${encodeURIComponent(sid)}/questions/${encodeURIComponent(qid)}/prepare`, {
        method: 'POST',
        body: {},
        opId,
        modelConfig,
        stage: 'interviewer',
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
      requestJson<unknown>(`/interviews/${encodeURIComponent(sid)}/answer`, {
        method: 'POST',
        body: { question_id: qid, content },
        opId,
        modelConfig,
        stage: 'interviewer',
        interviewMode: mode,
      }),
    skip: (sid: string, qid: string, opId: string, mode?: 'strict' | 'practice') =>
      requestJson<unknown>(`/interviews/${encodeURIComponent(sid)}/skip`, {
        method: 'POST',
        body: { question_id: qid },
        opId,
        interviewMode: mode,
      }),
    viewAnalysis: (sid: string, qid: string, mode?: 'strict' | 'practice') =>
      requestJson<unknown>(`/interviews/${encodeURIComponent(sid)}/questions/${encodeURIComponent(qid)}/analysis`, {
        interviewMode: mode,
      }),
  },
  evaluations: {
    evaluateQuestion: (sid: string, qid: string, opId: string, modelConfig: ModelConfigMap) =>
      requestJson<unknown>(`/evaluations/${encodeURIComponent(sid)}/questions/${encodeURIComponent(qid)}`, {
        method: 'POST',
        body: {},
        opId,
        modelConfig,
        stage: 'evaluator',
      }),
    finalize: (sid: string, opId: string) =>
      requestJson<unknown>(`/evaluations/${encodeURIComponent(sid)}/finalize`, {
        method: 'POST',
        body: {},
        opId,
      }),
    get: (sid: string) => requestJson<unknown>(`/evaluations/${encodeURIComponent(sid)}`),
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
      requestJson<{ markdown: string }>('/parse/vision-ocr', {
        method: 'POST',
        body: payload,
        opId,
        modelConfig,
        stage: 'vision_ocr',
      }),
  },
};

export interface CopilotStreamHandlers {
  onDelta: (text: string) => void;
  onDone: (fullText: string) => void;
  onLocked: (message: string) => void;
  onError: (err: ApiError) => void;
}

/** 常驻助手走 SSE；实战模式锁态由服务端裁决，前端只呈现 */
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
  const llmConfig = encodeLlmConfig(modelConfig, 'copilot');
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
        const evt = JSON.parse(raw) as { delta?: string; locked?: boolean; message?: string };
        if (evt.locked) {
          handlers.onLocked(evt.message ?? '专业知识答疑已锁定');
          return;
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
