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
} from '../../functions/_shared/llm_router.ts';
import { registerDefaultStubs, stubs } from '../../functions/_shared/stubs.ts';
import type { Services, StoragePort, StoredObject } from '../../functions/services.ts';
import {
  createInterviewRepo,
  createMistakeRepo,
  createResumeRepo,
  createTargetJdRepo,
} from './business_repo.ts';
import { createPgOpStore, type Db } from './db.ts';
import { createKnowledgeRepo } from './knowledge_repo.ts';
import { createLocalEmbedPort, createLocalFolderPicker } from './local_embed.ts';
import { createPersonaRepo } from './persona_repo.ts';

export { registerStubChat, registerStubEmbed, stubs } from '../../functions/_shared/stubs.ts';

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
  const localEmbed = createLocalEmbedPort();
  const pickLocalFolder = createLocalFolderPicker();
  return {
    knowledge: createKnowledgeRepo(db),
    personas: createPersonaRepo(db),
    targetJds: createTargetJdRepo(db),
    resumes: createResumeRepo(db),
    interviews: createInterviewRepo(db),
    mistakes: createMistakeRepo(db),
    storage: createLocalDiskStorage(),
    localEmbed,
    pickLocalFolder,
    ops: createPgOpStore(db),
    llm: {
      create: (config: LlmConfigMap, rateLimitKey?: string) =>
        createLlmRouter(env, config, stubs, { rateLimitKey, defaultKeyLimiter, localEmbed }),
      envDefaults: () => env,
    },
    now: () => Date.now(),
    isoNow: () => new Date().toISOString(),
    newId: (prefix) => `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  };
}
