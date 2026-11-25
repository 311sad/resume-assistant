/** 错题本 handlers：用户交互确认后批量写入自包含快照，支持按岗位/掌握态查询与管理 */

import { ApiError, jsonOk, readBodyObject, readOpId } from '../_shared/http.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import type { HandlerCtx } from '../context.ts';
import type { MistakeRow } from '../services.ts';

function toMistakeView(row: MistakeRow) {
  return {
    id: row.id,
    sessionId: row.session_id,
    questionId: row.question_id,
    jobRole: row.job_role,
    skillName: row.skill_name ?? '',
    mainQuestion: row.main_question_text,
    userAnswerSummary: row.user_answer_summary,
    deductionReasons: row.deduction_reasons_json ?? [],
    standardAnswerMd: row.standard_answer_md,
    boundBaguChunkId: row.bound_bagu_chunk_id ?? '',
    baguSourceDoc: row.bagu_source_doc ?? '内置八股切片库',
    baguSourceQuote: row.bagu_source_quote ?? '',
    baguSnapshotMd: row.bagu_snapshot_md,
    score: row.score ?? 0,
    maxScore: row.max_score ?? 10,
    masteryStatus: row.mastery_status,
    practiceFlags: row.practice_flags_json ?? [],
    reviewCount: row.review_count,
    createdAt: row.created_at,
  };
}

export async function listMistakes(ctx: HandlerCtx): Promise<unknown> {
  const rows = await ctx.services.mistakes.list(ctx.clientId, {
    jobRole: ctx.req.query.job_role || undefined,
    masteryStatus: ctx.req.query.mastery_status || undefined,
  });
  return { items: rows.map(toMistakeView), total: rows.length };
}

export async function commitMistakesBatch(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const questionIds = Array.isArray(body.question_ids)
    ? body.question_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  const sessionId = typeof (body.session_id ?? body.sessionId) === 'string'
    ? String(body.session_id ?? body.sessionId)
    : '';

  const rows: Array<Omit<MistakeRow, 'created_at' | 'review_count'>> = [];

  let loadedFromSession = false;
  if (sessionId && questionIds.length > 0) {
    const found = await ctx.services.interviews.getSession(ctx.clientId, sessionId);
    if (!found && rawItems.length === 0) {
      throw new ApiError('NOT_FOUND', `面试会话 ${sessionId} 不存在`);
    }
    if (found) {
      loadedFromSession = true;
      for (const qid of questionIds) {
        const q = found.questions.find((item) => item.id === qid);
        if (!q || !q.eval_result_json) continue;
        const evalRes = q.eval_result_json;
        const bagu = q.bound_bagu_chunk_id
          ? await ctx.services.knowledge.getBagu(ctx.clientId, q.bound_bagu_chunk_id)
          : null;
        const candSummary = q.is_skipped
          ? '练习模式已跳过本题'
          : q.qa_thread_json
              .filter((t) => t.role === 'candidate')
              .map((t) => String(t.content ?? ''))
              .join(' / ') || '未作答';
        rows.push({
          id: deterministicOpId('mistake', ctx.clientId, q.id),
          client_id: ctx.clientId,
          session_id: found.session.id,
          question_id: q.id,
          job_role: found.session.job_role,
          skill_name: String(q.source_trace_json?.skillTopic ?? ''),
          main_question_text: q.main_question_text ?? '',
          user_answer_summary: candSummary,
          qa_thread_json: q.qa_thread_json,
          deduction_reasons_json: Array.isArray(evalRes.missedPoints) ? (evalRes.missedPoints as string[]) : [],
          standard_answer_md: String(evalRes.standardAnswerMd ?? ''),
          bound_bagu_chunk_id: q.bound_bagu_chunk_id,
          bagu_source_doc: bagu?.source_doc ?? '内置八股切片库',
          bagu_source_quote: String(evalRes.baguSourceQuote ?? ''),
          bagu_snapshot_md: bagu?.content_md ?? String(evalRes.standardAnswerMd ?? ''),
          score: q.is_skipped ? 0 : Number(evalRes.score ?? 0),
          max_score: Number(evalRes.maxScore ?? 10),
          practice_flags_json: q.practice_flags_json,
          mastery_status: 'unmastered',
        });
      }
    }
  }
  if (!loadedFromSession && rawItems.length > 0) {
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      const m = raw as Record<string, unknown>;
      const qid = String(m.questionId ?? m.question_id ?? m.id ?? ctx.services.newId('q'));
      rows.push({
        id: deterministicOpId('mistake', ctx.clientId, qid),
        client_id: ctx.clientId,
        session_id: String(m.sessionId ?? m.session_id ?? 'local'),
        question_id: qid,
        job_role: String(m.jobRole ?? m.job_role ?? 'AI Agent 开发'),
        skill_name: typeof m.skillName === 'string' ? m.skillName : null,
        main_question_text: String(m.mainQuestion ?? m.main_question_text ?? ''),
        user_answer_summary: String(m.userAnswerSummary ?? ''),
        qa_thread_json: Array.isArray(m.qaThread) ? (m.qaThread as Array<Record<string, unknown>>) : [],
        deduction_reasons_json: Array.isArray(m.deductionReasons) ? (m.deductionReasons as string[]) : [],
        standard_answer_md: String(m.standardAnswerMd ?? ''),
        bound_bagu_chunk_id: typeof m.boundBaguChunkId === 'string' ? m.boundBaguChunkId : null,
        bagu_source_doc: typeof m.baguSourceDoc === 'string' ? m.baguSourceDoc : null,
        bagu_source_quote: typeof m.baguSourceQuote === 'string' ? m.baguSourceQuote : null,
        bagu_snapshot_md: String(m.baguSnapshotMd ?? m.standardAnswerMd ?? ''),
        score: typeof m.score === 'number' ? m.score : 0,
        max_score: typeof m.maxScore === 'number' ? m.maxScore : 10,
        practice_flags_json: Array.isArray(m.practiceFlags) ? (m.practiceFlags as string[]) : [],
        mastery_status: 'unmastered',
      });
    }
  }

  if (rows.length === 0) {
    throw new ApiError('VALIDATION_FAILED', '未提供可收录的错题条目');
  }

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('mistakes-batch', ctx.clientId, rows.map((r) => r.question_id).sort().join(','));

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'mistakes.batch' },
    async () => {
      const saved = await ctx.services.mistakes.upsertBatch(rows);
      return { items: saved.map(toMistakeView), count: saved.length, op_id: opId };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function updateMistakeMastery(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const raw = String(body.mastery_status ?? body.masteryStatus ?? '');
  if (raw !== 'unmastered' && raw !== 'mastered') {
    throw new ApiError('VALIDATION_FAILED', 'mastery_status 只允许 unmastered | mastered');
  }
  const updated = await ctx.services.mistakes.updateMastery(ctx.clientId, ctx.req.params.id, raw);
  if (!updated) throw new ApiError('NOT_FOUND', `错题 ${ctx.req.params.id} 不存在`);
  return { item: toMistakeView(updated) };
}

export async function deleteMistake(ctx: HandlerCtx): Promise<unknown> {
  const deleted = await ctx.services.mistakes.softDelete(ctx.clientId, ctx.req.params.id);
  if (!deleted) throw new ApiError('NOT_FOUND', `错题 ${ctx.req.params.id} 不存在`);
  return { deleted: true, id: ctx.req.params.id };
}
