/**
 * 知识中心 handlers：八股整块切片、混合检索、模范示例切片、面经 Skill。
 *
 * 口径：
 * - 整块存储：一道题/一个知识点 = 一行，不再按 ### 拆点（3.1）；
 * - 检索：BM25 走内存索引 + 可选向量分路，RRF 融合；岗位是硬过滤，category 只做展示分组（3.3）；
 * - Embedding 槽位不可用时平滑降级纯 BM25，并把 degraded 如实返回给前端；
 * - 写操作全部经 op_id 先插后执行，重复导入同一份文档只回放不重算。
 */

import { buildBaguIndexText, chunkBaguMarkdown } from '../_shared/bagu_chunker.ts';
import { clearIndexCache, filterByJobRole, searchHybrid, type HybridDoc } from '../_shared/hybrid_rag.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import { desensitizeText } from '../_shared/pii.ts';
import { buildSkillDistillPrompt, extractJsonObject } from '../_shared/prompts.ts';
import {
  ApiError,
  jsonOk,
  readBodyObject,
  readIntParam,
  readOpId,
  requireString,
} from '../_shared/http.ts';
import { getModuleDef } from '../_shared/resume_schema.ts';
import type { BaguChunkRow, ExemplarChunkRow, InterviewSkillRow } from '../services.ts';
import type { HandlerCtx } from '../context.ts';

function toBaguView(row: BaguChunkRow): Record<string, unknown> {
  return {
    id: row.id,
    jobRole: row.job_role,
    category: row.category,
    title: row.title,
    contentMd: row.content_md,
    sourceDoc: row.source_doc,
    storageKey: row.storage_key,
    embeddingDim: row.embedding_dim,
    embeddingReady: Array.isArray(row.embedding_json) && (row.embedding_json?.length ?? 0) > 0,
  };
}

function toExemplarView(row: ExemplarChunkRow): Record<string, unknown> {
  return {
    id: row.id,
    docTitle: row.doc_title,
    jobRole: row.job_role,
    moduleKey: row.section_type,
    moduleLabel: row.section_type === 'full_resume' ? '整份简历' : getModuleDef(row.section_type).label,
    sectionType: row.section_type,
    contentMd: row.content_md,
    tags: row.tags_json,
    storageKey: row.storage_key,
    isEnabled: row.is_enabled,
    isPublic: row.client_id === 'public',
    embeddingDim: row.embedding_dim,
    embeddingReady: Array.isArray(row.embedding_json) && (row.embedding_json?.length ?? 0) > 0,
  };
}

function toSkillView(row: InterviewSkillRow): Record<string, unknown> {
  const cfg = (row.skill_config_json ?? {}) as Record<string, unknown>;
  const projectWeight = typeof cfg.projectWeight === 'number' ? cfg.projectWeight : 60;
  const baguWeight = typeof cfg.baguWeight === 'number' ? cfg.baguWeight : 100 - projectWeight;
  return {
    id: row.id,
    name: row.name,
    company: row.company,
    jobRole: row.job_role,
    posts: Array.isArray(cfg.posts) ? cfg.posts : [],
    skillGenerated: cfg.skillGenerated === true,
    skillUpdatedAt: typeof cfg.skillUpdatedAt === 'string' ? cfg.skillUpdatedAt : undefined,
    projectWeight,
    baguWeight,
    styleTone: typeof cfg.styleTone === 'string' ? cfg.styleTone : '',
    followupRules: Array.isArray(cfg.followupRules) ? cfg.followupRules : [],
    hotTopics: Array.isArray(cfg.hotTopics) ? cfg.hotTopics : [],
    questionExamples: Array.isArray(cfg.questionExamples) ? cfg.questionExamples : [],
    rawExcerpt: row.raw_content_md.slice(0, 1200),
    rawContentMd: row.raw_content_md,
    skillConfig: row.skill_config_json,
    storageKey: row.storage_key,
  };
}

function rowToHybridDoc(row: BaguChunkRow): HybridDoc {
  return {
    id: row.id,
    clientId: row.client_id,
    jobRole: row.job_role,
    category: row.category,
    title: row.title,
    contentMd: row.content_md,
    embedding: row.embedding_json ?? null,
    embeddingDim: row.embedding_dim ?? null,
  };
}

export async function listBagu(ctx: HandlerCtx): Promise<unknown> {
  const jobRole = ctx.req.query.job_role && ctx.req.query.job_role !== '全部' ? ctx.req.query.job_role : undefined;
  const category = ctx.req.query.category && ctx.req.query.category !== '全部' ? ctx.req.query.category : undefined;
  const limit = readIntParam(ctx.req.query.limit, 50, 1, 500);
  const offset = readIntParam(ctx.req.query.offset, 0, 0, 1_000_000);

  const { rows, total } = await ctx.services.knowledge.listBagu({
    clientId: ctx.clientId,
    jobRole,
    category,
    limit,
    offset,
  });

  return {
    items: rows.map(toBaguView),
    total,
    limit,
    offset,
    facets: await ctx.services.knowledge.baguFacets(ctx.clientId),
  };
}

export async function baguFacets(ctx: HandlerCtx): Promise<unknown> {
  const facets = await ctx.services.knowledge.baguFacets(ctx.clientId);
  return { ...facets, embeddingBackfillPending: facets.total - facets.embeddingReady };
}

export async function getBagu(ctx: HandlerCtx): Promise<unknown> {
  const row = await ctx.services.knowledge.getBagu(ctx.clientId, ctx.req.params.id);
  if (!row) throw new ApiError('NOT_FOUND', `切片 ${ctx.req.params.id} 不存在或不属于该工作区`);
  return { item: toBaguView(row) };
}

export async function searchBagu(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const query = requireString(body.query, 'query');
  const jobRole = typeof body.job_role === 'string' && body.job_role ? body.job_role : ctx.req.query.job_role || '';
  const topK = readIntParam(
    body.top_k === undefined ? undefined : String(body.top_k),
    5,
    1,
    50,
  );

  if (!jobRole) {
    throw new ApiError('VALIDATION_FAILED', '检索必须指定 job_role：岗位缺失时后端会零召回，不如直接报错', {
      detail: { field: 'job_role' },
    });
  }

  const withEmbeddings = ctx.llm.canEmbed();
  const rows = await ctx.services.knowledge.listBaguForSearch({
    clientId: ctx.clientId,
    jobRole,
    withEmbeddings,
  });
  const corpus = filterByJobRole(rows.map(rowToHybridDoc), jobRole);
  const rowById = new Map(rows.map((row) => [row.id, row]));

  let queryEmbedding: number[] | null = null;
  let embeddingNote: string | null = null;
  if (withEmbeddings) {
    try {
      const embed = await ctx.llm.embed({ inputs: [query] });
      if (embed.vectors && embed.vectors.length > 0) queryEmbedding = embed.vectors[0];
      else embeddingNote = 'Embedding 槽位未配置或返回空向量，本次为纯 BM25 检索';
    } catch (err) {
      embeddingNote = `向量查询降级为纯 BM25：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // 缓存键必须携带 clientId，防止不同工作区的私有八股在进程内缓存串租户
  const result = searchHybrid({
    corpus,
    corpusKey: `bagu:${ctx.clientId}:${jobRole}:${withEmbeddings ? 'v' : 'b'}`,
    query,
    queryEmbedding,
    topK,
  });

  const hits = result.hits
    .map((hit) => {
      const row = rowById.get(hit.doc.id);
      if (!row) return null;
      return {
        ...toBaguView(row),
        score: Number(hit.score.toFixed(6)),
        bm25Score: Number(hit.bm25Score.toFixed(4)),
        vectorScore: hit.vectorScore === null ? null : Number(hit.vectorScore.toFixed(6)),
        matchedTerms: hit.matchedTerms,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  return {
    query,
    jobRole,
    hits,
    engine: result.engine,
    degraded: result.degraded,
    candidateCount: result.candidateCount,
    scannedCount: result.scannedCount,
    prefiltered: result.prefiltered,
    embeddingNote,
  };
}

export async function importBagu(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const jobRole = requireString(body.job_role ?? body.jobRole, 'job_role');
  const sourceDoc = requireString(body.source_doc ?? body.sourceDoc, 'source_doc');
  const markdown = requireString(body.markdown, 'markdown');
  const storageKey = typeof body.storage_key === 'string' ? body.storage_key : null;
  const defaultCategory = typeof body.default_category === 'string' ? body.default_category : undefined;

  const records = chunkBaguMarkdown(markdown, {
    jobRole,
    sourceDoc,
    clientId: ctx.clientId,
    storageKey,
    defaultCategory,
  });
  if (records.length === 0) {
    throw new ApiError('VALIDATION_FAILED', '整块切片结果为空：文档需要 ## 分类 + ### 或 **Q\\d+：** 题目结构', {
      detail: { sourceDoc },
    });
  }

  const rows: BaguChunkRow[] = records.map((r) => ({
    id: r.id,
    client_id: r.client_id,
    job_role: r.job_role,
    category: r.category,
    title: r.title,
    content_md: r.content_md,
    source_doc: r.source_doc,
    storage_key: r.storage_key,
    embedding_json: null,
    embedding_dim: null,
  }));

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('bagu-import', ctx.clientId, sourceDoc, markdown.length);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'bagu.import' },
    async () => {
      const inserted = await ctx.services.knowledge.insertBaguChunks(rows);
      clearIndexCache(`bagu:${ctx.clientId}:`);
      return {
        op_id: opId,
        sourceDoc,
        jobRole,
        chunkCount: inserted,
        items: rows.map(toBaguView),
        categories: [...new Set(rows.map((r) => r.category))],
        embeddingBackfilled: false,
      };
    },
  );

  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function deleteBagu(ctx: HandlerCtx): Promise<unknown> {
  const deleted = await ctx.services.knowledge.softDeleteBagu(ctx.clientId, ctx.req.params.id);
  if (!deleted) {
    throw new ApiError('NOT_FOUND', `切片 ${ctx.req.params.id} 不存在或属于公共只读种子，不可删除`);
  }
  clearIndexCache(`bagu:${ctx.clientId}:`);
  return { deleted: true, id: ctx.req.params.id };
}

export async function listExemplars(ctx: HandlerCtx): Promise<unknown> {
  const enabledOnly = ctx.req.query.enabled_only === 'true';
  const rows = await ctx.services.knowledge.listExemplar({
    clientId: ctx.clientId,
    jobRole: ctx.req.query.job_role || undefined,
    sectionType: ctx.req.query.section_type || undefined,
    enabledOnly,
  });
  return {
    items: rows.map(toExemplarView),
    total: rows.length,
  };
}

export async function importExemplars(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const rawItems = Array.isArray(body.items) ? body.items : [body];
  const rows: ExemplarChunkRow[] = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const docTitle = requireString(item.doc_title ?? item.docTitle, 'doc_title');
    const jobRole = requireString(item.job_role ?? item.jobRole, 'job_role');
    const sectionType = requireString(item.section_type ?? item.moduleKey, 'section_type');
    const rawContentMd = requireString(item.content_md ?? item.contentMd, 'content_md');
    const contentMd = desensitizeText(rawContentMd, { maskHeadingName: true }).text;
    const tags = Array.isArray(item.tags)
      ? item.tags.filter((t): t is string => typeof t === 'string')
      : [];
    rows.push({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : ctx.services.newId('ex'),
      client_id: ctx.clientId,
      doc_title: docTitle,
      job_role: jobRole,
      section_type: sectionType,
      content_md: contentMd,
      tags_json: tags,
      storage_key: typeof item.storage_key === 'string' ? item.storage_key : null,
      embedding_json: null,
      embedding_dim: null,
      is_enabled: item.is_enabled !== false && item.isEnabled !== false,
    });
  }

  if (rows.length === 0) {
    throw new ApiError('VALIDATION_FAILED', '未提供可导入的模范简历切片');
  }

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('exemplar-import', ctx.clientId, rows[0].doc_title, rows.length);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'exemplar.import' },
    async () => {
      const written = await ctx.services.knowledge.insertExemplarChunks(rows);
      clearIndexCache(`ex:${ctx.clientId}:`);
      return { op_id: opId, written, items: rows.map(toExemplarView) };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function toggleExemplar(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const raw = body.isEnabled ?? body.is_enabled;
  if (typeof raw !== 'boolean') {
    throw new ApiError('VALIDATION_FAILED', 'isEnabled 必须是布尔值', { detail: { field: 'isEnabled' } });
  }
  const updated = await ctx.services.knowledge.toggleExemplar(ctx.clientId, ctx.req.params.id, raw);
  if (!updated) {
    throw new ApiError('NOT_FOUND', `模范切片 ${ctx.req.params.id} 不存在或属于公共只读种子，不可修改`);
  }
  clearIndexCache(`ex:${ctx.clientId}:`);
  return { item: toExemplarView(updated) };
}

export async function deleteExemplar(ctx: HandlerCtx): Promise<unknown> {
  const deleted = await ctx.services.knowledge.softDeleteExemplar(ctx.clientId, ctx.req.params.id);
  if (!deleted) {
    throw new ApiError('NOT_FOUND', `模范切片 ${ctx.req.params.id} 不存在或属于公共只读种子，不可删除`);
  }
  clearIndexCache(`ex:${ctx.clientId}:`);
  return { deleted: true, id: ctx.req.params.id };
}

export async function listSkills(ctx: HandlerCtx): Promise<unknown> {
  const rows = await ctx.services.knowledge.listSkills({
    clientId: ctx.clientId,
    jobRole: ctx.req.query.job_role || undefined,
  });
  return {
    items: rows.map(toSkillView),
    total: rows.length,
  };
}

export async function createSkill(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const name = requireString(body.name, 'name');
  const company = typeof body.company === 'string' && body.company.trim() ? body.company.trim() : name;
  const jobRole = requireString(body.job_role ?? body.jobRole, 'job_role');
  const rawContentMd =
    typeof (body.raw_content_md ?? body.rawContentMd ?? body.rawExcerpt) === 'string'
      ? String(body.raw_content_md ?? body.rawContentMd ?? body.rawExcerpt)
      : '';
  const explicitId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : null;

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('skill-create', ctx.clientId, explicitId ?? company, name);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'skill.create' },
    async () => {
      const skillConfig =
        body.skill_config && typeof body.skill_config === 'object'
          ? (body.skill_config as Record<string, unknown>)
          : {
              posts: Array.isArray(body.posts) ? body.posts : [],
              skillGenerated: body.skillGenerated === true,
              skillUpdatedAt: typeof body.skillUpdatedAt === 'string' ? body.skillUpdatedAt : undefined,
              projectWeight: typeof body.projectWeight === 'number' ? body.projectWeight : 60,
              baguWeight: typeof body.baguWeight === 'number' ? body.baguWeight : 40,
              styleTone: typeof body.styleTone === 'string' ? body.styleTone : '',
              followupRules: Array.isArray(body.followupRules) ? body.followupRules : [],
              hotTopics: Array.isArray(body.hotTopics) ? body.hotTopics : [],
            };
      const row: InterviewSkillRow = {
        id: explicitId ?? ctx.services.newId('skill'),
        client_id: ctx.clientId,
        name,
        company,
        job_role: jobRole,
        raw_content_md: rawContentMd,
        skill_config_json: skillConfig,
        storage_key: typeof body.storage_key === 'string' ? body.storage_key : null,
      };
      await ctx.services.knowledge.insertSkill(row);
      return { item: toSkillView(row), created: true, op_id: opId };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function updateSkill(ctx: HandlerCtx): Promise<unknown> {
  const skillId = ctx.req.params.id;
  const body = readBodyObject(ctx.req.body);
  const name = requireString(body.name, 'name');
  const company = typeof body.company === 'string' && body.company.trim() ? body.company.trim() : name;
  const jobRole = requireString(body.job_role ?? body.jobRole, 'job_role');
  const rawContentMd =
    typeof (body.raw_content_md ?? body.rawContentMd ?? body.rawExcerpt) === 'string'
      ? String(body.raw_content_md ?? body.rawContentMd ?? body.rawExcerpt)
      : '';
  const skillConfig =
    body.skill_config && typeof body.skill_config === 'object'
      ? (body.skill_config as Record<string, unknown>)
      : {
          posts: Array.isArray(body.posts) ? body.posts : [],
          skillGenerated: body.skillGenerated === true,
          skillUpdatedAt: typeof body.skillUpdatedAt === 'string' ? body.skillUpdatedAt : undefined,
          projectWeight: typeof body.projectWeight === 'number' ? body.projectWeight : 60,
          baguWeight: typeof body.baguWeight === 'number' ? body.baguWeight : 40,
          styleTone: typeof body.styleTone === 'string' ? body.styleTone : '',
          followupRules: Array.isArray(body.followupRules) ? body.followupRules : [],
          hotTopics: Array.isArray(body.hotTopics) ? body.hotTopics : [],
        };

  const row: InterviewSkillRow = {
    id: skillId,
    client_id: ctx.clientId,
    name,
    company,
    job_role: jobRole,
    raw_content_md: rawContentMd,
    skill_config_json: skillConfig,
    storage_key: typeof body.storage_key === 'string' ? body.storage_key : null,
  };
  await ctx.services.knowledge.insertSkill(row);
  return { item: toSkillView(row), updated: true };
}

export async function distillSkill(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const name = requireString(body.name, 'name');
  const company = typeof body.company === 'string' && body.company.trim() ? body.company.trim() : name;
  const jobRole = requireString(body.job_role ?? body.jobRole, 'job_role');
  const postsMd = requireString(body.postsMd ?? body.rawContentMd, 'postsMd');

  const res = await ctx.llm.chat({
    stage: 'resume_analysis',
    jsonMode: true,
    messages: buildSkillDistillPrompt({ name, company, jobRole, postsMd }),
    meta: { kind: 'skill_distill', name, company, jobRole },
  });

  const parsed = (extractJsonObject(res.text) ?? {}) as Record<string, unknown>;
  const rawProject = Number(parsed.projectWeight);
  const projectWeight =
    Number.isFinite(rawProject) && rawProject >= 0 && rawProject <= 100 ? Math.round(rawProject) : 60;
  const baguWeight = 100 - projectWeight;
  const styleTone =
    typeof parsed.styleTone === 'string' && parsed.styleTone.trim()
      ? parsed.styleTone.trim()
      : '深挖项目架构权衡与底层原理';
  const followupRules = Array.isArray(parsed.followupRules)
    ? parsed.followupRules.map((r) => String(r).trim()).filter(Boolean).slice(0, 6)
    : [];
  const hotTopics = Array.isArray(parsed.hotTopics)
    ? parsed.hotTopics.map((t) => String(t).trim()).filter(Boolean).slice(0, 10)
    : [];
  const questionExamples = Array.isArray(parsed.questionExamples)
    ? parsed.questionExamples.map((e) => String(e).trim()).filter(Boolean).slice(0, 6)
    : [];

  return {
    skill: {
      projectWeight,
      baguWeight,
      styleTone,
      followupRules,
      hotTopics,
      questionExamples,
    },
    engine: res.engine,
    model: res.model,
  };
}

export async function getEmbeddingsStatus(ctx: HandlerCtx): Promise<unknown> {
  const stats = await ctx.services.knowledge.embeddingStats(ctx.clientId);
  const resolved = ctx.llm.resolve('embedding');
  return {
    ...stats,
    embeddingReadyForSync: ctx.llm.canEmbed(),
    configuredModel: resolved.model || '',
    configuredBaseUrl: resolved.baseUrl || '',
  };
}

/** 连接向量模型后，统一将所有待向量化的文本切片（八股 + 模范简历切片）批量向量化落库 */
export async function syncEmbeddings(ctx: HandlerCtx): Promise<unknown> {
  if (!ctx.llm.canEmbed()) {
    throw new ApiError(
      'LLM_CONFIG_INVALID',
      '尚未连接可用的向量模型（Embedding）：请先在「模型配置」中绑定本地或云端向量模型后再执行统一向量化',
      { status: 400 },
    );
  }

  const body = readBodyObject(ctx.req.body);
  const force = body.force === true;
  const scope = body.scope === 'bagu' || body.scope === 'exemplars' ? body.scope : 'all';
  const rawLimit = Number(body.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 0;
  const afterBaguId = typeof body.afterBaguId === 'string' && body.afterBaguId.trim() ? body.afterBaguId.trim() : undefined;
  const afterExemplarId =
    typeof body.afterExemplarId === 'string' && body.afterExemplarId.trim() ? body.afterExemplarId.trim() : undefined;
  const batchSize = 32;

  let pendingBagu =
    scope === 'all' || scope === 'bagu'
      ? await ctx.services.knowledge.listBaguPendingEmbedding(ctx.clientId, force, {
          limit: limit > 0 ? limit + 1 : undefined,
          afterId: afterBaguId,
        })
      : [];

  let hasMoreBagu = false;
  if (limit > 0 && pendingBagu.length > limit) {
    pendingBagu = pendingBagu.slice(0, limit);
    hasMoreBagu = true;
  }

  const remainingForExemplars = limit > 0 ? Math.max(0, limit - pendingBagu.length) : 0;
  let pendingExemplars =
    (scope === 'all' || scope === 'exemplars') && (limit === 0 || remainingForExemplars > 0)
      ? await ctx.services.knowledge.listExemplarPendingEmbedding(ctx.clientId, force, {
          limit: limit > 0 ? remainingForExemplars + 1 : undefined,
          afterId: afterExemplarId,
        })
      : [];

  let hasMoreExemplars = false;
  if (limit > 0 && pendingExemplars.length > remainingForExemplars) {
    pendingExemplars = pendingExemplars.slice(0, remainingForExemplars);
    hasMoreExemplars = true;
  }

  // 若本轮刚好把八股最后一批消费完且 scope === 'all'，仍需检查是否还有未向量化的模范切片
  let hasMore = hasMoreBagu || hasMoreExemplars;
  if (limit > 0 && !hasMore && scope === 'all' && remainingForExemplars === 0) {
    const peekEx = await ctx.services.knowledge.listExemplarPendingEmbedding(ctx.clientId, force, {
      limit: 1,
      afterId: afterExemplarId,
    });
    if (peekEx.length > 0) hasMore = true;
  }

  let processedBagu = 0;
  let processedExemplars = 0;
  let lastDim = 0;
  let usedEngine = '';
  let usedModel = '';

  for (let i = 0; i < pendingBagu.length; i += batchSize) {
    const batch = pendingBagu.slice(i, i + batchSize);
    const inputs = batch.map((row) =>
      buildBaguIndexText({
        title: row.title,
        content_md: row.content_md,
        category: row.category,
      }).slice(0, 2000),
    );
    const embedRes = await ctx.llm.embed({ inputs, timeoutMs: 180_000 });
    if (!embedRes.vectors || embedRes.vectors.length !== batch.length) {
      throw new ApiError('LLM_UPSTREAM_ERROR', '向量模型返回空结果或条数不匹配，统一向量化中断', { status: 502 });
    }
    usedEngine = embedRes.engine;
    usedModel = embedRes.model;
    const batchUpdates = batch.map((row, j) => {
      const vec = embedRes.vectors![j];
      lastDim = vec.length;
      return { clientId: row.client_id, id: row.id, vector: vec, dim: vec.length };
    });
    if (ctx.services.knowledge.setBaguEmbeddingsBatch) {
      await ctx.services.knowledge.setBaguEmbeddingsBatch(batchUpdates);
    } else {
      for (const item of batchUpdates) {
        await ctx.services.knowledge.setBaguEmbedding(item.clientId, item.id, item.vector, item.dim);
      }
    }
    processedBagu += batch.length;
  }

  for (let i = 0; i < pendingExemplars.length; i += batchSize) {
    const batch = pendingExemplars.slice(i, i + batchSize);
    const inputs = batch.map((row) =>
      [
        row.doc_title,
        row.job_role ? `岗位：${row.job_role}` : '',
        `模块：${row.section_type}`,
        row.tags_json?.length ? `标签：${row.tags_json.join('、')}` : '',
        row.content_md,
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 2000),
    );
    const embedRes = await ctx.llm.embed({ inputs, timeoutMs: 180_000 });
    if (!embedRes.vectors || embedRes.vectors.length !== batch.length) {
      throw new ApiError('LLM_UPSTREAM_ERROR', '向量模型返回空结果或条数不匹配，模范切片向量化中断', { status: 502 });
    }
    usedEngine = embedRes.engine;
    usedModel = embedRes.model;
    const batchUpdates = batch.map((row, j) => {
      const vec = embedRes.vectors![j];
      lastDim = vec.length;
      return { clientId: row.client_id, id: row.id, vector: vec, dim: vec.length };
    });
    if (ctx.services.knowledge.setExemplarEmbeddingsBatch) {
      await ctx.services.knowledge.setExemplarEmbeddingsBatch(batchUpdates);
    } else {
      for (const item of batchUpdates) {
        await ctx.services.knowledge.setExemplarEmbedding(item.clientId, item.id, item.vector, item.dim);
      }
    }
    processedExemplars += batch.length;
  }

  if (processedBagu > 0 || processedExemplars > 0) {
    clearIndexCache();
  }

  const nextCursor = {
    baguId: pendingBagu.length > 0 ? pendingBagu[pendingBagu.length - 1].id : afterBaguId,
    exemplarId: pendingExemplars.length > 0 ? pendingExemplars[pendingExemplars.length - 1].id : afterExemplarId,
  };

  const stats = await ctx.services.knowledge.embeddingStats(ctx.clientId);
  return {
    ok: true,
    force,
    scope,
    processedBagu,
    processedExemplars,
    processedTotal: processedBagu + processedExemplars,
    hasMore,
    nextCursor,
    dim: lastDim || stats.dims[0] || 0,
    engine: usedEngine || 'unknown',
    model: usedModel || ctx.llm.resolve('embedding').model,
    stats,
  };
}

export async function deleteSkill(ctx: HandlerCtx): Promise<unknown> {
  const deleted = await ctx.services.knowledge.softDeleteSkill(ctx.clientId, ctx.req.params.id);
  if (!deleted) {
    throw new ApiError('NOT_FOUND', `面经策略 ${ctx.req.params.id} 不存在或属于公共只读种子，不可删除`);
  }
  return { deleted: true, id: ctx.req.params.id };
}
