/**
 * 简历六模块真源、版本链表与双阶分析 handlers（先整体后分块，防 Serverless 超时）。
 */

import { ApiError, jsonOk, readBodyObject, readOpId, requireString } from '../_shared/http.ts';
import { searchHybrid } from '../_shared/hybrid_rag.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import { desensitizeText, renderDesensitizedResumeForLlm } from '../_shared/pii.ts';
import { buildResumeAnalysisPrompt, buildResumeExtractPrompt, extractJsonObject } from '../_shared/prompts.ts';
import {
  findEntry,
  getModuleDef,
  hasEntryContent,
  normalizeSections,
  renderEntryMarkdown,
  renderResumeContentMd,
  type ResumeEntry,
  type ResumeModules,
} from '../_shared/resume_schema.ts';
import type { HandlerCtx } from '../context.ts';
import type { ResumeVersionRow } from '../services.ts';

function toVersionView(v: ResumeVersionRow) {
  return {
    id: v.id,
    resumeId: v.resume_id,
    versionNo: v.version_no,
    parentVersionId: v.parent_version_id,
    label: `v${v.version_no} ${v.change_summary ? v.change_summary.slice(0, 12) : '版本'}`,
    contentMd: v.content_md,
    modules: v.sections_json,
    analysisMode: v.analysis_mode,
    targetJdText: v.target_jd_text,
    usedExemplarRag: v.used_exemplar_rag,
    lastAnalysisReport: v.last_analysis_report_json,
    changeSummary: v.change_summary ?? '',
    createdAt: v.created_at,
  };
}

export async function listResumes(ctx: HandlerCtx): Promise<unknown> {
  const rows = await ctx.services.resumes.list(ctx.clientId);
  return {
    items: rows.map((r) => ({
      id: r.id,
      title: r.title,
      currentVersionId: r.current_version_id,
      sourceStorageKey: r.source_storage_key,
      createdAt: r.created_at,
    })),
    total: rows.length,
  };
}

export async function getResume(ctx: HandlerCtx): Promise<unknown> {
  const found = await ctx.services.resumes.get(ctx.clientId, ctx.req.params.id);
  if (!found) throw new ApiError('NOT_FOUND', `简历 ${ctx.req.params.id} 不存在`);
  return {
    resume: {
      id: found.resume.id,
      title: found.resume.title,
      currentVersionId: found.resume.current_version_id,
      createdAt: found.resume.created_at,
    },
    versions: found.versions.map(toVersionView),
  };
}

export async function createResume(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const title = requireString(body.title, 'title');
  const rawSections = (body.modules ?? body.sections_json) as ResumeModules | undefined;
  const { modules, issues } = normalizeSections(rawSections);
  const contentMd = renderResumeContentMd(modules);
  const changeSummary = typeof body.changeSummary === 'string' ? body.changeSummary : '初始导入 v1';

  const opId = readOpId(ctx.req.headers, body) || deterministicOpId('resume-create', ctx.clientId, title);
  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'resume.create' },
    async () => {
      const resumeId = ctx.services.newId('res');
      const versionId = ctx.services.newId('ver');
      const created = await ctx.services.resumes.createWithV1({
        resume: {
          id: resumeId,
          client_id: ctx.clientId,
          title,
          source_storage_key: typeof body.source_storage_key === 'string' ? body.source_storage_key : null,
        },
        version: {
          id: versionId,
          client_id: ctx.clientId,
          resume_id: resumeId,
          parent_version_id: null,
          content_md: contentMd,
          sections_json: modules,
          analysis_mode: null,
          target_jd_text: null,
          used_exemplar_rag: false,
          last_analysis_report_json: null,
          change_summary: changeSummary,
        },
      });
      return {
        resume: created.resume,
        version: toVersionView(created.version),
        issues,
        op_id: opId,
      };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function createResumeVersion(ctx: HandlerCtx): Promise<unknown> {
  const resumeId = ctx.req.params.id;
  const found = await ctx.services.resumes.get(ctx.clientId, resumeId);
  if (!found) throw new ApiError('NOT_FOUND', `简历 ${resumeId} 不存在`);

  const body = readBodyObject(ctx.req.body);
  const { modules, issues } = normalizeSections((body.modules ?? body.sections_json) as ResumeModules | undefined);
  const contentMd = renderResumeContentMd(modules);
  const changeSummary =
    typeof (body.changeSummary ?? body.change_summary) === 'string'
      ? String(body.changeSummary ?? body.change_summary)
      : '采纳修改建议';
  const parentVersionId =
    typeof (body.parentVersionId ?? body.parent_version_id) === 'string'
      ? String(body.parentVersionId ?? body.parent_version_id)
      : found.resume.current_version_id;

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('resume-ver', ctx.clientId, resumeId, found.versions.length, contentMd.length);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'resume.version' },
    async () => {
      const version = await ctx.services.resumes.appendVersion({
        id: ctx.services.newId('ver'),
        client_id: ctx.clientId,
        resume_id: resumeId,
        parent_version_id: parentVersionId,
        content_md: contentMd,
        sections_json: modules,
        analysis_mode: typeof body.analysisMode === 'string' ? body.analysisMode : null,
        target_jd_text: typeof body.targetJdText === 'string' ? body.targetJdText : null,
        used_exemplar_rag: Boolean(body.usedExemplarRag),
        last_analysis_report_json: body.report ?? null,
        change_summary: changeSummary,
      });
      return { version: toVersionView(version), issues, op_id: opId };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function renameResume(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const title = requireString(body.title, 'title');
  const updated = await ctx.services.resumes.rename(ctx.clientId, ctx.req.params.id, title);
  if (!updated) throw new ApiError('NOT_FOUND', `简历 ${ctx.req.params.id} 不存在`);
  return {
    resume: {
      id: updated.id,
      title: updated.title,
      currentVersionId: updated.current_version_id,
      createdAt: updated.created_at,
    },
  };
}

export async function deleteResume(ctx: HandlerCtx): Promise<unknown> {
  const deleted = await ctx.services.resumes.softDelete(ctx.clientId, ctx.req.params.id);
  if (!deleted) throw new ApiError('NOT_FOUND', `简历 ${ctx.req.params.id} 不存在`);
  return { deleted: true, id: ctx.req.params.id };
}

export async function deleteResumeVersion(ctx: HandlerCtx): Promise<unknown> {
  const { id: resumeId, vid: versionId } = ctx.req.params;
  if (!ctx.services.resumes.softDeleteVersion) {
    throw new ApiError('INTERNAL_ERROR', '当前存储未实现版本删除能力');
  }
  const res = await ctx.services.resumes.softDeleteVersion(ctx.clientId, resumeId, versionId);
  if (!res.deleted) {
    if (res.reason === 'last_version') {
      throw new ApiError('VALIDATION_FAILED', '每份简历至少需保留 1 个版本，无法删除最后一个版本', { status: 400 });
    }
    throw new ApiError('NOT_FOUND', `简历版本 ${versionId} 不存在`);
  }
  return {
    deleted: true,
    resumeId,
    versionId,
    nextCurrentVersionId: res.nextCurrentVersionId ?? null,
  };
}

export async function updateResumeVersion(ctx: HandlerCtx): Promise<unknown> {
  const { id: resumeId, vid: versionId } = ctx.req.params;
  const body = readBodyObject(ctx.req.body);
  const patch: {
    sections_json?: ResumeModules;
    content_md?: string;
    last_analysis_report_json?: unknown | null;
    analysis_mode?: string | null;
    target_jd_text?: string | null;
    used_exemplar_rag?: boolean;
  } = {};

  if (body.modules !== undefined || body.sections_json !== undefined) {
    const { modules } = normalizeSections((body.modules ?? body.sections_json) as ResumeModules | undefined);
    patch.sections_json = modules;
    patch.content_md = renderResumeContentMd(modules);
  }
  if (body.lastAnalysisReport !== undefined || body.report !== undefined) {
    patch.last_analysis_report_json = body.lastAnalysisReport ?? body.report ?? null;
  }
  if (typeof body.analysisMode === 'string') patch.analysis_mode = body.analysisMode;
  if (typeof body.targetJdText === 'string') patch.target_jd_text = body.targetJdText;
  if (typeof body.usedExemplarRag === 'boolean') patch.used_exemplar_rag = body.usedExemplarRag;

  const updated = await ctx.services.resumes.updateVersion(ctx.clientId, resumeId, versionId, patch);
  if (!updated) throw new ApiError('NOT_FOUND', `简历版本 ${versionId} 不存在`);
  return { version: toVersionView(updated) };
}

/** 简历 .md → 六模块抽取兜底：LLM 解析失败或无有效条目时把原文完整落入 extras，不静默丢内容 */
export function normalizeExtractedModules(
  rawText: string,
  sourceMarkdown: string,
): { modules: ResumeModules; fallbackToExtras: boolean; issues: Array<{ path: string; message: string }> } {
  const parsed = extractJsonObject(rawText);
  if (parsed && typeof parsed === 'object') {
    const normalized = normalizeSections(parsed);
    const hasMeaningfulEntry = normalized.modules.modules.some((m) =>
      m.entries.some((entry) => hasEntryContent(entry)),
    );
    if (hasMeaningfulEntry) {
      // 模型给出的空模块（如无内容的附加信息）不占用编辑器位置，用户可在「管理模块」手动开启
      for (const state of normalized.modules.modules) {
        if (state.moduleKey !== 'basic_info' && !state.entries.some((entry) => hasEntryContent(entry))) {
          state.enabled = false;
        }
      }
      return { modules: normalized.modules, fallbackToExtras: false, issues: normalized.issues };
    }
  }
  const fallback = normalizeSections({
    schemaVersion: 2,
    modules: [
      {
        moduleKey: 'extras',
        enabled: true,
        entries: [
          {
            id: 'extras-fallback-1',
            moduleKey: 'extras',
            title: '需人工归类（原始导入内容）',
            fields: {
              content: `【需人工归类】\n${sourceMarkdown.trim()}`,
            },
          },
        ],
      },
    ],
  });
  return {
    modules: fallback.modules,
    fallbackToExtras: true,
    issues: [{ path: 'extras', message: '结构化抽取失败，已将原文完整落入「附加信息」待人工归类' }],
  };
}

export async function extractResumeModules(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const markdown = requireString(body.markdown, 'markdown');
  const res = await ctx.llm.chat({
    stage: 'resume_analysis',
    jsonMode: true,
    timeoutMs: 60_000,
    messages: buildResumeExtractPrompt(markdown),
    meta: { kind: 'extract', markdown },
  });
  const extracted = normalizeExtractedModules(res.text, markdown);
  return {
    modules: extracted.modules,
    contentMd: renderResumeContentMd(extracted.modules),
    fallbackToExtras: extracted.fallbackToExtras,
    issues: extracted.issues,
    engine: res.engine,
    model: res.model,
  };
}

export async function analyzeResumeGlobal(ctx: HandlerCtx): Promise<unknown> {
  const found = await ctx.services.resumes.get(ctx.clientId, ctx.req.params.id);
  if (!found) throw new ApiError('NOT_FOUND', `简历 ${ctx.req.params.id} 不存在`);

  const body = readBodyObject(ctx.req.body);
  const versionId = typeof body.versionId === 'string' ? body.versionId : found.resume.current_version_id;
  const ver = found.versions.find((v) => v.id === versionId) ?? found.versions[found.versions.length - 1];
  if (!ver) throw new ApiError('NOT_FOUND', '简历尚无可用版本');

  const mode = body.analysisMode === 'jd_targeted' ? 'jd_targeted' : 'general';
  const jdId = typeof body.jdId === 'string' ? body.jdId : null;
  const jd = jdId ? await ctx.services.targetJds.get(ctx.clientId, jdId) : null;
  const jdText =
    jd?.content_md ?? (typeof body.targetJdText === 'string' && body.targetJdText.trim() ? body.targetJdText : undefined);
  const persona = await ctx.services.personas.get(ctx.clientId);

  const res = await ctx.llm.chat({
    stage: 'resume_analysis',
    jsonMode: true,
    maxTokens: 1600,
    timeoutMs: 120_000,
    messages: buildResumeAnalysisPrompt({
      scope: 'global',
      contentMd: renderDesensitizedResumeForLlm(ver.sections_json),
      targetRole: persona?.target_role ?? 'AI Agent 开发',
      stage: persona?.stage,
      jobRole: jd?.job_role,
      jdText,
      mode,
    }),
    meta: { kind: 'global', version: ver, mode, jd },
  });

  const parsed = extractJsonObject(res.text);
  return {
    versionId: ver.id,
    mode,
    engine: res.engine,
    model: res.model,
    report: parsed ?? { rawText: res.text },
  };
}

function buildEntryFieldsPayload(moduleKey: string, entry: ResumeEntry | null) {
  if (!entry) return [];
  const def = getModuleDef(moduleKey);
  const labelMap = new Map(def.fields.map((f) => [f.key, f.label]));
  return Object.entries(entry.fields).map(([key, value]) => ({
    key,
    label: labelMap.get(key) ?? key,
    value: String(value ?? ''),
  }));
}

function splitBulletLines(raw: string): string[] {
  if (!raw) return [];
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[-•*]\s*/, '').trim())
    .filter(Boolean);
}

/** 匹配「第 N 条」或「亮点 N」类描述，将汇总 reasons 尽量精确归属到对应亮点 */
function matchReasonForBullet(
  bulletIdx: number,
  bulletReasonsMap: Map<number, string>,
  fallbackReasons: string[],
): string[] {
  const direct = bulletReasonsMap.get(bulletIdx);
  if (direct) return [direct];
  const n = bulletIdx + 1;
  const matched = fallbackReasons.filter((r) =>
    new RegExp(`(?:第\\s*${n}\\s*[条点行]|亮点\\s*${n}|#${n}\\b)`).test(r),
  );
  if (matched.length > 0) return matched;
  return fallbackReasons.length > 0 ? [fallbackReasons[0]] : ['模型针对当前亮点给出改写建议'];
}

export interface SplitSuggestionItem {
  id: string;
  moduleKey: string;
  moduleLabel: string;
  itemId: string;
  itemTitle: string;
  originalMd: string;
  suggestedMd: string;
  fieldPatches: Array<{
    fieldKey: string;
    fieldLabel: string;
    originalValue: string;
    suggestedValue: string;
    bulletIndex?: number;
  }>;
  reasons: string[];
  riskWarnings: string[];
  exemplarRefs: Array<{ id: string; title: string; excerpt: string }>;
  status: 'pending';
}

/**
 * 将单个条目的诊断结果按「单条亮点（bulletList 子点）」拆分为可独立决策的子建议数组：
 * - highlights 等 bulletList 字段：逐行对比原值与建议值，仅把实际发生变化或新增的子点各自拆为独立 suggestion（携带 bulletIndex）；
 * - 若条目还改了其他普通字段（如 stack / description），聚合为 1 条非亮点字段建议，避免丢失。
 */
export function splitSectionPatchesToSuggestions(input: {
  baseId: string;
  moduleKey: string;
  moduleLabel: string;
  itemId: string;
  itemTitle: string;
  entry: ResumeEntry | null;
  bulletFieldKeys: Set<string>;
  fieldPatches: Array<{
    fieldKey: string;
    fieldLabel: string;
    originalValue: string;
    suggestedValue: string;
    bulletReasons?: Map<number, string>;
  }>;
  reasons: string[];
  riskWarnings: string[];
  exemplarRefs: Array<{ id: string; title: string; excerpt: string }>;
}): SplitSuggestionItem[] {
  const out: SplitSuggestionItem[] = [];
  const otherPatches: Array<{
    fieldKey: string;
    fieldLabel: string;
    originalValue: string;
    suggestedValue: string;
  }> = [];

  for (const patch of input.fieldPatches) {
    if (!input.bulletFieldKeys.has(patch.fieldKey)) {
      otherPatches.push({
        fieldKey: patch.fieldKey,
        fieldLabel: patch.fieldLabel,
        originalValue: patch.originalValue,
        suggestedValue: patch.suggestedValue,
      });
      continue;
    }

    const origBullets = splitBulletLines(patch.originalValue);
    const sugBullets = splitBulletLines(patch.suggestedValue);
    const maxLen = Math.max(origBullets.length, sugBullets.length);

    if (maxLen <= 1) {
      out.push({
        id: `${input.baseId}:${patch.fieldKey}:b0`,
        moduleKey: input.moduleKey,
        moduleLabel: input.moduleLabel,
        itemId: input.itemId,
        itemTitle: input.itemTitle,
        originalMd: origBullets[0] ?? patch.originalValue,
        suggestedMd: sugBullets[0] ?? patch.suggestedValue,
        fieldPatches: [
          {
            fieldKey: patch.fieldKey,
            fieldLabel: `${patch.fieldLabel}1`,
            originalValue: origBullets[0] ?? patch.originalValue,
            suggestedValue: sugBullets[0] ?? patch.suggestedValue,
            bulletIndex: 0,
          },
        ],
        reasons: matchReasonForBullet(0, patch.bulletReasons ?? new Map(), input.reasons),
        riskWarnings: input.riskWarnings,
        exemplarRefs: input.exemplarRefs,
        status: 'pending',
      });
      continue;
    }

    for (let i = 0; i < maxLen; i += 1) {
      const origLine = origBullets[i] ?? '';
      const sugLine = sugBullets[i] ?? '';
      if (!sugLine || origLine === sugLine) continue;
      out.push({
        id: `${input.baseId}:${patch.fieldKey}:b${i}`,
        moduleKey: input.moduleKey,
        moduleLabel: input.moduleLabel,
        itemId: input.itemId,
        itemTitle: input.itemTitle,
        originalMd: origLine,
        suggestedMd: sugLine,
        fieldPatches: [
          {
            fieldKey: patch.fieldKey,
            fieldLabel: `${patch.fieldLabel}${i + 1}`,
            originalValue: origLine,
            suggestedValue: sugLine,
            bulletIndex: i,
          },
        ],
        reasons: matchReasonForBullet(i, patch.bulletReasons ?? new Map(), input.reasons),
        riskWarnings: input.riskWarnings,
        exemplarRefs: input.exemplarRefs,
        status: 'pending',
      });
    }
  }

  if (otherPatches.length > 0) {
    const originalMd = input.entry ? renderEntryMarkdown(input.entry) : '';
    const suggestedEntry: ResumeEntry | null = input.entry
      ? {
          ...input.entry,
          fields: {
            ...input.entry.fields,
            ...Object.fromEntries(otherPatches.map((p) => [p.fieldKey, p.suggestedValue])),
          },
        }
      : null;
    out.unshift({
      id: out.length > 0 ? `${input.baseId}:fields` : input.baseId,
      moduleKey: input.moduleKey,
      moduleLabel: input.moduleLabel,
      itemId: input.itemId,
      itemTitle: input.itemTitle,
      originalMd,
      suggestedMd: suggestedEntry ? renderEntryMarkdown(suggestedEntry) : '',
      fieldPatches: otherPatches,
      reasons: input.reasons.length ? input.reasons : ['模型针对当前字段给出改写建议'],
      riskWarnings: input.riskWarnings,
      exemplarRefs: input.exemplarRefs,
      status: 'pending',
    });
  }

  return out;
}

/** 诊断前置阶段：一次性批量生成全部可召回条目的查询向量并完成模范切片召回，避免逐块重复 embed */
export async function recallResumeExemplars(ctx: HandlerCtx): Promise<unknown> {
  const startedAt = Date.now();
  const found = await ctx.services.resumes.get(ctx.clientId, ctx.req.params.id);
  if (!found) throw new ApiError('NOT_FOUND', `简历 ${ctx.req.params.id} 不存在`);

  const body = readBodyObject(ctx.req.body);
  const ver =
    found.versions.find((v) => v.id === body.versionId) ?? found.versions[found.versions.length - 1];
  if (!ver) throw new ApiError('NOT_FOUND', '简历尚无可用版本');

  const jdId = typeof body.jdId === 'string' ? body.jdId : null;
  const jd = jdId ? await ctx.services.targetJds.get(ctx.clientId, jdId) : null;
  const jdText =
    jd?.content_md ??
    (typeof body.targetJdText === 'string' && body.targetJdText.trim() ? body.targetJdText : undefined);

  const persona = await ctx.services.personas.get(ctx.clientId);
  const jobRole = jd?.job_role || persona?.target_role || 'AI Agent 开发';

  const rawItems = Array.isArray(body.items) ? body.items : [];
  const recallItems: Array<{ moduleKey: string; itemId: string; query: string }> = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as { moduleKey?: unknown; itemId?: unknown };
    const moduleKey = typeof obj.moduleKey === 'string' ? obj.moduleKey : '';
    const itemId = typeof obj.itemId === 'string' ? obj.itemId : '';
    if (!moduleKey || !itemId) continue;
    if (!getModuleDef(moduleKey).exemplarRecall) continue;
    const entry = findEntry(ver.sections_json, itemId);
    if (!entry) continue;
    const safeMd = desensitizeText(renderEntryMarkdown(entry), { maskHeadingName: false }).text;
    const query = [`目标岗位：${jobRole}`, safeMd, jdText ? jdText.slice(0, 400) : '']
      .filter(Boolean)
      .join('\n')
      .slice(0, 1200);
    if (query.trim()) {
      recallItems.push({ moduleKey, itemId, query });
    }
  }

  if (recallItems.length === 0) {
    return {
      matches: {},
      totalHits: 0,
      engine: 'none',
      pendingVectors: 0,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const distinctModuleKeys = [...new Set(recallItems.map((i) => i.moduleKey))];
  const candidatesByModule = new Map<
    string,
    Awaited<ReturnType<typeof ctx.services.knowledge.listExemplar>>
  >();
  let totalCandidates = 0;
  let pendingVectors = 0;
  let hasAnyVector = false;

  await Promise.all(
    distinctModuleKeys.map(async (mk) => {
      const list = await ctx.services.knowledge.listExemplar({
        clientId: ctx.clientId,
        sectionType: mk,
        enabledOnly: true,
      });
      candidatesByModule.set(mk, list);
      totalCandidates += list.length;
      for (const c of list) {
        if (Array.isArray(c.embedding_json) && c.embedding_json.length > 0) {
          hasAnyVector = true;
        } else {
          pendingVectors += 1;
        }
      }
    }),
  );

  // 仅当存在已向量化模范切片且向量模型可用时，一次性批量生成所有查询向量
  let batchVectors: number[][] | null = null;
  if (hasAnyVector && totalCandidates > 0 && ctx.llm.canEmbed()) {
    try {
      const embedRes = await ctx.llm.embed({
        inputs: recallItems.map((i) => i.query),
        timeoutMs: 60_000,
      });
      if (embedRes.vectors && embedRes.vectors.length === recallItems.length) {
        batchVectors = embedRes.vectors;
      }
    } catch {
      // 批量向量异常时整体平滑降级纯 BM25，不阻断诊断
    }
  }

  const matches: Record<string, { exemplarIds: string[]; engine: 'bm25+vector' | 'bm25' | 'none' }> = {};
  const uniqueHitIds = new Set<string>();
  let usedVector = false;
  let usedBm25 = false;

  recallItems.forEach((item, idx) => {
    const candidates = candidatesByModule.get(item.moduleKey) ?? [];
    if (candidates.length === 0) {
      matches[item.itemId] = { exemplarIds: [], engine: 'none' };
      return;
    }
    if (candidates.length === 1) {
      matches[item.itemId] = { exemplarIds: [candidates[0].id], engine: 'bm25' };
      uniqueHitIds.add(candidates[0].id);
      usedBm25 = true;
      return;
    }
    const queryEmbedding = batchVectors?.[idx] ?? null;
    const searchRes = searchHybrid({
      corpus: candidates.map((c) => ({
        id: c.id,
        clientId: c.client_id,
        jobRole: c.job_role,
        category: c.section_type,
        title: `${c.doc_title} ${c.job_role} ${(c.tags_json ?? []).join(' ')}`.trim(),
        contentMd: c.content_md,
        embedding: c.embedding_json ?? undefined,
      })),
      corpusKey: `ex:${ctx.clientId}:all:${item.moduleKey}:${queryEmbedding ? 'v' : 'b'}`,
      query: item.query,
      queryEmbedding,
      topK: 2,
    });
    const hitIds =
      searchRes.hits.length > 0
        ? searchRes.hits.map((h) => h.doc.id)
        : candidates.slice(0, 2).map((c) => c.id);
    matches[item.itemId] = { exemplarIds: hitIds, engine: searchRes.engine };
    for (const id of hitIds) uniqueHitIds.add(id);
    if (searchRes.engine === 'bm25+vector') usedVector = true;
    else usedBm25 = true;
  });

  return {
    matches,
    totalHits: uniqueHitIds.size,
    engine: usedVector ? 'bm25+vector' : usedBm25 ? 'bm25' : 'none',
    pendingVectors,
    durationMs: Math.max(1, Date.now() - startedAt),
  };
}

export async function analyzeResumeSection(ctx: HandlerCtx): Promise<unknown> {
  const found = await ctx.services.resumes.get(ctx.clientId, ctx.req.params.id);
  if (!found) throw new ApiError('NOT_FOUND', `简历 ${ctx.req.params.id} 不存在`);

  const body = readBodyObject(ctx.req.body);
  const moduleKey = requireString(body.moduleKey ?? body.section_id, 'moduleKey');
  const itemId = typeof (body.itemId ?? body.item_id) === 'string' ? String(body.itemId ?? body.item_id) : '';
  const useExemplarRag = body.useExemplarRag !== false;

  const ver =
    found.versions.find((v) => v.id === body.versionId) ?? found.versions[found.versions.length - 1];
  if (!ver) throw new ApiError('NOT_FOUND', '简历尚无可用版本');

  const mode = body.analysisMode === 'jd_targeted' ? 'jd_targeted' : 'general';
  const jdId = typeof body.jdId === 'string' ? body.jdId : null;
  const jd = jdId ? await ctx.services.targetJds.get(ctx.clientId, jdId) : null;
  const jdText =
    jd?.content_md ?? (typeof body.targetJdText === 'string' && body.targetJdText.trim() ? body.targetJdText : undefined);

  const persona = await ctx.services.personas.get(ctx.clientId);
  const jobRole = jd?.job_role || persona?.target_role || 'AI Agent 开发';
  const moduleDef = getModuleDef(moduleKey);

  const targetModule = ver.sections_json.modules.find((m) => m.moduleKey === moduleKey);
  const entry =
    (itemId ? findEntry(ver.sections_json, itemId) : null) ?? targetModule?.entries[0] ?? null;

  // 基础信息仅含个人真实联系方式与求职意向，跳过外部 LLM 避免隐私外泄
  if (moduleKey === 'basic_info') {
    return {
      moduleKey,
      moduleLabel: moduleDef.label,
      itemId: entry?.id ?? itemId,
      itemTitle: entry?.title ?? moduleDef.label,
      engine: 'local-guard',
      model: 'pii-guard',
      exemplarRefs: [],
      exemplarSearchEngine: 'none',
      suggestion: null,
      result: { skipped: true, reason: '基础信息含个人隐私，已跳过外部模型诊断' },
    };
  }

  const entryFields = buildEntryFieldsPayload(moduleKey, entry);
  const safeEntryFields = entryFields.map((f) => ({
    ...f,
    value: desensitizeText(f.value, { maskHeadingName: false }).text,
  }));
  const safeContentMd = desensitizeText(
    entry ? renderEntryMarkdown(entry) : renderDesensitizedResumeForLlm(ver.sections_json),
    { maskHeadingName: false },
  ).text;

  const canRecallExemplar = useExemplarRag && moduleDef.exemplarRecall;
  const preselectedExemplarIds = Array.isArray(body.exemplarIds)
    ? body.exemplarIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : null;
  let exemplars: Awaited<ReturnType<typeof ctx.services.knowledge.listExemplar>> = [];
  let exemplarSearchEngine: 'bm25+vector' | 'bm25' | 'none' = 'none';

  if (canRecallExemplar) {
    // 模范简历不做岗位硬过滤：用户导入的所有启用模范切片均可按同模块参与双路检索，岗位信息作为语义引导与范本元信息
    const candidates = await ctx.services.knowledge.listExemplar({
      clientId: ctx.clientId,
      sectionType: moduleKey,
      enabledOnly: true,
    });
    if (preselectedExemplarIds !== null) {
      const byId = new Map(candidates.map((c) => [c.id, c]));
      exemplars = preselectedExemplarIds
        .map((id) => byId.get(id))
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
      exemplarSearchEngine =
        body.exemplarSearchEngine === 'bm25+vector' || body.exemplarSearchEngine === 'bm25'
          ? body.exemplarSearchEngine
          : exemplars.length > 0
            ? 'bm25'
            : 'none';
    } else {
      const recallQuery = [`目标岗位：${jobRole}`, safeContentMd, jdText ? jdText.slice(0, 400) : '']
        .filter(Boolean)
        .join('\n')
        .slice(0, 1200);
      if (candidates.length > 1 && recallQuery.trim()) {
        const hasVectors = candidates.some((c) => Array.isArray(c.embedding_json) && c.embedding_json.length > 0);
        let queryEmbedding: number[] | null = null;
        if (hasVectors && ctx.llm.canEmbed()) {
          try {
            const embedRes = await ctx.llm.embed({ inputs: [recallQuery] });
            if (embedRes.vectors?.length) queryEmbedding = embedRes.vectors[0];
          } catch {
            // 向量分路异常时平滑降级纯 BM25，不阻断简历分块诊断
          }
        }
        const byId = new Map(candidates.map((c) => [c.id, c]));
        const searchRes = searchHybrid({
          corpus: candidates.map((c) => ({
            id: c.id,
            clientId: c.client_id,
            jobRole: c.job_role,
            category: c.section_type,
            title: `${c.doc_title} ${c.job_role} ${(c.tags_json ?? []).join(' ')}`.trim(),
            contentMd: c.content_md,
            embedding: c.embedding_json ?? undefined,
          })),
          corpusKey: `ex:${ctx.clientId}:all:${moduleKey}:${queryEmbedding ? 'v' : 'b'}`,
          query: recallQuery,
          queryEmbedding,
          topK: 2,
        });
        exemplarSearchEngine = searchRes.engine;
        const ranked = searchRes.hits
          .map((h) => byId.get(h.doc.id))
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
        exemplars = ranked.length > 0 ? ranked : candidates.slice(0, 2);
      } else {
        exemplars = candidates.slice(0, 2);
        exemplarSearchEngine = exemplars.length > 0 ? 'bm25' : 'none';
      }
    }
  }

  const res = await ctx.llm.chat({
    stage: 'resume_analysis',
    jsonMode: true,
    maxTokens: 1600,
    timeoutMs: 120_000,
    messages: buildResumeAnalysisPrompt({
      scope: 'section',
      contentMd: safeContentMd,
      targetRole: jobRole,
      stage: persona?.stage,
      jobRole,
      jdText,
      mode,
      moduleKey,
      moduleLabel: moduleDef.label,
      itemId: entry?.id ?? itemId,
      itemTitle: entry?.title ?? moduleDef.label,
      entryFields: safeEntryFields,
      exemplars: exemplars.map((e) => ({
        id: e.id,
        title: `${e.doc_title} · ${moduleDef.label}`,
        jobRole: e.job_role,
        tags: e.tags_json,
        contentMd: e.content_md,
      })),
    }),
    meta: { kind: 'section', moduleKey, itemId: entry?.id ?? itemId, entry, exemplars },
  });

  const parsed = (extractJsonObject(res.text) ?? {}) as Record<string, unknown>;
  const fieldLabelMap = new Map(moduleDef.fields.map((f) => [f.key, f.label]));
  const bulletFieldKeys = new Set(moduleDef.fields.filter((f) => f.bulletList).map((f) => f.key));
  const rawPatches = Array.isArray(parsed.fieldPatches) ? parsed.fieldPatches : [];
  const derivedFieldReasons: string[] = [];
  const fieldPatches = rawPatches
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    .map((p) => {
      const fk = String(p.fieldKey ?? '').trim();
      const orig =
        entry && fk in entry.fields
          ? String(entry.fields[fk] ?? '')
          : String(p.originalValue ?? '');
      const bulletReasons = new Map<number, string>();
      const patchReason = String(p.reason ?? '').trim();
      let sug = '';

      // 优先支持差量 bulletPatches（只输出被改动的亮点行，后端按行号合并以大幅缩减输出 Token）
      if (bulletFieldKeys.has(fk) && Array.isArray(p.bulletPatches) && p.bulletPatches.length > 0) {
        const mergedBullets = [...splitBulletLines(orig)];
        let hasValidChange = false;
        for (const bp of p.bulletPatches) {
          if (!bp || typeof bp !== 'object') continue;
          const rec = bp as Record<string, unknown>;
          const idx = typeof rec.bulletIndex === 'number' ? rec.bulletIndex : Number(rec.bulletIndex);
          const sugLine = String(rec.suggested ?? rec.suggestedValue ?? '')
            .replace(/^[-•*]\s*/, '')
            .trim();
          const reasonText = String(rec.reason ?? '').trim();
          if (!Number.isInteger(idx) || idx < 0 || !sugLine) continue;
          if (idx < mergedBullets.length) {
            if (mergedBullets[idx] !== sugLine) {
              mergedBullets[idx] = sugLine;
              hasValidChange = true;
              if (reasonText) bulletReasons.set(idx, reasonText);
            }
          } else {
            const newIdx = mergedBullets.length;
            mergedBullets.push(sugLine);
            hasValidChange = true;
            if (reasonText) bulletReasons.set(newIdx, reasonText);
          }
        }
        sug = hasValidChange ? mergedBullets.join('\n') : orig;
      } else {
        // 兼容旧版全量 suggestedValue + bulletReasons 格式及普通单值字段
        sug = String(p.suggestedValue ?? '').trim();
        if (Array.isArray(p.bulletReasons)) {
          for (const item of p.bulletReasons) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const idx = typeof rec.bulletIndex === 'number' ? rec.bulletIndex : Number(rec.bulletIndex);
            const text = String(rec.reason ?? '').trim();
            if (Number.isInteger(idx) && idx >= 0 && text) bulletReasons.set(idx, text);
          }
        }
        if (patchReason && !bulletFieldKeys.has(fk) && sug && sug !== orig) {
          derivedFieldReasons.push(patchReason);
        }
      }

      return {
        fieldKey: fk,
        fieldLabel: String(p.fieldLabel ?? fieldLabelMap.get(fk) ?? fk),
        originalValue: orig,
        suggestedValue: sug,
        bulletReasons,
      };
    })
    .filter((p) => p.fieldKey && p.suggestedValue && p.suggestedValue !== p.originalValue);

  const parsedReasons = Array.isArray(parsed.reasons)
    ? parsed.reasons.map((r) => String(r)).filter(Boolean)
    : [];
  const reasons = parsedReasons.length > 0 ? parsedReasons : derivedFieldReasons;
  const riskWarnings = Array.isArray(parsed.riskWarnings)
    ? parsed.riskWarnings.map((r) => String(r)).filter(Boolean)
    : [];
  const exemplarRefs = exemplars.map((e) => ({
    id: e.id,
    title: `${e.doc_title} · ${e.section_type}`,
    excerpt: e.content_md.slice(0, 240),
  }));

  const splitSuggestions = splitSectionPatchesToSuggestions({
    baseId: `api:${ver.id}:${moduleKey}:${entry?.id ?? itemId}`,
    moduleKey,
    moduleLabel: moduleDef.label,
    itemId: entry?.id ?? itemId,
    itemTitle: entry?.title ?? moduleDef.label,
    entry,
    bulletFieldKeys,
    fieldPatches,
    reasons,
    riskWarnings,
    exemplarRefs,
  });

  return {
    moduleKey,
    moduleLabel: moduleDef.label,
    itemId: entry?.id ?? itemId,
    itemTitle: entry?.title ?? moduleDef.label,
    engine: res.engine,
    model: res.model,
    exemplarRefs,
    exemplarSearchEngine,
    suggestions: splitSuggestions,
    suggestion: splitSuggestions[0] ?? null,
    result: parsed,
  };
}
