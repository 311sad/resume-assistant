import { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { FileUp, Image as ImageIcon, Play, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import {
  collectOriginalQuestions,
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
  onLaunchOriginalPractice: (collectionId: string) => void;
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
  const [selectedId, setSelectedId] = useState<string>(collections[0]?.id ?? '');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newRole, setNewRole] = useState(defaultJobRole || 'AI Agent 开发');
  const [distilling, setDistilling] = useState(false);
  const [distillError, setDistillError] = useState('');

  const [editingSkill, setEditingSkill] = useState(false);
  const [skillDraft, setSkillDraft] = useState({
    projectWeight: 55,
    styleTone: '',
    followupRulesText: '',
    hotTopicsText: '',
  });

  const [editingPostId, setEditingPostId] = useState<string>('');
  const [newQuestionDrafts, setNewQuestionDrafts] = useState<Record<string, string>>({});

  const active = collections.find((c) => c.id === selectedId) ?? collections[0] ?? null;

  const totalQuestions = useMemo(
    () => (active ? collectOriginalQuestions(active).length : 0),
    [active],
  );

  const handleCreate = () => {
    const name = newName.trim();
    if (!name) return;
    const id = onCreateCollection({
      name,
      company: name,
      jobRole: newRole.trim() || defaultJobRole || 'AI Agent 开发',
    });
    setSelectedId(id);
    setNewName('');
    setCreating(false);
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
    onUpdateCollection({
      ...active,
      skillGenerated: true,
      skillUpdatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      projectWeight,
      baguWeight: 100 - projectWeight,
      styleTone: skillDraft.styleTone.trim(),
      followupRules,
      hotTopics,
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
  };

  const addQuestionToPost = (postId: string) => {
    const q = (newQuestionDrafts[postId] ?? '').trim();
    if (!q) return;
    updatePost(postId, (p) => ({ ...p, questions: [...p.questions, q] }));
    setNewQuestionDrafts((prev) => ({ ...prev, [postId]: '' }));
  };

  if (collections.length === 0) {
    return (
      <div className="page-container">
        <div className="page-inner">
          {assetNote ? (
            <div className="risk-banner">
              <span className="kv-key">回执</span>
              <span>{assetNote}</span>
            </div>
          ) : null}
          <div className="empty-state">
            <strong>暂无面经集</strong>
            <button type="button" className="btn btn-primary" onClick={() => onImportPostToCollection('')}>
              <FileUp size={14} aria-hidden="true" />
              <span>导入面经</span>
            </button>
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
                aria-label="目标岗位"
                placeholder="目标岗位"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value)}
              />
              <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-ghost" style={{ height: 28 }} onClick={() => setCreating(false)}>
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

        <nav className="bagu-tree">
          {collections.map((col) => {
            const isSelected = active?.id === col.id;
            return (
              <button
                key={col.id}
                type="button"
                className={`bagu-tree-item ${isSelected ? 'is-active' : ''}`}
                aria-current={isSelected ? 'true' : undefined}
                title={col.name}
                onClick={() => {
                  setSelectedId(col.id);
                  setEditingSkill(false);
                }}
              >
                <span className="bagu-tree-label">{col.name}</span>
                <span className="exp-tree-meta">
                  {col.skillGenerated ? (
                    <Sparkles size={11} aria-label="已提炼 Skill" className="exp-skill-dot" />
                  ) : null}
                  <span className="bagu-tree-count">{col.posts.length}</span>
                </span>
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="bagu-main">
        {active ? (
          <div className="bagu-main-inner">
            {assetNote ? (
              <div className="risk-banner">
                <span className="kv-key">回执</span>
                <span>{assetNote}</span>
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
                <button
                  type="button"
                  className="btn btn-ghost btn-icon-only"
                  aria-label={`删除面经集 ${active.name}`}
                  onClick={() => onDeleteCollection(active.id)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>
            </div>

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
            <div className="list-head" style={{ marginBottom: 0 }}>
              <div className="toolbar-group">
                <span className="list-head-title">已导入面经</span>
                <span className="meta-mono">
                  {active.posts.length} 篇 · {totalQuestions} 道原题
                </span>
              </div>
              {totalQuestions > 0 ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => onLaunchOriginalPractice(active.id)}
                >
                  <Play size={13} aria-hidden="true" />
                  <span>用原题练习</span>
                </button>
              ) : null}
            </div>

            {active.posts.length === 0 ? (
              <div className="empty-state">
                <strong>暂无面经</strong>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onImportPostToCollection(active.id)}
                >
                  <FileUp size={14} aria-hidden="true" />
                  <span>导入面经</span>
                </button>
              </div>
            ) : (
              <div className="diff-list">
                {active.posts.map((post) => {
                  const isEditingText = editingPostId === post.id;
                  return (
                    <article key={post.id} className="surface-panel">
                      <div className="diff-entry-top">
                        <div className="toolbar-group">
                          {post.sourceType === 'image' ? (
                            <ImageIcon size={14} aria-hidden="true" style={{ color: 'var(--color-accent)' }} />
                          ) : null}
                          <span className="diff-section-name">{post.title}</span>
                          <span className="meta-mono">{post.createdAt}</span>
                        </div>
                        <div className="toolbar-group">
                          <button
                            type="button"
                            className="btn btn-ghost"
                            style={{ height: 28 }}
                            onClick={() => setEditingPostId(isEditingText ? '' : post.id)}
                          >
                            {isEditingText ? '完成' : '编辑正文'}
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
          </div>
        ) : null}
      </div>
    </div>
  );
}
