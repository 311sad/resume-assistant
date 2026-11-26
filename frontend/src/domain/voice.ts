import { ModelConfigMap } from '../types';
import { api } from '../api/client';

export interface VoiceOption {
  id: string;
  label: string;
}

/** 常见 OpenAI 兼容与百炼 Qwen-TTS 音色，供下拉提示（仍可手输厂商自定义音色） */
export const TTS_VOICE_PRESETS: VoiceOption[] = [
  { id: 'alloy', label: 'Alloy · 中性' },
  { id: 'echo', label: 'Echo · 男声' },
  { id: 'fable', label: 'Fable · 叙事' },
  { id: 'onyx', label: 'Onyx · 低沉男声' },
  { id: 'nova', label: 'Nova · 明亮女声' },
  { id: 'shimmer', label: 'Shimmer · 柔和女声' },
  { id: 'Cherry', label: 'Cherry · 亲和女声（qwen3-tts-flash）' },
  { id: 'Serena', label: 'Serena · 知性女声（qwen3-tts-flash）' },
  { id: 'Ethan', label: 'Ethan · 阳光男声（qwen3-tts-flash）' },
  { id: 'longanhuan_v3', label: '龙安欢 · 知性女声（qwen-audio-tts / cosyvoice-v3）' },
  { id: 'longanyang', label: '龙安洋 · 阳光男声（cosyvoice-v3）' },
];

export interface VoicePrefs {
  /** 面试官提问与追问是否自动朗读 */
  interviewTtsEnabled: boolean;
  /** 播放语速倍率（仅影响本机播放，不触发重新合成） */
  speed: number;
  /** 音色覆盖；空串表示沿用模型配置中的音色 */
  voice: string;
}

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  interviewTtsEnabled: true,
  speed: 1,
  voice: '',
};

const PREFS_KEY = 'offerspec_voice_prefs_v1';

export function loadVoicePrefs(): VoicePrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_VOICE_PREFS };
    const parsed = JSON.parse(raw) as Partial<VoicePrefs>;
    const speed = Number(parsed.speed);
    return {
      interviewTtsEnabled: parsed.interviewTtsEnabled !== false,
      speed: Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : 1,
      voice: typeof parsed.voice === 'string' ? parsed.voice : '',
    };
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
}

export function saveVoicePrefs(prefs: VoicePrefs): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式下 localStorage 不可写：仅当前会话生效
  }
}

/** 去掉 Markdown 标记、代码块与追问标签，只留适合朗读的正文 */
export function speakableText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, '（代码见屏幕）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/【[^】]*】/g, '')
    .replace(/_{2,}/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, 1500);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const AUDIO_CACHE_LIMIT = 24;
const audioCache = new Map<string, SynthesizedSpeech>();
const audioInflight = new Map<string, Promise<SynthesizedSpeech>>();

function speechCacheKey(text: string, modelConfig: ModelConfigMap, options?: { voice?: string }): string {
  const slot = modelConfig.tts?.enabledOverride ? modelConfig.tts : modelConfig.default;
  const modelSig = `${slot?.baseUrl ?? ''}|${slot?.model ?? ''}`;
  return `${modelSig}|${options?.voice ?? ''}|${text}`;
}

/** 当前题目语音是否已在缓存（用于展示前判断，不触发合成） */
export function isSpeechCached(
  markdown: string,
  modelConfig: ModelConfigMap,
  options?: { voice?: string },
): boolean {
  const plain = speakableText(markdown);
  if (!plain) return true;
  return audioCache.has(speechCacheKey(plain, modelConfig, options));
}

export interface SynthesizedSpeech {
  url: string;
  engine: 'openai_compatible' | 'dashscope_native';
}

/** 合成并缓存为 blob URL：相同文本+音色+模型直接复用，避免每次重播都计费 */
export async function synthesizeSpeech(
  text: string,
  modelConfig: ModelConfigMap,
  options?: { voice?: string },
): Promise<SynthesizedSpeech> {
  const key = speechCacheKey(text, modelConfig, options);
  const cached = audioCache.get(key);
  if (cached) return cached;
  const inflight = audioInflight.get(key);
  if (inflight) return inflight;

  const task = (async (): Promise<SynthesizedSpeech> => {
    const res = await api.audio.speech(
      { text, ...(options?.voice ? { voice: options.voice } : {}) },
      modelConfig,
    );
    const blob = new Blob([base64ToBytes(res.audio_base64)], { type: res.content_type || 'audio/mpeg' });
    const url = URL.createObjectURL(blob);
    if (audioCache.size >= AUDIO_CACHE_LIMIT) {
      const oldestKey = audioCache.keys().next().value;
      if (oldestKey) {
        const old = audioCache.get(oldestKey);
        if (old) URL.revokeObjectURL(old.url);
        audioCache.delete(oldestKey);
      }
    }
    const speech: SynthesizedSpeech = { url, engine: res.engine };
    audioCache.set(key, speech);
    return speech;
  })();
  audioInflight.set(key, task);
  try {
    return await task;
  } finally {
    audioInflight.delete(key);
  }
}

/** 出题前预热：语音就绪后再展示题目；失败不阻塞出题，播放时再提示 */
export async function prefetchSpeech(
  markdown: string,
  modelConfig: ModelConfigMap,
  options?: { voice?: string },
): Promise<boolean> {
  const plain = speakableText(markdown);
  if (!plain) return false;
  try {
    await synthesizeSpeech(plain, modelConfig, options);
    return true;
  } catch {
    return false;
  }
}
