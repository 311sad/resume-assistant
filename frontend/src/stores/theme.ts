export type ThemePreference = 'dark' | 'light' | 'auto';
export type ResolvedTheme = 'dark' | 'light';

const STORAGE_KEY = 'vernier_theme_pref';
export const DAYLIGHT_START_HOUR = 7;
export const DAYLIGHT_END_HOUR = 19;

export function resolveDaylightTheme(now: Date = new Date()): ResolvedTheme {
  const hour = now.getHours();
  return hour >= DAYLIGHT_START_HOUR && hour < DAYLIGHT_END_HOUR ? 'light' : 'dark';
}

export function readThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'auto') return raw;
    // 兼容早期保存的 'system' 偏好，自动迁移为昼夜自动模式
    if (raw === 'system') return 'auto';
  } catch {
    // ignore storage errors
  }
  return 'light';
}

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'light' || pref === 'dark') return pref;
  return resolveDaylightTheme();
}

export function applyThemePreference(pref: ThemePreference): ResolvedTheme {
  try {
    window.localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // ignore storage errors
  }
  const resolved = resolveTheme(pref);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePref = pref;
  }
  return resolved;
}

export function nextThemePreference(pref: ThemePreference): ThemePreference {
  if (pref === 'dark') return 'light';
  if (pref === 'light') return 'auto';
  return 'dark';
}

export function subscribeAutoTheme(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  let lastResolved = resolveDaylightTheme();
  const check = () => {
    const current = resolveDaylightTheme();
    if (current !== lastResolved) {
      lastResolved = current;
      onChange();
    }
  };
  const timer = window.setInterval(check, 60_000);
  const onVisible = () => {
    if (document.visibilityState === 'visible') check();
  };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
