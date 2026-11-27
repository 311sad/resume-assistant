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
import { desensitizeText, renderDesensitizedResumeForLlm } from '../../functions/_shared/pii.ts';
import { renderResumeReviewSkill } from '../../functions/_shared/resume_review_skill.ts';
import {
  INTERVIEW_QUESTION_SKILL,
  renderInterviewQuestionSkill,
  resolveInterviewSkillRole,
} from '../../functions/_shared/interview_question_skill.ts';
import {
  buildEvaluatorPrompt,
  buildInterviewerQuestionPrompt,
  buildResumeAnalysisPrompt,
  buildSkillDistillPrompt,
  resolveRoleRubric,
  resolveStageRubric,
  stripReferenceAnswer,
} from '../../functions/_shared/prompts.ts';
import { chunkBaguMarkdown } from '../../functions/_shared/bagu_chunker.ts';
import { ApiError } from '../../functions/_shared/http.ts';
import {
  __resetRadarCache,
  fetchRadarDetail,
  fetchRadarPage,
} from '../../functions/_shared/radar_upstream.ts';
import {
  LOCAL_SENTENCE_TRANSFORMERS_URL,
  createLlmRouter,
  createRateLimiter,
  isLocalHttpUrl,
  isLocalModelUrl,
  isLocalSentenceTransformersUrl,
  shouldDisableThinking,
} from '../../functions/_shared/llm_router.ts';
import { createDispatcher } from '../../functions/dispatch.ts';
import { createWebHandler } from '../../functions/web_adapter.ts';
import { syncEmbeddings } from '../../functions/handlers/knowledge.ts';
import { pickLocalModelFolder } from '../../functions/handlers/models.ts';
import {
  analyzeResumeSection,
  normalizeExtractedModules,
  splitSectionPatchesToSuggestions,
} from '../../functions/handlers/resumes.ts';
import {
  createInterview,
  prepareInterviewQuestion,
  submitInterviewAnswer,
} from '../../functions/handlers/interviews.ts';
import { evaluateInterviewQuestion } from '../../functions/handlers/evaluations.ts';
import { chatCopilot } from '../../functions/handlers/copilot.ts';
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
check(
  '无内容的补壳模块默认关闭（基础信息除外）',
  normalized.modules.modules.find((m) => m.moduleKey === 'skills')?.enabled === false &&
    normalized.modules.modules.find((m) => m.moduleKey === 'education')?.enabled === false &&
    normalized.modules.modules.find((m) => m.moduleKey === 'extras')?.enabled === false &&
    normalized.modules.modules.find((m) => m.moduleKey === 'basic_info')?.enabled === true,
  normalized.modules.modules.map((m) => `${m.moduleKey}:${m.enabled}`),
);
check(
  '有内容的模块保持启用（总结/自定义/扩展池）',
  ['summary', '竞赛获奖', 'papers', 'project', 'internship'].every(
    (k) => normalized.modules.modules.find((m) => m.moduleKey === k)?.enabled === true,
  ),
  normalized.modules.modules.map((m) => `${m.moduleKey}:${m.enabled}`),
);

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

const glyphRendered = renderResumeContentMd(
  normalizeSections({
    modules: [
      {
        moduleKey: 'project',
        enabled: true,
        entries: [
          {
            id: 'item:glyph:1',
            fields: {
              name: '多模态简历解析',
              highlights: '⚪ 多模态文档解析链路\n● ● 双圆点条目\n- 正常条目',
            },
          },
        ],
      },
    ],
  }).modules,
);
check(
  '视觉 OCR 带入的项目符号被剥离，亮点统一为单层无序列表',
  glyphRendered.includes('- 多模态文档解析链路') &&
    glyphRendered.includes('- 双圆点条目') &&
    glyphRendered.includes('- 正常条目') &&
    !glyphRendered.includes('⚪') &&
    !glyphRendered.includes('●'),
  glyphRendered,
);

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

const gatedExtract = normalizeExtractedModules(
  JSON.stringify({
    modules: [
      { moduleKey: 'basic_info', enabled: true, entries: [] },
      { moduleKey: 'extras', enabled: true, entries: [] },
      { moduleKey: 'summary', enabled: true, entries: [{ fields: { content: '' } }] },
      { moduleKey: 'project', enabled: true, entries: [{ id: 'p1', fields: { name: '检索链路', highlights: 'QPS 提升 3 倍' } }] },
    ],
  }),
  '原始简历内容',
).modules.modules;
check(
  '模型抽取出的空模块自动关闭（基础信息与有内容模块保持启用）',
  gatedExtract.find((m) => m.moduleKey === 'extras')?.enabled === false &&
    gatedExtract.find((m) => m.moduleKey === 'summary')?.enabled === false &&
    gatedExtract.find((m) => m.moduleKey === 'basic_info')?.enabled === true &&
    gatedExtract.find((m) => m.moduleKey === 'project')?.enabled === true,
  gatedExtract.map((m) => `${m.moduleKey}:${m.enabled}`),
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

const capturedChatBodies: Array<Record<string, unknown>> = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  capturedChatBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
  return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], model: 'qwen3-max' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;
const thinkingRouter = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
  {
    default: {
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3-max',
      apiKey: 'sk-test-local',
    },
  },
  { chat: new Map(), embed: new Map() },
);
try {
  await thinkingRouter.chat({ stage: 'resume_analysis', messages: [{ role: 'user', content: 'hi' }] });
  await thinkingRouter.chat({ stage: 'interviewer', messages: [{ role: 'user', content: 'hi' }] });
} finally {
  globalThis.fetch = originalFetch;
}
check(
  '所有阶段对 DashScope 通义千问统一关闭思考模式',
  capturedChatBodies[0]?.enable_thinking === false && capturedChatBodies[1]?.enable_thinking === false,
  capturedChatBodies,
);
check(
  '思考开关只对 DashScope 通义千问 3 系生效，不误伤其他厂商或非思考模型',
  shouldDisableThinking('qwen3-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1') === true &&
    shouldDisableThinking('qwen-plus', 'https://dashscope.aliyuncs.com/compatible-mode/v1') === true &&
    shouldDisableThinking('qwen3-max', 'https://api.openai.com/v1') === false &&
    shouldDisableThinking('qwen-vl-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1') === false &&
    shouldDisableThinking('deepseek-chat', 'https://api.deepseek.com') === false,
  {
    dashscopeQwen3: shouldDisableThinking('qwen3-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
    openaiHost: shouldDisableThinking('qwen3-max', 'https://api.openai.com/v1'),
    qwenVl: shouldDisableThinking('qwen-vl-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
  },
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

/* ------------------------------------------- 9. 本地向量模型路由与统一批量向量化 */

check(
  '本地 URL 识别覆盖 local:// 与 127.0.0.1/localhost/局域网，不误伤公网',
  isLocalSentenceTransformersUrl(LOCAL_SENTENCE_TRANSFORMERS_URL) &&
    isLocalHttpUrl('http://127.0.0.1:11434/v1') &&
    isLocalModelUrl('http://localhost:1234/v1') &&
    !isLocalModelUrl('https://api.openai.com/v1'),
);

let localEmbedCalls = 0;
const mockLocalEmbedPort = {
  async test() {
    return { dim: 4, device: 'cpu', latencyMs: 12 };
  },
  async embed(_model: string, inputs: string[]) {
    localEmbedCalls += 1;
    return {
      vectors: inputs.map((_, i) => [1, i + 1, 0.5, 0.25]),
      dim: 4,
      device: 'cpu',
    };
  },
};

const localEmbedRouter = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
  {
    embedding: {
      enabledOverride: true,
      baseUrl: LOCAL_SENTENCE_TRANSFORMERS_URL,
      model: 'D:\\models\\bge-m3',
      apiKey: '',
    },
  },
  { chat: new Map(), embed: new Map() },
  { localEmbed: mockLocalEmbedPort },
);
check('配置本机向量目录且无 API Key 时 canEmbed() 为 true', localEmbedRouter.canEmbed() === true);
const localEmbedOut = await localEmbedRouter.embed({ inputs: ['RAG 检索', 'Agent 规划'] });
check(
  'local://sentence-transformers 免 Key 走本机引擎返回准确向量与维度',
  localEmbedOut.engine === 'local_python' &&
    localEmbedOut.dim === 4 &&
    localEmbedOut.vectors?.length === 2,
  localEmbedOut,
);

// 统一批量向量化：入库纯文本（embeddingReady=false）后，连接本地向量模型一次同步八股与模范切片
const baguStore = [
  {
    id: 'b-1',
    client_id: 'public',
    job_role: 'AI Agent 开发',
    category: 'RAG',
    title: '混合检索',
    content_md: 'BM25 与向量 RRF 融合',
    source_doc: 'seed.md#q1',
    storage_key: null,
    embedding_json: null as number[] | null,
    embedding_dim: null as number | null,
  },
  {
    id: 'b-2',
    client_id: 'cid-sync',
    job_role: 'AI Agent 开发',
    category: 'RAG',
    title: '已向量化切片',
    content_md: '已有向量不应重复计算',
    source_doc: 'u.md#q1',
    storage_key: null,
    embedding_json: [0.1, 0.2, 0.3, 0.4] as number[] | null,
    embedding_dim: 4 as number | null,
  },
];
const exStore = [
  {
    id: 'ex-1',
    client_id: 'cid-sync',
    doc_title: '示范简历',
    job_role: 'AI Agent 开发',
    section_type: 'project',
    content_md: '搭建 Hybrid RAG 平台',
    tags_json: [],
    storage_key: null,
    embedding_json: null as number[] | null,
    embedding_dim: null as number | null,
    is_enabled: true,
  },
];

const syncServices = {
  knowledge: {
    async listBaguPendingEmbedding(_cid: string, force: boolean) {
      return baguStore.filter((r) => force || !r.embedding_json);
    },
    async listExemplarPendingEmbedding(_cid: string, force: boolean) {
      return exStore.filter((r) => force || !r.embedding_json);
    },
    async setBaguEmbedding(_cid: string, id: string, vec: number[], dim: number) {
      const hit = baguStore.find((r) => r.id === id);
      if (hit) {
        hit.embedding_json = vec;
        hit.embedding_dim = dim;
      }
    },
    async setExemplarEmbedding(_cid: string, id: string, vec: number[], dim: number) {
      const hit = exStore.find((r) => r.id === id);
      if (hit) {
        hit.embedding_json = vec;
        hit.embedding_dim = dim;
      }
    },
    async embeddingStats() {
      const bReady = baguStore.filter((r) => Boolean(r.embedding_json)).length;
      const eReady = exStore.filter((r) => Boolean(r.embedding_json)).length;
      return {
        bagu: { total: baguStore.length, ready: bReady, pending: baguStore.length - bReady },
        exemplars: { total: exStore.length, ready: eReady, pending: exStore.length - eReady },
        total: baguStore.length + exStore.length,
        ready: bReady + eReady,
        pending: baguStore.length - bReady + (exStore.length - eReady),
        dims: [4],
      };
    },
  },
} as unknown as Services;

const syncRes = (await syncEmbeddings({
  req: { method: 'POST', path: '/knowledge/embeddings/sync', query: {}, headers: {}, body: { scope: 'all', force: false }, params: {} },
  clientId: 'cid-sync',
  services: syncServices,
  llm: localEmbedRouter,
  interviewMode: 'practice',
})) as { processedBagu: number; processedExemplars: number; dim: number; stats: { pending: number; ready: number } };

check(
  '统一向量化仅处理未向量化纯文本切片（八股 1 条 + 模范 1 条），跳过已向量化条目并清零 pending',
  syncRes.processedBagu === 1 &&
    syncRes.processedExemplars === 1 &&
    syncRes.dim === 4 &&
    syncRes.stats.pending === 0 &&
    syncRes.stats.ready === 3 &&
    localEmbedCalls === 3,
  { syncRes, localEmbedCalls },
);

/* ------------------------------------------- 10. 隐私脱敏与外部 LLM 发送边界 */

const rawExemplarMd = [
  '# 张三',
  '姓名：张三 | 手机：13812345678 | 邮箱：zhangsan@example.com | 微信：zs_dev99',
  '身份证：11010119990101123X',
  '',
  '## 项目经历',
  '- 2026 年搭建 Hybrid RAG 检索引擎，Recall@5 达 92%，P95 延迟 120ms，代码仓库 https://github.com/org/repo',
].join('\n');

const maskedExemplar = desensitizeText(rawExemplarMd, { maskHeadingName: true });
check(
  '模范简历脱敏准确遮罩首行姓名、手机号、邮箱、微信与身份证号，且不误伤指标/年份/GitHub URL',
  maskedExemplar.text.startsWith('# [已脱敏姓名]') &&
    !maskedExemplar.text.includes('13812345678') &&
    !maskedExemplar.text.includes('zhangsan@example.com') &&
    !maskedExemplar.text.includes('zs_dev99') &&
    !maskedExemplar.text.includes('11010119990101123X') &&
    maskedExemplar.text.includes('Recall@5 达 92%') &&
    maskedExemplar.text.includes('P95 延迟 120ms') &&
    maskedExemplar.text.includes('2026') &&
    maskedExemplar.text.includes('https://github.com/org/repo') &&
    maskedExemplar.count >= 5,
  maskedExemplar,
);

const genericHeadingRes = desensitizeText('# 个人简历\n\n## 项目经历\n- 优化向量检索', { maskHeadingName: true });
const secondPassRes = desensitizeText(maskedExemplar.text, { maskHeadingName: true });
check(
  '通用文档标题「# 个人简历」不误伤，且重复脱敏具备幂等性（不再重复计数）',
  genericHeadingRes.text.startsWith('# 个人简历') && genericHeadingRes.count === 0 && secondPassRes.count === 0,
  { genericHeadingRes, secondPassRes },
);

const personalResumeForLlm: ResumeModules = {
  schemaVersion: 2,
  modules: [
    {
      moduleKey: 'basic_info',
      enabled: true,
      entries: [
        {
          id: 'b-1',
          moduleKey: 'basic_info',
          title: '李四',
          fields: {
            name: '李四',
            phone: '13987654321',
            email: 'lisi@campus.edu.cn',
          },
        },
      ],
    },
    {
      moduleKey: 'project',
      enabled: true,
      entries: [
        {
          id: 'p-1',
          moduleKey: 'project',
          title: 'OfferSpec',
          fields: {
            name: 'OfferSpec',
            period: '2026.01 - 2026.05',
            stack: 'TypeScript / PostgreSQL',
            role: '核心开发',
            description: '联系我 13987654321 或 lisi@campus.edu.cn 查看 Demo',
            highlights: '实现 RRF 混合检索与断点恢复状态机',
          },
        },
      ],
    },
  ],
};

const llmSafeResume = renderDesensitizedResumeForLlm(personalResumeForLlm);
check(
  '外部 LLM 简历摘要完全剥离 basic_info 并遮罩项目内夹带的联系方式，同时保留工程要点',
  !llmSafeResume.includes('李四') &&
    !llmSafeResume.includes('13987654321') &&
    !llmSafeResume.includes('lisi@campus.edu.cn') &&
    llmSafeResume.includes('[已脱敏手机]') &&
    llmSafeResume.includes('[已脱敏邮箱]') &&
    llmSafeResume.includes('实现 RRF 混合检索与断点恢复状态机'),
  llmSafeResume,
);

/* ------------------------------------------- 11. 本机模型文件夹选择端点 */

const pickedFolderRes = (await pickLocalModelFolder({
  req: { method: 'POST', path: '/models/pick-folder', query: {}, headers: {}, body: {}, params: {} },
  clientId: 'cid-pick',
  services: {
    pickLocalFolder: async () => ({
      cancelled: false,
      path: 'D:\\models\\bge-small-zh-v1.5',
      name: 'bge-small-zh-v1.5',
      hasModelFiles: true,
      detectedFiles: ['config.json', 'model.safetensors'],
    }),
  } as unknown as Services,
  llm: localEmbedRouter,
  interviewMode: 'practice',
})) as { cancelled: boolean; path: string; name: string; hasModelFiles: boolean };

check(
  'POST /models/pick-folder 正确透传本机系统文件夹选择结果与模型文件探测状态',
  pickedFolderRes.cancelled === false &&
    pickedFolderRes.path === 'D:\\models\\bge-small-zh-v1.5' &&
    pickedFolderRes.name === 'bge-small-zh-v1.5' &&
    pickedFolderRes.hasModelFiles === true,
  pickedFolderRes,
);

let pickUnsupportedCode = '';
try {
  await pickLocalModelFolder({
    req: { method: 'POST', path: '/models/pick-folder', query: {}, headers: {}, body: {}, params: {} },
    clientId: 'cid-pick',
    services: {} as unknown as Services,
    llm: localEmbedRouter,
    interviewMode: 'practice',
  });
} catch (err) {
  pickUnsupportedCode = (err as { code?: string }).code ?? '';
}
check('无本机目录选择端口（远端/无头环境）时返回 LLM_CONFIG_INVALID', pickUnsupportedCode === 'LLM_CONFIG_INVALID', pickUnsupportedCode);

/* ------------------------------------------- 12. 简历模范召回与面试出题双路向量检索 */

const ragEmbedRouter = createLlmRouter(
  { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
  {
    embedding: {
      enabledOverride: true,
      baseUrl: LOCAL_SENTENCE_TRANSFORMERS_URL,
      apiKey: '',
      model: 'D:\\models\\bge-small-zh-v1.5',
    },
  },
  {
    chat: new Map([
      ['resume_analysis', () => JSON.stringify({ fieldPatches: [], reasons: ['ok'] })],
      ['interviewer', () => JSON.stringify({ stem: '请结合你的项目讲讲检索引擎的召回优化' })],
    ]),
    embed: new Map(),
  },
  {
    localEmbed: {
      async test() {
        return { dim: 3, device: 'cpu', latencyMs: 1 };
      },
      async embed(_model, inputs) {
        // 查询向量指向第 3 维 [0, 0, 1]
        return { vectors: inputs.map(() => [0, 0, 1]), dim: 3, device: 'cpu' };
      },
    },
  },
);

const exVecServices = {
  resumes: {
    async get() {
      return {
        resume: { id: 'r-vec', current_version_id: 'v-vec' },
        versions: [
          {
            id: 'v-vec',
            resume_id: 'r-vec',
            version_no: 1,
            parent_version_id: null,
            content_md: '## 项目经历\n- 语义向量平台',
            sections_json: personalResumeForLlm,
            analysis_mode: 'general',
            target_jd_text: '',
            used_exemplar_rag: true,
            last_analysis_report_json: null,
            change_summary: '',
            created_at: '2026-11-22T00:00:00Z',
          },
        ],
      };
    },
  },
  targetJds: { async get() { return null; } },
  personas: { async get() { return { target_role: 'AI Agent 开发', stage: '秋招' }; } },
  knowledge: {
    async listExemplar() {
      return [
        {
          id: 'ex-unrelated-1',
          client_id: 'cid-rag',
          doc_title: '无关模范 A',
          job_role: 'AI Agent 开发',
          section_type: 'project',
          content_md: '做了一个前端组件库与 CSS 主题系统',
          tags_json: [],
          storage_key: null,
          embedding_json: [1, 0, 0],
          embedding_dim: 3,
          is_enabled: true,
        },
        {
          id: 'ex-unrelated-2',
          client_id: 'cid-rag',
          doc_title: '无关模范 B',
          job_role: 'AI Agent 开发',
          section_type: 'project',
          content_md: '负责安卓音视频编解码与推流优化',
          tags_json: [],
          storage_key: null,
          embedding_json: [0, 1, 0],
          embedding_dim: 3,
          is_enabled: true,
        },
        {
          id: 'ex-semantic-hit',
          client_id: 'cid-rag',
          doc_title: '语义最匹配模范 C',
          job_role: 'AI Agent 开发',
          section_type: 'project',
          content_md: '构建知识检索与状态恢复架构，端到端提速 40%',
          tags_json: [],
          storage_key: null,
          embedding_json: [0, 0, 1],
          embedding_dim: 3,
          is_enabled: true,
        },
      ];
    },
  },
} as unknown as Services;

const secVecRes = (await analyzeResumeSection({
  req: {
    method: 'POST',
    path: '/resumes/r-vec/analyze/section',
    query: {},
    headers: {},
    body: { moduleKey: 'project', itemId: 'p-1', useExemplarRag: true },
    params: { id: 'r-vec' },
  },
  clientId: 'cid-rag',
  services: exVecServices,
  llm: ragEmbedRouter,
  interviewMode: 'practice',
})) as { exemplarRefs: Array<{ id: string }>; exemplarSearchEngine: string };

check(
  '简历分块诊断启用双路向量召回，优先命中排在第 3 位的语义匹配模范切片（不再盲目取前 2 条）',
  secVecRes.exemplarSearchEngine === 'bm25+vector' && secVecRes.exemplarRefs[0]?.id === 'ex-semantic-hit',
  secVecRes,
);

const prepProbe = { askedWithEmbeddings: false, boundChunkId: null as string | null };
const prepVecServices = {
  ops: new MemoryOpStore(),
  personas: { async get() { return { target_role: 'AI Agent 开发', stage: '秋招' }; } },
  resumes: {
    async getVersion() {
      return {
        id: 'v-vec',
        content_md: '',
        sections_json: personalResumeForLlm,
      };
    },
  },
  knowledge: {
    async listBaguForSearch(args: { withEmbeddings: boolean }) {
      prepProbe.askedWithEmbeddings = args.withEmbeddings;
      return [
        {
          id: 'bagu-miss',
          client_id: 'cid-rag',
          job_role: 'AI Agent 开发',
          category: '前端',
          title: 'CSS 盒模型',
          content_md: 'content-box 与 border-box 区别',
          source_doc: 'fe.md',
          storage_key: null,
          embedding_json: [1, 0, 0],
          embedding_dim: 3,
        },
        {
          id: 'bagu-vec-hit',
          client_id: 'cid-rag',
          job_role: 'AI Agent 开发',
          category: 'RAG',
          title: '向量召回与重排机制',
          content_md: '余弦相似度检索与倒数秩融合原理',
          source_doc: 'rag.md',
          storage_key: null,
          embedding_json: [0, 0, 1],
          embedding_dim: 3,
        },
      ];
    },
  },
  interviews: {
    async getSession() {
      return {
        session: {
          id: 's-vec',
          resume_version_id: 'v-vec',
          jd_id: null,
          target_jd_text: '负责智能检索系统建设',
          skill_ids_json: [],
          mode: 'practice',
          analysis_mode: 'general',
          job_role: 'AI Agent 开发',
          total_questions: 1,
          max_followups: 2,
          status: 'in_progress',
          created_at: '2026-11-22T00:00:00Z',
        },
        questions: [
          {
            id: 'q-vec-1',
            session_id: 's-vec',
            seq_index: 1,
            question_type: 'bagu',
            prepared: false,
            main_question_text: null,
            bound_bagu_chunk_id: null,
            source_trace_json: { skillTopic: '语义匹配' },
            qa_thread_json: [],
            followup_count: 0,
            is_skipped: false,
            practice_flags_json: {},
            eval_result_json: null,
            pending_action: null,
            last_op_id: null,
          },
        ],
      };
    },
    async updateQuestion(_cid: string, _sid: string, _qid: string, patch: { bound_bagu_chunk_id?: string | null }) {
      prepProbe.boundChunkId = patch.bound_bagu_chunk_id ?? null;
      return {
        id: 'q-vec-1',
        session_id: 's-vec',
        seq_index: 1,
        question_type: 'bagu',
        prepared: true,
        main_question_text: '请结合你的项目讲讲检索引擎的召回优化',
        bound_bagu_chunk_id: prepProbe.boundChunkId,
        source_trace_json: { skillTopic: '语义匹配' },
        qa_thread_json: [{ id: 'q-vec-1:t0', role: 'interviewer', content: '请结合你的项目讲讲检索引擎的召回优化' }],
        followup_count: 0,
        is_skipped: false,
        practice_flags_json: {},
        eval_result_json: null,
        pending_action: null,
        last_op_id: 'prep-op-1',
      };
    },
  },
} as unknown as Services;

const prepVecRes = (await prepareInterviewQuestion({
  req: {
    method: 'POST',
    path: '/interviews/s-vec/questions/q-vec-1/prepare',
    query: {},
    headers: {},
    body: { op_id: 'prep-op-1' },
    params: { sid: 's-vec', qid: 'q-vec-1' },
  },
  clientId: 'cid-rag',
  services: prepVecServices,
  llm: ragEmbedRouter,
  interviewMode: 'practice',
})) as { baguSearchEngine: string };

check(
  '面试出题在已配向量模型时开启 withEmbeddings=true 并以 bm25+vector 命中语义匹配八股',
  prepProbe.askedWithEmbeddings === true &&
    prepVecRes.baguSearchEngine === 'bm25+vector' &&
    prepProbe.boundChunkId === 'bagu-vec-hit',
  { prepProbe, prepVecRes },
);

/* ------------------------------------------- 13. 动态岗位 × 阶段 Rubric 与多行亮点外科手术式改写约束 */

const stageDaily = resolveStageRubric('日常实习');
const stageSummer = resolveStageRubric('暑期实习');
const stageFull = resolveStageRubric('校招正式批');
check(
  '求职阶段标尺按 日常实习 / 暑期实习 / 校招正式批 清晰拉开 3 档难度与侧重点',
  stageDaily.difficulty === '基础落地' &&
    stageSummer.difficulty === '中等偏严' &&
    stageFull.difficulty === '高严苛度' &&
    stageDaily.resumeSectionFocus !== stageSummer.resumeSectionFocus &&
    stageSummer.resumeSectionFocus !== stageFull.resumeSectionFocus,
  { stageDaily, stageSummer, stageFull },
);

const roleAgent = resolveRoleRubric('AI Agent 开发');
const roleBackend = resolveRoleRubric('Java 后端开发');
const roleFrontend = resolveRoleRubric('前端开发');
const roleUnknown = resolveRoleRubric('嵌入式驱动开发');
check(
  '岗位族路由准确区分 AI Agent / 后端 / 前端 并对未预置岗位回落通用工程 Rubric',
  roleAgent.family === 'ai_agent' &&
    roleBackend.family === 'backend' &&
    roleFrontend.family === 'frontend' &&
    roleUnknown.family === 'general',
  { roleAgent, roleBackend, roleFrontend, roleUnknown },
);

const agentProjPrompt = buildResumeAnalysisPrompt({
  scope: 'section',
  contentMd: '负责智能体编排',
  targetRole: 'AI Agent 开发',
  stage: '暑期实习',
  mode: 'general',
  moduleKey: 'project',
  moduleLabel: '项目经历',
});
const backendGlobalPrompt = buildResumeAnalysisPrompt({
  scope: 'global',
  contentMd: '参与高并发订单系统开发',
  targetRole: 'Java 后端开发',
  stage: '校招正式批',
  mode: 'general',
});
const agentSys = String(agentProjPrompt[0]?.content ?? '');
const backendSys = String(backendGlobalPrompt[0]?.content ?? '');
check(
  '诊断 System Prompt 按岗位与阶段动态注入专属审查视角、难度档位与多行亮点局部改写规则',
  agentSys.includes('AI Agent / 大模型应用') &&
    agentSys.includes('暑期实习') &&
    agentSys.includes('中等偏严') &&
    agentSys.includes('必须原字保留') &&
    agentSys.includes('"fieldPatches":[]') &&
    backendSys.includes('后端开发') &&
    backendSys.includes('高严苛度') &&
    backendSys.includes('Redis 缓存一致性'),
  { agentSys: agentSys.slice(0, 260), backendSys: backendSys.slice(0, 260) },
);

const skillsSkillText = renderResumeReviewSkill('section', 'skills');
const projectSkillText = renderResumeReviewSkill('section', 'project');
const internSkillText = renderResumeReviewSkill('section', 'internship');
const globalSkillText = renderResumeReviewSkill('global');
const skillsPromptSys = String(
  buildResumeAnalysisPrompt({
    scope: 'section',
    contentMd: '熟悉 Python、LangGraph',
    targetRole: 'AI Agent 开发',
    stage: '日常实习',
    mode: 'general',
    moduleKey: 'skills',
    moduleLabel: '专业技能',
  })[0]?.content ?? '',
);
check(
  '提炼的简历审查 Skill 按模块精准切片注入（技能/项目/实习/宏观各自包含正反例红线且不互相污染）',
  skillsSkillText.includes('专业技能审查 Skill') &&
    skillsSkillText.includes('确保内容精确、语义不丢失') &&
    projectSkillText.includes('功能说明书') &&
    projectSkillText.includes('QLoRA') &&
    projectSkillText.includes('模板味') &&
    internSkillText.includes('产品宣传册') &&
    globalSkillText.includes('宏观简历审查 Skill') &&
    skillsPromptSys.includes('专业技能审查 Skill') &&
    !skillsPromptSys.includes('【项目经历审查 Skill】') &&
    agentSys.includes('【项目经历审查 Skill】') &&
    backendSys.includes('【宏观简历审查 Skill】'),
  {
    skillsLen: skillsSkillText.length,
    projectLen: projectSkillText.length,
    internLen: internSkillText.length,
  },
);

const agentMainSkill = renderInterviewQuestionSkill({
  jobRole: 'AI Agent 开发',
  round: 0,
  questionType: 'project',
});
const backendFollowupSkill = renderInterviewQuestionSkill({
  jobRole: 'Java 后端开发',
  round: 1,
  questionType: 'bagu',
});
const fullstackMainSkill = renderInterviewQuestionSkill({
  jobRole: 'AI 全栈开发',
  round: 0,
  questionType: 'project',
});
const backendMainPromptSys = String(
  buildInterviewerQuestionPrompt({
    jobRole: 'Java 后端开发',
    stage: '校招正式批',
    mode: 'strict',
    questionType: 'bagu',
    skillLabels: ['Redis 与 MQ'],
    referenceChunk: {
      title: '缓存一致性',
      category: 'Redis',
      contentMd: '先写数据库再删缓存',
    },
    resumeDigest: '订单与库存扣减系统',
    round: 0,
  })[0]?.content ?? '',
);
const customOverriddenSkill = renderInterviewQuestionSkill({
  jobRole: 'Java 后端开发',
  round: 0,
  questionType: 'project',
  customSkills: [
    {
      name: '拼多多提前批面经',
      company: '拼多多',
      styleTone: '紧盯超时副作用与崩溃中间态',
      followupRules: ['超时重试必问操作标识幂等反查'],
      hotTopics: ['MQ重复消费', '缓存一致性'],
      questionExamples: ['业务已经写进数据库，还没 ACK 就崩了，消息重投怎么防重？'],
    },
  ],
});
check(
  '模拟面试出题 Skill 支持「深水探针」默认基座 + 岗位专属叠加 + Few-Shot 实例，且勾选面经 Skill 时动态替换通用基座并保留岗位 Skill',
  resolveInterviewSkillRole('AI Agent 开发') === 'ai_agent' &&
    resolveInterviewSkillRole('Java 后端开发') === 'backend' &&
    resolveInterviewSkillRole('AI 全栈工程师') === 'ai_fullstack' &&
    INTERVIEW_QUESTION_SKILL.common.examples.length >= 3 &&
    INTERVIEW_QUESTION_SKILL.roles.ai_agent.examples.length >= 3 &&
    INTERVIEW_QUESTION_SKILL.roles.backend.examples.length >= 3 &&
    INTERVIEW_QUESTION_SKILL.roles.ai_fullstack.examples.length >= 2 &&
    agentMainSkill.includes('深水探针 · 通用深挖基座') &&
    agentMainSkill.includes('通用出题示范') &&
    agentMainSkill.includes('岗位出题示范') &&
    agentMainSkill.includes('AI Agent 与大模型应用开发出题 Skill') &&
    !agentMainSkill.includes('二阶追问击穿点') &&
    backendFollowupSkill.includes('第 1 轮追问压迫规范') &&
    backendFollowupSkill.includes('Java 与通用后端开发出题 Skill（二阶追问击穿点）') &&
    backendFollowupSkill.includes('岗位追问示范') &&
    fullstackMainSkill.includes('AI 全栈与 AI 原生工程效能出题 Skill') &&
    fullstackMainSkill.includes('2~3 轮') &&
    backendMainPromptSys.includes('Java 与通用后端开发出题 Skill') &&
    String(followupPrompt[0]?.content ?? '').includes('AI Agent 与大模型应用开发出题 Skill（二阶追问击穿点）') &&
    customOverriddenSkill.includes('动态面经策略基座：拼多多·拼多多提前批面经') &&
    customOverriddenSkill.includes('业务已经写进数据库，还没 ACK 就崩了') &&
    customOverriddenSkill.includes('Java 与通用后端开发出题 Skill') &&
    !customOverriddenSkill.includes('默认通用基座'),
  {
    agentMainLen: agentMainSkill.length,
    backendFollowupLen: backendFollowupSkill.length,
    customOverriddenLen: customOverriddenSkill.length,
  },
);

const crossRolePrompt = buildResumeAnalysisPrompt({
  scope: 'section',
  contentMd: '搭建检索问答系统',
  targetRole: 'AI Agent 开发',
  stage: '暑期实习',
  mode: 'general',
  moduleKey: 'project',
  moduleLabel: '项目经历',
  exemplars: [
    {
      id: 'ex-java-1',
      title: '模范简历 2 · 项目经历',
      jobRole: 'Java 后端',
      tags: ['MCP', 'Plan-Execute-Replan'],
      contentMd: '基于 Plan-Execute-Replan 组织告警分析',
    },
  ],
});
const crossRoleUserText = String(crossRolePrompt[1]?.content ?? '');
const crossRoleProbe = { receivedJobRole: 'SENTINEL' as string | undefined };
await analyzeResumeSection({
  req: {
    method: 'POST',
    path: '/resumes/r-vec/analyze/section',
    query: {},
    headers: {},
    body: { moduleKey: 'project', itemId: 'p-1', useExemplarRag: true },
    params: { id: 'r-vec' },
  },
  clientId: 'cid-cross',
  services: {
    ...exVecServices,
    knowledge: {
      async listExemplar(filter: { jobRole?: string }) {
        crossRoleProbe.receivedJobRole = filter.jobRole;
        return [];
      },
    },
  } as unknown as Services,
  llm: ragEmbedRouter,
  interviewMode: 'practice',
});

check(
  '模范简历召回不按岗位硬过滤，且范本块向 AI 透传原简历岗位与标签元信息',
  crossRoleProbe.receivedJobRole === undefined &&
    crossRoleUserText.includes('原简历岗位：Java 后端') &&
    crossRoleUserText.includes('标签：MCP、Plan-Execute-Replan'),
  { crossRoleProbe, excerpt: crossRoleUserText.slice(-260) },
);

/* ------------------------------------------- 14. 常驻 AI 助手 Tool-Use Agent + 受控写操作 + 实战防作弊 */

const copilotMistakeStore = [
  {
    id: 'mk-1',
    client_id: 'cid-cop',
    job_role: 'AI Agent 开发',
    skill_name: 'RAG',
    main_question_text: 'RRF 融合公式里的常数 k 有什么作用？',
    score: 5,
    mastery_status: 'unmastered' as 'unmastered' | 'mastered',
    bagu_source_quote: 'k=60 用于压平头部名次分差',
  },
];
const copilotProbe = { step: 0, updatedId: '', updatedStatus: '' };
const copilotMockLlm = {
  mode: 'real' as const,
  resolve: () => ({
    stage: 'copilot' as const,
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'mock-tool-model',
    temperature: 0.3,
    keySource: 'request' as const,
    hasKey: true,
    overridden: true,
  }),
  canEmbed: () => false,
  status: () => [],
  async chat() {
    copilotProbe.step += 1;
    if (copilotProbe.step === 1) {
      return {
        text: '',
        toolCalls: [{ id: 'tc-1', type: 'function' as const, function: { name: 'list_mistakes', arguments: '{"status":"unmastered"}' } }],
        stage: 'copilot' as const,
        model: 'mock-tool-model',
        engine: 'openai_compatible' as const,
        usage: { promptTokens: 10, completionTokens: 10 },
      };
    }
    if (copilotProbe.step === 2) {
      return {
        text: '',
        toolCalls: [
          {
            id: 'tc-2',
            type: 'function' as const,
            function: { name: 'update_mistake_mastery', arguments: '{"mistakeId":"mk-1","masteryStatus":"mastered"}' },
          },
        ],
        stage: 'copilot' as const,
        model: 'mock-tool-model',
        engine: 'openai_compatible' as const,
        usage: { promptTokens: 10, completionTokens: 10 },
      };
    }
    return {
      text: '已将错题「RRF 融合公式里的常数 k 有什么作用？」标注为已掌握。',
      stage: 'copilot' as const,
      model: 'mock-tool-model',
      engine: 'openai_compatible' as const,
      usage: { promptTokens: 10, completionTokens: 10 },
    };
  },
  async *chatStream() {
    yield '已将错题标注为已掌握。';
  },
  async embed() {
    return { vectors: [], dim: 0, stage: 'embedding' as const, model: 'none', engine: 'stub' as const };
  },
  async speak() {
    throw new Error('unit mock: speak 不支持');
  },
  async transcribe() {
    throw new Error('unit mock: transcribe 不支持');
  },
};

const copilotServices = {
  interviews: { async hasActiveStrictSession() { return false; } },
  personas: { async get() { return { target_role: 'AI Agent 开发', stage: '暑期实习' }; } },
  mistakes: {
    async list() { return copilotMistakeStore; },
    async updateMastery(_cid: string, id: string, status: 'mastered' | 'unmastered') {
      const hit = copilotMistakeStore.find((m) => m.id === id);
      if (!hit) return null;
      hit.mastery_status = status;
      copilotProbe.updatedId = id;
      copilotProbe.updatedStatus = status;
      return hit;
    },
  },
} as unknown as Services;

const copRes = await chatCopilot({
  req: {
    method: 'POST',
    path: '/copilot/chat',
    query: {},
    headers: {},
    body: { message: '帮我操作把第1道待攻克错题标为已掌握', context: { tab: 'review' } },
    params: {},
  },
  clientId: 'cid-cop',
  services: copilotServices,
  llm: copilotMockLlm,
  interviewMode: 'practice',
});
let copSseText = '';
if (copRes.stream) {
  for await (const chunk of copRes.stream) copSseText += chunk;
}
check(
  '常驻助手不被「操作」关键词误拦截，完整走通 list_mistakes -> update_mistake_mastery 并回推前端刷新事件',
  copilotProbe.updatedId === 'mk-1' &&
    copilotProbe.updatedStatus === 'mastered' &&
    copSseText.includes('"tool":{"name":"list_mistakes"') &&
    copSseText.includes('"action":{"type":"refresh_mistakes"') &&
    copSseText.includes('已掌握') &&
    copSseText.includes('data: [DONE]'),
  { copilotProbe, copSseText: copSseText.slice(0, 320) },
);

let copStrictCode = '';
try {
  await chatCopilot({
    req: {
      method: 'POST',
      path: '/copilot/chat',
      query: {},
      headers: {},
      body: { message: '帮我查一下八股里 RRF 的原理' },
      params: {},
    },
    clientId: 'cid-cop',
    services: copilotServices,
    llm: copilotMockLlm,
    interviewMode: 'strict',
  });
} catch (err) {
  copStrictCode = (err as { code?: string }).code ?? '';
}
check('实战模式下助手工具与 RAG 在服务端硬拦截返回 403 STRICT_MODE_FORBIDDEN', copStrictCode === 'STRICT_MODE_FORBIDDEN', copStrictCode);

const splitDemo = splitSectionPatchesToSuggestions({
  baseId: 'api:v1:project:p1',
  moduleKey: 'project',
  moduleLabel: '项目经历',
  itemId: 'p1',
  itemTitle: 'RAG 问答系统',
  entry: {
    id: 'p1',
    moduleKey: 'project',
    title: 'RAG 问答系统',
    fields: {
      name: 'RAG 问答系统',
      stack: 'FastAPI',
      highlights: '亮点一原句\n亮点二原句（已合格）\n亮点三原句\n亮点四原句',
    },
  },
  bulletFieldKeys: new Set(['highlights']),
  fieldPatches: [
    {
      fieldKey: 'highlights',
      fieldLabel: '项目亮点',
      originalValue: '亮点一原句\n亮点二原句（已合格）\n亮点三原句\n亮点四原句',
      suggestedValue: '亮点一改写版\n亮点二原句（已合格）\n亮点三改写版\n亮点四改写版',
      bulletReasons: new Map([
        [0, '第 1 条补充检索评测口径'],
        [2, '第 3 条补充超时熔断方案'],
      ]),
    },
  ],
  reasons: ['第 1 条缺少指标', '第 4 条泛述改为具体架构选型'],
  riskWarnings: ['面试必问评测集样本规模'],
  exemplarRefs: [{ id: 'ex-1', title: '范本 A', excerpt: '检索链路...' }],
});
check(
  '单项目多亮点改写自动拆分为独立子建议（跳过未改动的第 2 条，3 条修改各自携带独立 bulletIndex 与修改理由）',
  splitDemo.length === 3 &&
    splitDemo[0].id === 'api:v1:project:p1:highlights:b0' &&
    splitDemo[0].fieldPatches[0].bulletIndex === 0 &&
    splitDemo[0].reasons[0] === '第 1 条补充检索评测口径' &&
    splitDemo[1].fieldPatches[0].bulletIndex === 2 &&
    splitDemo[1].reasons[0] === '第 3 条补充超时熔断方案' &&
    splitDemo[2].fieldPatches[0].bulletIndex === 3 &&
    splitDemo[2].reasons[0].includes('第 4 条') &&
    splitDemo[2].exemplarRefs.length === 1,
  splitDemo.map((s) => ({ id: s.id, idx: s.fieldPatches[0].bulletIndex, reasons: s.reasons })),
);

const perChannelDemo = searchHybrid({
  corpus: [
    { id: 'c1', jobRole: 'AI Agent 开发', category: 'MQ', title: '消息顺序性', contentMd: 'MQ 顺序消费与分区有序', embedding: [1, 0, 0] },
    { id: 'c2', jobRole: 'AI Agent 开发', category: 'MQ', title: '消息重复消费幂等', contentMd: '写库未 ACK 崩溃重投防重', embedding: [0.95, 0.05, 0] },
    { id: 'c3', jobRole: 'AI Agent 开发', category: 'MQ', title: '消息丢失确认', contentMd: '生产端 confirm 与消费端 ack', embedding: [0.9, 0.1, 0] },
    { id: 'c4', jobRole: 'AI Agent 开发', category: '缓存', title: '缓存一致性', contentMd: '先写库再删缓存', embedding: [0.4, 0.6, 0] },
    { id: 'c5', jobRole: 'AI Agent 开发', category: '锁', title: '分布式锁', contentMd: 'Redisson 看门狗续期', embedding: [0.2, 0.8, 0] },
    { id: 'c6', jobRole: 'AI Agent 开发', category: '其他', title: '线程池参数', contentMd: 'corePoolSize 队列', embedding: [0.1, 0.9, 0] },
  ],
  corpusKey: 'unit:per-channel-5-rrf-3',
  query: '消息顺序 重复消费 丢失',
  queryEmbedding: [1, 0, 0],
  perChannelTopK: 5,
  topK: 3,
});
const multiChunkEvalPrompt = buildEvaluatorPrompt({
  stem: '消息顺序、重复消费和丢失怎么处理？',
  answer: '按订单哈希分区保序，消费端用唯一约束防重',
  referenceChunk: { title: '消息顺序性', category: 'MQ', contentMd: '分区有序' },
  extraReferenceChunks: [
    { title: '消息重复消费幂等', category: 'MQ', contentMd: '唯一约束防重' },
    { title: '消息丢失确认', category: 'MQ', contentMd: 'confirm + ack' },
  ],
  followedRounds: 1,
  practiceFlags: [],
  jobRole: 'Java 后端开发',
  stage: '校招正式批',
});
const skillOrigQuotaPrompt = buildInterviewerQuestionPrompt({
  jobRole: 'AI Agent 开发',
  stage: '校招正式批',
  mode: 'strict',
  questionType: 'project',
  skillLabels: ['拼多多面经 · 原题改编'],
  preferredOriginalQuestion: 'Agent 调用外部写工具超时后怎么确认上一次是否执行成功？',
  referenceChunk: { title: 'Agent 幂等', category: 'Agent', contentMd: '操作标识反查' },
  resumeDigest: '构建了客服工单 Agent',
  round: 0,
});
check(
  '混合检索支持每路 Top-5 + RRF 取 Top-3、批改器支持 3 切片联合溯源与兜底评判、主问支持 Skill 原文题配额注入',
  perChannelDemo.engine === 'bm25+vector' &&
    perChannelDemo.hits.length === 3 &&
    perChannelDemo.hits[0].doc.id === 'c1' &&
    String(multiChunkEvalPrompt[0]?.content ?? '').includes('允许结合公认的软件工程与行业最佳实践补充评判') &&
    String(multiChunkEvalPrompt[1]?.content ?? '').includes('辅助参考切片 #2【消息重复消费幂等】') &&
    String(multiChunkEvalPrompt[1]?.content ?? '').includes('辅助参考切片 #3【消息丢失确认】') &&
    String(skillOrigQuotaPrompt[1]?.content ?? '').includes('【本题命中 Skill 原文题配额】') &&
    String(skillOrigQuotaPrompt[1]?.content ?? '').includes('Agent 调用外部写工具超时后怎么确认上一次是否执行成功'),
  {
    hits: perChannelDemo.hits.map((h) => h.doc.id),
  },
);

const deltaPromptMsgs = buildResumeAnalysisPrompt({
  scope: 'section',
  moduleKey: 'project',
  moduleLabel: '项目经历',
  itemId: 'p-delta',
  itemTitle: 'Agent 编排平台',
  contentMd: '',
  targetRole: 'AI Agent 开发',
  stage: '暑期实习',
  jdText: 'A'.repeat(2500),
  mode: 'jd_targeted',
  entryFields: [
    { key: 'name', label: '项目名称', value: 'Agent 编排平台' },
    { key: 'highlights', label: '核心亮点', value: '原始亮点一\n原始亮点二（已合格）\n原始亮点三' },
  ],
  exemplars: [{ id: 'ex-d1', title: '范本', contentMd: 'B'.repeat(1000) }],
});
const deltaUserText = String(deltaPromptMsgs[1]?.content ?? '');
const deltaSectionRes = (await analyzeResumeSection({
  req: {
    method: 'POST',
    path: '/resumes/r-delta/analyze/section',
    query: {},
    headers: {},
    body: { moduleKey: 'project', itemId: 'p-delta', useExemplarRag: false },
    params: { id: 'r-delta' },
  },
  clientId: 'cid-delta',
  services: {
    ops: new MemoryOpStore(),
    targetJds: { async get() { return null; } },
    personas: { async get() { return { target_role: 'AI Agent 开发', stage: '暑期实习' }; } },
    resumes: {
      async get() {
        return {
          resume: { id: 'r-delta', job_role: 'AI Agent 开发', current_version_id: 'v-delta' },
          versions: [
            {
              id: 'v-delta',
              resume_id: 'r-delta',
              version_no: 1,
              content_md: '',
              sections_json: {
                modules: [
                  {
                    moduleKey: 'project',
                    label: '项目经历',
                    entries: [
                      {
                        id: 'p-delta',
                        moduleKey: 'project',
                        title: 'Agent 编排平台',
                        fields: {
                          name: 'Agent 编排平台',
                          highlights: '原始亮点一\n原始亮点二（已合格）\n原始亮点三',
                        },
                      },
                    ],
                  },
                ],
              },
            },
          ],
        };
      },
    },
    knowledge: { async listExemplar() { return []; } },
  } as unknown as Services,
  llm: {
    canEmbed: () => false,
    async chat() {
      return {
        engine: 'test',
        model: 'mock',
        text: JSON.stringify({
          fieldPatches: [
            {
              fieldKey: 'highlights',
              bulletPatches: [
                { bulletIndex: 0, suggested: '检索引擎：改造亮点一并补充评测集', reason: '补充评测口径' },
                { bulletIndex: 2, suggested: '容错治理：改造亮点三并补充重试幂等', reason: '补充线上护栏' },
              ],
            },
          ],
          riskWarnings: ['面试必问评测集样本数'],
        }),
      };
    },
  } as unknown as Parameters<typeof analyzeResumeSection>[0]['llm'],
  interviewMode: 'practice',
})) as {
  suggestions: Array<{
    fieldPatches: Array<{ bulletIndex?: number; originalValue: string; suggestedValue: string }>;
    reasons: string[];
  }>;
};
check(
  '分块诊断支持 bulletPatches 差量合并（无需回吐 originalValue/未改行/顶层 reasons）且截断 JD 与范本长度',
  deltaUserText.includes('[0] 原始亮点一') &&
    deltaUserText.includes('[1] 原始亮点二（已合格）') &&
    !deltaUserText.includes('A'.repeat(1600)) &&
    !deltaUserText.includes('B'.repeat(700)) &&
    deltaSectionRes.suggestions.length === 2 &&
    deltaSectionRes.suggestions[0].fieldPatches[0].bulletIndex === 0 &&
    deltaSectionRes.suggestions[0].fieldPatches[0].originalValue === '原始亮点一' &&
    deltaSectionRes.suggestions[0].reasons[0] === '补充评测口径' &&
    deltaSectionRes.suggestions[1].fieldPatches[0].bulletIndex === 2 &&
    deltaSectionRes.suggestions[1].fieldPatches[0].originalValue === '原始亮点三' &&
    deltaSectionRes.suggestions[1].reasons[0] === '补充线上护栏',
  { suggestions: deltaSectionRes.suggestions },
);

// ── 高级参数透传：Embedding(dimensions+400回退+L2归一化) / Chat(top_p+stream) / Vision(visionDetail) ──
{
  // 1. 本机向量引擎透传 embedDim 与 embedNorm
  let capturedOpts: { dim?: number; normalize?: boolean } | undefined;
  const localParamRouter = createLlmRouter(
    { mode: 'stub', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
    {
      embedding: {
        enabledOverride: true,
        baseUrl: LOCAL_SENTENCE_TRANSFORMERS_URL,
        apiKey: '',
        model: 'D:\\models\\bge-m3',
        params: { embedDim: '512', embedNorm: false },
      },
      vision_ocr: {
        enabledOverride: true,
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-test',
        model: 'qwen-vl-max',
        params: { visionDetail: 'low' },
      },
    },
    { chat: new Map(), embed: new Map() },
    {
      localEmbed: {
        async test(_m, opts) {
          capturedOpts = opts;
          return { dim: opts?.dim ?? 1024, device: 'cpu', latencyMs: 1 };
        },
        async embed(_m, inputs, opts) {
          capturedOpts = opts;
          const d = opts?.dim ?? 1024;
          return { vectors: inputs.map(() => Array(d).fill(0.1)), dim: d, device: 'cpu' };
        },
      },
    },
  );
  const localParamRes = await localParamRouter.embed({ inputs: ['维度透传'] });
  check(
    '本机向量引擎透传 embedDim 与 embedNorm',
    capturedOpts?.dim === 512 && capturedOpts?.normalize === false && localParamRes.dim === 512,
    { capturedOpts, dim: localParamRes.dim },
  );
  check(
    'vision_ocr 槽位正确解析 visionDetail 高级参数',
    localParamRouter.resolve('vision_ocr').visionDetail === 'low',
    localParamRouter.resolve('vision_ocr'),
  );

  // 2. 云端 /embeddings 透传 dimensions，遇 400 自动去掉 dimensions 重试，且默认做 L2 归一化
  //    同时验证 chat() 透传 top_p、chatStream() 在 stream=false 时走非流式
  const originalFetch = globalThis.fetch;
  const capturedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    capturedPayloads.push({ url, body });

    if (url.endsWith('/embeddings')) {
      const inputsArr = Array.isArray(body.input) ? body.input : [];
      if (inputsArr.length > 10) {
        return new Response(
          JSON.stringify({ error: { message: 'batch size is invalid, it should not be larger than 10.' } }),
          { status: 400 },
        );
      }
      if ('dimensions' in body) {
        return new Response(JSON.stringify({ error: { message: 'Unknown parameter: dimensions' } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({ data: inputsArr.map(() => ({ embedding: [3, 4] })), model: 'embed-mock' }),
        { status: 200 },
      );
    }
    if (url.endsWith('/chat/completions')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'non-stream-ok' } }], model: 'chat-mock' }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const cloudRouter = createLlmRouter(
      { mode: 'real', baseUrl: '', apiKey: '', models: {}, requestTimeoutMs: 5000 },
      {
        default: {
          enabledOverride: true,
          baseUrl: 'https://mock.llm.local/v1',
          apiKey: 'sk-mock',
          model: 'chat-mock',
          temperature: 0.5,
          params: { topP: 0.85, stream: false, maxTokens: '256', tokenParam: 'max_completion_tokens' },
        },
        embedding: {
          enabledOverride: true,
          baseUrl: 'https://mock.llm.local/v1',
          apiKey: 'sk-mock',
          model: 'embed-mock',
          params: { embedDim: '256', embedNorm: true },
        },
      },
    );

    const embRes = await cloudRouter.embed({ inputs: Array.from({ length: 12 }, (_, idx) => `item-${idx}`) });
    const embCalls = capturedPayloads.filter((p) => p.url.endsWith('/embeddings'));
    const vec0 = embRes.vectors?.[0] ?? [];
    const normOk = vec0.length === 2 && Math.abs(vec0[0] - 0.6) < 1e-5 && Math.abs(vec0[1] - 0.8) < 1e-5;
    check(
      '云端 Embedding 自动按每批 ≤10 条分片，透传 dimensions，遇 400 自动去参重试且默认 L2 归一化',
      embCalls.length === 3 &&
        (embCalls[0].body.input as string[]).length === 10 &&
        embCalls[0].body.dimensions === 256 &&
        (embCalls[1].body.input as string[]).length === 10 &&
        !('dimensions' in embCalls[1].body) &&
        (embCalls[2].body.input as string[]).length === 2 &&
        !('dimensions' in embCalls[2].body) &&
        embRes.vectors?.length === 12 &&
        embRes.dim === 2 &&
        normOk,
      { embCallsCount: embCalls.length, vecCount: embRes.vectors?.length, vec0 },
    );

    let streamedText = '';
    for await (const chunk of cloudRouter.chatStream({
      stage: 'copilot',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      streamedText += chunk;
    }
    const chatCall = capturedPayloads.find((p) => p.url.endsWith('/chat/completions'));
    check(
      'Chat 高级参数 top_p / max_completion_tokens 与 stream=false 非流式回退生效',
      streamedText === 'non-stream-ok' &&
        chatCall?.body.top_p === 0.85 &&
        chatCall?.body.stream === false &&
        chatCall?.body.max_completion_tokens === 256,
      { streamedText, chatBody: chatCall?.body },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ── 常驻助手发起简历正文修改 Diff 提案（get_active_resume -> propose_resume_diff -> SSE action） ──
{
  let diffStep = 0;
  let capturedStructureHasProject = false;
  const copilotDiffMockLlm = {
    mode: 'real' as const,
    resolve: () => ({
      stage: 'copilot' as const,
      baseUrl: 'https://mock.local',
      model: 'mock-copilot',
      temperature: 0.2,
      keySource: 'request' as const,
      hasKey: true,
      overridden: true,
    }),
    canEmbed: () => false,
    status: () => [],
    async chat(req: { messages: Array<{ role: string; content: unknown }> }) {
      diffStep += 1;
      if (diffStep === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'tc-r1', type: 'function' as const, function: { name: 'get_active_resume', arguments: '{}' } }],
          stage: 'copilot' as const,
          model: 'mock-copilot',
          engine: 'openai_compatible' as const,
          usage: { promptTokens: 10, completionTokens: 10 },
        };
      }
      if (diffStep === 2) {
        const lastTool = req.messages[req.messages.length - 1];
        const contentStr = typeof lastTool?.content === 'string' ? lastTool.content : '';
        capturedStructureHasProject = contentStr.includes('"itemId":"proj-1"') && contentStr.includes('"index":0');
        return {
          text: '',
          toolCalls: [
            {
              id: 'tc-r2',
              type: 'function' as const,
              function: {
                name: 'propose_resume_diff',
                arguments: JSON.stringify({
                  moduleKey: 'project',
                  itemId: 'proj-1',
                  fieldKey: 'highlights',
                  bulletIndex: 0,
                  suggestedValue: '检索治理：构建 BM25 + 向量双路召回与 RRF 融合，将评测集 Top-3 命中率提升至 [待补充真实数值]。',
                  reason: '补齐技术动作与可验证评测口径，避免纯功能罗列。',
                }),
              },
            },
          ],
          stage: 'copilot' as const,
          model: 'mock-copilot',
          engine: 'openai_compatible' as const,
          usage: { promptTokens: 10, completionTokens: 10 },
        };
      }
      return {
        text: '已在下方为你生成项目经历第 1 条亮点的修改 Diff，点击「采纳」即可生成新版本。',
        stage: 'copilot' as const,
        model: 'mock-copilot',
        engine: 'openai_compatible' as const,
        usage: { promptTokens: 10, completionTokens: 10 },
      };
    },
    async *chatStream() {
      yield '已在下方生成修改 Diff。';
    },
    async embed() {
      return { vectors: [], dim: 0, stage: 'embedding' as const, model: 'none', engine: 'stub' as const };
    },
    async speak() {
      throw new Error('unit mock: speak 不支持');
    },
    async transcribe() {
      throw new Error('unit mock: transcribe 不支持');
    },
  };

  const diffRes = await chatCopilot({
    req: {
      method: 'POST',
      path: '/copilot/chat',
      query: {},
      headers: {},
      body: {
        message: '帮我重写项目一的第 1 条亮点并给出修改 diff',
        context: {
          tab: 'resume',
          activeResumeId: 'res-live-1',
          activeResumeTitle: '秋招主简历',
          activeResumeModules: {
            schemaVersion: 2,
            modules: [
              {
                moduleKey: 'project',
                enabled: true,
                entries: [
                  {
                    id: 'proj-1',
                    moduleKey: 'project',
                    title: '智能检索平台',
                    fields: {
                      name: '智能检索平台',
                      highlights: '使用向量数据库实现了基础文档检索功能。',
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      params: {},
    },
    clientId: 'cid-cop-diff',
    services: copilotServices,
    llm: copilotDiffMockLlm,
    interviewMode: 'practice',
  });

  let diffSse = '';
  if (diffRes.stream) {
    for await (const chunk of diffRes.stream) diffSse += chunk;
  }
  check(
    '常驻助手支持 get_active_resume 结构化定位 -> propose_resume_diff 回填真实原文并推送 SSE Diff 提案',
    capturedStructureHasProject &&
      diffSse.includes('"action":{"type":"propose_resume_diff"') &&
      diffSse.includes('"originalValue":"使用向量数据库实现了基础文档检索功能。"') &&
      diffSse.includes('"bulletIndex":0') &&
      diffSse.includes('data: [DONE]'),
    { capturedStructureHasProject, diffSse: diffSse.slice(0, 500) },
  );
}

/* ------------------------------------------- 19. 混合八股出题 × 前置判定包 × 特定追问 × 考点复盘 */
{
  const storedSessions = new Map<string, Record<string, unknown>>();
  const storedQuestions = new Map<string, Array<Record<string, unknown>>>();
  const baguRows = [
    {
      id: 'b-agent-idem',
      client_id: 'public',
      job_role: 'AI Agent 开发',
      category: 'Agent 工程',
      title: 'Agent 工具调用超时与写操作幂等保障如何设计？',
      content_md:
        '### Q1: Agent 工具调用超时与写操作幂等保障\n\n**考察点**：\n1. 超时预算与单步耗时分配\n2. client_request_id 幂等建单与状态反查\n\n**面试官更想听**：\n下游未提供反查接口时如何在编排层兜底\n\n**示例答案**：\n每次写操作分配唯一 client_request_id，重试前优先查询执行状态。',
      source_doc: 'agent.md#q1',
      storage_key: null,
      embedding_json: null,
      embedding_dim: null,
    },
    {
      id: 'b-rag-rrf',
      client_id: 'public',
      job_role: 'AI Agent 开发',
      category: 'RAG 检索',
      title: '混合检索中 BM25 与向量检索如何通过 RRF 融合？',
      content_md:
        '### Q2: RRF 融合排序\n\n**考察点**：\n1. 基于倒数排名的无量纲融合 1/(k+rank)\n2. 双路召回截断阈值与性能权衡\n\n**面试官更想听**：\n为何不直接用原始 Cosine 与 BM25 分数相加\n\n**示例答案**：\nBM25 与余弦相似度量纲不同，RRF 用名次倒数消除尺度差异。',
      source_doc: 'rag.md#q2',
      storage_key: null,
      embedding_json: null,
      embedding_dim: null,
    },
  ];
  const blendResumeModules: ResumeModules = {
    schemaVersion: 2,
    modules: [
      {
        moduleKey: 'project',
        enabled: true,
        entries: [
          {
            id: 'proj-agent',
            moduleKey: 'project',
            title: '工单 Agent 编排平台',
            fields: {
              name: '工单 Agent 编排平台',
              stack: 'LangGraph, MCP Tool, 幂等状态机',
              highlights: '设计工具调用超时重试与写操作防重状态确认机制',
            },
          },
          {
            id: 'proj-rag',
            moduleKey: 'project',
            title: '企业文档检索系统',
            fields: {
              name: '企业文档检索系统',
              stack: 'BM25, 向量检索, RRF',
              highlights: '实现 BM25 与向量混合检索 RRF 重排融合链路',
            },
          },
        ],
      },
      {
        moduleKey: 'skills',
        enabled: true,
        entries: [{ id: 'sk-1', moduleKey: 'skills', title: '技术栈', fields: { content: 'BM25 向量 RRF LangGraph' } }],
      },
    ],
  };

  const blendServices = {
    ops: new MemoryOpStore(),
    newId: (p: string) => `${p}-blend-1`,
    targetJds: { async get() { return null; } },
    personas: { async get() { return { target_role: 'AI Agent 开发', stage: '暑期实习' }; } },
    resumes: {
      async getVersion() {
        return {
          id: 'ver-blend-1',
          resume_id: 'res-blend-1',
          version_no: 1,
          content_md: '',
          sections_json: blendResumeModules,
        };
      },
    },
    knowledge: {
      async listSkills() { return []; },
      async listBaguForSearch() { return baguRows; },
      async getBagu(_cid: string, id: string) { return baguRows.find((b) => b.id === id) ?? null; },
    },
    interviews: {
      async createSessionWithQuestions(session: Record<string, unknown>, questions: Array<Record<string, unknown>>) {
        storedSessions.set(String(session.id), { ...session, created_at: '2026-11-24T00:00:00Z' });
        storedQuestions.set(String(session.id), questions.map((q) => ({ ...q })));
        return { session: storedSessions.get(String(session.id))!, questions: storedQuestions.get(String(session.id))! };
      },
      async getSession(_cid: string, sid: string) {
        const s = storedSessions.get(sid);
        if (!s) return null;
        return { session: s, questions: storedQuestions.get(sid) ?? [] };
      },
      async updateSession(_cid: string, sid: string, patch: Record<string, unknown>) {
        const cur = storedSessions.get(sid);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        storedSessions.set(sid, next);
        return next;
      },
      async updateQuestion(_cid: string, sid: string, qid: string, patch: Record<string, unknown>) {
        const list = storedQuestions.get(sid) ?? [];
        const idx = list.findIndex((q) => q.id === qid);
        if (idx < 0) return null;
        list[idx] = { ...list[idx], ...patch };
        return list[idx];
      },
    },
  } as unknown as Services;

  let followupCalls = 0;
  let capturedFollowupUserPrompt = '';
  let capturedEvalSysPrompt = '';
  let evalCallCount = 0;

  const blendLlm = {
    canEmbed: () => false,
    async chat(req: { stage: string; messages: Array<{ role: string; content: string }>; meta?: Record<string, unknown> }) {
      const kind = req.meta?.kind;
      if (kind === 'prepare') {
        const isProj = req.meta?.questionType === 'project';
        return {
          engine: 'test',
          model: 'mock',
          text: JSON.stringify(
            isProj
              ? {
                  stem: '在你的「工单 Agent 编排平台」中，如果调用创建工单工具超时，直接重试有什么风险？你怎么确认状态？',
                  keyPoints: ['识别外部写操作超时但副作用已生效的竞态风险', '使用 client_request_id 反查执行状态防重建单'],
                  followupTriggers: ['只答超时重发而未讲下游无反查接口时的兜底'],
                  referenceAnswerMd: '在编排层对每个写动作分配幂等 client_request_id，重试前先查询执行态。',
                  usedBaguIds: ['b-agent-idem'],
                  baguFocusAngles: [{ chunkId: 'b-agent-idem', focusAngle: '借项目超时重试考察写工具幂等状态确认' }],
                }
              : {
                  stem: '线上混合检索同时用 BM25 和向量召回，为什么不用原始分相加而改用 RRF？',
                  keyPoints: ['BM25 与 Cosine 量纲不同无法直接线性相加', 'RRF 通过 1/(k+rank) 平滑排名融合'],
                  followupTriggers: ['只说公式未讲 k 值平滑作用'],
                  usedBaguIds: ['b-rag-rrf'],
                  baguFocusAngles: [{ chunkId: 'b-rag-rrf', focusAngle: '混合检索排序融合尺度差异' }],
                },
          ),
        };
      }
      if (kind === 'followup') {
        followupCalls += 1;
        capturedFollowupUserPrompt = String(req.messages[1]?.content ?? '');
        return {
          engine: 'test',
          model: 'mock',
          text:
            followupCalls === 1
              ? JSON.stringify({ action: 'FOLLOW_UP', stem: '如果下游系统本身没提供按请求号反查接口，编排层还能怎么兜底？' })
              : JSON.stringify({ action: 'NEXT_QUESTION', stem: '' }),
        };
      }
      if (kind === 'evaluate') {
        evalCallCount += 1;
        capturedEvalSysPrompt = String(req.messages[0]?.content ?? '');
        return {
          engine: 'test',
          model: 'mock',
          text: JSON.stringify({
            score: 8.5,
            maxScore: 10,
            hitPoints: ['准确解释幂等键防重与编排层状态表补偿'],
            missedPoints: ['超时预算分配未展开'],
            topicMastery: [{ chunkId: 'b-agent-idem', mastered: true, note: '追问后已补齐下游无反查接口时的状态表兜底' }],
            recommendMistake: false,
          }),
        };
      }
      return { engine: 'test', model: 'mock', text: '{}' };
    },
  } as unknown as Parameters<typeof prepareInterviewQuestion>[0]['llm'];

  const createdResp = (await createInterview({
    req: {
      method: 'POST',
      path: '/interviews',
      query: {},
      headers: {},
      body: { resumeVersionId: 'ver-blend-1', mode: 'strict', jobRole: 'AI Agent 开发', questionCount: 5, followupLimit: 2 },
      params: {},
    },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  })) as {
    status: number;
    body: {
      session: { id: string };
      questions: Array<{ id: string; seqIndex: number; questionType: string; sourceTrace: Record<string, unknown> }>;
    };
  };
  const createdBody = createdResp.body;
  const sidBlend = createdBody.session.id;
  const rawSlots = storedQuestions.get(sidBlend) ?? [];
  const rawStyles = rawSlots.map((q) => (q.source_trace_json as Record<string, unknown>).questionStyle);

  const prepProj = (await prepareInterviewQuestion({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { op_id: 'prep-blend-q1' }, params: { sid: sidBlend, qid: `${sidBlend}:q1` } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  })) as { question: { sourceTrace: Record<string, unknown> } };

  const prepDirect = (await prepareInterviewQuestion({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { op_id: 'prep-blend-q5' }, params: { sid: sidBlend, qid: `${sidBlend}:q5` } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  })) as { engine: string; question: { mainQuestion: string } };

  const ansRound1 = (await submitInterviewAnswer({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { question_id: `${sidBlend}:q1`, content: '我们直接对工具加了个超时重试机制。', op_id: 'ans-b-1' }, params: { sid: sidBlend } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  })) as { action: string; followupRound?: number };

  const ansRound2 = (await submitInterviewAnswer({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { question_id: `${sidBlend}:q1`, content: '若无反查接口则在编排层写本地执行流水表配合人工告警核对。', op_id: 'ans-b-2' }, params: { sid: sidBlend } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  })) as { action: string; fuseHit: boolean };

  // Q4 验证「明确不会」0 LLM 调用直接推进
  const followupCallsBeforeGaveUp = followupCalls;
  await prepareInterviewQuestion({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { op_id: 'prep-blend-q4' }, params: { sid: sidBlend, qid: `${sidBlend}:q4` } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  });
  const gaveUpRes = (await submitInterviewAnswer({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { question_id: `${sidBlend}:q4`, content: '不太清楚', op_id: 'ans-b-gaveup' }, params: { sid: sidBlend } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  })) as { action: string; fuseHit: boolean };

  const evalRes = (await evaluateInterviewQuestion({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { op_id: 'eval-b-q1' }, params: { sid: sidBlend, qid: `${sidBlend}:q1` } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'strict',
  })) as {
    evalResult: {
      score: number;
      standardAnswerMd: string;
      questionStyle?: string;
      linkedBaguTopics?: Array<{ chunkId: string; mastered?: boolean; focusAngle?: string }>;
    };
  };

  // Q4 未追问且为「不太清楚」，再验证跳过零 LLM 快路：将 Q4 设为 skipped 后批改
  rawSlots[3].is_skipped = true;
  const evalCallsBeforeSkip = evalCallCount;
  const evalSkipRes = (await evaluateInterviewQuestion({
    req: { method: 'POST', path: '', query: {}, headers: {}, body: { op_id: 'eval-b-q4-skip' }, params: { sid: sidBlend, qid: `${sidBlend}:q4` } },
    clientId: 'cid-blend',
    services: blendServices,
    llm: blendLlm,
    interviewMode: 'practice',
  })) as { engine: string; evalResult: { score: number; linkedBaguTopics?: Array<{ mastered?: boolean }> } };

  check(
    '模拟面试新架构：50/30/20混合排题 + 项目融合八股_pack隔离泄题 + 特定条件追问与放弃短路 + 复用答案极速批改与考点掌握度写回',
    rawStyles.includes('project_blend') &&
      rawStyles.includes('bagu_scenario') &&
      rawStyles.includes('direct_original') &&
      String(rawSlots[0].source_trace_json && (rawSlots[0].source_trace_json as Record<string, unknown>).resumeSection).includes('工单') &&
      String(rawSlots[1].source_trace_json && (rawSlots[1].source_trace_json as Record<string, unknown>).resumeSection).includes('检索') &&
      !('_pack' in createdBody.questions[0].sourceTrace) &&
      !('_pack' in prepProj.question.sourceTrace) &&
      Boolean((rawSlots[0].source_trace_json as Record<string, unknown>)._pack) &&
      prepDirect.engine === 'bagu_direct' &&
      ansRound1.action === 'FOLLOW_UP' &&
      ansRound1.followupRound === 1 &&
      capturedFollowupUserPrompt.includes('[面试官·追问#1]') &&
      ansRound2.action === 'NEXT_QUESTION' &&
      ansRound2.fuseHit === false &&
      followupCalls === followupCallsBeforeGaveUp &&
      gaveUpRes.action === 'NEXT_QUESTION' &&
      capturedEvalSysPrompt.includes('严禁输出 standardAnswerMd') &&
      evalRes.evalResult.score === 8.5 &&
      evalRes.evalResult.questionStyle === 'project_blend' &&
      evalRes.evalResult.standardAnswerMd.includes('关联八股核心参考') &&
      evalRes.evalResult.linkedBaguTopics?.[0]?.chunkId === 'b-agent-idem' &&
      evalRes.evalResult.linkedBaguTopics?.[0]?.mastered === true &&
      evalSkipRes.engine === 'pack_fast_skip' &&
      evalSkipRes.evalResult.score === 0 &&
      evalCallCount === evalCallsBeforeSkip,
    {
      rawStyles,
      prepDirectEngine: prepDirect.engine,
      ansRound1,
      ansRound2,
      gaveUpRes,
      evalResult: evalRes.evalResult,
      evalSkipRes,
    },
  );
}

// ── 求职雷达：上游归一化、噪声过滤、页缓存与轻通道详情 ──
{
  __resetRadarCache();
  const originalFetch = globalThis.fetch;
  let jobsCalls = 0;
  let rateLimited = false;
  const jobRow = (over: Record<string, unknown>) => ({
    id: '1001',
    company: '淘天集团',
    position: '大模型应用开发实习生',
    city: '杭州',
    batch: '日常实习',
    industry: '互联网',
    salary: '300-500/天',
    exam: '无笔试',
    days_left: 5,
    jd_available: true,
    publish_date: '2026-11-25',
    tags: ['大模型'],
    url: 'https://xiaozhaobao.com.cn/job/1001?ref=api&utm_source=api',
    summary: '基于 RAG 与 Agent 的应用开发',
    ...over,
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/open/v1/jobs?')) {
      jobsCalls += 1;
      if (rateLimited) {
        return new Response(JSON.stringify({ retry_after_seconds: 9 }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          _meta: { total: 2597, page: 1, size: 50, has_more: true },
          results: [jobRow({}), jobRow({ id: '1002', position: '客服专员' })],
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/open/v1/jobs/1001')) {
      return new Response(
        JSON.stringify({
          result: { jd: '# 岗位职责\n\n负责 RAG 与 Agent 编排', jd_available: true, jd_note: '', position_list: [] },
        }),
        { status: 200 },
      );
    }
    if (url.includes('/exam-insights')) {
      return new Response(JSON.stringify({ result: { total: 3, categories: ['行测'], papers: ['2025 校招笔试'] } }), {
        status: 200,
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const page1 = await fetchRadarPage({ channelId: 'ai' });
    const page1Again = await fetchRadarPage({ channelId: 'ai' });
    check(
      '求职雷达列表归一化、噪声过滤且外链保留 ref',
      page1.items.length === 1 &&
        page1.items[0].id === '1001' &&
        page1.items[0].sourceUrl.includes('ref=api') &&
        page1.items[0].techTags.includes('大模型') &&
        page1.upstreamTotal === 2597 &&
        page1.hasMore === true,
      { itemCount: page1.items.length, item: page1.items[0] },
    );
    check('求职雷达页缓存命中后不再请求上游', page1Again.cached === true && jobsCalls === 1, { jobsCalls });

    const detail = await fetchRadarDetail('1001', '淘天集团');
    const detailAgain = await fetchRadarDetail('1001', '淘天集团');
    check(
      '求职雷达详情拉取 JD 与笔试考情并回填技术标签',
      detail.jdAvailable &&
        detail.jdContentMd.includes('RAG') &&
        detail.techTags.includes('RAG') &&
        detail.examInsight?.total === 3 &&
        detail.examInsight?.categories[0] === '行测' &&
        detailAgain.cached === true,
      { detail },
    );

    __resetRadarCache();
    rateLimited = true;
    let rateErr: unknown = null;
    try {
      await fetchRadarPage({ channelId: 'algo' });
    } catch (err) {
      rateErr = err;
    }
    const rateApiErr = rateErr instanceof ApiError ? rateErr : null;
    check(
      '求职雷达 429 映射为 RATE_LIMITED 并透出 retryAfterSeconds',
      rateApiErr?.code === 'RATE_LIMITED' &&
        (rateApiErr?.detail as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds === 9,
      { rateErr },
    );
  } finally {
    globalThis.fetch = originalFetch;
    __resetRadarCache();
  }
}

// 27. llm_router.chatStreamWithTools + copilot 真流式 SSE（工具调用分片拼装 + 增量逐字吐出）
{
  const originalFetch = globalThis.fetch;
  let fetchCallCount = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    fetchCallCount += 1;
    const reqBody = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean; tools?: unknown[] };
    check('chatStreamWithTools 向上游发送 stream=true 且携带 tools', reqBody.stream === true && Array.isArray(reqBody.tools), {
      reqBody,
    });
    const encoder = new TextEncoder();
    const frames =
      fetchCallCount === 1
        ? [
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_stream_1","type":"function","function":{"name":"list_mistakes","arguments":""}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"status\\":\\""}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"unmastered\\"}"}}]}}]}\n\n',
            'data: [DONE]\n\n',
          ]
        : [
            'data: {"choices":[{"delta":{"content":"已为你核对"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"错题本，"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"当前共 1 条待攻克。"}}]}\n\n',
            'data: [DONE]\n\n',
          ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const f of frames) controller.enqueue(encoder.encode(f));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  }) as typeof fetch;

  try {
    const toolStreamRouter = createLlmRouter(
      {
        mode: 'real',
        baseUrl: 'https://mock-upstream.local/v1',
        apiKey: 'sk-unit-test',
        models: { default: 'mock-deepseek' },
        requestTimeoutMs: 10_000,
      },
      {},
      { chat: new Map(), embed: new Map() },
    );
    const streamRes = await chatCopilot({
      req: {
        method: 'POST',
        path: '/copilot/chat',
        query: {},
        headers: {},
        body: { message: '帮我查一下还有哪些错题没掌握' },
        params: {},
      },
      clientId: 'unit-stream-copilot',
      interviewMode: 'practice',
      llm: toolStreamRouter,
      services: copilotServices,
    });
    const rawFrames: string[] = [];
    if (streamRes.stream) {
      for await (const frame of streamRes.stream) rawFrames.push(frame);
    }
    const deltaFrames = rawFrames
      .filter((f) => f.includes('"delta"'))
      .map((f) => JSON.parse(f.replace(/^data:\s*/, '').trim()).delta as string);
    const hasToolStart = rawFrames.some((f) => f.includes('"tool_start"') && f.includes('list_mistakes'));
    const hasToolEnd = rawFrames.some((f) => f.includes('"tool_end"') && f.includes('list_mistakes'));
    const hasNoBufferingHeader = streamRes.headers?.['x-accel-buffering'] === 'no';
    check(
      '常驻助手真流式 SSE：先分片拼装 tool_calls 执行工具，再逐帧增量吐出 delta',
      fetchCallCount === 2 &&
        hasToolStart &&
        hasToolEnd &&
        hasNoBufferingHeader &&
        deltaFrames.length === 3 &&
        deltaFrames.join('') === '已为你核对错题本，当前共 1 条待攻克。',
      { fetchCallCount, hasToolStart, hasToolEnd, hasNoBufferingHeader, deltaFrames },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 28. 求职雷达常规预热缓存 + 429 克制熔断 + 常驻助手 search_campus_jobs 0-Token 简历匹配
{
  const {
    __resetRadarCache,
    getCachedRadarJobs,
    warmupResidentRadarChannels,
  } = await import('../../functions/_shared/radar_upstream.ts');
  __resetRadarCache();
  const originalFetch = globalThis.fetch;
  let radarHttpCalls = 0;
  let mode429 = false;
  let llmStep = 0;

  globalThis.fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('xiaozhaobao.com.cn/api/open/v1/jobs')) {
      radarHttpCalls += 1;
      if (mode429) {
        return new Response(JSON.stringify({ retry_after_seconds: 5 }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'Retry-After': '5' },
        });
      }
      return new Response(
        JSON.stringify({
          _meta: { total: 2, has_more: false },
          results: [
            {
              id: 'b201',
              company: '字节跳动',
              position: 'Go 后端开发实习生',
              city: '北京',
              batch: '实习',
              industry: '互联网',
              jd_available: true,
              publish_date: '2026-11-26',
              tags: ['Go', 'Redis', 'Kafka'],
              url: 'https://xiaozhaobao.com.cn/job/b201?ref=api',
              summary: '负责高并发 Go 微服务、Redis 与 Kafka 研发',
            },
            {
              id: 'b202',
              company: '某游戏厂',
              position: 'iOS 客户端实习生',
              city: '北京',
              batch: '实习',
              industry: '游戏',
              jd_available: false,
              publish_date: '2026-11-26',
              tags: ['iOS'],
              url: 'https://xiaozhaobao.com.cn/job/b202?ref=api',
              summary: '负责 iOS 客户端页面开发',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    // Mock Copilot LLM：第 1 步调用 search_campus_jobs，第 2 步总结输出
    llmStep += 1;
    const encoder = new TextEncoder();
    const frames =
      llmStep === 1
        ? [
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_job_1","type":"function","function":{"name":"search_campus_jobs","arguments":"{\\"channelId\\":\\"backend\\",\\"city\\":\\"北京\\"}"}}]}}]}\n\n',
            'data: [DONE]\n\n',
          ]
        : [
            'data: {"choices":[{"delta":{"content":"结合你的简历推荐字节跳动 Go 后端实习生。"}}]}\n\n',
            'data: [DONE]\n\n',
          ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const f of frames) controller.enqueue(encoder.encode(f));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  }) as typeof fetch;

  try {
    const warmReport = await warmupResidentRadarChannels({ channelIds: ['backend'], max429Retries: 0 });
    const cachedBackend = getCachedRadarJobs({ channelId: 'backend' });
    check(
      '雷达常规预热成功缓存 backend 频道且可零延迟读取',
      warmReport.succeeded === 1 && cachedBackend.length === 2 && radarHttpCalls === 1,
      { warmReport, cachedLen: cachedBackend.length, radarHttpCalls },
    );

    const jobRouter = createLlmRouter(
      {
        mode: 'real',
        baseUrl: 'https://mock-upstream.local/v1',
        apiKey: 'sk-unit-test',
        models: { default: 'mock-deepseek' },
        requestTimeoutMs: 10_000,
      },
      {},
      { chat: new Map(), embed: new Map() },
    );
    const jobCopRes = await chatCopilot({
      req: {
        method: 'POST',
        path: '/copilot/chat',
        query: {},
        headers: {},
        body: {
          message: '结合我简历推荐北京后端实习岗位',
          context: {
            activeResumeModules: {
              schemaVersion: 2,
              modules: [
                {
                  moduleKey: 'skills',
                  enabled: true,
                  entries: [{ id: 's1', moduleKey: 'skills', title: '技能', fields: { group: '后端技术', items: '熟悉 Go、Redis、Kafka 分布式微服务' } }],
                },
              ],
            },
          },
        },
        params: {},
      },
      clientId: 'unit-radar-copilot',
      interviewMode: 'practice',
      llm: jobRouter,
      services: copilotServices,
    });
    const frames: string[] = [];
    if (jobCopRes.stream) {
      for await (const f of jobCopRes.stream) frames.push(f);
    }
    const toolEndFrame = frames.find((f) => f.includes('"tool_end"') && f.includes('search_campus_jobs')) ?? '';
    const toolEndPayload = toolEndFrame
      ? JSON.parse(JSON.parse(toolEndFrame.replace(/^data:\s*/, '').trim()).tool_end.result)
      : null;
    check(
      '常驻助手 search_campus_jobs 命中预热缓存（0 额外上游请求）、按简历 0-Token 排序且保留 ref 与署名',
      radarHttpCalls === 1 &&
        toolEndPayload?.cached === true &&
        toolEndPayload?.source?.includes('校招宝') &&
        toolEndPayload?.items?.[0]?.jobId === 'b201' &&
        toolEndPayload?.items?.[0]?.matchScore > toolEndPayload?.items?.[1]?.matchScore &&
        String(toolEndPayload?.items?.[0]?.sourceUrl ?? '').includes('ref=api'),
      { radarHttpCalls, first: toolEndPayload?.items?.[0], second: toolEndPayload?.items?.[1] },
    );

    // 验证连续 2 次 429 触发熔断，不继续打第 3 个频道
    __resetRadarCache();
    mode429 = true;
    // 用短暂 key 路径避免等待 6.5s，仅测熔断逻辑
    const prevXzbKey = process.env.XZB_API_KEY;
    process.env.XZB_API_KEY = 'unit-test-key';
    try {
      const broken = await warmupResidentRadarChannels({
        channelIds: ['frontend', 'backend', 'ai'],
        max429Retries: 0,
      });
      check(
        '雷达预热连续 2 次 429 立即熔断，停止请求剩余频道',
        broken.circuitBroken === true && broken.attempted === 2 && broken.succeeded === 0,
        broken,
      );
    } finally {
      if (prevXzbKey === undefined) delete process.env.XZB_API_KEY;
      else process.env.XZB_API_KEY = prevXzbKey;
    }
  } finally {
    globalThis.fetch = originalFetch;
    __resetRadarCache();
  }
}

console.log(failures === 0 ? '[unit] 全部通过' : `[unit] ${failures} 项未通过`);
process.exit(failures === 0 ? 0 : 1);
