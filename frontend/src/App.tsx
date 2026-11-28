import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock } from 'lucide-react';
import {
  api,
  hasStageApiConfigured,
  newOpId,
  probeBackendInfo,
  streamCopilot,
  type BackendProbeInfo,
} from './api/client';
import type { ImportPayload } from './components/MultimodalImportModal';
import { AssistantDraft, ResumeWorkspacePage } from './pages/ResumeWorkspacePage';
import { GUIDE_TEXT, PersistentCopilot } from './components/PersistentCopilot';
import { TopBar } from './components/TopBar';
import { OnboardingTour } from './onboarding/OnboardingTour';
import { ReceiptPopup } from './components/ReceiptPopup';
import { GuideReplayDialog, OnboardingOfferDialog } from './onboarding/OnboardingDialogs';
import {
  hasOnboardingBeenOffered,
  markOnboardingOffered,
} from './onboarding/onboardingStore';
import { applySuggestion, patchLabel } from './domain/diff';
import { apiKeyMissingNotice, backendOfflineNotice } from './domain/degraded';
import { belongsToExemplarDoc, buildExemplarImportRows } from './domain/exemplarDocs';
import { createEmptyCollection, createExperiencePost } from './domain/experienceCollection';
import { currentQuestionIndex, markCopilotAssist } from './domain/interviewEngine';
import { analyzeLocally } from './domain/localAnalysis';
import {
  getModuleDef,
  normalizeModules,
  parseBulletItems,
  parseMarkdownToModules,
  renderResumeContentMd,
} from './domain/resumeModules';
import {
  ModelProfileLibrary,
  emptyBindings,
  emptyLibrary,
  libraryFromLegacyConfig,
  libraryWithClearedKeys,
  resolveModelConfigMap,
} from './domain/modelProfiles';
import {
  ThemePreference,
  applyThemePreference,
  nextThemePreference,
  readThemePreference,
  subscribeAutoTheme,
} from './stores/theme';
import {
  DEMO_DATA_CLIENT_ID,
  WorkspaceDataMode,
  claimOp,
  clearOpLog,
  deterministicOpId,
  getOrCreateClientId,
  hasStoredApiKeys,
  readDataMode,
  readModelConfigRaw,
  readModelLibraryRaw,
  readWorkspaceJson,
  removeWorkspaceNamespace,
  resetClientId,
  sessionOpId,
  setActiveDataClientId,
  writeDataMode,
  writeModelConfigRaw,
  writeModelLibraryRaw,
  writeWorkspaceJson,
} from './stores/workspace';
import { DemoSnapshotData, ensureDemoSnapshot } from './data/demoSnapshot';
import {
  INITIAL_BAGU_CHUNKS,
  INITIAL_RESUME_VERSIONS,
  INITIAL_TARGET_JDS,
  createBlankResumeDocument,
} from './data/mockSeed';
import type { InterviewLaunchPreset } from './pages/MockInterviewPage';

const ModelConfigModal = lazy(() =>
  import('./components/ModelConfigModal').then((m) => ({ default: m.ModelConfigModal })),
);
const MultimodalImportModal = lazy(() =>
  import('./components/MultimodalImportModal').then((m) => ({ default: m.MultimodalImportModal })),
);
const EvaluationReviewPage = lazy(() =>
  import('./pages/EvaluationReviewPage').then((m) => ({ default: m.EvaluationReviewPage })),
);
const KnowledgeCenterPage = lazy(() =>
  import('./pages/KnowledgeCenterPage').then((m) => ({ default: m.KnowledgeCenterPage })),
);
const MistakeBookPage = lazy(() =>
  import('./pages/MistakeBookPage').then((m) => ({ default: m.MistakeBookPage })),
);
const MockInterviewPage = lazy(() =>
  import('./pages/MockInterviewPage').then((m) => ({ default: m.MockInterviewPage })),
);
import {
  AnalysisMode,
  AnalysisProgressState,
  AnalysisStepItem,
  BaguChunk,
  CopilotMessage,
  CopilotResumeDiffProposal,
  CopilotSession,
  CopilotToolTrace,
  DiffSuggestion,
  ExemplarChunk,
  InterviewMode,
  InterviewQuestionItem,
  InterviewRecord,
  InterviewSession,
  InterviewSkill,
  MistakeItem,
  ModelStageKey,
  ModelConfigMap,
  NavTab,
  ResumeDocument,
  ResumeModules,
  ResumeVersion,
  TargetJd,
  UserPersona,
  VersionAnalysisSnapshot,
} from './types';

function readInitialTab(): NavTab {
  const params = new URLSearchParams(window.location.search);
  const t = params.get('tab');
  if (t === 'resume' || t === 'knowledge' || t === 'interview' || t === 'evaluation' || t === 'mistakes') {
    return t;
  }
  return 'resume';
}

/** 本机模型库：优先读新结构，其次迁移用户旧配置；首次使用默认留空由用户自行添加供应商 */
function readInitialModelLibrary(): ModelProfileLibrary {
  const libraryRaw = readModelLibraryRaw();
  if (libraryRaw) {
    try {
      const parsed = JSON.parse(libraryRaw) as Partial<ModelProfileLibrary>;
      if (Array.isArray(parsed.profiles)) {
        return {
          profiles: parsed.profiles,
          bindings: { ...emptyBindings(), ...parsed.bindings },
          vendors: Array.isArray(parsed.vendors) ? parsed.vendors : undefined,
        };
      }
    } catch {
      // 结构损坏时回落空库
    }
  }

  const legacyRaw = readModelConfigRaw();
  if (legacyRaw) {
    try {
      const parsed = JSON.parse(legacyRaw) as Partial<ModelConfigMap>;
      const hasAnyConfigured = Object.values(parsed).some(
        (slot) => slot && (slot.apiKey?.trim() || slot.model?.trim() || slot.baseUrl?.trim()),
      );
      if (hasAnyConfigured) {
        return libraryFromLegacyConfig(parsed);
      }
    } catch {
      // 忽略损坏的旧配置
    }
  }
  return { ...emptyLibrary(), vendors: [] };
}

const EMPTY_RESUME_FALLBACK = createBlankResumeDocument('我的简历', '');

/**
 * 「使用」模式的本机数据装载：按 clientId 分区读取，逻辑与首屏初始化共用，
 * 切换数据面时可整体水合，避免各状态分散回落导致的半新半旧。
 */
function loadUsageWorkspace(clientId: string) {
  const loadedResumes = readWorkspaceJson<ResumeDocument[] | null>(clientId, 'resumes', null);
  const effectiveResumes = Array.isArray(loadedResumes) ? loadedResumes : [];
  const savedSessions = readWorkspaceJson<CopilotSession[] | null>(clientId, 'copilot_sessions', null);
  let sessions: CopilotSession[];
  if (Array.isArray(savedSessions) && savedSessions.length > 0) {
    sessions = savedSessions.map(normalizeCopilotSession);
  } else {
    const now = Date.now();
    sessions = [
      {
        id: 'cs-default',
        title: '使用指引',
        createdAt: now,
        updatedAt: now,
        messages: [
          {
            id: 'cp-guide',
            role: 'assistant',
            content: GUIDE_TEXT,
          },
        ],
        toolTraces: [],
      },
    ];
  }
  return {
    persona: readWorkspaceJson<UserPersona>(clientId, 'persona', {
      configured: false,
      targetRole: '',
      stage: '日常实习',
      backgroundNote: '',
    }),
    resumes: effectiveResumes,
    activeResumeId: readWorkspaceJson<string>(clientId, 'active_resume_id', effectiveResumes[0]?.id ?? ''),
    exemplars: readWorkspaceJson<ExemplarChunk[]>(clientId, 'exemplars', []),
    skills: readWorkspaceJson<InterviewSkill[]>(clientId, 'collections', []),
    interviewRecords: readWorkspaceJson<InterviewRecord[]>(clientId, 'interview_records', []),
    mistakes: readWorkspaceJson<MistakeItem[]>(clientId, 'mistakes', []),
    copilotSessions: sessions,
    activeCopilotSessionId: readWorkspaceJson<string>(clientId, 'active_copilot_session_id', ''),
  };
}

/** 恢复运行态：会话内未完成的流式与进行中痕迹一律归一化为终态 */
function normalizeCopilotSession(session: CopilotSession): CopilotSession {
  return {
    ...session,
    messages: (session.messages ?? []).map((m) => ({
      ...m,
      streaming: false,
      toolTraces: m.toolTraces?.map((t) => (t.status === 'running' ? { ...t, status: 'done' as const } : t)),
    })),
    toolTraces: (session.toolTraces ?? []).map((t) =>
      t.status === 'running' ? { ...t, status: 'done' as const } : t,
    ),
  };
}

export function App() {
  const params = new URLSearchParams(window.location.search);
  const initialExamParam = params.get('exam');
  const initialModalParam = params.get('modal');

  const [activeTab, setActiveTab] = useState<NavTab>(readInitialTab);

  // 匿名工作区身份：首访生成、本机保存，换设备可复制找回（需在依赖它的本地持久化状态之前初始化）
  const [clientId, setClientId] = useState(getOrCreateClientId);
  // 数据面开关：示例（指纹灯熄灭，内置快照只读）/ 使用（指纹灯点亮，本机真实记录）
  const [dataMode, setDataMode] = useState<WorkspaceDataMode>(readDataMode);
  const [themePref, setThemePref] = useState<ThemePreference>(readThemePreference);

  useEffect(() => {
    applyThemePreference(themePref);
    if (themePref !== 'auto') return undefined;
    return subscribeAutoTheme(() => {
      applyThemePreference('auto');
    });
  }, [themePref]);

  const handleCycleTheme = useCallback(() => {
    setThemePref((prev) => nextThemePreference(prev));
  }, []);
  const [snapshot, setSnapshot] = useState<DemoSnapshotData | null>(null);
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const [modeNotice, setModeNotice] = useState<string | null>(null);
  /** 切换数据面期间关闭本地写入，避免把示例快照落进用户分区 */
  const [localWriteEnabled, setLocalWriteEnabled] = useState(true);
  // 每次递增都强制重新水合当前分区（清除本机缓存后使用）
  const [hydrationNonce, setHydrationNonce] = useState(0);
  // 本机分区数据只在首屏解析一次，切换数据面时再重新读取
  const usageSeedRef = useRef<ReturnType<typeof loadUsageWorkspace> | null>(null);
  const usageSeed = () => (usageSeedRef.current ??= loadUsageWorkspace(clientId));

  /* ---------------------------------------------------- 首次进入引导 / 示例提示 */
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingOfferOpen, setOnboardingOfferOpen] = useState(false);
  const [guideDialogOpen, setGuideDialogOpen] = useState(false);
  /** 引导统一跑在示例模式；中途退出时回到进入前的数据面 */
  const onboardingReturnModeRef = useRef<WorkspaceDataMode>('demo');

  const [persona, setPersona] = useState<UserPersona>(() => usageSeed().persona);
  const [modelLibrary, setModelLibrary] = useState<ModelProfileLibrary>(readInitialModelLibrary);
  const [modelModalOpen, setModelModalOpen] = useState(initialModalParam === 'models');
  const [copilotHover, setCopilotHover] = useState(false);
  const [copilotPinned, setCopilotPinned] = useState(false);
  const [copilotComposerFocused, setCopilotComposerFocused] = useState(false);
  const copilotLeaveTimerRef = useRef<number | null>(null);
  const copilotOpen = copilotHover || copilotPinned || copilotComposerFocused;

  const clearCopilotLeaveTimer = () => {
    if (copilotLeaveTimerRef.current !== null) {
      window.clearTimeout(copilotLeaveTimerRef.current);
      copilotLeaveTimerRef.current = null;
    }
  };

  const handleCopilotDockEnter = () => {
    clearCopilotLeaveTimer();
    setCopilotHover(true);
  };

  const handleCopilotDockLeave = () => {
    clearCopilotLeaveTimer();
    copilotLeaveTimerRef.current = window.setTimeout(() => {
      setCopilotHover(false);
    }, 220);
  };

  const openCopilotPinned = () => {
    clearCopilotLeaveTimer();
    setCopilotPinned(true);
    setCopilotHover(true);
  };

  const closeCopilotPod = () => {
    clearCopilotLeaveTimer();
    setCopilotPinned(false);
    setCopilotHover(false);
    setCopilotComposerFocused(false);
  };

  const backendLiveRef = useRef(false);
  const [backendInfo, setBackendInfo] = useState<BackendProbeInfo>({ live: false, llmMode: 'stub' });
  const syncedResumeIdsRef = useRef<Set<string>>(new Set());
  const editSyncTimerRef = useRef<number | null>(null);

  // 多简历状态：每份简历独立维护版本链（modules 真源）及按版本归档的分析结果
  const [resumes, setResumes] = useState<ResumeDocument[]>(() => usageSeed().resumes);
  const [activeResumeId, setActiveResumeId] = useState<string>(() => usageSeed().activeResumeId);
  const [useExemplarRag, setUseExemplarRag] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisProgress, setAnalysisProgress] = useState<AnalysisProgressState | null>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const lastAnalysisCtxRef = useRef<{
    resumeId: string;
    versionId: string;
    mode: AnalysisMode;
    jdIdParam: string | null;
    jdId: string;
    jdTitle: string;
    targetJdText?: string;
    useExemplarRag: boolean;
    recallMatches: Record<string, { exemplarIds: string[]; engine: 'bm25+vector' | 'bm25' | 'none' }>;
  } | null>(null);
  const [assistantDraft, setAssistantDraft] = useState<AssistantDraft | null>(null);

  // JD 资产（由用户自行引入，内容为空自动退回通用诊断模式）
  const [targetJds, setTargetJds] = useState<TargetJd[]>([]);
  const [activeJdId, setActiveJdId] = useState('');
  const [adHocJdText, setAdHocJdText] = useState('');

  // Knowledge assets state（面经集与面试记录按 clientId 本地持久化，在线时同步服务端）
  const [exemplars, setExemplars] = useState<ExemplarChunk[]>(() => usageSeed().exemplars);
  const [skills, setSkills] = useState<InterviewSkill[]>(() => usageSeed().skills);
  const [baguChunks, setBaguChunks] = useState<BaguChunk[]>(INITIAL_BAGU_CHUNKS);
  // 回执统一走弹窗（4 秒自动消失），以自增序号保证重复文案也能重新弹出
  const [assetNotice, setAssetNotice] = useState<{ id: number; text: string } | null>(null);
  const assetNoticeSeq = useRef(0);
  const setAssetNote = useCallback((text: string) => {
    assetNoticeSeq.current += 1;
    setAssetNotice({ id: assetNoticeSeq.current, text });
  }, []);
  const [embeddingSyncing, setEmbeddingSyncing] = useState(false);
  const [embeddingProgressLabel, setEmbeddingProgressLabel] = useState('');

  const refreshKnowledgeFromBackend = async () => {
    if (!backendLiveRef.current) return;
    const [baguRes, exRes] = await Promise.allSettled([
      api.knowledge.listBagu({ limit: 300 }),
      api.knowledge.listExemplars(),
    ]);
    if (baguRes.status === 'fulfilled' && baguRes.value.items.length > 0) {
      setBaguChunks(baguRes.value.items);
    }
    if (exRes.status === 'fulfilled') {
      setExemplars(exRes.value.items);
    }
  };

  const handleSyncKnowledgeEmbeddings = (scope: 'all' | 'bagu' | 'exemplars' = 'all', force = false) => {
    if (!backendLiveRef.current || embeddingSyncing) return;
    if (!canUseApi('embedding')) {
      setModelModalOpen(true);
      setAssetNote('请先在模型配置中绑定本地或云端向量模型（Embedding）后再执行统一向量化');
      return;
    }
    setEmbeddingSyncing(true);
    setEmbeddingProgressLabel('向量化中…');
    setAssetNote('正在分批向量化知识库切片…');
    void api.knowledge
      .syncEmbeddingsBatched({ scope, force, batchLimit: 24 }, modelConfig, (prog) => {
        const scoped = scope === 'bagu' ? prog.stats.bagu : scope === 'exemplars' ? prog.stats.exemplars : prog.stats;
        const label = `向量化中 (${scoped.ready}/${scoped.total})…`;
        setEmbeddingProgressLabel(label);
        setAssetNote(label);
      })
      .then(async (res) => {
        await refreshKnowledgeFromBackend();
        setAssetNote(
          res.processedTotal > 0
            ? `统一向量化完成：八股 ${res.processedBagu} 条、模范切片 ${res.processedExemplars} 条（${res.dim}维）`
            : `当前全部 ${res.stats.total} 条记录均已向量化`,
        );
      })
      .catch((err) => {
        setAssetNote(`统一向量化失败：${err instanceof Error ? err.message : '请检查向量模型配置'}`);
      })
      .finally(() => {
        setEmbeddingSyncing(false);
        setEmbeddingProgressLabel('');
      });
  };

  // Import modal state
  const [importModalState, setImportModalState] = useState<{
    open: boolean;
    target: '个人简历' | '新简历' | '模范简历' | '大厂面经' | '八股文切片' | '目标JD';
    collectionId?: string;
  }>({
    open: initialModalParam === 'import',
    target: '个人简历',
  });

  // Mock interview state & saved records
  const [interviewMode, setInterviewMode] = useState<InterviewMode>(
    initialExamParam === 'practice' ? 'practice' : 'strict',
  );
  const [interviewRunning, setInterviewRunning] = useState(
    initialExamParam === 'strict' || initialExamParam === 'practice',
  );
  const [interviewQuestions, setInterviewQuestions] = useState<InterviewQuestionItem[]>([]);
  const [interviewSession, setInterviewSession] = useState<InterviewSession | null>(null);
  const [interviewRecords, setInterviewRecords] = useState<InterviewRecord[]>(() => usageSeed().interviewRecords);
  const [activeRecordId, setActiveRecordId] = useState<string>('');
  const [resumingEval, setResumingEval] = useState(false);
  const [launchPreset, setLaunchPreset] = useState<InterviewLaunchPreset | null>(null);

  // Mistake book state（按 clientId 本地持久化 + 服务端双写同步）
  const [mistakes, setMistakes] = useState<MistakeItem[]>(() => usageSeed().mistakes);

  // Copilot 多会话（各自独立记忆与工具轨迹，按 clientId 本地持久化）
  const [copilotSessions, setCopilotSessions] = useState<CopilotSession[]>(() => usageSeed().copilotSessions);
  const [activeCopilotSessionId, setActiveCopilotSessionId] = useState<string>(() =>
    readWorkspaceJson<string>(clientId, 'active_copilot_session_id', ''),
  );
  const [runningCopilotSessionIds, setRunningCopilotSessionIds] = useState<string[]>([]);

  const activeCopilotSession = useMemo(
    () => copilotSessions.find((s) => s.id === activeCopilotSessionId) ?? copilotSessions[0],
    [copilotSessions, activeCopilotSessionId],
  );
  const isCopilotRunning = runningCopilotSessionIds.length > 0;

  /* 示例模式为只读快照：本地写入整体旁路，用户分区只在「使用」模式且水合完成后才更新 */
  const persistLocal = (namespace: string, value: unknown) => {
    if (dataMode === 'demo' || !localWriteEnabled) return;
    writeWorkspaceJson(clientId, namespace, value);
  };

  useEffect(() => {
    persistLocal('persona', persona);
  }, [dataMode, localWriteEnabled, clientId, persona]);

  useEffect(() => {
    persistLocal('resumes', resumes);
  }, [dataMode, localWriteEnabled, clientId, resumes]);

  useEffect(() => {
    persistLocal('active_resume_id', activeResumeId);
  }, [dataMode, localWriteEnabled, clientId, activeResumeId]);

  useEffect(() => {
    persistLocal('exemplars', exemplars);
  }, [dataMode, localWriteEnabled, clientId, exemplars]);

  useEffect(() => {
    persistLocal('collections', skills);
  }, [dataMode, localWriteEnabled, clientId, skills]);

  useEffect(() => {
    persistLocal('interview_records', interviewRecords);
  }, [dataMode, localWriteEnabled, clientId, interviewRecords]);

  useEffect(() => {
    persistLocal('mistakes', mistakes);
  }, [dataMode, localWriteEnabled, clientId, mistakes]);

  useEffect(() => {
    if (dataMode === 'demo' || !localWriteEnabled) return;
    const isStreaming = copilotSessions.some((s) => s.messages.some((m) => m.streaming));
    if (!isStreaming) {
      persistLocal('copilot_sessions', copilotSessions);
      return;
    }
    const timer = window.setTimeout(() => {
      persistLocal('copilot_sessions', copilotSessions);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [dataMode, localWriteEnabled, clientId, copilotSessions]);

  useEffect(() => {
    if (activeCopilotSession?.id) {
      persistLocal('active_copilot_session_id', activeCopilotSession.id);
    }
  }, [dataMode, localWriteEnabled, clientId, activeCopilotSession?.id]);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', activeTab);
    window.history.replaceState({}, '', url.toString());
  }, [activeTab]);

  /* ------------------------------------------------------------------ 数据面水合 */

  /** 把示例快照灌入各状态：只做展示层水合，不写本机分区 */
  const applySnapshot = (snap: DemoSnapshotData) => {
    setSnapshot(snap);
    setPersona({ ...snap.persona });
    setResumes(structuredClone(snap.resumes));
    setActiveResumeId(snap.activeResumeId);
    setExemplars([...snap.exemplars]);
    setSkills(structuredClone(snap.skills));
    setInterviewRecords(structuredClone(snap.interviewRecords));
    setMistakes(snap.mistakes.map((item) => ({ ...item })));
    setCopilotSessions(structuredClone(snap.copilotSessions));
    setActiveCopilotSessionId(snap.activeCopilotSessionId);
    // 目标 JD 资产不入快照导出，示例模式直接挂内置种子 JD 并默认选中第一条
    const demoJds = structuredClone(INITIAL_TARGET_JDS);
    setTargetJds(demoJds);
    setActiveJdId(demoJds[0]?.id ?? '');
    setAdHocJdText('');
    // 示例记录只读：进行中的面试不重放，复盘批改与错题本展示已归档场次
    setInterviewSession(null);
    setInterviewQuestions([]);
    setInterviewRunning(false);
    setAnalysisProgress(null);
    setAnalyzing(false);
  };

  const loadDemoSnapshot = async () => {
    setSnapshotFailed(false);
    try {
      applySnapshot(await ensureDemoSnapshot());
      return true;
    } catch {
      setSnapshotFailed(true);
      return false;
    }
  };

  /** 切回「使用」模式：本机分区秒开，服务端数据随后由同一水合接口覆盖最新态 */
  const hydrateFromUsage = () => {
    const local = loadUsageWorkspace(clientId);
    setPersona(local.persona);
    setResumes(local.resumes);
    setActiveResumeId(local.activeResumeId);
    setExemplars(local.exemplars);
    setSkills(local.skills);
    setInterviewRecords(local.interviewRecords);
    setMistakes(local.mistakes);
    setCopilotSessions(local.copilotSessions);
    setActiveCopilotSessionId(local.activeCopilotSessionId);
    // 清掉示例模式的种子 JD，避免切回使用模式后在后端数据到达前串到本机分区
    setTargetJds([]);
    setActiveJdId('');
    setSnapshot(null);
  };

  /* ------------------------------------------------------------- 示例 / 使用 切换 */

  useEffect(() => {
    if (!modeNotice) return;
    const timer = window.setTimeout(() => setModeNotice(null), 2800);
    return () => window.clearTimeout(timer);
  }, [modeNotice]);

  const isDemoReadOnly = dataMode === 'demo';
  const notifyDemoReadOnly = () => {
    setModeNotice('示例模式仅支持浏览，点击右上角指纹切到使用模式即可编辑');
  };
  const guardWrite = <T extends unknown[]>(fn: (...args: T) => void) => (...args: T) => {
    if (isDemoReadOnly) {
      notifyDemoReadOnly();
      return;
    }
    fn(...args);
  };

  const demoTemplateRecord = useMemo(() => {
    if (!isDemoReadOnly) return null;
    const pool = snapshot?.interviewRecords ?? interviewRecords;
    return (
      pool.find((r) => r.session.overallScore === 69) ??
      pool.find((r) => r.session.id === 'sess-9e89aca5cb99') ??
      pool[0] ??
      null
    );
  }, [isDemoReadOnly, snapshot, interviewRecords]);

  /** 指纹按钮 / 引导流程共用的数据面切换；silent 用于引导内部静默切换 */
  const applyDataMode = (next: WorkspaceDataMode, options?: { silent?: boolean }) => {
    writeDataMode(next);
    setActiveDataClientId(next === 'demo' ? DEMO_DATA_CLIENT_ID : clientId);
    // 切换过程中先关闭本地写入，水合完成再放开，避免把示例快照落进用户分区
    setLocalWriteEnabled(false);
    setDataMode(next);
    if (!options?.silent) {
      setModeNotice(
        next === 'demo'
          ? '当前是示例模式 · 内置示例记录，改动不影响你的真实数据'
          : '当前是使用模式 · 你的真实记录，改动写入本机与服务端分区',
      );
    }
  };

  const handleToggleDataMode = () => {
    applyDataMode(dataMode === 'demo' ? 'usage' : 'demo');
  };

  /* ------------------------------------------------------- 引导：首次进入与重播 */

  // 每个浏览器首次进入时询问是否走一遍引导；看过一次即不再打扰
  useEffect(() => {
    if (hasOnboardingBeenOffered()) return;
    const timer = window.setTimeout(() => {
      markOnboardingOffered();
      setOnboardingOfferOpen(true);
    }, 1400);
    return () => window.clearTimeout(timer);
  }, []);

  /** 引导统一在示例模式下进行；结束后再切到使用模式开始真实编辑 */
  const startOnboarding = () => {
    onboardingReturnModeRef.current = dataMode;
    setOnboardingOfferOpen(false);
    setGuideDialogOpen(false);
    if (dataMode !== 'demo') applyDataMode('demo', { silent: true });
    setOnboardingOpen(true);
  };

  const finishOnboarding = (choice: 'edit' | 'models') => {
    setOnboardingOpen(false);
    if (dataMode !== 'usage') applyDataMode('usage');
    setActiveTab('resume');
    if (choice === 'models') setModelModalOpen(true);
  };

  const skipOnboarding = () => {
    setOnboardingOpen(false);
    const back = onboardingReturnModeRef.current;
    if (back !== dataMode) applyDataMode(back, { silent: true });
  };

  const showTextGuide = () => {
    setGuideDialogOpen(false);
    openCopilotPinned();
    // 纯聊天问答不写业务数据，示例模式下也允许发送
    handleCopilotSend('系统功能怎么使用？给我一份操作引导');
  };

  /** 示例记录被改乱后回到初始快照：重新灌入内置记录 */
  const handleResetDemoData = () => {
    void loadDemoSnapshot();
    setModeNotice('示例记录已重置为内置快照');
  };

  // 示例模式只灌入内置快照；「使用」模式先读本机分区再拉服务端最新态，后端离线时保持本地兜底
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (dataMode === 'demo') {
        setActiveDataClientId(DEMO_DATA_CLIENT_ID);
        if (!(await loadDemoSnapshot()) || cancelled) return;
        setLocalWriteEnabled(true);
        const demoInfo = await probeBackendInfo();
        backendLiveRef.current = demoInfo.live;
        if (cancelled) return;
        setBackendInfo(demoInfo);
        // 八股切片走服务端 public 分区：只读、不含用户数据，让示例题库与真实题量一致
        if (!demoInfo.live) {
          setAssetNote('后端接口未连通：题库暂显示内置示例切片；请确认已登录并通过正式部署地址访问');
          return;
        }
        try {
          const baguRes = await api.knowledge.listBagu({ limit: 300 });
          if (!cancelled && baguRes.items.length > 0) setBaguChunks(baguRes.items);
        } catch {
          // 拉取失败保留内置切片
          if (!cancelled) setAssetNote('题库接口请求失败：暂显示内置示例切片，请刷新重试');
        }
        return;
      }

      setActiveDataClientId(clientId);
      hydrateFromUsage();
      setLocalWriteEnabled(true);

      const info = await probeBackendInfo();
      backendLiveRef.current = info.live;
      if (cancelled) return;
      setBackendInfo(info);
      if (!info.live) {
        setAssetNote('后端接口未连通：知识库暂显示内置示例切片；请确认已登录并通过正式部署地址访问（本地/工作台预览不连接线上后端）');
        return;
      }

      const [pRes, baguRes, exRes, skillRes, jdRes, mkRes, resumesRes, interviewsRes] = await Promise.allSettled([
        api.persona.get(),
        api.knowledge.listBagu({ limit: 300 }),
        api.knowledge.listExemplars(),
        api.knowledge.listSkills(),
        api.jds.list(),
        api.mistakes.list(),
        api.resumes.list(),
        api.interviews.list(),
      ]);
      if (cancelled) return;

      if (pRes.status === 'fulfilled' && pRes.value.persona) {
        setPersona(pRes.value.persona);
      }
      if (baguRes.status === 'fulfilled' && baguRes.value.items.length > 0) {
        setBaguChunks(baguRes.value.items);
      } else {
        setAssetNote('题库接口未返回题目：当前显示内置示例切片，请刷新页面重试');
      }
      if (exRes.status === 'fulfilled' && exRes.value.items.length > 0) {
        setExemplars(exRes.value.items);
      }
      if (skillRes.status === 'fulfilled' && skillRes.value.items.length > 0) {
        setSkills(
          skillRes.value.items.map((item) => ({
            ...item,
            posts: Array.isArray(item.posts) ? item.posts : [],
            skillGenerated: Boolean(item.skillGenerated),
          })),
        );
      }
      if (jdRes.status === 'fulfilled' && jdRes.value.items.length > 0) {
        setTargetJds(jdRes.value.items);
        setActiveJdId(jdRes.value.items[0].id);
      }
      if (mkRes.status === 'fulfilled' && mkRes.value.items.length > 0) {
        setMistakes(mkRes.value.items as MistakeItem[]);
      }
      if (resumesRes.status === 'fulfilled' && resumesRes.value.items.length > 0) {
        const details = await Promise.allSettled(
          resumesRes.value.items.map((item) => api.resumes.get(item.id)),
        );
        if (cancelled) return;
        const docs: ResumeDocument[] = [];
        for (const d of details) {
          if (d.status !== 'fulfilled' || d.value.versions.length === 0) continue;
          const { resume, versions: vers } = d.value;
          syncedResumeIdsRef.current.add(resume.id);
          const analysisByVersion: Record<string, VersionAnalysisSnapshot> = {};
          const mappedVersions: ResumeVersion[] = vers.map((v) => {
            if (v.lastAnalysisReport && typeof v.lastAnalysisReport === 'object') {
              const snap = v.lastAnalysisReport as Partial<VersionAnalysisSnapshot>;
              if (Array.isArray(snap.suggestions)) {
                analysisByVersion[v.id] = {
                  versionId: v.id,
                  analyzedJdId: String(snap.analyzedJdId ?? ''),
                  analyzedJdTitle: String(snap.analyzedJdTitle ?? '通用基准诊断'),
                  analyzedAt: String(snap.analyzedAt ?? ''),
                  suggestions: snap.suggestions as DiffSuggestion[],
                  analysisNote: typeof snap.analysisNote === 'string' ? snap.analysisNote : undefined,
                  engine: snap.engine === 'api' || snap.engine === 'demo' ? snap.engine : undefined,
                  globalSummary: Array.isArray(snap.globalSummary) ? snap.globalSummary : undefined,
                };
              }
            }
            return {
              id: v.id,
              versionNo: v.versionNo,
              label: v.label,
              createdAt: v.createdAt,
              changeSummary: v.changeSummary,
              contentMd: v.contentMd,
              modules: v.modules,
            };
          });
          docs.push({
            id: resume.id,
            title: resume.title,
            createdAt: resume.createdAt,
            updatedAt: mappedVersions[mappedVersions.length - 1]?.createdAt ?? resume.createdAt,
            activeVersionId:
              resume.currentVersionId ?? mappedVersions[mappedVersions.length - 1].id,
            versions: mappedVersions,
            analysisByVersion,
          });
        }
        if (docs.length > 0) {
          setResumes(docs);
          setActiveResumeId((prev) => (docs.some((d) => d.id === prev) ? prev : docs[0].id));
        }
      }
      if (interviewsRes.status === 'fulfilled' && interviewsRes.value.items.length > 0) {
        const list = interviewsRes.value.items;
        // 断点恢复：若存在进行中的会话，拉取其完整题目与进度
        const activeInProgress = list.find((s) => s.status === 'in_progress');
        if (activeInProgress) {
          try {
            const detail = await api.interviews.get(activeInProgress.id);
            if (!cancelled) {
              setInterviewSession({
                ...detail.session,
                sourceMode: detail.session.sourceMode ?? 'skill_project',
                backedByServer: true,
              });
              setInterviewQuestions(detail.questions);
              setInterviewMode(detail.session.mode);
            }
          } catch {
            // 忽略单条恢复失败
          }
        }
        // 拉取历史已交卷/批改中/已批改记录（最近 12 场）
        const finishedList = list.filter((s) => s.status !== 'in_progress').slice(0, 12);
        if (finishedList.length > 0) {
          const evalDetails = await Promise.allSettled(
            finishedList.map((s) => api.evaluations.get(s.id)),
          );
          if (!cancelled) {
            const restored: InterviewRecord[] = [];
            for (const item of evalDetails) {
              if (item.status !== 'fulfilled') continue;
              const sess: InterviewSession = {
                ...item.value.session,
                sourceMode: item.value.session.sourceMode ?? 'skill_project',
                backedByServer: true,
              };
              restored.push({
                session: sess,
                questions: item.value.questions,
                savedAt: sess.createdAt ? new Date(sess.createdAt).toLocaleString('zh-CN', { hour12: false }) : '历史记录',
              });
            }
            if (restored.length > 0) {
              setInterviewRecords(restored);
              setActiveRecordId((prev) => (restored.some((r) => r.session.id === prev) ? prev : restored[0].session.id));
            }
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clientId, dataMode, hydrationNonce]);

  const handleUpdatePersona = (next: UserPersona) => {
    setPersona(next);
    if (!backendLiveRef.current) return;
    if (!next.configured) {
      void api.persona.clear().catch(() => undefined);
    } else {
      void api.persona.save(next, newOpId('persona')).catch(() => undefined);
    }
  };

  /* 阶段实际生效的配置由「模型库 + 绑定」解析，线上载荷口径不变 */
  const modelConfig = useMemo(() => resolveModelConfigMap(modelLibrary), [modelLibrary]);

  /** 区分「使用模式」与「展示模式」：后端在线且具备真实 API 凭据（前端 Key 或服务端 real）时进入使用模式 */
  const canUseApi = (stage: ModelStageKey = 'default'): boolean =>
    backendInfo.live && (backendInfo.llmMode === 'real' || hasStageApiConfigured(modelConfig, stage));

  const handleSaveModelLibrary = (next: ModelProfileLibrary) => {
    setModelLibrary(next);
    writeModelLibraryRaw(JSON.stringify(next));
    writeModelConfigRaw(JSON.stringify(resolveModelConfigMap(next)));
  };

  /** 清除本机 Key：只清各档案的 apiKey 明文，Base URL 与模型名保留 */
  const handleClearStoredKeys = () => {
    const cleared = libraryWithClearedKeys(modelLibrary);
    setModelLibrary(cleared);
    writeModelLibraryRaw(JSON.stringify(cleared));
    writeModelConfigRaw(JSON.stringify(resolveModelConfigMap(cleared)));
  };

  const activeResume = useMemo(
    () => resumes.find((r) => r.id === activeResumeId) ?? resumes[0] ?? EMPTY_RESUME_FALLBACK,
    [resumes, activeResumeId],
  );
  const versions = activeResume.versions;
  const activeVersion = useMemo(
    () => versions.find((v) => v.id === activeResume.activeVersionId) ?? versions[versions.length - 1],
    [versions, activeResume.activeVersionId],
  );
  const activeVersionId = activeVersion.id;
  const selectedPresetJd = useMemo(
    () => targetJds.find((jd) => jd.id === activeJdId) ?? null,
    [targetJds, activeJdId],
  );
  const jdContent = selectedPresetJd ? selectedPresetJd.contentMd : adHocJdText;
  const activeJd: TargetJd | null = useMemo(() => {
    if (selectedPresetJd) {
      return selectedPresetJd.contentMd.trim().length > 0 ? selectedPresetJd : null;
    }
    const trimmed = adHocJdText.trim();
    if (!trimmed) return null;
    const firstLine = trimmed.split(/\r?\n/)[0]?.trim() || '自定义目标 JD';
    return {
      id: 'jd:adhoc',
      jobRole: persona.targetRole || '目标岗位',
      title: firstLine.slice(0, 24),
      contentMd: adHocJdText,
      createdAt: '实时',
    };
  }, [selectedPresetJd, adHocJdText, persona.targetRole]);
  const analysisMode: AnalysisMode = activeJd ? 'jd_targeted' : 'general';
  const currentAnalysis = activeResume.analysisByVersion[activeVersionId] ?? null;
  const suggestions = currentAnalysis?.suggestions ?? [];
  const analysisNote = currentAnalysis?.analysisNote ?? '';

  const updateResumeById = (resumeId: string, updater: (doc: ResumeDocument) => ResumeDocument) => {
    setResumes((prev) => prev.map((doc) => (doc.id === resumeId ? updater(doc) : doc)));
  };

  /** 确保简历已存在于后端 PG（本地种子首次编辑/分析/追加版本时自动建档并映射正式 ID） */
  const ensureResumeOnServer = async (
    doc: ResumeDocument,
    versionId: string,
  ): Promise<{ resumeId: string; versionId: string } | null> => {
    if (!backendLiveRef.current) return null;
    if (syncedResumeIdsRef.current.has(doc.id)) {
      return { resumeId: doc.id, versionId };
    }
    const targetVer = doc.versions.find((v) => v.id === versionId) ?? doc.versions[doc.versions.length - 1];
    if (!targetVer) return null;
    try {
      const created = await api.resumes.create(
        {
          title: doc.title,
          modules: targetVer.modules,
          changeSummary: targetVer.changeSummary || '同步至工作区',
        },
        newOpId('res-sync'),
      );
      const serverResumeId = created.resume.id;
      const serverVersionId = created.version.id;
      syncedResumeIdsRef.current.add(serverResumeId);

      setResumes((prev) =>
        prev.map((item) => {
          if (item.id !== doc.id) return item;
          const nextAnalysis: Record<string, VersionAnalysisSnapshot> = {};
          for (const [k, snap] of Object.entries(item.analysisByVersion)) {
            const mappedKey = k === targetVer.id ? serverVersionId : k;
            nextAnalysis[mappedKey] = { ...snap, versionId: mappedKey };
          }
          return {
            ...item,
            id: serverResumeId,
            activeVersionId: item.activeVersionId === targetVer.id ? serverVersionId : item.activeVersionId,
            versions: item.versions.map((v) =>
              v.id === targetVer.id
                ? {
                    ...v,
                    id: serverVersionId,
                    versionNo: created.version.versionNo,
                    label: created.version.label,
                    contentMd: created.version.contentMd,
                  }
                : v,
            ),
            analysisByVersion: nextAnalysis,
          };
        }),
      );
      setActiveResumeId((prev) => (prev === doc.id ? serverResumeId : prev));
      return { resumeId: serverResumeId, versionId: serverVersionId };
    } catch {
      return null;
    }
  };

  const handleSelectResume = (resumeId: string) => {
    setActiveResumeId(resumeId);
    setAssistantDraft(null);
  };

  const handleCreateBlankResume = () => {
    const blank = createBlankResumeDocument(
      `新简历 ${resumes.length + 1}`,
      persona.configured ? persona.targetRole : '',
    );
    setResumes((prev) => [...prev, blank]);
    setActiveResumeId(blank.id);
    setAssistantDraft(null);
    if (backendLiveRef.current) {
      void ensureResumeOnServer(blank, blank.activeVersionId);
    }
  };

  const handleRenameResume = (resumeId: string, nextTitle: string) => {
    const trimmed = nextTitle.trim();
    if (!trimmed) return;
    updateResumeById(resumeId, (doc) => ({ ...doc, title: trimmed, updatedAt: '刚刚' }));
    if (backendLiveRef.current && syncedResumeIdsRef.current.has(resumeId)) {
      void api.resumes.rename(resumeId, trimmed).catch(() => undefined);
    }
  };

  const handleDeleteResume = (resumeId: string) => {
    setResumes((prev) => {
      const next = prev.filter((doc) => doc.id !== resumeId);
      if (resumeId === activeResumeId) {
        setActiveResumeId(next[0]?.id ?? '');
      }
      return next;
    });
    setAssistantDraft(null);
    if (backendLiveRef.current && syncedResumeIdsRef.current.has(resumeId)) {
      syncedResumeIdsRef.current.delete(resumeId);
      void api.resumes.remove(resumeId).catch(() => undefined);
    }
  };

  const handleSaveAsNewVersion = () => {
    const nextNo = Math.max(...versions.map((v) => v.versionNo), 0) + 1;
    let snap: Omit<VersionAnalysisSnapshot, 'versionId'> | undefined;
    if (currentAnalysis) {
      const { versionId: _omit, ...restSnapshot } = currentAnalysis;
      snap = { ...restSnapshot, analysisNote: `已将当前内容保存为 v${nextNo}` };
    }
    appendVersion(
      structuredClone(activeVersion.modules),
      '保存',
      `基于 v${activeVersion.versionNo} 保存为新版本 v${nextNo}`,
      snap,
    );
  };

  const handleSelectVersion = (versionId: string) => {
    updateResumeById(activeResume.id, (doc) => ({ ...doc, activeVersionId: versionId }));
    setAssistantDraft(null);
  };

  const handleDeleteVersion = (versionId: string) => {
    const targetDoc = activeResume;
    if (targetDoc.versions.length <= 1) return;
    const targetIdx = targetDoc.versions.findIndex((v) => v.id === versionId);
    if (targetIdx < 0) return;

    const remaining = targetDoc.versions.filter((v) => v.id !== versionId);
    const nextActiveId =
      targetDoc.activeVersionId === versionId
        ? remaining[Math.max(0, targetIdx - 1)]?.id ?? remaining[remaining.length - 1].id
        : targetDoc.activeVersionId;

    updateResumeById(targetDoc.id, (doc) => {
      const nextAnalysis = { ...doc.analysisByVersion };
      delete nextAnalysis[versionId];
      return {
        ...doc,
        updatedAt: '刚刚',
        activeVersionId: nextActiveId,
        versions: doc.versions.filter((v) => v.id !== versionId),
        analysisByVersion: nextAnalysis,
      };
    });
    setAssistantDraft(null);

    if (backendLiveRef.current && targetDoc.id !== 'res-default' && versionId !== 'ver-1' && versionId !== 'ver-2') {
      void api.resumes.deleteVersion(targetDoc.id, versionId).catch(() => undefined);
    }
  };

  /** 六模块字段是唯一真源：结构变更后单向重算 content_md 渲染产物，并防抖同步到后端 */
  const handleUpdateActiveModules = (next: ResumeModules) => {
    const targetDoc = activeResume;
    const targetVerId = activeVersionId;
    updateResumeById(targetDoc.id, (doc) => ({
      ...doc,
      updatedAt: '刚刚',
      versions: doc.versions.map((v) =>
        v.id === targetVerId
          ? { ...v, modules: next, contentMd: renderResumeContentMd(next), createdAt: '刚刚' }
          : v,
      ),
    }));
    if (!backendLiveRef.current) return;
    if (editSyncTimerRef.current !== null) window.clearTimeout(editSyncTimerRef.current);
    editSyncTimerRef.current = window.setTimeout(() => {
      void (async () => {
        const synced = await ensureResumeOnServer(
          {
            ...targetDoc,
            versions: targetDoc.versions.map((v) =>
              v.id === targetVerId ? { ...v, modules: next, contentMd: renderResumeContentMd(next) } : v,
            ),
          },
          targetVerId,
        );
        if (!synced) return;
        await api.resumes.updateVersion(synced.resumeId, synced.versionId, { modules: next }).catch(() => undefined);
      })();
    }, 600);
  };

  const appendVersion = (
    modules: ResumeModules,
    action: string,
    changeSummary: string,
    snapshotForNewVersion?: Omit<VersionAnalysisSnapshot, 'versionId'>,
    opIdOverride?: string,
  ) => {
    const targetDoc = activeResume;
    const parentVerId = activeVersionId;
    const nextNo = Math.max(...versions.map((v) => v.versionNo), 0) + 1;
    const tempVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const newVersion: ResumeVersion = {
      id: tempVerId,
      versionNo: nextNo,
      label: `v${nextNo} ${action}`,
      createdAt: '刚刚',
      changeSummary,
      contentMd: renderResumeContentMd(modules),
      modules,
    };
    updateResumeById(targetDoc.id, (doc) => ({
      ...doc,
      updatedAt: '刚刚',
      activeVersionId: tempVerId,
      versions: [...doc.versions, newVersion],
      analysisByVersion: snapshotForNewVersion
        ? {
            ...doc.analysisByVersion,
            [tempVerId]: { ...snapshotForNewVersion, versionId: tempVerId },
          }
        : doc.analysisByVersion,
    }));

    if (!backendLiveRef.current) return;
    void (async () => {
      const synced = await ensureResumeOnServer(targetDoc, parentVerId);
      if (!synced) return;
      try {
        const res = await api.resumes.createVersion(
          synced.resumeId,
          {
            modules,
            changeSummary,
            parentVersionId: synced.versionId,
            analysisMode,
            targetJdText: activeJd?.contentMd ?? '',
            usedExemplarRag: useExemplarRag,
            report: snapshotForNewVersion ?? null,
          },
          opIdOverride ?? newOpId('ver'),
        );
        const serverVer = res.version;
        updateResumeById(synced.resumeId, (doc) => {
          const nextAnalysis = { ...doc.analysisByVersion };
          if (nextAnalysis[tempVerId]) {
            nextAnalysis[serverVer.id] = { ...nextAnalysis[tempVerId], versionId: serverVer.id };
            delete nextAnalysis[tempVerId];
          }
          return {
            ...doc,
            activeVersionId: doc.activeVersionId === tempVerId ? serverVer.id : doc.activeVersionId,
            versions: doc.versions.map((v) =>
              v.id === tempVerId
                ? {
                    ...v,
                    id: serverVer.id,
                    versionNo: serverVer.versionNo,
                    label: serverVer.label,
                    contentMd: serverVer.contentMd,
                    createdAt: serverVer.createdAt,
                  }
                : v,
            ),
            analysisByVersion: nextAnalysis,
          };
        });
      } catch {
        // 离线或写失败时保留本地版本快照，不阻断编辑
      }
    })();
  };

  const handleApplySuggestion = (
    suggestionId: string,
    mode: 'accepted' | 'edited',
    values?: Record<string, string>,
  ) => {
    const target = suggestions.find((s) => s.id === suggestionId);
    const currentVer = activeVersion;
    if (!target || !currentVer || target.status === 'rejected') return;

    const nextModules = applySuggestion(currentVer.modules, target, mode, values);
    if (renderResumeContentMd(nextModules) === currentVer.contentMd) {
      updateResumeById(activeResume.id, (doc) => ({
        ...doc,
        analysisByVersion: {
          ...doc.analysisByVersion,
          [currentVer.id]: {
            ...(doc.analysisByVersion[currentVer.id] ?? {
              versionId: currentVer.id,
              analyzedJdId: activeJd?.id ?? '',
              analyzedJdTitle: activeJd?.title ?? '通用基准诊断',
              analyzedAt: '刚刚',
              suggestions,
            }),
            analysisNote: `字段内容与 v${currentVer.versionNo} 完全一致，未生成新版本`,
          },
        },
      }));
      return;
    }

    const opId = sessionOpId('adopt', suggestionId, currentVer.id);
    if (!claimOp(opId)) {
      updateResumeById(activeResume.id, (doc) => ({
        ...doc,
        analysisByVersion: {
          ...doc.analysisByVersion,
          [currentVer.id]: {
            ...(doc.analysisByVersion[currentVer.id] ?? {
              versionId: currentVer.id,
              analyzedJdId: activeJd?.id ?? '',
              analyzedJdTitle: activeJd?.title ?? '通用基准诊断',
              analyzedAt: '刚刚',
              suggestions,
            }),
            analysisNote: `建议「${target.moduleLabel} / ${target.itemTitle}」的采纳已落库（op_id 幂等拦截），未重复生成新版本`,
          },
        },
      }));
      return;
    }

    const action =
      target.status !== 'pending' ? '再次微调' : mode === 'edited' ? '微调采纳' : '采纳修改';
    const nextSuggestions = suggestions.map((s) =>
      s.id === suggestionId
        ? {
            ...s,
            status: (mode === 'edited' || s.status === 'edited' ? 'edited' : 'accepted') as
              | 'edited'
              | 'accepted',
            editedValues: mode === 'edited' ? values : s.editedValues,
          }
        : s,
    );
    const baseMeta = currentAnalysis ?? {
      analyzedJdId: activeJd?.id ?? '',
      analyzedJdTitle: activeJd?.title ?? '通用基准诊断',
      analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };

    appendVersion(
      nextModules,
      action,
      `${action}：${target.moduleLabel} / ${target.itemTitle}（${patchLabel(target)}）`,
      {
        analyzedJdId: baseMeta.analyzedJdId,
        analyzedJdTitle: baseMeta.analyzedJdTitle,
        analyzedAt: baseMeta.analyzedAt,
        suggestions: nextSuggestions,
      },
      opId,
    );
    if (assistantDraft?.suggestionId === suggestionId) setAssistantDraft(null);
  };

  const handleRejectSuggestion = (suggestionId: string) => {
    const targetDocId = activeResume.id;
    const targetVerId = activeVersionId;
    let nextSnapshot: VersionAnalysisSnapshot | null = null;
    updateResumeById(targetDocId, (doc) => {
      const existing = doc.analysisByVersion[targetVerId];
      if (!existing) return doc;
      nextSnapshot = {
        ...existing,
        suggestions: existing.suggestions.map((s) =>
          s.id === suggestionId ? { ...s, status: 'rejected' } : s,
        ),
      };
      return {
        ...doc,
        analysisByVersion: {
          ...doc.analysisByVersion,
          [targetVerId]: nextSnapshot,
        },
      };
    });
    if (backendLiveRef.current && syncedResumeIdsRef.current.has(targetDocId) && nextSnapshot) {
      void api.resumes
        .updateVersion(targetDocId, targetVerId, { lastAnalysisReport: nextSnapshot })
        .catch(() => undefined);
    }
  };

  const applyCopilotDiffProposals = (
    modules: ResumeModules,
    items: Array<{ proposal: CopilotResumeDiffProposal; value: string }>,
  ): ResumeModules => {
    const next: ResumeModules = {
      schemaVersion: modules.schemaVersion,
      modules: modules.modules.map((m) => ({
        ...m,
        entries: m.entries.map((e) => ({ ...e, fields: { ...e.fields } })),
      })),
    };
    // 先处理原地替换（bulletIndex >= 0 或整字段），再处理末尾追加（bulletIndex === -1）
    const ordered = [...items].sort((a, b) => {
      const aAppend = a.proposal.bulletIndex === -1 ? 1 : 0;
      const bAppend = b.proposal.bulletIndex === -1 ? 1 : 0;
      return aAppend - bAppend;
    });

    for (const { proposal, value } of ordered) {
      for (const mod of next.modules) {
        const entry = mod.entries.find((e) => e.id === proposal.itemId);
        if (!entry) continue;
        if (typeof proposal.bulletIndex === 'number') {
          const bullets = parseBulletItems(entry.fields[proposal.fieldKey]);
          const cleanLine = value.replace(/^[-•*]\s*/, '').trim();
          if (proposal.bulletIndex === -1) {
            if (cleanLine) bullets.push(cleanLine);
          } else if (proposal.bulletIndex >= 0 && proposal.bulletIndex < bullets.length) {
            bullets[proposal.bulletIndex] = cleanLine;
          } else if (cleanLine) {
            bullets.push(cleanLine);
          }
          entry.fields[proposal.fieldKey] = bullets.join('\n');
        } else {
          entry.fields[proposal.fieldKey] = value;
        }
        break;
      }
    }
    return normalizeModules(next);
  };

  const handleAcceptCopilotDiff = (
    sessionId: string,
    messageId: string,
    proposalId: string,
    editedValue?: string,
  ) => {
    const session = copilotSessions.find((s) => s.id === sessionId);
    const msg = session?.messages.find((m) => m.id === messageId);
    const proposal = msg?.diffProposals?.find((p) => p.id === proposalId);
    const currentVer = activeVersion;
    if (!proposal || !currentVer || proposal.status === 'rejected') return;

    const finalValue = editedValue !== undefined ? editedValue : proposal.suggestedValue;
    const isEdited = editedValue !== undefined && editedValue.trim() !== proposal.suggestedValue.trim();
    const nextModules = applyCopilotDiffProposals(currentVer.modules, [{ proposal, value: finalValue }]);
    if (renderResumeContentMd(nextModules) === currentVer.contentMd) {
      updateCopilotSession(sessionId, (s) => ({
        ...s,
        messages: s.messages.map((m) =>
          m.id !== messageId
            ? m
            : {
                ...m,
                diffProposals: m.diffProposals?.map((p) =>
                  p.id === proposalId ? { ...p, status: isEdited ? 'edited' : 'accepted', editedValue: finalValue } : p,
                ),
              },
        ),
      }));
      return;
    }

    const opId = sessionOpId('copilot-diff', proposalId, currentVer.id);
    if (!claimOp(opId)) return;

    const targetSuffix =
      proposal.bulletIndex === -1
        ? '新增亮点'
        : typeof proposal.bulletIndex === 'number'
          ? `亮点 #${proposal.bulletIndex + 1}`
          : proposal.fieldLabel;
    const actionLabel = isEdited ? '助手微调采纳' : '助手采纳修改';

    appendVersion(
      nextModules,
      actionLabel,
      `${actionLabel}：${proposal.moduleLabel} / ${proposal.itemTitle}（${targetSuffix}）`,
      currentAnalysis
        ? {
            analyzedJdId: currentAnalysis.analyzedJdId,
            analyzedJdTitle: currentAnalysis.analyzedJdTitle,
            analyzedAt: currentAnalysis.analyzedAt,
            suggestions,
          }
        : undefined,
      opId,
    );

    updateCopilotSession(sessionId, (s) => ({
      ...s,
      messages: s.messages.map((m) =>
        m.id !== messageId
          ? m
          : {
              ...m,
              diffProposals: m.diffProposals?.map((p) =>
                p.id === proposalId ? { ...p, status: isEdited ? 'edited' : 'accepted', editedValue: finalValue } : p,
              ),
            },
      ),
    }));
  };

  const handleAcceptAllCopilotDiffs = (sessionId: string, messageId: string) => {
    const session = copilotSessions.find((s) => s.id === sessionId);
    const msg = session?.messages.find((m) => m.id === messageId);
    const pending = (msg?.diffProposals ?? []).filter((p) => p.status === 'pending');
    const currentVer = activeVersion;
    if (pending.length === 0 || !currentVer) return;

    const nextModules = applyCopilotDiffProposals(
      currentVer.modules,
      pending.map((proposal) => ({ proposal, value: proposal.suggestedValue })),
    );
    if (renderResumeContentMd(nextModules) !== currentVer.contentMd) {
      const opId = sessionOpId('copilot-diff-all', messageId, currentVer.id);
      if (!claimOp(opId)) return;
      appendVersion(
        nextModules,
        '助手批量采纳',
        `助手批量采纳：共 ${pending.length} 处简历修改`,
        currentAnalysis
          ? {
              analyzedJdId: currentAnalysis.analyzedJdId,
              analyzedJdTitle: currentAnalysis.analyzedJdTitle,
              analyzedAt: currentAnalysis.analyzedAt,
              suggestions,
            }
          : undefined,
        opId,
      );
    }

    const acceptedIds = new Set(pending.map((p) => p.id));
    updateCopilotSession(sessionId, (s) => ({
      ...s,
      messages: s.messages.map((m) =>
        m.id !== messageId
          ? m
          : {
              ...m,
              diffProposals: m.diffProposals?.map((p) =>
                acceptedIds.has(p.id) ? { ...p, status: 'accepted' } : p,
              ),
            },
      ),
    }));
  };

  const handleRejectCopilotDiff = (sessionId: string, messageId: string, proposalId: string) => {
    updateCopilotSession(sessionId, (s) => ({
      ...s,
      messages: s.messages.map((m) =>
        m.id !== messageId
          ? m
          : {
              ...m,
              diffProposals: m.diffProposals?.map((p) =>
                p.id === proposalId ? { ...p, status: 'rejected' } : p,
              ),
            },
      ),
    }));
  };

  const updateAnalysisStep = (
    stepId: string,
    patch: Partial<AnalysisStepItem> | ((prev: AnalysisStepItem) => AnalysisStepItem),
  ) => {
    setAnalysisProgress((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        steps: prev.steps.map((s) =>
          s.id === stepId ? (typeof patch === 'function' ? patch(s) : { ...s, ...patch }) : s,
        ),
      };
    });
  };

  const handleCancelAnalysis = () => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    setAnalysisProgress((prev) =>
      prev
        ? {
            ...prev,
            running: false,
            cancelled: true,
            steps: prev.steps.map((s) =>
              s.status === 'pending' || s.status === 'running'
                ? {
                    ...s,
                    status: 'skipped',
                    durationMs: s.startedAt ? Math.max(1, Date.now() - s.startedAt) : s.durationMs,
                    detail: '已取消',
                  }
                : s,
            ),
          }
        : null,
    );
    setAnalyzing(false);
  };

  const handleRetryAnalysisStep = (stepId: string) => {
    const ctx = lastAnalysisCtxRef.current;
    if (!ctx || !analysisProgress) return;
    const step = analysisProgress.steps.find((s) => s.id === stepId);
    if (!step || step.status === 'running') return;

    const startedAt = Date.now();
    updateAnalysisStep(stepId, { status: 'running', startedAt, durationMs: undefined, detail: undefined });

    void (async () => {
      try {
        if (step.kind === 'global') {
          const res = await api.resumes.analyzeGlobal(
            ctx.resumeId,
            {
              versionId: ctx.versionId,
              analysisMode: ctx.mode,
              jdId: ctx.jdIdParam,
              targetJdText: ctx.targetJdText,
            },
            newOpId('res-global'),
            modelConfig,
          );
          const summary = Array.isArray(res.report?.summary)
            ? res.report.summary
                .map((item) => (typeof item?.text === 'string' ? item.text.trim() : ''))
                .filter(Boolean)
            : [];
          updateAnalysisStep(stepId, {
            status: 'done',
            durationMs: Math.max(1, Date.now() - startedAt),
            detail: res.model || '完成',
          });
          updateResumeById(ctx.resumeId, (doc) => {
            const cur = doc.analysisByVersion[ctx.versionId];
            if (!cur) return doc;
            const nextSnap: VersionAnalysisSnapshot = { ...cur, globalSummary: summary };
            void api.resumes
              .updateVersion(ctx.resumeId, ctx.versionId, { lastAnalysisReport: nextSnap })
              .catch(() => undefined);
            return { ...doc, analysisByVersion: { ...doc.analysisByVersion, [ctx.versionId]: nextSnap } };
          });
        } else if (step.kind === 'section' && step.moduleKey && step.itemId) {
          const recallHit = ctx.recallMatches[step.itemId];
          const secRes = await api.resumes.analyzeItem(
            ctx.resumeId,
            {
              versionId: ctx.versionId,
              moduleKey: step.moduleKey,
              itemId: step.itemId,
              analysisMode: ctx.mode,
              jdId: ctx.jdIdParam,
              targetJdText: ctx.targetJdText,
              useExemplarRag: ctx.useExemplarRag,
              ...(recallHit
                ? { exemplarIds: recallHit.exemplarIds, exemplarSearchEngine: recallHit.engine }
                : {}),
            },
            newOpId('res-sec'),
            modelConfig,
          );
          const added = Array.isArray(secRes.suggestions) && secRes.suggestions.length > 0
            ? secRes.suggestions
            : secRes.suggestion
              ? [secRes.suggestion]
              : [];
          updateAnalysisStep(stepId, {
            status: 'done',
            durationMs: Math.max(1, Date.now() - startedAt),
            suggestionCount: added.length,
            detail: added.length > 0 ? `${added.length} 条建议` : '无必改项',
          });
          if (added.length > 0) {
            updateResumeById(ctx.resumeId, (doc) => {
              const cur = doc.analysisByVersion[ctx.versionId];
              const existing = cur?.suggestions ?? [];
              const existingIds = new Set(existing.map((s) => s.id));
              const nextSuggestions = [...existing, ...added.filter((s) => !existingIds.has(s.id))];
              const nextSnap: VersionAnalysisSnapshot = {
                ...(cur ?? {
                  versionId: ctx.versionId,
                  analyzedJdId: ctx.jdId,
                  analyzedJdTitle: ctx.jdTitle,
                  analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
                  engine: 'api',
                }),
                suggestions: nextSuggestions,
              };
              void api.resumes
                .updateVersion(ctx.resumeId, ctx.versionId, { lastAnalysisReport: nextSnap })
                .catch(() => undefined);
              return { ...doc, analysisByVersion: { ...doc.analysisByVersion, [ctx.versionId]: nextSnap } };
            });
          }
        }
      } catch (err) {
        updateAnalysisStep(stepId, {
          status: 'error',
          durationMs: Math.max(1, Date.now() - startedAt),
          detail: err instanceof Error ? err.message : '调用失败',
        });
      }
    })();
  };

  /** 双阶分析：前置批量向量召回 + 并发宏观/单块真 LLM（边完成边显示），展示模式走本地规则演示引擎 */
  const handleReanalyze = () => {
    const currentVer = activeVersion;
    const targetDoc = activeResume;
    if (!currentVer) return;
    analysisAbortRef.current?.abort();
    const controller = new AbortController();
    analysisAbortRef.current = controller;

    setAnalyzing(true);
    const jd = activeJd;
    const mode: AnalysisMode = jd ? 'jd_targeted' : 'general';
    const previous = currentAnalysis?.suggestions ?? [];

    if (!canUseApi('resume_analysis')) {
      setAssetNote(
        backendLiveRef.current
          ? apiKeyMissingNotice('简历分析')
          : backendOfflineNotice('简历分析'),
      );
      setAnalysisProgress(null);
      window.setTimeout(() => {
        const fresh = analyzeLocally({
          modules: currentVer.modules,
          persona,
          jd,
          exemplars,
          analysisMode: mode,
          useExemplarRag,
          previous,
        });
        const kept = previous.filter((s) => s.status !== 'pending' || !s.id.startsWith('local:'));
        const keptIds = new Set(kept.map((s) => s.id));
        const added = fresh.filter((s) => !keptIds.has(s.id));
        const nextSuggestions = [...kept, ...added];
        const nextNote = added.length
          ? `兜底模式 · 新增 ${added.length} 条本地规则建议（未配置模型 API Key，配置后自动切入使用模式）`
          : '兜底模式 · 当前可检测规则均已覆盖（未配置模型 API Key，配置后可启用真实深度诊断）';
        const snapshot: VersionAnalysisSnapshot = {
          versionId: currentVer.id,
          analyzedJdId: jd?.id ?? '',
          analyzedJdTitle: jd ? jd.title : '通用基准诊断',
          analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          suggestions: nextSuggestions,
          analysisNote: nextNote,
          engine: 'demo',
        };
        updateResumeById(targetDoc.id, (doc) => ({
          ...doc,
          analysisByVersion: { ...doc.analysisByVersion, [currentVer.id]: snapshot },
        }));
        setAnalyzing(false);
      }, 360);
      return;
    }

    // 构建可诊断条目（跳过 basic_info，避免无效往返）
    const targets: Array<{ moduleKey: string; itemId: string; label: string }> = [];
    for (const mod of currentVer.modules.modules) {
      if (!mod.enabled || mod.moduleKey === 'basic_info') continue;
      const def = getModuleDef(mod.moduleKey);
      for (const entry of mod.entries) {
        const hasVal = Object.values(entry.fields).some((v) => String(v ?? '').trim().length > 0);
        if (!hasVal) continue;
        const itemName = (
          entry.fields.name ||
          entry.fields.company ||
          entry.fields.school ||
          entry.fields.group ||
          entry.title ||
          ''
        ).trim();
        const label = itemName && itemName !== def.label ? `${def.label} · ${itemName.slice(0, 14)}` : def.label;
        targets.push({ moduleKey: mod.moduleKey, itemId: entry.id, label });
      }
    }

    const initialSteps: AnalysisStepItem[] = [
      { id: 'sync', kind: 'sync', label: '同步简历版本', status: 'running', startedAt: Date.now() },
      ...(useExemplarRag
        ? [{ id: 'recall', kind: 'recall' as const, label: '批量召回模范参考', status: 'pending' as const }]
        : []),
      { id: 'global', kind: 'global', label: '宏观结构诊断', status: 'pending' },
      ...targets.map((t) => ({
        id: `sec:${t.itemId}`,
        kind: 'section' as const,
        label: t.label,
        status: 'pending' as const,
        moduleKey: t.moduleKey,
        itemId: t.itemId,
      })),
    ];

    setAnalysisProgress({
      running: true,
      cancelled: false,
      versionId: currentVer.id,
      steps: initialSteps,
    });

    void (async () => {
      const kept = previous.filter((s) => s.status !== 'pending');
      const liveSuggestions: DiffSuggestion[] = [...kept];
      const liveSeenIds = new Set(kept.map((s) => s.id));
      let liveGlobalSummary: string[] = [];
      let liveModelLabel = '';
      let pendingVectorsNotice = '';
      const errors: string[] = [];

      const publishLiveSnapshot = (
        resumeId: string,
        versionId: string,
        note: string,
      ): VersionAnalysisSnapshot => {
        const snapshot: VersionAnalysisSnapshot = {
          versionId,
          analyzedJdId: jd?.id ?? '',
          analyzedJdTitle: jd ? jd.title : '通用基准诊断',
          analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          suggestions: [...liveSuggestions],
          analysisNote: note,
          engine: 'api',
          globalSummary: liveGlobalSummary,
        };
        updateResumeById(resumeId, (doc) => ({
          ...doc,
          analysisByVersion: { ...doc.analysisByVersion, [versionId]: snapshot },
        }));
        return snapshot;
      };

      try {
        // Step 1: 同步简历版本
        const syncStart = Date.now();
        const synced = await ensureResumeOnServer(targetDoc, currentVer.id);
        if (!synced) throw new Error('简历同步后端失败，请检查后端服务状态');
        await api.resumes
          .updateVersion(synced.resumeId, synced.versionId, { modules: currentVer.modules })
          .catch(() => undefined);
        updateAnalysisStep('sync', { status: 'done', durationMs: Math.max(1, Date.now() - syncStart) });
        if (controller.signal.aborted) return;

        const jdIdParam = jd && jd.id !== 'jd:adhoc' ? jd.id : null;

        // Step 2: 批量模范召回（先一次性批量 embed + 检索，遇到未向量化切片跳过同步并提示用户）
        let recallMatches: Record<string, { exemplarIds: string[]; engine: 'bm25+vector' | 'bm25' | 'none' }> = {};
        if (useExemplarRag) {
          const recallStart = Date.now();
          updateAnalysisStep('recall', { status: 'running', startedAt: recallStart });
          try {
            const recallRes = await api.resumes.recallExemplars(
              synced.resumeId,
              {
                versionId: synced.versionId,
                items: targets.map((t) => ({ moduleKey: t.moduleKey, itemId: t.itemId })),
                jdId: jdIdParam,
                targetJdText: jd?.contentMd,
              },
              modelConfig,
              controller.signal,
            );
            recallMatches = recallRes.matches ?? {};
            if (recallRes.pendingVectors > 0) {
              pendingVectorsNotice = `模范库有 ${recallRes.pendingVectors} 条切片未向量化，已跳过同步并降级检索（可在知识资产中统一向量化）`;
            }
            const engineText = recallRes.engine === 'bm25+vector' ? '双路向量' : recallRes.engine === 'bm25' ? 'BM25' : '无命中';
            updateAnalysisStep('recall', {
              status: 'done',
              durationMs: recallRes.durationMs || Math.max(1, Date.now() - recallStart),
              detail:
                recallRes.totalHits > 0
                  ? `命中 ${recallRes.totalHits} 条 · ${engineText}`
                  : '无启用模范',
            });
            if (pendingVectorsNotice) {
              setAnalysisProgress((prev) => (prev ? { ...prev, pendingVectorsNotice } : prev));
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') return;
            updateAnalysisStep('recall', {
              status: 'error',
              durationMs: Math.max(1, Date.now() - recallStart),
              detail: '已降级 BM25',
            });
          }
        }
        if (controller.signal.aborted) return;

        lastAnalysisCtxRef.current = {
          resumeId: synced.resumeId,
          versionId: synced.versionId,
          mode,
          jdIdParam,
          jdId: jd?.id ?? '',
          jdTitle: jd ? jd.title : '通用基准诊断',
          targetJdText: jd?.contentMd,
          useExemplarRag,
          recallMatches,
        };

        // Step 3: 宏观诊断 + 并发度 3 逐块诊断（边完成边增量展示）
        const globalStart = Date.now();
        updateAnalysisStep('global', { status: 'running', startedAt: globalStart });
        const globalPromise = api.resumes
          .analyzeGlobal(
            synced.resumeId,
            {
              versionId: synced.versionId,
              analysisMode: mode,
              jdId: jdIdParam,
              targetJdText: jd?.contentMd,
            },
            newOpId('res-global'),
            modelConfig,
            controller.signal,
          )
          .then((res) => {
            if (res.model) liveModelLabel = `（${res.model}）`;
            liveGlobalSummary = Array.isArray(res.report?.summary)
              ? res.report.summary
                  .map((item) => (typeof item?.text === 'string' ? item.text.trim() : ''))
                  .filter(Boolean)
              : [];
            updateAnalysisStep('global', {
              status: 'done',
              durationMs: Math.max(1, Date.now() - globalStart),
              detail: res.model || '完成',
            });
            publishLiveSnapshot(
              synced.resumeId,
              synced.versionId,
              `诊断进行中${liveModelLabel} · 已产出 ${liveSuggestions.length - kept.length} 条建议`,
            );
            return res;
          })
          .catch((err) => {
            if ((err as Error).name === 'AbortError') return null;
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(msg);
            updateAnalysisStep('global', {
              status: 'error',
              durationMs: Math.max(1, Date.now() - globalStart),
              detail: msg,
            });
            return null;
          });

        const concurrency = 3;
        // 重模块优先调度（LPT）：项目经历与实习经历先发，避免最后单条大项目拖尾拉长总耗时
        const moduleWeight = (key: string) => (key === 'project' ? 0 : key === 'internship' ? 1 : 2);
        const scheduledTargets = [...targets].sort((a, b) => moduleWeight(a.moduleKey) - moduleWeight(b.moduleKey));
        let cursor = 0;
        const worker = async () => {
          while (cursor < scheduledTargets.length) {
            if (controller.signal.aborted) return;
            const idx = cursor;
            cursor += 1;
            const item = scheduledTargets[idx];
            const stepId = `sec:${item.itemId}`;
            const secStart = Date.now();
            updateAnalysisStep(stepId, { status: 'running', startedAt: secStart });
            try {
              const recallHit = recallMatches[item.itemId];
              const secRes = await api.resumes.analyzeItem(
                synced.resumeId,
                {
                  versionId: synced.versionId,
                  moduleKey: item.moduleKey,
                  itemId: item.itemId,
                  analysisMode: mode,
                  jdId: jdIdParam,
                  targetJdText: jd?.contentMd,
                  useExemplarRag,
                  ...(recallHit
                    ? { exemplarIds: recallHit.exemplarIds, exemplarSearchEngine: recallHit.engine }
                    : {}),
                },
                newOpId('res-sec'),
                modelConfig,
                controller.signal,
              );
              if (secRes.model && !liveModelLabel) liveModelLabel = `（${secRes.model}）`;
              const added =
                Array.isArray(secRes.suggestions) && secRes.suggestions.length > 0
                  ? secRes.suggestions
                  : secRes.suggestion
                    ? [secRes.suggestion]
                    : [];
              for (const s of added) {
                if (s && !liveSeenIds.has(s.id)) {
                  liveSeenIds.add(s.id);
                  liveSuggestions.push(s);
                }
              }
              updateAnalysisStep(stepId, {
                status: 'done',
                durationMs: Math.max(1, Date.now() - secStart),
                suggestionCount: added.length,
                detail: added.length > 0 ? `${added.length} 条建议` : '无必改项',
              });
              // 边完成边追加展示到右侧分析面板
              publishLiveSnapshot(
                synced.resumeId,
                synced.versionId,
                `诊断进行中${liveModelLabel} · 已产出 ${liveSuggestions.length - kept.length} 条建议`,
              );
            } catch (err) {
              if ((err as Error).name === 'AbortError') return;
              const msg = err instanceof Error ? err.message : String(err);
              errors.push(msg);
              updateAnalysisStep(stepId, {
                status: 'error',
                durationMs: Math.max(1, Date.now() - secStart),
                detail: msg,
              });
            }
          }
        };

        await Promise.all([
          globalPromise,
          Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => worker())),
        ]);

        if (controller.signal.aborted) return;

        const newCount = liveSuggestions.length - kept.length;
        const nextNote =
          newCount > 0
            ? `使用模式${liveModelLabel} · 生成 ${newCount} 条字段级建议${
                errors.length ? `（另有 ${errors.length} 块调用失败，可在上方单独重试）` : ''
              }${pendingVectorsNotice ? `；${pendingVectorsNotice}` : ''}`
            : errors.length > 0
              ? `使用模式调用失败：${errors[0]}`
              : `使用模式${liveModelLabel} · 当前各模块字段表达良好，暂无必须修改项${
                  pendingVectorsNotice ? `；${pendingVectorsNotice}` : ''
                }`;

        const finalSnapshot = publishLiveSnapshot(synced.resumeId, synced.versionId, nextNote);
        await api.resumes
          .updateVersion(synced.resumeId, synced.versionId, {
            lastAnalysisReport: finalSnapshot,
            analysisMode: mode,
            targetJdText: jd?.contentMd ?? '',
            usedExemplarRag: useExemplarRag,
          })
          .catch(() => undefined);

        setAnalysisProgress((prev) => (prev ? { ...prev, running: false } : prev));
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        const msg = err instanceof Error ? err.message : '诊断请求失败';
        updateAnalysisStep('sync', (s) =>
          s.status === 'running' ? { ...s, status: 'error', detail: msg } : s,
        );
        setAnalysisProgress((prev) => (prev ? { ...prev, running: false } : prev));
        updateResumeById(targetDoc.id, (doc) => ({
          ...doc,
          analysisByVersion: {
            ...doc.analysisByVersion,
            [currentVer.id]: {
              ...(doc.analysisByVersion[currentVer.id] ?? {
                versionId: currentVer.id,
                analyzedJdId: jd?.id ?? '',
                analyzedJdTitle: jd ? jd.title : '通用基准诊断',
                analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
                suggestions: previous,
              }),
              analysisNote: `使用模式诊断异常：${msg}`,
              engine: 'api',
            },
          },
        }));
      } finally {
        if (analysisAbortRef.current === controller) {
          analysisAbortRef.current = null;
        }
        setAnalyzing(false);
      }
    })();
  };

  const syncCollectionToBackend = (col: InterviewSkill) => {
    if (!backendLiveRef.current) return;
    void api.knowledge
      .updateSkill(col.id, {
        id: col.id,
        name: col.name,
        company: col.company,
        jobRole: col.jobRole,
        rawContentMd: col.rawExcerpt || col.posts.map((p) => p.contentMd).join('\n\n'),
        posts: col.posts,
        skillGenerated: col.skillGenerated,
        skillUpdatedAt: col.skillUpdatedAt,
        projectWeight: col.projectWeight,
        baguWeight: col.baguWeight,
        styleTone: col.styleTone,
        followupRules: col.followupRules,
        hotTopics: col.hotTopics,
      })
      .catch(() => undefined);
  };

  const handleCreateCollection = (input: { name: string; company: string; jobRole: string }): string => {
    const created = createEmptyCollection(input);
    setSkills((prev) => [created, ...prev]);
    syncCollectionToBackend(created);
    setAssetNote(`已创建面经集「${created.name}」`);
    return created.id;
  };

  const handleUpdateCollection = (next: InterviewSkill) => {
    setSkills((prev) => prev.map((c) => (c.id === next.id ? next : c)));
    syncCollectionToBackend(next);
  };

  const handleDeleteCollection = (id: string) => {
    setSkills((prev) => prev.filter((c) => c.id !== id));
    if (backendLiveRef.current) {
      void api.knowledge.deleteSkill(id).catch(() => undefined);
    }
    setAssetNote('面经集已删除');
  };

  const handleConfirmImport = ({
    markdown: md,
    fileName,
    jobRole,
    title,
    scannedPageCount,
    imageDataUrl,
    visionStructured,
    preExtractedModules,
  }: ImportPayload) => {
    const role = jobRole || persona.targetRole || 'AI Agent 开发';
    const scanSuffix = scannedPageCount ? `；${scannedPageCount} 页仍待视觉模型转写，当前正文不含该页内容` : '';

    if (importModalState.target === '个人简历') {
      const applyImportedVersion = (parsedModules: ResumeModules, extractSuffix = '') => {
        const initialSuggestions = canUseApi('resume_analysis')
          ? []
          : analyzeLocally({
              modules: parsedModules,
              persona,
              jd: activeJd,
              exemplars,
              analysisMode,
              useExemplarRag,
            });
        appendVersion(
          parsedModules,
          '导入',
          `多模态导入 ${fileName}，已抽取为六模块结构化字段${extractSuffix}${scanSuffix}`,
          {
            analyzedJdId: activeJd?.id ?? '',
            analyzedJdTitle: activeJd ? activeJd.title : '通用基准诊断',
            analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            suggestions: initialSuggestions,
            analysisNote: canUseApi('resume_analysis')
              ? '已导入新版本，点击「重新分析」调用真实模型生成字段级建议'
              : '兜底模式 · 未配置模型 API Key，已用本地规则生成初诊（前往模型配置可启用真实诊断）',
            engine: canUseApi('resume_analysis') ? 'api' : 'demo',
          },
        );
      };

      if (preExtractedModules) {
        applyImportedVersion(preExtractedModules, '（LLM 结构化预览直出）');
      } else if (visionStructured) {
        applyImportedVersion(parseMarkdownToModules(md), '（视觉版面分模块直出）');
      } else if (canUseApi('resume_analysis')) {
        // 模型整理在导入预览阶段后台进行；确认过早时先用本地规则入库，避免确认后空等 60 秒
        applyImportedVersion(parseMarkdownToModules(md), '（本地规则结构化）');
        setAssetNote('已按本地规则结构化导入；若需模型整理的六大模块，可在导入预览中等待「模型整理完成」后再确认');
      } else {
        applyImportedVersion(parseMarkdownToModules(md));
      }
      return;
    }

    if (importModalState.target === '新简历') {
      const docTitle = title?.trim() || fileName.replace(/\.[^.]+$/, '') || `新简历 ${resumes.length + 1}`;
      const createImportedDoc = (parsedModules: ResumeModules, extractSuffix = '') => {
        const verId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
        const newVer: ResumeVersion = {
          id: verId,
          versionNo: 1,
          label: 'v1 初始导入',
          createdAt: '刚刚',
          changeSummary: `多模态导入 ${fileName}${extractSuffix}${scanSuffix}`,
          modules: parsedModules,
          contentMd: renderResumeContentMd(parsedModules),
        };
        const initialSuggestions = canUseApi('resume_analysis')
          ? []
          : analyzeLocally({
              modules: parsedModules,
              persona,
              jd: activeJd,
              exemplars,
              analysisMode,
              useExemplarRag,
            });
        const newDoc: ResumeDocument = {
          id: `res-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          title: docTitle,
          createdAt: '刚刚',
          updatedAt: '刚刚',
          activeVersionId: verId,
          versions: [newVer],
          analysisByVersion: {
            [verId]: {
              versionId: verId,
              analyzedJdId: activeJd?.id ?? '',
              analyzedJdTitle: activeJd ? activeJd.title : '通用基准诊断',
              analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
              suggestions: initialSuggestions,
              analysisNote: canUseApi('resume_analysis')
                ? '已导入新简历，点击「重新分析」调用真实模型生成字段级建议'
                : '兜底模式 · 未配置模型 API Key，已用本地规则生成初诊（前往模型配置可启用真实诊断）',
              engine: canUseApi('resume_analysis') ? 'api' : 'demo',
            },
          },
        };
        setResumes((prev) => [...prev, newDoc]);
        setActiveResumeId(newDoc.id);
        setAssistantDraft(null);
        if (backendLiveRef.current) {
          void ensureResumeOnServer(newDoc, verId);
        }
      };

      if (preExtractedModules) {
        createImportedDoc(preExtractedModules, '（LLM 结构化预览直出）');
      } else if (visionStructured) {
        createImportedDoc(parseMarkdownToModules(md), '（视觉版面分模块直出）');
      } else if (canUseApi('resume_analysis')) {
        createImportedDoc(parseMarkdownToModules(md), '（本地规则结构化）');
        setAssetNote('已按本地规则结构化导入；若需模型整理的六大模块，可在导入预览中等待「模型整理完成」后再确认');
      } else {
        createImportedDoc(parseMarkdownToModules(md));
      }
      return;
    }

    if (importModalState.target === '模范简历') {
      const docTitle = title?.trim() || fileName.replace(/\.[^.]+$/, '') || '未命名模范简历';
      const built = buildExemplarImportRows({
        markdown: md,
        docTitle,
        jobRole: role,
      });
      setExemplars((prev) => [...built.allRows, ...prev]);
      if (backendLiveRef.current) {
        void api.knowledge.importExemplars({ items: built.allRows }, newOpId('ex')).catch(() => undefined);
      }
      setAssetNote(
        built.chunks.length
          ? `已导入整份模范简历「${docTitle}」（${role}），切出 ${built.chunks.length} 段项目/实习/工作经历用于 RAG 消费${scanSuffix}`
          : `已保存整份模范简历「${docTitle}」（${role}），未识别到项目/实习/工作经历标题，暂不参与 RAG 切片消费${scanSuffix}`,
      );
      return;
    }

    if (importModalState.target === '八股文切片') {
      if (backendLiveRef.current) {
        void api.knowledge
          .importBagu(
            { job_role: role, source_doc: fileName, markdown: md, default_category: title || undefined },
            newOpId('bagu'),
          )
          .then((res) => {
            if (res.items?.length) setBaguChunks((prev) => [...res.items, ...prev]);
            setAssetNote(`${fileName} 已由服务端整块入库 ${res.chunkCount} 条（${role}）${scanSuffix}`);
          })
          .catch((err: Error) => setAssetNote(`服务端导入失败：${err.message}`));
        return;
      }
      // 代码围栏保护：防止代码块里的 # 注释误切
      const lines = md.replace(/\r\n/g, '\n').split('\n');
      let inFence = false;
      let currentCategory = title || '新导入';
      const chunks: BaguChunk[] = [];
      let currentTitle = '';
      let buffer: string[] = [];

      const flush = () => {
        const text = buffer.join('\n').trim();
        if (currentTitle && text.length > 20) {
          chunks.push({
            id: `bg-${Date.now()}-${chunks.length}`,
            jobRole: role,
            category: currentCategory,
            title: currentTitle.replace(/^Q\d+[：:.]\s*/i, '').slice(0, 80),
            contentMd: text.slice(0, 8000),
            sourceDoc: `${fileName}#q${chunks.length + 1}`,
            storageKey: null,
            embeddingReady: false,
          });
        }
        currentTitle = '';
        buffer = [];
      };

      for (const line of lines) {
        if (/^ {0,3}(`{3,}|~{3,})/.test(line)) {
          inFence = !inFence;
          if (currentTitle) buffer.push(line);
          continue;
        }
        if (!inFence) {
          const h2 = line.match(/^##\s+(.+)$/);
          if (h2) {
            flush();
            currentCategory = h2[1].replace(/^[一二三四五六七八九十百]+[、.．]\s*/, '').trim();
            continue;
          }
          const h3 = line.match(/^###\s+(.+)$/);
          if (h3) {
            flush();
            currentTitle = h3[1].trim();
            buffer = [line];
            continue;
          }
        }
        if (currentTitle) buffer.push(line);
      }
      flush();

      if (chunks.length) setBaguChunks((prev) => [...chunks, ...prev]);
      setAssetNote(
        chunks.length
          ? `${fileName} 已切入 ${chunks.length} 条整块八股（${role}）${scanSuffix}`
          : `${fileName} 未识别到题目分块，请使用 ## 分类 与 ### 题目结构`,
      );
      return;
    }

    if (importModalState.target === '大厂面经') {
      const sourceType: 'image' | 'text' =
        imageDataUrl || /\.(png|jpe?g|webp)$/i.test(fileName) ? 'image' : 'text';
      const cleanedMd = sourceType === 'image' && md.startsWith('<!-- ') ? '' : md;
      const post = createExperiencePost({
        title: title?.trim() || fileName.replace(/\.[^.]+$/, '') || '未命名面经',
        sourceType,
        contentMd: cleanedMd,
        imageDataUrl,
      });

      const targetId = importModalState.collectionId;
      const existing = targetId ? skills.find((c) => c.id === targetId) : skills[0];

      if (existing) {
        const updated: InterviewSkill = {
          ...existing,
          posts: [post, ...existing.posts],
        };
        setSkills((prev) => prev.map((c) => (c.id === existing.id ? updated : c)));
        syncCollectionToBackend(updated);
        setAssetNote(
          `已导入面经「${post.title}」到「${existing.name}」（提取 ${post.questions.length} 道原题）${scanSuffix}`,
        );
      } else {
        const freshCol = createEmptyCollection({
          name: title?.trim() || `${role}面经集`,
          jobRole: role,
        });
        const updated: InterviewSkill = { ...freshCol, posts: [post] };
        setSkills((prev) => [updated, ...prev]);
        syncCollectionToBackend(updated);
        setAssetNote(
          `已自动创建面经集「${updated.name}」并导入面经（提取 ${post.questions.length} 道原题）${scanSuffix}`,
        );
      }
      return;
    }

    handleSaveJd(title || fileName, md, role);
    setAssetNote(
      `${title || fileName} 已存为目标 JD 资产（岗位 ${role}），可在简历工作台按该 JD 做针对性诊断${scanSuffix}`,
    );
  };

  const handleSaveJd = (title: string, contentMd: string, jobRole?: string) => {
    const resolvedRole = jobRole || persona.targetRole || 'AI Agent 开发';
    const created: TargetJd = {
      id: `jd:${Date.now().toString(36)}`,
      jobRole: resolvedRole,
      title: title || '未命名 JD',
      contentMd,
      createdAt: '刚刚',
    };
    setTargetJds((prev) => [...prev, created]);
    setActiveJdId(created.id);
    if (backendLiveRef.current) {
      void api.jds
        .create({ title: created.title, job_role: resolvedRole, content_md: contentMd }, newOpId('jd'))
        .then((res) => {
          setTargetJds((prev) => prev.map((j) => (j.id === created.id ? res.item : j)));
          setActiveJdId(res.item.id);
        })
        .catch(() => undefined);
    }
  };

  const handleAdoptRadarJob = (
    input: { title: string; contentMd: string },
    navigate: 'resume' | 'interview' | 'none',
  ) => {
    if (isDemoReadOnly) {
      notifyDemoReadOnly();
      return;
    }
    const existing = targetJds.find((jd) => jd.title === input.title);
    if (existing) {
      setActiveJdId(existing.id);
    } else {
      handleSaveJd(input.title, input.contentMd, persona.targetRole || undefined);
    }
    if (navigate === 'resume') setActiveTab('resume');
    if (navigate === 'interview') setActiveTab('interview');
    setAssetNote(
      existing
        ? `「${input.title}」已在目标 JD 库，已设为当前靶向 JD`
        : `已收入目标 JD 库：${input.title}${navigate === 'resume' ? '，可在简历工作台做针对性诊断' : navigate === 'interview' ? '，已切换模拟面试' : ''}`,
    );
  };

  const handleUpdateJdContent = (jdId: string, contentMd: string) => {
    setTargetJds((prev) => prev.map((jd) => (jd.id === jdId ? { ...jd, contentMd } : jd)));
    if (backendLiveRef.current) {
      void api.jds.update(jdId, { content_md: contentMd }, newOpId('jd-upd')).catch(() => undefined);
    }
  };

  const handleSelectJdPreset = (jdId: string) => {
    setActiveJdId(jdId);
    setAdHocJdText('');
  };

  const handleChangeWorkspaceJdContent = (nextText: string) => {
    if (selectedPresetJd) {
      handleUpdateJdContent(selectedPresetJd.id, nextText);
    } else {
      setAdHocJdText(nextText);
    }
  };

  const handleClearWorkspaceJd = () => {
    setActiveJdId('');
    setAdHocJdText('');
  };

  const handleSaveAdhocJd = () => {
    const trimmed = adHocJdText.trim();
    if (!trimmed) return;
    const firstLine = trimmed.split(/\r?\n/)[0]?.trim() || '自定义目标 JD';
    handleSaveJd(firstLine.slice(0, 28), adHocJdText, persona.targetRole || undefined);
    setAdHocJdText('');
  };

  const handleDeleteJd = (jdId: string) => {
    setTargetJds((prev) => {
      const next = prev.filter((jd) => jd.id !== jdId);
      if (jdId === activeJdId) setActiveJdId(next[0]?.id ?? '');
      return next;
    });
    if (backendLiveRef.current) {
      void api.jds.remove(jdId, newOpId('jd-del')).catch(() => undefined);
    }
    setAssetNote('JD 资产已移除');
  };

  const handleResetClientId = () => {
    syncedResumeIdsRef.current.clear();
    setClientId(resetClientId());
    clearOpLog();
    setAssetNote('已换发新的工作区 ID：历史错题仍按旧 ID 保留，后续写入按新 ID 归属');
  };

  /** 清除本机缓存：只删当前数据分区的本地快照，模型配置与 API Key 原样保留 */
  const handleResetWorkspaceData = () => {
    if (!window.confirm('将清除本机保存的简历、知识资产、面试记录与助手对话（模型配置与 API Key 保留），确定继续？')) {
      return;
    }
    for (const ns of [
      'resumes',
      'active_resume_id',
      'exemplars',
      'collections',
      'interview_records',
      'mistakes',
      'copilot_sessions',
      'copilot_messages',
      'active_copilot_session_id',
      'persona',
    ]) {
      removeWorkspaceNamespace(clientId, ns);
    }
    clearOpLog();
    syncedResumeIdsRef.current.clear();
    setLocalWriteEnabled(false);
    setHydrationNonce((n) => n + 1);
    setAssetNote('已清除本机演示缓存，正在回到初始状态（模型配置与 API Key 保留）');
  };

  /** 导出本机演示数据：模型 Key 只导出「是否已存」标记，明文不落文件 */
  const handleExportWorkspace = () => {
    const payload = {
      schema_version: 'offerspec-local-demo/v1',
      ai_generated_notice: '本导出包包含由 Vernier AI 辅助生成的诊断建议、标准答案与批改内容，请核实后使用。',
      exported_at: new Date().toISOString(),
      client_id: clientId,
      api_keys_stored: hasStoredApiKeys(),
      persona,
      resumes,
      activeResumeId,
      versions,
      suggestions,
      exemplars,
      skills,
      baguChunks,
      targetJds,
      activeJdId,
      interview: { mode: interviewMode, session: interviewSession, questions: interviewQuestions },
      interviewRecords,
      mistakes,
      copilotSessions,
      activeCopilotSessionId: activeCopilotSession?.id ?? '',
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `vernier-workspace-${clientId.slice(0, 8)}.json`;
    a.click();
    // 立即 revoke 会打断部分浏览器尚未开始的下载
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    setAssetNote(`已导出 ${payload.resumes.length} 份简历、${payload.mistakes.length} 条错题（不含 API Key 明文）`);
  };

  const handleCommitMistakes = (
    selectedIds: string[],
    sourceQuestions: InterviewQuestionItem[] = interviewQuestions,
    sourceSession: InterviewSession | null = interviewSession,
  ) => {
    const newItems: MistakeItem[] = [];
    for (const qid of selectedIds) {
      const q = sourceQuestions.find((item) => item.id === qid);
      if (!q || !q.evalResult) continue;
      // 确定性主键 mistake:{clientId}:{questionId}，重复提交命中同一行
      const id = deterministicOpId('mistake', clientId, q.id);
      if (mistakes.some((m) => m.id === id || m.mainQuestion === q.mainQuestion)) continue;
      const bagu = baguChunks.find((b) => b.id === q.boundBaguChunkId);
      const candAnswers = q.qaThread
        .filter((t) => t.role === 'candidate')
        .map((t) => t.content)
        .join(' / ');
      newItems.push({
        id,
        jobRole: sourceSession?.jobRole || persona.targetRole || 'AI Agent 开发',
        skillName: q.sourceTrace.skillTopic,
        mainQuestion: q.mainQuestion,
        userAnswerSummary: q.isSkipped ? '练习模式已跳过本题' : candAnswers || '未作答',
        deductionReasons: q.evalResult.missedPoints,
        standardAnswerMd: q.evalResult.standardAnswerMd,
        boundBaguChunkId: q.boundBaguChunkId,
        baguSourceDoc: bagu?.sourceDoc ?? '内置八股切片库',
        baguSourceQuote: q.evalResult.baguSourceQuote,
        baguSnapshotMd: bagu?.contentMd ?? q.evalResult.standardAnswerMd,
        score: q.isSkipped ? 0 : q.evalResult.score,
        maxScore: q.evalResult.maxScore,
        masteryStatus: 'unmastered',
        practiceFlags: q.practiceFlags,
        createdAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      });
    }
    if (newItems.length > 0) {
      setMistakes((prev) => [...newItems, ...prev]);
      if (backendLiveRef.current) {
        void api.mistakes
          .commitBatch(
            { items: newItems, question_ids: selectedIds, session_id: sourceSession?.id },
            newOpId('mistakes'),
          )
          .catch(() => undefined);
      }
    }
  };

  const isStrictSessionActive =
    interviewRunning && interviewMode === 'strict' && interviewSession?.status === 'in_progress';

  /** 中断未批改完的后端会话：并发补评缺失题目并 finalize 定稿 */
  const handleResumeEvaluation = (sessionId: string) => {
    if (!backendLiveRef.current || resumingEval) return;
    setResumingEval(true);
    void (async () => {
      try {
        const current = await api.evaluations.get(sessionId);
        const missing = current.questions.filter((q) => !q.evalResult);
        let cursor = 0;
        const worker = async () => {
          while (cursor < missing.length) {
            const idx = cursor;
            cursor += 1;
            const q = missing[idx];
            await api.evaluations.evaluateQuestion(
              sessionId,
              q.id,
              newOpId(`eval-resume-${q.seqIndex}`),
              modelConfig,
            );
          }
        };
        if (missing.length > 0) {
          await Promise.all(Array.from({ length: Math.min(3, missing.length) }, () => worker()));
        }
        await api.evaluations.finalize(sessionId, newOpId('eval-resume-fin'));
        const refreshed = await api.evaluations.get(sessionId);
        const nextRec: InterviewRecord = {
          session: {
            ...refreshed.session,
            sourceMode: refreshed.session.sourceMode ?? 'skill_project',
            backedByServer: true,
          },
          questions: refreshed.questions,
          savedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
        };
        setInterviewRecords((prev) =>
          prev.map((r) => (r.session.id === sessionId ? nextRec : r)),
        );
        if (interviewSession?.id === sessionId) {
          setInterviewSession(nextRec.session);
          setInterviewQuestions(nextRec.questions);
        }
      } catch {
        // 保留现状供下次继续补评
      } finally {
        setResumingEval(false);
      }
    })();
  };

  const updateCopilotSession = (sessionId: string, updater: (s: CopilotSession) => CopilotSession) => {
    setCopilotSessions((prev) => prev.map((s) => (s.id === sessionId ? updater(s) : s)));
  };

  const markCopilotSessionRunning = (sessionId: string, running: boolean) => {
    setRunningCopilotSessionIds((prev) => {
      if (running) return prev.includes(sessionId) ? prev : [...prev, sessionId];
      return prev.filter((id) => id !== sessionId);
    });
  };

  const handleNewCopilotSession = () => {
    const now = Date.now();
    const created: CopilotSession = {
      id: `cs-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      title: '新会话',
      createdAt: now,
      updatedAt: now,
      messages: [],
      toolTraces: [],
    };
    setCopilotSessions((prev) => [created, ...prev]);
    setActiveCopilotSessionId(created.id);
  };

  const handleDeleteCopilotSession = (sessionId: string) => {
    markCopilotSessionRunning(sessionId, false);
    setCopilotSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== sessionId);
      if (remaining.length === 0) {
        const now = Date.now();
        const fresh: CopilotSession = {
          id: `cs-${now.toString(36)}`,
          title: '新会话',
          createdAt: now,
          updatedAt: now,
          messages: [],
          toolTraces: [],
        };
        setActiveCopilotSessionId(fresh.id);
        return [fresh];
      }
      if (activeCopilotSession?.id === sessionId) {
        setActiveCopilotSessionId(remaining[0].id);
      }
      return remaining;
    });
  };

  /** 展示模式没有真实网络分片，按帧推进同一条助手消息，使打字机节奏与使用模式的 SSE 一致 */
  const revealIntoMessage = (sessionId: string, id: string, text: string) => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      updateCopilotSession(sessionId, (s) => ({
        ...s,
        messages: s.messages.map((m) => (m.id === id ? { ...m, content: text, streaming: false } : m)),
      }));
      markCopilotSessionRunning(sessionId, false);
      return;
    }
    let pos = 0;
    const tick = () => {
      pos = Math.min(text.length, pos + 5);
      const slice = text.slice(0, pos);
      const done = pos >= text.length;
      updateCopilotSession(sessionId, (s) => ({
        ...s,
        messages: s.messages.map((m) => (m.id === id ? { ...m, content: slice, streaming: !done } : m)),
      }));
      if (!done) {
        window.setTimeout(tick, 16);
      } else {
        markCopilotSessionRunning(sessionId, false);
      }
    };
    tick();
  };

  const handleCopilotSend = (text: string) => {
    const targetSession = activeCopilotSession;
    if (!targetSession) return;
    const targetSessionId = targetSession.id;
    const isStrictLocked = isStrictSessionActive;
    const userMsg: CopilotMessage = { id: `u-${Date.now()}`, role: 'user', content: text };
    const autoTitle =
      targetSession.messages.length === 0 || targetSession.title === '新会话'
        ? text.replace(/\s+/g, ' ').trim().slice(0, 14) || '新会话'
        : targetSession.title;

    if (backendLiveRef.current && (canUseApi('copilot') || isStrictLocked)) {
      const assistantId = `a-${Date.now()}`;
      const historyPayload = targetSession.messages
        .filter((m) => !m.locked && m.content.trim().length > 0)
        .slice(-8)
        .map((m) => ({ role: m.role, content: m.content }));
      updateCopilotSession(targetSessionId, (s) => ({
        ...s,
        title: autoTitle,
        updatedAt: Date.now(),
        toolTraces: [],
        messages: [...s.messages, userMsg, { id: assistantId, role: 'assistant', content: '', streaming: true }],
      }));
      markCopilotSessionRunning(targetSessionId, true);
      void streamCopilot(
        {
          message: text,
          history: historyPayload,
          context: {
            tab: activeTab,
            contextLabel,
            activeResumeId: activeResume.id,
            activeResumeTitle: activeResume.title,
            activeVersionId,
            activeVersionNo: activeVersion.versionNo,
            activeResumeModules: activeVersion.modules,
            activeJdId: activeJdId || null,
            activeJdTitle: activeJd?.title ?? (jdContent.trim() ? '临时目标 JD' : null),
            activeJdContent: jdContent.trim() ? jdContent.slice(0, 3500) : null,
            sessionId: interviewSession?.id ?? null,
            modelBindings: Object.entries(modelConfig).map(([stage, slot]) => ({
              stage,
              model: slot.model || '',
              baseUrl: slot.baseUrl || '',
              enabledOverride: Boolean(slot.enabledOverride),
              hasKey: Boolean(slot.apiKey?.trim()),
            })),
          },
        },
        modelConfig,
        {
          onToolStart: (tool) =>
            updateCopilotSession(targetSessionId, (s) => ({
              ...s,
              messages: s.messages.map((m) => {
                if (m.id !== assistantId) return m;
                const prevTraces = m.toolTraces ?? [];
                if (prevTraces.some((t) => t.id === tool.id)) return m;
                const nextTrace: CopilotToolTrace = {
                  id: tool.id,
                  name: tool.name,
                  label: tool.label,
                  status: 'running',
                  startedAt: Date.now(),
                };
                return { ...m, toolTraces: [...prevTraces, nextTrace] };
              }),
            })),
          onToolEnd: (tool) =>
            updateCopilotSession(targetSessionId, (s) => ({
              ...s,
              messages: s.messages.map((m) => {
                if (m.id !== assistantId) return m;
                return {
                  ...m,
                  toolTraces: (m.toolTraces ?? []).map((t) =>
                    t.id === tool.id
                      ? {
                          ...t,
                          status: tool.ok ? 'done' : 'error',
                          durationMs: tool.durationMs,
                          result: tool.result,
                        }
                      : t,
                  ),
                };
              }),
            })),
          onTool: (tool) =>
            updateCopilotSession(targetSessionId, (s) => ({
              ...s,
              messages: s.messages.map((m) => {
                if (m.id !== assistantId) return m;
                const nextTools = m.toolsUsed?.includes(tool.label)
                  ? m.toolsUsed
                  : [...(m.toolsUsed ?? []), tool.label];
                return { ...m, toolsUsed: nextTools };
              }),
            })),
          onAction: (action) => {
            if (action.type === 'refresh_mistakes') {
              void api.mistakes
                .list()
                .then((res) => setMistakes(res.items as MistakeItem[]))
                .catch(() => undefined);
            } else if (action.type === 'refresh_persona') {
              void api.persona
                .get()
                .then((res) => {
                  if (res.persona) setPersona(res.persona);
                })
                .catch(() => undefined);
            } else if (action.type === 'refresh_exemplars') {
              void api.knowledge
                .listExemplars()
                .then((res) => setExemplars(res.items))
                .catch(() => undefined);
            } else if (action.type === 'propose_resume_diff' && action.detail) {
              const raw = action.detail as unknown as CopilotResumeDiffProposal;
              if (raw && typeof raw.id === 'string' && typeof raw.itemId === 'string') {
                const proposal: CopilotResumeDiffProposal = { ...raw, status: 'pending' };
                updateCopilotSession(targetSessionId, (s) => ({
                  ...s,
                  messages: s.messages.map((m) => {
                    if (m.id !== assistantId) return m;
                    const prev = m.diffProposals ?? [];
                    if (prev.some((p) => p.id === proposal.id)) return m;
                    return { ...m, diffProposals: [...prev, proposal] };
                  }),
                }));
              }
            }
          },
          onDelta: (delta) =>
            updateCopilotSession(targetSessionId, (s) => ({
              ...s,
              messages: s.messages.map((m) => (m.id === assistantId ? { ...m, content: `${m.content}${delta}` } : m)),
            })),
          onDone: () => {
            markCopilotSessionRunning(targetSessionId, false);
            updateCopilotSession(targetSessionId, (s) => ({
              ...s,
              updatedAt: Date.now(),
              messages: s.messages.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m)),
            }));
          },
          onLocked: (lockedMsg) => {
            markCopilotSessionRunning(targetSessionId, false);
            updateCopilotSession(targetSessionId, (s) => ({
              ...s,
              updatedAt: Date.now(),
              messages: s.messages.map((m) =>
                m.id === assistantId ? { ...m, content: lockedMsg, locked: true, streaming: false } : m,
              ),
            }));
          },
          onError: (err) => {
            markCopilotSessionRunning(targetSessionId, false);
            updateCopilotSession(targetSessionId, (s) => ({
              ...s,
              updatedAt: Date.now(),
              messages: s.messages.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      content: `助手请求失败：${err.message}`,
                      streaming: false,
                      toolTraces: m.toolTraces?.map((t) =>
                        t.status === 'running' ? { ...t, status: 'error', result: err.message } : t,
                      ),
                    }
                  : m,
              ),
            }));
          },
        },
        { interviewMode: isStrictLocked ? 'strict' : 'practice' },
      );
      return;
    }

    let reply: CopilotMessage;
    if (text.includes('引导') || text.includes('怎么使用') || text.includes('怎么交卷')) {
      reply = { id: `a-${Date.now()}`, role: 'assistant', content: GUIDE_TEXT };
    } else if (isStrictLocked) {
      reply = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: '当前处于实战模式考场，专业知识答疑与八股检索已在服务端网关锁定。完成整场作答点击右上角「交卷并逐题批改」后，将自动解锁深度复盘答疑。',
        locked: true,
      };
    } else if (activeTab === 'interview' && interviewMode === 'practice') {
      const assistIdx = currentQuestionIndex(interviewQuestions);
      const assistQ = interviewQuestions[assistIdx];
      if (assistQ) {
        setInterviewQuestions((prev) => markCopilotAssist(prev, assistQ.id, interviewMode));
      }
      reply = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content:
          '练习模式伴学提示（本题已记入 practiceFlags：向助手求助过，复盘按练习态折价）：回答此题建议按三段展开，先讲业务/检索痛点（纯向量漏召精确专有名词），再讲融合公式原理（RRF 按名次融合避免分值量纲冲突），最后落到你自己的 30 组标注评测集验证方式。',
      };
    } else {
      reply = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: `已结合你当前的【${persona.configured ? `${persona.targetRole} / ${persona.stage}` : '默认基准'}】上下文分析：建议优先把项目中的容错护栏（如代码级追问轮次上限、JSON 校验失败兜底）写进简历，并在错题本里把安全边界这道题重练一遍。`,
      };
    }

    /** 考场锁态回执需要立刻可读，不做逐字揭示 */
    if (reply.locked) {
      updateCopilotSession(targetSessionId, (s) => ({
        ...s,
        title: autoTitle,
        updatedAt: Date.now(),
        messages: [...s.messages, userMsg, reply],
      }));
      return;
    }
    markCopilotSessionRunning(targetSessionId, true);
    updateCopilotSession(targetSessionId, (s) => ({
      ...s,
      title: autoTitle,
      updatedAt: Date.now(),
      toolTraces: [],
      messages: [...s.messages, userMsg, { ...reply, content: '', streaming: true }],
    }));
    revealIntoMessage(targetSessionId, reply.id, reply.content);
  };

  const contextLabel =
    activeTab === 'resume'
      ? '简历 / 分块诊断'
      : activeTab === 'knowledge'
        ? '知识资产库'
        : activeTab === 'interview'
          ? interviewRunning
            ? interviewMode === 'strict'
              ? '考场锁定'
              : '练习伴学'
            : '面试配置'
          : activeTab === 'evaluation'
            ? '复盘溯源'
            : '错题本';

  /** 助手「一键填入简历」的落点：当前首条待决策建议的第一个补丁字段 */
  const draftTarget = useMemo(() => {
    const target = suggestions.find((s) => s.status === 'pending' && s.fieldPatches.length > 0);
    if (!target) return null;
    return {
      suggestionId: target.id,
      fieldKey: target.fieldPatches[0].fieldKey,
      label: target.itemTitle || target.moduleLabel,
    };
  }, [suggestions]);

  /** 导入弹窗的示例正文与默认文件名按资产类型给，避免拿简历样例去糊八股切片 */
  const importSample = useMemo(() => {
    switch (importModalState.target) {
      case '八股文切片':
        return {
          fileName: 'AI_Agent_高频八股精选_2026.md',
          md: INITIAL_BAGU_CHUNKS.slice(0, 2).map((b) => b.contentMd).join('\n\n'),
        };
      case '大厂面经':
        return {
          fileName: '字节_Agent实习一面面经.md',
          md: [
            '一面 50 分钟，前 30 分钟深挖项目，后 20 分钟考基础原理：',
            '1. 你的 RAG 项目为什么采用 BM25 + 向量混合检索，RRF 里的常数 k 怎么选？',
            '2. 如何防止多步 Agent 工具调用陷入死循环，超时和失败怎么兜底？',
            '3. RAG 系统出现幻觉时，怎么定位是检索召回问题还是模型生成问题？',
            '4. Function Calling 的底层执行链路和 JSON Schema 校验失败怎么处理？',
          ].join('\n'),
        };
      case '目标JD':
        return { fileName: '目标JD_粘贴文本.md', md: INITIAL_TARGET_JDS[0]?.contentMd ?? '' };
      case '模范简历':
        return { fileName: '学长高分范本.md', md: INITIAL_RESUME_VERSIONS[1].contentMd };
      default:
        return { fileName: '扫描件简历_AI_Agent.pdf', md: INITIAL_RESUME_VERSIONS[1].contentMd };
    }
  }, [importModalState.target]);

  // 示例快照灌入前只渲染占位外壳，避免先闪出本机真实数据
  if (dataMode === 'demo' && !snapshot) {
    return (
      <div className="app-shell demo-boot-shell">
        {snapshotFailed ? (
          <div className="demo-boot-box">
            <p className="demo-boot-text">示例记录载入失败，可能是本机构建缺少内置快照。</p>
            <div className="demo-boot-actions">
              <button type="button" className="btn btn-ghost" onClick={() => void loadDemoSnapshot()}>
                重试
              </button>
              <button type="button" className="btn btn-primary" onClick={handleToggleDataMode}>
                切到使用模式
              </button>
            </div>
          </div>
        ) : (
          <p className="demo-boot-text">正在载入示例记录…</p>
        )}
      </div>
    );
  }

  return (
    <div
      className="app-shell"
      data-active-tab={activeTab}
      data-strict-exam={isStrictSessionActive ? 'true' : undefined}
    >
      {/* 全局底层环境微光（随主导航 Tab 平滑迁移色温与焦点） */}
      <div className="ambient-mesh" aria-hidden="true">
        <span className="ambient-orb ambient-orb-primary" />
        <span className="ambient-orb ambient-orb-secondary" />
      </div>

      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        persona={persona}
        onUpdatePersona={guardWrite(handleUpdatePersona)}
        mistakeCount={mistakes.filter((m) => m.masteryStatus === 'unmastered').length}
        clientId={clientId}
        onResetClientId={handleResetClientId}
        onExportWorkspace={handleExportWorkspace}
        onResetWorkspaceData={handleResetWorkspaceData}
        onOpenModelConfig={() => setModelModalOpen(true)}
        dataMode={dataMode}
        onToggleDataMode={handleToggleDataMode}
        onResetDemoData={handleResetDemoData}
        themePref={themePref}
        onCycleTheme={handleCycleTheme}
      />

      <div className="body-grid is-copilot-floating">
        <main className="main-stage">
          {activeTab === 'resume' ? (
            <ResumeWorkspacePage
              persona={persona}
              resumes={resumes}
              activeResume={activeResume}
              onSelectResume={handleSelectResume}
              onCreateBlankResume={guardWrite(handleCreateBlankResume)}
              onImportNewResume={guardWrite(() => setImportModalState({ open: true, target: '新简历' }))}
              onRenameResume={guardWrite(handleRenameResume)}
              onDeleteResume={guardWrite(handleDeleteResume)}
              versions={versions}
              activeVersionId={activeVersionId}
              onSelectVersion={handleSelectVersion}
              onDeleteVersion={guardWrite(handleDeleteVersion)}
              onUpdateActiveModules={guardWrite(handleUpdateActiveModules)}
              analysisSnapshot={currentAnalysis}
              suggestions={suggestions}
              analysisMode={analysisMode}
              useExemplarRag={useExemplarRag}
              onChangeUseExemplarRag={guardWrite(setUseExemplarRag)}
              onReanalyze={guardWrite(handleReanalyze)}
              analyzing={analyzing}
              analysisProgress={analysisProgress}
              onCancelAnalysis={handleCancelAnalysis}
              onRetryAnalysisStep={guardWrite(handleRetryAnalysisStep)}
              onDismissAnalysisProgress={() => setAnalysisProgress(null)}
              analysisNote={analysisNote}
              onApplySuggestion={guardWrite(handleApplySuggestion)}
              onRejectSuggestion={guardWrite(handleRejectSuggestion)}
              targetJds={targetJds}
              activeJdId={activeJdId}
              activeJd={activeJd}
              jdContent={jdContent}
              onSelectJdPreset={guardWrite(handleSelectJdPreset)}
              onChangeJdContent={guardWrite(handleChangeWorkspaceJdContent)}
              onClearJd={guardWrite(handleClearWorkspaceJd)}
              onSaveAdhocJd={guardWrite(handleSaveAdhocJd)}
              onSaveAsNewVersion={guardWrite(handleSaveAsNewVersion)}
              assistantDraft={assistantDraft}
            />
          ) : null}

          <Suspense
            fallback={
              <div className="page-container">
                <div className="empty-state">正在加载页面…</div>
              </div>
            }
          >
            {activeTab === 'knowledge' ? (
              <KnowledgeCenterPage
              exemplars={exemplars}
              onToggleExemplarDoc={guardWrite((docId, nextEnabled) => {
                setExemplars((prev) =>
                  prev.map((e) => (belongsToExemplarDoc(e, docId) ? { ...e, isEnabled: nextEnabled } : e)),
                );
                if (backendLiveRef.current && !docId.startsWith('legacy:')) {
                  void api.knowledge
                    .toggleExemplar(docId, nextEnabled, newOpId('ex-toggle'))
                    .catch(() => undefined);
                }
              })}
              onDeleteExemplarDoc={guardWrite((docId) => {
                setExemplars((prev) => prev.filter((e) => !belongsToExemplarDoc(e, docId)));
                if (backendLiveRef.current && !docId.startsWith('legacy:')) {
                  void api.knowledge.deleteExemplar(docId).catch(() => undefined);
                }
              })}
              skills={skills}
              defaultJobRole={persona.targetRole || 'AI Agent 开发'}
              onCreateCollection={(input) => {
                if (isDemoReadOnly) {
                  notifyDemoReadOnly();
                  return '';
                }
                return handleCreateCollection(input);
              }}
              onUpdateCollection={guardWrite(handleUpdateCollection)}
              onDeleteCollection={guardWrite(handleDeleteCollection)}
              onImportPostToCollection={guardWrite((collectionId) =>
                setImportModalState({ open: true, target: '大厂面经', collectionId }),
              )}
              onLaunchSkillInterview={guardWrite((collectionId) => {
                setLaunchPreset({
                  sourceMode: 'skill_project',
                  skillId: collectionId,
                  nonce: Date.now(),
                });
                setActiveTab('interview');
              })}
              onLaunchOriginalPractice={guardWrite((postId) => {
                setLaunchPreset({
                  sourceMode: 'original_questions',
                  postId,
                  nonce: Date.now(),
                });
                setActiveTab('interview');
              })}
              baguChunks={baguChunks}
              targetJds={targetJds}
              activeJdId={activeJdId}
              onSelectJd={setActiveJdId}
              onUpdateJdContent={guardWrite(handleUpdateJdContent)}
              onDeleteJd={guardWrite(handleDeleteJd)}
              onOpenImportAsset={guardWrite((assetType) => setImportModalState({ open: true, target: assetType }))}
              backendLive={backendInfo.live}
              canUseSkillApi={canUseApi('resume_analysis')}
              canUseEmbeddingApi={canUseApi('embedding')}
              embeddingSyncing={embeddingSyncing}
              embeddingProgressLabel={embeddingProgressLabel}
              onSyncEmbeddings={guardWrite((scope) => handleSyncKnowledgeEmbeddings(scope ?? 'all', false))}
              onOpenModelConfig={() => setModelModalOpen(true)}
              modelConfig={modelConfig}
              radarDemo={isDemoReadOnly}
              resumeText={activeVersion.contentMd}
              onAdoptRadarJob={handleAdoptRadarJob}
              onNotify={(message) => setAssetNote(message)}
            />
          ) : null}

          {activeTab === 'interview' ? (
            <MockInterviewPage
              versions={versions}
              skills={skills}
              baguChunks={baguChunks}
              targetJd={activeJd}
              jobRole={activeJd?.jobRole ?? persona.targetRole}
              mode={interviewMode}
              onChangeMode={setInterviewMode}
              running={interviewRunning}
              onSetRunning={setInterviewRunning}
              questions={interviewQuestions}
              onUpdateQuestions={setInterviewQuestions}
              session={interviewSession}
              onStartSession={setInterviewSession}
              onSessionStatus={(status) =>
                setInterviewSession((prev) => (prev ? { ...prev, status } : prev))
              }
              launchPreset={launchPreset}
              onOpenKnowledge={() => setActiveTab('knowledge')}
              demoMode={isDemoReadOnly}
              demoTemplateRecord={demoTemplateRecord}
              backendLive={!isDemoReadOnly && backendInfo.live}
              useInterviewerApi={!isDemoReadOnly && canUseApi('interviewer')}
              useEvaluatorApi={!isDemoReadOnly && canUseApi('evaluator')}
              useTtsApi={!isDemoReadOnly && canUseApi('tts')}
              useAsrApi={!isDemoReadOnly && canUseApi('asr')}
              modelConfig={modelConfig}
              ensureResumeVersionOnServer={async (verId) => {
                if (isDemoReadOnly) return verId;
                const synced = await ensureResumeOnServer(activeResume, verId);
                return synced ? synced.versionId : verId;
              }}
              onFinishInterview={(record) => {
                setInterviewSession(record.session);
                setInterviewQuestions(record.questions);
                setInterviewRecords((prev) => [
                  record,
                  ...prev.filter((r) => r.session.id !== record.session.id),
                ]);
                setActiveRecordId(record.session.id);
                setInterviewRunning(false);
                setActiveTab('evaluation');
              }}
            />
          ) : null}

          {activeTab === 'evaluation' ? (
            <EvaluationReviewPage
              records={interviewRecords}
              activeRecordId={activeRecordId}
              onSelectRecord={setActiveRecordId}
              onDeleteRecord={guardWrite((sessionId) => {
                const target = interviewRecords.find((r) => r.session.id === sessionId);
                setInterviewRecords((prev) => {
                  const next = prev.filter((r) => r.session.id !== sessionId);
                  if (activeRecordId === sessionId) setActiveRecordId(next[0]?.session.id ?? '');
                  return next;
                });
                if (backendLiveRef.current && target?.session.backedByServer) {
                  void api.interviews.remove(sessionId).catch(() => undefined);
                }
              })}
              questions={interviewQuestions}
              baguChunks={baguChunks}
              session={interviewSession}
              existingMistakeQuestionTitles={mistakes.map((m) => m.mainQuestion)}
              onCommitMistakes={guardWrite(handleCommitMistakes)}
              onAskCopilotQuestion={guardWrite((title) => {
                openCopilotPinned();
                handleCopilotSend(`请针对这道复盘题再讲透底层原理：${title}`);
              })}
              onResumeEvaluation={guardWrite(handleResumeEvaluation)}
              resumingEvaluation={resumingEval}
            />
          ) : null}

          {activeTab === 'mistakes' ? (
            <MistakeBookPage
              mistakes={mistakes}
              baguChunks={baguChunks}
              onToggleMastery={guardWrite((id) => {
                const target = mistakes.find((m) => m.id === id);
                const nextStatus = target?.masteryStatus === 'mastered' ? 'unmastered' : 'mastered';
                setMistakes((prev) =>
                  prev.map((m) => (m.id === id ? { ...m, masteryStatus: nextStatus } : m)),
                );
                if (backendLiveRef.current) {
                  void api.mistakes.updateMastery(id, nextStatus, newOpId('mk-mastery')).catch(() => undefined);
                }
              })}
              onRemoveMistake={guardWrite((id) => {
                setMistakes((prev) => prev.filter((m) => m.id !== id));
                if (backendLiveRef.current) {
                  void api.mistakes.remove(id, newOpId('mk-del')).catch(() => undefined);
                }
              })}
              onAskCopilot={guardWrite((m) => {
                openCopilotPinned();
                handleCopilotSend(`请用工程代码示例帮我讲透错题：${m.mainQuestion}`);
              })}
            />
          ) : null}
          </Suspense>
        </main>

        {/* 右侧镜像半圆 AI 助手能量舱（与左侧简历半圆对称，不挤压主画布宽度） */}
        <div
          className={`copilot-pod-dock ${copilotOpen ? 'is-open' : ''} ${
            isStrictSessionActive ? 'is-strict-locked' : isCopilotRunning ? 'is-running' : ''
          }`}
          onMouseEnter={handleCopilotDockEnter}
          onMouseLeave={handleCopilotDockLeave}
        >
          <button
            type="button"
            className="copilot-arc-trigger"
            data-tour="copilot"
            aria-label="展开右侧 AI 伴学助手"
            title={
              isStrictSessionActive
                ? '面试助手（实战考场已锁定答疑）'
                : isCopilotRunning
                  ? '面试助手（思考与执行中…）'
                  : '面试助手'
            }
            aria-expanded={copilotOpen}
            onClick={() => (copilotOpen ? closeCopilotPod() : openCopilotPinned())}
          >
            {isStrictSessionActive ? (
              <Lock size={16} className="copilot-lock-icon" aria-hidden="true" />
            ) : (
              <svg
                className="copilot-agent-icon"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
              >
                {/* 智能体头部外框与天线 */}
                <path
                  d="M12 3v3M8 6h8a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4h-2.5L10 21.5V19H8a4 4 0 0 1-4-4v-5a4 4 0 0 1 4-4Z"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {/* 智能体双目 */}
                <circle cx="9.25" cy="12.25" r="1.25" fill="currentColor" />
                <circle cx="14.75" cy="12.25" r="1.25" fill="currentColor" />
                {/* 右上角 AI 四芒星徽标 */}
                <path
                  className="copilot-agent-spark"
                  d="M19.5 1.5l.65 1.85L22 4l-1.85.65L19.5 6.5l-.65-1.85L17 4l1.85-.65L19.5 1.5Z"
                  fill="currentColor"
                />
              </svg>
            )}
          </button>

          <div className="copilot-pod-shell" aria-hidden={!copilotOpen}>
            <PersistentCopilot
              activeTab={activeTab}
              interviewRunning={isStrictSessionActive}
              interviewMode={interviewMode}
              sessions={copilotSessions}
              activeSessionId={activeCopilotSession?.id ?? ''}
              runningSessionIds={runningCopilotSessionIds}
              onSelectSession={setActiveCopilotSessionId}
              onNewSession={guardWrite(handleNewCopilotSession)}
              onDeleteSession={guardWrite(handleDeleteCopilotSession)}
              messages={activeCopilotSession?.messages ?? []}
              onSendMessage={guardWrite(handleCopilotSend)}
              draftTargetLabel={draftTarget?.label ?? null}
              onQuickApplyDraft={guardWrite((quote) => {
                if (!draftTarget) return;
                setAssistantDraft({ suggestionId: draftTarget.suggestionId, fieldKey: draftTarget.fieldKey, text: quote });
                setActiveTab('resume');
              })}
              onAcceptDiffProposal={guardWrite((messageId, proposalId, editedValue) => {
                if (activeCopilotSession) {
                  handleAcceptCopilotDiff(activeCopilotSession.id, messageId, proposalId, editedValue);
                }
              })}
              onAcceptAllDiffProposals={guardWrite((messageId) => {
                if (activeCopilotSession) {
                  handleAcceptAllCopilotDiffs(activeCopilotSession.id, messageId);
                }
              })}
              onRejectDiffProposal={guardWrite((messageId, proposalId) => {
                if (activeCopilotSession) {
                  handleRejectCopilotDiff(activeCopilotSession.id, messageId, proposalId);
                }
              })}
              pinned={copilotPinned}
              onTogglePin={() => setCopilotPinned((v) => !v)}
              readOnly={isDemoReadOnly}
              degradeNotice={
                !isDemoReadOnly && !canUseApi('copilot')
                  ? backendInfo.live
                    ? apiKeyMissingNotice('面试助手', '本地模板应答')
                    : backendOfflineNotice('面试助手', '本地模板应答')
                  : null
              }
              voiceModelConfig={modelConfig}
              useAsrApi={!isDemoReadOnly && canUseApi('asr')}
              asrLanguage={modelConfig.asr?.enabledOverride ? modelConfig.asr?.params?.asrLang ?? 'auto' : 'auto'}
              onComposerFocusChange={setCopilotComposerFocused}
              onClose={closeCopilotPod}
              onOpenGuide={() => setGuideDialogOpen(true)}
            />
          </div>
        </div>
      </div>

      {modelModalOpen ? (
        <Suspense fallback={null}>
          <ModelConfigModal
            open={modelModalOpen}
            library={modelLibrary}
            onSave={handleSaveModelLibrary}
            onClearStoredKeys={handleClearStoredKeys}
            onEmbeddingsSynced={() => void refreshKnowledgeFromBackend()}
            onClose={() => setModelModalOpen(false)}
          />
        </Suspense>
      ) : null}

      {importModalState.open ? (
        <Suspense fallback={null}>
          <MultimodalImportModal
            key={importModalState.target}
            open={importModalState.open}
            targetLabel={importModalState.target}
            initialSampleMd={importSample.md}
            defaultFileName={importSample.fileName}
            defaultJobRole={persona.targetRole || 'AI Agent 开发'}
            needsJobRole={importModalState.target !== '个人简历' && importModalState.target !== '新简历'}
            backendLive={backendInfo.live}
            canUseVisionApi={canUseApi('vision_ocr')}
            canUseExtractApi={canUseApi('resume_analysis')}
            modelConfig={modelConfig}
            onOpenModelConfig={() => setModelModalOpen(true)}
            onConfirm={handleConfirmImport}
            onClose={() => setImportModalState((s) => ({ ...s, open: false }))}
          />
        </Suspense>
      ) : null}

      {/* 首次进入 / 指南重播 / 示例模式提示 / spotlight 引导 */}
      {onboardingOfferOpen ? (
        <OnboardingOfferDialog
          onStart={startOnboarding}
          onDismiss={() => setOnboardingOfferOpen(false)}
        />
      ) : null}
      <GuideReplayDialog
        open={guideDialogOpen}
        onReplay={startOnboarding}
        onTextGuide={showTextGuide}
        onClose={() => setGuideDialogOpen(false)}
      />
      <OnboardingTour
        open={onboardingOpen}
        activeTab={activeTab}
        onNavigateTab={setActiveTab}
        onSkip={skipOnboarding}
        onFinish={finishOnboarding}
      />

      {/* 数据面切换提示：仅由指纹按钮触发，2.8s 自动收起 */}
      {modeNotice && (
        <div className="mode-switch-toast" role="status">
          <span className={`mode-status-dot ${dataMode === 'usage' ? 'is-usage' : 'is-demo'}`} aria-hidden="true" />
          {modeNotice}
        </div>
      )}

      <ReceiptPopup
        message={assetNotice?.text ?? ''}
        token={assetNotice?.id}
        onClose={() => setAssetNotice(null)}
      />
    </div>
  );
}

export default App;
