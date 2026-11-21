/** 用户画像数据访问：每个 client_id 至多一行，主键即 client_id */

import type { Db } from './db.ts';
import type { PersonaPort, PersonaRow } from '../../functions/services.ts';

const COLUMNS = 'client_id, target_role, stage, background_note, extra_tags_json';

function toRow(row: Record<string, unknown>): PersonaRow {
  return {
    client_id: String(row.client_id),
    target_role: String(row.target_role),
    stage: String(row.stage),
    background_note: String(row.background_note ?? ''),
    extra_tags_json: Array.isArray(row.extra_tags_json) ? (row.extra_tags_json as string[]) : [],
  };
}

export function createPersonaRepo(db: Db): PersonaPort {
  return {
    async get(clientId) {
      const rows = await db.query(
        `SELECT ${COLUMNS} FROM user_personas WHERE client_id = $1 AND is_deleted = false`,
        [clientId],
      );
      return rows[0] ? toRow(rows[0]) : null;
    },

    async upsert(clientId, patch) {
      // 只写调用方给到的列，其余走表默认值：PATCH 语义，避免前端少传一个字段就把旧值清空
      const sets: string[] = [];
      const inserts: string[] = [];
      const insertValues: string[] = [];
      const params: unknown[] = [clientId];

      const push = (column: string, value: unknown, jsonb = false) => {
        params.push(value);
        sets.push(`${column} = $${params.length}${jsonb ? '::jsonb' : ''}`);
        inserts.push(column);
        insertValues.push(`$${params.length}${jsonb ? '::jsonb' : ''}`);
      };

      if (patch.target_role !== undefined) push('target_role', patch.target_role);
      if (patch.stage !== undefined) push('stage', patch.stage);
      if (patch.background_note !== undefined) push('background_note', patch.background_note);
      if (patch.extra_tags_json !== undefined) push('extra_tags_json', JSON.stringify(patch.extra_tags_json), true);

      if (sets.length === 0) {
        const rows = await db.query(`SELECT ${COLUMNS} FROM user_personas WHERE client_id = $1`, [clientId]);
        return rows[0] ? toRow(rows[0]) : toRow({ client_id: clientId, target_role: '', stage: '', background_note: '', extra_tags_json: [] });
      }

      const written = await db.query(
        `INSERT INTO user_personas (client_id, ${inserts.join(', ')}, is_deleted)
         VALUES ($1, ${insertValues.join(', ')}, false)
         ON CONFLICT (client_id) DO UPDATE
            SET ${sets.join(', ')}, is_deleted = false, updated_at = NOW()
         RETURNING ${COLUMNS}`,
        params,
      );
      return toRow(written[0] as Record<string, unknown>);
    },

    async softDelete(clientId) {
      await db.exec(`UPDATE user_personas SET is_deleted = true, updated_at = NOW() WHERE client_id = $1`, [
        clientId,
      ]);
    },
  };
}
