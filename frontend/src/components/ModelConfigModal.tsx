import { useEffect, useState } from 'react';
import { Eye, KeyRound, ShieldOff, X } from 'lucide-react';
import { ModelConfigMap, ModelStageKey } from '../types';

interface ModelConfigModalProps {
  open: boolean;
  config: ModelConfigMap;
  onSave: (next: ModelConfigMap) => void;
  onClearStoredKeys: () => void;
  onClose: () => void;
}

const STAGE_META: { key: ModelStageKey; label: string; tag: string }[] = [
  { key: 'default', label: '全局默认', tag: '兜底' },
  { key: 'vision_ocr', label: '多模态视觉', tag: '扫描件转 MD' },
  { key: 'resume_analysis', label: '简历与面经分析', tag: 'JSON' },
  { key: 'interviewer', label: '模拟面试官', tag: '出题与追问' },
  { key: 'evaluator', label: '逐题批改', tag: '评判' },
  { key: 'copilot', label: '常驻助手', tag: '流式' },
  { key: 'embedding', label: '向量化', tag: 'Embedding' },
];

export function ModelConfigModal({
  open,
  config,
  onSave,
  onClearStoredKeys,
  onClose,
}: ModelConfigModalProps) {
  const [draft, setDraft] = useState<ModelConfigMap>(config);
  const [activeStage, setActiveStage] = useState<ModelStageKey>('vision_ocr');
  const [clearedCount, setClearedCount] = useState(0);

  useEffect(() => {
    if (!open) return;
    setDraft(config);
    setClearedCount(0);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, config, onClose]);

  if (!open) return null;

  const current = draft[activeStage];
  const storedKeySlots = Object.values(draft).filter((slot) => slot.apiKey.trim().length > 0).length;

  const updateCurrent = (patch: Partial<typeof current>) => {
    setDraft((prev) => ({
      ...prev,
      [activeStage]: { ...prev[activeStage], ...patch },
    }));
  };

  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="分阶段模型 API 配置"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-dialog">
        <div className="modal-header">
          <div className="toolbar-group">
            <KeyRound size={16} aria-hidden="true" />
            <span className="list-head-title">模型配置</span>
          </div>
          <button type="button" className="btn btn-ghost btn-icon-only" aria-label="关闭弹窗" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body">
          <div className="stage-config-grid">
            <div className="stage-nav" role="tablist" aria-label="模型阶段列表">
              {STAGE_META.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={activeStage === item.key}
                  className={`stage-nav-btn ${activeStage === item.key ? 'is-active' : ''}`}
                  onClick={() => setActiveStage(item.key)}
                >
                  <span>{item.label}</span>
                  {item.key === 'vision_ocr' ? <Eye size={13} aria-hidden="true" /> : null}
                </button>
              ))}
            </div>

            <div className="field-group" style={{ gap: 'var(--space-md)' }}>
              <div className="diff-entry-top">
                <span className="diff-section-name">
                  {STAGE_META.find((s) => s.key === activeStage)?.label}
                </span>
                <span className="chip chip-accent">
                  {STAGE_META.find((s) => s.key === activeStage)?.tag}
                </span>
              </div>

              {activeStage !== 'default' ? (
                <button
                  type="button"
                  className="toggle-btn"
                  style={{ paddingInline: 0, alignSelf: 'flex-start' }}
                  aria-pressed={current.enabledOverride}
                  onClick={() => updateCurrent({ enabledOverride: !current.enabledOverride })}
                >
                  <span className={`switch-track ${current.enabledOverride ? 'is-on' : ''}`}>
                    <span className="switch-thumb" />
                  </span>
                  <span>独立覆盖全局默认</span>
                </button>
              ) : null}

              <div className="field-group">
                <label className="field-label" htmlFor="cfg-base-url">
                  Base URL
                </label>
                <input
                  id="cfg-base-url"
                  className="input"
                  value={current.baseUrl}
                  disabled={activeStage !== 'default' && !current.enabledOverride}
                  onChange={(e) => updateCurrent({ baseUrl: e.target.value })}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="cfg-model">
                  Model
                </label>
                <input
                  id="cfg-model"
                  className="input"
                  value={current.model}
                  disabled={activeStage !== 'default' && !current.enabledOverride}
                  onChange={(e) => updateCurrent({ model: e.target.value })}
                />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="cfg-api-key">
                  API Key
                </label>
                <input
                  id="cfg-api-key"
                  type="password"
                  className="input"
                  placeholder="留空走服务端默认配置；填写仅存本机浏览器"
                  value={current.apiKey}
                  disabled={activeStage !== 'default' && !current.enabledOverride}
                  onChange={(e) => updateCurrent({ apiKey: e.target.value })}
                />
              </div>

              {activeStage !== 'embedding' ? (
                <div className="field-group">
                  <label className="field-label" htmlFor="cfg-temp">
                    Temperature ({current.temperature})
                  </label>
                  <input
                    id="cfg-temp"
                    type="range"
                    min="0"
                    max="1"
                    step="0.1"
                    value={current.temperature}
                    disabled={activeStage !== 'default' && !current.enabledOverride}
                    onChange={(e) => updateCurrent({ temperature: Number(e.target.value) })}
                  />
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <span className="meta-mono">
            {storedKeySlots > 0 ? `已在本机保存 ${storedKeySlots} 个 Key` : '未保存本机 Key'}
            {clearedCount > 0 ? ` · 已清除 ${clearedCount} 个` : ''}
          </span>
          <div className="action-row">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              取消
            </button>
            {storedKeySlots > 0 ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const next = Object.fromEntries(
                    Object.entries(draft).map(([key, slot]) => [key, { ...slot, apiKey: '' }]),
                  ) as ModelConfigMap;
                  setClearedCount(storedKeySlots);
                  setDraft(next);
                  onClearStoredKeys();
                }}
              >
                <ShieldOff size={14} aria-hidden="true" />
                <span>清除本机 Key</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                onSave(draft);
                onClose();
              }}
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
