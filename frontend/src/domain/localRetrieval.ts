/**
 * 本地演示检索：与后端 hybrid_rag 同构的 BM25 分路。
 * 种子库向量未回填（embeddingReady = false）时后端也会退化为纯 BM25，因此这条路径不是"假数据"，
 * 而是退化态的真实实现。
 */

export interface RetrievalDoc {
  id: string;
  jobRole: string;
  category: string;
  title: string;
  contentMd: string;
}

export interface RetrievalHit {
  doc: RetrievalDoc;
  score: number;
  matchedTerms: string[];
}

export interface RetrievalResult {
  hits: RetrievalHit[];
  /** 纯 BM25 退化标记，UI 需要如实提示 */
  degraded: boolean;
  candidateCount: number;
}

const STOP_WORDS = new Set([
  '的', '了', '和', '与', '及', '在', '是', '对', '为', '中', '上', '下', '有', '无', '也', '就',
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'for', 'is', 'are', 'with', 'on',
]);

/** 中文按词切分、英文保留技术专有名词（LangGraph / Function Calling 不被切碎） */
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

/** 检索用索引文本：剥离代码围栏并对 title 加权，category 仅做展示分组不参与算分 */
export function buildIndexText(doc: Pick<RetrievalDoc, 'title' | 'contentMd'>): string {
  const body = stripCodeFences(doc.contentMd).replace(/[#*>`_-]/g, ' ').replace(/\s+/g, ' ').slice(0, 1500);
  return `${doc.title} ${doc.title} ${body}`.trim();
}

interface Index {
  docs: RetrievalDoc[];
  termFreq: Map<string, number>[];
  docLength: number[];
  avgLength: number;
  df: Map<string, number>;
}

export function buildIndex(docs: RetrievalDoc[]): Index {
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

/** 按原始文档数组 + 过滤键缓存索引，避免每次 filter 产生新数组导致缓存永久未命中 */
const indexCache = new WeakMap<RetrievalDoc[], Map<string, Index>>();

function getIndex(sourceDocs: RetrievalDoc[], filterKey: string, candidates: RetrievalDoc[]): Index {
  let byFilter = indexCache.get(sourceDocs);
  if (!byFilter) {
    byFilter = new Map<string, Index>();
    indexCache.set(sourceDocs, byFilter);
  }
  const cached = byFilter.get(filterKey);
  if (cached && cached.docs.length === candidates.length) return cached;
  const built = buildIndex(candidates);
  byFilter.set(filterKey, built);
  return built;
}

const K1 = 1.5;
const B = 0.75;

export function searchBagu(
  docs: RetrievalDoc[],
  query: string,
  options: { jobRole?: string; category?: string; topK?: number } = {},
): RetrievalResult {
  const topK = options.topK ?? 5;
  const roleKey = options.jobRole && options.jobRole !== '全部' ? options.jobRole : '*';
  const catKey = options.category && options.category !== '全部' ? options.category : '*';
  const candidates = docs.filter((doc) => {
    if (roleKey !== '*' && doc.jobRole !== roleKey) return false;
    if (catKey !== '*' && doc.category !== catKey) return false;
    return true;
  });
  if (candidates.length === 0) {
    return { hits: [], degraded: true, candidateCount: 0 };
  }

  const index = getIndex(docs, `${roleKey}|${catKey}`, candidates);
  const queryTerms = tokenize(query);
  if (queryTerms.length === 0) {
    return { hits: [], degraded: true, candidateCount: candidates.length };
  }

  const n = candidates.length;
  const scored = index.docs.map((doc, i) => {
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

  const hits = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  return { hits, degraded: true, candidateCount: candidates.length };
}

export function pickRandom<T>(items: T[], count: number): T[] {
  const pool = [...items];
  const out: T[] = [];
  while (pool.length && out.length < count) {
    const i = Math.floor(Math.random() * pool.length);
    out.push(pool.splice(i, 1)[0]);
  }
  return out;
}
