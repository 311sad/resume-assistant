/**
 * 简历六模块真源、版本链表与双阶分析 handlers（先整体后分块，防 Serverless 超时）。
 */

import { ApiError, jsonOk, readBodyObject, readOpId, requireString } from '../_shared/http.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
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
    messages: buildResumeAnalysisPrompt({
      scope: 'global',
      contentMd: ver.content_md,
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
  const canRecallExemplar = useExemplarRag && moduleDef.exemplarRecall;
  const exemplars = canRecallExemplar
    ? (
        await ctx.services.knowledge.listExemplar({
          clientId: ctx.clientId,
          jobRole,
          sectionType: moduleKey,
          enabledOnly: true,
        })
      ).slice(0, 2)
    : [];

  const targetModule = ver.sections_json.modules.find((m) => m.moduleKey === moduleKey);
  const entry =
    (itemId ? findEntry(ver.sections_json, itemId) : null) ?? targetModule?.entries[0] ?? null;
  const entryFields = buildEntryFieldsPayload(moduleKey, entry);

  const res = await ctx.llm.chat({
    stage: 'resume_analysis',
    jsonMode: true,
    messages: buildResumeAnalysisPrompt({
      scope: 'section',
      contentMd: entry ? renderEntryMarkdown(entry) : ver.content_md,
      targetRole: jobRole,
      stage: persona?.stage,
      jobRole,
      jdText,
      mode,
      moduleKey,
      moduleLabel: moduleDef.label,
      itemId: entry?.id ?? itemId,
      itemTitle: entry?.title ?? moduleDef.label,
      entryFields,
      exemplars: exemplars.map((e) => ({
        id: e.id,
        title: `${e.doc_title} · ${e.section_type}`,
        contentMd: e.content_md,
      })),
    }),
    meta: { kind: 'section', moduleKey, itemId: entry?.id ?? itemId, entry, exemplars },
  });

  const parsed = (extractJsonObject(res.text) ?? {}) as Record<string, unknown>;
  const fieldLabelMap = new Map(moduleDef.fields.map((f) => [f.key, f.label]));
  const rawPatches = Array.isArray(parsed.fieldPatches) ? parsed.fieldPatches : [];
  const fieldPatches = rawPatches
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    .map((p) => {
      const fk = String(p.fieldKey ?? '').trim();
      const orig =
        entry && fk in entry.fields
          ? String(entry.fields[fk] ?? '')
          : String(p.originalValue ?? '');
      const sug = String(p.suggestedValue ?? '').trim();
      return {
        fieldKey: fk,
        fieldLabel: String(p.fieldLabel ?? fieldLabelMap.get(fk) ?? fk),
        originalValue: orig,
        suggestedValue: sug,
      };
    })
    .filter((p) => p.fieldKey && p.suggestedValue && p.suggestedValue !== p.originalValue);

  const reasons = Array.isArray(parsed.reasons)
    ? parsed.reasons.map((r) => String(r)).filter(Boolean)
    : [];
  const riskWarnings = Array.isArray(parsed.riskWarnings)
    ? parsed.riskWarnings.map((r) => String(r)).filter(Boolean)
    : [];
  const exemplarRefs = exemplars.map((e) => ({
    id: e.id,
    title: `${e.doc_title} · ${e.section_type}`,
    excerpt: e.content_md.slice(0, 240),
  }));

  const originalMd = entry ? renderEntryMarkdown(entry) : '';
  const suggestedEntry: ResumeEntry | null = entry
    ? {
        ...entry,
        fields: {
          ...entry.fields,
          ...Object.fromEntries(fieldPatches.map((p) => [p.fieldKey, p.suggestedValue])),
        },
      }
    : null;
  const suggestedMd = suggestedEntry ? renderEntryMarkdown(suggestedEntry) : '';

  return {
    moduleKey,
    moduleLabel: moduleDef.label,
    itemId: entry?.id ?? itemId,
    itemTitle: entry?.title ?? moduleDef.label,
    engine: res.engine,
    model: res.model,
    exemplarRefs,
    suggestion:
      fieldPatches.length > 0
        ? {
            id: `api:${ver.id}:${moduleKey}:${entry?.id ?? itemId}`,
            moduleKey,
            moduleLabel: moduleDef.label,
            itemId: entry?.id ?? itemId,
            itemTitle: entry?.title ?? moduleDef.label,
            originalMd,
            suggestedMd,
            fieldPatches,
            reasons: reasons.length ? reasons : ['模型针对当前字段给出改写建议'],
            riskWarnings,
            exemplarRefs,
            status: 'pending' as const,
          }
        : null,
    result: parsed,
  };
}
