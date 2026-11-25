import { InterviewExperiencePost, InterviewSkill } from '../types';

const KNOWN_TOPICS = [
  'RAG',
  'Hybrid RAG',
  'RRF',
  'Rerank',
  'Agent',
  'LangGraph',
  'Function Calling',
  'Tool Use',
  'MCP',
  'Prompt',
  'KV Cache',
  'LoRA',
  'SFT',
  'RLHF',
  'DPO',
  'Transformer',
  'Attention',
  '上下文压缩',
  '幻觉控制',
  '离线评测',
  'React',
  'Vue',
  'TypeScript',
  'Event Loop',
  '闭包',
  '原型链',
  '浏览器渲染',
  '微前端',
  '性能优化',
  'MySQL',
  'Redis',
  'Kafka',
  '消息队列',
  '分布式锁',
  '分布式事务',
  '高并发',
  '微服务',
  'gRPC',
  'Go',
  'Java',
  'Python',
  'JVM',
  '操作系统',
  'TCP/IP',
  'HTTP',
  '系统设计',
  '手撕算法',
];

const PROJECT_HINTS = /项目|实习|架构|难点|设计|优化|线上|排查|落地|指标|压测|方案|选型|踩坑|负责/g;
const BAGU_HINTS = /原理|底层|区别|手写|八股|算法|为什么|机制|实现|源码|时间复杂度|数据结构|锁|事务|缓存/g;

/** 从导入的面经原文中抽取原题列表（保留完整问句/题干，去重） */
export function extractOriginalQuestions(rawMd: string): string[] {
  const lines = rawMd.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string) => {
    const cleaned = raw
      .replace(/^[-*•]\s*/, '')
      .replace(/^(?:Q\d+|第\s*\d+\s*题|[（(]?\d+[）)]?|[一二三四五六七八九十]+)\s*[.、:：)\]]\s*/i, '')
      .replace(/^(?:面试官问|追问|问题|问)\s*[：:]\s*/, '')
      .replace(/\*\*/g, '')
      .trim();
    if (cleaned.length < 6 || cleaned.length > 260) return;
    if (/^(?:时间|岗位|公司|轮次|一面|二面|三面|HR面|背景|总结|感受)\s*[：:]?/.test(cleaned) && !/[？?]/.test(cleaned)) {
      return;
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('```') || line.startsWith('![')) continue;
    const isExplicitItem =
      /^(?:[-*•]\s+|Q\d+[.、:：]|(?:\d+|[一二三四五六七八九十]+)[.、:：)\]]|###?\s+)/i.test(line);
    const hasQuestionMark = /[？?]/.test(line);
    if (isExplicitItem || hasQuestionMark) {
      push(line.replace(/^#+\s*/, ''));
    }
  }

  // 兜底：若整段是没有编号/问号的自由叙述，按句拆出有意义的考点句
  if (out.length === 0) {
    for (const piece of rawMd.split(/[。\n]+/)) {
      const s = piece.trim();
      if (s.length >= 8) push(s);
      if (out.length >= 8) break;
    }
  }

  return out;
}

export interface OriginalQuestionRef {
  question: string;
  postId: string;
  postTitle: string;
}

/** 单篇面经的去重原题：优先用已维护的 questions，缺失时从正文提取 */
export function collectPostQuestions(post: InterviewExperiencePost): OriginalQuestionRef[] {
  const seen = new Set<string>();
  const list: OriginalQuestionRef[] = [];
  const questions = post.questions.length > 0 ? post.questions : extractOriginalQuestions(post.contentMd);
  for (const raw of questions) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ question: cleaned, postId: post.id, postTitle: post.title });
  }
  return list;
}

/** 收集某个面经集（或指定几篇面经）下的全部去重原题 */
export function collectOriginalQuestions(
  collection: InterviewSkill,
  postIds?: string[],
): OriginalQuestionRef[] {
  const allow = postIds && postIds.length > 0 ? new Set(postIds) : null;
  const seen = new Set<string>();
  const list: OriginalQuestionRef[] = [];

  for (const post of collection.posts ?? []) {
    if (allow && !allow.has(post.id)) continue;
    for (const ref of collectPostQuestions(post)) {
      const key = ref.question.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(ref);
    }
  }
  return list;
}

/** 根据面经集下的全部导入面经，确定性提炼可复用的面试 Skill（支持后续手动编辑微调） */
export function distillSkillFromPosts(collection: InterviewSkill): InterviewSkill {
  const posts = collection.posts ?? [];
  const combinedText = posts.map((p) => `${p.title}\n${p.contentMd}\n${p.questions.join('\n')}`).join('\n');
  const allQuestions = collectOriginalQuestions(collection);

  const projectHits = (combinedText.match(PROJECT_HINTS) ?? []).length;
  const baguHits = (combinedText.match(BAGU_HINTS) ?? []).length;
  const totalHits = projectHits + baguHits;
  const rawProjectPct = totalHits > 0 ? Math.round((projectHits / totalHits) * 100) : 55;
  const projectWeight = Math.min(80, Math.max(20, Math.round(rawProjectPct / 5) * 5));
  const baguWeight = 100 - projectWeight;

  // 提取高频考点
  const topicScores: Array<{ topic: string; count: number }> = [];
  const lower = combinedText.toLowerCase();
  for (const topic of KNOWN_TOPICS) {
    const escaped = topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').toLowerCase();
    const matches = lower.match(new RegExp(escaped, 'g'));
    if (matches?.length) topicScores.push({ topic, count: matches.length });
  }
  topicScores.sort((a, b) => b.count - a.count);
  const hotTopics = topicScores.slice(0, 8).map((t) => t.topic);
  if (hotTopics.length === 0) {
    hotTopics.push(...allQuestions.slice(0, 4).map((q) => q.question.slice(0, 18)));
  }

  const styleTone =
    projectWeight >= 60
      ? `偏重项目深挖（约 ${projectWeight}%），围绕 ${hotTopics.slice(0, 3).join(' / ') || collection.jobRole} 连续追问架构取舍、量化效果与线上故障边界`
      : baguWeight >= 60
        ? `偏重底层原理与八股系统考察（约 ${baguWeight}%），聚焦 ${hotTopics.slice(0, 3).join(' / ') || collection.jobRole}，要求从定义讲到工程折中`
        : `项目实战与基础原理均衡考察（${projectWeight}% / ${baguWeight}%），结合 ${hotTopics.slice(0, 3).join(' / ') || collection.jobRole} 检验落地深度`;

  const followupRules: string[] = [];
  if (hotTopics.length > 0) {
    followupRules.push(`候选人简历涉及 ${hotTopics.slice(0, 2).join('、')} 时，必追问为什么选当前方案及替代方案的劣势`);
  }
  if (projectWeight >= 45) {
    followupRules.push('项目指标或优化成果必须追问评测口径、样本规模与极端边界下的失败回滚方案');
  }
  if (allQuestions.length > 0) {
    followupRules.push(`结合面经高频原题风格（共收录 ${allQuestions.length} 题），回答偏泛时追加底层实现或代码级追问`);
  }
  if (followupRules.length === 0) {
    followupRules.push('先问核心原理与架构选型，再针对薄弱点追问边界条件与异常处理');
  }

  const questionExamples = allQuestions
    .filter((q) => q.question.length >= 12)
    .slice(0, 4)
    .map((q) => q.question);

  const rawExcerpt = posts
    .map((p) => `【${p.title}】${p.contentMd.trim() || p.questions.join('；')}`)
    .join('\n\n')
    .slice(0, 1200);

  return {
    ...collection,
    skillGenerated: true,
    skillUpdatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    projectWeight,
    baguWeight,
    styleTone,
    followupRules,
    hotTopics,
    questionExamples,
    rawExcerpt,
  };
}

export function createEmptyCollection(input: {
  name: string;
  company?: string;
  jobRole: string;
}): InterviewSkill {
  const name = input.name.trim();
  return {
    id: `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    company: input.company?.trim() || name,
    jobRole: input.jobRole.trim() || 'AI Agent 开发',
    posts: [],
    skillGenerated: false,
    projectWeight: 55,
    baguWeight: 45,
    styleTone: '',
    followupRules: [],
    hotTopics: [],
    rawExcerpt: '',
  };
}

export function createExperiencePost(input: {
  title: string;
  sourceType: 'text' | 'image';
  contentMd: string;
  imageDataUrl?: string;
  questions?: string[];
}): InterviewExperiencePost {
  const contentMd = input.contentMd.trim();
  const questions =
    input.questions && input.questions.length > 0
      ? input.questions
      : extractOriginalQuestions(contentMd);
  return {
    id: `post-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title: input.title.trim() || '未命名面经',
    sourceType: input.sourceType,
    contentMd,
    imageDataUrl: input.imageDataUrl,
    questions,
    createdAt: new Date().toLocaleString('zh-CN', { hour12: false }),
  };
}
