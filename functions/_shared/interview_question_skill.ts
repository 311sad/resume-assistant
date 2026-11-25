/**
 * 模拟面试出题与追问 Skill（从 test/2.txt 与 test/1.txt 等 9 场大厂真实面经提炼，运行时无关）：
 * - 双层叠加架构：
 *   1) 默认策略基座：「深水探针 · 通用深挖基座」（COMMON_SKILL_NAME），当用户在模拟面试中勾选了
 *      「从面经集提炼的 Skill」时，动态以用户面经 Skill（styleTone / followupRules / hotTopics / questionExamples）
 *      替换/覆盖通用策略基座；未勾选时自动回退为「深水探针」默认基座。
 *   2) 岗位专属引擎：始终按当前目标岗位（jobRole）强制叠加对应岗位 Skill（ai_agent / backend / ai_fullstack），
 *      不随通用面经 Skill 切换而丢失岗位硬核深度。
 * - 每个内置 Skill 均附带 Few-Shot 真实出题/追问实例（examples），引导模型产出贴近大厂真题水准的题干与二阶追问。
 */

export type InterviewRoleSkillKey = 'ai_agent' | 'backend' | 'ai_fullstack';

export const DEFAULT_COMMON_SKILL_NAME = '深水探针 · 通用深挖基座';

export interface InterviewQuestionExample {
  /** 适用题型或轮次说明 */
  scene: string;
  /** 示范主问或追问题干 */
  question: string;
  /** 二阶追问示范（可选） */
  followup?: string;
}

export interface CommonInterviewSkill {
  name: string;
  title: string;
  /** 主问设计范式（round === 0 时注入） */
  mainQuestionPatterns: string[];
  /** 追问递进法则（round > 0 时注入） */
  followupLadders: string[];
  /** 出题反模式红线（全程约束） */
  questionRedlines: string[];
  /** 通用主问与追问 Few-Shot 实例 */
  examples: InterviewQuestionExample[];
}

export interface RoleInterviewSkill {
  key: InterviewRoleSkillKey;
  title: string;
  /** 核心考察侧重维度 */
  coreFocus: string[];
  /** 项目/场景题主问切入模板（结合简历与知识切片） */
  projectQuestionAngles: string[];
  /** 原理/八股题场景化包装策略 */
  baguScenarioAngles: string[];
  /** 针对候选人常见表面回答的二阶追问击穿点（形如「若候选人只答 X → 必追问 Y」） */
  followupKillShots: string[];
  /** 岗位专属 Few-Shot 示范实例（主问 + 追问） */
  examples: InterviewQuestionExample[];
}

/** 用户在面经集提炼出的动态 Skill 覆盖结构（用于替换默认「深水探针」基座） */
export interface CustomDistilledSkillOverride {
  name: string;
  company?: string;
  styleTone?: string;
  followupRules?: string[];
  hotTopics?: string[];
  questionExamples?: string[];
}

export const INTERVIEW_QUESTION_SKILL: {
  common: CommonInterviewSkill;
  roles: Record<InterviewRoleSkillKey, RoleInterviewSkill>;
} = {
  common: {
    name: DEFAULT_COMMON_SKILL_NAME,
    title: DEFAULT_COMMON_SKILL_NAME,
    mainQuestionPatterns: [
      '场景具象化取代干瘪背诵：哪怕考察基础原理，也优先包裹进具体业务或故障场景（如「接口耗时从 200ms 飙到 5s 且 CPU 满载怎么排查」「每秒 1 万任务提交如何不依赖现成框架设计取消接口」），拒绝直接丢出「什么是 X」式的名词解释',
      '真实贡献与边界锁定：针对简历项目或实习，首问要求候选人选定一个核心模块/Action，串清「业务入口 → 核心状态流转 → 存储落库」完整闭环，并界定哪些是本人手写、哪些借助了开源或 AI 生成',
      '架构重构与验证闭环：凡简历提及重构、迁移或规则升级，优先提问「新旧链路差异是什么？上线前如何通过空跑、灰度与 Diff 对比验证正确性？Diff 统计受前置逻辑干扰或漏字段怎么处理？」',
    ],
    followupLadders: [
      '击穿五字口诀（表面套话 → 时序与并发竞态）：候选人给出「超时就重试」「先写库再删缓存」「加版本号去重」「处理完再 ACK」等标准口诀时，必须追问状态中间态——例如「业务已写库但尚未 ACK 就崩溃重投怎么防重？」「取消请求与执行进程同时抢同一任务，状态机怎么原子流转？」',
      '语义升级施压（二态覆盖 → 多态关联与乱序回放）：当候选人用简单状态覆盖回答业务设计（如点赞/取消只存最终状态）时，追加约束「若允许同一用户多次正向操作且每次撤销需精确关联原正向操作，在事件重复且乱序到达时，流水表与补偿回放怎么设计？」',
      '量级与故障注入（单机可行 → 高并发/下游雪崩）：在候选人给出基础方案后，注入量级跳变（QPS 从 1 千到 10 万/100 万）或下游退化（工作日历接口超时、ClickHouse 读写同时变慢、回调失败），追问如何靠证据链排查而非盲猜数据库慢',
    ],
    questionRedlines: [
      '严禁一次抛出 3 个以上互不关联的平行大问题，单次提问聚焦 1 个核心场景或 1 处逻辑漏洞',
      '追问必须紧咬候选人上一轮回答中「最含糊的假设、遗漏的并发窗口或未交代的校验口径」，严禁无视候选人回答生硬切换话题',
      '严禁替候选人补全简历未出现的业务数据，或在实战模式题干中剧透底层公式、标准答案结论与采分点',
    ],
    examples: [
      {
        scene: '线上故障排查主问',
        question:
          '线上核心接口平均耗时突然从 200ms 飙升到 5s，同时机器 CPU 打满，你会按什么证据链一步步定位根因？不要直接猜数据库慢。',
        followup:
          '如果火焰图显示大量 CPU 耗在 JSON 序列化与正则回溯而非 DB 等待，但最近发布清单里没改这段代码，下一步查什么？',
      },
      {
        scene: '重构验证闭环主问',
        question:
          '你简历里提到重构了核心规则/检索链路，上线前你是怎么通过空跑、灰度和 Diff 对比证明新链路等价的？为什么有些字段迁移遗漏在空跑期没发现，上线后才暴露？',
        followup:
          '如果前置过滤逻辑的变更本身干扰了 Diff 统计口径，导致看起来差异率虚高，你会怎么隔离验证？',
      },
      {
        scene: '并发语义升级追问',
        question:
          '博客支持点赞、取消、再点赞，现在改为异步事件流且可能重复、乱序到达，你的数据表和消费流程怎么设计？',
        followup:
          '刚才你按「点赞/未点赞」二态用版本号覆盖；如果业务改成允许同一用户多次点赞，每次撤销必须精确对应某一次历史点赞，只靠版本号还能解决吗？',
      },
    ],
  },
  roles: {
    ai_agent: {
      key: 'ai_agent',
      title: 'AI Agent 与大模型应用开发出题 Skill',
      coreFocus: [
        'RAG 检索链路深挖：Query 重写与多领域泛化问题子问题拆分、意图识别与槽位抽取联动、混合检索（BM25+向量/RRF）与答案准确性保障',
        'Agent 编排与工具调用（Tool/MCP/Action）可靠性：LangGraph 图状态机 vs ReAct 循环取舍、工具 Schema 校验与真实执行结果确认、多工具连续调用延迟优化、死循环熔断（连查 3 次无匹配空档如何优雅终止在有用答案）',
        '幂等容错与安全权限边界：LLM/工具调用超时后的副作用确认（如工单已创建但响应超时，重试前如何凭操作标识查询防重）、Action/MCP 接入时的防 Prompt Injection 与跨团队敏感数据越权拦截',
        '上下文、长期记忆与评测可观测：对话历史 vs 结构化任务状态分工、摘要压缩易丢失的信息类型、用户行为沉淀长期记忆、离线评测（如 RAGAS）高分但线上不好用的 Gap 归因、工具调用失败可观测体系',
      ],
      projectQuestionAngles: [
        '从简历挑一个核心 Agent / Action / RAG 模块，要求讲清从用户输入、意图路由、工具/知识召回到结构化输出的完整调用链，以及某个具体场景下（如用户首句极其泛化或跨领域）如何拆解子问题并保准',
        '深挖领域对象/本体化 Action 与通用 MCP 工具的架构异同：如何声明输入输出与底层 HTTP/RPC 映射？外部团队接入时如何做细粒度权限隔离与防越权？',
        '围绕工具选错与幻觉排障出题：当两个相近工具（如 search_events 与 find_free_time）经常被模型混淆选错，或者部分下游工具超时只拿到半截数据时，如何在 Prompt、Schema 与代码护栏层修复并量化验证改动生效？',
      ],
      baguScenarioAngles: [
        '将 Agent 循环原理转化为具体冲突场景：既然已经生成了完整 Plan，为什么 ReAct 还要在两步之间等待 Observation？当用户硬性约束（如必须满 1 小时）与工具返回（最长仅 45 分钟）冲突且重试 3 次结果一致时，如何设计终止与协商策略？',
        '将超时与重试转化为有状态副作用场景：Agent 调用外部写工具（如创建工单/日程）发生超时，不能只答「超时重试」，追问如何 budgeting 整体任务剩余耗时与单次调用超时，以及重试前如何确认上次调用是否已产生副作用',
        '将上下文管理转化为信息有损压缩场景：Codex / Claude Code 式上下文压缩为什么不能无限保留完整对话？把旧消息压成摘要最容易丢失哪类关键状态，如何用结构化任务状态表兜底？',
      ],
      followupKillShots: [
        '若候选人只答「给工具调用加重试 / 超时控制」→ 必追问：超时只能说明没收到响应，若下游写操作（如建工单、扣额度）已执行成功，直接重试会造成重复创建，如何设计幂等查询与状态恢复？',
        '若候选人只答「做了意图识别 + 槽位抽取 + 工具调用」→ 必追问：意图和槽位都预测对了，工具还会选错吗？模型返回一个符合 Schema 的 JSON 对象和真正成功完成一次工具调用有什么本质区别？',
        '若候选人只答「用离线测试集评了准确率很高」→ 必追问：离线评测和在线真实流量有什么分布差异？为什么离线分数高上线后用户还是觉得不好用，线上失败样本怎么回流？',
      ],
      examples: [
        {
          scene: 'Agent 写工具超时与副作用确认',
          question:
            '你的 Agent 调用外部工具创建工单时发生超时，如果直接重试可能多建一张工单。你会怎么分配整个任务与单次调用的超时预算，以及在重试前怎么确认上一次到底有没有执行成功？',
          followup:
            '如果外部工单系统本身没有提供按 client_request_id 反查的接口，你在 Agent 编排层和工具封装层还能怎么兜底？',
        },
        {
          scene: '工具路由混淆与死循环熔断',
          question:
            '如果项目里两个相近工具（比如 search_events 和 find_free_time）经常被模型互相选错，你会从哪几层排查和修改？又怎么量化验证你的改动真的起效了？',
          followup:
            '再加一个边界条件：用户坚持约周四下午满 1 小时，但工具查到的最长空档只有 45 分钟，Agent 连查 3 次结果都一样，怎么让它停在一个有用的协商答复上而不是死循环？',
        },
        {
          scene: 'RAG 泛化提问与上下文压缩',
          question:
            '当用户首句提问极其泛化且横跨多个领域知识时，你的 RAG 链路具体怎么结合意图识别、问题重写与子问题拆分来保证召回准确率？请举一个具体输入输出例子。',
          followup:
            '多轮对话变长后把旧消息压成一段摘要，你觉得最容易丢掉哪类信息？哪些状态必须抽离到结构化任务状态里而不是放进对话摘要？',
        },
      ],
    },
    backend: {
      key: 'backend',
      title: 'Java 与通用后端开发出题 Skill',
      coreFocus: [
        '高并发并发编程与 JVM/Go 运行时：synchronized（锁实例 this vs 锁 Class 对象、字节码 monitorenter/ACC_SYNCHRONIZED 与锁升级）vs Lock vs volatile（可见性与复合操作原子性边界）、线程池核心参数与提交流程、ThreadLocal 线程池内存泄漏与上下文传递、Go 有界 Channel 满载背压与 sync.Pool 复用',
        'MySQL 存储与事务索引深挖：业务表设计权衡（字段/索引/分表）、B+ 树 vs B 树/红黑树、联合索引最左前缀底层原因与字段顺序决定依据、回表与覆盖索引、索引失效场景、ACID 与 MVCC（RC vs RR 下 ReadView 生成时机与可见性判断）、Spring 循环依赖三级缓存与构造器注入盲区',
        'Redis 与分布式一致性：RDB vs AOF 持久化权衡、缓存雪崩/穿透/击穿工程解法、数据库与缓存一致性（先写库再删缓存下「旧请求晚一步回填旧值」的并发时序图与删缓存失败补偿）、分布式事务 vs 分布式锁（Redis SETNX/Redisson vs MySQL 实现分布式锁的边界）',
        'MQ 可靠消息、分布式调度与线上排障：MQ 顺序（单订单有序 vs 全局有序）/丢失（生产确认+消费确认）/重复消费（写库成功但未 ACK 崩溃重投的唯一约束幂等）、高 QPS 延迟任务调度与取消竞态、短链系统（10万~100万 QPS 映射与哈希冲突）、线上 CPU 飙升与 P99 延迟告警全链路排查（含高基数标签如 user_id 对监控链路的影响、滑动窗口限流）',
      ],
      projectQuestionAngles: [
        '针对简历中的业务系统（如订单、WMS/WCS、支付、OSS 分片、监控采集），要求画出核心请求下发与异步回调/消费闭环，并直接发问：「如果下游回调失败或写入存储（如 ClickHouse/MySQL）失败，你的重试、死信与补偿状态机怎么设计？」',
        '针对高并发设计题，给出明确吞吐约束且限制直接套现成框架（如「每秒 1 万个延迟任务提交与取消，不用成熟框架怎么设计存储与轮询」「100 万 QPS 短链跳转映射与哈希冲突怎么扛」「多级评论或博客乱序重复点赞流水怎么设计」）',
        '针对线上排障与重构验证，构造复合症状：「接口平均耗时从 200ms 变 5s 且 CPU 飙升」「ClickHouse 写入和查询同时变慢」「压测时 PPS 在采集端、消费端还是计算后统计」，考察候选人是否先看影响面、流量与近期变更，再沿 Trace 与剖析证据定位',
      ],
      baguScenarioAngles: [
        '把并发锁八股放进错误代码场景：如果把库存扣减写成普通实例同步方法，但在多实例或集群部署下运行，为什么锁不住？volatile 能否替代 synchronized 保护计数器自增？',
        '把缓存与 MQ 八股放进崩溃时序窗口：要求口述两个并发请求下「先写库再删缓存」出现脏数据的完整交错时序；或者「业务已落库、MQ 还没确认就进程崩溃」重投后如何靠业务唯一键与状态机保证精确一次生效',
        '把分布式调度放进状态抢占竞态：多个实例同时轮询拉到同一批到期任务时，为什么「先查状态再改状态」一定会撞车？取消接口与执行线程同时抢任务时，「收到取消请求」与「任务已停下」怎么界定取消成功？',
      ],
      followupKillShots: [
        '若候选人只背诵「先更新数据库再删除缓存 / 延迟双删」→ 必追问：请画出并发读写下旧请求把旧值重新填回缓存的先后时序；如果第二步删缓存失败了，怎么补偿才能把不一致控制在约定范围内？',
        '若候选人只答「给消息加版本号处理乱序和重复」→ 必追问：版本号由谁生成、如何保证严格递增？如果业务支持多次点赞与撤销，只靠单调版本号怎么知道当前取消操作对应哪一次历史正向点赞？缺失中间序号的事件一直不到怎么处理？',
        '若候选人只答「定时轮询数据库拉取到期任务」→ 必追问：QPS 较高时每次拉多少条、轮询间隔怎么根据每秒实际到期量与消费能力动态调整？执行完结果还没写回就挂了，重试时业务层怎么防重？',
      ],
      examples: [
        {
          scene: '高 QPS 延迟任务与取消竞态设计',
          question:
            '每秒约 1 万个延迟任务提交，要求不直接套用现成延迟队列框架，你会怎么设计任务提交与取消接口的存储结构和调度方式？',
          followup:
            '如果任务刚好到点被执行节点拉走，同时取消请求到达，怎么避免「先查再改」撞车？取消接口返回成功到底是指「收到取消指令」还是「任务已经停下」？',
        },
        {
          scene: 'MQ 崩溃窗口与缓存并发时序',
          question:
            '消息队列里顺序、丢消息、重复消费这三个问题不能混着答。重点说说重复消费：如果业务已经写进数据库，还没来得及 ACK 进程就崩了，消息重投回来怎么防止重复扣款或重复建单？',
          followup:
            '顺着数据一致性再追一步：数据库和 Redis 缓存采用「先写库再删缓存」，如果一个慢读请求晚一步把旧值写回缓存，或者删缓存本身失败了，怎么把不一致窗口控制在约定范围内？',
        },
        {
          scene: '高并发存储与监控链路排障',
          question:
            '设计一个支撑 10 万到 100 万 QPS 的短链跳转系统，你会怎么设计长短链映射、存储分层和哈希冲突处理？',
          followup:
            '线上这套高吞吐服务如果某业务方给 Prometheus/监控指标强行加了 user_id 标签，预期会对整个采集、存储和查询链路造成什么灾难性影响？',
        },
      ],
    },
    ai_fullstack: {
      key: 'ai_fullstack',
      title: 'AI 全栈与 AI 原生工程效能出题 Skill',
      coreFocus: [
        '端到端业务闭环与全栈架构：前后端一体化功能交付（如 AI 调用链流式透传、阿里云 OSS 大文件分片上传、微信支付状态回调闭环、点赞与多级评论树）、Java/Node/Python 后端基础（集合、字符串、异常、并发锁、MySQL 索引、Redis 三剑客、MQ 防重）与前端交互状态协同',
        'AI Coding 真实研发流与人机分工边界：候选人在项目中哪些代码是手敲的、哪些是 Web Coding / AI 工具生成的？参考开源项目时自己做了哪些实质架构改动与设计取舍？人在 AI 辅助研发中承担什么不可替代的角色？',
        '提示词工程与极少轮次高准确率交付：给定一个完整前后端功能需求，如何编写结构化 Prompt 与工程规范约束，使得与 AI 交互限定在 2~3 轮内就能达到 99% 以上代码/文档交付准确率？',
        '长上下文治理与模型横向评测：日常研发与应用中如何处理长上下文（上下文裁剪、分层摘要、规则文件锚定）？实际使用并横向对比过哪些大模型或 AI 编程工具，各自在复杂工程任务上的能力边界在哪？',
      ],
      projectQuestionAngles: [
        '直接切入项目真实性与构建方式：「你简历里的这几个项目是用 AI 编程工具生成的还是手敲的？如果是基于开源项目或 AI 辅助，请具体指出哪块核心架构改动、异常兜底或设计取舍是你自己独立完成的？」',
        '选取简历中一个横跨前后端与第三方服务的模块（如 AI 流式调用链、OSS 分片上传、支付回调或复杂互动组件），要求从前端触发、接口幂等、异步回调到数据库/缓存落地完整串讲一遍',
        '考察 AI 原生工程化提效方法论：「选一个你实际做过的需求，讲清楚从写 Prompt、与 AI 交互迭代、本地验证到测试上线的真实流程；如果我限制你只能和 AI 交互两三轮就交付可用代码，你会在前置规范和上下文里补什么约束？」',
      ],
      baguScenarioAngles: [
        '将语言与存储八股同业务模块绑定考察：在考察 ArrayList/LinkedList、String/StringBuilder、synchronized/ThreadLocal、MySQL 联合索引与 Redis 缓存雪崩时，要求结合候选人做过的评论、点赞或文件上传场景说明选型理由',
        '将长上下文与 Prompt 设计转化为实操考题：当项目代码库或对话上下文远超单次有效窗口时，如何设计分层上下文或状态摘要？给一个前后端联调新功能，现场口述你的 Prompt 结构（契约先行、边界约束、验收标准）',
      ],
      followupKillShots: [
        '若候选人只答「平时用 Cursor / Claude / Copilot 写代码提效很多」→ 必追问：一般一个中等需求你要和 AI 交互多少轮才能合入？如果限定 2~3 轮就必须达到极高准确率，你靠什么工程规范、类型契约或文档约束来收敛幻觉？',
        '若候选人展示了一个功能很多的全栈/AI 项目但描述偏表面 → 必追问：如果现在线上服务部署在单机或小范围环境，其他同学怎么接入使用？如果并发量上来或者第三方回调（如支付/WCS/模型接口）失败，你现有的链路哪一步会最先崩？',
      ],
      examples: [
        {
          scene: 'AI Coding 极少轮次高准交付',
          question:
            '给你一个需要前后端联调的新功能（比如带状态流转的异步任务页），如果我限定你只能和 AI 编程工具交互 2 到 3 轮就必须达到 99% 以上代码可用率，你在发第一轮 Prompt 前会补齐哪些规范、契约和上下文约束？',
          followup:
            '当项目代码量变大、进入长上下文后，AI 开始遗忘早期接口定义或风格规范，你在日常工程里是怎么治理长上下文的？',
        },
        {
          scene: '全栈异步闭环与三方回调容错',
          question:
            '挑你项目里一个横跨前后端与外部服务的模块（比如 OSS 大文件分片上传、微信支付回调或 AI 流式调用链），完整讲一遍从前端发起、断点续传/回调验签到服务端幂等入库的闭环。',
          followup:
            '如果第三方回调因为网络抖动丢失或者延迟 5 分钟才重复推了 3 次，你的前端状态展示和后端数据库分别会怎么表现？',
        },
      ],
    },
  },
};

/** 根据岗位名称解析对应的面试出题 Skill 键（对齐 3 大核心岗位偏重） */
export function resolveInterviewSkillRole(jobRole?: string): InterviewRoleSkillKey {
  const text = (jobRole ?? '').trim();
  if (/(全栈|fullstack|full-stack|前端|react|vue|web|ai\s*coding|效能)/i.test(text)) {
    return 'ai_fullstack';
  }
  if (
    /(后端|java|golang|\bgo\b|服务端|分布式|微服务|c\+\+|高并发|云原生|架构)/i.test(text) &&
    !/(agent|智能体|大模型|llm|rag)/i.test(text)
  ) {
    return 'backend';
  }
  if (/(agent|智能体|大模型|llm|rag|prompt|ai\s*应用|模型应用|aigc|算法)/i.test(text)) {
    return 'ai_agent';
  }
  return 'ai_agent';
}

export interface RenderInterviewSkillOptions {
  jobRole?: string;
  /** 0 表示主问生成，> 0 表示第 N 轮追问判定 */
  round: number;
  questionType?: 'project' | 'bagu';
  /**
   * 可选：用户从面经集提炼并勾选的动态 Skill。
   * - 传入时：用用户提炼的面经 Skill 替换默认「深水探针 · 通用深挖基座」策略层；
   * - 不传或为空时：自动回退为默认「深水探针 · 通用深挖基座」。
   * 岗位专属 Skill 始终按 jobRole 叠加保留。
   */
  customSkills?: CustomDistilledSkillOverride[];
}

function formatExamples(examples: InterviewQuestionExample[], isFollowup: boolean, limit = 2): string {
  const picked = examples.slice(0, limit);
  if (!picked.length) return '';
  return picked
    .map((ex, i) =>
      isFollowup && ex.followup
        ? `示例${i + 1}（${ex.scene}）：主问「${ex.question}」→ 追问「${ex.followup}」`
        : `示例${i + 1}（${ex.scene}）：「${ex.question}」`,
    )
    .join('\n');
}

/**
 * 渲染双层叠加的模拟面试出题 Skill：
 * - 第一层（动态策略基座）：有用户勾选的面经提炼 Skill 时按面经 Skill 动态变化，否则默认使用「深水探针 · 通用深挖基座」；
 * - 第二层（岗位专属引擎）：始终按 jobRole 锁定对应岗位 Skill（含岗位示范实例）。
 */
export function renderInterviewQuestionSkill(options: RenderInterviewSkillOptions): string {
  const roleKey = resolveInterviewSkillRole(options.jobRole);
  const common = INTERVIEW_QUESTION_SKILL.common;
  const role = INTERVIEW_QUESTION_SKILL.roles[roleKey];
  const isFollowup = options.round > 0;
  const customs = (options.customSkills ?? []).filter(
    (s) =>
      Boolean(s.styleTone?.trim()) ||
      (s.followupRules && s.followupRules.length > 0) ||
      (s.hotTopics && s.hotTopics.length > 0) ||
      (s.questionExamples && s.questionExamples.length > 0),
  );
  const hasCustom = customs.length > 0;

  // 第一层：通用策略基座（默认「深水探针」 vs 用户面经提炼 Skill 动态替换）
  const baseBlock: string[] = [];
  if (hasCustom) {
    const names = customs.map((s) => (s.company && s.company !== s.name ? `${s.company}·${s.name}` : s.name)).join(' + ');
    const tones = customs.map((s) => s.styleTone?.trim()).filter(Boolean);
    const rules = customs.flatMap((s) => s.followupRules ?? []).filter(Boolean).slice(0, 6);
    const topics = [...new Set(customs.flatMap((s) => s.hotTopics ?? []).filter(Boolean))].slice(0, 8);
    const examples = customs.flatMap((s) => s.questionExamples ?? []).filter(Boolean).slice(0, 4);

    baseBlock.push(`【动态面经策略基座：${names}（替代默认「${common.name}」）】`);
    if (tones.length) baseBlock.push(`提问风格：${tones.join('；')}。`);
    if (topics.length) baseBlock.push(`高频考察锚点：${topics.join('、')}。`);
    if (rules.length) baseBlock.push(`${isFollowup ? '定向追问套路' : '核心考察规则'}：${rules.join('；')}。`);
    if (examples.length) {
      baseBlock.push(
        `面经提炼出题实例（模仿其提问口吻与难度，结合候选人简历改编而非机械照抄）：\n${examples.map((e, i) => `${i + 1}. ${e}`).join('\n')}`,
      );
    }
  } else if (!isFollowup) {
    baseBlock.push(`【默认通用基座 · ${common.title}（主问规范）】`);
    baseBlock.push(`提问范式：${common.mainQuestionPatterns.join('；')}。`);
    baseBlock.push(`通用出题示范：\n${formatExamples(common.examples, false, 2)}`);
  } else {
    baseBlock.push(`【默认通用基座 · ${common.title}（第 ${options.round} 轮追问压迫规范）】`);
    baseBlock.push(`追问递进法则：${common.followupLadders.join('；')}。`);
    baseBlock.push(`通用追问示范：\n${formatExamples(common.examples, true, 2)}`);
  }

  // 第二层：岗位专属 Skill（始终按岗位叠加）
  const roleBlock: string[] = [];
  if (!isFollowup) {
    const angleList =
      options.questionType === 'project'
        ? role.projectQuestionAngles
        : options.questionType === 'bagu'
          ? role.baguScenarioAngles
          : [...role.projectQuestionAngles.slice(0, 2), ...role.baguScenarioAngles.slice(0, 2)];

    roleBlock.push(`【岗位专属叠加 · ${role.title}】`);
    roleBlock.push(`核心考察域：${role.coreFocus.join('；')}。`);
    roleBlock.push(`出题切入角度：${angleList.join('；')}。`);
    roleBlock.push(`岗位出题示范：\n${formatExamples(role.examples, false, 2)}`);
  } else {
    roleBlock.push(`【岗位专属叠加 · ${role.title}（二阶追问击穿点）】`);
    roleBlock.push(`重点核查：${role.followupKillShots.join('；')}。`);
    roleBlock.push(`岗位追问示范：\n${formatExamples(role.examples, true, 2)}`);
  }

  return [...baseBlock, ...roleBlock, `出题红线：${common.questionRedlines.join('；')}。`].join('\n');
}
