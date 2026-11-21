-- ============================================================================
-- OfferSpec 托管 PostgreSQL 建表脚本（受限 DDL 口径，见 系统架构设计文档.md 第四节 / 3.5）
--
-- 口径：
--   1. 全表 TEXT 主键 + JSONB 结构化列，均带 client_id 隔离列；
--   2. 每张业务表统一带 is_deleted（软删除，读时统一过滤）与 updated_at；
--   3. 不使用 REFERENCES ... ON DELETE CASCADE，不使用 CREATE UNIQUE INDEX；
--      唯一性由「确定性主键 + op_id」在应用层保证，删除一律软删除，不做级联；
--   4. 只建普通 CREATE INDEX，排序仍按「应用层排序」设计，不依赖索引有序性；
--   5. 平台访问策略（principal/template/owner_column）不写在 SQL 里，见文件末尾对照表。
--
-- 与文档第四节示例 SQL 的差异均已就地注明，全部是为对齐前端既有契约而补的列。
-- ============================================================================

-- 1. 非强制用户画像表（每 client_id 至多 1 条，主键即 client_id）
CREATE TABLE IF NOT EXISTS user_personas (
    client_id       TEXT PRIMARY KEY,
    target_role     TEXT NOT NULL DEFAULT 'AI Agent 开发',
    -- 锁定枚举：'日常实习' | '暑期实习' | '校招正式批'（与前端 types/index.ts 一致，'暑期实习' 语义含转正批）
    stage           TEXT NOT NULL DEFAULT '日常实习',
    background_note TEXT NOT NULL DEFAULT '',
    extra_tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_deleted      BOOLEAN NOT NULL DEFAULT false,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 简历主表
CREATE TABLE IF NOT EXISTS resumes (
    id                  TEXT PRIMARY KEY,
    client_id           TEXT NOT NULL,
    title               TEXT NOT NULL,
    current_version_id  TEXT,
    source_storage_key  TEXT,
    is_deleted          BOOLEAN NOT NULL DEFAULT false,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_resumes_client ON resumes (client_id, created_at DESC);

-- 3. 简历版本链表（sections_json 是唯一真源，content_md 只是单向渲染产物）
CREATE TABLE IF NOT EXISTS resume_versions (
    id                        TEXT PRIMARY KEY,
    client_id                 TEXT NOT NULL,
    -- 原示例此处为 REFERENCES resumes(id) ON DELETE CASCADE，按口径 3 去掉外键，保留同名列
    resume_id                 TEXT NOT NULL,
    version_no                INTEGER NOT NULL,
    parent_version_id         TEXT,
    content_md                TEXT NOT NULL,
    sections_json             JSONB NOT NULL,
    -- 文档原把 analysis_mode 放在版本表，3.4 定案改为记在会话上；此列保留给「该版本当初按哪种模式分析」的追溯
    analysis_mode             TEXT,
    target_jd_text            TEXT,
    used_exemplar_rag         BOOLEAN NOT NULL DEFAULT false,
    last_analysis_report_json JSONB,
    change_summary            TEXT,
    is_deleted                BOOLEAN NOT NULL DEFAULT false,
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_resume_versions_client_resume ON resume_versions (client_id, resume_id, version_no DESC);

-- 4. 知识资产 1：模范示例简历切片（section_type 与简历六模块 canonical key 对齐）
CREATE TABLE IF NOT EXISTS knowledge_exemplar_chunks (
    id              TEXT PRIMARY KEY,
    client_id       TEXT NOT NULL,
    doc_title       TEXT NOT NULL,
    job_role        TEXT NOT NULL,
    section_type    TEXT NOT NULL,
    content_md      TEXT NOT NULL,
    tags_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
    storage_key     TEXT,
    embedding_json  JSONB,
    embedding_dim   INTEGER,
    is_enabled      BOOLEAN NOT NULL DEFAULT true,
    is_deleted      BOOLEAN NOT NULL DEFAULT false,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_exemplars_filter ON knowledge_exemplar_chunks (job_role, section_type, is_enabled, client_id);

-- 5. 知识资产 2：大厂面经 Skill 策略
CREATE TABLE IF NOT EXISTS knowledge_interview_skills (
    id                TEXT PRIMARY KEY,
    client_id         TEXT NOT NULL,
    name              TEXT NOT NULL,
    company           TEXT NOT NULL,
    job_role          TEXT NOT NULL,
    raw_content_md    TEXT NOT NULL,
    skill_config_json JSONB NOT NULL,
    storage_key       TEXT,
    is_deleted        BOOLEAN NOT NULL DEFAULT false,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_skills_filter ON knowledge_interview_skills (job_role, client_id);

-- 6. 知识资产 3：八股文整块切片（整块存储不分点）
CREATE TABLE IF NOT EXISTS knowledge_bagu_chunks (
    id              TEXT PRIMARY KEY,
    client_id       TEXT NOT NULL,
    job_role        TEXT NOT NULL,
    category        TEXT NOT NULL,
    title           TEXT NOT NULL,
    content_md      TEXT NOT NULL,
    source_doc      TEXT,
    storage_key     TEXT,
    embedding_json  JSONB,
    embedding_dim   INTEGER,
    is_deleted      BOOLEAN NOT NULL DEFAULT false,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_bagu_filter ON knowledge_bagu_chunks (job_role, category, client_id);

-- 7. 模拟面试会话
CREATE TABLE IF NOT EXISTS interview_sessions (
    id                TEXT PRIMARY KEY,
    client_id         TEXT NOT NULL,
    resume_version_id TEXT NOT NULL,
    jd_id             TEXT,
    target_jd_text    TEXT NOT NULL,
    -- 面经 Skill 在产品里是多选（前端 skillIds[]），单值列保留给旧数据，多选落 skill_ids_json
    skill_id          TEXT,
    skill_ids_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    mode              TEXT NOT NULL,
    analysis_mode     TEXT NOT NULL DEFAULT 'general',
    job_role          TEXT NOT NULL,
    total_questions   INTEGER NOT NULL,
    max_followups     INTEGER NOT NULL DEFAULT 2,
    status            TEXT NOT NULL,
    overall_score     DOUBLE PRECISION,
    eval_summary_json JSONB,
    is_deleted        BOOLEAN NOT NULL DEFAULT false,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sessions_client ON interview_sessions (client_id, created_at DESC);

-- 8. 面试题目与作答（planning 落占位行，prepare 回填题干，answer 走代码级硬熔断）
CREATE TABLE IF NOT EXISTS interview_questions (
    id                          TEXT PRIMARY KEY,
    client_id                   TEXT NOT NULL,
    session_id                  TEXT NOT NULL,
    seq_index                   INTEGER NOT NULL,
    question_type               TEXT NOT NULL,
    prepared                    BOOLEAN NOT NULL DEFAULT false,
    main_question_text          TEXT,
    source_trace_json           JSONB NOT NULL,
    bound_bagu_chunk_id         TEXT,
    followup_count              INTEGER NOT NULL DEFAULT 0,
    followup_limit              INTEGER NOT NULL DEFAULT 2,
    -- NULL | 'prepare' | 'answer'：事务内置位、模型调用在事务外，崩溃后按同一 op_id 重放
    pending_action              TEXT,
    last_op_id                  TEXT,
    is_skipped                  BOOLEAN NOT NULL DEFAULT false,
    viewed_analysis_in_practice BOOLEAN NOT NULL DEFAULT false,
    practice_flags_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
    qa_thread_json              JSONB NOT NULL DEFAULT '[]'::jsonb,
    eval_result_json            JSONB,
    is_deleted                  BOOLEAN NOT NULL DEFAULT false,
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_questions_session ON interview_questions (client_id, session_id, seq_index);

-- 9. 错题本（id = 'mistake:{client_id}:{question_id}' 确定性主键，自包含快照、永不 JOIN 原行）
CREATE TABLE IF NOT EXISTS mistake_book (
    id                     TEXT PRIMARY KEY,
    client_id              TEXT NOT NULL,
    session_id             TEXT NOT NULL,
    question_id            TEXT NOT NULL,
    job_role               TEXT NOT NULL,
    skill_name             TEXT,
    main_question_text     TEXT NOT NULL,
    user_answer_summary    TEXT NOT NULL DEFAULT '',
    qa_thread_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
    deduction_reasons_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    standard_answer_md     TEXT NOT NULL,
    bound_bagu_chunk_id    TEXT,
    bagu_source_doc        TEXT,
    bagu_source_quote      TEXT,
    -- 前端 MistakeItem.baguSnapshotMd：整块原文快照，来源切片后续删改不影响历史
    bagu_snapshot_md       TEXT NOT NULL DEFAULT '',
    score                  DOUBLE PRECISION,
    max_score              DOUBLE PRECISION,
    practice_flags_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    review_count           INTEGER NOT NULL DEFAULT 0,
    mastery_status         TEXT NOT NULL DEFAULT 'unmastered',
    is_deleted             BOOLEAN NOT NULL DEFAULT false,
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mistakes_client ON mistake_book (client_id, job_role, mastery_status, created_at DESC);

-- 10. 目标 JD 库（用户自行引入，模块 2 与模块 3 共用；id = 'jd:{client_id}:{slug}'）
CREATE TABLE IF NOT EXISTS target_jds (
    id         TEXT PRIMARY KEY,
    client_id  TEXT NOT NULL,
    job_role   TEXT NOT NULL,
    title      TEXT NOT NULL,
    content_md TEXT NOT NULL,
    is_deleted BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_jds_client ON target_jds (client_id, job_role);

-- 11. 写命令幂等记录（先插后执行 + result_json 回放）
CREATE TABLE IF NOT EXISTS client_ops (
    client_id    TEXT NOT NULL,
    op_id        TEXT NOT NULL,
    kind         TEXT NOT NULL,
    -- 'pending' 表示记录已插入但业务未完成：重放方按同一 op_id 继续执行而不是新起一次
    status       TEXT NOT NULL DEFAULT 'pending',
    result_json  JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (client_id, op_id)
);
CREATE INDEX IF NOT EXISTS idx_client_ops_created ON client_ops (created_at);

-- 12.（可选，一期不建）简历模块条目表：把 sections_json 拆行以支持条目级检索

-- ============================================================================
-- 平台访问策略对照（需在 Qoder Sites 侧逐表声明，不能靠 SQL 表达）
--   user_personas / resumes / resume_versions / interview_sessions /
--   interview_questions / mistake_book / target_jds / client_ops
--     → principal = anonymous, template = owner, owner_column = client_id
--   knowledge_exemplar_chunks / knowledge_interview_skills / knowledge_bagu_chunks
--     → principal = anonymous, template = public（读放开以叠加 client_id = 'public' 种子）
--       写/改/删仍由应用层 WHERE id = $1 AND client_id = $2 拦住 public 行
--
-- 上云前必须实测一次：匿名访客能否读到其他用户导入的私有切片。
-- 若 template = public 的作用域是整表，则改为种子分表（*_public 只读 + 用户表，应用层 UNION）。
-- ============================================================================
