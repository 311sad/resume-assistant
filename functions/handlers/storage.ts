/**
 * 原件上传 handler：按第五节契约存 Object Storage（本地开发落盘）并返回 storage_key。
 * 上传一定带 op_id：同一次重试只落一次，避免网络抖动把同一份简历存成两个 Key。
 */

import { ApiError, jsonOk, readBodyObject, readOpId } from '../_shared/http.ts';
import { runIdempotent } from '../_shared/ops.ts';
import type { HandlerCtx } from '../context.ts';
import type { StoredObject } from '../services.ts';

const MAX_FILES_PER_REQUEST = 8;

export async function uploadStorage(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const files = ctx.req.files ?? [];
  if (files.length === 0) {
    throw new ApiError('VALIDATION_FAILED', 'multipart/form-data 里没找到 file 字段，未做任何写入', {
      detail: { hint: '字段名固定为 file；可选 op_id 字段或 X-Op-ID 请求头' },
    });
  }
  if (files.length > MAX_FILES_PER_REQUEST) {
    throw new ApiError('VALIDATION_FAILED', `单次最多上传 ${MAX_FILES_PER_REQUEST} 个文件，收到 ${files.length} 个`);
  }

  const opId = readOpId(ctx.req.headers, body);
  if (!opId) {
    throw new ApiError('VALIDATION_FAILED', '上传必须携带 op_id（X-Op-ID 请求头或表单 op_id 字段）', {
      detail: { reason: '文件内容无法与重试请求去重，只能靠调用方给的操作 ID 兜住' },
    });
  }

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'storage.upload' },
    async () => {
      const items: StoredObject[] = [];
      for (const file of files) {
        items.push(
          await ctx.services.storage.put({
            clientId: ctx.clientId,
            filename: file.filename,
            contentType: file.contentType,
            bytes: file.bytes,
          }),
        );
      }
      return { items, storage_key: items[0].storage_key, op_id: opId };
    },
  );
  return jsonOk({ ...outcome.result, replayed: outcome.replayed }, 201);
}
