import { RadarJob } from '../types';

/**
 * 示例模式内置快照：仅在「示例模式」下展示，不发任何上游请求。
 * 内容为界面演示数据（非实时岗位），对外展示时必须保留「示例快照」标注。
 */
export interface RadarSeedJob extends RadarJob {
  channelId: string;
  jdContentMd?: string;
  jdNote?: string;
  positionList?: string[];
  examInsight?: { total: number; categories: string[]; papers: string[] };
}

const REF_URL = (id: string) =>
  `https://xiaozhaobao.com.cn/job/${id}?ref=api&utm_source=api&utm_medium=ai_agent`;

function day(offset: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
}

const AGENT_JD = `岗位职责
- 负责大模型应用层能力建设，覆盖 RAG 检索增强、Agent 工具调用与多轮对话编排；
- 参与 Prompt 工程与评测体系搭建，持续优化回答准确率与响应时延；
- 与产品、算法团队协作，把业务需求拆解为可评测的模型能力项。

任职要求
- 计算机相关专业本科及以上，每周可到岗 4 天以上，连续实习 3 个月以上；
- 熟练掌握 Python，了解 TypeScript / Node.js，能独立完成服务端接口开发；
- 熟悉 Redis、PostgreSQL，有向量检索（Milvus / pgvector）经验者优先；
- 了解 LangGraph / LangChain / MCP 等 Agent 框架，有完整项目落地经验者优先。`;

const BACKEND_JD = `岗位职责
- 参与交易核心链路服务端开发，保障高并发场景下的稳定性与一致性；
- 负责接口性能优化、缓存设计与数据库分库分表方案落地；
- 参与线上问题排查与容量评估，沉淀可复用的中间件能力。

任职要求
- 熟悉 Java 或 Go，掌握 Spring / RPC 框架与常用设计模式；
- 熟悉 MySQL、Redis、Kafka，理解事务、索引与消息幂等；
- 了解 Docker、Kubernetes 与 Linux 常用排查手段；
- 有分布式系统或高并发项目经验者优先。`;

const ALGO_JD = `岗位职责
- 负责推荐 / 搜索排序模型的迭代，包括特征工程、模型训练与线上效果分析；
- 跟进大模型在召回与重排环节的应用，探索多模态特征融合；
- 与工程团队协作完成模型服务化与推理加速。

任职要求
- 熟悉 PyTorch / TensorFlow，扎实的机器学习与深度学习基础；
- 熟悉 Python，具备良好的数据处理能力（Spark / Flink 加分）；
- 有推荐、搜索、广告相关实习经历或竞赛获奖者优先；
- 每周到岗 4 天以上，实习期不少于 3 个月。`;

const CHIP_JD = `岗位职责
- 参与 SoC 模块的 RTL 设计与验证，完成时序收敛与功耗评估；
- 配合后端团队完成 DFT 与流片前检查；
- 参与 FPGA 原型验证平台搭建与用例调试。

任职要求
- 微电子、集成电路、电子工程等相关专业；
- 熟悉 Verilog / SystemVerilog 与常用 EDA 工具；
- 了解 IC 设计流程，有 FPGA 开发经验者优先。`;

function makeJob(
  input: Omit<RadarSeedJob, 'sourceUrl' | 'publishDate' | 'parentCompany'> & {
    publishDaysAgo: number;
    parentCompany?: string;
  },
): RadarSeedJob {
  const { publishDaysAgo, parentCompany, ...rest } = input;
  return {
    ...rest,
    parentCompany: parentCompany ?? input.company,
    publishDate: day(-publishDaysAgo),
    sourceUrl: REF_URL(input.id),
  };
}

export const RADAR_SEED_JOBS: RadarSeedJob[] = [
  makeJob({
    id: '90010001',
    channelId: 'ai',
    company: '淘天集团',
    companyType: '民企',
    industry: '互联网',
    title: '大模型应用开发实习生',
    batch: '实习',
    city: '杭州',
    education: '本科起',
    gradYear: '2027',
    salary: '300-400/天',
    exam: '有笔试',
    deadline: '招满即止',
    daysLeft: 21,
    jdAvailable: true,
    techTags: ['大模型', 'RAG', 'Agent', 'Python', 'Prompt', 'LangGraph'],
    summary: '基于大模型做电商场景的 Agent 与 RAG 应用，参与评测体系搭建。',
    publishDaysAgo: 1,
    jdContentMd: AGENT_JD,
    positionList: ['大模型应用开发', 'AI 应用工程师'],
    examInsight: { total: 6, categories: ['行测', '编程题', 'AI 基础'], papers: ['淘天 2026 秋招后端卷', '淘天 AI 应用卷'] },
  }),
  makeJob({
    id: '90010002',
    channelId: 'ai',
    company: '月之暗面',
    companyType: '民企',
    industry: '人工智能',
    title: 'LLM 推理优化实习生',
    batch: '实习',
    city: '北京',
    education: '硕士起',
    gradYear: '2027',
    salary: '400-600/天',
    exam: '无笔试',
    deadline: day(24),
    daysLeft: 24,
    jdAvailable: false,
    techTags: ['LLM', 'vLLM', 'PyTorch', 'C++', 'Kubernetes'],
    summary: '参与推理引擎性能优化、KV Cache 与量化方案落地。',
    publishDaysAgo: 2,
    jdNote: '该岗位仅在官网收集简历，未开放公开 JD 正文，请前往原帖查看并投递。',
  }),
  makeJob({
    id: '90010003',
    channelId: 'ai',
    company: '腾讯',
    companyType: '民企',
    industry: '互联网',
    title: '多模态大模型算法实习生',
    batch: '秋招',
    city: '深圳',
    education: '硕士起',
    gradYear: '2026',
    salary: '面议',
    exam: '有笔试',
    deadline: day(5),
    daysLeft: 5,
    jdAvailable: true,
    techTags: ['多模态', 'PyTorch', '大模型', 'Python', 'CV'],
    summary: '多模态理解与生成方向，参与视觉-语言对齐与数据清洗管线。',
    publishDaysAgo: 3,
    jdContentMd: `岗位职责
- 参与多模态大模型的预训练数据构建与质量评估；
- 复现并改进视觉-语言对齐方案，跟进前沿论文；
- 参与评测集设计与线上效果归因分析。

任职要求
- 熟悉 PyTorch，有 CV / NLP 大模型训练经验；
- 熟悉 Python 数据处理生态，了解分布式训练者优先；
- 有顶会论文或开源项目贡献者优先。`,
    positionList: ['多模态算法', '视觉算法'],
    examInsight: { total: 3, categories: ['算法题', '机器学习基础'], papers: ['腾讯 2026 技术研究卷'] },
  }),
  makeJob({
    id: '90010004',
    channelId: 'ai',
    company: '商汤科技',
    companyType: '民企',
    industry: '人工智能',
    title: 'Agent 平台后端实习生',
    batch: '实习',
    city: '上海',
    education: '本科起',
    gradYear: '2027',
    salary: '250-350/天',
    exam: '未明确',
    deadline: day(33),
    daysLeft: 33,
    jdAvailable: true,
    techTags: ['Agent', 'Python', 'MCP', 'Node.js', 'PostgreSQL'],
    summary: '参与 Agent 编排平台的服务端开发，负责工具注册与调用链治理。',
    publishDaysAgo: 4,
    jdContentMd: AGENT_JD,
    positionList: ['Agent 平台开发'],
  }),

  makeJob({
    id: '90020001',
    channelId: 'algo',
    company: '美团',
    companyType: '民企',
    industry: '互联网',
    title: '推荐算法实习生',
    batch: '实习',
    city: '北京',
    education: '硕士起',
    gradYear: '2027',
    salary: '350-500/天',
    exam: '有笔试',
    deadline: day(12),
    daysLeft: 12,
    jdAvailable: true,
    techTags: ['PyTorch', 'Python', 'Spark', '大模型', 'NLP'],
    summary: '推荐系统召回与排序模型迭代，跟进生成式推荐方向。',
    publishDaysAgo: 3,
    jdContentMd: ALGO_JD,
    positionList: ['推荐算法', '机器学习'],
    examInsight: { total: 4, categories: ['机器学习', '编程题'], papers: ['美团 2026 算法卷 A'] },
  }),
  makeJob({
    id: '90020002',
    channelId: 'algo',
    company: '字节跳动',
    companyType: '民企',
    industry: '互联网',
    title: '搜索排序算法工程师（校招）',
    batch: '秋招',
    city: '上海',
    education: '本科起',
    gradYear: '2026',
    salary: '25-40k',
    exam: '有笔试',
    deadline: day(2),
    daysLeft: 2,
    jdAvailable: false,
    techTags: ['NLP', 'PyTorch', 'Python', 'Embedding'],
    summary: '搜索排序与相关性优化，参与大模型在搜索链路的落地。',
    publishDaysAgo: 1,
    jdNote: '岗位已进入面试阶段，JD 正文暂未公开，请前往原帖查看投递要求。',
  }),

  makeJob({
    id: '90030001',
    channelId: 'backend',
    company: '阿里巴巴',
    parentCompany: '阿里云',
    companyType: '民企',
    industry: '互联网',
    title: 'Java 后端开发实习生',
    batch: '实习',
    city: '杭州',
    education: '本科起',
    gradYear: '2027',
    salary: '300-450/天',
    exam: '有笔试',
    deadline: day(18),
    daysLeft: 18,
    jdAvailable: true,
    techTags: ['Java', 'Spring', 'MySQL', 'Redis', 'Kafka', '微服务'],
    summary: '交易链路后端开发，参与高并发接口与中间件能力建设。',
    publishDaysAgo: 2,
    jdContentMd: BACKEND_JD,
    positionList: ['Java 开发', '中间件研发'],
    examInsight: { total: 8, categories: ['Java 基础', '并发', '数据库', '编程题'], papers: ['阿里云 2026 后端卷', '阿里 2026 实习卷'] },
  }),
  makeJob({
    id: '90030002',
    channelId: 'backend',
    company: '小红书',
    companyType: '民企',
    industry: '互联网',
    title: 'Go 服务端开发实习生',
    batch: '实习',
    city: '上海',
    education: '本科起',
    gradYear: '2027',
    salary: '300-400/天',
    exam: '有笔试',
    deadline: day(9),
    daysLeft: 9,
    jdAvailable: true,
    techTags: ['Go', 'Golang', 'Redis', 'Kafka', 'Docker', '微服务'],
    summary: '社区内容链路服务端开发，参与服务治理与链路追踪建设。',
    publishDaysAgo: 5,
    jdContentMd: BACKEND_JD,
    positionList: ['服务端开发'],
  }),
  makeJob({
    id: '90030003',
    channelId: 'backend',
    company: '华为',
    companyType: '民企',
    industry: '通信',
    title: '云计算后端研发（校招）',
    batch: '秋招',
    city: '西安',
    education: '本科起',
    gradYear: '2026',
    salary: '18-30k',
    exam: '有笔试',
    deadline: day(40),
    daysLeft: 40,
    jdAvailable: false,
    techTags: ['Java', 'C++', 'Linux', 'Kubernetes', 'PostgreSQL'],
    summary: '云平台控制面研发，参与多租户资源调度与可观测性建设。',
    publishDaysAgo: 6,
  }),

  makeJob({
    id: '90040001',
    channelId: 'frontend',
    company: '美团',
    companyType: '民企',
    industry: '互联网',
    title: '前端开发实习生',
    batch: '实习',
    city: '成都',
    education: '本科起',
    gradYear: '2027',
    salary: '250-350/天',
    exam: '未明确',
    deadline: day(15),
    daysLeft: 15,
    jdAvailable: true,
    techTags: ['TypeScript', 'React', 'Vite', 'Node.js', '小程序'],
    summary: '到店业务前端研发，参与跨端组件库与性能优化。',
    publishDaysAgo: 4,
    jdContentMd: `岗位职责
- 负责到店业务 Web 与小程序的页面开发与体验优化；
- 参与团队组件库建设，沉淀可复用交互模式；
- 配合服务端完成接口联调与灰度发布。

任职要求
- 熟悉 TypeScript / React，理解浏览器渲染与性能优化手段；
- 了解 Node.js 与工程化工具（Vite / pnpm）；
- 有小程序或跨端框架经验者优先。`,
    positionList: ['前端开发', 'Web 前端'],
  }),
  makeJob({
    id: '90040002',
    channelId: 'frontend',
    company: '快手',
    companyType: '民企',
    industry: '互联网',
    title: '客户端开发工程师（校招）',
    batch: '春招',
    city: '北京',
    education: '本科起',
    gradYear: '2026',
    salary: '22-35k',
    exam: '有笔试',
    deadline: day(28),
    daysLeft: 28,
    jdAvailable: false,
    techTags: ['Android', 'iOS', 'Flutter', 'Kotlin'],
    summary: '短视频客户端业务开发，参与播放体验与包体积优化。',
    publishDaysAgo: 7,
  }),

  makeJob({
    id: '90050001',
    channelId: 'data',
    company: '京东',
    companyType: '民企',
    industry: '互联网',
    title: '大数据开发实习生',
    batch: '实习',
    city: '北京',
    education: '本科起',
    gradYear: '2027',
    salary: '280-380/天',
    exam: '有笔试',
    deadline: day(11),
    daysLeft: 11,
    jdAvailable: true,
    techTags: ['Spark', 'Flink', 'Java', 'Hadoop', 'SQL'],
    summary: '实时数仓建设，参与 Flink 作业开发与数据质量治理。',
    publishDaysAgo: 2,
    jdContentMd: `岗位职责
- 参与实时数仓分层建模与 Flink / Spark 作业开发；
- 负责数据质量校验、血缘梳理与任务稳定性治理；
- 支持业务方的指标口径梳理与看板搭建。

任职要求
- 熟悉 SQL 与至少一种大数据计算引擎；
- 了解 Java / Scala，理解分布式计算基本原理；
- 有数仓建模或实时链路经验者优先。`,
    positionList: ['大数据开发', '数据工程师'],
    examInsight: { total: 2, categories: ['SQL', '大数据基础'], papers: ['京东 2026 数据开发卷'] },
  }),
  makeJob({
    id: '90050002',
    channelId: 'data',
    company: '滴滴',
    companyType: '民企',
    industry: '互联网',
    title: '数据分析实习生',
    batch: '实习',
    city: '杭州',
    education: '本科起',
    gradYear: '2027',
    salary: '220-300/天',
    exam: '未明确',
    deadline: day(20),
    daysLeft: 20,
    jdAvailable: false,
    techTags: ['SQL', 'Python', 'Spark'],
    summary: '出行业务数据洞察，参与指标体系建设与实验分析。',
    publishDaysAgo: 8,
  }),

  makeJob({
    id: '90060001',
    channelId: 'qa_ops',
    company: '网易',
    companyType: '民企',
    industry: '互联网',
    title: '测试开发实习生',
    batch: '实习',
    city: '广州',
    education: '本科起',
    gradYear: '2027',
    salary: '250-350/天',
    exam: '有笔试',
    deadline: day(14),
    daysLeft: 14,
    jdAvailable: true,
    techTags: ['Python', 'Java', 'Docker', 'Linux'],
    summary: '质量平台开发与自动化测试体系建设。',
    publishDaysAgo: 3,
    jdContentMd: `岗位职责
- 负责业务线自动化测试框架与工具开发；
- 参与质量平台建设，完善用例管理与报告体系；
- 参与性能压测与线上问题复现。

任职要求
- 熟悉 Python 或 Java，具备脚本开发能力；
- 了解 Linux、Docker 与常用 CI 流程；
- 有自动化测试或测试平台开发经验者优先。`,
    positionList: ['测试开发', 'QA 工程师'],
  }),
  makeJob({
    id: '90060002',
    channelId: 'qa_ops',
    company: '美团',
    companyType: '民企',
    industry: '互联网',
    title: 'SRE 运维开发实习生',
    batch: '实习',
    city: '北京',
    education: '本科起',
    gradYear: '2027',
    salary: '280-400/天',
    exam: '未明确',
    deadline: day(26),
    daysLeft: 26,
    jdAvailable: false,
    techTags: ['Linux', 'Kubernetes', 'Docker', 'Go', 'Python'],
    summary: '稳定性建设与运维平台开发，参与容量评估与故障演练。',
    publishDaysAgo: 9,
  }),

  makeJob({
    id: '90100001',
    channelId: 'finance',
    company: '招商银行',
    parentCompany: '招商银行总行',
    companyType: '国企',
    industry: '金融',
    title: '金融科技管培生（信息技术方向）',
    batch: '秋招',
    city: '深圳',
    education: '本科起',
    gradYear: '2026',
    salary: '15-25k',
    exam: '有笔试',
    deadline: day(30),
    daysLeft: 30,
    jdAvailable: true,
    techTags: ['Java', 'MySQL', 'Spring', '微服务'],
    summary: '银行核心系统研发与数字化转型项目。',
    publishDaysAgo: 5,
    jdContentMd: BACKEND_JD,
    positionList: ['软件开发', '金融科技'],
    examInsight: { total: 5, categories: ['行测', '金融常识', '编程题'], papers: ['招行 2026 金融科技卷'] },
  }),
  makeJob({
    id: '90110001',
    channelId: 'soe',
    company: '中国移动',
    companyType: '国企',
    industry: '通信',
    title: '云网研发工程师（校招）',
    batch: '秋招',
    city: '南京',
    education: '本科起',
    gradYear: '2026',
    salary: '12-20k',
    exam: '有笔试',
    deadline: day(35),
    daysLeft: 35,
    jdAvailable: false,
    techTags: ['Java', 'Linux', 'Kubernetes', 'Python'],
    summary: '云网融合平台研发，参与网络自动化与运维体系建设。',
    publishDaysAgo: 6,
  }),
  makeJob({
    id: '90120001',
    channelId: 'chip',
    company: '海思半导体',
    companyType: '民企',
    industry: '半导体',
    title: '数字 IC 验证实习生',
    batch: '实习',
    city: '上海',
    education: '硕士起',
    gradYear: '2027',
    salary: '350-500/天',
    exam: '有笔试',
    deadline: day(16),
    daysLeft: 16,
    jdAvailable: true,
    techTags: ['Verilog', 'FPGA', 'IC', 'SystemVerilog'],
    summary: 'SoC 模块验证与原型平台搭建。',
    publishDaysAgo: 4,
    jdContentMd: CHIP_JD,
    positionList: ['数字 IC 验证', 'FPGA 开发'],
  }),
  makeJob({
    id: '90130001',
    channelId: 'product',
    company: '字节跳动',
    companyType: '民企',
    industry: '互联网',
    title: 'AI 产品经理实习生',
    batch: '实习',
    city: '北京',
    education: '本科起',
    gradYear: '2027',
    salary: '250-350/天',
    exam: '未明确',
    deadline: day(22),
    daysLeft: 22,
    jdAvailable: false,
    techTags: ['Prompt', '大模型', 'RAG'],
    summary: 'AI 应用产品需求分析与效果评测，参与 Prompt 迭代。',
    publishDaysAgo: 7,
  }),
  makeJob({
    id: '90140001',
    channelId: 'foreign',
    company: '英伟达',
    companyType: '外企',
    industry: '人工智能',
    title: 'Deep Learning Engineer Intern',
    batch: '实习',
    city: '上海',
    education: '硕士起',
    gradYear: '2027',
    salary: '面议',
    exam: '有笔试',
    deadline: day(27),
    daysLeft: 27,
    jdAvailable: true,
    techTags: ['PyTorch', 'C++', 'Python', 'Kubernetes'],
    summary: '推理框架与算子优化，参与 GPU 加速方案落地。',
    publishDaysAgo: 3,
    jdContentMd: ALGO_JD,
    positionList: ['深度学习工程', '推理优化'],
    examInsight: { total: 2, categories: ['编程题', '系统设计'], papers: ['NVIDIA 2026 Intern OA'] },
  }),
];
