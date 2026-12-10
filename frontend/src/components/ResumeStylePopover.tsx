import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Download, FileDown, FileText, LayoutTemplate } from 'lucide-react';
import {
  RESUME_TEMPLATES,
  ResumeDensity,
  ResumePaperMode,
  ResumeStylePrefs,
  ResumeTemplateId,
  getResumeTemplateMeta,
} from '../domain/resumeTemplates';

interface PopoverCoords {
  top: number;
  left: number;
  minWidth?: number;
}

function computeAnchoredCoords(trigger: HTMLElement, panelWidth: number, panelMaxH = 360): PopoverCoords {
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 10;

  let left = rect.right - panelWidth;
  if (left < margin) left = Math.max(margin, rect.left);
  if (left + panelWidth > vw - margin) left = Math.max(margin, vw - panelWidth - margin);

  const spaceBelow = vh - rect.bottom - margin;
  const top =
    spaceBelow >= 200 || spaceBelow >= rect.top
      ? rect.bottom + 6
      : Math.max(margin, rect.top - Math.min(panelMaxH, rect.top - margin) - 6);

  return { top, left };
}

function useDismissablePopover(open: boolean, onClose: () => void, refs: Array<React.RefObject<HTMLElement | null>>) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (refs.some((r) => r.current?.contains(target))) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose, refs]);
}

function TemplateWireframe({ id }: { id: ResumeTemplateId }) {
  return (
    <span className={`tpl-wireframe is-${id}`} aria-hidden="true">
      <span className="tpl-wf-head" />
      <span className="tpl-wf-sec">
        <span className="tpl-wf-title" />
        <span className="tpl-wf-lines" />
      </span>
      <span className="tpl-wf-sec">
        <span className="tpl-wf-title" />
        <span className="tpl-wf-lines" />
      </span>
    </span>
  );
}

interface ResumeStylePopoverProps {
  prefs: ResumeStylePrefs;
  onChange: (next: ResumeStylePrefs) => void;
  disabled?: boolean;
}

export function ResumeStylePopover({ prefs, onChange, disabled = false }: ResumeStylePopoverProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), []);
  useDismissablePopover(open, close, [triggerRef, panelRef]);

  const updatePos = useCallback(() => {
    if (!triggerRef.current) return;
    setCoords(computeAnchoredCoords(triggerRef.current, 248, 360));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', updatePos, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', updatePos, true);
    };
  }, [open, updatePos]);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const activeMeta = getResumeTemplateMeta(prefs.template);
  const hasTweaks = prefs.density === 'compact' || prefs.paper === 'white';

  const setTemplate = (template: ResumeTemplateId) => onChange({ ...prefs, template });
  const setDensity = (density: ResumeDensity) => onChange({ ...prefs, density });
  const setPaper = (paper: ResumePaperMode) => onChange({ ...prefs, paper });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-compact btn-ghost sheet-style-trigger ${open ? 'is-open' : ''}`}
        disabled={disabled}
        data-tour="resume-style"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`简历模板：${activeMeta.name}`}
        onClick={() => setOpen((v) => !v)}
      >
        <LayoutTemplate size={13} aria-hidden="true" />
        <span className="sheet-style-trigger-label">{activeMeta.shortName}</span>
        {hasTweaks ? <span className="sheet-style-dot" aria-hidden="true" /> : null}
        <ChevronDown size={11} className="sheet-style-caret" aria-hidden="true" />
      </button>

      {open && coords
        ? createPortal(
            <div
              ref={panelRef}
              className="sheet-style-popover"
              role="dialog"
              aria-label="简历模板与纸面设置"
              style={{ top: coords.top, left: coords.left }}
            >
              <div className="sheet-style-list" role="radiogroup" aria-label="预设模板">
                {RESUME_TEMPLATES.map((tpl) => {
                  const selected = prefs.template === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`sheet-style-option ${selected ? 'is-selected' : ''}`}
                      onClick={() => setTemplate(tpl.id)}
                    >
                      <TemplateWireframe id={tpl.id} />
                      <span className="sheet-style-option-name">{tpl.name}</span>
                      {selected ? <Check size={13} className="sheet-style-check" aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>

              <div className="sheet-style-divider" />

              <div className="sheet-style-controls">
                <div className="sheet-style-row">
                  <span className="sheet-style-key">密度</span>
                  <div className="sheet-style-seg" role="radiogroup" aria-label="排版密度">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={prefs.density === 'standard'}
                      className={`sheet-style-seg-btn ${prefs.density === 'standard' ? 'is-active' : ''}`}
                      onClick={() => setDensity('standard')}
                    >
                      标准
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={prefs.density === 'compact'}
                      className={`sheet-style-seg-btn ${prefs.density === 'compact' ? 'is-active' : ''}`}
                      onClick={() => setDensity('compact')}
                    >
                      紧凑
                    </button>
                  </div>
                </div>

                <div className="sheet-style-row">
                  <span className="sheet-style-key">纸面</span>
                  <div className="sheet-style-seg" role="radiogroup" aria-label="纸面模式">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={prefs.paper === 'auto'}
                      className={`sheet-style-seg-btn ${prefs.paper === 'auto' ? 'is-active' : ''}`}
                      onClick={() => setPaper('auto')}
                    >
                      跟随主题
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={prefs.paper === 'white'}
                      className={`sheet-style-seg-btn ${prefs.paper === 'white' ? 'is-active' : ''}`}
                      onClick={() => setPaper('white')}
                    >
                      白纸 A4
                    </button>
                  </div>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

interface ResumeExportMenuProps {
  disabled?: boolean;
  onExportPdf: () => void;
  onExportMarkdown: () => void;
}

export function ResumeExportMenu({
  disabled = false,
  onExportPdf,
  onExportMarkdown,
}: ResumeExportMenuProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), []);
  useDismissablePopover(open, close, [triggerRef, panelRef]);

  const updatePos = useCallback(() => {
    if (!triggerRef.current) return;
    setCoords(computeAnchoredCoords(triggerRef.current, 168, 120));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', updatePos, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', updatePos, true);
    };
  }, [open, updatePos]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-compact btn-ghost sheet-export-trigger ${open ? 'is-open' : ''}`}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title="导出 PDF 或 Markdown"
        onClick={() => setOpen((v) => !v)}
      >
        <Download size={13} aria-hidden="true" />
        <span>导出</span>
        <ChevronDown size={11} className="sheet-style-caret" aria-hidden="true" />
      </button>

      {open && coords
        ? createPortal(
            <div
              ref={panelRef}
              className="sheet-export-menu"
              role="menu"
              aria-label="导出格式"
              style={{ top: coords.top, left: coords.left }}
            >
              <button
                type="button"
                role="menuitem"
                className="sheet-export-item"
                onClick={() => {
                  setOpen(false);
                  onExportPdf();
                }}
              >
                <FileDown size={13} aria-hidden="true" />
                <span>导出 PDF</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="sheet-export-item"
                onClick={() => {
                  setOpen(false);
                  onExportMarkdown();
                }}
              >
                <FileText size={13} aria-hidden="true" />
                <span>导出 Markdown</span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
