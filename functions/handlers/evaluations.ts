/**
 * 整场逐题并发批改与定稿 handlers：
 * - evaluateQuestion：前端按并发池逐题调用，防 Serverless 超时，带 op_id 幂等；
 * - finalizeEvaluation：若仍有未评题，返回 { status: 'partial', missing_question_ids } 而非静默零分；
 * - getEvaluation：供刷新重进复盘页重建。
 */

import { ApiError, readBodyObject, readOpId } from '../_shared/http.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import { buildEvaluatorPrompt, buildPackEvaluatorPrompt, extractJsonObject } from '../_shared/prompts.ts';
import type { HandlerCtx } from '../context.ts';
import { readQuestionPack, sanitizeSourceTrace } from './interviews.ts';

function normalizeScore(raw: unknown, fallback: number): number {
  const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
  return num > 10 ? Math.round((num / 10) * 2) / 2 : Math.max(0, Math.min(10, num));
}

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
      let candIdx = 0;
      const qaTranscript = q.qa_thread_json
        .map((t) => {
          if (t.role === 'interviewer') {
            return t.isFollowup
              ? `[面试官·追问#${String(t.followupRound ?? 1)}] ${String(t.content ?? '')}`
              : `[面试官·主问] ${String(t.content ?? '')}`;
          }
          candIdx += 1;
          return `[候选人·第${candIdx}轮作答] ${String(t.content ?? '')}`;
        })
        .join('\n\n');
      const candidateText = q.qa_thread_json
        .filter((t) => t.role === 'candidate')
        .map((t) => String(t.content ?? ''))
        .join('\n\n');

      const pack = readQuestionPack(q.source_trace_json);
      if (pack) {
        const packQuote =
          pack.linkedBaguTopics.length > 0
            ? pack.linkedBaguTopics
                .map((t) => `【${t.category}】${t.title}${t.sourceDoc ? `｜${t.sourceDoc}` : ''}`)
                .join('；')
            : '按简历项目工程链路与岗位标准评判';

        // 跳过或空作答且已有判定包：零模型调用直接判 0 分并输出完整参考答案与考点清单
        if (q.is_skipped || !candidateText.trim()) {
          const evalResult = {
            score: 0,
            maxScore: 10,
            hitPoints: [] as string[],
            missedPoints: pack.keyPoints.length > 0 ? pack.keyPoints : ['本题未作答或已跳过'],
            standardAnswerMd: pack.referenceAnswerMd || '按核心工程原理与实践要点组织作答。',
            baguSourceQuote: packQuote,
            questionStyle: pack.questionStyle,
            linkedBaguTopics: pack.linkedBaguTopics.map((t) => ({
              ...t,
              mastered: false,
              note: '未作答或已跳过',
            })),
            recommendMistake: true,
          };
          await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
            eval_result_json: evalResult,
            last_op_id: opId,
          });
          return { questionId: qid, evalResult, engine: 'pack_fast_skip', op_id: opId };
        }

        const persona = await ctx.services.personas.get(ctx.clientId);
        const needReferenceAnswer = !pack.referenceAnswerMd.trim();
        const llmRes = await ctx.llm.chat({
          stage: 'evaluator',
          jsonMode: true,
          messages: buildPackEvaluatorPrompt({
            stem: q.main_question_text ?? '',
            qaTranscript: qaTranscript || candidateText,
            pack,
            followedRounds: q.followup_count,
            practiceFlags: q.practice_flags_json,
            jobRole: found.session.job_role,
            stage: persona?.stage,
            needReferenceAnswer,
          }),
          meta: { kind: 'evaluate', isSkipped: q.is_skipped, answer: candidateText, pack },
        });

        const parsed = (extractJsonObject(llmRes.text) ?? {}) as Record<string, unknown>;
        const score = normalizeScore(parsed.score, 6.5);
        const masteryByChunk = new Map<string, { mastered: boolean; note?: string }>();
        if (Array.isArray(parsed.topicMastery)) {
          for (const item of parsed.topicMastery) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const cid = String(rec.chunkId ?? '').trim();
            if (!cid) continue;
            masteryByChunk.set(cid, {
              mastered: typeof rec.mastered === 'boolean' ? rec.mastered : score >= 6,
              ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note.trim() } : {}),
            });
          }
        }

        const evalResult = {
          score,
          maxScore: 10,
          hitPoints: Array.isArray(parsed.hitPoints) ? parsed.hitPoints : [],
          missedPoints: Array.isArray(parsed.missedPoints) ? parsed.missedPoints : [],
          standardAnswerMd:
            pack.referenceAnswerMd.trim() ||
            (typeof parsed.standardAnswerMd === 'string' && parsed.standardAnswerMd.trim()
              ? parsed.standardAnswerMd.trim()
              : '按核心工程原理与实践要点组织作答。'),
          baguSourceQuote: packQuote,
          questionStyle: pack.questionStyle,
          linkedBaguTopics: pack.linkedBaguTopics.map((t) => {
            const m = masteryByChunk.get(t.chunkId);
            return {
              ...t,
              mastered: m ? m.mastered : score >= 6,
              ...(m?.note ? { note: m.note } : {}),
            };
          }),
          recommendMistake:
            typeof parsed.recommendMistake === 'boolean' ? parsed.recommendMistake : score < 6,
        };

        await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
          eval_result_json: evalResult,
          last_op_id: opId,
        });
        return { questionId: qid, evalResult, engine: llmRes.engine, op_id: opId };
      }

      // 兜底路径：兼容无 _pack 的历史会话
      const extraIds = Array.isArray(q.source_trace_json?.boundBaguChunkIds)
        ? (q.source_trace_json?.boundBaguChunkIds as unknown[])
            .map((x) => String(x))
            .filter((id) => id && id !== q.bound_bagu_chunk_id)
            .slice(0, 2)
        : [];
      const [chunk, ...extraRaw] = await Promise.all([
        q.bound_bagu_chunk_id
          ? ctx.services.knowledge.getBagu(ctx.clientId, q.bound_bagu_chunk_id)
          : Promise.resolve(null),
        ...extraIds.map((id) => ctx.services.knowledge.getBagu(ctx.clientId, id)),
      ]);
      const extraReferenceChunks = extraRaw
        .filter((c): c is NonNullable<typeof c> => Boolean(c))
        .map((c) => ({ title: c.title, category: c.category, contentMd: c.content_md }));

      const persona = await ctx.services.personas.get(ctx.clientId);
      const llmRes = await ctx.llm.chat({
        stage: 'evaluator',
        jsonMode: true,
        messages: buildEvaluatorPrompt({
          stem: q.main_question_text ?? '',
          answer: qaTranscript || candidateText,
          referenceChunk: {
            title: chunk?.title ?? q.main_question_text ?? '',
            category: chunk?.category ?? '综合',
            contentMd: chunk?.content_md ?? '',
          },
          extraReferenceChunks,
          followedRounds: q.followup_count,
          practiceFlags: q.practice_flags_json,
          jobRole: found.session.job_role,
          stage: persona?.stage,
        }),
        meta: { kind: 'evaluate', isSkipped: q.is_skipped, answer: candidateText, chunk },
      });

      const parsed = (extractJsonObject(llmRes.text) ?? {}) as Record<string, unknown>;
      const normalizedScore = q.is_skipped ? 0 : normalizeScore(parsed.score, !candidateText.trim() ? 0 : 6.5);

      const evalResult = {
        score: normalizedScore,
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

  /** 未出过的计划槽位不判分、不计入总分，否则空题位的 0 分会拖低综合得分 */
  const asked = found.questions.filter(
    (q) => q.prepared && String(q.main_question_text ?? '').trim().length > 0,
  );

  const missingQuestionIds = asked.filter((q) => !q.eval_result_json).map((q) => q.id);
  if (missingQuestionIds.length > 0) {
    return {
      status: 'partial',
      sessionId: sid,
      missing_question_ids: missingQuestionIds,
    };
  }

  const totalScore = asked.reduce(
    (sum, q) => sum + (q.is_skipped ? 0 : Number(q.eval_result_json?.score ?? 0)),
    0,
  );
  const maxTotal = asked.reduce((sum, q) => sum + Number(q.eval_result_json?.maxScore ?? 10), 0);
  const normalized = maxTotal > 0 ? Math.round((totalScore / maxTotal) * 100) : 0;
  const recommendedMistakeIds = asked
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
      sourceTrace: sanitizeSourceTrace(q.source_trace_json, false),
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
