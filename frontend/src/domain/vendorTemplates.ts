import { ModelProfileKind, ModelProfileLibrary } from './modelProfiles';

export type VendorGroup = '国内云' | '海外' | '本地自托管' | '自定义';

export interface VendorSuggestion {
  kind: ModelProfileKind;
  model: string;
  contextWindow?: number;
}

/** 按 OpenAI SDK 约定接入的厂商模板：base_url 到 /v1 一层，SDK 自行拼 /chat/completions 与 /embeddings */
export interface VendorTemplate {
  id: string;
  label: string;
  group: VendorGroup;
  baseUrl: string;
  /** dotenv 前缀，与 parseProfileImport 的归组规则一致 */
  envPrefix: string;
  suggestions: VendorSuggestion[];
  note?: string;
  source?: 'builtin' | 'models.dev' | 'custom';
}

export const VENDOR_GROUPS: VendorGroup[] = ['国内云', '海外', '本地自托管', '自定义'];

export const VENDOR_TEMPLATES: VendorTemplate[] = [
  {
    id: 'dashscope',
    label: '阿里云百炼 · 通义',
    group: '国内云',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envPrefix: 'DASHSCOPE',
    suggestions: [
      { kind: 'chat', model: 'qwen-plus' },
      { kind: 'chat', model: 'qwen-max' },
      { kind: 'vision', model: 'qwen-vl-max' },
      { kind: 'asr', model: 'qwen3-asr-flash' },
      { kind: 'asr', model: 'qwen-audio-3.1-asr-flash' },
      { kind: 'tts', model: 'qwen3-tts-flash' },
      { kind: 'embedding', model: 'text-embedding-v3' },
    ],
    note: '语音合成：qwen3-tts-flash 走百炼原生合成（旧 qwen-tts 已下线）；qwen-audio-3.1-tts-flash / cosyvoice-v3-flash 需改用业务空间域名 {WorkspaceId}.cn-beijing.maas.aliyuncs.com',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    group: '国内云',
    baseUrl: 'https://api.deepseek.com/v1',
    envPrefix: 'DEEPSEEK',
    suggestions: [
      { kind: 'chat', model: 'deepseek-chat' },
      { kind: 'chat', model: 'deepseek-reasoner' },
    ],
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    group: '国内云',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    envPrefix: 'ZHIPU',
    suggestions: [
      { kind: 'chat', model: 'glm-4-plus' },
      { kind: 'vision', model: 'glm-4v-plus' },
      { kind: 'embedding', model: 'embedding-3' },
    ],
  },
  {
    id: 'moonshot',
    label: '月之暗面 Kimi',
    group: '国内云',
    baseUrl: 'https://api.moonshot.cn/v1',
    envPrefix: 'MOONSHOT',
    suggestions: [
      { kind: 'chat', model: 'moonshot-v1-8k' },
      { kind: 'chat', model: 'moonshot-v1-32k' },
    ],
  },
  {
    id: 'ark',
    label: '火山方舟 · 豆包',
    group: '国内云',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    envPrefix: 'ARK',
    suggestions: [
      { kind: 'chat', model: 'doubao-pro-32k' },
      { kind: 'vision', model: 'doubao-vision-pro-32k' },
    ],
    note: 'model 填推理接入点 ID',
  },
  {
    id: 'hunyuan',
    label: '腾讯混元',
    group: '国内云',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    envPrefix: 'HUNYUAN',
    suggestions: [
      { kind: 'chat', model: 'hunyuan-large' },
      { kind: 'vision', model: 'hunyuan-vision' },
    ],
    note: '密钥需选 OpenAI 兼容类型',
  },
  {
    id: 'qianfan',
    label: '百度千帆 v2',
    group: '国内云',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    envPrefix: 'QIANFAN',
    suggestions: [
      { kind: 'chat', model: 'ernie-4.5-turbo-32k' },
      { kind: 'chat', model: 'deepseek-r1-distill-qwen-32b' },
      { kind: 'embedding', model: 'bge-large-zh' },
    ],
    note: 'Key 以 bce-v3/ 开头',
  },
  {
    id: 'stepfun',
    label: '阶跃星辰',
    group: '国内云',
    baseUrl: 'https://api.stepfun.com/v1',
    envPrefix: 'STEPFUN',
    suggestions: [
      { kind: 'chat', model: 'step-3.7-flash' },
      { kind: 'vision', model: 'step-1v-32k' },
    ],
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    group: '国内云',
    baseUrl: 'https://api.minimaxi.com/v1',
    envPrefix: 'MINIMAX',
    suggestions: [{ kind: 'chat', model: 'MiniMax-M2.5' }],
    note: '国际站换 api.minimax.io',
  },
  {
    id: 'lingyi',
    label: '零一万物',
    group: '国内云',
    baseUrl: 'https://api.lingyiwanwu.com/v1',
    envPrefix: 'LINGYI',
    suggestions: [{ kind: 'chat', model: 'yi-lightning' }],
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    group: '国内云',
    baseUrl: 'https://api.siliconflow.cn/v1',
    envPrefix: 'SILICONFLOW',
    suggestions: [
      { kind: 'chat', model: 'Qwen/Qwen3-8B' },
      { kind: 'chat', model: 'deepseek-ai/DeepSeek-V3' },
      { kind: 'vision', model: 'Qwen/Qwen2.5-VL-7B-Instruct' },
      { kind: 'asr', model: 'FunAudioLLM/SenseVoiceSmall' },
      { kind: 'tts', model: 'FunAudioLLM/CosyVoice2-0.5B' },
      { kind: 'embedding', model: 'BAAI/bge-m3' },
    ],
  },
  {
    id: 'modelscope',
    label: '魔搭 ModelScope',
    group: '国内云',
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    envPrefix: 'MODELSCOPE',
    suggestions: [{ kind: 'chat', model: 'Qwen/Qwen3-32B' }],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    group: '海外',
    baseUrl: 'https://api.openai.com/v1',
    envPrefix: 'OPENAI',
    suggestions: [
      { kind: 'chat', model: 'gpt-4o-mini' },
      { kind: 'vision', model: 'gpt-4o' },
      { kind: 'asr', model: 'whisper-1' },
      { kind: 'tts', model: 'gpt-4o-mini-tts' },
      { kind: 'embedding', model: 'text-embedding-3-small' },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    group: '海外',
    baseUrl: 'https://openrouter.ai/api/v1',
    envPrefix: 'OPENROUTER',
    suggestions: [
      { kind: 'chat', model: 'deepseek/deepseek-chat' },
      { kind: 'chat', model: 'anthropic/claude-sonnet-4' },
    ],
  },
  {
    id: 'groq',
    label: 'Groq',
    group: '海外',
    baseUrl: 'https://api.groq.com/openai/v1',
    envPrefix: 'GROQ',
    suggestions: [{ kind: 'chat', model: 'llama-3.3-70b-versatile' }],
  },
  {
    id: 'mistral',
    label: 'Mistral',
    group: '海外',
    baseUrl: 'https://api.mistral.ai/v1',
    envPrefix: 'MISTRAL',
    suggestions: [
      { kind: 'chat', model: 'mistral-small-latest' },
      { kind: 'embedding', model: 'mistral-embed' },
    ],
  },
  {
    id: 'xai',
    label: 'xAI Grok',
    group: '海外',
    baseUrl: 'https://api.x.ai/v1',
    envPrefix: 'XAI',
    suggestions: [{ kind: 'chat', model: 'grok-4' }],
  },
  {
    id: 'azure',
    label: 'Azure OpenAI',
    group: '海外',
    baseUrl: 'https://<资源名>.openai.azure.com/openai/v1',
    envPrefix: 'AZURE_OPENAI',
    suggestions: [{ kind: 'chat', model: '<deployment 名>' }],
    note: 'model 填 deployment 名，需带 api-version',
  },
  {
    id: 'local-st',
    label: '本机模型（文件夹）',
    group: '本地自托管',
    baseUrl: 'local://sentence-transformers',
    envPrefix: 'LOCAL_EMBED',
    suggestions: [],
    note: '选择本机模型文件夹，无需 API 地址与 Key',
  },
  {
    id: 'ollama',
    label: 'Ollama 本地',
    group: '本地自托管',
    baseUrl: 'http://127.0.0.1:11434/v1',
    envPrefix: 'OLLAMA',
    suggestions: [
      { kind: 'chat', model: 'qwen2.5:7b' },
      { kind: 'vision', model: 'qwen2.5vl:7b' },
      { kind: 'embedding', model: 'bge-m3' },
      { kind: 'embedding', model: 'nomic-embed-text' },
      { kind: 'embedding', model: 'qwen3-embedding' },
      { kind: 'embedding', model: 'mxbai-embed-large' },
    ],
    note: '本地调用无需 Key',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio 本地',
    group: '本地自托管',
    baseUrl: 'http://127.0.0.1:1234/v1',
    envPrefix: 'LMSTUDIO',
    suggestions: [
      { kind: 'chat', model: '' },
      { kind: 'embedding', model: 'text-embedding-bge-m3' },
    ],
    note: 'model 填已加载模型 ID',
  },
  {
    id: 'tei',
    label: '本地向量服务（TEI / Xinference）',
    group: '本地自托管',
    baseUrl: 'http://127.0.0.1:8080/v1',
    envPrefix: 'LOCAL_TEI',
    suggestions: [
      { kind: 'embedding', model: 'bge-m3' },
      { kind: 'embedding', model: 'bge-large-zh-v1.5' },
    ],
    note: '兼容 OpenAI /v1/embeddings，无需 Key',
  },
  {
    id: 'vllm',
    label: 'vLLM / SGLang',
    group: '本地自托管',
    baseUrl: 'http://127.0.0.1:8000/v1',
    envPrefix: 'VLLM',
    suggestions: [{ kind: 'chat', model: '' }],
    note: 'model 填 --served-model-name',
  },
];

export function normalizeVendorUrl(value: string): string {
  return value.trim().toLowerCase().replace(/\/+$/, '');
}

export function guessModelKindById(modelId: string): ModelProfileKind {
  const lower = modelId.toLowerCase();
  if (/(embedding|embed-|bge-|text-embedding|e5-|jina-embed|m3e)/i.test(lower)) return 'embedding';
  if (/(whisper|paraformer|sensevoice|asr|stt|speech-to-text)/i.test(lower)) return 'asr';
  if (/(tts|cosyvoice|speech-1|kokoro|bark)/i.test(lower)) return 'tts';
  if (/(vl|vision|qvq|4v|pixtral|llava|internvl|minicpm-v)/i.test(lower)) return 'vision';
  return 'chat';
}

/** qwen-mt 系列是翻译专用模型：需要 input.target_lang 等翻译参数，不走通用对话接口 */
export function isTranslationOnlyModelId(modelId: string): boolean {
  return /(^|[-_/])qwen-mt([-_]|$)/i.test(modelId.toLowerCase());
}

export function formatContextWindow(tokens?: number): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

const REMOTE_CATALOG_CACHE_KEY = 'offerspec:models_dev_catalog_v1';

export interface CachedRemoteCatalog {
  fetchedAt: string;
  providers: VendorTemplate[];
}

export function readCachedRemoteCatalog(): CachedRemoteCatalog | null {
  try {
    const raw = window.localStorage.getItem(REMOTE_CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedRemoteCatalog>;
    if (!Array.isArray(parsed.providers)) return null;
    return { fetchedAt: parsed.fetchedAt ?? '', providers: parsed.providers };
  } catch {
    return null;
  }
}

export function writeCachedRemoteCatalog(payload: CachedRemoteCatalog): void {
  try {
    window.localStorage.setItem(REMOTE_CATALOG_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // 存储配额不足时静默降级
  }
}

/** 合并本地 21 家中文精选 + 开源 models.dev 目录：同 baseUrl 保留中文精选元信息并合并新增模型 */
export function mergeVendorCatalog(
  builtin: VendorTemplate[],
  remote: VendorTemplate[],
  extraModelsByUrl?: Record<string, VendorSuggestion[]>,
): VendorTemplate[] {
  const merged: VendorTemplate[] = builtin.map((tpl) => ({
    ...tpl,
    source: tpl.source ?? 'builtin',
    suggestions: [...tpl.suggestions],
  }));

  const byUrl = new Map<string, VendorTemplate>();
  const byId = new Map<string, VendorTemplate>();
  for (const tpl of merged) {
    const u = normalizeVendorUrl(tpl.baseUrl);
    if (u) byUrl.set(u, tpl);
    byId.set(tpl.id.toLowerCase(), tpl);
  }

  const appendSuggestions = (target: VendorTemplate, items: VendorSuggestion[]) => {
    const seen = new Set(target.suggestions.map((s) => `${s.kind}:${s.model.toLowerCase()}`));
    for (const item of items) {
      if (!item.model) continue;
      const key = `${item.kind}:${item.model.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      target.suggestions.push(item);
    }
  };

  for (const r of remote) {
    const u = normalizeVendorUrl(r.baseUrl);
    const existing = (u && byUrl.get(u)) || byId.get(r.id.toLowerCase());
    if (existing) {
      appendSuggestions(existing, r.suggestions);
    } else if (r.baseUrl && r.suggestions.length > 0) {
      const next: VendorTemplate = {
        ...r,
        source: 'models.dev',
        suggestions: [...r.suggestions],
      };
      merged.push(next);
      if (u) byUrl.set(u, next);
      byId.set(next.id.toLowerCase(), next);
    }
  }

  if (extraModelsByUrl) {
    for (const [urlKey, models] of Object.entries(extraModelsByUrl)) {
      const target = byUrl.get(normalizeVendorUrl(urlKey));
      if (target) appendSuggestions(target, models);
    }
  }

  return merged;
}

export function templatesByGroup(list: VendorTemplate[] = VENDOR_TEMPLATES): Array<{ group: VendorGroup; items: VendorTemplate[] }> {
  return VENDOR_GROUPS.map((group) => ({
    group,
    items: list.filter((template) => template.group === group),
  })).filter((section) => section.items.length > 0);
}

export function findTemplateByBaseUrl(
  templates: VendorTemplate[],
  baseUrl: string
): VendorTemplate | undefined {
  const target = normalizeVendorUrl(baseUrl);
  if (!target) return undefined;
  return templates.find((template) => normalizeVendorUrl(template.baseUrl) === target);
}

/** 模板里该 model 是否已登记进模型库（同 baseUrl + 同 model） */
export function isSuggestionRegistered(
  library: ModelProfileLibrary,
  template: VendorTemplate,
  model: string
): boolean {
  const target = normalizeVendorUrl(template.baseUrl);
  return library.profiles.some(
    (profile) =>
      normalizeVendorUrl(profile.baseUrl) === target &&
      profile.model.trim().toLowerCase() === model.trim().toLowerCase()
  );
}

/** 单厂商的 OpenAI SDK 环境变量片段：base_url 到 /v1 一层，Key 留空由使用者补 */
export function templateToEnvDraft(template: VendorTemplate): string {
  const chat = template.suggestions.find((s) => s.kind === 'chat');
  const lines = [`${template.envPrefix}_BASE_URL=${template.baseUrl}`, `${template.envPrefix}_API_KEY=`];
  if (chat?.model) lines.push(`${template.envPrefix}_MODEL=${chat.model}`);
  return lines.join('\n');
}
