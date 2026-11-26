/**
 * 语音网关（POST /api/v1/audio/speech、POST /api/v1/audio/transcriptions）。
 * - 合成：文本 + 语速/音色/格式走 tts 槽位，返回 base64 音频（适配器统一 JSON 出站，前端转 Blob 播放）；
 * - 识别：multipart 单文件直通 asr 槽位，返回转写文本；
 * - 音频体积大，不进 ops 结果表做幂等回放（成本由前端按文本+参数缓存抵消）。
 */

import { ApiError, readBodyObject } from '../_shared/http.ts';
import type { AsrLanguage, VoiceFormat } from '../_shared/llm_router.ts';
import type { HandlerCtx } from '../context.ts';

export const MAX_TTS_CHARS = 2000;
export const MAX_ASR_BYTES = 10 * 1024 * 1024;

const VOICE_FORMATS: VoiceFormat[] = ['mp3', 'wav', 'pcm', 'opus'];

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function readVoiceFormat(raw: unknown): VoiceFormat | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase() as VoiceFormat;
  return VOICE_FORMATS.includes(value) ? value : undefined;
}

function readAsrLanguage(raw: unknown): AsrLanguage | undefined {
  if (raw === 'zh' || raw === 'en' || raw === 'auto') return raw;
  return undefined;
}

export async function audioSpeech(ctx: HandlerCtx): Promise<unknown> {
  const body = readBodyObject(ctx.req.body);
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) {
    throw new ApiError('VALIDATION_FAILED', '字段 text 必填：请传入需要朗读的纯文本');
  }
  if (text.length > MAX_TTS_CHARS) {
    throw new ApiError('VALIDATION_FAILED', `单次语音合成最多 ${MAX_TTS_CHARS} 字符，当前 ${text.length}`);
  }
  const voice = typeof body.voice === 'string' && body.voice.trim() ? body.voice.trim() : undefined;
  const style = typeof body.style === 'string' && body.style.trim() ? body.style.trim() : undefined;
  const speedNum = Number(body.speed);
  const speed = Number.isFinite(speedNum) && speedNum > 0 ? Math.min(2, Math.max(0.5, speedNum)) : undefined;
  const format = readVoiceFormat(body.format);

  const res = await ctx.llm.speak({
    text,
    ...(voice ? { voice } : {}),
    ...(speed ? { speed } : {}),
    ...(style ? { style } : {}),
    ...(format ? { format } : {}),
  });

  return {
    audio_base64: bytesToBase64(res.audio),
    content_type: res.contentType,
    bytes: res.audio.length,
    model: res.model,
    engine: res.engine,
  };
}

export async function audioTranscribe(ctx: HandlerCtx): Promise<unknown> {
  const file = ctx.req.files?.[0];
  if (!file || file.bytes.length === 0) {
    throw new ApiError('VALIDATION_FAILED', '缺少音频文件：请以 multipart 上传字段 file（webm/wav/mp3/m4a）');
  }
  if (file.bytes.length > MAX_ASR_BYTES) {
    throw new ApiError('VALIDATION_FAILED', `单个音频文件最多 ${MAX_ASR_BYTES / 1024 / 1024}MB，当前 ${Math.round(file.bytes.length / 1024)}KB`);
  }
  const body = readBodyObject(ctx.req.body);
  const language = readAsrLanguage(body.language);
  const res = await ctx.llm.transcribe({
    audio: file.bytes,
    filename: file.filename || 'answer.webm',
    contentType: file.contentType || 'application/octet-stream',
    ...(language ? { language } : {}),
  });
  return { text: res.text, model: res.model, engine: res.engine };
}
