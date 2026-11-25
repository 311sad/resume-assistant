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
import { renderDesensitizedResumeForLlm } from '../_shared/pii.ts';
import {
  buildFollowupFromPackPrompt,
  buildInterviewerQuestionPrompt,
  buildQuestionPackPrompt,
  extractBaguChunkSections,
  extractJsonObject,
  type InterviewQuestionPack,
  type LinkedBaguTopic,
  type QuestionStyle,
} from '../_shared/prompts.ts';
import { exemplarEntries, getModuleDef, renderEntryMarkdown, type ResumeEntry, type ResumeModules } from '../_shared/resume_schema.ts';
import type { CustomDistilledSkillOverride } from '../_shared/interview_question_skill.ts';
import type { HandlerCtx } from '../context.ts';
import type { BaguChunkRow, InterviewQuestionRow, InterviewSessionRow } from '../services.ts';

const GAVE_UP_RE =
  /^(?:我?(?:不会|不知道|不太?清楚|没做过|没接触过|不了解|不懂|答不上来|忘了|跳过|不太了解))[。！!，,.\s]*$/i;

export function readQuestionPack(rawTrace: Record<string, unknown> | undefined | null): InterviewQuestionPack | null {
  const raw = rawTrace?._pack;
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const style = rec.questionStyle;
  const questionStyle: QuestionStyle =
    style === 'project_blend' || style === 'bagu_scenario' || style === 'direct_original'
      ? style
      : 'bagu_scenario';
  const keyPoints = Array.isArray(rec.keyPoints)
    ? rec.keyPoints.map((x) => String(x ?? '').trim()).filter(Boolean)
    : [];
  const followupTriggers = Array.isArray(rec.followupTriggers)
    ? rec.followupTriggers.map((x) => String(x ?? '').trim()).filter(Boolean)
    : [];
  const referenceAnswerMd = typeof rec.referenceAnswerMd === 'string' ? rec.referenceAnswerMd : '';
  const linkedBaguTopics: LinkedBaguTopic[] = Array.isArray(rec.linkedBaguTopics)
    ? rec.linkedBaguTopics
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        .map((x) => ({
          chunkId: String(x.chunkId ?? ''),
          title: String(x.title ?? ''),
          category: String(x.category ?? '综合'),
          ...(typeof x.sourceDoc === 'string' && x.sourceDoc ? { sourceDoc: x.sourceDoc } : {}),
          ...(typeof x.focusAngle === 'string' && x.focusAngle ? { focusAngle: x.focusAngle } : {}),
        }))
        .filter((x) => x.chunkId && x.title)
    : [];
  return { questionStyle, keyPoints, followupTriggers, referenceAnswerMd, linkedBaguTopics };
}

/** 序列化给客户端前剥离 _pack、隐藏切片 ID 与内部调度字段，确保实战模式与未复盘阶段不泄题 */
export function sanitizeSourceTrace(raw: Record<string, unknown> | undefined | null, stripSecrets = false) {
  const src = raw ?? {};
  const out: Record<string, unknown> = {
    resumeSection: typeof src.resumeSection === 'string' ? src.resumeSection : '',
    jdRequirement: typeof src.jdRequirement === 'string' ? src.jdRequirement : '',
    skillTopic: typeof src.skillTopic === 'string' ? src.skillTopic : '',
  };
  if (!stripSecrets && typeof src.questionStyle === 'string') {
    out.questionStyle = src.questionStyle;
  }
  return out;
}

function summarizeSkillsModule(modules: ResumeModules | undefined): string {
  if (!modules) return '';
  const skillsMod = modules.modules.find((m) => m.moduleKey === 'skills' && m.enabled);
  if (!skillsMod) return '';
  return skillsMod.entries
    .flatMap((e) => Object.values(e.fields))
    .map((v) => String(v ?? '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 240);
}

function buildEntrySearchQuery(entry: ResumeEntry | null, jdText: string): string {
  if (!entry) return '';
  const parts = [entry.title, ...Object.values(entry.fields)]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);
  const jdHead = jdText.split('\n').find((l) => l.trim())?.slice(0, 120) ?? '';
  return [...parts, jdHead].filter(Boolean).join(' ').slice(0, 480);
}

function buildOriginalPackFromChunks(chunks: BaguChunkRow[]): InterviewQuestionPack | null {
  if (chunks.length === 0) return null;
  const keySet = new Set<string>();
  const trigSet = new Set<string>();
  for (const c of chunks) {
    const ext = extractBaguChunkSections(c.content_md);
    for (const kp of ext.keyPoints) keySet.add(kp);
    for (const tr of ext.followupTriggers) trigSet.add(tr);
  }
  const keyPoints = [...keySet].slice(0, 4);
  const followupTriggers = [...trigSet].slice(0, 3);
  if (keyPoints.length === 0) {
    keyPoints.push('结合具体工程场景完整拆解原题各子问题', '说明核心原理、适用边界与权衡依据');
  }
  if (followupTriggers.length === 0) {
    followupTriggers.push('只答结论名词而缺少机制时序或异常边界处理');
  }
  const referenceAnswerMd =
    chunks.length === 1
      ? chunks[0].content_md
      : chunks
          .map((c, idx) => `#### 参考知识点 #${idx + 1} · ${c.title}\n${c.content_md.slice(0, 1800)}`)
          .join('\n\n---\n\n');
  return {
    questionStyle: 'direct_original',
    keyPoints,
    followupTriggers,
    referenceAnswerMd,
    linkedBaguTopics: chunks.map((c) => ({
      chunkId: c.id,
      title: c.title,
      category: c.category,
      ...(c.source_doc ? { sourceDoc: c.source_doc } : {}),
    })),
  };
}

async function loadSessionCustomSkills(
  ctx: HandlerCtx,
  session: InterviewSessionRow,
): Promise<CustomDistilledSkillOverride[]> {
  const ids = Array.isArray(session.skill_ids_json) ? session.skill_ids_json.filter(Boolean) : [];
  if (ids.length === 0) return [];
  const rows = await ctx.services.knowledge.listSkills({ clientId: ctx.clientId });
  const idSet = new Set(ids);
  return rows
    .filter((r) => idSet.has(r.id))
    .map((r) => {
      const cfg = (r.skill_config_json ?? {}) as Record<string, unknown>;
      return {
        name: r.name,
        company: r.company,
        styleTone: typeof cfg.styleTone === 'string' ? cfg.styleTone : undefined,
        followupRules: Array.isArray(cfg.followupRules)
          ? cfg.followupRules.map((x) => String(x)).filter(Boolean)
          : [],
        hotTopics: Array.isArray(cfg.hotTopics) ? cfg.hotTopics.map((x) => String(x)).filter(Boolean) : [],
        questionExamples: Array.isArray(cfg.questionExamples)
          ? cfg.questionExamples.map((x) => String(x)).filter(Boolean)
          : [],
      };
    });
}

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

/** 序列化给客户端；始终剥离 _pack/内部调度字段，实战模式进行中额外剥离 evalResult、题型细节与绑定切片 */
function toQuestionView(q: InterviewQuestionRow, stripSecrets: boolean) {
  return {
    id: q.id,
    seqIndex: q.seq_index,
    questionType: q.question_type,
    prepared: q.prepared,
    mainQuestion: q.main_question_text ?? '',
    sourceTrace: sanitizeSourceTrace(q.source_trace_json, stripSecrets),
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
    12,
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
      const rawProjCount = Math.max(1, Math.round((effectiveCount * avgProject) / 100));
      const projectCount = effectiveCount >= 2 ? Math.min(effectiveCount - 1, rawProjCount) : 1;

      const withEmbeddingsForOrig =
        sourceMode === 'original_questions' && originalQuestions.length > 0 && ctx.llm.canEmbed();
      const baguPool =
        sourceMode === 'original_questions' && originalQuestions.length > 0
          ? await ctx.services.knowledge.listBaguForSearch({
              clientId: ctx.clientId,
              jobRole,
              withEmbeddings: withEmbeddingsForOrig,
            })
          : [];
      const baguById = new Map(baguPool.map((r) => [r.id, r]));

      const resumeVer =
        sourceMode !== 'original_questions'
          ? await ctx.services.resumes.getVersion(ctx.clientId, resumeVersionId)
          : null;
      const expEntries = resumeVer ? exemplarEntries(resumeVer.sections_json) : [];
      const skillsSummary = summarizeSkillsModule(resumeVer?.sections_json);
      const allHotTopics = skills.flatMap((s) => {
        const cfg = (s.skill_config_json ?? {}) as Record<string, unknown>;
        return Array.isArray(cfg.hotTopics) ? cfg.hotTopics.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
      });
      const jdHints = effectiveJdText
        .split(/[\n。；;]/)
        .map((l) => l.trim())
        .filter((l) => l.length >= 6)
        .slice(0, 6);
      const baguQueryCandidates = [
        ...allHotTopics,
        ...jdHints,
        ...(skillsSummary ? [skillsSummary] : []),
      ].filter(Boolean);

      const origCorpus = baguPool.length
        ? filterByJobRole(
            baguPool.map((r) => ({
              id: r.id,
              clientId: r.client_id,
              jobRole: r.job_role,
              category: r.category,
              title: r.title,
              contentMd: r.content_md,
              embedding: r.embedding_json ?? undefined,
            })),
            jobRole,
          )
        : [];

      // 面经原题专项：若向量模型可用，一次性批量编码所有原题 Query，避免循环内多次往返
      let origQueryEmbeddings: Array<number[] | null> = [];
      if (
        sourceMode === 'original_questions' &&
        withEmbeddingsForOrig &&
        origCorpus.some((d) => Array.isArray(d.embedding) && d.embedding.length > 0)
      ) {
        try {
          const batchInputs = originalQuestions.slice(0, effectiveCount);
          const embedRes = await ctx.llm.embed({ inputs: batchInputs });
          if (embedRes.vectors?.length === batchInputs.length) {
            origQueryEmbeddings = embedRes.vectors;
          }
        } catch {
          // 向量分路异常时平滑降级为纯 BM25
        }
      }

      // 常规模拟面试：计算 Skill 原文题池与八股直问/场景题配比（约 50% 项目×八股融合 + 30% 场景八股 + 20% 原题直问）
      const skillExamplePool: Array<{ text: string; skillName: string }> = [];
      if (sourceMode !== 'original_questions') {
        const seenExamples = new Set<string>();
        for (const s of skills) {
          const cfg = (s.skill_config_json ?? {}) as Record<string, unknown>;
          const examples = Array.isArray(cfg.questionExamples) ? cfg.questionExamples : [];
          for (const rawEx of examples) {
            const cleaned = String(rawEx ?? '').trim();
            const key = cleaned.toLowerCase();
            if (!cleaned || seenExamples.has(key)) continue;
            seenExamples.add(key);
            skillExamplePool.push({ text: cleaned, skillName: s.name });
          }
        }
      }
      const baguTotal = Math.max(0, effectiveCount - projectCount);
      const directCount =
        effectiveCount >= 3 && baguTotal > 0
          ? Math.min(baguTotal, Math.min(2, Math.max(1, Math.round(effectiveCount * 0.2))))
          : 0;
      const scenarioCount = Math.max(0, baguTotal - directCount);
      let usedSkillExampleCursor = 0;

      const sessionId = ctx.services.newId('sess');
      const slots: InterviewQuestionRow[] = Array.from({ length: effectiveCount }, (_, i) => {
        if (sourceMode === 'original_questions' && originalQuestions[i]) {
          const stem = originalQuestions[i];
          const searchRes = origCorpus.length
            ? searchHybrid({
                corpus: origCorpus,
                corpusKey: `bagu:${ctx.clientId}:${jobRole}:orig:${withEmbeddingsForOrig ? 'v' : 'b'}`,
                query: stem,
                queryEmbedding: origQueryEmbeddings[i] ?? null,
                perChannelTopK: 5,
                topK: 3,
              })
            : null;
          const topHits = searchRes?.hits ?? [];
          const boundIds = topHits.map((h) => h.doc.id);
          const matchedChunks = boundIds
            .map((id) => baguById.get(id))
            .filter((c): c is BaguChunkRow => Boolean(c));
          const origPack = buildOriginalPackFromChunks(matchedChunks);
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
              questionStyle: 'direct_original',
              boundBaguChunkIds: boundIds,
              ragStrategy: 'hybrid_5_rrf_3',
              ...(origPack ? { _pack: origPack } : {}),
            },
            bound_bagu_chunk_id: boundIds[0] ?? null,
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

        if (questionType === 'project') {
          const entry = expEntries.length > 0 ? expEntries[i % expEntries.length] : null;
          const focusBulletIdx = expEntries.length > 0 ? Math.floor(i / expEntries.length) : 0;
          const modLabel = entry ? getModuleDef(entry.moduleKey).label : '项目经历';
          const resumeSection = entry ? `${modLabel} · ${entry.title}` : `项目经历 #${i + 1}`;
          return {
            id: `${sessionId}:q${i + 1}`,
            client_id: ctx.clientId,
            session_id: sessionId,
            seq_index: i + 1,
            question_type: 'project',
            prepared: false,
            main_question_text: null,
            source_trace_json: {
              resumeSection,
              jdRequirement: effectiveJdText
                ? effectiveJdText.split('\n').find((l) => l.trim())?.slice(0, 60) ?? jd?.title ?? '目标 JD'
                : '通用模式',
              skillTopic: skill
                ? `${skill.company}：${topics[i % Math.max(topics.length, 1)] ?? skill.name}`
                : '项目工程 × 底层原理',
              questionStyle: 'project_blend',
              ...(entry ? { resumeEntryId: entry.id, focusBulletIdx } : {}),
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
        }

        const baguIdx = i - projectCount;
        const questionStyle: QuestionStyle = baguIdx < scenarioCount ? 'bagu_scenario' : 'direct_original';
        const assignedSkillExample =
          questionStyle === 'direct_original' && usedSkillExampleCursor < skillExamplePool.length
            ? skillExamplePool[usedSkillExampleCursor++]
            : null;
        const baguQueryHint = baguQueryCandidates.length > 0
          ? baguQueryCandidates[baguIdx % baguQueryCandidates.length]
          : '';
        return {
          id: `${sessionId}:q${i + 1}`,
          client_id: ctx.clientId,
          session_id: sessionId,
          seq_index: i + 1,
          question_type: 'bagu',
          prepared: false,
          main_question_text: null,
          source_trace_json: {
            resumeSection: '专业技能',
            jdRequirement: effectiveJdText
              ? effectiveJdText.split('\n').find((l) => l.trim())?.slice(0, 60) ?? jd?.title ?? '目标 JD'
              : '通用模式',
            skillTopic: assignedSkillExample
              ? `${assignedSkillExample.skillName} · 原题直问`
              : skill
                ? `${skill.company}：${topics[baguIdx % Math.max(topics.length, 1)] ?? skill.name}`
                : questionStyle === 'direct_original'
                  ? '经典原理直问'
                  : '场景化原理排查',
            questionStyle,
            baguSlotIdx: baguIdx,
            ...(baguQueryHint ? { baguQueryHint } : {}),
            ...(assignedSkillExample ? { preferredOriginalQuestion: assignedSkillExample.text } : {}),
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
      const rawStyle = question.source_trace_json?.questionStyle;
      const questionStyle: QuestionStyle =
        rawStyle === 'project_blend' || rawStyle === 'bagu_scenario' || rawStyle === 'direct_original'
          ? rawStyle
          : question.question_type === 'project'
            ? 'project_blend'
            : 'bagu_scenario';

      const withEmbeddings = ctx.llm.canEmbed();
      const [rows, resumeVer, persona, customSkills] = await Promise.all([
        ctx.services.knowledge.listBaguForSearch({
          clientId: ctx.clientId,
          jobRole: found.session.job_role,
          withEmbeddings,
        }),
        ctx.services.resumes.getVersion(ctx.clientId, found.session.resume_version_id),
        ctx.services.personas.get(ctx.clientId),
        loadSessionCustomSkills(ctx, found.session),
      ]);

      const expEntries = resumeVer ? exemplarEntries(resumeVer.sections_json) : [];
      const entryId =
        typeof question.source_trace_json?.resumeEntryId === 'string'
          ? question.source_trace_json.resumeEntryId
          : '';
      const targetEntry =
        question.question_type === 'project'
          ? (expEntries.find((e) => e.id === entryId) ??
            expEntries[Math.max(0, question.seq_index - 1) % Math.max(1, expEntries.length)] ??
            null)
          : null;
      const projectEntryText = targetEntry ? renderEntryMarkdown(targetEntry) : '';

      const used = new Set(
        found.questions.filter((q) => q.id !== qid && q.bound_bagu_chunk_id).map((q) => q.bound_bagu_chunk_id),
      );
      const preferredOriginalQuestion =
        typeof question.source_trace_json?.preferredOriginalQuestion === 'string'
          ? question.source_trace_json.preferredOriginalQuestion.trim()
          : '';
      const baguQueryHint =
        typeof question.source_trace_json?.baguQueryHint === 'string'
          ? question.source_trace_json.baguQueryHint.trim()
          : '';
      const entryQuery =
        question.question_type === 'project'
          ? buildEntrySearchQuery(targetEntry, found.session.target_jd_text)
          : '';
      const query =
        preferredOriginalQuestion ||
        entryQuery ||
        baguQueryHint ||
        `${String(question.source_trace_json?.skillTopic ?? '')} ${found.session.target_jd_text.slice(0, 200)}`.trim() ||
        found.session.job_role;

      let queryEmbedding: number[] | null = null;
      if (withEmbeddings && rows.some((r) => Array.isArray(r.embedding_json) && r.embedding_json.length > 0)) {
        try {
          const embedRes = await ctx.llm.embed({ inputs: [query] });
          if (embedRes.vectors?.length) queryEmbedding = embedRes.vectors[0];
        } catch {
          // 向量分路异常时平滑降级纯 BM25，不阻断面试出题
        }
      }
      const searchRes = rows.length
        ? searchHybrid({
            corpus: filterByJobRole(
              rows.map((r) => ({
                id: r.id,
                clientId: r.client_id,
                jobRole: r.job_role,
                category: r.category,
                title: r.title,
                contentMd: r.content_md,
                embedding: r.embedding_json ?? undefined,
              })),
              found.session.job_role,
            ),
            corpusKey: `bagu:${ctx.clientId}:${found.session.job_role}:${withEmbeddings ? 'v' : 'b'}`,
            query,
            queryEmbedding,
            perChannelTopK: 5,
            topK: 5,
          })
        : { hits: [], degraded: true, engine: 'bm25' as const, candidateCount: 0, scannedCount: 0, prefiltered: false };

      const rowById = new Map(rows.map((r) => [r.id, r]));
      const unusedHits = searchRes.hits.filter((h) => !used.has(h.doc.id));
      let candidateChunks: BaguChunkRow[] = [];

      if (questionStyle === 'project_blend') {
        const poolHits = unusedHits.length > 0 ? unusedHits : searchRes.hits;
        const relevantHits = poolHits.filter((h) => h.bm25Score > 0 || (h.vectorScore ?? 0) >= 0.35);
        candidateChunks = relevantHits
          .slice(0, 2)
          .map((h) => rowById.get(h.doc.id))
          .filter((c): c is BaguChunkRow => Boolean(c));
      } else {
        const baguSlotIdx =
          typeof question.source_trace_json?.baguSlotIdx === 'number' ? question.source_trace_json.baguSlotIdx : 0;
        const pickedHit =
          !baguQueryHint && !preferredOriginalQuestion && unusedHits.length > 1
            ? unusedHits[baguSlotIdx % unusedHits.length]
            : unusedHits[0] ?? searchRes.hits[0];
        const primaryChunk = pickedHit
          ? rowById.get(pickedHit.doc.id) ?? rows[0]
          : rows.find((r) => !used.has(r.id)) ?? rows[0];
        if (primaryChunk) {
          candidateChunks.push(primaryChunk);
          if (questionStyle === 'bagu_scenario' && !preferredOriginalQuestion) {
            const secondHit = unusedHits.find(
              (h) =>
                h.doc.id !== primaryChunk.id &&
                (h.bm25Score > 0 || (h.vectorScore ?? 0) >= 0.45),
            );
            const secondChunk = secondHit ? rowById.get(secondHit.doc.id) : undefined;
            if (secondChunk) candidateChunks.push(secondChunk);
          }
        }
      }

      // direct_original 且召回切片自带清晰题干与考察点时，免调 LLM 直接组装标准原题与判定包
      const primaryExt = candidateChunks[0] ? extractBaguChunkSections(candidateChunks[0].content_md) : null;
      if (
        questionStyle === 'direct_original' &&
        !preferredOriginalQuestion &&
        candidateChunks[0] &&
        primaryExt &&
        primaryExt.keyPoints.length >= 2
      ) {
        const directChunk = candidateChunks[0];
        const directPack = buildOriginalPackFromChunks([directChunk])!;
        const stem = directChunk.title;
        const nextSourceTrace = {
          ...question.source_trace_json,
          questionStyle,
          _pack: directPack,
        };
        const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
          prepared: true,
          main_question_text: stem,
          source_trace_json: nextSourceTrace,
          bound_bagu_chunk_id: directChunk.id,
          pending_action: null,
          last_op_id: opId,
          qa_thread_json: [{ id: `${qid}:t0`, role: 'interviewer', content: stem }],
        });
        return {
          question: toQuestionView(
            updated ?? {
              ...question,
              prepared: true,
              main_question_text: stem,
              source_trace_json: nextSourceTrace,
              bound_bagu_chunk_id: directChunk.id,
              pending_action: null,
              qa_thread_json: [{ id: `${qid}:t0`, role: 'interviewer', content: stem }],
            },
            strip,
          ),
          engine: 'bagu_direct',
          baguSearchEngine: searchRes.engine,
          op_id: opId,
        };
      }

      const llmRes = await ctx.llm.chat({
        stage: 'interviewer',
        jsonMode: true,
        messages: buildQuestionPackPrompt({
          questionStyle,
          jobRole: found.session.job_role,
          stage: persona?.stage,
          mode: found.session.mode,
          skillLabels: [String(question.source_trace_json?.skillTopic ?? '工程能力')],
          customSkills,
          preferredOriginalQuestion: preferredOriginalQuestion || undefined,
          projectEntryText,
          candidateBaguChunks: candidateChunks.map((c) => ({
            id: c.id,
            title: c.title,
            category: c.category,
            contentMd: c.content_md,
            sourceDoc: c.source_doc,
          })),
          resumeDigest: resumeVer ? renderDesensitizedResumeForLlm(resumeVer.sections_json) : '',
        }),
        meta: {
          kind: 'prepare',
          questionType: question.question_type,
          questionStyle,
          chunk: candidateChunks[0] ?? null,
          seqIndex: question.seq_index,
        },
      });

      const parsed = extractJsonObject(llmRes.text) as Record<string, unknown> | null;
      const focusAngleMap = new Map<string, string>();
      if (parsed && Array.isArray(parsed.baguFocusAngles)) {
        for (const item of parsed.baguFocusAngles) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const cid = String(rec.chunkId ?? '').trim();
          const angle = String(rec.focusAngle ?? '').trim();
          if (cid && angle) focusAngleMap.set(cid, angle);
        }
      }

      let selectedChunks: BaguChunkRow[] = [];
      if (questionStyle === 'project_blend') {
        if (parsed && 'usedBaguIds' in parsed && Array.isArray(parsed.usedBaguIds)) {
          const usedSet = new Set(parsed.usedBaguIds.map((x) => String(x ?? '').trim()).filter(Boolean));
          selectedChunks = candidateChunks.filter((c) => usedSet.has(c.id)).slice(0, 2);
        } else {
          // 兼容精简 mock 或仅输出 { stem } 的旧格式
          selectedChunks = candidateChunks.slice(0, 1);
        }
      } else {
        if (parsed && Array.isArray(parsed.usedBaguIds) && parsed.usedBaguIds.length > 0) {
          const usedSet = new Set(parsed.usedBaguIds.map((x) => String(x ?? '').trim()).filter(Boolean));
          const matched = candidateChunks.filter((c) => usedSet.has(c.id));
          selectedChunks = matched.length > 0 ? matched.slice(0, 2) : candidateChunks.slice(0, 1);
        } else {
          selectedChunks = candidateChunks.slice(0, 2);
        }
      }

      const linkedBaguTopics: LinkedBaguTopic[] = selectedChunks.map((c) => ({
        chunkId: c.id,
        title: c.title,
        category: c.category,
        ...(c.source_doc ? { sourceDoc: c.source_doc } : {}),
        ...(focusAngleMap.get(c.id) ? { focusAngle: focusAngleMap.get(c.id) } : {}),
      }));
      const primaryChunk = selectedChunks[0] ?? null;

      let keyPoints =
        parsed && Array.isArray(parsed.keyPoints)
          ? parsed.keyPoints.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 4)
          : [];
      let followupTriggers =
        parsed && Array.isArray(parsed.followupTriggers)
          ? parsed.followupTriggers.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 3)
          : [];
      if (keyPoints.length === 0 && primaryChunk) {
        keyPoints = extractBaguChunkSections(primaryChunk.content_md).keyPoints;
      }
      if (keyPoints.length === 0) {
        keyPoints =
          question.question_type === 'project'
            ? ['讲清业务约束与技术选型依据', '说明关键链路兜底与可验证指标边界']
            : ['准确解释核心底层机制与时序', '指出高并发或异常场景的边界应对'];
      }
      if (followupTriggers.length === 0 && primaryChunk) {
        followupTriggers = extractBaguChunkSections(primaryChunk.content_md).followupTriggers;
      }
      if (followupTriggers.length === 0) {
        followupTriggers = ['仅停留在表面名词/口诀而缺少工程落地细节或异常兜底'];
      }

      const parsedRef = typeof parsed?.referenceAnswerMd === 'string' ? parsed.referenceAnswerMd.trim() : '';
      let referenceAnswerMd = '';
      if (questionStyle === 'project_blend') {
        const baseRef =
          parsedRef ||
          (primaryChunk ? primaryChunk.content_md : '') ||
          (projectEntryText ? `基于项目实践回答：\n${projectEntryText.slice(0, 600)}` : '按项目工程方案、技术权衡与可验证指标组织作答。');
        if (parsedRef && selectedChunks.length > 0) {
          const baguDigest = selectedChunks
            .map((c) => {
              const kps = extractBaguChunkSections(c.content_md).keyPoints;
              const summary = kps.length > 0 ? kps.join('；') : c.content_md.slice(0, 240);
              return `- **${c.title}**：${summary}`;
            })
            .join('\n');
          referenceAnswerMd = `${baseRef}\n\n**关联八股核心参考**\n${baguDigest}`;
        } else {
          referenceAnswerMd = baseRef;
        }
      } else if (selectedChunks.length === 1) {
        referenceAnswerMd = selectedChunks[0].content_md;
      } else if (selectedChunks.length > 1) {
        referenceAnswerMd = selectedChunks
          .map((c, idx) =>
            idx === 0 ? c.content_md : `#### 关联考点 · ${c.title}\n${c.content_md.slice(0, 1800)}`,
          )
          .join('\n\n---\n\n');
      } else {
        referenceAnswerMd = parsedRef || '按工程原理与边界条件组织作答。';
      }

      const stem =
        (typeof parsed?.stem === 'string' ? parsed.stem.trim() : '') ||
        preferredOriginalQuestion ||
        primaryChunk?.title ||
        (targetEntry
          ? `请结合简历中的「${targetEntry.title}」展开核心架构与边界取舍。`
          : `请结合简历项目讲讲 ${found.session.job_role} 中的核心工程取舍。`);

      const pack: InterviewQuestionPack = {
        questionStyle,
        keyPoints,
        followupTriggers,
        referenceAnswerMd,
        linkedBaguTopics,
      };
      const nextSourceTrace = {
        ...question.source_trace_json,
        questionStyle,
        _pack: pack,
      };

      const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
        prepared: true,
        main_question_text: stem,
        source_trace_json: nextSourceTrace,
        bound_bagu_chunk_id: primaryChunk?.id ?? null,
        pending_action: null,
        last_op_id: opId,
        qa_thread_json: [{ id: `${qid}:t0`, role: 'interviewer', content: stem }],
      });
      return {
        question: toQuestionView(
          updated ?? {
            ...question,
            prepared: true,
            main_question_text: stem,
            source_trace_json: nextSourceTrace,
            bound_bagu_chunk_id: primaryChunk?.id ?? null,
            pending_action: null,
            qa_thread_json: [{ id: `${qid}:t0`, role: 'interviewer', content: stem }],
          },
          strip,
        ),
        engine: llmRes.engine,
        baguSearchEngine: searchRes.engine,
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

      const completeTurn = async (fuseHit: boolean) => {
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
          fuseHit,
          nextQuestionId: remaining?.id ?? null,
          question: toQuestionView(updated ?? { ...question, qa_thread_json: threadWithAnswer }, strip),
          op_id: opId,
        };
      };

      // 代码级追问硬熔断：达到 followup_limit 不调模型直接推进
      if (question.followup_count >= question.followup_limit) {
        return completeTurn(true);
      }

      // 候选人明确表示不会/不清楚，直接结束本题追问、不死磕（零 LLM 调用）
      if (content.trim().length <= 24 && GAVE_UP_RE.test(content.trim())) {
        return completeTurn(false);
      }

      const nextRound = question.followup_count + 1;
      const pack = readQuestionPack(question.source_trace_json);
      let llmRes: Awaited<ReturnType<typeof ctx.llm.chat>>;

      if (pack) {
        const persona = await ctx.services.personas.get(ctx.clientId);
        llmRes = await ctx.llm.chat({
          stage: 'interviewer',
          jsonMode: true,
          messages: buildFollowupFromPackPrompt({
            jobRole: found.session.job_role,
            stage: persona?.stage,
            mode: found.session.mode,
            mainQuestion: question.main_question_text ?? '',
            pack,
            qaThread: threadWithAnswer as Array<{
              role: string;
              content: string;
              isFollowup?: boolean;
              followupRound?: number;
            }>,
            round: nextRound,
          }),
          meta: { kind: 'followup', round: nextRound, content, pack },
        });
      } else {
        // 兼容无 _pack 的历史会话：补充完整问答实录避免二轮追问失忆
        const extraIds = Array.isArray(question.source_trace_json?.boundBaguChunkIds)
          ? (question.source_trace_json?.boundBaguChunkIds as unknown[])
              .map((x) => String(x))
              .filter((id) => id && id !== question.bound_bagu_chunk_id)
              .slice(0, 2)
          : [];
        const [chunk, ...extraRaw] = await Promise.all([
          question.bound_bagu_chunk_id
            ? ctx.services.knowledge.getBagu(ctx.clientId, question.bound_bagu_chunk_id)
            : Promise.resolve(null),
          ...extraIds.map((id) => ctx.services.knowledge.getBagu(ctx.clientId, id)),
        ]);
        const extraReferenceChunks = extraRaw
          .filter((c): c is NonNullable<typeof c> => Boolean(c))
          .map((c) => ({ title: c.title, category: c.category, contentMd: c.content_md }));
        const persona = await ctx.services.personas.get(ctx.clientId);
        const customSkills = await loadSessionCustomSkills(ctx, found.session);
        const fullThreadAnswer = threadWithAnswer
          .map((t) => `${t.role === 'interviewer' ? '面试官' : '候选人'}：${String(t.content ?? '')}`)
          .join('\n');

        llmRes = await ctx.llm.chat({
          stage: 'interviewer',
          jsonMode: true,
          messages: buildInterviewerQuestionPrompt({
            jobRole: found.session.job_role,
            stage: persona?.stage,
            mode: found.session.mode,
            questionType: question.question_type,
            skillLabels: [String(question.source_trace_json?.skillTopic ?? '')],
            customSkills,
            referenceChunk: {
              title: chunk?.title ?? question.main_question_text ?? '',
              category: chunk?.category ?? '综合',
              contentMd: chunk?.content_md ?? '',
            },
            extraReferenceChunks,
            resumeDigest: '',
            round: nextRound,
            previousQuestion: question.main_question_text ?? '',
            previousAnswer: fullThreadAnswer,
          }),
          meta: { kind: 'followup', round: nextRound, content, chunk },
        });
      }

      const parsed = extractJsonObject(llmRes.text) as { stem?: string; action?: string } | null;
      if (parsed?.action === 'NEXT_QUESTION') {
        return completeTurn(false);
      }

      const followupText =
        parsed?.stem?.trim() || '请进一步说明在真实边界条件或数据规模放大时，这个方案如何验证和降级？';
      const nextThread = [
        ...threadWithAnswer,
        {
          id: `${qid}:f${nextRound}`,
          role: 'interviewer',
          content: followupText,
          isFollowup: true,
          followupRound: nextRound,
        },
      ];
      const updated = await ctx.services.interviews.updateQuestion(ctx.clientId, sid, qid, {
        followup_count: nextRound,
        qa_thread_json: nextThread,
        pending_action: null,
        last_op_id: opId,
      });

      return {
        action: 'FOLLOW_UP',
        fuseHit: false,
        followupText,
        followupRound: nextRound,
        question: toQuestionView(
          updated ?? { ...question, followup_count: nextRound, qa_thread_json: nextThread },
          strip,
        ),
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
  const pack = readQuestionPack(q.source_trace_json);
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
    analysisPack: pack
      ? {
          questionStyle: pack.questionStyle,
          keyPoints: pack.keyPoints,
          referenceAnswerMd: pack.referenceAnswerMd,
          linkedBaguTopics: pack.linkedBaguTopics,
        }
      : null,
  };
}
