export type NavTab = 'resume' | 'knowledge' | 'interview' | 'evaluation' | 'mistakes';

export type AppRunMode = 'usage' | 'demo';

export type CareerStage = '日常实习' | '暑期实习' | '校招正式批';

export interface UserPersona {
  configured: boolean;
  targetRole: string;
  stage: CareerStage;
  backgroundNote: string;
}

export type ModelStageKey =
  | 'default'
  | 'vision_ocr'
  | 'resume_analysis'
  | 'interviewer'
  | 'evaluator'
  | 'copilot'
  | 'tts'
  | 'asr'
  | 'embedding';

export interface ModelAdvancedParams {
  maxTokens?: string;
  contextWindow?: string;
  tokenParam?: 'max_completion_tokens' | 'max_tokens';
  topP?: number;
  stream?: boolean;
  visionDetail?: 'auto' | 'high' | 'low';
  asrTimestamps?: boolean;
  asrDiarization?: boolean;
  asrLang?: 'auto' | 'zh' | 'en';
  ttsVoice?: string;
  ttsSpeed?: number;
  ttsStyle?: string;
  ttsFormat?: 'mp3' | 'wav' | 'pcm' | 'opus';
  embedDim?: string;
  embedFormat?: 'float' | 'base64';
  embedNorm?: boolean;
}

export interface StageModelConfig {
  enabledOverride: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  params?: ModelAdvancedParams;
}

export type ModelConfigMap = Record<ModelStageKey, StageModelConfig>;

/* --------------------------------------------------------------------------
 * 简历：六模块结构化字段为唯一真源（sections_json），content_md 为渲染产物
 * ------------------------------------------------------------------------ */

export type CoreModuleKey =
  | 'basic_info'
  | 'education'
  | 'skills'
  | 'internship'
  | 'project'
  | 'extras'
  | 'summary';

/** 可选模块池 key 与自定义模块 key 一并归入 ResumeModuleKey */
export type PoolModuleKey = 'papers' | 'open_source' | 'awards' | 'leadership' | 'languages';

export type ResumeModuleKey = CoreModuleKey | PoolModuleKey | (string & {});

export interface ModuleFieldDef {
  key: string;
  label: string;
  placeholder?: string;
  multiline?: boolean;
  /** 子点列表字段（如项目亮点、工作成果）：界面可逐条增添/删除子点，底层以换行符存储 */
  bulletList?: boolean;
}

export interface ResumeModuleDef {
  key: ResumeModuleKey;
  label: string;
  /** 模块池分组：core 默认启用，pool 需用户勾选启用，custom 由用户新建 */
  group: 'core' | 'pool' | 'custom';
  entryLabel: string;
  multiple: boolean;
  /** 是否参与模范示例简历召回；extras 与自定义模块为 false */
  exemplarRecall: boolean;
  fields: ModuleFieldDef[];
}

export interface ResumeEntry {
  /** item_id，写操作定位粒度 */
  id: string;
  moduleKey: ResumeModuleKey;
  /** 条目摘要标题，由主字段派生，仅用于列表展示 */
  title: string;
  fields: Record<string, string>;
}

export interface ResumeModuleState {
  moduleKey: ResumeModuleKey;
  enabled: boolean;
  entries: ResumeEntry[];
}

export interface ResumeModules {
  schemaVersion: number;
  modules: ResumeModuleState[];
}

export interface ResumeVersion {
  id: string;
  versionNo: number;
  label: string;
  createdAt: string;
  changeSummary: string;
  /** 渲染产物，由 modules 单向生成，不作为真源回写 */
  contentMd: string;
  modules: ResumeModules;
}

export interface VersionAnalysisSnapshot {
  versionId: string;
  /** '' 表示未绑定目标 JD（通用基准诊断） */
  analyzedJdId: string;
  analyzedJdTitle: string;
  analyzedAt: string;
  suggestions: DiffSuggestion[];
  analysisNote?: string;
  engine?: 'api' | 'demo';
  globalSummary?: string[];
}

export type AnalysisStepStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped';

export interface AnalysisStepItem {
  id: string;
  kind: 'sync' | 'recall' | 'global' | 'section';
  label: string;
  status: AnalysisStepStatus;
  startedAt?: number;
  durationMs?: number;
  detail?: string;
  moduleKey?: string;
  itemId?: string;
  suggestionCount?: number;
}

export interface AnalysisProgressState {
  running: boolean;
  cancelled: boolean;
  versionId: string;
  steps: AnalysisStepItem[];
  pendingVectorsNotice?: string;
}

export interface ResumeDocument {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  activeVersionId: string;
  versions: ResumeVersion[];
  /** 按 versionId 独立归档分析快照 */
  analysisByVersion: Record<string, VersionAnalysisSnapshot>;
}

/* --------------------------------------------------------------------------
 * 分块诊断：字段级补丁 + 字段内行级 Diff
 * ------------------------------------------------------------------------ */

export type AnalysisMode = 'general' | 'jd_targeted';

export interface FieldPatch {
  fieldKey: string;
  fieldLabel: string;
  originalValue: string;
  suggestedValue: string;
  /** 若针对 bulletList（如 highlights）的单条子点，记录 0-based 子点索引，采纳时仅精准替换该子点 */
  bulletIndex?: number;
}

export interface ExemplarRef {
  id: string;
  title: string;
  excerpt: string;
}

export interface DiffSuggestion {
  id: string;
  /** section_id：模块 key */
  moduleKey: ResumeModuleKey;
  moduleLabel: string;
  /** item_id：条目 key */
  itemId: string;
  itemTitle: string;
  originalMd: string;
  suggestedMd: string;
  fieldPatches: FieldPatch[];
  reasons: string[];
  riskWarnings: string[];
  exemplarRefs: ExemplarRef[];
  status: 'pending' | 'accepted' | 'rejected' | 'edited';
  /** 修改后采纳时的用户实际落值 */
  editedValues?: Record<string, string>;
}

/* --------------------------------------------------------------------------
 * 知识资产
 * ------------------------------------------------------------------------ */

export interface ExemplarChunk {
  id: string;
  docTitle: string;
  jobRole: string;
  /** full_resume 表示整份模范简历原文（仅展示）；project / internship 表示用于 RAG 消费的经历切块 */
  moduleKey: ResumeModuleKey | 'full_resume';
  moduleLabel: string;
  contentMd: string;
  tags: string[];
  isEnabled: boolean;
  isPublic: boolean;
  /** 是否已完成向量化，false 表示当前仅为纯文本记录 */
  embeddingReady?: boolean;
  embeddingDim?: number | null;
}

export interface ExemplarDocument {
  docId: string;
  docTitle: string;
  jobRole: string;
  fullMd: string;
  isEnabled: boolean;
  isPublic: boolean;
  /** 仅包含项目经历、实习/工作经历等重点消费切块 */
  recallChunks: ExemplarChunk[];
}

export interface InterviewExperiencePost {
  id: string;
  title: string;
  sourceType: 'text' | 'image';
  contentMd: string;
  /** 图片导入时保存的预览图 */
  imageDataUrl?: string;
  /** 从面经中提取或用户维护的原题清单 */
  questions: string[];
  createdAt: string;
}

/** 面经集：用户自建分类，可导入多篇面经（图片/文本），并提炼为可复用 Skill */
export interface InterviewSkill {
  id: string;
  name: string;
  company: string;
  jobRole: string;
  posts: InterviewExperiencePost[];
  /** 是否已从面经集提炼出可复用 Skill 策略 */
  skillGenerated: boolean;
  skillUpdatedAt?: string;
  projectWeight: number;
  baguWeight: number;
  styleTone: string;
  followupRules: string[];
  hotTopics: string[];
  /** 面经提炼出的示范出题/追问实例（便于模拟面试参考出题） */
  questionExamples?: string[];
  rawExcerpt: string;
}

/** 整块切片：不按采分点拆字段，原文与出处整块保存 */
export interface BaguChunk {
  id: string;
  jobRole: string;
  /** 仅用于列表展示分组，不参与检索打分 */
  category: string;
  title: string;
  contentMd: string;
  /** 出处定位，形如 'AI_Agent_高频八股精选_2026.md#q12' */
  sourceDoc: string;
  storageKey: string | null;
  /** 向量是否已完成回填，false 时仅作为纯文本记录，检索退化为纯 BM25 */
  embeddingReady: boolean;
  embeddingDim?: number | null;
}

/** 目标 JD 作为独立资产，由用户自行引入 */
export interface TargetJd {
  id: string;
  jobRole: string;
  title: string;
  contentMd: string;
  createdAt: string;
}

/* --------------------------------------------------------------------------
 * 求职雷达：校招宝岗位流（列表摘要 + 点击按需 JD），0 LLM 调用
 * ------------------------------------------------------------------------ */

export type RadarChannelMode = 'resident' | 'ondemand';

export interface RadarChannel {
  id: string;
  label: string;
  mode: RadarChannelMode;
}

export interface RadarJob {
  id: string;
  company: string;
  parentCompany: string;
  companyType: string;
  industry: string;
  title: string;
  batch: string;
  city: string;
  education: string;
  gradYear: string;
  salary: string;
  exam: string;
  publishDate: string;
  deadline: string;
  daysLeft: number | null;
  jdAvailable: boolean;
  techTags: string[];
  sourceUrl: string;
  summary: string;
}

export interface RadarPage {
  queryKey: string;
  channelId: string;
  mode: RadarChannelMode | 'search';
  label: string;
  items: RadarJob[];
  total: number;
  upstreamTotal: number;
  page: number;
  hasMore: boolean;
  fetchedAt: string;
  cached: boolean;
  queue: { cooling: boolean; retryAfterMs: number };
  attribution: string;
}

export interface RadarExamInsight {
  total: number;
  categories: string[];
  papers: string[];
}

export interface RadarDetail {
  upstreamId: string;
  jdAvailable: boolean;
  jdContentMd: string;
  jdNote: string;
  positionList: string[];
  techTags: string[];
  examInsight: RadarExamInsight | null;
  fetchedAt: string;
  cached: boolean;
  attribution: string;
}

/* --------------------------------------------------------------------------
 * 模拟面试：会话四态 + 代码级追问硬熔断
 * ------------------------------------------------------------------------ */

export type InterviewMode = 'strict' | 'practice';

export type InterviewSourceMode = 'skill_project' | 'original_questions';

export type SessionStatus = 'in_progress' | 'completed' | 'evaluating' | 'evaluated';

export type PracticeFlag = 'skipped' | 'viewed_analysis' | 'asked_copilot';

export interface InterviewSession {
  id: string;
  resumeVersionId: string;
  jdId: string | null;
  skillIds: string[];
  /** 出题来源：按提炼 Skill 结合个人项目出题 | 按单篇面经原题练习 */
  sourceMode: InterviewSourceMode;
  /** 原题练习所属面经集（仅作出处，面经集本身只用于提炼 Skill） */
  collectionId?: string | null;
  collectionName?: string;
  /** 原题练习的具体面经 */
  postId?: string | null;
  postTitle?: string;
  mode: InterviewMode;
  analysisMode: AnalysisMode;
  jobRole: string;
  questionCount: number;
  followupLimit: number;
  status: SessionStatus;
  overallScore?: number;
  backedByServer?: boolean;
  createdAt: string;
}

export interface InterviewRecord {
  session: InterviewSession;
  questions: InterviewQuestionItem[];
  savedAt: string;
}

export type QuestionType = 'project' | 'bagu';

export type QuestionStyle = 'project_blend' | 'bagu_scenario' | 'direct_original';

export interface LinkedBaguEvalItem {
  chunkId: string;
  title: string;
  category: string;
  sourceDoc?: string;
  focusAngle?: string;
  mastered?: boolean;
  note?: string;
}

export interface QATurn {
  id: string;
  role: 'interviewer' | 'candidate';
  content: string;
  isFollowup?: boolean;
  followupRound?: number;
}

export interface QuestionEvalResult {
  score: number;
  maxScore: number;
  hitPoints: string[];
  missedPoints: string[];
  /** 基于整块八股原文整合输出 */
  standardAnswerMd: string;
  baguSourceQuote: string;
  recommendMistake: boolean;
  questionStyle?: QuestionStyle;
  linkedBaguTopics?: LinkedBaguEvalItem[];
}

export interface InterviewQuestionItem {
  id: string;
  seqIndex: number;
  questionType: QuestionType;
  /** 槽位行：plan 阶段为 false，逐题 prepare 后填充题干 */
  prepared: boolean;
  mainQuestion: string;
  sourceTrace: {
    resumeSection: string;
    jdRequirement: string;
    skillTopic: string;
    questionStyle?: QuestionStyle;
  };
  boundBaguChunkId: string;
  followupCount: number;
  followupLimit: number;
  isSkipped: boolean;
  viewedAnalysisInPractice: boolean;
  practiceFlags: PracticeFlag[];
  /** 中断重放用：同一 op_id 重放不产生重复追问 */
  pendingAction: 'prepare' | 'answer' | null;
  qaThread: QATurn[];
  evalResult?: QuestionEvalResult;
}

/* --------------------------------------------------------------------------
 * 错题本：自包含快照，来源资料后续删改不影响历史
 * ------------------------------------------------------------------------ */

export interface MistakeItem {
  /** 确定性主键 mistake:{clientId}:{questionId} */
  id: string;
  jobRole: string;
  skillName: string;
  mainQuestion: string;
  userAnswerSummary: string;
  deductionReasons: string[];
  standardAnswerMd: string;
  boundBaguChunkId: string;
  baguSourceDoc: string;
  baguSourceQuote: string;
  /** 整块原文快照 */
  baguSnapshotMd: string;
  score: number;
  maxScore: number;
  masteryStatus: 'unmastered' | 'mastered';
  practiceFlags: PracticeFlag[];
  createdAt: string;
}

export interface CopilotToolTrace {
  id: string;
  name: string;
  label: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  durationMs?: number;
  result?: string;
}

export interface CopilotResumeDiffProposal {
  id: string;
  resumeId: string;
  moduleKey: ResumeModuleKey;
  moduleLabel: string;
  itemId: string;
  itemTitle: string;
  fieldKey: string;
  fieldLabel: string;
  bulletIndex?: number;
  originalValue: string;
  suggestedValue: string;
  reason: string;
  status: 'pending' | 'accepted' | 'edited' | 'rejected';
  editedValue?: string;
}

export interface CopilotMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  quote?: string;
  actionLabel?: string;
  /** 助手本次调用的真实工具清单 */
  toolsUsed?: string[];
  /** 本次回复触发的工具调用轨迹（含耗时与返回结果） */
  toolTraces?: CopilotToolTrace[];
  /** 助手发起的简历正文修改 Diff 提案（由用户逐条或批量决定是否采纳） */
  diffProposals?: CopilotResumeDiffProposal[];
  /** 实战模式服务端锁态回执 */
  locked?: boolean;
  /** 回答仍在逐字返回中：助手气泡据此显示光标并禁用「一键填入」等终态操作 */
  streaming?: boolean;
}

export interface CopilotSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: CopilotMessage[];
  /** 当前会话最近一轮/进行中的工具调用轨迹（供顶部子胶囊展示） */
  toolTraces: CopilotToolTrace[];
}
