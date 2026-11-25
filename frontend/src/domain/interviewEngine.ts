import {
  BaguChunk,
  InterviewMode,
  InterviewQuestionItem,
  InterviewSkill,
  PracticeFlag,
  QuestionEvalResult,
  QuestionType,
  ResumeModules,
  SessionStatus,
  TargetJd,
} from '../types';
import { getModuleDef, renderResumeContentMd } from './resumeModules';
import { RetrievalHit, searchBagu } from './localRetrieval';
import { OriginalQuestionRef } from './experienceCollection';

export const DEFAULT_FOLLOWUP_LIMIT = 2;

/** 单场主问题数上限，与后端 createInterview 的入参护栏保持一致 */
export const MAX_MAIN_QUESTIONS = 12;

export interface PlanInput {
  sessionId: string;
  mode: InterviewMode;
  questionCount: number;
  followupLimit: number;
  resumeModules: ResumeModules;
  resumeVersionNo: number;
  jd: TargetJd | null;
  skills: InterviewSkill[];
  baguChunks: BaguChunk[];
  jobRole: string;
}

export interface PrepareResult {
  questions: InterviewQuestionItem[];
  retrieved: RetrievalHit[];
  degraded: boolean;
  /** 候选池已用尽：本题复用了此前绑定过的切片，UI 需如实说明而非静默重复出题 */
  reused: boolean;
}

export interface AnswerOutcome {
  questions: InterviewQuestionItem[];
  next: 'followup' | 'next_question' | 'complete';
  followupText?: string;
  /** 熔断命中标记，UI 需要如实说明是代码层判定而非模型自觉 */
  fuseHit: boolean;
}

export interface FinalizeResult {
  status: 'ok' | 'partial';
  questions: InterviewQuestionItem[];
  missingQuestionIds: string[];
  sessionStatus: SessionStatus;
}

/** 题位规划阶段只落槽位，不调用模型，因此不会撞函数超时 */
export function planQuestionSlots(input: PlanInput): InterviewQuestionItem[] {
  const weights = input.skills.length
    ? input.skills.map((s) => ({ project: s.projectWeight, bagu: s.baguWeight }))
    : [{ project: 50, bagu: 50 }];
  const avgProject = weights.reduce((a, w) => a + w.project, 0) / weights.length;
  const projectCount = Math.max(1, Math.round((input.questionCount * avgProject) / 100));
  const baguCount = Math.max(0, input.questionCount - projectCount);

  const slots: QuestionType[] = [
    ...Array<QuestionType>(projectCount).fill('project'),
    ...Array<QuestionType>(baguCount).fill('bagu'),
  ].slice(0, input.questionCount);

  const experiences = input.resumeModules.modules
    .filter((m) => (m.moduleKey === 'project' || m.moduleKey === 'internship') && m.enabled)
    .flatMap((m) => m.entries);

  return slots.map((questionType, i) => {
    const entry = experiences.length ? experiences[i % experiences.length] : null;
    const skill = input.skills[i % Math.max(input.skills.length, 1)];
    return {
      id: `${input.sessionId}:q${i + 1}`,
      seqIndex: i + 1,
      questionType,
      prepared: false,
      mainQuestion: '',
      sourceTrace: {
        resumeSection:
          questionType === 'project' && entry
            ? `v${input.resumeVersionNo} / ${getModuleDef(entry.moduleKey).label} #${(i % experiences.length) + 1}（${entry.title || '未命名条目'}）`
            : `v${input.resumeVersionNo} / 专业技能`,
        jdRequirement: input.jd ? firstJdLine(input.jd.contentMd) : '通用模式：未绑定 JD',
        skillTopic: skill
          ? `${skill.name}：${skill.hotTopics[i % Math.max(skill.hotTopics.length, 1)] || skill.styleTone.slice(0, 28) || '综合深度'}`
          : '未勾选面经 Skill：按通用深度出题',
      },
      boundBaguChunkId: '',
      followupCount: 0,
      followupLimit: input.followupLimit,
      isSkipped: false,
      viewedAnalysisInPractice: false,
      practiceFlags: [],
      pendingAction: 'prepare',
      qaThread: [],
    };
  });
}

/** 按单篇面经原题直接组卷练习：保留原题干并自动关联最相关的八股切片用于解析与批改 */
export function planOriginalQuestionSlots(input: {
  sessionId: string;
  collection: InterviewSkill;
  originalQuestions: OriginalQuestionRef[];
  questionCount: number;
  followupLimit: number;
  baguChunks: BaguChunk[];
  jobRole: string;
}): InterviewQuestionItem[] {
  const picked = input.originalQuestions.slice(0, input.questionCount);
  const usedBagu = new Set<string>();

  return picked.map((ref, i) => {
    const retrieved = searchBagu(
      input.baguChunks.map((c) => ({
        id: c.id,
        jobRole: c.jobRole,
        category: c.category,
        title: c.title,
        contentMd: c.contentMd,
      })),
      ref.question,
      { jobRole: input.jobRole, topK: 3 },
    );
    const fresh = retrieved.hits.find((h) => !usedBagu.has(h.doc.id));
    const best = fresh ?? retrieved.hits[0];
    if (best) usedBagu.add(best.doc.id);

    const isProjectLike = /项目|实习|架构|设计|优化|难点|线上|系统/.test(ref.question);
    const qId = `${input.sessionId}:q${i + 1}`;
    return {
      id: qId,
      seqIndex: i + 1,
      questionType: isProjectLike ? 'project' : 'bagu',
      prepared: true,
      mainQuestion: ref.question,
      sourceTrace: {
        resumeSection: `面经原题 · ${ref.postTitle}`,
        jdRequirement: input.collection.company || input.collection.jobRole,
        skillTopic: `${ref.postTitle}（原题 #${i + 1}）`,
      },
      boundBaguChunkId: best?.doc.id ?? '',
      followupCount: 0,
      followupLimit: input.followupLimit,
      isSkipped: false,
      viewedAnalysisInPractice: false,
      practiceFlags: [],
      pendingAction: null,
      qaThread: [{ id: `${qId}:t0`, role: 'interviewer', content: ref.question }],
    };
  });
}

function firstJdLine(contentMd: string): string {
  const line = contentMd
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#'));
  return line ? line.slice(0, 60) : 'JD 首条要求';
}

/** 逐题生成题干：真实实现里这一步才调用 interviewer 模型 */
export function prepareQuestion(
  questions: InterviewQuestionItem[],
  questionId: string,
  input: Pick<PlanInput, 'resumeModules' | 'resumeVersionNo' | 'jd' | 'baguChunks' | 'jobRole' | 'mode'> & {
    skills?: InterviewSkill[];
  },
): PrepareResult {
  const target = questions.find((q) => q.id === questionId);
  if (!target || target.prepared) {
    return { questions, retrieved: [], degraded: true, reused: false };
  }

  const query = buildQuery(target, input.resumeModules);
  const retrieved = searchBagu(
    input.baguChunks.map((c) => ({
      id: c.id,
      jobRole: c.jobRole,
      category: c.category,
      title: c.title,
      contentMd: c.contentMd,
    })),
    query,
    { jobRole: input.jobRole, topK: 3 },
  );
  // 同一场里已绑定的切片不再重复绑定：否则多道八股题撞同一块
  const used = new Set(
    questions.filter((q) => q.id !== questionId && q.boundBaguChunkId).map((q) => q.boundBaguChunkId),
  );
  const fresh = retrieved.hits.find((h) => !used.has(h.doc.id));
  const best = fresh ?? retrieved.hits[0];
  const reused = !fresh && retrieved.hits.length > 0;
  const chunk = best ? input.baguChunks.find((c) => c.id === best.doc.id) : input.baguChunks[0];

  const skill = input.skills?.length
    ? input.skills[(target.seqIndex - 1) % input.skills.length]
    : undefined;
  const mainQuestion =
    target.questionType === 'project'
      ? composeProjectQuestion(target, input.resumeModules, chunk, skill)
      : composeBaguQuestion(target, chunk, skill);

  const next = questions.map((q): InterviewQuestionItem =>
    q.id !== questionId
      ? q
      : {
          ...q,
          prepared: true,
          mainQuestion,
          boundBaguChunkId: chunk?.id ?? '',
          pendingAction: null,
          qaThread: [{ id: `${q.id}:t0`, role: 'interviewer', content: mainQuestion }],
        },
  );

  return { questions: next, retrieved: retrieved.hits, degraded: retrieved.degraded, reused };
}

function buildQuery(question: InterviewQuestionItem, modules: ResumeModules): string {
  if (question.questionType === 'project') {
    const entry = modules.modules
      .filter((m) => (m.moduleKey === 'project' || m.moduleKey === 'internship') && m.enabled)
      .flatMap((m) => m.entries)
      .find((e) => question.sourceTrace.resumeSection.includes(e.title || '###'));
    const fields = entry ? Object.values(entry.fields).join(' ') : '';
    return `${fields} ${question.sourceTrace.jdRequirement}`;
  }
  return `${question.sourceTrace.skillTopic} ${question.sourceTrace.jdRequirement}`;
}

/** 同一经历被多次抽到时换角度提问，避免一场里出现两句完全相同的项目题干 */
const PROJECT_ANGLES = [
  '请具体讲讲当时的实现取舍',
  '请重点讲清效果是怎么量化验证的',
  '请讲讲线上失效时的兜底与回滚设计',
  '请讲讲出问题后你是怎么归因定位的',
];

function composeProjectQuestion(
  question: InterviewQuestionItem,
  modules: ResumeModules,
  chunk?: BaguChunk,
  skill?: InterviewSkill,
): string {
  const entries = modules.modules
    .filter((m) => (m.moduleKey === 'project' || m.moduleKey === 'internship') && m.enabled)
    .flatMap((m) => m.entries);
  const entry = entries.find((e) => question.sourceTrace.resumeSection.includes(e.title)) ?? entries[0];
  const name = entry?.fields.name || entry?.fields.company || entry?.title || '简历中的经历';
  const stack = entry?.fields.stack ? `技术栈提到 ${entry.fields.stack}。` : '';
  const angle = PROJECT_ANGLES[(question.seqIndex - 1) % PROJECT_ANGLES.length];
  const terms = chunk ? extractKeyTerms(chunk.contentMd) : [];
  const skillRule = skill?.followupRules[(question.seqIndex - 1) % Math.max(skill.followupRules.length, 1)];
  const skillFocus = skillRule
    ? `结合「${skill.name}」的考察重点：${skillRule}。`
    : chunk && terms.length
      ? `尤其说明${terms[(question.seqIndex - 1) % terms.length]}为什么这样选，以及你是用什么数据验证效果的。`
      : '';
  return `你简历里的「${name}」${stack}${angle}。${skillFocus}`.replace(/。。+/g, '。');
}

function composeBaguQuestion(
  question: InterviewQuestionItem,
  chunk?: BaguChunk,
  skill?: InterviewSkill,
): string {
  if (!chunk) return `请讲讲「${question.sourceTrace.skillTopic}」相关的基础原理与工程落地。`;
  const followupSeed = extractFollowupSeeds(chunk.contentMd)[0];
  // 切片标题多以问号收尾，直接拼「。另外」会重复标点
  const sep = /[？！?!.]$/.test(chunk.title.trim()) ? '另外，' : '。另外，';
  const extra = followupSeed
    ? `${sep}${followupSeed}`
    : skill?.styleTone
      ? `${sep}请结合工程实践与边界取舍展开说明。`
      : '，请按原理、工程落地、失效场景三段展开。';
  return `${chunk.title.trim()}${extra}`;
}

/** 追问候选：整块切片不预置话术字段，从原文的追问/权衡线索里取 */
function extractFollowupSeeds(contentMd: string): string[] {
  const seeds: string[] = [];
  for (const line of contentMd.split('\n')) {
    const t = line.trim();
    if (/^[->*]\s*(常见追问|追问|延伸)/.test(t) || /^(常见追问|追问)[：:]/.test(t)) {
      seeds.push(t.replace(/^.*?(常见追问|追问)[：:：]?\s*/, '').replace(/^[-->*]+\s*/, ''));
    }
  }
  const terms = extractKeyTerms(contentMd);
  for (const term of terms.slice(0, 2)) {
    seeds.push(`如果${term}的前提不成立（例如数据量或延迟预算变化），你的方案会怎样退化？`);
  }
  return seeds.filter(Boolean);
}

function extractKeyTerms(contentMd: string): string[] {
  const bold = [...contentMd.matchAll(/\*\*([^*]{2,24})\*\*/g)].map((m) => m[1]);
  const code = [...contentMd.matchAll(/`([^`]{2,24})`/g)].map((m) => m[1]);
  return [...new Set([...bold, ...code])];
}

/** 代码级 2 轮硬熔断：判定在这里发生，不依赖提示词自觉 */
export function submitAnswer(
  questions: InterviewQuestionItem[],
  questionId: string,
  content: string,
  mode: InterviewMode,
  baguChunks: BaguChunk[],
): AnswerOutcome {
  const target = questions.find((q) => q.id === questionId);
  if (!target) {
    return { questions, next: 'next_question', fuseHit: false };
  }

  const withAnswer = questions.map((q) =>
    q.id !== questionId
      ? q
      : {
          ...q,
          qaThread: [
            ...q.qaThread,
            { id: `${q.id}:a${Date.now().toString(36)}`, role: 'candidate' as const, content },
          ],
        },
  );

  const reachedLimit = target.followupCount >= target.followupLimit;
  const shouldProbe = mode === 'practice' ? true : content.trim().length < 120 || !coversKeyTerms(content, baguChunks.find((c) => c.id === target.boundBaguChunkId));

  if (reachedLimit) {
    const rolled = advancePrepared(
      withAnswer.map((q) => (q.id === questionId ? { ...q, pendingAction: null } : q)),
      questionId,
    );
    return {
      questions: rolled.questions,
      next: rolled.nextId ? 'next_question' : 'complete',
      fuseHit: true,
    };
  }

  if (!shouldProbe) {
    const rolled = advancePrepared(withAnswer, questionId);
    return { questions: rolled.questions, next: rolled.nextId ? 'next_question' : 'complete', fuseHit: false };
  }

  const round = target.followupCount + 1;
  const chunk = baguChunks.find((c) => c.id === target.boundBaguChunkId);
  const seeds = chunk ? extractFollowupSeeds(chunk.contentMd) : [];
  const followupText =
    seeds[(round - 1) % Math.max(seeds.length, 1)] ??
    '再具体一层：这一步当时踩过什么坑，你是怎么定位并验证修复的？';

  return {
    questions: withAnswer.map((q) =>
      q.id !== questionId
        ? q
        : {
            ...q,
            followupCount: round,
            pendingAction: null,
            qaThread: [
              ...q.qaThread,
              {
                id: `${q.id}:f${round}`,
                role: 'interviewer' as const,
                content: followupText,
                isFollowup: true,
                followupRound: round,
              },
            ],
          },
    ),
    next: 'followup',
    followupText,
    fuseHit: false,
  };
}

function coversKeyTerms(answer: string, chunk?: BaguChunk): boolean {
  if (!chunk) return false;
  const terms = extractKeyTerms(chunk.contentMd).slice(0, 6);
  if (!terms.length) return false;
  const hits = terms.filter((t) => answer.toLowerCase().includes(t.toLowerCase())).length;
  return hits / terms.length >= 0.34;
}

function advancePrepared(
  questions: InterviewQuestionItem[],
  currentId: string,
): { questions: InterviewQuestionItem[]; nextId: string | null } {
  const idx = questions.findIndex((q) => q.id === currentId);
  const next = questions.map(
    (q): InterviewQuestionItem => (q.id === currentId ? { ...q, pendingAction: null } : q),
  );
  const following = questions.slice(idx + 1).find((q) => !q.isSkipped);
  return { questions: next, nextId: following?.id ?? null };
}

export function skipQuestion(
  questions: InterviewQuestionItem[],
  questionId: string,
  mode: InterviewMode,
): InterviewQuestionItem[] {
  if (mode === 'strict') return questions;
  return questions.map((q) =>
    q.id !== questionId
      ? q
      : {
          ...q,
          isSkipped: true,
          practiceFlags: addFlag(q.practiceFlags, 'skipped'),
          pendingAction: null,
        },
  );
}

export function markViewedAnalysis(
  questions: InterviewQuestionItem[],
  questionId: string,
  mode: InterviewMode,
): InterviewQuestionItem[] {
  if (mode === 'strict') return questions;
  return questions.map((q) =>
    q.id !== questionId
      ? q
      : {
          ...q,
          viewedAnalysisInPractice: true,
          practiceFlags: addFlag(q.practiceFlags, 'viewed_analysis'),
        },
  );
}

/** 练习态向常驻助手求助：实战模式由服务端网关锁定，本地不会走到这里 */
export function markCopilotAssist(
  questions: InterviewQuestionItem[],
  questionId: string,
  mode: InterviewMode,
): InterviewQuestionItem[] {
  if (mode === 'strict') return questions;
  return questions.map((q) =>
    q.id !== questionId
      ? q
      : { ...q, practiceFlags: addFlag(q.practiceFlags, 'asked_copilot') },
  );
}

function addFlag(flags: PracticeFlag[], flag: PracticeFlag): PracticeFlag[] {
  return flags.includes(flag) ? flags : [...flags, flag];
}

/** 演示用确定性判分：按整块八股关键锚点的覆盖率给分，联调阶段替换为 evaluator 模型 */
export function evaluateQuestion(
  questions: InterviewQuestionItem[],
  questionId: string,
  baguChunks: BaguChunk[],
): InterviewQuestionItem[] {
  const target = questions.find((q) => q.id === questionId);
  if (!target) return questions;
  const chunk = baguChunks.find((c) => c.id === target.boundBaguChunkId);
  const answers = target.qaThread.filter((t) => t.role === 'candidate').map((t) => t.content);
  const combined = answers.join(' ');

  const terms = chunk ? extractKeyTerms(chunk.contentMd) : [];
  const hitTerms = terms.filter((t) => combined.toLowerCase().includes(t.toLowerCase()));
  const coverage = terms.length ? hitTerms.length / terms.length : 0;
  const answered = combined.trim().length > 0 && !target.isSkipped;
  const score = answered ? Math.round(Math.min(10, coverage * 10 + (combined.length > 200 ? 2 : 0)) * 2) / 2 : 0;

  const missed = terms.filter((t) => !hitTerms.includes(t)).slice(0, 4);
  const result: QuestionEvalResult = {
    score,
    maxScore: 10,
    hitPoints: answered && hitTerms.length
      ? [`回答覆盖了参考锚点：${hitTerms.slice(0, 4).join('、')}`]
      : answered
        ? ['已按自己的语言组织作答，但未命中参考锚点']
        : [],
    missedPoints: answered
      ? missed.length
        ? [`未覆盖参考锚点：${missed.join('、')}`, '缺少可验证的数据或失效场景说明']
        : ['表达深度足够，可补充真实数值与踩坑细节']
      : ['本题未作答或被跳过'],
    standardAnswerMd: chunk ? chunk.contentMd : '（未绑定八股切片，判分依据为项目评估维度）',
    baguSourceQuote: chunk ? `${chunk.title}｜出处 ${chunk.sourceDoc}` : '无绑定切片',
    recommendMistake: !answered || score < 6,
    linkedBaguTopics: chunk
      ? [
          {
            chunkId: chunk.id,
            title: chunk.title,
            category: chunk.category,
            sourceDoc: chunk.sourceDoc,
            mastered: answered && score >= 6,
          },
        ]
      : [],
  };

  return questions.map((q) => (q.id === questionId ? { ...q, evalResult: result } : q));
}

export function finalizeSession(
  questions: InterviewQuestionItem[],
): FinalizeResult {
  const missing = questions.filter((q) => !q.evalResult).map((q) => q.id);
  return {
    status: missing.length ? 'partial' : 'ok',
    questions,
    missingQuestionIds: missing,
    sessionStatus: missing.length ? 'evaluating' : 'evaluated',
  };
}

/** 真正出过的题位：未 prepare 或没有题干的计划槽位不参与判分与复盘 */
export function isAskedQuestion(q: InterviewQuestionItem): boolean {
  return q.prepared && q.mainQuestion.trim().length > 0;
}

export function currentQuestionIndex(questions: InterviewQuestionItem[]): number {
  const idx = questions.findIndex((q) => !q.isSkipped && !q.evalResult);
  return idx < 0 ? questions.length : idx;
}

export function sessionSummary(questions: InterviewQuestionItem[]): {
  total: number;
  answered: number;
  skipped: number;
  score: number;
  maxScore: number;
} {
  const answered = questions.filter((q) => q.qaThread.some((t) => t.role === 'candidate'));
  const evaluated = questions.filter((q) => q.evalResult);
  return {
    total: questions.length,
    answered: answered.length,
    skipped: questions.filter((q) => q.isSkipped).length,
    score: Math.round(evaluated.reduce((a, q) => a + (q.evalResult?.score ?? 0), 0) * 10) / 10,
    maxScore: evaluated.reduce((a, q) => a + (q.evalResult?.maxScore ?? 0), 0),
  };
}

export function resumeSnapshot(modules: ResumeModules): string {
  return renderResumeContentMd(modules);
}

export function moduleLabelOf(key: string): string {
  return getModuleDef(key).label;
}
