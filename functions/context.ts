import type { ApiRequest } from './_shared/http.ts';
import type { LlmRouter } from './_shared/llm_router.ts';
import type { Services } from './services.ts';

/** dispatcher 交给每个 handler 的上下文：一次请求一份，Key 只存活在这里 */
export interface HandlerCtx {
  req: ApiRequest;
  clientId: string;
  services: Services;
  llm: LlmRouter;
  interviewMode: 'practice' | 'strict';
}

export type HandlerFn = (ctx: HandlerCtx) => Promise<unknown>;
