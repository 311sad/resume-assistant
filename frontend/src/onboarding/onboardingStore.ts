const OFFERED_KEY = 'offerspec_onboarding_offered_v1';

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return true;
  }
}

function writeFlag(key: string): void {
  try {
    window.localStorage.setItem(key, '1');
  } catch {
    // 隐私模式写入失败时按已展示处理，避免每次进入都弹
  }
}

/** 本浏览器是否已经弹过「是否开始引导」 */
export function hasOnboardingBeenOffered(): boolean {
  return readFlag(OFFERED_KEY);
}

export function markOnboardingOffered(): void {
  writeFlag(OFFERED_KEY);
}
