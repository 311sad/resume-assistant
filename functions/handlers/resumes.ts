/**
 * 简历六模块真源、版本链表与双阶分析 handlers（先整体后分块，防 Serverless 超时）。
 */

import { ApiError, jsonOk, readBodyObject, readOpId, requireString } from '../_shared/http.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import { buildResumeAnalysisPrompt, extractJsonObject } from '../_shared/prompts.ts';
import {
  getModuleDef,
  normalizeSections,
  renderResumeContentMd,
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
  const persona = await ctx.services.personas.get(ctx.clientId);

  const res = await ctx.llm.chat({
    stage: 'resume_analysis',
    jsonMode: true,
    messages: buildResumeAnalysisPrompt({
      contentMd: ver.content_md,
      targetRole: persona?.target_role ?? 'AI Agent 开发',
      jobRole: jd?.job_role,
      jdText: jd?.content_md,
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

  const persona = await ctx.services.personas.get(ctx.clientId);
  const jobRole = persona?.target_role ?? 'AI Agent 开发';
  const canRecallExemplar = useExemplarRag && getModuleDef(moduleKey).exemplarRecall;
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

  const res = await ctx.llm.chat({
    stage: 'resume_analysis',
    jsonMode: true,
    messages: buildResumeAnalysisPrompt({
      contentMd: ver.content_md,
      targetRole: jobRole,
      jobRole,
      mode: body.analysisMode === 'jd_targeted' ? 'jd_targeted' : 'general',
    }),
    meta: { kind: 'section', moduleKey, itemId, exemplars },
  });

  return {
    moduleKey,
    itemId,
    engine: res.engine,
    exemplarRefs: exemplars.map((e) => ({
      id: e.id,
      title: `${e.doc_title} · ${e.section_type}`,
      excerpt: e.content_md.slice(0, 240),
    })),
    result: extractJsonObject(res.text) ?? { rawText: res.text },
  };
}
