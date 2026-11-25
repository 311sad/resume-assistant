/**
 * 平台对象存储适配：StoragePort 契约不变，原件放 Site Storage，元数据以同目录 sidecar 保存。
 * 对象路径由服务端生成（clientId 取 SHA-256 摘要段），浏览器无法指定他人路径。
 */

import { ApiError } from '../_shared/http.ts';
import type { StoragePort, StoredObject } from '../services.ts';

export interface PlatformStorage {
  upload(path: string, body: Uint8Array, options?: { contentType?: string; upsert?: boolean }): Promise<unknown>;
  download(path: string): Promise<Response>;
  remove(paths: string[]): Promise<unknown>;
}

const PATH_RE = /^uploads\/[0-9a-f]{16}\/[A-Za-z0-9._-]+$/;

function safeName(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'file.bin';
}

async function tenantSegment(clientId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientId));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function storageFailure(action: string): ApiError {
  return new ApiError('STORAGE_UNAVAILABLE', `对象存储${action}失败`, { status: 503, retryable: true });
}

/** 平台 sidecar 文件名仍是普通对象：<key>.meta.json */
function metaPath(key: string): string {
  return `${key}.meta.json`;
}

export function createSitesStorage(platform: PlatformStorage): StoragePort {
  return {
    async put({ clientId, filename, contentType, bytes }) {
      const segment = await tenantSegment(clientId);
      const key = `uploads/${segment}/${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}-${safeName(filename)}`;
      const meta: StoredObject = {
        storage_key: key,
        client_id: clientId,
        filename: filename.slice(0, 200),
        content_type: contentType,
        size: bytes.byteLength,
      };
      try {
        await platform.upload(key, bytes, { contentType: contentType || 'application/octet-stream', upsert: false });
        await platform.upload(metaPath(key), new TextEncoder().encode(JSON.stringify(meta)), {
          contentType: 'application/json',
          upsert: false,
        });
      } catch {
        throw storageFailure('写入');
      }
      return meta;
    },

    async get(clientId, storageKey) {
      if (!PATH_RE.test(storageKey) || storageKey.includes('..')) return null;
      const segment = await tenantSegment(clientId);
      if (!storageKey.startsWith(`uploads/${segment}/`)) return null;
      try {
        const metaRes = await platform.download(metaPath(storageKey));
        if (!metaRes.ok) return null;
        const meta = (await metaRes.json()) as StoredObject;
        if (meta.client_id !== clientId || meta.storage_key !== storageKey) return null;
        const fileRes = await platform.download(storageKey);
        if (!fileRes.ok) return null;
        const bytes = new Uint8Array(await fileRes.arrayBuffer());
        return { meta, bytes };
      } catch {
        return null;
      }
    },
  };
}
