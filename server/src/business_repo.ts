/**
 * 业务领域数据访问（PostgreSQL）：目标 JD、简历版本链、模拟面试状态机、错题本。
 * 严格遵循 client_id 行级隔离与软删除（is_deleted = false）。
 */

import type { Db } from './db.ts';
import type {
  InterviewPort,
  InterviewQuestionRow,
  InterviewSessionRow,
  MistakePort,
  MistakeRow,
  ResumePort,
  ResumeRow,
  ResumeVersionRow,
  TargetJdPort,
  TargetJdRow,
} from '../../functions/services.ts';

function asRows<T>(rows: Record<string, unknown>[]): T[] {
  return rows as unknown as T[];
}

export function createTargetJdRepo(db: Db): TargetJdPort {
  const COLS = 'id, client_id, job_role, title, content_md, created_at';
  return {
    async list(clientId) {
      return asRows<TargetJdRow>(
        await db.query(
          `SELECT ${COLS} FROM target_jds WHERE client_id = $1 AND is_deleted = false ORDER BY created_at DESC`,
          [clientId],
        ),
      );
    },
    async get(clientId, id) {
      const rows = await db.query(
        `SELECT ${COLS} FROM target_jds WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [id, clientId],
      );
      return rows[0] ? (rows[0] as unknown as TargetJdRow) : null;
    },
    async upsert(row) {
      const rows = await db.query(
        `INSERT INTO target_jds (id, client_id, job_role, title, content_md, is_deleted)
         VALUES ($1, $2, $3, $4, $5, false)
         ON CONFLICT (id) DO UPDATE SET
           job_role = EXCLUDED.job_role,
           title = EXCLUDED.title,
           content_md = EXCLUDED.content_md,
           is_deleted = false,
           updated_at = NOW()
         WHERE target_jds.client_id = EXCLUDED.client_id
         RETURNING ${COLS}`,
        [row.id, row.client_id, row.job_role, row.title, row.content_md],
      );
      return rows[0] as unknown as TargetJdRow;
    },
    async softDelete(clientId, id) {
      const count = await db.exec(
        `UPDATE target_jds SET is_deleted = true, updated_at = NOW() WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [id, clientId],
      );
      return count > 0;
    },
  };
}

export function createResumeRepo(db: Db): ResumePort {
  const RESUME_COLS = 'id, client_id, title, current_version_id, source_storage_key, created_at';
  const VER_COLS =
    'id, client_id, resume_id, version_no, parent_version_id, content_md, sections_json, analysis_mode, target_jd_text, used_exemplar_rag, last_analysis_report_json, change_summary, created_at';

  return {
    async list(clientId) {
      return asRows<ResumeRow>(
        await db.query(
          `SELECT ${RESUME_COLS} FROM resumes WHERE client_id = $1 AND is_deleted = false ORDER BY created_at DESC`,
          [clientId],
        ),
      );
    },
    async get(clientId, resumeId) {
      const resumes = await db.query(
        `SELECT ${RESUME_COLS} FROM resumes WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [resumeId, clientId],
      );
      if (!resumes[0]) return null;
      const versions = await db.query(
        `SELECT ${VER_COLS} FROM resume_versions WHERE resume_id = $1 AND client_id = $2 AND is_deleted = false ORDER BY version_no ASC`,
        [resumeId, clientId],
      );
      return {
        resume: resumes[0] as unknown as ResumeRow,
        versions: asRows<ResumeVersionRow>(versions),
      };
    },
    async getVersion(clientId, versionId) {
      const rows = await db.query(
        `SELECT ${VER_COLS} FROM resume_versions WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [versionId, clientId],
      );
      return rows[0] ? (rows[0] as unknown as ResumeVersionRow) : null;
    },
    async createWithV1({ resume, version }) {
      return db.tx(async (client) => {
        const r = await client.query(
          `INSERT INTO resumes (id, client_id, title, current_version_id, source_storage_key)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING ${RESUME_COLS}`,
          [resume.id, resume.client_id, resume.title, version.id, resume.source_storage_key],
        );
        const v = await client.query(
          `INSERT INTO resume_versions
             (id, client_id, resume_id, version_no, parent_version_id, content_md, sections_json, analysis_mode, target_jd_text, used_exemplar_rag, last_analysis_report_json, change_summary)
           VALUES ($1, $2, $3, 1, NULL, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10)
           RETURNING ${VER_COLS}`,
          [
            version.id,
            version.client_id,
            version.resume_id,
            version.content_md,
            JSON.stringify(version.sections_json),
            version.analysis_mode,
            version.target_jd_text,
            version.used_exemplar_rag,
            version.last_analysis_report_json ? JSON.stringify(version.last_analysis_report_json) : null,
            version.change_summary,
          ],
        );
        return {
          resume: r.rows[0] as unknown as ResumeRow,
          version: v.rows[0] as unknown as ResumeVersionRow,
        };
      });
    },
    async appendVersion(input) {
      return db.tx(async (client) => {
        const nextRow = await client.query(
          `SELECT COALESCE(MAX(version_no), 0)::int + 1 AS next_no
             FROM resume_versions WHERE resume_id = $1 AND client_id = $2`,
          [input.resume_id, input.client_id],
        );
        const nextNo = Number(nextRow.rows[0]?.next_no ?? 1);
        const v = await client.query(
          `INSERT INTO resume_versions
             (id, client_id, resume_id, version_no, parent_version_id, content_md, sections_json, analysis_mode, target_jd_text, used_exemplar_rag, last_analysis_report_json, change_summary)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::jsonb, $12)
           RETURNING ${VER_COLS}`,
          [
            input.id,
            input.client_id,
            input.resume_id,
            nextNo,
            input.parent_version_id,
            input.content_md,
            JSON.stringify(input.sections_json),
            input.analysis_mode,
            input.target_jd_text,
            input.used_exemplar_rag,
            input.last_analysis_report_json ? JSON.stringify(input.last_analysis_report_json) : null,
            input.change_summary,
          ],
        );
        await client.query(
          `UPDATE resumes SET current_version_id = $3, updated_at = NOW() WHERE id = $1 AND client_id = $2`,
          [input.resume_id, input.client_id, input.id],
        );
        return v.rows[0] as unknown as ResumeVersionRow;
      });
    },
    async rename(clientId, resumeId, title) {
      const rows = await db.query(
        `UPDATE resumes SET title = $3, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false
         RETURNING ${RESUME_COLS}`,
        [resumeId, clientId, title],
      );
      return rows[0] ? (rows[0] as unknown as ResumeRow) : null;
    },
    async softDelete(clientId, resumeId) {
      const rows = await db.query(
        `UPDATE resumes SET is_deleted = true, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false
         RETURNING id`,
        [resumeId, clientId],
      );
      return rows.length > 0;
    },
    async softDeleteVersion(clientId, resumeId, versionId) {
      return db.tx(async (client) => {
        const activeRows = await client.query(
          `SELECT id, version_no FROM resume_versions
            WHERE resume_id = $1 AND client_id = $2 AND is_deleted = false
            ORDER BY version_no ASC`,
          [resumeId, clientId],
        );
        const list = activeRows.rows as Array<{ id: string; version_no: number }>;
        if (!list.some((v) => v.id === versionId)) {
          return { deleted: false, reason: 'not_found' as const };
        }
        if (list.length <= 1) {
          return { deleted: false, reason: 'last_version' as const };
        }
        await client.query(
          `UPDATE resume_versions SET is_deleted = true, updated_at = NOW()
            WHERE id = $1 AND resume_id = $2 AND client_id = $3 AND is_deleted = false`,
          [versionId, resumeId, clientId],
        );
        const remaining = list.filter((v) => v.id !== versionId);
        const nextCurrentVersionId = remaining[remaining.length - 1]?.id ?? null;
        await client.query(
          `UPDATE resumes
              SET current_version_id = CASE WHEN current_version_id = $3 THEN $4 ELSE current_version_id END,
                  updated_at = NOW()
            WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
          [resumeId, clientId, versionId, nextCurrentVersionId],
        );
        return { deleted: true, nextCurrentVersionId };
      });
    },
    async updateVersion(clientId, resumeId, versionId, patch) {
      const sets: string[] = ['updated_at = NOW()'];
      const params: unknown[] = [versionId, resumeId, clientId];
      if (patch.sections_json !== undefined) {
        params.push(JSON.stringify(patch.sections_json));
        sets.push(`sections_json = $${params.length}::jsonb`);
      }
      if (patch.content_md !== undefined) {
        params.push(patch.content_md);
        sets.push(`content_md = $${params.length}`);
      }
      if (patch.last_analysis_report_json !== undefined) {
        params.push(patch.last_analysis_report_json === null ? null : JSON.stringify(patch.last_analysis_report_json));
        sets.push(`last_analysis_report_json = $${params.length}::jsonb`);
      }
      if (patch.analysis_mode !== undefined) {
        params.push(patch.analysis_mode);
        sets.push(`analysis_mode = $${params.length}`);
      }
      if (patch.target_jd_text !== undefined) {
        params.push(patch.target_jd_text);
        sets.push(`target_jd_text = $${params.length}`);
      }
      if (patch.used_exemplar_rag !== undefined) {
        params.push(patch.used_exemplar_rag);
        sets.push(`used_exemplar_rag = $${params.length}`);
      }
      const rows = await db.query(
        `UPDATE resume_versions SET ${sets.join(', ')}
          WHERE id = $1 AND resume_id = $2 AND client_id = $3 AND is_deleted = false
         RETURNING ${VER_COLS}`,
        params,
      );
      if (rows[0]) {
        await db.query(`UPDATE resumes SET updated_at = NOW() WHERE id = $1 AND client_id = $2`, [resumeId, clientId]);
      }
      return rows[0] ? (rows[0] as unknown as ResumeVersionRow) : null;
    },
  };
}

export function createInterviewRepo(db: Db): InterviewPort {
  const SESS_COLS =
    'id, client_id, resume_version_id, jd_id, target_jd_text, skill_id, skill_ids_json, mode, analysis_mode, job_role, total_questions, max_followups, status, overall_score, eval_summary_json, created_at';
  const Q_COLS =
    'id, client_id, session_id, seq_index, question_type, prepared, main_question_text, source_trace_json, bound_bagu_chunk_id, followup_count, followup_limit, pending_action, last_op_id, is_skipped, viewed_analysis_in_practice, practice_flags_json, qa_thread_json, eval_result_json';

  return {
    async listSessions(clientId) {
      return asRows<InterviewSessionRow>(
        await db.query(
          `SELECT ${SESS_COLS} FROM interview_sessions WHERE client_id = $1 AND is_deleted = false ORDER BY created_at DESC`,
          [clientId],
        ),
      );
    },
    async getSession(clientId, sessionId) {
      const sRows = await db.query(
        `SELECT ${SESS_COLS} FROM interview_sessions WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [sessionId, clientId],
      );
      if (!sRows[0]) return null;
      const qRows = await db.query(
        `SELECT ${Q_COLS} FROM interview_questions WHERE session_id = $1 AND client_id = $2 AND is_deleted = false ORDER BY seq_index ASC`,
        [sessionId, clientId],
      );
      return {
        session: sRows[0] as unknown as InterviewSessionRow,
        questions: asRows<InterviewQuestionRow>(qRows),
      };
    },
    async hasActiveStrictSession(clientId) {
      // 考场锁定以用户最新的未删除面试会话为准，避免历史遗留/中途弃考的旧会话导致 AI 助手永久被锁
      const rows = await db.query(
        `SELECT id, mode, status FROM interview_sessions
         WHERE client_id = $1 AND is_deleted = false
         ORDER BY created_at DESC LIMIT 1`,
        [clientId],
      );
      if (rows.length === 0) return false;
      const latest = rows[0] as { mode?: string; status?: string };
      return latest.mode === 'strict' && latest.status === 'in_progress';
    },
    async createSessionWithQuestions(session, questions) {
      return db.tx(async (client) => {
        // 新建会话时，自动将该用户之前未交卷的旧进行中会话标记为 abandoned，杜绝幽灵会话
        await client.query(
          `UPDATE interview_sessions SET status = 'abandoned', updated_at = NOW()
           WHERE client_id = $1 AND status = 'in_progress' AND is_deleted = false`,
          [session.client_id],
        );
        const s = await client.query(
          `INSERT INTO interview_sessions
             (id, client_id, resume_version_id, jd_id, target_jd_text, skill_id, skill_ids_json, mode, analysis_mode, job_role, total_questions, max_followups, status, overall_score, eval_summary_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)
           RETURNING ${SESS_COLS}`,
          [
            session.id,
            session.client_id,
            session.resume_version_id,
            session.jd_id,
            session.target_jd_text,
            session.skill_id,
            JSON.stringify(session.skill_ids_json ?? []),
            session.mode,
            session.analysis_mode,
            session.job_role,
            session.total_questions,
            session.max_followups,
            session.status,
            session.overall_score,
            session.eval_summary_json ? JSON.stringify(session.eval_summary_json) : null,
          ],
        );
        const insertedQs: InterviewQuestionRow[] = [];
        for (const q of questions) {
          const qr = await client.query(
            `INSERT INTO interview_questions
               (id, client_id, session_id, seq_index, question_type, prepared, main_question_text, source_trace_json, bound_bagu_chunk_id, followup_count, followup_limit, pending_action, last_op_id, is_skipped, viewed_analysis_in_practice, practice_flags_json, qa_thread_json, eval_result_json)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::jsonb, $18::jsonb)
             RETURNING ${Q_COLS}`,
            [
              q.id,
              q.client_id,
              q.session_id,
              q.seq_index,
              q.question_type,
              q.prepared,
              q.main_question_text,
              JSON.stringify(q.source_trace_json ?? {}),
              q.bound_bagu_chunk_id,
              q.followup_count,
              q.followup_limit,
              q.pending_action,
              q.last_op_id,
              q.is_skipped,
              q.viewed_analysis_in_practice,
              JSON.stringify(q.practice_flags_json ?? []),
              JSON.stringify(q.qa_thread_json ?? []),
              q.eval_result_json ? JSON.stringify(q.eval_result_json) : null,
            ],
          );
          insertedQs.push(qr.rows[0] as unknown as InterviewQuestionRow);
        }
        return { session: s.rows[0] as unknown as InterviewSessionRow, questions: insertedQs };
      });
    },
    async getQuestion(clientId, sessionId, questionId) {
      const rows = await db.query(
        `SELECT ${Q_COLS} FROM interview_questions WHERE id = $1 AND session_id = $2 AND client_id = $3 AND is_deleted = false`,
        [questionId, sessionId, clientId],
      );
      return rows[0] ? (rows[0] as unknown as InterviewQuestionRow) : null;
    },
    async updateQuestion(clientId, sessionId, questionId, patch) {
      const sets: string[] = [];
      const params: unknown[] = [questionId, sessionId, clientId];
      const push = (col: string, val: unknown, jsonb = false) => {
        params.push(jsonb ? JSON.stringify(val) : val);
        sets.push(`${col} = $${params.length}${jsonb ? '::jsonb' : ''}`);
      };
      if (patch.prepared !== undefined) push('prepared', patch.prepared);
      if (patch.main_question_text !== undefined) push('main_question_text', patch.main_question_text);
      if (patch.source_trace_json !== undefined) push('source_trace_json', patch.source_trace_json, true);
      if (patch.bound_bagu_chunk_id !== undefined) push('bound_bagu_chunk_id', patch.bound_bagu_chunk_id);
      if (patch.followup_count !== undefined) push('followup_count', patch.followup_count);
      if (patch.pending_action !== undefined) push('pending_action', patch.pending_action);
      if (patch.last_op_id !== undefined) push('last_op_id', patch.last_op_id);
      if (patch.is_skipped !== undefined) push('is_skipped', patch.is_skipped);
      if (patch.viewed_analysis_in_practice !== undefined) {
        push('viewed_analysis_in_practice', patch.viewed_analysis_in_practice);
      }
      if (patch.practice_flags_json !== undefined) push('practice_flags_json', patch.practice_flags_json, true);
      if (patch.qa_thread_json !== undefined) push('qa_thread_json', patch.qa_thread_json, true);
      if (patch.eval_result_json !== undefined) push('eval_result_json', patch.eval_result_json, true);
      if (sets.length === 0) return this.getQuestion(clientId, sessionId, questionId);

      const rows = await db.query(
        `UPDATE interview_questions
            SET ${sets.join(', ')}, updated_at = NOW()
          WHERE id = $1 AND session_id = $2 AND client_id = $3 AND is_deleted = false
          RETURNING ${Q_COLS}`,
        params,
      );
      return rows[0] ? (rows[0] as unknown as InterviewQuestionRow) : null;
    },
    async updateSession(clientId, sessionId, patch) {
      const sets: string[] = [];
      const params: unknown[] = [sessionId, clientId];
      const push = (col: string, val: unknown, jsonb = false) => {
        params.push(jsonb ? JSON.stringify(val) : val);
        sets.push(`${col} = $${params.length}${jsonb ? '::jsonb' : ''}`);
      };
      if (patch.status !== undefined) push('status', patch.status);
      if (patch.overall_score !== undefined) push('overall_score', patch.overall_score);
      if (patch.eval_summary_json !== undefined) push('eval_summary_json', patch.eval_summary_json, true);
      if (sets.length === 0) return null;

      const rows = await db.query(
        `UPDATE interview_sessions
            SET ${sets.join(', ')}, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false
          RETURNING ${SESS_COLS}`,
        params,
      );
      return rows[0] ? (rows[0] as unknown as InterviewSessionRow) : null;
    },
    async softDeleteSession(clientId, sessionId) {
      const rows = await db.query(
        `UPDATE interview_sessions SET is_deleted = true, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false
          RETURNING id`,
        [sessionId, clientId],
      );
      return rows.length > 0;
    },
  };
}

export function createMistakeRepo(db: Db): MistakePort {
  const COLS =
    'id, client_id, session_id, question_id, job_role, skill_name, main_question_text, user_answer_summary, qa_thread_json, deduction_reasons_json, standard_answer_md, bound_bagu_chunk_id, bagu_source_doc, bagu_source_quote, bagu_snapshot_md, score, max_score, practice_flags_json, review_count, mastery_status, created_at';

  return {
    async list(clientId, filter) {
      return asRows<MistakeRow>(
        await db.query(
          `SELECT ${COLS} FROM mistake_book
            WHERE client_id = $1 AND is_deleted = false
              AND ($2::text IS NULL OR job_role = $2)
              AND ($3::text IS NULL OR mastery_status = $3)
            ORDER BY created_at DESC`,
          [clientId, filter?.jobRole ?? null, filter?.masteryStatus ?? null],
        ),
      );
    },
    async upsertBatch(rows) {
      const out: MistakeRow[] = [];
      for (const row of rows) {
        const res = await db.query(
          `INSERT INTO mistake_book
             (id, client_id, session_id, question_id, job_role, skill_name, main_question_text, user_answer_summary, qa_thread_json, deduction_reasons_json, standard_answer_md, bound_bagu_chunk_id, bagu_source_doc, bagu_source_quote, bagu_snapshot_md, score, max_score, practice_flags_json, mastery_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19)
           ON CONFLICT (id) DO UPDATE SET
             user_answer_summary = EXCLUDED.user_answer_summary,
             deduction_reasons_json = EXCLUDED.deduction_reasons_json,
             standard_answer_md = EXCLUDED.standard_answer_md,
             bagu_snapshot_md = EXCLUDED.bagu_snapshot_md,
             score = EXCLUDED.score,
             max_score = EXCLUDED.max_score,
             practice_flags_json = EXCLUDED.practice_flags_json,
             is_deleted = false,
             updated_at = NOW()
           WHERE mistake_book.client_id = EXCLUDED.client_id
           RETURNING ${COLS}`,
          [
            row.id,
            row.client_id,
            row.session_id,
            row.question_id,
            row.job_role,
            row.skill_name,
            row.main_question_text,
            row.user_answer_summary,
            JSON.stringify(row.qa_thread_json ?? []),
            JSON.stringify(row.deduction_reasons_json ?? []),
            row.standard_answer_md,
            row.bound_bagu_chunk_id,
            row.bagu_source_doc,
            row.bagu_source_quote,
            row.bagu_snapshot_md,
            row.score,
            row.max_score,
            JSON.stringify(row.practice_flags_json ?? []),
            row.mastery_status,
          ],
        );
        if (res[0]) out.push(res[0] as unknown as MistakeRow);
      }
      return out;
    },
    async updateMastery(clientId, id, masteryStatus) {
      const rows = await db.query(
        `UPDATE mistake_book
            SET mastery_status = $3, review_count = review_count + 1, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false
          RETURNING ${COLS}`,
        [id, clientId, masteryStatus],
      );
      return rows[0] ? (rows[0] as unknown as MistakeRow) : null;
    },
    async softDelete(clientId, id) {
      const count = await db.exec(
        `UPDATE mistake_book SET is_deleted = true, updated_at = NOW()
          WHERE id = $1 AND client_id = $2 AND is_deleted = false`,
        [id, clientId],
      );
      return count > 0;
    },
  };
}
