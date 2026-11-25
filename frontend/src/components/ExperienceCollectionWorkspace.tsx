import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  FilePlus2,
  FileUp,
  Image as ImageIcon,
  Pencil,
  Play,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import {
  collectOriginalQuestions,
  collectPostQuestions,
  createExperiencePost,
  distillSkillFromPosts,
  extractOriginalQuestions,
} from '../domain/experienceCollection';
import { InterviewExperiencePost, InterviewSkill, ModelConfigMap } from '../types';

interface ExperienceCollectionWorkspaceProps {
  collections: InterviewSkill[];
  defaultJobRole: string;
  assetNote?: string;
  onCreateCollection: (input: { name: string; company: string; jobRole: string }) => string;
  onUpdateCollection: (next: InterviewSkill) => void;
  onDeleteCollection: (id: string) => void;
  onImportPostToCollection: (collectionId: string) => void;
  onLaunchSkillInterview: (collectionId: string) => void;
  onLaunchOriginalPractice: (postId: string) => void;
  backendLive?: boolean;
  canUseSkillApi?: boolean;
  modelConfig?: ModelConfigMap;
}

export function ExperienceCollectionWorkspace({
  collections,
  defaultJobRole,
  assetNote,
  onCreateCollection,
  onUpdateCollection,
  onDeleteCollection,
  onImportPostToCollection,
  onLaunchSkillInterview,
  onLaunchOriginalPractice,
  backendLive = false,
  canUseSkillApi = false,
  modelConfig,
}: ExperienceCollectionWorkspaceProps) {
  const resolvedDefaultRole = defaultJobRole || 'AI Agent 开发';

  const [selectedId, setSelectedId] = useState<string>(collections[0]?.id ?? '');
  const [sidebarQuery, setSidebarQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCompany, setNewCompany] = useState('');
  const [newRole, setNewRole] = useState(resolvedDefaultRole);
  const createInputRef = useRef<HTMLInputElement | null>(null);

  const [editingCollection, setEditingCollection] = useState(false);
  const [collectionDraft, setCollectionDraft] = useState({ name: '', company: '', jobRole: '' });
  const [confirmDeleteId, setConfirmDeleteId] = useState('');

  const [distilling, setDistilling] = useState(false);
  const [distillError, setDistillError] = useState('');
  const [editingSkill, setEditingSkill] = useState(false);
  const [skillDraft, setSkillDraft] = useState({
    projectWeight: 55,
    styleTone: '',
    followupRulesText: '',
    hotTopicsText: '',
    questionExamplesText: '',
  });

  const [postQuery, setPostQuery] = useState('');
  const [editingPostId, setEditingPostId] = useState<string>('');
  const [newQuestionDrafts, setNewQuestionDrafts] = useState<Record<string, string>>({});
  const [localNotice, setLocalNotice] = useState('');

  useEffect(() => {
    setNewRole(resolvedDefaultRole);
  }, [resolvedDefaultRole]);

  useEffect(() => {
    if (creating) {
      createInputRef.current?.focus();
    }
  }, [creating]);

  const active = collections.find((c) => c.id === selectedId) ?? collections[0] ?? null;

  const visibleSidebarCollections = useMemo(() => {
    const q = sidebarQuery.trim().toLowerCase();
    if (!q) return collections;
    return collections.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.company.toLowerCase().includes(q) ||
        c.jobRole.toLowerCase().includes(q),
    );
  }, [collections, sidebarQuery]);

  const totalQuestions = useMemo(
    () => (active ? collectOriginalQuestions(active).length : 0),
    [active],
  );

  const visiblePosts = useMemo(() => {
    if (!active) return [];
    const q = postQuery.trim().toLowerCase();
    if (!q) return active.posts;
    return active.posts.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.contentMd.toLowerCase().includes(q) ||
        p.questions.some((question) => question.toLowerCase().includes(q)),
    );
  }, [active, postQuery]);

  const otherCollections = useMemo(
    () => (active ? collections.filter((c) => c.id !== active.id) : []),
    [active, collections],
  );

  const resetActiveUiState = () => {
    setEditingCollection(false);
    setConfirmDeleteId('');
    setEditingSkill(false);
    setEditingPostId('');
    setDistillError('');
    setPostQuery('');
    setLocalNotice('');
  };

  const selectCollection = (id: string) => {
    setSelectedId(id);
    resetActiveUiState();
  };

  const handleCreate = () => {
    const trimmedName = newName.trim();
    if (!trimmedName) return;
    const id = onCreateCollection({
      name: trimmedName,
      company: newCompany.trim() || trimmedName,
      jobRole: newRole.trim() || resolvedDefaultRole,
    });
    selectCollection(id);
    setNewName('');
    setNewCompany('');
    setCreating(false);
  };

  const startEditCollection = () => {
    if (!active) return;
    setCollectionDraft({
      name: active.name,
      company: active.company === active.name ? '' : active.company,
      jobRole: active.jobRole,
    });
    setConfirmDeleteId('');
    setEditingCollection(true);
  };

  const saveEditCollection = () => {
    if (!active) return;
    const nextName = collectionDraft.name.trim();
    if (!nextName) return;
    onUpdateCollection({
      ...active,
      name: nextName,
      company: collectionDraft.company.trim() || nextName,
      jobRole: collectionDraft.jobRole.trim() || resolvedDefaultRole,
    });
    setEditingCollection(false);
    setLocalNotice('面经集信息已更新');
  };

  const handleCreateBlankPost = () => {
    if (!active) return;
    const post = createExperiencePost({
      title: `面经 ${active.posts.length + 1}`,
      sourceType: 'text',
      contentMd: '',
    });
    onUpdateCollection({
      ...active,
      posts: [post, ...active.posts],
    });
    setEditingPostId(post.id);
    setPostQuery('');
    setLocalNotice('');
  };

  const handleMovePost = (post: InterviewExperiencePost, targetCollectionId: string) => {
    if (!active || !targetCollectionId || targetCollectionId === active.id) return;
    const target = collections.find((c) => c.id === targetCollectionId);
    if (!target) return;
    onUpdateCollection({
      ...active,
      posts: active.posts.filter((p) => p.id !== post.id),
    });
    onUpdateCollection({
      ...target,
      posts: [post, ...target.posts],
    });
    if (editingPostId === post.id) setEditingPostId('');
    setLocalNotice(`已将「${post.title}」移至「${target.name}」`);
  };

  const handleDistillSkill = () => {
    if (!active || distilling) return;
    setDistillError('');
    if (backendLive && canUseSkillApi && modelConfig && active.posts.length > 0) {
      setDistilling(true);
      const postsMd = active.posts
        .map((p, idx) => `### 面经 ${idx + 1}：${p.title}\n${p.contentMd}`)
        .join('\n\n');
      void api.knowledge
        .distillSkill(
          {
            name: active.name,
            company: active.company,
            jobRole: active.jobRole,
            postsMd,
          },
          modelConfig,
        )
        .then((res) => {
          onUpdateCollection({
            ...active,
            skillGenerated: true,
            skillUpdatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
            projectWeight: res.skill.projectWeight,
            baguWeight: res.skill.baguWeight,
            styleTone: res.skill.styleTone,
            followupRules: res.skill.followupRules.length ? res.skill.followupRules : active.followupRules,
            hotTopics: res.skill.hotTopics.length ? res.skill.hotTopics : active.hotTopics,
            questionExamples:
              res.skill.questionExamples && res.skill.questionExamples.length
                ? res.skill.questionExamples
                : active.questionExamples,
          });
          setEditingSkill(false);
        })
        .catch((err) => {
          setDistillError(`提炼失败：${err instanceof Error ? err.message : '请检查模型 API 配置'}`);
        })
        .finally(() => setDistilling(false));
      return;
    }
    const distilled = distillSkillFromPosts(active);
    onUpdateCollection(distilled);
    setEditingSkill(false);
  };

  const startEditSkill = () => {
    if (!active) return;
    setSkillDraft({
      projectWeight: active.projectWeight,
      styleTone: active.styleTone,
      followupRulesText: active.followupRules.join('\n'),
      hotTopicsText: active.hotTopics.join('、'),
      questionExamplesText: (active.questionExamples ?? []).join('\n'),
    });
    setEditingSkill(true);
  };

  const saveEditSkill = () => {
    if (!active) return;
    const projectWeight = Math.min(90, Math.max(10, Math.round(skillDraft.projectWeight)));
    const followupRules = skillDraft.followupRulesText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const hotTopics = skillDraft.hotTopicsText
      .split(/[、,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const questionExamples = skillDraft.questionExamplesText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    onUpdateCollection({
      ...active,
      skillGenerated: true,
      skillUpdatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      projectWeight,
      baguWeight: 100 - projectWeight,
      styleTone: skillDraft.styleTone.trim(),
      followupRules,
      hotTopics,
      questionExamples,
    });
    setEditingSkill(false);
  };

  const updatePost = (postId: string, updater: (post: InterviewExperiencePost) => InterviewExperiencePost) => {
    if (!active) return;
    onUpdateCollection({
      ...active,
      posts: active.posts.map((p) => (p.id === postId ? updater(p) : p)),
    });
  };

  const deletePost = (postId: string) => {
    if (!active) return;
    onUpdateCollection({
      ...active,
      posts: active.posts.filter((p) => p.id !== postId),
    });
    if (editingPostId === postId) setEditingPostId('');
  };

  const addQuestionToPost = (postId: string) => {
    const q = (newQuestionDrafts[postId] ?? '').trim();
    if (!q) return;
    updatePost(postId, (p) => ({ ...p, questions: [...p.questions, q] }));
    setNewQuestionDrafts((prev) => ({ ...prev, [postId]: '' }));
  };

  const activeBanner = localNotice || assetNote;

  if (collections.length === 0) {
    return (
      <div className="page-container">
        <div className="page-inner">
          {activeBanner ? (
            <div className="risk-banner">
              <span className="kv-key">回执</span>
              <span>{activeBanner}</span>
            </div>
          ) : null}

          <div className="empty-state">
            <strong>暂无面经集</strong>
            {creating ? (
              <div className="exp-empty-create-form">
                <input
                  ref={createInputRef}
                  className="input"
                  aria-label="面经集名称"
                  placeholder="面经集名称，如 字节 Agent 一面"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCreate();
                  }}
                />
                <div className="field-grid">
                  <input
                    className="input"
                    aria-label="目标公司"
                    placeholder="目标公司（选填）"
                    value={newCompany}
                    onChange={(e) => setNewCompany(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleCreate();
                    }}
                  />
                  <input
                    className="input"
                    aria-label="目标岗位"
                    placeholder="目标岗位"
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleCreate();
                    }}
                  />
                </div>
                <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                  <button type="button" className="btn btn-ghost" onClick={() => setCreating(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!newName.trim()}
                    onClick={handleCreate}
                  >
                    创建
                  </button>
                </div>
              </div>
            ) : (
              <div className="action-row">
                <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
                  <Plus size={14} aria-hidden="true" />
                  <span>创建面经集</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bagu-split">
      <aside className="bagu-sidebar" aria-label="面经集清单">
        <div className="exp-sidebar-top">
          <button
            type="button"
            className={`btn ${creating ? 'btn-primary' : 'btn-ghost'}`}
            style={{ width: '100%', height: 32 }}
            onClick={() => setCreating((v) => !v)}
          >
            <Plus size={13} aria-hidden="true" />
            <span>新建面经集</span>
          </button>

          {creating ? (
            <div className="exp-create-box">
              <input
                ref={createInputRef}
                className="input"
                style={{ height: 32 }}
                aria-label="面经集名称"
                placeholder="面经集名称，如 字节 Agent 一面"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreate();
                }}
              />
              <input
                className="input"
                style={{ height: 32 }}
                aria-label="目标公司"
                placeholder="目标公司（选填）"
                value={newCompany}
                onChange={(e) => setNewCompany(e.target.value)}
              />
              <input
                className="input"
                style={{ height: 32 }}
                aria-label="目标岗位"
                placeholder="目标岗位"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreate();
                }}
              />
              <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ height: 28 }}
                  onClick={() => setCreating(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ height: 28 }}
                  disabled={!newName.trim()}
                  onClick={handleCreate}
                >
                  创建
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {collections.length >= 4 ? (
          <div className="bagu-sidebar-search">
            <Search size={13} aria-hidden="true" className="bagu-search-icon" />
            <input
              className="bagu-tree-input"
              aria-label="筛选面经集"
              placeholder="搜索面经集…"
              value={sidebarQuery}
              onChange={(e) => setSidebarQuery(e.target.value)}
            />
            {sidebarQuery ? (
              <button
                type="button"
                className="bagu-tree-clear"
                aria-label="清空搜索"
                onClick={() => setSidebarQuery('')}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}

        <nav className="bagu-tree" aria-label="面经集列表">
          {visibleSidebarCollections.length === 0 ? (
            <div className="exp-sidebar-empty">无匹配面经集</div>
          ) : (
            visibleSidebarCollections.map((col) => {
              const isSelected = active?.id === col.id;
              const subMeta = [col.company && col.company !== col.name ? col.company : '', col.jobRole]
                .filter(Boolean)
                .join(' · ');
              return (
                <button
                  key={col.id}
                  type="button"
                  className={`bagu-tree-item exp-tree-item ${isSelected ? 'is-active' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  title={col.name}
                  onClick={() => selectCollection(col.id)}
                >
                  <span className="exp-tree-text">
                    <span className="bagu-tree-label">{col.name}</span>
                    {subMeta ? <span className="exp-tree-sub">{subMeta}</span> : null}
                  </span>
                  <span className="exp-tree-meta">
                    {col.skillGenerated ? (
                      <Sparkles size={11} aria-label="已提炼 Skill" className="exp-skill-dot" />
                    ) : null}
                    <span className="bagu-tree-count">{col.posts.length}</span>
                  </span>
                </button>
              );
            })
          )}
        </nav>
      </aside>

      <div className="bagu-main">
        {active ? (
          <div className="bagu-main-inner">
            {activeBanner ? (
              <div className="risk-banner">
                <span className="kv-key">回执</span>
                <span>{activeBanner}</span>
              </div>
            ) : null}

            <div className="list-head" style={{ marginBottom: 0 }}>
              <div className="toolbar-group">
                <span className="list-head-title">{active.name}</span>
                <span className="meta-mono">{active.jobRole}</span>
                {active.company && active.company !== active.name ? (
                  <span className="chip">{active.company}</span>
                ) : null}
              </div>
              <div className="toolbar-group">
                <button
                  type="button"
                  className="btn btn-ghost btn-icon-only"
                  aria-label="编辑面经集信息"
                  title="编辑面经集信息"
                  onClick={() => (editingCollection ? setEditingCollection(false) : startEditCollection())}
                >
                  <Pencil size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => onImportPostToCollection(active.id)}
                >
                  <FileUp size={13} aria-hidden="true" />
                  <span>导入面经</span>
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={active.posts.length === 0 || distilling}
                  onClick={handleDistillSkill}
                >
                  <Sparkles size={13} aria-hidden="true" />
                  <span>
                    {distilling
                      ? '提炼中…'
                      : active.skillGenerated
                        ? '重新提炼 Skill'
                        : '提炼为 Skill'}
                  </span>
                </button>
                {confirmDeleteId === active.id ? (
                  <div className="exp-confirm-inline">
                    <button
                      type="button"
                      className="btn btn-danger"
                      style={{ height: 30 }}
                      onClick={() => {
                        setConfirmDeleteId('');
                        onDeleteCollection(active.id);
                      }}
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ height: 30 }}
                      onClick={() => setConfirmDeleteId('')}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon-only"
                    aria-label={`删除面经集 ${active.name}`}
                    title="删除面经集"
                    onClick={() => {
                      setEditingCollection(false);
                      setConfirmDeleteId(active.id);
                    }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            {editingCollection ? (
              <section className="surface-panel exp-col-edit-panel" aria-label="编辑面经集信息">
                <div className="field-grid">
                  <div className="field-group is-span">
                    <label className="field-label" htmlFor="edit-col-name">
                      面经集名称
                    </label>
                    <input
                      id="edit-col-name"
                      className="input"
                      value={collectionDraft.name}
                      onChange={(e) => setCollectionDraft((prev) => ({ ...prev, name: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') saveEditCollection();
                      }}
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label" htmlFor="edit-col-company">
                      目标公司
                    </label>
                    <input
                      id="edit-col-company"
                      className="input"
                      placeholder="选填"
                      value={collectionDraft.company}
                      onChange={(e) => setCollectionDraft((prev) => ({ ...prev, company: e.target.value }))}
                    />
                  </div>
                  <div className="field-group">
                    <label className="field-label" htmlFor="edit-col-role">
                      目标岗位
                    </label>
                    <input
                      id="edit-col-role"
                      className="input"
                      value={collectionDraft.jobRole}
                      onChange={(e) => setCollectionDraft((prev) => ({ ...prev, jobRole: e.target.value }))}
                    />
                  </div>
                </div>
                <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                  <button type="button" className="btn btn-ghost" onClick={() => setEditingCollection(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!collectionDraft.name.trim()}
                    onClick={saveEditCollection}
                  >
                    保存
                  </button>
                </div>
              </section>
            ) : null}

            {distillError ? (
              <div className="risk-banner">
                <span className="kv-key">提炼异常</span>
                <span>{distillError}</span>
              </div>
            ) : null}

            {/* 已提炼的可复用 Skill 卡片 */}
            {active.skillGenerated ? (
              <section className="surface-panel" aria-label="提炼的面试 Skill">
                <div className="diff-entry-top">
                  <div className="toolbar-group">
                    <Sparkles size={14} aria-hidden="true" style={{ color: 'var(--color-accent)' }} />
                    <span className="diff-section-name">已提炼 Skill（可复用）</span>
                    {active.skillUpdatedAt ? (
                      <span className="meta-mono">{active.skillUpdatedAt}</span>
                    ) : null}
                  </div>
                  <div className="toolbar-group">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => (editingSkill ? setEditingSkill(false) : startEditSkill())}
                    >
                      {editingSkill ? '取消' : '编辑 Skill'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => onLaunchSkillInterview(active.id)}
                    >
                      <Play size={13} aria-hidden="true" />
                      <span>用此 Skill 结合项目出题</span>
                    </button>
                  </div>
                </div>

                {editingSkill ? (
                  <div className="field-grid">
                    <div className="field-group is-span">
                      <label className="field-label" htmlFor="skill-project-weight">
                        项目深挖权重：{skillDraft.projectWeight}% / 八股考察：{100 - skillDraft.projectWeight}%
                      </label>
                      <input
                        id="skill-project-weight"
                        type="range"
                        min={10}
                        max={90}
                        step={5}
                        value={skillDraft.projectWeight}
                        onChange={(e) =>
                          setSkillDraft((prev) => ({ ...prev, projectWeight: Number(e.target.value) }))
                        }
                      />
                    </div>
                    <div className="field-group is-span">
                      <label className="field-label" htmlFor="skill-style-tone">
                        面试风格
                      </label>
                      <input
                        id="skill-style-tone"
                        className="input"
                        value={skillDraft.styleTone}
                        onChange={(e) => setSkillDraft((prev) => ({ ...prev, styleTone: e.target.value }))}
                      />
                    </div>
                    <div className="field-group is-span">
                      <label className="field-label" htmlFor="skill-followup-rules">
                        追问规则（每行一条）
                      </label>
                      <textarea
                        id="skill-followup-rules"
                        className="textarea"
                        rows={3}
                        value={skillDraft.followupRulesText}
                        onChange={(e) =>
                          setSkillDraft((prev) => ({ ...prev, followupRulesText: e.target.value }))
                        }
                      />
                    </div>
                    <div className="field-group is-span">
                      <label className="field-label" htmlFor="skill-hot-topics">
                        高频考点（顿号分隔）
                      </label>
                      <input
                        id="skill-hot-topics"
                        className="input"
                        value={skillDraft.hotTopicsText}
                        onChange={(e) => setSkillDraft((prev) => ({ ...prev, hotTopicsText: e.target.value }))}
                      />
                    </div>
                    <div className="field-group is-span">
                      <label className="field-label" htmlFor="skill-question-examples">
                        示范出题实例（每行一条）
                      </label>
                      <textarea
                        id="skill-question-examples"
                        className="textarea"
                        rows={4}
                        value={skillDraft.questionExamplesText}
                        onChange={(e) =>
                          setSkillDraft((prev) => ({ ...prev, questionExamplesText: e.target.value }))
                        }
                      />
                    </div>
                    <div className="action-row is-span" style={{ justifyContent: 'flex-end' }}>
                      <button type="button" className="btn btn-primary" onClick={saveEditSkill}>
                        保存 Skill
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="field-group">
                      <div className="diff-entry-top">
                        <span className="field-label">项目深挖 {active.projectWeight}%</span>
                        <span className="field-label">八股考察 {active.baguWeight}%</span>
                      </div>
                      <div
                        className="weight-bar"
                        style={{ gridTemplateColumns: `${active.projectWeight}fr ${active.baguWeight}fr` }}
                      >
                        <div className="weight-seg-project" />
                        <div className="weight-seg-bagu" />
                      </div>
                    </div>

                    {active.styleTone ? (
                      <div className="kv-line">
                        <span className="kv-key">风格</span>
                        <span>{active.styleTone}</span>
                      </div>
                    ) : null}

                    {active.followupRules.length > 0 ? (
                      <div className="kv-line">
                        <span className="kv-key">追问规则</span>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2xs)' }}>
                          {active.followupRules.map((rule, idx) => (
                            <span key={idx}>
                              {idx + 1}. {rule}
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    {active.questionExamples && active.questionExamples.length > 0 ? (
                      <div className="kv-line">
                        <span className="kv-key">出题实例</span>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2xs)' }}>
                          {active.questionExamples.map((ex, idx) => (
                            <span key={idx}>
                              {idx + 1}. {ex}
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    {active.hotTopics.length > 0 ? (
                      <div className="tag-row">
                        {active.hotTopics.map((topic) => (
                          <span key={topic} className="chip">
                            {topic}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </>
                )}
              </section>
            ) : null}

            {/* 面经列表与原题区 */}
            {active.posts.length === 0 ? (
              <div className="empty-state">
                <strong>暂无面经</strong>
                <div className="action-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onImportPostToCollection(active.id)}
                  >
                    <FileUp size={14} aria-hidden="true" />
                    <span>导入面经</span>
                  </button>
                  <button type="button" className="btn" onClick={handleCreateBlankPost}>
                    <FilePlus2 size={14} aria-hidden="true" />
                    <span>新建空白面经</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="list-head" style={{ marginBottom: 0 }}>
                  <div className="toolbar-group">
                    <span className="list-head-title">已导入面经</span>
                    <span className="meta-mono">
                      {active.posts.length} 篇 · {totalQuestions} 道原题
                    </span>
                  </div>
                  <div className="toolbar-group">
                    {active.posts.length >= 4 ? (
                      <input
                        className="input"
                        style={{ height: 30, width: 176 }}
                        aria-label="筛选本集面经"
                        placeholder="筛选标题或原题…"
                        value={postQuery}
                        onChange={(e) => setPostQuery(e.target.value)}
                      />
                    ) : null}
                    <button type="button" className="btn btn-ghost" onClick={handleCreateBlankPost}>
                      <FilePlus2 size={13} aria-hidden="true" />
                      <span>新建空白面经</span>
                    </button>
                  </div>
                </div>

                {visiblePosts.length === 0 ? (
                  <div className="empty-state">
                    <strong>未找到匹配「{postQuery}」的面经</strong>
                    <button type="button" className="btn btn-ghost" onClick={() => setPostQuery('')}>
                      清空筛选
                    </button>
                  </div>
                ) : (
                  <div className="diff-list">
                    {visiblePosts.map((post) => {
                      const isEditingText = editingPostId === post.id;
                      const postQuestionCount = collectPostQuestions(post).length;
                      return (
                        <article key={post.id} className="surface-panel">
                          <div className="diff-entry-top">
                            <div className="toolbar-group" style={{ flex: 1, minWidth: 0 }}>
                              {post.sourceType === 'image' ? (
                                <ImageIcon
                                  size={14}
                                  aria-hidden="true"
                                  style={{ color: 'var(--color-accent)', flexShrink: 0 }}
                                />
                              ) : null}
                              {isEditingText ? (
                                <input
                                  className="input"
                                  style={{ height: 28, maxWidth: 320 }}
                                  aria-label="面经标题"
                                  value={post.title}
                                  onChange={(e) => updatePost(post.id, (p) => ({ ...p, title: e.target.value }))}
                                />
                              ) : (
                                <span className="diff-section-name">{post.title}</span>
                              )}
                              <span className="meta-mono">{post.createdAt}</span>
                            </div>
                            <div className="toolbar-group">
                              {postQuestionCount > 0 ? (
                                <button
                                  type="button"
                                  className="btn btn-ghost"
                                  style={{ height: 28 }}
                                  onClick={() => onLaunchOriginalPractice(post.id)}
                                >
                                  <Play size={13} aria-hidden="true" />
                                  <span>用原题练习</span>
                                </button>
                              ) : null}
                              {otherCollections.length > 0 ? (
                                <select
                                  className="select exp-post-move-select"
                                  aria-label={`移动面经 ${post.title} 到其他面经集`}
                                  value=""
                                  onChange={(e) => {
                                    if (e.target.value) handleMovePost(post, e.target.value);
                                  }}
                                >
                                  <option value="">移至其他集…</option>
                                  {otherCollections.map((col) => (
                                    <option key={col.id} value={col.id}>
                                      {col.name}
                                    </option>
                                  ))}
                                </select>
                              ) : null}
                              <button
                                type="button"
                                className="btn btn-ghost"
                                style={{ height: 28 }}
                                onClick={() => setEditingPostId(isEditingText ? '' : post.id)}
                              >
                                {isEditingText ? '完成' : '编辑'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon-only"
                                style={{ height: 28, width: 28 }}
                                aria-label={`删除面经 ${post.title}`}
                                onClick={() => deletePost(post.id)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </button>
                            </div>
                          </div>

                          {post.imageDataUrl ? (
                            <div className="exp-post-image-wrap">
                              <img src={post.imageDataUrl} alt={post.title} className="exp-post-img" />
                            </div>
                          ) : null}

                          {isEditingText || (post.sourceType === 'image' && !post.contentMd) ? (
                            <div className="field-group">
                              <textarea
                                className="textarea"
                                rows={5}
                                aria-label={`编辑面经 ${post.title} 正文`}
                                placeholder="粘贴或补充面经正文（按行或题号列出问题，可点击下方按钮自动提取原题）"
                                value={post.contentMd}
                                onChange={(e) => updatePost(post.id, (p) => ({ ...p, contentMd: e.target.value }))}
                              />
                              <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                                <button
                                  type="button"
                                  className="btn btn-ghost"
                                  style={{ height: 28 }}
                                  disabled={!post.contentMd.trim()}
                                  onClick={() =>
                                    updatePost(post.id, (p) => ({
                                      ...p,
                                      questions: extractOriginalQuestions(p.contentMd),
                                    }))
                                  }
                                >
                                  从正文提取原题
                                </button>
                              </div>
                            </div>
                          ) : post.contentMd ? (
                            <details className="raw-quote" open={post.questions.length === 0}>
                              <summary className="meta-mono">查看面经原文</summary>
                              <div className="md-compact" style={{ marginTop: 'var(--space-xs)' }}>
                                <ReactMarkdown remarkPlugins={[remarkGfm]}>{post.contentMd}</ReactMarkdown>
                              </div>
                            </details>
                          ) : null}

                          {/* 本篇面经的原题清单（可直接增删，用于「原题练习」） */}
                          <div className="exp-questions-box">
                            <div className="diff-entry-top">
                              <span className="field-label">面经原题（{post.questions.length}）</span>
                            </div>
                            {post.questions.length > 0 ? (
                              <ol className="exp-question-list">
                                {post.questions.map((q, idx) => (
                                  <li key={idx} className="exp-question-row">
                                    <span>{q}</span>
                                    <button
                                      type="button"
                                      className="exp-question-del"
                                      aria-label={`移除原题 ${idx + 1}`}
                                      onClick={() =>
                                        updatePost(post.id, (p) => ({
                                          ...p,
                                          questions: p.questions.filter((_, i) => i !== idx),
                                        }))
                                      }
                                    >
                                      <X size={12} aria-hidden="true" />
                                    </button>
                                  </li>
                                ))}
                              </ol>
                            ) : null}
                            <div className="exp-question-add">
                              <input
                                className="input"
                                style={{ height: 30, flex: 1 }}
                                aria-label="新增面经原题"
                                placeholder="手动补充一道原题，按回车添加"
                                value={newQuestionDrafts[post.id] ?? ''}
                                onChange={(e) =>
                                  setNewQuestionDrafts((prev) => ({ ...prev, [post.id]: e.target.value }))
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') addQuestionToPost(post.id);
                                }}
                              />
                              <button
                                type="button"
                                className="btn btn-ghost"
                                style={{ height: 30 }}
                                disabled={!(newQuestionDrafts[post.id] ?? '').trim()}
                                onClick={() => addQuestionToPost(post.id)}
                              >
                                添加原题
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
