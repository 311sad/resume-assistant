/**
 * 靶向模拟面试有界状态机 handlers：
 * - create：只规划槽位落库，不调用模型；
 * - prepare：逐题召回八股 + 生成题干（实战模式剥离标答防泄题）；
 * - answer：代码级 max_followups 硬熔断，绝不依赖 Prompt 自律；
 * - skip / analysis：实战模式服务端直接 403 STRICT_MODE_FORBIDDEN；
 * - get：断点恢复，实战模式进行中序列化层脱敏。
 */

import {
  ApiError,
  assertPracticeAllowed,
  jsonOk,
  readBodyObject,
  readIntParam,
  readOpId,
  requireString,
} from '../_shared/http.ts';
import { filterByJobRole, searchHybrid } from '../_shared/hybrid_rag.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import { buildInterviewerQuestionPrompt, extractJsonObject } from '../_shared/prompts.ts';
import type { HandlerCtx } from '../context.ts';
import type { InterviewQuestionRow, InterviewSessionRow } from '../services.ts';

function toSessionView(s: InterviewSessionRow) {
  return {
    id: s.id,
    resumeVersionId: s.resume_version_id,
    jdId: s.jd_id,
    skillIds: s.skill_ids_json ?? [],
    mode: s.mode,
    analysisMode: s.analysis_mode,
    jobRole: s.job_role,
    questionCount: s.total_questions,
    followupLimit: s.max_followups,
    status: s.status,
    overallScore: s.overall_score,
    createdAt: s.created_at,
  };
}

/** 实战模式进行中在序列化层剥离 evalResult 与绑定八股详情，防 DevTools 透视 */
function toQuestionView(q: InterviewQuestionRow, stripSecrets: boolean) {
  return {
    id: q.id,
    seqIndex: q.seq_index,
    questionType: q.question_type,
    prepared: q.prepared,
    mainQuestion: q.main_question_text ?? '',
    sourceTrace: q.source_trace_json,
    boundBaguChunkId: stripSecrets ? '' : (q.bound_bagu_chunk_id ?? ''),
    followupCount: q.followup_count,
    followupLimit: q.followup_limit,
    isSkipped: q.is_skipped,
    viewedAnalysisInPractice: q.viewed_analysis_in_practice,
    practiceFlags: q.practice_flags_json ?? [],
    pendingAction: q.pending_action,
    qaThread: q.qa_thread_json ?? [],
    evalResult: stripSecrets ? undefined : (q.eval_result_json ?? undefined),
  };
}

export async function listInterviews(ctx: HandlerCtx): Promise<unknown> {
  const rows = await ctx.services.interviews.listSessions(ctx.clientId);
  return { items: rows.map(toSessionView), total: rows.length };
}

export async function createInterview(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const resumeVersionId = requireString(body.resumeVersionId ?? body.resume_version_id, 'resumeVersionId');
  const mode = body.mode === 'practice' ? 'practice' : 'strict';
  const analysisMode = body.analysisMode === 'jd_targeted' || body.jdId ? 'jd_targeted' : 'general';
  const questionCount = readIntParam(
    body.questionCount === undefined ? undefined : String(body.questionCount),
    4,
    2,
    8,
  );
  const maxFollowups = readIntParam(
    body.followupLimit === undefined ? undefined : String(body.followupLimit),
    2,
    0,
    2,
  );
  const jdId = typeof (body.jdId ?? body.jd_id) === 'string' && String(body.jdId ?? body.jd_id).trim()
    ? String(body.jdId ?? body.jd_id).trim()
    : null;
  const targetJdTextOverride =
    typeof body.targetJdText === 'string' && body.targetJdText.trim() ? body.targetJdText.trim() : '';
  const sourceMode = body.sourceMode === 'original_questions' ? 'original_questions' : 'skill_project';
  const originalQuestions = Array.isArray(body.originalQuestions)
    ? body.originalQuestions.map((x) => String(x ?? '').trim()).filter(Boolean)
    : [];
  const collectionName =
    typeof body.collectionName === 'string' && body.collectionName.trim() ? body.collectionName.trim() : '';
  const skillIds = Array.isArray(body.skillIds)
    ? body.skillIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];

  const jd = jdId ? await ctx.services.targetJds.get(ctx.clientId, jdId) : null;
  const effectiveJdText = jd?.content_md ?? targetJdTextOverride;
  const persona = await ctx.services.personas.get(ctx.clientId);
  const jobRole =
    (typeof body.jobRole === 'string' && body.jobRole.trim()) ||
    jd?.job_role ||
    persona?.target_role ||
    'AI Agent 开发';

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('interview-create', ctx.clientId, resumeVersionId, mode, questionCount);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'interview.create' },
    async () => {
      const skills = (await ctx.services.knowledge.listSkills({ clientId: ctx.clientId, jobRole })).filter((s) =>
        skillIds.includes(s.id),
      );
      const weights = skills.map((s) => {
        const cfg = (s.skill_config_json ?? {}) as Record<string, unknown>;
        return typeof cfg.projectWeight === 'number' ? cfg.projectWeight : 50;
      });
      const avgProject = weights.length ? weights.reduce((a, b) => a + b, 0) / weights.length : 50;
      const effectiveCount =
        sourceMode === 'original_questions' && originalQuestions.length > 0
          ? Math.min(questionCount, originalQuestions.length)
          : questionCount;
      const projectCount = Math.max(1, Math.round((effectiveCount * avgProject) / 100));

      const baguPool =
        sourceMode === 'original_questions' && originalQuestions.length > 0
          ? await ctx.services.knowledge.listBaguForSearch({
              clientId: ctx.clientId,
              jobRole,
              withEmbeddings: false,
            })
          : [];

      const sessionId = ctx.services.newId('sess');
      const slots: InterviewQuestionRow[] = Array.from({ length: effectiveCount }, (_, i) => {
        if (sourceMode === 'original_questions' && originalQuestions[i]) {
          const stem = originalQuestions[i];
          const hit = baguPool.length
            ? searchHybrid({
                corpus: filterByJobRole(
                  baguPool.map((r) => ({
                    id: r.id,
                    clientId: r.client_id,
                    jobRole: r.job_role,
                    category: r.category,
                    title: r.title,
                    contentMd: r.content_md,
                  })),
                  jobRole,
                ),
                corpusKey: `bagu:${ctx.clientId}:${jobRole}:orig`,
                query: stem,
                topK: 1,
              }).hits[0]
            : null;
          const qid = `${sessionId}:q${i + 1}`;
          return {
            id: qid,
            client_id: ctx.clientId,
            session_id: sessionId,
            seq_index: i + 1,
            question_type: 'bagu',
            prepared: true,
            main_question_text: stem,
            source_trace_json: {
              resumeSection: '面经原题练习',
              jdRequirement: effectiveJdText ? effectiveJdText.split('\n').find((l) => l.trim())?.slice(0, 60) ?? '目标 JD' : '原题专项',
              skillTopic: collectionName ? `${collectionName} · 原题 #${i + 1}` : `面经原题 #${i + 1}`,
            },
            bound_bagu_chunk_id: hit?.doc.id ?? null,
            followup_count: 0,
            followup_limit: maxFollowups,
            pending_action: null,
            last_op_id: null,
            is_skipped: false,
            viewed_analysis_in_practice: false,
            practice_flags_json: [],
            qa_thread_json: [{ id: `${qid}:t0`, role: 'interviewer', content: stem }],
            eval_result_json: null,
          };
        }

        const questionType: 'project' | 'bagu' = i < projectCount ? 'project' : 'bagu';
        const skill = skills[i % Math.max(skills.length, 1)];
        const cfg = (skill?.skill_config_json ?? {}) as Record<string, unknown>;
        const topics = Array.isArray(cfg.hotTopics) ? (cfg.hotTopics as string[]) : [];
        return {
          id: `${sessionId}:q${i + 1}`,
          client_id: ctx.clientId,
          session_id: sessionId,
          seq_index: i + 1,
          question_type: questionType,
          prepared: false,
          main_question_text: null,
          source_trace_json: {
            resumeSection: questionType === 'project' ? `项目经历 #${i + 1}` : '专业技能',
            jdRequirement: effectiveJdText
              ? effectiveJdText.split('\n').find((l) => l.trim())?.slice(0, 60) ?? jd?.title ?? '目标 JD'
              : '通用模式',
            skillTopic: skill
              ? `${skill.company}：${topics[i % Math.max(topics.length, 1)] ?? skill.name}`
              : '综合能力考察',
          },
          bound_bagu_chunk_id: null,
          followup_count: 0,
          followup_limit: maxFollowups,
          pending_action: 'prepare',
          last_op_id: null,
          is_skipped: false,
          viewed_analysis_in_practice: false,
          practice_flags_json: [],
          qa_thread_json: [],
          eval_result_json: null,
        };
      });

      const created = await ctx.services.interviews.createSessionWithQuestions(
        {
          id: sessionId,
          client_id: ctx.clientId,
          resume_version_id: resumeVersionId,
          jd_id: jdId,
          target_jd_text: effectiveJdText,
          skill_id: skillIds[0] ?? null,
          skill_ids_json: skillIds,
          mode,
          analysis_mode: analysisMode,
          job_role: jobRole,
          total_questions: effectiveCount,
          max_followups: maxFollowups,
          status: 'in_progress',
          overall_score: null,
          eval_summary_json: null,
        },
        slots,
      );
      const strip = created.session.mode === 'strict' && created.session.status === 'in_progress';
      return {
        session: toSessionView(created.session),
        questions: created.questions.map((q) => toQuestionView(q, strip)),
        op_id: opId,
      };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function getInterview(ctx: HandlerCtx): Promise<unknown> {
  const found = await ctx.services.interviews.getSession(ctx.clientId, ctx.req.params.sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${ctx.req.params.sid} 不存在`);
  const strip = found.session.mode === 'strict' && found.session.status === 'in_progress';
  return {
    session: toSessionView(found.session),
    questions: found.questions.map((q) => toQuestionView(q, strip)),
  };
}

export async function prepareInterviewQuestion(ctx: HandlerCtx): Promise<unknown> {
  const { sid, qid } = ctx.req.params;
  const found = await ctx.services.interviews.getSession(ctx.clientId, sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${sid} 不存在`);
  const question = found.questions.find((q) => q.id === qid);
  if (!question) throw new ApiError('NOT_FOUND', `题目 ${qid} 不存在`);

  const strip = found.session.mode === 'strict' && found.session.status === 'in_progress';
  if (question.prepared) {
    return { question: toQuestionView(question, strip), replayed: true };
  }

  const body = readBodyObject(ctx.req.body);
  const opId = readOpId(ctx.req.headers, body) || deterministicOpId('prepare', ctx.clientId, sid, qid);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'interview.prepare' },
    async () => {
      const rows = await ctx.services.knowledge.listBaguForSearch({
        clientId: ctx.clientId,
        jobRole: found.session.job_role,
        withEmbeddings: false,
      });
      const used = new Set(
        found.questions.filter((q) => q.id !== qid && q.bound_bagu_chunk_id).map((q) => q.bound_bagu_chunk_id),
      );
      const query = `${String(question.source_trace_json?.skillTopic ?? '')} ${found.session.target_jd_text.slice(0, 200)}`;
      const searchRes = searchHybrid({
        corpus: filterByJobRole(
          rows.map((r) => ({
            id: r.id,
            clientId: r.client_id,
            jobRole: r.job_role,
            category: r.category,
            title: r.title,
            contentMd: r.content_md,
          })),
          found.session.job_role,
        ),
        corpusKey: `bagu:${ctx.clientId}:${found.session.job_role}:b`,
        query: query.trim() || found.session.job_role,
        topK: 5,
      });

      const pickedHit = searchRes.hits.find((h) => !used.has(h.doc.id)) ?? searchRes.hits[0];
      const chunk = pickedHit
        ? rows.find((r) => r.id === pickedHit.doc.id) ?? rows[0]
        : rows.find((r) => !used.has(r.id)) ?? rows[0];

      const resumeVer = await ctx.services.resumes.getVersion(ctx.clientId, found.session.resume_version_id);
      const persona = await ctx.services.personas.get(ctx.clientId);
      const llmRes = await ctx.llm.chat({
        stage: 'interviewer',
        jsonMode: true,
        messages: buildInterviewerQuestionPrompt({
          jobRole: found.session.job_role,
          stage: persona?.stage,
          mode: found.session.mode,
          skillLabels: [String(question.source_trace_json?.skillTopic ?? '工程能力')],
          referenceChunk: {
            title: chunk?.title ?? found.session.job_role,
            category: chunk?.category ?? '综合',
            contentMd: chunk?.content_md ?? '',
          },
          resumeDigest: resumeVer?.content_md ?? '',
          round: 0,
        }),
        meta: { kind: 'prepare', questionType: question.question_type, chunk, seqIndex: question.seq_index },
      });

      const parsed = extractJsonObject(llmRes.text) as { stem?: string } | null;
      const stem =
        parsed?.stem?.trim() ||
        chunk?.title ||
        `请结合简历项目讲讲 ${found.session.job_role} 中的核心工程取舍。`;

      const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
        prepared: true,
        main_question_text: stem,
        bound_bagu_chunk_id: chunk?.id ?? null,
        pending_action: null,
        last_op_id: opId,
        qa_thread_json: [{ id: `${qid}:t0`, role: 'interviewer', content: stem }],
      });
      return {
        question: toQuestionView(updated ?? question, strip),
        engine: llmRes.engine,
        op_id: opId,
      };
    },
  );
  return { ...outcome.result, replayed: outcome.replayed };
}

export async function submitInterviewAnswer(ctx: HandlerCtx): Promise<unknown> {
  const { sid } = ctx.req.params;
  const body = readBodyObject(ctx.req.body);
  const qid = requireString(body.question_id ?? body.questionId, 'question_id');
  const content = requireString(body.content, 'content');

  const found = await ctx.services.interviews.getSession(ctx.clientId, sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${sid} 不存在`);
  const question = found.questions.find((q) => q.id === qid);
  if (!question) throw new ApiError('NOT_FOUND', `题目 ${qid} 不存在`);

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('answer', ctx.clientId, sid, qid, question.qa_thread_json.length);
  const strip = found.session.mode === 'strict' && found.session.status === 'in_progress';

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'interview.answer' },
    async () => {
      const threadWithAnswer = [
        ...question.qa_thread_json,
        { id: `${qid}:a${question.qa_thread_json.length}`, role: 'candidate', content },
      ];

      // 代码级追问硬熔断：达到 followup_limit 不调模型直接推进
      if (question.followup_count >= question.followup_limit) {
        const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
          qa_thread_json: threadWithAnswer,
          pending_action: null,
          last_op_id: opId,
        });
        const remaining = found.questions.find(
          (q) => q.seq_index > question.seq_index && !q.is_skipped && !q.eval_result_json,
        );
        if (!remaining) {
          await ctx.services.interviews.updateSession(ctx.clientId, sid, { status: 'completed' });
        }
        return {
          action: remaining ? 'NEXT_QUESTION' : 'COMPLETED',
          fuseHit: true,
          nextQuestionId: remaining?.id ?? null,
          question: toQuestionView(updated ?? question, strip),
          op_id: opId,
        };
      }

      const chunk = question.bound_bagu_chunk_id
        ? await ctx.services.knowledge.getBagu(ctx.clientId, question.bound_bagu_chunk_id)
        : null;
      const persona = await ctx.services.personas.get(ctx.clientId);
      const nextRound = question.followup_count + 1;

      const llmRes = await ctx.llm.chat({
        stage: 'interviewer',
        jsonMode: true,
        messages: buildInterviewerQuestionPrompt({
          jobRole: found.session.job_role,
          stage: persona?.stage,
          mode: found.session.mode,
          skillLabels: [String(question.source_trace_json?.skillTopic ?? '')],
          referenceChunk: {
            title: chunk?.title ?? question.main_question_text ?? '',
            category: chunk?.category ?? '综合',
            contentMd: chunk?.content_md ?? '',
          },
          resumeDigest: '',
          round: nextRound,
          previousQuestion: question.main_question_text ?? '',
          previousAnswer: content,
        }),
        meta: { kind: 'followup', round: nextRound, content, chunk },
      });

      const parsed = extractJsonObject(llmRes.text) as { stem?: string; action?: string } | null;
      const shouldStop = parsed?.action === 'NEXT_QUESTION';
      if (shouldStop) {
        const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
          qa_thread_json: threadWithAnswer,
          pending_action: null,
          last_op_id: opId,
        });
        const remaining = found.questions.find(
          (q) => q.seq_index > question.seq_index && !q.is_skipped && !q.eval_result_json,
        );
        if (!remaining) {
          await ctx.services.interviews.updateSession(ctx.clientId, sid, { status: 'completed' });
        }
        return {
          action: remaining ? 'NEXT_QUESTION' : 'COMPLETED',
          fuseHit: false,
          nextQuestionId: remaining?.id ?? null,
          question: toQuestionView(updated ?? question, strip),
          op_id: opId,
        };
      }

      const followupText =
        parsed?.stem?.trim() || '请进一步说明在真实边界条件或数据规模放大时，这个方案如何验证和降级？';
      const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
        followup_count: nextRound,
        qa_thread_json: [
          ...threadWithAnswer,
          {
            id: `${qid}:f${nextRound}`,
            role: 'interviewer',
            content: followupText,
            isFollowup: true,
            followupRound: nextRound,
          },
        ],
        pending_action: null,
        last_op_id: opId,
      });

      return {
        action: 'FOLLOW_UP',
        fuseHit: false,
        followupText,
        followupRound: nextRound,
        question: toQuestionView(updated ?? question, strip),
        op_id: opId,
      };
    },
  );
  return { ...outcome.result, replayed: outcome.replayed };
}

export async function skipInterviewQuestion(ctx: HandlerCtx): Promise<unknown> {
  const { sid } = ctx.req.params;
  const body = readBodyObject(ctx.req.body);
  const qid = requireString(body.question_id ?? body.questionId, 'question_id');

  const found = await ctx.services.interviews.getSession(ctx.clientId, sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${sid} 不存在`);
  assertPracticeAllowed(found.session.mode, '跳过题目');

  const q = found.questions.find((item) => item.id === qid);
  if (!q) throw new ApiError('NOT_FOUND', `题目 ${qid} 不存在`);

  const flags = q.practice_flags_json.includes('skipped')
    ? q.practice_flags_json
    : [...q.practice_flags_json, 'skipped'];
  const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
    is_skipped: true,
    practice_flags_json: flags,
    pending_action: null,
  });
  const remaining = found.questions.find(
    (item) => item.seq_index > q.seq_index && !item.is_skipped && !item.eval_result_json,
  );
  if (!remaining) {
    await ctx.services.interviews.updateSession(ctx.clientId, sid, { status: 'completed' });
  }
  return {
    action: remaining ? 'NEXT_QUESTION' : 'COMPLETED',
    nextQuestionId: remaining?.id ?? null,
    question: toQuestionView(updated ?? q, false),
  };
}

export async function deleteInterview(ctx: HandlerCtx): Promise<unknown> {
  const deleted = await ctx.services.interviews.softDeleteSession(ctx.clientId, ctx.req.params.sid);
  if (!deleted) throw new ApiError('NOT_FOUND', `面试会话 ${ctx.req.params.sid} 不存在`);
  return { deleted: true, id: ctx.req.params.sid };
}

export async function getInterviewQuestionAnalysis(ctx: HandlerCtx): Promise<unknown> {
  const { sid, qid } = ctx.req.params;
  const found = await ctx.services.interviews.getSession(ctx.clientId, sid);
  if (!found) throw new ApiError('NOT_FOUND', `面试会话 ${sid} 不存在`);
  assertPracticeAllowed(found.session.mode, '中途查看解析');

  const q = found.questions.find((item) => item.id === qid);
  if (!q) throw new ApiError('NOT_FOUND', `题目 ${qid} 不存在`);

  const flags = q.practice_flags_json.includes('viewed_analysis')
    ? q.practice_flags_json
    : [...q.practice_flags_json, 'viewed_analysis'];
  await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
    viewed_analysis_in_practice: true,
    practice_flags_json: flags,
  });

  const chunk = q.bound_bagu_chunk_id
    ? await ctx.services.knowledge.getBagu(ctx.clientId, q.bound_bagu_chunk_id)
    : null;
  return {
    questionId: q.id,
    practiceFlags: flags,
    baguChunk: chunk
      ? {
          id: chunk.id,
          title: chunk.title,
          category: chunk.category,
          contentMd: chunk.content_md,
          sourceDoc: chunk.source_doc,
        }
      : null,
  };
}
