/**
 * 分阶段提示词模板：只负责「把真源变成模型输入」，不含任何业务判定。
 *
 * 约束（与前端已确立的口径一致）：
 * - 示例简历已脱敏，提示词里禁止让模型补真实姓名、公司、数据；
 * - 缺数值时保留 [待补充真实数值]，不要编造；
 * - 出题与批改必须携带整块八股切片作为参考锚点，批改要能溯源到切片。
 */

import type { ChatMessage } from './llm_router.ts';
import {
  renderInterviewQuestionSkill,
  type CustomDistilledSkillOverride,
} from './interview_question_skill.ts';
import { renderResumeReviewSkill } from './resume_review_skill.ts';

export const PLACEHOLDER_MARK = '[待补充真实数值]';

const DESENSITIZE_RULE =
  '输入中的示例简历已脱敏：不要补写真实姓名、公司名、日期或任何未出现的数字；' +
  '需要量化却缺少的数据，一律原样保留 [待补充真实数值]。';

export function buildVisionOcrPrompt(pageCount: number, mode: 'general' | 'resume' = 'general'): ChatMessage[] {
  if (mode === 'resume') {
    return [
      {
        role: 'system',
        content:
          '你是简历视觉版面理解与结构化 Markdown 引擎。请直接依据图像排版（双栏/侧边栏/右对齐时间/区块分割线）按正确阅读顺序还原全部内容，并严格按以下六模块标准 Markdown 输出，不编造、不遗漏、不翻译、不评价；看不清的字符用 [待补充真实数值] 占位：\n' +
          '1. 顶部：第一行 `# 姓名`；第二行用 ` | ` 分隔基本信息键值对（如 `求职意向：... | 电话：... | 邮箱：... | GitHub：...`）；\n' +
          '2. 仅使用标准二级标题划分模块：`## 教育背景`、`## 专业技能`、`## 实习经历`、`## 项目经历`、`## 自我评价`；原文确有奖项/论文/竞赛等无法归入上述模块的内容时，才保留其二级标题或归入 `## 附加信息`；\n' +
          '3. `## 教育背景`：每段以 `### 学校名（起止时间）` 开头，下接 `- 专业：...`、`- GPA：...`、`- 课程与荣誉：...`；\n' +
          '4. `## 专业技能`：每组一行 `- 分组名：技能1、技能2`；\n' +
          '5. `## 实习经历`：每段以 `### 公司名 · 岗位名（起止时间）` 开头，下接多条 `- 成果描述`；\n' +
          '6. `## 项目经历`：每段以 `### 项目名（起止时间）` 开头，可选 `- 角色：... | 技术栈：...`、`- 项目描述：...`，下接多条 `- 核心成果`；\n' +
          '7. `## 自我评价`：直接输出正文段落或列表。\n' +
          '8. 务实于原文：原文没有的内容不得编造；原文没有附加信息就不要输出 `## 附加信息`，也不要输出任何空小节；原文的项目符号字符（●、▪、⚪ 等）不要当正文转写，列表统一用 `- `。\n' +
          '所有可见条目必须逐条完整转写，禁止合并、概括、省略或改写措辞；页眉页脚与页码可忽略。' +
          '直接输出纯净 Markdown，不要外层代码围栏，不要额外解释。',
      },
      {
        role: 'user',
        content: `共 ${pageCount} 页简历图像，请按阅读顺序合并并按上述六模块规范直接输出结构化 Markdown。`,
      },
    ];
  }
  return [
    {
      role: 'system',
      content:
        '你是扫描件转 Markdown 引擎。只输出识别到的版面内容，保留标题层级、列表与表格；' +
        '所有可见内容逐条完整转写，禁止合并、概括或省略；页眉页脚与页码可忽略。' +
        '不翻译、不补全、不评价。看不清的字符用 [待补充真实数值] 占位。',
    },
    { role: 'user', content: `共 ${pageCount} 页图像，按阅读顺序合并为一份 Markdown。` },
  ];
}

export interface StageRubric {
  stageLabel: string;
  difficulty: '基础落地' | '中等偏严' | '高严苛度' | '标准';
  resumeGlobalFocus: string;
  resumeSectionFocus: string;
  interviewAngle: string;
  evalStandard: string;
}

export interface RoleRubric {
  family: 'ai_agent' | 'backend' | 'frontend' | 'algorithm' | 'general';
  label: string;
  dimensions: string;
  antiPatterns: string;
}

/** 按求职阶段动态映射审查标尺与难度（日常实习 / 暑期实习 / 校招正式批） */
export function resolveStageRubric(stage?: string): StageRubric {
  const s = (stage ?? '').trim();
  if (s === '日常实习') {
    return {
      stageLabel: '日常实习',
      difficulty: '基础落地',
      resumeGlobalFocus:
        '重点评估基础技术栈是否扎实、是否有可运行的完整小闭环项目、个人真实职责边界是否清晰；不苛求百万级 QPS 或复杂分布式架构。',
      resumeSectionFocus:
        '审查标尺（日常实习·基础落地）：要求把「做了什么、用了什么技术、解决了什么具体问题」讲清楚；去掉空洞套话，但不强行拔高为大规模线上架构，缺失量化数据保持 [待补充真实数值]。',
      interviewAngle: '考察工程基础、动手实现与边界理解，由浅入深追问本人写过的核心模块',
      evalStandard: '重视核心原理清晰、实现路径完整与基础异常边界意识',
    };
  }
  if (s === '暑期实习') {
    return {
      stageLabel: '暑期实习',
      difficulty: '中等偏严',
      resumeGlobalFocus:
        '重点评估核心项目深度是否足以支撑 45 分钟一面连续深挖、是否体现关键性能/召回/稳定性的前后对比口径、以及与目标 JD 核心能力的对齐度。',
      resumeSectionFocus:
        '审查标尺（暑期实习·中等偏严）：要求每条核心亮点尽量具备「业务痛点/失效场景 → 工程方案与选型理由 → 可验证效果或评测口径」结构，补足能经得起一面追问的技术锚点；无证据数字用 [待补充真实数值]。',
      interviewAngle: '围绕项目难点、方案对比与量化口径连续追问 1-2 层底层原理与工程取舍',
      evalStandard: '重视方案选型依据、前后对比视角与常见边界异常处理',
    };
  }
  if (s.includes('校招') || s.includes('正式') || s.includes('秋招') || s.includes('提前批')) {
    return {
      stageLabel: s || '校招正式批',
      difficulty: '高严苛度',
      resumeGlobalFocus:
        '以大厂校招正式批高标准审稿：严审架构 Trade-off、离线/在线评测体系、线上故障定位与降级兜底、篇幅是否向高含金量实习与核心项目倾斜，直接指出一面高概率挂点的薄弱表述。',
      resumeSectionFocus:
        '审查标尺（校招正式批·高严苛度）：逐条拷问架构选型取舍（为何选 A 不选 B）、极端边界与失败回滚/熔断机制、评测集规模与分子/分母口径；严厉删除无实质信息量的流水账，缺失数据一律用 [待补充真实数值] 暴露缺口。',
      interviewAngle: '高强度深挖架构 Trade-off、离线/在线评测体系、失败样本归因与线上故障复盘',
      evalStandard: '高标准打分：重视系统级权衡、可观测与评测闭环、极端边界兜底深度',
    };
  }
  return {
    stageLabel: s || '校招/实习通用',
    difficulty: '标准',
    resumeGlobalFocus:
      '从模块完整性、岗位/JD 契合度、篇幅权重分布与高频面试风险四个维度给出客观诊断。',
    resumeSectionFocus:
      '审查标尺（通用工程标准）：要求表达具体、有因果与工程落地细节，缺失指标统一保留 [待补充真实数值]。',
    interviewAngle: '结合简历真实项目考察工程基础、方案选型与边界理解',
    evalStandard: '重视原理清晰、工程落地与边界意识',
  };
}

/** 按目标岗位动态映射专属审查维度与高频雷区 */
export function resolveRoleRubric(targetRole?: string, jobRole?: string): RoleRubric {
  const combined = `${jobRole ?? ''} ${targetRole ?? ''}`.trim();
  if (/(agent|智能体|大模型|llm|rag|prompt|ai\s*应用|模型应用|aigc)/i.test(combined)) {
    return {
      family: 'ai_agent',
      label: 'AI Agent / 大模型应用',
      dimensions:
        '1) 检索与知识链路（文档切分粒度、BM25+向量混合召回/RRF/重排、Recall@K/NDCG/幻觉与拒答控制）；' +
        '2) Agent 编排与可靠性（确定性状态机/LangGraph vs ReAct 取舍、Tool/MCP 参数强校验、权限边界、最大轮次熔断与中断续跑）；' +
        '3) 工程化与评测闭环（Structured Output 容错、上下文压缩/长记忆、SSE 流式、离线评测集构建与失败样本归因）',
      antiPatterns:
        '警惕只写「用 LangChain 搭了问答」「调 API 做了智能体」「提升了准确率」却不说明失效场景、护栏边界与评测口径的空泛写法',
    };
  }
  if (/(后端|java|golang|\bgo\b|python\s*后端|服务端|分布式|微服务|c\+\+|架构)/i.test(combined)) {
    return {
      family: 'backend',
      label: '后端开发',
      dimensions:
        '1) 架构与存储分层（MySQL 索引/事务、Redis 缓存一致性、MQ 异步解耦、对象存储与检索索引分离）；' +
        '2) 高并发与可靠性（接口幂等、限流熔断、超时重试、分布式锁/租约与状态恢复）；' +
        '3) 工程质量（压测 QPS/P99 口径、线上瓶颈排查链路、监控告警与自动化测试）',
      antiPatterns:
        '警惕只罗列 CRUD 与框架名，而不交代数据一致性方案、性能瓶颈定位过程与压测对比口径的流水账',
    };
  }
  if (/(前端|react|vue|typescript|javascript|web|全栈)/i.test(combined)) {
    return {
      family: 'frontend',
      label: '前端开发',
      dimensions:
        '1) 性能与渲染体验（首屏 LCP/FCP、长列表虚拟化、打包分包与运行时卡顿排查）；' +
        '2) 架构与状态管理（组件抽象边界、复杂异步/流式状态同步、跨端响应式与可访问性）；' +
        '3) 工程化稳定性（TypeScript 类型契约、错误边界、自动化测试与构建提效）',
      antiPatterns:
        '警惕只写「负责页面开发」「用 React 重构了模块」而缺少交互复杂度、性能前后对比或架构抽象价值的泛述',
    };
  }
  if (/(算法|机器学习|深度学习|nlp|cv|推荐|搜索|数据科学|多模态|微调|sft|rlhf)/i.test(combined)) {
    return {
      family: 'algorithm',
      label: '算法 / 数据',
      dimensions:
        '1) 问题建模与数据构建（样本清洗、难负样本挖掘、防数据泄露）；' +
        '2) 模型迭代与消融实验（Baseline 对比、SFT/LoRA/DPO 或损失函数选型、离线 AUC/NDCG/F1 与在线业务指标对齐）；' +
        '3) 推理加速与落地（量化/剪枝/vLLM/TensorRT 吞吐与延迟优化）',
      antiPatterns:
        '警惕只报最终指标不交代 Baseline、数据集规模与消融贡献，或脱离业务约束纯堆模型名词',
    };
  }
  return {
    family: 'general',
    label: '软件工程通用',
    dimensions:
      '1) 业务痛点与个人真实职责边界；2) 关键技术选型与工程权衡；3) 可验证的量化结果、稳定性保障与复盘迭代',
    antiPatterns: '警惕「参与开发」「显著提升性能」等无上下文泛述，以及堆砌未在项目中落地的技术名词',
  };
}

function resolveModuleSectionRule(moduleKey: string): string {
  if (moduleKey === 'project' || moduleKey === 'internship') {
    return (
      '【多行亮点外科手术式审查规则】highlights 字段已按 0-based 行号（[0]、[1]...）编号，必须逐条独立审查并仅输出差量补丁：\n' +
      '1) 已经写得具体、有因果与工程深度的合格亮点，必须原字保留（直接跳过、严禁放进 bulletPatches，严禁无故润色）；\n' +
      '2) 仅针对确实存在泛述、无选型依据、缺评测口径、堆砌名词或职责模糊的缺陷行输出补丁；\n' +
      '3) 修改 highlights 时严禁回吐 originalValue 或未修改的原文行，仅输出 {"fieldKey":"highlights","bulletPatches":[{"bulletIndex":0,"suggested":"精修后的该条亮点","reason":"该条独立修改理由"}]}（bulletIndex 对应上方 [0]、[1]... 行号；如需新增亮点则用最大行号+1）；修改其他单值字段时仅输出 {"fieldKey":"字段key","suggestedValue":"建议值","reason":"修改理由"}；\n' +
      '4) 若该条目的所有字段与每一条亮点均已达到当前阶段标准，必须返回空数组 "fieldPatches":[]，严禁为了凑建议而强行改写。'
    );
  }
  if (moduleKey === 'skills') {
    return (
      '【专业技能审查规则】检查技能是否按能力域清晰分组、是否剔除水分词（如无依据的「精通」）、是否与目标岗位核心技术栈对齐；严禁编造或新增简历未体现的新技术栈。'
    );
  }
  return (
    '【通用模块审查规则】仅修改明显冗长、空泛或与目标岗位脱节的表达；学校、专业、起止时间、GPA 等客观事实字段严禁篡改。若已清晰合格则返回 "fieldPatches":[]。'
  );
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
  /** 分块分析专用：召回的同模块模范切片（附带原简历岗位与标签，只作表达范式指导，严禁照搬事实） */
  exemplars?: Array<{ id: string; title: string; jobRole?: string; tags?: string[]; contentMd: string }>;
}

export function buildResumeAnalysisPrompt(input: ResumeAnalysisInput): ChatMessage[] {
  const stageRubric = resolveStageRubric(input.stage);
  const roleRubric = resolveRoleRubric(input.targetRole, input.jobRole);
  const stageHint = `求职阶段：${stageRubric.stageLabel}（难度档位：${stageRubric.difficulty}）`;
  const jdLimit = input.scope === 'section' ? 1500 : 4000;
  const jdBlock = input.jdText
    ? `\n\n目标岗位 JD（${input.mode === 'jd_targeted' ? '靶向匹配' : '参考'}）：\n${input.jdText.slice(0, jdLimit)}`
    : '';

  if (input.scope === 'section' && input.moduleKey) {
    const isBulletModule = input.moduleKey === 'project' || input.moduleKey === 'internship';
    const fieldLines = (input.entryFields ?? [])
      .map((f) => {
        if (isBulletModule && f.key === 'highlights' && f.value.trim()) {
          const bullets = f.value
            .replace(/\r\n/g, '\n')
            .split('\n')
            .map((line) => line.replace(/^[-•*]\s*/, '').trim())
            .filter(Boolean);
          if (bullets.length > 0) {
            return `- ${f.key}（${f.label}，按 0-based 行号编号）：\n` + bullets.map((b, i) => `  [${i}] ${b}`).join('\n');
          }
        }
        return `- ${f.key}（${f.label}）：${f.value || '（空）'}`;
      })
      .join('\n');
    const moduleRule = resolveModuleSectionRule(input.moduleKey);
    const reviewSkill = renderResumeReviewSkill('section', input.moduleKey);
    const exemplarBlock =
      input.exemplars && input.exemplars.length > 0
        ? `\n\n参考模范简历同模块表达片段（仅借鉴表达结构、因果逻辑与动词力度，严禁抄袭任何业务事实或数字；若范本原简历岗位与当前目标岗位有差异，以当前目标岗位和候选人真实经历为准）：\n` +
          input.exemplars
            .slice(0, 2)
            .map((e, i) => {
              const metaParts = [
                e.jobRole ? `原简历岗位：${e.jobRole}` : '',
                e.tags && e.tags.length > 0 ? `标签：${e.tags.join('、')}` : '',
              ].filter(Boolean);
              const metaSuffix = metaParts.length > 0 ? ` | ${metaParts.join(' | ')}` : '';
              return `[范本 ${i + 1} · ${e.title}${metaSuffix}]\n${e.contentMd.slice(0, 600)}`;
            })
            .join('\n\n')
        : '';

    const jsonSchemaHint = isBulletModule
      ? '输出严格 JSON（严禁回吐 originalValue 和未修改的原文行，不要额外重复输出顶层 reasons；仅修改存在明显缺陷或可显著提质的亮点，已合格行跳过不改；每条 reason 精炼控制在 50–80 字以内，riskWarnings 最多 3 条）：' +
        '{"fieldPatches":[{"fieldKey":"highlights","bulletPatches":[{"bulletIndex":0,"suggested":"精修后的单条亮点","reason":"50-80字以内的修改理由"}]},{"fieldKey":"其他需改字段key","suggestedValue":"建议值","reason":"50-80字以内的修改理由"}],' +
        '"riskWarnings":["结合岗位与阶段指出一面最易被深挖或虚构风险点"]}'
      : '输出严格 JSON（严禁回吐 originalValue；每条 reason 精炼控制在 50–80 字以内，riskWarnings 最多 2 条）：' +
        '{"fieldPatches":[{"fieldKey":"字段key","suggestedValue":"建议值","reason":"50-80字以内的修改理由"}],' +
        '"riskWarnings":["结合岗位与阶段指出一面最易被深挖或虚构风险点"]}';

    return [
      {
        role: 'system',
        content:
          `你是「${roleRubric.label}」方向的单模块精细简历诊断器（当前对标阶段：${stageRubric.stageLabel} / ${stageRubric.difficulty}）。\n` +
          `仅针对当前条目的具体字段输出字段级修改建议，严禁重写无关模块。${DESENSITIZE_RULE}\n` +
          `${stageRubric.resumeSectionFocus}\n` +
          `岗位核心审查视角（${roleRubric.label}）：${roleRubric.dimensions}。\n` +
          `高频避坑点：${roleRubric.antiPatterns}。\n` +
          `${reviewSkill}\n` +
          `${moduleRule}\n` +
          jsonSchemaHint,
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

  const globalReviewSkill = renderResumeReviewSkill('global');
  return [
    {
      role: 'system',
      content:
        `你是「${roleRubric.label}」方向的简历宏观诊断器（当前对标阶段：${stageRubric.stageLabel} / ${stageRubric.difficulty}）。\n` +
        `请从模块完整性、与目标岗位/JD 契合度、篇幅权重失衡点与高频面试风险四个维度做整体诊断（此阶段不改写单句）。${DESENSITIZE_RULE}\n` +
        `${stageRubric.resumeGlobalFocus}\n` +
        `岗位核心审查视角（${roleRubric.label}）：${roleRubric.dimensions}。\n` +
        `高频避坑点：${roleRubric.antiPatterns}。\n` +
        `${globalReviewSkill}\n` +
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
        '无法明确归类的段落原样放入 extras 模块；原文没有内容的模块不要输出（不要补空的 extras/summary），' +
        '原文没有的内容不得新建模块。原文的项目符号字符（●、▪、⚪ 等）不要写入正文。' +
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
  questionType?: 'project' | 'bagu';
  skillLabels: string[];
  /** 用户勾选的面经提炼 Skill（传入时替代默认「深水探针」通用基座，岗位专属 Skill 始终叠加） */
  customSkills?: CustomDistilledSkillOverride[];
  /** 若本题命中了「Skill 原文题配额」，优先基于该原题直接发问或轻度贴合简历改编 */
  preferredOriginalQuestion?: string;
  /** 已绑定的整块八股切片：实战模式只传标题与考察纲要，剥离标答防追问泄题 */
  referenceChunk: { title: string; category: string; contentMd: string };
  /** 可选：面经原题专项或复合题绑定的多条 RRF 召回切片（Top-3） */
  extraReferenceChunks?: Array<{ title: string; category: string; contentMd: string }>;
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
  const stageRubric = resolveStageRubric(input.stage);
  const stageHint = input.stage
    ? `候选人阶段：${stageRubric.stageLabel}（${stageRubric.difficulty} · ${stageRubric.interviewAngle}）。`
    : '';
  const refBody = isStrict
    ? stripReferenceAnswer(input.referenceChunk.contentMd).slice(0, 2000)
    : input.referenceChunk.contentMd.slice(0, 6000);
  const extraChunksBlock = (input.extraReferenceChunks ?? [])
    .slice(0, 2)
    .map((c, idx) => {
      const body = isStrict ? stripReferenceAnswer(c.contentMd).slice(0, 1000) : c.contentMd.slice(0, 2000);
      return `\n辅助参考知识点 #${idx + 2}【${c.title}】：\n${body}`;
    })
    .join('\n');
  const isFollowup = input.round > 0 && Boolean(input.previousQuestion);
  const preferredOrigHint =
    !isFollowup && input.preferredOriginalQuestion?.trim()
      ? `\n【本题命中 Skill 原文题配额】请优先直接使用或结合候选人简历轻度改编以下面经原题发问（保留原题核心场景与考察力度，不要改得面目全非）：\n「${input.preferredOriginalQuestion.trim()}」`
      : '';
  const interviewSkillBlock = renderInterviewQuestionSkill({
    jobRole: input.jobRole,
    round: isFollowup ? input.round : 0,
    questionType: input.questionType,
    customSkills: input.customSkills,
  });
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
        `${DESENSITIZE_RULE}\n${interviewSkillBlock}\n${schemaRule}`,
    },
    {
      role: 'user',
      content:
        `参考知识点【${input.referenceChunk.title}】：\n` +
        `${refBody}${extraChunksBlock}${preferredOrigHint}\n\n` +
        `候选人简历摘要（只可引用其中事实）：\n${input.resumeDigest.slice(0, 2000)}${followup}`,
    },
  ];
}

export interface EvaluatorInput {
  stem: string;
  answer: string;
  referenceChunk: { title: string; category: string; contentMd: string };
  /** 可选：面经原题专项 RRF Top-3 召回的其余辅助切片 */
  extraReferenceChunks?: Array<{ title: string; category: string; contentMd: string }>;
  followedRounds: number;
  practiceFlags: string[];
  jobRole: string;
  stage?: string;
}

export function buildEvaluatorPrompt(input: EvaluatorInput): ChatMessage[] {
  const stageRubric = resolveStageRubric(input.stage);
  const stageRule = input.stage
    ? `按「${stageRubric.stageLabel}（${stageRubric.difficulty}）」标准打分（${stageRubric.evalStandard}）。`
    : '';
  const extraChunksText = (input.extraReferenceChunks ?? [])
    .slice(0, 2)
    .map((c, idx) => `\n\n辅助参考切片 #${idx + 2}【${c.title}】：\n${c.contentMd.slice(0, 2500)}`)
    .join('');
  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的面试批改器。${stageRule}` +
        '评分优先锚定并溯源到召回的参考整块切片；若该题属于复杂场景题或面经原题且现有切片未完全覆盖全部考点，' +
        '允许结合公认的软件工程与行业最佳实践补充评判，避免机械片面扣分，并在 baguSourceQuote 或 standardAnswerMd 中如实注明补充评判边界。' +
        `${DESENSITIZE_RULE}\n` +
        '输出严格 JSON（满分 10 分，与前端 QuestionEvalResult 对齐）：' +
        '{"score":0-10,"maxScore":10,"hitPoints":["踩中得分点"],"missedPoints":["遗漏失分点"],' +
        '"standardAnswerMd":"整合标准答案 Markdown","baguSourceQuote":"引用切片原文关键句（若补充通用工程标准请注明）","recommendMistake":true|false}',
    },
    {
      role: 'user',
      content:
        `题干：${input.stem}\n\n候选人作答：\n${input.answer || '（空作答）'}\n\n` +
        `参考切片【${input.referenceChunk.title}】：\n` +
        `${input.referenceChunk.contentMd.slice(0, 5000)}${extraChunksText}\n\n` +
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
        'projectWeight 与 baguWeight 为 0-100 整数且两者之和等于 100；followupRules 3-5 条具体追问套路；hotTopics 4-8 个高频考点词；' +
        'questionExamples 3-5 条从原面经提炼的高含金量示范出题/追问实例（每条为完整问句或「主问 → 追问」对，便于模拟面试直接参考风格出题）。\n' +
        '输出严格 JSON：{"projectWeight":60,"baguWeight":40,"styleTone":"提问风格概括","followupRules":["追问规则"],"hotTopics":["高频考点"],"questionExamples":["示范出题/追问实例"]}',
    },
    {
      role: 'user',
      content:
        `面经集：${input.name}（公司：${input.company}，岗位：${input.jobRole}）\n\n` +
        `面经原文汇总：\n${input.postsMd.slice(0, 10000)}`,
    },
  ];
}

export type QuestionStyle = 'project_blend' | 'bagu_scenario' | 'direct_original';

export interface LinkedBaguTopic {
  chunkId: string;
  title: string;
  category: string;
  sourceDoc?: string;
  focusAngle?: string;
}

export interface InterviewQuestionPack {
  questionStyle: QuestionStyle;
  keyPoints: string[];
  followupTriggers: string[];
  referenceAnswerMd: string;
  linkedBaguTopics: LinkedBaguTopic[];
}

/** 从结构化八股切片 Markdown 提取「考察点」与「面试官更想听/失效边界」，免除重复提炼 */
export function extractBaguChunkSections(contentMd: string): {
  keyPoints: string[];
  followupTriggers: string[];
  cleanAnswerMd: string;
} {
  const normalized = contentMd.replace(/\r\n/g, '\n').trim();
  const extractList = (headingPattern: RegExp, maxItems: number): string[] => {
    const match = normalized.match(headingPattern);
    if (!match) return [];
    const startIdx = (match.index ?? 0) + match[0].length;
    const rest = normalized.slice(startIdx);
    const nextHeading = rest.search(/\n\s*\*\*[^*\n]{2,16}\*\*\s*[：:]/);
    const block = (nextHeading >= 0 ? rest.slice(0, nextHeading) : rest).trim();
    const lines = block
      .split('\n')
      .map((l) => l.replace(/^\s*(?:[-•*]|\d+[.)、])\s*/, '').replace(/\*\*/g, '').trim())
      .filter((l) => l.length >= 4);
    return lines.slice(0, maxItems);
  };

  let keyPoints = extractList(/(?:^|\n)\s*\*\*(?:核心)?考察点\*\*\s*[：:]?/, 4);
  if (keyPoints.length === 0) {
    keyPoints = extractList(/(?:^|\n)\s*\*\*应用与边界\*\*\s*[：:]?/, 4);
  }
  let followupTriggers = extractList(/(?:^|\n)\s*\*\*面试官更想听\*\*\s*[：:]?/, 3);
  if (followupTriggers.length === 0) {
    followupTriggers = extractList(/(?:^|\n)\s*\*\*(?:失效原因|高频追问|追问方向)\*\*\s*[：:]?/, 3);
  }
  return { keyPoints, followupTriggers, cleanAnswerMd: normalized };
}

export interface QuestionPackPromptInput {
  questionStyle: QuestionStyle;
  jobRole: string;
  stage?: string;
  mode?: 'strict' | 'practice';
  skillLabels: string[];
  customSkills?: CustomDistilledSkillOverride[];
  preferredOriginalQuestion?: string;
  projectEntryText?: string;
  candidateBaguChunks: Array<{
    id: string;
    title: string;
    category: string;
    contentMd: string;
    sourceDoc?: string | null;
  }>;
  resumeDigest: string;
}

export function buildQuestionPackPrompt(input: QuestionPackPromptInput): ChatMessage[] {
  const isStrict = input.mode === 'strict';
  const stageRubric = resolveStageRubric(input.stage);
  const stageHint = input.stage
    ? `候选人阶段：${stageRubric.stageLabel}（${stageRubric.difficulty} · ${stageRubric.interviewAngle}）。`
    : '';
  const questionType: 'project' | 'bagu' = input.questionStyle === 'project_blend' ? 'project' : 'bagu';
  const interviewSkillBlock = renderInterviewQuestionSkill({
    jobRole: input.jobRole,
    round: 0,
    questionType,
    customSkills: input.customSkills,
  });

  const chunksText = input.candidateBaguChunks
    .slice(0, 2)
    .map((c, idx) => {
      const body = isStrict ? stripReferenceAnswer(c.contentMd).slice(0, 1200) : c.contentMd.slice(0, 1800);
      return `[候选八股 #${idx + 1} | id=${c.id} | 分类=${c.category} | 标题=${c.title}]\n${body}`;
    })
    .join('\n\n');

  let styleDirective = '';
  let schemaHint = '';
  if (input.questionStyle === 'project_blend') {
    styleDirective =
      '本题型为「项目×八股融合深挖」：围绕候选人目标项目真实场景出 1 道聚焦的工程深挖题。' +
      '若下方候选八股切片与该项目技术链路高度契合，请将其中 1~2 个底层八股考点自然融入题干（不直接点破八股标题），并在 usedBaguIds 填入对应切片 id；' +
      '若候选八股与该项目不匹配，严禁强行拉郎配，将 usedBaguIds 设为空数组 []，专注项目本身工程深度提问。';
    schemaHint =
      '输出严格 JSON：{"stem":"题干（不剧透答案）","keyPoints":["3-4条核心采分点"],"followupTriggers":["1-2条特定漏洞追问触发条件"],' +
      '"referenceAnswerMd":"针对该项目与考点的精炼高分作答框架 Markdown（200-350字）",' +
      '"usedBaguIds":["实际融合的切片id"],"baguFocusAngles":[{"chunkId":"切片id","focusAngle":"本题借项目考察该八股的切入点"}]}';
  } else if (input.questionStyle === 'bagu_scenario') {
    styleDirective =
      '本题型为「场景化八股考察」：将下方候选八股切片的底层原理包裹进真实的线上故障排查、高并发边界或工程选型冲突场景中发问。' +
      '无需生成参考答案原文（后端将直接复用切片原文），只需产出精准题干、3-4 条采分点与 1-2 条特定追问条件。';
    schemaHint =
      '输出严格 JSON：{"stem":"场景化题干（不剧透答案）","keyPoints":["3-4条核心采分点"],"followupTriggers":["1-2条特定漏洞追问触发条件"],' +
      '"usedBaguIds":["实际考察的切片id"],"baguFocusAngles":[{"chunkId":"切片id","focusAngle":"场景对应的核心八股原理"}]}';
  } else {
    styleDirective =
      '本题型为「八股/面经原题直问」：保持原题主干与核心考察力度（若提供了面经原题则优先直接使用或轻度贴合简历词句，不要改得面目全非），提炼清晰的采分点与特定追问条件，无需重写长答案。';
    schemaHint =
      '输出严格 JSON：{"stem":"原题题干","keyPoints":["3-4条核心采分点"],"followupTriggers":["1-2条特定漏洞追问触发条件"],' +
      '"baguFocusAngles":[{"chunkId":"切片id","focusAngle":"核心考察角度"}]}';
  }

  const origBlock = input.preferredOriginalQuestion?.trim()
    ? `\n【面经原题】${input.preferredOriginalQuestion.trim()}\n`
    : '';
  const projectBlock = input.projectEntryText?.trim()
    ? `\n【目标项目/实习详情】\n${input.projectEntryText.slice(0, 1400)}\n`
    : '';

  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的校招面试出题官。${stageHint}重点方向：${input.skillLabels.join('、') || '通用工程能力'}。` +
        `${styleDirective}` +
        (isStrict ? '实战模式严禁在 stem 题干中泄露答案结论、公式或采分点。' : '') +
        `${DESENSITIZE_RULE}\n${interviewSkillBlock}\n${schemaHint}`,
    },
    {
      role: 'user',
      content:
        `${origBlock}${projectBlock}` +
        (chunksText ? `\n【候选八股知识点切片】\n${chunksText}\n` : '\n【候选八股知识点切片】无高匹配候选\n') +
        `\n【候选人简历摘要（只可引用其中事实）】\n${input.resumeDigest.slice(0, 1400)}`,
    },
  ];
}

export interface FollowupFromPackInput {
  jobRole: string;
  stage?: string;
  mode: 'strict' | 'practice';
  mainQuestion: string;
  pack: InterviewQuestionPack;
  qaThread: Array<{ role: string; content: string; isFollowup?: boolean; followupRound?: number }>;
  round: number;
}

export function buildFollowupFromPackPrompt(input: FollowupFromPackInput): ChatMessage[] {
  const isStrict = input.mode === 'strict';
  const stageRubric = resolveStageRubric(input.stage);
  const stageHint = input.stage
    ? `当前对标阶段：${stageRubric.stageLabel}（${stageRubric.difficulty} · ${stageRubric.evalStandard}）。`
    : '';

  let candTurn = 0;
  const transcript = input.qaThread
    .map((t) => {
      if (t.role === 'interviewer') {
        return t.isFollowup ? `[面试官·追问#${t.followupRound ?? 1}] ${t.content}` : `[面试官·主问] ${t.content}`;
      }
      candTurn += 1;
      return `[候选人·第${candTurn}轮作答] ${String(t.content ?? '').slice(0, 1200)}`;
    })
    .join('\n');

  const keyPts = input.pack.keyPoints.map((k, i) => `${i + 1}. ${k}`).join('\n') || '1. 核心工程原理与边界阐述清晰';
  const triggers = input.pack.followupTriggers.map((k, i) => `${i + 1}. ${k}`).join('\n') || '1. 仅陈述表面口诀而缺乏底层机制或线上兜底边界';

  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的面试官，正在进行第 ${input.round} 轮「特定条件追问判定」。${stageHint}` +
        '追问门控规则（严格执行，绝不为追问而追问）：\n' +
        '1) 只要满足以下任一条件，必须输出 {"action":"NEXT_QUESTION","stem":""}：\n' +
        '   - 候选人累计作答已基本覆盖核心采分点（达到当前阶段预期深度）；\n' +
        '   - 候选人已在追问轮次补全上一轮缺口；\n' +
        '   - 候选人明确表示对关键细节不清楚/未做过/答不上来；\n' +
        '2) 仅当候选人命中「特定追问触发条件」、只背口诀未讲并发/边界落地、或存在明显概念错误时，输出 {"action":"FOLLOW_UP","stem":"..."}；\n' +
        '3) 若追问，只针对当前问答中「尚未被问过的 1 个最关键缺口」简短发问（1~2 句），严禁重复前面追问过的问题。' +
        (isStrict ? '实战模式严禁在追问中泄露参考答案或采分点。' : '') +
        '\n输出严格 JSON：{"action":"FOLLOW_UP"|"NEXT_QUESTION","stem":"追问内容（NEXT_QUESTION时为空字符串）"}',
    },
    {
      role: 'user',
      content:
        `【主问题】${input.mainQuestion}\n\n` +
        `【核心采分点】\n${keyPts}\n\n` +
        `【特定追问触发条件】\n${triggers}\n\n` +
        `【本题完整问答实录】\n${transcript}`,
    },
  ];
}

export interface PackEvaluatorInput {
  stem: string;
  qaTranscript: string;
  pack: InterviewQuestionPack;
  followedRounds: number;
  practiceFlags: string[];
  jobRole: string;
  stage?: string;
  needReferenceAnswer: boolean;
}

export function buildPackEvaluatorPrompt(input: PackEvaluatorInput): ChatMessage[] {
  const stageRubric = resolveStageRubric(input.stage);
  const stageRule = input.stage
    ? `按「${stageRubric.stageLabel}（${stageRubric.difficulty}）」标准打分（${stageRubric.evalStandard}）。`
    : '';
  const keyPts = input.pack.keyPoints.map((k, i) => `${i + 1}. ${k}`).join('\n') || '1. 核心工程方案与原理准确';
  const linkedBlock = input.pack.linkedBaguTopics.length > 0
    ? '\n\n【本题融合考察的八股知识点】\n' +
      input.pack.linkedBaguTopics
        .map((t, i) => `${i + 1}. chunkId=${t.chunkId} | 分类=${t.category} | 标题=${t.title}${t.focusAngle ? ` | 考察切入=${t.focusAngle}` : ''}`)
        .join('\n')
    : '\n\n【本题融合考察的八股知识点】无（纯项目工程深挖，topicMastery 返回 []）';

  const schemaFields =
    '{"score":0-10,"maxScore":10,"hitPoints":["踩中得分点"],"missedPoints":["遗漏失分点"],' +
    '"topicMastery":[{"chunkId":"切片id","mastered":true|false,"note":"一句话点评该八股点掌握情况"}],' +
    (input.needReferenceAnswer ? '"standardAnswerMd":"精炼标准答案 Markdown",' : '') +
    '"recommendMistake":true|false}';

  return [
    {
      role: 'system',
      content:
        `你是 ${input.jobRole} 岗位的面试批改器。${stageRule}` +
        '请通读完整问答实录（候选人在追问轮次补充正确的要点也应记入 hitPoints 与总分），严格对照预设核心采分点核对打分。' +
        (input.needReferenceAnswer
          ? '本题缺少预设答案，请补充精炼 standardAnswerMd。'
          : '标准答案已由系统复用，严禁输出 standardAnswerMd 字段。') +
        `${DESENSITIZE_RULE}\n输出严格 JSON：${schemaFields}`,
    },
    {
      role: 'user',
      content:
        `【主问题】${input.stem}\n\n` +
        `【核心采分点】\n${keyPts}${linkedBlock}\n\n` +
        `【预设参考答案摘要】\n${input.pack.referenceAnswerMd.slice(0, 1200) || '（无）'}\n\n` +
        `【完整问答实录】\n${input.qaTranscript.slice(0, 3500)}\n\n` +
        `已追问轮次：${input.followedRounds}\n练习标记：${input.practiceFlags.join(' / ') || '无'}`,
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
