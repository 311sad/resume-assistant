const CLIENT_ID_KEY = 'offerspec_client_id_v1';
const MODEL_CONFIG_KEY = 'offerspec_model_config_v1';

function readItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeItem(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 隐私模式下写入失败不应阻断会话
  }
}

function removeItem(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 同上
  }
}

function randomId(): string {
  const cryptoObj = window.crypto as Crypto | undefined;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `cid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 演示级匿名工作区身份：仅用于数据归属，不构成安全边界 */
export function getOrCreateClientId(): string {
  const existing = readItem(CLIENT_ID_KEY);
  if (existing) return existing;
  const created = randomId();
  writeItem(CLIENT_ID_KEY, created);
  return created;
}

export function resetClientId(): string {
  const created = randomId();
  writeItem(CLIENT_ID_KEY, created);
  return created;
}

export const MODEL_CONFIG_STORAGE_KEY = MODEL_CONFIG_KEY;

export function readModelConfigRaw(): string | null {
  return readItem(MODEL_CONFIG_KEY);
}

export function writeModelConfigRaw(value: string): void {
  writeItem(MODEL_CONFIG_KEY, value);
}

export function clearModelConfigKeys(): void {
  const raw = readItem(MODEL_CONFIG_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, { apiKey?: string }>;
    for (const slot of Object.values(parsed)) {
      if (slot && typeof slot === 'object') slot.apiKey = '';
    }
    writeItem(MODEL_CONFIG_KEY, JSON.stringify(parsed));
  } catch {
    removeItem(MODEL_CONFIG_KEY);
  }
}

export function hasStoredApiKeys(): boolean {
  const raw = readItem(MODEL_CONFIG_KEY);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as Record<string, { apiKey?: string }>;
    return Object.values(parsed).some((slot) => Boolean(slot?.apiKey));
  } catch {
    return false;
  }
}

/* ------------------------------------------------ 统一模型库（档案 + 阶段绑定） */

const MODEL_LIBRARY_KEY = 'offerspec_model_library_v1';

export function readModelLibraryRaw(): string | null {
  return readItem(MODEL_LIBRARY_KEY);
}

export function writeModelLibraryRaw(value: string): void {
  writeItem(MODEL_LIBRARY_KEY, value);
}

export function clearModelLibraryKeys(): void {
  const raw = readItem(MODEL_LIBRARY_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { profiles?: Array<{ apiKey?: string }> };
    for (const profile of parsed.profiles ?? []) {
      if (profile && typeof profile === 'object') profile.apiKey = '';
    }
    writeItem(MODEL_LIBRARY_KEY, JSON.stringify(parsed));
  } catch {
    removeItem(MODEL_LIBRARY_KEY);
  }
}

/* ------------------------------------------------ 数据面：示例记录 / 我的使用记录 */

export type WorkspaceDataMode = 'demo' | 'usage';

const DATA_MODE_KEY = 'offerspec_data_mode_v1';

/** 示例分区身份：示例模式下的写操作全部落到这里，永不覆盖用户本机真实数据 */
export const DEMO_DATA_CLIENT_ID = 'demo-example';

/** demo 为默认落地状态：首次访问看到内置示例记录 */
export function readDataMode(): WorkspaceDataMode {
  return readItem(DATA_MODE_KEY) === 'usage' ? 'usage' : 'demo';
}

export function writeDataMode(mode: WorkspaceDataMode): void {
  writeItem(DATA_MODE_KEY, mode);
}

let activeDataClientId: string | null = null;

/** 本地持久化与服务端请求实际使用的数据分区身份 */
export function getActiveDataClientId(): string {
  if (activeDataClientId === null) {
    activeDataClientId = readDataMode() === 'demo' ? DEMO_DATA_CLIENT_ID : getOrCreateClientId();
  }
  return activeDataClientId;
}

export function setActiveDataClientId(value: string): void {
  activeDataClientId = value;
}

/* ------------------------------------------------------------------ 写幂等 */

const OP_LOG_KEY = 'offerspec_op_log_v1';
const OP_TTL_MS = 24 * 3600 * 1000;
const OP_KEEP = 200;

/** 同一逻辑写操作用确定性 op_id，连点与断网重试才会命中同一条记录 */
export function deterministicOpId(prefix: string, ...parts: Array<string | number>): string {
  return [prefix, ...parts].join(':');
}

// 页面实例级随机数：本地演示模式刷新后状态会回到种子值，幂等记录不应跨实例拦截新操作
const SESSION_NONCE = randomId();

/** 写操作重试去重用的一次性 op_id（同一次页面实例内稳定，服务端会原样落库） */
export function sessionOpId(prefix: string, ...parts: Array<string | number>): string {
  return deterministicOpId(prefix, SESSION_NONCE, ...parts);
}

/**
 * 本地演示模式的写幂等：op_id 已落过就返回 false，调用方跳过重复写入。
 * 服务端上线后由 op_log 表「先插后执行 + 回放首次结果」取代这里，语义一致。
 */
export function claimOp(opId: string): boolean {
  const raw = readItem(OP_LOG_KEY);
  let log: Array<{ opId: string; at: number }> = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Array<{ opId: string; at: number }>;
      const now = Date.now();
      log = parsed.filter((r) => r && now - r.at < OP_TTL_MS);
    } catch {
      log = [];
    }
  }
  if (log.some((r) => r.opId === opId)) return false;
  log.push({ opId, at: Date.now() });
  writeItem(OP_LOG_KEY, JSON.stringify(log.slice(-OP_KEEP)));
  return true;
}

export function clearOpLog(): void {
  removeItem(OP_LOG_KEY);
}

/* ------------------------------------------------------------------ 本地持久化（按 clientId 隔离） */

export function readWorkspaceJson<T>(clientId: string, namespace: string, fallback: T): T {
  const raw = readItem(`offerspec_${namespace}_v1:${clientId}`);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeWorkspaceJson(clientId: string, namespace: string, value: unknown): void {
  try {
    writeItem(`offerspec_${namespace}_v1:${clientId}`, JSON.stringify(value));
  } catch {
    // 空间超限时静默忽略，不阻断页面交互
  }
}

export function removeWorkspaceNamespace(clientId: string, namespace: string): void {
  removeItem(`offerspec_${namespace}_v1:${clientId}`);
}
