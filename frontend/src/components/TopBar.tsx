import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Copy,
  Download,
  Fingerprint,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  SlidersHorizontal,
  User,
} from 'lucide-react';
import { CareerStage, NavTab, UserPersona } from '../types';

interface TopBarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  persona: UserPersona;
  onUpdatePersona: (next: UserPersona) => void;
  mistakeCount: number;
  clientId: string;
  onResetClientId: () => void;
  onExportWorkspace: () => void;
  copilotOpen: boolean;
  onToggleCopilot: () => void;
  onOpenModelConfig: () => void;
}

const NAV_ITEMS: { id: NavTab; label: string }[] = [
  { id: 'resume', label: '简历工作台' },
  { id: 'knowledge', label: '知识资产' },
  { id: 'interview', label: '模拟面试' },
  { id: 'evaluation', label: '复盘批改' },
  { id: 'mistakes', label: '错题本' },
];

const STAGES: CareerStage[] = ['日常实习', '暑期实习', '校招正式批'];

type OpenMenu = 'persona' | 'workspace' | null;

export function TopBar({
  activeTab,
  onSelectTab,
  persona,
  onUpdatePersona,
  mistakeCount,
  clientId,
  onResetClientId,
  onExportWorkspace,
  copilotOpen,
  onToggleCopilot,
  onOpenModelConfig,
}: TopBarProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [copyNotice, setCopyNotice] = useState('');
  const menusRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const tabBtnRefs = useRef<Partial<Record<NavTab, HTMLButtonElement | null>>>({});
  const [sliderStyle, setSliderStyle] = useState({ left: 0, width: 0, ready: false });

  useLayoutEffect(() => {
    const syncSlider = () => {
      const btn = tabBtnRefs.current[activeTab];
      if (!btn) return;
      setSliderStyle({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
    };
    syncSlider();
    const navEl = navRef.current;
    if (!navEl) return;
    const ro = new ResizeObserver(syncSlider);
    ro.observe(navEl);
    return () => ro.disconnect();
  }, [activeTab, mistakeCount]);

  useEffect(() => {
    if (!openMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menusRef.current && !menusRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenu]);

  const toggleMenu = (target: Exclude<OpenMenu, null>) => {
    setCopyNotice('');
    setOpenMenu((prev) => (prev === target ? null : target));
  };

  const copyClientId = async () => {
    try {
      await navigator.clipboard.writeText(clientId);
      setCopyNotice('已复制到剪贴板');
    } catch {
      setCopyNotice('剪贴板不可用，请手动复制');
    }
  };

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="brand-btn"
          aria-label="OfferSpec 首页"
          onClick={() => onSelectTab('resume')}
        >
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">OfferSpec</span>
        </button>

        <nav ref={navRef} className="nav-tabs" aria-label="主功能导航">
          <span
            className="nav-pill-slider"
            style={{
              left: `${sliderStyle.left}px`,
              width: `${sliderStyle.width}px`,
              opacity: sliderStyle.ready ? 1 : 0,
            }}
            aria-hidden="true"
          />
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              ref={(el) => {
                tabBtnRefs.current[item.id] = el;
              }}
              type="button"
              className={`nav-tab ${activeTab === item.id ? 'is-active' : ''}`}
              onClick={() => onSelectTab(item.id)}
            >
              <span>{item.label}</span>
              {item.id === 'mistakes' && mistakeCount > 0 ? (
                <span className="nav-count">{mistakeCount}</span>
              ) : null}
            </button>
          ))}
        </nav>
      </div>

      <div className="topbar-right" ref={menusRef}>
        <div className="persona-wrap">
          <button
            type="button"
            className="persona-pill"
            onClick={() => toggleMenu('persona')}
            aria-expanded={openMenu === 'persona'}
          >
            <User size={14} aria-hidden="true" />
            {persona.configured ? (
              <>
                <span className="persona-role-text">{persona.targetRole}</span>
                <span className="sep">/</span>
                <span>{persona.stage}</span>
              </>
            ) : (
              <span>求职画像</span>
            )}
          </button>

          {openMenu === 'persona' ? (
            <div className="popover-panel" role="dialog" aria-label="用户画像配置">
              <div className="list-head" style={{ marginBottom: 0 }}>
                <span className="list-head-title">求职画像</span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    onUpdatePersona({
                      configured: false,
                      targetRole: 'AI Agent 开发',
                      stage: '日常实习',
                      backgroundNote: '',
                    });
                    setOpenMenu(null);
                  }}
                >
                  重置
                </button>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="persona-role">
                  目标岗位
                </label>
                <input
                  id="persona-role"
                  className="input"
                  value={persona.targetRole}
                  onChange={(e) =>
                    onUpdatePersona({
                      ...persona,
                      configured: true,
                      targetRole: e.target.value,
                    })
                  }
                />
              </div>

              <div className="field-group">
                <span className="field-label">求职阶段</span>
                <div className="segmented">
                  {STAGES.map((stage) => (
                    <button
                      key={stage}
                      type="button"
                      className={`seg-item ${persona.configured && persona.stage === stage ? 'is-active' : ''}`}
                      onClick={() =>
                        onUpdatePersona({
                          ...persona,
                          configured: true,
                          stage,
                        })
                      }
                    >
                      {stage}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="persona-bg">
                  背景补充
                </label>
                <input
                  id="persona-bg"
                  className="input"
                  value={persona.backgroundNote}
                  placeholder="年级、有无实习经历等"
                  onChange={(e) =>
                    onUpdatePersona({
                      ...persona,
                      configured: true,
                      backgroundNote: e.target.value,
                    })
                  }
                />
              </div>

              <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-primary" onClick={() => setOpenMenu(null)}>
                  完成
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="persona-wrap">
          <button
            type="button"
            className="btn btn-ghost btn-icon-only"
            onClick={() => toggleMenu('workspace')}
            aria-expanded={openMenu === 'workspace'}
            aria-label="工作区数据与身份"
            title="工作区数据"
          >
            <Fingerprint size={15} aria-hidden="true" />
          </button>

          {openMenu === 'workspace' ? (
            <div className="popover-panel" role="dialog" aria-label="工作区数据">
              <div className="list-head" style={{ marginBottom: 0 }}>
                <span className="list-head-title">工作区</span>
                <button type="button" className="btn btn-ghost" onClick={() => setOpenMenu(null)}>
                  关闭
                </button>
              </div>

              <div className="kv-line">
                <span className="kv-key">工作区 ID</span>
                <span className="meta-mono" style={{ wordBreak: 'break-all' }}>
                  {clientId}
                </span>
              </div>

              {copyNotice ? <div className="meta-mono">{copyNotice}</div> : null}

              <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn" onClick={copyClientId}>
                  <Copy size={14} aria-hidden="true" />
                  <span>复制 ID</span>
                </button>
                <button type="button" className="btn" onClick={onExportWorkspace}>
                  <Download size={14} aria-hidden="true" />
                  <span>导出数据</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    onResetClientId();
                    setCopyNotice('已换发新 ID');
                  }}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  <span>重置</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <button type="button" className="btn btn-ghost" onClick={onOpenModelConfig}>
          <SlidersHorizontal size={14} aria-hidden="true" />
          <span className="topbar-btn-label">模型配置</span>
        </button>

        <button
          type="button"
          className="btn btn-ghost btn-icon-only"
          aria-label={copilotOpen ? '收起面试助手' : '展开面试助手'}
          aria-pressed={copilotOpen}
          onClick={onToggleCopilot}
        >
          {copilotOpen ? <PanelRightClose size={16} aria-hidden="true" /> : <PanelRightOpen size={16} aria-hidden="true" />}
        </button>
      </div>
    </header>
  );
}
