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
  scope?: 'global' | 'section';
  contentMd: string;
  targetRole: string;
  stage?: string;
  jobRole?: string;
  jdText?: string;
  mode: 'general' | 'jd_targeted';
  /** 分块分析专用：目标模块与条目的字段真源 */
  moduleKey?: string;
  moduleLabel?: string;
  itemId?: string;
  itemTitle?: string;
  entryFields?: Array<{ key: string; label: string; value: string }>;
  /** 分块分析专用：召回的同岗位同模块模范切片（只作表达范式参考，严禁照搬事实） */
  exemplars?: Array<{ id: string; title: string; contentMd: string }>;
}

export function buildResumeAnalysisPrompt(input: ResumeAnalysisInput): ChatMessage[] {
  const stageHint = input.stage
    ? `求职阶段：${input.stage}（${
        input.stage === '校招正式批'
          ? '侧重架构取舍 Trade-off、评测体系与真实量化指标'
          : '侧重工程基础完整度、动手落地细节与真实职责边界'
      }）`
    : '';
  const jdBlock = input.jdText
    ? `\n\n目标岗位 JD（${input.mode === 'jd_targeted' ? '靶向匹配' : '参考'}）：\n${input.jdText.slice(0, 4000)}`
    : '';

  if (input.scope === 'section' && input.moduleKey) {
    const fieldLines = (input.entryFields ?? [])
      .map((f) => `- ${f.key}（${f.label}）：${f.value || '（空）'}`)
      .join('\n');
    const exemplarBlock =
      input.exemplars && input.exemplars.length > 0
        ? `\n\n参考模范简历同模块表达片段（仅学习表达结构与动词力度，严禁抄袭任何业务事实或数字）：\n` +
          input.exemplars
            .slice(0, 2)
            .map((e, i) => `[范本 ${i + 1} · ${e.title}]\n${e.contentMd.slice(0, 1200)}`)
            .join('\n\n')
        : '';

    return [
      {
        role: 'system',
        content:
          `你是校招简历单模块精细诊断器。仅针对当前条目的具体字段输出字段级修改建议，严禁重写无关模块。${DESENSITIZE_RULE}\n` +
          '只修改确有必要改进的字段；若某字段已足够好，无需输出该字段补丁。缺失量化指标统一用 [待补充真实数值] 占位。\n' +
          '输出严格 JSON：{"fieldPatches":[{"fieldKey":"字段key","fieldLabel":"字段名","originalValue":"原值","suggestedValue":"建议值"}],' +
          '"reasons":["修改理由"],"riskWarnings":["面试被深挖或虚构风险提示"]}',
      },
      {
        role: 'user',
        content:
          `目标岗位：${input.targetRole}${input.jobRole ? `（job_role=${input.jobRole}）` : ''}\n` +
          `${stageHint}\n` +
          `待诊断模块：${input.moduleLabel ?? input.moduleKey}（moduleKey=${input.moduleKey}，itemId=${input.itemId ?? ''}，条目标题=${input.itemTitle ?? ''}）\n` +
          `当前条目字段：\n${fieldLines || input.contentMd.slice(0, 3000)}` +
          `${jdBlock}${exemplarBlock}`,
      },
    ];
  }

  return [
    {
      role: 'system',
      content:
        `你是校招简历宏观诊断器。请从模块完整性、与目标岗位/JD 契合度、篇幅权重失衡点与高频面试风险四个维度做整体诊断（此阶段不改写单句）。${DESENSITIZE_RULE}\n` +
        '输出严格 JSON：{"overallScore":0-100,"summary":[{"moduleKey":"模块key或overall","text":"一句话宏观诊断"}],"strengths":["亮点"],"gaps":["核心缺口"]}',
    },
    {
      role: 'user',
      content:
        `目标岗位：${input.targetRole}${input.jobRole ? `（job_role=${input.jobRole}）` : ''}\n` +
        `${stageHint}\n\n` +
        `简历全文（content_md，由六模块渲染）：\n${input.contentMd.slice(0, 8000)}${jdBlock}`,
    },
  ];
}

export function buildResumeExtractPrompt(markdown: string): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        '你是简历结构化抽取器。请将输入 Markdown 忠实拆分为指定模块结构的 JSON，不得编造或遗漏任何事实。' +
        '无法明确归类的段落原样放入 extras 模块。' +
        '合法 moduleKey 与字段：basic_info(label,value)、' +
        'education(school,major,period,gpa,courses)、' +
        'skills(group,items)、' +
        'internship(company,role,period,highlights)、' +
        'project(name,period,stack,role,description,highlights)、' +
        'extras(content)、' +
        'summary(content)。多条亮点用换行分隔。\n' +
        '输出严格 JSON：{"schemaVersion":2,"modules":[{"moduleKey":"...","enabled":true,"entries":[{"id":"...","moduleKey":"...","title":"...","fields":{}}]}]}',
    },
    {
      role: 'user',
      content: `请结构化抽取以下简历 Markdown：\n\n${markdown.slice(0, 12000)}`,
    },
  ];
}

export interface InterviewerQuestionInput {
  jobRole: string;
  stage?: string;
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
  const stageHint = input.stage
    ? `候选人阶段：${input.stage}（${
        input.stage === '校招正式批'
          ? '深挖架构权衡、评测体系与真实故障复盘'
          : '考察工程基础、动手实现与边界理解'
      }）。`
    : '';
  const refBody = isStrict
    ? stripReferenceAnswer(input.referenceChunk.contentMd).slice(0, 2000)
    : input.referenceChunk.contentMd.slice(0, 6000);
  const isFollowup = input.round > 0 && Boolean(input.previousQuestion);
  const followup = isFollowup
    ? `\n上一问：${input.previousQuestion}\n上一答：${(input.previousAnswer ?? '（未作答）').slice(0, 1500)}\n` +
      `本题是第 ${input.round} 轮追问判定：若回答已充分覆盖关键原理与工程细节，输出 action="NEXT_QUESTION"；否则输出 action="FOLLOW_UP" 并只针对上一答最含糊的一点深挖，不要另起话题。`
    : '';
  const schemaRule = isFollowup
    ? '输出严格 JSON：{"action":"FOLLOW_UP"|"NEXT_QUESTION","stem":"追问内容（NEXT_QUESTION时可为空）","angle":"追问角度"}'
    : '输出严格 JSON：{"stem":"题干","angle":"考察角度","followupHint":"下一步追问方向"}';
  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的校招面试官。${stageHint}重点考察：${input.skillLabels.join('、') || '通用工程能力'}。` +
        (isStrict ? '实战模式严禁在题干或追问中泄露答案结论、公式或采分点。' : '') +
        `${DESENSITIZE_RULE}\n${schemaRule}`,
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
  stage?: string;
}

export function buildEvaluatorPrompt(input: EvaluatorInput): ChatMessage[] {
  const stageRule = input.stage
    ? `按「${input.stage}」标准打分（${
        input.stage === '校招正式批' ? '重视系统取舍、评测与量化深度' : '重视原理清晰与基础工程落地'
      }）。`
    : '';
  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的面试批改器。${stageRule}评分必须能溯源到参考整块切片，` +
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

export interface SkillDistillInput {
  name: string;
  company: string;
  jobRole: string;
  postsMd: string;
}

export function buildSkillDistillPrompt(input: SkillDistillInput): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        '你是大厂面经策略提炼器。请从多篇真实面经正文提炼出可直接驱动模拟面试的结构化策略卡片 JSON。' +
        'projectWeight 与 baguWeight 为 0-100 整数且两者之和等于 100；followupRules 3-5 条具体追问套路；hotTopics 4-8 个高频考点词。\n' +
        '输出严格 JSON：{"projectWeight":60,"baguWeight":40,"styleTone":"提问风格概括","followupRules":["追问规则"],"hotTopics":["高频考点"]}',
    },
    {
      role: 'user',
      content:
        `面经集：${input.name}（公司：${input.company}，岗位：${input.jobRole}）\n\n` +
        `面经原文汇总：\n${input.postsMd.slice(0, 10000)}`,
    },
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
