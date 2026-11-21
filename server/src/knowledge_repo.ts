/**
 * 知识中心数据访问（PostgreSQL）。
 *
 * 隔离口径（第四节）：
 *  - 读：公共种子库 client_id='public' 叠加自己的行；
 *  - 写/改：WHERE id = $1 AND client_id = $2 拦住 public 行，平台访问策略之外再兜一层；
 *  - 删除：只做软删除（is_deleted），不级联、不物理删，保证错题本历史快照不被打断。
 */

import type { Db } from './db.ts';
import type { BaguChunkRow, ExemplarChunkRow, InterviewSkillRow, KnowledgePort } from '../../functions/services.ts';

const BAGU_COLUMNS = `id, client_id, job_role, category, title, content_md, source_doc, storage_key, embedding_json, embedding_dim`;
const EXEMPLAR_COLUMNS = `id, client_id, doc_title, job_role, section_type, content_md, tags_json, storage_key, embedding_json, embedding_dim, is_enabled`;
const SKILL_COLUMNS = `id, client_id, name, company, job_role, raw_content_md, skill_config_json, storage_key`;

/** 一次检索最多带出多少候选：与 _shared/hybrid_rag 的 MAX_SCAN_CANDIDATES 同值，护栏在 SQL 层也生效 */
const SEARCH_CANDIDATE_CAP = 2000;

function asRows<T>(rows: Record<string, unknown>[]): T[] {
  return rows as unknown as T[];
}

/** 平台侧单条语句建议 ≤100 行，多行 VALUES 拼批比逐行往返快一个量级 */
function chunk<T>(items: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createKnowledgeRepo(db: Db): KnowledgePort {
  return {
    async listBaguForSearch({ clientId, jobRole, withEmbeddings, limit }) {
      // 向量列只在真实启用向量分路时才拖出来，纯 BM25 请求不背 JSONB 的传输成本
      const columns = withEmbeddings
        ? BAGU_COLUMNS
        : BAGU_COLUMNS.replace(', embedding_json, embedding_dim', ', NULL::jsonb AS embedding_json, NULL::int AS embedding_dim');
      const cap = Math.min(limit ?? SEARCH_CANDIDATE_CAP, SEARCH_CANDIDATE_CAP);
      const rows = await db.query(
        `SELECT ${columns}
           FROM knowledge_bagu_chunks
          WHERE job_role = $1
            AND client_id IN ('public', $2)
            AND is_deleted = false
          ORDER BY id
          LIMIT $3`,
        [jobRole, clientId, cap],
      );
      return asRows<BaguChunkRow>(rows);
    },

    async listBagu({ clientId, jobRole, category, limit, offset }) {
      const where = `WHERE client_id IN ('public', $1) AND is_deleted = false
           AND ($2::text IS NULL OR job_role = $2)
           AND ($3::text IS NULL OR category = $3)`;
      const rows = await db.query(
        `SELECT ${BAGU_COLUMNS}
           FROM knowledge_bagu_chunks ${where}
          ORDER BY job_role, category, id
          LIMIT $4 OFFSET $5`,
        [clientId, jobRole ?? null, category ?? null, limit, offset],
      );
      const totalRows = await db.query(`SELECT count(*)::int AS n FROM knowledge_bagu_chunks ${where}`, [
        clientId,
        jobRole ?? null,
        category ?? null,
      ]);
      return { rows: asRows<BaguChunkRow>(rows), total: Number(totalRows[0]?.n ?? 0) };
    },

    async getBagu(clientId, id) {
      const rows = await db.query(
        `SELECT ${BAGU_COLUMNS} FROM knowledge_bagu_chunks
          WHERE id = $1 AND client_id IN ('public', $2) AND is_deleted = false`,
        [id, clientId],
      );
      return rows[0] ? (rows[0] as unknown as BaguChunkRow) : null;
    },

    async baguFacets(clientId) {
      const scoped = `WHERE client_id IN ('public', $1) AND is_deleted = false`;
      const [roles, categories, totals] = await Promise.all([
        db.query(
          `SELECT job_role, count(*)::int AS count FROM knowledge_bagu_chunks ${scoped}
            GROUP BY job_role ORDER BY job_role`,
          [clientId],
        ),
        db.query(
          `SELECT job_role, category, count(*)::int AS count FROM knowledge_bagu_chunks ${scoped}
            GROUP BY job_role, category ORDER BY job_role, category`,
          [clientId],
        ),
        // count(列名) 只数非 NULL，天然就是「向量已回填」的条数
        db.query(
          `SELECT count(*)::int AS total, count(embedding_json)::int AS ready
             FROM knowledge_bagu_chunks ${scoped}`,
          [clientId],
        ),
      ]);
      return {
        jobRoles: roles.map((r) => ({ job_role: String(r.job_role), count: Number(r.count) })),
        categories: categories.map((c) => ({
          job_role: String(c.job_role),
          category: String(c.category),
          count: Number(c.count),
        })),
        embeddingReady: Number(totals[0]?.ready ?? 0),
        total: Number(totals[0]?.total ?? 0),
      };
    },

    async insertBaguChunks(rows) {
      if (rows.length === 0) return 0;
      let written = 0;
      // 同一份文档重复导入时切片 id 由内容哈希决定，UPSERT 让重导变成覆盖而不是主键冲突
      for (const batch of chunk(rows)) {
        const params: unknown[] = [];
        const values = batch
          .map((row, i) => {
            params.push(row.id, row.client_id, row.job_role, row.category, row.title, row.content_md, row.source_doc, row.storage_key);
            const b = i * 8;
            return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, NULL, NULL)`;
          })
          .join(', ');
        written += await db.exec(
          `INSERT INTO knowledge_bagu_chunks
             (id, client_id, job_role, category, title, content_md, source_doc, storage_key, embedding_json, embedding_dim)
           VALUES ${values}
           ON CONFLICT (id) DO UPDATE SET
             job_role = EXCLUDED.job_role,
             category = EXCLUDED.category,
             title = EXCLUDED.title,
             content_md = EXCLUDED.content_md,
             source_doc = EXCLUDED.source_doc,
             storage_key = EXCLUDED.storage_key,
             is_deleted = false,
             updated_at = NOW()
           WHERE knowledge_bagu_chunks.client_id = EXCLUDED.client_id
              OR (knowledge_bagu_chunks.client_id = 'public' AND EXCLUDED.client_id = 'public')`,
          params,
        );
      }
      return written;
    },

    async setBaguEmbedding(clientId, id, vector, dim) {
      // 只允许改自己租户的行：公共种子行的向量由离线脚本以 client_id='public' 身份写入
      await db.exec(
        `UPDATE knowledge_bagu_chunks
            SET embedding_json = $3::jsonb, embedding_dim = $4, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [id, clientId, JSON.stringify(vector), dim],
      );
    },

    async insertExemplarChunks(rows) {
      let written = 0;
      for (const row of rows) {
        written += await db.exec(
          `INSERT INTO knowledge_exemplar_chunks
             (id, client_id, doc_title, job_role, section_type, content_md, tags_json, storage_key,
              embedding_json, embedding_dim, is_enabled)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, NULL, NULL, $9)
           ON CONFLICT (id) DO UPDATE SET
             doc_title = EXCLUDED.doc_title,
             job_role = EXCLUDED.job_role,
             section_type = EXCLUDED.section_type,
             content_md = EXCLUDED.content_md,
             tags_json = EXCLUDED.tags_json,
             storage_key = EXCLUDED.storage_key,
             is_deleted = false,
             updated_at = NOW()
           WHERE knowledge_exemplar_chunks.client_id = EXCLUDED.client_id
              OR (knowledge_exemplar_chunks.client_id = 'public' AND EXCLUDED.client_id = 'public')`,
          [
            row.id,
            row.client_id,
            row.doc_title,
            row.job_role,
            row.section_type,
            row.content_md,
            JSON.stringify(row.tags_json ?? []),
            row.storage_key,
            row.is_enabled !== false,
          ],
        );
      }
      return written;
    },

    async listExemplar({ clientId, jobRole, sectionType, enabledOnly }) {
      const enabledClause = enabledOnly ? 'AND is_enabled = true' : '';
      const rows = await db.query(
        `SELECT ${EXEMPLAR_COLUMNS} FROM knowledge_exemplar_chunks
          WHERE client_id IN ('public', $1)
            AND is_deleted = false
            ${enabledClause}
            AND ($2::text IS NULL OR job_role = $2)
            AND ($3::text IS NULL OR section_type = $3)
          ORDER BY job_role, section_type, id`,
        [clientId, jobRole ?? null, sectionType ?? null],
      );
      return asRows<ExemplarChunkRow>(rows);
    },

    async toggleExemplar(clientId, id, isEnabled) {
      // 按整份模范简历联动启停：同步更新整份原文（id）及其切出的消费块（id::*）
      const rows = await db.query(
        `UPDATE knowledge_exemplar_chunks
            SET is_enabled = $3, updated_at = NOW()
          WHERE client_id = $2
            AND is_deleted = false
            AND (id = $1 OR LEFT(id, LENGTH($1) + 2) = $1 || '::')
          RETURNING ${EXEMPLAR_COLUMNS}`,
        [id, clientId, isEnabled],
      );
      const list = asRows<ExemplarChunkRow>(rows);
      return list.find((r) => r.id === id) ?? list[0] ?? null;
    },

    async softDeleteBagu(clientId, id) {
      const count = await db.exec(
        `UPDATE knowledge_bagu_chunks SET is_deleted = true, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [id, clientId],
      );
      return count > 0;
    },

    async softDeleteExemplar(clientId, id) {
      // 按整份模范简历联动软删除：同步删除整份原文（id）及其切出的消费块（id::*）
      const count = await db.exec(
        `UPDATE knowledge_exemplar_chunks SET is_deleted = true, updated_at = NOW()
          WHERE client_id = $2
            AND is_deleted = false
            AND (id = $1 OR LEFT(id, LENGTH($1) + 2) = $1 || '::')`,
        [id, clientId],
      );
      return count > 0;
    },

    async softDeleteSkill(clientId, id) {
      const count = await db.exec(
        `UPDATE knowledge_interview_skills SET is_deleted = true, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [id, clientId],
      );
      return count > 0;
    },

    async listSkills({ clientId, jobRole }) {
      const rows = await db.query(
        `SELECT ${SKILL_COLUMNS} FROM knowledge_interview_skills
          WHERE client_id IN ('public', $1)
            AND is_deleted = false
            AND ($2::text IS NULL OR job_role = $2)
          ORDER BY company, name`,
        [clientId, jobRole ?? null],
      );
      return asRows<InterviewSkillRow>(rows);
    },

    async insertSkill(row) {
      await db.exec(
        `INSERT INTO knowledge_interview_skills
           (id, client_id, name, company, job_role, raw_content_md, skill_config_json, storage_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           company = EXCLUDED.company,
           job_role = EXCLUDED.job_role,
           raw_content_md = EXCLUDED.raw_content_md,
           skill_config_json = EXCLUDED.skill_config_json,
           storage_key = EXCLUDED.storage_key,
           is_deleted = false,
           updated_at = NOW()
         WHERE knowledge_interview_skills.client_id = EXCLUDED.client_id
            OR (knowledge_interview_skills.client_id = 'public' AND EXCLUDED.client_id = 'public')`,
        [
          row.id,
          row.client_id,
          row.name,
          row.company,
          row.job_role,
          row.raw_content_md,
          JSON.stringify(row.skill_config_json ?? {}),
          row.storage_key,
        ],
      );
    },
  };
}
