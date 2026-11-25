import { useState } from 'react';
import { Check, Pencil, RotateCcw, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { fieldDiffView, inlineRow, type DiffChunk } from '../domain/diff';
import { normalizePlaceholders, parseBulletItems } from '../domain/resumeModules';
import { DiffSuggestion } from '../types';

interface DiffViewerCardProps {
  suggestion: DiffSuggestion;
  useExemplarRag: boolean;
  onAccept: (suggestionId: string) => void;
  onEdit: (suggestionId: string, values: Record<string, string>) => void;
  onReject: (suggestionId: string) => void;
  /** 悬停卡片时通知工作台联动高亮左侧结构化条目与中间预览条目 */
  onHoverTarget?: (itemId: string | null) => void;
  /** 常驻助手「经历深挖」整理出的草稿，作为微调初值注入 */
  assistantDraft?: string;
  draftFieldKey?: string;
  /** 当前版本该条目的真实字段值，已决策条目再次微调时以此为初值 */
  currentValues?: Record<string, string>;
  /** 折叠亮点行展开后的内嵌态：模块与条目名已由外层给出，这里只保留决策控件 */
  embedded?: boolean;
  /** 项目/实习子卡片已统一展示模范切片与面试风险时，隐藏单条亮点内部的重复区块 */
  hideEntryContext?: boolean;
}

function MarkedText({ text }: { text: string }) {
  const parts = normalizePlaceholders(text).split(/(\[待补充真实数值\])/g);
  return (
    <>
      {parts.map((part, i) =>
        part === '[待补充真实数值]' ? (
          <mark key={i} className="placeholder-mark">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

function InlineRow({ chunks, side }: { chunks: DiffChunk[]; side: 'del' | 'add' }) {
  const row = inlineRow(chunks, side);
  const isEmpty = row.every((c) => c.kind === 'same' && !c.text.trim());
  return (
    <div className={`diff-row is-${side}`}>
      <span className="diff-sign">{side === 'del' ? '-' : '+'}</span>
      <span>
        {isEmpty ? <em className="meta-mono">（原字段为空）</em> : null}
        {row.map((chunk, i) =>
          chunk.kind === 'same' ? (
            <span key={i}>
              <MarkedText text={chunk.text} />
            </span>
          ) : (
            <span key={i} className={`diff-mark is-${chunk.kind}`}>
              <MarkedText text={chunk.text} />
            </span>
          ),
        )}
      </span>
    </div>
  );
}

function FieldDiffBlock({ original, suggested }: { original: string; suggested: string }) {
  const view = fieldDiffView(original, suggested);

  if (view.mode === 'lines') {
    const rows: Array<{ text: string; kind: DiffChunk['kind'] }> = [];
    for (const chunk of view.chunks) {
      if (chunk.kind === 'same') continue;
      for (const line of chunk.text.replace(/\n$/, '').split('\n')) {
        if (line.trim()) rows.push({ text: line, kind: chunk.kind });
      }
    }
    return (
      <div className="diff-block">
        {rows.map((row, i) => (
          <div
            key={i}
            className={`diff-row ${row.kind === 'del' ? 'is-del' : 'is-add'}`}
          >
            <span className="diff-sign">{row.kind === 'del' ? '-' : '+'}</span>
            <span>
              <MarkedText text={row.text || ' '} />
            </span>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="diff-block">
      <InlineRow chunks={view.chunks} side="del" />
      <InlineRow chunks={view.chunks} side="add" />
    </div>
  );
}

export function DiffViewerCard({
  suggestion,
  useExemplarRag,
  onAccept,
  onEdit,
  onReject,
  onHoverTarget,
  assistantDraft,
  draftFieldKey,
  currentValues,
  embedded,
  hideEntryContext,
}: DiffViewerCardProps) {
  const [editing, setEditing] = useState(false);
  const resolved = suggestion.status !== 'pending';
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const patch of suggestion.fieldPatches) {
      let live: string | undefined;
      if (resolved && currentValues?.[patch.fieldKey] !== undefined) {
        if (typeof patch.bulletIndex === 'number' && patch.bulletIndex >= 0) {
          live = parseBulletItems(currentValues[patch.fieldKey])[patch.bulletIndex];
        } else {
          live = currentValues[patch.fieldKey];
        }
      }
      init[patch.fieldKey] = live ?? patch.suggestedValue;
    }
    if (!resolved && suggestion.editedValues) Object.assign(init, suggestion.editedValues);
    return init;
  });

  const firstPatch = suggestion.fieldPatches[0];
  const startEdit = () => {
    if (assistantDraft && draftFieldKey && firstPatch?.fieldKey === draftFieldKey) {
      setDrafts((prev) => ({ ...prev, [draftFieldKey]: assistantDraft }));
    }
    setEditing(true);
  };

  return (
    <article
      className={`diff-entry ${resolved ? 'is-muted' : ''}`}
      onMouseEnter={() => onHoverTarget?.(suggestion.itemId)}
      onMouseLeave={() => onHoverTarget?.(null)}
    >
      {!embedded || suggestion.status !== 'pending' ? (
        <div className="diff-entry-top">
          {!embedded ? (
            <div className="toolbar-group">
              <span className="diff-section-name">
                {suggestion.moduleLabel} / {suggestion.itemTitle || '未命名条目'}
              </span>
              <span className="meta-mono">
                定位 {suggestion.moduleKey} · {suggestion.itemId}
              </span>
            </div>
          ) : null}
          {suggestion.status === 'accepted' ? <span className="chip chip-success">已采纳</span> : null}
          {suggestion.status === 'edited' ? <span className="chip chip-success">微调后采纳</span> : null}
          {suggestion.status === 'rejected' ? <span className="chip">已拒绝</span> : null}
          {resolved && suggestion.status !== 'rejected' ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setEditing((v) => !v)}
              aria-expanded={editing}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{editing ? '收起' : '再次微调'}</span>
            </button>
          ) : null}
          {!embedded && resolved === false && useExemplarRag && suggestion.exemplarRefs.length ? (
            <span className="chip chip-accent">参考：{suggestion.exemplarRefs[0].title}</span>
          ) : null}
        </div>
      ) : null}

      {suggestion.fieldPatches.length === 0 ? (
        <div className="kv-line">
          <span className="kv-key">建议</span>
          <span>
            <MarkedText text={suggestion.suggestedMd} />
          </span>
        </div>
      ) : null}

      {suggestion.fieldPatches.map((patch) => (
        <div key={patch.fieldKey} className="patch-block">
          {editing ? (
            <div className="field-group">
              <label className="field-label" htmlFor={`${suggestion.id}-${patch.fieldKey}`}>
                {patch.fieldLabel}
              </label>
              <textarea
                id={`${suggestion.id}-${patch.fieldKey}`}
                className="textarea"
                rows={4}
                value={drafts[patch.fieldKey] ?? ''}
                onChange={(e) => setDrafts((prev) => ({ ...prev, [patch.fieldKey]: e.target.value }))}
              />
            </div>
          ) : (
            <>
              <span className="field-label">{patch.fieldLabel}</span>
              <FieldDiffBlock original={patch.originalValue} suggested={patch.suggestedValue} />
            </>
          )}
        </div>
      ))}

      {suggestion.reasons.length ? (
        <div className="kv-line">
          <span className="kv-key">修改理由</span>
          <span>{suggestion.reasons.join(' ')}</span>
        </div>
      ) : null}

      {!hideEntryContext && useExemplarRag && suggestion.exemplarRefs.length ? (
        <div className="trace-grid">
          {suggestion.exemplarRefs.map((ref) => (
            <div key={ref.id} className="trace-block">
              <span className="kv-key">模范切片</span>
              <p className="meta-mono">{ref.title}</p>
              <div className="trace-md">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{ref.excerpt}</ReactMarkdown>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {!hideEntryContext && suggestion.riskWarnings.length ? (
        <div className="risk-banner">
          <span className="kv-key">面试风险</span>
          <span>{suggestion.riskWarnings.join(' ')}</span>
        </div>
      ) : null}

      {editing ? (
        <div className="action-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              onEdit(suggestion.id, drafts);
              setEditing(false);
            }}
          >
            <Check size={14} aria-hidden="true" />
            <span>确认微调并生成新版本</span>
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)}>
            取消
          </button>
        </div>
      ) : !resolved ? (
        <div className="action-row">
          <button type="button" className="btn btn-primary" onClick={() => onAccept(suggestion.id)}>
            <Check size={14} aria-hidden="true" />
            <span>采纳修改</span>
          </button>
          <button type="button" className="btn" onClick={startEdit}>
            <Pencil size={13} aria-hidden="true" />
            <span>微调后采纳</span>
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => onReject(suggestion.id)}>
            <X size={14} aria-hidden="true" />
            <span>拒绝</span>
          </button>
        </div>
      ) : null}
    </article>
  );
}
