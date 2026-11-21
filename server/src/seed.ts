/**
 * 公共种子库导入：把离线切好的 241 块整块八股灌进 knowledge_bagu_chunks（client_id='public'）。
 *
 * 只做导入，不算向量：Embedding 回填是独立的离线脚本，不挂在这条产品路径上（3.3）。
 * 切片 id 来自内容哈希，重复跑只会覆盖同名行，可以放心当迁移脚本用。
 */

import { readFileSync } from 'node:fs';
import { createDb } from './db.ts';
import { createKnowledgeRepo } from './knowledge_repo.ts';
import type { BaguChunkRow } from '../../functions/services.ts';

const databaseUrl = process.env.DATABASE_URL ?? '';
if (!databaseUrl) {
  console.error('[seed] 缺少 DATABASE_URL');
  process.exit(1);
}

const SEED_PATH = new URL('../../db/bagu_chunks.json', import.meta.url);

function readSeedRows(): BaguChunkRow[] {
  const raw = JSON.parse(readFileSync(SEED_PATH, 'utf8')) as unknown;
  const list = Array.isArray(raw) ? raw : [];
  const rows: BaguChunkRow[] = [];
  for (const item of list) {
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.content_md !== 'string') continue;
    rows.push({
      id: row.id,
      client_id: typeof row.client_id === 'string' ? row.client_id : 'public',
      job_role: String(row.job_role ?? ''),
      category: String(row.category ?? ''),
      title: String(row.title ?? ''),
      content_md: row.content_md,
      source_doc: typeof row.source_doc === 'string' ? row.source_doc : null,
      storage_key: typeof row.storage_key === 'string' ? row.storage_key : null,
      // 种子文件里的向量字段一律按未回填处理，避免把占位数据当真向量
      embedding_json: Array.isArray(row.embedding_json) ? (row.embedding_json as number[]) : null,
      embedding_dim: typeof row.embedding_dim === 'number' ? row.embedding_dim : null,
    });
  }
  return rows.filter((r) => r.job_role && r.category && r.title);
}

const db = createDb(databaseUrl);
const knowledge = createKnowledgeRepo(db);

const rows = readSeedRows();
const byRole = new Map<string, number>();
for (const row of rows) byRole.set(row.job_role, (byRole.get(row.job_role) ?? 0) + 1);

console.log(`[seed] 读取 ${SEED_PATH.pathname}：${rows.length} 块`);
for (const [role, count] of byRole) console.log(`[seed]   ${role} · ${count} 块`);

const written = await knowledge.insertBaguChunks(rows);
const facets = await knowledge.baguFacets('seed-check');

console.log(`[seed] UPSERT 影响行数 ${written}，库内总计 ${facets.total} 块，向量已回填 ${facets.embeddingReady} 块`);
if (facets.embeddingReady === 0) {
  console.log('[seed] 向量尚未回填：检索接口会返回 degraded=true（纯 BM25），这是预期退化态');
}

await db.close();
