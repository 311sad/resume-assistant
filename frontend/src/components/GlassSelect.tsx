import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Trash2 } from 'lucide-react';

export interface GlassSelectOption {
  value: string;
  label: string;
}

interface GlassSelectProps {
  value: string;
  options: GlassSelectOption[];
  onChange: (value: string) => void;
  onDeleteOption?: (value: string) => void;
  canDeleteOption?: (value: string) => boolean;
  placeholder?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  compact?: boolean;
  className?: string;
  style?: React.CSSProperties;
  footerAction?: { label: string; onClick: () => void };
}

interface MenuCoords {
  top: number;
  left: number;
  width: number;
}

export function GlassSelect({
  value,
  options,
  onChange,
  onDeleteOption,
  canDeleteOption,
  placeholder = '请选择',
  ariaLabel,
  ariaLabelledBy,
  compact = false,
  className = '',
  style,
  footerAction,
}: GlassSelectProps) {
  const [open, setOpen] = useState(false);
  const [confirmDeleteVal, setConfirmDeleteVal] = useState<string | null>(null);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const syncPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const minW = compact ? Math.max(rect.width, onDeleteOption ? 168 : 136) : rect.width;
    const maxLeft = Math.max(8, window.innerWidth - minW - 8);
    setCoords({
      top: rect.bottom + 6,
      left: Math.min(rect.left, maxLeft),
      width: minW,
    });
  }, [compact, onDeleteOption]);

  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
  }, [open, syncPosition]);

  useEffect(() => {
    if (!open) {
      setConfirmDeleteVal(null);
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onViewportChange = () => syncPosition();
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, syncPosition]);

  const current = options.find((o) => o.value === value) ?? null;

  const menuNode =
    open && coords
      ? createPortal(
          <div
            ref={menuRef}
            className={`skill-select-menu is-portal ${compact ? 'is-compact' : ''} is-open`}
            style={{
              top: coords.top,
              left: coords.left,
              width: coords.width,
            }}
            role="listbox"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
          >
            {options.map((opt) => {
              const selected = opt.value === value;
              const deletable = Boolean(onDeleteOption && (!canDeleteOption || canDeleteOption(opt.value)));
              const confirming = confirmDeleteVal === opt.value;
              return (
                <div
                  key={opt.value}
                  role="option"
                  aria-selected={selected}
                  className={`skill-select-option ${selected ? 'is-selected' : ''} ${deletable ? 'has-delete' : ''}`}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                >
                  <span className="skill-select-opt-label">{opt.label}</span>
                  <span className="skill-select-opt-right">
                    {selected && !confirming ? (
                      <Check size={13} className="skill-select-check" aria-hidden="true" />
                    ) : null}
                    {deletable ? (
                      <button
                        type="button"
                        className={`skill-select-del-btn ${confirming ? 'is-confirming' : ''}`}
                        aria-label={confirming ? `确认删除 ${opt.label}` : `删除 ${opt.label}`}
                        title={confirming ? '再次点击确认删除' : '删除此版本'}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (confirming) {
                            setConfirmDeleteVal(null);
                            onDeleteOption?.(opt.value);
                          } else {
                            setConfirmDeleteVal(opt.value);
                          }
                        }}
                      >
                        {confirming ? <span>确认</span> : <Trash2 size={12} aria-hidden="true" />}
                      </button>
                    ) : null}
                  </span>
                </div>
              );
            })}
            {footerAction ? (
              <button
                type="button"
                className="skill-select-action"
                onClick={() => {
                  setOpen(false);
                  footerAction.onClick();
                }}
              >
                {footerAction.label}
              </button>
            ) : null}
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      className={`skill-select ${compact ? 'is-compact' : ''} ${open ? 'is-open' : ''} ${className}`.trim()}
      style={style}
    >
      <button
        ref={triggerRef}
        type="button"
        className="skill-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="skill-select-value">{current ? current.label : placeholder}</span>
        <ChevronDown className="skill-select-caret" size={compact ? 13 : 15} aria-hidden="true" />
      </button>
      {menuNode}
    </div>
  );
}
