/**
 * Qoder Sites 托管数据库（Supabase 风格查询接口）的最小封装。
 * 业务仓储只依赖本文件的 Query 结构；本地 Node 版仍走 server/src/db.ts 的原始 SQL 实现。
 */

import { ApiError } from '../_shared/http.ts';

export type Row = Record<string, unknown>;

export interface DbError {
  code?: string;
  status?: number;
  message?: string;
}

export interface DbResult<T> {
  data: T;
  error: DbError | null;
  count?: number | null;
}

export interface Query extends PromiseLike<DbResult<Row[] | Row | null>> {
  select(columns?: string, options?: { count?: 'exact' }): Query;
  insert(values: Row | Row[]): Query;
  insertIfAbsent(values: Row, options: { onConflict: string }): Query;
  update(values: Row): Query;
  delete(): Query;
  eq(column: string, value: unknown): Query;
  neq(column: string, value: unknown): Query;
  in(column: string, values: unknown[]): Query;
  is(column: string, value: null | boolean): Query;
  not(column: string, operator: string, value: unknown): Query;
  gt(column: string, value: unknown): Query;
  lt(column: string, value: unknown): Query;
  lte(column: string, value: unknown): Query;
  like(column: string, pattern: string): Query;
  order(column: string, options?: { ascending?: boolean }): Query;
  limit(count: number): Query;
  range(from: number, to: number): Query;
  maybeSingle(): Promise<DbResult<Row | null>>;
  single(): Promise<DbResult<Row>>;
}

export interface DataClient {
  from(table: string): Query;
}

export function dbFailure(action: string, error: DbError | null): ApiError {
  const status = error?.status && error.status >= 400 && error.status < 600 ? 503 : 503;
  return new ApiError('INTERNAL_ERROR', `数据${action}失败`, {
    status,
    retryable: true,
    detail: { operation: action, code: error?.code ?? 'unknown' },
  });
}

export function asRows(value: Row[] | Row | null): Row[] {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

/** 读多行：任何 provider 错误统一收敛成应用安全错误，不透出 SQL/凭据/原始报文 */
export async function readRows(query: Query, action = '读取'): Promise<Row[]> {
  const result = await query;
  if (result.error) throw dbFailure(action, result.error);
  return asRows(result.data);
}

export async function readOne(query: Query, action = '读取'): Promise<Row | null> {
  const result = await query;
  if (result.error) throw dbFailure(action, result.error);
  const rows = asRows(result.data);
  return rows[0] ?? null;
}

export async function writeRows(query: Query, action = '写入'): Promise<Row[]> {
  const result = await query;
  if (result.error) throw dbFailure(action, result.error);
  return asRows(result.data);
}

export async function exactCount(query: Query, action = '统计'): Promise<number> {
  const result = await query;
  if (result.error) throw dbFailure(action, result.error);
  return typeof result.count === 'number' && Number.isSafeInteger(result.count) && result.count >= 0
    ? result.count
    : 0;
}

export function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? fallback : String(value);
}

export function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function number(value: unknown, fallback = 0): number {
  const n = numberOrNull(value);
  return n === null ? fallback : n;
}

export function truthy(value: unknown): boolean {
  return value === true;
}

export function jsonArray(value: unknown): string[] {
  return Array.isArray(value) ? (value as string[]) : [];
}

export function jsonObject<T>(value: unknown, fallback: T): T {
  return value && typeof value === 'object' ? (value as T) : fallback;
}

/** 数字分数统一以 text 存储（平台迁移不支持 double precision） */
export function scoreText(value: number | null | undefined): string | null {
  return value === null || value === undefined || !Number.isFinite(value) ? null : String(value);
}
