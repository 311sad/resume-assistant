/**
 * 本地 HTTP 适配器：node:http 收请求 → 归一化成 ApiRequest → functions/index.ts 的单一 dispatcher。
 * 前端 vite 已把 /api 代理到本进程（默认 127.0.0.1:8000），因此不需要额外 CORS。
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createDispatcher } from '../../functions/dispatch.ts';
import type { ApiRequest, ApiResponse, UploadedFile } from '../../functions/_shared/http.ts';
import { startRadarAutoCache } from '../../functions/_shared/radar_upstream.ts';
import { createDb } from './db.ts';
import { createServices } from './services.ts';

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const API_PREFIX = '/api/v1';

const port = Number(process.env.PORT ?? 8000);
const databaseUrl = process.env.DATABASE_URL ?? '';

if (!databaseUrl) {
  console.error('[server] 缺少 DATABASE_URL：复制 .env.example 为 .env，或先跑 docker compose up -d postgres');
  process.exit(1);
}

const db = createDb(databaseUrl);
const dispatcher = createDispatcher(createServices(db));

async function readPayload(req: IncomingMessage): Promise<{ body: unknown; files?: UploadedFile[] }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节上限`), { status: 413, code: 'VALIDATION_FAILED' });
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return { body: null };
  const buffer = Buffer.concat(chunks);
  const contentType = String(req.headers['content-type'] ?? '');

  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const webReq = new Request('http://127.0.0.1/upload', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: buffer,
    });
    const form = await webReq.formData();
    const fields: Record<string, string> = {};
    const files: UploadedFile[] = [];
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') {
        fields[key] = value;
      } else {
        const bytes = new Uint8Array(await value.arrayBuffer());
        files.push({
          filename: value.name || 'upload.bin',
          contentType: value.type || 'application/octet-stream',
          bytes,
        });
      }
    }
    return { body: fields, files };
  }

  const raw = buffer.toString('utf8');
  if (!raw.trim()) return { body: null };
  try {
    return { body: JSON.parse(raw) as unknown };
  } catch {
    return { body: raw };
  }
}

function toApiRequest(req: IncomingMessage, payload: { body: unknown; files?: UploadedFile[] }): ApiRequest {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  let path = url.pathname;
  if (path.startsWith(API_PREFIX)) path = path.slice(API_PREFIX.length) || '/';
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    headers[key] = Array.isArray(value) ? value.join(',') : String(value ?? '');
  }
  if (!headers['x-real-ip'] && req.socket?.remoteAddress) {
    headers['x-real-ip'] = req.socket.remoteAddress;
  }
  const query: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    query[key] = value;
  });
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST' && method !== 'PATCH' && method !== 'PUT' && method !== 'DELETE') {
    throw Object.assign(new Error(`不支持的方法 ${method}`), { status: 405, code: 'ROUTE_NOT_FOUND' });
  }
  return { method, path, query, headers, body: payload.body, params: {}, files: payload.files };
}

async function write(res: ServerResponse, out: ApiResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  if (out.stream) {
    res.writeHead(out.status, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      ...(out.headers ?? {}),
    });
    res.flushHeaders();
    for await (const frame of out.stream) {
      if (res.destroyed || res.writableEnded) break;
      res.write(frame);
    }
    if (!res.destroyed && !res.writableEnded) res.end();
    return;
  }

  const payload = JSON.stringify(out.body ?? {});
  res.writeHead(out.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    // 检索与幂等结果都不应被浏览器缓存，否则同 op_id 回放会拿到旧 body
    'cache-control': 'no-store',
    ...(out.headers ?? {}),
  });
  res.end(payload);
}

const server = createServer((req, res) => {
  void (async () => {
    try {
      const apiReq = toApiRequest(req, await readPayload(req));
      const out = await dispatcher.handle(apiReq);
      await write(res, out);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      const code = (err as { code?: string }).code ?? 'INTERNAL_ERROR';
      const message = (err as Error)?.message ?? String(err);
      if (res.headersSent || res.writableEnded) {
        console.error(`[server] 响应头已发送后发生异常 (${req.method} ${req.url}):`, err);
        if (!res.destroyed && !res.writableEnded) {
          try {
            const payload = JSON.stringify({ error: { code, message, retryable: false } });
            res.write(`event: error\ndata: ${payload}\n\n`);
          } catch {
            // 连接已断开时忽略写入失败
          } finally {
            res.end();
          }
        }
        return;
      }
      await write(res, {
        status,
        body: { error: { code, message, retryable: false } },
      });
    }
  })();
});

async function bootstrap(): Promise<void> {
  const rows = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM knowledge_bagu_chunks');
  const total = Number(rows[0]?.n ?? 0);
  server.listen(port, '127.0.0.1', () => {
    console.log(`[server] http://127.0.0.1:${port}${API_PREFIX} · LLM_MODE=${process.env.LLM_MODE ?? 'stub'} · 八股切片 ${total} 块`);
    if (total === 0) console.log('[server] 知识中心为空库：先跑 npm run seed');
    startRadarAutoCache({ log: (msg) => console.log(msg) });
  });
}

const shutdown = (signal: string) => {
  console.log(`[server] 收到 ${signal}，关闭连接池`);
  server.close(() => undefined);
  void db.close().finally(() => process.exit(0));
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

void bootstrap().catch((err) => {
  console.error('[server] 启动失败，数据库不可用？检查 docker compose ps 与 DATABASE_URL：', err);
  process.exit(1);
});
