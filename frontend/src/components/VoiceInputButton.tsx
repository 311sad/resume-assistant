import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Mic, Square } from 'lucide-react';
import { api } from '../api/client';
import { ModelConfigMap } from '../types';

type VoiceState = 'idle' | 'requesting' | 'recording' | 'transcribing';

interface VoiceInputButtonProps {
  modelConfig: ModelConfigMap;
  disabled?: boolean;
  language?: 'auto' | 'zh' | 'en';
  onText: (text: string) => void;
  onError?: (message: string) => void;
  className?: string;
  title?: string;
}

const MAX_RECORD_MS = 120_000;

function pickRecorderMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime));
}

function extensionFor(mime: string): string {
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  return 'webm';
}

/** 麦克风录音 → 后端 ASR 转写 → 回调纯文本；再次点击结束并开始转写 */
export function VoiceInputButton({
  modelConfig,
  disabled,
  language = 'auto',
  onText,
  onError,
  className,
  title,
}: VoiceInputButtonProps) {
  const [state, setState] = useState<VoiceState>('idle');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const autoStopRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const supported =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoStopRef.current) window.clearTimeout(autoStopRef.current);
      if (recorderRef.current && recorderRef.current.state === 'recording') recorderRef.current.stop();
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const cleanupStream = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };

  const finishRecording = () => {
    if (autoStopRef.current) {
      window.clearTimeout(autoStopRef.current);
      autoStopRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
  };

  const startRecording = async () => {
    setState('requesting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const mime = pickRecorderMime();
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        cleanupStream();
        const chunks = chunksRef.current;
        chunksRef.current = [];
        const type = recorder.mimeType || mime || 'audio/webm';
        if (chunks.length === 0) {
          if (mountedRef.current) setState('idle');
          return;
        }
        const blob = new Blob(chunks, { type });
        if (!mountedRef.current) return;
        setState('transcribing');
        void api.audio
          .transcribe(blob, { filename: `answer.${extensionFor(type)}`, language, modelConfig })
          .then((res) => {
            if (!mountedRef.current) return;
            const text = res.text.trim();
            if (text) onText(text);
            else onError?.('没有识别到语音内容，请靠近麦克风重试');
          })
          .catch((err: Error) => {
            if (mountedRef.current) onError?.(err.message || '语音识别失败');
          })
          .finally(() => {
            if (mountedRef.current) setState('idle');
          });
      };

      recorder.start();
      setState('recording');
      autoStopRef.current = window.setTimeout(finishRecording, MAX_RECORD_MS);
    } catch (err) {
      cleanupStream();
      setState('idle');
      const name = (err as Error)?.name;
      onError?.(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? '麦克风权限被拒绝：请在浏览器地址栏允许麦克风后重试'
          : name === 'NotFoundError'
            ? '未检测到可用麦克风设备'
            : `无法开始录音：${(err as Error)?.message ?? String(err)}`,
      );
    }
  };

  const handleClick = () => {
    if (state === 'recording') {
      finishRecording();
      return;
    }
    if (state === 'idle') void startRecording();
  };

  const isBusy = state === 'requesting' || state === 'transcribing';
  const label =
    state === 'recording'
      ? '结束录音并转写'
      : state === 'transcribing'
        ? '语音转写中…'
        : state === 'requesting'
          ? '正在请求麦克风…'
          : title ?? '语音输入（点击开始录音）';

  return (
    <button
      type="button"
      className={`btn btn-ghost voice-input-btn ${state === 'recording' ? 'is-recording' : ''} ${className ?? ''}`}
      aria-label={label}
      aria-pressed={state === 'recording'}
      title={supported ? label : '当前浏览器不支持录音（需要 HTTPS 与 MediaRecorder）'}
      disabled={disabled || !supported || isBusy}
      onClick={handleClick}
    >
      {state === 'recording' ? (
        <Square size={13} aria-hidden="true" />
      ) : isBusy ? (
        <LoaderCircle size={14} className="voice-spin" aria-hidden="true" />
      ) : (
        <Mic size={14} aria-hidden="true" />
      )}
      <span>{state === 'recording' ? '停止并转写' : state === 'transcribing' ? '转写中…' : '语音'}</span>
    </button>
  );
}
