import { AlertTriangle, X } from 'lucide-react';

interface PlaceholderGuardDialogProps {
  count: number;
  snippets: string[];
  actionLabel: string;
  onCancel: () => void;
  onProceed: () => void;
}

export function PlaceholderGuardDialog({
  count,
  snippets,
  actionLabel,
  onCancel,
  onProceed,
}: PlaceholderGuardDialogProps) {
  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="正文仍有待补充占位"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="modal-dialog placeholder-guard-dialog" style={{ width: 'min(560px, 100%)' }}>
        <div className="modal-header">
          <span className="list-head-title placeholder-guard-title">
            <AlertTriangle size={15} aria-hidden="true" />
            正文仍有待补充占位
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-icon-only"
            aria-label="关闭提示"
            onClick={onCancel}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body placeholder-guard-body">
          <p>
            当前简历正文还有 <strong>{count}</strong> 处「待补充真实数值」占位（含方括号写法），
            {'执行「'}
            {actionLabel}
            {'」后可能被误当作正式内容。'}
          </p>
          {snippets.length > 0 ? (
            <ul className="placeholder-guard-list">
              {snippets.map((snippet) => (
                <li key={snippet}>{snippet}</li>
              ))}
            </ul>
          ) : null}
          <p className="meta-mono">建议先在左侧模块里替换为真实数据；若只是草稿流转，也可以继续执行。</p>
        </div>

        <div className="modal-footer">
          <span />
          <div className="action-row">
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              返回修改
            </button>
            <button type="button" className="btn btn-primary" onClick={onProceed}>
              仍然{actionLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}