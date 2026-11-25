/**
 * Qoder Sites Function 的 Services 组装：
 * 托管数据库仓储 + 平台对象存储 + BYOK 模型路由（无服务端默认 Key 时走确定性 stub）。
 * 本机向量模型（Python worker）与本地文件夹选择器在云端不可用，保持 undefined 由 handler 优雅降级。
 */

import {
  createLlmRouter,
  createRateLimiter,
  readEnvDefaults,
  type LlmConfigMap,
} from '../_shared/llm_router.ts';
import { registerDefaultStubs, stubs } from '../_shared/stubs.ts';
import type { Services } from '../services.ts';
import { createInterviewRepo, createMistakeRepo, createResumeRepo, createTargetJdRepo } from './business.ts';
import type { DataClient } from './db.ts';
import { createKnowledgeRepo } from './knowledge.ts';
import { createSitesOpStore } from './ops.ts';
import { createPersonaRepo } from './persona.ts';
import { createSitesStorage, type PlatformStorage } from './storage.ts';

registerDefaultStubs();

export function createSitesServices(input: { db: DataClient; storage: PlatformStorage }): Services {
  // 云端不配置服务端 Key：未携带用户 BYOK 配置时自动落到 stub
  const env = readEnvDefaults(() => undefined);
  const defaultKeyLimiter = createRateLimiter(env.defaultKeyRpm);
  return {
    knowledge: createKnowledgeRepo(input.db),
    personas: createPersonaRepo(input.db),
    targetJds: createTargetJdRepo(input.db),
    resumes: createResumeRepo(input.db),
    interviews: createInterviewRepo(input.db),
    mistakes: createMistakeRepo(input.db),
    storage: createSitesStorage(input.storage),
    ops: createSitesOpStore(input.db),
    llm: {
      create: (config: LlmConfigMap, rateLimitKey?: string) =>
        createLlmRouter(env, config, stubs, { rateLimitKey, defaultKeyLimiter }),
      envDefaults: () => env,
    },
    now: () => Date.now(),
    isoNow: () => new Date().toISOString(),
    newId: (prefix) => `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
  };
}
