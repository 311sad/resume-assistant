/** 用户画像数据访问（托管数据库）：每个 client_id 至多一行，主键即 client_id */

import type { PersonaPort, PersonaRow } from '../services.ts';
import { jsonArray, readOne, text, writeRows, type Row, type DataClient } from './db.ts';

const COLUMNS = 'client_id,target_role,stage,background_note,extra_tags_json';
const nowIso = () => new Date().toISOString();

function toRow(row: Row): PersonaRow {
  return {
    client_id: text(row.client_id),
    target_role: text(row.target_role),
    stage: text(row.stage),
    background_note: text(row.background_note),
    extra_tags_json: jsonArray(row.extra_tags_json),
  };
}

export function createPersonaRepo(db: DataClient): PersonaPort {
  return {
    async get(clientId) {
      const row = await readOne(
        db.from('user_personas').select(COLUMNS).eq('client_id', clientId).eq('is_deleted', false),
      );
      return row ? toRow(row) : null;
    },

    async upsert(clientId, patch) {
      const values: Row = {};
      if (patch.target_role !== undefined) values.target_role = patch.target_role;
      if (patch.stage !== undefined) values.stage = patch.stage;
      if (patch.background_note !== undefined) values.background_note = patch.background_note;
      if (patch.extra_tags_json !== undefined) values.extra_tags_json = patch.extra_tags_json;

      const existing = await readOne(
        db.from('user_personas').select(COLUMNS).eq('client_id', clientId),
      );
      if (existing && Object.keys(values).length === 0) return toRow(existing);
      if (existing) {
        const rows = await writeRows(
          db
            .from('user_personas')
            .update({ ...values, is_deleted: false, updated_at: nowIso() })
            .eq('client_id', clientId)
            .select(COLUMNS),
        );
        return toRow(rows[0]);
      }

      const inserted = await writeRows(
        db
          .from('user_personas')
          .insertIfAbsent(
            {
              client_id: clientId,
              target_role: patch.target_role ?? 'AI Agent 开发',
              stage: patch.stage ?? '日常实习',
              background_note: patch.background_note ?? '',
              extra_tags_json: patch.extra_tags_json ?? [],
              is_deleted: false,
            },
            { onConflict: 'client_id' },
          )
          .select(COLUMNS),
      );
      if (inserted[0]) return toRow(inserted[0]);
      // 并发插入竞争：按 PATCH 语义更新竞态赢家
      const raced = await writeRows(
        db
          .from('user_personas')
          .update({ ...values, is_deleted: false, updated_at: nowIso() })
          .eq('client_id', clientId)
          .select(COLUMNS),
      );
      return toRow(raced[0]);
    },

    async softDelete(clientId) {
      await writeRows(
        db
          .from('user_personas')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('client_id', clientId)
          .select('client_id'),
      );
    },
  };
}
