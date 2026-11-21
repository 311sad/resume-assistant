import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { BookOpenCheck, CheckCircle2, Lock, Play, Send, SkipForward } from 'lucide-react';
import { collectOriginalQuestions } from '../domain/experienceCollection';
import {
  DEFAULT_FOLLOWUP_LIMIT,
  currentQuestionIndex,
  evaluateQuestion,
  finalizeSession,
  markViewedAnalysis,
  planOriginalQuestionSlots,
  planQuestionSlots,
  prepareQuestion,
  sessionSummary,
  skipQuestion,
  submitAnswer,
} from '../domain/interviewEngine';
import {
  BaguChunk,
  InterviewMode,
  InterviewQuestionItem,
  InterviewRecord,
  InterviewSession,
  InterviewSkill,
  InterviewSourceMode,
  PracticeFlag,
  ResumeVersion,
  SessionStatus,
  TargetJd,
} from '../types';

export interface InterviewLaunchPreset {
  sourceMode: InterviewSourceMode;
  skillId?: string;
  collectionId?: string;
  nonce: number;
}

interface MockInterviewPageProps {
  versions: ResumeVersion[];
  skills: InterviewSkill[];
  baguChunks: BaguChunk[];
  targetJd: TargetJd | null;
  jobRole: string;
  mode: InterviewMode;
  onChangeMode: (mode: InterviewMode) => void;
  running: boolean;
  onSetRunning: (running: boolean) => void;
  questions: InterviewQuestionItem[];
  onUpdateQuestions: (next: InterviewQuestionItem[]) => void;
  session: InterviewSession | null;
  onStartSession: (session: InterviewSession) => void;
  onSessionStatus: (status: SessionStatus) => void;
  onFinishInterview: (record: InterviewRecord) => void;
  launchPreset?: InterviewLaunchPreset | null;
  onOpenKnowledge?: () => void;
}

const STATUS_LABEL: Record<SessionStatus, string> = {
  in_progress: '进行中',
  completed: '待交卷',
  evaluating: '批改中',
  evaluated: '已批改',
};

const FLAG_LABEL: Record<PracticeFlag, string> = {
  skipped: '已跳过',
  viewed_analysis: '看过解析',
  asked_copilot: '求助助手',
};

export function MockInterviewPage({
  versions,
  skills,
  baguChunks,
  targetJd,
  jobRole,
  mode,
  onChangeMode,
  running,
  onSetRunning,
  questions,
  onUpdateQuestions,
  session,
  onStartSession,
  onSessionStatus,
  onFinishInterview,
  launchPreset,
  onOpenKnowledge,
}: MockInterviewPageProps) {
  const distilledSkills = useMemo(() => skills.filter((s) => s.skillGenerated), [skills]);
  const collectionsWithQuestions = useMemo(
    () =>
      skills
        .map((col) => ({ col, questions: collectOriginalQuestions(col) }))
        .filter((item) => item.questions.length > 0),
    [skills],
  );

  const [sourceMode, setSourceMode] = useState<InterviewSourceMode>('skill_project');
  const [selectedVersionId, setSelectedVersionId] = useState(versions[versions.length - 1]?.id ?? '');
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>(() =>
    distilledSkills.slice(0, 1).map((s) => s.id),
  );
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>(
    collectionsWithQuestions[0]?.col.id ?? '',
  );
  const [questionCount, setQuestionCount] = useState(4);
  const [followupLimit, setFollowupLimit] = useState(DEFAULT_FOLLOWUP_LIMIT);
  const [currentIdx, setCurrentIdx] = useState(() => currentQuestionIndex(questions));
  const [answerDraft, setAnswerDraft] = useState('');
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!launchPreset) return;
    setSourceMode(launchPreset.sourceMode);
    if (launchPreset.skillId) setSelectedSkillIds([launchPreset.skillId]);
    if (launchPreset.collectionId) setSelectedCollectionId(launchPreset.collectionId);
    onSetRunning(false);
  }, [launchPreset?.nonce]);

  const version = versions.find((v) => v.id === selectedVersionId) ?? versions[versions.length - 1];
  const activeCollectionEntry =
    collectionsWithQuestions.find((item) => item.col.id === selectedCollectionId) ??
    collectionsWithQuestions[0] ??
    null;
  const activeSkills = useMemo(
    () => distilledSkills.filter((s) => selectedSkillIds.includes(s.id)),
    [distilledSkills, selectedSkillIds],
  );

  const activeQuestions = session ? questions : [];
  const currentQ = activeQuestions[currentIdx];
  const boundBagu = baguChunks.find((b) => b.id === currentQ?.boundBaguChunkId);
  const summary = useMemo(() => sessionSummary(activeQuestions), [activeQuestions]);

  const engineInput = version
    ? {
        resumeModules: version.modules,
        resumeVersionNo: version.versionNo,
        jd: targetJd,
        baguChunks,
        jobRole,
        mode,
        skills: activeSkills,
      }
    : null;

  /** 同一次操作的多条回执按顺序拼接，后面的准备结果不会吃掉熔断说明 */
  const pushNotice = (msg: string) => setNotice((prev) => (prev ? `${prev}；${msg}` : msg));

  const prepare = (list: InterviewQuestionItem[], id: string) => {
    if (!engineInput) return list;
    const result = prepareQuestion(list, id, engineInput);
    if (result.reused) {
      pushNotice('当前岗位八股候选已用尽，本题已复用相关切片');
    }
    return result.questions;
  };

  const handleStart = () => {
    if (!version) return;
    const sessionId = `sess-${Date.now().toString(36)}`;
    const nowLabel = new Date().toLocaleString('zh-CN', { hour12: false });

    if (sourceMode === 'original_questions') {
      if (!activeCollectionEntry || activeCollectionEntry.questions.length === 0) return;
      const count = Math.min(questionCount, activeCollectionEntry.questions.length);
      const slots = planOriginalQuestionSlots({
        sessionId,
        collection: activeCollectionEntry.col,
        originalQuestions: activeCollectionEntry.questions,
        questionCount: count,
        followupLimit,
        baguChunks,
        jobRole: activeCollectionEntry.col.jobRole || jobRole,
      });
      const nextSession: InterviewSession = {
        id: sessionId,
        resumeVersionId: version.id,
        jdId: targetJd?.id ?? null,
        skillIds: [],
        sourceMode: 'original_questions',
        collectionId: activeCollectionEntry.col.id,
        collectionName: activeCollectionEntry.col.name,
        mode,
        analysisMode: 'general',
        jobRole: activeCollectionEntry.col.jobRole || jobRole,
        questionCount: slots.length,
        followupLimit,
        status: 'in_progress',
        createdAt: nowLabel,
      };
      onStartSession(nextSession);
      setNotice('');
      onUpdateQuestions(slots);
      setCurrentIdx(0);
      setAnswerDraft('');
      setShowAnalysis(false);
      onSessionStatus('in_progress');
      onSetRunning(true);
      return;
    }

    const slots = planQuestionSlots({
      sessionId,
      mode,
      questionCount,
      followupLimit,
      resumeModules: version.modules,
      resumeVersionNo: version.versionNo,
      jd: targetJd,
      skills: activeSkills,
      baguChunks,
      jobRole,
    });
    const nextSession: InterviewSession = {
      id: sessionId,
      resumeVersionId: version.id,
      jdId: targetJd?.id ?? null,
      skillIds: activeSkills.map((s) => s.id),
      sourceMode: 'skill_project',
      collectionName: activeSkills.map((s) => s.name).join('、') || undefined,
      mode,
      analysisMode: targetJd ? 'jd_targeted' : 'general',
      jobRole,
      questionCount,
      followupLimit,
      status: 'in_progress',
      createdAt: nowLabel,
    };
    onStartSession(nextSession);
    setNotice('');
    onUpdateQuestions(prepare(slots, slots[0].id));
    setCurrentIdx(0);
    setAnswerDraft('');
    setShowAnalysis(false);
    onSessionStatus('in_progress');
    onSetRunning(true);
  };

  const gotoNext = (list: InterviewQuestionItem[], fromIdx: number) => {
    const nextIdx = list.findIndex((q, i) => i > fromIdx && !q.isSkipped && !q.evalResult);
    if (nextIdx < 0) {
      onSessionStatus('completed');
      pushNotice('全部题目已完成，请点击右上角「交卷并批改」');
      return;
    }
    setCurrentIdx(nextIdx);
    setAnswerDraft('');
    setShowAnalysis(false);
    onUpdateQuestions(prepare(list, list[nextIdx].id));
  };

  const handleSubmitAnswer = () => {
    const text = answerDraft.trim();
    if (!text || !currentQ || session?.status === 'completed' || session?.status === 'evaluated') return;
    const outcome = submitAnswer(questions, currentQ.id, text, mode, baguChunks);
    onUpdateQuestions(outcome.questions);
    setAnswerDraft('');
    setNotice('');
    if (outcome.next === 'followup') {
      return;
    }
    if (outcome.fuseHit) {
      pushNotice(`已达 ${followupLimit} 轮追问上限，自动进入下一题`);
    }
    gotoNext(outcome.questions, currentIdx);
  };

  const handleSkip = () => {
    if (mode !== 'strict' && currentQ) {
      const next = skipQuestion(questions, currentQ.id, mode);
      onUpdateQuestions(next);
      setNotice('练习模式已跳过本题，本题按未作答计入批改');
      gotoNext(next, currentIdx);
    }
  };

  const handleToggleAnalysis = () => {
    if (mode === 'strict' || !currentQ) return;
    const nextShow = !showAnalysis;
    setShowAnalysis(nextShow);
    if (nextShow && !currentQ.viewedAnalysisInPractice) {
      onUpdateQuestions(markViewedAnalysis(questions, currentQ.id, mode));
    }
  };

  const handleHandIn = () => {
    if (!session) return;
    onSessionStatus('evaluating');
    let evaluated = questions.map((q): InterviewQuestionItem => q);
    for (const q of evaluated) {
      if (!q.evalResult) evaluated = evaluateQuestion(evaluated, q.id, baguChunks);
    }
    const result = finalizeSession(evaluated);
    const total = result.questions.reduce(
      (a, q) => a + (q.isSkipped ? 0 : (q.evalResult?.score ?? 0)),
      0,
    );
    const maxTotal = result.questions.reduce((a, q) => a + (q.evalResult?.maxScore ?? 10), 0);
    const overallScore = maxTotal > 0 ? Math.round((total / maxTotal) * 100) : 0;
    const finishedSession: InterviewSession = {
      ...session,
      status: result.sessionStatus,
      overallScore,
    };
    onUpdateQuestions(result.questions);
    onSessionStatus(result.sessionStatus);
    setNotice(
      result.status === 'ok'
        ? `批改完成并已保存面试记录：${result.questions.length} 题，综合 ${overallScore} 分`
        : `${result.missingQuestionIds.length} 题缺少判分结果，已标记为 evaluating`,
    );
    onFinishInterview({
      session: finishedSession,
      questions: result.questions,
      savedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    });
  };

  if (!running || !session || !currentQ) {
    const maxOriginalCount = activeCollectionEntry ? Math.min(12, activeCollectionEntry.questions.length) : 1;
    const effectiveQuestionCount =
      sourceMode === 'original_questions' ? Math.min(questionCount, maxOriginalCount) : questionCount;
    const canStart =
      sourceMode === 'original_questions'
        ? Boolean(activeCollectionEntry && activeCollectionEntry.questions.length > 0)
        : Boolean(version);

    return (
      <div className="page-container view-animate">
        <div className="page-inner" style={{ maxWidth: 820 }}>
          <div className="list-head" style={{ marginBottom: 0 }}>
            <span className="list-head-title">靶向模拟面试</span>
            <div className="segmented" role="tablist" aria-label="出题来源">
              {(
                [
                  ['skill_project', 'Skill 结合项目出题'],
                  ['original_questions', '面经原题练习'],
                ] as [InterviewSourceMode, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === key}
                  className={`seg-item ${sourceMode === key ? 'is-active' : ''}`}
                  onClick={() => setSourceMode(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="exam-setup-grid">
            <button
              type="button"
              className={`mode-option ${mode === 'strict' ? 'is-selected' : ''}`}
              onClick={() => onChangeMode('strict')}
            >
              <div className="diff-entry-top">
                <span className="diff-section-name">实战模式</span>
                <Lock size={14} aria-hidden="true" />
              </div>
              <span className="macro-text">
                不可跳过与查解析，常驻助手锁定专业答疑，交卷后统一复盘并保存记录。
              </span>
            </button>

            <button
              type="button"
              className={`mode-option ${mode === 'practice' ? 'is-selected' : ''}`}
              onClick={() => onChangeMode('practice')}
            >
              <div className="diff-entry-top">
                <span className="diff-section-name">练习模式</span>
                <BookOpenCheck size={14} aria-hidden="true" />
              </div>
              <span className="macro-text">
                允许跳过、展开参考解析与求助助手，交卷后自动归档面试记录。
              </span>
            </button>
          </div>

          <div className="surface-panel">
            {sourceMode === 'skill_project' ? (
              <div className="exam-setup-grid">
                <div className="field-group">
                  <label className="field-label" htmlFor="setup-resume-ver">
                    参面简历版本
                  </label>
                  <select
                    id="setup-resume-ver"
                    className="select"
                    value={selectedVersionId}
                    onChange={(e) => setSelectedVersionId(e.target.value)}
                  >
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        v{v.versionNo} {v.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-group">
                  <span className="field-label">选用已提炼 Skill（可多选，决定风格与权重）</span>
                  {distilledSkills.length === 0 ? (
                    <div className="toolbar-group">
                      <span className="meta-mono">尚未从面经集提炼 Skill（可直接按通用深度出题）</span>
                      {onOpenKnowledge ? (
                        <button type="button" className="btn btn-ghost" style={{ height: 28 }} onClick={onOpenKnowledge}>
                          去面经集提炼
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <div className="tag-row">
                      {distilledSkills.map((s) => {
                        const on = selectedSkillIds.includes(s.id);
                        return (
                          <button
                            key={s.id}
                            type="button"
                            className={`chip ${on ? 'chip-accent' : ''}`}
                            aria-pressed={on}
                            onClick={() =>
                              setSelectedSkillIds((prev) =>
                                on ? prev.filter((x) => x !== s.id) : [...prev, s.id],
                              )
                            }
                          >
                            {s.name} · 项目 {s.projectWeight}%
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="setup-qcount">
                    单场主问题数：{questionCount} 题
                  </label>
                  <input
                    id="setup-qcount"
                    type="range"
                    min={2}
                    max={8}
                    value={questionCount}
                    onChange={(e) => setQuestionCount(Number(e.target.value))}
                  />
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="setup-fu">
                    单题追问上限：{followupLimit} 轮
                  </label>
                  <input
                    id="setup-fu"
                    type="range"
                    min={0}
                    max={DEFAULT_FOLLOWUP_LIMIT}
                    value={followupLimit}
                    onChange={(e) => setFollowupLimit(Number(e.target.value))}
                  />
                </div>
              </div>
            ) : (
              <div className="exam-setup-grid">
                <div className="field-group is-span">
                  <label className="field-label" htmlFor="setup-collection">
                    选择面经集
                  </label>
                  {collectionsWithQuestions.length === 0 ? (
                    <div className="toolbar-group">
                      <span className="meta-mono">暂无可练习的面经原题，请先在「面经集」导入面经</span>
                      {onOpenKnowledge ? (
                        <button type="button" className="btn btn-primary" style={{ height: 30 }} onClick={onOpenKnowledge}>
                          前往面经集
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <select
                      id="setup-collection"
                      className="select"
                      value={activeCollectionEntry?.col.id ?? ''}
                      onChange={(e) => setSelectedCollectionId(e.target.value)}
                    >
                      {collectionsWithQuestions.map(({ col, questions: qs }) => (
                        <option key={col.id} value={col.id}>
                          {col.name}（{col.jobRole} · 共 {qs.length} 道原题）
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="setup-orig-count">
                    练习题数：{effectiveQuestionCount} 题
                  </label>
                  <input
                    id="setup-orig-count"
                    type="range"
                    min={1}
                    max={Math.max(1, maxOriginalCount)}
                    value={effectiveQuestionCount}
                    disabled={!activeCollectionEntry}
                    onChange={(e) => setQuestionCount(Number(e.target.value))}
                  />
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="setup-fu-orig">
                    单题追问上限：{followupLimit} 轮
                  </label>
                  <input
                    id="setup-fu-orig"
                    type="range"
                    min={0}
                    max={DEFAULT_FOLLOWUP_LIMIT}
                    value={followupLimit}
                    onChange={(e) => setFollowupLimit(Number(e.target.value))}
                  />
                </div>
              </div>
            )}

            <div className="field-group">
              <div className="kv-line">
                <span className="kv-key">目标岗位</span>
                <span>{sourceMode === 'original_questions' ? activeCollectionEntry?.col.jobRole ?? jobRole : jobRole}</span>
              </div>
              {sourceMode === 'skill_project' ? (
                <div className="kv-line">
                  <span className="kv-key">目标 JD</span>
                  <span>{targetJd ? targetJd.title : '未绑定（通用模式）'}</span>
                </div>
              ) : null}
              <div className="kv-line">
                <span className="kv-key">八股参考</span>
                <span>{baguChunks.length} 题</span>
              </div>
            </div>

            {session ? (
              <div className="kv-line">
                <span className="kv-key">上一场</span>
                <span>
                  {STATUS_LABEL[session.status]} · {summary.answered}/{summary.total} 题已答 ·{' '}
                  {summary.score}/{summary.maxScore} 分
                </span>
              </div>
            ) : null}

            <div className="action-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-primary" disabled={!canStart} onClick={handleStart}>
                <Play size={14} aria-hidden="true" />
                <span>
                  开始{sourceMode === 'original_questions' ? '原题练习' : mode === 'strict' ? '实战面试' : '练习面试'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="interview-shell view-animate">
      <div className="exam-status-bar">
        <div className="toolbar-group">
          <span className={`chip ${mode === 'strict' ? 'chip-warn' : 'chip-accent'}`}>
            {mode === 'strict' ? '实战模式' : '练习模式'}
          </span>
          <span className="chip">{STATUS_LABEL[session.status]}</span>
          <span className="meta-mono">
            第 {currentIdx + 1} / {activeQuestions.length} 题
          </span>
          <span className="meta-mono">
            追问 {currentQ.followupCount} / {currentQ.followupLimit}
          </span>
          <span className="chip">{currentQ.questionType === 'project' ? '项目深挖' : '八股'}</span>
        </div>

        <div className="toolbar-group">
          <button type="button" className="btn btn-ghost" onClick={() => onSetRunning(false)}>
            回到设置
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={session.status === 'evaluated'}
            onClick={handleHandIn}
          >
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>交卷并逐题批改</span>
          </button>
        </div>
      </div>

      {notice ? (
        <div className="risk-banner">
          <span className="kv-key">考场回执</span>
          <span>{notice}</span>
        </div>
      ) : null}

      <div className="exam-feed">
        <div className="exam-column">
          <div className="turn-bubble is-interviewer">
            <div className="turn-meta">
              <span>出题依据</span>
            </div>
            <div className="meta-mono" style={{ whiteSpace: 'pre-line' }}>
              {`简历：${currentQ.sourceTrace.resumeSection}\nJD：${currentQ.sourceTrace.jdRequirement}\n面经：${currentQ.sourceTrace.skillTopic}`}
            </div>
          </div>

          {currentQ.qaThread.map((turn) => (
            <div
              key={turn.id}
              className={`turn-bubble ${turn.role === 'interviewer' ? 'is-interviewer' : 'is-candidate'}`}
            >
              <div className="turn-meta">
                <span>
                  {turn.role === 'interviewer'
                    ? turn.isFollowup
                      ? `追问 ${turn.followupRound} / ${currentQ.followupLimit}`
                      : `主问题 #${currentQ.seqIndex}`
                    : '我的作答'}
                </span>
              </div>
              <div>{turn.content}</div>
            </div>
          ))}

          {mode === 'practice' && showAnalysis ? (
            <div className="practice-analysis-box">
              <div className="diff-entry-top">
                <span className="diff-section-name">
                  {boundBagu ? boundBagu.title : '项目考察维度'}
                </span>
                {boundBagu?.sourceDoc ? <span className="meta-mono">{boundBagu.sourceDoc}</span> : null}
              </div>
              {boundBagu ? (
                <div className="md-compact">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{boundBagu.contentMd}</ReactMarkdown>
                </div>
              ) : (
                <span className="meta-mono">围绕技术取舍、验证方式与真实数据展开回答。</span>
              )}
              {currentQ.practiceFlags.length > 0 ? (
                <div className="tag-row">
                  {currentQ.practiceFlags.map((f) => (
                    <span key={f} className="chip chip-warn">
                      {FLAG_LABEL[f]}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="exam-composer">
        <div className="exam-composer-inner">
          <textarea
            className="textarea"
            rows={3}
            aria-label="面试文字作答输入框"
            placeholder={
              session.status === 'completed'
                ? '本场已答完，请点击右上角交卷批改'
                : '输入作答内容（Ctrl + Enter 提交）…'
            }
            disabled={session.status === 'completed' || session.status === 'evaluated'}
            value={answerDraft}
            onChange={(e) => setAnswerDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                handleSubmitAnswer();
              }
            }}
          />
          <div className="action-row" style={{ justifyContent: 'space-between' }}>
            <div className="action-row">
              {mode === 'practice' ? (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={session.status === 'completed'}
                    onClick={handleToggleAnalysis}
                  >
                    <BookOpenCheck size={14} aria-hidden="true" />
                    <span>{showAnalysis ? '收起解析' : '查看解析'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={session.status === 'completed'}
                    onClick={handleSkip}
                  >
                    <SkipForward size={14} aria-hidden="true" />
                    <span>跳过</span>
                  </button>
                </>
              ) : (
                <span className="meta-mono">
                  {currentQ.followupCount >= currentQ.followupLimit
                    ? '提交后自动进入下一题'
                    : ''}
                </span>
              )}
            </div>

            <button
              type="button"
              className="btn btn-primary"
              disabled={!answerDraft.trim() || session.status === 'completed' || session.status === 'evaluated'}
              onClick={handleSubmitAnswer}
            >
              <Send size={14} aria-hidden="true" />
              <span>
                {currentQ.followupCount >= currentQ.followupLimit ? '提交并下一题' : '提交回答'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
