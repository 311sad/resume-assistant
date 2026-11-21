/**
 * 组装 server 侧的 Services：PG 端口实现 + 模型路由 + 幂等表 + 确定性 stub 生成器。
 */

import { randomUUID } from 'node:crypto';
import {
  createLlmRouter,
  readEnvDefaults,
  type LlmConfigMap,
  type LlmEnvDefaults,
  type LlmStage,
  type StubChatGenerator,
  type StubEmbedGenerator,
  type StubRegistry,
} from '../../functions/_shared/llm_router.ts';
import type { BaguChunkRow, Services, StoragePort, StoredObject } from '../../functions/services.ts';
import {
  createInterviewRepo,
  createMistakeRepo,
  createResumeRepo,
  createTargetJdRepo,
} from './business_repo.ts';
import { createPgOpStore, type Db } from './db.ts';
import { createKnowledgeRepo } from './knowledge_repo.ts';
import { createPersonaRepo } from './persona_repo.ts';

export const stubs: StubRegistry = { chat: new Map(), embed: new Map() };

export function registerStubChat(stage: LlmStage, gen: StubChatGenerator): void {
  stubs.chat.set(stage, gen);
}

export function registerStubEmbed(stage: LlmStage, gen: StubEmbedGenerator): void {
  stubs.embed.set(stage, gen);
}

function registerDefaultStubs(): void {
  registerStubChat('resume_analysis', (req) => {
    const meta = (req.meta ?? {}) as Record<string, unknown>;
    return JSON.stringify({
      summary: [
        {
          moduleKey: String(meta.moduleKey ?? 'experience'),
          text: '建议补充可验证的离线评测指标，缺失数据保持 [待补充真实数值] 占位。',
        },
      ],
      diagnoses: [],
    });
  });

  registerStubChat('interviewer', (req) => {
    const meta = (req.meta ?? {}) as { kind?: string; round?: number; chunk?: BaguChunkRow; seqIndex?: number };
    if (meta.kind === 'followup') {
      return JSON.stringify({
        action: 'FOLLOW_UP',
        stem: `追问第 ${meta.round ?? 1} 轮：如果并发量提升 10 倍或边界条件变化，你的方案会如何退化与兜底？`,
      });
    }
    const title = meta.chunk?.title ?? '核心工程设计取舍';
    return JSON.stringify({
      stem: `${title}（请结合原理、工程落地与验证方式展开）`,
      angle: '原理与工程取舍',
    });
  });

  registerStubChat('evaluator', (req) => {
    const meta = (req.meta ?? {}) as { isSkipped?: boolean; answer?: string; chunk?: BaguChunkRow };
    const answer = (meta.answer ?? '').trim();
    const answered = answer.length > 0 && !meta.isSkipped;
    const score = !answered ? 0 : answer.length >= 160 ? 8 : answer.length >= 60 ? 6.5 : 4.5;
    return JSON.stringify({
      score,
      maxScore: 10,
      hitPoints: answered ? ['给出了基本思路与工程表达'] : [],
      missedPoints: answered ? ['建议补充边界退化与可量化评测数据'] : ['本题未作答或被跳过'],
      standardAnswerMd: meta.chunk?.content_md ?? '建议从原理定义、工程权衡、边界失效与验证指标四个维度作答。',
      baguSourceQuote: meta.chunk ? `${meta.chunk.title}｜${meta.chunk.source_doc ?? ''}` : '项目维度评估',
      recommendMistake: !answered || score < 6,
    });
  });

  registerStubChat('copilot', (req) => {
    const meta = (req.meta ?? {}) as { message?: string };
    return `已结合当前工作区上下文收到问题「${(meta.message ?? '').slice(0, 40)}」：建议先明确核心痛点与量化基线，再补充代码级边界护栏与复盘验证方式。`;
  });
}

registerDefaultStubs();

export function envDefaults(): LlmEnvDefaults {
  return readEnvDefaults((key) => process.env[key]);
}

function createMemoryStorage(): StoragePort {
  const store = new Map<string, { meta: StoredObject; bytes: Uint8Array }>();
  return {
    async put({ clientId, filename, contentType, bytes }) {
      const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      const storage_key = `uploads/${clientId}/${randomUUID().replace(/-/g, '').slice(0, 12)}-${safeName}`;
      const meta: StoredObject = {
        storage_key,
        client_id: clientId,
        filename,
        content_type: contentType,
        size: bytes.byteLength,
      };
      store.set(storage_key, { meta, bytes });
      return meta;
    },
    async get(clientId, storageKey) {
      const hit = store.get(storageKey);
      if (!hit || hit.meta.client_id !== clientId) return null;
      return hit;
    },
  };
}

export function createServices(db: Db): Services {
  const env = envDefaults();
  return {
    knowledge: createKnowledgeRepo(db),
    personas: createPersonaRepo(db),
    targetJds: createTargetJdRepo(db),
    resumes: createResumeRepo(db),
    interviews: createInterviewRepo(db),
    mistakes: createMistakeRepo(db),
    storage: createMemoryStorage(),
    ops: createPgOpStore(db),
    llm: {
      create: (config: LlmConfigMap) => createLlmRouter(env, config, stubs),
      envDefaults: () => env,
    },
    now: () => Date.now(),
    isoNow: () => new Date().toISOString(),
    newId: (prefix) => `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  };
}
