import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { BookmarkPlus, Check, ChevronDown, ChevronUp, Download, Trash2, X } from 'lucide-react';
import { isAskedQuestion } from '../domain/interviewEngine';
import { BaguChunk, InterviewQuestionItem, InterviewRecord, InterviewSession, LinkedBaguEvalItem } from '../types';

const STATUS_LABEL: Record<InterviewSession['status'], string> = {
  in_progress: '进行中',
  completed: '待批改',
  evaluating: '批改中',
  evaluated: '已批改',
};

const PRACTICE_FLAG_LABEL: Record<string, string> = {
  skipped: '已跳过',
  viewed_analysis: '看过解析',
  asked_copilot: '求助助手',
};

const QUESTION_STYLE_LABEL: Record<string, string> = {
  project_blend: '项目×八股融合',
  bagu_scenario: '场景化八股',
  direct_original: '原题直问',
};

function getQuestionStyleLabel(q: InterviewQuestionItem): string {
  const style = q.evalResult?.questionStyle ?? q.sourceTrace.questionStyle;
  return (style && QUESTION_STYLE_LABEL[style]) || (q.questionType === 'project' ? '项目深挖' : '八股考察');
}

interface EvaluationReviewPageProps {
  records: InterviewRecord[];
  activeRecordId: string;
  onSelectRecord: (sessionId: string) => void;
  onDeleteRecord: (sessionId: string) => void;
  questions: InterviewQuestionItem[];
  baguChunks: BaguChunk[];
  session: InterviewSession | null;
  existingMistakeQuestionTitles: string[];
  onCommitMistakes: (selectedQuestionIds: string[], sourceQuestions: InterviewQuestionItem[], sourceSession: InterviewSession | null) => void;
  onAskCopilotQuestion: (questionTitle: string) => void;
  onResumeEvaluation?: (sessionId: string) => void;
  resumingEvaluation?: boolean;
}

export function EvaluationReviewPage({
  records,
  activeRecordId,
  onSelectRecord,
  onDeleteRecord,
  questions: fallbackQuestions,
  baguChunks,
  session: fallbackSession,
  existingMistakeQuestionTitles,
  onCommitMistakes,
  onAskCopilotQuestion,
  onResumeEvaluation,
  resumingEvaluation = false,
}: EvaluationReviewPageProps) {
  const activeRecord =
    records.find((r) => r.session.id === activeRecordId) ?? records[0] ?? null;
  const session = activeRecord?.session ?? fallbackSession;
  /** 未出过的计划槽位不进复盘目录、不计入判分与错题收录 */
  const questions = (activeRecord?.questions ?? fallbackQuestions).filter(isAskedQuestion);
  const [selectedQId, setSelectedQId] = useState(questions[0]?.id ?? '');
  const [checkedIds, setCheckedIds] = useState<string[]>(() =>
    questions.filter((q) => q.evalResult?.recommendMistake || q.isSkipped).map((q) => q.id),
  );
  const [userTouchedCheck, setUserTouchedCheck] = useState(false);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [expandedChunkIds, setExpandedChunkIds] = useState<string[]>([]);

  useEffect(() => {
    setExpandedChunkIds([]);
  }, [session?.id, selectedQId]);

  // 新场次或并发批改逐题回填时自动同步推荐错题，不覆盖用户手动勾选
  useEffect(() => {
    if (!userTouchedCheck) {
      setCheckedIds(questions.filter((q) => q.evalResult?.recommendMistake || q.isSkipped).map((q) => q.id));
    }
  }, [questions, userTouchedCheck]);

  useEffect(() => {
    setUserTouchedCheck(false);
    setSelectedQId(questions[0]?.id ?? '');
    setSavedNotice(false);
  }, [session?.id]);

  useEffect(() => {
    if (!confirmModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirmModalOpen(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [confirmModalOpen]);

  const selectedQ = questions.find((q) => q.id === selectedQId) ?? questions[0];

  if (!selectedQ) {
    return (
      <div className="page-container view-animate">
        <div className="page-inner">
          <div className="empty-state">
            <strong>暂无可复盘的面试记录</strong>
            <span>完成一场模拟面试并交卷后，逐题批改与双向溯源会显示在这里。</span>
          </div>
        </div>
      </div>
    );
  }

  const boundBagu = baguChunks.find((b) => b.id === selectedQ.boundBaguChunkId);
  const linkedTopics: LinkedBaguEvalItem[] =
    selectedQ.evalResult?.linkedBaguTopics && selectedQ.evalResult.linkedBaguTopics.length > 0
      ? selectedQ.evalResult.linkedBaguTopics
      : boundBagu
        ? [
            {
              chunkId: boundBagu.id,
              title: boundBagu.title,
              category: boundBagu.category,
              sourceDoc: boundBagu.sourceDoc,
              mastered: selectedQ.evalResult ? !selectedQ.isSkipped && selectedQ.evalResult.score >= 6 : undefined,
            },
          ]
        : [];

  const toggleChunkExpand = (chunkId: string) => {
    setExpandedChunkIds((prev) =>
      prev.includes(chunkId) ? prev.filter((id) => id !== chunkId) : [...prev, chunkId],
    );
  };

  const graded = questions.filter((q) => q.evalResult);
  const totalScore = graded.reduce((acc, q) => acc + (q.isSkipped ? 0 : (q.evalResult?.score ?? 0)), 0);
  const maxTotal = graded.reduce((acc, q) => acc + (q.evalResult?.maxScore ?? 10), 0);
  const normalizedScore = maxTotal > 0 ? Math.round((totalScore / maxTotal) * 100) : 0;

  const toggleChecked = (id: string) => {
    setUserTouchedCheck(true);
    setCheckedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
    setSavedNotice(false);
  };

  return (
    <div className="interview-shell view-animate" data-tour="review">
      {records.length > 0 ? (
        <div className="pane-toolbar">
          <div className="toolbar-group">
            <span className="list-head-title">面试记录</span>
            <select
              className="select"
              style={{ width: 340 }}
              aria-label="切换历史面试记录"
              value={activeRecord?.session.id ?? ''}
              onChange={(e) => onSelectRecord(e.target.value)}
            >
              {records.map((rec) => {
                const srcLabel =
                  rec.session.sourceMode === 'original_questions' ? '面经原题' : 'Skill 出题';
                const nameLabel =
                  rec.session.sourceMode === 'original_questions' && rec.session.postTitle
                    ? rec.session.postTitle
                    : rec.session.collectionName;
                const namePart = nameLabel ? ` · ${nameLabel}` : '';
                const scorePart =
                  typeof rec.session.overallScore === 'number' ? ` · ${rec.session.overallScore}分` : '';
                return (
                  <option key={rec.session.id} value={rec.session.id}>
                    {rec.savedAt} · {srcLabel}
                    {namePart}
                    {scorePart}
                  </option>
                );
              })}
            </select>
            <span className="meta-mono">共 {records.length} 场</span>
          </div>

          {activeRecord ? (
            <div className="toolbar-group">
              {(activeRecord.session.status === 'evaluating' || activeRecord.session.status === 'completed') &&
              activeRecord.session.backedByServer &&
              onResumeEvaluation ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={resumingEvaluation}
                  onClick={() => onResumeEvaluation(activeRecord.session.id)}
                >
                  <span>{resumingEvaluation ? '补评中…' : '继续补评'}</span>
                </button>
              ) : null}
              <span className="chip">
                {activeRecord.session.sourceMode === 'original_questions' ? '面经原题' : 'Skill 结合项目'}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-icon-only"
                aria-label="导出整场复盘 Markdown"
                title="导出复盘（含 AI 辅助生成标识）"
                onClick={() => {
                  const lines: string[] = [
                    `# Vernier 模拟面试复盘报告`,
                    ``,
                    `- 岗位：${activeRecord.session.jobRole}`,
                    `- 模式：${activeRecord.session.mode === 'strict' ? '实战模式' : '练习模式'}`,
                    `- 综合得分：${normalizedScore} / 100`,
                    ``,
                  ];
                  for (const q of questions) {
                    const ev = q.evalResult;
                    lines.push(`## Q${q.seqIndex}. ${q.mainQuestion}`);
                    lines.push(`- 得分：${q.isSkipped ? 0 : (ev?.score ?? 0)} / ${ev?.maxScore ?? 10}`);
                    if (ev?.hitPoints?.length) lines.push(`- 踩中得分点：${ev.hitPoints.join('；')}`);
                    if (ev?.missedPoints?.length) lines.push(`- 遗漏失分点：${ev.missedPoints.join('；')}`);
                    if (ev?.standardAnswerMd) {
                      lines.push(``, `### 参考标准答案`, ev.standardAnswerMd);
                    }
                    if (ev?.baguSourceQuote) lines.push(``, `> 溯源：${ev.baguSourceQuote}`);
                    lines.push(``);
                  }
                  lines.push('---');
                  lines.push('> AI 生成合成内容标识：本复盘评判、得失点剖析与标准答案由 Vernier AI 辅助生成，仅供参考。');
                  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `vernier-review-${activeRecord.session.id.slice(0, 12)}.md`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
              >
                <Download size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-icon-only"
                aria-label="删除当前面试记录"
                onClick={() => onDeleteRecord(activeRecord.session.id)}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="review-split" style={{ flex: 1, minHeight: 0 }}>
        {/* 左侧题号得分目录 */}
        <aside className="pane" aria-label="整场题目得分列表">
          <div className="pane-toolbar">
            <span className="list-head-title">综合得分</span>
            <span className="metric-num is-accent" style={{ fontSize: 'var(--text-lg)' }}>
              {maxTotal > 0 ? normalizedScore : '—'}
              <span className="metric-unit">/ 100</span>
            </span>
          </div>
          {session ? (
            <div className="tag-row" style={{ padding: 'var(--space-sm) var(--space-md)' }}>
              <span className={`chip ${session.status === 'evaluated' ? 'chip-success' : 'chip-warn'}`}>
                {STATUS_LABEL[session.status]}
              </span>
              <span className="chip">{session.mode === 'strict' ? '实战模式' : '练习模式'}</span>
              <span className="meta-mono">
                {graded.length}/{questions.length} 题已判分
              </span>
            </div>
          ) : null}
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {questions.map((q) => {
              const score = q.isSkipped ? 0 : (q.evalResult?.score ?? 0);
              const isWeak = score < 6 || q.isSkipped;
              return (
                <button
                  key={q.id}
                  type="button"
                  className={`question-nav-item ${selectedQ.id === q.id ? 'is-active' : ''}`}
                  onClick={() => setSelectedQId(q.id)}
                >
                  <div className="diff-entry-top">
                    <span className="meta-mono">第 {q.seqIndex} 题</span>
                    <span className={`chip ${isWeak ? 'chip-warn' : 'chip-success'}`}>
                      {q.evalResult ? `${score} / ${q.evalResult.maxScore}` : '待判分'}
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 'var(--text-sm)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {q.mainQuestion}
                  </div>
                  <div className="tag-row">
                    <span className="chip">{getQuestionStyleLabel(q)}</span>
                    {q.followupCount > 0 ? <span className="chip">追问 {q.followupCount}</span> : null}
                    {q.practiceFlags.map((f) => (
                      <span key={f} className="chip chip-warn">
                        {PRACTICE_FLAG_LABEL[f] ?? f}
                      </span>
                    ))}
                    {checkedIds.includes(q.id) ? <span className="chip chip-accent">待入错题</span> : null}
                  </div>
                </button>
              );
            })}
          </div>
        </aside>

        {/* 右侧单题详评与双向溯源 */}
        <section className="pane" aria-label="单题批改与双向溯源">
          <div className="pane-toolbar">
            <div className="toolbar-group">
              <span className="list-head-title">第 {selectedQ.seqIndex} 题</span>
              <span className="chip">{getQuestionStyleLabel(selectedQ)}</span>
            </div>
            <div className="toolbar-group">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => onAskCopilotQuestion(selectedQ.mainQuestion)}
              >
                让助手讲解
              </button>
              <button
                type="button"
                className={`btn ${checkedIds.includes(selectedQ.id) ? 'btn-primary' : ''}`}
                onClick={() => toggleChecked(selectedQ.id)}
              >
                <BookmarkPlus size={14} aria-hidden="true" />
                <span>{checkedIds.includes(selectedQ.id) ? '已勾选错题' : '加入错题本'}</span>
              </button>
            </div>
          </div>

          <div className="pane-scroll">
            <div className="diff-list">
              <div className="surface-panel">
                <div
                  className="diff-entry-top"
                  style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}
                >
                  <span className="diff-section-name">{selectedQ.mainQuestion}</span>
                  <span
                    className="metric-num is-warn"
                    style={{ fontSize: 'var(--text-lg)', flexShrink: 0 }}
                  >
                    {selectedQ.isSkipped ? 0 : (selectedQ.evalResult?.score ?? 0)}
                    <span className="metric-unit">/ {selectedQ.evalResult?.maxScore ?? 10}</span>
                  </span>
                </div>

                <div className="kv-line">
                  <span className="kv-key">踩中得分</span>
                  {selectedQ.evalResult?.hitPoints?.length ? (
                    <ul className="eval-point-list is-hit">
                      {selectedQ.evalResult.hitPoints.map((pt, idx) => (
                        <li key={idx}>{pt}</li>
                      ))}
                    </ul>
                  ) : (
                    <span className="eval-point-empty">无</span>
                  )}
                </div>

                <div className="kv-line">
                  <span className="kv-key">遗漏失分</span>
                  {selectedQ.evalResult?.missedPoints?.length ? (
                    <ul className="eval-point-list is-miss">
                      {selectedQ.evalResult.missedPoints.map((pt, idx) => (
                        <li key={idx}>{pt}</li>
                      ))}
                    </ul>
                  ) : (
                    <span className="eval-point-empty">无明显遗漏</span>
                  )}
                </div>

                <div className="kv-line">
                  <span className="kv-key">参考答案</span>
                  <div className="md-compact">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {selectedQ.evalResult?.standardAnswerMd ?? ''}
                    </ReactMarkdown>
                  </div>
                </div>
              </div>

              {/* 主问题与追问的完整问答实录 */}
              <div className="surface-panel">
                <div className="diff-entry-top">
                  <span className="diff-section-name">问答实录</span>
                  <span className="meta-mono">
                    {selectedQ.qaThread.filter((t) => t.role === 'interviewer' && t.isFollowup).length} 轮追问
                    {selectedQ.isSkipped ? ' · 本题已跳过' : ''}
                  </span>
                </div>
                <div className="review-thread">
                  {selectedQ.qaThread.map((turn) => (
                    <div
                      key={turn.id}
                      className={`turn-bubble ${turn.role === 'interviewer' ? 'is-interviewer' : 'is-candidate'}`}
                    >
                      <div className="turn-meta">
                        <span>
                          {turn.role === 'interviewer'
                            ? turn.isFollowup
                              ? `追问 ${turn.followupRound} / ${selectedQ.followupLimit}`
                              : `主问题 #${selectedQ.seqIndex}`
                            : '我的作答'}
                        </span>
                      </div>
                      <div style={{ whiteSpace: 'pre-line' }}>{turn.content}</div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 双向复盘溯源 */}
              <div className="trace-grid">
                <div className="trace-block">
                  <span className="diff-section-name">出题溯源</span>
                  <div className="kv-line">
                    <span className="kv-key">简历段落</span>
                    <span>{selectedQ.sourceTrace.resumeSection}</span>
                  </div>
                  <div className="kv-line">
                    <span className="kv-key">JD 要求</span>
                    <span>{selectedQ.sourceTrace.jdRequirement}</span>
                  </div>
                  <div className="kv-line">
                    <span className="kv-key">面经策略</span>
                    <span>{selectedQ.sourceTrace.skillTopic}</span>
                  </div>
                </div>

                <div className="trace-block">
                  <div className="diff-entry-top">
                    <span className="diff-section-name">判分溯源</span>
                    {boundBagu?.sourceDoc ? <span className="meta-mono">{boundBagu.sourceDoc}</span> : null}
                  </div>
                  <div className="macro-text">
                    {selectedQ.evalResult?.baguSourceQuote || '按项目评估维度判分'}
                  </div>
                </div>
              </div>

              {/* 融合八股考点揭秘与原文展开 */}
              {linkedTopics.length > 0 ? (
                <div className="surface-panel">
                  <div className="diff-entry-top">
                    <span className="diff-section-name">融合八股考点</span>
                    <span className="meta-mono">{linkedTopics.length} 项</span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
                    {linkedTopics.map((topic) => {
                      const isExpanded = expandedChunkIds.includes(topic.chunkId);
                      const chunk = baguChunks.find((b) => b.id === topic.chunkId);
                      return (
                        <div key={topic.chunkId} className="trace-block">
                          <div className="diff-entry-top">
                            <div className="toolbar-group">
                              <span className="chip">{topic.category}</span>
                              <span className="diff-section-name">{topic.title}</span>
                            </div>
                            <div className="toolbar-group">
                              {typeof topic.mastered === 'boolean' ? (
                                <span className={`chip ${topic.mastered ? 'chip-success' : 'chip-warn'}`}>
                                  {topic.mastered ? '已掌握' : '待补强'}
                                </span>
                              ) : null}
                              <button
                                type="button"
                                className="btn btn-ghost"
                                style={{ padding: '2px 8px' }}
                                onClick={() => toggleChunkExpand(topic.chunkId)}
                              >
                                {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                <span>{isExpanded ? '收起' : '原文'}</span>
                              </button>
                            </div>
                          </div>
                          {topic.focusAngle || topic.note ? (
                            <div className="macro-text">
                              {[topic.focusAngle, topic.note].filter(Boolean).join(' · ')}
                            </div>
                          ) : null}
                          {isExpanded ? (
                            chunk ? (
                              <div className="md-compact">
                                <ReactMarkdown remarkPlugins={[remarkGfm]}>{chunk.contentMd}</ReactMarkdown>
                              </div>
                            ) : (
                              <span className="meta-mono">{topic.sourceDoc || '知识库未包含该原文切片'}</span>
                            )
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : selectedQ.questionType === 'project' ? (
                <div className="surface-panel">
                  <div className="diff-entry-top">
                    <span className="diff-section-name">融合八股考点</span>
                    <span className="chip">纯项目工程链路考察</span>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </section>
      </div>

      {/* 底部错题收录决策栏 */}
      <div className="mistake-decision-bar">
        <div className="toolbar-group">
          <span className="diff-section-name">错题收录</span>
          <span className="meta-mono">已选 {checkedIds.length} 题</span>
          {savedNotice ? <span className="chip chip-success">已入库</span> : null}
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setConfirmModalOpen(true)}
        >
          <BookmarkPlus size={14} aria-hidden="true" />
          <span>确认加入错题本</span>
        </button>
      </div>

      {/* 错题收录自主确认交互弹窗 */}
      {confirmModalOpen ? (
        <div
          className="modal-scrim"
          role="dialog"
          aria-modal="true"
          aria-label="确认添加错题本"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setConfirmModalOpen(false);
          }}
        >
          <div className="modal-dialog" style={{ width: 'min(640px, 100%)' }}>
            <div className="modal-header">
              <span className="list-head-title">确认加入错题本</span>
              <button
                type="button"
                className="btn btn-ghost btn-icon-only"
                aria-label="关闭确认弹窗"
                onClick={() => setConfirmModalOpen(false)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="modal-body">
              {questions.map((q) => {
                const score = q.isSkipped ? 0 : (q.evalResult?.score ?? 0);
                const alreadyIn = existingMistakeQuestionTitles.includes(q.mainQuestion);
                return (
                  <label key={q.id} className="check-row">
                    <input
                      type="checkbox"
                      checked={checkedIds.includes(q.id)}
                      onChange={() => toggleChecked(q.id)}
                    />
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 'var(--space-2xs)' }}>
                      <div className="diff-entry-top">
                        <span style={{ fontWeight: 600, color: 'var(--color-ink)' }}>
                          第 {q.seqIndex} 题（{score} / {q.evalResult?.maxScore ?? 10}）
                        </span>
                        <div className="tag-row">
                          {score < 6 ? <span className="chip chip-warn">薄弱</span> : null}
                          {q.isSkipped ? <span className="chip chip-warn">已跳过</span> : null}
                          {alreadyIn ? <span className="chip">已收录</span> : null}
                        </div>
                      </div>
                      <span className="macro-text">{q.mainQuestion}</span>
                    </div>
                  </label>
                );
              })}
            </div>
            <div className="modal-footer">
              <span />
              <div className="action-row">
                <button type="button" className="btn btn-ghost" onClick={() => setConfirmModalOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    onCommitMistakes(checkedIds, questions, session);
                    setSavedNotice(true);
                    setConfirmModalOpen(false);
                  }}
                >
                  <Check size={14} aria-hidden="true" />
                  <span>收录 ({checkedIds.length})</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
