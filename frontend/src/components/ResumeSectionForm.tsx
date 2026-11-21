import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, SlidersHorizontal, Trash2, X } from 'lucide-react';
import {
  CORE_MODULE_ORDER,
  CORE_MODULES,
  POOL_MODULE_ORDER,
  POOL_MODULES,
  addEntry,
  getModuleDef,
  isCustomModuleKey,
  isModuleEnabled,
  makeCustomModuleKey,
  moveEntry,
  orderedEnabledStates,
  removeEntry,
  removeModule,
  setEntryField,
  setModuleEnabled,
} from '../domain/resumeModules';
import { ResumeModules } from '../types';

interface ResumeSectionFormProps {
  modules: ResumeModules;
  onChange: (next: ResumeModules) => void;
  touchedItemIds?: string[];
  highlightedItemId?: string | null;
  flashedItemId?: string | null;
}

/** 将换行字符串拆成可编辑的子点数组（保留空行以支持“新增空子点”后立即输入） */
function toEditableBullets(raw: string): string[] {
  if (!raw) return [''];
  return raw.split('\n').map((l) => l.replace(/^[-•*]\s*/, ''));
}

function fromEditableBullets(items: string[]): string {
  return items.join('\n');
}

export function ResumeSectionForm({
  modules,
  onChange,
  touchedItemIds = [],
  highlightedItemId = null,
  flashedItemId = null,
}: ResumeSectionFormProps) {
  const [customLabel, setCustomLabel] = useState('');
  const [managerOpen, setManagerOpen] = useState(false);
  const managerRef = useRef<HTMLDivElement>(null);
  const formRootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!highlightedItemId || !formRootRef.current) return;
    const target = formRootRef.current.querySelector<HTMLElement>(
      `[data-editor-entry-id="${CSS.escape(highlightedItemId)}"]`,
    );
    target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [highlightedItemId]);

  const coreKeys = CORE_MODULE_ORDER.map((k) => CORE_MODULES.find((d) => d.key === k)!);
  const poolKeys = POOL_MODULE_ORDER.map((k) => POOL_MODULES.find((d) => d.key === k)!);
  const customStates = modules.modules.filter((m) => isCustomModuleKey(m.moduleKey));
  const ordered = orderedEnabledStates(modules);
  const touched = new Set(touchedItemIds);

  useEffect(() => {
    if (!managerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (managerRef.current && !managerRef.current.contains(e.target as Node)) {
        setManagerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setManagerOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [managerOpen]);

  const scrollToModule = (moduleKey: string) => {
    const el = document.querySelector<HTMLElement>(
      `[data-editor-module="${CSS.escape(moduleKey)}"]`,
    );
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleAddCustom = () => {
    const label = customLabel.trim();
    if (!label) return;
    const key = makeCustomModuleKey(label);
    onChange(setModuleEnabled(modules, key, true));
    setCustomLabel('');
    window.requestAnimationFrame(() => scrollToModule(key));
  };

  return (
    <div className="module-editor" ref={formRootRef}>
      <div className="module-nav-bar" aria-label="简历模块导航与管理">
        <nav className="module-anchor-strip" aria-label="已启用模块快速跳转">
          {ordered.map((state) => {
            const def = getModuleDef(state.moduleKey);
            return (
              <button
                key={state.moduleKey}
                type="button"
                className="module-anchor-btn"
                onClick={() => scrollToModule(state.moduleKey)}
              >
                {def.label}
              </button>
            );
          })}
        </nav>

        <div className="module-manager-wrap" ref={managerRef}>
          <button
            type="button"
            className={`btn btn-ghost module-manager-btn ${managerOpen ? 'is-open' : ''}`}
            aria-expanded={managerOpen}
            aria-haspopup="dialog"
            onClick={() => setManagerOpen((v) => !v)}
          >
            <SlidersHorizontal size={13} aria-hidden="true" />
            <span>管理模块</span>
          </button>

          {managerOpen ? (
            <div className="module-popover" role="dialog" aria-label="管理简历模块">
              <div className="module-popover-body">
                <div className="module-popover-group">
                  <span className="module-popover-heading">常用模块</span>
                  <div className="module-check-grid">
                    {coreKeys.map((def) => {
                      const on = isModuleEnabled(modules, def.key);
                      return (
                        <button
                          key={def.key}
                          type="button"
                          className={`module-check-row ${on ? 'is-on' : ''}`}
                          aria-pressed={on}
                          onClick={() => onChange(setModuleEnabled(modules, def.key, !on))}
                        >
                          <span>{def.label}</span>
                          <span className={`switch-track ${on ? 'is-on' : ''}`}>
                            <span className="switch-thumb" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="module-popover-group">
                  <span className="module-popover-heading">扩展模块</span>
                  <div className="module-check-grid">
                    {poolKeys.map((def) => {
                      const on = isModuleEnabled(modules, def.key);
                      return (
                        <button
                          key={def.key}
                          type="button"
                          className={`module-check-row ${on ? 'is-on' : ''}`}
                          aria-pressed={on}
                          onClick={() => onChange(setModuleEnabled(modules, def.key, !on))}
                        >
                          <span>{def.label}</span>
                          <span className={`switch-track ${on ? 'is-on' : ''}`}>
                            <span className="switch-thumb" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {customStates.length > 0 ? (
                  <div className="module-popover-group">
                    <span className="module-popover-heading">自定义模块</span>
                    <div className="module-custom-list">
                      {customStates.map((state) => {
                        const label = getModuleDef(state.moduleKey).label;
                        return (
                          <div key={state.moduleKey} className="module-custom-item">
                            <button
                              type="button"
                              className={`module-check-row ${state.enabled ? 'is-on' : ''}`}
                              aria-pressed={state.enabled}
                              onClick={() =>
                                onChange(setModuleEnabled(modules, state.moduleKey, !state.enabled))
                              }
                            >
                              <span>{label}</span>
                              <span className={`switch-track ${state.enabled ? 'is-on' : ''}`}>
                                <span className="switch-thumb" />
                              </span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon-only"
                              style={{ height: 28, width: 28 }}
                              aria-label={`删除自定义模块 ${label}`}
                              onClick={() => onChange(removeModule(modules, state.moduleKey))}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="module-popover-add">
                <input
                  id="custom-module-name"
                  aria-label="自定义模块名称"
                  className="input"
                  style={{ height: 32, flex: 1 }}
                  placeholder="新增自定义模块，如 竞赛经历"
                  value={customLabel}
                  onChange={(e) => setCustomLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddCustom();
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ height: 32 }}
                  onClick={handleAddCustom}
                  disabled={!customLabel.trim()}
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>添加</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {ordered.map((state) => {
        const def = getModuleDef(state.moduleKey);
        const isBasic = state.moduleKey === 'basic_info';
        const isSingleContentOnly = def.fields.length === 1 && def.fields[0].key === 'content';

        return (
          <section
            key={state.moduleKey}
            className="module-card"
            data-editor-module={state.moduleKey}
            aria-label={def.label}
          >
            <header className="module-head">
              <div className="toolbar-group" style={{ width: '100%', justifyContent: 'space-between' }}>
                <div className="toolbar-group">
                  <span className="module-title">{def.label}</span>
                  {def.multiple ? <span className="meta-mono">{state.entries.length} 项</span> : null}
                </div>
                <div className="toolbar-group">
                  {def.multiple ? (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => onChange(addEntry(modules, state.moduleKey))}
                    >
                      <Plus size={13} aria-hidden="true" />
                      <span>添加{def.entryLabel}</span>
                    </button>
                  ) : null}
                  {isCustomModuleKey(state.moduleKey) ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon-only"
                      aria-label={`删除自定义模块 ${def.label}`}
                      onClick={() => onChange(removeModule(modules, state.moduleKey))}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </div>
            </header>

            {state.entries.length === 0 ? (
              <div className="empty-state">
                <button type="button" className="btn" onClick={() => onChange(addEntry(modules, state.moduleKey))}>
                  <Plus size={13} aria-hidden="true" />
                  <span>添加{def.entryLabel}</span>
                </button>
              </div>
            ) : null}

            {/* 基础信息：紧凑「标题 + 内容」行，可随时增删排序 */}
            {isBasic && state.entries.length > 0 ? (
              <div className="basic-info-list">
                {state.entries.map((entry, index) => (
                  <div
                    key={entry.id}
                    data-editor-entry-id={entry.id}
                    className={`basic-info-row ${highlightedItemId === entry.id ? 'is-target-lit' : ''} ${
                      flashedItemId === entry.id ? 'is-applied-flash' : ''
                    }`}
                  >
                    <input
                      className="input"
                      style={{ width: 120, flexShrink: 0 }}
                      aria-label={`信息标题 #${index + 1}`}
                      placeholder="标题"
                      value={entry.fields.label ?? ''}
                      onChange={(e) =>
                        onChange(setEntryField(modules, 'basic_info', entry.id, 'label', e.target.value))
                      }
                    />
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      aria-label={`信息内容 #${index + 1}`}
                      placeholder="内容（留空不占位）"
                      value={entry.fields.value ?? ''}
                      onChange={(e) =>
                        onChange(setEntryField(modules, 'basic_info', entry.id, 'value', e.target.value))
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon-only"
                      aria-label="删除信息项"
                      onClick={() => onChange(removeEntry(modules, 'basic_info', entry.id))}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {/* 其他模块条目卡片 */}
            {!isBasic &&
              state.entries.map((entry, index) => (
                <article
                  key={entry.id}
                  data-editor-entry-id={entry.id}
                  className={`entry-card ${touched.has(entry.id) ? 'is-flagged' : ''} ${
                    highlightedItemId === entry.id ? 'is-target-lit' : ''
                  } ${flashedItemId === entry.id ? 'is-applied-flash' : ''}`}
                >
                  {def.multiple || touched.has(entry.id) ? (
                    <div className="entry-head">
                      <span className="entry-index">#{index + 1}</span>
                      {!isSingleContentOnly ? (
                        <span className="diff-section-name">{entry.title || def.entryLabel}</span>
                      ) : null}
                      {touched.has(entry.id) ? <span className="chip chip-warn">待决策建议</span> : null}
                      <div className="toolbar-group" style={{ marginLeft: 'auto' }}>
                        {def.multiple && state.entries.length > 1 ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon-only"
                              aria-label="上移"
                              disabled={index === 0}
                              onClick={() => onChange(moveEntry(modules, state.moduleKey, entry.id, -1))}
                            >
                              <ArrowUp size={13} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon-only"
                              aria-label="下移"
                              disabled={index === state.entries.length - 1}
                              onClick={() => onChange(moveEntry(modules, state.moduleKey, entry.id, 1))}
                            >
                              <ArrowDown size={13} aria-hidden="true" />
                            </button>
                          </>
                        ) : null}
                        {def.multiple ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon-only"
                            aria-label="删除条目"
                            onClick={() => onChange(removeEntry(modules, state.moduleKey, entry.id))}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  <div className="field-grid">
                    {def.fields.map((field) => {
                      if (field.bulletList) {
                        const bullets = toEditableBullets(entry.fields[field.key] ?? '');
                        const updateBullets = (nextBullets: string[]) => {
                          onChange(
                            setEntryField(
                              modules,
                              state.moduleKey,
                              entry.id,
                              field.key,
                              fromEditableBullets(nextBullets),
                            ),
                          );
                        };
                        return (
                          <div key={field.key} className="field-group is-span">
                            <div className="diff-entry-top">
                              <span className="field-label">{field.label}</span>
                              <button
                                type="button"
                                className="btn btn-ghost"
                                style={{ height: 26, fontSize: 'var(--text-xs)' }}
                                onClick={() => updateBullets([...bullets, ''])}
                              >
                                <Plus size={12} aria-hidden="true" />
                                <span>添加子点</span>
                              </button>
                            </div>
                            <div className="bullet-list-editor">
                              {bullets.map((bullet, bIdx) => (
                                <div key={bIdx} className="bullet-row">
                                  <span className="bullet-dot" aria-hidden="true">
                                    •
                                  </span>
                                  <textarea
                                    className="textarea bullet-input"
                                    rows={2}
                                    aria-label={`${field.label} 第 ${bIdx + 1} 条`}
                                    placeholder={field.placeholder}
                                    value={bullet}
                                    onChange={(e) => {
                                      const next = [...bullets];
                                      next[bIdx] = e.target.value.replace(/\n+/g, ' ');
                                      updateBullets(next);
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-icon-only"
                                    aria-label={`删除第 ${bIdx + 1} 条子点`}
                                    onClick={() => {
                                      const next = bullets.filter((_, idx) => idx !== bIdx);
                                      updateBullets(next.length ? next : ['']);
                                    }}
                                  >
                                    <X size={13} aria-hidden="true" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={field.key}
                          className={`field-group ${field.multiline || isSingleContentOnly ? 'is-span' : ''}`}
                        >
                          {!isSingleContentOnly ? (
                            <label className="field-label" htmlFor={`${entry.id}-${field.key}`}>
                              {field.label}
                            </label>
                          ) : null}
                          {field.multiline ? (
                            <textarea
                              id={`${entry.id}-${field.key}`}
                              aria-label={field.label}
                              className="textarea"
                              rows={3}
                              placeholder={field.placeholder}
                              value={entry.fields[field.key] ?? ''}
                              onChange={(e) =>
                                onChange(
                                  setEntryField(modules, state.moduleKey, entry.id, field.key, e.target.value),
                                )
                              }
                            />
                          ) : (
                            <input
                              id={`${entry.id}-${field.key}`}
                              className="input"
                              placeholder={field.placeholder}
                              value={entry.fields[field.key] ?? ''}
                              onChange={(e) =>
                                onChange(
                                  setEntryField(modules, state.moduleKey, entry.id, field.key, e.target.value),
                                )
                              }
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </article>
              ))}
          </section>
        );
      })}
    </div>
  );
}
