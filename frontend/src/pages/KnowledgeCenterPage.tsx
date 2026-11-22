import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChevronDown, ChevronRight, FileUp, Search, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import { ExperienceCollectionWorkspace } from '../components/ExperienceCollectionWorkspace';
import { groupExemplarsByDoc } from '../domain/exemplarDocs';
import { searchBagu } from '../domain/localRetrieval';
import { BaguChunk, ExemplarChunk, InterviewSkill, ModelConfigMap, TargetJd } from '../types';

interface KnowledgeCenterPageProps {
  exemplars: ExemplarChunk[];
  onToggleExemplarDoc: (docId: string, nextEnabled: boolean) => void;
  onDeleteExemplarDoc: (docId: string) => void;
  skills: InterviewSkill[];
  defaultJobRole: string;
  onCreateCollection: (input: { name: string; company: string; jobRole: string }) => string;
  onUpdateCollection: (next: InterviewSkill) => void;
  onDeleteCollection: (id: string) => void;
  onImportPostToCollection: (collectionId: string) => void;
  onLaunchSkillInterview: (collectionId: string) => void;
  onLaunchOriginalPractice: (collectionId: string) => void;
  baguChunks: BaguChunk[];
  targetJds: TargetJd[];
  activeJdId: string;
  onSelectJd: (id: string) => void;
  onUpdateJdContent: (jdId: string, contentMd: string) => void;
  onDeleteJd: (jdId: string) => void;
  assetNote?: string;
  onOpenImportAsset: (assetType: '模范简历' | '大厂面经' | '八股文切片' | '目标JD') => void;
  backendLive?: boolean;
  canUseSkillApi?: boolean;
  modelConfig?: ModelConfigMap;
}

type AssetTab = 'exemplars' | 'skills' | 'bagu' | 'jd';

const IMPORT_LABEL: Record<AssetTab, '模范简历' | '大厂面经' | '八股文切片' | '目标JD'> = {
  exemplars: '模范简历',
  skills: '大厂面经',
  bagu: '八股文切片',
  jd: '目标JD',
};

function distinct<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export function KnowledgeCenterPage({
  exemplars,
  onToggleExemplarDoc,
  onDeleteExemplarDoc,
  skills,
  defaultJobRole,
  onCreateCollection,
  onUpdateCollection,
  onDeleteCollection,
  onImportPostToCollection,
  onLaunchSkillInterview,
  onLaunchOriginalPractice,
  baguChunks,
  targetJds,
  activeJdId,
  onSelectJd,
  onUpdateJdContent,
  onDeleteJd,
  assetNote,
  onOpenImportAsset,
  backendLive = false,
  canUseSkillApi = false,
  modelConfig,
}: KnowledgeCenterPageProps) {
  const [subTab, setSubTab] = useState<AssetTab>('exemplars');
  const [roleFilter, setRoleFilter] = useState<string>('全部');
  const [selectedExemplarDocId, setSelectedExemplarDocId] = useState<string>('');
  const [baguSelection, setBaguSelection] = useState<{ role: string; category: string } | null>(null);
  const [baguTreeQuery, setBaguTreeQuery] = useState('');
  const [collapsedRoles, setCollapsedRoles] = useState<Record<string, boolean>>({});
  const [baguQuery, setBaguQuery] = useState('');
  const [remoteHits, setRemoteHits] = useState<Array<{ id: string; score: number; matchedTerms: string[] }> | null>(
    null,
  );
  const [expandedBaguId, setExpandedBaguId] = useState<string>(baguChunks[0]?.id ?? '');
  const [editingJdId, setEditingJdId] = useState<string>('');

  // 后端在线时，八股检索优先走 /api/v1/knowledge/search（Hybrid RAG / 服务端 BM25）；离线自动回落本地检索
  useEffect(() => {
    const q = baguQuery.trim();
    if (!q || !backendLive) {
      setRemoteHits(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const targetRole = roleFilter !== '全部' ? roleFilter : defaultJobRole || 'AI Agent 开发';
      void api.knowledge
        .searchBagu({ query: q, job_role: targetRole, top_k: 12 }, modelConfig)
        .then((res) => {
          if (cancelled) return;
          setRemoteHits(
            res.hits.map((h) => ({ id: h.id, score: h.score, matchedTerms: h.matchedTerms ?? [] })),
          );
        })
        .catch(() => {
          if (!cancelled) setRemoteHits(null);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [baguQuery, backendLive, roleFilter, defaultJobRole, modelConfig]);

  const exemplarDocs = useMemo(() => groupExemplarsByDoc(exemplars), [exemplars]);

  const jobRoles = useMemo(
    () =>
      distinct([
        ...exemplarDocs.map((e) => e.jobRole),
        ...baguChunks.map((b) => b.jobRole),
        ...skills.map((s) => s.jobRole),
        ...targetJds.map((j) => j.jobRole),
      ]).filter(Boolean),
    [baguChunks, exemplarDocs, skills, targetJds],
  );

  const matchRole = (role: string) => roleFilter === '全部' || role === roleFilter;

  const roleExemplarDocs = useMemo(
    () => exemplarDocs.filter((doc) => matchRole(doc.jobRole)),
    [exemplarDocs, roleFilter],
  );
  const activeExemplarDoc =
    roleExemplarDocs.find((doc) => doc.docId === selectedExemplarDocId) ?? roleExemplarDocs[0] ?? null;

  const roleSkills = useMemo(() => skills.filter((s) => matchRole(s.jobRole)), [skills, roleFilter]);
  const roleJds = useMemo(() => targetJds.filter((j) => matchRole(j.jobRole)), [targetJds, roleFilter]);
  const roleBagu = useMemo(() => baguChunks.filter((b) => matchRole(b.jobRole)), [baguChunks, roleFilter]);

  const baguTreeGroups = useMemo(() => {
    const q = baguTreeQuery.trim().toLowerCase();
    const roleMap = new Map<string, Map<string, number>>();
    for (const chunk of roleBagu) {
      const role = chunk.jobRole || '通用';
      if (!roleMap.has(role)) roleMap.set(role, new Map());
      const catMap = roleMap.get(role)!;
      catMap.set(chunk.category, (catMap.get(chunk.category) ?? 0) + 1);
    }

    const groups: Array<{ role: string; total: number; categories: Array<{ name: string; count: number }> }> = [];
    for (const [role, catMap] of roleMap.entries()) {
      const roleMatches = q && role.toLowerCase().includes(q);
      const categories = [...catMap.entries()]
        .filter(([name]) => !q || roleMatches || name.toLowerCase().includes(q))
        .map(([name, count]) => ({ name, count }));
      if (categories.length > 0) {
        groups.push({
          role,
          total: categories.reduce((sum, c) => sum + c.count, 0),
          categories,
        });
      }
    }
    return groups;
  }, [baguTreeQuery, roleBagu]);

  const baguSearch = useMemo(() => {
    if (!baguQuery.trim()) return null;
    return searchBagu(baguChunks, baguQuery, { jobRole: roleFilter, topK: 12 });
  }, [baguChunks, baguQuery, roleFilter]);

  const baguScoreById = useMemo(() => {
    const map = new Map<string, { score: number; matched: string[] }>();
    if (remoteHits) {
      for (const hit of remoteHits) map.set(hit.id, { score: hit.score, matched: hit.matchedTerms });
      return map;
    }
    for (const hit of baguSearch?.hits ?? []) map.set(hit.doc.id, { score: hit.score, matched: hit.matchedTerms });
    return map;
  }, [baguSearch, remoteHits]);

  const visibleBagu = useMemo(() => {
    const byCategory = !baguSelection
      ? roleBagu
      : roleBagu.filter((b) => (b.jobRole || '通用') === baguSelection.role && b.category === baguSelection.category);
    if (!baguSearch) return byCategory;
    return [...byCategory]
      .filter((b) => baguScoreById.has(b.id))
      .sort((a, b) => (baguScoreById.get(b.id)!.score ?? 0) - (baguScoreById.get(a.id)!.score ?? 0));
  }, [baguSelection, roleBagu, baguScoreById, baguSearch]);

  return (
    <div className="interview-shell view-animate">
      <div className="pane-toolbar">
        <div className="toolbar-group">
          <div className="segmented" role="tablist" aria-label="知识资产分类">
            {(
              [
                ['exemplars', `模范简历 (${exemplarDocs.length})`],
                ['skills', `面经集 (${skills.length})`],
                ['bagu', `八股题库 (${baguChunks.length})`],
                ['jd', `目标 JD (${targetJds.length})`],
              ] as [AssetTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={subTab === key}
                className={`seg-item ${subTab === key ? 'is-active' : ''}`}
                onClick={() => setSubTab(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {jobRoles.length > 1 ? (
            <select
              className="select"
              style={{ width: 156 }}
              aria-label="按岗位筛选"
              value={roleFilter}
              onChange={(e) => {
                setRoleFilter(e.target.value);
                setBaguSelection(null);
              }}
            >
              <option value="全部">全部岗位</option>
              {jobRoles.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        {subTab !== 'skills' ? (
          <button type="button" className="btn btn-primary" onClick={() => onOpenImportAsset(IMPORT_LABEL[subTab])}>
            <FileUp size={14} aria-hidden="true" />
            <span>导入{IMPORT_LABEL[subTab]}</span>
          </button>
        ) : null}
      </div>

      {subTab === 'exemplars' ? (
        roleExemplarDocs.length === 0 ? (
          <div className="page-container">
            <div className="page-inner">
              {assetNote ? (
                <div className="risk-banner">
                  <span className="kv-key">回执</span>
                  <span>{assetNote}</span>
                </div>
              ) : null}
              <div className="empty-state">
                <strong>暂无模范简历</strong>
                <button type="button" className="btn btn-primary" onClick={() => onOpenImportAsset('模范简历')}>
                  <FileUp size={14} aria-hidden="true" />
                  <span>导入模范简历</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="bagu-split">
            <aside className="bagu-sidebar" aria-label="模范简历清单">
              <nav className="bagu-tree">
                {roleExemplarDocs.map((doc) => {
                  const active = activeExemplarDoc?.docId === doc.docId;
                  return (
                    <button
                      key={doc.docId}
                      type="button"
                      className={`bagu-tree-item ${active ? 'is-active' : ''} ${doc.isEnabled ? '' : 'is-muted'}`}
                      aria-current={active ? 'true' : undefined}
                      title={doc.docTitle}
                      onClick={() => setSelectedExemplarDocId(doc.docId)}
                    >
                      <span className="bagu-tree-label">{doc.docTitle}</span>
                      <span className="bagu-tree-count">{doc.recallChunks.length}</span>
                    </button>
                  );
                })}
              </nav>
            </aside>

            <div className="bagu-main">
              {activeExemplarDoc ? (
                <div className="bagu-main-inner">
                  {assetNote ? (
                    <div className="risk-banner">
                      <span className="kv-key">回执</span>
                      <span>{assetNote}</span>
                    </div>
                  ) : null}

                  <div className="list-head" style={{ marginBottom: 0 }}>
                    <div className="toolbar-group">
                      <span className="list-head-title">{activeExemplarDoc.docTitle}</span>
                      <span className="meta-mono">{activeExemplarDoc.jobRole}</span>
                    </div>
                    <div className="toolbar-group">
                      <button
                        type="button"
                        className="toggle-btn"
                        aria-label={`切换 ${activeExemplarDoc.docTitle} RAG 检索启用状态`}
                        aria-pressed={activeExemplarDoc.isEnabled}
                        onClick={() =>
                          onToggleExemplarDoc(activeExemplarDoc.docId, !activeExemplarDoc.isEnabled)
                        }
                      >
                        <span className={`switch-track ${activeExemplarDoc.isEnabled ? 'is-on' : ''}`}>
                          <span className="switch-thumb" />
                        </span>
                        <span>参与检索</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon-only"
                        aria-label={`删除模范简历 ${activeExemplarDoc.docTitle}`}
                        onClick={() => onDeleteExemplarDoc(activeExemplarDoc.docId)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <details className="exemplar-chunks-drawer">
                    <summary className="exemplar-chunks-summary">
                      <span>RAG 消费切块（项目 / 实习 / 工作经历）</span>
                      <span className="bagu-tree-count">{activeExemplarDoc.recallChunks.length} 段</span>
                    </summary>
                    {activeExemplarDoc.recallChunks.length === 0 ? (
                      <div className="exemplar-chunks-empty">未识别到项目/实习/工作经历段落</div>
                    ) : (
                      <div className="exemplar-chunks-list">
                        {activeExemplarDoc.recallChunks.map((chunk) => (
                          <div key={chunk.id} className="exemplar-chunk-item">
                            <span className="chip chip-accent">{chunk.moduleLabel}</span>
                            <div className="md-compact">
                              <ReactMarkdown remarkPlugins={[remarkGfm]}>{chunk.contentMd}</ReactMarkdown>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </details>

                  <article className="exemplar-doc-sheet">
                    <div className="md-prose">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{activeExemplarDoc.fullMd}</ReactMarkdown>
                    </div>
                  </article>
                </div>
              ) : null}
            </div>
          </div>
        )
      ) : subTab === 'skills' ? (
        <ExperienceCollectionWorkspace
          collections={roleSkills}
          defaultJobRole={defaultJobRole}
          assetNote={assetNote}
          onCreateCollection={onCreateCollection}
          onUpdateCollection={onUpdateCollection}
          onDeleteCollection={onDeleteCollection}
          onImportPostToCollection={onImportPostToCollection}
          onLaunchSkillInterview={onLaunchSkillInterview}
          onLaunchOriginalPractice={onLaunchOriginalPractice}
          backendLive={backendLive}
          canUseSkillApi={canUseSkillApi}
          modelConfig={modelConfig}
        />
      ) : subTab === 'bagu' ? (
        <div className="bagu-split">
          <aside className="bagu-sidebar" aria-label="八股知识目录">
            <div className="bagu-sidebar-search">
              <Search size={13} aria-hidden="true" className="bagu-search-icon" />
              <input
                className="bagu-tree-input"
                aria-label="筛选分组目录"
                placeholder="筛选分组…"
                value={baguTreeQuery}
                onChange={(e) => setBaguTreeQuery(e.target.value)}
              />
              {baguTreeQuery ? (
                <button
                  type="button"
                  className="bagu-tree-clear"
                  aria-label="清空分组筛选"
                  onClick={() => setBaguTreeQuery('')}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <nav className="bagu-tree">
              <button
                type="button"
                className={`bagu-tree-item ${!baguSelection ? 'is-active' : ''}`}
                aria-current={!baguSelection ? 'true' : undefined}
                onClick={() => setBaguSelection(null)}
              >
                <span className="bagu-tree-label">全部</span>
                <span className="bagu-tree-count">{roleBagu.length}</span>
              </button>

              {baguTreeGroups.length === 0 ? (
                <div className="bagu-tree-empty">无匹配分组</div>
              ) : (
                baguTreeGroups.map((group) => {
                  const showRoleHeader = roleFilter === '全部' && baguTreeGroups.length > 1;
                  const isCollapsed = showRoleHeader && !baguTreeQuery.trim() && Boolean(collapsedRoles[group.role]);
                  return (
                    <div key={group.role} className="bagu-tree-group">
                      {showRoleHeader ? (
                        <button
                          type="button"
                          className="bagu-tree-group-btn"
                          aria-expanded={!isCollapsed}
                          onClick={() =>
                            setCollapsedRoles((prev) => ({ ...prev, [group.role]: !prev[group.role] }))
                          }
                        >
                          {isCollapsed ? (
                            <ChevronRight size={13} aria-hidden="true" />
                          ) : (
                            <ChevronDown size={13} aria-hidden="true" />
                          )}
                          <span className="bagu-tree-group-title">{group.role}</span>
                          <span className="bagu-tree-count">{group.total}</span>
                        </button>
                      ) : null}

                      {!isCollapsed ? (
                        <div className="bagu-tree-list">
                          {group.categories.map((cat) => {
                            const active =
                              baguSelection?.role === group.role && baguSelection?.category === cat.name;
                            return (
                              <button
                                key={`${group.role}::${cat.name}`}
                                type="button"
                                className={`bagu-tree-item ${showRoleHeader ? 'is-nested' : ''} ${
                                  active ? 'is-active' : ''
                                }`}
                                aria-current={active ? 'true' : undefined}
                                title={cat.name}
                                onClick={() => setBaguSelection({ role: group.role, category: cat.name })}
                              >
                                <span className="bagu-tree-label">{cat.name}</span>
                                <span className="bagu-tree-count">{cat.count}</span>
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </nav>
          </aside>

          <div className="bagu-main">
            <div className="bagu-main-inner">
              {assetNote ? (
                <div className="risk-banner">
                  <span className="kv-key">回执</span>
                  <span>{assetNote}</span>
                </div>
              ) : null}

              <div className="list-head" style={{ marginBottom: 0 }}>
                <div className="toolbar-group">
                  <span className="list-head-title">{baguSelection ? baguSelection.category : '全部题目'}</span>
                  {baguSelection && roleFilter === '全部' ? (
                    <span className="meta-mono">{baguSelection.role}</span>
                  ) : null}
                  <span className="meta-mono">{visibleBagu.length} 题</span>
                </div>
                <div className="toolbar-group">
                  <Search size={14} aria-hidden="true" style={{ color: 'var(--color-muted)' }} />
                  <input
                    id="bagu-query"
                    className="input"
                    aria-label="检索八股切片"
                    style={{ width: 240 }}
                    placeholder="搜索知识点，如 混合检索 RRF"
                    value={baguQuery}
                    onChange={(e) => setBaguQuery(e.target.value)}
                  />
                  {baguQuery ? (
                    <button type="button" className="btn btn-ghost" onClick={() => setBaguQuery('')}>
                      清空
                    </button>
                  ) : null}
                </div>
              </div>

              {visibleBagu.length === 0 ? (
                <div className="empty-state">
                  <span>{baguSearch ? '当前分组未命中相关题目。' : '当前分组下暂无题目'}</span>
                  {baguSelection && baguSearch ? (
                    <button type="button" className="btn btn-ghost" onClick={() => setBaguSelection(null)}>
                      在全部题目中搜索
                    </button>
                  ) : null}
                </div>
              ) : (
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>题目</th>
                      {!baguSelection ? <th style={{ width: 150 }}>分组</th> : null}
                      <th style={{ width: 210 }}>出处</th>
                      {baguSearch ? <th style={{ width: 130 }}>相关度</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleBagu.map((chunk) => {
                      const isOpen = expandedBaguId === chunk.id;
                      const scored = baguScoreById.get(chunk.id);
                      return (
                        <tr key={chunk.id}>
                          <td>
                            <button
                              type="button"
                              className="btn btn-ghost"
                              style={{
                                border: 'none',
                                paddingInline: 0,
                                height: 'auto',
                                textAlign: 'left',
                                whiteSpace: 'normal',
                                justifyContent: 'flex-start',
                                color: 'var(--color-ink)',
                              }}
                              aria-expanded={isOpen}
                              onClick={() => setExpandedBaguId(isOpen ? '' : chunk.id)}
                            >
                              {isOpen ? (
                                <ChevronDown size={15} style={{ flexShrink: 0 }} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={15} style={{ flexShrink: 0 }} aria-hidden="true" />
                              )}
                              <span>{chunk.title}</span>
                            </button>

                            {isOpen ? (
                              <div
                                style={{
                                  marginTop: 'var(--space-sm)',
                                  paddingLeft: 'var(--space-lg)',
                                }}
                              >
                                <div className="md-compact">
                                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{chunk.contentMd}</ReactMarkdown>
                                </div>
                              </div>
                            ) : null}
                          </td>
                          {!baguSelection ? (
                            <td style={{ width: 150 }}>
                              <span className="meta-mono">{chunk.category}</span>
                            </td>
                          ) : null}
                          <td style={{ width: 210 }}>
                            <span className="meta-mono">{chunk.sourceDoc}</span>
                          </td>
                          {baguSearch ? (
                            <td style={{ width: 130 }}>
                              <span className="diff-section-name">{scored ? scored.score.toFixed(2) : '—'}</span>
                              {scored?.matched.length ? (
                                <div className="tag-row" style={{ marginTop: 4 }}>
                                  {scored.matched.slice(0, 3).map((term) => (
                                    <span key={term} className="chip">
                                      {term}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                            </td>
                          ) : null}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="page-container">
          <div className="page-inner">
            {assetNote ? (
              <div className="risk-banner">
                <span className="kv-key">回执</span>
                <span>{assetNote}</span>
              </div>
            ) : null}

          {subTab === 'jd' ? (
            <>
              {roleJds.length === 0 ? (
                <div className="empty-state">
                  <span>暂无目标 JD</span>
                  <button type="button" className="btn btn-primary" onClick={() => onOpenImportAsset('目标JD')}>
                    <FileUp size={14} aria-hidden="true" />
                    <span>导入 JD</span>
                  </button>
                </div>
              ) : (
                <div className="skill-grid">
                  {roleJds.map((jd) => {
                    const isActive = jd.id === activeJdId;
                    const isEditing = editingJdId === jd.id;
                    return (
                      <article key={jd.id} className={`surface-panel ${isActive ? 'is-flagged' : ''}`}>
                        <div className="diff-entry-top">
                          <div className="toolbar-group">
                            <span className="diff-section-name">{jd.title}</span>
                            <span className="chip chip-accent">{jd.jobRole}</span>
                            {isActive ? <span className="chip chip-success">当前目标</span> : null}
                          </div>
                          <div className="toolbar-group">
                            {!isActive ? (
                              <button type="button" className="btn" onClick={() => onSelectJd(jd.id)}>
                                设为目标
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn btn-ghost"
                              onClick={() => setEditingJdId(isEditing ? '' : jd.id)}
                            >
                              {isEditing ? '完成' : '编辑'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon-only"
                              aria-label={`删除 JD ${jd.title}`}
                              onClick={() => onDeleteJd(jd.id)}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          </div>
                        </div>

                        {isEditing ? (
                          <textarea
                            id={`jd-${jd.id}`}
                            aria-label="编辑 JD 正文"
                            className="textarea"
                            rows={8}
                            value={jd.contentMd}
                            onChange={(e) => onUpdateJdContent(jd.id, e.target.value)}
                          />
                        ) : (
                          <div className="md-compact">
                            <ReactMarkdown remarkPlugins={[remarkGfm]}>{jd.contentMd}</ReactMarkdown>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
      )}
    </div>
  );
}
