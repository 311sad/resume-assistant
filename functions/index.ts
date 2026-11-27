/**
 * Qoder Sites Function 入口：平台注入托管数据库与对象存储，其余全部复用运行时无关的 dispatcher。
 * 本地 Node 开发不经此文件（server/src/index.ts 直接导入 dispatch.ts），故 `_qoder/` 不存在也不影响本机。
 */

import { createDatabaseClient } from './_qoder/backend.mjs';
import * as storageModule from './_qoder/storage.mjs';
import { setRadarPersistentCache } from './_shared/radar_upstream.ts';
import { createDispatcher } from './dispatch.ts';
import type { DataClient } from './sites/db.ts';
import { createRadarCache } from './sites/radar_cache.ts';
import { createSitesServices } from './sites/services.ts';
import type { PlatformStorage } from './sites/storage.ts';
import { createWebHandler } from './web_adapter.ts';

interface StorageModule {
  storage?: PlatformStorage;
  createStorageClient?: () => PlatformStorage;
}

const platform = storageModule as unknown as StorageModule;
const platformStorage = platform.storage ?? platform.createStorageClient?.();
if (!platformStorage) throw new Error('platform storage module unavailable');

const db = createDatabaseClient() as unknown as DataClient;
// 雷达页/详情缓存落托管库：换实例或冷启动后仍可命中，不再重复拉校招宝
setRadarPersistentCache(createRadarCache(db));

const handle = createWebHandler(createDispatcher(createSitesServices({ db, storage: platformStorage })));

Deno.serve(async (request: Request): Promise<Response> => {
  try {
    return await handle(request);
  } catch (error) {
    console.error('[function] unhandled error', error);
    return new Response(
      JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '服务暂时不可用', retryable: true } }),
      { status: 503, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
    );
  }
});
