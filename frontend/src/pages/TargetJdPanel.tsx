import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowUpRight, Pencil, Target, Trash2, X } from 'lucide-react';
import { mergeTargetJdBody, parseTargetJdContent, summarizeTargetJd } from '../domain/targetJd';
import { TargetJd } from '../types';

interface TargetJdPanelProps {
  targetJds: TargetJd[];
  activeJdId: string;
  onSelectJd: (id: string) => void;
  onUpdateJdContent: (jdId: string, contentMd: string) => void;
  onDeleteJd: (jdId: string) => void;
  onOpenImportAsset: (assetType: '目标JD') => void;
}

interface JdCardView {
  jd: TargetJd;
  headline: string;
  meta: ReturnType<typeof parseTargetJdContent>['meta'];
  bodyMd: string;
  snippet: string;
}

function toCardView(jd: TargetJd): JdCardView {
  const parsed = parseTargetJdContent(jd.contentMd);
  const headline = parsed.meta.headline || jd.title;
  let snippet = summarizeTargetJd(parsed.bodyMd).replace(/^岗位[:：]\s*/u, '');
  for (const candidate of [headline, headline.replace(/（[^）]*）/gu, '').trim()]) {
    if (candidate && snippet.startsWith(candidate)) {
      snippet = snippet.slice(candidate.length).replace(/^[\s：:·\-—]+/u, '');
      break;
    }
  }
  return {
    jd,
    headline,
    meta: parsed.meta,
    bodyMd: parsed.bodyMd,
    snippet,
  };
}

export function TargetJdPanel({
  targetJds,
  activeJdId,
  onSelectJd,
  onUpdateJdContent,
  onDeleteJd,
  onOpenImportAsset,
}: TargetJdPanelProps) {
  const cards = useMemo(() => targetJds.map(toCardView), [targetJds]);
  const [openJdId, setOpenJdId] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const openCard = cards.find((card) => card.jd.id === openJdId) ?? null;

  useEffect(() => {
    if (openJdId && !cards.some((card) => card.jd.id === openJdId)) {
      setOpenJdId('');
      setEditing(false);
    }
  }, [cards, openJdId]);

  useEffect(() => {
    if (!openCard) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenJdId('');
        setEditing(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openCard]);

  const closeDetail = () => {
    setOpenJdId('');
    setEditing(false);
  };

  const startEdit = () => {
    if (!openCard) return;
    setDraft(openCard.jd.contentMd);
    setEditing(true);
  };

  const saveEdit = () => {
    if (!openCard) return;
    onUpdateJdContent(openCard.jd.id, draft.trim() ? draft : openCard.jd.contentMd);
    setEditing(false);
  };

  if (targetJds.length === 0) {
    return (
      <div className="page-container">
        <div className="page-inner">
          <div className="empty-state">
            <span>暂无目标 JD</span>
            <button type="button" className="btn btn-primary" onClick={() => onOpenImportAsset('目标JD')}>
              导入 JD
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="jd-board">
        {cards.map(({ jd, headline, meta, snippet }) => {
          const isActive = jd.id === activeJdId;
          const subParts = [meta.company, meta.city, meta.deadline ? `截止 ${meta.deadline}` : ''].filter(Boolean);
          return (
            <article
              key={jd.id}
              className={`jd-card ${isActive ? 'is-active' : ''}`}
              onClick={() => setOpenJdId(jd.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setOpenJdId(jd.id);
                }
              }}
              role="button"
              tabIndex={0}
              aria-label={`查看目标 JD：${jd.title}`}
            >
              <div className="jd-card-kickers">
                <span className="chip chip-accent">{jd.jobRole}</span>
                {isActive ? <span className="chip chip-success">当前目标</span> : null}
                {meta.batch ? <span className="jd-card-tag">{meta.batch}</span> : null}
              </div>
              <h3 className="jd-card-title">{headline}</h3>
              {subParts.length > 0 ? (
                <p className="jd-card-sub">
                  {subParts.map((part) => (
                    <span key={part}>{part}</span>
                  ))}
                </p>
              ) : null}
              <p className="jd-card-snippet">{snippet || '暂无岗位描述，点开可编辑补全'}</p>
              <div className="jd-card-foot">
                <span className="jd-card-hint">查看详情 · 岗位描述</span>
                {!isActive ? (
                  <button
                    type="button"
                    className="btn btn-compact btn-ghost"
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectJd(jd.id);
                    }}
                  >
                    <Target size={12} aria-hidden="true" />
                    <span>设为目标</span>
                  </button>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>

      {openCard ? (
        <div
          className="modal-scrim"
          role="dialog"
          aria-modal="true"
          aria-label={`目标 JD：${openCard.jd.title}`}
          onClick={closeDetail}
        >
          <div className="modal-dialog jd-detail-dialog" onClick={(event) => event.stopPropagation()}>
            <header className="modal-header">
              <div className="jd-detail-heading">
                <div className="jd-card-kickers">
                  <span className="chip chip-accent">{openCard.jd.jobRole}</span>
                  {openCard.jd.id === activeJdId ? <span className="chip chip-success">当前目标</span> : null}
                  {openCard.meta.batch ? <span className="jd-card-tag">{openCard.meta.batch}</span> : null}
                </div>
                <h2>{openCard.headline}</h2>
                <div className="jd-detail-meta">
                  {openCard.meta.company ? <span>{openCard.meta.company}</span> : null}
                  {openCard.meta.city ? <span>{openCard.meta.city}</span> : null}
                  {openCard.meta.education ? <span>{openCard.meta.education}</span> : null}
                  {openCard.meta.salary ? <span>{openCard.meta.salary}</span> : null}
                  {openCard.meta.deadline ? <span>截止 {openCard.meta.deadline}</span> : null}
                  {openCard.meta.sourceUrl ? (
                    <a href={openCard.meta.sourceUrl} target="_blank" rel="noreferrer">
                      {openCard.meta.sourceLabel || '原始来源'}
                      <ArrowUpRight size={11} aria-hidden="true" />
                    </a>
                  ) : null}
                </div>
              </div>
              <button type="button" className="btn btn-ghost btn-icon-only" onClick={closeDetail} aria-label="关闭">
                <X size={15} aria-hidden="true" />
              </button>
            </header>

            <div className="modal-body jd-detail-body">
              {editing ? (
                <textarea
                  className="textarea jd-detail-textarea"
                  rows={18}
                  aria-label="编辑目标 JD 正文"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                />
              ) : openCard.bodyMd.trim() ? (
                <div className="md-prose jd-detail-prose">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{openCard.bodyMd}</ReactMarkdown>
                </div>
              ) : (
                <p className="jd-detail-empty">该目标 JD 暂无岗位描述，点击「编辑」补充正文。</p>
              )}
            </div>

            <footer className="modal-footer">
              <div className="toolbar-group">
                {editing ? (
                  <>
                    <button type="button" className="btn btn-primary" onClick={saveEdit}>
                      保存
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)}>
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    {openCard.jd.id !== activeJdId ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => {
                          onSelectJd(openCard.jd.id);
                          closeDetail();
                        }}
                      >
                        <Target size={13} aria-hidden="true" />
                        <span>设为目标</span>
                      </button>
                    ) : (
                      <span className="meta-mono">当前诊断即以此 JD 为靶向</span>
                    )}
                    <button type="button" className="btn btn-ghost" onClick={startEdit}>
                      <Pencil size={13} aria-hidden="true" />
                      <span>编辑</span>
                    </button>
                  </>
                )}
              </div>
              <button
                type="button"
                className="btn btn-ghost jd-detail-delete"
                onClick={() => {
                  onDeleteJd(openCard.jd.id);
                  closeDetail();
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>删除</span>
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </>
  );
}
