/**
 * 混合检索引擎（Intl.Segmenter BM25 + Cosine + RRF），运行时无关：
 * 不依赖 Node / Deno 专有 API，同一份代码可跑在 Functions、本地服务与单测里。
 *
 * 口径来源：系统架构设计文档.md 3.3
 *  - 索引文本 ≠ 存储原文：剥离代码围栏与长正文，category + title 加权，防长代码段稀释技术词；
 *  - 只建 BM25 索引于内存，候选集 ≤ MAX_SCAN_CANDIDATES 全量扫，超出先做粗筛；
 *  - 未配 Embedding 模型或维度不一致时平滑降级纯 BM25，并在结果里如实标记 degraded；
 *  - 同一份候选集的分词结果必须复用，禁止每次查询重复全量分词。
 *
 * BM25 参数与分词行为与前端 domain/localRetrieval.ts 对齐，
 * 前端切到 API 后同一条 query 的排序结果应保持一致。
 */

import { buildBaguIndexText } from './bagu_chunker.ts';

export interface HybridDoc {
  id: string;
  clientId?: string;
  jobRole: string;
  category: string;
  title: string;
  contentMd: string;
  /** 离线回填的向量；为 null 时该文档只参与 BM25 分路 */
  embedding?: number[] | null;
  embeddingDim?: number | null;
}

export interface HybridHit {
  doc: HybridDoc;
  /** 最终排序分：有向量分路时为 RRF 分，否则为 BM25 分 */
  score: number;
  bm25Score: number;
  vectorScore: number | null;
  matchedTerms: string[];
}

export interface HybridSearchResult {
  hits: HybridHit[];
  /** 仅 BM25 命中标记，调用方 UI 需如实提示，不能当成模型语义检索 */
  degraded: boolean;
  engine: 'bm25' | 'bm25+vector';
  candidateCount: number;
  /** 超过护栏阈值时做过粗筛，实际进入分词的文档数 */
  scannedCount: number;
  prefiltered: boolean;
}

export const RRF_K = 60;
const K1 = 1.5;
const B = 0.75;
/** 3.3 护栏：候选集 ≤ 2000 条走全量扫，超过先粗筛收敛 */
export const MAX_SCAN_CANDIDATES = 2000;

const STOP_WORDS = new Set([
  '的', '了', '和', '与', '及', '在', '是', '对', '为', '中', '上', '下', '有', '无', '也', '就',
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'for', 'is', 'are', 'with', 'on',
]);

function createSegmenter(): Intl.Segmenter | null {
  try {
    return typeof Intl !== 'undefined' && 'Segmenter' in Intl
      ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
      : null;
  } catch {
    return null;
  }
}

export function stripCodeFences(md: string): string {
  return md.replace(/```[\s\S]*?```/g, ' ');
}

/** 中文按词切分，英文保留专有名词（LangGraph / Function Calling 不被切碎） */
export function tokenize(input: string): string[] {
  const cleaned = stripCodeFences(input).toLowerCase();
  const segmenter = createSegmenter();
  if (segmenter) {
    const out: string[] = [];
    for (const part of segmenter.segment(cleaned)) {
      if (!part.isWordLike) continue;
      const term = part.segment.trim();
      if (term.length >= 2 && !STOP_WORDS.has(term)) out.push(term);
    }
    return out;
  }
  // 无 Intl.Segmenter 的运行时退回字符二元组 + 英文词
  const latin = cleaned.match(/[a-z0-9_+./-]{2,}/g) ?? [];
  const cjkChars = cleaned.replace(/[^一-龥]/g, '');
  const bigrams: string[] = [];
  for (let i = 0; i < cjkChars.length - 1; i += 1) bigrams.push(cjkChars.slice(i, i + 2));
  return [...latin, ...bigrams].filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

/** 检索用索引文本：存储与返回仍为完整 content_md，这里只用于算分（category 仅展示不计分） */
export function buildIndexText(doc: Pick<HybridDoc, 'title' | 'contentMd'> & { category?: string }): string {
  const raw = buildBaguIndexText({ title: doc.title, content_md: doc.contentMd });
  // 与前端一致的 Markdown 控制符归一，避免 `**RRF**` 这类写法污染分词
  return raw.replace(/[#*>`_]/g, ' ').replace(/\s+/g, ' ').trim();
}

interface Bm25Index {
  docs: HybridDoc[];
  termFreq: Map<string, number>[];
  docLength: number[];
  avgLength: number;
  df: Map<string, number>;
}

export function buildBm25Index(docs: HybridDoc[]): Bm25Index {
  const termFreq = docs.map((doc) => {
    const counter = new Map<string, number>();
    for (const term of tokenize(buildIndexText(doc))) {
      counter.set(term, (counter.get(term) ?? 0) + 1);
    }
    return counter;
  });
  const docLength = termFreq.map((counter) => {
    let sum = 0;
    for (const n of counter.values()) sum += n;
    return sum || 1;
  });
  const df = new Map<string, number>();
  for (const counter of termFreq) {
    for (const term of counter.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const avgLength = docLength.reduce((a, b) => a + b, 0) / Math.max(docs.length, 1);
  return { docs, termFreq, docLength, avgLength, df };
}

/**
 * 进程内索引缓存：Function 冷启动后同一 job_role 的候选集会反复命中。
 * 键由调用方按过滤条件显式给出（如 'bagu:job_role=AI Agent 开发:public+vip'），
 * 一旦库里数据变化，调用方必须换键或在写入后调 clearIndexCache。
 */
const indexCache = new Map<string, Bm25Index>();
const INDEX_CACHE_MAX = 8;

export function getIndex(corpusKey: string, docs: HybridDoc[]): Bm25Index {
  const cached = indexCache.get(corpusKey);
  if (cached && cached.docs.length === docs.length) return cached;
  const built = buildBm25Index(docs);
  if (indexCache.size >= INDEX_CACHE_MAX) {
    const oldest = indexCache.keys().next().value;
    if (oldest !== undefined) indexCache.delete(oldest);
  }
  indexCache.set(corpusKey, built);
  return built;
}

/** 八股/模范切片入库或删除后必须失效，否则新数据召不回 */
export function clearIndexCache(prefix?: string): void {
  if (!prefix) {
    indexCache.clear();
    return;
  }
  for (const key of [...indexCache.keys()]) {
    if (key.startsWith(prefix)) indexCache.delete(key);
  }
}

function scoreBm25(index: Bm25Index, queryTerms: string[]): { doc: HybridDoc; score: number; matchedTerms: string[] }[] {
  const n = index.docs.length;
  return index.docs.map((doc, i) => {
    let score = 0;
    const matched: string[] = [];
    const counter = index.termFreq[i];
    const length = index.docLength[i];
    for (const term of queryTerms) {
      const tf = counter.get(term);
      if (!tf) continue;
      matched.push(term);
      const df = index.df.get(term) ?? 1;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * length) / index.avgLength)));
    }
    return { doc, score, matchedTerms: matched };
  });
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** RRF(d) = 1/(k + r_bm25(d)) + 1/(k + r_vec(d))，名次从 1 起算，缺席分路不贡献 */
export function rrfFusion(
  ranked: { id: string; rank: number }[][],
  k = RRF_K,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const list of ranked) {
    for (const item of list) {
      out.set(item.id, (out.get(item.id) ?? 0) + 1 / (k + item.rank));
    }
  }
  return out;
}

export interface HybridSearchInput {
  /** 已按 job_role / client_id 硬过滤后的候选集（PG 负责硬过滤，本模块不做权限过滤） */
  corpus: HybridDoc[];
  /** 同一候选集的缓存键，见 getIndex */
  corpusKey: string;
  query: string;
  /** 查询向量；为空或维度与库内记录不一致时退化为纯 BM25 */
  queryEmbedding?: number[] | null;
  topK?: number;
  /** 可选：每路（BM25 / 向量）参与 RRF 融合前的候选截断数（例如各召回 5 条再 RRF 取 3 条） */
  perChannelTopK?: number;
}

export function searchHybrid(input: HybridSearchInput): HybridSearchResult {
  const topK = input.topK ?? 5;
  const total = input.corpus.length;
  if (total === 0) {
    return { hits: [], degraded: true, engine: 'bm25', candidateCount: 0, scannedCount: 0, prefiltered: false };
  }

  const queryTerms = tokenize(input.query);
  if (queryTerms.length === 0) {
    return { hits: [], degraded: true, engine: 'bm25', candidateCount: total, scannedCount: 0, prefiltered: false };
  }

  let scanned = input.corpus;
  let prefiltered = false;
  if (total > MAX_SCAN_CANDIDATES) {
    // 粗筛只做原始文本包含判断（不分词），把明显不含任何查询词的候选踢出全量扫
    const lowered = queryTerms;
    scanned = input.corpus.filter((doc) => {
      const text = `${doc.title}\n${doc.contentMd}`.toLowerCase();
      return lowered.some((term) => text.includes(term));
    });
    prefiltered = true;
    if (scanned.length === 0) scanned = input.corpus.slice(0, MAX_SCAN_CANDIDATES);
  }

  const index = getIndex(input.corpusKey, scanned);
  const perChannelLimit =
    typeof input.perChannelTopK === 'number' && input.perChannelTopK > 0
      ? Math.max(1, Math.round(input.perChannelTopK))
      : undefined;
  const bm25All = scoreBm25(index, queryTerms)
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  const bm25 = perChannelLimit ? bm25All.slice(0, perChannelLimit) : bm25All;

  const useVector = Array.isArray(input.queryEmbedding) && (input.queryEmbedding?.length ?? 0) > 0;
  let vecRanked: { doc: HybridDoc; score: number }[] = [];
  if (useVector) {
    const qv = input.queryEmbedding as number[];
    const vecAll = scanned
      .filter((doc) => Array.isArray(doc.embedding) && (doc.embedding as number[]).length === qv.length)
      .map((doc) => ({ doc, score: cosine(qv, doc.embedding as number[]) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score);
    vecRanked = perChannelLimit ? vecAll.slice(0, perChannelLimit) : vecAll;
  }

  const byId = new Map<string, HybridHit>();
  for (const s of bm25) {
    byId.set(s.doc.id, {
      doc: s.doc,
      score: s.score,
      bm25Score: s.score,
      vectorScore: null,
      matchedTerms: s.matchedTerms,
    });
  }
  if (vecRanked.length > 0) {
    for (const s of vecRanked) {
      const hit = byId.get(s.doc.id);
      if (hit) hit.vectorScore = s.score;
      else byId.set(s.doc.id, { doc: s.doc, score: 0, bm25Score: 0, vectorScore: s.score, matchedTerms: [] });
    }
    // 两路都有名次时以 RRF 为最终排序分，BM25 原始分保留供 UI 展示
    const fused = rrfFusion([
      bm25.map((s, i) => ({ id: s.doc.id, rank: i + 1 })),
      vecRanked.map((s, i) => ({ id: s.doc.id, rank: i + 1 })),
    ]);
    for (const hit of byId.values()) hit.score = fused.get(hit.doc.id) ?? 0;
  }

  const hits = [...byId.values()]
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || b.bm25Score - a.bm25Score)
    .slice(0, topK);

  const degraded = vecRanked.length === 0;
  return {
    hits,
    degraded,
    engine: degraded ? 'bm25' : 'bm25+vector',
    candidateCount: total,
    scannedCount: scanned.length,
    prefiltered,
  };
}

/** 岗位硬过滤：job_role 缺值即零召回（3.3 已确认限制），category 只做展示分组不参与算分 */
export function filterByJobRole<T extends { jobRole: string }>(docs: T[], jobRole: string | null): T[] {
  if (!jobRole || jobRole === '全部') return docs;
  return docs.filter((d) => d.jobRole === jobRole);
}
