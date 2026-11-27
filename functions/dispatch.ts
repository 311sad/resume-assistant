/**
 * 单一 dispatcher（第五节）：所有 /api/v1 请求进这一个入口，按「方法 + 路径模式」查表分发。
 * 运行时无关——server/ 的 Node 适配器与未来的 Qoder Sites Functions 都只调 handle()。
 */

import {
  ApiError,
  compileRoute,
  matchRoute,
  requireClientId,
  requireMode,
  toErrorBody,
  type ApiRequest,
  type ApiResponse,
} from './_shared/http.ts';
import { decodeClientConfig } from './_shared/llm_router.ts';
import type { HandlerCtx, HandlerFn } from './context.ts';
import type { Services } from './services.ts';
import {
  discoverProviderModels,
  modelsCatalog,
  modelsStatus,
  pickLocalModelFolder,
  testProviderModel,
} from './handlers/models.ts';
import { deletePersona, getPersona, putPersona } from './handlers/persona.ts';
import {
  baguFacets,
  createSkill,
  deleteBagu,
  deleteExemplar,
  deleteSkill,
  distillSkill,
  getBagu,
  getEmbeddingsStatus,
  importBagu,
  importExemplars,
  listBagu,
  listExemplars,
  listSkills,
  searchBagu,
  syncEmbeddings,
  toggleExemplar,
  updateSkill,
} from './handlers/knowledge.ts';
import { createTargetJd, deleteTargetJd, listTargetJds, updateTargetJd } from './handlers/target_jds.ts';
import { getRadarJob, listRadarJobs, refreshRadarJobs } from './handlers/radar.ts';
import {
  analyzeResumeGlobal,
  analyzeResumeSection,
  createResume,
  createResumeVersion,
  deleteResume,
  deleteResumeVersion,
  extractResumeModules,
  getResume,
  listResumes,
  recallResumeExemplars,
  renameResume,
  updateResumeVersion,
} from './handlers/resumes.ts';
import {
  createInterview,
  deleteInterview,
  getInterview,
  getInterviewQuestionAnalysis,
  listInterviews,
  prepareInterviewQuestion,
  skipInterviewQuestion,
  submitInterviewAnswer,
} from './handlers/interviews.ts';
import {
  evaluateInterviewQuestion,
  finalizeEvaluation,
  getEvaluation,
} from './handlers/evaluations.ts';
import {
  commitMistakesBatch,
  deleteMistake,
  listMistakes,
  updateMistakeMastery,
} from './handlers/mistakes.ts';
import { chatCopilot } from './handlers/copilot.ts';
import { uploadStorage } from './handlers/storage.ts';
import { parseVisionOcr } from './handlers/parse.ts';
import { audioSpeech, audioTranscribe } from './handlers/audio.ts';

interface RouteDef {
  method: ApiRequest['method'];
  pattern: string;
  handler: HandlerFn;
  requireClientId: boolean;
  note: string;
}

const ROUTES: RouteDef[] = [
  { method: 'GET', pattern: '/health', handler: health, requireClientId: false, note: '存活探测' },
  { method: 'GET', pattern: '/routes', handler: routes, requireClientId: false, note: '已实现端点自述' },

  { method: 'GET', pattern: '/models/status', handler: modelsStatus, requireClientId: true, note: '分阶段模型槽位状态' },
  { method: 'GET', pattern: '/models/catalog', handler: modelsCatalog, requireClientId: false, note: '同步 models.dev 开源模型供应商目录' },
  { method: 'POST', pattern: '/models/discover', handler: discoverProviderModels, requireClientId: true, note: '按需拉取供应商 /models 列表' },
  { method: 'POST', pattern: '/models/test', handler: testProviderModel, requireClientId: true, note: '按需检测单模型连通性与延迟' },
  { method: 'POST', pattern: '/models/pick-folder', handler: pickLocalModelFolder, requireClientId: true, note: '调用本机系统弹窗选择模型文件夹' },

  { method: 'GET', pattern: '/persona', handler: getPersona, requireClientId: true, note: '非强制用户画像' },
  { method: 'PUT', pattern: '/persona', handler: putPersona, requireClientId: true, note: '画像写入（op_id 幂等）' },
  { method: 'DELETE', pattern: '/persona', handler: deletePersona, requireClientId: true, note: '清空画像' },

  { method: 'GET', pattern: '/knowledge/bagu', handler: listBagu, requireClientId: true, note: '整块八股切片分页列表' },
  { method: 'GET', pattern: '/knowledge/bagu/facets', handler: baguFacets, requireClientId: true, note: '岗位分布与向量回填进度' },
  { method: 'GET', pattern: '/knowledge/embeddings/status', handler: getEmbeddingsStatus, requireClientId: true, note: '八股与模范切片统一向量化状态' },
  { method: 'POST', pattern: '/knowledge/embeddings/sync', handler: syncEmbeddings, requireClientId: true, note: '连接向量模型后统一批量向量化' },
  { method: 'GET', pattern: '/knowledge/bagu/:id', handler: getBagu, requireClientId: true, note: '单块整切片原文' },
  { method: 'POST', pattern: '/knowledge/bagu', handler: importBagu, requireClientId: true, note: '整块切片入库（0-LLM）' },
  { method: 'POST', pattern: '/knowledge/bagu/import', handler: importBagu, requireClientId: true, note: '整块切片入库（别名）' },
  { method: 'DELETE', pattern: '/knowledge/bagu/:id', handler: deleteBagu, requireClientId: true, note: '软删除私有八股切片' },
  { method: 'POST', pattern: '/knowledge/search', handler: searchBagu, requireClientId: true, note: 'BM25(+向量) 混合检索' },
  { method: 'GET', pattern: '/knowledge/exemplars', handler: listExemplars, requireClientId: true, note: '模范示例简历切片' },
  { method: 'POST', pattern: '/knowledge/exemplars', handler: importExemplars, requireClientId: true, note: '模范简历切片入库' },
  { method: 'PATCH', pattern: '/knowledge/exemplars/:id', handler: toggleExemplar, requireClientId: true, note: '启停私有模范简历切片' },
  { method: 'DELETE', pattern: '/knowledge/exemplars/:id', handler: deleteExemplar, requireClientId: true, note: '软删除私有模范简历切片' },
  { method: 'GET', pattern: '/knowledge/skills', handler: listSkills, requireClientId: true, note: '大厂面经 Skill 策略' },
  { method: 'POST', pattern: '/knowledge/skills', handler: createSkill, requireClientId: true, note: '面经 Skill 引入' },
  { method: 'PUT', pattern: '/knowledge/skills/:id', handler: updateSkill, requireClientId: true, note: '更新面经 Skill 策略' },
  { method: 'POST', pattern: '/knowledge/skills/distill', handler: distillSkill, requireClientId: true, note: 'LLM 从面经原文提炼策略卡片 JSON' },
  { method: 'DELETE', pattern: '/knowledge/skills/:id', handler: deleteSkill, requireClientId: true, note: '软删除私有面经 Skill' },

  { method: 'GET', pattern: '/target_jds', handler: listTargetJds, requireClientId: true, note: '目标 JD 列表' },
  { method: 'POST', pattern: '/target_jds', handler: createTargetJd, requireClientId: true, note: '引入目标 JD' },
  { method: 'PUT', pattern: '/target_jds/:id', handler: updateTargetJd, requireClientId: true, note: '更新目标 JD' },
  { method: 'DELETE', pattern: '/target_jds/:id', handler: deleteTargetJd, requireClientId: true, note: '软删除目标 JD' },

  { method: 'GET', pattern: '/radar/jobs', handler: listRadarJobs, requireClientId: true, note: '求职雷达列表（校招宝频道/搜索 + 6h 共享缓存）' },
  { method: 'GET', pattern: '/radar/jobs/:id', handler: getRadarJob, requireClientId: true, note: '点击按需拉取完整 JD 与企业笔试考情' },
  { method: 'POST', pattern: '/radar/refresh', handler: refreshRadarJobs, requireClientId: true, note: '手动刷新当前查询第 1 页（仍守 6.5s 上游间隔）' },

  { method: 'GET', pattern: '/resumes', handler: listResumes, requireClientId: true, note: '简历列表' },
  { method: 'POST', pattern: '/resumes', handler: createResume, requireClientId: true, note: '创建简历与 v1 版本' },
  { method: 'POST', pattern: '/resumes/extract', handler: extractResumeModules, requireClientId: true, note: '简历 Markdown 抽取六模块结构化字段（含兜底）' },
  { method: 'GET', pattern: '/resumes/:id', handler: getResume, requireClientId: true, note: '简历详情与历史版本链' },
  { method: 'PATCH', pattern: '/resumes/:id', handler: renameResume, requireClientId: true, note: '重命名简历' },
  { method: 'DELETE', pattern: '/resumes/:id', handler: deleteResume, requireClientId: true, note: '软删除简历' },
  { method: 'POST', pattern: '/resumes/:id/versions', handler: createResumeVersion, requireClientId: true, note: '生成新简历版本快照' },
  { method: 'PATCH', pattern: '/resumes/:id/versions/:vid', handler: updateResumeVersion, requireClientId: true, note: '同步当前版本编辑与分析快照' },
  { method: 'DELETE', pattern: '/resumes/:id/versions/:vid', handler: deleteResumeVersion, requireClientId: true, note: '软删除单个简历版本（至少保留 1 版）' },
  { method: 'POST', pattern: '/resumes/:id/analyze/recall', handler: recallResumeExemplars, requireClientId: true, note: '简历诊断前置批量模范召回' },
  { method: 'POST', pattern: '/resumes/:id/analyze/global', handler: analyzeResumeGlobal, requireClientId: true, note: '简历 Stage 1 宏观诊断' },
  { method: 'POST', pattern: '/resumes/:id/analyze/section', handler: analyzeResumeSection, requireClientId: true, note: '简历 Stage 2 单块并发诊断' },

  { method: 'GET', pattern: '/interviews', handler: listInterviews, requireClientId: true, note: '历史面试列表' },
  { method: 'POST', pattern: '/interviews', handler: createInterview, requireClientId: true, note: '创建面试会话与题位槽' },
  { method: 'GET', pattern: '/interviews/:sid', handler: getInterview, requireClientId: true, note: '面试详情与断点恢复' },
  { method: 'DELETE', pattern: '/interviews/:sid', handler: deleteInterview, requireClientId: true, note: '软删除历史面试记录' },
  { method: 'POST', pattern: '/interviews/:sid/questions/:qid/prepare', handler: prepareInterviewQuestion, requireClientId: true, note: '逐题出题与八股绑定' },
  { method: 'POST', pattern: '/interviews/:sid/answer', handler: submitInterviewAnswer, requireClientId: true, note: '提交回答与代码级硬熔断' },
  { method: 'POST', pattern: '/interviews/:sid/skip', handler: skipInterviewQuestion, requireClientId: true, note: '练习模式跳题（实战 403）' },
  { method: 'GET', pattern: '/interviews/:sid/questions/:qid/analysis', handler: getInterviewQuestionAnalysis, requireClientId: true, note: '练习模式查解析（实战 403）' },

  { method: 'POST', pattern: '/evaluations/:sid/questions/:qid', handler: evaluateInterviewQuestion, requireClientId: true, note: '单题并发评判' },
  { method: 'POST', pattern: '/evaluations/:sid/finalize', handler: finalizeEvaluation, requireClientId: true, note: '整场汇总定稿' },
  { method: 'GET', pattern: '/evaluations/:sid', handler: getEvaluation, requireClientId: true, note: '读取整场批改结果' },

  { method: 'GET', pattern: '/mistakes', handler: listMistakes, requireClientId: true, note: '错题本列表' },
  { method: 'POST', pattern: '/mistakes/batch', handler: commitMistakesBatch, requireClientId: true, note: '批量收录错题快照' },
  { method: 'PATCH', pattern: '/mistakes/:id', handler: updateMistakeMastery, requireClientId: true, note: '切换错题掌握态' },
  { method: 'DELETE', pattern: '/mistakes/:id', handler: deleteMistake, requireClientId: true, note: '软删除错题' },

  { method: 'POST', pattern: '/copilot/chat', handler: chatCopilot, requireClientId: true, note: '常驻助手 SSE 与实战防作弊网关' },

  { method: 'POST', pattern: '/storage/upload', handler: uploadStorage, requireClientId: true, note: '原始文件与扫描页图上传（op_id 幂等）' },
  { method: 'POST', pattern: '/parse/vision-ocr', handler: parseVisionOcr, requireClientId: true, note: '按 storage_keys[] 调用视觉模型转 Markdown（≤5 页）' },

  { method: 'POST', pattern: '/audio/speech', handler: audioSpeech, requireClientId: true, note: 'TTS 朗读文本（语速/音色/格式可调，返回 base64 音频）' },
  { method: 'POST', pattern: '/audio/transcriptions', handler: audioTranscribe, requireClientId: true, note: 'ASR 转写上传音频（multipart file，≤10MB）' },
];

const COMPILED = ROUTES.map((route) => ({
  ...compileRoute(route.method, route.pattern),
  handler: route.handler,
  requireClientId: route.requireClientId,
  note: route.note,
}));

export interface Dispatcher {
  handle(request: ApiRequest): Promise<ApiResponse>;
  routes(): { method: string; pattern: string; note: string }[];
}

export function createDispatcher(services: Services): Dispatcher {
  return {
    routes: () => COMPILED.map((r) => ({ method: r.method, pattern: r.pattern, note: r.note })),
    async handle(request) {
      const headers = normalizeHeaders(request.headers);
      let route: (typeof COMPILED)[number] | null = null;
      let clientId = '';
      try {
        const found = pickRoute(request.method, request.path, request.query);
        route = found.route;
        clientId = route.requireClientId ? requireClientId(headers) : readClientIdOrPublic(headers);
        const rawForwarded = headers['x-forwarded-for'] ?? '';
        const clientIp = rawForwarded.split(',')[0]?.trim() || headers['x-real-ip'] || 'local';
        const rateLimitKey = `${clientIp}:${clientId || 'anon'}`;
        const ctx: HandlerCtx = {
          req: { ...request, headers, params: found.params },
          clientId,
          services,
          llm: services.llm.create(decodeClientConfig(headers['x-llm-config']), rateLimitKey),
          interviewMode: requireMode(headers),
        };
        const out = await route.handler(ctx);
        if (isApiResponse(out)) return out;
        return { status: 200, body: out ?? {} };
      } catch (err) {
        const { status, body } = toErrorBody(err);
        if (status >= 500) {
          console.error(`[api] ${request.method} ${request.path} 失败：`, err);
        }
        return { status, body };
      }
    },
  };
}

function pickRoute(
  method: ApiRequest['method'],
  path: string,
  query: Record<string, string>,
): { route: (typeof COMPILED)[number]; params: Record<string, string> } {
  const effectivePath = query.__route || path;
  for (const route of COMPILED) {
    if (route.method !== method) continue;
    const hit = matchRoute(route, { method, path: effectivePath, query, headers: {}, body: null, params: {} });
    if (hit) return { route, params: hit.params };
  }
  throw new ApiError('ROUTE_NOT_FOUND', `未注册的端点：${method} ${effectivePath}`, {
    status: 404,
    detail: { hint: 'GET /routes 列出当前已实现的端点' },
  });
}

async function health(ctx: HandlerCtx): Promise<unknown> {
  if (ctx.services.knowledge.diagnose) {
    try {
      const diag = await ctx.services.knowledge.diagnose();
      console.log('[diag]', JSON.stringify(diag));
    } catch (error) {
      console.warn('[diag] probe failed', String(error).slice(0, 200));
    }
  }
  try {
    const facets = await ctx.services.knowledge.baguFacets(ctx.clientId || 'public');
    return {
      ok: true,
      service: 'offerspec-backend',
      llmMode: ctx.llm.mode,
      baguChunks: facets.total,
      embeddingReady: facets.embeddingReady,
      serverTime: ctx.services.isoNow(),
    };
  } catch (error) {
    console.error('[health] facets failed', String(error).slice(0, 300));
    return {
      ok: true,
      degraded: true,
      service: 'offerspec-backend',
      llmMode: ctx.llm.mode,
      baguChunks: 0,
      embeddingReady: 0,
      serverTime: ctx.services.isoNow(),
    };
  }
}

async function routes(): Promise<unknown> {
  const items = COMPILED.map((r) => ({ method: r.method, pattern: r.pattern, note: r.note }));
  return { items, total: items.length };
}

function readClientIdOrPublic(headers: Record<string, string>): string {
  try {
    return requireClientId(headers);
  } catch {
    return 'public';
  }
}

function normalizeHeaders(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    out[key.toLowerCase()] = typeof value === 'string' ? value : String(value ?? '');
  }
  return out;
}

function isApiResponse(value: unknown): value is ApiResponse {
  return Boolean(value && typeof value === 'object' && 'status' in value && 'body' in value);
}
