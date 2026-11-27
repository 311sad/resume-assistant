import { RadarChannel, RadarChannelMode, RadarJob } from '../types';

/** 频道 ID/顺序必须与服务端 functions/_shared/radar_upstream.ts 保持一致 */
export const RADAR_CHANNELS: RadarChannel[] = [
  { id: 'ai', label: 'AI · 大模型', mode: 'resident' },
  { id: 'algo', label: '算法', mode: 'resident' },
  { id: 'backend', label: '后端开发', mode: 'resident' },
  { id: 'frontend', label: '前端 · 客户端', mode: 'resident' },
  { id: 'data', label: '数据开发', mode: 'resident' },
  { id: 'qa_ops', label: '测开 · 运维', mode: 'resident' },
  { id: 'finance', label: '金融 · 银行', mode: 'ondemand' },
  { id: 'soe', label: '央国企', mode: 'ondemand' },
  { id: 'chip', label: '半导体 · 硬件', mode: 'ondemand' },
  { id: 'manufacture', label: '制造', mode: 'ondemand' },
  { id: 'product', label: '产品 · 运营', mode: 'ondemand' },
  { id: 'foreign', label: '外企', mode: 'ondemand' },
];

export const RADAR_BATCHES = ['实习', '秋招', '春招', '提前批'];
export const RADAR_CITIES = ['北京', '上海', '深圳', '杭州', '广州', '成都', '南京', '武汉', '西安', '苏州'];

const TECH_DICT = [
  'RAG', 'Agent', 'LLM', '大模型', 'LangGraph', 'LangChain', 'MCP', 'Prompt', 'Embedding',
  'PyTorch', 'TensorFlow', 'Transformers', 'vLLM', 'NLP', 'CV', '多模态', '强化学习',
  'Python', 'Go', 'Golang', 'Java', 'C++', 'Rust', 'TypeScript', 'JavaScript', 'Node.js',
  'React', 'Vue', 'Next.js', 'Vite', 'Flutter', 'iOS', 'Android', '鸿蒙', '小程序',
  'PostgreSQL', 'MySQL', 'Redis', 'Kafka', 'Elasticsearch', 'Milvus', 'Spark', 'Flink',
  'Docker', 'Kubernetes', 'K8s', 'Linux', 'RPC', 'Spring', '微服务', 'FPGA', 'IC',
];

export function extractTechTags(text: string, limit = 8): string[] {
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

export interface RadarMatch {
  score: number;
  matched: string[];
  missing: string[];
  tags: string[];
}

/** 纯前端匹配度：当前简历技术词 × 岗位技术词，0 次 LLM 调用 */
export function computeRadarMatch(resumeText: string, job: RadarJob, extraTags: string[] = []): RadarMatch {
  const tags = Array.from(new Set([...extraTags, ...job.techTags]));
  const resumeTags = new Set(extractTechTags(resumeText, 40).map((t) => t.toLowerCase()));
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
    const titleBlob = `${job.title} ${job.industry}`;
    const hits = extractTechTags(titleBlob, 12).filter((t) => resumeTags.has(t.toLowerCase()));
    score = Math.min(88, 38 + hits.length * 14);
  }
  return { score: Math.max(20, Math.min(98, score)), matched, missing, tags };
}

export function fmtShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ms).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

/** 判断某岗位是否已收入目标 JD（用标题去重，服务端幂等主键同口径） */
export function isJobAdopted(job: RadarJob, jdTitles: string[]): boolean {
  const target = buildRadarJdTitle(job);
  return jdTitles.some((title) => title.trim() === target);
}

export function buildRadarJdTitle(job: RadarJob): string {
  const batch = job.batch && job.batch !== '校招' ? `（${job.batch}）` : '';
  return `${job.company} · ${job.title}${batch}`;
}

/** 把岗位摘要 + 完整 JD 组装成目标 JD 正文 */
export function buildRadarJdContent(job: RadarJob, jdContentMd: string): string {
  const head = [
    `# ${job.title}`,
    '',
    `- 公司：${job.company}${job.parentCompany && job.parentCompany !== job.company ? `（${job.parentCompany}）` : ''}`,
    `- 城市：${job.city}`,
    `- 批次：${job.batch}`,
    job.education ? `- 学历：${job.education}` : '',
    job.salary ? `- 薪资：${job.salary}` : '',
    job.deadline ? `- 截止：${job.deadline}` : '',
    `- 来源：校招宝 ${job.sourceUrl}`,
    '',
    '## 岗位描述',
    '',
  ].filter(Boolean);
  return [...head, jdContentMd.trim()].join('\n');
}

export function channelModeLabel(mode: RadarChannelMode | 'search'): string {
  if (mode === 'resident') return '常驻频道';
  if (mode === 'ondemand') return '按需频道';
  return '自由搜索';
}
