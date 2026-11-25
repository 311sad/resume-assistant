import { ExemplarChunk, ExemplarDocument } from '../types';
import { desensitizeMarkdown } from './pii';
import { getModuleDef, hasEntryContent, parseMarkdownToModules, renderResumeContentMd } from './resumeModules';

export const FULL_RESUME_SECTION = 'full_resume';

/** 模范简历重点消费的切片模块：仅项目经历、实习/工作经历，其余模块不切块也不参与 RAG 召回 */
export const EXEMPLAR_RECALL_MODULES = new Set<string>(['project', 'internship']);

export function isExemplarRecallModule(moduleKey: string): boolean {
  return EXEMPLAR_RECALL_MODULES.has(moduleKey);
}

export function extractExemplarDocId(chunk: ExemplarChunk): string {
  if (chunk.moduleKey === FULL_RESUME_SECTION) return chunk.id;
  const sep = chunk.id.indexOf('::');
  if (sep > 0) return chunk.id.slice(0, sep);
  return `legacy:${chunk.docTitle}:${chunk.jobRole}`;
}

export function belongsToExemplarDoc(chunk: ExemplarChunk, docId: string): boolean {
  return extractExemplarDocId(chunk) === docId;
}

/**
 * 导入整份模范简历：
 * 1. 保存一条 `full_resume` 原文记录用于知识库整份展示；
 * 2. 仅抽取其中的「项目经历」「实习/工作经历」条目作为消费切片，供诊断 RAG 召回。
 */
function extractExemplarMetaTags(fullMd: string, jobRole: string): string[] {
  const tags: string[] = [];
  const roleTrim = jobRole.trim();
  if (roleTrim) tags.push(roleTrim);
  const intentMatch = fullMd.match(/(?:求职意向|求职方向|目标岗位)\s*[：:]\s*([^\n|｜]+)/);
  const intent = intentMatch?.[1]?.trim().slice(0, 40) ?? '';
  if (intent && !tags.includes(intent)) tags.push(intent);
  return tags;
}

export function buildExemplarImportRows(input: {
  markdown: string;
  docTitle: string;
  jobRole: string;
  docId?: string;
}): {
  docId: string;
  fullRow: ExemplarChunk;
  chunks: ExemplarChunk[];
  allRows: ExemplarChunk[];
} {
  const docId = input.docId ?? `exdoc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const fullMd = desensitizeMarkdown(input.markdown.trim(), { maskHeadingName: true }).text;
  const metaTags = extractExemplarMetaTags(fullMd, input.jobRole);
  const fullRow: ExemplarChunk = {
    id: docId,
    docTitle: input.docTitle,
    jobRole: input.jobRole,
    moduleKey: FULL_RESUME_SECTION,
    moduleLabel: '整份简历',
    contentMd: fullMd,
    tags: metaTags,
    isEnabled: true,
    isPublic: false,
  };

  const parsed = parseMarkdownToModules(fullMd);
  const chunks: ExemplarChunk[] = parsed.modules
    .filter((state) => state.enabled && isExemplarRecallModule(state.moduleKey))
    .flatMap((state) =>
      state.entries.filter(hasEntryContent).map((entry, idx) => {
        const rendered = renderResumeContentMd({
          schemaVersion: 2,
          modules: [{ moduleKey: state.moduleKey, enabled: true, entries: [entry] }],
        }).trim();
        return {
          id: `${docId}::${state.moduleKey}::${idx}`,
          docTitle: input.docTitle,
          jobRole: input.jobRole,
          moduleKey: state.moduleKey,
          moduleLabel: getModuleDef(state.moduleKey).label,
          contentMd: rendered.slice(0, 4000),
          tags: metaTags,
          isEnabled: true,
          isPublic: false,
        };
      }),
    )
    .filter((c) => c.contentMd.length > 0);

  return {
    docId,
    fullRow,
    chunks,
    allRows: [fullRow, ...chunks],
  };
}

/** 将底层模范记录按整份简历聚合（展示整份简历，折叠展示已切出的项目/实习/工作经历消费块） */
export function groupExemplarsByDoc(rows: ExemplarChunk[]): ExemplarDocument[] {
  const map = new Map<
    string,
    {
      docId: string;
      fullRow?: ExemplarChunk;
      fallbackRow?: ExemplarChunk;
      recallChunks: ExemplarChunk[];
    }
  >();

  for (const row of rows) {
    const docId = extractExemplarDocId(row);
    let bucket = map.get(docId);
    if (!bucket) {
      bucket = { docId, recallChunks: [] };
      map.set(docId, bucket);
    }
    if (row.moduleKey === FULL_RESUME_SECTION) {
      bucket.fullRow = row;
    } else if (isExemplarRecallModule(row.moduleKey)) {
      bucket.recallChunks.push(row);
      if (!bucket.fallbackRow) bucket.fallbackRow = row;
    } else if (!bucket.fallbackRow) {
      bucket.fallbackRow = row;
    }
  }

  const docs: ExemplarDocument[] = [];
  for (const bucket of map.values()) {
    const anchor = bucket.fullRow ?? bucket.fallbackRow;
    if (!anchor) continue;
    const fullMd =
      bucket.fullRow?.contentMd ??
      bucket.recallChunks.map((c) => c.contentMd).join('\n\n') ??
      anchor.contentMd;
    docs.push({
      docId: bucket.docId,
      docTitle: anchor.docTitle,
      jobRole: anchor.jobRole,
      fullMd,
      isEnabled: bucket.fullRow
        ? bucket.fullRow.isEnabled
        : bucket.recallChunks.some((c) => c.isEnabled) || anchor.isEnabled,
      isPublic: anchor.isPublic,
      recallChunks: bucket.recallChunks,
    });
  }
  return docs;
}
