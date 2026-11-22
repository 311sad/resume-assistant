export interface BaguChunkRecord {
  id: string;
  client_id: string;
  job_role: string;
  category: string;
  title: string;
  content_md: string;
  source_doc: string;
  storage_key: string | null;
  embedding_json: number[] | null;
  embedding_dim: number | null;
}

export interface ChunkBaguOptions {
  /** 所属岗位，如 'AI Agent 开发' | '前端开发' | '后端开发' */
  jobRole: string;
  /** 来源文档标识，如 'ai-agent/ai_agent.md' */
  sourceDoc: string;
  /** 租户 ID，公共种子库固定为 'public' */
  clientId?: string;
  /** 文档缺少二级标题时的兜底分类 */
  defaultCategory?: string;
  /** Object Storage 原始文件 Key，公共种子库可为 null */
  storageKey?: string | null;
  /** ID 前缀，默认由 jobRole 推导 */
  idPrefix?: string;
}

const ROLE_PREFIX_MAP: Record<string, string> = {
  前端开发: 'fe',
  后端开发: 'be',
  'AI Agent 开发': 'ai',
};

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const H1_RE = /^#\s+(.+)$/;
const H2_RE = /^##\s+(.+)$/;
const H3_RE = /^###\s+(.+)$/;
const Q_H3_RE = /^###\s+Q(\d+)[：:.]\s*(.+)$/i;
const NUMBERED_SUB_H3_RE = /^###\s+\d+[.、)）]\s+/;
const BOLD_Q_RE = /^\*\*Q(\d+)[：:.]\s*(.+?)\*\*\s*$/i;
const ANCHOR_ONLY_RE = /^<a\s+id=["']([^"']+)["']\s*>\s*<\/a>\s*$/i;
const HR_ONLY_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const TOC_HEADING_RE = /^##\s*(?:目录|索引|contents|table of contents)\s*$/i;
const FOOTER_NOTE_RE = /^\*本题库持续更新.*\*$/;
const RELATIVE_IMG_RE = /!\[([^\]]*)\]\((?!https?:\/\/|data:)[^)]+\)/g;
const RELATIVE_LINK_RE = /\[([^\]]+)\]\((?!https?:\/\/|mailto:|#|data:)[^)]+\)/g;

function cleanCategoryTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^[一二三四五六七八九十百]+[、.．]\s*/, '')
    .replace(/^\d+[、.．]\s*/, '')
    .trim();
}

function cleanQuestionTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^Q\d+[：:.]\s*/i, '')
    .trim();
}

function getRolePrefix(jobRole: string, customPrefix?: string): string {
  if (customPrefix) return customPrefix;
  if (ROLE_PREFIX_MAP[jobRole]) return ROLE_PREFIX_MAP[jobRole];
  return 'gen';
}

/** 纯 TS 确定性 64-bit FNV-1a 哈希（无 Node/Deno 平台依赖），返回 12 位十六进制 */
function stableHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0').slice(0, 4);
  return `${part1}${part2}`;
}

function updateFenceState(
  line: string,
  state: { inFence: boolean; char: string; len: number },
): boolean {
  const match = line.match(FENCE_OPEN_RE);
  if (!match) return false;
  const marker = match[1];
  const ch = marker[0];
  if (!state.inFence) {
    state.inFence = true;
    state.char = ch;
    state.len = marker.length;
    return true;
  }
  if (ch === state.char && marker.length >= state.len && line.trim() === marker) {
    state.inFence = false;
    state.char = '';
    state.len = 0;
    return true;
  }
  return false;
}

/** 清理单个切片首尾空行、孤立分隔线与末尾维护声明 */
function finalizeChunkMarkdown(lines: string[]): string {
  let start = 0;
  let end = lines.length - 1;

  while (start <= end && (lines[start].trim() === '' || HR_ONLY_RE.test(lines[start]))) {
    start++;
  }
  while (
    end >= start &&
    (lines[end].trim() === '' ||
      HR_ONLY_RE.test(lines[end]) ||
      FOOTER_NOTE_RE.test(lines[end].trim()))
  ) {
    end--;
  }

  return lines.slice(start, end + 1).join('\n').trim();
}

/**
 * 0-LLM 八股文整块切片器（Whole-Chunk）
 *
 * 规则：
 * 1. 前置清洗（代码围栏保护）：剔除 navigation 注释块、<details> 目录块、## 目录、失效相对路径图片与孤立锚点标签；
 * 2. 代码围栏状态机：忽略 ``` / ~~~ 围栏内文本，避免 Python/Bash # 注释被误判为标题；
 * 3. 整块原子切分：以 ## 作为 category（无 ## 时回退至 # 文档标题），以单道题目/知识点（### 或 **Q\d+：）为边界；
 *    若文档为 Q 编号题库，自动将题内 `### 1. ...` 子小节保留在当前题整块中，不拆碎。
 */
export function chunkBaguMarkdown(
  markdown: string,
  options: ChunkBaguOptions,
): BaguChunkRecord[] {
  const clientId = options.clientId ?? 'public';
  const storageKey = options.storageKey ?? null;
  const rolePrefix = getRolePrefix(options.jobRole, options.idPrefix);

  const rawLines = markdown.replace(/\r\n/g, '\n').split('\n');

  // 第一遍扫描：过滤导航块、<details>、## 目录，并判断是否为 Q 编号题库
  const cleanedLines: string[] = [];
  const fence1 = { inFence: false, char: '', len: 0 };
  let inNavComment = false;
  let inDetails = false;
  let inTocSection = false;
  let hasQNumberedH3 = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();

    if (fence1.inFence) {
      updateFenceState(rawLine, fence1);
      cleanedLines.push(rawLine);
      continue;
    }

    if (inNavComment) {
      if (/<!--\s*navigation:end\s*-->/i.test(trimmed)) {
        inNavComment = false;
      }
      continue;
    }
    if (/<!--\s*navigation:start\s*-->/i.test(trimmed)) {
      if (!/<!--\s*navigation:end\s*-->/i.test(trimmed)) {
        inNavComment = true;
      }
      continue;
    }

    if (inDetails) {
      if (/<\/details>/i.test(trimmed)) {
        inDetails = false;
      }
      continue;
    }
    if (/<details(?:\s[^>]*)?>/i.test(trimmed)) {
      if (!/<\/details>/i.test(trimmed)) {
        inDetails = true;
      }
      continue;
    }

    if (inTocSection) {
      if (/^#{1,3}\s+/.test(rawLine) && !TOC_HEADING_RE.test(trimmed)) {
        inTocSection = false;
      } else {
        continue;
      }
    }
    if (TOC_HEADING_RE.test(trimmed)) {
      inTocSection = true;
      continue;
    }

    if (updateFenceState(rawLine, fence1)) {
      cleanedLines.push(rawLine);
      continue;
    }

    if (Q_H3_RE.test(trimmed)) {
      hasQNumberedH3 = true;
    }

    const sanitizedLine = rawLine
      .replace(RELATIVE_IMG_RE, '')
      .replace(RELATIVE_LINK_RE, '$1')
      .trimEnd();
    cleanedLines.push(sanitizedLine);
  }

  // 第二遍扫描：按 ## 分类 + ### / **Q\d+： 整块切分
  const chunks: BaguChunkRecord[] = [];
  const usedIds = new Set<string>();
  const fence2 = { inFence: false, char: '', len: 0 };

  let docH1 = '';
  let currentCategory = '';
  let pendingAnchor: string | null = null;

  interface ActiveChunk {
    category: string;
    rawHeading: string;
    title: string;
    anchor: string | null;
    lines: string[];
  }

  let active: ActiveChunk | null = null;

  const flushActive = () => {
    if (!active) return;
    const contentMd = finalizeChunkMarkdown(active.lines);
    if (!contentMd) {
      active = null;
      return;
    }

    const anchorPart = active.anchor ? `#${active.anchor}` : '';
    const sourceDocWithAnchor = `${options.sourceDoc}${anchorPart}`;
    const baseKey = `${options.jobRole}|${options.sourceDoc}|${active.anchor ?? active.title}`;
    // 公共种子库的 id 必须与 db/bagu_chunks.json 保持一致（不带租户）；
    // 私有导入则按租户命名，否则两个用户导入同名文档会算出同一主键，后写的会覆盖前者的私有切片
    const keyForId = clientId === 'public' ? baseKey : `${clientId}|${baseKey}`;
    let id = `bagu-${rolePrefix}-${stableHash(keyForId)}`;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `bagu-${rolePrefix}-${stableHash(`${keyForId}#${suffix}`)}`;
      suffix++;
    }
    usedIds.add(id);

    chunks.push({
      id,
      client_id: clientId,
      job_role: options.jobRole,
      category: active.category,
      title: active.title,
      content_md: contentMd,
      source_doc: sourceDocWithAnchor,
      storage_key: storageKey,
      embedding_json: null,
      embedding_dim: null,
    });

    active = null;
  };

  const resolveCategory = (): string => {
    if (currentCategory) return currentCategory;
    if (docH1) return docH1;
    return options.defaultCategory ?? '综合知识点';
  };

  for (const line of cleanedLines) {
    if (fence2.inFence) {
      updateFenceState(line, fence2);
      if (active) active.lines.push(line);
      continue;
    }

    if (updateFenceState(line, fence2)) {
      if (active) active.lines.push(line);
      continue;
    }

    const trimmed = line.trim();

    // 捕获题目上方锚点（例如 <a id="q1"></a>），且不把锚点残留进上一题正文
    const anchorMatch = trimmed.match(ANCHOR_ONLY_RE);
    if (anchorMatch) {
      const anchorVal = anchorMatch[1];
      if (!pendingAnchor || /^q\d+$/i.test(anchorVal)) {
        pendingAnchor = anchorVal;
      }
      continue;
    }

    const h1Match = line.match(H1_RE);
    if (h1Match && !docH1) {
      docH1 = h1Match[1].trim();
      continue;
    }

    const h2Match = line.match(H2_RE);
    if (h2Match) {
      flushActive();
      currentCategory = cleanCategoryTitle(h2Match[1]);
      pendingAnchor = null;
      continue;
    }

    const h3Match = line.match(H3_RE);
    if (h3Match) {
      // Q 编号题库中的题内数字小节（如 `### 1. 先把显存账的假设写清楚`）保留在当前题内
      if (hasQNumberedH3 && active && !Q_H3_RE.test(trimmed) && NUMBERED_SUB_H3_RE.test(trimmed)) {
        active.lines.push(line);
        continue;
      }

      flushActive();
      const rawHeading = h3Match[1].trim();
      const qMatch = trimmed.match(Q_H3_RE);
      const anchor = pendingAnchor ?? (qMatch ? `q${qMatch[1]}` : null);
      pendingAnchor = null;

      active = {
        category: resolveCategory(),
        rawHeading,
        title: cleanQuestionTitle(rawHeading),
        anchor,
        lines: [line],
      };
      continue;
    }

    const boldQMatch = trimmed.match(BOLD_Q_RE);
    if (boldQMatch) {
      flushActive();
      const anchor = pendingAnchor ?? `q${boldQMatch[1]}`;
      pendingAnchor = null;

      active = {
        category: resolveCategory(),
        rawHeading: `Q${boldQMatch[1]}: ${boldQMatch[2].trim()}`,
        title: boldQMatch[2].trim(),
        anchor,
        lines: [line],
      };
      continue;
    }

    if (active) {
      active.lines.push(line);
    }
  }

  flushActive();
  return chunks;
}

/**
 * 检索防稀释索引文本构造（仅用于 BM25 / Embedding 计算，不修改存储的 content_md）
 * 剥离大段代码围栏噪声，并对 title 加权；category 仅做展示分组，不参与算分。
 */
export function buildBaguIndexText(
  chunk: Pick<BaguChunkRecord, 'title' | 'content_md'> & { category?: string },
  maxBodyChars = 1500,
): string {
  const withoutCodeFences = chunk.content_md.replace(/```[\s\S]*?```/g, ' ');
  const normalizedBody = withoutCodeFences
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxBodyChars);

  return `${chunk.title} ${chunk.title} ${normalizedBody}`.trim();
}
