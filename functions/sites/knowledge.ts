/**
 * 知识中心数据访问（Qoder Sites 托管数据库）。
 *
 * 平台没有 GROUP BY / UNNEST / count(*) FILTER，聚合改为小数据集上的内存统计；
 * 向量列按需读取，避免纯 BM25 请求拖动大 JSONB。
 */

import type {
  BaguChunkRow,
  EmbeddingBatchUpdateItem,
  ExemplarChunkRow,
  InterviewSkillRow,
  KnowledgePort,
  PendingEmbeddingQueryOptions,
} from '../services.ts';
import {
  exactCount,
  jsonArray,
  jsonObject,
  numberOrNull,
  readOne,
  readRows,
  text,
  truthy,
  writeRows,
  type Row,
  type Query,
  type DataClient,
} from './db.ts';
import { PUBLIC_BAGU_SEED } from './bagu_seed.ts';

const BAGU_COLUMNS =
  'id,client_id,job_role,category,title,content_md,source_doc,storage_key,embedding_json,embedding_dim';
const BAGU_SCAN_COLUMNS =
  'id,client_id,job_role,category,title,content_md,source_doc,storage_key,embedding_dim';
const EXEMPLAR_SCAN_COLUMNS =
  'id,client_id,doc_title,job_role,section_type,content_md,tags_json,storage_key,embedding_dim,is_enabled';
const EXEMPLAR_COLUMNS =
  'id,client_id,doc_title,job_role,section_type,content_md,tags_json,storage_key,embedding_json,embedding_dim,is_enabled';
const SKILL_COLUMNS = 'id,client_id,name,company,job_role,raw_content_md,skill_config_json,storage_key';

const SEARCH_CANDIDATE_CAP = 2000;
const nowIso = () => new Date().toISOString();

function toBagu(row: Row): BaguChunkRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    job_role: text(row.job_role),
    category: text(row.category),
    title: text(row.title),
    content_md: text(row.content_md),
    source_doc: row.source_doc ? text(row.source_doc) : null,
    storage_key: row.storage_key ? text(row.storage_key) : null,
    embedding_json: Array.isArray(row.embedding_json) ? (row.embedding_json as number[]) : null,
    embedding_dim: numberOrNull(row.embedding_dim),
  };
}

function toExemplar(row: Row): ExemplarChunkRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    doc_title: text(row.doc_title),
    job_role: text(row.job_role),
    section_type: text(row.section_type),
    content_md: text(row.content_md),
    tags_json: jsonArray(row.tags_json),
    storage_key: row.storage_key ? text(row.storage_key) : null,
    embedding_json: Array.isArray(row.embedding_json) ? (row.embedding_json as number[]) : null,
    embedding_dim: numberOrNull(row.embedding_dim),
    is_enabled: truthy(row.is_enabled),
  };
}

function toSkill(row: Row): InterviewSkillRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    name: text(row.name),
    company: text(row.company),
    job_role: text(row.job_role),
    raw_content_md: text(row.raw_content_md),
    skill_config_json: jsonObject(row.skill_config_json, {} as Record<string, unknown>),
    storage_key: row.storage_key ? text(row.storage_key) : null,
  };
}

function pendingOf(row: Row): boolean {
  const dim = numberOrNull(row.embedding_dim);
  return dim === null || dim <= 0;
}

// 数据库补种尚未落库时的只读兜底：直接用打包进 Function 的公共题库快照响应，
// 保证托管站点在任何情况下都能看到完整题量（写入成功后走数据库同一份数据）。
const SEED_BAGU_ROWS: BaguChunkRow[] = PUBLIC_BAGU_SEED.map((row) => ({
  id: row.id,
  client_id: 'public',
  job_role: row.job_role,
  category: row.category,
  title: row.title,
  content_md: row.content_md,
  source_doc: row.source_doc,
  storage_key: row.storage_key,
  embedding_json: null,
  embedding_dim: null,
}));

function seedBaguMatching(jobRole?: string, category?: string): BaguChunkRow[] {
  return SEED_BAGU_ROWS.filter(
    (row) => (!jobRole || row.job_role === jobRole) && (!category || row.category === category),
  );
}

function compareText(a: unknown, b: unknown): number {
  const left = text(a);
  const right = text(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function createKnowledgeRepo(db: DataClient): KnowledgePort {
  let seedPromise: Promise<void> | null = null;

  const seedPublicBagu = async () => {
    const existing = await exactCount(
      db
        .from('knowledge_bagu_chunks')
        .select('id', { count: 'exact' })
        .eq('client_id', 'public')
        .eq('is_deleted', false)
        .limit(1),
      '统计公共题库',
    );
    if (existing >= PUBLIC_BAGU_SEED.length) return;
    let failed = 0;
    for (let i = 0; i < PUBLIC_BAGU_SEED.length; i += 8) {
      await Promise.all(
        PUBLIC_BAGU_SEED.slice(i, i + 8).map((row) =>
          writeRows(
            db
              .from('knowledge_bagu_chunks')
              .insertIfAbsent(
                {
                  id: row.id,
                  client_id: 'public',
                  job_role: row.job_role,
                  category: row.category,
                  title: row.title,
                  content_md: row.content_md,
                  source_doc: row.source_doc,
                  storage_key: row.storage_key,
                  embedding_json: null,
                  embedding_dim: null,
                },
                { onConflict: 'id' },
              )
              .select('id'),
            '补种公共题库',
          ).catch((error) => {
            failed += 1;
            console.warn('[seed] bagu insert failed', row.id, String(error).slice(0, 160));
          }),
        ),
      );
    }
    console.log('[seed] public bagu seeded', PUBLIC_BAGU_SEED.length - failed, 'of', PUBLIC_BAGU_SEED.length);
  };

  const ensureSeed = () => {
    // 仅 Deno（Sites Function）冷启动补种；本地 Node 由 server 的 seed 脚本负责
    if (typeof (globalThis as { Deno?: unknown }).Deno === 'undefined') return Promise.resolve();
    if (!seedPromise) {
      seedPromise = seedPublicBagu().catch((error) => {
        console.error('[seed] public bagu bootstrap failed', String(error).slice(0, 200));
        seedPromise = null;
      });
    }
    return seedPromise;
  };

  // 平台查询器只有 eq/is/gt/lt/lte/order/limit/range，没有 in/neq/like/not：
  // 「公共 + 本人」分区改为按 scope 分别查询后在内存合并。
  const scopeList = (clientId: string) =>
    clientId && clientId !== 'public' ? ['public', clientId] : ['public'];

  // 平台单次返回条数有上限（大 limit 会被判非法），统一按 100 条分页读全量。
  const SCAN_PAGE = 100;
  const SCAN_MAX = 5000;

  async function readScopedAll(
    table: string,
    columns: string,
    clientId: string,
    shape?: (query: Query) => Query,
  ): Promise<Row[]> {
    const out: Row[] = [];
    for (const scope of scopeList(clientId)) {
      for (let start = 0; start < SCAN_MAX; start += SCAN_PAGE) {
        let query = db.from(table).select(columns).eq('client_id', scope).eq('is_deleted', false);
        if (shape) query = shape(query);
        const rows = await readRows(
          query.order('id', { ascending: true }).limit(SCAN_PAGE).range(start, start + SCAN_PAGE - 1),
        );
        out.push(...rows);
        if (rows.length < SCAN_PAGE) break;
      }
    }
    return out;
  }

  async function scopedCount(
    table: string,
    clientId: string,
    shape?: (query: Query) => Query,
  ): Promise<number> {
    let total = 0;
    for (const scope of scopeList(clientId)) {
      let query = db.from(table).select('id', { count: 'exact' }).eq('client_id', scope).eq('is_deleted', false);
      if (shape) query = shape(query);
      total += await exactCount(query.limit(1), '统计记录');
    }
    return total;
  }

  const countScoped = (table: 'knowledge_bagu_chunks' | 'knowledge_exemplar_chunks', clientId: string) =>
    scopedCount(table, clientId);

  async function scanPending<T>(
    table: 'knowledge_bagu_chunks' | 'knowledge_exemplar_chunks',
    clientId: string,
    force: boolean,
    options: PendingEmbeddingQueryOptions | undefined,
    map: (row: Row) => T,
    accept: (row: Row) => boolean,
  ): Promise<T[]> {
    const wanted = typeof options?.limit === 'number' && options.limit > 0 ? Math.floor(options.limit) : 200;
    const columns = table === 'knowledge_bagu_chunks' ? BAGU_SCAN_COLUMNS : EXEMPLAR_SCAN_COLUMNS;
    const afterId = options?.afterId ?? '';
    const rows = (await readScopedAll(table, columns, clientId)).sort((a, b) => compareText(a.id, b.id));
    const out: T[] = [];
    for (const row of rows) {
      if (afterId && compareText(row.id, afterId) <= 0) continue;
      if (!accept(row)) continue;
      if (!force && !pendingOf(row)) continue;
      out.push(map(row));
      if (out.length >= wanted) break;
    }
    return out;
  }

  return {
    async listBaguForSearch({ clientId, jobRole, withEmbeddings, limit }) {
      await ensureSeed();
      const columns = withEmbeddings
        ? BAGU_COLUMNS
        : 'id, client_id, job_role, category, title, content_md, source_doc, storage_key, embedding_dim';
      const cap = Math.min(limit ?? SEARCH_CANDIDATE_CAP, SEARCH_CANDIDATE_CAP);
      const rows = (await readScopedAll('knowledge_bagu_chunks', columns, clientId, (query) =>
        query.eq('job_role', jobRole),
      ))
        .sort((a, b) => compareText(a.id, b.id))
        .slice(0, cap);
      if (!rows.some((row) => text(row.client_id) === 'public')) {
        // 公共题库还没落库：用打包快照补齐候选，用户私有切片仍来自数据库
        const seeds = seedBaguMatching(jobRole);
        return [...rows.map(toBagu), ...seeds].slice(0, cap);
      }
      return rows.map(toBagu);
    },

    async listBagu({ clientId, jobRole, category, limit, offset }) {
      await ensureSeed();
      const filter = (query: Query) => {
        let shaped = query;
        if (jobRole) shaped = shaped.eq('job_role', jobRole);
        if (category) shaped = shaped.eq('category', category);
        return shaped;
      };
      const rows = (await readScopedAll('knowledge_bagu_chunks', BAGU_COLUMNS, clientId, filter)).sort((a, b) => {
        const role = compareText(a.job_role, b.job_role);
        if (role !== 0) return role;
        const cat = compareText(a.category, b.category);
        if (cat !== 0) return cat;
        return compareText(a.id, b.id);
      });

      const total = await scopedCount('knowledge_bagu_chunks', clientId, filter);
      if (total === 0) {
        const seeds = seedBaguMatching(jobRole, category);
        const start = Math.max(offset, 0);
        return { rows: seeds.slice(start, start + Math.max(limit, 0)), total: seeds.length };
      }
      const start = Math.max(offset, 0);
      return {
        rows: rows.slice(start, start + Math.max(limit, 0)).map(toBagu),
        total,
      };
    },

    async getBagu(clientId, id) {
      await ensureSeed();
      const row = await readOne(
        db
          .from('knowledge_bagu_chunks')
          .select(BAGU_COLUMNS)
          .eq('id', id)
          .eq('is_deleted', false),
      );
      if (row && scopeList(clientId).includes(text(row.client_id))) return toBagu(row);
      return SEED_BAGU_ROWS.find((item) => item.id === id) ?? null;
    },

    async baguFacets(clientId) {
      await ensureSeed();
      const rows = await readScopedAll('knowledge_bagu_chunks', 'job_role,category', clientId);
      const roles = new Map<string, number>();
      const categories = new Map<string, number>();
      const total = await countScoped('knowledge_bagu_chunks', clientId);
      const source: Array<{ job_role: string; category: string }> =
        total === 0
          ? SEED_BAGU_ROWS.map((row) => ({ job_role: row.job_role, category: row.category }))
          : rows.map((row) => ({ job_role: text(row.job_role), category: text(row.category) }));
      for (const row of source) {
        const role = row.job_role;
        const category = row.category;
        roles.set(role, (roles.get(role) ?? 0) + 1);
        categories.set(`${role}\u0000${category}`, (categories.get(`${role}\u0000${category}`) ?? 0) + 1);
      }
      const embeddingReady = await scopedCount('knowledge_bagu_chunks', clientId, (query) =>
        query.gt('embedding_dim', 0),
      );
      return {
        jobRoles: [...roles.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([job_role, count]) => ({ job_role, count })),
        categories: [...categories.entries()]
          .map(([key, count]) => {
            const [job_role, category] = key.split('\u0000');
            return { job_role, category, count };
          })
          .sort((a, b) =>
            a.job_role === b.job_role ? (a.category < b.category ? -1 : 1) : a.job_role < b.job_role ? -1 : 1,
          ),
        embeddingReady,
        total: total === 0 ? SEED_BAGU_ROWS.length : total,
      };
    },

    async diagnose() {
      const results: Record<string, string> = {};
      const base = () => db.from('knowledge_bagu_chunks');
      const probe = async (name: string, run: () => Promise<unknown>) => {
        try {
          await run();
          results[name] = 'ok';
        } catch (error) {
          const code = (error as { code?: string })?.code;
          results[name] = String(code ?? error).slice(0, 80);
        }
      };
      await probe('select_multi', () => readRows(base().select('id,client_id').limit(1)));
      await probe('select_is_null', () => readRows(base().select('id').is('source_doc', null).limit(1)));
      await probe('select_gt', () => readRows(base().select('id').gt('embedding_dim', 0).limit(1)));
      await probe('order_multi', () =>
        readRows(
          base()
            .select('id')
            .order('job_role', { ascending: true })
            .order('id', { ascending: true })
            .limit(1),
        ),
      );
      await probe('range', () => readRows(base().select('id').limit(5).range(0, 1)));
      await probe('limit_100', () => readRows(base().select('id').limit(100)));
      await probe('limit_500', () => readRows(base().select('id').limit(500)));
      await probe('exact_count', () => exactCount(base().select('id', { count: 'exact' }).eq('client_id', 'public').limit(1), '诊断计数'));
      return results;
    },

    async insertBaguChunks(rows) {
      let written = 0;
      for (const row of rows) {
        const payload = {
          id: row.id,
          client_id: row.client_id,
          job_role: row.job_role,
          category: row.category,
          title: row.title,
          content_md: row.content_md,
          source_doc: row.source_doc ?? null,
          storage_key: row.storage_key ?? null,
          embedding_json: row.embedding_json ?? null,
          embedding_dim: row.embedding_dim ?? null,
        };
        const inserted = await writeRows(
          db.from('knowledge_bagu_chunks').insertIfAbsent(payload, { onConflict: 'id' }).select('id'),
        );
        if (inserted.length > 0) {
          written += 1;
          continue;
        }
        const updated = await writeRows(
          db
            .from('knowledge_bagu_chunks')
            .update({
              job_role: row.job_role,
              category: row.category,
              title: row.title,
              content_md: row.content_md,
              source_doc: row.source_doc ?? null,
              storage_key: row.storage_key ?? null,
              is_deleted: false,
              updated_at: nowIso(),
            })
            .eq('id', row.id)
            .eq('client_id', row.client_id)
            .select('id'),
        );
        if (updated.length > 0) written += 1;
      }
      return written;
    },

    async setBaguEmbedding(clientId, id, vector, dim) {
      await writeRows(
        db
          .from('knowledge_bagu_chunks')
          .update({ embedding_json: vector, embedding_dim: dim, updated_at: nowIso() })
          .eq('id', id)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
    },
    async setBaguEmbeddingsBatch(items: EmbeddingBatchUpdateItem[]) {
      for (const item of items) {
        await writeRows(
          db
            .from('knowledge_bagu_chunks')
            .update({ embedding_json: item.vector, embedding_dim: item.dim, updated_at: nowIso() })
            .eq('id', item.id)
            .eq('client_id', item.clientId)
            .eq('is_deleted', false)
            .select('id'),
        );
      }
    },
    async listBaguPendingEmbedding(clientId, force, options) {
      await ensureSeed();
      const rows = await scanPending(
        'knowledge_bagu_chunks',
        clientId,
        force,
        options,
        (row) => toBagu(row),
        () => true,
      );
      return rows;
    },
    async listExemplarPendingEmbedding(clientId, force, options) {
      const rows = await scanPending(
        'knowledge_exemplar_chunks',
        clientId,
        force,
        options,
        (row) => toExemplar(row),
        (row) => text(row.section_type) !== 'full_resume',
      );
      return rows;
    },
    async setExemplarEmbedding(clientId, id, vector, dim) {
      await writeRows(
        db
          .from('knowledge_exemplar_chunks')
          .update({ embedding_json: vector, embedding_dim: dim, updated_at: nowIso() })
          .eq('id', id)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
    },
    async setExemplarEmbeddingsBatch(items: EmbeddingBatchUpdateItem[]) {
      for (const item of items) {
        await writeRows(
          db
            .from('knowledge_exemplar_chunks')
            .update({ embedding_json: item.vector, embedding_dim: item.dim, updated_at: nowIso() })
            .eq('id', item.id)
            .eq('client_id', item.clientId)
            .eq('is_deleted', false)
            .select('id'),
        );
      }
    },
    async embeddingStats(clientId) {
      await ensureSeed();
      const baguTotal = await countScoped('knowledge_bagu_chunks', clientId);
      const baguRows = await readScopedAll('knowledge_bagu_chunks', 'embedding_dim', clientId);
      const baguReady = baguRows.filter((row) => (numberOrNull(row.embedding_dim) ?? 0) > 0).length;
      const exemplarRows = await readScopedAll(
        'knowledge_exemplar_chunks',
        'section_type,embedding_dim',
        clientId,
      );
      const exemplars = exemplarRows.filter((row) => text(row.section_type) !== 'full_resume');
      const exemplarTotal = exemplars.length;
      const exemplarReady = exemplars.filter((row) => (numberOrNull(row.embedding_dim) ?? 0) > 0).length;
      const dims = [
        ...new Set(
          [...baguRows, ...exemplars]
            .map((row) => numberOrNull(row.embedding_dim) ?? 0)
            .filter((dim) => dim > 0),
        ),
      ].sort((a, b) => a - b);
      const baguPending = Math.max(0, baguTotal - baguReady);
      const exemplarPending = Math.max(0, exemplarTotal - exemplarReady);
      return {
        bagu: { total: baguTotal, ready: baguReady, pending: baguPending },
        exemplars: { total: exemplarTotal, ready: exemplarReady, pending: exemplarPending },
        total: baguTotal + exemplarTotal,
        ready: baguReady + exemplarReady,
        pending: baguPending + exemplarPending,
        dims,
      };
    },

    async insertExemplarChunks(rows) {
      let written = 0;
      for (const row of rows) {
        const payload = {
          id: row.id,
          client_id: row.client_id,
          doc_title: row.doc_title,
          job_role: row.job_role,
          section_type: row.section_type,
          content_md: row.content_md,
          tags_json: row.tags_json ?? [],
          storage_key: row.storage_key ?? null,
          embedding_json: null,
          embedding_dim: null,
          is_enabled: row.is_enabled !== false,
        };
        const inserted = await writeRows(
          db.from('knowledge_exemplar_chunks').insertIfAbsent(payload, { onConflict: 'id' }).select('id'),
        );
        if (inserted.length > 0) {
          written += 1;
          continue;
        }
        const updated = await writeRows(
          db
            .from('knowledge_exemplar_chunks')
            .update({
              doc_title: row.doc_title,
              job_role: row.job_role,
              section_type: row.section_type,
              content_md: row.content_md,
              tags_json: row.tags_json ?? [],
              storage_key: row.storage_key ?? null,
              is_deleted: false,
              updated_at: nowIso(),
            })
            .eq('id', row.id)
            .eq('client_id', row.client_id)
            .select('id'),
        );
        if (updated.length > 0) written += 1;
      }
      return written;
    },

    async listExemplar({ clientId, jobRole, sectionType, enabledOnly }) {
      const rows = (
        await readScopedAll('knowledge_exemplar_chunks', EXEMPLAR_COLUMNS, clientId, (query) => {
          let shaped = query;
          if (enabledOnly) shaped = shaped.eq('is_enabled', true);
          if (jobRole) shaped = shaped.eq('job_role', jobRole);
          if (sectionType) shaped = shaped.eq('section_type', sectionType);
          return shaped;
        })
      ).sort((a, b) => {
        const role = compareText(a.job_role, b.job_role);
        if (role !== 0) return role;
        const section = compareText(a.section_type, b.section_type);
        if (section !== 0) return section;
        return compareText(a.id, b.id);
      });
      return rows.map(toExemplar);
    },

    async toggleExemplar(clientId, id, isEnabled) {
      const values = { is_enabled: isEnabled, updated_at: nowIso() };
      const updateById = (targetId: string) =>
        writeRows(
          db
            .from('knowledge_exemplar_chunks')
            .update(values)
            .eq('id', targetId)
            .eq('client_id', clientId)
            .eq('is_deleted', false)
            .select(EXEMPLAR_COLUMNS),
        );
      const direct = await updateById(id);
      const idRows = await readScopedAll('knowledge_exemplar_chunks', 'id', clientId);
      const derived: Row[] = [];
      for (const row of idRows) {
        const targetId = text(row.id);
        if (targetId === id || !targetId.startsWith(`${id}::`)) continue;
        derived.push(...(await updateById(targetId)));
      }
      const list = [...direct, ...derived].map(toExemplar);
      return list.find((r) => r.id === id) ?? list[0] ?? null;
    },

    async softDeleteBagu(clientId, id) {
      const rows = await writeRows(
        db
          .from('knowledge_bagu_chunks')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('id', id)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
      return rows.length > 0;
    },

    async softDeleteExemplar(clientId, id) {
      const removeById = (targetId: string) =>
        writeRows(
          db
            .from('knowledge_exemplar_chunks')
            .update({ is_deleted: true, updated_at: nowIso() })
            .eq('id', targetId)
            .eq('client_id', clientId)
            .eq('is_deleted', false)
            .select('id'),
        );
      const direct = await removeById(id);
      const idRows = await readScopedAll('knowledge_exemplar_chunks', 'id', clientId);
      let removed = direct.length;
      for (const row of idRows) {
        const targetId = text(row.id);
        if (targetId === id || !targetId.startsWith(`${id}::`)) continue;
        removed += (await removeById(targetId)).length;
      }
      return removed > 0;
    },

    async softDeleteSkill(clientId, id) {
      const rows = await writeRows(
        db
          .from('knowledge_interview_skills')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('id', id)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
      return rows.length > 0;
    },

    async listSkills({ clientId, jobRole }) {
      const rows = (
        await readScopedAll('knowledge_interview_skills', SKILL_COLUMNS, clientId, (query) =>
          jobRole ? query.eq('job_role', jobRole) : query,
        )
      ).sort((a, b) => {
        const company = compareText(a.company, b.company);
        return company !== 0 ? company : compareText(a.name, b.name);
      });
      return rows.map(toSkill);
    },

    async insertSkill(row) {
      const payload = {
        id: row.id,
        client_id: row.client_id,
        name: row.name,
        company: row.company,
        job_role: row.job_role,
        raw_content_md: row.raw_content_md,
        skill_config_json: row.skill_config_json ?? {},
        storage_key: row.storage_key ?? null,
      };
      const inserted = await writeRows(
        db.from('knowledge_interview_skills').insertIfAbsent(payload, { onConflict: 'id' }).select('id'),
      );
      if (inserted.length > 0) return;
      await writeRows(
        db
          .from('knowledge_interview_skills')
          .update({
            name: row.name,
            company: row.company,
            job_role: row.job_role,
            raw_content_md: row.raw_content_md,
            skill_config_json: row.skill_config_json ?? {},
            storage_key: row.storage_key ?? null,
            is_deleted: false,
            updated_at: nowIso(),
          })
          .eq('id', row.id)
          .eq('client_id', row.client_id)
          .select('id'),
      );
    },
  };
}
