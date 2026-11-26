/**
 * HTTP 契约层：请求/响应结构、错误码与状态映射。运行时无关。
 *
 * 口径来源：系统架构设计文档.md 第五节
 *  - 前缀 /api/v1，所有请求必须带 X-Client-ID；
 *  - 错误码固定：400 CLIENT_ID_INVALID / 403 STRICT_MODE_FORBIDDEN / 409 OP_ALREADY_APPLIED
 *    / 429 RATE_LIMITED / 504 LLM_TIMEOUT；
 *  - 只有 retryable=true 的错误才允许携带同一 op_id 自动重试（第七节）。
 */

import { LlmError } from './llm_router.ts';
import { OpConflictError } from './ops.ts';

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
  | 'INTERNAL_ERROR';

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    /** 前端据此决定是否自动重试，缺省按不可重试处理 */
    retryable: boolean;
    detail?: unknown;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
  readonly detail?: unknown;

  constructor(
    code: ApiErrorCode,
    message: string,
    options?: { status?: number; retryable?: boolean; detail?: unknown },
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = options?.status ?? STATUS_BY_CODE[code];
    this.retryable = options?.retryable ?? code === 'RATE_LIMITED';
    this.detail = options?.detail;
  }
}

const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  CLIENT_ID_INVALID: 400,
  VALIDATION_FAILED: 400,
  STRICT_MODE_FORBIDDEN: 403,
  NOT_FOUND: 404,
  ROUTE_NOT_FOUND: 404,
  CONFLICT_STATE: 409,
  OP_ALREADY_APPLIED: 409,
  RATE_LIMITED: 429,
  LLM_TIMEOUT: 504,
  LLM_UPSTREAM_ERROR: 502,
  LLM_CONFIG_INVALID: 400,
  STORAGE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export function toErrorBody(err: unknown): { status: number; body: ApiErrorBody } {
  if (err instanceof ApiError) {
    return {
      status: err.status,
      body: { error: { code: err.code, message: err.message, retryable: err.retryable, detail: err.detail } },
    };
  }
  if (err instanceof OpConflictError) {
    return {
      status: 409,
      body: { error: { code: 'OP_ALREADY_APPLIED', message: err.message, retryable: false } },
    };
  }
  if (err instanceof LlmError) {
    const code: ApiErrorCode =
      err.code === 'LLM_TIMEOUT'
        ? 'LLM_TIMEOUT'
        : err.code === 'RATE_LIMITED'
          ? 'RATE_LIMITED'
          : err.code === 'LLM_CONFIG_INVALID'
            ? 'LLM_CONFIG_INVALID'
            : err.code === 'VALIDATION_FAILED'
              ? 'VALIDATION_FAILED'
              : 'LLM_UPSTREAM_ERROR';
    return { status: err.status, body: { error: { code, message: err.message, retryable: err.retryable } } };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message, retryable: false } } };
}

/** 演示级匿名工作区 ID：UUID 或 'cid-xxx'；'public' 是公共种子库归属，不能当写作用身份 */
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{6,120}$/;

export function requireClientId(headers: Record<string, string>): string {
  const raw = headers['x-client-id'] ?? headers['X-Client-ID'];
  if (!raw) {
    throw new ApiError('CLIENT_ID_INVALID', '缺少 X-Client-ID 请求头：所有读写都要有工作区身份');
  }
  const value = raw.trim();
  if (!CLIENT_ID_RE.test(value)) {
    throw new ApiError('CLIENT_ID_INVALID', `X-Client-ID 格式不合法：长度 6-120，仅允许字母数字与 -_`);
  }
  if (value.toLowerCase() === 'public') {
    throw new ApiError('CLIENT_ID_INVALID', 'public 为公共种子库保留身份，不能作为写作用户');
  }
  return value;
}

export interface ApiRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** 去掉 /api/v1 前缀后的路径，如 /interviews/abc/questions/def/prepare */
  path: string;
  query: Record<string, string>;
  /** 键统一小写，值统一字符串 */
  headers: Record<string, string>;
  body: unknown;
  /** dispatcher 解析后的路径参数 */
  params: Record<string, string>;
  /** multipart 上传的文件，由适配器解析；其余端点恒为空 */
  files?: UploadedFile[];
}

export interface UploadedFile {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** SSE 等非 JSON 响应：适配器直接写出这些帧 */
  stream?: AsyncIterable<string>;
}

export function jsonOk(body: unknown, status = 200): ApiResponse {
  return { status, body };
}

export function header(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** 面试模式：严格模式由服务端锁死练习态入口，前端绕过也拿不到答案（第七节第 4 条） */
export function requireMode(headers: Record<string, string>): 'practice' | 'strict' {
  const raw = (header(headers, 'x-interview-mode') ?? 'practice').trim().toLowerCase();
  if (raw !== 'practice' && raw !== 'strict') {
    throw new ApiError('VALIDATION_FAILED', `X-Interview-Mode 只接受 practice | strict，收到 ${raw}`);
  }
  return raw;
}

/** 严格模式下写练习标记（跳过解析/求助助手）一律拒绝，返回 403 而不是静默忽略 */
export function assertPracticeAllowed(mode: 'practice' | 'strict', action: string): void {
  if (mode === 'strict') {
    throw new ApiError(
      'STRICT_MODE_FORBIDDEN',
      `实战模式不开放「${action}」：该操作会写入练习标记，属于练习模式能力`,
      { status: 403, detail: { mode, action } },
    );
  }
}

/* --------------------------------------------------------------- 路由表工具 */

export interface RouteMatch {
  handler: string;
  params: Record<string, string>;
}

export interface CompiledRoute {
  method: ApiRequest['method'];
  pattern: string;
  regex: RegExp;
  keys: string[];
}

export function compileRoute(method: ApiRequest['method'], pattern: string): CompiledRoute {
  const keys: string[] = [];
  const source = pattern
    .split('/')
    .map((seg) => {
      if (!seg.startsWith(':')) return escapeRegex(seg);
      keys.push(seg.slice(1));
      return '([^/]+)';
    })
    .join('/');
  return { method, pattern, regex: new RegExp(`^${source}$`), keys };
}

export function matchRoute(route: CompiledRoute, request: ApiRequest): RouteMatch | null {
  const hit = request.path.match(route.regex);
  if (!hit) return null;
  const params: Record<string, string> = {};
  route.keys.forEach((key, i) => {
    params[key] = decodeURIComponent(hit[i + 1] ?? '');
  });
  return { handler: route.pattern, params };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 分页与 topK 的边界钳制：越界只收窄不报错，避免前端一次误传打挂服务 */
export function readIntParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError('VALIDATION_FAILED', `字段 ${field} 必填且必须是字符串`, { detail: { field } });
  }
  return value.trim();
}

export function readBodyObject(body: unknown): Record<string, unknown> {
  if (body === null || body === undefined) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError('VALIDATION_FAILED', '请求体必须是 JSON 对象');
  }
  return body as Record<string, unknown>;
}

/** 统一读取幂等键：优先 X-Op-ID / op-id 请求头，其次请求体 op_id（兼容架构书第五节与前端客户端） */
export function readOpId(headers: Record<string, string>, body?: Record<string, unknown>): string | null {
  const fromHeader = (header(headers, 'x-op-id') ?? header(headers, 'op-id') ?? '').trim();
  if (fromHeader) return fromHeader;
  const rawBody = body?.op_id ?? body?.opId;
  if (typeof rawBody === 'string' && rawBody.trim()) return rawBody.trim();
  return null;
}
