import { Sparkles, X } from 'lucide-react';
import './onboarding.css';

export interface OnboardingOfferDialogProps {
  onStart: () => void;
  onDismiss: () => void;
}

/** 首次进入确认框：与 AI 对话完全独立，用户点确认后才开始引导 */
export function OnboardingOfferDialog({ onStart, onDismiss }: OnboardingOfferDialogProps) {
  return (
    <div className="modal-scrim tour-modal" role="dialog" aria-modal="true" aria-label="新手引导">
      <div className="modal-dialog tour-dialog">
        <div className="modal-header">
          <strong>要不要先花一分钟熟悉一下？</strong>
          <button type="button" className="btn btn-ghost btn-icon-only" aria-label="关闭" onClick={onDismiss}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body">
          <p className="tour-dialog-lead">
            跟着指引走一遍，能更快知道从哪里开始。引导会用示例数据演示，不会改动你的真实记录。
          </p>
          <p className="tour-dialog-hint">
            途中随时可以跳过；之后也能在右侧 AI 助手的「指南」里重温。
          </p>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onDismiss}>
            先自己逛逛
          </button>
          <button type="button" className="btn btn-primary" onClick={onStart}>
            <Sparkles size={14} aria-hidden="true" />
            开始引导
          </button>
        </div>
      </div>
    </div>
  );
}

export interface GuideReplayDialogProps {
  open: boolean;
  onReplay: () => void;
  onTextGuide: () => void;
  onClose: () => void;
}

/** AI 助手「指南」入口：弹独立对话框询问是否重温，而不是往聊天里塞消息 */
export function GuideReplayDialog({ open, onReplay, onTextGuide, onClose }: GuideReplayDialogProps) {
  if (!open) return null;
  return (
    <div className="modal-scrim tour-modal" role="dialog" aria-modal="true" aria-label="重温引导">
      <div className="modal-dialog tour-dialog">
        <div className="modal-header">
          <strong>要不要重温一遍引导教程？</strong>
          <button type="button" className="btn btn-ghost btn-icon-only" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body">
          <p className="tour-dialog-lead">
            会带你快速过一遍：求职画像 → 简历编辑与诊断 → 知识资产 → 模拟面试 → 复盘批改 → 错题本，以及右上角的数据面切换。
          </p>
          <p className="tour-dialog-hint">也可以只让助手发一份文字版操作指引。</p>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onTextGuide}>
            看文字版指南
          </button>
          <button type="button" className="btn btn-primary" onClick={onReplay}>
            <Sparkles size={14} aria-hidden="true" />
            重新引导
          </button>
        </div>
      </div>
    </div>
  );
}
