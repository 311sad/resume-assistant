/**
 * 多模态视觉 OCR handler（POST /api/v1/parse/vision-ocr）：
 * - 只接收已上传至 Storage 的 storage_keys[]（不收大 Base64 请求体，见架构文档 3.2）；
 * - 单次强限最多 5 页，防止超时与 VLM 额度失控；
 * - 携带 op_id 幂等回放，网络抖动重放不二次调用视觉模型。
 */

import { ApiError, readBodyObject, readOpId } from '../_shared/http.ts';
import type { ChatContentPart } from '../_shared/llm_router.ts';
import { deterministicOpId, runIdempotent } from '../_shared/ops.ts';
import { buildVisionOcrPrompt } from '../_shared/prompts.ts';
import type { HandlerCtx } from '../context.ts';

export const MAX_VISION_OCR_PAGES = 5;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function unwrapMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export async function parseVisionOcr(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const rawKeys = Array.isArray(body.storage_keys) ? body.storage_keys : [];
  const storageKeys = rawKeys
    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    .map((k) => k.trim());

  if (storageKeys.length === 0) {
    throw new ApiError('VALIDATION_FAILED', '缺少 storage_keys[]：请先将页面图上传至存储后再发起视觉转写');
  }
  if (storageKeys.length > MAX_VISION_OCR_PAGES) {
    throw new ApiError(
      'VALIDATION_FAILED',
      `单次视觉转写最多支持 ${MAX_VISION_OCR_PAGES} 页，当前收到 ${storageKeys.length} 页`,
    );
  }

  const fileName = typeof body.file_name === 'string' && body.file_name.trim() ? body.file_name.trim() : 'scan.pdf';
  const targetKind: 'resume' | 'general' = body.target_kind === 'resume' ? 'resume' : 'general';
  const opId =
    readOpId(ctx.req.headers, body) ||
    deterministicOpId('vision-ocr', ctx.clientId, ...(targetKind === 'resume' ? ['resume', ...storageKeys] : storageKeys));

  const outcome = await runIdempotent(
    ctx.services.ops,
    { client_id: ctx.clientId, op_id: opId, kind: 'parse.vision_ocr' },
    async () => {
      const visionDetail = ctx.llm.resolve('vision_ocr').visionDetail ?? 'high';
      const imageParts: ChatContentPart[] = [];
      for (const key of storageKeys) {
        const stored = await ctx.services.storage.get(ctx.clientId, key);
        if (!stored) {
          throw new ApiError('NOT_FOUND', `存储对象 ${key} 不存在或不属于当前工作区`);
        }
        const mime =
          stored.meta.content_type && stored.meta.content_type.startsWith('image/')
            ? stored.meta.content_type
            : 'image/jpeg';
        const dataUrl = `data:${mime};base64,${bytesToBase64(stored.bytes)}`;
        imageParts.push({
          type: 'image_url',
          image_url: { url: dataUrl, detail: visionDetail },
        });
      }

      const basePrompt = buildVisionOcrPrompt(storageKeys.length, targetKind);
      const userText =
        typeof basePrompt[1]?.content === 'string'
          ? `${basePrompt[1].content}（文件名：${fileName}）`
          : `共 ${storageKeys.length} 页图像（${fileName}），按阅读顺序合并为一份 Markdown。`;

      const llmRes = await ctx.llm.chat({
        stage: 'vision_ocr',
        messages: [
          basePrompt[0],
          {
            role: 'user',
            content: [{ type: 'text', text: userText }, ...imageParts],
          },
        ],
        timeoutMs: 60_000,
        meta: { kind: 'vision_ocr', targetKind, fileName, pageCount: storageKeys.length },
      });

      return {
        markdown: unwrapMarkdownFence(llmRes.text),
        structured: targetKind === 'resume',
        pageCount: storageKeys.length,
        engine: llmRes.engine,
        model: llmRes.model,
        op_id: opId,
      };
    },
  );

  return { ...outcome.result, replayed: outcome.replayed };
}
