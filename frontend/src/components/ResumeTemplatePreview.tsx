import { useEffect, useRef } from 'react';
import { fieldDiffView } from '../domain/diff';
import {
  CORE_MODULE_ORDER,
  POOL_MODULE_ORDER,
  getModuleDef,
  hasEntryContent,
  isCustomModuleKey,
  orderedEnabledStates,
  parseBulletItems,
} from '../domain/resumeModules';
import { ResumeEntry, ResumeModuleKey, ResumeModules } from '../types';

interface ResumeTemplatePreviewProps {
  modules: ResumeModules;
  /** 传入对比基准版本时，直接在简历模板上以红删绿增呈现两版差异 */
  baselineModules?: ResumeModules | null;
  highlightedItemId?: string | null;
  flashedItemId?: string | null;
}

/** 模板内字段级行内 Diff（中文按字、英文按词） */
function DiffText({
  value,
  baseValue,
  comparing,
}: {
  value: string;
  baseValue?: string;
  comparing: boolean;
}) {
  if (!comparing) return <>{value}</>;
  const prev = baseValue ?? '';
  if (prev === value) return <>{value}</>;
  const view = fieldDiffView(prev, value);
  return (
    <>
      {view.chunks.map((chunk, i) =>
        chunk.kind === 'same' ? (
          <span key={i}>{chunk.text}</span>
        ) : chunk.kind === 'del' ? (
          <del key={i} className="sheet-diff-del">
            {chunk.text}
          </del>
        ) : (
          <ins key={i} className="sheet-diff-add">
            {chunk.text}
          </ins>
        ),
      )}
    </>
  );
}

/** 模板内子点列表 Diff（亮点 / 工作成果） */
function DiffBullets({
  currentRaw,
  baseRaw,
  comparing,
  entryStatus,
}: {
  currentRaw?: string;
  baseRaw?: string;
  comparing: boolean;
  entryStatus: 'same' | 'added' | 'removed' | 'changed';
}) {
  const curr = parseBulletItems(currentRaw);
  const prev = parseBulletItems(baseRaw);

  if (!comparing || entryStatus === 'same' || entryStatus === 'added') {
    if (curr.length === 0) return null;
    return (
      <ul className="sheet-bullets">
        {curr.map((b, i) => (
          <li key={i} className={entryStatus === 'added' ? 'sheet-bullet-added' : undefined}>
            {b}
          </li>
        ))}
      </ul>
    );
  }

  if (entryStatus === 'removed') {
    if (prev.length === 0) return null;
    return (
      <ul className="sheet-bullets">
        {prev.map((b, i) => (
          <li key={i} className="sheet-bullet-removed">
            {b}
          </li>
        ))}
      </ul>
    );
  }

  // 修改态：按位置对齐并识别纯增/纯删/改写
  const maxLen = Math.max(curr.length, prev.length);
  if (maxLen === 0) return null;
  const prevSet = new Set(prev);
  const currSet = new Set(curr);

  const items: Array<{ key: string; kind: 'same' | 'added' | 'removed' | 'changed'; curr?: string; prev?: string }> = [];
  const usedPrev = new Set<number>();

  curr.forEach((line, idx) => {
    if (prevSet.has(line)) {
      const pIdx = prev.findIndex((p, j) => p === line && !usedPrev.has(j));
      if (pIdx >= 0) usedPrev.add(pIdx);
      items.push({ key: `c-${idx}`, kind: 'same', curr: line });
    } else if (idx < prev.length && !currSet.has(prev[idx]) && !usedPrev.has(idx)) {
      usedPrev.add(idx);
      items.push({ key: `m-${idx}`, kind: 'changed', curr: line, prev: prev[idx] });
    } else {
      items.push({ key: `a-${idx}`, kind: 'added', curr: line });
    }
  });

  prev.forEach((line, idx) => {
    if (!usedPrev.has(idx)) {
      items.push({ key: `r-${idx}`, kind: 'removed', prev: line });
    }
  });

  return (
    <ul className="sheet-bullets">
      {items.map((item) => {
        if (item.kind === 'removed') {
          return (
            <li key={item.key} className="sheet-bullet-removed">
              {item.prev}
            </li>
          );
        }
        if (item.kind === 'added') {
          return (
            <li key={item.key} className="sheet-bullet-added">
              {item.curr}
            </li>
          );
        }
        if (item.kind === 'changed') {
          return (
            <li key={item.key}>
              <DiffText value={item.curr ?? ''} baseValue={item.prev ?? ''} comparing />
            </li>
          );
        }
        return <li key={item.key}>{item.curr}</li>;
      })}
    </ul>
  );
}

interface PairedEntry {
  id: string;
  status: 'same' | 'added' | 'removed' | 'changed';
  curr?: ResumeEntry;
  base?: ResumeEntry;
}

function entryFieldsEqual(a: ResumeEntry, b: ResumeEntry): boolean {
  const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
  for (const k of keys) {
    if ((a.fields[k] ?? '').trim() !== (b.fields[k] ?? '').trim()) return false;
  }
  return true;
}

function pairEntries(currList: ResumeEntry[], baseList: ResumeEntry[], comparing: boolean): PairedEntry[] {
  if (!comparing) {
    return currList.map((e) => ({ id: e.id, status: 'same', curr: e }));
  }
  const baseById = new Map(baseList.map((e) => [e.id, e]));
  const matchedBaseIds = new Set<string>();
  const out: PairedEntry[] = [];

  for (const curr of currList) {
    const base = baseById.get(curr.id);
    if (!base) {
      out.push({ id: curr.id, status: 'added', curr });
    } else {
      matchedBaseIds.add(base.id);
      out.push({
        id: curr.id,
        status: entryFieldsEqual(curr, base) ? 'same' : 'changed',
        curr,
        base,
      });
    }
  }
  for (const base of baseList) {
    if (!matchedBaseIds.has(base.id)) {
      out.push({ id: `removed:${base.id}`, status: 'removed', base });
    }
  }
  return out;
}

function unionModuleKeys(curr: ResumeModules, base?: ResumeModules | null): ResumeModuleKey[] {
  if (!base) return orderedEnabledStates(curr).map((s) => s.moduleKey);
  const currKeys = new Set(orderedEnabledStates(curr).map((s) => s.moduleKey));
  const baseKeys = new Set(orderedEnabledStates(base).map((s) => s.moduleKey));
  const all = new Set([...currKeys, ...baseKeys]);

  const head = CORE_MODULE_ORDER.filter((k) => k !== 'summary' && all.has(k));
  const pool = POOL_MODULE_ORDER.filter((k) => all.has(k));
  const custom = [...all].filter((k) => isCustomModuleKey(k));
  const tail = all.has('summary') ? (['summary'] as ResumeModuleKey[]) : [];
  return [...head, ...pool, ...custom, ...tail];
}

function activeEntriesOf(modules: ResumeModules | null | undefined, key: ResumeModuleKey): ResumeEntry[] {
  if (!modules) return [];
  const state = modules.modules.find((m) => m.moduleKey === key && m.enabled);
  return (state?.entries ?? []).filter(hasEntryContent);
}

export function ResumeTemplatePreview({
  modules,
  baselineModules,
  highlightedItemId = null,
  flashedItemId = null,
}: ResumeTemplatePreviewProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const comparing = Boolean(baselineModules);

  useEffect(() => {
    if (!highlightedItemId || !sheetRef.current) return;
    const el = sheetRef.current.querySelector<HTMLElement>(
      `[data-entry-id="${CSS.escape(highlightedItemId)}"]`,
    );
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [highlightedItemId]);

  const linkCls = (id?: string) => {
    if (!id) return '';
    return `${highlightedItemId === id ? ' is-target-lit' : ''}${flashedItemId === id ? ' is-applied-flash' : ''}`;
  };

  // 1. 基础信息
  const currBasic = activeEntriesOf(modules, 'basic_info');
  const baseBasic = activeEntriesOf(baselineModules, 'basic_info');
  const pairedBasic = pairEntries(currBasic, baseBasic, comparing);

  const namePair = pairedBasic.find((p) => {
    const label = (p.curr?.fields.label ?? p.base?.fields.label ?? '').trim();
    return /^姓名$/i.test(label);
  });
  const metaPairs = pairedBasic.filter((p) => p !== namePair);

  // 2. 其他模块（对比态下取两版并集，确保被删模块也会红标展示）
  const visibleSections = unionModuleKeys(modules, baselineModules)
    .filter((k) => k !== 'basic_info')
    .map((key) => ({
      moduleKey: key,
      pairs: pairEntries(activeEntriesOf(modules, key), activeEntriesOf(baselineModules, key), comparing),
    }))
    .filter(({ pairs }) => pairs.length > 0);

  const isEmpty = !namePair && metaPairs.length === 0 && visibleSections.length === 0;

  if (isEmpty) {
    return (
      <div className="empty-state">
        <strong>简历模板为空</strong>
        <span>填写任意模块内容后，这里将呈现对应排版；留空项不占位置。</span>
      </div>
    );
  }

  return (
    <div ref={sheetRef} className="resume-sheet" aria-label={comparing ? '简历模板版本对比' : '简历模板'}>
      {namePair || metaPairs.length > 0 ? (
        <header className="sheet-header" data-module-key="basic_info">
          {namePair ? (
            <h1
              className={`sheet-name ${namePair.status === 'removed' ? 'sheet-diff-del' : namePair.status === 'added' ? 'sheet-diff-add' : ''}${linkCls(namePair.curr?.id ?? namePair.base?.id)}`}
              data-entry-id={namePair.curr?.id ?? namePair.base?.id}
            >
              <DiffText
                value={(namePair.curr?.fields.value ?? '').trim()}
                baseValue={(namePair.base?.fields.value ?? '').trim()}
                comparing={comparing && namePair.status === 'changed'}
              />
              {namePair.status === 'removed' ? (namePair.base?.fields.value ?? '').trim() : null}
            </h1>
          ) : null}

          {metaPairs.length > 0 ? (
            <div className="sheet-meta">
              {metaPairs.map((pair) => {
                const active = pair.curr ?? pair.base!;
                const label = (active.fields.label ?? '').trim();
                const val = (pair.curr?.fields.value ?? '').trim();
                const baseVal = (pair.base?.fields.value ?? '').trim();
                const statusCls =
                  pair.status === 'added'
                    ? 'is-added'
                    : pair.status === 'removed'
                      ? 'is-removed'
                      : '';
                return (
                  <span
                    key={pair.id}
                    data-entry-id={active.id}
                    className={`sheet-meta-item ${statusCls}${linkCls(active.id)}`}
                  >
                    {label ? <span className="sheet-meta-label">{label}：</span> : null}
                    {pair.status === 'removed' ? (
                      <span>{baseVal}</span>
                    ) : (
                      <DiffText
                        value={val}
                        baseValue={baseVal}
                        comparing={comparing && pair.status === 'changed'}
                      />
                    )}
                  </span>
                );
              })}
            </div>
          ) : null}
        </header>
      ) : null}

      {visibleSections.map(({ moduleKey, pairs }) => {
        const def = getModuleDef(moduleKey);
        return (
          <section key={moduleKey} className="sheet-section" data-module-key={moduleKey}>
            <h2 className="sheet-section-title">{def.label}</h2>

            <div className="sheet-entries">
              {pairs.map((pair) => {
                const entry = pair.curr ?? pair.base!;
                const f = pair.curr?.fields ?? pair.base!.fields;
                const bf = pair.base?.fields;
                const isChanged = comparing && pair.status === 'changed';
                const statusClass =
                  (pair.status === 'added'
                    ? 'is-added'
                    : pair.status === 'removed'
                      ? 'is-removed'
                      : '') + linkCls(entry.id);

                if (moduleKey === 'education') {
                  const school = (f.school ?? '').trim();
                  const major = (f.major ?? '').trim();
                  const period = (f.period ?? '').trim();
                  const gpa = (f.gpa ?? '').trim();
                  const courses = (f.courses ?? '').trim();
                  const bSchool = (bf?.school ?? '').trim();
                  const bMajor = (bf?.major ?? '').trim();
                  const bPeriod = (bf?.period ?? '').trim();
                  const bGpa = (bf?.gpa ?? '').trim();
                  const bCourses = (bf?.courses ?? '').trim();
                  return (
                    <div
                      key={pair.id}
                      data-entry-id={entry.id}
                      className={`sheet-entry ${statusClass}`}
                    >
                      {school || major || period || bSchool || bMajor || bPeriod ? (
                        <div className="sheet-row-head">
                          <div className="sheet-row-left">
                            {school || bSchool ? (
                              <strong className="sheet-primary">
                                <DiffText value={school} baseValue={bSchool} comparing={isChanged} />
                              </strong>
                            ) : null}
                            {major || bMajor ? (
                              <span className="sheet-secondary">
                                <DiffText value={major} baseValue={bMajor} comparing={isChanged} />
                              </span>
                            ) : null}
                          </div>
                          {period || bPeriod ? (
                            <span className="sheet-period">
                              <DiffText value={period} baseValue={bPeriod} comparing={isChanged} />
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {gpa || bGpa ? (
                        <div className="sheet-subline">
                          <span className="sheet-field-label">GPA / 排名：</span>
                          <DiffText value={gpa} baseValue={bGpa} comparing={isChanged} />
                        </div>
                      ) : null}
                      {courses || bCourses ? (
                        <div className="sheet-subline">
                          <span className="sheet-field-label">主修与荣誉：</span>
                          <DiffText value={courses} baseValue={bCourses} comparing={isChanged} />
                        </div>
                      ) : null}
                    </div>
                  );
                }

                if (moduleKey === 'skills') {
                  const group = (f.group ?? '').trim();
                  const items = (f.items ?? '').trim().replace(/\n+/g, '、');
                  const baseGroup = (bf?.group ?? '').trim();
                  const baseItems = (bf?.items ?? '').trim().replace(/\n+/g, '、');
                  return (
                    <div
                      key={pair.id}
                      data-entry-id={entry.id}
                      className={`sheet-skill-row ${statusClass}`}
                    >
                      {group || baseGroup ? (
                        <strong className="sheet-skill-group">
                          <DiffText value={group} baseValue={baseGroup} comparing={isChanged} />：
                        </strong>
                      ) : null}
                      <span>
                        <DiffText value={items} baseValue={baseItems} comparing={isChanged} />
                      </span>
                    </div>
                  );
                }

                if (moduleKey === 'internship') {
                  const company = (f.company ?? '').trim();
                  const role = (f.role ?? '').trim();
                  const period = (f.period ?? '').trim();
                  const bCompany = (bf?.company ?? '').trim();
                  const bRole = (bf?.role ?? '').trim();
                  const bPeriod = (bf?.period ?? '').trim();
                  return (
                    <div
                      key={pair.id}
                      data-entry-id={entry.id}
                      className={`sheet-entry ${statusClass}`}
                    >
                      {company || role || period || bCompany || bRole || bPeriod ? (
                        <div className="sheet-row-head">
                          <div className="sheet-row-left">
                            {company || bCompany ? (
                              <strong className="sheet-primary">
                                <DiffText value={company} baseValue={bCompany} comparing={isChanged} />
                              </strong>
                            ) : null}
                            {role || bRole ? (
                              <span className="sheet-secondary">
                                <DiffText value={role} baseValue={bRole} comparing={isChanged} />
                              </span>
                            ) : null}
                          </div>
                          {period || bPeriod ? (
                            <span className="sheet-period">
                              <DiffText value={period} baseValue={bPeriod} comparing={isChanged} />
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      <DiffBullets
                        currentRaw={pair.curr?.fields.highlights}
                        baseRaw={pair.base?.fields.highlights}
                        comparing={comparing}
                        entryStatus={pair.status}
                      />
                    </div>
                  );
                }

                if (moduleKey === 'project') {
                  const name = (f.name ?? '').trim();
                  const period = (f.period ?? '').trim();
                  const role = (f.role ?? '').trim();
                  const stack = (f.stack ?? '').trim();
                  const desc = (f.description ?? '').trim();
                  const bName = (bf?.name ?? '').trim();
                  const bPeriod = (bf?.period ?? '').trim();
                  const bRole = (bf?.role ?? '').trim();
                  const bStack = (bf?.stack ?? '').trim();
                  const bDesc = (bf?.description ?? '').trim();
                  return (
                    <div
                      key={pair.id}
                      data-entry-id={entry.id}
                      className={`sheet-entry ${statusClass}`}
                    >
                      {name || role || period || bName || bRole || bPeriod ? (
                        <div className="sheet-row-head">
                          <div className="sheet-row-left">
                            {name || bName ? (
                              <strong className="sheet-primary">
                                <DiffText value={name} baseValue={bName} comparing={isChanged} />
                              </strong>
                            ) : null}
                            {role || bRole ? (
                              <span className="sheet-secondary">
                                <DiffText value={role} baseValue={bRole} comparing={isChanged} />
                              </span>
                            ) : null}
                          </div>
                          {period || bPeriod ? (
                            <span className="sheet-period">
                              <DiffText value={period} baseValue={bPeriod} comparing={isChanged} />
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {stack || bStack ? (
                        <div className="sheet-stack">
                          <span className="sheet-field-label">技术栈：</span>
                          <DiffText value={stack} baseValue={bStack} comparing={isChanged} />
                        </div>
                      ) : null}
                      {desc || bDesc ? (
                        <p className="sheet-desc">
                          <DiffText value={desc} baseValue={bDesc} comparing={isChanged} />
                        </p>
                      ) : null}
                      <DiffBullets
                        currentRaw={pair.curr?.fields.highlights}
                        baseRaw={pair.base?.fields.highlights}
                        comparing={comparing}
                        entryStatus={pair.status}
                      />
                    </div>
                  );
                }

                // summary / extras / pool / custom：纯内容
                const content = (f.content ?? '').trim();
                const baseContent = (bf?.content ?? '').trim();
                return (
                  <div
                    key={pair.id}
                    data-entry-id={entry.id}
                    className={`sheet-entry ${statusClass}`}
                  >
                    <p className="sheet-desc" style={{ whiteSpace: 'pre-line' }}>
                      <DiffText value={content} baseValue={baseContent} comparing={isChanged} />
                    </p>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
