/**
 * 整场逐题并发批改与定稿 handlers：
 * - evaluateQuestion：前端按并发池逐题调用，防 Serverless 超时，带 op_id 幂等；
 * - finalizeEvaluation：若仍有未评题，返回 { status: 'partial', missing_question_ids } 而非静默零分；
 * - getEvaluation：供刷新重进复盘页重建。
 */

import { ApiError, readBodyObject, readOpId } from '../_shared/http.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import { buildEvaluatorPrompt, extractJsonObject } from '../_shared/prompts.ts';
import type { HandlerCtx } from '../context.ts';

export async function evaluateInterviewQuestion(ctx: HandlerCtx): Promise<unknown> {
  const { sid, qid } = ctx.req.params;
  const found = await ctx.services.interviews.getSession(ctx.clientId, sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${sid} 不存在`);
  const q = found.questions.find((item) => item.id === qid);
  if (!q) throw new ApiError('NOT_FOUND', `题目 ${qid} 不存在`);

  const body = readBodyObject(ctx.req.body);
  const opId = readOpId(ctx.req.headers, body) || deterministicOpId('eval', ctx.clientId, sid, qid);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'evaluation.question' },
    async () => {
      if (found.session.status === 'in_progress' || found.session.status === 'completed') {
        await ctx.services.interviews.updateSession(ctx.clientId, sid, { status: 'evaluating' });
      }
      const chunk = q.bound_bagu_chunk_id
        ? await ctx.services.knowledge.getBagu(ctx.clientId, q.bound_bagu_chunk_id)
        : null;
      const answer = q.qa_thread_json
        .filter((t) => t.role === 'candidate')
        .map((t) => String(t.content ?? ''))
        .join('\n\n');

      const persona = await ctx.services.personas.get(ctx.clientId);
      const llmRes = await ctx.llm.chat({
        stage: 'evaluator',
        jsonMode: true,
        messages: buildEvaluatorPrompt({
          stem: q.main_question_text ?? '',
          answer,
          referenceChunk: {
            title: chunk?.title ?? q.main_question_text ?? '',
            category: chunk?.category ?? '综合',
            contentMd: chunk?.content_md ?? '',
          },
          followedRounds: q.followup_count,
          practiceFlags: q.practice_flags_json,
          jobRole: found.session.job_role,
          stage: persona?.stage,
        }),
        meta: { kind: 'evaluate', isSkipped: q.is_skipped, answer, chunk },
      });

      const parsed = (extractJsonObject(llmRes.text) ?? {}) as Record<string, unknown>;
      const rawScore = typeof parsed.score === 'number' ? parsed.score : q.is_skipped || !answer.trim() ? 0 : 6.5;
      const normalizedScore = rawScore > 10 ? Math.round((rawScore / 10) * 2) / 2 : Math.max(0, Math.min(10, rawScore));

      const evalResult = {
        score: q.is_skipped ? 0 : normalizedScore,
        maxScore: 10,
        hitPoints: Array.isArray(parsed.hitPoints) ? parsed.hitPoints : [],
        missedPoints: Array.isArray(parsed.missedPoints) ? parsed.missedPoints : [],
        standardAnswerMd:
          typeof parsed.standardAnswerMd === 'string' && parsed.standardAnswerMd.trim()
            ? parsed.standardAnswerMd
            : chunk?.content_md ?? '按项目评估维度组织回答。',
        baguSourceQuote:
          typeof parsed.baguSourceQuote === 'string' && parsed.baguSourceQuote.trim()
            ? parsed.baguSourceQuote
            : chunk
              ? `${chunk.title}｜${chunk.source_doc ?? ''}`
              : '项目维度评估',
        recommendMistake:
          typeof parsed.recommendMistake === 'boolean'
            ? parsed.recommendMistake
            : q.is_skipped || normalizedScore < 6,
      };

      await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
        eval_result_json: evalResult,
        last_op_id: opId,
      });

      return { questionId: qid, evalResult, engine: llmRes.engine, op_id: opId };
    },
  );
  return { ...outcome.result, replayed: outcome.replayed };
}

export async function finalizeEvaluation(ctx: HandlerCtx): Promise<unknown> {
  const { sid } = ctx.req.params;
  const found = await ctx.services.interviews.getSession(ctx.clientId, sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${sid} 不存在`);

  const missingQuestionIds = found.questions.filter((q) => !q.eval_result_json).map((q) => q.id);
  if (missingQuestionIds.length > 0) {
    return {
      status: 'partial',
      sessionId: sid,
      missing_question_ids: missingQuestionIds,
    };
  }

  const totalScore = found.questions.reduce(
    (sum, q) => sum + (q.is_skipped ? 0 : Number(q.eval_result_json?.score ?? 0)),
    0,
  );
  const maxTotal = found.questions.reduce((sum, q) => sum + Number(q.eval_result_json?.maxScore ?? 10), 0);
  const normalized = maxTotal > 0 ? Math.round((totalScore / maxTotal) * 100) : 0;
  const recommendedMistakeIds = found.questions
    .filter((q) => Boolean(q.eval_result_json?.recommendMistake) || q.is_skipped)
    .map((q) => q.id);

  const summary = {
    overallScore: normalized,
    rawScore: totalScore,
    maxScore: maxTotal,
    recommendedMistakeIds,
  };
  await ctx.services.interviews.updateSession(ctx.clientId, sid, {
    status: 'evaluated',
    overall_score: normalized,
    eval_summary_json: summary,
  });

  return {
    status: 'ok',
    sessionId: sid,
    ...summary,
  };
}

export async function getEvaluation(ctx: HandlerCtx): Promise<unknown> {
  const { sid } = ctx.req.params;
  const found = await ctx.services.interviews.getSession(ctx.clientId, sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${sid} 不存在`);
  if (found.session.mode === 'strict' && found.session.status === 'in_progress') {
    throw new ApiError('STRICT_MODE_FORBIDDEN', '实战模式尚未交卷，不可提前查看批改与答案', { status: 403 });
  }
  return {
    session: {
      id: found.session.id,
      resumeVersionId: found.session.resume_version_id,
      jdId: found.session.jd_id,
      skillIds: found.session.skill_ids_json ?? [],
      mode: found.session.mode,
      analysisMode: found.session.analysis_mode,
      jobRole: found.session.job_role,
      questionCount: found.session.total_questions,
      followupLimit: found.session.max_followups,
      status: found.session.status,
      overallScore: found.session.overall_score ?? undefined,
      evalSummary: found.session.eval_summary_json,
      createdAt: found.session.created_at,
    },
    questions: found.questions.map((q) => ({
      id: q.id,
      seqIndex: q.seq_index,
      questionType: q.question_type,
      prepared: q.prepared,
      mainQuestion: q.main_question_text ?? '',
      sourceTrace: q.source_trace_json,
      boundBaguChunkId: q.bound_bagu_chunk_id ?? '',
      followupCount: q.followup_count,
      followupLimit: q.followup_limit,
      isSkipped: q.is_skipped,
      viewedAnalysisInPractice: q.viewed_analysis_in_practice,
      practiceFlags: q.practice_flags_json ?? [],
      pendingAction: q.pending_action,
      qaThread: q.qa_thread_json ?? [],
      evalResult: q.eval_result_json ?? undefined,
    })),
  };
}
