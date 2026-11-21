import { diffArrays, diffLines, diffWordsWithSpace } from 'diff';
import { DiffSuggestion, ResumeModules } from '../types';
import { normalizePlaceholders, setEntryField } from './resumeModules';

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

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text);
}

function toChunks(
  parts: Array<{ value: string | string[]; added?: boolean; removed?: boolean }>,
): DiffChunk[] {
  const out: DiffChunk[] = [];
  for (const part of parts) {
    const kind: DiffKind = part.removed ? 'del' : part.added ? 'add' : 'same';
    // diffArrays 返回的 value 是片段数组，diffLines / diffWordsWithSpace 返回字符串
    const text = Array.isArray(part.value) ? part.value.join('') : part.value;
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ text, kind });
  }
  return out;
}

export function fieldDiffView(original: string, suggested: string): FieldDiffView {
  const a = normalizePlaceholders(original ?? '');
  const b = normalizePlaceholders(suggested ?? '');
  if (a === b) return { mode: 'inline', chunks: [{ text: a, kind: 'same' }] };

  if (a.includes('\n') || b.includes('\n')) {
    return { mode: 'lines', chunks: toChunks(diffLines(a, b)) };
  }
  if (hasCjk(a) || hasCjk(b)) {
    return { mode: 'inline', chunks: toChunks(diffArrays(splitForDiff(a), splitForDiff(b))) };
  }
  return { mode: 'inline', chunks: toChunks(diffWordsWithSpace(a, b)) };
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
