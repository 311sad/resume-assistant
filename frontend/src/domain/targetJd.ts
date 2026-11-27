/**
 * 目标 JD 正文的「结构化头 + 岗位描述」解析：
 * 求职雷达收录的 JD 会在正文前注入公司/城市/批次等元信息（buildRadarJdContent），
 * 知识资产与简历工作台只展示岗位描述，元信息用于卡片摘要与匹配。
 */

export interface TargetJdMeta {
  headline: string;
  company: string;
  city: string;
  batch: string;
  education: string;
  salary: string;
  deadline: string;
  sourceLabel: string;
  sourceUrl: string;
}

export interface ParsedTargetJd {
  meta: TargetJdMeta;
  bodyMd: string;
  structured: boolean;
}

const EMPTY_META: TargetJdMeta = {
  headline: '',
  company: '',
  city: '',
  batch: '',
  education: '',
  salary: '',
  deadline: '',
  sourceLabel: '',
  sourceUrl: '',
};

const SECTION_RE = /^##\s*岗位描述\s*$/m;
const META_LINE_RE = /^-\s*(公司|城市|批次|学历|薪资|截止|来源)[:：]\s*(.+)$/gm;

export function parseTargetJdContent(contentMd: string): ParsedTargetJd {
  const marker = SECTION_RE.exec(contentMd);
  if (!marker) return { meta: EMPTY_META, bodyMd: contentMd, structured: false };
  const prefix = contentMd.slice(0, marker.index);
  const bodyMd = contentMd.slice(marker.index + marker[0].length).replace(/^\s*\n+/, '');
  const meta: TargetJdMeta = { ...EMPTY_META };
  const headline = /^#\s+(.+)$/m.exec(prefix);
  if (headline) meta.headline = headline[1].trim();
  for (const line of prefix.matchAll(META_LINE_RE)) {
    const value = line[2].trim();
    switch (line[1]) {
      case '公司':
        meta.company = value.replace(/（[^）]*）$/u, '').trim() || value;
        break;
      case '城市':
        meta.city = value;
        break;
      case '批次':
        meta.batch = value;
        break;
      case '学历':
        meta.education = value;
        break;
      case '薪资':
        meta.salary = value;
        break;
      case '截止':
        meta.deadline = value;
        break;
      case '来源':
        meta.sourceLabel = value.replace(/\s*https?:\/\/\S+.*$/u, '').trim();
        meta.sourceUrl = /https?:\/\/\S+/u.exec(value)?.[0] ?? '';
        break;
      default:
        break;
    }
  }
  return { meta, bodyMd, structured: true };
}

/** 用编辑后的岗位描述替换正文，结构化头原样保留（工作台编辑不回写元信息） */
export function mergeTargetJdBody(contentMd: string, bodyMd: string): string {
  const marker = SECTION_RE.exec(contentMd);
  if (!marker) return bodyMd;
  const prefix = contentMd.slice(0, marker.index) + marker[0];
  return `${prefix}\n\n${bodyMd.replace(/^\s*\n+/, '')}`;
}

/** 卡片摘要：去掉 Markdown 记号后取首段可读文字 */
export function summarizeTargetJd(bodyMd: string, max = 96): string {
  const plain = bodyMd
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^[>\-*+]\s*/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  return `${plain.slice(0, max).trimEnd()}…`;
}
