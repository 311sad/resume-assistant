/**
 * 求职雷达跨实例缓存（托管 DB）：页面与 JD 详情按 cacheKey 落 app.radar_cache，
 * 云端换实例/冷启动后仍可命中，避免每次进雷达都重新打校招宝。
 * 缓存列只有服务端读写，不暴露给浏览器。
 */

import type {
  RadarDetailView,
  RadarPageView,
  RadarPersistentCachePort,
} from '../_shared/radar_upstream.ts';
import { readOne, writeRows, type DataClient, type Row } from './db.ts';

type PagePayload = Omit<RadarPageView, 'cached' | 'queue'>;
type DetailPayload = Omit<RadarDetailView, 'cached'>;

const PAGE_PREFIX = 'page:';
const DETAIL_PREFIX = 'detail:';
const PURGE_AFTER_MS = 7 * 24 * 3600 * 1000;

function parsePayload<T>(row: Row | null): { payload: T; fetchedAtMs: number } | null {
  if (!row) return null;
  const fetchedAtMs = Number(row.fetched_at_ms);
  if (!Number.isFinite(fetchedAtMs) || fetchedAtMs <= 0) return null;
  const raw = row.payload_json;
  try {
    const payload = (typeof raw === 'string' ? JSON.parse(raw) : raw) as T | null;
    if (!payload || typeof payload !== 'object') return null;
    return { payload, fetchedAtMs };
  } catch {
    return null;
  }
}

async function readEntry<T>(db: DataClient, id: string): Promise<{ payload: T; fetchedAtMs: number } | null> {
  const row = await readOne(
    db.from('radar_cache').select('id,payload_json,fetched_at_ms').eq('id', id).limit(1),
    '读取岗位缓存',
  );
  return parsePayload<T>(row);
}

function entryValues(kind: string, payload: unknown, fetchedAtMs: number): Row {
  return {
    kind,
    payload_json: payload,
    fetched_at_ms: fetchedAtMs,
    updated_at: new Date(fetchedAtMs).toISOString(),
  };
}

async function upsertEntry(db: DataClient, id: string, kind: string, payload: unknown, fetchedAtMs: number): Promise<void> {
  const values = entryValues(kind, payload, fetchedAtMs);
  const updated = await writeRows(
    db.from('radar_cache').update(values).eq('id', id).select('id'),
    '写入岗位缓存',
  );
  if (updated.length > 0) return;
  await writeRows(
    db.from('radar_cache').insertIfAbsent({ id, ...values }, { onConflict: 'id' }).select('id'),
    '写入岗位缓存',
  );
}

async function maybePurge(db: DataClient): Promise<void> {
  if (Math.random() > 0.05) return;
  try {
    const cutoff = new Date(Date.now() - PURGE_AFTER_MS).toISOString();
    await writeRows(db.from('radar_cache').delete().lt('updated_at', cutoff), '清理岗位缓存');
  } catch {
    // 清理失败不影响读写
  }
}

export function createRadarCache(db: DataClient): RadarPersistentCachePort {
  return {
    async getPage(cacheKey) {
      const hit = await readEntry<PagePayload>(db, `${PAGE_PREFIX}${cacheKey}`);
      return hit ? { view: hit.payload, fetchedAtMs: hit.fetchedAtMs } : null;
    },

    async putPage(cacheKey, view, fetchedAtMs) {
      await upsertEntry(db, `${PAGE_PREFIX}${cacheKey}`, 'page', view, fetchedAtMs);
      await maybePurge(db);
    },

    async getDetail(upstreamId) {
      const hit = await readEntry<DetailPayload>(db, `${DETAIL_PREFIX}${upstreamId}`);
      return hit ? { view: hit.payload, fetchedAtMs: hit.fetchedAtMs } : null;
    },

    async putDetail(upstreamId, view, fetchedAtMs) {
      await upsertEntry(db, `${DETAIL_PREFIX}${upstreamId}`, 'detail', view, fetchedAtMs);
      await maybePurge(db);
    },
  };
}
