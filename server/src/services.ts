/**
 * 组装 server 侧的 Services：PG 端口实现 + 模型路由 + 幂等表 + 确定性 stub 生成器。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createLlmRouter,
  createRateLimiter,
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
    const meta = (req.meta ?? {}) as {
      kind?: string;
      moduleKey?: string;
      entry?: { id: string; fields: Record<string, string> } | null;
      markdown?: string;
    };
    if (meta.kind === 'skill_distill') {
      return JSON.stringify({
        projectWeight: 60,
        baguWeight: 40,
        styleTone: '深挖项目架构权衡与底层原理，重视故障定位与量化评测',
        followupRules: [
          '先追问系统设计瓶颈，再压测 10 倍流量下的降级策略',
          '对简历指标追问评测集口径、基线对比与消融实验',
          '结合八股原理考察线上落地时的真实取舍',
        ],
        hotTopics: ['Hybrid RAG', 'Agent 工具编排', '上下文管理', '离线评测体系'],
      });
    }
    if (meta.kind === 'extract') {
      return JSON.stringify({
        schemaVersion: 2,
        modules: [
          {
            moduleKey: 'extras',
            enabled: true,
            entries: [
              {
                id: 'extras-stub-1',
                moduleKey: 'extras',
                title: '待归类导入正文',
                fields: {
                  content: String(meta.markdown ?? '').trim(),
                },
              },
            ],
          },
        ],
      });
    }
    if (meta.kind === 'section') {
      const entry = meta.entry;
      const targetKey = entry
        ? 'highlights' in entry.fields
          ? 'highlights'
          : 'details' in entry.fields
            ? 'details'
            : Object.keys(entry.fields)[0] ?? 'content'
        : 'highlights';
      const originalValue = entry?.fields[targetKey] ?? '';
      return JSON.stringify({
        fieldPatches: originalValue
          ? [
              {
                fieldKey: targetKey,
                fieldLabel: targetKey === 'highlights' ? '核心成果' : targetKey,
                originalValue,
                suggestedValue: `${originalValue}\n补齐离线评测集对比指标（准确率提升 [待补充真实数值]%，P95 延迟降至 [待补充真实数值] ms）`,
              },
            ]
          : [],
        reasons: ['建议补充可验证的离线评测指标，缺失数据保持 [待补充真实数值] 占位。'],
        riskWarnings: ['面试官通常会追问指标的基线口径与评测样本规模，切勿编造数值。'],
      });
    }
    return JSON.stringify({
      overallScore: 76,
      summary: [
        {
          moduleKey: String(meta.moduleKey ?? 'overall'),
          text: '建议补充可验证的离线评测指标，缺失数据保持 [待补充真实数值] 占位。',
        },
      ],
      strengths: ['简历六模块结构完整，具备明确的技术栈主线'],
      gaps: ['部分经历缺少可验证量化指标与架构 Trade-off 说明'],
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

  registerStubChat('vision_ocr', (req) => {
    const meta = (req.meta ?? {}) as { fileName?: string; pageCount?: number };
    return `# ${meta.fileName ?? '扫描件转写结果'}（展示模式）\n\n> 当前处于展示模式（共 ${meta.pageCount ?? 1} 页图像）。在顶栏「模型配置」中配置视觉模型（VLM）后，将返回真实多模态 OCR 转写 Markdown。`;
  });
}

registerDefaultStubs();

export function envDefaults(): LlmEnvDefaults {
  return readEnvDefaults((key) => process.env[key]);
}

const STORAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../.storage');

/** 本地磁盘持久化原件存储（与云端 Object Storage 共用 StoragePort 契约） */
function createLocalDiskStorage(): StoragePort {
  const safeResolve = (storageKey: string): string | null => {
    const full = resolve(STORAGE_ROOT, storageKey);
    if (!full.startsWith(STORAGE_ROOT)) return null;
    return full;
  };

  return {
    async put({ clientId, filename, contentType, bytes }) {
      const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'file.bin';
      const storage_key = `uploads/${clientId}/${randomUUID().replace(/-/g, '').slice(0, 12)}-${safeName}`;
      const filePath = safeResolve(storage_key);
      if (!filePath) throw new Error('非法存储路径');
      const meta: StoredObject = {
        storage_key,
        client_id: clientId,
        filename,
        content_type: contentType,
        size: bytes.byteLength,
      };
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, bytes);
      await writeFile(`${filePath}.meta.json`, JSON.stringify(meta), 'utf8');
      return meta;
    },
    async get(clientId, storageKey) {
      if (!storageKey.startsWith(`uploads/${clientId}/`)) return null;
      const filePath = safeResolve(storageKey);
      if (!filePath) return null;
      try {
        const [rawMeta, buf] = await Promise.all([
          readFile(`${filePath}.meta.json`, 'utf8'),
          readFile(filePath),
        ]);
        const meta = JSON.parse(rawMeta) as StoredObject;
        if (meta.client_id !== clientId) return null;
        return { meta, bytes: new Uint8Array(buf) };
      } catch {
        return null;
      }
    },
  };
}

export function createServices(db: Db): Services {
  const env = envDefaults();
  const defaultKeyLimiter = createRateLimiter(env.defaultKeyRpm);
  return {
    knowledge: createKnowledgeRepo(db),
    personas: createPersonaRepo(db),
    targetJds: createTargetJdRepo(db),
    resumes: createResumeRepo(db),
    interviews: createInterviewRepo(db),
    mistakes: createMistakeRepo(db),
    storage: createLocalDiskStorage(),
    ops: createPgOpStore(db),
    llm: {
      create: (config: LlmConfigMap, rateLimitKey?: string) =>
        createLlmRouter(env, config, stubs, { rateLimitKey, defaultKeyLimiter }),
      envDefaults: () => env,
    },
    now: () => Date.now(),
    isoNow: () => new Date().toISOString(),
    newId: (prefix) => `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  };
}
