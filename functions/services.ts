/**
 * handlers 依赖的存储/服务端口（Ports）。运行时无关：
 * server/ 用 node-postgres 实现，Qoder Sites 用托管 PG 实现，单测里用内存实现——业务代码只认这份接口。
 *
 * 行类型字段名与 db/schema.sql 完全一致（snake_case），映射到前端 camelCase 由 handlers 负责。
 */

import type { LlmRouter, LlmConfigMap, LlmEnvDefaults, LocalEmbedPort } from './_shared/llm_router.ts';
import type { OpStore } from './_shared/ops.ts';
import type { ResumeModules } from './_shared/resume_schema.ts';

export interface BaguChunkRow {
  id: string;
  client_id: string;
  job_role: string;
  category: string;
  title: string;
  content_md: string;
  source_doc: string | null;
  storage_key: string | null;
  embedding_json: number[] | null;
  embedding_dim: number | null;
}

export interface ExemplarChunkRow {
  id: string;
  client_id: string;
  doc_title: string;
  job_role: string;
  section_type: string;
  content_md: string;
  tags_json: string[];
  storage_key: string | null;
  embedding_json: number[] | null;
  embedding_dim: number | null;
  is_enabled: boolean;
}

export interface InterviewSkillRow {
  id: string;
  client_id: string;
  name: string;
  company: string;
  job_role: string;
  raw_content_md: string;
  skill_config_json: Record<string, unknown>;
  storage_key: string | null;
}

export interface PersonaRow {
  client_id: string;
  target_role: string;
  stage: string;
  background_note: string;
  extra_tags_json: string[];
}

export interface TargetJdRow {
  id: string;
  client_id: string;
  job_role: string;
  title: string;
  content_md: string;
  created_at: string;
}

export interface ResumeRow {
  id: string;
  client_id: string;
  title: string;
  current_version_id: string | null;
  source_storage_key: string | null;
  created_at: string;
}

export interface ResumeVersionRow {
  id: string;
  client_id: string;
  resume_id: string;
  version_no: number;
  parent_version_id: string | null;
  content_md: string;
  sections_json: ResumeModules;
  analysis_mode: string | null;
  target_jd_text: string | null;
  used_exemplar_rag: boolean;
  last_analysis_report_json: unknown | null;
  change_summary: string | null;
  created_at: string;
}

export interface InterviewSessionRow {
  id: string;
  client_id: string;
  resume_version_id: string;
  jd_id: string | null;
  target_jd_text: string;
  skill_id: string | null;
  skill_ids_json: string[];
  mode: 'strict' | 'practice';
  analysis_mode: 'general' | 'jd_targeted';
  job_role: string;
  total_questions: number;
  max_followups: number;
  status: 'in_progress' | 'completed' | 'evaluating' | 'evaluated';
  overall_score: number | null;
  eval_summary_json: unknown | null;
  created_at: string;
}

export interface InterviewQuestionRow {
  id: string;
  client_id: string;
  session_id: string;
  seq_index: number;
  question_type: 'project' | 'bagu';
  prepared: boolean;
  main_question_text: string | null;
  source_trace_json: Record<string, unknown>;
  bound_bagu_chunk_id: string | null;
  followup_count: number;
  followup_limit: number;
  pending_action: string | null;
  last_op_id: string | null;
  is_skipped: boolean;
  viewed_analysis_in_practice: boolean;
  practice_flags_json: string[];
  qa_thread_json: Array<Record<string, unknown>>;
  eval_result_json: Record<string, unknown> | null;
}

export interface MistakeRow {
  id: string;
  client_id: string;
  session_id: string;
  question_id: string;
  job_role: string;
  skill_name: string | null;
  main_question_text: string;
  user_answer_summary: string;
  qa_thread_json: Array<Record<string, unknown>>;
  deduction_reasons_json: string[];
  standard_answer_md: string;
  bound_bagu_chunk_id: string | null;
  bagu_source_doc: string | null;
  bagu_source_quote: string | null;
  bagu_snapshot_md: string;
  score: number | null;
  max_score: number | null;
  practice_flags_json: string[];
  review_count: number;
  mastery_status: 'unmastered' | 'mastered';
  created_at: string;
}

/* --------------------------------------------------------------------- 端口 */

export interface EmbeddingBatchUpdateItem {
  clientId: string;
  id: string;
  vector: number[];
  dim: number;
}

export interface PendingEmbeddingQueryOptions {
  limit?: number;
  afterId?: string;
}

export interface KnowledgePort {
  listBaguForSearch(filter: {
    clientId: string;
    jobRole: string;
    withEmbeddings: boolean;
    limit?: number;
  }): Promise<BaguChunkRow[]>;
  listBagu(filter: {
    clientId: string;
    jobRole?: string;
    category?: string;
    limit: number;
    offset: number;
  }): Promise<{ rows: BaguChunkRow[]; total: number }>;
  getBagu(clientId: string, id: string): Promise<BaguChunkRow | null>;
  baguFacets(clientId: string): Promise<{
    jobRoles: { job_role: string; count: number }[];
    categories: { job_role: string; category: string; count: number }[];
    embeddingReady: number;
    total: number;
  }>;
  diagnose?(): Promise<Record<string, string>>;
  insertBaguChunks(rows: BaguChunkRow[]): Promise<number>;
  setBaguEmbedding(clientId: string, id: string, vector: number[], dim: number): Promise<void>;
  setBaguEmbeddingsBatch?(items: EmbeddingBatchUpdateItem[]): Promise<void>;
  listBaguPendingEmbedding(
    clientId: string,
    force: boolean,
    options?: PendingEmbeddingQueryOptions,
  ): Promise<BaguChunkRow[]>;
  listExemplarPendingEmbedding(
    clientId: string,
    force: boolean,
    options?: PendingEmbeddingQueryOptions,
  ): Promise<ExemplarChunkRow[]>;
  setExemplarEmbedding(clientId: string, id: string, vector: number[], dim: number): Promise<void>;
  setExemplarEmbeddingsBatch?(items: EmbeddingBatchUpdateItem[]): Promise<void>;
  embeddingStats(clientId: string): Promise<{
    bagu: { total: number; ready: number; pending: number };
    exemplars: { total: number; ready: number; pending: number };
    total: number;
    ready: number;
    pending: number;
    dims: number[];
  }>;
  insertExemplarChunks(rows: ExemplarChunkRow[]): Promise<number>;
  listExemplar(filter: {
    clientId: string;
    jobRole?: string;
    sectionType?: string;
    enabledOnly?: boolean;
  }): Promise<ExemplarChunkRow[]>;
  toggleExemplar(clientId: string, id: string, isEnabled: boolean): Promise<ExemplarChunkRow | null>;
  softDeleteBagu(clientId: string, id: string): Promise<boolean>;
  softDeleteExemplar(clientId: string, id: string): Promise<boolean>;
  softDeleteSkill(clientId: string, id: string): Promise<boolean>;
  listSkills(filter: { clientId: string; jobRole?: string }): Promise<InterviewSkillRow[]>;
  insertSkill(row: InterviewSkillRow): Promise<void>;
}

export interface PersonaPort {
  get(clientId: string): Promise<PersonaRow | null>;
  upsert(clientId: string, patch: Partial<Omit<PersonaRow, 'client_id'>>): Promise<PersonaRow>;
  softDelete(clientId: string): Promise<void>;
}

export interface TargetJdPort {
  list(clientId: string): Promise<TargetJdRow[]>;
  get(clientId: string, id: string): Promise<TargetJdRow | null>;
  upsert(row: Omit<TargetJdRow, 'created_at'>): Promise<TargetJdRow>;
  softDelete(clientId: string, id: string): Promise<boolean>;
}

export interface ResumePort {
  list(clientId: string): Promise<ResumeRow[]>;
  get(clientId: string, resumeId: string): Promise<{ resume: ResumeRow; versions: ResumeVersionRow[] } | null>;
  getVersion(clientId: string, versionId: string): Promise<ResumeVersionRow | null>;
  createWithV1(input: {
    resume: Omit<ResumeRow, 'created_at' | 'current_version_id'>;
    version: Omit<ResumeVersionRow, 'created_at' | 'version_no'>;
  }): Promise<{ resume: ResumeRow; version: ResumeVersionRow }>;
  appendVersion(input: Omit<ResumeVersionRow, 'created_at' | 'version_no'>): Promise<ResumeVersionRow>;
  rename(clientId: string, resumeId: string, title: string): Promise<ResumeRow | null>;
  softDelete(clientId: string, resumeId: string): Promise<boolean>;
  softDeleteVersion?(
    clientId: string,
    resumeId: string,
    versionId: string,
  ): Promise<{ deleted: boolean; reason?: 'last_version' | 'not_found'; nextCurrentVersionId?: string | null }>;
  updateVersion(
    clientId: string,
    resumeId: string,
    versionId: string,
    patch: {
      sections_json?: ResumeModules;
      content_md?: string;
      last_analysis_report_json?: unknown | null;
      analysis_mode?: string | null;
      target_jd_text?: string | null;
      used_exemplar_rag?: boolean;
    },
  ): Promise<ResumeVersionRow | null>;
}

export interface InterviewPort {
  listSessions(clientId: string): Promise<InterviewSessionRow[]>;
  getSession(
    clientId: string,
    sessionId: string,
  ): Promise<{ session: InterviewSessionRow; questions: InterviewQuestionRow[] } | null>;
  hasActiveStrictSession(clientId: string): Promise<boolean>;
  createSessionWithQuestions(
    session: Omit<InterviewSessionRow, 'created_at'>,
    questions: InterviewQuestionRow[],
  ): Promise<{ session: InterviewSessionRow; questions: InterviewQuestionRow[] }>;
  getQuestion(clientId: string, sessionId: string, questionId: string): Promise<InterviewQuestionRow | null>;
  updateQuestion(
    clientId: string,
    sessionId: string,
    questionId: string,
    patch: Partial<Omit<InterviewQuestionRow, 'id' | 'client_id' | 'session_id'>>,
  ): Promise<InterviewQuestionRow | null>;
  updateSession(
    clientId: string,
    sessionId: string,
    patch: Partial<Pick<InterviewSessionRow, 'status' | 'overall_score' | 'eval_summary_json'>>,
  ): Promise<InterviewSessionRow | null>;
  softDeleteSession(clientId: string, sessionId: string): Promise<boolean>;
}

export interface MistakePort {
  list(clientId: string, filter?: { jobRole?: string; masteryStatus?: string }): Promise<MistakeRow[]>;
  upsertBatch(rows: Array<Omit<MistakeRow, 'created_at' | 'review_count'>>): Promise<MistakeRow[]>;
  updateMastery(clientId: string, id: string, masteryStatus: 'unmastered' | 'mastered'): Promise<MistakeRow | null>;
  softDelete(clientId: string, id: string): Promise<boolean>;
}

export interface LlmPort {
  create(config: LlmConfigMap, rateLimitKey?: string): LlmRouter;
  envDefaults(): LlmEnvDefaults;
}

/** 原件存储：本地落盘或 Object Storage，Key 一律由服务端生成并带租户前缀 */
export interface StoredObject {
  storage_key: string;
  client_id: string;
  filename: string;
  content_type: string;
  size: number;
}

export interface StoragePort {
  put(input: { clientId: string; filename: string; contentType: string; bytes: Uint8Array }): Promise<StoredObject>;
  get(clientId: string, storageKey: string): Promise<{ meta: StoredObject; bytes: Uint8Array } | null>;
}

export interface LocalFolderFileEntry {
  relativePath: string;
  size: number;
}

export interface LocalFolderResolveInput {
  folderName: string;
  files?: LocalFolderFileEntry[];
}

export interface LocalFolderPickResult {
  cancelled: boolean;
  path: string;
  name: string;
  hasModelFiles: boolean;
  detectedFiles: string[];
  resolvedOnDisk?: boolean;
}

export type PickLocalFolderPort = (hint?: LocalFolderResolveInput) => Promise<LocalFolderPickResult>;

export interface Services {
  knowledge: KnowledgePort;
  personas: PersonaPort;
  targetJds: TargetJdPort;
  resumes: ResumePort;
  interviews: InterviewPort;
  mistakes: MistakePort;
  storage: StoragePort;
  localEmbed?: LocalEmbedPort;
  pickLocalFolder?: PickLocalFolderPort;
  llm: LlmPort;
  ops: OpStore;
  now(): number;
  isoNow(): string;
  newId(prefix: string): string;
}
