/** 目标 JD 资产 CRUD：用户自行引入，简历分析与模拟面试共用 */

import { ApiError, jsonOk, readBodyObject, readOpId, requireString } from '../_shared/http.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import type { HandlerCtx } from '../context.ts';
import type { TargetJdRow } from '../services.ts';

function toJdView(row: TargetJdRow) {
  return {
    id: row.id,
    jobRole: row.job_role,
    title: row.title,
    contentMd: row.content_md,
    createdAt: row.created_at,
  };
}

export async function listTargetJds(ctx: HandlerCtx): Promise<unknown> {
  const rows = await ctx.services.targetJds.list(ctx.clientId);
  return { items: rows.map(toJdView), total: rows.length };
}

export async function createTargetJd(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const title = requireString(body.title, 'title');
  const jobRole = requireString(body.job_role ?? body.jobRole, 'job_role');
  const contentMd = requireString(body.content_md ?? body.contentMd, 'content_md');

  const opId =
    readOpId(ctx.req.headers, body) || deterministicOpId('jd-create', ctx.clientId, jobRole, title);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'jd.create' },
    async () => {
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 32);
      const id = `jd:${ctx.clientId}:${slug || ctx.services.newId('s')}`;
      const saved = await ctx.services.targetJds.upsert({
        id,
        client_id: ctx.clientId,
        job_role: jobRole,
        title,
        content_md: contentMd,
      });
      return { item: toJdView(saved), op_id: opId };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}

export async function updateTargetJd(ctx: HandlerCtx): Promise<unknown> {
  const existing = await ctx.services.targetJds.get(ctx.clientId, ctx.req.params.id);
  if (!existing) throw new ApiError('NOT_FOUND', `目标 JD ${ctx.req.params.id} 不存在`);
  const body = readBodyObject(ctx.req.body);
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : existing.title;
  const jobRole =
    typeof (body.job_role ?? body.jobRole) === 'string' && String(body.job_role ?? body.jobRole).trim()
      ? String(body.job_role ?? body.jobRole).trim()
      : existing.job_role;
  const contentMd =
    typeof (body.content_md ?? body.contentMd) === 'string'
      ? String(body.content_md ?? body.contentMd)
      : existing.content_md;

  const saved = await ctx.services.targetJds.upsert({
    id: existing.id,
    client_id: ctx.clientId,
    job_role: jobRole,
    title,
    content_md: contentMd,
  });
  return { item: toJdView(saved) };
}

export async function deleteTargetJd(ctx: HandlerCtx): Promise<unknown> {
  const deleted = await ctx.services.targetJds.softDelete(ctx.clientId, ctx.req.params.id);
  if (!deleted) throw new ApiError('NOT_FOUND', `目标 JD ${ctx.req.params.id} 不存在`);
  return { deleted: true, id: ctx.req.params.id };
}
