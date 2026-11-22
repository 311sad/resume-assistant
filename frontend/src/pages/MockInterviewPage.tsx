import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { BookOpenCheck, CheckCircle2, Lock, Play, Send, SkipForward } from 'lucide-react';
import { api, newOpId } from '../api/client';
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
  ModelConfigMap,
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
  backendLive: boolean;
  useInterviewerApi: boolean;
  useEvaluatorApi: boolean;
  modelConfig: ModelConfigMap;
  ensureResumeVersionOnServer: (versionId: string) => Promise<string>;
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
  backendLive,
  useInterviewerApi,
  useEvaluatorApi,
  modelConfig,
  ensureResumeVersionOnServer,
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
  const [busyAction, setBusyAction] = useState<'' | 'starting' | 'answering' | 'skipping' | 'evaluating'>('');
  const [analysisMap, setAnalysisMap] = useState<
    Record<string, { title: string; contentMd: string; sourceDoc: string | null }>
  >({});

  const questionsRef = useRef(questions);
  questionsRef.current = questions;

  const replaceQuestionInList = (updatedQ: InterviewQuestionItem) => {
    const next = questionsRef.current.map((item) => (item.id === updatedQ.id ? updatedQ : item));
    questionsRef.current = next;
    onUpdateQuestions(next);
    return next;
  };

  useEffect(() => {
    if (!launchPreset) return;
    setSourceMode(launchPreset.sourceMode);
    if (launchPreset.skillId) setSelectedSkillIds([launchPreset.skillId]);
    if (launchPreset.collectionId) setSelectedCollectionId(launchPreset.collectionId);
    onSetRunning(false);
  }, [launchPreset?.nonce]);

  useEffect(() => {
    if (session?.id) {
      setCurrentIdx(currentQuestionIndex(questionsRef.current));
    }
  }, [session?.id]);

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
  const fetchedAnalysis = currentQ ? analysisMap[currentQ.id] : undefined;
  const boundBagu =
    (fetchedAnalysis
      ? {
          id: currentQ?.boundBaguChunkId ?? '',
          jobRole,
          category: '',
          title: fetchedAnalysis.title,
          contentMd: fetchedAnalysis.contentMd,
          sourceDoc: fetchedAnalysis.sourceDoc ?? '',
          storageKey: null,
          embeddingReady: false,
        }
      : undefined) ?? baguChunks.find((b) => b.id === currentQ?.boundBaguChunkId);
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

  /** 服务端模式：后台按并发度 3 预备剩余题位，避免切题等待 */
  const prepareRemainingOnServer = async (
    sid: string,
    slots: InterviewQuestionItem[],
    sessMode: InterviewMode,
  ) => {
    const pending = slots.filter((q) => !q.prepared);
    if (pending.length === 0) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const idx = cursor;
        cursor += 1;
        const target = pending[idx];
        try {
          const res = await api.interviews.prepare(
            sid,
            target.id,
            newOpId(`prep-${target.seqIndex}`),
            modelConfig,
            sessMode,
          );
          replaceQuestionInList(res.question);
        } catch {
          // 单个后台预备失败不打断当前作答，切到该题时会按需补调
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, () => worker()));
  };

  const handleStart = () => {
    if (!version || busyAction) return;

    // 使用模式：后端在线且具备面试官 API 凭据 → 走服务端规划 + 逐题 prepare + DB 级考场状态机
    if (backendLive && useInterviewerApi) {
      if (sourceMode === 'original_questions' && (!activeCollectionEntry || activeCollectionEntry.questions.length === 0)) {
        return;
      }
      setBusyAction('starting');
      setNotice('');
      setAnalysisMap({});
      void (async () => {
        try {
          const serverVersionId = await ensureResumeVersionOnServer(version.id);
          const effectiveRole =
            sourceMode === 'original_questions' ? activeCollectionEntry?.col.jobRole || jobRole : jobRole;
          const origList =
            sourceMode === 'original_questions'
              ? (activeCollectionEntry?.questions ?? []).map((item) => item.question)
              : undefined;
          const created = await api.interviews.create(
            {
              resumeVersionId: serverVersionId,
              jdId: targetJd && targetJd.id !== 'jd:adhoc' ? targetJd.id : null,
              targetJdText: targetJd?.contentMd ?? '',
              skillIds: sourceMode === 'skill_project' ? activeSkills.map((s) => s.id) : [],
              sourceMode,
              originalQuestions: origList,
              collectionName:
                sourceMode === 'original_questions'
                  ? activeCollectionEntry?.col.name
                  : activeSkills.map((s) => s.name).join('、') || undefined,
              mode,
              analysisMode: targetJd ? 'jd_targeted' : 'general',
              jobRole: effectiveRole,
              questionCount:
                sourceMode === 'original_questions'
                  ? Math.min(questionCount, origList?.length ?? 1)
                  : questionCount,
              followupLimit,
            },
            newOpId('iv-create'),
          );

          const serverSession: InterviewSession = {
            ...created.session,
            sourceMode,
            collectionId: sourceMode === 'original_questions' ? activeCollectionEntry?.col.id ?? null : null,
            collectionName:
              sourceMode === 'original_questions'
                ? activeCollectionEntry?.col.name
                : activeSkills.map((s) => s.name).join('、') || undefined,
            backedByServer: true,
          };

          let initialQuestions = created.questions;
          // 非原题模式下，首题先 prepare 完成后再进入考场，其余题位后台并发预备
          if (initialQuestions[0] && !initialQuestions[0].prepared) {
            const firstPrep = await api.interviews.prepare(
              serverSession.id,
              initialQuestions[0].id,
              newOpId('prep-1'),
              modelConfig,
              mode,
            );
            initialQuestions = initialQuestions.map((q) =>
              q.id === firstPrep.question.id ? firstPrep.question : q,
            );
          }

          questionsRef.current = initialQuestions;
          onStartSession(serverSession);
          onUpdateQuestions(initialQuestions);
          setCurrentIdx(0);
          setAnswerDraft('');
          setShowAnalysis(false);
          onSessionStatus('in_progress');
          onSetRunning(true);
          setBusyAction('');

          void prepareRemainingOnServer(serverSession.id, initialQuestions, mode);
        } catch (err) {
          setBusyAction('');
          setNotice(`使用模式开局失败：${err instanceof Error ? err.message : '请检查模型 API 与后端状态'}`);
        }
      })();
      return;
    }

    // 展示模式：无 API 或后端离线时运行本地模拟引擎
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
        backedByServer: false,
        createdAt: nowLabel,
      };
      onStartSession(nextSession);
      setNotice('展示模式 · 当前由本地模拟引擎驱动（配置模型 API 后切入使用模式）');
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
      backedByServer: false,
      createdAt: nowLabel,
    };
    onStartSession(nextSession);
    setNotice('展示模式 · 当前由本地模拟引擎驱动（配置模型 API 后切入使用模式）');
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
    const nextQ = list[nextIdx];
    if (session?.backedByServer && backendLive) {
      if (!nextQ.prepared) {
        setBusyAction('starting');
        void api.interviews
          .prepare(session.id, nextQ.id, newOpId(`prep-${nextQ.seqIndex}`), modelConfig, mode)
          .then((res) => {
            replaceQuestionInList(res.question);
          })
          .catch((err) => {
            pushNotice(`下一题生成失败：${err instanceof Error ? err.message : '请重试'}`);
          })
          .finally(() => setBusyAction(''));
      }
      return;
    }
    onUpdateQuestions(prepare(list, nextQ.id));
  };

  const handleSubmitAnswer = () => {
    const text = answerDraft.trim();
    if (!text || !currentQ || !session || busyAction || session.status === 'completed' || session.status === 'evaluated') {
      return;
    }

    if (session.backedByServer && backendLive) {
      setBusyAction('answering');
      setNotice('');
      const opId = newOpId(`ans-${currentQ.seqIndex}-${currentQ.qaThread.length}`);
      void (async () => {
        try {
          const res = await api.interviews.answer(session.id, currentQ.id, text, opId, modelConfig, mode);
          const nextList = replaceQuestionInList(res.question);
          setAnswerDraft('');
          setBusyAction('');
          if (res.action === 'FOLLOW_UP') {
            return;
          }
          if (res.fuseHit) {
            pushNotice(`已达 ${session.followupLimit} 轮追问上限（服务端硬熔断），自动推进`);
          }
          if (res.action === 'COMPLETED') {
            onSessionStatus('completed');
            pushNotice('全部题目已完成，请点击右上角「交卷并逐题批改」');
            return;
          }
          gotoNext(nextList, currentIdx);
        } catch (err) {
          setBusyAction('');
          setNotice(`提交作答失败：${err instanceof Error ? err.message : '请重试'}`);
        }
      })();
      return;
    }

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
    if (mode === 'strict' || !currentQ || !session || busyAction) return;
    if (session.backedByServer && backendLive) {
      setBusyAction('skipping');
      void (async () => {
        try {
          const res = await api.interviews.skip(session.id, currentQ.id, newOpId(`skip-${currentQ.seqIndex}`), mode);
          const nextList = replaceQuestionInList(res.question);
          setBusyAction('');
          setNotice('练习模式已跳过本题，本题按未作答计入批改');
          if (res.action === 'COMPLETED') {
            onSessionStatus('completed');
            pushNotice('全部题目已完成，请点击右上角「交卷并逐题批改」');
            return;
          }
          gotoNext(nextList, currentIdx);
        } catch (err) {
          setBusyAction('');
          setNotice(`跳过失败：${err instanceof Error ? err.message : '请求异常'}`);
        }
      })();
      return;
    }
    const next = skipQuestion(questions, currentQ.id, mode);
    onUpdateQuestions(next);
    setNotice('练习模式已跳过本题，本题按未作答计入批改');
    gotoNext(next, currentIdx);
  };

  const handleToggleAnalysis = () => {
    if (mode === 'strict' || !currentQ || !session) return;
    const nextShow = !showAnalysis;
    setShowAnalysis(nextShow);
    if (!nextShow) return;

    if (session.backedByServer && backendLive) {
      void api.interviews
        .viewAnalysis(session.id, currentQ.id, mode)
        .then((res) => {
          if (res.baguChunk) {
            setAnalysisMap((prev) => ({
              ...prev,
              [currentQ.id]: {
                title: res.baguChunk!.title,
                contentMd: res.baguChunk!.contentMd,
                sourceDoc: res.baguChunk!.sourceDoc,
              },
            }));
          }
          const updated: InterviewQuestionItem = {
            ...currentQ,
            viewedAnalysisInPractice: true,
            practiceFlags: res.practiceFlags,
          };
          replaceQuestionInList(updated);
        })
        .catch((err) => {
          setShowAnalysis(false);
          setNotice(err instanceof Error ? err.message : '无法查看解析');
        });
      return;
    }

    if (!currentQ.viewedAnalysisInPractice) {
      onUpdateQuestions(markViewedAnalysis(questions, currentQ.id, mode));
    }
  };

  const handleHandIn = () => {
    if (!session || busyAction) return;

    if (session.backedByServer && backendLive && useEvaluatorApi) {
      setBusyAction('evaluating');
      onSessionStatus('evaluating');
      setNotice(`使用模式 · 正在并发逐题批改（0 / ${questionsRef.current.length}）…`);
      void (async () => {
        try {
          const allQs = [...questionsRef.current];
          let doneCount = 0;
          const runBatch = async (targets: InterviewQuestionItem[]) => {
            let cursor = 0;
            const worker = async () => {
              while (cursor < targets.length) {
                const idx = cursor;
                cursor += 1;
                const q = targets[idx];
                const evalRes = await api.evaluations.evaluateQuestion(
                  session.id,
                  q.id,
                  newOpId(`eval-${q.seqIndex}`),
                  modelConfig,
                );
                doneCount += 1;
                setNotice(`使用模式 · 正在并发逐题批改（${doneCount} / ${allQs.length}）…`);
                const prevQ = questionsRef.current.find((item) => item.id === q.id);
                if (prevQ) replaceQuestionInList({ ...prevQ, evalResult: evalRes.evalResult });
              }
            };
            await Promise.all(Array.from({ length: Math.min(3, Math.max(1, targets.length)) }, () => worker()));
          };

          const ungraded = allQs.filter((q) => !q.evalResult);
          if (ungraded.length > 0) await runBatch(ungraded);

          let fin = await api.evaluations.finalize(session.id, newOpId('eval-fin'));
          if (fin.status === 'partial' && fin.missing_question_ids.length > 0) {
            const missingQs = questionsRef.current.filter((q) => fin.status === 'partial' && fin.missing_question_ids.includes(q.id));
            if (missingQs.length > 0) await runBatch(missingQs);
            fin = await api.evaluations.finalize(session.id, newOpId('eval-fin-retry'));
          }

          const fullEval = await api.evaluations.get(session.id);
          const finishedSession: InterviewSession = {
            ...session,
            ...fullEval.session,
            sourceMode: session.sourceMode,
            collectionId: session.collectionId,
            collectionName: session.collectionName,
            backedByServer: true,
          };
          questionsRef.current = fullEval.questions;
          onUpdateQuestions(fullEval.questions);
          onSessionStatus(finishedSession.status);
          setBusyAction('');
          setNotice(
            fin.status === 'ok'
              ? `使用模式 · 批改完成并已落库：${fullEval.questions.length} 题，综合 ${fin.overallScore} 分`
              : `${fin.missing_question_ids.length} 题未完成判分，可在复盘页继续补评`,
          );
          onFinishInterview({
            session: finishedSession,
            questions: fullEval.questions,
            savedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
          });
        } catch (err) {
          setBusyAction('');
          setNotice(`批改中断：${err instanceof Error ? err.message : '请稍后重试交卷'}`);
        }
      })();
      return;
    }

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
        ? `展示模式 · 批改完成并已保存面试记录：${result.questions.length} 题，综合 ${overallScore} 分`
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

            {notice ? (
              <div className="risk-banner">
                <span className="kv-key">提示</span>
                <span>{notice}</span>
              </div>
            ) : null}

            <div className="action-row" style={{ justifyContent: 'flex-end' }}>
              {session && (session.status === 'in_progress' || session.status === 'completed') && activeQuestions.length > 0 ? (
                <button
                  type="button"
                  className="btn"
                  disabled={Boolean(busyAction)}
                  onClick={() => onSetRunning(true)}
                >
                  <span>继续进行中场次</span>
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canStart || Boolean(busyAction)}
                onClick={handleStart}
              >
                <Play size={14} aria-hidden="true" />
                <span>
                  {busyAction === 'starting'
                    ? '准备题目中…'
                    : `开始${sourceMode === 'original_questions' ? '原题练习' : mode === 'strict' ? '实战面试' : '练习面试'}`}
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
            disabled={session.status === 'evaluated' || Boolean(busyAction)}
            onClick={handleHandIn}
          >
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>{busyAction === 'evaluating' ? '批改中…' : '交卷并逐题批改'}</span>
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
                    disabled={session.status === 'completed' || Boolean(busyAction)}
                    onClick={handleSkip}
                  >
                    <SkipForward size={14} aria-hidden="true" />
                    <span>{busyAction === 'skipping' ? '跳过中…' : '跳过'}</span>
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
              disabled={
                !answerDraft.trim() ||
                session.status === 'completed' ||
                session.status === 'evaluated' ||
                Boolean(busyAction)
              }
              onClick={handleSubmitAnswer}
            >
              <Send size={14} aria-hidden="true" />
              <span>
                {busyAction === 'answering'
                  ? '面试官思考中…'
                  : currentQ.followupCount >= currentQ.followupLimit
                    ? '提交并下一题'
                    : '提交回答'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
