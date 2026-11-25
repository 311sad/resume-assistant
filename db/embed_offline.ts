/**
 * 离线批量向量回填脚本（见系统架构设计文档 3.3 / 第六节）：
 * - 默认 --dry-run 只检查 db/bagu_chunks.json 待回填条数，不发任何网络请求；
 * - 实际执行（去掉 --dry-run）读取环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL_EMBEDDING，
 *   按每批 16 条调用标准 OpenAI-Compatible /embeddings 接口，先回写 db/bagu_chunks.json，
 *   若同时配置了 DATABASE_URL 则同步回填 PostgreSQL knowledge_bagu_chunks。
 *
 * 运行示例（在 server/ 目录下）：
 *   npm run embed:bagu -- --dry-run
 *   npm run embed:bagu
 *   npm run embed:bagu -- --force   # 更换 Embedding 模型时强制全量重算
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { buildBaguIndexText, type BaguChunkRecord } from '../functions/_shared/bagu_chunker.ts';
import { createDb } from '../server/src/db.ts';
import { createKnowledgeRepo } from '../server/src/knowledge_repo.ts';

interface BaguJsonRow extends BaguChunkRecord {
  embedding_json?: number[] | null;
  embedding_dim?: number | null;
}

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const forceAll = args.has('--force');
const batchSize = 16;

const SEED_URL = new URL('./bagu_chunks.json', import.meta.url);
const rows = JSON.parse(readFileSync(SEED_URL, 'utf8')) as BaguJsonRow[];
const pending = rows.filter((r) => forceAll || !Array.isArray(r.embedding_json) || r.embedding_json.length === 0);

console.log(`[embed_offline] 切片总数：${rows.length}，待向量化：${pending.length}（force=${forceAll}）`);
if (dryRun || pending.length === 0) {
  console.log(dryRun ? '[embed_offline] dry-run 模式结束，未发起外部请求。' : '[embed_offline] 全部切片已含向量，无需回填。');
  process.exit(0);
}

const baseUrl = (process.env.LLM_EMBEDDING_BASE_URL ?? process.env.LLM_BASE_URL ?? '').trim().replace(/\/+$/, '');
const apiKey = (process.env.LLM_EMBEDDING_API_KEY ?? process.env.LLM_API_KEY ?? '').trim();
const model = (process.env.LLM_MODEL_EMBEDDING ?? '').trim();
const isLocalHttp = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|192\.168\.|10\.)/i.test(baseUrl);

if (!baseUrl || !model || (!apiKey && !isLocalHttp)) {
  console.error('[embed_offline] 缺少环境变量：请配置 LLM_BASE_URL（或 LLM_EMBEDDING_BASE_URL）、LLM_MODEL_EMBEDDING 及远程 API 所需的 LLM_API_KEY 后重试');
  process.exit(1);
}

async function fetchBatchEmbeddings(inputs: string[]): Promise<number[][]> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await fetch(`${baseUrl}/embeddings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, input: inputs }),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`Embedding 接口返回 ${res.status}：${detail}`);
  }
  const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
  const vectors = (json.data ?? []).map((d) => d.embedding ?? []);
  if (vectors.length !== inputs.length || vectors.some((v) => v.length === 0)) {
    throw new Error('Embedding 返回条数或维度不合法');
  }
  return vectors;
}

const databaseUrl = (process.env.DATABASE_URL ?? '').trim();
const db = databaseUrl ? createDb(databaseUrl) : null;
const knowledge = db ? createKnowledgeRepo(db) : null;

let completed = 0;
try {
  for (let i = 0; i < pending.length; i += batchSize) {
    const batch = pending.slice(i, i + batchSize);
    const texts = batch.map((row) => buildBaguIndexText(row).slice(0, 2000));
    const vectors = await fetchBatchEmbeddings(texts);
    for (let j = 0; j < batch.length; j += 1) {
      const vec = vectors[j];
      batch[j].embedding_json = vec;
      batch[j].embedding_dim = vec.length;
      if (knowledge) {
        await knowledge.setBaguEmbedding(batch[j].client_id || 'public', batch[j].id, vec, vec.length);
      }
    }
    completed += batch.length;
    console.log(`[embed_offline] 进度 ${completed} / ${pending.length}（dim=${vectors[0]?.length ?? 0}）`);
  }

  writeFileSync(SEED_URL, JSON.stringify(rows, null, 2) + '\n', 'utf8');
  console.log(`[embed_offline] 已写回 db/bagu_chunks.json${knowledge ? ' 并同步 PostgreSQL' : ''}`);
} finally {
  if (db) await db.close();
}
