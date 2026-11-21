/**
 * 模型槽位状态：前端「分阶段模型与多模态 API 配置」面板与本地演示回落判定的数据来源。
 * 只回报来源（request/env/none），绝不回报 Key 内容。
 */

import { LLM_STAGES } from '../_shared/llm_router.ts';
import type { HandlerCtx } from '../context.ts';

export async function modelsStatus(ctx: HandlerCtx): Promise<unknown> {
  const stages = ctx.llm.status();
  const embedding = stages.find((s) => s.stage === 'embedding');
  return {
    mode: ctx.llm.mode,
    /** stub 模式下的响应均由服务端确定性生成器产生，不是模型输出，前端必须标出来 */
    stubbed: ctx.llm.mode === 'stub',
    stages: stages.map((stage) => ({
      stage: stage.stage,
      baseUrl: stage.baseUrl,
      model: stage.model,
      temperature: stage.temperature,
      hasKey: stage.hasKey,
      keySource: stage.keySource,
      overridden: stage.overridden,
      required: stage.stage !== 'default',
    })),
    embedding: {
      ready: ctx.llm.mode === 'real' && Boolean(embedding?.baseUrl && embedding.model && embedding.hasKey),
      keySource: embedding?.keySource ?? 'none',
      /** 未就绪时检索层退化为纯 BM25，前端按 degraded 展示而不是隐藏 */
      fallback: 'bm25',
    },
    stageOrder: LLM_STAGES,
  };
}
