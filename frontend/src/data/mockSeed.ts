import {
  BaguChunk,
  DiffSuggestion,
  ExemplarChunk,
  InterviewQuestionItem,
  InterviewSession,
  InterviewSkill,
  MistakeItem,
  ModelConfigMap,
  ResumeDocument,
  ResumeModules,
  ResumeVersion,
  TargetJd,
  UserPersona,
} from '../types';
import { createDefaultModules, createEntry, renderResumeContentMd } from '../domain/resumeModules';

export const INITIAL_PERSONA: UserPersona = {
  configured: true,
  targetRole: 'AI Agent 开发',
  stage: '日常实习',
  backgroundNote: '2027 届计算机本科，有校园 RAG 与工作流编排项目经历',
};

export const INITIAL_MODEL_CONFIG: ModelConfigMap = {
  default: {
    enabledOverride: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'qwen-plus',
    temperature: 0.3,
  },
  vision_ocr: {
    enabledOverride: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'qwen-vl-max',
    temperature: 0.1,
  },
  resume_analysis: {
    enabledOverride: false,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'qwen-max',
    temperature: 0.2,
  },
  interviewer: {
    enabledOverride: false,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'qwen-plus',
    temperature: 0.5,
  },
  evaluator: {
    enabledOverride: false,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'qwen-max',
    temperature: 0.1,
  },
  copilot: {
    enabledOverride: false,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'qwen-plus',
    temperature: 0.4,
  },
  embedding: {
    enabledOverride: true,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    model: 'text-embedding-v3',
    temperature: 0,
  },
};

/* ------------------------------------------------------------------ 简历结构化模块 */

const BASIC_ENTRIES = [
  { id: 'item:basic_info:name', moduleKey: 'basic_info' as const, title: '姓名', fields: { label: '姓名', value: '林知远' } },
  { id: 'item:basic_info:intent', moduleKey: 'basic_info' as const, title: '求职意向', fields: { label: '求职意向', value: 'AI Agent 开发实习' } },
  { id: 'item:basic_info:location', moduleKey: 'basic_info' as const, title: '所在地', fields: { label: '所在地', value: '北京 · 每周 5 天 · 可实习 6 个月' } },
  { id: 'item:basic_info:links', moduleKey: 'basic_info' as const, title: 'GitHub', fields: { label: 'GitHub', value: 'github.com/lin-zhiyuan' } },
];

const EDU = {
  id: 'item:education:seed',
  moduleKey: 'education' as const,
  title: '某 211 高校',
  fields: {
    school: '某 211 高校',
    major: '计算机科学与技术（2027 届本科）',
    period: '2023.09 - 2027.06',
    gpa: '3.7/4.0（专业前 5%）',
    courses: '数据结构、操作系统、机器学习导论',
  },
};

const SKILLS_GENERIC = {
  id: 'item:skills:1',
  moduleKey: 'skills' as const,
  title: '未分组',
  fields: {
    group: '未分组',
    items: '熟悉大模型应用开发、了解 RAG 和 Agent；掌握 Python、TypeScript、FastAPI、React 与 SQLite',
  },
};

const SKILLS_LAN = {
  id: 'item:skills:1',
  moduleKey: 'skills' as const,
  title: '语言与工程',
  fields: {
    group: '语言与工程',
    items: 'Python、TypeScript、FastAPI、React、SQLite、SSE 流式服务',
  },
};

const SKILLS_AGENT = {
  id: 'item:skills:2',
  moduleKey: 'skills' as const,
  title: 'LLM 与 Agent',
  fields: {
    group: 'LLM 与 Agent',
    items: 'LangGraph 状态编排、Function Calling / Tool Use 校验、Hybrid RAG（BM25 + 向量 RRF）、结构化输出容错',
  },
};

const INTERN_SEED = {
  id: 'item:internship:1',
  moduleKey: 'internship' as const,
  title: '某大模型应用团队',
  fields: {
    company: '某大模型应用团队',
    role: 'AI Agent 开发实习生',
    period: '2026.07 - 2026.09',
    highlights:
      '参与内部文档问答 Agent 迭代，搭建离线 50 题评测集与自动化回归脚本\n优化工具调用参数校验与超时重试机制，将接口异常中断率降低 35%',
  },
};

const PROJ_RAG = {
  id: 'item:project:1',
  moduleKey: 'project' as const,
  title: '多源技术文档混合检索问答 Agent',
  fields: {
    name: '多源技术文档混合检索问答 Agent',
    period: '2026.06 - 2026.10',
    stack: 'Python / FastAPI / LangChain / SQLite',
    role: '检索与问答链路负责人',
    description: '面向校园实验室搭建多格式技术文档（PDF / Markdown）知识问答系统，支持多轮追问与原文引用定位。',
    highlights:
      '使用 LangChain 和向量库搭建了文档问答系统，提升了检索准确率\n基于 FastAPI 实现 SSE 流式输出，并在服务端增加单 IP 频次限流与超时重试',
  },
};

const PROJ_REVIEW = {
  id: 'item:project:2',
  moduleKey: 'project' as const,
  title: '自动化代码审校工作流',
  fields: {
    name: '自动化代码审校工作流',
    period: '2026.02 - 2026.05',
    stack: 'Python / AST 规则 / OpenAI SDK',
    role: '独立开发',
    description: '面向 Python 数据泄露与安全隐患场景构建静态规则 + 大模型两阶段代码审校流水线，提供行级 Diff 建议。',
    highlights:
      '封装统一 OpenAI SDK 路由层，支持不同环节灵活切换轻量模型与推理模型\n通过确定性静态规则前置过滤低价值文件，单次审校平均 Token 消耗下降 42%',
  },
};

function modulesOf(skills: (typeof SKILLS_GENERIC | typeof SKILLS_LAN | typeof SKILLS_AGENT)[]): ResumeModules {
  return {
    schemaVersion: 2,
    modules: [
      {
        moduleKey: 'basic_info',
        enabled: true,
        entries: BASIC_ENTRIES.map((e) => ({ ...e, fields: { ...e.fields } })),
      },
      { moduleKey: 'education', enabled: true, entries: [{ ...EDU, fields: { ...EDU.fields } }] },
      {
        moduleKey: 'skills',
        enabled: true,
        entries: skills.map((s) => ({ ...s, fields: { ...s.fields } })),
      },
      {
        moduleKey: 'internship',
        enabled: true,
        entries: [{ ...INTERN_SEED, fields: { ...INTERN_SEED.fields } }],
      },
      {
        moduleKey: 'project',
        enabled: true,
        entries: [
          { ...PROJ_RAG, fields: { ...PROJ_RAG.fields } },
          { ...PROJ_REVIEW, fields: { ...PROJ_REVIEW.fields } },
        ],
      },
      { moduleKey: 'extras', enabled: true, entries: [] },
      {
        moduleKey: 'summary',
        enabled: true,
        entries: [
          {
            id: 'item:summary:seed',
            moduleKey: 'summary' as const,
            title: '',
            fields: {
              content: '计算机本科三年级，主攻大模型应用工程，独立完成过检索链路与工作流编排两类项目。',
            },
          },
        ],
      },
    ],
  };
}

export const V1_MODULES = modulesOf([SKILLS_GENERIC]);
export const V2_MODULES = modulesOf([SKILLS_LAN, SKILLS_AGENT]);

export const INITIAL_RESUME_VERSIONS: ResumeVersion[] = [
  {
    id: 'ver-1',
    versionNo: 1,
    label: 'v1 原始导入',
    createdAt: '2026-11-19 21:10',
    changeSummary: '多模态导入原始简历',
    modules: V1_MODULES,
    contentMd: renderResumeContentMd(V1_MODULES),
  },
  {
    id: 'ver-2',
    versionNo: 2,
    label: 'v2 采纳技术栈分组改写',
    createdAt: '2026-11-20 10:25',
    changeSummary: '采纳「专业技能」分组改写建议',
    modules: V2_MODULES,
    contentMd: renderResumeContentMd(V2_MODULES),
  },
];

/* ------------------------------------------------------------------ 字段级修改建议 */

export const INITIAL_DIFF_SUGGESTIONS: DiffSuggestion[] = [
  {
    id: 'diff-1',
    moduleKey: 'project',
    moduleLabel: '项目经历',
    itemId: 'item:project:1',
    itemTitle: '多源技术文档混合检索问答 Agent',
    originalMd: '使用 LangChain 和向量库搭建了文档问答系统，提升了检索准确率。',
    suggestedMd:
      '针对专有名词与报错码的纯向量漏召问题，构建 BM25 + 稠密向量 RRF 混合召回管线，在 [待补充真实数值] 人工标注问答集上对比纯向量检索的 Top-5 命中率，并按文档类型前置元数据过滤以降低跨文档幻觉。',
    fieldPatches: [
      {
        fieldKey: 'highlights',
        fieldLabel: '项目亮点',
        originalValue: PROJ_RAG.fields.highlights,
        suggestedValue: PROJ_RAG.fields.highlights.replace(
          '使用 LangChain 和向量库搭建了文档问答系统，提升了检索准确率',
          '针对专有名词与报错码的纯向量漏召问题，构建 BM25 + 稠密向量 RRF 混合召回管线，在 [待补充真实数值] 人工标注问答集上对比纯向量检索的 Top-5 命中率，并按文档类型前置元数据过滤以降低跨文档幻觉',
        ),
      },
    ],
    reasons: [
      '原句属于高度同质化泛述，既没有检索策略也没有评测视角。',
      '重排为「失效场景 → 混合召回 → 离线评测」结构；缺失数值用占位符留白以避免编造。',
    ],
    riskWarnings: [
      '写入 RRF 混合检索后，一面高频追问：纯向量在什么场景下会失效？RRF 公式里平滑常数 k 的作用是什么？',
    ],
    exemplarRefs: [],
    status: 'pending',
  },
  {
    id: 'diff-2',
    moduleKey: 'project',
    moduleLabel: '项目经历',
    itemId: 'item:project:2',
    itemTitle: '自动化代码审校工作流',
    originalMd: '封装统一 OpenAI SDK 路由层，支持不同环节灵活切换轻量模型与推理模型。',
    suggestedMd:
      '设计分阶段模型路由与 JSON Schema 自愈校验层，按任务复杂度隔离轻量模型与推理模型，配合超时重试与最大轮次熔断控制单次任务成本。',
    fieldPatches: [
      {
        fieldKey: 'highlights',
        fieldLabel: '项目亮点',
        originalValue: PROJ_REVIEW.fields.highlights,
        suggestedValue: PROJ_REVIEW.fields.highlights.replace(
          '封装统一 OpenAI SDK 路由层，支持不同环节灵活切换轻量模型与推理模型',
          '设计分阶段模型路由与 JSON Schema 自愈校验层，按任务复杂度隔离轻量模型与推理模型，配合超时重试与最大轮次熔断控制单次任务成本',
        ),
      },
    ],
    reasons: ['目标 JD 明确强调 Tool Use 边界校验与容错重试，把工程护栏显性化可拉开与套壳项目的差距。'],
    riskWarnings: ['若提及结构化输出容错，需准备如何处理模型返回非法 JSON 或死循环重试的真实代码逻辑。'],
    exemplarRefs: [],
    status: 'pending',
  },
  {
    id: 'diff-3',
    moduleKey: 'skills',
    moduleLabel: '专业技能',
    itemId: 'item:skills:2',
    itemTitle: 'LLM 与 Agent',
    originalMd: '熟悉大模型应用开发、了解 RAG 和 Agent。',
    suggestedMd:
      'LangGraph 状态编排、Function Calling / Tool Use 校验、Hybrid RAG（BM25 + 向量 RRF）、结构化输出容错',
    fieldPatches: [
      {
        fieldKey: 'items',
        fieldLabel: '技能内容',
        originalValue: '熟悉大模型应用开发、了解 RAG 和 Agent',
        suggestedValue:
          'LangGraph 状态编排、Function Calling / Tool Use 校验、Hybrid RAG（BM25 + 向量 RRF）、结构化输出容错',
      },
    ],
    reasons: ['去除空泛动词，直接暴露与目标 JD 对齐、且能被追问下去的技术锚点。'],
    riskWarnings: [],
    exemplarRefs: [],
    status: 'accepted',
  },
];

/* ------------------------------------------------------------------ 知识资产 */

/** 模范简历由用户自行导入，默认不内置假数据 */
export const INITIAL_EXEMPLARS: ExemplarChunk[] = [];

/** 面经集由用户自行创建并导入面经，默认不内置假数据 */
export const INITIAL_SKILLS: InterviewSkill[] = [];

/** 整块切片：原文与出处不拆字段，与 db/bagu_chunks.json 的落库形态一致 */
export const INITIAL_BAGU_CHUNKS: BaguChunk[] = [
  {
    id: 'bagu-1',
    jobRole: 'AI Agent 开发',
    category: 'RAG 架构',
    title: '为什么 RAG 中混合检索（BM25 + 向量）通常优于纯向量检索？RRF 如何融合？',
    contentMd: `### 为什么 RAG 中混合检索（BM25 + 向量）通常优于纯向量检索？RRF 如何融合？

**结论**：两路检索的失效模式互补，RRF 用名次而非分值融合，避免量纲校准难题。

#### 1. 纯向量的盲区
稠密向量擅长同义改写与高层语义，但在精确技术术语上会发生语义漂移：
- 专有名词与框架名（\`LangGraph\`、\`Function Calling\`）
- 错误码、型号、代码标识符、罕见词
BM25 依赖词频与逆文档频率精确命中字面词，却不理解近义改写。

#### 2. RRF 融合原理
对两路各自返回的名次计算：

\`\`\`python
def rrf(rank_lists, k=60, top_n=10):
    scores = {}
    for ranks in rank_lists:
        for pos, doc_id in enumerate(ranks, start=1):
            scores[doc_id] = scores.get(doc_id, 0.0) + 1.0 / (k + pos)
    return sorted(scores, key=scores.get, reverse=True)[:top_n]
\`\`\`

平滑常数 \`k\`（经验取 60）用于压平头部名次的分差：\`k\` 越小，第 1 名与第 2 名的权重差越悬殊；\`k\` 越大，融合结果越接近平均投票。

#### 3. 工程落地顺序
1. 元数据硬过滤（岗位、文档类型、时间）缩小候选集；
2. BM25 + Dense 双路召回各取 Top-K；
3. RRF 融合后按需接 Cross-Encoder Rerank 精排；
4. 强制输出原文切片 ID 与出处，保证可溯源。

常见追问：RRF 中的常数 k 设太大或太小有什么影响？中文技术文档做 BM25 分词时怎么避免英文标识符被切碎？`,
    sourceDoc: 'AI_Agent_高频八股精选_2026.md#q1',
    storageKey: null,
    embeddingReady: false,
  },
  {
    id: 'bagu-2',
    jobRole: 'AI Agent 开发',
    category: 'Agent 编排',
    title: '如何防止 Agent 在多步工具调用中陷入死循环或执行越权写操作？',
    contentMd: `### 如何防止 Agent 在多步工具调用中陷入死循环或执行越权写操作？

**结论**：护栏必须写在应用代码里。Prompt 是表达约束，不是权限边界。

#### 1. 有界执行护栏
在状态机里硬性维护迭代次数、Token 预算与总超时：

\`\`\`python
MAX_ITERATIONS = 8

def run(state):
    for step in range(MAX_ITERATIONS):
        action = plan(state)
        if action.is_final:
            return commit(action)
        state = observe(execute(action))
    return degraded("reach max_iterations")
\`\`\`

到达上限立即终止循环并返回**可解释的降级状态**，而不是继续重试或静默失败。

#### 2. 只读与写操作分离
- 工具 Schema 拆分：\`read_*\` 与 \`write_*\` 分别注册；
- 服务端按白名单与参数 Schema（如 Pydantic）校验后再执行；
- 高危写操作必须经过显式用户授权确认。

#### 3. 显式错误反馈
工具报错时把错误类型与约束说明回传观测层；对**连续相同的失败调用**触发熔断，避免同一动作反复重试烧预算。

常见追问：为什么不能只在 System Prompt 里写一句「严禁向用户透露标准答案」就认为安全了？如果某个外部工具调用超时，你会直接重试还是先判断幂等性？`,
    sourceDoc: 'AI_Agent_高频八股精选_2026.md#q2',
    storageKey: null,
    embeddingReady: false,
  },
  {
    id: 'bagu-3',
    jobRole: 'AI Agent 开发',
    category: 'RAG 评估',
    title: 'RAG 系统出现幻觉或答非所问时，如何定位是检索阶段还是生成阶段的问题？',
    contentMd: `### RAG 系统出现幻觉或答非所问时，如何定位是检索阶段还是生成阶段的问题？

**核心原则**：检索与生成**分离归因**，两套指标不混用。

#### 1. 排查检索层
抽样 Badcase 检查 Top-K 切片是否覆盖答案原文：
- 指标：\`Context Recall@K\`、\`MRR\`、\`NDCG\`；
- 未召回时优先排查：固定长度切片截断语义、缺少元数据过滤、纯向量漏召专有名词。

#### 2. 排查生成层
若正确切片已在上下文中但模型仍胡说：
- 指标：\`Faithfulness\`（忠实度）、答案-问题相关性；
- 常见原因：**Lost in the Middle** 长上下文干扰、缺少引用溯源约束、没有低相似度**拒答阈值**。

#### 3. 归因看板
把 Badcase 分成「召回失败」与「生成幻觉」两列分别统计，才能判断下一步该优化切片策略还是 Prompt 约束。

常见追问：如果正确切片已经在 Top-5 里但模型还是没用上，常见原因有哪些？离线评测集样本量很小（如 30-50 条）时还有意义吗？`,
    sourceDoc: 'AI_Agent_高频八股精选_2026.md#q3',
    storageKey: null,
    embeddingReady: false,
  },
  {
    id: 'bagu-4',
    jobRole: 'AI Agent 开发',
    category: '上下文工程',
    title: 'ReAct 与 Plan-and-Execute 两种 Agent 范式的适用场景与核心权衡是什么？',
    contentMd: `### ReAct 与 Plan-and-Execute 两种 Agent 范式的适用场景与核心权衡是什么？

**结论**：流程确定就用确定性流水线；只在开放探索节点引入有界 ReAct。

#### 1. ReAct（Reason-Act-Observe）
每步依据最新观测决定下一步，适合信息高度不确定的探索类任务。
代价：每轮都要重传不断增长的上下文，延迟与 Token 成本高，容易偏离主目标。

#### 2. Plan-and-Execute
先由强推理模型产出步骤列表，再交轻量模型分步执行（必要时触发重规划）。
收益：步骤可并发、可缓存、全局结构稳定，还能用「强模型规划 + 弱模型执行」降本。

#### 3. 混合演进
\`确定性工作流 + 局部受控 ReAct\`：
- 主链路写死状态机（如简历先整体后分块分析）；
- 仅在需要发散的节点开放有限次的工具循环，并带迭代上限熔断；
- 规划第一步结果推翻后续计划时，触发**重规划**而非继续执行过时步骤。

常见追问：如果规划的第 1 步执行结果推翻了后续计划，怎么避免执行过时的第 2 步？`,
    sourceDoc: 'AI_Agent_高频八股精选_2026.md#q4',
    storageKey: null,
    embeddingReady: false,
  },
];

export const INITIAL_TARGET_JDS: TargetJd[] = [
  {
    id: 'jd:seed:ai-agent-intern',
    jobRole: 'AI Agent 开发',
    title: 'AI Agent 开发实习生（示例引入，用户可自行替换）',
    contentMd: `岗位：AI Agent 开发实习生
职责：
1. 参与企业级 Agent 工作流编排（状态机、Function Calling、Tool Use 边界校验与容错重试）；
2. 优化多源文档 Hybrid RAG 检索链路（切片策略、BM25 与向量融合排序、Rerank 与防幻觉溯源）；
3. 构建离线评测集与自动化 Eval 指标，持续降低首字延迟与 Token 成本。
加分项：熟悉 Python / FastAPI、LangGraph 或同类状态编排框架，有真实可量化评测经验。`,
    createdAt: '2026-11-19 20:40',
  },
];

/* ------------------------------------------------------------------ 会话与面试记录（由真实练习产生并持久化） */

export const INITIAL_SESSION: InterviewSession | null = null;

export const INITIAL_INTERVIEW_QUESTIONS: InterviewQuestionItem[] = [];

export const INITIAL_MISTAKES: MistakeItem[] = [
  {
    id: 'mistake:seed:sess-seed-1:q2',
    jobRole: 'AI Agent 开发',
    skillName: '字节跳动 AI Agent 实习一面策略',
    mainQuestion:
      '假设你正在设计一个带工具调用的面试 Agent，如何从架构层面防止它陷入无限追问死循环，或者在实战考场里被用户用 Prompt 注入套出标准答案？',
    userAnswerSummary: '在系统提示词里写明最多追问两轮，并嘱咐模型不要输出参考答案；被追问后才补一句「放在服务端」。',
    deductionReasons: [
      '仅依赖 Prompt 软约束无法保证熔断，必须在服务端状态机代码层硬编码迭代上限与总超时',
      'Prompt 不是安全边界，实战模式下必须由后端网关剥离标答字段并卸载知识检索工具',
    ],
    standardAnswerMd: INITIAL_BAGU_CHUNKS[1].contentMd,
    boundBaguChunkId: 'bagu-2',
    baguSourceDoc: INITIAL_BAGU_CHUNKS[1].sourceDoc,
    baguSourceQuote: `${INITIAL_BAGU_CHUNKS[1].title}｜出处 ${INITIAL_BAGU_CHUNKS[1].sourceDoc}`,
    baguSnapshotMd: INITIAL_BAGU_CHUNKS[1].contentMd,
    score: 4.5,
    maxScore: 10,
    masteryStatus: 'unmastered',
    practiceFlags: [],
    createdAt: '2026-11-20 11:40',
  },
];

export const INITIAL_RESUMES: ResumeDocument[] = [
  {
    id: 'res-default',
    title: 'AI Agent 开发实习简历',
    createdAt: '2026-11-19 21:10',
    updatedAt: '2026-11-20 10:25',
    activeVersionId: INITIAL_RESUME_VERSIONS[1].id,
    versions: INITIAL_RESUME_VERSIONS,
    analysisByVersion: {
      [INITIAL_RESUME_VERSIONS[0].id]: {
        versionId: INITIAL_RESUME_VERSIONS[0].id,
        analyzedJdId: INITIAL_TARGET_JDS[0].id,
        analyzedJdTitle: INITIAL_TARGET_JDS[0].title,
        analyzedAt: '2026-11-19 21:15',
        suggestions: INITIAL_DIFF_SUGGESTIONS.map((s) => ({ ...s, status: 'pending' as const })),
      },
      [INITIAL_RESUME_VERSIONS[1].id]: {
        versionId: INITIAL_RESUME_VERSIONS[1].id,
        analyzedJdId: INITIAL_TARGET_JDS[0].id,
        analyzedJdTitle: INITIAL_TARGET_JDS[0].title,
        analyzedAt: '2026-11-20 10:28',
        suggestions: INITIAL_DIFF_SUGGESTIONS,
      },
    },
  },
];

export function createBlankResumeDocument(
  title = '未命名简历',
  targetRole = '',
): ResumeDocument {
  const modules = createDefaultModules();
  const basic = modules.modules.find((m) => m.moduleKey === 'basic_info');
  if (basic) {
    const nameEntry = createEntry('basic_info');
    nameEntry.title = '姓名';
    nameEntry.fields = { label: '姓名', value: '' };
    const intentEntry = createEntry('basic_info');
    intentEntry.title = '求职意向';
    intentEntry.fields = { label: '求职意向', value: targetRole };
    basic.entries = [nameEntry, intentEntry];
  }
  const verId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const version: ResumeVersion = {
    id: verId,
    versionNo: 1,
    label: 'v1 初始创建',
    createdAt: '刚刚',
    changeSummary: '新建空白结构化简历',
    modules,
    contentMd: renderResumeContentMd(modules),
  };
  return {
    id: `res-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: title.trim() || '未命名简历',
    createdAt: '刚刚',
    updatedAt: '刚刚',
    activeVersionId: verId,
    versions: [version],
    analysisByVersion: {},
  };
}
