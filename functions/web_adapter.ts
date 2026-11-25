/**
 * 运行时无关的 Web Fetch 适配入口（适用于 Qoder Sites Functions / Deno / Edge / Node Fetch）：
 * 将标准 Web Request（含 JSON、multipart/form-data）转换为 ApiRequest 交由单一 dispatcher 分发，
 * 并将 ApiResponse（含 SSE AsyncIterable）转换为标准 Web Response / ReadableStream。
 */

import type { ApiRequest, UploadedFile } from './_shared/http.ts';
import type { Dispatcher } from './dispatch.ts';

const ALLOWED_METHODS = new Set<ApiRequest['method']>(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);

export function createWebHandler(
  dispatcher: Dispatcher,
  apiPrefix = '/api/v1',
): (request: Request) => Promise<Response> {
  const encoder = new TextEncoder();

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase() as ApiRequest['method'];
    if (!ALLOWED_METHODS.has(method)) {
      return new Response(
        JSON.stringify({
          error: { code: 'ROUTE_NOT_FOUND', message: `不支持的方法 ${request.method}`, retryable: false },
        }),
        { status: 405, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }

    const url = new URL(request.url);
    let path = url.pathname;
    if (path.startsWith(apiPrefix)) {
      path = path.slice(apiPrefix.length) || '/';
    } else {
      // Qoder Sites 网关路径形如 /functions/v1/app-d<hash>/api/v1/...，按后缀定位统一入口
      const at = path.indexOf(apiPrefix);
      if (at >= 0) path = path.slice(at + apiPrefix.length) || '/';
    }

    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });

    let body: unknown = null;
    let files: UploadedFile[] | undefined;

    if (method !== 'GET' && method !== 'DELETE') {
      const ct = (headers['content-type'] ?? '').toLowerCase();
      if (ct.includes('multipart/form-data')) {
        const form = await request.formData();
        const fields: Record<string, string> = {};
        const uploaded: UploadedFile[] = [];
        for (const [key, value] of form.entries()) {
          if (typeof value === 'string') {
            fields[key] = value;
          } else {
            uploaded.push({
              filename: value.name || 'upload.bin',
              contentType: value.type || 'application/octet-stream',
              bytes: new Uint8Array(await value.arrayBuffer()),
            });
          }
        }
        body = fields;
        files = uploaded;
      } else {
        const raw = await request.text();
        if (raw.trim()) {
          try {
            body = JSON.parse(raw) as unknown;
          } catch {
            body = raw;
          }
        }
      }
    }

    const out = await dispatcher.handle({
      method,
      path,
      query,
      headers,
      body,
      params: {},
      files,
    });

    if (out.stream) {
      const iter = out.stream[Symbol.asyncIterator]();
      const readable = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await iter.next();
            if (next.done) {
              controller.close();
              return;
            }
            controller.enqueue(encoder.encode(next.value));
          } catch (err) {
            controller.error(err);
          }
        },
        async cancel() {
          if (iter.return) await iter.return();
        },
      });
      return new Response(readable, {
        status: out.status,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          ...(out.headers ?? {}),
        },
      });
    }

    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...(out.headers ?? {}),
      },
    });
  };
}
