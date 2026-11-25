/**
 * 用户画像（非强制）：没填也能用，缺省值由服务端给，前端不再硬编码。
 * 写入走 op_id 幂等，重复提交同一份画像只回放首次结果。
 */

import { ApiError, readBodyObject, readOpId } from '../_shared/http.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import type { PersonaRow } from '../services.ts';
import type { HandlerCtx } from '../context.ts';

const STAGES = ['日常实习', '暑期实习', '校招正式批'] as const;

export const DEFAULT_PERSONA = {
  targetRole: '',
  stage: '日常实习',
  backgroundNote: '',
  extraTags: [] as string[],
};

function toView(row: PersonaRow | null) {
  if (!row) {
    return { configured: false, ...DEFAULT_PERSONA, extraTags: [] as string[] };
  }
  return {
    configured: true,
    targetRole: row.target_role,
    stage: row.stage,
    backgroundNote: row.background_note,
    extraTags: row.extra_tags_json ?? [],
  };
}

export async function getPersona(ctx: HandlerCtx): Promise<unknown> {
  return { persona: toView(await ctx.services.personas.get(ctx.clientId)) };
}

export async function putPersona(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const rawRole = body.targetRole ?? body.target_role;
  const targetRole = typeof rawRole === 'string' ? rawRole.trim() : '';
  const stageRaw = String(body.stage ?? DEFAULT_PERSONA.stage).trim();
  if (!STAGES.includes(stageRaw as (typeof STAGES)[number])) {
    throw new ApiError('VALIDATION_FAILED', `stage 只允许 ${STAGES.join(' | ')}，收到 ${stageRaw}`, {
      detail: { field: 'stage', allowed: STAGES },
    });
  }
  const backgroundNote = typeof body.backgroundNote === 'string' ? body.backgroundNote : '';
  const extraTags = Array.isArray(body.extraTags)
    ? body.extraTags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];

  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('persona', ctx.clientId, targetRole, stageRaw, backgroundNote);

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'persona.put' },
    async () => {
      const row = await ctx.services.personas.upsert(ctx.clientId, {
        target_role: targetRole,
        stage: stageRaw,
        background_note: backgroundNote,
        extra_tags_json: extraTags,
      });
      return { persona: toView(row), op_id: opId };
    },
  );

  return { ...outcome.result, replayed: outcome.replayed };
}

export async function deletePersona(ctx: HandlerCtx): Promise<unknown> {
  await ctx.services.personas.softDelete(ctx.clientId);
  return { persona: toView(null), cleared: true };
}
