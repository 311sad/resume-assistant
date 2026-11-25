import { useEffect, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { DiffViewerCard } from './DiffViewerCard';
import { DiffSuggestion, ResumeModuleKey } from '../types';

interface HighlightDraft {
  suggestionId: string;
  text: string;
  fieldKey: string;
}

interface SuggestionHighlightGroupsProps {
  suggestions: DiffSuggestion[];
  /** 简历自身的模块顺序，用于分组排序 */
  moduleOrder: ResumeModuleKey[];
  useExemplarRag: boolean;
  cardKeyPrefix: string;
  currentValuesFor: (itemId: string) => Record<string, string> | undefined;
  onAccept: (suggestionId: string) => void;
  onEdit: (suggestionId: string, values: Record<string, string>) => void;
  onReject: (suggestionId: string) => void;
  onHoverTarget: (itemId: string | null) => void;
  assistantDraft?: HighlightDraft | null;
}

const STATUS_LABEL: Record<DiffSuggestion['status'], string | null> = {
  pending: null,
  accepted: '已采纳',
  edited: '微调后采纳',
  rejected: '已拒绝',
};

/** 折叠态只展示一句修改亮点，取建议正文首行，退化为修改理由 */
function highlightBlurb(suggestion: DiffSuggestion): string {
  const source =
    suggestion.fieldPatches[0]?.suggestedValue ||
    suggestion.suggestedMd ||
    suggestion.reasons[0] ||
    '';
  const line = source
    .split('\n')
    .map((raw) => raw.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line) return '查看修改建议';
  return line.length > 58 ? `${line.slice(0, 58)}…` : line;
}

const NESTED_ENTRY_MODULES = new Set<string>(['project', 'internship']);

interface EntryBucket {
  itemId: string;
  itemTitle: string;
  items: DiffSuggestion[];
  riskWarnings: string[];
  exemplarRefs: DiffSuggestion['exemplarRefs'];
}

function groupByEntry(items: DiffSuggestion[]): EntryBucket[] {
  const buckets = new Map<string, EntryBucket>();
  for (const item of items) {
    const key = item.itemId || item.itemTitle || item.id;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        itemId: item.itemId,
        itemTitle: item.itemTitle || '未命名经历',
        items: [],
        riskWarnings: [],
        exemplarRefs: [],
      };
      buckets.set(key, bucket);
    }
    bucket.items.push(item);
    for (const warn of item.riskWarnings) {
      const text = warn.trim();
      if (text && !bucket.riskWarnings.includes(text)) bucket.riskWarnings.push(text);
    }
    for (const ref of item.exemplarRefs) {
      if (!bucket.exemplarRefs.some((r) => r.id === ref.id)) {
        bucket.exemplarRefs.push(ref);
      }
    }
  }
  return [...buckets.values()];
}

export function SuggestionHighlightGroups({
  suggestions,
  moduleOrder,
  useExemplarRag,
  cardKeyPrefix,
  currentValuesFor,
  onAccept,
  onEdit,
  onReject,
  onHoverTarget,
  assistantDraft,
}: SuggestionHighlightGroupsProps) {
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [closedGroups, setClosedGroups] = useState<string[]>([]);
  const [closedEntries, setClosedEntries] = useState<string[]>([]);

  const groups = useMemo(() => {
    const buckets = new Map<string, { key: string; label: string; items: DiffSuggestion[] }>();
    for (const item of suggestions) {
      const bucket = buckets.get(item.moduleKey);
      if (bucket) {
        bucket.items.push(item);
        continue;
      }
      buckets.set(item.moduleKey, {
        key: item.moduleKey,
        label: item.moduleLabel || item.moduleKey,
        items: [item],
      });
    }
    const rank = (key: string) => {
      const index = moduleOrder.indexOf(key as ResumeModuleKey);
      return index === -1 ? moduleOrder.length : index;
    };
    return [...buckets.values()].sort((a, b) => rank(a.key) - rank(b.key));
  }, [suggestions, moduleOrder]);

  useEffect(() => {
    if (!assistantDraft) return;
    setOpenIds((prev) => (prev.includes(assistantDraft.suggestionId) ? prev : [...prev, assistantDraft.suggestionId]));
  }, [assistantDraft]);

  const toggleItem = (id: string) => {
    setOpenIds((prev) => (prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]));
  };

  const toggleGroup = (key: string) => {
    setClosedGroups((prev) => (prev.includes(key) ? prev.filter((v) => v !== key) : [...prev, key]));
  };

  const toggleEntry = (entryKey: string) => {
    setClosedEntries((prev) => (prev.includes(entryKey) ? prev.filter((v) => v !== entryKey) : [...prev, entryKey]));
  };

  const allOpen = openIds.length === suggestions.length;

  const handleToggleAll = () => {
    setOpenIds(allOpen ? [] : suggestions.map((s) => s.id));
    setClosedGroups([]);
    setClosedEntries([]);
  };

  const renderSuggestionRow = (item: DiffSuggestion, insideEntryCard: boolean) => {
    const open = openIds.includes(item.id);
    const statusLabel = STATUS_LABEL[item.status];
    const bulletIndex = item.fieldPatches[0]?.bulletIndex;
    const rowTitle = insideEntryCard
      ? typeof bulletIndex === 'number' && bulletIndex >= 0
        ? `亮点${bulletIndex + 1}`
        : item.fieldPatches[0]?.fieldLabel || '内容修改'
      : (item.itemTitle || '未命名条目') +
        (typeof bulletIndex === 'number' && bulletIndex >= 0 ? ` · 亮点${bulletIndex + 1}` : '');

    return (
      <article
        key={item.id}
        className={`hl-item ${open ? 'is-open' : ''} ${item.status !== 'pending' ? 'is-muted' : ''}`}
        onMouseEnter={() => onHoverTarget(item.itemId)}
        onMouseLeave={() => onHoverTarget(null)}
      >
        <button
          type="button"
          className={`hl-row ${insideEntryCard ? 'is-compact-title' : ''}`}
          aria-expanded={open}
          onClick={() => toggleItem(item.id)}
        >
          <ChevronRight
            className={`hl-caret ${open ? 'is-open' : ''}`}
            size={13}
            aria-hidden="true"
          />
          <span className="hl-item-title">{rowTitle}</span>
          <span className="hl-blurb">{highlightBlurb(item)}</span>
          <span className="hl-tags">
            {!insideEntryCard && useExemplarRag && item.exemplarRefs.length ? (
              <span className="chip chip-accent">引用 {item.exemplarRefs.length}</span>
            ) : null}
            {!insideEntryCard && item.riskWarnings.length ? <span className="chip chip-warn">风险</span> : null}
            {item.fieldPatches.length > 1 ? (
              <span className="chip">{item.fieldPatches.length} 字段</span>
            ) : null}
            {statusLabel ? (
              <span className={`chip ${item.status === 'rejected' ? '' : 'chip-success'}`}>
                {statusLabel}
              </span>
            ) : null}
          </span>
        </button>

        {open ? (
          <div className="hl-detail">
            <DiffViewerCard
              key={`${item.id}@${cardKeyPrefix}`}
              suggestion={item}
              embedded
              hideEntryContext={insideEntryCard}
              useExemplarRag={useExemplarRag}
              currentValues={currentValuesFor(item.itemId)}
              onHoverTarget={onHoverTarget}
              onAccept={onAccept}
              onEdit={onEdit}
              onReject={onReject}
              assistantDraft={
                assistantDraft?.suggestionId === item.id ? assistantDraft.text : undefined
              }
              draftFieldKey={
                assistantDraft?.suggestionId === item.id ? assistantDraft.fieldKey : undefined
              }
            />
          </div>
        ) : null}
      </article>
    );
  };

  return (
    <div className="hl-groups">
      <div className="toolbar-group hl-toolbar">
        <span className="meta-mono">
          {groups.length} 个模块 · {suggestions.length} 处亮点
        </span>
        <button type="button" className="btn btn-compact btn-ghost" onClick={handleToggleAll}>
          <span>{allOpen ? '全部收起' : '全部展开'}</span>
        </button>
      </div>

      {groups.map((group) => {
        const groupOpen = !closedGroups.includes(group.key);
        const decided = group.items.filter((s) => s.status !== 'pending').length;
        const isNested = NESTED_ENTRY_MODULES.has(group.key);
        const entries = isNested ? groupByEntry(group.items) : [];

        return (
          <section key={group.key} className={`hl-group ${groupOpen ? 'is-open' : ''}`}>
            <button
              type="button"
              className="hl-group-head"
              aria-expanded={groupOpen}
              onClick={() => toggleGroup(group.key)}
            >
              <ChevronRight
                className={`hl-caret ${groupOpen ? 'is-open' : ''}`}
                size={14}
                aria-hidden="true"
              />
              <span className="hl-group-label">{group.label}</span>
              <span className="hl-group-count">
                {isNested
                  ? `${entries.length} 段经历 · ${group.items.length} 处修改`
                  : `${group.items.length} 处亮点`}
              </span>
              {decided > 0 ? (
                <span className="chip hl-group-decided">已处理 {decided}</span>
              ) : null}
            </button>

            {groupOpen ? (
              isNested ? (
                <div className="hl-entry-list">
                  {entries.map((entry) => {
                    const entryKey = `${group.key}:${entry.itemId || entry.itemTitle}`;
                    const entryOpen = !closedEntries.includes(entryKey);
                    const entryDecided = entry.items.filter((s) => s.status !== 'pending').length;
                    const showExemplars = useExemplarRag && entry.exemplarRefs.length > 0;
                    const showRisks = entry.riskWarnings.length > 0;

                    return (
                      <section
                        key={entryKey}
                        className={`hl-entry-card ${entryOpen ? 'is-open' : ''}`}
                        onMouseEnter={() => onHoverTarget(entry.itemId)}
                        onMouseLeave={() => onHoverTarget(null)}
                      >
                        <button
                          type="button"
                          className="hl-entry-head"
                          aria-expanded={entryOpen}
                          onClick={() => toggleEntry(entryKey)}
                        >
                          <ChevronRight
                            className={`hl-caret ${entryOpen ? 'is-open' : ''}`}
                            size={13}
                            aria-hidden="true"
                          />
                          <span className="hl-entry-title">{entry.itemTitle}</span>
                          <span className="hl-group-count">{entry.items.length} 处修改</span>
                          <span className="hl-tags hl-group-decided">
                            {showExemplars ? (
                              <span className="chip chip-accent">模范 {entry.exemplarRefs.length}</span>
                            ) : null}
                            {showRisks ? <span className="chip chip-warn">风险</span> : null}
                            {entryDecided > 0 ? (
                              <span className="chip chip-success">
                                已处理 {entryDecided}/{entry.items.length}
                              </span>
                            ) : null}
                          </span>
                        </button>

                        {entryOpen ? (
                          <div className="hl-entry-body">
                            <div className="hl-entry-items">
                              {entry.items.map((item) => renderSuggestionRow(item, true))}
                            </div>

                            {showRisks || showExemplars ? (
                              <div className="hl-entry-context">
                                {showRisks ? (
                                  <div className="risk-banner">
                                    <span className="kv-key">面试风险</span>
                                    <span>{entry.riskWarnings.join(' ')}</span>
                                  </div>
                                ) : null}

                                {showExemplars ? (
                                  <div className="trace-grid">
                                    {entry.exemplarRefs.map((ref) => (
                                      <div key={ref.id} className="trace-block">
                                        <span className="kv-key">模范切片</span>
                                        <p className="meta-mono">{ref.title}</p>
                                        <div className="trace-md">
                                          <ReactMarkdown remarkPlugins={[remarkGfm]}>
                                            {ref.excerpt}
                                          </ReactMarkdown>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              ) : (
                <div className="hl-group-body">
                  {group.items.map((item) => renderSuggestionRow(item, false))}
                </div>
              )
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
