/** 求职雷达：校招宝列表页缓存 + 点击按需拉取 JD 与笔试考情（全链路 0 LLM 调用） */

import { readBodyObject } from '../_shared/http.ts';
import {
  RADAR_ATTRIBUTION,
  fetchRadarDetail,
  fetchRadarPage,
  refreshRadarPage,
  type RadarQueryInput,
} from '../_shared/radar_upstream.ts';
import type { HandlerCtx } from '../context.ts';

function readQuery(ctx: HandlerCtx): RadarQueryInput {
  const q = ctx.req.query;
  return {
    channelId: q.channel,
    search: q.q,
    batch: q.batch,
    city: q.city,
    page: q.page ? Number(q.page) : 1,
  };
}

export async function listRadarJobs(ctx: HandlerCtx): Promise<unknown> {
  const page = await fetchRadarPage(readQuery(ctx));
  return { ...page, attribution: RADAR_ATTRIBUTION };
}

export async function refreshRadarJobs(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const page = await refreshRadarPage({
    channelId: typeof body.channel === 'string' ? body.channel : '',
    search: typeof body.q === 'string' ? body.q : '',
    batch: typeof body.batch === 'string' ? body.batch : '',
    city: typeof body.city === 'string' ? body.city : '',
    page: typeof body.page === 'number' ? body.page : Number(body.page ?? 1) || 1,
  });
  return { ...page, attribution: RADAR_ATTRIBUTION };
}

export async function getRadarJob(ctx: HandlerCtx): Promise<unknown> {
  const company = (ctx.req.query.company ?? '').trim();
  const detail = await fetchRadarDetail(ctx.req.params.id, company);
  return { ...detail, attribution: RADAR_ATTRIBUTION };
}
