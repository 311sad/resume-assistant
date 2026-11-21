import { useEffect, useRef, useState } from 'react';
import { BookOpen, Lock, Pin, PinOff, Send, X } from 'lucide-react';
import { CopilotMessage, InterviewMode, NavTab } from '../types';

interface PersistentCopilotProps {
  activeTab: NavTab;
  interviewRunning: boolean;
  interviewMode: InterviewMode;
  contextLabel: string;
  messages: CopilotMessage[];
  onSendMessage: (text: string) => void;
  draftTargetLabel?: string | null;
  onQuickApplyDraft?: (quote: string) => void;
  pinned?: boolean;
  onTogglePin?: () => void;
  onComposerFocusChange?: (focused: boolean) => void;
  onClose?: () => void;
}

const GUIDE_TEXT =
  '1. 顶栏可调整求职画像与模型配置；\n2. 在「知识资产」管理模范简历、面经策略、八股切片与目标 JD；\n3. 在「简历工作台」编辑六大模块并逐条采纳修改建议；\n4. 在「模拟面试」作答交卷后，于「复盘批改」溯源并勾选入错题本。';

export function PersistentCopilot({
  activeTab,
  interviewRunning,
  interviewMode,
  contextLabel,
  messages,
  onSendMessage,
  draftTargetLabel,
  onQuickApplyDraft,
  pinned = false,
  onTogglePin,
  onComposerFocusChange,
  onClose,
}: PersistentCopilotProps) {
  const [input, setInput] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const isStrictLocked = interviewRunning && interviewMode === 'strict';

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length]);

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
    <aside className={`copilot-aside ${isStrictLocked ? 'is-strict-locked' : ''}`} aria-label="常驻面试助手">
      <div className="pane-toolbar copilot-pod-head">
        <div className="toolbar-group">
          <span className={`copilot-star-dot ${isStrictLocked ? 'is-locked' : ''}`} aria-hidden="true" />
          <span className="list-head-title">面试助手</span>
          <span className="chip">{contextLabel}</span>
        </div>
        <div className="toolbar-group">
          <button
            type="button"
            className="btn btn-compact btn-ghost"
            onClick={() => onSendMessage('系统功能怎么使用？给我一份操作引导')}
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

      {isStrictLocked ? (
        <div className="copilot-lock-banner" role="status">
          <Lock size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <span>实战考场已锁定专业答疑，仅支持操作引导。</span>
        </div>
      ) : null}

      <div className="copilot-messages">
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

        {messages.map((msg) => (
          <div key={msg.id} className={`copilot-msg ${msg.role === 'user' ? 'is-user' : 'is-assistant'}`}>
            <div style={{ whiteSpace: 'pre-line' }}>{msg.content}</div>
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
        ))}
        <div ref={endRef} />
      </div>

      <div className="copilot-composer">
        <textarea
          className="textarea"
          rows={2}
          aria-label="向常驻面试助手提问"
          placeholder={
            isStrictLocked ? '实战模式仅可询问操作步骤…' : '深挖项目细节、追问原理或询问用法…'
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onFocus={() => onComposerFocusChange?.(true)}
          onBlur={() => onComposerFocusChange?.(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              handleSubmit();
            }
          }}
        />
        <div className="action-row" style={{ justifyContent: 'space-between' }}>
          <span className="meta-mono">Ctrl + Enter</span>
          <button type="button" className="btn btn-primary" onClick={handleSubmit} disabled={!input.trim()}>
            <Send size={13} aria-hidden="true" />
            <span>发送</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

export { GUIDE_TEXT };
