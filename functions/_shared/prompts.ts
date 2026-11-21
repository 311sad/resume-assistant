/**
 * 分阶段提示词模板：只负责「把真源变成模型输入」，不含任何业务判定。
 *
 * 约束（与前端已确立的口径一致）：
 * - 示例简历已脱敏，提示词里禁止让模型补真实姓名、公司、数据；
 * - 缺数值时保留 [待补充真实数值]，不要编造；
 * - 出题与批改必须携带整块八股切片作为参考锚点，批改要能溯源到切片。
 */

import type { ChatMessage } from './llm_router.ts';

export const PLACEHOLDER_MARK = '[待补充真实数值]';

const DESENSITIZE_RULE =
  '输入中的示例简历已脱敏：不要补写真实姓名、公司名、日期或任何未出现的数字；' +
  '需要量化却缺少的数据，一律原样保留 [待补充真实数值]。';

export function buildVisionOcrPrompt(pageCount: number): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        '你是扫描件转 Markdown 引擎。只输出识别到的版面内容，保留标题层级、列表与表格；' +
        '不翻译、不补全、不评价。看不清的字符用 [待补充真实数值] 占位。',
    },
    { role: 'user', content: `共 ${pageCount} 页图像，按阅读顺序合并为一份 Markdown。` },
  ];
}

export interface ResumeAnalysisInput {
  contentMd: string;
  targetRole: string;
  jobRole?: string;
  jdText?: string;
  mode: 'general' | 'jd_targeted';
}

export function buildResumeAnalysisPrompt(input: ResumeAnalysisInput): ChatMessage[] {
  const jdBlock = input.jdText
    ? `\n\n目标 JD（${input.mode === 'jd_targeted' ? '靶向' : '参考'}）：\n${input.jdText.slice(0, 4000)}`
    : '';
  return [
    {
      role: 'system',
      content:
        `你是校招简历分块诊断器。按六大模块逐字段给出口语化问题与改写建议，只改点选的字段，不重写整段。${DESENSITIZE_RULE}\n` +
        '输出严格 JSON：{"diagnoses":[{"moduleKey","moduleLabel","itemId","fieldKey","fieldLabel",' +
        '"originalValue","problem","patches":[{"label","newValue"}],"reason"}],"summary":[{"moduleKey","text"}]}',
    },
    {
      role: 'user',
      content:
        `目标岗位：${input.targetRole}${input.jobRole ? `（job_role=${input.jobRole}）` : ''}\n\n` +
        `简历（content_md，由六模块渲染）：\n${input.contentMd.slice(0, 8000)}${jdBlock}`,
    },
  ];
}

export interface InterviewerQuestionInput {
  jobRole: string;
  mode?: 'strict' | 'practice';
  skillLabels: string[];
  /** 已绑定的整块八股切片：实战模式只传标题与考察纲要，剥离标答防追问泄题 */
  referenceChunk: { title: string; category: string; contentMd: string };
  resumeDigest: string;
  round: number;
  previousQuestion?: string;
  previousAnswer?: string;
}

/** 实战模式生成侧防泄题：剥离示例答案/参考答案段落，只保留题干与考察点 */
export function stripReferenceAnswer(contentMd: string): string {
  const cut = contentMd.search(/(?:^|\n)\s*\*\*(?:示例答案|参考答案|标准答案)\*\*/);
  const trimmed = cut >= 0 ? contentMd.slice(0, cut).trim() : contentMd.slice(0, 1200).trim();
  return trimmed || contentMd.slice(0, 400).trim();
}

export function buildInterviewerQuestionPrompt(input: InterviewerQuestionInput): ChatMessage[] {
  const isStrict = input.mode === 'strict';
  const refBody = isStrict
    ? stripReferenceAnswer(input.referenceChunk.contentMd).slice(0, 2000)
    : input.referenceChunk.contentMd.slice(0, 6000);
  const followup =
    input.round > 0 && input.previousQuestion
      ? `\n上一问：${input.previousQuestion}\n上一答：${(input.previousAnswer ?? '（未作答）').slice(0, 1500)}\n` +
        '本题是第 ' +
        `${input.round + 1} 轮追问，只针对上一答里最含糊的一点深挖，不要另起话题。`
      : '';
  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的校招面试官。重点考察：${input.skillLabels.join('、') || '通用工程能力'}。` +
        (isStrict ? '实战模式严禁在题干或追问中泄露答案结论、公式或采分点。' : '') +
        `${DESENSITIZE_RULE}\n输出严格 JSON：{"stem":"题干","angle":"考察角度","followupHint":"下一步追问方向"}`,
    },
    {
      role: 'user',
      content:
        `参考知识点【${input.referenceChunk.title}】：\n` +
        `${refBody}\n\n` +
        `候选人简历摘要（只可引用其中事实）：\n${input.resumeDigest.slice(0, 2000)}${followup}`,
    },
  ];
}

export interface EvaluatorInput {
  stem: string;
  answer: string;
  referenceChunk: { title: string; category: string; contentMd: string };
  followedRounds: number;
  practiceFlags: string[];
  jobRole: string;
}

export function buildEvaluatorPrompt(input: EvaluatorInput): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的面试批改器。评分必须能溯源到参考整块切片，` +
        '不得引入切片与简历之外的"事实"。' +
        `${DESENSITIZE_RULE}\n` +
        '输出严格 JSON（满分 10 分，与前端 QuestionEvalResult 对齐）：' +
        '{"score":0-10,"maxScore":10,"hitPoints":["踩中得分点"],"missedPoints":["遗漏失分点"],' +
        '"standardAnswerMd":"整合标准答案 Markdown","baguSourceQuote":"引用切片原文关键句","recommendMistake":true|false}',
    },
    {
      role: 'user',
      content:
        `题干：${input.stem}\n\n候选人作答：\n${input.answer || '（空作答）'}\n\n` +
        `参考切片【${input.referenceChunk.title}】：\n` +
        `${input.referenceChunk.contentMd.slice(0, 6000)}\n\n` +
        `已追问轮次：${input.followedRounds}\n练习标记：${input.practiceFlags.join(' / ') || '无'}`,
    },
  ];
}

export interface CopilotInput {
  jobRole: string;
  mode: 'practice' | 'strict';
  /** 严格模式下上下文只给题干，不给参考答案，网关锁态另由服务端强制 */
  context: string;
}

export function buildCopilotPrompt(input: CopilotInput, question: string): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        `你是常驻面试助手（${input.jobRole}）。` +
        (input.mode === 'strict'
          ? '实战模式：只解释题意、澄清术语、指出答题结构，不提供参考答案或评分暗示。'
          : '练习模式：可以给思路框架与参考要点，但要提示这是练习态。') +
        `${DESENSITIZE_RULE}`,
    },
    { role: 'user', content: `当前上下文：\n${input.context.slice(0, 4000)}\n\n问题：${question}` },
  ];
}

/** 模型偶发把 JSON 包在代码围栏或前后加解释，这里做容错抽取；抽不出来交由调用方降级 */
export function extractJsonObject(text: string): unknown | null {
  const trimmed = text.trim();
  const direct = tryParse(trimmed);
  if (direct !== null) return direct;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const inner = tryParse(fenced[1].trim());
    if (inner !== null) return inner;
  }
  const start = trimmed.search(/[[{]/);
  if (start < 0) return null;
  for (let end = trimmed.length; end > start; end -= 1) {
    const candidate = trimmed.slice(start, end).trim();
    const parsed = tryParse(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
}

function tryParse(raw: string): unknown | null {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}
