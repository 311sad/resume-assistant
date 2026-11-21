/**
 * 写幂等：op_id 先插后执行 + result_json 回放（系统架构设计文档.md 3.5 / 第七节）。
 * 运行时无关——本模块只依赖一个注入的存储接口，PG 实现放 functions/_shared/db_ops.ts。
 *
 * 语义：
 *   1. 同一 (client_id, op_id) 只允许一次真实写；
 *   2. 已 done 的 op 直接回放 result_json，**不二次调用模型、不二次计费**；
 *   3. pending 且新鲜 = 另一次请求正在执行 → 409 OP_ALREADY_APPLIED；
 *      pending 且超过 STALE_PENDING_MS = 上一次执行中途崩溃 → 按同一 op_id 续跑；
 *   4. failed 的 op 允许重试，复用同一行而不是新起 op_id（确定性 op_id 才能命中）。
 */

export type OpStatus = 'pending' | 'done' | 'failed';

export interface OpRecord {
  client_id: string;
  op_id: string;
  kind: string;
  status: OpStatus;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result_json: any | null;
  created_at: number;
  updated_at: number;
}

export interface OpStore {
  /** INSERT ... ON CONFLICT DO NOTHING：占坑成功返回 null，已被占则返回既有行 */
  insertPending(op: { client_id: string; op_id: string; kind: string }): Promise<OpRecord | null>;
  /**
   * 原子抢占 failed 或陈旧 pending 的续跑权（防止并发重试双执行）：
   * 仅当当前行仍为 failed 或 updated_at < staleBeforeMs 时翻回 pending 并刷新 updated_at，返回 true。
   */
  claimRetry(clientId: string, opId: string, staleBeforeMs: number): Promise<boolean>;
  get(clientId: string, opId: string): Promise<OpRecord | null>;
  markDone(clientId: string, opId: string, resultJson: unknown): Promise<void>;
  markFailed(clientId: string, opId: string, detail: unknown): Promise<void>;
}

export interface IdempotentContext {
  client_id: string;
  op_id: string;
  kind: string;
  /** 服务端内部字段，供业务层区分续跑/首发，不参与幂等判定 */
  resumed: boolean;
}

export interface IdempotentResult<T> {
  op_id: string;
  /** true 表示本次请求未产生新的写与模型调用，只返回了首次执行的结果 */
  replayed: boolean;
  resumed: boolean;
  result: T;
}

/** 与 functions 层共用的错误码，见第五节 API 契约 */
export class OpConflictError extends Error {
  readonly status = 409;
  readonly code = 'OP_ALREADY_APPLIED';
  readonly retryable = false;

  constructor(opId: string) {
    super(`op_id ${opId} 正在执行中，请勿重复提交同一操作`);
    this.name = 'OpConflictError';
  }
}

/** pending 超过这个时长视为上一次执行已崩溃，允许按同一 op_id 续跑 */
export const STALE_PENDING_MS = 60_000;

export async function runIdempotent<T>(
  store: OpStore,
  op: { client_id: string; op_id: string; kind: string },
  execute: (ctx: IdempotentContext) => Promise<T>,
  now: () => number = () => Date.now(),
): Promise<IdempotentResult<T>> {
  const existing = await store.insertPending(op);
  const resumed = Boolean(existing);

  if (existing) {
    if (existing.status === 'done') {
      return { op_id: op.op_id, replayed: true, resumed: false, result: existing.result_json as T };
    }
    const staleBeforeMs = now() - STALE_PENDING_MS;
    if (existing.status === 'pending' && existing.updated_at >= staleBeforeMs) {
      throw new OpConflictError(op.op_id);
    }
    // 原子抢占续跑权：并发重试中只有胜出者能进入 execute，其余直接 409
    const claimed = await store.claimRetry(op.client_id, op.op_id, staleBeforeMs);
    if (!claimed) {
      const latest = await store.get(op.client_id, op.op_id);
      if (latest?.status === 'done') {
        return { op_id: op.op_id, replayed: true, resumed: false, result: latest.result_json as T };
      }
      throw new OpConflictError(op.op_id);
    }
  }

  let result: T;
  try {
    result = await execute({ ...op, resumed });
  } catch (err) {
    await store.markFailed(op.client_id, op.op_id, describeError(err));
    throw err;
  }
  await store.markDone(op.client_id, op.op_id, result);
  return { op_id: op.op_id, replayed: false, resumed, result };
}

export function describeError(err: unknown): { message: string; code?: string; retryable?: boolean } {
  if (err instanceof Error) {
    const withCode = err as Error & { code?: string; retryable?: boolean };
    return { message: withCode.message, code: withCode.code, retryable: withCode.retryable };
  }
  return { message: String(err) };
}

/** 确定性 op_id：同一逻辑写操作连点或断网重试必须落到同一条记录 */
export function deterministicOpId(prefix: string, ...parts: Array<string | number>): string {
  return [prefix, ...parts].join(':');
}
