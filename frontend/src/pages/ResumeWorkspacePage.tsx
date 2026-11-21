import { useMemo, useState } from 'react';
import { FileUp, GitCompare, RefreshCw } from 'lucide-react';
import { DualModeMdEditor } from '../components/DualModeMdEditor';
import { DiffViewerCard } from '../components/DiffViewerCard';
import { ResumeSectionForm } from '../components/ResumeSectionForm';
import { ResumeTemplatePreview } from '../components/ResumeTemplatePreview';
import { countPlaceholders, matchJdKeywords } from '../domain/jdMatch';
import { localStructureSignals } from '../domain/localAnalysis';
import { CORE_MODULE_ORDER, countEntries, findEntryFields, isModuleEnabled } from '../domain/resumeModules';
import {
  AnalysisMode,
  DiffSuggestion,
  ResumeModules,
  ResumeVersion,
  TargetJd,
  UserPersona,
} from '../types';

export interface AssistantDraft {
  suggestionId: string;
  fieldKey: string;
  text: string;
}

interface ResumeWorkspacePageProps {
  persona: UserPersona;
  versions: ResumeVersion[];
  activeVersionId: string;
  onSelectVersion: (id: string) => void;
  onUpdateActiveModules: (next: ResumeModules) => void;
  suggestions: DiffSuggestion[];
  analysisMode: AnalysisMode;
  onChangeAnalysisMode: (mode: AnalysisMode) => void;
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
  onSelectJd: (id: string) => void;
  onUpdateJdContent: (jdId: string, contentMd: string) => void;
  onOpenImport: () => void;
  assistantDraft?: AssistantDraft | null;
}

type DocView = 'structured' | 'template' | 'source';

export function ResumeWorkspacePage({
  persona,
  versions,
  activeVersionId,
  onSelectVersion,
  onUpdateActiveModules,
  suggestions,
  analysisMode,
  onChangeAnalysisMode,
  useExemplarRag,
  onChangeUseExemplarRag,
  onReanalyze,
  analyzing,
  analysisNote,
  onApplySuggestion,
  onRejectSuggestion,
  targetJds,
  activeJdId,
  onSelectJd,
  onUpdateJdContent,
  onOpenImport,
  assistantDraft,
}: ResumeWorkspacePageProps) {
  const [view, setView] = useState<DocView>('structured');
  const [compareMode, setCompareMode] = useState(false);
  const [baselineId, setBaselineId] = useState(versions[0]?.id ?? '');
  const [jdExpanded, setJdExpanded] = useState(false);

  const activeVersion = versions.find((v) => v.id === activeVersionId) ?? versions[versions.length - 1];
  const modules = activeVersion?.modules;
  const baseline = versions.find((v) => v.id === baselineId) ?? versions[0];
  const activeJd = targetJds.find((j) => j.id === activeJdId) ?? null;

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
    const stageText = persona.configured ? persona.stage : '默认校招/实习基准';
    const bits: string[] = [`阶段基准【${stageText}】`];
    bits.push(
      `已启用 ${CORE_MODULE_ORDER.filter((k) => isModuleEnabled(modules, k)).length}/${
        CORE_MODULE_ORDER.length
      } 个核心模块，共 ${countEntries(modules)} 条结构化条目`,
    );
    if (analysisMode === 'jd_targeted') {
      bits.push(
        activeJd
          ? `JD「${activeJd.title}」关键词覆盖率 ${jdMatch.score}%，缺口 ${jdMatch.missing.length} 项`
          : '尚未引入目标 JD，无法做针对性校验',
      );
    }
    if (placeholderTotal) bits.push(`${placeholderTotal} 处 [待补充真实数值] 需回填可验证数据`);
    bits.push(
      signals.length
        ? `结构缺口：${signals.slice(0, 3).join('；')}`
        : '模块结构与必填字段完整，进入分块表达与量化维度审校',
    );
    return `${bits.join('；')}。`;
  }, [activeJd, analysisMode, jdMatch.score, modules, persona, placeholderTotal, signals]);

  const flaggedItemIds = new Set(pending.map((s) => s.itemId));

  return (
    <div className="split-workbench view-animate">
      {/* 左栏：六模块结构化真源 + 渲染预览 + 版本快照 */}
      <section className="pane pane-doc" aria-label="简历文档与版本管理">
        <div className="pane-toolbar">
          <div className="toolbar-group">
            <select
              className="select"
              style={{ width: 122 }}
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
              className={`btn ${compareMode ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setCompareMode((v) => !v)}
              disabled={versions.length < 2}
            >
              <GitCompare size={14} aria-hidden="true" />
              <span>对比</span>
            </button>

            <button type="button" className="btn btn-ghost" onClick={onOpenImport}>
              <FileUp size={14} aria-hidden="true" />
              <span>导入</span>
            </button>
          </div>

          {!compareMode ? (
            <div className="segmented" role="tablist" aria-label="简历显示模式">
              {(
                [
                  ['structured', '结构化编辑'],
                  ['template', '简历模板'],
                  ['source', 'Markdown'],
                ] as [DocView, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={view === key}
                  className={`seg-item ${view === key ? 'is-active' : ''}`}
                  onClick={() => setView(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : (
            <select
              className="select"
              style={{ width: 150 }}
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
        </div>

        <div className="pane-scroll">
          {compareMode ? (
            <div className="diff-list">
              <div className="list-head">
                <span className="list-head-title">
                  模板对比（v{baseline?.versionNo} → v{activeVersion?.versionNo}）
                </span>
                <span className="meta-mono">{activeVersion?.changeSummary}</span>
              </div>
              <ResumeTemplatePreview modules={modules} baselineModules={baseline?.modules ?? null} />
            </div>
          ) : view === 'structured' ? (
            <ResumeSectionForm
              modules={modules}
              onChange={onUpdateActiveModules}
              touchedItemIds={[...flaggedItemIds]}
            />
          ) : view === 'template' ? (
            <ResumeTemplatePreview modules={modules} />
          ) : (
            <DualModeMdEditor
              value={activeVersion?.contentMd ?? ''}
              onChange={() => undefined}
              viewMode="source"
              readOnly
            />
          )}
        </div>
      </section>

      {/* 右栏：AI 双阶诊断与 Diff 采纳 */}
      <section className="pane" aria-label="双阶简历分析与修改采纳">
        <div className="pane-toolbar">
          <div className="toolbar-group">
            <div className="segmented" role="tablist" aria-label="简历分析模式">
              {(
                [
                  ['general', '通用'],
                  ['jd_targeted', '按 JD'],
                ] as [AnalysisMode, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={analysisMode === key}
                  className={`seg-item ${analysisMode === key ? 'is-active' : ''}`}
                  onClick={() => onChangeAnalysisMode(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            {analysisMode === 'jd_targeted' ? (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setJdExpanded((v) => !v)}
                aria-expanded={jdExpanded}
              >
                {jdExpanded ? '收起 JD' : '目标 JD'}
              </button>
            ) : null}

            <button
              type="button"
              className="toggle-btn"
              onClick={() => onChangeUseExemplarRag(!useExemplarRag)}
              aria-pressed={useExemplarRag}
            >
              <span className={`switch-track ${useExemplarRag ? 'is-on' : ''}`}>
                <span className="switch-thumb" />
              </span>
              <span>参考模范库</span>
            </button>
          </div>

          <button type="button" className="btn btn-primary" onClick={onReanalyze} disabled={analyzing}>
            <RefreshCwIcon spinning={analyzing} />
            <span>{analyzing ? '分析中…' : '重新分析'}</span>
          </button>
        </div>

        {analysisMode === 'jd_targeted' && jdExpanded ? (
          <div className="jd-drawer">
            <div className="toolbar-group">
              <label className="field-label" htmlFor="target-jd-select">
                目标 JD
              </label>
              <select
                id="target-jd-select"
                className="select"
                style={{ width: 260 }}
                value={activeJdId}
                onChange={(e) => onSelectJd(e.target.value)}
              >
                {targetJds.length === 0 ? <option value="">尚未引入 JD</option> : null}
                {targetJds.map((jd) => (
                  <option key={jd.id} value={jd.id}>
                    {jd.jobRole} · {jd.title}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              id="target-jd-input"
              className="textarea"
              rows={4}
              aria-label="目标岗位 JD 内容"
              value={activeJd?.contentMd ?? ''}
              placeholder="粘贴目标岗位 JD，系统按关键词覆盖率校验简历"
              onChange={(e) => activeJd && onUpdateJdContent(activeJd.id, e.target.value)}
            />
          </div>
        ) : null}

        <div className="pane-scroll">
          {/* 阶段一：整体宏观诊断 */}
          <div className="macro-plate">
            <div className="metrics-row">
              <div className="metric-cell">
                <span className="metric-label">{analysisMode === 'jd_targeted' ? 'JD 匹配度' : '结构完整度'}</span>
                <span className="metric-num is-accent">
                  {analysisMode === 'jd_targeted' ? jdMatch.score : structureScore}
                  <span className="metric-unit">%</span>
                </span>
              </div>
              <div className="metric-cell">
                <span className="metric-label">简历版本</span>
                <span className="metric-num">v{activeVersion?.versionNo}</span>
              </div>
              <div className="metric-cell">
                <span className="metric-label">拷打高风险</span>
                <span className="metric-num is-warn">
                  {riskCount}
                  <span className="metric-unit">处</span>
                </span>
              </div>
              <div className="metric-cell">
                <span className="metric-label">待决策建议</span>
                <span className="metric-num">
                  {pending.length}
                  <span className="metric-unit">条</span>
                </span>
              </div>
            </div>

            <p className="macro-text">{macroSummary}</p>

            {analysisMode === 'jd_targeted' && activeJd ? (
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
          </div>

          {analysisNote ? <p className="pane-note">{analysisNote}</p> : null}

          {suggestions.length === 0 ? (
            <div className="empty-state">
              <p>当前没有可展示的修改建议。</p>
              <button type="button" className="btn btn-primary" onClick={onReanalyze} disabled={analyzing}>
                <span>{analyzing ? '分析中…' : '开始双阶分析'}</span>
              </button>
            </div>
          ) : (
            <div className="diff-list">
              {suggestions.map((item) => (
                <DiffViewerCard
                  key={`${item.id}@${activeVersion?.id}`}
                  suggestion={item}
                  useExemplarRag={useExemplarRag}
                  currentValues={modules ? findEntryFields(modules, item.itemId) : undefined}
                  onAccept={(id) => onApplySuggestion(id, 'accepted')}
                  onEdit={(id, values) => onApplySuggestion(id, 'edited', values)}
                  onReject={onRejectSuggestion}
                  assistantDraft={assistantDraft?.suggestionId === item.id ? assistantDraft.text : undefined}
                  draftFieldKey={assistantDraft?.suggestionId === item.id ? assistantDraft.fieldKey : undefined}
                />
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function RefreshCwIcon({ spinning }: { spinning: boolean }) {
  return <RefreshCw size={14} aria-hidden="true" className={spinning ? 'icon-spin' : ''} />;
}
