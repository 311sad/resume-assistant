import {
  CopilotMessage,
  CopilotSession,
  CopilotToolTrace,
  ExemplarChunk,
  InterviewRecord,
  InterviewSkill,
  MistakeItem,
  ResumeDocument,
  UserPersona,
} from '../types';

/** 一次真实使用记录的导出结果，供「示例模式」直接展示；不含任何模型配置与密钥 */
export interface DemoSnapshotData {
  schema: string;
  capturedAt: string;
  notice: string;
  persona: UserPersona;
  resumes: ResumeDocument[];
  activeResumeId: string;
  exemplars: ExemplarChunk[];
  skills: InterviewSkill[];
  interviewRecords: InterviewRecord[];
  mistakes: MistakeItem[];
  copilotSessions: CopilotSession[];
  activeCopilotSessionId: string;
}

let cached: DemoSnapshotData | null = null;

/** 快照只在进入示例模式时按需解析，避免把 300KB 示例数据打进首屏 chunk */
export async function loadDemoSnapshot(): Promise<DemoSnapshotData> {
  if (cached) return cached;
  const mod = (await import('./demoSnapshot.json')) as { default: unknown };
  const parsed = mod.default as DemoSnapshotData;
  cached = {
    ...parsed,
    persona: { ...parsed.persona },
    resumes: structuredClone(parsed.resumes),
    exemplars: [...parsed.exemplars],
    skills: structuredClone(parsed.skills),
    interviewRecords: structuredClone(parsed.interviewRecords),
    mistakes: parsed.mistakes.map((m) => ({ ...m })),
    copilotSessions: parsed.copilotSessions.map(normalizeCopilotSession),
  };
  return cached;
}

/** 会话内多次切换示例模式时复用同一份已归一化的快照 */
export async function ensureDemoSnapshot(): Promise<DemoSnapshotData> {
  return loadDemoSnapshot();
}

/* --------------------------------------------------------- 快照字段兜底归一 */

function normalizeToolTrace(trace: CopilotToolTrace): CopilotToolTrace {
  return {
    ...trace,
    status: trace.status === 'running' ? 'done' : trace.status,
    durationMs: typeof trace.durationMs === 'number' ? trace.durationMs : 320,
    result: trace.result ?? '已返回本轮检索与引用结果',
  };
}

function normalizeMessage(msg: CopilotMessage): CopilotMessage {
  return {
    ...msg,
    streaming: false,
    toolsUsed: msg.toolsUsed ?? [],
    toolTraces: (msg.toolTraces ?? []).map(normalizeToolTrace),
    diffProposals: msg.diffProposals ?? [],
  };
}

function normalizeCopilotSession(session: CopilotSession): CopilotSession {
  const messages = (session.messages ?? []).map(normalizeMessage);
  return {
    ...session,
    messages,
    toolTraces: messages.reduce<CopilotToolTrace[]>(
      (latest, msg) => (msg.toolTraces?.length ? [...msg.toolTraces] : latest),
      [],
    ),
  };
}
