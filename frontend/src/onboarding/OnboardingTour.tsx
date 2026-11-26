import { CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, Sparkles, X } from 'lucide-react';
import { NavTab } from '../types';
import { ONBOARDING_STEPS } from './onboardingSteps';
import './onboarding.css';

interface SpotRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** 分割线调宽专用的箭头胶囊：从侧边指向高亮的分割线 */
function SplitterArrowHint({ spot }: { spot: SpotRect }) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pillWidth = 190;
  const placeRight = spot.left + spot.width + 14 + pillWidth <= vw - 8;
  const top = Math.max(12, Math.min(spot.top + spot.height / 2 - 16, vh - 48));
  const left = placeRight
    ? spot.left + spot.width + 14
    : Math.max(8, spot.left - 14 - pillWidth);
  return (
    <div
      className={`tour-arrow-hint ${placeRight ? 'is-right' : 'is-left'}`}
      style={{ top, left }}
    >
      {placeRight ? <ArrowLeft size={14} aria-hidden="true" /> : <ArrowRight size={14} aria-hidden="true" />}
      <span>拖动调宽 · 双击均分</span>
    </div>
  );
}

export interface OnboardingTourProps {
  open: boolean;
  activeTab: NavTab;
  onNavigateTab: (tab: NavTab) => void;
  onSkip: () => void;
  onFinish: (choice: 'edit' | 'models') => void;
}

/** 跨 Tab 的 spotlight 新手引导：只做视觉高亮，不拦截页面操作 */
export function OnboardingTour({ open, activeTab, onNavigateTab, onSkip, onFinish }: OnboardingTourProps) {
  const [index, setIndex] = useState(0);
  const [spot, setSpot] = useState<SpotRect | null>(null);
  const [cardSize, setCardSize] = useState({ width: 340, height: 200 });
  const cardRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const step = ONBOARDING_STEPS[index];

  const clearAnchor = () => {
    anchorRef.current?.classList.remove('is-tour-anchor');
    anchorRef.current = null;
  };

  useEffect(() => {
    if (!open) return;
    setIndex(0);
    setSpot(null);
    clearAnchor();
  }, [open]);

  // 定位当前步骤目标：先切 Tab，再等目标挂载后量取位置
  useEffect(() => {
    if (!open) return;
    const current = ONBOARDING_STEPS[index];
    if (!current?.target) {
      clearAnchor();
      setSpot(null);
      return;
    }
    if (current.tab && current.tab !== activeTab) {
      onNavigateTab(current.tab);
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let timer: number | undefined;
    const locate = () => {
      if (cancelled) return;
      const el = document.querySelector<HTMLElement>(current.target as string);
      if (!el) {
        attempts += 1;
        if (attempts <= 12) timer = window.setTimeout(locate, 100);
        else setSpot(null);
        return;
      }
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (anchorRef.current !== el) {
        clearAnchor();
        el.classList.add('is-tour-anchor');
        anchorRef.current = el;
      }
      timer = window.setTimeout(() => {
        if (cancelled) return;
        const rect = el.getBoundingClientRect();
        setSpot({ top: rect.top, left: rect.left, width: rect.width, height: rect.height });
      }, 80);
    };
    locate();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      clearAnchor();
    };
  }, [open, index, activeTab, onNavigateTab]);

  // 页面滚动或窗口变化时跟随目标
  useEffect(() => {
    if (!open || !spot) return;
    const current = ONBOARDING_STEPS[index];
    if (!current?.target) return;
    const update = () => {
      const el = document.querySelector<HTMLElement>(current.target as string);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setSpot({ top: rect.top, left: rect.left, width: rect.width, height: rect.height });
    };
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, index, spot]);

  useLayoutEffect(() => {
    if (!open || !cardRef.current) return;
    const width = cardRef.current.offsetWidth;
    const height = cardRef.current.offsetHeight;
    setCardSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  }, [open, index, activeTab, spot]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onSkip();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setIndex((i) => Math.min(i + 1, ONBOARDING_STEPS.length - 1));
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setIndex((i) => Math.max(i - 1, 0));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onSkip]);

  const cardStyle = useMemo<CSSProperties>(() => {
    if (!spot) {
      return {
        position: 'fixed',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        width: `min(360px, calc(100vw - 24px))`,
      };
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(340, vw - 24);
    const gap = 16;
    const margin = 12;
    const left = Math.max(
      margin,
      Math.min(spot.left + spot.width / 2 - width / 2, vw - width - margin),
    );
    const belowTop = spot.top + spot.height + gap;
    const aboveTop = spot.top - gap - cardSize.height;
    const preferAbove = ONBOARDING_STEPS[index]?.placement === 'top';
    let top: number;
    if (preferAbove && aboveTop > margin) top = aboveTop;
    else if (belowTop + cardSize.height <= vh - margin) top = belowTop;
    else if (aboveTop > margin) top = aboveTop;
    else top = Math.max(margin, vh - cardSize.height - margin);
    return { position: 'fixed', top, left, width };
  }, [spot, cardSize, index]);

  if (!open || !step) return null;

  const isFinal = Boolean(step.final);
  const isCenter = !spot;

  return createPortal(
    <div className="tour-layer" role="dialog" aria-modal="true" aria-label="新手引导">
      {spot ? (
        <div
          className="tour-spotlight"
          style={{
            top: spot.top - 8,
            left: spot.left - 8,
            width: spot.width + 16,
            height: spot.height + 16,
          }}
        />
      ) : null}

      {spot && step.annotate === 'splitter' ? <SplitterArrowHint spot={spot} /> : null}

      <div ref={cardRef} className={`tour-card ${isCenter ? 'is-center' : ''}`} style={cardStyle}>
        <div className="tour-card-head">
          <span className="tour-kicker">
            <Sparkles size={13} aria-hidden="true" />
            {isFinal ? '指引完成' : `第 ${index + 1} / ${ONBOARDING_STEPS.length} 步`}
          </span>
          <button type="button" className="tour-close" aria-label="退出引导" onClick={onSkip}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <h3 className="tour-title">{step.title}</h3>
        <p className="tour-body">{step.body}</p>
        <div className="tour-actions">
          {isFinal ? (
            <>
              <button type="button" className="btn btn-ghost" onClick={() => onFinish('models')}>
                先配置模型
              </button>
              <button type="button" className="btn btn-primary" onClick={() => onFinish('edit')}>
                开始编辑我的简历
              </button>
            </>
          ) : (
            <>
              <button type="button" className="tour-skip" onClick={onSkip}>
                跳过引导
              </button>
              <div className="tour-nav">
                {index > 0 ? (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setIndex((i) => Math.max(i - 1, 0))}
                  >
                    <ChevronLeft size={14} aria-hidden="true" />
                    上一步
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setIndex((i) => Math.min(i + 1, ONBOARDING_STEPS.length - 1))}
                >
                  {index === 0 ? '开始' : '下一步'}
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
