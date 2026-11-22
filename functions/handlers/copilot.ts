/**
 * 常驻面试助手 SSE handler + 服务端代码级实战考场防作弊网关：
 * - 检查 DB 中当前 client_id 是否存在进行中的 strict 会话；
 * - 若存在且提问非系统操作引导，直接 403 STRICT_MODE_FORBIDDEN，不查知识库、不调专业答疑模型；
 * - 否则返回标准 SSE 事件流（data: {"delta":"..."}\n\n ... data: [DONE]\n\n）。
 */

import { ApiError, readBodyObject, requireString, type ApiResponse } from '../_shared/http.ts';
import { buildCopilotPrompt } from '../_shared/prompts.ts';
import type { HandlerCtx } from '../context.ts';

const GUIDE_RE = /引导|怎么用|怎么使用|怎么交卷|操作|指南|在哪里|如何切换/;
const GUIDE_REPLY =
  '1. 顶栏可调整求职画像与模型配置；\n' +
  '2. 在「知识资产」管理模范简历、面经策略、八股切片与目标 JD；\n' +
  '3. 在「简历工作台」编辑六大模块并逐条采纳修改建议；\n' +
  '4. 在「模拟面试」作答交卷后，于「复盘批改」溯源并勾选入错题本。';

async function* chunkToSse(text: string): AsyncIterable<string> {
  const step = 18;
  for (let i = 0; i < text.length; i += step) {
    const delta = text.slice(i, i + step);
    yield `data: ${JSON.stringify({ delta })}\n\n`;
  }
  yield 'data: [DONE]\n\n';
}

async function* wrapDeltaStreamToSse(deltas: AsyncIterable<string>): AsyncIterable<string> {
  for await (const delta of deltas) {
    if (!delta) continue;
    yield `data: ${JSON.stringify({ delta })}\n\n`;
  }
  yield 'data: [DONE]\n\n';
}

export async function chatCopilot(ctx: HandlerCtx): Promise<ApiResponse> {
  const body = readBodyObject(ctx.req.body);
  const message = requireString(body.message ?? body.question, 'message');
  const isGuide = GUIDE_RE.test(message);

  // 服务端代码级防作弊裁决：以数据库真实会话态 + 请求头双保险判定
  const strictActive =
    ctx.interviewMode === 'strict' || (await ctx.services.interviews.hasActiveStrictSession(ctx.clientId));

  if (strictActive && !isGuide) {
    throw new ApiError(
      'STRICT_MODE_FORBIDDEN',
      '实战考场进行中，专业知识答疑与八股检索已由服务端锁定；交卷后自动解锁。',
      { status: 403 },
    );
  }

  let stream: AsyncIterable<string>;
  if (isGuide) {
    stream = chunkToSse(GUIDE_REPLY);
  } else {
    const persona = await ctx.services.personas.get(ctx.clientId);
    const contextText = typeof body.context === 'string' ? body.context : JSON.stringify(body.context ?? {});
    const deltaStream = ctx.llm.chatStream({
      stage: 'copilot',
      messages: buildCopilotPrompt(
        {
          jobRole: persona?.target_role ?? 'AI Agent 开发',
          mode: strictActive ? 'strict' : 'practice',
          context: contextText,
        },
        message,
      ),
      meta: { kind: 'copilot', message, persona, context: body.context },
    });
    stream = wrapDeltaStreamToSse(deltaStream);
  }

  return {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
    body: null,
    stream,
  };
}
