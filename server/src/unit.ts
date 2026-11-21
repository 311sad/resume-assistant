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
import { stripReferenceAnswer } from '../../functions/_shared/prompts.ts';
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

console.log(failures === 0 ? '[unit] 全部通过' : `[unit] ${failures} 项未通过`);
process.exit(failures === 0 ? 0 : 1);
