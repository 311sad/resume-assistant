import { tokenize } from './localRetrieval';

export interface JdMatchResult {
  score: number;
  matched: string[];
  missing: string[];
  keywords: string[];
}

const STOPWORDS = new Set([
  '我们',
  '要求',
  '负责',
  '具备',
  '能力',
  '经验',
  '熟悉',
  '了解',
  '掌握',
  '优先',
  '良好',
  '扎实',
  '基础',
  '工作',
  '岗位',
  '职位',
  '团队',
  '以及',
  '相关',
  '方向',
  '包括',
  '能够',
  '至少',
  '年以上',
  '同学',
  '校招',
  '实习',
  '正式批',
  '岗位描述',
  '岗位职责',
  '任职要求',
]);

function isKeyword(token: string): boolean {
  const t = token.trim();
  if (STOPWORDS.has(t)) return false;
  if (/^[\d\s.·、,;:/\\-]+$/u.test(t)) return false;
  // 中文双字大多是「参与 / 持续 / 成本」这类动词名词，作为考点噪声太大；三字以上才是技术短语
  if (/^[\u3400-\u9fff]+$/.test(t)) return t.length >= 3;
  return t.length >= 2;
}

/** 从 JD 原文抽取候选考点（中文分词 + 英文技术名词），按出现次数排序去重。 */
export function extractJdKeywords(jdMd: string, limit = 24): string[] {
  const counter = new Map<string, number>();
  for (const token of tokenize(jdMd)) {
    if (!isKeyword(token)) continue;
    const key = token.toLowerCase();
    counter.set(key, (counter.get(key) ?? 0) + 1);
  }
  return [...counter.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key]) => key);
}

/**
 * JD 关键词覆盖率：简历文本命中的考点占比。
 * 命中的关键词同时回显给用户，作为「针对性改写」的抓手。
 */
export function matchJdKeywords(resumeMd: string, jdMd: string): JdMatchResult {
  const keywords = extractJdKeywords(jdMd);
  if (!keywords.length) return { score: 0, matched: [], missing: [], keywords: [] };
  const haystack = resumeMd.toLowerCase();
  const matched: string[] = [];
  const missing: string[] = [];
  for (const kw of keywords) {
    if (haystack.includes(kw)) matched.push(kw);
    else missing.push(kw);
  }
  return {
    score: Math.round((matched.length / keywords.length) * 100),
    matched,
    missing,
    keywords,
  };
}

export function countPlaceholders(text: string): number {
  return (text.match(/\[待补充(?:真实)?[^\]]*\]/g) ?? []).length;
}
