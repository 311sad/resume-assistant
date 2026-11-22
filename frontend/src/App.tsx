import { useEffect, useMemo, useRef, useState } from 'react';
import { Lock } from 'lucide-react';
import {
  api,
  hasStageApiConfigured,
  newOpId,
  probeBackendInfo,
  streamCopilot,
  type BackendProbeInfo,
} from './api/client';
import { ModelConfigModal } from './components/ModelConfigModal';
import { ImportPayload, MultimodalImportModal } from './components/MultimodalImportModal';
import { AssistantDraft, ResumeWorkspacePage } from './pages/ResumeWorkspacePage';
import { GUIDE_TEXT, PersistentCopilot } from './components/PersistentCopilot';
import { TopBar } from './components/TopBar';
import { applySuggestion, patchLabel } from './domain/diff';
import { belongsToExemplarDoc, buildExemplarImportRows } from './domain/exemplarDocs';
import { createEmptyCollection, createExperiencePost } from './domain/experienceCollection';
import { currentQuestionIndex, markCopilotAssist } from './domain/interviewEngine';
import { analyzeLocally } from './domain/localAnalysis';
import { parseMarkdownToModules, renderResumeContentMd } from './domain/resumeModules';
import {
  ModelProfileLibrary,
  emptyBindings,
  emptyLibrary,
  libraryFromLegacyConfig,
  libraryWithClearedKeys,
  resolveModelConfigMap,
} from './domain/modelProfiles';
import {
  claimOp,
  clearOpLog,
  deterministicOpId,
  getOrCreateClientId,
  hasStoredApiKeys,
  readModelConfigRaw,
  readModelLibraryRaw,
  readWorkspaceJson,
  resetClientId,
  sessionOpId,
  writeModelConfigRaw,
  writeModelLibraryRaw,
  writeWorkspaceJson,
} from './stores/workspace';
import {
  INITIAL_BAGU_CHUNKS,
  INITIAL_EXEMPLARS,
  INITIAL_INTERVIEW_QUESTIONS,
  INITIAL_MISTAKES,
  INITIAL_PERSONA,
  INITIAL_RESUMES,
  INITIAL_RESUME_VERSIONS,
  INITIAL_SESSION,
  INITIAL_SKILLS,
  INITIAL_TARGET_JDS,
  createBlankResumeDocument,
} from './data/mockSeed';
import { EvaluationReviewPage } from './pages/EvaluationReviewPage';
import { KnowledgeCenterPage } from './pages/KnowledgeCenterPage';
import { MistakeBookPage } from './pages/MistakeBookPage';
import { InterviewLaunchPreset, MockInterviewPage } from './pages/MockInterviewPage';
import {
  AnalysisMode,
  AppRunMode,
  BaguChunk,
  CopilotMessage,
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

export function App() {
  const params = new URLSearchParams(window.location.search);
  const initialExamParam = params.get('exam');
  const initialModalParam = params.get('modal');

  const [activeTab, setActiveTab] = useState<NavTab>(readInitialTab);
  const [persona, setPersona] = useState<UserPersona>(INITIAL_PERSONA);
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

  // 匿名工作区身份：首访生成、本机保存，换设备可复制找回（需在依赖它的本地持久化状态之前初始化）
  const [clientId, setClientId] = useState(getOrCreateClientId);
  const backendLiveRef = useRef(false);
  const [backendInfo, setBackendInfo] = useState<BackendProbeInfo>({ live: false, llmMode: 'stub' });
  const syncedResumeIdsRef = useRef<Set<string>>(new Set());
  const editSyncTimerRef = useRef<number | null>(null);

  // 多简历状态：每份简历独立维护版本链（modules 真源）及按版本归档的分析结果
  const [resumes, setResumes] = useState<ResumeDocument[]>(() => {
    const loaded = readWorkspaceJson<ResumeDocument[]>(clientId, 'resumes', INITIAL_RESUMES);
    return Array.isArray(loaded) && loaded.length > 0 ? loaded : INITIAL_RESUMES;
  });
  const [activeResumeId, setActiveResumeId] = useState<string>(() =>
    readWorkspaceJson<string>(clientId, 'active_resume_id', INITIAL_RESUMES[0].id),
  );
  const [useExemplarRag, setUseExemplarRag] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [assistantDraft, setAssistantDraft] = useState<AssistantDraft | null>(null);

  // JD 资产（由用户自行引入，内容为空自动退回通用诊断模式）
  const [targetJds, setTargetJds] = useState<TargetJd[]>(INITIAL_TARGET_JDS);
  const [activeJdId, setActiveJdId] = useState(INITIAL_TARGET_JDS[0]?.id ?? '');
  const [adHocJdText, setAdHocJdText] = useState('');

  // Knowledge assets state（面经集与面试记录按 clientId 本地持久化，在线时同步服务端）
  const [exemplars, setExemplars] = useState<ExemplarChunk[]>(() =>
    readWorkspaceJson<ExemplarChunk[]>(clientId, 'exemplars', INITIAL_EXEMPLARS),
  );
  const [skills, setSkills] = useState<InterviewSkill[]>(() =>
    readWorkspaceJson<InterviewSkill[]>(clientId, 'collections', INITIAL_SKILLS),
  );
  const [baguChunks, setBaguChunks] = useState<BaguChunk[]>(INITIAL_BAGU_CHUNKS);
  const [assetNote, setAssetNote] = useState('');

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
  const [interviewQuestions, setInterviewQuestions] = useState<InterviewQuestionItem[]>(
    INITIAL_INTERVIEW_QUESTIONS,
  );
  const [interviewSession, setInterviewSession] = useState<InterviewSession | null>(INITIAL_SESSION);
  const [interviewRecords, setInterviewRecords] = useState<InterviewRecord[]>(() =>
    readWorkspaceJson<InterviewRecord[]>(clientId, 'interview_records', []),
  );
  const [activeRecordId, setActiveRecordId] = useState<string>('');
  const [resumingEval, setResumingEval] = useState(false);
  const [launchPreset, setLaunchPreset] = useState<InterviewLaunchPreset | null>(null);

  // Mistake book state
  const [mistakes, setMistakes] = useState<MistakeItem[]>(INITIAL_MISTAKES);

  // Copilot messages
  const [copilotMessages, setCopilotMessages] = useState<CopilotMessage[]>([
    {
      id: 'cp-1',
      role: 'user',
      content: '我当时只测过 50 篇实验室论文，没有线上百万级数据，这段指标怎么写才不虚？',
    },
    {
      id: 'cp-2',
      role: 'assistant',
      content: '日常实习阶段面试官更看重评测意识而非数据体量。建议如实落到离线标注集：',
      quote:
        '基于 50 篇实验室论文构建 30 组人工标注问答对，验证 BM25 + 向量 RRF 相比纯向量在专有名词查询上的 Top-5 命中提升。',
    },
  ]);

  useEffect(() => {
    writeWorkspaceJson(clientId, 'resumes', resumes);
  }, [clientId, resumes]);

  useEffect(() => {
    writeWorkspaceJson(clientId, 'active_resume_id', activeResumeId);
  }, [clientId, activeResumeId]);

  useEffect(() => {
    writeWorkspaceJson(clientId, 'exemplars', exemplars);
  }, [clientId, exemplars]);

  useEffect(() => {
    writeWorkspaceJson(clientId, 'collections', skills);
  }, [clientId, skills]);

  useEffect(() => {
    writeWorkspaceJson(clientId, 'interview_records', interviewRecords);
  }, [clientId, interviewRecords]);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', activeTab);
    window.history.replaceState({}, '', url.toString());
  }, [activeTab]);

  // 后端在线时自动拉取真实数据（含 241 条八股种子与持久化简历）；离线时保持本地展示模式兜底
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const info = await probeBackendInfo();
      backendLiveRef.current = info.live;
      if (cancelled) return;
      setBackendInfo(info);
      if (!info.live) return;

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
  }, [clientId]);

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

  const runMode: AppRunMode = useMemo(() => {
    if (!backendInfo.live) return 'demo';
    if (backendInfo.llmMode === 'real') return 'usage';
    const hasAnyKey =
      hasStageApiConfigured(modelConfig, 'default') ||
      hasStageApiConfigured(modelConfig, 'resume_analysis') ||
      hasStageApiConfigured(modelConfig, 'interviewer') ||
      hasStageApiConfigured(modelConfig, 'evaluator') ||
      hasStageApiConfigured(modelConfig, 'copilot');
    return hasAnyKey ? 'usage' : 'demo';
  }, [backendInfo, modelConfig]);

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
    () => resumes.find((r) => r.id === activeResumeId) ?? resumes[0],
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
    if (resumes.length <= 1) return;
    setResumes((prev) => {
      const next = prev.filter((doc) => doc.id !== resumeId);
      if (resumeId === activeResumeId && next[0]) {
        setActiveResumeId(next[0].id);
      }
      return next;
    });
    setAssistantDraft(null);
    if (backendLiveRef.current && syncedResumeIdsRef.current.has(resumeId)) {
      syncedResumeIdsRef.current.delete(resumeId);
      void api.resumes.remove(resumeId).catch(() => undefined);
    }
  };

  const handleSelectVersion = (versionId: string) => {
    updateResumeById(activeResume.id, (doc) => ({ ...doc, activeVersionId: versionId }));
    setAssistantDraft(null);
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

  /** 双阶分析：使用模式并发调后端宏观+单块真 LLM，展示模式走本地规则演示引擎 */
  const handleReanalyze = () => {
    const currentVer = activeVersion;
    const targetDoc = activeResume;
    if (!currentVer) return;
    setAnalyzing(true);
    const jd = activeJd;
    const mode: AnalysisMode = jd ? 'jd_targeted' : 'general';
    const previous = currentAnalysis?.suggestions ?? [];

    if (!canUseApi('resume_analysis')) {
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
          ? `展示模式 · 新增 ${added.length} 条本地规则建议（配置模型 API 后自动切入使用模式）`
          : '展示模式 · 当前可检测规则均已覆盖（配置模型 API 后可启用真实深度诊断）';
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

    void (async () => {
      try {
        const synced = await ensureResumeOnServer(targetDoc, currentVer.id);
        if (!synced) throw new Error('简历同步后端失败，请检查后端服务状态');
        // 分析前先把当前表单最新编辑刷入后端，防止防抖尚未完成
        await api.resumes
          .updateVersion(synced.resumeId, synced.versionId, { modules: currentVer.modules })
          .catch(() => undefined);

        const jdIdParam = jd && jd.id !== 'jd:adhoc' ? jd.id : null;
        const globalPromise = api.resumes.analyzeGlobal(
          synced.resumeId,
          {
            versionId: synced.versionId,
            analysisMode: mode,
            jdId: jdIdParam,
            targetJdText: jd?.contentMd,
          },
          newOpId('res-global'),
          modelConfig,
        );

        const targets: Array<{ moduleKey: string; itemId: string }> = [];
        for (const mod of currentVer.modules.modules) {
          if (!mod.enabled) continue;
          for (const entry of mod.entries) {
            const hasVal = Object.values(entry.fields).some((v) => String(v ?? '').trim().length > 0);
            if (hasVal) targets.push({ moduleKey: mod.moduleKey, itemId: entry.id });
          }
        }

        // 并发度 3 逐块调用，规避云端 Function 单次超时
        const sectionResults: Array<DiffSuggestion | null> = [];
        const errors: string[] = [];
        const concurrency = 3;
        let cursor = 0;
        const worker = async () => {
          while (cursor < targets.length) {
            const idx = cursor;
            cursor += 1;
            const item = targets[idx];
            try {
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
                },
                newOpId('res-sec'),
                modelConfig,
              );
              sectionResults.push(secRes.suggestion);
            } catch (err) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
          }
        };

        const [globalOutcome] = await Promise.all([
          globalPromise.catch((err) => {
            errors.push(err instanceof Error ? err.message : String(err));
            return null;
          }),
          Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => worker())),
        ]);

        const apiSuggestions = sectionResults.filter((s): s is DiffSuggestion => Boolean(s));
        const kept = previous.filter((s) => s.status !== 'pending');
        const keptIds = new Set(kept.map((s) => s.id));
        const merged = [...kept, ...apiSuggestions.filter((s) => !keptIds.has(s.id))];

        const globalSummary = Array.isArray(globalOutcome?.report?.summary)
          ? globalOutcome.report.summary
              .map((item) => (typeof item?.text === 'string' ? item.text.trim() : ''))
              .filter(Boolean)
          : [];
        const modelLabel = globalOutcome?.model ? `（${globalOutcome.model}）` : '';
        const nextNote =
          apiSuggestions.length > 0
            ? `使用模式${modelLabel} · 生成 ${apiSuggestions.length} 条字段级建议${
                errors.length ? `（另有 ${errors.length} 块调用失败）` : ''
              }`
            : errors.length > 0
              ? `使用模式调用失败：${errors[0]}`
              : `使用模式${modelLabel} · 当前各模块字段表达良好，暂无必须修改项`;

        const snapshot: VersionAnalysisSnapshot = {
          versionId: synced.versionId,
          analyzedJdId: jd?.id ?? '',
          analyzedJdTitle: jd ? jd.title : '通用基准诊断',
          analyzedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          suggestions: merged,
          analysisNote: nextNote,
          engine: 'api',
          globalSummary,
        };
        updateResumeById(synced.resumeId, (doc) => ({
          ...doc,
          analysisByVersion: { ...doc.analysisByVersion, [synced.versionId]: snapshot },
        }));
        await api.resumes
          .updateVersion(synced.resumeId, synced.versionId, {
            lastAnalysisReport: snapshot,
            analysisMode: mode,
            targetJdText: jd?.contentMd ?? '',
            usedExemplarRag: useExemplarRag,
          })
          .catch(() => undefined);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '诊断请求失败';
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
              : undefined,
            engine: canUseApi('resume_analysis') ? 'api' : 'demo',
          },
        );
      };

      if (canUseApi('resume_analysis')) {
        void api.resumes
          .extract(md, modelConfig)
          .then((res) =>
            applyImportedVersion(
              res.modules,
              res.fallbackToExtras ? '（抽取失败，已整段兜底落入附加信息待归类）' : '（LLM 抽取）',
            ),
          )
          .catch(() => applyImportedVersion(parseMarkdownToModules(md), '（本地规则抽取）'));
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
                : undefined,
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

      if (canUseApi('resume_analysis')) {
        void api.resumes
          .extract(md, modelConfig)
          .then((res) =>
            createImportedDoc(
              res.modules,
              res.fallbackToExtras ? '（抽取失败，已整段兜底落入附加信息）' : '（LLM 抽取）',
            ),
          )
          .catch(() => createImportedDoc(parseMarkdownToModules(md), '（本地规则抽取）'));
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

  /** 导出本机演示数据：模型 Key 只导出「是否已存」标记，明文不落文件 */
  const handleExportWorkspace = () => {
    const payload = {
      schema_version: 'offerspec-local-demo/v1',
      ai_generated_notice: '本导出包包含由 OfferSpec AI 辅助生成的诊断建议、标准答案与批改内容，请核实后使用。',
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
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `offerspec-workspace-${clientId.slice(0, 8)}.json`;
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

  const handleCopilotSend = (text: string) => {
    const isStrictLocked = isStrictSessionActive;
    const userMsg: CopilotMessage = { id: `u-${Date.now()}`, role: 'user', content: text };

    if (backendLiveRef.current && (canUseApi('copilot') || isStrictLocked)) {
      const assistantId = `a-${Date.now()}`;
      setCopilotMessages((prev) => [...prev, userMsg, { id: assistantId, role: 'assistant', content: '' }]);
      void streamCopilot(
        { message: text, context: { tab: activeTab, contextLabel, activeJdId, sessionId: interviewSession?.id } },
        modelConfig,
        {
          onDelta: (delta) =>
            setCopilotMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: `${m.content}${delta}` } : m)),
            ),
          onDone: () => undefined,
          onLocked: (lockedMsg) =>
            setCopilotMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: lockedMsg, locked: true } : m)),
            ),
          onError: (err) =>
            setCopilotMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: `助手请求失败：${err.message}` } : m)),
            ),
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

    setCopilotMessages((prev) => [...prev, userMsg, reply]);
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
        onUpdatePersona={handleUpdatePersona}
        mistakeCount={mistakes.filter((m) => m.masteryStatus === 'unmastered').length}
        clientId={clientId}
        onResetClientId={handleResetClientId}
        onExportWorkspace={handleExportWorkspace}
        onOpenModelConfig={() => setModelModalOpen(true)}
        runMode={runMode}
      />

      <div className="body-grid is-copilot-floating">
        <main className="main-stage">
          {activeTab === 'resume' ? (
            <ResumeWorkspacePage
              persona={persona}
              resumes={resumes}
              activeResume={activeResume}
              onSelectResume={handleSelectResume}
              onCreateBlankResume={handleCreateBlankResume}
              onImportNewResume={() => setImportModalState({ open: true, target: '新简历' })}
              onRenameResume={handleRenameResume}
              onDeleteResume={handleDeleteResume}
              versions={versions}
              activeVersionId={activeVersionId}
              onSelectVersion={handleSelectVersion}
              onUpdateActiveModules={handleUpdateActiveModules}
              analysisSnapshot={currentAnalysis}
              suggestions={suggestions}
              analysisMode={analysisMode}
              useExemplarRag={useExemplarRag}
              onChangeUseExemplarRag={setUseExemplarRag}
              onReanalyze={handleReanalyze}
              analyzing={analyzing}
              analysisNote={analysisNote}
              onApplySuggestion={handleApplySuggestion}
              onRejectSuggestion={handleRejectSuggestion}
              targetJds={targetJds}
              activeJdId={activeJdId}
              activeJd={activeJd}
              jdContent={jdContent}
              onSelectJdPreset={handleSelectJdPreset}
              onChangeJdContent={handleChangeWorkspaceJdContent}
              onClearJd={handleClearWorkspaceJd}
              onSaveAdhocJd={handleSaveAdhocJd}
              onOpenImportVersion={() => setImportModalState({ open: true, target: '个人简历' })}
              assistantDraft={assistantDraft}
            />
          ) : null}

          {activeTab === 'knowledge' ? (
            <KnowledgeCenterPage
              exemplars={exemplars}
              onToggleExemplarDoc={(docId, nextEnabled) => {
                setExemplars((prev) =>
                  prev.map((e) => (belongsToExemplarDoc(e, docId) ? { ...e, isEnabled: nextEnabled } : e)),
                );
                if (backendLiveRef.current && !docId.startsWith('legacy:')) {
                  void api.knowledge
                    .toggleExemplar(docId, nextEnabled, newOpId('ex-toggle'))
                    .catch(() => undefined);
                }
              }}
              onDeleteExemplarDoc={(docId) => {
                setExemplars((prev) => prev.filter((e) => !belongsToExemplarDoc(e, docId)));
                if (backendLiveRef.current && !docId.startsWith('legacy:')) {
                  void api.knowledge.deleteExemplar(docId).catch(() => undefined);
                }
              }}
              skills={skills}
              defaultJobRole={persona.targetRole || 'AI Agent 开发'}
              onCreateCollection={handleCreateCollection}
              onUpdateCollection={handleUpdateCollection}
              onDeleteCollection={handleDeleteCollection}
              onImportPostToCollection={(collectionId) =>
                setImportModalState({ open: true, target: '大厂面经', collectionId })
              }
              onLaunchSkillInterview={(collectionId) => {
                setLaunchPreset({
                  sourceMode: 'skill_project',
                  skillId: collectionId,
                  nonce: Date.now(),
                });
                setActiveTab('interview');
              }}
              onLaunchOriginalPractice={(collectionId) => {
                setLaunchPreset({
                  sourceMode: 'original_questions',
                  collectionId,
                  nonce: Date.now(),
                });
                setActiveTab('interview');
              }}
              baguChunks={baguChunks}
              targetJds={targetJds}
              activeJdId={activeJdId}
              onSelectJd={setActiveJdId}
              onUpdateJdContent={handleUpdateJdContent}
              onDeleteJd={handleDeleteJd}
              assetNote={assetNote}
              onOpenImportAsset={(assetType) => setImportModalState({ open: true, target: assetType })}
              backendLive={backendInfo.live}
              canUseSkillApi={canUseApi('resume_analysis')}
              modelConfig={modelConfig}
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
              backendLive={backendInfo.live}
              useInterviewerApi={canUseApi('interviewer')}
              useEvaluatorApi={canUseApi('evaluator')}
              modelConfig={modelConfig}
              ensureResumeVersionOnServer={async (verId) => {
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
              onDeleteRecord={(sessionId) => {
                const target = interviewRecords.find((r) => r.session.id === sessionId);
                setInterviewRecords((prev) => {
                  const next = prev.filter((r) => r.session.id !== sessionId);
                  if (activeRecordId === sessionId) setActiveRecordId(next[0]?.session.id ?? '');
                  return next;
                });
                if (backendLiveRef.current && target?.session.backedByServer) {
                  void api.interviews.remove(sessionId).catch(() => undefined);
                }
              }}
              questions={interviewQuestions}
              baguChunks={baguChunks}
              session={interviewSession}
              existingMistakeQuestionTitles={mistakes.map((m) => m.mainQuestion)}
              onCommitMistakes={handleCommitMistakes}
              onAskCopilotQuestion={(title) => {
                openCopilotPinned();
                handleCopilotSend(`请针对这道复盘题再讲透底层原理：${title}`);
              }}
              onResumeEvaluation={handleResumeEvaluation}
              resumingEvaluation={resumingEval}
            />
          ) : null}

          {activeTab === 'mistakes' ? (
            <MistakeBookPage
              mistakes={mistakes}
              baguChunks={baguChunks}
              onToggleMastery={(id) => {
                const target = mistakes.find((m) => m.id === id);
                const nextStatus = target?.masteryStatus === 'mastered' ? 'unmastered' : 'mastered';
                setMistakes((prev) =>
                  prev.map((m) => (m.id === id ? { ...m, masteryStatus: nextStatus } : m)),
                );
                if (backendLiveRef.current) {
                  void api.mistakes.updateMastery(id, nextStatus, newOpId('mk-mastery')).catch(() => undefined);
                }
              }}
              onRemoveMistake={(id) => {
                setMistakes((prev) => prev.filter((m) => m.id !== id));
                if (backendLiveRef.current) {
                  void api.mistakes.remove(id, newOpId('mk-del')).catch(() => undefined);
                }
              }}
              onAskCopilot={(m) => {
                openCopilotPinned();
                handleCopilotSend(`请用工程代码示例帮我讲透错题：${m.mainQuestion}`);
              }}
            />
          ) : null}
        </main>

        {/* 右侧镜像半圆 AI 助手能量舱（与左侧简历半圆对称，不挤压主画布宽度） */}
        <div
          className={`copilot-pod-dock ${copilotOpen ? 'is-open' : ''} ${
            isStrictSessionActive ? 'is-strict-locked' : ''
          }`}
          onMouseEnter={handleCopilotDockEnter}
          onMouseLeave={handleCopilotDockLeave}
        >
          <button
            type="button"
            className="copilot-arc-trigger"
            aria-label="展开右侧 AI 伴学助手"
            aria-expanded={copilotOpen}
            onClick={() => (copilotOpen ? closeCopilotPod() : openCopilotPinned())}
          >
            {isStrictSessionActive ? (
              <Lock size={13} className="copilot-lock-icon" aria-hidden="true" />
            ) : (
              <span className="copilot-star-core" aria-hidden="true" />
            )}
            <span className="copilot-trigger-label">AI</span>
          </button>

          <div className="copilot-pod-shell" aria-hidden={!copilotOpen}>
            <PersistentCopilot
              activeTab={activeTab}
              interviewRunning={isStrictSessionActive}
              interviewMode={interviewMode}
              contextLabel={contextLabel}
              messages={copilotMessages}
              onSendMessage={handleCopilotSend}
              draftTargetLabel={draftTarget?.label ?? null}
              onQuickApplyDraft={(quote) => {
                if (!draftTarget) return;
                setAssistantDraft({ suggestionId: draftTarget.suggestionId, fieldKey: draftTarget.fieldKey, text: quote });
                setActiveTab('resume');
              }}
              pinned={copilotPinned}
              onTogglePin={() => setCopilotPinned((v) => !v)}
              onComposerFocusChange={setCopilotComposerFocused}
              onClose={closeCopilotPod}
            />
          </div>
        </div>
      </div>

      <ModelConfigModal
        open={modelModalOpen}
        library={modelLibrary}
        onSave={handleSaveModelLibrary}
        onClearStoredKeys={handleClearStoredKeys}
        onClose={() => setModelModalOpen(false)}
      />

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
        modelConfig={modelConfig}
        onOpenModelConfig={() => setModelModalOpen(true)}
        onConfirm={handleConfirmImport}
        onClose={() => setImportModalState((s) => ({ ...s, open: false }))}
      />
    </div>
  );
}

export default App;
