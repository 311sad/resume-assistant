/**
 * Qoder Sites 云适配层回归：内存假 DB + 假对象存储 + 真实 dispatcher/web_adapter，跑主链路。
 * 不依赖 PostgreSQL、网络与平台凭据；`npm run unit:sites`。
 */

import { createDispatcher } from '../../functions/dispatch.ts';
import { createSitesServices } from '../../functions/sites/services.ts';
import type { DataClient, DbResult, Query, Row } from '../../functions/sites/db.ts';
import type { PlatformStorage } from '../../functions/sites/storage.ts';
import { createWebHandler } from '../../functions/web_adapter.ts';

/* ------------------------------------------------------------------ 假 DB */

interface Filter {
  op: string;
  col: string;
  val: unknown;
}

const iso = () => new Date().toISOString();

/** 与迁移建表口径一致的列默认值（平台 DDL 只允许简单默认） */
const TABLE_DEFAULTS: Record<string, Row> = {
  user_personas: { is_deleted: false },
  resumes: { is_deleted: false },
  resume_versions: {
    is_deleted: false,
    parent_version_id: null,
    analysis_mode: null,
    target_jd_text: null,
    last_analysis_report_json: null,
    change_summary: null,
  },
  knowledge_bagu_chunks: { is_deleted: false },
  knowledge_exemplar_chunks: { is_deleted: false, is_enabled: true },
  knowledge_interview_skills: { is_deleted: false },
  interview_sessions: { is_deleted: false },
  interview_questions: { is_deleted: false },
  mistake_book: { is_deleted: false, review_count: 0 },
  target_jds: { is_deleted: false },
  client_ops: {},
};

function likeToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/%/g, '.*').replace(/_/g, '.')}$`);
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const x = String(a ?? '');
  const y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
}

function matches(row: Row, f: Filter): boolean {
  const value = row[f.col] ?? null;
  switch (f.op) {
    case 'eq':
      return value === f.val;
    case 'neq':
      return value !== f.val;
    case 'in':
      return Array.isArray(f.val) && f.val.includes(value);
    case 'is':
      return f.val === null ? value === null : value === f.val;
    case 'not-is':
      return f.val === null ? value !== null : value !== f.val;
    case 'gt':
      return compare(value, f.val) > 0;
    case 'lt':
      return compare(value, f.val) < 0;
    case 'lte':
      return compare(value, f.val) <= 0;
    case 'like':
      return typeof value === 'string' && likeToRegExp(String(f.val)).test(value);
    default:
      return false;
  }
}

function project(row: Row, selected: string | null): Row {
  if (!selected || selected.trim() === '*') return { ...row };
  const out: Row = {};
  for (const col of selected.split(',').map((s) => s.trim()).filter(Boolean)) out[col] = row[col] ?? null;
  return out;
}

function createFakeDb(): { client: DataClient; tables: Map<string, Row[]> } {
  const tables = new Map<string, Row[]>();
  const rowsOf = (name: string): Row[] => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };

  const from = (name: string): Query => {
    if (!TABLE_DEFAULTS[name]) throw new Error(`fake db: 未登记的表 ${name}`);
    const rows = rowsOf(name);
    let mode: 'select' | 'insert' | 'insertIfAbsent' | 'update' | 'delete' = 'select';
    let values: Row | null = null;
    let conflict: string[] | null = null;
    let selected: string | null = null;
    let wantCount = false;
    let limit: number | null = null;
    let range: [number, number] | null = null;
    const filters: Filter[] = [];
    const orders: Array<{ col: string; asc: boolean }> = [];

    const execute = (): DbResult<Row[]> => {
      let data: Row[];
      if (mode === 'insert' || mode === 'insertIfAbsent') {
        const payload = values ?? {};
        if (mode === 'insertIfAbsent' && conflict) {
          const hit = rows.some((row) => conflict!.every((col) => row[col] === payload[col]));
          if (hit) return { data: [], error: null, count: null };
        }
        const row: Row = { created_at: iso(), updated_at: iso(), ...TABLE_DEFAULTS[name], ...payload };
        rows.push(row);
        data = [row];
      } else if (mode === 'update') {
        const hits = rows.filter((row) => filters.every((f) => matches(row, f)));
        for (const row of hits) Object.assign(row, values ?? {});
        data = hits;
      } else if (mode === 'delete') {
        const hits = rows.filter((row) => filters.every((f) => matches(row, f)));
        for (const row of hits) rows.splice(rows.indexOf(row), 1);
        data = hits;
      } else {
        data = rows.filter((row) => filters.every((f) => matches(row, f)));
      }

      if (mode === 'select') {
        for (const { col, asc } of [...orders].reverse()) {
          data = [...data].sort((a, b) => (asc ? 1 : -1) * compare(a[col], b[col]));
        }
      }
      const count = mode === 'select' && wantCount ? data.length : null;
      if (mode === 'select') {
        if (range) data = data.slice(range[0], range[1] + 1);
        else if (limit !== null) data = data.slice(0, limit);
      }
      return { data: data.map((row) => project(row, selected)), error: null, count };
    };

    const query = {
      select(cols?: string, options?: { count?: 'exact' }) {
        selected = cols ?? null;
        wantCount = options?.count === 'exact';
        return query;
      },
      insert(v: Row) {
        mode = 'insert';
        values = v;
        return query;
      },
      insertIfAbsent(v: Row, o: { onConflict: string }) {
        mode = 'insertIfAbsent';
        values = v;
        conflict = o.onConflict.split(',').map((s) => s.trim());
        return query;
      },
      update(v: Row) {
        mode = 'update';
        values = v;
        return query;
      },
      delete() {
        mode = 'delete';
        return query;
      },
      eq(col: string, val: unknown) {
        filters.push({ op: 'eq', col, val });
        return query;
      },
      neq(col: string, val: unknown) {
        filters.push({ op: 'neq', col, val });
        return query;
      },
      in(col: string, val: unknown[]) {
        filters.push({ op: 'in', col, val });
        return query;
      },
      is(col: string, val: null | boolean) {
        filters.push({ op: 'is', col, val });
        return query;
      },
      not(col: string, operator: string, val: unknown) {
        filters.push({ op: `not-${operator}`, col, val });
        return query;
      },
      gt(col: string, val: unknown) {
        filters.push({ op: 'gt', col, val });
        return query;
      },
      lt(col: string, val: unknown) {
        filters.push({ op: 'lt', col, val });
        return query;
      },
      lte(col: string, val: unknown) {
        filters.push({ op: 'lte', col, val });
        return query;
      },
      like(col: string, pattern: string) {
        filters.push({ op: 'like', col, val: pattern });
        return query;
      },
      order(col: string, options?: { ascending?: boolean }) {
        orders.push({ col, asc: options?.ascending !== false });
        return query;
      },
      limit(n: number) {
        limit = n;
        return query;
      },
      range(from: number, to: number) {
        range = [from, to];
        return query;
      },
      maybeSingle() {
        const result = execute();
        return Promise.resolve({ data: result.data[0] ?? null, error: null, count: result.count });
      },
      single() {
        const result = execute();
        return Promise.resolve({ data: result.data[0] ?? null, error: null, count: result.count });
      },
      then(onFulfilled?: (v: DbResult<Row[]>) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(execute()).then(onFulfilled, onRejected);
      },
    };
    return query as unknown as Query;
  };

  return { client: { from } as DataClient, tables };
}

/* -------------------------------------------------------------- 假对象存储 */

function createFakeStorage(): PlatformStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  return {
    objects: new Map(),
    async upload(path, body, options) {
      if (!options?.upsert && objects.has(path)) throw new Error('object_exists');
      objects.set(path, { bytes: body, type: options?.contentType ?? 'application/octet-stream' });
      this.objects.set(path, body);
      return { ok: true };
    },
    async download(path) {
      const found = objects.get(path);
      if (!found) throw new Error('storage_object_not_found');
      return new Response(found.bytes, { status: 200, headers: { 'content-type': found.type } });
    },
    async remove(paths) {
      for (const path of paths) objects.delete(path);
      return { ok: true };
    },
  };
}

/* ---------------------------------------------------------------- 请求驱动 */

const CLIENT = 'client-alpha';
const GATEWAY = `https://offerspec-demo.qoder.website/functions/v1/app-d${'0'.repeat(32)}/api/v1`;

const db = createFakeDb();
const storage = createFakeStorage();
const handle = createWebHandler(createDispatcher(createSitesServices({ db: db.client, storage })));

let opSeq = 0;
const nextOp = (prefix: string) => `${prefix}-${(opSeq += 1)}`;

async function call(
  method: string,
  path: string,
  options: { client?: string | null; body?: unknown; form?: FormData; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.client !== null) headers['x-client-id'] = options.client ?? CLIENT;
  let body: string | FormData | undefined;
  if (options.form) {
    body = options.form;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await handle(new Request(`${GATEWAY}${path}`, { method, headers, body }));
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

let failures = 0;

function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) {
    console.log(`  ✓ ${name}`);
    return;
  }
  failures += 1;
  console.log(`  ✗ ${name}`);
  if (extra !== undefined) console.log(`    ${JSON.stringify(extra).slice(0, 400)}`);
}

const run = async (): Promise<void> => {
  /* 1. 网关路径剥离 / 存活 / 错误分支 */
  const health = await call('GET', '/health', { client: null });
  check('网关前缀剥离后 /health 可用且走公共种子作用域', health.status === 200 && health.json?.ok === true, health);

  const routes = await call('GET', '/routes');
  check('路由表自述可用', routes.status === 200 && routes.json?.total >= 50, routes.json?.total);

  const noClient = await call('GET', '/persona', { client: null });
  check('缺少 X-Client-ID 被拒绝', noClient.status === 400 && noClient.json?.error?.code === 'CLIENT_ID_INVALID', noClient);

  const unknown = await call('GET', '/nope');
  check('未知端点返回 404', unknown.status === 404 && unknown.json?.error?.code === 'ROUTE_NOT_FOUND', unknown);

  /* 2. 画像：写入 + 幂等回放 + 读回 */
  const personaBody = {
    targetRole: 'AI Agent 开发',
    stage: '日常实习',
    backgroundNote: 'RAG / Agent 项目经验',
    extraTags: ['RAG'],
    op_id: nextOp('op-persona'),
  };
  const personaPut = await call('PUT', '/persona', { body: personaBody });
  check(
    '画像写入成功',
    personaPut.status === 200 && personaPut.json?.persona?.configured === true && personaPut.json?.replayed === false,
    personaPut,
  );
  const personaReplay = await call('PUT', '/persona', { body: personaBody });
  check('同一 op_id 重放不重复执行', personaReplay.status === 200 && personaReplay.json?.replayed === true, personaReplay);
  const personaGet = await call('GET', '/persona');
  check('画像读回一致', personaGet.json?.persona?.targetRole === 'AI Agent 开发', personaGet.json);

  /* 3. 目标 JD */
  const jdPost = await call('POST', '/target_jds', {
    body: {
      title: 'AI Agent 实习',
      job_role: 'AI Agent 开发',
      content_md: '# 岗位描述\n负责 Agent 工具编排与 RAG 链路。',
      op_id: nextOp('op-jd'),
    },
  });
  check('目标 JD 创建', jdPost.status === 201 && String(jdPost.json?.item?.id).startsWith('jd:'), jdPost);
  const jdList = await call('GET', '/target_jds');
  check('目标 JD 列表', jdList.json?.total === 1, jdList.json);

  /* 4. 简历主链路：创建 v1 → 追加 v2 → 读取 → 改版本 → 删 v1 */
  const resumePost = await call('POST', '/resumes', {
    body: { title: '测试简历', op_id: nextOp('op-resume') },
  });
  const resumeId = resumePost.json?.resume?.id;
  check(
    '简历创建并落 v1',
    resumePost.status === 201 && Boolean(resumeId) && resumePost.json?.version?.versionNo === 1,
    resumePost,
  );

  const versionPost = await call('POST', `/resumes/${resumeId}/versions`, {
    body: { analysisMode: 'general', changeSummary: '第二版', op_id: nextOp('op-ver') },
  });
  const v2 = versionPost.json?.version;
  check('追加 v2 且版本号递增', versionPost.status === 201 && v2?.versionNo === 2, versionPost);

  const resumeGet = await call('GET', `/resumes/${resumeId}`);
  check(
    '简历详情含两版且 current 指向 v2',
    resumeGet.json?.versions?.length === 2 && resumeGet.json?.resume?.currentVersionId === v2.id,
    resumeGet.json,
  );

  const versionPatch = await call('PATCH', `/resumes/${resumeId}/versions/${v2.id}`, {
    body: { analysisMode: 'jd_targeted', targetJdText: 'JD 原文', usedExemplarRag: true },
  });
  check(
    '版本快照更新生效',
    versionPatch.status === 200 &&
      versionPatch.json?.version?.analysisMode === 'jd_targeted' &&
      versionPatch.json?.version?.usedExemplarRag === true,
    versionPatch,
  );

  const v1Id = resumePost.json?.version?.id;
  const versionDelete = await call('DELETE', `/resumes/${resumeId}/versions/${v1Id}`);
  check(
    '删除旧版并把 current 留在 v2',
    versionDelete.status === 200 && versionDelete.json?.nextCurrentVersionId === v2.id,
    versionDelete,
  );

  const isolated = await call('GET', `/resumes/${resumeId}`, { client: 'client-beta' });
  check('跨 client 读取被隔离', isolated.status === 404, isolated);

  /* 5. 知识中心：导入 → 列表/分面 → 检索 */
  const markdown = [
    '## JavaScript',
    '',
    '### 什么是事件循环？',
    '',
    '答：宏任务、微任务与渲染时机。',
    '',
    '### 闭包的应用场景？',
    '',
    '答：模块封装、缓存与柯里化。',
  ].join('\n');
  const baguPost = await call('POST', '/knowledge/bagu', {
    body: { job_role: '前端开发', source_doc: 'unit/frontend.md', markdown, op_id: nextOp('op-bagu') },
  });
  const chunkCount = baguPost.json?.chunkCount;
  check('八股切片导入', baguPost.status === 201 && chunkCount === 2, baguPost);

  const baguList = await call('GET', '/knowledge/bagu?job_role=前端开发');
  check('八股列表与总数', baguList.json?.total === 2, baguList.json);

  const facets = await call('GET', '/knowledge/bagu/facets');
  check(
    '分面统计在内存聚合下正确',
    facets.json?.total === 2 && facets.json?.embeddingReady === 0 && facets.json?.jobRoles?.length === 1,
    facets.json,
  );

  const search = await call('POST', '/knowledge/search', {
    body: { query: '事件循环 宏任务', job_role: '前端开发', top_k: 3 },
  });
  check(
    '无向量模型时降级为 BM25 且命中',
    search.status === 200 && search.json?.engine === 'bm25' && search.json?.hits?.length > 0,
    search.json,
  );

  const chunkId = baguPost.json?.items?.[0]?.id;
  const chunkGet = await call('GET', `/knowledge/bagu/${encodeURIComponent(chunkId)}`);
  check('单切片原文可读', chunkGet.status === 200 && chunkGet.json?.item?.id === chunkId, chunkGet);

  const embStatus = await call('GET', '/knowledge/embeddings/status');
  check(
    '向量状态统计（未配置模型）',
    embStatus.status === 200 && embStatus.json?.bagu?.total === 2 && embStatus.json?.embeddingReadyForSync === false,
    embStatus,
  );

  /* 6. 对象存储 + 视觉转写（stub） */
  const form = new FormData();
  form.append('op_id', nextOp('op-upload'));
  form.append('file', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), 'page.png');
  const upload = await call('POST', '/storage/upload', { form });
  const storageKey = upload.json?.storage_key;
  check(
    'multipart 上传落到平台对象存储',
    upload.status === 201 && typeof storageKey === 'string' && storage.objects.size === 2,
    upload,
  );

  const ocr = await call('POST', '/parse/vision-ocr', {
    body: { storage_keys: [storageKey], file_name: 'page.png', target_kind: 'resume', op_id: nextOp('op-ocr') },
  });
  check(
    '视觉转写读回存储字节并给出 Markdown',
    ocr.status === 200 && typeof ocr.json?.markdown === 'string' && ocr.json.markdown.includes('page.png'),
    ocr,
  );

  const foreignKey = await call('POST', '/parse/vision-ocr', {
    body: { storage_keys: [storageKey], op_id: nextOp('op-ocr-b') },
    client: 'client-beta',
  });
  check('他人 storage_key 不可读', foreignKey.status === 404, foreignKey);

  /* 7. 错题本：批量收录 → 列表 → 掌握态 */
  const mistakePost = await call('POST', '/mistakes/batch', {
    body: {
      items: [
        {
          questionId: 'q-unit-1',
          jobRole: '前端开发',
          mainQuestion: '事件循环的宏任务与微任务顺序？',
          standardAnswerMd: '答：同步 → 微任务 → 宏任务。',
          score: 6,
          maxScore: 10,
          op_id: nextOp('op-mistake'),
        },
      ],
    },
  });
  const mistakeId = mistakePost.json?.items?.[0]?.id;
  check('错题批量收录', mistakePost.status === 201 && Boolean(mistakeId), mistakePost);

  const mistakeList = await call('GET', '/mistakes');
  check('错题列表', mistakeList.json?.total === 1, mistakeList.json);

  const mastery = await call('PATCH', `/mistakes/${encodeURIComponent(mistakeId)}`, {
    body: { mastery_status: 'mastered' },
  });
  check(
    '掌握态切换并累计复习次数',
    mastery.status === 200 && mastery.json?.item?.masteryStatus === 'mastered' && mastery.json?.item?.reviewCount === 1,
    mastery,
  );

  /* 8. 模型状态：云端无服务端 Key 时明确走 stub */
  const models = await call('GET', '/models/status');
  check('模型状态返回 stub 事实', models.status === 200 && models.json?.mode === 'stub', models);
};

run()
  .catch((error) => {
    failures += 1;
    console.error('[unit:sites] 未捕获异常', error);
  })
  .finally(() => {
    console.log(failures === 0 ? '[unit:sites] 全部通过' : `[unit:sites] ${failures} 项未通过`);
    process.exit(failures === 0 ? 0 : 1);
  });
