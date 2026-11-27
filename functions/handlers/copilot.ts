/**
 * 常驻面试助手 SSE handler（有界 Tool-Use Agent + Hybrid RAG + 受控写操作 + 实战防作弊网关）：
 * - 服务端代码级防作弊：检查 DB 中当前 client_id 是否存在进行中的 strict 会话；
 *   若存在且提问非系统操作引导，直接 403 STRICT_MODE_FORBIDDEN，不查知识库、不执行任何工具；
 * - 非考场态：支持多轮对话历史、最多 3 轮有界 Function Calling 工具调用（查资产/错题/八股双路 RAG/脱敏简历，
 *   以及受控写操作：标记错题掌握状态、更新求职画像、启停模范简历），并通过 SSE 回推 action 触发前端实时刷新；
 * - 兼容性兜底：若上游模型不支持 OpenAI tools 参数，首步自动平滑降级为普通流式问答。
 */

import { ApiError, readBodyObject, requireString, type ApiResponse } from '../_shared/http.ts';
import { clearIndexCache, filterByJobRole, searchHybrid } from '../_shared/hybrid_rag.ts';
import type { ChatMessage, ToolCallItem, ToolDefinition } from '../_shared/llm_router.ts';
import { desensitizeText, renderDesensitizedResumeForLlm } from '../_shared/pii.ts';
import { buildCopilotPrompt } from '../_shared/prompts.ts';
import {
  RADAR_ATTRIBUTION,
  RADAR_CHANNELS,
  fetchRadarDetail,
  fetchRadarPage,
  getCachedRadarJobs,
  scoreRadarJobAgainstResume,
  type RadarJobView,
} from '../_shared/radar_upstream.ts';
import {
  findEntry,
  getModuleDef,
  normalizeSections,
  orderedEnabledStates,
  type ResumeModules,
} from '../_shared/resume_schema.ts';
import type { HandlerCtx } from '../context.ts';

const GUIDE_RE =
  /^(?:系统功能)?(?:怎么用|怎么使用|操作引导|使用指南|如何交卷|怎么交卷|在哪[里儿]?|如何切换)|(?:使用指南|操作引导|怎么交卷|如何交卷|为什么不能查八股)/;

const GUIDE_REPLY =
  '1. 顶栏可调整求职画像与模型配置；\n' +
  '2. 在「知识资产」管理模范简历、面经集、八股切片与目标 JD；\n' +
  '3. 在「简历工作台」编辑六大模块并逐条采纳修改建议；\n' +
  '4. 在「模拟面试」作答交卷后，于「复盘批改」溯源并勾选入错题本。';

const MAX_TOOL_STEPS = 3;
const MAX_TOOL_CALLS_PER_STEP = 4;

export interface CopilotActionEvent {
  type: 'refresh_mistakes' | 'refresh_persona' | 'refresh_exemplars' | 'propose_resume_diff';
  detail?: Record<string, unknown>;
}

interface CopilotRuntimeContext {
  tab?: string;
  contextLabel?: string;
  activeResumeId?: string;
  activeResumeTitle?: string;
  activeVersionId?: string;
  activeVersionNo?: number;
  activeResumeModules?: unknown;
  activeJdId?: string | null;
  activeJdTitle?: string | null;
  activeJdContent?: string | null;
  sessionId?: string | null;
  modelBindings?: Array<{
    stage: string;
    model: string;
    baseUrl: string;
    enabledOverride: boolean;
    hasKey: boolean;
  }>;
}

const TOOL_LABELS: Record<string, string> = {
  get_workspace_overview: '查询工作区资产总览',
  list_resumes: '查询简历列表',
  get_active_resume: '读取当前简历摘要',
  get_active_jd: '读取当前目标 JD',
  list_target_jds: '查询目标 JD 列表',
  get_current_models: '读取当前模型配置',
  get_interview_evaluations: '读取面试与复盘批改',
  list_mistakes: '查询错题本',
  update_mistake_mastery: '更新错题掌握状态',
  search_bagu: '检索八股题库（RAG）',
  list_experience_collections: '查询面经集',
  update_persona: '更新求职画像',
  toggle_exemplar: '启停模范简历',
  propose_resume_diff: '生成简历正文修改 Diff',
  search_campus_jobs: '检索校招宝岗位并计算简历匹配度',
  get_campus_job_detail: '查询校招宝岗位详情与笔试考情',
};

const COPILOT_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_workspace_overview',
      description: '获取用户工作区全部资产统计（简历数、模范简历数、面经集数、八股数、错题总数与待攻克数、向量化进度、当前求职画像）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_mistakes',
      description: '查询错题本列表，支持按掌握状态或关键词筛选，返回每道错题的 ID、题干、分类、得分与掌握状态。',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['all', 'unmastered', 'mastered'],
            description: '筛选状态：all=全部，unmastered=待攻克，mastered=已掌握',
          },
          keyword: { type: 'string', description: '可选：按题干或分类关键词过滤' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_mistake_mastery',
      description: '将指定错题标注为「已掌握」(mastered) 或「待攻克」(unmastered)。必须使用 list_mistakes 查到的真实 mistakeId。',
      parameters: {
        type: 'object',
        properties: {
          mistakeId: { type: 'string', description: '错题 ID（由 list_mistakes 返回）' },
          masteryStatus: {
            type: 'string',
            enum: ['mastered', 'unmastered'],
            description: '目标掌握状态：mastered=已掌握，unmastered=待攻克',
          },
        },
        required: ['mistakeId', 'masteryStatus'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_bagu',
      description: '在用户八股题库中执行混合检索（BM25 + 向量 RRF），返回最相关的知识点原文与出处，用于回答专业技术问题。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索问题或核心技术关键词' },
          jobRole: { type: 'string', description: '可选：目标岗位，缺省使用用户当前画像岗位' },
          topK: { type: 'number', description: '返回条数，1-8，默认 4' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_active_resume',
      description: '读取用户当前工作台正在查看或编辑的简历版本脱敏摘要（已自动剥离隐私联系方式），可选传 resumeId 查看指定简历。',
      parameters: {
        type: 'object',
        properties: {
          resumeId: { type: 'string', description: '可选：指定简历 ID；不传则优先读取工作台当前正在使用的简历与版本' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_resumes',
      description: '查询用户工作区所有已保存简历的清单（含 ID、标题与当前选中标记）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_active_jd',
      description: '读取用户工作台当前激活的目标岗位 JD（若当前未指定 JD 会明确返回未指定）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_current_models',
      description: '读取用户当前各业务阶段（默认、简历分析、面试官、批改、助手、向量、视觉）配置并生效中的模型信息（不含密钥）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_interview_evaluations',
      description: '读取近期模拟面试场次与考试复盘批改结果（含总分、逐题得分、命中/失分要点与标准答案要点）。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '可选：指定场次 ID；不传则返回当前或最近一场面试复盘详情' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_target_jds',
      description: '查询用户已保存的所有目标岗位 JD 列表。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_experience_collections',
      description: '查询用户已创建的面经集列表（含公司、岗位、面经篇数与是否已提炼 Skill）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_persona',
      description: '更新用户的目标岗位或求职阶段（日常实习 / 暑期实习 / 校招正式批）。',
      parameters: {
        type: 'object',
        properties: {
          targetRole: { type: 'string', description: '目标岗位名称，如 AI Agent 开发' },
          stage: {
            type: 'string',
            enum: ['日常实习', '暑期实习', '校招正式批'],
            description: '求职阶段',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'toggle_exemplar',
      description: '启用或停用指定的私有模范简历（用于控制简历诊断是否参考该模范）。',
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string', description: '模范简历 ID' },
          isEnabled: { type: 'boolean', description: 'true=启用，false=停用' },
        },
        required: ['docId', 'isEnabled'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_resume_diff',
      description:
        '向用户发起一处简历正文修改 Diff 提案（不会直接写入数据库，前端会渲染红绿 Diff 卡片由用户决定是否采纳）。调用前必须先调用 get_active_resume 获取真实 structure 中的 moduleKey、itemId、fieldKey 与 bulletIndex；一次回复可连续调用多次发起多处修改。',
      parameters: {
        type: 'object',
        properties: {
          moduleKey: {
            type: 'string',
            description: '目标模块 key（如 project、internship、skills、education、summary、extras；禁止 basic_info）',
          },
          itemId: { type: 'string', description: '目标条目 ID（来自 get_active_resume 的 structure）' },
          fieldKey: { type: 'string', description: '目标字段 key（如 highlights、description、content 等）' },
          bulletIndex: {
            type: 'integer',
            description:
              '可选：修改多条亮点字段（如 highlights）中的某一条时传 0-based 行号；传 -1 表示在末尾追加新亮点；不传则整字段替换',
          },
          suggestedValue: { type: 'string', description: '修改后的完整新文本（单条亮点勿带多余前缀破折号）' },
          reason: { type: 'string', description: '简洁修改理由（50-80字以内）' },
        },
        required: ['moduleKey', 'itemId', 'fieldKey', 'suggestedValue', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_campus_jobs',
      description:
        '按方向/关键词/城市/批次查询校招宝在招校招与实习岗位（复用本地预热缓存，不消耗额外模型额度），自动按用户当前简历计算匹配度并仅返回 Top 6 精简摘要与原帖链接。',
      parameters: {
        type: 'object',
        properties: {
          channelId: {
            type: 'string',
            enum: ['ai', 'algo', 'backend', 'frontend', 'data', 'qa_ops', 'finance', 'soe', 'chip', 'manufacture', 'product', 'foreign'],
            description: '可选频道：ai(大模型)/algo(算法)/backend(后端)/frontend(前端)/data(数据)/qa_ops(测开运维)等',
          },
          keyword: { type: 'string', description: '可选：自定义岗位或公司关键词（如 Go、React、字节）' },
          city: { type: 'string', description: '可选：意向城市（如 北京、上海、深圳、杭州）' },
          batch: {
            type: 'string',
            enum: ['实习', '秋招', '春招', '提前批'],
            description: '可选：招聘批次',
          },
          limit: { type: 'number', description: '返回条数，1-8，默认 6' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_campus_job_detail',
      description: '仅当用户想深入查看某一条具体岗位的完整 JD 要求或公司笔试考情时调用，传入 search_campus_jobs 返回的 jobId。',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: '校招宝岗位 ID（来自 search_campus_jobs）' },
          company: { type: 'string', description: '可选：公司名，用于同步查询企业笔试考情' },
        },
        required: ['jobId'],
      },
    },
  },
];

function splitBullets(raw: string): string[] {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[-•*]\s*/, '').trim())
    .filter(Boolean);
}

function buildResumeStructureIndex(modules: ResumeModules) {
  const out: Array<{
    moduleKey: string;
    moduleLabel: string;
    itemId: string;
    itemTitle: string;
    fields: Array<{
      fieldKey: string;
      fieldLabel: string;
      bullets?: Array<{ index: number; text: string }>;
      value?: string;
    }>;
  }> = [];

  for (const mod of orderedEnabledStates(modules)) {
    if (mod.moduleKey === 'basic_info') continue;
    const def = getModuleDef(mod.moduleKey);
    const labelMap = new Map(def.fields.map((f) => [f.key, f]));
    for (const entry of mod.entries) {
      const fields: Array<{
        fieldKey: string;
        fieldLabel: string;
        bullets?: Array<{ index: number; text: string }>;
        value?: string;
      }> = [];
      for (const fDef of def.fields) {
        const rawVal = entry.fields[fDef.key] ?? '';
        const safeVal = desensitizeText(rawVal, { maskHeadingName: false }).text.trim();
        if (!safeVal) continue;
        if (fDef.bulletList) {
          fields.push({
            fieldKey: fDef.key,
            fieldLabel: fDef.label,
            bullets: splitBullets(safeVal).map((text, index) => ({ index, text: text.slice(0, 260) })),
          });
        } else {
          fields.push({
            fieldKey: fDef.key,
            fieldLabel: fDef.label,
            value: safeVal.slice(0, 400),
          });
        }
      }
      // 保留扩展字段（非预定义字段）
      for (const [k, v] of Object.entries(entry.fields)) {
        if (labelMap.has(k) || !v?.trim()) continue;
        fields.push({
          fieldKey: k,
          fieldLabel: k,
          value: desensitizeText(v, { maskHeadingName: false }).text.trim().slice(0, 300),
        });
      }
      out.push({
        moduleKey: mod.moduleKey,
        moduleLabel: def.label,
        itemId: entry.id,
        itemTitle: entry.title || def.label,
        fields,
      });
    }
  }
  return out;
}

async function resolveActiveResumeSnapshot(
  ctx: HandlerCtx,
  runtimeContext: CopilotRuntimeContext,
  requestedId = '',
): Promise<{
  source: 'workspace_live' | 'database';
  resumeId: string;
  title: string;
  versionId: string | null;
  versionNo: number | null;
  modules: ResumeModules;
} | null> {
  const isReadingCurrentWorkspace = !requestedId || requestedId === runtimeContext.activeResumeId;
  if (isReadingCurrentWorkspace && runtimeContext.activeResumeModules) {
    const normalized = normalizeSections(runtimeContext.activeResumeModules).modules;
    return {
      source: 'workspace_live',
      resumeId: runtimeContext.activeResumeId ?? '',
      title: runtimeContext.activeResumeTitle ?? '当前工作台简历',
      versionId: runtimeContext.activeVersionId ?? null,
      versionNo: runtimeContext.activeVersionNo ?? null,
      modules: normalized,
    };
  }

  const list = await ctx.services.resumes.list(ctx.clientId);
  if (list.length === 0) return null;

  const targetId =
    requestedId ||
    (runtimeContext.activeResumeId && list.some((r) => r.id === runtimeContext.activeResumeId)
      ? runtimeContext.activeResumeId
      : list[0].id);

  const detail = await ctx.services.resumes.get(ctx.clientId, targetId);
  if (!detail) return null;

  const preferredVerId = isReadingCurrentWorkspace ? runtimeContext.activeVersionId : undefined;
  const ver =
    (preferredVerId ? detail.versions.find((v) => v.id === preferredVerId) : undefined) ??
    detail.versions.find((v) => v.id === detail.resume.current_version_id) ??
    detail.versions[detail.versions.length - 1];
  if (!ver) return null;

  return {
    source: 'database',
    resumeId: detail.resume.id,
    title: detail.resume.title,
    versionId: ver.id,
    versionNo: ver.version_no,
    modules: normalizeSections(ver.sections_json).modules,
  };
}

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseRuntimeContext(raw: unknown): CopilotRuntimeContext {
  if (!raw || typeof raw !== 'object') return {};
  return raw as CopilotRuntimeContext;
}

async function executeCopilotTool(
  ctx: HandlerCtx,
  call: ToolCallItem,
  defaultJobRole: string,
  pendingActions: CopilotActionEvent[],
  runtimeContext: CopilotRuntimeContext,
): Promise<Record<string, unknown>> {
  const name = call.function.name;
  const args = parseToolArgs(call.function.arguments);

  if (name === 'get_workspace_overview') {
    const [resumes, exemplars, skills, mistakes, jds, embedStats, persona, sessions] = await Promise.all([
      ctx.services.resumes.list(ctx.clientId),
      ctx.services.knowledge.listExemplar({ clientId: ctx.clientId }),
      ctx.services.knowledge.listSkills({ clientId: ctx.clientId }),
      ctx.services.mistakes.list(ctx.clientId),
      ctx.services.targetJds.list(ctx.clientId),
      ctx.services.knowledge.embeddingStats(ctx.clientId),
      ctx.services.personas.get(ctx.clientId),
      ctx.services.interviews.listSessions(ctx.clientId),
    ]);
    const fullDocs = exemplars.filter((e) => e.section_type === 'full_resume');
    const unmastered = mistakes.filter((m) => m.mastery_status !== 'mastered').length;
    const mastered = mistakes.length - unmastered;
    const activeResumeId = runtimeContext.activeResumeId || resumes[0]?.id || null;
    const activeJdId = runtimeContext.activeJdId ?? null;
    return {
      persona: {
        targetRole: persona?.target_role || defaultJobRole,
        stage: persona?.stage || '日常实习',
      },
      activeContext: {
        tab: runtimeContext.tab ?? '',
        activeResumeId,
        activeResumeTitle: runtimeContext.activeResumeTitle ?? '',
        activeVersionId: runtimeContext.activeVersionId ?? null,
        activeVersionNo: runtimeContext.activeVersionNo ?? null,
        activeJdId,
        activeJdTitle: runtimeContext.activeJdTitle ?? null,
        sessionId: runtimeContext.sessionId ?? null,
      },
      resumes: resumes.map((r) => ({
        id: r.id,
        title: r.title,
        isCurrentActive: r.id === activeResumeId,
      })),
      exemplarDocCount: fullDocs.length,
      exemplarDocs: fullDocs.map((d) => ({
        id: d.id,
        title: d.doc_title,
        jobRole: d.job_role,
        isEnabled: d.is_enabled,
      })),
      experienceCollectionCount: skills.length,
      targetJdCount: jds.length,
      interviewSessionCount: sessions.length,
      mistakes: { total: mistakes.length, unmastered, mastered },
      embeddings: embedStats,
    };
  }

  if (name === 'list_mistakes') {
    const status = typeof args.status === 'string' ? args.status : 'all';
    const keyword = typeof args.keyword === 'string' ? args.keyword.trim().toLowerCase() : '';
    const rows = await ctx.services.mistakes.list(ctx.clientId);
    const filtered = rows.filter((m) => {
      if (status === 'mastered' && m.mastery_status !== 'mastered') return false;
      if (status === 'unmastered' && m.mastery_status === 'mastered') return false;
      if (keyword) {
        const hay = `${m.main_question_text} ${m.skill_name ?? ''} ${m.job_role}`.toLowerCase();
        if (!hay.includes(keyword)) return false;
      }
      return true;
    });
    return {
      totalMatched: filtered.length,
      totalAll: rows.length,
      unmasteredCount: rows.filter((m) => m.mastery_status !== 'mastered').length,
      masteredCount: rows.filter((m) => m.mastery_status === 'mastered').length,
      items: filtered.slice(0, 20).map((m, idx) => ({
        index: idx + 1,
        id: m.id,
        mainQuestion: m.main_question_text,
        skillName: m.skill_name ?? '',
        jobRole: m.job_role,
        score: m.score,
        masteryStatus: m.mastery_status,
        baguSourceQuote: (m.bagu_source_quote ?? '').slice(0, 160),
      })),
    };
  }

  if (name === 'update_mistake_mastery') {
    const mistakeId = typeof args.mistakeId === 'string' ? args.mistakeId.trim() : '';
    const masteryStatus = args.masteryStatus === 'mastered' ? 'mastered' : args.masteryStatus === 'unmastered' ? 'unmastered' : '';
    if (!mistakeId || !masteryStatus) {
      return { ok: false, error: '缺少合法的 mistakeId 或 masteryStatus（mastered / unmastered）' };
    }
    const updated = await ctx.services.mistakes.updateMastery(ctx.clientId, mistakeId, masteryStatus);
    if (!updated) {
      return { ok: false, error: `未找到错题 ${mistakeId}，请先调用 list_mistakes 获取真实 ID` };
    }
    pendingActions.push({
      type: 'refresh_mistakes',
      detail: { mistakeId, masteryStatus },
    });
    return {
      ok: true,
      id: updated.id,
      mainQuestion: updated.main_question_text,
      masteryStatus: updated.mastery_status,
    };
  }

  if (name === 'search_bagu') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) return { ok: false, error: 'query 不能为空' };
    const jobRole = typeof args.jobRole === 'string' && args.jobRole.trim() ? args.jobRole.trim() : defaultJobRole;
    const rawTopK = Number(args.topK ?? 4);
    const topK = Number.isFinite(rawTopK) ? Math.min(8, Math.max(1, Math.round(rawTopK))) : 4;
    const withEmbeddings = ctx.llm.canEmbed();
    const rows = await ctx.services.knowledge.listBaguForSearch({
      clientId: ctx.clientId,
      jobRole,
      withEmbeddings,
    });
    let queryEmbedding: number[] | null = null;
    if (withEmbeddings && rows.some((r) => Array.isArray(r.embedding_json) && r.embedding_json.length > 0)) {
      try {
        const emb = await ctx.llm.embed({ inputs: [query] });
        if (emb.vectors?.length) queryEmbedding = emb.vectors[0];
      } catch {
        // 降级纯 BM25
      }
    }
    const result = searchHybrid({
      corpus: filterByJobRole(
        rows.map((r) => ({
          id: r.id,
          clientId: r.client_id,
          jobRole: r.job_role,
          category: r.category,
          title: r.title,
          contentMd: r.content_md,
          embedding: r.embedding_json ?? undefined,
        })),
        jobRole,
      ),
      corpusKey: `bagu:${ctx.clientId}:${jobRole}:${withEmbeddings ? 'v' : 'b'}`,
      query,
      queryEmbedding,
      topK,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      engine: result.engine,
      degraded: result.degraded,
      jobRole,
      hits: result.hits.map((h) => {
        const row = byId.get(h.doc.id);
        return {
          id: h.doc.id,
          title: row?.title ?? h.doc.title,
          category: row?.category ?? h.doc.category,
          sourceDoc: row?.source_doc ?? '',
          excerpt: (row?.content_md ?? '').slice(0, 700),
        };
      }),
    };
  }

  if (name === 'list_resumes') {
    const rows = await ctx.services.resumes.list(ctx.clientId);
    const activeResumeId = runtimeContext.activeResumeId || rows[0]?.id || null;
    return {
      total: rows.length,
      activeResumeId,
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        currentVersionId: r.current_version_id,
        createdAt: r.created_at,
        isCurrentActive: r.id === activeResumeId,
      })),
    };
  }

  if (name === 'get_active_resume') {
    const requestedId = typeof args.resumeId === 'string' && args.resumeId.trim() ? args.resumeId.trim() : '';
    const snap = await resolveActiveResumeSnapshot(ctx, runtimeContext, requestedId);
    if (!snap) {
      return { hasResume: false, message: requestedId ? `未找到简历 ${requestedId}` : '工作区暂无可用简历' };
    }
    return {
      hasResume: true,
      source: snap.source,
      resumeId: snap.resumeId,
      title: snap.title,
      versionId: snap.versionId,
      versionNo: snap.versionNo,
      contentMd: renderDesensitizedResumeForLlm(snap.modules).slice(0, 3500),
      structure: buildResumeStructureIndex(snap.modules),
    };
  }

  if (name === 'propose_resume_diff') {
    const moduleKey = typeof args.moduleKey === 'string' ? args.moduleKey.trim() : '';
    const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : '';
    const fieldKey = typeof args.fieldKey === 'string' ? args.fieldKey.trim() : '';
    const suggestedValue = typeof args.suggestedValue === 'string' ? args.suggestedValue.trim() : '';
    const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
    const rawBulletIndex = args.bulletIndex;
    const hasBulletIndex = typeof rawBulletIndex === 'number' && Number.isInteger(rawBulletIndex);
    const bulletIndex = hasBulletIndex ? rawBulletIndex : undefined;

    if (!itemId || !fieldKey || !suggestedValue) {
      return { ok: false, error: '缺少必填参数：itemId、fieldKey 与 suggestedValue' };
    }
    if (moduleKey === 'basic_info') {
      return { ok: false, error: '出于隐私保护，不支持通过助手修改基础信息（basic_info），请直接在左侧编辑' };
    }

    const snap = await resolveActiveResumeSnapshot(ctx, runtimeContext);
    if (!snap) {
      return { ok: false, error: '当前工作区暂无可修改的简历，请先在简历工作台创建或选中一份简历' };
    }

    const entry = findEntry(snap.modules, itemId);
    if (!entry) {
      return { ok: false, error: `未找到条目 ${itemId}，请先调用 get_active_resume 获取真实 structure 中的 itemId` };
    }
    if (entry.moduleKey === 'basic_info') {
      return { ok: false, error: '出于隐私保护，不支持通过助手修改基础信息（basic_info）' };
    }

    const def = getModuleDef(entry.moduleKey);
    const fieldDef = def.fields.find((f) => f.key === fieldKey);
    if (!fieldDef && !(fieldKey in entry.fields)) {
      return {
        ok: false,
        error: `条目「${entry.title || def.label}」不存在字段 ${fieldKey}，可选字段：${def.fields.map((f) => f.key).join(', ')}`,
      };
    }

    const rawFieldValue = entry.fields[fieldKey] ?? '';
    let originalValue = rawFieldValue;
    let effectiveBulletIndex: number | undefined;

    if (fieldDef?.bulletList && bulletIndex !== undefined) {
      const bullets = splitBullets(rawFieldValue);
      if (bulletIndex === -1) {
        originalValue = '';
        effectiveBulletIndex = -1;
      } else if (bulletIndex >= 0 && bulletIndex < bullets.length) {
        originalValue = bullets[bulletIndex];
        effectiveBulletIndex = bulletIndex;
      } else {
        return {
          ok: false,
          error: `bulletIndex=${bulletIndex} 越界（当前亮点共 ${bullets.length} 条，有效范围 0..${Math.max(0, bullets.length - 1)} 或 -1 追加）`,
        };
      }
    }

    const cleanSuggested =
      effectiveBulletIndex !== undefined ? suggestedValue.replace(/^[-•*]\s*/, '').trim() : suggestedValue;
    if (originalValue.trim() === cleanSuggested.trim()) {
      return { ok: false, error: '建议内容与原文完全一致，无需发起修改' };
    }

    const proposalId = `cdiff-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const proposal: Record<string, unknown> = {
      id: proposalId,
      resumeId: snap.resumeId,
      moduleKey: entry.moduleKey,
      moduleLabel: def.label,
      itemId: entry.id,
      itemTitle: entry.title || def.label,
      fieldKey,
      fieldLabel: fieldDef?.label ?? fieldKey,
      ...(effectiveBulletIndex !== undefined ? { bulletIndex: effectiveBulletIndex } : {}),
      originalValue,
      suggestedValue: cleanSuggested,
      reason: reason || '优化表达结构与技术说服力',
      status: 'pending',
    };

    pendingActions.push({ type: 'propose_resume_diff', detail: proposal });
    return {
      ok: true,
      proposalId,
      status: 'pending_user_confirmation',
      target: `${def.label} / ${entry.title || def.label} · ${
        effectiveBulletIndex === -1
          ? '新增亮点'
          : effectiveBulletIndex !== undefined
            ? `亮点 #${effectiveBulletIndex + 1}`
            : fieldDef?.label ?? fieldKey
      }`,
      note: 'Diff 提案已推送至前端气泡，等待用户点击「采纳」后才会写入新版本；请勿声称已完成写入。',
    };
  }

  if (name === 'get_active_jd') {
    const activeJdId = runtimeContext.activeJdId?.trim() || '';
    const liveContent = runtimeContext.activeJdContent?.trim() || '';
    if (activeJdId) {
      const saved = await ctx.services.targetJds.get(ctx.clientId, activeJdId);
      if (saved) {
        return {
          hasActiveJd: true,
          source: 'saved',
          id: saved.id,
          title: saved.title,
          jobRole: saved.job_role,
          contentMd: (liveContent || saved.content_md).slice(0, 3000),
        };
      }
    }
    if (liveContent) {
      return {
        hasActiveJd: true,
        source: 'adhoc_live',
        id: null,
        title: runtimeContext.activeJdTitle || '临时目标 JD',
        contentMd: liveContent.slice(0, 3000),
      };
    }
    return {
      hasActiveJd: false,
      message: '当前工作台未指定目标 JD（处于通用基准诊断模式）',
    };
  }

  if (name === 'get_current_models') {
    const serverStages = ctx.llm.status();
    const clientBindings = new Map((runtimeContext.modelBindings ?? []).map((b) => [b.stage, b]));
    return {
      mode: ctx.llm.mode,
      stages: serverStages.map((s) => {
        const clientSlot = clientBindings.get(s.stage);
        const effectiveModel = clientSlot?.model || s.model || '';
        const effectiveBaseUrl = clientSlot?.baseUrl || s.baseUrl || '';
        const isLocal = /^(local:\/\/|https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|192\.168\.|10\.))/i.test(
          effectiveBaseUrl,
        );
        return {
          stage: s.stage,
          model: effectiveModel,
          baseUrl: effectiveBaseUrl,
          enabledOverride: clientSlot ? clientSlot.enabledOverride : s.overridden,
          ready: Boolean(effectiveBaseUrl && effectiveModel && (clientSlot?.hasKey || s.hasKey || isLocal)),
          keySource: s.keySource,
        };
      }),
    };
  }

  if (name === 'get_interview_evaluations') {
    const requestedSessionId =
      typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : '';
    const sessions = await ctx.services.interviews.listSessions(ctx.clientId);
    if (sessions.length === 0) {
      return { hasSessions: false, message: '暂无模拟面试或复盘记录' };
    }
    const targetSessionId =
      requestedSessionId ||
      (runtimeContext.sessionId && sessions.some((s) => s.id === runtimeContext.sessionId)
        ? runtimeContext.sessionId
        : sessions[0].id);
    const detail = await ctx.services.interviews.getSession(ctx.clientId, targetSessionId);
    return {
      hasSessions: true,
      totalSessions: sessions.length,
      recentSessions: sessions.slice(0, 5).map((s) => ({
        id: s.id,
        jobRole: s.job_role,
        mode: s.mode,
        status: s.status,
        overallScore: s.overall_score,
        totalQuestions: s.total_questions,
        createdAt: s.created_at,
      })),
      currentSession: detail
        ? {
            id: detail.session.id,
            jobRole: detail.session.job_role,
            mode: detail.session.mode,
            status: detail.session.status,
            overallScore: detail.session.overall_score,
            evalSummary: detail.session.eval_summary_json,
            questions: detail.questions.slice(0, 8).map((q) => {
              const ev = (q.eval_result_json ?? null) as {
                score?: unknown;
                maxScore?: unknown;
                hitPoints?: unknown;
                missedPoints?: unknown;
                recommendMistake?: unknown;
              } | null;
              return {
                seqIndex: q.seq_index,
                questionType: q.question_type,
                mainQuestion: (q.main_question_text ?? '').slice(0, 220),
                isSkipped: q.is_skipped,
                eval: ev
                  ? {
                      score: ev.score,
                      maxScore: ev.maxScore,
                      hitPoints: ev.hitPoints,
                      missedPoints: ev.missedPoints,
                      recommendMistake: ev.recommendMistake,
                    }
                  : null,
              };
            }),
          }
        : null,
    };
  }

  if (name === 'list_target_jds') {
    const rows = await ctx.services.targetJds.list(ctx.clientId);
    return {
      total: rows.length,
      items: rows.slice(0, 10).map((j) => ({
        id: j.id,
        title: j.title,
        jobRole: j.job_role,
        excerpt: j.content_md.slice(0, 400),
      })),
    };
  }

  if (name === 'list_experience_collections') {
    const rows = await ctx.services.knowledge.listSkills({ clientId: ctx.clientId });
    return {
      total: rows.length,
      items: rows.slice(0, 15).map((s) => {
        const cfg = (s.skill_config_json ?? {}) as { posts?: unknown[]; skillGenerated?: boolean };
        return {
          id: s.id,
          name: s.name,
          company: s.company,
          jobRole: s.job_role,
          postCount: Array.isArray(cfg.posts) ? cfg.posts.length : 0,
          skillGenerated: cfg.skillGenerated === true,
        };
      }),
    };
  }

  if (name === 'update_persona') {
    const patch: { target_role?: string; stage?: string } = {};
    if (typeof args.targetRole === 'string' && args.targetRole.trim()) {
      patch.target_role = args.targetRole.trim();
    }
    if (args.stage === '日常实习' || args.stage === '暑期实习' || args.stage === '校招正式批') {
      patch.stage = args.stage;
    }
    if (!patch.target_role && !patch.stage) {
      return { ok: false, error: '至少需要提供 targetRole 或合法的 stage（日常实习/暑期实习/校招正式批）' };
    }
    const updated = await ctx.services.personas.upsert(ctx.clientId, patch);
    pendingActions.push({ type: 'refresh_persona', detail: patch });
    return { ok: true, targetRole: updated.target_role, stage: updated.stage };
  }

  if (name === 'toggle_exemplar') {
    const docId = typeof args.docId === 'string' ? args.docId.trim() : '';
    if (!docId || typeof args.isEnabled !== 'boolean') {
      return { ok: false, error: '需要提供 docId 与布尔值 isEnabled' };
    }
    const updated = await ctx.services.knowledge.toggleExemplar(ctx.clientId, docId, args.isEnabled);
    if (!updated) {
      return { ok: false, error: `未找到私有模范简历 ${docId}，请先调用 get_workspace_overview 查询真实 ID` };
    }
    clearIndexCache(`ex:${ctx.clientId}:`);
    pendingActions.push({ type: 'refresh_exemplars', detail: { docId, isEnabled: args.isEnabled } });
    return { ok: true, docId: updated.id, title: updated.doc_title, isEnabled: updated.is_enabled };
  }

  if (name === 'search_campus_jobs') {
    const rawChannel = typeof args.channelId === 'string' ? args.channelId.trim() : '';
    const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : '';
    const city = typeof args.city === 'string' ? args.city.trim() : '';
    const batch = typeof args.batch === 'string' ? args.batch.trim() : '';
    const limit = Math.max(1, Math.min(8, Number(args.limit ?? 6) || 6));

    const inferChannelFromRole = (role: string): string => {
      if (/前端|react|vue|客户端|ios|android|鸿蒙/i.test(role)) return 'frontend';
      if (/后端|java|go|golang|服务端|spring|c\+\+/i.test(role)) return 'backend';
      if (/算法|nlp|cv|推荐|机器学习/i.test(role)) return 'algo';
      if (/数据|数仓|flink|spark/i.test(role)) return 'data';
      if (/测试|测开|运维|sre/i.test(role)) return 'qa_ops';
      return 'ai';
    };
    const channelId =
      rawChannel && RADAR_CHANNELS.some((c) => c.id === rawChannel)
        ? rawChannel
        : keyword
          ? ''
          : inferChannelFromRole(defaultJobRole);

    // 0-Token 提取用户当前简历文本用于本地匹配打分
    let resumeText = defaultJobRole;
    if (runtimeContext.activeResumeModules) {
      resumeText = renderDesensitizedResumeForLlm(
        normalizeSections(runtimeContext.activeResumeModules).modules,
      ).slice(0, 2400);
    } else {
      const resumes = await ctx.services.resumes.list(ctx.clientId);
      const targetId = runtimeContext.activeResumeId || resumes[0]?.id;
      if (targetId) {
        const detail = await ctx.services.resumes.get(ctx.clientId, targetId);
        const ver = detail?.versions[detail.versions.length - 1];
        if (ver) {
          resumeText = renderDesensitizedResumeForLlm(normalizeSections(ver.sections_json).modules).slice(0, 2400);
        }
      }
    }

    let pool: RadarJobView[] = [];
    let fromCache = false;
    try {
      if (!keyword && channelId) {
        const warm = getCachedRadarJobs({ channelId, batch: batch || undefined, city: city || undefined });
        if (warm.length > 0) {
          pool = warm;
          fromCache = true;
        } else {
          const pageRes = await fetchRadarPage({
            channelId,
            batch: batch || undefined,
            city: city || undefined,
            page: 1,
          });
          pool = pageRes.items;
          fromCache = pageRes.cached;
        }
      } else {
        const pageRes = await fetchRadarPage({
          search: keyword || undefined,
          channelId: channelId || undefined,
          batch: batch || undefined,
          city: city || undefined,
          page: 1,
        });
        pool = pageRes.items;
        fromCache = pageRes.cached;
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'RATE_LIMITED') {
        const fallbackWarm = getCachedRadarJobs({
          channelId: channelId || undefined,
          batch: batch || undefined,
          city: city || undefined,
        });
        if (fallbackWarm.length > 0) {
          pool = fallbackWarm;
          fromCache = true;
        } else {
          return {
            ok: false,
            rateLimited: true,
            retryAfterSeconds: (err.detail as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds ?? 7,
            message: err.message,
          };
        }
      } else {
        return { ok: false, error: err instanceof Error ? err.message : '查询校招宝岗位失败' };
      }
    }

    const filtered = pool.filter((job) => {
      if (batch && !job.batch.includes(batch)) return false;
      if (city && !job.city.includes(city) && job.city !== '全国') return false;
      return true;
    });

    const scored = filtered
      .map((job) => {
        const match = scoreRadarJobAgainstResume(resumeText, job);
        return { job, match };
      })
      .sort((a, b) => {
        if (b.match.score !== a.match.score) return b.match.score - a.match.score;
        if (Number(b.job.jdAvailable) !== Number(a.job.jdAvailable)) {
          return Number(b.job.jdAvailable) - Number(a.job.jdAvailable);
        }
        return (b.job.publishDate || '').localeCompare(a.job.publishDate || '');
      });

    return {
      ok: true,
      source: RADAR_ATTRIBUTION,
      cached: fromCache,
      channelId: channelId || 'search',
      totalMatched: scored.length,
      items: scored.slice(0, limit).map(({ job, match }) => ({
        jobId: job.id,
        company: job.company,
        title: job.title,
        city: job.city,
        batch: job.batch,
        deadline: job.deadline || '见原帖',
        daysLeft: job.daysLeft,
        jdAvailable: job.jdAvailable,
        matchScore: match.score,
        matchedTags: match.matched.slice(0, 5),
        missingTags: match.missing.slice(0, 4),
        sourceUrl: job.sourceUrl,
      })),
    };
  }

  if (name === 'get_campus_job_detail') {
    const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
    const company = typeof args.company === 'string' ? args.company.trim() : '';
    if (!jobId) return { ok: false, error: '缺少必填参数 jobId' };
    try {
      const detail = await fetchRadarDetail(jobId, company || undefined);
      return {
        ok: true,
        source: RADAR_ATTRIBUTION,
        jobId: detail.upstreamId,
        cached: detail.cached,
        jdAvailable: detail.jdAvailable,
        jdExcerpt: detail.jdContentMd ? detail.jdContentMd.slice(0, 1200) : '',
        jdNote: detail.jdNote,
        techTags: detail.techTags,
        examInsight: detail.examInsight,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '拉取岗位详情失败' };
    }
  }

  return { ok: false, error: `未知工具：${name}` };
}

function sanitizeHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const item of raw.slice(-8)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { role?: unknown; content?: unknown };
    if (obj.role !== 'user' && obj.role !== 'assistant') continue;
    const text = typeof obj.content === 'string' ? obj.content.trim() : '';
    if (!text) continue;
    out.push({ role: obj.role, content: text.slice(0, 1200) });
  }
  return out;
}

async function* chunkToSse(text: string): AsyncIterable<string> {
  const step = 18;
  for (let i = 0; i < text.length; i += step) {
    const delta = text.slice(i, i + step);
    yield `data: ${JSON.stringify({ delta })}\n\n`;
  }
  yield 'data: [DONE]\n\n';
}

async function* runAgenticCopilotStream(input: {
  ctx: HandlerCtx;
  message: string;
  jobRole: string;
  stage: string;
  contextText: string;
  history: ChatMessage[];
  rawContext: unknown;
  runtimeContext: CopilotRuntimeContext;
  persona: unknown;
}): AsyncIterable<string> {
  const { ctx, message, jobRole, stage, contextText, history, rawContext, runtimeContext, persona } = input;
  const pendingActions: CopilotActionEvent[] = [];

  const systemMsg: ChatMessage = {
    role: 'system',
    content:
      `你是 OfferSpec 常驻面试与求职 Agent 助手（目标岗位：${jobRole}，求职阶段：${stage}）。\n` +
      '你可以主动调用工具查询用户真实工作区实时资产（当前正在编辑/选中的简历与版本、当前激活的目标 JD、当前各阶段模型配置、近期模拟面试与复盘批改结果、错题本、八股题库 RAG、面经集、用户画像与向量化进度），' +
      '并可执行受控轻操作（将错题标为已掌握/待攻克、更新求职画像、启停模范简历，以及通过 propose_resume_diff 向用户发起简历正文修改 Diff 提案）。\n' +
      '行为铁律：\n' +
      '1. 涉及用户真实资产数据（如简历内容/版本、目标 JD、当前模型、面试复盘/得分、错题数量/内容、向量化进度）时，必须先调对应工具查证，严禁臆造；\n' +
      '2. 读取简历时优先用 get_active_resume 获取当前工作台正在使用的版本；读取 JD 时用 get_active_jd；读取模型配置时用 get_current_models；读取面试与考试复盘用 get_interview_evaluations；\n' +
      '3. 当用户要求修改、重写或润色简历正文某处内容时，先调用 get_active_resume 获取 structure 里的真实 moduleKey / itemId / fieldKey / bulletIndex，再调用 propose_resume_diff 发起修改 Diff（需要改多处时可连续调用多次）；严禁声称已直接写入简历，应告知用户已在下方生成 Diff 卡片等待其点击采纳；\n' +
      '4. 回答专业八股/原理问题时，优先调用 search_bagu 检索用户题库并给出出处；\n' +
      '5. 当用户要求推荐校招/实习岗位、查询近期在招机会或某企业笔试考情时，调用 search_campus_jobs（自动结合用户当前简历算好匹配度，仅看摘要省 Token）；仅当用户追问具体某岗详情时再调 get_campus_job_detail；推荐岗位必须原样附上每条 sourceUrl 链接并在文末注明「数据来源：校招宝（https://xiaozhaobao.com.cn）」；\n' +
      '6. 执行写操作前若缺少 ID，先调查询工具拿到真实 ID 再调用写工具；未调用写工具绝不可声称已完成修改；\n' +
      '7. 不支持删除简历/错题/面经集等高危操作，若用户要求删除请引导其在对应页面确认操作；\n' +
      '8. 回答简洁直接，给清晰结论与真实数据。',
  };

  const messages: ChatMessage[] = [
    systemMsg,
    ...history,
    {
      role: 'user',
      content: `当前页面上下文：${contextText.slice(0, 800)}\n\n用户请求：${message}`,
    },
  ];

  let usedTools = false;
  let needParagraphBreak = false;

  for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
    let stepText = '';
    let stepToolCalls: ToolCallItem[] = [];
    let stepEngine: 'stub' | 'openai_compatible' = 'openai_compatible';
    let streamedInStep = false;

    try {
      if (typeof ctx.llm.chatStreamWithTools === 'function') {
        const eventStream = ctx.llm.chatStreamWithTools({
          stage: 'copilot',
          messages,
          tools: COPILOT_TOOLS,
          toolChoice: 'auto',
          meta: { kind: 'copilot', message, persona, context: rawContext },
        });
        for await (const evt of eventStream) {
          if (evt.type === 'delta' && evt.text) {
            if (needParagraphBreak) {
              yield `data: ${JSON.stringify({ delta: '\n\n' })}\n\n`;
              needParagraphBreak = false;
            }
            streamedInStep = true;
            stepText += evt.text;
            yield `data: ${JSON.stringify({ delta: evt.text })}\n\n`;
          } else if (evt.type === 'done') {
            if (evt.text && !stepText) stepText = evt.text;
            stepToolCalls = evt.toolCalls ?? [];
            stepEngine = evt.engine;
          }
        }
      } else {
        const res = await ctx.llm.chat({
          stage: 'copilot',
          messages,
          tools: COPILOT_TOOLS,
          toolChoice: 'auto',
          meta: { kind: 'copilot', message, persona, context: rawContext },
        });
        stepText = res.text || '';
        stepToolCalls = res.toolCalls ?? [];
        stepEngine = res.engine;
      }
    } catch (err) {
      // 若上游模型/中转站不支持 tools 参数（且本轮尚未吐字），首步自动降级回普通流式对话，不阻断用户提问
      if (step === 0 && !usedTools && !streamedInStep) {
        const fallbackStream = ctx.llm.chatStream({
          stage: 'copilot',
          messages: buildCopilotPrompt(
            { jobRole, mode: 'practice', context: contextText },
            message,
          ),
          meta: { kind: 'copilot', message, persona, context: rawContext },
        });
        for await (const delta of fallbackStream) {
          if (delta) yield `data: ${JSON.stringify({ delta })}\n\n`;
        }
        yield 'data: [DONE]\n\n';
        return;
      }
      throw err;
    }

    const calls = stepToolCalls.slice(0, MAX_TOOL_CALLS_PER_STEP);
    if (stepEngine === 'stub' || calls.length === 0) {
      for (const action of pendingActions) {
        yield `data: ${JSON.stringify({ action })}\n\n`;
      }
      if (!streamedInStep) {
        const finalText = stepText || '已完成处理。';
        for (let i = 0; i < finalText.length; i += 18) {
          yield `data: ${JSON.stringify({ delta: finalText.slice(i, i + 18) })}\n\n`;
        }
      }
      yield 'data: [DONE]\n\n';
      return;
    }

    usedTools = true;
    if (streamedInStep) needParagraphBreak = true;
    messages.push({
      role: 'assistant',
      content: stepText || null,
      tool_calls: calls,
    });

    for (const tc of calls) {
      const label = TOOL_LABELS[tc.function.name] ?? tc.function.name;
      const callId = tc.id || `${tc.function.name}-${step}-${Date.now()}`;
      yield `data: ${JSON.stringify({
        tool: { name: tc.function.name, label },
        tool_start: { id: callId, name: tc.function.name, label },
      })}\n\n`;
      const startedAt = Date.now();
      let toolOut: Record<string, unknown>;
      let ok = true;
      try {
        toolOut = await executeCopilotTool(ctx, tc, jobRole, pendingActions, runtimeContext);
        if (toolOut && toolOut.ok === false) ok = false;
      } catch (toolErr) {
        ok = false;
        toolOut = { ok: false, error: toolErr instanceof Error ? toolErr.message : '工具调用失败' };
      }
      const durationMs = Math.max(1, Date.now() - startedAt);
      const serialized = JSON.stringify(toolOut);
      const previewResult = serialized.length > 6000 ? `${serialized.slice(0, 6000)}…` : serialized;
      yield `data: ${JSON.stringify({
        tool_end: {
          id: callId,
          name: tc.function.name,
          label,
          durationMs,
          ok,
          result: previewResult,
        },
      })}\n\n`;
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: serialized.slice(0, 4000),
      });
    }
  }

  // 达到有界步数上限后，通知前端刷新受控写操作并流式生成最终汇总回答
  for (const action of pendingActions) {
    yield `data: ${JSON.stringify({ action })}\n\n`;
  }
  const finalStream = ctx.llm.chatStream({
    stage: 'copilot',
    messages,
    meta: { kind: 'copilot', message, persona, context: rawContext },
  });
  for await (const delta of finalStream) {
    if (delta) yield `data: ${JSON.stringify({ delta })}\n\n`;
  }
  yield 'data: [DONE]\n\n';
}

export async function chatCopilot(ctx: HandlerCtx): Promise<ApiResponse> {
  const body = readBodyObject(ctx.req.body);
  const message = requireString(body.message ?? body.question, 'message');
  const isGuide = GUIDE_RE.test(message);

  // 服务端代码级防作弊裁决：以数据库真实会话态 + 请求头双保险判定（优先于一切工具执行）
  const strictActive =
    ctx.interviewMode === 'strict' || (await ctx.services.interviews.hasActiveStrictSession(ctx.clientId));

  if (strictActive && !isGuide) {
    throw new ApiError(
      'STRICT_MODE_FORBIDDEN',
      '实战考场进行中，专业知识答疑、八股检索与资产工具已由服务端锁定；交卷后自动解锁。',
      { status: 403 },
    );
  }

  let stream: AsyncIterable<string>;
  if (isGuide) {
    stream = chunkToSse(GUIDE_REPLY);
  } else {
    const persona = await ctx.services.personas.get(ctx.clientId);
    const runtimeContext = parseRuntimeContext(body.context);
    const contextText =
      typeof body.context === 'string'
        ? body.context
        : JSON.stringify({
            tab: runtimeContext.tab,
            contextLabel: runtimeContext.contextLabel,
            activeResumeId: runtimeContext.activeResumeId,
            activeResumeTitle: runtimeContext.activeResumeTitle,
            activeVersionNo: runtimeContext.activeVersionNo,
            activeJdId: runtimeContext.activeJdId,
            activeJdTitle: runtimeContext.activeJdTitle,
            sessionId: runtimeContext.sessionId,
          });
    const history = sanitizeHistory(body.history);
    stream = runAgenticCopilotStream({
      ctx,
      message,
      jobRole: persona?.target_role || 'AI Agent 开发',
      stage: persona?.stage || '日常实习',
      contextText,
      history,
      rawContext: body.context,
      runtimeContext,
      persona,
    });
  }

  return {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
    body: null,
    stream,
  };
}
