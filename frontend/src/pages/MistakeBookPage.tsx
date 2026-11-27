import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CheckCircle2, Trash2 } from 'lucide-react';
import { BaguChunk, MistakeItem } from '../types';

const FLAG_LABEL: Record<string, string> = {
  skipped: '当时跳过未作答',
  viewed_analysis: '练习中看过整块解析',
  asked_copilot: '向助手求助过',
};

function formatMistakeTime(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 将「当时作答」中按 ` / ` 或换行拼接的多轮回答拆分成可读段落 */
function splitAnswerSegments(raw: string): string[] {
  const text = (raw || '').trim();
  if (!text) return [];
  const byTurn = text
    .split(/\s+\/\s+|\n+/)
    .map((seg) => seg.trim())
    .filter(Boolean);
  return byTurn.length > 0 ? byTurn : [text];
}

interface MistakeBookPageProps {
  mistakes: MistakeItem[];
  baguChunks: BaguChunk[];
  onToggleMastery: (id: string) => void;
  onRemoveMistake: (id: string) => void;
  onAskCopilot: (mistake: MistakeItem) => void;
}

export function MistakeBookPage({
  mistakes,
  baguChunks,
  onToggleMastery,
  onRemoveMistake,
  onAskCopilot,
}: MistakeBookPageProps) {
  const [filter, setFilter] = useState<'all' | 'unmastered' | 'mastered'>('all');
  const [selectedId, setSelectedId] = useState(mistakes[0]?.id ?? '');

  const visible =
    filter === 'all' ? mistakes : mistakes.filter((m) => m.masteryStatus === filter);
  const current = visible.find((m) => m.id === selectedId) ?? visible[0];
  const liveChunk = current ? baguChunks.find((b) => b.id === current.boundBaguChunkId) : undefined;
  const snapshotStale = liveChunk ? liveChunk.contentMd !== current.baguSnapshotMd : false;

  if (mistakes.length === 0) {
    return (
      <div className="page-container view-animate">
        <div className="page-inner">
          <div className="empty-state">
            <strong>错题本为空</strong>
            <span>完成一场模拟面试并在复盘批改页勾选题目后，错题与八股溯源将沉淀在此处。</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="review-split view-animate" data-tour="mistakes">
      <aside className="pane" aria-label="错题本列表">
        <div className="pane-toolbar">
          <div className="segmented">
            <button
              type="button"
              className={`seg-item ${filter === 'all' ? 'is-active' : ''}`}
              onClick={() => setFilter('all')}
            >
              全部 ({mistakes.length})
            </button>
            <button
              type="button"
              className={`seg-item ${filter === 'unmastered' ? 'is-active' : ''}`}
              onClick={() => setFilter('unmastered')}
            >
              待攻克
            </button>
            <button
              type="button"
              className={`seg-item ${filter === 'mastered' ? 'is-active' : ''}`}
              onClick={() => setFilter('mastered')}
            >
              已掌握
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: 'auto' }}>
          {visible.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`question-nav-item ${current?.id === item.id ? 'is-active' : ''}`}
              onClick={() => setSelectedId(item.id)}
            >
              <div className="diff-entry-top">
                <span className={`chip ${item.masteryStatus === 'mastered' ? 'chip-success' : 'chip-warn'}`}>
                  {item.masteryStatus === 'mastered' ? '已掌握' : `${item.score} / ${item.maxScore}`}
                </span>
                <span className="meta-mono">{formatMistakeTime(item.createdAt)}</span>
              </div>
              <div className="mistake-nav-title" title={item.mainQuestion}>
                {item.mainQuestion}
              </div>
              <span className="meta-mono">{item.skillName}</span>
            </button>
          ))}
        </div>
      </aside>

      <section className="pane" aria-label="错题详情与溯源">
        {current ? (
          <>
            <div className="pane-toolbar">
              <div className="toolbar-group">
                <span className="chip chip-accent">{current.jobRole}</span>
                <span className="meta-mono">{current.baguSourceDoc}</span>
              </div>
              <div className="action-row">
                <button type="button" className="btn" onClick={() => onAskCopilot(current)}>
                  让助手讲透此题
                </button>
                <button
                  type="button"
                  className={`btn ${current.masteryStatus === 'mastered' ? 'btn-ghost' : 'btn-primary'}`}
                  onClick={() => onToggleMastery(current.id)}
                >
                  <CheckCircle2 size={14} aria-hidden="true" />
                  <span>{current.masteryStatus === 'mastered' ? '标为待攻克' : '标为已掌握'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon-only"
                  aria-label="移出错题本"
                  onClick={() => onRemoveMistake(current.id)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="pane-scroll">
              <div className="diff-list">
                <div className="surface-panel">
                  <span className="diff-section-name">{current.mainQuestion}</span>
                  <div className="kv-line">
                    <span className="kv-key">当时作答</span>
                    {(() => {
                      const segments = splitAnswerSegments(current.userAnswerSummary);
                      if (segments.length <= 1) {
                        return <div className="mistake-answer-body">{segments[0] ?? '无作答记录'}</div>;
                      }
                      return (
                        <div className="mistake-answer-turns">
                          {segments.map((seg, idx) => (
                            <div key={idx} className="mistake-answer-turn">
                              <span className="mistake-turn-badge">
                                {idx === 0 ? '主问作答' : `追问 ${idx}`}
                              </span>
                              <p>{seg}</p>
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                  <div className="kv-line">
                    <span className="kv-key">失分归因</span>
                    <ul className="eval-point-list is-miss">
                      {current.deductionReasons.map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="kv-line">
                    <span className="kv-key">八股整块参考</span>
                    <div className="md-compact">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{current.standardAnswerMd}</ReactMarkdown>
                    </div>
                  </div>
                  {current.practiceFlags.length > 0 ? (
                    <div className="kv-line">
                      <span className="kv-key">练习标记</span>
                      <div className="tag-row">
                        {current.practiceFlags.map((f) => (
                          <span key={f} className="chip chip-warn">
                            {FLAG_LABEL[f] ?? f}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="trace-block">
                  <div className="diff-entry-top">
                    <span className="diff-section-name">八股原文参考</span>
                    <div className="toolbar-group">
                      {!liveChunk ? (
                        <span className="chip">来源已移除，已保留快照</span>
                      ) : snapshotStale ? (
                        <span className="chip chip-warn">来源已更新，展示当时快照</span>
                      ) : null}
                      <span className="meta-mono">{current.baguSourceDoc}</span>
                    </div>
                  </div>
                  <div className="md-compact">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{current.baguSnapshotMd}</ReactMarkdown>
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
