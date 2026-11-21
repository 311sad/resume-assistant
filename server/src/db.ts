/**
 * PostgreSQL 连接与 op_id 幂等表实现。
 *
 * 只在这里碰 node-postgres：handlers 与 _shared 都不知道数据库存在，
 * 上云时把本文件换成平台 SDK 实现即可，业务代码不动。
 */

import pg from 'pg';
import type { OpRecord, OpStore } from '../../functions/_shared/ops.ts';

const { Pool } = pg;

export interface Db {
  pool: pg.Pool;
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  exec(sql: string, params?: unknown[]): Promise<number>;
  /** 状态迁移必须在事务内、模型调用在事务外（第七节第 3 条） */
  tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createDb(databaseUrl: string, max = 8): Db {
  const pool = new Pool({ connectionString: databaseUrl, max });
  pool.on('error', (err) => console.error('[pg] 空闲连接异常：', err.message));
  return {
    pool,
    async query(sql, params) {
      const res = await pool.query(sql, params as unknown[] | undefined);
      return res.rows;
    },
    async exec(sql, params) {
      const res = await pool.query(sql, params as unknown[] | undefined);
      return res.rowCount ?? 0;
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

const OP_COLUMNS = 'client_id, op_id, kind, status, result_json, created_at, updated_at';

function toOpRecord(row: Record<string, unknown>): OpRecord {
  return {
    client_id: String(row.client_id),
    op_id: String(row.op_id),
    kind: String(row.kind),
    status: (row.status === 'done' || row.status === 'failed' ? row.status : 'pending') as OpRecord['status'],
    result_json: row.result_json ?? null,
    created_at: new Date(String(row.created_at)).getTime(),
    updated_at: new Date(String(row.updated_at)).getTime(),
  };
}

/**
 * 先插后执行：INSERT ... ON CONFLICT DO NOTHING 占坑，占不到就把既有行交回上层回放。
 * result_json 存首次执行结果，重放时不再调用模型、不再计费。
 */
export function createPgOpStore(db: Db): OpStore {
  return {
    async insertPending(op) {
      const inserted = await db.query<Record<string, unknown>>(
        `INSERT INTO client_ops (client_id, op_id, kind, status)
         VALUES ($1, $2, $3, 'pending')
         ON CONFLICT (client_id, op_id) DO NOTHING
         RETURNING ${OP_COLUMNS}`,
        [op.client_id, op.op_id, op.kind],
      );
      if (inserted.length > 0) return null;
      const existing = await db.query<Record<string, unknown>>(
        `SELECT ${OP_COLUMNS} FROM client_ops WHERE client_id = $1 AND op_id = $2`,
        [op.client_id, op.op_id],
      );
      // 极端情况：查不到说明行被清理任务删了，按占坑成功继续执行而不是报错
      return existing[0] ? toOpRecord(existing[0]) : null;
    },
    async claimRetry(clientId, opId, staleBeforeMs) {
      const updated = await db.exec(
        `UPDATE client_ops
            SET status = 'pending', updated_at = NOW()
          WHERE client_id = $1
            AND op_id = $2
            AND (
              status = 'failed'
              OR (status = 'pending' AND updated_at < to_timestamp($3 / 1000.0))
            )`,
        [clientId, opId, staleBeforeMs],
      );
      return updated > 0;
    },
    async get(clientId, opId) {
      const rows = await db.query<Record<string, unknown>>(
        `SELECT ${OP_COLUMNS} FROM client_ops WHERE client_id = $1 AND op_id = $2`,
        [clientId, opId],
      );
      return rows[0] ? toOpRecord(rows[0]) : null;
    },
    async markDone(clientId, opId, resultJson) {
      await db.exec(
        `UPDATE client_ops
            SET status = 'done', result_json = $3::jsonb, updated_at = NOW()
          WHERE client_id = $1 AND op_id = $2`,
        [clientId, opId, JSON.stringify(resultJson ?? null)],
      );
    },
    async markFailed(clientId, opId, detail) {
      await db.exec(
        `UPDATE client_ops
            SET status = 'failed', result_json = $3::jsonb, updated_at = NOW()
          WHERE client_id = $1 AND op_id = $2`,
        [clientId, opId, JSON.stringify({ failed: detail ?? null })],
      );
    },
  };
}

/** 清理超过 TTL 的幂等记录：本地演示不需要长期审计 */
export async function pruneOps(db: Db, ttlHours = 24): Promise<number> {
  return db.exec(
    `DELETE FROM client_ops WHERE created_at < NOW() - ($1 || ' hours')::interval`,
    [String(ttlHours)],
  );
}
