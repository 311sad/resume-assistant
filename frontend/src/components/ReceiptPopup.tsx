import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

interface ReceiptPopupProps {
  message: string;
  token?: number;
  onClose: () => void;
}

/** 回执弹窗：统一浮层展示，4 秒后自动消失（不展示倒计时） */
export function ReceiptPopup({ message, token, onClose }: ReceiptPopupProps) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => closeRef.current(), 4000);
    return () => window.clearTimeout(timer);
  }, [message, token]);

  if (!message) return null;
  return (
    <div className="receipt-popup" role="status" aria-live="polite" key={token}>
      <p className="receipt-popup-text">{message}</p>
      <button type="button" className="receipt-popup-close" aria-label="关闭回执" onClick={onClose}>
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
