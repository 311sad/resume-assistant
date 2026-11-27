import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowUpRight, BookmarkPlus, Mic, RefreshCw, Search, Target } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { RADAR_SEED_JOBS } from '../data/radarSeed';
import {
  RADAR_BATCHES,
  RADAR_CHANNELS,
  RADAR_CITIES,
  buildRadarJdContent,
  buildRadarJdTitle,
  channelModeLabel,
  computeRadarMatch,
  fmtShortTime,
  isJobAdopted,
} from '../domain/radar';
import { RadarDetail, RadarJob, RadarPage } from '../types';

interface JobRadarPanelProps {
  demoMode: boolean;
  backendLive: boolean;
  resumeText: string;
  jdTitles: string[];
  onAdoptJob: (input: { title: string; contentMd: string }, navigate: 'resume' | 'interview' | 'none') => void;
  notify: (message: string) => void;
}

interface Bucket {
  items: RadarJob[];
  total: number;
  hasMore: boolean;
  page: number;
  loading: boolean;
  error: string;
  fetchedAt: string;
  cached: boolean;
  /** 数据面标记：demo 快照桶不得挡住使用模式的真实拉取 */
  live: boolean;
}

const EMPTY_BUCKET: Bucket = {
  items: [],
  total: 0,
  hasMore: false,
  page: 0,
  loading: false,
  error: '',
  fetchedAt: '',
  cached: false,
  live: false,
};

type SortMode = 'latest' | 'match' | 'deadline';

type DetailEntry = RadarDetail | 'loading' | { error: string };

const RADAR_CACHE_KEY = 'offerspec_radar_cache_v1';
const LIST_FRESH_MS = 5 * 60 * 1000;
const DETAIL_FRESH_MS = 6 * 60 * 60 * 1000;
const PERSIST_BUCKET_LIMIT = 8;
const PERSIST_DETAIL_LIMIT = 24;

interface RadarMemCache {
  buckets: Record<string, Bucket>;
  details: Record<string, DetailEntry>;
}

let memCache: RadarMemCache | null = null;
let persistTimer = 0;

function isRadarDetail(value: unknown): value is RadarDetail {
  return Boolean(value) && typeof value === 'object' && typeof (value as RadarDetail).upstreamId === 'string';
}

function isFresh(fetchedAt: string | undefined, ttlMs: number): boolean {
  if (!fetchedAt) return false;
  const at = Date.parse(fetchedAt);
  if (!Number.isFinite(at)) return false;
  const age = Date.now() - at;
  return age >= 0 && age < ttlMs;
}

/** 进雷达先读上次会话快照：模块级内存 + sessionStorage，切页/重开标签页都不再空转 */
function loadRadarCache(): RadarMemCache {
  if (memCache) return memCache;
  const empty: RadarMemCache = { buckets: {}, details: {} };
  try {
    const raw = window.sessionStorage.getItem(RADAR_CACHE_KEY);
    if (!raw) {
      memCache = empty;
      return empty;
    }
    const parsed = JSON.parse(raw) as { buckets?: Record<string, unknown>; details?: Record<string, unknown> };
    for (const [itemKey, value] of Object.entries(parsed.buckets ?? {})) {
      const bucket = value as Partial<Bucket> | null;
      if (!bucket || !Array.isArray(bucket.items) || typeof bucket.fetchedAt !== 'string' || bucket.live !== true) continue;
      empty.buckets[itemKey] = {
        items: bucket.items as RadarJob[],
        total: Number(bucket.total) || bucket.items.length,
        hasMore: bucket.hasMore === true,
        page: Number(bucket.page) || 1,
        loading: false,
        error: '',
        fetchedAt: bucket.fetchedAt,
        cached: bucket.cached !== false,
        live: true,
      };
    }
    for (const [itemKey, value] of Object.entries(parsed.details ?? {})) {
      if (itemKey.startsWith('live|') && isRadarDetail(value)) empty.details[itemKey] = value;
    }
  } catch {
    // 快照损坏按空缓存处理
  }
  memCache = empty;
  return empty;
}

function scheduleRadarPersist(): void {
  if (persistTimer) return;
  persistTimer = window.setTimeout(() => {
    persistTimer = 0;
    const mem = memCache;
    if (!mem) return;
    try {
      const buckets = Object.entries(mem.buckets)
        .filter(([, bucket]) => bucket.live && bucket.items.length > 0)
        .sort((a, b) => String(b[1].fetchedAt).localeCompare(String(a[1].fetchedAt)))
        .slice(0, PERSIST_BUCKET_LIMIT)
        .map(([itemKey, bucket]) => [itemKey, { ...bucket, loading: false, error: '' }]);
      const details = Object.entries(mem.details)
        .filter(([itemKey, value]) => itemKey.startsWith('live|') && isRadarDetail(value))
        .sort((a, b) => String((b[1] as RadarDetail).fetchedAt).localeCompare(String((a[1] as RadarDetail).fetchedAt)))
        .slice(0, PERSIST_DETAIL_LIMIT);
      window.sessionStorage.setItem(
        RADAR_CACHE_KEY,
        JSON.stringify({ buckets: Object.fromEntries(buckets), details: Object.fromEntries(details) }),
      );
    } catch {
      // 超出配额时放弃持久化，内存缓存仍生效
    }
  }, 300);
}

function queryKeyOf(channelId: string, search: string, batch: string, city: string): string {
  const q = search.trim();
  if (q) return `search:${q}|b:${batch}|c:${city}`;
  const channel = RADAR_CHANNELS.find((c) => c.id === channelId) ?? RADAR_CHANNELS[0];
  return channel.mode === 'resident' ? `ch:${channel.id}` : `ch:${channel.id}|b:${batch}|c:${city}`;
}

function seedDetail(job: RadarJob): RadarDetail | null {
  const seed = RADAR_SEED_JOBS.find((item) => item.id === job.id);
  if (!seed) return null;
  const jd = (seed.jdContentMd ?? '').trim();
  return {
    upstreamId: seed.id,
    jdAvailable: Boolean(jd),
    jdContentMd: jd,
    jdNote: seed.jdNote ?? '',
    positionList: seed.positionList ?? [],
    techTags: seed.techTags,
    examInsight: seed.examInsight ?? null,
    fetchedAt: new Date().toISOString(),
    cached: true,
    attribution: '示例快照 · 非实时数据',
  };
}

export function JobRadarPanel({
  demoMode,
  backendLive,
  resumeText,
  jdTitles,
  onAdoptJob,
  notify,
}: JobRadarPanelProps) {
  const [channelId, setChannelId] = useState('ai');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [batch, setBatch] = useState('');
  const [city, setCity] = useState('');
  const [onlyFullJd, setOnlyFullJd] = useState(false);
  const [within7, setWithin7] = useState(false);
  const [sort, setSort] = useState<SortMode>('latest');
  const [selectedId, setSelectedId] = useState('');
  const [buckets, setBuckets] = useState<Record<string, Bucket>>(() => ({ ...loadRadarCache().buckets }));
  const [details, setDetails] = useState<Record<string, DetailEntry>>(() => ({ ...loadRadarCache().details }));
  const [coolingUntil, setCoolingUntil] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const inflightRef = useRef<Set<string>>(new Set());
  const bucketsRef = useRef<Record<string, Bucket>>({});
  bucketsRef.current = buckets;
  const detailsRef = useRef<Record<string, DetailEntry>>({});
  detailsRef.current = details;

  const modeKey = demoMode ? 'demo' : 'live';
  const key = `${modeKey}|${queryKeyOf(channelId, appliedSearch, batch, city)}`;
  const channel = RADAR_CHANNELS.find((c) => c.id === channelId) ?? RADAR_CHANNELS[0];
  const mode: 'resident' | 'ondemand' | 'search' = appliedSearch.trim()
    ? 'search'
    : channel.mode;
  const bucket = buckets[key] ?? EMPTY_BUCKET;
  const cooling = coolingUntil > Date.now();

  // 搜索防抖：输入停顿 600ms 才穿透到查询键（输入过程中先走本地过滤）
  useEffect(() => {
    if (searchInput.trim() === appliedSearch) return;
    const timer = window.setTimeout(() => setAppliedSearch(searchInput.trim()), 600);
    return () => window.clearTimeout(timer);
  }, [searchInput, appliedSearch]);

  const runRequest = useCallback(
    async (
      targetKey: string,
      page: number,
      options: {
        force?: boolean;
        /** 后台静默校验：不动 loading，不清旧数据，失败也不弹提示 */
        silent?: boolean;
        params: Parameters<typeof api.radar.list>[0];
        label: string;
      },
    ) => {
      if (!backendLive) {
        setBuckets((prev) => ({
          ...prev,
          [targetKey]: { ...(prev[targetKey] ?? EMPTY_BUCKET), error: '后端未连接：求职雷达需要服务端共享缓存', loading: false, live: true },
        }));
        return;
      }
      const inflightKey = `${targetKey}:p${page}`;
      if (inflightRef.current.has(inflightKey)) return;
      inflightRef.current.add(inflightKey);
      const quiet = options.silent === true && (bucketsRef.current[targetKey]?.items.length ?? 0) > 0;
      if (!quiet) {
        setBuckets((prev) => ({ ...prev, [targetKey]: { ...(prev[targetKey] ?? EMPTY_BUCKET), loading: true, error: '', live: true } }));
      }
      try {
        const res: RadarPage = options.force
          ? await api.radar.refresh({ ...options.params, page })
          : await api.radar.list({ ...options.params, page });
        setBuckets((prev) => {
          const current = prev[targetKey] ?? EMPTY_BUCKET;
          const merged = page === 1 ? res.items : [...current.items, ...res.items.filter((j) => !current.items.some((i) => i.id === j.id))];
          return {
            ...prev,
            [targetKey]: {
              items: merged,
              total: res.upstreamTotal,
              hasMore: res.hasMore,
              page: Math.max(current.page, page),
              loading: false,
              error: '',
              fetchedAt: res.fetchedAt,
              cached: res.cached,
              live: true,
            },
          };
        });
        setCoolingUntil(0);
      } catch (err) {
        const apiErr = err instanceof ApiError ? err : null;
        const retryAfter = Number((apiErr?.detail as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds ?? 0);
        if (apiErr?.code === 'RATE_LIMITED' && retryAfter > 0) {
          setCoolingUntil(Date.now() + retryAfter * 1000);
        }
        if (quiet) return;
        const message =
          apiErr?.code === 'RATE_LIMITED'
            ? `校招宝全站频控，${retryAfter || 7}s 后自动恢复`
            : apiErr?.message || '岗位拉取失败';
        setBuckets((prev) => ({ ...prev, [targetKey]: { ...(prev[targetKey] ?? EMPTY_BUCKET), loading: false, error: message, live: true } }));
        notify(`${options.label}：${message}`);
      } finally {
        inflightRef.current.delete(inflightKey);
      }
    },
    [backendLive, notify],
  );

  // 示例模式：本地快照，不发任何上游请求
  const loadDemo = useCallback((targetKey: string) => {
    const q = appliedSearch.trim().toLowerCase();
    const items = RADAR_SEED_JOBS.filter((job) => {
      if (!q && job.channelId !== channelId) return false;
      if (q) {
        const blob = `${job.company} ${job.title} ${job.industry} ${job.techTags.join(' ')}`.toLowerCase();
        if (!blob.includes(q)) return false;
      }
      return true;
    }).map(({ channelId: _channelId, jdContentMd: _jd, jdNote: _note, positionList: _pl, examInsight: _exam, ...job }) => job);
    setBuckets((prev) => ({
      ...prev,
      [targetKey]: {
        items,
        total: items.length,
        hasMore: false,
        page: 1,
        loading: false,
        error: '',
        fetchedAt: new Date().toISOString(),
        cached: true,
        live: false,
      },
    }));
    setSelectedId((prev) => (items.some((j) => j.id === prev) ? prev : items[0]?.id ?? ''));
  }, [appliedSearch, channelId]);

  // 数据面切换：各自模式从内存快照恢复，已取到的数据不为空转让路
  useEffect(() => {
    const mem = loadRadarCache();
    setBuckets({ ...mem.buckets });
    setDetails({ ...mem.details });
    setSelectedId('');
    setCoolingUntil(0);
  }, [demoMode]);

  // 快照回写：内存先行，sessionStorage 防抖落盘
  useEffect(() => {
    loadRadarCache().buckets = buckets;
    scheduleRadarPersist();
  }, [buckets]);

  useEffect(() => {
    loadRadarCache().details = details;
    scheduleRadarPersist();
  }, [details]);

  useEffect(() => {
    if (demoMode) {
      loadDemo(key);
      return;
    }
    // 状态可能还在水合中，内存快照也视为有效来源
    const existing = bucketsRef.current[key] ?? loadRadarCache().buckets[key];
    if (existing && existing.loading) return;
    if (existing && existing.live && existing.items.length > 0) {
      // 有快照直接渲染；仅当过期才后台静默校准，不出现骨架屏
      if (isFresh(existing.fetchedAt, LIST_FRESH_MS)) return;
      void runRequest(key, 1, {
        silent: true,
        params: { channel: channelId, q: appliedSearch, batch, city },
        label: appliedSearch ? `搜索「${appliedSearch}」` : channel.label,
      });
      return;
    }
    void runRequest(key, 1, {
      params: { channel: channelId, q: appliedSearch, batch, city },
      label: appliedSearch ? `搜索「${appliedSearch}」` : channel.label,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, demoMode]);

  // 每次切换查询键都回到列表顶部
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
    setSelectedId('');
  }, [key]);

  // 滚动触底按需翻页
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = listRef.current;
    if (!sentinel || !root || demoMode) return;
    if (!bucket.hasMore || bucket.loading || cooling) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        observer.disconnect();
        void runRequest(key, bucket.page + 1, {
          params: { channel: channelId, q: appliedSearch, batch, city },
          label: `${channel.label} 第 ${bucket.page + 1} 页`,
        });
      },
      { root, rootMargin: '120px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [bucket.hasMore, bucket.loading, bucket.page, cooling, demoMode, key, channelId, appliedSearch, batch, city, channel.label, runRequest]);

  const rows = useMemo(() => {
    const text = searchInput.trim().toLowerCase();
    const list = bucket.items
      .filter((job) => {
        if (batch && !job.batch.includes(batch)) return false;
        if (city && !job.city.includes(city)) return false;
        if (onlyFullJd && !job.jdAvailable) return false;
        if (within7 && !(typeof job.daysLeft === 'number' && job.daysLeft <= 7)) return false;
        if (text) {
          const blob = `${job.company} ${job.title} ${job.industry} ${job.techTags.join(' ')}`.toLowerCase();
          if (!blob.includes(text)) return false;
        }
        return true;
      })
      .map((job) => ({ job, match: computeRadarMatch(resumeText, job) }));
    if (sort === 'match') list.sort((a, b) => b.match.score - a.match.score);
    else if (sort === 'deadline') list.sort((a, b) => (a.job.daysLeft ?? 999) - (b.job.daysLeft ?? 999));
    else list.sort((a, b) => String(b.job.publishDate).localeCompare(String(a.job.publishDate)));
    return list;
  }, [bucket.items, batch, city, onlyFullJd, within7, searchInput, sort, resumeText]);

  const selectedJob = rows.find((r) => r.job.id === selectedId)?.job ?? rows[0]?.job ?? null;

  useEffect(() => {
    if (rows.length === 0) return;
    if (!rows.some((row) => row.job.id === selectedId)) setSelectedId(rows[0].job.id);
  }, [rows, selectedId]);

  // 频控冷却倒计时：保持状态条秒级可见
  useEffect(() => {
    if (coolingUntil <= Date.now()) return;
    const timer = window.setInterval(() => {
      setCoolingUntil((prev) => (prev <= Date.now() ? 0 : prev));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [coolingUntil]);

  const loadDetail = useCallback(
    (job: RadarJob) => {
      const detailKey = `${demoMode ? 'demo' : 'live'}|${job.id}`;
      const cached = detailsRef.current[detailKey];
      if (cached === 'loading') return;
      if (cached && isRadarDetail(cached)) {
        if (isFresh(cached.fetchedAt, DETAIL_FRESH_MS)) return;
        // 过期详情先继续展示，后台静默更新
      }
      if (demoMode) {
        const detail = seedDetail(job);
        setDetails((prev) => ({
          ...prev,
          [detailKey]: detail ?? { error: '示例快照未收录该岗位的完整 JD' },
        }));
        return;
      }
      if (!backendLive) return;
      if (!cached || !isRadarDetail(cached)) {
        setDetails((prev) => ({ ...prev, [detailKey]: 'loading' }));
      }
      void api.radar
        .detail(job.id, job.company)
        .then((detail) => setDetails((prev) => ({ ...prev, [detailKey]: detail })))
        .catch((err) => {
          if (cached && isRadarDetail(cached)) return;
          const message = err instanceof ApiError ? err.message : 'JD 拉取失败';
          setDetails((prev) => ({ ...prev, [detailKey]: { error: message } }));
        });
    },
    [demoMode, backendLive],
  );

  useEffect(() => {
    if (selectedJob) loadDetail(selectedJob);
    // 详情缓存放在 ref 里，effect 只在选中岗位切换时触发，避免请求失败后反复重试
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedJob?.id, loadDetail]);

  const currentDetail = selectedJob ? details[`${modeKey}|${selectedJob.id}`] : undefined;
  const detail = currentDetail && currentDetail !== 'loading' && !('error' in currentDetail) ? currentDetail : null;
  const detailError = currentDetail && typeof currentDetail === 'object' && 'error' in currentDetail ? currentDetail.error : '';
  const match = selectedJob ? computeRadarMatch(resumeText, selectedJob, detail?.techTags ?? []) : null;

  const handleRefresh = () => {
    if (demoMode) {
      notify('示例快照模式不请求上游；切到使用模式即可实时拉取');
      return;
    }
    setRefreshing(true);
    void runRequest(key, 1, {
      params: { channel: channelId, q: appliedSearch, batch, city },
      label: channel.label,
      force: true,
    }).finally(() => setRefreshing(false));
  };

  const handleAdopt = (navigate: 'resume' | 'interview' | 'none') => {
    if (!selectedJob || !detail || !detail.jdAvailable) return;
    if (demoMode) {
      notify('示例模式下为只读预览；切到使用模式后可设为靶向 JD');
      return;
    }
    onAdoptJob(
      { title: buildRadarJdTitle(selectedJob), contentMd: buildRadarJdContent(selectedJob, detail.jdContentMd) },
      navigate,
    );
  };

  const adopted = selectedJob ? isJobAdopted(selectedJob, jdTitles) : false;
  const batchOptions = useMemo(() => {
    const found = new Set(bucket.items.map((job) => job.batch).filter(Boolean));
    const extras = [...found].filter((batchName) => !RADAR_BATCHES.includes(batchName));
    return [...RADAR_BATCHES, ...extras];
  }, [bucket.items]);

  return (
    <div className="radar-shell">
      <div className="radar-filter">
        <div className="radar-filter-row">
          <div className="radar-channels" role="tablist" aria-label="求职雷达频道">
            {RADAR_CHANNELS.map((item) => {
              const active = !appliedSearch.trim() && item.id === channelId;
              const itemKey = item.mode === 'resident' ? `ch:${item.id}` : `ch:${item.id}|b:${batch}|c:${city}`;
              const scopedKey = `${modeKey}|${itemKey}`;
              const loaded = (buckets[scopedKey]?.items.length ?? 0) > 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`radar-channel-pill ${item.mode === 'ondemand' ? 'is-ondemand' : ''} ${loaded ? 'is-loaded' : ''} ${active ? 'is-active' : ''}`}
                  onClick={() => {
                    setSearchInput('');
                    setAppliedSearch('');
                    setChannelId(item.id);
                  }}
                >
                  <span className={`radar-dot ${buckets[scopedKey]?.loading ? 'is-loading' : loaded ? 'is-ready' : ''}`} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
          <div className="radar-status">
            <span className={`radar-queue-pill ${bucket.loading || cooling ? 'is-busy' : ''}`}>
              {demoMode
                ? '示例快照 · 不请求上游'
                : bucket.loading || refreshing
                  ? '串行排队拉取中…'
                  : cooling
                    ? `频控冷却 ${Math.max(1, Math.ceil((coolingUntil - Date.now()) / 1000))}s`
                    : bucket.fetchedAt
                      ? `共享缓存 · ${fmtShortTime(bucket.fetchedAt)}`
                      : '待拉取'}
            </span>
            <button type="button" className="btn" onClick={handleRefresh} disabled={bucket.loading || refreshing || cooling}>
              <RefreshCw size={13} aria-hidden="true" className={refreshing ? 'radar-spin' : undefined} />
              <span>刷新当前频道</span>
            </button>
          </div>
        </div>

        <div className="radar-filter-row">
          <div className="radar-controls">
            <label className="radar-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                value={searchInput}
                placeholder="本地秒筛；停顿 600ms 或回车搜索全库"
                onChange={(event) => setSearchInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') setAppliedSearch(searchInput.trim());
                }}
                aria-label="搜索岗位"
              />
            </label>
            <select className="select-compact" value={batch} onChange={(e) => setBatch(e.target.value)} aria-label="招聘批次">
              <option value="">全部批次</option>
              {batchOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
            <select className="select-compact" value={city} onChange={(e) => setCity(e.target.value)} aria-label="城市筛选">
              <option value="">全部城市</option>
              {RADAR_CITIES.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={`radar-toggle ${onlyFullJd ? 'is-active' : ''}`}
              onClick={() => setOnlyFullJd((prev) => !prev)}
            >
              仅看含完整 JD
            </button>
            <button
              type="button"
              className={`radar-toggle ${within7 ? 'is-active' : ''}`}
              onClick={() => setWithin7((prev) => !prev)}
            >
              7 天内截止
            </button>
          </div>
          <select className="select-compact" value={sort} onChange={(e) => setSort(e.target.value as SortMode)} aria-label="排序方式">
            <option value="latest">最新发布</option>
            <option value="match">当前简历匹配度</option>
            <option value="deadline">即将截止</option>
          </select>
        </div>
      </div>

      <div className="radar-workspace">
        <section className="radar-feed" aria-label="岗位列表">
          <div className="radar-feed-head">
            <span>
              {demoMode ? '示例快照' : channelModeLabel(mode)}
              {demoMode
                ? ` · ${rows.length} 条演示岗位`
                : bucket.total
                  ? ` · 上游共 ${bucket.total.toLocaleString()} 条 · 已拉 ${bucket.items.length} · 当前 ${rows.length}`
                  : ' · 正在连接校招宝共享缓存…'}
            </span>
            <span className="meta-mono">目标 JD 库 {jdTitles.length}</span>
          </div>
          <div className="radar-feed-list" ref={listRef}>
            {bucket.loading && bucket.items.length === 0 ? (
              Array.from({ length: 5 }, (_, index) => (
                <div className="radar-skeleton" key={index}>
                  <span className="radar-sk-line" style={{ width: '42%' }} />
                  <span className="radar-sk-line" style={{ width: '80%' }} />
                  <span className="radar-sk-line" style={{ width: '58%' }} />
                </div>
              ))
            ) : bucket.error && bucket.items.length === 0 ? (
              <div className="radar-empty">
                <strong>暂未取到岗位</strong>
                <span>{bucket.error}</span>
                {!demoMode ? (
                  <button type="button" className="btn" onClick={handleRefresh}>
                    重新拉取
                  </button>
                ) : null}
              </div>
            ) : rows.length === 0 ? (
              <div className="radar-empty">
                <strong>当前筛选条件下暂无命中</strong>
                <span>{demoMode ? '示例快照仅覆盖部分频道，换一个频道或清空筛选看看' : `已拉取 ${bucket.items.length} 条，可继续翻页或调整筛选`}</span>
                {bucket.hasMore ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={bucket.loading || cooling}
                    onClick={() =>
                      void runRequest(key, bucket.page + 1, {
                        params: { channel: channelId, q: appliedSearch, batch, city },
                        label: `${channel.label} 第 ${bucket.page + 1} 页`,
                      })
                    }
                  >
                    继续拉取下一页（50 条）
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                {rows.map(({ job, match: rowMatch }) => {
                  const badgeClass = rowMatch.score >= 75 ? 'is-high' : rowMatch.score >= 55 ? 'is-mid' : '';
                  const matchedSet = new Set(rowMatch.matched);
                  return (
                    <article
                      key={job.id}
                      className={`radar-job-card ${job.id === selectedJob?.id ? 'is-selected' : ''}`}
                      onClick={() => setSelectedId(job.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') setSelectedId(job.id);
                      }}
                      role="button"
                      tabIndex={0}
                    >
                      <div className="radar-job-top">
                        <div className="radar-job-company">
                          <span className="radar-company-name">{job.company}</span>
                          {job.jdAvailable ? <span className="radar-chip chip-success">完整 JD</span> : null}
                          {typeof job.daysLeft === 'number' && job.daysLeft <= 7 ? (
                            <span className="radar-chip chip-warn">剩 {job.daysLeft} 天</span>
                          ) : null}
                        </div>
                        <span className={`radar-match ${badgeClass}`}>{rowMatch.score}%</span>
                      </div>
                      <div className="radar-job-title">{job.title}</div>
                      <div className="radar-job-meta">
                        <span>{job.city}</span>
                        <span>·</span>
                        <span>{job.batch}</span>
                        {job.salary ? (
                          <>
                            <span>·</span>
                            <span>{job.salary}</span>
                          </>
                        ) : null}
                        {job.publishDate ? (
                          <>
                            <span>·</span>
                            <span className="meta-mono">{job.publishDate}</span>
                          </>
                        ) : null}
                      </div>
                      {rowMatch.tags.length ? (
                        <div className="radar-tags">
                          {rowMatch.tags.slice(0, 5).map((tag) => (
                            <span key={tag} className={`radar-chip ${matchedSet.has(tag) ? 'chip-success' : ''}`}>
                              {tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
                <div className="radar-sentinel" ref={sentinelRef}>
                  {bucket.loading ? (
                    <span>正在按序排队拉取下一页（防限流保护）…</span>
                  ) : bucket.hasMore ? (
                    cooling ? (
                      <span>上游频控冷却中，稍后自动继续</span>
                    ) : (
                      <span>继续下滑按需加载下一页</span>
                    )
                  ) : (
                    <span>已加载当前可见的全部岗位</span>
                  )}
                </div>
              </>
            )}
          </div>
        </section>

        <section className="radar-detail" aria-label="岗位详情">
          {!selectedJob ? (
            <div className="radar-empty radar-empty-detail">
              <span>点击左侧岗位实时拉取完整 JD 与企业笔试考情</span>
            </div>
          ) : (
            <>
              <div className="radar-detail-scroll">
                <header className="radar-detail-head">
                  <div className="radar-detail-title-row">
                    <h2>{selectedJob.title}</h2>
                    {match ? (
                      <span className={`radar-match is-large ${match.score >= 75 ? 'is-high' : match.score >= 55 ? 'is-mid' : ''}`}>
                        匹配度 {match.score}%
                      </span>
                    ) : null}
                  </div>
                  <div className="radar-detail-company">
                    <strong>{selectedJob.company}</strong>
                    {selectedJob.parentCompany && selectedJob.parentCompany !== selectedJob.company ? (
                      <span className="radar-chip">{selectedJob.parentCompany}</span>
                    ) : null}
                    {selectedJob.companyType ? <span className="radar-chip">{selectedJob.companyType}</span> : null}
                    <span className="radar-chip">{selectedJob.batch}</span>
                    <span className="radar-chip">{selectedJob.city}</span>
                    {selectedJob.education ? <span className="radar-chip">{selectedJob.education}</span> : null}
                    {selectedJob.exam && selectedJob.exam !== '未明确' ? (
                      <span className={`radar-chip ${selectedJob.exam === '无笔试' ? 'chip-success' : 'chip-warn'}`}>
                        {selectedJob.exam}
                      </span>
                    ) : null}
                    {selectedJob.deadline ? <span className="meta-mono radar-deadline">截止 {selectedJob.deadline}</span> : null}
                  </div>
                </header>

                <div className="radar-intel-grid">
                  <div className="radar-intel-card">
                    <div className="radar-intel-head">
                      <span>简历匹配诊断</span>
                      <span className="meta-mono">当前激活简历</span>
                    </div>
                    <div className="radar-intel-row">
                      <span className="radar-intel-label">已命中</span>
                      <div className="radar-tags">
                        {match && match.matched.length ? (
                          match.matched.map((tag) => (
                            <span key={tag} className="radar-chip chip-success">
                              {tag}
                            </span>
                          ))
                        ) : (
                          <span className="meta-mono">加载完整 JD 后细化匹配</span>
                        )}
                      </div>
                    </div>
                    <div className="radar-intel-row">
                      <span className="radar-intel-label">待补齐</span>
                      <div className="radar-tags">
                        {match && match.missing.length ? (
                          match.missing.map((tag) => (
                            <span key={tag} className="radar-chip chip-warn">
                              {tag}
                            </span>
                          ))
                        ) : (
                          <span className="meta-mono">无明显缺失词</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="radar-intel-card">
                    <div className="radar-intel-head">
                      <span>企业笔试考情</span>
                      <span className="meta-mono">
                        {detail?.examInsight ? `收录 ${detail.examInsight.total} 套` : selectedJob.exam}
                      </span>
                    </div>
                    {detail?.examInsight && detail.examInsight.categories.length ? (
                      <div className="radar-tags">
                        {detail.examInsight.categories.map((category) => (
                          <span key={category} className="radar-chip chip-accent">
                            {category}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="meta-mono">
                        {currentDetail === 'loading' ? '正在查询考情…' : '暂无该企业公开笔试套卷统计'}
                      </div>
                    )}
                    {detail?.examInsight?.papers.length ? (
                      <div className="radar-paper-list">
                        {detail.examInsight.papers.map((paper) => (
                          <span key={paper}>{paper}</span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>

                {currentDetail === 'loading' ? (
                  <div className="radar-skeleton radar-skeleton-detail">
                    <span className="radar-sk-line" style={{ width: '35%' }} />
                    <span className="radar-sk-line" style={{ width: '92%' }} />
                    <span className="radar-sk-line" style={{ width: '86%' }} />
                    <span className="radar-sk-line" style={{ width: '70%' }} />
                  </div>
                ) : detail && detail.jdAvailable ? (
                  <div className="radar-jd md-prose">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{detail.jdContentMd}</ReactMarkdown>
                  </div>
                ) : (
                  <div className="radar-jd radar-jd-note">
                    <p>{detailError || detail?.jdNote || '该岗位暂未收录详细 JD 正文，请前往原帖查看并投递。'}</p>
                    {detail?.positionList.length ? (
                      <div className="radar-tags">
                        {detail.positionList.slice(0, 12).map((position) => (
                          <span key={position} className="radar-chip">
                            {position}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>

              <footer className="radar-detail-footer">
                <div className="radar-attribution">
                  数据来源：<a href="https://xiaozhaobao.com.cn?ref=api&utm_source=api&utm_medium=ai_agent" target="_blank" rel="noreferrer">校招宝</a>
                  {demoMode ? <span className="radar-demo-badge">示例快照 · 非实时</span> : null}
                </div>
                <div className="radar-footer-actions">
                  {detail?.jdAvailable ? (
                    <>
                      <button type="button" className="btn btn-primary" onClick={() => handleAdopt('resume')}>
                        <Target size={13} aria-hidden="true" />
                        <span>设为靶向 JD 并诊断简历</span>
                      </button>
                      <button type="button" className="btn" onClick={() => handleAdopt('interview')}>
                        <Mic size={13} aria-hidden="true" />
                        <span>用此岗开启模拟面试</span>
                      </button>
                      <button type="button" className="btn" disabled={adopted} title={adopted ? '已在目标 JD 库' : undefined} onClick={() => handleAdopt('none')}>
                        <BookmarkPlus size={13} aria-hidden="true" />
                        <span>{adopted ? '已在目标 JD 库' : '收入目标 JD'}</span>
                      </button>
                    </>
                  ) : null}
                  <a
                    className={`btn ${detail?.jdAvailable ? '' : 'btn-primary'}`}
                    href={selectedJob.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <ArrowUpRight size={13} aria-hidden="true" />
                    <span>前往校招宝查看 / 投递</span>
                  </a>
                </div>
              </footer>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
