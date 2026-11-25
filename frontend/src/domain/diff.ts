import { diffArrays } from 'diff';
import { DiffSuggestion, ResumeEntry, ResumeModuleKey, ResumeModules } from '../types';
import { findEntryFields, normalizePlaceholders, parseBulletItems, setEntryField } from './resumeModules';

export interface FieldSuggestionInput {
  moduleKey: DiffSuggestion['moduleKey'];
  itemId: string;
  fieldKey: string;
  fieldLabel: string;
  originalValue: string;
  suggestedValue: string;
}

export type DiffKind = 'same' | 'del' | 'add';

export interface DiffChunk {
  text: string;
  kind: DiffKind;
}

export interface FieldDiffView {
  /** lines：多行字段按行呈现；inline：单行字段两行 + 行内高亮 */
  mode: 'lines' | 'inline';
  chunks: DiffChunk[];
}

/**
 * 中文按字切分、英文按词切分，保留分隔符使拼接后可还原原文。
 * jsdiff 的按词切分只认空白，中文整句会被当成一个词，导致 Diff 碎片化。
 */
function splitForDiff(text: string): string[] {
  return text.match(/[A-Za-z0-9_+.#/-]+|\s+|[\u3400-\u9fff]|[^\s]/g) ?? [text];
}

/** 分句边界：中英混合的子句标点，用于先按子句对齐再逐词比对 */
const CLAUSE_SPLIT = /(?<=[、，,；;：:！!？?])/;

/** 子句内是否有真实文字：纯空白子句不参与比对，否则空格变化也会被标成增删 */
function hasMeaning(text: string): boolean {
  return /\S/.test(text);
}

/**
 * 对比口径归一化：只抹掉排版噪声（行首项目符号、行内连续空白、行尾空格、空行、BOM / 零宽字符），
 * 保留标点与词序，使「内容相同但格式不同」不再被判成差异。
 */
export function normalizeForCompare(value: string): string {
  return normalizePlaceholders(value ?? '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-•*]\s+/, '').replace(/[ \t]+/g, ' ').replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '')
    .join('\n');
}

/** 按子句切分并保留分隔符；空白拼接后仍可还原原句 */
function splitClauses(text: string): string[] {
  return text.split(CLAUSE_SPLIT).filter(hasMeaning);
}

function toChunks(
  parts: Array<{ value: string | string[]; added?: boolean; removed?: boolean }>,
): DiffChunk[] {
  const out: DiffChunk[] = [];
  for (const part of parts) {
    const kind: DiffKind = part.removed ? 'del' : part.added ? 'add' : 'same';
    // diffArrays 返回的 value 是片段数组，需要拼回字符串
    const text = Array.isArray(part.value) ? part.value.join('') : part.value;
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ text, kind });
  }
  return out;
}

function mergeChunks(chunks: DiffChunk[]): DiffChunk[] {
  const out: DiffChunk[] = [];
  for (const chunk of chunks) {
    if (!chunk.text) continue;
    const last = out[out.length - 1];
    if (last && last.kind === chunk.kind) last.text += chunk.text;
    else out.push({ ...chunk });
  }
  return out;
}

/** 两段都非空时做词级 diff；否则整段按存在侧标同/删/增，避免把相同文本再打一遍标记 */
function wordDiff(a: string, b: string): DiffChunk[] {
  if (!a && !b) return [];
  if (!a) return [{ text: b, kind: 'add' }];
  if (!b) return [{ text: a, kind: 'del' }];
  return demoteBlank(toChunks(diffArrays(splitForDiff(a), splitForDiff(b))));
}

/** 纯空白的增删不是内容差异，退回 same 后与相邻同色块合并 */
function demoteBlank(chunks: DiffChunk[]): DiffChunk[] {
  return mergeChunks(
    chunks.map((c) => (c.kind !== 'same' && !c.text.trim() ? { ...c, kind: 'same' as DiffKind } : c)),
  );
}

/** 子句比对键：句末标点不算内容差异，「搭建系统，提升准确率」与「提升准确率，搭建系统」应认出同一子句 */
function clauseKey(clause: string): string {
  return clause.replace(/[、，,；;：:！!？?\s]+$/g, '');
}

/** 只留文字本身，用于识别「换了位置但没换内容」的整段；小数点必须保留，否则 3.5% 与 35% 会被认成相同 */
function bareText(text: string): string {
  return text.replace(/[\s、，,；;：:！!？?。]/g, '');
}

/**
 * 子句级对齐 + 子句内词级 diff：
 * 1) 先用 LCS 找出顺序保持的公共子句；
 * 2) 再把「换了位置但文字没换」的子句配对成未改动，避免同一段话既划删又重贴；
 * 3) 剩下的落单子句才展开词级标记，使颜色只覆盖真实改动的词。
 */
function clauseAwareDiff(a: string, b: string): DiffChunk[] {
  if (a === b) return [{ text: a, kind: 'same' }];
  const ca = splitClauses(a);
  const cb = splitClauses(b);
  if (ca.length < 2 || cb.length < 2) return wordDiff(a, b);
  const ka = ca.map(clauseKey);
  const kb = cb.map(clauseKey);

  const dp: number[][] = Array.from({ length: ca.length + 1 }, () => new Array<number>(cb.length + 1).fill(0));
  for (let i = ca.length - 1; i >= 0; i -= 1) {
    for (let j = cb.length - 1; j >= 0; j -= 1) {
      dp[i][j] = ka[i] === kb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const anchors: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < ca.length && j < cb.length) {
    if (ka[i] === kb[j]) {
      anchors.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  const usedA = new Set(anchors.map(([ai]) => ai));
  const usedB = new Set(anchors.map(([, bj]) => bj));

  // 位置调换的整段子句：按去掉标点空白后的文字配对
  const restB = cb.map((_, idx) => idx).filter((idx) => !usedB.has(idx));
  for (const ai of ca.map((_, idx) => idx).filter((idx) => !usedA.has(idx))) {
    const key = bareText(ca[ai]);
    if (!key) continue;
    const hit = restB.findIndex((bj) => bareText(cb[bj]) === key);
    if (hit < 0) continue;
    const bj = restB[hit];
    restB.splice(hit, 1);
    usedA.add(ai);
    usedB.add(bj);
    anchors.push([ai, bj]);
  }
  anchors.sort((p, q) => p[1] - q[1] || p[0] - q[0]);

  // 落单子句按新版本顺序补进结果：攒到下一个锚点为止，整段做一次词级 diff
  const freeA = ca.map((_, idx) => idx).filter((idx) => !usedA.has(idx));
  const freeB = cb.map((_, idx) => idx).filter((idx) => !usedB.has(idx));
  let fa = 0;
  let fb = 0;
  let pendingA = '';
  let pendingB = '';
  const chunks: DiffChunk[] = [];
  const flushPending = () => {
    if (pendingA || pendingB) chunks.push(...wordDiff(pendingA, pendingB));
    pendingA = '';
    pendingB = '';
  };
  for (const [anchorA, anchorB] of anchors) {
    while (fa < freeA.length && freeA[fa] < anchorA) pendingA += ca[freeA[fa++]];
    while (fb < freeB.length && freeB[fb] < anchorB) pendingB += cb[freeB[fb++]];
    flushPending();
    // 锚点按新版本的写法展示，标点与位置的调整不额外产生标记
    chunks.push({ text: cb[anchorB], kind: 'same' });
  }
  while (fa < freeA.length) pendingA += ca[freeA[fa++]];
  while (fb < freeB.length) pendingB += cb[freeB[fb++]];
  flushPending();
  return mergeChunks(chunks);
}

export function fieldDiffView(original: string, suggested: string): FieldDiffView {
  const a = normalizeForCompare(original ?? '');
  const b = normalizeForCompare(suggested ?? '');
  if (a === b) {
    // 内容等价（差异只在排版）时不标记，展示当前版本原文
    return { mode: 'inline', chunks: [{ text: normalizePlaceholders(suggested ?? ''), kind: 'same' }] };
  }

  if (a.includes('\n') || b.includes('\n')) {
    return { mode: 'lines', chunks: lineDiff(a, b) };
  }
  return { mode: 'inline', chunks: clauseAwareDiff(a, b) };
}

/** 多行字段：按行对齐，未改动的行整行保持原样，只有落单的行进增删块 */
function lineDiff(a: string, b: string): DiffChunk[] {
  const parts = diffArrays(a.split('\n'), b.split('\n'));
  const chunks: DiffChunk[] = [];
  for (const part of parts) {
    const lines = part.value as string[];
    if (!lines.length) continue;
    const kind: DiffKind = part.added ? 'add' : part.removed ? 'del' : 'same';
    // 每块以 \n 结尾，块与块之间才不会粘连；渲染层按行拆开时忽略行尾换行
    chunks.push({ text: `${lines.join('\n')}\n`, kind });
  }
  return mergeChunks(chunks);
}

/** 行内视图：删除行 = same + del，新增行 = same + add */
export function inlineRow(chunks: DiffChunk[], side: 'del' | 'add'): DiffChunk[] {
  return chunks.filter((c) => c.kind === 'same' || c.kind === side);
}

export function patchLabel(suggestion: DiffSuggestion): string {
  return suggestion.fieldPatches.map((p) => p.fieldLabel).join(' / ') || suggestion.moduleLabel;
}

export function applySuggestion(
  modules: ResumeModules,
  suggestion: DiffSuggestion,
  mode: 'accepted' | 'edited',
  editedValues?: Record<string, string>,
): ResumeModules {
  let next = modules;
  for (const patch of suggestion.fieldPatches) {
    const raw = mode === 'edited' ? editedValues?.[patch.fieldKey] : patch.suggestedValue;
    const value = normalizePlaceholders(raw ?? patch.suggestedValue ?? '');
    if (typeof patch.bulletIndex === 'number' && Number.isInteger(patch.bulletIndex) && patch.bulletIndex >= 0) {
      const currentRaw = findEntryFields(next, suggestion.itemId)?.[patch.fieldKey] ?? '';
      const bullets = parseBulletItems(currentRaw);
      const cleanLine = value.replace(/\r\n/g, '\n').replace(/\n+/g, ' ').replace(/^[-•*]\s*/, '').trim();
      if (patch.bulletIndex < bullets.length) {
        if (cleanLine) bullets[patch.bulletIndex] = cleanLine;
        else bullets.splice(patch.bulletIndex, 1);
      } else if (cleanLine) {
        bullets.push(cleanLine);
      }
      next = setEntryField(next, suggestion.moduleKey, suggestion.itemId, patch.fieldKey, bullets.join('\n'));
      continue;
    }
    next = setEntryField(next, suggestion.moduleKey, suggestion.itemId, patch.fieldKey, value);
  }
  return next;
}

export function suggestionHasField(suggestion: DiffSuggestion, fieldKey: string): boolean {
  return suggestion.fieldPatches.some((p) => p.fieldKey === fieldKey);
}

export function pendingCount(suggestions: DiffSuggestion[]): number {
  return suggestions.filter((s) => s.status === 'pending').length;
}

export interface PairedResumeEntry {
  id: string;
  status: 'same' | 'added' | 'removed' | 'changed';
  curr?: ResumeEntry;
  base?: ResumeEntry;
}

function entryFieldsEqual(a: ResumeEntry, b: ResumeEntry): boolean {
  const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
  for (const k of keys) {
    if (normalizeForCompare(a.fields[k] ?? '') !== normalizeForCompare(b.fields[k] ?? '')) return false;
  }
  return true;
}

function entrySemanticKey(moduleKey: ResumeModuleKey, entry: ResumeEntry): string {
  const f = entry.fields;
  const raw =
    moduleKey === 'basic_info'
      ? f.label || entry.title
      : moduleKey === 'education'
        ? f.school || entry.title
        : moduleKey === 'skills'
          ? f.group || entry.title
          : moduleKey === 'internship'
            ? f.company || entry.title
            : moduleKey === 'project'
              ? f.name || entry.title
              : entry.title;
  return (raw ?? '').replace(/\s+/g, '').toLowerCase();
}

/**
 * 同模块条目配对：优先按 entry.id 精确匹配；若两版 ID 不同（如重建/抽取后），
 * 回退按语义主键（姓名/标签/学校/技能组/公司/项目名）或单条顺序配对，避免未改条目整块红绿重复。
 */
export function pairResumeEntries(
  moduleKey: ResumeModuleKey,
  currList: ResumeEntry[],
  baseList: ResumeEntry[],
  comparing: boolean,
): PairedResumeEntry[] {
  if (!comparing) {
    return currList.map((e) => ({ id: e.id, status: 'same', curr: e }));
  }

  const baseById = new Map(baseList.map((e) => [e.id, e]));
  const matchedBaseIds = new Set<string>();
  const pairedForCurr = new Map<number, ResumeEntry>();

  // 1) 精确 ID 配对
  currList.forEach((curr, idx) => {
    const hit = baseById.get(curr.id);
    if (hit && !matchedBaseIds.has(hit.id)) {
      matchedBaseIds.add(hit.id);
      pairedForCurr.set(idx, hit);
    }
  });

  // 2) 语义主键配对（如 姓名 / 某211高校 / 语言与工程 / 同名项目）
  currList.forEach((curr, idx) => {
    if (pairedForCurr.has(idx)) return;
    const key = entrySemanticKey(moduleKey, curr);
    if (!key) return;
    const hit = baseList.find((b) => !matchedBaseIds.has(b.id) && entrySemanticKey(moduleKey, b) === key);
    if (hit) {
      matchedBaseIds.add(hit.id);
      pairedForCurr.set(idx, hit);
    }
  });

  // 3) 纯正文类模块（summary/extras 等无标题字段）按剩余顺位配对
  const remainingBase = baseList.filter((b) => !matchedBaseIds.has(b.id));
  if (moduleKey !== 'basic_info' && remainingBase.length > 0) {
    let rCursor = 0;
    currList.forEach((curr, idx) => {
      if (pairedForCurr.has(idx) || rCursor >= remainingBase.length) return;
      const key = entrySemanticKey(moduleKey, curr);
      const baseCandidate = remainingBase[rCursor];
      const baseKey = entrySemanticKey(moduleKey, baseCandidate);
      if (!key || !baseKey || moduleKey === 'summary' || moduleKey === 'extras') {
        matchedBaseIds.add(baseCandidate.id);
        pairedForCurr.set(idx, baseCandidate);
        rCursor += 1;
      }
    });
  }

  const out: PairedResumeEntry[] = [];
  currList.forEach((curr, idx) => {
    const base = pairedForCurr.get(idx);
    if (!base) {
      out.push({ id: curr.id, status: 'added', curr });
    } else {
      out.push({
        id: curr.id,
        status: entryFieldsEqual(curr, base) ? 'same' : 'changed',
        curr,
        base,
      });
    }
  });

  for (const base of baseList) {
    if (!matchedBaseIds.has(base.id)) {
      out.push({ id: `removed:${base.id}`, status: 'removed', base });
    }
  }
  return out;
}
