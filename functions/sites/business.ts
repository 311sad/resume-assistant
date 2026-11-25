/**
 * 业务领域数据访问（Qoder Sites 托管数据库）：目标 JD、简历版本链、模拟面试状态机、错题本。
 * 与 server/src/business_repo.ts 保持同一端口契约与 client_id 隔离/软删除语义；
 * 平台没有事务与原始 SQL，版本号等并发点改用唯一约束 + 重试、条件更新收敛。
 */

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
} from '../services.ts';
import {
  jsonArray,
  jsonObject,
  number,
  numberOrNull,
  readOne,
  readRows,
  scoreText,
  text,
  truthy,
  writeRows,
  type Row,
  type DataClient,
} from './db.ts';

const nowIso = () => new Date().toISOString();

const RESUME_COLS = 'id,client_id,title,current_version_id,source_storage_key,created_at';
const VER_COLS =
  'id,client_id,resume_id,version_no,parent_version_id,content_md,sections_json,analysis_mode,target_jd_text,used_exemplar_rag,last_analysis_report_json,change_summary,created_at';
const SESS_COLS =
  'id,client_id,resume_version_id,jd_id,target_jd_text,skill_id,skill_ids_json,mode,analysis_mode,job_role,total_questions,max_followups,status,overall_score,eval_summary_json,created_at';
const Q_COLS =
  'id,client_id,session_id,seq_index,question_type,prepared,main_question_text,source_trace_json,bound_bagu_chunk_id,followup_count,followup_limit,pending_action,last_op_id,is_skipped,viewed_analysis_in_practice,practice_flags_json,qa_thread_json,eval_result_json';
const MISTAKE_COLS =
  'id,client_id,session_id,question_id,job_role,skill_name,main_question_text,user_answer_summary,qa_thread_json,deduction_reasons_json,standard_answer_md,bound_bagu_chunk_id,bagu_source_doc,bagu_source_quote,bagu_snapshot_md,score,max_score,practice_flags_json,review_count,mastery_status,created_at';

function toResume(row: Row): ResumeRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    title: text(row.title),
    current_version_id: row.current_version_id ? text(row.current_version_id) : null,
    source_storage_key: row.source_storage_key ? text(row.source_storage_key) : null,
    created_at: text(row.created_at),
  };
}

function toVersion(row: Row): ResumeVersionRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    resume_id: text(row.resume_id),
    version_no: number(row.version_no),
    parent_version_id: row.parent_version_id ? text(row.parent_version_id) : null,
    content_md: text(row.content_md),
    sections_json: jsonObject(row.sections_json, {} as ResumeVersionRow['sections_json']),
    analysis_mode: row.analysis_mode ? text(row.analysis_mode) : null,
    target_jd_text: row.target_jd_text ? text(row.target_jd_text) : null,
    used_exemplar_rag: truthy(row.used_exemplar_rag),
    last_analysis_report_json: row.last_analysis_report_json ?? null,
    change_summary: row.change_summary ? text(row.change_summary) : null,
    created_at: text(row.created_at),
  };
}

function toSession(row: Row): InterviewSessionRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    resume_version_id: text(row.resume_version_id),
    jd_id: row.jd_id ? text(row.jd_id) : null,
    target_jd_text: text(row.target_jd_text),
    skill_id: row.skill_id ? text(row.skill_id) : null,
    skill_ids_json: jsonArray(row.skill_ids_json),
    mode: text(row.mode, 'practice') === 'strict' ? 'strict' : 'practice',
    analysis_mode: text(row.analysis_mode, 'general') === 'jd_targeted' ? 'jd_targeted' : 'general',
    job_role: text(row.job_role),
    total_questions: number(row.total_questions),
    max_followups: number(row.max_followups),
    status: text(row.status, 'in_progress') as InterviewSessionRow['status'],
    overall_score: numberOrNull(row.overall_score),
    eval_summary_json: row.eval_summary_json ?? null,
    created_at: text(row.created_at),
  };
}

function toQuestion(row: Row): InterviewQuestionRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    session_id: text(row.session_id),
    seq_index: number(row.seq_index),
    question_type: text(row.question_type, 'project') === 'bagu' ? 'bagu' : 'project',
    prepared: truthy(row.prepared),
    main_question_text: row.main_question_text ? text(row.main_question_text) : null,
    source_trace_json: jsonObject(row.source_trace_json, {}),
    bound_bagu_chunk_id: row.bound_bagu_chunk_id ? text(row.bound_bagu_chunk_id) : null,
    followup_count: number(row.followup_count),
    followup_limit: number(row.followup_limit),
    pending_action: row.pending_action ? text(row.pending_action) : null,
    last_op_id: row.last_op_id ? text(row.last_op_id) : null,
    is_skipped: truthy(row.is_skipped),
    viewed_analysis_in_practice: truthy(row.viewed_analysis_in_practice),
    practice_flags_json: jsonArray(row.practice_flags_json),
    qa_thread_json: jsonObject<Array<Record<string, unknown>>>(row.qa_thread_json, []),
    eval_result_json:
      row.eval_result_json && typeof row.eval_result_json === 'object'
        ? (row.eval_result_json as Record<string, unknown>)
        : null,
  };
}

function toMistake(row: Row): MistakeRow {
  return {
    id: text(row.id),
    client_id: text(row.client_id),
    session_id: text(row.session_id),
    question_id: text(row.question_id),
    job_role: text(row.job_role),
    skill_name: row.skill_name ? text(row.skill_name) : null,
    main_question_text: text(row.main_question_text),
    user_answer_summary: text(row.user_answer_summary),
    qa_thread_json: jsonObject<Array<Record<string, unknown>>>(row.qa_thread_json, []),
    deduction_reasons_json: jsonArray(row.deduction_reasons_json),
    standard_answer_md: text(row.standard_answer_md),
    bound_bagu_chunk_id: row.bound_bagu_chunk_id ? text(row.bound_bagu_chunk_id) : null,
    bagu_source_doc: row.bagu_source_doc ? text(row.bagu_source_doc) : null,
    bagu_source_quote: row.bagu_source_quote ? text(row.bagu_source_quote) : null,
    bagu_snapshot_md: text(row.bagu_snapshot_md),
    score: numberOrNull(row.score),
    max_score: numberOrNull(row.max_score),
    practice_flags_json: jsonArray(row.practice_flags_json),
    review_count: number(row.review_count),
    mastery_status: text(row.mastery_status, 'unmastered') === 'mastered' ? 'mastered' : 'unmastered',
    created_at: text(row.created_at),
  };
}

export function createTargetJdRepo(db: DataClient): TargetJdPort {
  const COLS = 'id,client_id,job_role,title,content_md,created_at';
  return {
    async list(clientId) {
      const rows = await readRows(
        db
          .from('target_jds')
          .select(COLS)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .order('created_at', { ascending: false }),
      );
      return rows.map((r) => ({
        id: text(r.id),
        client_id: text(r.client_id),
        job_role: text(r.job_role),
        title: text(r.title),
        content_md: text(r.content_md),
        created_at: text(r.created_at),
      })) as TargetJdRow[];
    },
    async get(clientId, id) {
      const row = await readOne(
        db.from('target_jds').select(COLS).eq('id', id).eq('client_id', clientId).eq('is_deleted', false),
      );
      return row
        ? ({
            id: text(row.id),
            client_id: text(row.client_id),
            job_role: text(row.job_role),
            title: text(row.title),
            content_md: text(row.content_md),
            created_at: text(row.created_at),
          } as TargetJdRow)
        : null;
    },
    async upsert(row) {
      const payload = {
        id: row.id,
        client_id: row.client_id,
        job_role: row.job_role,
        title: row.title,
        content_md: row.content_md,
        is_deleted: false,
      };
      const inserted = await writeRows(db.from('target_jds').insertIfAbsent(payload, { onConflict: 'id' }).select(COLS));
      let written = inserted[0] ?? null;
      if (!written) {
        const updated = await writeRows(
          db
            .from('target_jds')
            .update({
              job_role: row.job_role,
              title: row.title,
              content_md: row.content_md,
              is_deleted: false,
              updated_at: nowIso(),
            })
            .eq('id', row.id)
            .eq('client_id', row.client_id)
            .select(COLS),
        );
        written = updated[0] ?? null;
      }
      if (!written) throw new Error('target_jd_owned_by_another_client');
      return {
        id: text(written.id),
        client_id: text(written.client_id),
        job_role: text(written.job_role),
        title: text(written.title),
        content_md: text(written.content_md),
        created_at: text(written.created_at),
      } as TargetJdRow;
    },
    async softDelete(clientId, id) {
      const rows = await writeRows(
        db
          .from('target_jds')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('id', id)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
      return rows.length > 0;
    },
  };
}

export function createResumeRepo(db: DataClient): ResumePort {
  const insertVersion = async (input: Omit<ResumeVersionRow, 'created_at'> & { version_no: number }) => {
    const payload: Row = {
      id: input.id,
      client_id: input.client_id,
      resume_id: input.resume_id,
      version_no: input.version_no,
      parent_version_id: input.parent_version_id,
      content_md: input.content_md,
      sections_json: input.sections_json,
      analysis_mode: input.analysis_mode,
      target_jd_text: input.target_jd_text,
      used_exemplar_rag: input.used_exemplar_rag,
      last_analysis_report_json: input.last_analysis_report_json ?? null,
      change_summary: input.change_summary,
    };
    const rows = await writeRows(db.from('resume_versions').insert(payload).select(VER_COLS));
    return toVersion(rows[0]);
  };

  return {
    async list(clientId) {
      const rows = await readRows(
        db
          .from('resumes')
          .select(RESUME_COLS)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .order('created_at', { ascending: false }),
      );
      return rows.map(toResume);
    },
    async get(clientId, resumeId) {
      const resume = await readOne(
        db.from('resumes').select(RESUME_COLS).eq('id', resumeId).eq('client_id', clientId).eq('is_deleted', false),
      );
      if (!resume) return null;
      const versions = await readRows(
        db
          .from('resume_versions')
          .select(VER_COLS)
          .eq('resume_id', resumeId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .order('version_no', { ascending: true }),
      );
      return { resume: toResume(resume), versions: versions.map(toVersion) };
    },
    async getVersion(clientId, versionId) {
      const row = await readOne(
        db
          .from('resume_versions')
          .select(VER_COLS)
          .eq('id', versionId)
          .eq('client_id', clientId)
          .eq('is_deleted', false),
      );
      return row ? toVersion(row) : null;
    },
    async createWithV1({ resume, version }) {
      const created = await writeRows(
        db
          .from('resumes')
          .insert({
            id: resume.id,
            client_id: resume.client_id,
            title: resume.title,
            current_version_id: version.id,
            source_storage_key: resume.source_storage_key,
          })
          .select(RESUME_COLS),
      );
      try {
        const v = await insertVersion({ ...version, version_no: 1 });
        return { resume: toResume(created[0]), version: v };
      } catch (err) {
        await writeRows(
          db
            .from('resumes')
            .update({ is_deleted: true, updated_at: nowIso() })
            .eq('id', resume.id)
            .eq('client_id', resume.client_id)
            .select('id'),
        ).catch(() => undefined);
        throw err;
      }
    },
    async appendVersion(input) {
      // 无事务：唯一约束 (client_id, resume_id, version_no) + 重算重试收敛并发
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const latest = await readRows(
          db
            .from('resume_versions')
            .select('version_no')
            .eq('resume_id', input.resume_id)
            .eq('client_id', input.client_id)
            .order('version_no', { ascending: false })
            .limit(1),
        );
        const nextNo = number(latest[0]?.version_no) + 1;
        try {
          const version = await insertVersion({ ...input, version_no: nextNo });
          await writeRows(
            db
              .from('resumes')
              .update({ current_version_id: input.id, updated_at: nowIso() })
              .eq('id', input.resume_id)
              .eq('client_id', input.client_id)
              .select('id'),
          );
          return version;
        } catch (err) {
          // 上一次其实已写入成功（随后更新失败）时，按同一 id 重读收敛，避免重复追加
          const existing = await readOne(
            db
              .from('resume_versions')
              .select(VER_COLS)
              .eq('id', input.id)
              .eq('client_id', input.client_id)
              .eq('is_deleted', false),
          );
          if (existing) {
            await writeRows(
              db
                .from('resumes')
                .update({ current_version_id: input.id, updated_at: nowIso() })
                .eq('id', input.resume_id)
                .eq('client_id', input.client_id)
                .select('id'),
            ).catch(() => undefined);
            return toVersion(existing);
          }
          if (attempt === 2) throw err;
        }
      }
      throw new Error('append_version_conflict');
    },
    async rename(clientId, resumeId, title) {
      const rows = await writeRows(
        db
          .from('resumes')
          .update({ title, updated_at: nowIso() })
          .eq('id', resumeId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select(RESUME_COLS),
      );
      return rows[0] ? toResume(rows[0]) : null;
    },
    async softDelete(clientId, resumeId) {
      const rows = await writeRows(
        db
          .from('resumes')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('id', resumeId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
      return rows.length > 0;
    },
    async softDeleteVersion(clientId, resumeId, versionId) {
      const active = await readRows(
        db
          .from('resume_versions')
          .select('id,version_no')
          .eq('resume_id', resumeId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .order('version_no', { ascending: true }),
      );
      if (!active.some((v) => text(v.id) === versionId)) return { deleted: false, reason: 'not_found' };
      if (active.length <= 1) return { deleted: false, reason: 'last_version' };
      const updated = await writeRows(
        db
          .from('resume_versions')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('id', versionId)
          .eq('resume_id', resumeId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
      if (updated.length === 0) return { deleted: false, reason: 'not_found' };
      const remaining = active.filter((v) => text(v.id) !== versionId);
      const nextCurrentVersionId = remaining.length ? text(remaining[remaining.length - 1].id) : null;
      const resumeUpdate: Row = { updated_at: nowIso() };
      if (nextCurrentVersionId) resumeUpdate.current_version_id = nextCurrentVersionId;
      // 仅当 current_version_id 仍指向被删版本时才切换，等价于原 CASE 语句
      await writeRows(
        db
          .from('resumes')
          .update(resumeUpdate)
          .eq('id', resumeId)
          .eq('client_id', clientId)
          .eq('current_version_id', versionId)
          .select('id'),
      );
      return { deleted: true, nextCurrentVersionId };
    },
    async updateVersion(clientId, resumeId, versionId, patch) {
      const values: Row = { updated_at: nowIso() };
      if (patch.sections_json !== undefined) values.sections_json = patch.sections_json;
      if (patch.content_md !== undefined) values.content_md = patch.content_md;
      if (patch.last_analysis_report_json !== undefined) {
        values.last_analysis_report_json = patch.last_analysis_report_json;
      }
      if (patch.analysis_mode !== undefined) values.analysis_mode = patch.analysis_mode;
      if (patch.target_jd_text !== undefined) values.target_jd_text = patch.target_jd_text;
      if (patch.used_exemplar_rag !== undefined) values.used_exemplar_rag = patch.used_exemplar_rag;
      const rows = await writeRows(
        db
          .from('resume_versions')
          .update(values)
          .eq('id', versionId)
          .eq('resume_id', resumeId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select(VER_COLS),
      );
      if (rows[0]) {
        await writeRows(
          db
            .from('resumes')
            .update({ updated_at: nowIso() })
            .eq('id', resumeId)
            .eq('client_id', clientId)
            .select('id'),
        );
      }
      return rows[0] ? toVersion(rows[0]) : null;
    },
  };
}

export function createInterviewRepo(db: DataClient): InterviewPort {
  const abandonOpenSessions = (clientId: string) =>
    writeRows(
      db
        .from('interview_sessions')
        .update({ status: 'abandoned', updated_at: nowIso() })
        .eq('client_id', clientId)
        .eq('status', 'in_progress')
        .eq('is_deleted', false)
        .select('id'),
    );

  return {
    async listSessions(clientId) {
      const rows = await readRows(
        db
          .from('interview_sessions')
          .select(SESS_COLS)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .order('created_at', { ascending: false }),
      );
      return rows.map(toSession);
    },
    async getSession(clientId, sessionId) {
      const session = await readOne(
        db
          .from('interview_sessions')
          .select(SESS_COLS)
          .eq('id', sessionId)
          .eq('client_id', clientId)
          .eq('is_deleted', false),
      );
      if (!session) return null;
      const questions = await readRows(
        db
          .from('interview_questions')
          .select(Q_COLS)
          .eq('session_id', sessionId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .order('seq_index', { ascending: true }),
      );
      return { session: toSession(session), questions: questions.map(toQuestion) };
    },
    async hasActiveStrictSession(clientId) {
      const rows = await readRows(
        db
          .from('interview_sessions')
          .select('id,mode,status')
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .order('created_at', { ascending: false })
          .limit(1),
      );
      const latest = rows[0];
      return Boolean(latest && text(latest.mode) === 'strict' && text(latest.status) === 'in_progress');
    },
    async createSessionWithQuestions(session, questions) {
      await abandonOpenSessions(session.client_id);
      const created = await writeRows(
        db
          .from('interview_sessions')
          .insert({
            id: session.id,
            client_id: session.client_id,
            resume_version_id: session.resume_version_id,
            jd_id: session.jd_id,
            target_jd_text: session.target_jd_text,
            skill_id: session.skill_id,
            skill_ids_json: session.skill_ids_json ?? [],
            mode: session.mode,
            analysis_mode: session.analysis_mode,
            job_role: session.job_role,
            total_questions: session.total_questions,
            max_followups: session.max_followups,
            status: session.status,
            overall_score: scoreText(session.overall_score),
            eval_summary_json: session.eval_summary_json ?? null,
          })
          .select(SESS_COLS),
      );
      const inserted: InterviewQuestionRow[] = [];
      try {
        for (const q of questions) {
          const rows = await writeRows(
            db
              .from('interview_questions')
              .insert({
                id: q.id,
                client_id: q.client_id,
                session_id: q.session_id,
                seq_index: q.seq_index,
                question_type: q.question_type,
                prepared: q.prepared,
                main_question_text: q.main_question_text,
                source_trace_json: q.source_trace_json ?? {},
                bound_bagu_chunk_id: q.bound_bagu_chunk_id,
                followup_count: q.followup_count,
                followup_limit: q.followup_limit,
                pending_action: q.pending_action,
                last_op_id: q.last_op_id,
                is_skipped: q.is_skipped,
                viewed_analysis_in_practice: q.viewed_analysis_in_practice,
                practice_flags_json: q.practice_flags_json ?? [],
                qa_thread_json: q.qa_thread_json ?? [],
                eval_result_json: q.eval_result_json ?? null,
              })
              .select(Q_COLS),
          );
          inserted.push(toQuestion(rows[0]));
        }
      } catch (err) {
        await writeRows(
          db
            .from('interview_sessions')
            .update({ is_deleted: true, updated_at: nowIso() })
            .eq('id', session.id)
            .eq('client_id', session.client_id)
            .select('id'),
        ).catch(() => undefined);
        throw err;
      }
      return { session: toSession(created[0]), questions: inserted };
    },
    async getQuestion(clientId, sessionId, questionId) {
      const row = await readOne(
        db
          .from('interview_questions')
          .select(Q_COLS)
          .eq('id', questionId)
          .eq('session_id', sessionId)
          .eq('client_id', clientId)
          .eq('is_deleted', false),
      );
      return row ? toQuestion(row) : null;
    },
    async updateQuestion(clientId, sessionId, questionId, patch) {
      const values: Row = {};
      if (patch.prepared !== undefined) values.prepared = patch.prepared;
      if (patch.main_question_text !== undefined) values.main_question_text = patch.main_question_text;
      if (patch.source_trace_json !== undefined) values.source_trace_json = patch.source_trace_json;
      if (patch.bound_bagu_chunk_id !== undefined) values.bound_bagu_chunk_id = patch.bound_bagu_chunk_id;
      if (patch.followup_count !== undefined) values.followup_count = patch.followup_count;
      if (patch.pending_action !== undefined) values.pending_action = patch.pending_action;
      if (patch.last_op_id !== undefined) values.last_op_id = patch.last_op_id;
      if (patch.is_skipped !== undefined) values.is_skipped = patch.is_skipped;
      if (patch.viewed_analysis_in_practice !== undefined) {
        values.viewed_analysis_in_practice = patch.viewed_analysis_in_practice;
      }
      if (patch.practice_flags_json !== undefined) values.practice_flags_json = patch.practice_flags_json;
      if (patch.qa_thread_json !== undefined) values.qa_thread_json = patch.qa_thread_json;
      if (patch.eval_result_json !== undefined) values.eval_result_json = patch.eval_result_json;
      if (Object.keys(values).length === 0) return this.getQuestion(clientId, sessionId, questionId);
      values.updated_at = nowIso();
      const rows = await writeRows(
        db
          .from('interview_questions')
          .update(values)
          .eq('id', questionId)
          .eq('session_id', sessionId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select(Q_COLS),
      );
      return rows[0] ? toQuestion(rows[0]) : null;
    },
    async updateSession(clientId, sessionId, patch) {
      const values: Row = {};
      if (patch.status !== undefined) values.status = patch.status;
      if (patch.overall_score !== undefined) values.overall_score = scoreText(patch.overall_score);
      if (patch.eval_summary_json !== undefined) values.eval_summary_json = patch.eval_summary_json;
      if (Object.keys(values).length === 0) return null;
      values.updated_at = nowIso();
      const rows = await writeRows(
        db
          .from('interview_sessions')
          .update(values)
          .eq('id', sessionId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select(SESS_COLS),
      );
      return rows[0] ? toSession(rows[0]) : null;
    },
    async softDeleteSession(clientId, sessionId) {
      const rows = await writeRows(
        db
          .from('interview_sessions')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('id', sessionId)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
      return rows.length > 0;
    },
  };
}

export function createMistakeRepo(db: DataClient): MistakePort {
  const updateFromSnapshot = (row: Omit<MistakeRow, 'created_at' | 'review_count'>) =>
    writeRows(
      db
        .from('mistake_book')
        .update({
          user_answer_summary: row.user_answer_summary,
          deduction_reasons_json: row.deduction_reasons_json ?? [],
          standard_answer_md: row.standard_answer_md,
          bagu_snapshot_md: row.bagu_snapshot_md,
          score: scoreText(row.score),
          max_score: scoreText(row.max_score),
          practice_flags_json: row.practice_flags_json ?? [],
          is_deleted: false,
          updated_at: nowIso(),
        })
        .eq('id', row.id)
        .eq('client_id', row.client_id)
        .select(MISTAKE_COLS),
    );

  return {
    async list(clientId, filter) {
      let query = db
        .from('mistake_book')
        .select(MISTAKE_COLS)
        .eq('client_id', clientId)
        .eq('is_deleted', false);
      if (filter?.jobRole) query = query.eq('job_role', filter.jobRole);
      if (filter?.masteryStatus) query = query.eq('mastery_status', filter.masteryStatus);
      const rows = await readRows(query.order('created_at', { ascending: false }));
      return rows.map(toMistake);
    },
    async upsertBatch(rows) {
      const out: MistakeRow[] = [];
      for (const row of rows) {
        const existing = await readOne(
          db.from('mistake_book').select('id,client_id').eq('id', row.id),
        );
        if (existing) {
          if (text(existing.client_id) !== row.client_id) continue;
          const updated = await updateFromSnapshot(row);
          if (updated[0]) out.push(toMistake(updated[0]));
          continue;
        }
        const inserted = await writeRows(
          db
            .from('mistake_book')
            .insertIfAbsent(
              {
                id: row.id,
                client_id: row.client_id,
                session_id: row.session_id,
                question_id: row.question_id,
                job_role: row.job_role,
                skill_name: row.skill_name,
                main_question_text: row.main_question_text,
                user_answer_summary: row.user_answer_summary,
                qa_thread_json: row.qa_thread_json ?? [],
                deduction_reasons_json: row.deduction_reasons_json ?? [],
                standard_answer_md: row.standard_answer_md,
                bound_bagu_chunk_id: row.bound_bagu_chunk_id,
                bagu_source_doc: row.bagu_source_doc,
                bagu_source_quote: row.bagu_source_quote,
                bagu_snapshot_md: row.bagu_snapshot_md,
                score: scoreText(row.score),
                max_score: scoreText(row.max_score),
                practice_flags_json: row.practice_flags_json ?? [],
                mastery_status: row.mastery_status,
              },
              { onConflict: 'id' },
            )
            .select(MISTAKE_COLS),
        );
        if (inserted[0]) {
          out.push(toMistake(inserted[0]));
          continue;
        }
        // 并发抢占：重读后按快照更新
        const raced = await readOne(db.from('mistake_book').select('id,client_id').eq('id', row.id));
        if (raced && text(raced.client_id) === row.client_id) {
          const updated = await updateFromSnapshot(row);
          if (updated[0]) out.push(toMistake(updated[0]));
        }
      }
      return out;
    },
    async updateMastery(clientId, id, masteryStatus) {
      const current = await readOne(
        db.from('mistake_book').select('review_count').eq('id', id).eq('client_id', clientId).eq('is_deleted', false),
      );
      if (!current) return null;
      const rows = await writeRows(
        db
          .from('mistake_book')
          .update({
            mastery_status: masteryStatus,
            review_count: number(current.review_count) + 1,
            updated_at: nowIso(),
          })
          .eq('id', id)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select(MISTAKE_COLS),
      );
      return rows[0] ? toMistake(rows[0]) : null;
    },
    async softDelete(clientId, id) {
      const rows = await writeRows(
        db
          .from('mistake_book')
          .update({ is_deleted: true, updated_at: nowIso() })
          .eq('id', id)
          .eq('client_id', clientId)
          .eq('is_deleted', false)
          .select('id'),
      );
      return rows.length > 0;
    },
  };
}
