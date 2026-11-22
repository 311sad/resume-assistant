/**
 * 运行时无关核心的回归单测：检索融合、写幂等状态机、简历真源校验。
 * 不依赖数据库与网络，`npm run unit` 随时可跑。
 */

import {
  buildBm25Index,
  clearIndexCache,
  cosine,
  rrfFusion,
  searchHybrid,
  type HybridDoc,
} from '../../functions/_shared/hybrid_rag.ts';
import { OpConflictError, STALE_PENDING_MS, runIdempotent, type OpRecord, type OpStore } from '../../functions/_shared/ops.ts';
import {
  buildEvaluatorPrompt,
  buildInterviewerQuestionPrompt,
  buildResumeAnalysisPrompt,
  buildSkillDistillPrompt,
  stripReferenceAnswer,
} from '../../functions/_shared/prompts.ts';
import { chunkBaguMarkdown } from '../../functions/_shared/bagu_chunker.ts';
import { createLlmRouter, createRateLimiter } from '../../functions/_shared/llm_router.ts';
import { createDispatcher } from '../../functions/index.ts';
import { createWebHandler } from '../../functions/web_adapter.ts';
import { normalizeExtractedModules } from '../../functions/handlers/resumes.ts';
import { parseVisionOcr } from '../../functions/handlers/parse.ts';
import type { HandlerCtx } from '../../functions/context.ts';
import type { Services, StoragePort, StoredObject } from '../../functions/services.ts';
import {
  applyFieldPatches,
  countPlaceholders,
  exemplarEntries,
  normalizeSections,
  renderResumeContentMd,
  toExemplarChunks,
  type ResumeModules,
} from '../../functions/_shared/resume_schema.ts';

let failures = 0;

function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) {
    console.log(`  ✓ ${name}`);
    return;
  }
  failures += 1;
  console.log(`  ✗ ${name}`);
  if (extra !== undefined) console.log(`    ${JSON.stringify(extra).slice(0, 300)}`);
}

/* ---------------------------------------------------------------- 1. 检索融合 */

const docs: HybridDoc[] = [
  {
    id: 'd-rag',
    jobRole: 'AI Agent 开发',
    category: 'RAG',
    title: 'RAG 检索链路怎么降低幻觉？',
    contentMd: '### RAG 检索链路怎么降低幻觉？\n\n答：召回质量、重排、引用约束与拒答策略。' + '向量检索 ' .repeat(3),
  },
  {
    id: 'd-react',
    jobRole: 'AI Agent 开发',
    category: 'Agent',
    title: 'ReAct 与 Plan-and-Execute 的差异？',
    contentMd: '### ReAct 与 Plan-and-Execute 的差异？\n\n答：边想边做与先规划后执行。',
  },
  {
    id: 'd-milvus',
    jobRole: '前端开发',
    category: '存储',
    title: 'Milvus 的索引类型有哪些？',
    contentMd: '### Milvus 的索引类型有哪些？\n\n答：IVF_FLAT、HNSW 等。',
  },
];

const bm25Only = searchHybrid({ corpus: docs, corpusKey: 'unit:bm25', query: 'RAG 检索 幻觉', topK: 3 });
check('纯 BM25 命中并标注 degraded', bm25Only.engine === 'bm25' && bm25Only.degraded === true && bm25Only.hits[0].doc.id === 'd-rag', bm25Only.hits.map((h) => h.doc.id));
check('岗位外的文档不会进候选（调用方已过滤）', bm25Only.candidateCount === 3, bm25Only.candidateCount);
check('命中词被记录下来', bm25Only.hits[0].matchedTerms.length > 0, bm25Only.hits[0].matchedTerms);

const withVectors: HybridDoc[] = docs.map((d) => ({
  ...d,
  embedding: d.id === 'd-react' ? [1, 0, 0] : d.id === 'd-rag' ? [0.9, 0.1, 0] : [0, 0, 1],
  embeddingDim: 3,
}));
const fused = searchHybrid({
  corpus: withVectors,
  corpusKey: 'unit:fusion',
  query: 'RAG 检索 幻觉',
  queryEmbedding: [1, 0, 0],
  topK: 3,
});
check('双路时 engine 切到 bm25+vector', fused.engine === 'bm25+vector' && fused.degraded === false, fused.engine);
check(
  '两路都命中的切片排第一，RRF 分为两路名次贡献之和',
  fused.hits[0].doc.id === 'd-rag' && Math.abs(fused.hits[0].score - (1 / 61 + 1 / 62)) < 1e-9,
  fused.hits.map((h) => ({ id: h.doc.id, score: Number(h.score.toFixed(6)), bm25: h.bm25Score, vec: h.vectorScore })),
);
check(
  '只有向量命中的切片也能进候选（BM25 分为 0）',
  fused.hits[1]?.doc.id === 'd-react' && fused.hits[1].bm25Score === 0 && (fused.hits[1].vectorScore ?? 0) > 0,
  fused.hits.map((h) => h.doc.id),
);
check('两路都没命中的不进结果', fused.hits.length === 2, fused.hits.map((h) => h.doc.id));

const dimMismatch = searchHybrid({
  corpus: docs.map((d) => ({ ...d, embedding: [1, 2, 3], embeddingDim: 3 })),
  corpusKey: 'unit:dim',
  query: 'RAG',
  queryEmbedding: [1, 2, 3, 4],
});
check('查询向量维度与库内不一致时退回纯 BM25', dimMismatch.engine === 'bm25' && dimMismatch.degraded === true, dimMismatch.engine);

check('cosine 维度不一致返回 0', cosine([1, 2], [1, 2, 3]) === 0, cosine([1, 2], [1, 2, 3]));
check('cosine 同向为 1', Math.abs(cosine([2, 0], [5, 0]) - 1) < 1e-9);
const fusedEmpty = rrfFusion([[{ id: 'a', rank: 1 }], []]);
check('缺席分路不贡献 RRF 分', Math.abs((fusedEmpty.get('a') ?? 0) - 1 / 61) < 1e-9, fusedEmpty.get('a'));

// 粗筛护栏：造 2001 条候选，只有少数含查询词
const bigCorpus: HybridDoc[] = Array.from({ length: 2001 }, (_, i) => ({
  id: `big-${i}`,
  jobRole: '后端开发',
  category: '存储',
  title: `无关条目 ${i}`,
  contentMd: `### 无关条目 ${i}\n\n正文里没有任何命中词，只有编号 ${i}。`,
}));
bigCorpus[777] = { ...bigCorpus[777], id: 'big-hit', title: 'WAL  checkpoints 触发条件', contentMd: '### WAL checkpoints 触发条件\n\ncheckpoint 触发条件说明。' };
const guarded = searchHybrid({ corpus: bigCorpus, corpusKey: 'unit:guard', query: 'WAL checkpoints 触发条件', topK: 3 });
check('超过 2000 候选时先粗筛', guarded.prefiltered === true && guarded.scannedCount < guarded.candidateCount, {
  scanned: guarded.scannedCount,
  candidate: guarded.candidateCount,
});
check('粗筛后仍能命中目标切片', guarded.hits.some((h) => h.doc.id === 'big-hit'), guarded.hits.map((h) => h.doc.id));

// 索引缓存：同键不重建，直到显式失效
const staleCorpus: HybridDoc[] = [{ id: 'cache-1', jobRole: '前端开发', category: '构建', title: 'Tree shaking 原理', contentMd: '### Tree shaking 原理\n\nESM 静态分析。' }];
const firstPass = searchHybrid({ corpus: staleCorpus, corpusKey: 'unit:cache', query: 'Tree shaking 原理' });
const editedCorpus: HybridDoc[] = [{ ...staleCorpus[0], contentMd: '### Tree shaking 原理\n\n完全不同的正文，提到 Vite 预构建。' }];
const cachedPass = searchHybrid({ corpus: editedCorpus, corpusKey: 'unit:cache', query: 'Vite 预构建' });
check('同 corpusKey 复用缓存索引（改内容不自动重建）', cachedPass.hits.length === 0, cachedPass.hits.map((h) => h.doc.id));
clearIndexCache('unit:');
const afterClear = searchHybrid({ corpus: editedCorpus, corpusKey: 'unit:cache', query: 'Vite 预构建' });
check('clearIndexCache 后新内容可召回', afterClear.hits.length === 1 && firstPass.hits.length === 1, {
  afterClear: afterClear.hits.map((h) => h.doc.id),
});

const rebuilt = buildBm25Index(docs);
check('索引按文档数建 termFreq', rebuilt.termFreq.length === docs.length && rebuilt.avgLength > 0, rebuilt.avgLength);

/* ------------------------------------------------------------------- 2. 写幂等 */

class MemoryOpStore implements OpStore {
  rows = new Map<string, OpRecord>();
  writes: Array<{ opId: string; status: string }> = [];

  private key(clientId: string, opId: string): string {
    return `${clientId}|${opId}`;
  }

  async insertPending(op: { client_id: string; op_id: string; kind: string }): Promise<OpRecord | null> {
    const key = this.key(op.client_id, op.op_id);
    const existing = this.rows.get(key);
    if (existing) return existing;
    const at = Date.now();
    this.rows.set(key, {
      client_id: op.client_id,
      op_id: op.op_id,
      kind: op.kind,
      status: 'pending',
      result_json: null,
      created_at: at,
      updated_at: at,
    });
    return null;
  }

  async claimRetry(clientId: string, opId: string, staleBeforeMs: number): Promise<boolean> {
    const row = this.rows.get(this.key(clientId, opId));
    if (!row) return false;
    if (row.status === 'failed' || (row.status === 'pending' && row.updated_at < staleBeforeMs)) {
      row.status = 'pending';
      row.updated_at = Date.now();
      return true;
    }
    return false;
  }

  async get(clientId: string, opId: string): Promise<OpRecord | null> {
    return this.rows.get(this.key(clientId, opId)) ?? null;
  }

  async markDone(clientId: string, opId: string, resultJson: unknown): Promise<void> {
    const row = this.rows.get(this.key(clientId, opId));
    if (!row) return;
    row.status = 'done';
    row.result_json = resultJson;
    row.updated_at = Date.now();
    this.writes.push({ opId, status: 'done' });
  }

  async markFailed(clientId: string, opId: string, detail: unknown): Promise<void> {
    const row = this.rows.get(this.key(clientId, opId));
    if (!row) return;
    row.status = 'failed';
    row.result_json = detail;
    row.updated_at = Date.now();
    this.writes.push({ opId, status: 'failed' });
  }
}

const store = new MemoryOpStore();
let executions = 0;
const firstWrite = { client_id: 'c1', op_id: 'a', kind: 'test.write' };
const run1 = await runIdempotent(store, firstWrite, async () => {
  executions += 1;
  return { value: executions };
});
const run2 = await runIdempotent(store, firstWrite, async () => {
  executions += 1;
  return { value: executions };
});
check('首发执行一次', run1.replayed === false && run1.result.value === 1, run1);
check('同 op_id 回放不再执行（不二次计费）', run2.replayed === true && run2.result.value === 1 && executions === 1, {
  replayed: run2.replayed,
  value: run2.result.value,
  executions,
});

const failStore = new MemoryOpStore();
let attempts = 0;
await check(
  '执行异常时落 failed 并抛出原错误',
  await runIdempotent(failStore, { client_id: 'c2', op_id: 'b', kind: 'test.fail' }, async () => {
    attempts += 1;
    throw new Error('模型超时');
  })
    .then(() => false)
    .catch((err: Error) => err.message === '模型超时' && failStore.rows.get('c2|b')?.status === 'failed'),
);
const retryAfterFail = await runIdempotent(failStore, { client_id: 'c2', op_id: 'b', kind: 'test.fail' }, async () => {
  attempts += 1;
  return 'ok';
});
check('failed 后同 op_id 可续跑并转 done', attempts === 2 && retryAfterFail.replayed === false && retryAfterFail.resumed === true, {
  attempts,
  outcome: retryAfterFail,
});

// 并发重试 failed op_id：claimRetry 原子抢占只允许 1 个进入 execute，另 1 个报 409
const raceStore = new MemoryOpStore();
await raceStore.insertPending({ client_id: 'c-race', op_id: 'r1', kind: 'test.race' });
await raceStore.markFailed('c-race', 'r1', { message: 'boom' });
let raceRuns = 0;
const [rA, rB] = await Promise.allSettled([
  runIdempotent(raceStore, { client_id: 'c-race', op_id: 'r1', kind: 'test.race' }, async () => {
    raceRuns += 1;
    await new Promise((r) => setTimeout(r, 15));
    return 'won';
  }),
  runIdempotent(raceStore, { client_id: 'c-race', op_id: 'r1', kind: 'test.race' }, async () => {
    raceRuns += 1;
    return 'second';
  }),
]);
check(
  '并发重试 failed op_id 只执行一次，竞争者收到 409',
  raceRuns === 1 &&
    ((rA.status === 'fulfilled' && rB.status === 'rejected' && rB.reason instanceof OpConflictError) ||
      (rB.status === 'fulfilled' && rA.status === 'rejected' && rA.reason instanceof OpConflictError)),
  { raceRuns, rA: rA.status, rB: rB.status },
);

const stripped = stripReferenceAnswer('### Q1\n\n**考察点**：RRF 原理\n\n**示例答案**：1/(k+rank) 消除量纲冲突');
check(
  '实战模式剥离示例答案防生成侧泄题',
  stripped.includes('考察点') && !stripped.includes('1/(k+rank)'),
  stripped,
);

const catOnlySearch = searchHybrid({
  corpus: [{ id: 'cat-1', jobRole: 'AI Agent 开发', category: '独有分类令牌XYZ', title: '普通标题', contentMd: '普通正文内容' }],
  corpusKey: 'unit:cat-ignore',
  query: '独有分类令牌XYZ',
});
check('category 仅做展示分组，不参与 BM25 检索打分', catOnlySearch.hits.length === 0, catOnlySearch.hits);

const busyStore = new MemoryOpStore();
await busyStore.insertPending({ client_id: 'c3', op_id: 'c', kind: 'test.busy' });
const busyRow = (await busyStore.get('c3', 'c')) as OpRecord;
busyRow.updated_at = Date.now();
let conflictCode = '';
await runIdempotent(busyStore, { client_id: 'c3', op_id: 'c', kind: 'test.busy' }, async () => 'never').catch((err: unknown) => {
  conflictCode = err instanceof OpConflictError ? err.code : 'other';
});
check('新鲜 pending 视为并发重复 → 409 OP_ALREADY_APPLIED', conflictCode === 'OP_ALREADY_APPLIED', conflictCode);

busyRow.updated_at = Date.now() - STALE_PENDING_MS - 1;
const resumedStale = await runIdempotent(busyStore, { client_id: 'c3', op_id: 'c', kind: 'test.busy' }, async () => '续跑完成');
check(
  '陈旧 pending（上次执行崩溃）按同一 op_id 续跑',
  resumedStale.replayed === false && resumedStale.resumed === true && resumedStale.result === '续跑完成',
  resumedStale,
);

/* ------------------------------------------------------------- 3. 简历结构化模块真源 */

const normalized = normalizeSections({
  schemaVersion: 2,
  modules: [
    {
      moduleKey: 'project',
      enabled: true,
      entries: [
        {
          id: 'item:proj:1',
          title: '',
          fields: {
            name: '检索链路',
            period: '2026.06 - 2026.10',
            stack: 'FastAPI / PG',
            role: '核心开发',
            description: '搭建企业文档问答检索链路',
            highlights: '把 P95 降到 [待补充] ms\n落地重排',
          },
        },
        { id: 'item:proj:1', title: '重复 id', fields: { name: '应当被丢弃' } },
      ],
    },
    { moduleKey: 'project', enabled: true, entries: [] },
    {
      moduleKey: 'basic_info',
      enabled: true,
      entries: [
        { id: 'item:basic:1', fields: { label: '姓名', value: '林知远' } },
        { id: 'item:basic:2', fields: { label: '求职意向', value: 'AI Agent 开发实习' } },
      ],
    },
    {
      moduleKey: 'internship',
      enabled: true,
      entries: [{ id: 'item:int:1', fields: { company: '某团队', role: 'Agent 实习生', period: '2026.07 - 2026.09', highlights: '完成评测集搭建' } }],
    },
    { moduleKey: 'summary', enabled: true, entries: [{ fields: { content: '两段实习，主攻检索链路' } }] },
    { moduleKey: '竞赛获奖', enabled: true, entries: [{ id: 'item:custom:1', fields: { content: 'ACM 区域银（团队赛）' } }] },
    { moduleKey: '', enabled: true, entries: [] },
    { moduleKey: 'papers', enabled: true, entries: [{ id: 'item:p:1', fields: { content: '一篇在审论文' } }] },
  ],
});
check('缺 id 的条目由服务端补齐', normalized.modules.modules.find((m) => m.moduleKey === 'summary')?.entries[0]?.id === 'item:summary:4_0', normalized.modules.modules.find((m) => m.moduleKey === 'summary')?.entries[0]);
check('重复 moduleKey 只留第一条', normalized.modules.modules.filter((m) => m.moduleKey === 'project').length === 1);
check('重复 item_id 被丢弃并记录 issue', normalized.issues.some((i) => i.message.includes('重复')), normalized.issues.map((i) => i.path));
check('无 moduleKey 的模块被忽略并记录', normalized.issues.some((i) => i.path.includes('modules[') && i.message.includes('moduleKey')), normalized.issues.map((i) => i.path));
check('未知模块 key 按自定义模块提示', normalized.issues.some((i) => i.message.includes('按自定义模块处理')));
check('core 模块自动补位', normalized.modules.modules.some((m) => m.moduleKey === 'skills' && m.entries.length === 0));

const patched = applyFieldPatches(normalized.modules, [
  { moduleKey: 'project', itemId: 'item:proj:1', fieldKey: 'name', newValue: 'RAG 检索链路优化' },
  { moduleKey: 'project', itemId: 'item:proj:1', fieldKey: 'nope', newValue: 'x' },
  { moduleKey: 'project', itemId: 'missing', fieldKey: 'name', newValue: 'x' },
]);
check('合法补丁应用且标题派生', patched.applied.length === 1 && patched.modules.modules.find((m) => m.moduleKey === 'project')?.entries[0]?.title === 'RAG 检索链路优化', patched.applied);
check('非法补丁逐条说明原因', patched.rejected.length === 2 && patched.rejected.every((r) => r.reason.length > 0), patched.rejected.map((r) => r.reason));
check('补丁不改原对象（真源不可变）', normalized.modules.modules.find((m) => m.moduleKey === 'project')?.entries[0]?.fields.name === '检索链路');

const rendered = renderResumeContentMd(patched.modules);
check('标题行由 basic_info 姓名派生', rendered.startsWith('# 林知远'), rendered.slice(0, 60));
check('基础信息多条进入元信息行', rendered.includes('求职意向：AI Agent 开发实习'), rendered.slice(0, 160));
check('项目经历渲染项目描述与亮点子点', rendered.includes('### RAG 检索链路优化') && rendered.includes('项目描述：搭建企业文档问答检索链路') && rendered.includes('- 落地重排'), rendered.slice(-500));
check('松散占位统一成规范标记', rendered.includes('[待补充真实数值] ms') && countPlaceholders(rendered) === 1, rendered.slice(0, 240));
check('自我评价排在最后', rendered.indexOf('## 自我评价') > rendered.indexOf('## 项目经历'));
check('全空模块（专业技能/附加信息）不渲染、不占位置', !rendered.includes('## 专业技能') && !rendered.includes('## 附加信息'), rendered);

const recalled = exemplarEntries(patched.modules);
check(
  '仅项目/实习经历参与模范召回（教育/技能/总结/基础信息/扩展池/自定义均不召回）',
  recalled.length > 0 && recalled.every((e) => e.moduleKey === 'project' || e.moduleKey === 'internship'),
  recalled.map((e) => e.moduleKey),
);
const chunks = toExemplarChunks(patched.modules);
check('每个可召回条目切一片且带模块分类', chunks.length === recalled.length && chunks.every((c) => c.contentMd.startsWith('## ')), chunks.map((c) => c.category));
const emptyProject = normalizeSections({
  modules: [{ moduleKey: 'project', enabled: true, entries: [{ id: 'p-empty', fields: {} }] }],
});
const emptyChunks = toExemplarChunks(emptyProject.modules);
const emptyRendered = renderResumeContentMd(emptyProject.modules);
check(
  '空条目与空模块不渲染、不占简历位置且不进模范召回',
  emptyRendered === '' && emptyChunks.length === 0,
  { emptyRendered, emptyChunks },
);

/* ------------------------------------------- 4. 分块分析 Prompt、抽取兜底与模式路由 */

const sectionPrompt = buildResumeAnalysisPrompt({
  scope: 'section',
  contentMd: '负责 RAG 检索优化',
  targetRole: 'AI Agent 开发',
  stage: '校招正式批',
  jdText: '熟悉 Hybrid RAG 与评测体系',
  mode: 'jd_targeted',
  moduleKey: 'project',
  moduleLabel: '项目经历',
  itemId: 'proj-1',
  itemTitle: '企业知识库 Agent',
  entryFields: [{ key: 'highlights', label: '核心成果', value: '提升了检索效果' }],
  exemplars: [{ id: 'ex-1', title: '模范项目切片', contentMd: '离线评测集 Recall@5 从 68% 提升至 86%' }],
});
const sectionUserText = String(sectionPrompt[1]?.content ?? '');
check(
  '分块分析 Prompt 正确注入模范切片、模块条目、阶段与 JD',
  sectionUserText.includes('模范项目切片') &&
    sectionUserText.includes('Recall@5') &&
    sectionUserText.includes('moduleKey=project') &&
    sectionUserText.includes('校招正式批') &&
    sectionUserText.includes('Hybrid RAG'),
  sectionUserText.slice(0, 300),
);

const fallbackExtract = normalizeExtractedModules('这不是合法JSON', '原始简历内容：熟悉 LangGraph 与 MCP');
const fallbackEntry = fallbackExtract.modules.modules.find((m) => m.moduleKey === 'extras')?.entries[0];
check(
  '简历抽取失败时把原文完整兜底落入 extras 且不丢内容',
  fallbackExtract.fallbackToExtras === true &&
    Boolean(fallbackEntry?.fields.content?.includes('熟悉 LangGraph 与 MCP')),
  { fallbackToExtras: fallbackExtract.fallbackToExtras, content: fallbackEntry?.fields.content },
);

const stubRouterNoKey = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
  {},
  { chat: new Map([['resume_analysis', () => '{"ok":true}']]), embed: new Map() },
);
const stubOut = await stubRouterNoKey.chat({
  stage: 'resume_analysis',
  messages: [{ role: 'user', content: 'test' }],
});
check('无客户端 Key 且服务端 stub 时走展示模式 stub', stubOut.engine === 'stub');

const resolvedWithClientKey = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
  { default: { baseUrl: 'https://example.invalid/v1', model: 'demo-model', apiKey: 'sk-test-local' } },
  { chat: new Map([['resume_analysis', () => '{"ok":true}']]), embed: new Map() },
).resolve('resume_analysis');
check(
  '客户端提供真实配置时即使服务端默认 stub 也识别为 request 凭据',
  resolvedWithClientKey.keySource === 'request' && resolvedWithClientKey.hasKey === true,
  resolvedWithClientKey,
);

/* ------------------------------------------- 5. 面试官与批改器阶段校准 Prompt */

const followupPrompt = buildInterviewerQuestionPrompt({
  jobRole: 'AI Agent 开发',
  stage: '校招正式批',
  mode: 'strict',
  skillLabels: ['RAG 检索'],
  referenceChunk: {
    title: 'Hybrid RAG',
    category: '检索',
    contentMd: '**考察点**\nRRF 融合\n\n**示例答案**\n不应泄露这段标准答案',
  },
  resumeDigest: '优化过召回率',
  round: 1,
  previousQuestion: '如何做混合检索？',
  previousAnswer: '用了 BM25 加向量',
});
check(
  '追问 Prompt 含 action 约束、阶段校准且实战剥离示例答案',
  String(followupPrompt[0]?.content ?? '').includes('"action"') &&
    String(followupPrompt[0]?.content ?? '').includes('校招正式批') &&
    !String(followupPrompt[1]?.content ?? '').includes('不应泄露这段标准答案'),
  followupPrompt,
);

const evalPrompt = buildEvaluatorPrompt({
  stem: '如何设计 RRF 融合？',
  answer: '用 1/(k+rank) 合并 BM25 与向量名次',
  referenceChunk: { title: 'Hybrid RAG', category: '检索', contentMd: 'RRF 公式与权重' },
  followedRounds: 1,
  practiceFlags: [],
  jobRole: 'AI Agent 开发',
  stage: '日常实习',
});
check(
  '批改 Prompt 注入求职阶段校准标准',
  String(evalPrompt[0]?.content ?? '').includes('日常实习'),
  evalPrompt[0]?.content,
);

/* ------------------------------------------- 6. 视觉 OCR 通道与 5 页硬护栏 */

const memFiles = new Map<string, { meta: StoredObject; bytes: Uint8Array }>();
const ocrStorage: StoragePort = {
  async put({ clientId, filename, contentType, bytes }) {
    const storage_key = `uploads/${clientId}/${filename}`;
    const meta: StoredObject = { storage_key, client_id: clientId, filename, content_type: contentType, size: bytes.byteLength };
    memFiles.set(storage_key, { meta, bytes });
    return meta;
  },
  async get(clientId, key) {
    const hit = memFiles.get(key);
    return hit && hit.meta.client_id === clientId ? hit : null;
  },
};
let ocrCalls = 0;
const ocrServices = {
  storage: ocrStorage,
  ops: new MemoryOpStore(),
} as unknown as Services;

const ocrRouter = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
  {},
  {
    chat: new Map([
      [
        'vision_ocr',
        () => {
          ocrCalls += 1;
          return '```markdown\n# 张三\n- 熟练掌握 LangGraph\n```';
        },
      ],
    ]),
    embed: new Map(),
  },
);

const put1 = await ocrServices.storage.put({
  clientId: 'cid-ocr-a',
  filename: 'p1.jpg',
  contentType: 'image/jpeg',
  bytes: new Uint8Array([0xff, 0xd8, 0xff]),
});
const put2 = await ocrServices.storage.put({
  clientId: 'cid-ocr-a',
  filename: 'p2.jpg',
  contentType: 'image/jpeg',
  bytes: new Uint8Array([0xff, 0xd8, 0xff]),
});

const makeOcrCtx = (clientId: string, body: unknown): HandlerCtx => ({
  req: { method: 'POST', path: '/parse/vision-ocr', query: {}, headers: {}, body, params: {} },
  clientId,
  services: ocrServices,
  llm: ocrRouter,
  interviewMode: 'practice',
});

let overLimitCode = '';
try {
  await parseVisionOcr(makeOcrCtx('cid-ocr-a', { storage_keys: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'] }));
} catch (err) {
  overLimitCode = (err as { code?: string }).code ?? '';
}
check('视觉 OCR 超过 5 页直接返回 VALIDATION_FAILED', overLimitCode === 'VALIDATION_FAILED', overLimitCode);

let crossTenantCode = '';
try {
  await parseVisionOcr(makeOcrCtx('cid-ocr-b', { storage_keys: [put1.storage_key] }));
} catch (err) {
  crossTenantCode = (err as { code?: string }).code ?? '';
}
check('视觉 OCR 拒绝跨工作区读取 storage_key（404）', crossTenantCode === 'NOT_FOUND', crossTenantCode);

const ocrRes1 = (await parseVisionOcr(
  makeOcrCtx('cid-ocr-a', { storage_keys: [put1.storage_key, put2.storage_key], op_id: 'ocr-op-1' }),
)) as { markdown: string; pageCount: number; replayed: boolean };
const ocrRes2 = (await parseVisionOcr(
  makeOcrCtx('cid-ocr-a', { storage_keys: [put1.storage_key, put2.storage_key], op_id: 'ocr-op-1' }),
)) as { markdown: string; pageCount: number; replayed: boolean };
check(
  '视觉 OCR 解包围栏返回标准 Markdown 且同 op_id 幂等回放不二次调模型',
  ocrRes1.markdown.startsWith('# 张三') &&
    ocrRes1.pageCount === 2 &&
    ocrRes1.replayed === false &&
    ocrRes2.replayed === true &&
    ocrCalls === 1,
  { ocrRes1, ocrRes2, ocrCalls },
);

/* ------------------------------------------- 7. 相对链接清洗、Skill 提炼与流式输出 */

const chunkedWithLinks = chunkBaguMarkdown(
  '## 基础\n\n### Q1: Promise 检查\n详见 [源码审计](../SOURCE_AUDIT.md) 与 [外链](https://example.com) 及 [页内锚点](#top)。\n',
  { jobRole: '前端开发', sourceDoc: 'test.md' },
);
const cleanedBody = chunkedWithLinks[0]?.content_md ?? '';
check(
  '八股切片器剥除相对路径悬挂链接并保留文字、外链与锚点',
  cleanedBody.includes('源码审计') &&
    !cleanedBody.includes('../SOURCE_AUDIT.md') &&
    cleanedBody.includes('https://example.com') &&
    cleanedBody.includes('#top'),
  cleanedBody,
);

const distillPrompt = buildSkillDistillPrompt({
  name: '字节 AI Agent 面经集',
  company: '字节跳动',
  jobRole: 'AI Agent 开发',
  postsMd: '一面问了 Hybrid RAG 召回和 LangGraph 状态机恢复',
});
check(
  'Skill 提炼 Prompt 注入公司、岗位与面经原文',
  String(distillPrompt[1]?.content ?? '').includes('字节跳动') &&
    String(distillPrompt[1]?.content ?? '').includes('LangGraph'),
  distillPrompt[1]?.content,
);

const streamRouter = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
  {},
  { chat: new Map([['copilot', () => '这是一段用于测试流式分段输出的常驻助手回复内容。']]), embed: new Map() },
);
const streamPieces: string[] = [];
for await (const delta of streamRouter.chatStream({
  stage: 'copilot',
  messages: [{ role: 'user', content: 'hi' }],
})) {
  streamPieces.push(delta);
}
check(
  'llm_router.chatStream 正常分段吐字并完整拼接',
  streamPieces.length >= 2 && streamPieces.join('') === '这是一段用于测试流式分段输出的常驻助手回复内容。',
  streamPieces,
);

/* ------------------------------------------- 8. 默认 Key 限流与 Web Fetch 适配 */

const limiter = createRateLimiter(2, 60_000);
limiter.consume('ip1:cid1');
limiter.consume('ip1:cid1');
let rateErrCode = '';
let rateRetryable = false;
try {
  limiter.consume('ip1:cid1');
} catch (err) {
  rateErrCode = (err as { code?: string }).code ?? '';
  rateRetryable = Boolean((err as { retryable?: boolean }).retryable);
}
check('默认 Key 限流器超限抛出 RATE_LIMITED 且 retryable=true', rateErrCode === 'RATE_LIMITED' && rateRetryable, {
  rateErrCode,
  rateRetryable,
});
// 不同工作区互不干扰
let otherOk = true;
try {
  limiter.consume('ip2:cid2');
} catch {
  otherOk = false;
}
check('限流器按来源隔离，不同工作区互不影响', otherOk);

// 展示模式 stub 不触发默认 Key 限流
const strictLimiter = createRateLimiter(1, 60_000);
const stubUnlimited = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: 'env-key', models: {}, requestTimeoutMs: 5000 },
  {},
  { chat: new Map([['copilot', () => 'ok']]), embed: new Map() },
  { rateLimitKey: 'ip1:stub', defaultKeyLimiter: strictLimiter },
);
await stubUnlimited.chat({ stage: 'copilot', messages: [{ role: 'user', content: '1' }] });
await stubUnlimited.chat({ stage: 'copilot', messages: [{ role: 'user', content: '2' }] });
check('展示模式 stub 调用不受默认 Key 限流影响', true);

// Web Fetch 适配器端到端校验（JSON 路由 + SSE 流式）
const webDispatcher = createDispatcher({
  knowledge: {
    baguFacets: async () => ({ jobRoles: [], categories: [], embeddingReady: 0, total: 241 }),
  },
  interviews: {
    hasActiveStrictSession: async () => false,
  },
  personas: {
    get: async () => null,
  },
  llm: {
    create: () => streamRouter,
    envDefaults: () => ({ mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 }),
  },
  isoNow: () => '2026-11-22T00:00:00.000Z',
} as unknown as Services);
const webHandler = createWebHandler(webDispatcher);
const healthRes = await webHandler(new Request('https://site.local/api/v1/health'));
const healthJson = (await healthRes.json()) as { ok?: boolean; baguChunks?: number };
check('Web Fetch 适配器正确分发 JSON 路由', healthRes.status === 200 && healthJson.ok === true && healthJson.baguChunks === 241, healthJson);

const sseRes = await webHandler(
  new Request('https://site.local/api/v1/copilot/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-id': 'cid-web-test' },
    body: JSON.stringify({ message: 'RAG 怎么优化？' }),
  }),
);
const sseText = await sseRes.text();
check(
  'Web Fetch 适配器正确输出 SSE ReadableStream',
  sseRes.status === 200 &&
    (sseRes.headers.get('content-type') ?? '').includes('text/event-stream') &&
    sseText.includes('data: ') &&
    sseText.includes('[DONE]'),
  sseText.slice(0, 120),
);

console.log(failures === 0 ? '[unit] 全部通过' : `[unit] ${failures} 项未通过`);
process.exit(failures === 0 ? 0 : 1);
