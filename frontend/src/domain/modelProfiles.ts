import { ModelAdvancedParams, ModelConfigMap, ModelStageKey, StageModelConfig } from '../types';

/** 统一模型库：支持五大模型类型标注与类型专属高级参数 */
export type ModelProfileKind = 'chat' | 'vision' | 'asr' | 'tts' | 'embedding';

export interface ModelProfile {
  id: string;
  name: string;
  kind: ModelProfileKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  vendorId?: string;
  vendorName?: string;
  params?: ModelAdvancedParams;
}

export interface VendorCardInstance {
  uid: string;
  templateId: string;
  name: string;
  baseUrl: string;
  apiKey: string;
}

export interface ModelProfileLibrary {
  profiles: ModelProfile[];
  bindings: Record<ModelStageKey, string>;
  vendors?: VendorCardInstance[];
}

export interface StageMeta {
  key: ModelStageKey;
  label: string;
  tag: string;
  kind: ModelProfileKind;
}

export const STAGE_META: StageMeta[] = [
  { key: 'default', label: '全局默认', tag: '兜底', kind: 'chat' },
  { key: 'vision_ocr', label: '多模态视觉', tag: '扫描件转 MD', kind: 'vision' },
  { key: 'resume_analysis', label: '简历与面经分析', tag: 'JSON', kind: 'chat' },
  { key: 'interviewer', label: '模拟面试官', tag: '出题与追问', kind: 'chat' },
  { key: 'evaluator', label: '逐题批改', tag: '评判', kind: 'chat' },
  { key: 'copilot', label: '常驻助手', tag: '流式', kind: 'chat' },
  { key: 'tts', label: '面试官语音', tag: '朗读', kind: 'tts' },
  { key: 'asr', label: '语音作答识别', tag: '转写', kind: 'asr' },
  { key: 'embedding', label: '向量化', tag: 'Embedding', kind: 'embedding' },
];

export const PROFILE_KIND_LABEL: Record<ModelProfileKind, string> = {
  chat: '对话',
  vision: '视觉',
  asr: '语音识别',
  tts: '语音合成',
  embedding: '向量嵌入',
};

export const PROFILE_KIND_ORDER: ModelProfileKind[] = ['chat', 'vision', 'asr', 'tts', 'embedding'];

export const STAGE_BY_KEY: Record<ModelStageKey, StageMeta> = STAGE_META.reduce(
  (acc, meta) => ({ ...acc, [meta.key]: meta }),
  {} as Record<ModelStageKey, StageMeta>,
);

function makeId(): string {
  const cryptoObj = (typeof window !== 'undefined' ? window.crypto : undefined) as Crypto | undefined;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `mp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function defaultParamsForKind(kind: ModelProfileKind, temperature?: number): ModelAdvancedParams {
  if (kind === 'chat') {
    return {
      maxTokens: '',
      contextWindow: '',
      tokenParam: 'max_completion_tokens',
      topP: 1,
      stream: true,
    };
  }
  if (kind === 'vision') {
    return {
      visionDetail: 'auto',
      maxTokens: '',
      stream: true,
    };
  }
  if (kind === 'asr') {
    return {
      asrTimestamps: true,
      asrDiarization: false,
      asrLang: 'auto',
    };
  }
  if (kind === 'tts') {
    return {
      ttsVoice: 'alloy',
      ttsSpeed: 1,
      ttsStyle: '',
      ttsFormat: 'mp3',
    };
  }
  return {
    embedDim: '',
    embedFormat: 'float',
    embedNorm: true,
    ...(temperature !== undefined ? {} : {}),
  };
}

export function createProfile(seed: Partial<ModelProfile> & { name: string }): ModelProfile {
  const kind = seed.kind ?? 'chat';
  const defaultTemp = kind === 'embedding' || kind === 'asr' ? 0 : kind === 'vision' ? 0.1 : 0.7;
  return {
    id: seed.id ?? makeId(),
    name: seed.name,
    kind,
    baseUrl: seed.baseUrl ?? '',
    apiKey: seed.apiKey ?? '',
    model: seed.model ?? '',
    temperature: seed.temperature ?? defaultTemp,
    vendorId: seed.vendorId,
    vendorName: seed.vendorName,
    params: { ...defaultParamsForKind(kind, seed.temperature), ...(seed.params ?? {}) },
  };
}

export function emptyBindings(): Record<ModelStageKey, string> {
  return {
    default: '',
    vision_ocr: '',
    resume_analysis: '',
    interviewer: '',
    evaluator: '',
    copilot: '',
    tts: '',
    asr: '',
    embedding: '',
  };
}

export function emptyLibrary(): ModelProfileLibrary {
  return { profiles: [], bindings: emptyBindings() };
}

/** 旧的逐阶段全量配置迁移为模型库：同 baseUrl + model 的槽位合并成一份档案 */
export function libraryFromLegacyConfig(config: Partial<ModelConfigMap>): ModelProfileLibrary {
  const profiles: ModelProfile[] = [];
  const bySignature = new Map<string, string>();
  const bindings = emptyBindings();

  for (const meta of STAGE_META) {
    const slot = config[meta.key];
    if (!slot) continue;
    const followsDefault = meta.key !== 'default' && slot.enabledOverride === false;
    if (followsDefault) {
      bindings[meta.key] = bindings.default;
      continue;
    }
    const signature = `${slot.baseUrl}|${slot.model}|${meta.kind}`;
    let id = bySignature.get(signature);
    if (!id) {
      const profile = createProfile({
        name: slot.model || '未命名模型',
        kind: meta.kind,
        baseUrl: slot.baseUrl,
        apiKey: slot.apiKey,
        model: slot.model,
        temperature: slot.temperature,
      });
      id = profile.id;
      bySignature.set(signature, id);
      profiles.push(profile);
    }
    bindings[meta.key] = id;
  }

  return { profiles, bindings };
}

export function resolveStageProfile(library: ModelProfileLibrary, stage: ModelStageKey): ModelProfile | null {
  const boundId = library.bindings[stage] || library.bindings.default;
  return library.profiles.find((p) => p.id === boundId) ?? null;
}

/** 解析为后端既有 X-LLM-Config 载荷：跟随全局默认的阶段不下发独立覆盖 */
export function resolveModelConfigMap(library: ModelProfileLibrary): ModelConfigMap {
  const defaultId = library.bindings.default;
  const out = {} as ModelConfigMap;

  for (const meta of STAGE_META) {
    const boundId = library.bindings[meta.key] || defaultId;
    const profile = library.profiles.find((p) => p.id === boundId) ?? null;
    const followsDefault = meta.key !== 'default' && boundId === defaultId;

    const slot: StageModelConfig = profile
      ? {
          enabledOverride: !followsDefault,
          baseUrl: profile.baseUrl,
          apiKey: profile.apiKey,
          model: profile.model,
          temperature: profile.temperature,
          params: profile.params,
        }
      : { enabledOverride: false, baseUrl: '', apiKey: '', model: '', temperature: 0.2 };

    out[meta.key] = meta.key === 'default' ? { ...slot, enabledOverride: true } : slot;
  }

  return out;
}

/** 后端 .env 片段：baseUrl 与 Key 走全局，model 按阶段展开；跟随默认的阶段不重复写 */
export function libraryToBackendEnv(library: ModelProfileLibrary): string {
  const resolved = resolveModelConfigMap(library);
  const lines = [
    '# 改成 LLM_MODE=real 才会真调用，会产生费用',
    'LLM_MODE=stub',
    `LLM_BASE_URL=${resolved.default.baseUrl}`,
    '# Key 只填在本机 .env 或平台环境变量，不提交仓库',
    'LLM_API_KEY=',
    '',
  ];
  for (const meta of STAGE_META) {
    const slot = resolved[meta.key];
    if (meta.key !== 'default' && slot.enabledOverride === false) continue;
    if (!slot.model) continue;
    lines.push(`LLM_MODEL_${meta.key.toUpperCase()}=${slot.model}`);
  }
  return lines.join('\n');
}

export function libraryWithClearedKeys(library: ModelProfileLibrary): ModelProfileLibrary {
  return {
    ...library,
    profiles: library.profiles.map((p) => ({ ...p, apiKey: '' })),
    vendors: library.vendors?.map((v) => ({ ...v, apiKey: '' })),
  };
}

export function countStoredKeys(library: ModelProfileLibrary): number {
  const vendorKeys = (library.vendors ?? []).filter((v) => v.apiKey.trim().length > 0).length;
  const profileKeys = library.profiles.filter((p) => p.apiKey.trim().length > 0).length;
  return Math.max(vendorKeys, profileKeys);
}

interface RawProfileInput {
  name?: unknown;
  label?: unknown;
  title?: unknown;
  model?: unknown;
  baseUrl?: unknown;
  base_url?: unknown;
  apiKey?: unknown;
  api_key?: unknown;
  key?: unknown;
  kind?: unknown;
  temperature?: unknown;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function guessKind(model: string, raw?: unknown): ModelProfileKind {
  const explicit = asText(raw).toLowerCase();
  if (
    explicit === 'chat' ||
    explicit === 'vision' ||
    explicit === 'asr' ||
    explicit === 'tts' ||
    explicit === 'embedding'
  ) {
    return explicit;
  }
  const name = model.toLowerCase();
  if (/(embedding|embed-|bge-|text-embedding)/.test(name)) return 'embedding';
  if (/(whisper|paraformer|sensevoice|asr|stt|speech-to-text)/.test(name)) return 'asr';
  if (/(tts|cosyvoice|speech-1|kokoro|bark)/.test(name)) return 'tts';
  if (/(vl|vision|omni|gpt-4o$|image)/.test(name)) return 'vision';
  return 'chat';
}

function profileFromRaw(raw: RawProfileInput): ModelProfile | null {
  const model = asText(raw.model) || asText(raw.name);
  const baseUrl = asText(raw.baseUrl) || asText(raw.base_url);
  const apiKey = asText(raw.apiKey) || asText(raw.api_key) || asText(raw.key);
  if (!model && !baseUrl && !apiKey) return null;
  const kind = guessKind(model, raw.kind);
  const temperature = typeof raw.temperature === 'number' ? raw.temperature : 0.2;
  return createProfile({
    name: asText(raw.name) || asText(raw.label) || asText(raw.title) || model || '未命名模型',
    kind,
    baseUrl,
    apiKey,
    model,
    temperature,
  });
}

/** 支持粘贴 JSON（数组 / {models:[...]} / 单个对象）与 dotenv 片段（同前缀归为一份档案） */
export function parseProfileImport(text: string): { profiles: ModelProfile[]; note: string } {
  const trimmed = text.trim();
  if (!trimmed) return { profiles: [], note: '粘贴内容空白' };

  const collected: ModelProfile[] = [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { profiles: [], note: 'JSON 解析失败' };
    }
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { models?: unknown[] }).models)
        ? (parsed as { models: unknown[] }).models
        : [parsed];
    for (const item of list) {
      const profile = profileFromRaw((item ?? {}) as RawProfileInput);
      if (profile) collected.push(profile);
    }
    return collected.length
      ? { profiles: collected, note: `解析出 ${collected.length} 份模型档案` }
      : { profiles: [], note: '未识别到 model / base_url 字段' };
  }

  interface DotenvGroup {
    name: string;
    fields: Record<string, string>;
  }
  const groups = new Map<string, DotenvGroup>();
  for (const line of trimmed.split(/\r?\n/)) {
    const matched = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/);
    if (!matched) continue;
    const [, token, valueRaw] = matched;
    const value = valueRaw.replace(/^["']|["']$/g, '');
    const suffix = token.match(/(base_url|api_key|temperature|model)$/i);
    if (!suffix) continue;
    const field = suffix[1].toLowerCase();
    const name = token.slice(0, token.length - suffix[1].length).replace(/[_-]+$/, '');
    const key = name.toLowerCase();
    const entry = groups.get(key) ?? { name, fields: {} };
    entry.fields[field] = value;
    if (!entry.name && name) entry.name = name;
    groups.set(key, entry);
  }

  for (const { name, fields } of groups.values()) {
    const model = fields.model ?? '';
    const profile = profileFromRaw({
      name: name || model,
      model,
      baseUrl: fields.base_url ?? '',
      apiKey: fields.api_key ?? '',
      temperature: fields.temperature ? Number(fields.temperature) : undefined,
    });
    if (profile) collected.push(profile);
  }

  return collected.length
    ? { profiles: collected, note: `解析出 ${collected.length} 份模型档案` }
    : { profiles: [], note: '未识别到 BASE_URL / API_KEY / MODEL 行' };
}

export function dedupeProfiles(existing: ModelProfile[], incoming: ModelProfile[]): ModelProfile[] {
  const signatureOf = (p: ModelProfile) => `${p.baseUrl}|${p.model}|${p.kind}`;
  const known = new Set(existing.map(signatureOf));
  const merged = [...existing];
  for (const profile of incoming) {
    if (known.has(signatureOf(profile))) continue;
    known.add(signatureOf(profile));
    merged.push(profile);
  }
  return merged;
}

export function profilesForStage(library: ModelProfileLibrary, stage: ModelStageKey): ModelProfile[] {
  const kind = STAGE_BY_KEY[stage].kind;
  // 把对应类型排在前面，但允许选择全部已登记模型（标注仅作用户分类与参数模板，不强行隐藏模型）
  const matched = library.profiles.filter((p) => p.kind === kind);
  const rest = library.profiles.filter((p) => p.kind !== kind);
  return [...matched, ...rest];
}
