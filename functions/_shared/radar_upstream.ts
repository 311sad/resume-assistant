/**
 * 校招宝开放 API 的轻重双通道取数层（运行时无关）。
 *
 * - 重查询 /jobs：全站唯一串行闸门，匿名档两次调用间隔 ≥ 6.5s，命中进程内 6 小时页缓存直接返回；
 * - 轻查询 /jobs/:id、/exam-insights：独立并发通道，仅在用户点开岗位时触发；
 * - 进程内缓存是「热实例共享池」：Sites Function 冷启动后首个请求重新取数，命中期间全站用户共享；
 * - 合规：不预拉 JD、不做整库遍历，外链原样保留 ref 参数，署名由前端展示。
 */

import { ApiError, readIntParam } from './http.ts';

export const RADAR_API_BASE = 'https://xiaozhaobao.com.cn/api/open/v1';
export const RADAR_ATTRIBUTION = '数据来源：校招宝（https://xiaozhaobao.com.cn）';
export const RADAR_PAGE_SIZE = 50;

const HEAVY_MIN_INTERVAL_MS = 6500;
const RESIDENT_PAGE_TTL_MS = 24 * 60 * 60 * 1000;
const ONDEMAND_PAGE_TTL_MS = 6 * 60 * 60 * 1000;
const DETAIL_TTL_MS = 6 * 60 * 60 * 1000;
const PAGE_CACHE_LIMIT = 48;
const DETAIL_CACHE_LIMIT = 80;
const LIST_TIMEOUT_MS = 15000;
const DETAIL_TIMEOUT_MS = 12000;
const DAILY_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BG_CIRCUIT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_BG_429_RETRIES = 2;
const MAX_BG_RETRY_DELAY_MS = 30_000;
const MAX_BG_CONSECUTIVE_429 = 2;

export type RadarChannelMode = 'resident' | 'ondemand';

export interface RadarChannel {
  id: string;
  label: string;
  mode: RadarChannelMode;
  params: Record<string, string>;
  filterNoise: boolean;
}

/** 常驻计算机频道只发一个上游词，批次/城市在本地筛，避免配额浪费 */
export const RADAR_CHANNELS: RadarChannel[] = [
  { id: 'ai', label: 'AI · 大模型', mode: 'resident', params: { q: '大模型' }, filterNoise: true },
  { id: 'algo', label: '算法', mode: 'resident', params: { q: '算法' }, filterNoise: true },
  { id: 'backend', label: '后端开发', mode: 'resident', params: { q: '后端' }, filterNoise: true },
  { id: 'frontend', label: '前端 · 客户端', mode: 'resident', params: { q: '前端' }, filterNoise: true },
  { id: 'data', label: '数据开发', mode: 'resident', params: { q: '大数据' }, filterNoise: true },
  { id: 'qa_ops', label: '测开 · 运维', mode: 'resident', params: { q: '测试' }, filterNoise: true },
  { id: 'finance', label: '金融 · 银行', mode: 'ondemand', params: { industry: '金融' }, filterNoise: false },
  { id: 'soe', label: '央国企', mode: 'ondemand', params: { company_type: '国企' }, filterNoise: false },
  { id: 'chip', label: '半导体 · 硬件', mode: 'ondemand', params: { q: '芯片' }, filterNoise: false },
  { id: 'manufacture', label: '制造', mode: 'ondemand', params: { industry: '制造业' }, filterNoise: false },
  { id: 'product', label: '产品 · 运营', mode: 'ondemand', params: { q: '产品经理' }, filterNoise: false },
  { id: 'foreign', label: '外企', mode: 'ondemand', params: { company_type: '外企' }, filterNoise: false },
];

const NOISE_RE =
  /(customer service|客服|销售代理|房产经纪|保险代理|电销|电话催收|课程顾问|主播|厨师|保安|保洁)/i;

const TECH_DICT = [
  'RAG', 'Agent', 'LLM', '大模型', 'LangGraph', 'LangChain', 'MCP', 'Prompt', 'Embedding',
  'PyTorch', 'TensorFlow', 'Transformers', 'vLLM', 'NLP', 'CV', '多模态', '强化学习',
  'Python', 'Go', 'Golang', 'Java', 'C++', 'Rust', 'TypeScript', 'JavaScript', 'Node.js',
  'React', 'Vue', 'Next.js', 'Vite', 'Flutter', 'iOS', 'Android', '鸿蒙', '小程序',
  'PostgreSQL', 'MySQL', 'Redis', 'Kafka', 'Elasticsearch', 'Milvus', 'Spark', 'Flink',
  'Docker', 'Kubernetes', 'K8s', 'Linux', 'RPC', 'Spring', '微服务', 'FPGA', 'IC',
];

export interface RadarJobView {
  id: string;
  company: string;
  parentCompany: string;
  companyType: string;
  industry: string;
  title: string;
  batch: string;
  city: string;
  education: string;
  gradYear: string;
  salary: string;
  exam: string;
  publishDate: string;
  deadline: string;
  daysLeft: number | null;
  jdAvailable: boolean;
  techTags: string[];
  sourceUrl: string;
  summary: string;
}

export interface RadarPageView {
  queryKey: string;
  channelId: string;
  mode: RadarChannelMode | 'search';
  label: string;
  items: RadarJobView[];
  total: number;
  upstreamTotal: number;
  page: number;
  hasMore: boolean;
  fetchedAt: string;
  cached: boolean;
  queue: { cooling: boolean; retryAfterMs: number };
}

export interface RadarDetailView {
  upstreamId: string;
  jdAvailable: boolean;
  jdContentMd: string;
  jdNote: string;
  positionList: string[];
  techTags: string[];
  examInsight: { total: number; categories: string[]; papers: string[] } | null;
  fetchedAt: string;
  cached: boolean;
}

export interface RadarQueryInput {
  channelId?: string;
  search?: string;
  batch?: string;
  city?: string;
  page?: number;
}

interface ResolvedQuery {
  key: string;
  channelId: string;
  mode: RadarChannelMode | 'search';
  label: string;
  params: Record<string, string>;
  filterNoise: boolean;
}

export function resolveRadarQuery(input: RadarQueryInput): ResolvedQuery {
  const search = (input.search ?? '').trim();
  const batch = (input.batch ?? '').trim();
  const city = (input.city ?? '').trim();
  if (search) {
    const params: Record<string, string> = { q: search };
    if (batch) params.batch = batch;
    if (city) params.city = city;
    return {
      key: `search:${search}|b:${batch}|c:${city}`,
      channelId: 'search',
      mode: 'search',
      label: `搜索「${search}」`,
      params,
      filterNoise: false,
    };
  }
  const channel = RADAR_CHANNELS.find((c) => c.id === (input.channelId ?? '')) ?? RADAR_CHANNELS[0];
  if (channel.mode === 'resident') {
    return {
      key: `ch:${channel.id}`,
      channelId: channel.id,
      mode: 'resident',
      label: channel.label,
      params: { ...channel.params },
      filterNoise: channel.filterNoise,
    };
  }
  const params: Record<string, string> = { ...channel.params };
  if (batch) params.batch = batch;
  if (city) params.city = city;
  return {
    key: `ch:${channel.id}|b:${batch}|c:${city}`,
    channelId: channel.id,
    mode: 'ondemand',
    label: channel.label,
    params,
    filterNoise: channel.filterNoise,
  };
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  if (typeof value === 'string') {
    return value
      .split(/[,，、;；|/\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function extractRadarTechTags(text: string, limit = 8): string[] {
  const found: string[] = [];
  for (const kw of TECH_DICT) {
    const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = /^[a-z0-9+.#]+$/i.test(kw)
      ? new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, 'i')
      : new RegExp(esc, 'i');
    if (re.test(text)) found.push(kw);
    if (found.length >= limit) break;
  }
  return found;
}

function textOf(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? fallback : String(value);
}

export function normalizeRadarJob(raw: Record<string, unknown>): RadarJobView {
  const tags = toStringList(raw.tags);
  const summary = textOf(raw.summary);
  const upstreamId = String(raw.id ?? '');
  const title = textOf(raw.position, '未命名岗位');
  const textBlob = `${title} ${textOf(raw.industry)} ${summary} ${tags.join(' ')}`;
  const daysLeftRaw = raw.days_left;
  return {
    id: upstreamId,
    company: textOf(raw.company, '未知企业'),
    parentCompany: textOf(raw.parent_company),
    companyType: textOf(raw.company_type),
    industry: textOf(raw.industry),
    title,
    batch: textOf(raw.batch, '校招'),
    city: textOf(raw.city, '全国'),
    education: textOf(raw.education),
    gradYear: textOf(raw.grad_year),
    salary: textOf(raw.salary),
    exam: textOf(raw.exam, '未明确'),
    publishDate: textOf(raw.publish_date),
    deadline: textOf(raw.deadline),
    daysLeft: typeof daysLeftRaw === 'number' && Number.isFinite(daysLeftRaw) ? daysLeftRaw : null,
    jdAvailable: raw.jd_available === true,
    techTags: extractRadarTechTags(textBlob),
    // 原样保留 ref 参数，不得删改或替换为首页链接
    sourceUrl: textOf(raw.url) || `https://xiaozhaobao.com.cn/job/${upstreamId}`,
    summary: summary.slice(0, 600),
  };
}

/* ------------------------------------------------------------------ 进程内缓存 */

interface CachedPage {
  view: Omit<RadarPageView, 'cached' | 'queue'>;
  fetchedAtMs: number;
}

interface CachedDetail {
  view: Omit<RadarDetailView, 'cached'>;
  fetchedAtMs: number;
}

const pageCache = new Map<string, CachedPage>();
const detailCache = new Map<string, CachedDetail>();
const pageInflight = new Map<string, Promise<RadarPageView>>();
const detailInflight = new Map<string, Promise<RadarDetailView>>();

/**
 * 跨实例持久缓存端口（托管 DB）。进程内 Map 只对当前 Function 实例有效，
 * 云端多实例/冷启动必须落到持久层才能做到「一次拉取、全站复用」。
 */
export interface RadarPersistentCachePort {
  getPage(cacheKey: string): Promise<{ view: Omit<RadarPageView, 'cached' | 'queue'>; fetchedAtMs: number } | null>;
  putPage(
    cacheKey: string,
    view: Omit<RadarPageView, 'cached' | 'queue'>,
    fetchedAtMs: number,
  ): Promise<void>;
  getDetail(upstreamId: string): Promise<{ view: Omit<RadarDetailView, 'cached'>; fetchedAtMs: number } | null>;
  putDetail(upstreamId: string, view: Omit<RadarDetailView, 'cached'>, fetchedAtMs: number): Promise<void>;
}

let persistentCache: RadarPersistentCachePort | null = null;

export function setRadarPersistentCache(port: RadarPersistentCachePort | null): void {
  persistentCache = port;
}

/** 持久层异常只降级为缓存未命中，绝不阻断用户请求 */
async function readPersistedPage(cacheKey: string): Promise<CachedPage | null> {
  if (!persistentCache) return null;
  try {
    const hit = await persistentCache.getPage(cacheKey);
    if (!hit) return null;
    return { view: hit.view, fetchedAtMs: hit.fetchedAtMs };
  } catch {
    return null;
  }
}

async function writePersistedPage(
  cacheKey: string,
  view: Omit<RadarPageView, 'cached' | 'queue'>,
  fetchedAtMs: number,
): Promise<void> {
  if (!persistentCache) return;
  try {
    await persistentCache.putPage(cacheKey, view, fetchedAtMs);
  } catch {
    // 缓存写失败不影响本次响应
  }
}

async function readPersistedDetail(upstreamId: string): Promise<CachedDetail | null> {
  if (!persistentCache) return null;
  try {
    const hit = await persistentCache.getDetail(upstreamId);
    if (!hit) return null;
    return { view: hit.view, fetchedAtMs: hit.fetchedAtMs };
  } catch {
    return null;
  }
}

async function writePersistedDetail(
  upstreamId: string,
  view: Omit<RadarDetailView, 'cached'>,
  fetchedAtMs: number,
): Promise<void> {
  if (!persistentCache) return;
  try {
    await persistentCache.putDetail(upstreamId, view, fetchedAtMs);
  } catch {
    // 缓存写失败不影响本次响应
  }
}
let lastHeavyAt = 0;
let heavyGate: Promise<void> = Promise.resolve();
/** 排队深度：超过 2 个等待者直接快速失败，避免函数 invocation 被拖到平台 60s 硬墙 */
let heavyQueueDepth = 0;
/** 上游 429 触发后的全局冷静截止时间戳 */
let heavyCooldownUntil = 0;
/** 后台预热连续 429 熔断截止时间戳 */
let bgCircuitOpenUntil = 0;

function readXzbKey(): string | undefined {
  try {
    const deno = (globalThis as { Deno?: { env?: { get(key: string): string | undefined } } }).Deno;
    const denoVal = deno?.env?.get('XZB_API_KEY')?.trim();
    if (denoVal) return denoVal;
  } catch {
    // 非 Deno 运行时忽略
  }
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const nodeVal = proc?.env?.XZB_API_KEY?.trim();
    if (nodeVal) return nodeVal;
  } catch {
    // 忽略环境变量读取异常
  }
  return undefined;
}

function heavyIntervalMs(): number {
  return readXzbKey() ? 3000 : HEAVY_MIN_INTERVAL_MS;
}

function pageTtlMs(mode: RadarChannelMode | 'search'): number {
  return mode === 'resident' ? RESIDENT_PAGE_TTL_MS : ONDEMAND_PAGE_TTL_MS;
}

function trimCache<T>(cache: Map<string, T>, limit: number): void {
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 重查询闸门：同一进程内串行，两次上游 /jobs 间隔 ≥ 6.5s（带 Key 3s），并尊重 429 全局冷静期 */
async function throughHeavyGate<T>(fn: () => Promise<T>, options?: { isBackground?: boolean }): Promise<T> {
  if (heavyQueueDepth >= 2) {
    const retryAfterSeconds = Math.ceil(((heavyQueueDepth + 1) * heavyIntervalMs()) / 1000);
    throw new ApiError('RATE_LIMITED', `共享缓存排队中，约 ${retryAfterSeconds}s 后重试`, {
      status: 429,
      retryable: true,
      detail: { retryAfterSeconds },
    });
  }
  heavyQueueDepth += 1;
  const previous = heavyGate;
  let release: () => void = () => undefined;
  heavyGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const now = Date.now();
    const minIntervalWait = lastHeavyAt + heavyIntervalMs() - now;
    const cooldownWait = heavyCooldownUntil - now;
    // 后台预热多留 1s 缓冲，更加克制
    const bgPad = options?.isBackground ? 1000 : 0;
    const wait = Math.max(minIntervalWait + (minIntervalWait > 0 ? bgPad : 0), cooldownWait);
    if (wait > 0) await sleepMs(wait);
    lastHeavyAt = Date.now();
    return await fn();
  } finally {
    heavyQueueDepth -= 1;
    release();
  }
}

function headers(): Record<string, string> {
  const key = readXzbKey();
  return {
    Accept: 'application/json',
    'User-Agent': 'OfferSpec-Radar/1.0',
    ...(key ? { 'X-API-Key': key } : {}),
  };
}

async function requestUpstream(url: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(url, { headers: headers(), signal: controller.signal });
    } catch (err) {
      const aborted = (err as { name?: string })?.name === 'AbortError';
      throw new ApiError('LLM_TIMEOUT', aborted ? '校招宝查询超时，请稍后重试' : '校招宝网络连接失败', {
        status: 504,
        retryable: true,
      });
    }
    if (res.status === 429) {
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const retryAfter = Math.max(
        3,
        Math.min(60, Number(body?.retry_after_seconds) || Number(res.headers.get('Retry-After')) || 7),
      );
      heavyCooldownUntil = Math.max(heavyCooldownUntil, Date.now() + retryAfter * 1000);
      throw new ApiError('RATE_LIMITED', `校招宝触发全站频控，${retryAfter}s 后重试`, {
        status: 429,
        retryable: true,
        detail: { retryAfterSeconds: retryAfter },
      });
    }
    if (res.status >= 500) {
      throw new ApiError('LLM_UPSTREAM_ERROR', `校招宝服务波动 (HTTP ${res.status})`, {
        status: 502,
        retryable: true,
      });
    }
    if (!res.ok) {
      throw new ApiError('LLM_UPSTREAM_ERROR', `校招宝返回 HTTP ${res.status}`, { status: 502 });
    }
    return (await res.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ 列表查询 */

export interface RadarFetchOptions {
  /** 遇到 429 时的有界重试次数（默认 0=前台快速失败；后台预热最多 2 次） */
  max429Retries?: number;
  /** 单次 429 退避等待上限（毫秒，默认 30s） */
  retryDelayCapMs?: number;
  /** 是否跳过缓存强制拉取 */
  bypassCache?: boolean;
  /** 标记为后台低优预热（遇冷静期或排队自动克制让路） */
  isBackground?: boolean;
}

export async function fetchRadarPage(input: RadarQueryInput, options?: RadarFetchOptions): Promise<RadarPageView> {
  const query = resolveRadarQuery(input);
  const page = readIntParam(String(input.page ?? '1'), 1, 1, 40);
  const cacheKey = `${query.key}:p${page}`;
  const ttl = pageTtlMs(query.mode);

  const hit = pageCache.get(cacheKey);
  if (!options?.bypassCache && hit && Date.now() - hit.fetchedAtMs < ttl) {
    return { ...hit.view, cached: true, queue: { cooling: false, retryAfterMs: 0 } };
  }

  const inflight = pageInflight.get(cacheKey);
  if (inflight) return inflight;

  const maxRetries = Math.max(0, Math.min(MAX_BG_429_RETRIES, Math.floor(options?.max429Retries ?? 0)));
  const retryDelayCapMs = Math.max(500, Math.min(MAX_BG_RETRY_DELAY_MS, options?.retryDelayCapMs ?? MAX_BG_RETRY_DELAY_MS));

  const task = (async (): Promise<RadarPageView> => {
    // 进程内未命中时优先读跨实例持久缓存（云端重启/换实例也能秒回）
    const persisted = options?.bypassCache ? null : await readPersistedPage(cacheKey);
    if (persisted && Date.now() - persisted.fetchedAtMs < ttl) {
      pageCache.set(cacheKey, persisted);
      trimCache(pageCache, PAGE_CACHE_LIMIT);
      return { ...persisted.view, cached: true, queue: { cooling: false, retryAfterMs: 0 } };
    }

    const qs = new URLSearchParams({ ...query.params, sort: 'latest', size: String(RADAR_PAGE_SIZE) });
    qs.set('page', String(page));
    let data: Record<string, unknown> | null = null;
    try {
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          data = await throughHeavyGate(
            () => requestUpstream(`${RADAR_API_BASE}/jobs?${qs.toString()}`, LIST_TIMEOUT_MS),
            { isBackground: options?.isBackground },
          );
          break;
        } catch (err) {
          const is429 = err instanceof ApiError && err.code === 'RATE_LIMITED';
          if (!is429 || attempt >= maxRetries) throw err;
          const retrySec = Number((err.detail as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds ?? 7);
          const jitterMs = 800 + Math.floor(Math.random() * 1200);
          const delayMs = Math.min(retryDelayCapMs, Math.max(2000, retrySec * 1000) + jitterMs);
          await sleepMs(delayMs);
        }
      }
    } catch (err) {
      // 上游失败但有旧副本：降级返回过期缓存，避免雷达直接报错
      if (persisted) {
        pageCache.set(cacheKey, persisted);
        trimCache(pageCache, PAGE_CACHE_LIMIT);
        return { ...persisted.view, cached: true, queue: { cooling: false, retryAfterMs: 0 } };
      }
      throw err;
    }
    const payload = data ?? {};
    const meta = (payload._meta ?? {}) as Record<string, unknown>;
    const results = Array.isArray(payload.results) ? (payload.results as Record<string, unknown>[]) : [];
    const items = results
      .filter((row) => !query.filterNoise || !NOISE_RE.test(textOf(row.position)))
      .map(normalizeRadarJob)
      .filter((job) => job.id);

    const storedAtMs = Date.now();
    const view: Omit<RadarPageView, 'cached' | 'queue'> = {
      queryKey: query.key,
      channelId: query.channelId,
      mode: query.mode,
      label: query.label,
      items,
      total: Number(meta.total ?? items.length) || items.length,
      upstreamTotal: Number(meta.total ?? items.length) || items.length,
      page,
      hasMore: meta.has_more === true && results.length > 0,
      fetchedAt: new Date(storedAtMs).toISOString(),
    };
    pageCache.set(cacheKey, { view, fetchedAtMs: storedAtMs });
    trimCache(pageCache, PAGE_CACHE_LIMIT);
    await writePersistedPage(cacheKey, view, storedAtMs);
    return { ...view, cached: false, queue: { cooling: false, retryAfterMs: 0 } };
  })();
  pageInflight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    pageInflight.delete(cacheKey);
  }
}

/** 手动刷新：绕过页缓存（含持久层），但仍受 6.5s 全站间隔约束 */
export async function refreshRadarPage(input: RadarQueryInput): Promise<RadarPageView> {
  const query = resolveRadarQuery(input);
  const page = readIntParam(String(input.page ?? '1'), 1, 1, 40);
  pageCache.delete(`${query.key}:p${page}`);
  return fetchRadarPage(input, { bypassCache: true });
}

/* ------------------------------------------------------------------ 详情与考情 */

export async function fetchRadarDetail(upstreamId: string, companyHint?: string): Promise<RadarDetailView> {
  const id = upstreamId.trim();
  if (!/^[0-9A-Za-z_-]{1,40}$/.test(id)) {
    throw new ApiError('VALIDATION_FAILED', '岗位 ID 不合法', { status: 400 });
  }
  const hit = detailCache.get(id);
  if (hit && Date.now() - hit.fetchedAtMs < DETAIL_TTL_MS) {
    return { ...hit.view, cached: true };
  }
  const inflight = detailInflight.get(id);
  if (inflight) return inflight;

  const task = (async (): Promise<RadarDetailView> => {
    const persisted = await readPersistedDetail(id);
    if (persisted && Date.now() - persisted.fetchedAtMs < DETAIL_TTL_MS) {
      detailCache.set(id, persisted);
      trimCache(detailCache, DETAIL_CACHE_LIMIT);
      return { ...persisted.view, cached: true };
    }

    let data: Record<string, unknown>;
    let examRaw: Record<string, unknown> | null;
    try {
      const detailPromise = requestUpstream(`${RADAR_API_BASE}/jobs/${encodeURIComponent(id)}`, DETAIL_TIMEOUT_MS);
      const company = (companyHint ?? '').trim();
      const examPromise = company
        ? requestUpstream(`${RADAR_API_BASE}/exam-insights?unit=${encodeURIComponent(company)}`, DETAIL_TIMEOUT_MS).catch(
            () => null,
          )
        : Promise.resolve(null);
      [data, examRaw] = await Promise.all([detailPromise, examPromise]);
    } catch (err) {
      // 上游故障时用过期详情兜底，保证点击岗位依旧可读
      if (persisted) {
        detailCache.set(id, persisted);
        trimCache(detailCache, DETAIL_CACHE_LIMIT);
        return { ...persisted.view, cached: true };
      }
      throw err;
    }
    const result = (data.result ?? {}) as Record<string, unknown>;
    const jdText = typeof result.jd === 'string' ? result.jd.trim() : '';
    const positionList = toStringList(result.position_list);
    const exam = parseExamInsight(examRaw);
    const storedAtMs = Date.now();
    const view: Omit<RadarDetailView, 'cached'> = {
      upstreamId: id,
      jdAvailable: result.jd_available === true && jdText.length > 0,
      jdContentMd: jdText,
      jdNote: textOf(result.jd_note),
      positionList,
      techTags: extractRadarTechTags(`${jdText} ${positionList.join(' ')}`, 12),
      examInsight: exam,
      fetchedAt: new Date(storedAtMs).toISOString(),
    };
    detailCache.set(id, { view, fetchedAtMs: storedAtMs });
    trimCache(detailCache, DETAIL_CACHE_LIMIT);
    await writePersistedDetail(id, view, storedAtMs);
    return { ...view, cached: false };
  })();
  detailInflight.set(id, task);
  try {
    return await task;
  } finally {
    detailInflight.delete(id);
  }
}

function parseExamInsight(raw: Record<string, unknown> | null): RadarDetailView['examInsight'] {
  if (!raw) return null;
  const result = (raw.result ?? {}) as Record<string, unknown>;
  const total = Number(result.total ?? 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  const categories = Array.isArray(result.categories)
    ? result.categories
        .slice(0, 5)
        .map((c) => (typeof c === 'string' ? c : textOf((c as Record<string, unknown>)?.name)))
        .filter(Boolean)
    : [];
  const papers = Array.isArray(result.papers)
    ? result.papers
        .slice(0, 3)
        .map((p) => (typeof p === 'string' ? p : textOf((p as Record<string, unknown>)?.title)))
        .filter(Boolean)
    : [];
  return { total, categories, papers };
}

/* ------------------------------------------------------------------ 常规预热缓存 + 每日定时刷新 + 0-Token 匹配 */

export interface RadarMatchScore {
  score: number;
  matched: string[];
  missing: string[];
}

/** 0-Token 简历 × 岗位匹配度（与前端 computeRadarMatch 同口径，供常驻助手筛选推荐） */
export function scoreRadarJobAgainstResume(resumeText: string, job: RadarJobView): RadarMatchScore {
  const tags = Array.from(new Set(job.techTags));
  const resumeTags = new Set(extractRadarTechTags(resumeText, 40).map((t) => t.toLowerCase()));
  const matched: string[] = [];
  const missing: string[] = [];
  for (const tag of tags) {
    if (resumeTags.has(tag.toLowerCase())) matched.push(tag);
    else missing.push(tag);
  }
  let score: number;
  if (tags.length > 0) {
    score = Math.round(32 + (matched.length / tags.length) * 64);
  } else {
    const hits = extractRadarTechTags(`${job.title} ${job.industry}`, 12).filter((t) =>
      resumeTags.has(t.toLowerCase()),
    );
    score = Math.min(88, 38 + hits.length * 14);
  }
  return { score: Math.max(20, Math.min(98, score)), matched, missing };
}

/** 直接读取进程内已预热且未过期的缓存岗位（0ms、0 上游请求） */
export function getCachedRadarJobs(options?: { channelId?: string; batch?: string; city?: string }): RadarJobView[] {
  const now = Date.now();
  const seen = new Set<string>();
  const out: RadarJobView[] = [];
  const wantChannel = options?.channelId?.trim() || '';
  const wantBatch = options?.batch?.trim() || '';
  const wantCity = options?.city?.trim() || '';
  for (const entry of pageCache.values()) {
    const ttl = pageTtlMs(entry.view.mode);
    if (now - entry.fetchedAtMs >= ttl) continue;
    if (wantChannel && entry.view.channelId !== wantChannel) continue;
    for (const item of entry.view.items) {
      if (seen.has(item.id)) continue;
      if (wantBatch && !item.batch.includes(wantBatch)) continue;
      if (wantCity && !item.city.includes(wantCity) && item.city !== '全国') continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export interface RadarWarmupReport {
  attempted: number;
  succeeded: number;
  skipped: number;
  circuitBroken: boolean;
  cachedChannels: string[];
  errors: Array<{ channelId: string; message: string }>;
}

let warmupInFlight: Promise<RadarWarmupReport> | null = null;
let autoCacheHandle: { stop: () => void; triggerNow: () => Promise<RadarWarmupReport> } | null = null;

/**
 * 克制预热常驻计算机频道（默认 6 个核心方向各拉第 1 页）：
 * - 串行过全局重查询闸门（自动让路前台请求）；
 * - 遇 429 最多有界重试 2 次（尊重 Retry-After 且单次封顶 30s）；
 * - 连续 2 个频道触发 429 立即熔断终止本轮并冷静 15 分钟，绝不打爆上游。
 */
export async function warmupResidentRadarChannels(options?: {
  channelIds?: string[];
  force?: boolean;
  max429Retries?: number;
  retryDelayCapMs?: number;
  log?: (msg: string) => void;
}): Promise<RadarWarmupReport> {
  if (warmupInFlight) return warmupInFlight;

  const targetIds =
    options?.channelIds && options.channelIds.length > 0
      ? options.channelIds
      : RADAR_CHANNELS.filter((c) => c.mode === 'resident').map((c) => c.id);

  const run = (async (): Promise<RadarWarmupReport> => {
    const report: RadarWarmupReport = {
      attempted: 0,
      succeeded: 0,
      skipped: 0,
      circuitBroken: false,
      cachedChannels: [],
      errors: [],
    };
    if (Date.now() < bgCircuitOpenUntil) {
      report.circuitBroken = true;
      report.skipped = targetIds.length;
      return report;
    }

    let consecutive429 = 0;
    for (const channelId of targetIds) {
      // 前台有排队时温和退让，避免挤占用户交互
      let yields = 0;
      while (heavyQueueDepth > 0 && yields < 3) {
        yields += 1;
        await sleepMs(2000);
      }
      if (heavyQueueDepth > 0) {
        report.skipped += 1;
        continue;
      }

      report.attempted += 1;
      try {
        await fetchRadarPage(
          { channelId, page: 1 },
          {
            bypassCache: options?.force === true,
            max429Retries: options?.max429Retries ?? MAX_BG_429_RETRIES,
            retryDelayCapMs: options?.retryDelayCapMs ?? MAX_BG_RETRY_DELAY_MS,
            isBackground: true,
          },
        );
        consecutive429 = 0;
        report.succeeded += 1;
        report.cachedChannels.push(channelId);
      } catch (err) {
        const is429 = err instanceof ApiError && err.code === 'RATE_LIMITED';
        const message = err instanceof Error ? err.message : String(err);
        report.errors.push({ channelId, message });
        if (is429) {
          consecutive429 += 1;
          if (consecutive429 >= MAX_BG_CONSECUTIVE_429) {
            bgCircuitOpenUntil = Date.now() + BG_CIRCUIT_COOLDOWN_MS;
            report.circuitBroken = true;
            options?.log?.(
              `[radar-cache] 连续 ${consecutive429} 次触发 429，熔断本轮预热并冷静 15 分钟（已缓存 ${report.succeeded}/${targetIds.length}）`,
            );
            break;
          }
        }
      }
    }

    if (!report.circuitBroken) {
      options?.log?.(
        `[radar-cache] 常驻频道预热完成：成功 ${report.succeeded}/${targetIds.length}（${report.cachedChannels.join(', ') || '无'}）`,
      );
    }
    return report;
  })();

  warmupInFlight = run;
  try {
    return await run;
  } finally {
    warmupInFlight = null;
  }
}

/**
 * 启动每日一次的常规频道自动预热调度器（仅在常驻 Node 服务启动时调用）：
 * - 启动后延迟 3s 首次预热（不阻塞服务监听）；
 * - 之后每 24 小时克制重拉一次常驻频道第 1 页；
 * - 定时器均 unref()，不影响进程正常退出。
 */
export function startRadarAutoCache(options?: {
  initialDelayMs?: number;
  dailyIntervalMs?: number;
  channelIds?: string[];
  log?: (msg: string) => void;
}): { stop: () => void; triggerNow: () => Promise<RadarWarmupReport> } {
  if (autoCacheHandle) return autoCacheHandle;

  const initialDelayMs = options?.initialDelayMs ?? 3000;
  const dailyIntervalMs = options?.dailyIntervalMs ?? DAILY_REFRESH_INTERVAL_MS;
  let stopped = false;
  let dailyTimer: ReturnType<typeof setInterval> | null = null;

  const runPass = (force: boolean) =>
    warmupResidentRadarChannels({
      channelIds: options?.channelIds,
      force,
      log: options?.log,
    }).catch((err) => {
      options?.log?.(`[radar-cache] 预热异常：${err instanceof Error ? err.message : String(err)}`);
      return {
        attempted: 0,
        succeeded: 0,
        skipped: 0,
        circuitBroken: false,
        cachedChannels: [],
        errors: [{ channelId: '*', message: String(err) }],
      };
    });

  const bootTimer = setTimeout(() => {
    if (stopped) return;
    void runPass(false);
    dailyTimer = setInterval(() => {
      if (stopped) return;
      void runPass(true);
    }, dailyIntervalMs);
    (dailyTimer as { unref?: () => void }).unref?.();
  }, initialDelayMs);
  (bootTimer as { unref?: () => void }).unref?.();

  autoCacheHandle = {
    stop() {
      stopped = true;
      clearTimeout(bootTimer);
      if (dailyTimer) clearInterval(dailyTimer);
      autoCacheHandle = null;
    },
    triggerNow: () => runPass(true),
  };
  return autoCacheHandle;
}

/** 仅测试用：清空进程内缓存与熔断状态 */
export function __resetRadarCache(): void {
  pageCache.clear();
  detailCache.clear();
  pageInflight.clear();
  detailInflight.clear();
  lastHeavyAt = 0;
  heavyQueueDepth = 0;
  heavyCooldownUntil = 0;
  bgCircuitOpenUntil = 0;
  warmupInFlight = null;
  if (autoCacheHandle) {
    autoCacheHandle.stop();
  }
}
