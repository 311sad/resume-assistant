/**
 * 简历审查 Skill（从 test/ 8 份真实简历正反样本提炼，运行时无关）：
 * - 正例标杆：评测驱动与分子/分母口径、真实调用暴露幻觉后的代码兜底、能力域分组、主题词+架构动作；
 * - Badcase 红线：功能说明书（零评测零排障）、拼写与绝对化空话、技术栈冲突堆砌与概念穿帮（如轻量 Embedding 套 QLoRA）、
 *   无口径宏大商业指标与产品宣传册写法、全篇抽象架构词零实测的「模板味」。
 *
 * 按 scope + moduleKey 精准切片注入诊断 System Prompt，只带当前模块所需检查项，控制 Token 开销。
 */

export interface ModuleReviewSkill {
  title: string;
  goodPatterns: string[];
  badcaseRedlines: string[];
  riskProbes: string[];
}

export const RESUME_REVIEW_SKILL: {
  global: ModuleReviewSkill;
  skills: ModuleReviewSkill;
  project: ModuleReviewSkill;
  internship: ModuleReviewSkill;
  other: ModuleReviewSkill;
} = {
  global: {
    title: '宏观简历审查 Skill',
    goodPatterns: [
      '单页聚焦优先（实习生尽量 1 页紧凑）；核心篇幅集中在目标岗位最相关的实习与 2 个主力项目',
      '时间线与技术栈具备延续沉淀感，能看出从基础实现到评测优化的递进',
      '专业技能、项目、实习三者技术锚点前后呼应，无「技能栏全栈、项目里零落地」割裂',
    ],
    badcaseRedlines: [
      '低级硬伤：英文术语拼写/大小写错误（如 wrokflow、MySql）、表头空占位符、无关杂项小项目抢占主力篇幅',
      '时间线失衡：连续 1 个月左右的项目接连更换两套全新重型中间件全家桶（缺技术延续性，易被质疑照搬教程）',
      '通篇「模板味」或「产品宣传册」：要么全篇抽象架构词零实测数字，要么堆砌宏大商业数据却看不出个人真实边界',
    ],
    riskProbes: [
      '宏观风险需优先标出最可能在一面 5 分钟内导致挂点的硬伤（真实性疑点、概念矛盾、零评测、岗位失焦）',
    ],
  },
  skills: {
    title: '专业技能审查 Skill',
    goodPatterns: [
      '按 2–4 个能力域清晰分组（如「LLM 与 Agent」「RAG 检索」「后端与工程」），每组紧扣项目真实落地的技术锚点',
      '程度词克制真实：对仅了解或零依赖自实现的框架如实界定定位，反包装写法比盲目堆词更具可信度',
    ],
    badcaseRedlines: [
      '拼写与大小写错误（如 wrokflow、MySql、ElasticSearch 混用）及空洞废话（「并在项目中有所使用」「熟悉不同架构及适用场景」）',
      '绝对化/反常识表述（如「确保内容精确、语义不丢失」——文档切分不可能零信息损失）',
      '无序大段堆词或罗列与项目经历完全脱节的「精通」技能（严禁编造新增简历未出现的新技术）',
    ],
    riskProbes: [
      '列出但未在项目/实习中体现的重型框架，提示一面可能被追问底层原理或建议降级/删减',
    ],
  },
  project: {
    title: '项目经历审查 Skill',
    goodPatterns: [
      '痛点引入：用 1 句明确交代「解决什么具体问题 / 传统单次生成或纯检索的失效场景」',
      '亮点结构：3–4 条采用「4 字主题词：失效场景/痛点 → 工程选型与代码级兜底（如解析层逐条原文比对防幻觉、确定性路由 vs ReAct 取舍）→ 可验证口径（分子/分母评测集、消融对比或失败样本归因）」',
      '真实排障与最小复现：具体写清真实调用中暴露的 1 类缺陷及代码侧修复，胜过十句空泛架构词',
    ],
    badcaseRedlines: [
      '功能说明书（高发 Badcase）：连续 5–6 条只写「接入了 X、构建了 Y、使用 Z 实现流式」，通篇零评测集、零前后对比、零故障归因',
      '技术栈堆砌与概念穿帮（高危 Badcase）：单人项目同时堆砌冲突框架/重复组件（如 LangChain+LangGraph+LlamaIndex+两套向量/检索引擎），或跨概念硬套术语（如对轻量 Embedding 编码器硬套大模型 QLoRA 微调）',
      '宏大无口径商业指标（造假感高危）：学生/单人项目出现几万份文档、200 并发 99.7% 可用性、效率提升 55% 等宏大数字却无测试集口径、压测条件与个人占比',
      '纯架构「模板味」预警：4 条亮点写得工整专业但全部是抽象架构动词、没有任何实测样本数或具体排障细节，易被怀疑过度 AI 润色',
    ],
    riskProbes: [
      '若存在宏大指标或重型技术栈，不要擅自删掉用户原有事实数字，而是在 riskWarnings 明确提示「一面必问压测条件/评测集规模/个人贡献占比/概念选型依据」',
    ],
  },
  internship: {
    title: '实习经历审查 Skill',
    goodPatterns: [
      '个人边界清晰：先界定「本人负责哪些模块/链路」，再写「面向什么线上问题做了什么工程治理」',
      '体现真实生产约束：权限校验/多租户隔离、工具参数强校验与超时重试/熔断、低置信度安全拒答转人工、离线回归与知识缺口人工审核回流闭环',
      '每条亮点以 4 字主题词统领，扫读清晰且包含可验证的改进口径（缺失数字保持 [待补充真实数值]）',
    ],
    badcaseRedlines: [
      '产品宣传册写法：通篇介绍公司平台整体功能与宏大业务成果，看不出实习生本人在其中的具体代码与职责边界',
      '纯架构空泛模板味：只写「参与开发」「减少无依据承诺」「检查召回相关性」，缺少评测样本规模、异常占比或具体排查闭环',
      '只谈模型调用不谈线上护栏：在生产业务场景下忽略权限隔离、输入校验、超时降级与失败审计',
    ],
    riskProbes: [
      '重点在 riskWarnings 指出一面高频追问：实习中哪些模块是你独立写的代码？线上 badcase 怎么发现并回流回归的？',
    ],
  },
  other: {
    title: '通用模块审查 Skill',
    goodPatterns: [
      '信息克制、紧扣目标岗位；客观事实（院校、专业、时间、GPA）准确无误',
    ],
    badcaseRedlines: [
      '自我评价写成「热爱学习、抗压能力强」等空洞套话，或存在明显拼写与格式硬伤',
    ],
    riskProbes: [
      '若存在与目标岗位无关的冗长段落，提示压缩篇幅把空间留给核心项目与实习',
    ],
  },
};

/** 按当前诊断 scope 与 moduleKey 渲染精简审查 Skill 片段，供 prompts.ts 直接装配 */
export function renderResumeReviewSkill(scope: 'global' | 'section', moduleKey?: string): string {
  const skill =
    scope === 'global'
      ? RESUME_REVIEW_SKILL.global
      : moduleKey === 'skills'
        ? RESUME_REVIEW_SKILL.skills
        : moduleKey === 'project'
          ? RESUME_REVIEW_SKILL.project
          : moduleKey === 'internship'
            ? RESUME_REVIEW_SKILL.internship
            : RESUME_REVIEW_SKILL.other;

  return [
    `【${skill.title}】`,
    `优质写法标杆：${skill.goodPatterns.join('；')}。`,
    `反例红线（命中必须指出或改写）：${skill.badcaseRedlines.join('；')}。`,
    `风险提示要求：${skill.riskProbes.join('；')}。`,
  ].join('\n');
}
