import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { BookOpenCheck, CheckCircle2, Lock, Play, Send, SkipForward } from 'lucide-react';
import { GlassSelect } from '../components/GlassSelect';
import { api, newOpId } from '../api/client';
import { collectPostQuestions } from '../domain/experienceCollection';
import {
  DEFAULT_FOLLOWUP_LIMIT,
  MAX_MAIN_QUESTIONS,
  currentQuestionIndex,
  evaluateQuestion,
  finalizeSession,
  isAskedQuestion,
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
  LinkedBaguEvalItem,
  ModelConfigMap,
  PracticeFlag,
  ResumeVersion,
  SessionStatus,
  TargetJd,
} from '../types';

export interface InterviewLaunchPreset {
  sourceMode: InterviewSourceMode;
  skillId?: string;
  postId?: string;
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
  /** 原题练习以单篇面经为单位；面经集只提供出处、公司与岗位归属 */
  const practicePosts = useMemo(
    () =>
      skills.flatMap((col) =>
        (col.posts ?? [])
          .map((post) => ({ col, post, questions: collectPostQuestions(post) }))
          .filter((item) => item.questions.length > 0),
      ),
    [skills],
  );

  const [sourceMode, setSourceMode] = useState<InterviewSourceMode>('skill_project');
  const [selectedVersionId, setSelectedVersionId] = useState(versions[versions.length - 1]?.id ?? '');
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [selectedPostId, setSelectedPostId] = useState<string>(practicePosts[0]?.post.id ?? '');
  const [questionCount, setQuestionCount] = useState(4);
  const [followupLimit, setFollowupLimit] = useState(DEFAULT_FOLLOWUP_LIMIT);
  const [currentIdx, setCurrentIdx] = useState(() => currentQuestionIndex(questions));
  const [answerDraft, setAnswerDraft] = useState('');
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [notice, setNotice] = useState('');
  const [busyAction, setBusyAction] = useState<'' | 'starting' | 'answering' | 'skipping' | 'evaluating'>('');
  const [analysisMap, setAnalysisMap] = useState<
    Record<
      string,
      {
        title: string;
        contentMd: string;
        sourceDoc: string | null;
        keyPoints?: string[];
        linkedBaguTopics?: LinkedBaguEvalItem[];
      }
    >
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
    if (launchPreset.postId) {
      /** 原题练习只能由面经集单篇面经发起：面经已不存在时退回默认出题，避免卡在无法切换的配置态 */
      const entry = practicePosts.find((item) => item.post.id === launchPreset.postId);
      if (!entry) {
        setSourceMode('skill_project');
        setNotice('该面经的原题已不可用，已切回 Skill 结合项目出题');
        onSetRunning(false);
        return;
      }
      setSelectedPostId(entry.post.id);
    }
    setSourceMode(launchPreset.sourceMode);
    if (launchPreset.skillId) setSelectedSkillIds([launchPreset.skillId]);
    onSetRunning(false);
  }, [launchPreset?.nonce]);

  useEffect(() => {
    if (session?.id) {
      setCurrentIdx(currentQuestionIndex(questionsRef.current));
    }
  }, [session?.id]);

  const version = versions.find((v) => v.id === selectedVersionId) ?? versions[versions.length - 1];
  const activePostEntry =
    practicePosts.find((item) => item.post.id === selectedPostId) ?? practicePosts[0] ?? null;
  /** 面经被删空后不再停留在既选不了面经、又出不了题的原题练习配置态 */
  useEffect(() => {
    if (sourceMode === 'original_questions' && !activePostEntry) setSourceMode('skill_project');
  }, [sourceMode, activePostEntry]);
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

  /** 服务端模式：后台按并发度 2 预备剩余题位，避免切题等待并防挤压作答请求 */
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
    await Promise.all(Array.from({ length: Math.min(2, pending.length) }, () => worker()));
  };

  const handleStart = () => {
    if (!version || busyAction) return;

    // 使用模式：后端在线且具备面试官 API 凭据 → 走服务端规划 + 逐题 prepare + DB 级考场状态机
    if (backendLive && useInterviewerApi) {
      if (sourceMode === 'original_questions' && (!activePostEntry || activePostEntry.questions.length === 0)) {
        return;
      }
      setBusyAction('starting');
      setNotice('');
      setAnalysisMap({});
      void (async () => {
        try {
          const serverVersionId = await ensureResumeVersionOnServer(version.id);
          const effectiveRole =
            sourceMode === 'original_questions' ? activePostEntry?.col.jobRole || jobRole : jobRole;
          const origList =
            sourceMode === 'original_questions'
              ? (activePostEntry?.questions ?? []).map((item) => item.question)
              : undefined;
          const practiceLabel = activePostEntry
            ? `${activePostEntry.col.name} · ${activePostEntry.post.title}`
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
                  ? practiceLabel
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
            collectionId: sourceMode === 'original_questions' ? activePostEntry?.col.id ?? null : null,
            postId: sourceMode === 'original_questions' ? activePostEntry?.post.id ?? null : null,
            postTitle: sourceMode === 'original_questions' ? activePostEntry?.post.title : undefined,
            collectionName:
              sourceMode === 'original_questions'
                ? practiceLabel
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
      if (!activePostEntry || activePostEntry.questions.length === 0) return;
      const count = Math.min(questionCount, activePostEntry.questions.length);
      const slots = planOriginalQuestionSlots({
        sessionId,
        collection: activePostEntry.col,
        originalQuestions: activePostEntry.questions,
        questionCount: count,
        followupLimit,
        baguChunks,
        jobRole: activePostEntry.col.jobRole || jobRole,
      });
      const nextSession: InterviewSession = {
        id: sessionId,
        resumeVersionId: version.id,
        jdId: targetJd?.id ?? null,
        skillIds: [],
        sourceMode: 'original_questions',
        collectionId: activePostEntry.col.id,
        collectionName: activePostEntry.col.name,
        postId: activePostEntry.post.id,
        postTitle: activePostEntry.post.title,
        mode,
        analysisMode: 'general',
        jobRole: activePostEntry.col.jobRole || jobRole,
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
          const contentMd = res.baguChunk?.contentMd ?? res.analysisPack?.referenceAnswerMd ?? '';
          const title =
            res.baguChunk?.title ??
            (res.analysisPack?.linkedBaguTopics?.[0]?.title
              ? `关联考点 · ${res.analysisPack.linkedBaguTopics[0].title}`
              : '项目考察要点');
          const sourceDoc =
            res.baguChunk?.sourceDoc ?? res.analysisPack?.linkedBaguTopics?.[0]?.sourceDoc ?? null;
          if (contentMd || (res.analysisPack?.keyPoints?.length ?? 0) > 0) {
            setAnalysisMap((prev) => ({
              ...prev,
              [currentQ.id]: {
                title,
                contentMd,
                sourceDoc,
                keyPoints: res.analysisPack?.keyPoints,
                linkedBaguTopics: res.analysisPack?.linkedBaguTopics,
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
      const askedQs = questionsRef.current.filter(isAskedQuestion);
      setNotice(`使用模式 · 正在并发逐题批改（0 / ${askedQs.length}）…`);
      void (async () => {
        try {
          const allQs = askedQs;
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
            const missingQs = questionsRef.current.filter(
              (q) => fin.status === 'partial' && fin.missing_question_ids.includes(q.id) && isAskedQuestion(q),
            );
            if (missingQs.length > 0) await runBatch(missingQs);
            fin = await api.evaluations.finalize(session.id, newOpId('eval-fin-retry'));
          }

          const fullEval = await api.evaluations.get(session.id);
          const gradedQuestions = fullEval.questions.filter(isAskedQuestion);
          const finishedSession: InterviewSession = {
            ...session,
            ...fullEval.session,
            sourceMode: session.sourceMode,
            collectionId: session.collectionId,
            postId: session.postId,
            postTitle: session.postTitle,
            collectionName: session.collectionName,
            backedByServer: true,
          };
          questionsRef.current = gradedQuestions;
          onUpdateQuestions(gradedQuestions);
          onSessionStatus(finishedSession.status);
          setBusyAction('');
          setNotice(
            fin.status === 'ok'
              ? `使用模式 · 批改完成并已落库：${gradedQuestions.length} 题，综合 ${fin.overallScore} 分`
              : `${fin.missing_question_ids.length} 题未完成判分，可在复盘页继续补评`,
          );
          onFinishInterview({
            session: finishedSession,
            questions: gradedQuestions,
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
    /** 未出过的题位不判分也不进复盘，避免空槽位的 0 分拖低综合得分 */
    let evaluated = questions.filter(isAskedQuestion);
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
    /** 原题练习只能从面经集的单篇面经发起，本页不再提供第二处入口 */
    const practice = sourceMode === 'original_questions' ? activePostEntry : null;
    const maxOriginalCount = practice ? Math.min(MAX_MAIN_QUESTIONS, practice.questions.length) : 1;
    const effectiveQuestionCount = practice ? Math.min(questionCount, maxOriginalCount) : questionCount;
    const canStart = practice ? true : Boolean(version);

    return (
      <div className="page-container view-animate">
        <div className="page-inner" style={{ maxWidth: 820 }}>
          <div className="list-head" style={{ marginBottom: 0 }}>
            <span className="list-head-title">靶向模拟面试</span>
            {practice ? (
              <div className="toolbar-group">
                <span className="chip chip-accent">
                  面经原题 · {practice.col.name} · {practice.post.title}
                </span>
                <button type="button" className="btn btn-ghost" onClick={() => setSourceMode('skill_project')}>
                  退出原题练习
                </button>
              </div>
            ) : null}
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
            <div className="exam-setup-grid">
              {!practice ? (
                <>
                  <div className="field-group">
                    <span className="field-label" id="setup-resume-ver-label">
                      参面简历版本
                    </span>
                    <GlassSelect
                      ariaLabelledBy="setup-resume-ver-label"
                      value={selectedVersionId}
                      onChange={setSelectedVersionId}
                      options={versions.map((v) => ({
                        value: v.id,
                        label: `v${v.versionNo} ${v.label}`,
                      }))}
                    />
                  </div>

                  <div className="field-group">
                    <span className="field-label" id="setup-skill-label">
                      出题策略 Skill
                    </span>
                    <GlassSelect
                      ariaLabelledBy="setup-skill-label"
                      value={
                        selectedSkillIds.length > 0 && distilledSkills.some((s) => s.id === selectedSkillIds[0])
                          ? selectedSkillIds[0]
                          : ''
                      }
                      onChange={(val) => setSelectedSkillIds(val ? [val] : [])}
                      options={[
                        { value: '', label: '通用' },
                        ...distilledSkills.map((s) => ({ value: s.id, label: s.name })),
                      ]}
                      footerAction={
                        distilledSkills.length === 0 && onOpenKnowledge
                          ? { label: '去面经集提炼 →', onClick: onOpenKnowledge }
                          : undefined
                      }
                    />
                  </div>
                </>
              ) : null}

              <div className="field-group">
                <label className="field-label" htmlFor="setup-qcount">
                  {practice ? '练习题数' : '单场主问题数'}：{effectiveQuestionCount} 题
                </label>
                <input
                  id="setup-qcount"
                  type="range"
                  min={practice ? 1 : 2}
                  max={practice ? Math.max(1, maxOriginalCount) : MAX_MAIN_QUESTIONS}
                  value={effectiveQuestionCount}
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

            <div className="field-group">
              <div className="kv-line">
                <span className="kv-key">目标岗位</span>
                <span>{practice ? practice.col.jobRole || jobRole : jobRole}</span>
              </div>
              {!practice ? (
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
                    : `开始${practice ? '原题练习' : mode === 'strict' ? '实战面试' : '练习面试'}`}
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
              {fetchedAnalysis?.keyPoints && fetchedAnalysis.keyPoints.length > 0 ? (
                <div className="tag-row">
                  {fetchedAnalysis.keyPoints.map((kp) => (
                    <span key={kp} className="chip">
                      {kp}
                    </span>
                  ))}
                </div>
              ) : null}
              {boundBagu && boundBagu.contentMd ? (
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
