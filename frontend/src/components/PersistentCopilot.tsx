import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Loader2,
  Lock,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Send,
  Wrench,
  X,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { fieldDiffView, inlineRow, type DiffChunk } from '../domain/diff';
import { VoiceInputButton } from './VoiceInputButton';
import {
  CopilotMessage,
  CopilotResumeDiffProposal,
  CopilotSession,
  CopilotToolTrace,
  InterviewMode,
  ModelConfigMap,
  NavTab,
} from '../types';

interface PersistentCopilotProps {
  activeTab: NavTab;
  interviewRunning: boolean;
  interviewMode: InterviewMode;
  sessions: CopilotSession[];
  activeSessionId: string;
  runningSessionIds: string[];
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onDeleteSession: (sessionId: string) => void;
  messages: CopilotMessage[];
  onSendMessage: (text: string) => void;
  draftTargetLabel?: string | null;
  onQuickApplyDraft?: (quote: string) => void;
  onAcceptDiffProposal?: (messageId: string, proposalId: string, editedValue?: string) => void;
  onAcceptAllDiffProposals?: (messageId: string) => void;
  onRejectDiffProposal?: (messageId: string, proposalId: string) => void;
  pinned?: boolean;
  onTogglePin?: () => void;
  onComposerFocusChange?: (focused: boolean) => void;
  onClose?: () => void;
  readOnly?: boolean;
  onOpenGuide?: () => void;
  /** 未配置模型 API Key / 后端离线时的降级提示条 */
  degradeNotice?: string | null;
  /** 语音输入：需后端 ASR 槽位已配置 */
  voiceModelConfig?: ModelConfigMap | null;
  useAsrApi?: boolean;
  asrLanguage?: 'auto' | 'zh' | 'en';
}

const GUIDE_TEXT =
  '1. 顶栏可调整求职画像与模型配置；\n2. 在「知识资产」管理模范简历、面经策略、八股切片与目标 JD；\n3. 在「简历工作台」编辑六大模块、切换模板与纸面，并逐条采纳修改建议；\n4. 在「模拟面试」作答交卷后，于「复盘批改」溯源并勾选入错题本。';

function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  return `${(safe / 1000).toFixed(2)}s`;
}

function formatToolResult(raw?: string): string {
  if (!raw) return '（无返回数据）';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** 挂载于每次 AI 回复之上的工具调用子胶囊：调用时自动展开，完成后自动收缩，点开可查耗时与返回结果 */
function MessageToolCapsule({ traces }: { traces: CopilotToolTrace[] }) {
  const hasRunning = useMemo(() => traces.some((t) => t.status === 'running'), [traces]);
  const [open, setOpen] = useState(hasRunning);
  const [expandedToolId, setExpandedToolId] = useState<string | null>(null);
  const [copiedToolId, setCopiedToolId] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const prevHasRunningRef = useRef(hasRunning);
  const userInteractedRef = useRef(false);
  const collapseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hasRunning) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 90);
    return () => window.clearInterval(id);
  }, [hasRunning]);

  useEffect(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    if (hasRunning && !prevHasRunningRef.current) {
      userInteractedRef.current = false;
      setOpen(true);
    } else if (!hasRunning && prevHasRunningRef.current) {
      if (!userInteractedRef.current) {
        collapseTimerRef.current = window.setTimeout(() => {
          setOpen(false);
          setExpandedToolId(null);
        }, 480);
      }
    }
    prevHasRunningRef.current = hasRunning;
    return () => {
      if (collapseTimerRef.current !== null) {
        window.clearTimeout(collapseTimerRef.current);
        collapseTimerRef.current = null;
      }
    };
  }, [hasRunning]);

  const totalDurationMs = useMemo(() => {
    return traces.reduce((sum, t) => {
      if (t.status === 'running') return sum + Math.max(0, nowTick - t.startedAt);
      return sum + (t.durationMs ?? 0);
    }, 0);
  }, [traces, nowTick]);

  const activeRunningTool = useMemo(
    () => [...traces].reverse().find((t) => t.status === 'running') ?? null,
    [traces],
  );

  const handleCopy = (trace: CopilotToolTrace) => {
    const formatted = formatToolResult(trace.result);
    void navigator.clipboard?.writeText(formatted).then(() => {
      setCopiedToolId(trace.id);
      window.setTimeout(() => {
        setCopiedToolId((cur) => (cur === trace.id ? null : cur));
      }, 1400);
    });
  };

  return (
    <div className={`copilot-tool-capsule ${open ? 'is-open' : ''} ${hasRunning ? 'is-running' : ''}`}>
      <button
        type="button"
        className="copilot-tool-capsule-head"
        aria-expanded={open}
        onClick={() => {
          userInteractedRef.current = true;
          setOpen((prev) => !prev);
        }}
      >
        <span className="copilot-tool-capsule-left">
          <span className={`copilot-tool-badge ${hasRunning ? 'is-running' : ''}`} aria-hidden="true">
            {hasRunning ? <Loader2 size={12} className="copilot-spin" /> : <Wrench size={11} />}
          </span>
          <span className="copilot-tool-summary">
            {hasRunning ? activeRunningTool?.label || '正在调用工具' : `已调用 ${traces.length} 项工具`}
          </span>
        </span>
        <span className="copilot-tool-capsule-right">
          <span className="copilot-tool-total-ms">{formatDuration(totalDurationMs)}</span>
          <ChevronDown size={13} className={`copilot-tool-chevron ${open ? 'is-open' : ''}`} aria-hidden="true" />
        </span>
      </button>

      <div className={`copilot-tool-body-wrap ${open ? 'is-open' : ''}`}>
        <div className="copilot-tool-body-inner">
          <div className="copilot-tool-list">
            {traces.map((trace) => {
              const isItemOpen = expandedToolId === trace.id;
              const elapsed =
                trace.status === 'running' ? Math.max(0, nowTick - trace.startedAt) : (trace.durationMs ?? 0);
              return (
                <div
                  key={trace.id}
                  className={`copilot-tool-item ${trace.status === 'running' ? 'is-running' : ''} ${
                    trace.status === 'error' ? 'is-error' : ''
                  } ${isItemOpen ? 'is-expanded' : ''}`}
                >
                  <button
                    type="button"
                    className="copilot-tool-row"
                    aria-expanded={isItemOpen}
                    onClick={() => {
                      userInteractedRef.current = true;
                      setExpandedToolId((prev) => (prev === trace.id ? null : trace.id));
                    }}
                  >
                    <span className="copilot-tool-row-left">
                      <span className={`copilot-tool-status-ico is-${trace.status}`} aria-hidden="true">
                        {trace.status === 'running' ? (
                          <Loader2 size={12} className="copilot-spin" />
                        ) : trace.status === 'error' ? (
                          <AlertCircle size={12} />
                        ) : (
                          <CheckCircle2 size={12} />
                        )}
                      </span>
                      <span className="copilot-tool-row-label">{trace.label}</span>
                    </span>
                    <span className="copilot-tool-row-right">
                      <span className="copilot-tool-row-ms">{formatDuration(elapsed)}</span>
                      <ChevronDown
                        size={12}
                        className={`copilot-tool-row-chevron ${isItemOpen ? 'is-open' : ''}`}
                        aria-hidden="true"
                      />
                    </span>
                  </button>

                  <div className={`copilot-tool-result-wrap ${isItemOpen ? 'is-open' : ''}`}>
                    <div className="copilot-tool-result-inner">
                      <div className="copilot-tool-result-box">
                        {trace.result ? (
                          <button
                            type="button"
                            className="copilot-tool-copy-btn"
                            title="复制返回结果"
                            aria-label="复制工具返回结果"
                            onClick={() => handleCopy(trace)}
                          >
                            {copiedToolId === trace.id ? <Check size={11} /> : <Copy size={11} />}
                          </button>
                        ) : null}
                        <pre className="copilot-tool-result-pre">
                          {trace.status === 'running' ? '等待工具返回结果…' : formatToolResult(trace.result)}
                        </pre>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function CopilotInlineDiffRow({ chunks, side }: { chunks: DiffChunk[]; side: 'del' | 'add' }) {
  const row = inlineRow(chunks, side);
  const isEmpty = row.every((c) => c.kind === 'same' && !c.text.trim());
  return (
    <div className={`diff-row is-${side}`}>
      <span className="diff-sign">{side === 'del' ? '-' : '+'}</span>
      <span>
        {isEmpty ? <em className="meta-mono">（空）</em> : null}
        {row.map((chunk, i) =>
          chunk.kind === 'same' ? (
            <span key={i}>{chunk.text}</span>
          ) : (
            <span key={i} className={`diff-mark is-${chunk.kind}`}>
              {chunk.text}
            </span>
          ),
        )}
      </span>
    </div>
  );
}

function CopilotDiffCard({
  proposal,
  disabled,
  onAccept,
  onReject,
}: {
  proposal: CopilotResumeDiffProposal;
  disabled?: boolean;
  onAccept: (editedValue?: string) => void;
  onReject: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(proposal.editedValue ?? proposal.suggestedValue);
  const resolved = proposal.status !== 'pending';
  const targetSuffix =
    proposal.bulletIndex === -1
      ? '新增亮点'
      : typeof proposal.bulletIndex === 'number'
        ? `亮点 #${proposal.bulletIndex + 1}`
        : proposal.fieldLabel;

  const displaySuggested = proposal.editedValue ?? proposal.suggestedValue;
  const view = useMemo(
    () => fieldDiffView(proposal.originalValue, displaySuggested),
    [proposal.originalValue, displaySuggested],
  );

  return (
    <div className={`copilot-diff-card ${resolved ? 'is-muted' : ''}`}>
      <div className="copilot-diff-head">
        <span className="copilot-diff-target">
          {proposal.moduleLabel} · {proposal.itemTitle} · {targetSuffix}
        </span>
        {proposal.status === 'accepted' ? <span className="chip chip-success">已采纳</span> : null}
        {proposal.status === 'edited' ? <span className="chip chip-success">微调后采纳</span> : null}
        {proposal.status === 'rejected' ? <span className="chip">已拒绝</span> : null}
      </div>

      {editing ? (
        <textarea
          className="textarea copilot-diff-editor"
          rows={3}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <div className="diff-block copilot-diff-block">
          {proposal.originalValue ? <CopilotInlineDiffRow chunks={view.chunks} side="del" /> : null}
          <CopilotInlineDiffRow chunks={view.chunks} side="add" />
        </div>
      )}

      {proposal.reason ? <p className="copilot-diff-reason">{proposal.reason}</p> : null}

      {!resolved && !disabled ? (
        editing ? (
          <div className="action-row copilot-diff-actions">
            <button
              type="button"
              className="btn btn-compact btn-primary"
              onClick={() => {
                onAccept(draft);
                setEditing(false);
              }}
            >
              <Check size={12} aria-hidden="true" />
              <span>确认采纳</span>
            </button>
            <button type="button" className="btn btn-compact btn-ghost" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        ) : (
          <div className="action-row copilot-diff-actions">
            <button type="button" className="btn btn-compact btn-primary" onClick={() => onAccept()}>
              <Check size={12} aria-hidden="true" />
              <span>采纳</span>
            </button>
            <button
              type="button"
              className="btn btn-compact"
              onClick={() => {
                setDraft(proposal.editedValue ?? proposal.suggestedValue);
                setEditing(true);
              }}
            >
              <Pencil size={11} aria-hidden="true" />
              <span>微调</span>
            </button>
            <button type="button" className="btn btn-compact btn-ghost" onClick={onReject}>
              <X size={12} aria-hidden="true" />
              <span>拒绝</span>
            </button>
          </div>
        )
      ) : null}
    </div>
  );
}

export function PersistentCopilot({
  activeTab,
  interviewRunning,
  interviewMode,
  sessions,
  activeSessionId,
  runningSessionIds,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  messages,
  onSendMessage,
  draftTargetLabel,
  onQuickApplyDraft,
  onAcceptDiffProposal,
  onAcceptAllDiffProposals,
  onRejectDiffProposal,
  pinned = false,
  onTogglePin,
  onComposerFocusChange,
  onClose,
  readOnly = false,
  onOpenGuide,
  degradeNotice,
  voiceModelConfig,
  useAsrApi = false,
  asrLanguage = 'auto',
}: PersistentCopilotProps) {
  const [input, setInput] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  const isStrictLocked = interviewRunning && interviewMode === 'strict';
  const isCurrentSessionRunning = runningSessionIds.includes(activeSessionId);
  const isAnySessionRunning = runningSessionIds.length > 0;

  /** 流式回答在同一气泡内不断变长，滚动要跟内容长度而不只是跟消息条数 */
  const tailLength = messages.length > 0 ? messages[messages.length - 1].content.length : 0;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, tailLength, activeSessionId]);

  const quickPrompts = isStrictLocked
    ? ['如何交卷并进入复盘？', '为什么现在不能查八股？']
    : activeTab === 'resume'
      ? ['帮我深挖这段项目的评测指标', '如何开关模范简历参考？']
      : activeTab === 'interview'
        ? ['这题可以从哪几个维度回答？', '给我一点思路提示']
        : ['按错题本分析当前最薄弱环节', '把这道八股用白话讲一遍'];

  const handleSubmit = () => {
    const trimmed = input.trim();
    if (!trimmed) return;
    onSendMessage(trimmed);
    setInput('');
  };

  return (
    <aside
      className={`copilot-aside ${isStrictLocked ? 'is-strict-locked' : ''} ${
        isCurrentSessionRunning && !isStrictLocked ? 'is-running' : ''
      }`}
      aria-label="常驻面试助手"
    >
      <div className="pane-toolbar copilot-pod-head">
        <div className="toolbar-group">
          <span
            className={`copilot-head-orb ${
              isStrictLocked ? 'is-locked' : isAnySessionRunning ? 'is-running' : ''
            }`}
            aria-hidden="true"
          >
            <Bot size={14} />
          </span>
          <span className="list-head-title">面试助手</span>
        </div>
        <div className="toolbar-group">
          <button
            type="button"
            className="btn btn-compact btn-ghost"
            onClick={() => (onOpenGuide ? onOpenGuide() : onSendMessage('系统功能怎么使用？给我一份操作引导'))}
          >
            <BookOpen size={13} aria-hidden="true" />
            <span>指南</span>
          </button>
          {onTogglePin ? (
            <button
              type="button"
              className={`btn btn-compact btn-icon-only ${pinned ? 'btn-primary' : 'btn-ghost'}`}
              title={pinned ? '取消钉住（移出自动收起）' : '钉住悬浮舱'}
              aria-label={pinned ? '取消钉住面试助手' : '钉住面试助手'}
              aria-pressed={pinned}
              onClick={onTogglePin}
            >
              {pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
            </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              className="btn btn-compact btn-ghost btn-icon-only copilot-pod-close"
              aria-label="收起面试助手"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {/* 多开会话轨：独立记忆切换 + 新建会话 */}
      <div className="copilot-session-rail" role="tablist" aria-label="助手会话切换">
        <div className="copilot-session-track">
          {sessions.map((sess) => {
            const isActive = sess.id === activeSessionId;
            const isSessRunning = runningSessionIds.includes(sess.id);
            return (
              <div
                key={sess.id}
                role="tab"
                tabIndex={0}
                aria-selected={isActive}
                className={`copilot-session-pill ${isActive ? 'is-active' : ''} ${isSessRunning ? 'is-running' : ''}`}
                onClick={() => onSelectSession(sess.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectSession(sess.id);
                  }
                }}
                title={sess.title}
              >
                {isSessRunning ? <span className="copilot-session-dot" aria-hidden="true" /> : null}
                <span className="copilot-session-title">{sess.title}</span>
                {sessions.length > 1 || sess.messages.length > 0 ? (
                  <button
                    type="button"
                    className="copilot-session-close"
                    aria-label={`关闭会话 ${sess.title}`}
                    title="关闭会话"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteSession(sess.id);
                    }}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className="copilot-session-new"
          onClick={onNewSession}
          aria-label="新建会话"
          title="新建会话"
        >
          <Plus size={13} aria-hidden="true" />
        </button>
      </div>

      {isStrictLocked ? (
        <div className="copilot-lock-banner" role="status">
          <Lock size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <span>实战考场已锁定专业答疑，仅支持操作引导。</span>
        </div>
      ) : null}

      {!isStrictLocked && degradeNotice ? (
        <div className="copilot-degrade-banner" role="status">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <span>{degradeNotice}</span>
        </div>
      ) : null}

      <div className="copilot-messages">
        {messages.length === 0 ? (
          <div className="quick-list">
            {quickPrompts.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="quick-btn"
                onClick={() => onSendMessage(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : null}

        {messages.map((msg) =>
          msg.role === 'assistant' ? (
            <div key={msg.id} className="copilot-turn-assistant">
              {msg.toolTraces && msg.toolTraces.length > 0 ? (
                <MessageToolCapsule traces={msg.toolTraces} />
              ) : null}
              <div className="copilot-msg is-assistant">
                <div className={`md-compact copilot-md ${msg.streaming ? 'is-streaming' : ''}`}>
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
                </div>
                {msg.locked ? (
                  <span className="chip chip-warn" style={{ alignSelf: 'flex-start', marginTop: 'var(--space-2xs)' }}>
                    <Lock size={11} aria-hidden="true" />
                    <span>考场已锁定</span>
                  </span>
                ) : null}
                {msg.quote ? <div className="copilot-quote">{msg.quote}</div> : null}
                {msg.quote && onQuickApplyDraft && draftTargetLabel && activeTab === 'resume' && !isStrictLocked ? (
                  <div className="action-row" style={{ marginTop: 'var(--space-xs)' }}>
                    <button type="button" className="btn" onClick={() => onQuickApplyDraft(msg.quote!)}>
                      填入「{draftTargetLabel}」微调框
                    </button>
                  </div>
                ) : null}
              </div>
              {msg.diffProposals && msg.diffProposals.length > 0 ? (
                <div className="copilot-diff-stack">
                  {msg.diffProposals.filter((p) => p.status === 'pending').length >= 2 &&
                  onAcceptAllDiffProposals &&
                  !isStrictLocked ? (
                    <div className="copilot-diff-batch-bar">
                      <span className="meta-mono">
                        共 {msg.diffProposals.length} 处简历修改
                      </span>
                      <button
                        type="button"
                        className="btn btn-compact btn-primary"
                        disabled={Boolean(msg.streaming)}
                        onClick={() => onAcceptAllDiffProposals(msg.id)}
                      >
                        <Check size={12} aria-hidden="true" />
                        <span>
                          全部采纳 ({msg.diffProposals.filter((p) => p.status === 'pending').length})
                        </span>
                      </button>
                    </div>
                  ) : null}
                  {msg.diffProposals.map((proposal) => (
                    <CopilotDiffCard
                      key={proposal.id}
                      proposal={proposal}
                      disabled={Boolean(msg.streaming) || isStrictLocked}
                      onAccept={(editedValue) => onAcceptDiffProposal?.(msg.id, proposal.id, editedValue)}
                      onReject={() => onRejectDiffProposal?.(msg.id, proposal.id)}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div key={msg.id} className="copilot-msg is-user">
              <div style={{ whiteSpace: 'pre-line' }}>{msg.content}</div>
            </div>
          ),
        )}
        <div ref={endRef} />
      </div>

      <div className="copilot-composer">
        {voiceError ? (
          <div className="voice-error-note" role="alert">
            <span>{voiceError}</span>
            <button type="button" aria-label="关闭语音错误提示" onClick={() => setVoiceError('')}>
              <X size={11} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        <textarea
          className="textarea"
          rows={2}
          aria-label="向常驻面试助手提问"
          disabled={readOnly}
          placeholder={
            readOnly
              ? '示例模式仅支持浏览，点击右上角指纹切到使用模式即可对话'
              : isStrictLocked
                ? '实战模式仅可询问操作步骤…'
                : 'Enter 发送，Ctrl+Enter 换行 · 深挖经历、追问原理或推荐岗位…'
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onFocus={() => onComposerFocusChange?.(true)}
          onBlur={() => onComposerFocusChange?.(false)}
          onKeyDown={(e) => {
            if (readOnly || e.key !== 'Enter') return;
            // 中文输入法选词按回车时不触发发送或额外换行
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              const el = e.currentTarget;
              const start = el.selectionStart ?? input.length;
              const end = el.selectionEnd ?? input.length;
              const next = `${input.slice(0, start)}\n${input.slice(end)}`;
              setInput(next);
              requestAnimationFrame(() => {
                el.selectionStart = start + 1;
                el.selectionEnd = start + 1;
              });
              return;
            }
            if (e.shiftKey) return;
            e.preventDefault();
            handleSubmit();
          }}
        />
        <div className="action-row" style={{ justifyContent: 'space-between' }}>
          <div className="action-row">
            {useAsrApi && voiceModelConfig && !readOnly ? (
              <VoiceInputButton
                modelConfig={voiceModelConfig}
                language={asrLanguage}
                title="语音提问：点击开始录音，再点一次转成文字"
                onError={(msg) => setVoiceError(msg)}
                onText={(text) => setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text))}
              />
            ) : null}
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleSubmit}
            disabled={readOnly || !input.trim()}
          >
            <Send size={13} aria-hidden="true" />
            <span>发送</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

export { GUIDE_TEXT };
