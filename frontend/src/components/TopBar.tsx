import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Fingerprint,
  KeyRound,
  Moon,
  Sun,
  SunMoon,
  User,
} from 'lucide-react';
import { CareerStage, NavTab, UserPersona } from '../types';
import { ThemePreference } from '../stores/theme';
import { WorkspaceDataMode } from '../stores/workspace';

interface TopBarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  persona: UserPersona;
  onUpdatePersona: (next: UserPersona) => void;
  mistakeCount: number;
  clientId: string;
  onResetClientId: () => void;
  onExportWorkspace: () => void;
  /** 清除当前「使用」模式的本地缓存（模型配置与 API Key 保留） */
  onResetWorkspaceData: () => void;
  /** 把「示例」模式重置回内置快照 */
  onResetDemoData: () => void;
  onOpenModelConfig: () => void;
  /** 数据面：demo 展示内置示例记录，usage 展示本机真实记录 */
  dataMode: WorkspaceDataMode;
  onToggleDataMode: () => void;
  themePref: ThemePreference;
  onCycleTheme: () => void;
}

const NAV_ITEMS: { id: NavTab; label: string }[] = [
  { id: 'resume', label: '简历工作台' },
  { id: 'knowledge', label: '知识资产' },
  { id: 'interview', label: '模拟面试' },
  { id: 'evaluation', label: '复盘批改' },
  { id: 'mistakes', label: '错题本' },
];

const STAGES: CareerStage[] = ['日常实习', '暑期实习', '校招正式批'];

export function TopBar({
  activeTab,
  onSelectTab,
  persona,
  onUpdatePersona,
  mistakeCount,
  clientId,
  onResetClientId,
  onExportWorkspace,
  onResetWorkspaceData,
  onResetDemoData,
  onOpenModelConfig,
  dataMode,
  onToggleDataMode,
  themePref,
  onCycleTheme,
}: TopBarProps) {
  const [panelOpen, setPanelOpen] = useState(false);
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
    if (!panelOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menusRef.current && !menusRef.current.contains(e.target as Node)) {
        setPanelOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPanelOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [panelOpen]);

  const copyClientId = async () => {
    try {
      await navigator.clipboard.writeText(clientId);
      setCopyNotice('已复制到剪贴板');
    } catch {
      setCopyNotice('剪贴板不可用，请手动复制');
    }
  };

  const isUsageData = dataMode === 'usage';

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="brand-btn"
          aria-label="Vernier 首页"
          onClick={() => onSelectTab('resume')}
        >
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 64 64" fill="none" width="24" height="24">
              <defs>
                <linearGradient id="vn-ring-outer" x1="12" y1="8" x2="52" y2="56" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#c4cbff" />
                  <stop offset="55%" stopColor="#9fa8f8" />
                  <stop offset="100%" stopColor="#6c76d8" />
                </linearGradient>
                <linearGradient id="vn-ring-mid" x1="16" y1="14" x2="48" y2="50" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#d8dff2" stopOpacity="0.72" />
                  <stop offset="100%" stopColor="#818ca6" stopOpacity="0.38" />
                </linearGradient>
                <linearGradient id="vn-needle-light" x1="32" y1="4" x2="32" y2="60" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#ffffff" />
                  <stop offset="50%" stopColor="#dce3f7" />
                  <stop offset="100%" stopColor="#ffffff" />
                </linearGradient>
                <radialGradient id="vn-core-glow" cx="32" cy="32" r="10" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#f5c48c" stopOpacity="0.9" />
                  <stop offset="50%" stopColor="#f3bd82" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#f3bd82" stopOpacity="0" />
                </radialGradient>
              </defs>
              <path d="M 38.34 8.34 A 24.5 24.5 0 0 1 38.34 55.66" stroke="url(#vn-ring-outer)" strokeWidth="3.5" />
              <path d="M 25.66 55.66 A 24.5 24.5 0 0 1 25.66 8.34" stroke="url(#vn-ring-outer)" strokeWidth="3.5" />
              <path d="M 37.99 15.56 A 17.5 17.5 0 0 1 37.99 48.44" stroke="url(#vn-ring-mid)" strokeWidth="2.8" />
              <path d="M 26.01 48.44 A 17.5 17.5 0 0 1 26.01 15.56" stroke="url(#vn-ring-mid)" strokeWidth="2.8" />
              <path d="M 37.25 22.91 A 10.5 10.5 0 0 1 37.25 41.09" stroke="#cfd7ec" strokeOpacity="0.72" strokeWidth="2.3" />
              <path d="M 26.75 41.09 A 10.5 10.5 0 0 1 26.75 22.91" stroke="#cfd7ec" strokeOpacity="0.72" strokeWidth="2.3" />
              <path d="M 32 4 L 28.6 25.2 L 32 27.6 Z" fill="url(#vn-needle-light)" />
              <path d="M 32 4 L 35.4 25.2 L 32 27.6 Z" fill="#828da8" />
              <path d="M 32 60 L 28.6 38.8 L 32 36.4 Z" fill="url(#vn-needle-light)" />
              <path d="M 32 60 L 35.4 38.8 L 32 36.4 Z" fill="#828da8" />
              <circle cx="32" cy="32" r="9.5" fill="url(#vn-core-glow)" />
              <circle cx="32" cy="32" r="3.6" fill="#f5c48c" />
              <circle cx="31.2" cy="31.1" r="1.2" fill="#fff5e6" fillOpacity="0.85" />
            </svg>
          </span>
          <span className="brand-name">Vernier</span>
        </button>
      </div>

      <div className="topbar-center">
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
            data-tour="persona"
            onClick={() => {
              setCopyNotice('');
              setPanelOpen((prev) => !prev);
            }}
            aria-expanded={panelOpen}
          >
            <User size={16} aria-hidden="true" />
            {persona.configured ? (
              <>
                {persona.targetRole.trim() ? (
                  <>
                    <span className="persona-role-text">{persona.targetRole}</span>
                    <span className="sep">/</span>
                  </>
                ) : null}
                <span>{persona.stage}</span>
              </>
            ) : (
              <span>求职画像</span>
            )}
          </button>

          {panelOpen ? (
            <div className="popover-panel" role="dialog" aria-label="用户画像与工作区">
              <div className="list-head" style={{ marginBottom: 0 }}>
                <span className="list-head-title">求职画像</span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    onUpdatePersona({
                      configured: false,
                      targetRole: '',
                      stage: '日常实习',
                      backgroundNote: '',
                    });
                    setPanelOpen(false);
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
                  placeholder="如：AI Agent 开发 / 后端研发"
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

              <div className="panel-foot" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-primary" onClick={() => setPanelOpen(false)}>
                  完成
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* 三态主题切换：深色 → 浅色 → 跟随系统 */}
        <button
          type="button"
          className="btn btn-ghost btn-icon-only theme-toggle-btn"
          onClick={onCycleTheme}
          aria-label={
            themePref === 'dark'
              ? '当前深色主题，点击切换到浅色主题'
              : themePref === 'light'
                ? '当前浅色主题，点击切换到昼夜自动'
                : '当前昼夜自动（07:00-19:00 浅色），点击切换到深色主题'
          }
          title={
            themePref === 'dark'
              ? '深色主题 · 点击切换浅色'
              : themePref === 'light'
                ? '浅色主题 · 点击切换昼夜自动'
                : '昼夜自动（07:00-19:00 浅色）· 点击切换深色'
          }
        >
          {themePref === 'light' ? (
            <Sun size={16} aria-hidden="true" />
          ) : themePref === 'auto' ? (
            <SunMoon size={16} aria-hidden="true" />
          ) : (
            <Moon size={16} aria-hidden="true" />
          )}
        </button>

        {/* 数据面开关：全指纹亮起=我的真实记录，暗态=内置示例记录 */}
        <button
          type="button"
          className={`btn btn-ghost btn-icon-only fingerprint-btn ${isUsageData ? 'is-active' : 'is-demo'}`}
          data-tour="fingerprint"
          onClick={onToggleDataMode}
          aria-pressed={isUsageData}
          aria-label={isUsageData ? '切到示例记录' : '切到我的使用记录'}
          title={isUsageData ? '使用模式 · 点击切回示例记录' : '示例模式 · 点击切到我的使用记录'}
        >
          <Fingerprint size={17} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="btn btn-ghost"
          onClick={onOpenModelConfig}
          aria-label="模型配置"
          title="配置模型与 API Key"
        >
          <KeyRound size={16} aria-hidden="true" />
          <span className="topbar-btn-label">模型配置</span>
        </button>
      </div>
    </header>
  );
}
