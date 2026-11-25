/** 写幂等存储（托管数据库）：先插后执行 + result_json 回放 */

import type { OpRecord, OpStore, OpStatus } from '../_shared/ops.ts';
import { readOne, readRows, text, writeRows, type Row, type DataClient } from './db.ts';

const OP_COLUMNS = 'client_id,op_id,kind,status,result_json,created_at,updated_at';
const nowIso = () => new Date().toISOString();

function toOp(row: Row): OpRecord {
  const status = text(row.status) as OpStatus;
  return {
    client_id: text(row.client_id),
    op_id: text(row.op_id),
    kind: text(row.kind),
    status: status === 'done' || status === 'failed' ? status : 'pending',
    result_json: row.result_json ?? null,
    created_at: Date.parse(text(row.created_at)) || 0,
    updated_at: Date.parse(text(row.updated_at)) || 0,
  };
}

export function createSitesOpStore(db: DataClient): OpStore {
  return {
    async insertPending(op) {
      const inserted = await writeRows(
        db
          .from('client_ops')
          .insertIfAbsent(
            { client_id: op.client_id, op_id: op.op_id, kind: op.kind, status: 'pending' },
            { onConflict: 'client_id,op_id' },
          )
          .select(OP_COLUMNS),
      );
      if (inserted[0]) return null;
      const existing = await readOne(
        db.from('client_ops').select(OP_COLUMNS).eq('client_id', op.client_id).eq('op_id', op.op_id),
      );
      return existing ? toOp(existing) : null;
    },

    async claimRetry(clientId, opId, staleBeforeMs) {
      const failed = await writeRows(
        db
          .from('client_ops')
          .update({ status: 'pending', updated_at: nowIso() })
          .eq('client_id', clientId)
          .eq('op_id', opId)
          .eq('status', 'failed')
          .select('op_id'),
      );
      if (failed.length > 0) return true;
      const stale = await writeRows(
        db
          .from('client_ops')
          .update({ status: 'pending', updated_at: nowIso() })
          .eq('client_id', clientId)
          .eq('op_id', opId)
          .eq('status', 'pending')
          .lt('updated_at', new Date(staleBeforeMs).toISOString())
          .select('op_id'),
      );
      return stale.length > 0;
    },

    async get(clientId, opId) {
      const row = await readOne(
        db.from('client_ops').select(OP_COLUMNS).eq('client_id', clientId).eq('op_id', opId),
      );
      return row ? toOp(row) : null;
    },

    async markDone(clientId, opId, resultJson) {
      await readRows(
        db
          .from('client_ops')
          .update({ status: 'done', result_json: resultJson ?? null, updated_at: nowIso() })
          .eq('client_id', clientId)
          .eq('op_id', opId)
          .select('op_id'),
      );
    },

    async markFailed(clientId, opId, detail) {
      await readRows(
        db
          .from('client_ops')
          .update({
            status: 'failed',
            result_json: { failed: detail ?? null },
            updated_at: nowIso(),
          })
          .eq('client_id', clientId)
          .eq('op_id', opId)
          .select('op_id'),
      );
    },
  };
}
