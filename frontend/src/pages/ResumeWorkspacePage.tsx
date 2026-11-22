import { PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookmarkPlus,
  Check,
  ChevronRight,
  Code2,
  Download,
  Eye,
  FilePlus2,
  FileText,
  FileUp,
  GitCompare,
  GripVertical,
  Layers,
  PanelLeftClose,
  Pencil,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { DiffViewerCard } from '../components/DiffViewerCard';
import { DualModeMdEditor } from '../components/DualModeMdEditor';
import { ResumeSectionForm } from '../components/ResumeSectionForm';
import { ResumeTemplatePreview } from '../components/ResumeTemplatePreview';
import { countPlaceholders, matchJdKeywords } from '../domain/jdMatch';
import { localStructureSignals } from '../domain/localAnalysis';
import { CORE_MODULE_ORDER, countEntries, findEntryFields, getModuleDef, isModuleEnabled } from '../domain/resumeModules';
import {
  AnalysisMode,
  DiffSuggestion,
  ResumeDocument,
  ResumeModules,
  ResumeVersion,
  TargetJd,
  UserPersona,
  VersionAnalysisSnapshot,
} from '../types';

export interface AssistantDraft {
  suggestionId: string;
  fieldKey: string;
  text: string;
}

type CanvasPaneId = 'structured' | 'preview' | 'analysis';

const PANE_LABEL: Record<CanvasPaneId, string> = {
  structured: '结构化编辑',
  preview: '简历预览',
  analysis: '分析诊断',
};

const DEFAULT_WEIGHTS: Record<CanvasPaneId, number> = {
  structured: 34,
  preview: 34,
  analysis: 32,
};

const MIN_PANE_WEIGHT = 16;

interface ResumeWorkspacePageProps {
  persona: UserPersona;
  resumes: ResumeDocument[];
  activeResume: ResumeDocument;
  onSelectResume: (resumeId: string) => void;
  onCreateBlankResume: () => void;
  onImportNewResume: () => void;
  onRenameResume: (resumeId: string, nextTitle: string) => void;
  onDeleteResume: (resumeId: string) => void;
  versions: ResumeVersion[];
  activeVersionId: string;
  onSelectVersion: (id: string) => void;
  onUpdateActiveModules: (next: ResumeModules) => void;
  analysisSnapshot: VersionAnalysisSnapshot | null;
  suggestions: DiffSuggestion[];
  analysisMode: AnalysisMode;
  useExemplarRag: boolean;
  onChangeUseExemplarRag: (value: boolean) => void;
  onReanalyze: () => void;
  analyzing: boolean;
  analysisNote?: string;
  onApplySuggestion: (
    suggestionId: string,
    mode: 'accepted' | 'edited',
    values?: Record<string, string>,
  ) => void;
  onRejectSuggestion: (suggestionId: string) => void;
  targetJds: TargetJd[];
  activeJdId: string;
  activeJd: TargetJd | null;
  jdContent: string;
  onSelectJdPreset: (id: string) => void;
  onChangeJdContent: (contentMd: string) => void;
  onClearJd: () => void;
  onSaveAdhocJd: () => void;
  onOpenImportVersion: () => void;
  assistantDraft?: AssistantDraft | null;
}

function extractNodeShortLabel(title: string): string {
  const cleaned = title
    .replace(/个人简历|求职简历|简历/g, '')
    .trim();
  const src = cleaned || title.trim();
  const asciiMatch = src.match(/^[A-Za-z0-9+#._-]+/);
  if (asciiMatch && asciiMatch[0].length >= 2) {
    return asciiMatch[0].slice(0, 6);
  }
  return src.slice(0, 3);
}

function extractMiniPreviewData(resume: ResumeDocument) {
  const latest = resume.versions[resume.versions.length - 1];
  const modules = latest?.modules;
  const basic = modules?.modules.find((m) => m.moduleKey === 'basic_info')?.entries ?? [];
  const name =
    basic.find((e) => e.fields.label === '姓名')?.fields.value?.trim() || resume.title;
  const intent =
    basic.find((e) => e.fields.label === '求职意向')?.fields.value?.trim() || '未填写求职意向';
  const eduEntry = modules?.modules.find((m) => m.moduleKey === 'education')?.entries[0];
  const eduText = eduEntry
    ? [eduEntry.fields.school, eduEntry.fields.major].filter(Boolean).join(' · ')
    : '';
  const sections = (modules?.modules ?? [])
    .filter((m) => m.enabled && m.moduleKey !== 'basic_info' && m.entries.length > 0)
    .slice(0, 4)
    .map((m) => ({
      key: m.moduleKey,
      label: getModuleDef(m.moduleKey).label,
      count: m.entries.length,
      headline:
        m.entries[0]?.fields.name ||
        m.entries[0]?.fields.company ||
        m.entries[0]?.fields.school ||
        m.entries[0]?.fields.group ||
        m.entries[0]?.title ||
        '',
    }));
  const shortLabel = extractNodeShortLabel(resume.title);
  return { latest, name, intent, eduText, sections, shortLabel };
}

export function ResumeWorkspacePage({
  persona,
  resumes,
  activeResume,
  onSelectResume,
  onCreateBlankResume,
  onImportNewResume,
  onRenameResume,
  onDeleteResume,
  versions,
  activeVersionId,
  onSelectVersion,
  onUpdateActiveModules,
  analysisSnapshot,
  suggestions,
  analysisMode,
  useExemplarRag,
  onChangeUseExemplarRag,
  onReanalyze,
  analyzing,
  analysisNote,
  onApplySuggestion,
  onRejectSuggestion,
  targetJds,
  activeJdId,
  activeJd,
  jdContent,
  onSelectJdPreset,
  onChangeJdContent,
  onClearJd,
  onSaveAdhocJd,
  onOpenImportVersion,
  assistantDraft,
}: ResumeWorkspacePageProps) {
  /* ---------------- 左侧三层同心圆弧星球轮盘 + 悬停长方形预览卡状态 ---------------- */
  const [dockHover, setDockHover] = useState(false);
  const [dockPinned, setDockPinned] = useState(false);
  const [editingResumeId, setEditingResumeId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [isPlusMode, setIsPlusMode] = useState(false);
  const [newlyBornResumeId, setNewlyBornResumeId] = useState<string | null>(null);
  const prevResumeIdsRef = useRef<Set<string>>(new Set(resumes.map((r) => r.id)));
  const totalOrbitNodes = resumes.length; // 第三圈纯粹排布所有已有简历
  const [wheelFocusIdx, setWheelFocusIdx] = useState<number>(() =>
    totalOrbitNodes <= 5 ? (totalOrbitNodes - 1) / 2 : 0,
  );
  const orbitStageRef = useRef<HTMLDivElement>(null);
  const dockLeaveTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const plusCloseTimerRef = useRef<number | null>(null);
  const snapTimerRef = useRef<number | null>(null);
  const dockOpen = dockHover || dockPinned || editingResumeId !== null;

  const ORBIT_STAGE_H = 420;
  const ORBIT_CENTER_Y = ORBIT_STAGE_H / 2;
  const ORBIT_R = 148;
  const ORBIT_STEP_DEG = 26;

  // 监听新简历加入，触发从第二圈跃迁弹射至第三圈星轨的诞生动效
  useEffect(() => {
    const prevIds = prevResumeIdsRef.current;
    const added = resumes.find((r) => !prevIds.has(r.id));
    prevResumeIdsRef.current = new Set(resumes.map((r) => r.id));
    if (added) {
      setNewlyBornResumeId(added.id);
      const timer = window.setTimeout(() => setNewlyBornResumeId(null), 620);
      return () => window.clearTimeout(timer);
    }
  }, [resumes]);

  const clearDockLeaveTimer = () => {
    if (dockLeaveTimerRef.current !== null) {
      window.clearTimeout(dockLeaveTimerRef.current);
      dockLeaveTimerRef.current = null;
    }
  };

  const handleDockMouseEnter = () => {
    clearDockLeaveTimer();
    setDockHover(true);
  };

  const handleDockMouseLeave = () => {
    clearDockLeaveTimer();
    dockLeaveTimerRef.current = window.setTimeout(() => {
      setDockHover(false);
      setIsPlusMode(false);
      if (editingResumeId === null) setHoveredNodeId(null);
    }, 150);
  };

  const clearHoverTimer = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  const clearPlusTimer = () => {
    if (plusCloseTimerRef.current !== null) {
      window.clearTimeout(plusCloseTimerRef.current);
      plusCloseTimerRef.current = null;
    }
  };

  const handleEnterPlusMode = () => {
    clearPlusTimer();
    clearHoverTimer();
    setIsPlusMode(true);
    if (editingResumeId === null) setHoveredNodeId(null);
  };

  const handleLeavePlusMode = () => {
    clearPlusTimer();
    plusCloseTimerRef.current = window.setTimeout(() => {
      setIsPlusMode(false);
    }, 150);
  };

  const handleNodeMouseEnter = (nodeId: string) => {
    clearHoverTimer();
    clearPlusTimer();
    setIsPlusMode(false);
    setHoveredNodeId(nodeId);
  };

  const handleNodeMouseLeave = () => {
    clearHoverTimer();
    if (editingResumeId !== null) return;
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoveredNodeId(null);
    }, 130);
  };

  // 打开抽屉或切换简历时，自动将轨道旋转至对称中心或当前激活节点附近
  useEffect(() => {
    if (!dockOpen) {
      setIsPlusMode(false);
      if (editingResumeId === null) setHoveredNodeId(null);
      return;
    }
    const activeIdx = Math.max(0, resumes.findIndex((r) => r.id === activeResume.id));
    if (totalOrbitNodes <= 5) {
      setWheelFocusIdx((totalOrbitNodes - 1) / 2);
    } else {
      setWheelFocusIdx(activeIdx);
    }
  }, [dockOpen, activeResume.id, totalOrbitNodes, editingResumeId]);

  // 必须使用原生非被动（passive: false）wheel 监听，才能真正 preventDefault 拦截底层画布滚动串台
  useEffect(() => {
    const stageEl = orbitStageRef.current;
    if (!stageEl) return;

    const onNativeWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const minFocus = -0.25;
      const maxFocus = Math.max(0, totalOrbitNodes - 0.75);
      setWheelFocusIdx((prev) => {
        const next = Math.max(minFocus, Math.min(maxFocus, prev + e.deltaY * 0.0045));
        return Number(next.toFixed(3));
      });
      if (snapTimerRef.current !== null) {
        window.clearTimeout(snapTimerRef.current);
      }
      snapTimerRef.current = window.setTimeout(() => {
        setWheelFocusIdx((prev) => {
          if (totalOrbitNodes <= 5 && Math.abs(prev - (totalOrbitNodes - 1) / 2) < 0.45) {
            return (totalOrbitNodes - 1) / 2;
          }
          return Math.max(0, Math.min(Math.max(0, totalOrbitNodes - 1), Math.round(prev * 2) / 2));
        });
      }, 180);
    };

    stageEl.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      stageEl.removeEventListener('wheel', onNativeWheel);
    };
  }, [totalOrbitNodes]);

  const computeOrbitNodeGeometry = (index: number) => {
    const deg = (index - wheelFocusIdx) * ORBIT_STEP_DEG;
    const rad = (deg * Math.PI) / 180;
    const absDeg = Math.abs(deg);
    const x = Math.round(ORBIT_R * Math.cos(rad));
    const y = Math.round(ORBIT_CENTER_Y + ORBIT_R * Math.sin(rad));
    const scale = Number(Math.max(0.76, 1.06 - (absDeg / 78) * 0.24).toFixed(3));
    const opacity = absDeg > 84 ? 0 : Number(Math.max(0.45, 1 - (absDeg / 85) * 0.45).toFixed(3));
    const hidden = absDeg > 84;
    return { deg, x, y, scale, opacity, hidden };
  };

  const orbitRotationDeg = Number((-wheelFocusIdx * ORBIT_STEP_DEG).toFixed(1));

  /* ---------------- 磁吸平铺画布状态 ---------------- */
  const [paneOrder, setPaneOrder] = useState<CanvasPaneId[]>(['structured', 'preview', 'analysis']);
  const [paneWeights, setPaneWeights] = useState<Record<CanvasPaneId, number>>(DEFAULT_WEIGHTS);
  const [collapsedPanes, setCollapsedPanes] = useState<Record<CanvasPaneId, boolean>>({
    structured: false,
    preview: false,
    analysis: false,
  });
  const [draggedPaneId, setDraggedPaneId] = useState<CanvasPaneId | null>(null);
  const [dropTargetPaneId, setDropTargetPaneId] = useState<CanvasPaneId | null>(null);
  const [isResizing, setIsResizing] = useState(false);
  const [focusedPaneId, setFocusedPaneId] = useState<CanvasPaneId>('structured');
  const [activeResizePair, setActiveResizePair] = useState<{
    leftId: CanvasPaneId;
    rightId: CanvasPaneId;
  } | null>(null);

  const canvasRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<{
    leftId: CanvasPaneId;
    rightId: CanvasPaneId;
    startX: number;
    startLeftWeight: number;
    startRightWeight: number;
    expandedTotalWeight: number;
    expandedPixelWidth: number;
  } | null>(null);

  /* ---------------- 模块内部状态与三栏靶向联动状态 ---------------- */
  const [previewMode, setPreviewMode] = useState<'rich' | 'md'>('rich');
  const [compareMode, setCompareMode] = useState(false);
  const [baselineId, setBaselineId] = useState(versions[0]?.id ?? '');
  const [jdExpanded, setJdExpanded] = useState(true);
  const [linkedItemId, setLinkedItemId] = useState<string | null>(null);
  const [flashedItemId, setFlashedItemId] = useState<string | null>(null);
  const [scanPulse, setScanPulse] = useState(false);
  const flashTimerRef = useRef<number | null>(null);
  const scanTimerRef = useRef<number | null>(null);

  const isScanning = analyzing || scanPulse;

  const handleReanalyzeWithScan = () => {
    setScanPulse(true);
    if (scanTimerRef.current !== null) window.clearTimeout(scanTimerRef.current);
    scanTimerRef.current = window.setTimeout(() => setScanPulse(false), 1250);
    onReanalyze();
  };

  const handleApplySuggestionWithFlash = (
    suggestionId: string,
    mode: 'accepted' | 'edited',
    values?: Record<string, string>,
  ) => {
    const target = suggestions.find((s) => s.id === suggestionId);
    onApplySuggestion(suggestionId, mode, values);
    if (target?.itemId) {
      setFlashedItemId(target.itemId);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setFlashedItemId(null), 900);
    }
  };

  useEffect(() => {
    setBaselineId(versions[0]?.id ?? '');
    if (versions.length < 2) setCompareMode(false);
  }, [activeResume.id, versions]);

  const activeVersion = versions.find((v) => v.id === activeVersionId) ?? versions[versions.length - 1];
  const modules = activeVersion?.modules;
  const baseline = versions.find((v) => v.id === baselineId) ?? versions[0];
  const hasJd = analysisMode === 'jd_targeted' && activeJd !== null;

  const pending = suggestions.filter((s) => s.status === 'pending');
  const riskCount = pending.filter((s) => s.riskWarnings.length > 0).length;

  const signals = useMemo(() => (modules ? localStructureSignals(modules) : []), [modules]);
  const placeholderTotal = useMemo(() => countPlaceholders(activeVersion?.contentMd ?? ''), [activeVersion]);
  const jdMatch = useMemo(
    () => matchJdKeywords(activeVersion?.contentMd ?? '', activeJd?.contentMd ?? ''),
    [activeVersion, activeJd],
  );

  const structureScore = useMemo(() => {
    const enabledCore = CORE_MODULE_ORDER.filter((k) => isModuleEnabled(modules, k)).length;
    return Math.max(40, Math.round((enabledCore / CORE_MODULE_ORDER.length) * 100) - signals.length * 4);
  }, [modules, signals]);

  const macroSummary = useMemo(() => {
    const bits: string[] = [];
    const stageText = persona.configured ? persona.stage : '校招/实习基准';
    bits.push(
      `${stageText} · ${CORE_MODULE_ORDER.filter((k) => isModuleEnabled(modules, k)).length}/${
        CORE_MODULE_ORDER.length
      } 模块 · ${countEntries(modules)} 条目`,
    );
    if (placeholderTotal) bits.push(`${placeholderTotal} 处待补充真实数值`);
    if (signals.length) bits.push(`缺口：${signals.slice(0, 3).join('；')}`);
    return bits.join(' · ');
  }, [modules, persona, placeholderTotal, signals]);

  const flaggedItemIds = new Set(pending.map((s) => s.itemId));
  const expandedCount = paneOrder.filter((id) => !collapsedPanes[id]).length;

  /* ---------------- 画布交互回调 ---------------- */
  const toggleCollapsePane = (paneId: CanvasPaneId) => {
    setCollapsedPanes((prev) => {
      const nextCollapsed = !prev[paneId];
      if (nextCollapsed) {
        const remaining = paneOrder.filter((id) => id !== paneId && !prev[id]).length;
        if (remaining < 1) return prev;
      }
      return { ...prev, [paneId]: nextCollapsed };
    });
  };

  const swapPanes = (a: CanvasPaneId, b: CanvasPaneId) => {
    if (a === b) return;
    setPaneOrder((prev) => {
      const idxA = prev.indexOf(a);
      const idxB = prev.indexOf(b);
      if (idxA < 0 || idxB < 0) return prev;
      const next = [...prev];
      next[idxA] = b;
      next[idxB] = a;
      return next;
    });
  };

  const movePaneByOffset = (paneId: CanvasPaneId, delta: -1 | 1) => {
    setPaneOrder((prev) => {
      const idx = prev.indexOf(paneId);
      const targetIdx = idx + delta;
      if (idx < 0 || targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[targetIdx]] = [next[targetIdx], next[idx]];
      return next;
    });
  };

  const handleSplitterPointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    leftId: CanvasPaneId,
    rightId: CanvasPaneId,
  ) => {
    e.preventDefault();
    const canvasEl = canvasRef.current;
    if (!canvasEl) return;

    const expandedIds = paneOrder.filter((id) => !collapsedPanes[id]);
    const expandedTotalWeight = expandedIds.reduce((sum, id) => sum + paneWeights[id], 0);
    const collapsedCount = paneOrder.length - expandedIds.length;
    const splitterCount = Math.max(0, expandedIds.length - 1);
    const expandedPixelWidth = Math.max(
      240,
      canvasEl.getBoundingClientRect().width - collapsedCount * 38 - splitterCount * 8,
    );

    resizeRef.current = {
      leftId,
      rightId,
      startX: e.clientX,
      startLeftWeight: paneWeights[leftId],
      startRightWeight: paneWeights[rightId],
      expandedTotalWeight,
      expandedPixelWidth,
    };
    setIsResizing(true);
    setActiveResizePair({ leftId, rightId });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleSplitterPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const deltaWeight = (dx / drag.expandedPixelWidth) * drag.expandedTotalWeight;
    const combined = drag.startLeftWeight + drag.startRightWeight;
    const clampedLeft = Math.max(MIN_PANE_WEIGHT, Math.min(combined - MIN_PANE_WEIGHT, drag.startLeftWeight + deltaWeight));
    const clampedRight = combined - clampedLeft;

    setPaneWeights((prev) => ({
      ...prev,
      [drag.leftId]: clampedLeft,
      [drag.rightId]: clampedRight,
    }));
  };

  const handleSplitterPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    setIsResizing(false);
    setActiveResizePair(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleSplitterDoubleClick = (leftId: CanvasPaneId, rightId: CanvasPaneId) => {
    setPaneWeights((prev) => {
      const avg = (prev[leftId] + prev[rightId]) / 2;
      return { ...prev, [leftId]: avg, [rightId]: avg };
    });
  };

  const startRename = (resume: ResumeDocument) => {
    setEditingResumeId(resume.id);
    setRenameDraft(resume.title);
  };

  const commitRename = () => {
    if (editingResumeId) {
      onRenameResume(editingResumeId, renameDraft);
    }
    setEditingResumeId(null);
  };

  /* ---------------- 三个模块主内容渲染 ---------------- */
  const renderPaneHeaderActions = (paneId: CanvasPaneId) => {
    if (paneId === 'structured') {
      return (
        <span className="meta-mono">
          {activeResume.title} · v{activeVersion?.versionNo}
        </span>
      );
    }

    if (paneId === 'preview') {
      return (
        <div className="toolbar-group">
          <select
            className="select select-compact"
            style={{ width: 112 }}
            aria-label="切换简历版本"
            value={activeVersion?.id}
            onChange={(e) => onSelectVersion(e.target.value)}
          >
            {versions.map((ver, idx) => (
              <option key={ver.id} value={ver.id}>
                v{ver.versionNo} {idx === versions.length - 1 ? '当前' : '历史'}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={`btn btn-compact ${compareMode ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => setCompareMode((v) => !v)}
            disabled={versions.length < 2}
          >
            <GitCompare size={13} aria-hidden="true" />
            <span>对比</span>
          </button>

          {!compareMode ? (
            <button
              type="button"
              className="btn btn-compact btn-ghost"
              onClick={() => setPreviewMode((m) => (m === 'rich' ? 'md' : 'rich'))}
              title={previewMode === 'rich' ? '切换为 Markdown 源码' : '切换为富文本模板'}
            >
              {previewMode === 'rich' ? (
                <>
                  <Code2 size={13} aria-hidden="true" />
                  <span>MD</span>
                </>
              ) : (
                <>
                  <Eye size={13} aria-hidden="true" />
                  <span>富文本</span>
                </>
              )}
            </button>
          ) : (
            <select
              className="select select-compact"
              style={{ width: 116 }}
              aria-label="选择对比基准版本"
              value={baseline?.id}
              onChange={(e) => setBaselineId(e.target.value)}
            >
              {versions.map((ver) => (
                <option key={ver.id} value={ver.id}>
                  基准 v{ver.versionNo}
                </option>
              ))}
            </select>
          )}

          <button type="button" className="btn btn-compact btn-ghost" onClick={onOpenImportVersion} title="导入为当前简历的新版本">
            <FileUp size={13} aria-hidden="true" />
            <span>新版本</span>
          </button>

          <button
            type="button"
            className="btn btn-compact btn-ghost"
            title="导出 Markdown（含 AI 辅助生成标识）"
            onClick={() => {
              if (!activeVersion) return;
              const notice =
                '\n\n---\n> AI 生成合成内容标识：本简历部分措辞由 OfferSpec AI 辅助优化，请核对事实与真实数据后使用。\n';
              const blob = new Blob([`${activeVersion.contentMd.trim()}${notice}`], {
                type: 'text/markdown;charset=utf-8',
              });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `${activeResume.title || 'resume'}-v${activeVersion.versionNo}.md`;
              a.click();
              URL.revokeObjectURL(url);
            }}
          >
            <Download size={13} aria-hidden="true" />
            <span>导出</span>
          </button>
        </div>
      );
    }

    return (
      <div className="toolbar-group">
        <button
          type="button"
          className="toggle-btn toggle-btn-compact"
          onClick={() => onChangeUseExemplarRag(!useExemplarRag)}
          aria-pressed={useExemplarRag}
        >
          <span className={`switch-track ${useExemplarRag ? 'is-on' : ''}`}>
            <span className="switch-thumb" />
          </span>
          <span>模范库</span>
        </button>

        <button
          type="button"
          className="btn btn-compact btn-primary"
          onClick={handleReanalyzeWithScan}
          disabled={analyzing}
        >
          <RefreshCwIcon spinning={isScanning} />
          <span>{analyzing ? '分析中…' : '重新分析'}</span>
        </button>
      </div>
    );
  };

  const renderPaneBody = (paneId: CanvasPaneId) => {
    if (paneId === 'structured') {
      return (
        <div key={`struct-${activeResume.id}-${activeVersion?.id}`} className="pane-scroll module-swap-animate">
          <ResumeSectionForm
            modules={modules}
            onChange={onUpdateActiveModules}
            touchedItemIds={[...flaggedItemIds]}
            highlightedItemId={linkedItemId}
            flashedItemId={flashedItemId}
          />
        </div>
      );
    }

    if (paneId === 'preview') {
      return (
        <div key={`prev-${activeResume.id}-${activeVersion?.id}-${previewMode}-${compareMode}`} className="pane-scroll module-swap-animate">
          {compareMode ? (
            <div className="diff-list">
              <div className="list-head">
                <span className="list-head-title">
                  模板对比（v{baseline?.versionNo} → v{activeVersion?.versionNo}）
                </span>
                <span className="meta-mono">{activeVersion?.changeSummary}</span>
              </div>
              <ResumeTemplatePreview
                modules={modules}
                baselineModules={baseline?.modules ?? null}
                highlightedItemId={linkedItemId}
                flashedItemId={flashedItemId}
              />
            </div>
          ) : previewMode === 'rich' ? (
            <ResumeTemplatePreview
              modules={modules}
              highlightedItemId={linkedItemId}
              flashedItemId={flashedItemId}
            />
          ) : (
            <DualModeMdEditor
              value={activeVersion?.contentMd ?? ''}
              onChange={() => undefined}
              viewMode="source"
              readOnly
            />
          )}
        </div>
      );
    }

    /* 分析诊断模块：单一目标 JD 内容驱动（有内容 = JD 靶向，无内容 = 通用基准） */
    const snapshotTargetTitle = analysisSnapshot?.analyzedJdTitle ?? (activeJd ? activeJd.title : '通用基准诊断');
    const modeDiffersFromSnapshot =
      analysisSnapshot !== null && analysisSnapshot.analyzedJdId !== (activeJd?.id ?? '');

    return (
      <div key={`analysis-${activeResume.id}-${activeVersion?.id}`} className="pane-scroll module-swap-animate">
        {/* 单一目标 JD 胶囊舱：粘贴/选入即 JD 模式，清空/留空即通用基准 */}
        <div className={`jd-capsule ${hasJd ? 'has-jd' : ''}`}>
          <div className="jd-capsule-head">
            <button
              type="button"
              className="jd-capsule-title-btn"
              onClick={() => setJdExpanded((v) => !v)}
              aria-expanded={jdExpanded}
            >
              <span className="jd-status-dot" aria-hidden="true" />
              <span className="jd-capsule-label">目标 JD</span>
              <span className="jd-capsule-summary" title={hasJd ? activeJd.title : '通用基准'}>
                {hasJd ? activeJd.title : '通用基准'}
              </span>
            </button>

            <div className="jd-capsule-actions">
              <select
                id="target-jd-select"
                className="select select-compact jd-preset-select"
                aria-label="选择目标 JD 预设"
                value={activeJdId}
                onChange={(e) => onSelectJdPreset(e.target.value)}
              >
                <option value="">通用基准</option>
                {targetJds.map((jd) => (
                  <option key={jd.id} value={jd.id}>
                    {jd.jobRole} · {jd.title}
                  </option>
                ))}
              </select>

              {!activeJdId && hasJd ? (
                <button
                  type="button"
                  className="btn btn-compact btn-ghost"
                  onClick={onSaveAdhocJd}
                  title="保存当前 JD 为预设"
                >
                  <BookmarkPlus size={13} aria-hidden="true" />
                  <span>存预设</span>
                </button>
              ) : null}

              {hasJd ? (
                <button
                  type="button"
                  className="btn btn-compact btn-ghost jd-clear-btn"
                  onClick={onClearJd}
                  title="清空 JD"
                  aria-label="清空 JD"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              ) : null}

              <button
                type="button"
                className="btn btn-compact btn-ghost btn-icon-only"
                onClick={() => setJdExpanded((v) => !v)}
                aria-expanded={jdExpanded}
                aria-label={jdExpanded ? '收起 JD 内容' : '展开 JD 内容'}
                title={jdExpanded ? '收起' : '展开'}
              >
                <ChevronRight
                  size={13}
                  aria-hidden="true"
                  className={`basis-caret ${jdExpanded ? 'is-open' : ''}`}
                />
              </button>
            </div>
          </div>

          {jdExpanded ? (
            <div className="jd-capsule-body">
              <textarea
                id="target-jd-input"
                className="textarea jd-capsule-textarea"
                rows={3}
                aria-label="目标岗位 JD 内容"
                placeholder="粘贴目标岗位 JD 原文…"
                value={jdContent}
                onChange={(e) => onChangeJdContent(e.target.value)}
              />
            </div>
          ) : null}
        </div>

        {/* 阶段一：同心圆环仪表盘（结构基准 + JD 匹配/待机环） */}
        <div className="macro-plate">
          <div className="macro-gauge-deck">
            <div className="macro-gauge-pair">
              <RadialScoreGauge
                value={structureScore}
                label="结构基准"
                sublabel={`v${activeVersion?.versionNo ?? 1}`}
                tone="accent"
              />
              <RadialScoreGauge
                value={hasJd ? jdMatch.score : 0}
                suffix={hasJd ? '%' : ''}
                displayText={hasJd ? undefined : '--'}
                standby={!hasJd}
                label="JD 匹配"
                sublabel={
                  hasJd ? `命中 ${jdMatch.matched.length} · 缺口 ${jdMatch.missing.length}` : '通用基准'
                }
                tone={!hasJd ? 'standby' : jdMatch.score >= 70 ? 'success' : 'warn'}
              />
            </div>
            <div className="macro-gauge-stats">
              <div className="macro-stat-pill">
                <span className="macro-stat-label">拷打风险</span>
                <span className="macro-stat-num is-warn">{riskCount}</span>
              </div>
              <div className="macro-stat-pill">
                <span className="macro-stat-label">待决策</span>
                <span className="macro-stat-num">{pending.length}</span>
              </div>
            </div>
          </div>

          {macroSummary ? <p className="macro-text">{macroSummary}</p> : null}

          {hasJd ? (
            <div className="tag-row">
              {jdMatch.matched.slice(0, 8).map((k) => (
                <span key={k} className="chip chip-success">
                  命中 {k}
                </span>
              ))}
              {jdMatch.missing.slice(0, 6).map((k) => (
                <span key={k} className="chip chip-warn">
                  缺口 {k}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        {/* 阶段二：分块精细修改建议 */}
        <div className="list-head">
          <span className="list-head-title">分块修改建议</span>
          {modeDiffersFromSnapshot ? (
            <span className="meta-mono">基于「{snapshotTargetTitle}」</span>
          ) : analysisSnapshot?.analyzedAt ? (
            <span className="meta-mono">{analysisSnapshot.analyzedAt}</span>
          ) : null}
        </div>

        {analysisNote ? <p className="pane-note">{analysisNote}</p> : null}

        {suggestions.length === 0 ? (
          <div className="empty-state">
            <p>
              {activeResume.title}（v{activeVersion?.versionNo}）暂无可展示的修改建议。
            </p>
            <button type="button" className="btn btn-primary" onClick={handleReanalyzeWithScan} disabled={analyzing}>
              <span>{analyzing ? '分析中…' : '开始诊断'}</span>
            </button>
          </div>
        ) : (
          <div className="diff-list">
            {suggestions.map((item) => (
              <DiffViewerCard
                key={`${item.id}@${activeResume.id}@${activeVersion?.id}`}
                suggestion={item}
                useExemplarRag={useExemplarRag}
                currentValues={modules ? findEntryFields(modules, item.itemId) : undefined}
                onHoverTarget={setLinkedItemId}
                onAccept={(id) => handleApplySuggestionWithFlash(id, 'accepted')}
                onEdit={(id, values) => handleApplySuggestionWithFlash(id, 'edited', values)}
                onReject={onRejectSuggestion}
                assistantDraft={assistantDraft?.suggestionId === item.id ? assistantDraft.text : undefined}
                draftFieldKey={assistantDraft?.suggestionId === item.id ? assistantDraft.fieldKey : undefined}
              />
            ))}
          </div>
        )}
      </div>
    );
  };

  const effectiveHoveredId = editingResumeId ?? hoveredNodeId;
  const hoveredResumeIdx =
    effectiveHoveredId && !isPlusMode
      ? resumes.findIndex((r) => r.id === effectiveHoveredId)
      : -1;
  const hoveredResume = hoveredResumeIdx >= 0 ? resumes[hoveredResumeIdx] : null;
  const hoveredPreview = hoveredResume ? extractMiniPreviewData(hoveredResume) : null;
  const hoveredGeo =
    hoveredResumeIdx >= 0 ? computeOrbitNodeGeometry(hoveredResumeIdx) : null;

  const POP_LEFT = 242;
  const popTop = hoveredGeo
    ? Math.max(18, Math.min(ORBIT_STAGE_H - 196, hoveredGeo.y - 94))
    : 112;
  const anchorX = hoveredGeo ? hoveredGeo.x + 28 : 148;
  const anchorY = hoveredGeo ? hoveredGeo.y : ORBIT_CENTER_Y;
  const beamDx = POP_LEFT - anchorX;
  const beamDy = popTop + 88 - anchorY;
  const beamLen = Math.max(10, Math.round(Math.hypot(beamDx, beamDy)));
  const beamAngle = Number(((Math.atan2(beamDy, beamDx) * 180) / Math.PI).toFixed(2));

  // 第二圈（R = 88px）两颗卫星圆坐标（-28° 与 +28°）
  const SAT_R = 88;
  const satRad = (28 * Math.PI) / 180;
  const satX = Math.round(SAT_R * Math.cos(satRad));
  const satCreateY = Math.round(ORBIT_CENTER_Y - SAT_R * Math.sin(satRad));
  const satImportY = Math.round(ORBIT_CENTER_Y + SAT_R * Math.sin(satRad));

  return (
    <div className="workspace-canvas-host view-animate">
      {/* 左侧三层同心圆轨抽屉：第一圈半圆 +、第二圈悬停弹出的新建/导入圆、第三圈简历圆 */}
      <aside
        className={`resume-arc-dock ${dockOpen ? 'is-open' : ''}`}
        aria-label="多简历切换抽屉"
        onMouseEnter={handleDockMouseEnter}
        onMouseLeave={handleDockMouseLeave}
      >
        <button
          type="button"
          className="arc-dock-trigger"
          aria-label="展开多简历抽屉"
          aria-expanded={dockOpen}
          onClick={() => setDockPinned((v) => !v)}
        >
          <Layers size={15} aria-hidden="true" />
          <span className="arc-trigger-count">{resumes.length}</span>
        </button>

        <div
          ref={orbitStageRef}
          className={`arc-orbit-stage ${isPlusMode ? 'is-plus-mode' : ''}`}
          style={{ '--orbit-rot': `${orbitRotationDeg}deg` } as React.CSSProperties}
          aria-hidden={!dockOpen}
        >
          {/* 半圆玻璃底座与双层同心星轨 */}
          <div className="arc-semi-shell" aria-hidden="true" />
          <div className="arc-orbit-ring-outer" aria-hidden="true" />
          <div className="arc-orbit-ring-second" aria-hidden="true" />

          {/* 顶部胶囊计数器 */}
          <div className="arc-dock-head">
            <span className="list-head-title">简历库</span>
            <span className="meta-mono">{resumes.length} 份</span>
          </div>

          {/* 第一圈：紧贴屏幕左边缘的纯粹半圆 +（无文字，不弹卡片） */}
          <button
            type="button"
            className="arc-core-plus-semi"
            aria-label="展开新建或导入简历选项"
            onMouseEnter={handleEnterPlusMode}
            onMouseLeave={handleLeavePlusMode}
            onFocus={handleEnterPlusMode}
            onClick={handleEnterPlusMode}
          >
            <span className="arc-plus-glyph" aria-hidden="true" />
          </button>

          {/* 第二圈（R = 88px）：仅在悬停 + 时弹出的「新建」「导入」两个卫星圆 */}
          <button
            type="button"
            className="arc-satellite-node is-create"
            style={
              {
                left: `${satX}px`,
                top: `${satCreateY}px`,
                '--from-dx': `${22 - satX}px`,
                '--from-dy': `${ORBIT_CENTER_Y - satCreateY}px`,
              } as React.CSSProperties
            }
            aria-label="新建空白简历"
            onMouseEnter={handleEnterPlusMode}
            onMouseLeave={handleLeavePlusMode}
            onClick={() => {
              setIsPlusMode(false);
              onCreateBlankResume();
            }}
          >
            <FilePlus2 size={13} aria-hidden="true" />
            <span className="arc-satellite-label">新建</span>
          </button>

          <button
            type="button"
            className="arc-satellite-node is-import"
            style={
              {
                left: `${satX}px`,
                top: `${satImportY}px`,
                '--from-dx': `${22 - satX}px`,
                '--from-dy': `${ORBIT_CENTER_Y - satImportY}px`,
              } as React.CSSProperties
            }
            aria-label="导入文件为新简历"
            onMouseEnter={handleEnterPlusMode}
            onMouseLeave={handleLeavePlusMode}
            onClick={() => {
              setIsPlusMode(false);
              onImportNewResume();
            }}
          >
            <FileUp size={13} aria-hidden="true" />
            <span className="arc-satellite-label">导入</span>
          </button>

          {/* 第三圈（R = 148px）：极坐标同心圆弧上的简历圆形节点（仅在悬停 + 时暗淡） */}
          <div className="arc-nodes-layer">
            {resumes.map((res, idx) => {
              const preview = extractMiniPreviewData(res);
              const geo = computeOrbitNodeGeometry(idx);
              const isActive = res.id === activeResume.id;
              const isHovered = !isPlusMode && effectiveHoveredId === res.id;
              const isNewlyBorn = res.id === newlyBornResumeId;
              return (
                <button
                  key={res.id}
                  type="button"
                  className={`arc-circle-node ${isActive ? 'is-active' : ''} ${
                    isHovered ? 'is-hovered' : ''
                  } ${isNewlyBorn ? 'is-newly-born' : ''}`}
                  style={
                    {
                      left: `${geo.x}px`,
                      top: `${geo.y}px`,
                      '--node-scale': isHovered
                        ? (geo.scale * 1.16).toFixed(3)
                        : isPlusMode
                        ? (geo.scale * 0.9).toFixed(3)
                        : geo.scale,
                      '--node-opacity': isHovered ? 1 : geo.opacity,
                      '--node-index': idx,
                      pointerEvents: !dockOpen || geo.hidden ? 'none' : 'auto',
                    } as React.CSSProperties
                  }
                  aria-label={`简历：${res.title}`}
                  onMouseEnter={() => handleNodeMouseEnter(res.id)}
                  onMouseLeave={handleNodeMouseLeave}
                  onFocus={() => handleNodeMouseEnter(res.id)}
                  onClick={() => {
                    onSelectResume(res.id);
                    handleNodeMouseEnter(res.id);
                  }}
                >
                  <span className="circle-node-ver">v{preview.latest?.versionNo ?? 1}</span>
                  <span className="circle-node-short">{preview.shortLabel}</span>
                  <span className="circle-node-bar" />
                </button>
              );
            })}
          </div>

          {/* 仅在悬停第三圈简历圆时射出的动态激光连接束 + 长方形全息简历预览卡 */}
          {hoveredResume && hoveredPreview && hoveredGeo && !isPlusMode ? (
            <>
              <div
                className="arc-laser-connector"
                style={{
                  left: `${anchorX}px`,
                  top: `${anchorY}px`,
                  width: `${beamLen}px`,
                  transform: `rotate(${beamAngle}deg)`,
                }}
                aria-hidden="true"
              />

              <div
                className="arc-preview-popover"
                style={{
                  left: `${POP_LEFT}px`,
                  top: `${popTop}px`,
                }}
                onMouseEnter={clearHoverTimer}
                onMouseLeave={handleNodeMouseLeave}
              >
                <div
                  className="popover-resume-card"
                  onClick={() => {
                    if (editingResumeId !== hoveredResume.id) {
                      onSelectResume(hoveredResume.id);
                    }
                  }}
                >
                  {/* 仿真长方形微缩 A4 简历预览面 */}
                  <div className="popover-a4-sheet">
                    <div className="popover-a4-head">
                      <div className="popover-a4-identity">
                        <div className="popover-a4-name">{hoveredPreview.name}</div>
                        <div className="popover-a4-intent">{hoveredPreview.intent}</div>
                      </div>
                        <span className="popover-ver-badge">
                          最新 v{hoveredPreview.latest?.versionNo ?? 1}
                        </span>
                      </div>

                      {hoveredPreview.eduText ? (
                        <div className="popover-a4-edu">{hoveredPreview.eduText}</div>
                      ) : null}

                      <div className="popover-a4-tags">
                        {hoveredPreview.sections.length === 0 ? (
                          <span className="popover-a4-tag is-empty">空白模板 · 待填写模块</span>
                        ) : (
                          hoveredPreview.sections.map((sec) => (
                            <span key={sec.key} className="popover-a4-tag">
                              {sec.label} ×{sec.count}
                            </span>
                          ))
                        )}
                      </div>
                    </div>

                    {/* 底部标题、重命名与删除控制栏 */}
                    <div className="popover-card-foot" onClick={(e) => e.stopPropagation()}>
                      {editingResumeId === hoveredResume.id ? (
                        <div className="arc-rename-row">
                          <input
                            type="text"
                            className="input input-compact"
                            value={renameDraft}
                            autoFocus
                            aria-label="重命名简历"
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onBlur={commitRename}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitRename();
                              if (e.key === 'Escape') setEditingResumeId(null);
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-compact btn-primary btn-icon-only"
                            aria-label="确认重命名"
                            onClick={commitRename}
                          >
                            <Check size={12} aria-hidden="true" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="popover-foot-meta">
                            <div className="popover-foot-title" title={hoveredResume.title}>
                              {hoveredResume.title}
                            </div>
                            <div className="popover-foot-sub">
                              共 {hoveredResume.versions.length} 个版本 · 点击切换
                            </div>
                          </div>
                          <div className="popover-foot-actions">
                            <button
                              type="button"
                              className="arc-icon-btn"
                              title="重命名简历"
                              aria-label={`重命名 ${hoveredResume.title}`}
                              onClick={() => startRename(hoveredResume)}
                            >
                              <Pencil size={12} aria-hidden="true" />
                            </button>
                            {resumes.length > 1 ? (
                              <button
                                type="button"
                                className="arc-icon-btn is-danger"
                                title="删除简历"
                                aria-label={`删除 ${hoveredResume.title}`}
                                onClick={() => {
                                  onDeleteResume(hoveredResume.id);
                                  setHoveredNodeId(null);
                                }}
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            ) : null}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
              </div>
            </>
          ) : null}
        </div>
      </aside>

      {/* 三模块磁吸平铺画布 */}
      <div
        ref={canvasRef}
        className={`tiled-canvas ${isResizing ? 'is-resizing' : ''}`}
        role="region"
        aria-label="简历多模块协同画布"
      >
        {paneOrder.map((paneId, orderIdx) => {
          const isCollapsed = collapsedPanes[paneId];

          // 找前一个展开的模块，用来在其与当前展开模块之间挂载可拖拽分割线
          let prevExpandedId: CanvasPaneId | null = null;
          if (!isCollapsed) {
            for (let j = orderIdx - 1; j >= 0; j--) {
              if (!collapsedPanes[paneOrder[j]]) {
                prevExpandedId = paneOrder[j];
                break;
              }
            }
          }

          if (isCollapsed) {
            return (
              <button
                key={paneId}
                type="button"
                className="canvas-pane is-collapsed"
                title={`展开「${PANE_LABEL[paneId]}」`}
                aria-label={`展开 ${PANE_LABEL[paneId]}`}
                onClick={() => toggleCollapsePane(paneId)}
              >
                <ChevronRight size={14} aria-hidden="true" />
                <span className="collapsed-pane-label">{PANE_LABEL[paneId]}</span>
                {paneId === 'analysis' && pending.length > 0 ? (
                  <span className="collapsed-pane-count">{pending.length}</span>
                ) : null}
              </button>
            );
          }

          const isLastVisible = expandedCount <= 1;
          const isSplitterDragging =
            activeResizePair?.leftId === prevExpandedId && activeResizePair?.rightId === paneId;
          const isDragGlowRight = activeResizePair?.leftId === paneId;
          const isDragGlowLeft = activeResizePair?.rightId === paneId;

          return (
            <div key={paneId} className="canvas-slot-fragment" style={{ flex: `${paneWeights[paneId]} 1 0%` }}>
              {prevExpandedId ? (
                <div
                  className={`canvas-splitter ${isSplitterDragging ? 'is-dragging' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  title="拖拽调节宽度，双击均分"
                  onPointerDown={(e) => handleSplitterPointerDown(e, prevExpandedId!, paneId)}
                  onPointerMove={handleSplitterPointerMove}
                  onPointerUp={handleSplitterPointerUp}
                  onPointerCancel={handleSplitterPointerUp}
                  onDoubleClick={() => handleSplitterDoubleClick(prevExpandedId!, paneId)}
                >
                  <span className="splitter-knob" aria-hidden="true">↔</span>
                </div>
              ) : null}

              <section
                className={`canvas-pane ${paneId === 'preview' ? 'pane-doc' : ''} ${
                  paneId === 'analysis' && isScanning ? 'is-scanning' : ''
                } ${focusedPaneId === paneId ? 'is-focused' : ''} ${
                  isDragGlowRight ? 'is-drag-glow-right' : ''
                } ${isDragGlowLeft ? 'is-drag-glow-left' : ''} ${
                  draggedPaneId === paneId ? 'is-dragging' : ''
                } ${dropTargetPaneId === paneId ? 'is-drop-target' : ''}`}
                aria-label={PANE_LABEL[paneId]}
                onMouseDown={() => setFocusedPaneId(paneId)}
                onFocusCapture={() => setFocusedPaneId(paneId)}
                onDragOver={(e) => {
                  if (!draggedPaneId || draggedPaneId === paneId) return;
                  e.preventDefault();
                  setDropTargetPaneId(paneId);
                }}
                onDragLeave={() => {
                  if (dropTargetPaneId === paneId) setDropTargetPaneId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (draggedPaneId && draggedPaneId !== paneId) {
                    swapPanes(draggedPaneId, paneId);
                  }
                  setDraggedPaneId(null);
                  setDropTargetPaneId(null);
                }}
              >
                <div
                  className="canvas-pane-header"
                  draggable
                  onDragStart={(e) => {
                    setDraggedPaneId(paneId);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', paneId);
                  }}
                  onDragEnd={() => {
                    setDraggedPaneId(null);
                    setDropTargetPaneId(null);
                  }}
                >
                  <div className="canvas-pane-title-group">
                    <GripVertical size={14} className="pane-drag-grip" aria-hidden="true" />
                    <span className="pane-focus-dot" aria-hidden="true" />
                    {paneId === 'preview' ? <FileText size={14} className="pane-title-icon" aria-hidden="true" /> : null}
                    <span className="canvas-pane-title">{PANE_LABEL[paneId]}</span>
                  </div>

                  <div className="canvas-pane-tools">
                    {renderPaneHeaderActions(paneId)}

                    <div className="pane-layout-controls">
                      <button
                        type="button"
                        className="pane-mini-btn"
                        title="左移模块位置"
                        aria-label={`左移 ${PANE_LABEL[paneId]}`}
                        disabled={orderIdx === 0}
                        onClick={() => movePaneByOffset(paneId, -1)}
                      >
                        <ArrowLeft size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="pane-mini-btn"
                        title="右移模块位置"
                        aria-label={`右移 ${PANE_LABEL[paneId]}`}
                        disabled={orderIdx === paneOrder.length - 1}
                        onClick={() => movePaneByOffset(paneId, 1)}
                      >
                        <ArrowRight size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="pane-mini-btn"
                        title={isLastVisible ? '至少保留一个展开模块' : `贴边收起 ${PANE_LABEL[paneId]}`}
                        aria-label={`收起 ${PANE_LABEL[paneId]}`}
                        disabled={isLastVisible}
                        onClick={() => toggleCollapsePane(paneId)}
                      >
                        <PanelLeftClose size={12} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="canvas-pane-body">
                  {paneId === 'analysis' ? <div className="analysis-holo-scanline" aria-hidden="true" /> : null}
                  {renderPaneBody(paneId)}
                  {!isLastVisible ? (
                    <button
                      type="button"
                      className="pane-edge-fold"
                      title={`点击边缘收起 ${PANE_LABEL[paneId]}`}
                      aria-label={`点击边缘收起 ${PANE_LABEL[paneId]}`}
                      onClick={() => toggleCollapsePane(paneId)}
                    >
                      <span className="pane-edge-pill" />
                    </button>
                  ) : null}
                </div>
              </section>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RadialScoreGauge({
  value,
  suffix = '',
  displayText,
  standby = false,
  label,
  sublabel,
  tone = 'accent',
}: {
  value: number;
  suffix?: string;
  displayText?: string;
  standby?: boolean;
  label: string;
  sublabel: string;
  tone?: 'accent' | 'success' | 'warn' | 'standby';
}) {
  const clamped = standby ? 0 : Math.max(0, Math.min(100, Math.round(value)));
  const r = 16.5;
  const circumference = Number((2 * Math.PI * r).toFixed(2));
  const offset = Number((circumference * (1 - clamped / 100)).toFixed(2));
  return (
    <div className={`radial-gauge is-${tone} ${standby ? 'is-standby' : ''}`}>
      <div className="radial-gauge-ring">
        <svg width="46" height="46" viewBox="0 0 46 46" aria-hidden="true">
          <circle className="gauge-outer-ticks" cx="23" cy="23" r="21" />
          <circle className="gauge-track" cx="23" cy="23" r={r} />
          <circle
            className="gauge-progress"
            cx="23"
            cy="23"
            r={r}
            strokeDasharray={circumference}
            strokeDashoffset={offset}
          />
        </svg>
        <span className="radial-gauge-value">
          {displayText ?? `${clamped}${suffix}`}
        </span>
      </div>
      <div className="radial-gauge-meta">
        <span className="radial-gauge-label">{label}</span>
        <span className="radial-gauge-sub">{sublabel}</span>
      </div>
    </div>
  );
}

function RefreshCwIcon({ spinning }: { spinning: boolean }) {
  return <RefreshCw size={13} aria-hidden="true" className={spinning ? 'icon-spin' : ''} />;
}
