/**
 * 端到端冒烟：跑真实 HTTP 请求，逐条断言状态码、错误码与幂等回放行为。
 * 用法：npm run smoke（需要 server 与 PostgreSQL 已启动）
 */

const BASE = `http://127.0.0.1:${process.env.PORT ?? 8000}/api/v1`;
const clientId = process.env.SMOKE_CLIENT_ID ?? `smoke-${Date.now().toString(36)}`;

let failures = 0;

function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) {
    console.log(`  ✓ ${name}`);
    return;
  }
  failures += 1;
  console.log(`  ✗ ${name}`);
  if (extra !== undefined) console.log(`    ${JSON.stringify(extra).slice(0, 400)}`);
}

async function call(
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string>; clientId?: string | null } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(options.headers ?? {}) };
  const effectiveClient = options.clientId === null ? undefined : (options.clientId ?? clientId);
  if (effectiveClient) headers['x-client-id'] = effectiveClient;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { unparsed: text.slice(0, 200) };
  }
  return { status: res.status, json: json as any };
}

/** 常驻助手是 SSE：按帧读文本，不能走 JSON 解析 */
async function sse(
  message: string,
  options: { clientId?: string; interviewMode?: string } = {},
): Promise<{ status: number; contentType: string; text: string; json: any }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'x-client-id': options.clientId ?? clientId,
  };
  if (options.interviewMode) headers['x-interview-mode'] = options.interviewMode;
  const res = await fetch(`${BASE}/copilot/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ message }),
  });
  const text = await res.text();
  let json: any = null;
  if (text.trimStart().startsWith('{')) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', text, json };
}

console.log(`[smoke] 目标 ${BASE} · 工作区 ${clientId}`);

const health = await call('GET', '/health', { clientId: null });
check('GET /health 免身份返回 200', health.status === 200 && health.json.ok === true, health.json);
check('健康检查回报真实切片数量', Number(health.json.baguChunks) > 0, health.json);

const noId = await call('GET', '/models/status', { clientId: null });
check('缺 X-Client-ID → 400 CLIENT_ID_INVALID', noId.status === 400 && noId.json.error.code === 'CLIENT_ID_INVALID', noId.json);

const publicId = await call('GET', '/knowledge/bagu', { clientId: 'public' });
check('public 作写作用户被拒 → 400', publicId.status === 400 && publicId.json.error.code === 'CLIENT_ID_INVALID', publicId.json);

const badRoute = await call('GET', '/nope/nothing');
check('未注册端点 → 404 并提示 /routes', badRoute.status === 404 && badRoute.json.error.code === 'ROUTE_NOT_FOUND', badRoute.json);

const routes = await call('GET', '/routes', { clientId: null });
check('GET /routes 列出端点', routes.status === 200 && routes.json.total >= 10, routes.json?.total);

const status = await call('GET', '/models/status');
check(
  '模型槽位 7 个且不含 Key 内容',
  status.status === 200 && status.json.stages.length === 7 && !JSON.stringify(status.json).includes('sk-'),
  status.json,
);
check('stub 模式如实回报 stubbed=true', status.json.stubbed === true && status.json.embedding.ready === false, status.json.embedding);

const personaPut = await call('PUT', '/persona', {
  body: { targetRole: 'AI Agent 开发', stage: '暑期实习', backgroundNote: '两段实习，检索链路方向' },
});
check('画像写入 200 且 configured=true', personaPut.status === 200 && personaPut.json.persona.configured === true, personaPut.json);

const personaGet = await call('GET', '/persona');
check('画像读回 stage 一致', personaGet.json.persona?.stage === '暑期实习', personaGet.json.persona);

const badStage = await call('PUT', '/persona', { body: { targetRole: 'x', stage: '随便填' } });
check('stage 枚举校验 → 400', badStage.status === 400 && badStage.json.error.code === 'VALIDATION_FAILED', badStage.json);

const list = await call('GET', '/knowledge/bagu?job_role=AI Agent 开发&limit=3');
check(
  '按岗位分页取整块切片',
  list.status === 200 && list.json.items.length === 3 && list.json.total >= 100,
  { got: list.json.items?.length, total: list.json.total },
);
check(
  '切片为整块原文（含 ### 题干与正文）',
  typeof list.json.items?.[0]?.contentMd === 'string' && list.json.items[0].contentMd.includes('###'),
  list.json.items?.[0]?.contentMd?.slice(0, 80),
);
check('未回填向量的切片标记 embeddingReady=false', list.json.items?.[0]?.embeddingReady === false, list.json.items?.[0]);

const facets = await call('GET', '/knowledge/bagu/facets');
check(
  'facets 回报岗位分布与待回填数',
  facets.status === 200 && facets.json.jobRoles.length === 3 && facets.json.embeddingBackfillPending === facets.json.total,
  facets.json?.jobRoles,
);

const search = await call('POST', '/knowledge/search', { body: { query: 'RAG 检索链路 幻觉 怎么优化', job_role: 'AI Agent 开发', top_k: 5 } });
check('检索命中且 degraded=true（纯 BM25）', search.status === 200 && search.json.degraded === true && search.json.hits.length > 0, search.json?.hits?.length);
check(
  'engine 标注 bm25 且未尝试 Embedding',
  search.json.engine === 'bm25' && search.json.embeddingNote === null && search.json.scannedCount === search.json.candidateCount,
  { engine: search.json.engine, candidate: search.json.candidateCount, scanned: search.json.scannedCount },
);
check(
  '命中项带 BM25 分与命中词',
  search.json.hits?.[0]?.bm25Score > 0 && Array.isArray(search.json.hits[0].matchedTerms) && search.json.hits[0].matchedTerms.length > 0,
  search.json.hits?.[0],
);

const searchNoRole = await call('POST', '/knowledge/search', { body: { query: 'RAG' } });
check('缺 job_role 直接报错而不是零召回', searchNoRole.status === 400 && searchNoRole.json.error.code === 'VALIDATION_FAILED', searchNoRole.json);

const opId = `smoke-import-${Date.now().toString(36)}`;
const importBody = {
  job_role: '前端开发',
  source_doc: 'smoke/mini.md',
  markdown: [
    '# 迷你题库',
    '',
    '## 冒烟分类',
    '',
    '### Q1：这是第一道冒题吗？',
    '',
    '答案要点 A。',
    '',
    '### Q2：这是第二道冒题吗？',
    '',
    '答案要点 B。',
  ].join('\n'),
};
const firstImport = await call('POST', '/knowledge/bagu/import', { body: importBody, headers: { 'op-id': opId } });
check('整块切片导入 201 且 2 块', firstImport.status === 201 && firstImport.json.chunkCount === 2, firstImport.json);

const replay = await call('POST', '/knowledge/bagu/import', { body: importBody, headers: { 'op-id': opId } });
check('同 op_id 回放不重复写', replay.status === 201 && replay.json.replayed === true, replay.json);
const stillThere = await call('GET', '/knowledge/bagu?job_role=前端开发&category=冒烟分类');
check('回放后库内仍是 2 块', stillThere.json.total === 2, { total: stillThere.json.total });

const badImport = await call('POST', '/knowledge/bagu/import', { body: { job_role: '前端开发', source_doc: 'x', markdown: '没有标题结构的纯文本' } });
check('无结构文档导入 → 400 并说明需要的结构', badImport.status === 400 && badImport.json.error.code === 'VALIDATION_FAILED', badImport.json);

const afterSmokeImport = await call('POST', '/knowledge/search', { body: { query: '这是第一道冒题吗', job_role: '前端开发', top_k: 3 } });
check('新导入切片立即可被召回（索引已失效重建）', afterSmokeImport.json.hits?.some((h: any) => h.title.includes('冒题')) === true, afterSmokeImport.json.hits?.map((h: any) => h.title));

/* 跨工作区隔离：上云前必须验的一次，私有切片不能被别的匿名工作区读到或覆盖 */
const otherClient = `${clientId}-other`;
const crossRead = await call('GET', '/knowledge/bagu?job_role=前端开发&category=冒烟分类', { clientId: otherClient });
check('其他工作区读不到别人的私有切片', crossRead.status === 200 && crossRead.json.total === 0, { total: crossRead.json.total });

const crossSearch = await call('POST', '/knowledge/search', {
  body: { query: '这是第一道冒题吗', job_role: '前端开发', top_k: 5 },
  clientId: otherClient,
});
check(
  '检索候选集同样按租户隔离',
  crossSearch.json.hits?.some((h: any) => h.title.includes('冒题')) === false,
  crossSearch.json.hits?.map((h: any) => h.title),
);

const crossImport = await call('POST', '/knowledge/bagu/import', { body: importBody, clientId: otherClient });
check('同名文档在不同工作区各自成块，主键不互相覆盖', crossImport.status === 201 && crossImport.json.chunkCount === 2, crossImport.json);
const ownerStillIntact = await call('GET', '/knowledge/bagu?job_role=前端开发&category=冒烟分类');
check('后一个租户的导入没有改写前一个租户的行', ownerStillIntact.json.total === 2, { total: ownerStillIntact.json.total });

const publicVisible = await call('GET', '/knowledge/bagu?job_role=后端开发&limit=1', { clientId: otherClient });
check('公共种子库对任意工作区可见', publicVisible.json.total >= 60 && publicVisible.json.items?.[0]?.embeddingReady === false, {
  total: publicVisible.json.total,
});

/* ------------------------------------------------- 4. 目标 JD 与简历版本链 */
const jdBody = {
  job_role: 'AI Agent 开发',
  title: 'AI Agent 实习·检索方向',
  content_md: '岗位职责：负责 RAG 检索链路评测与优化。\n任职要求：熟悉向量检索、重排与离线评测。',
};
const jdCreate = await call('POST', '/target_jds', { body: jdBody, headers: { 'op-id': 'smoke-jd-1' } });
check(
  '目标 JD 引入 201 且主键带租户前缀',
  jdCreate.status === 201 && jdCreate.json.item?.id?.startsWith(`jd:${clientId}:`),
  jdCreate.json?.item?.id,
);
const jdReplay = await call('POST', '/target_jds', { body: jdBody, headers: { 'op-id': 'smoke-jd-1' } });
check('同 op_id 回放 JD 引入不再写', jdReplay.json.replayed === true && jdReplay.json.item.id === jdCreate.json.item.id, jdReplay.json?.replayed);
const jdList = await call('GET', '/target_jds');
check('JD 列表只 1 条（回放未重复建资产）', jdList.json.total === 1, { total: jdList.json.total });

const resumeModules = (extra: string) => ({
  schemaVersion: 1,
  modules: [
    {
      moduleKey: 'basic_info',
      enabled: true,
      entries: [{ id: 'item:basic:1', moduleKey: 'basic_info', title: '林知远', fields: { name: '林知远', intent: 'AI Agent 开发实习', location: '可远程' } }],
    },
    {
      moduleKey: 'experience',
      enabled: true,
      entries: [
        {
          id: 'item:exp:1',
          moduleKey: 'experience',
          title: 'RAG 检索链路优化',
          fields: { name: 'RAG 检索链路优化', org: '某实验室', role: '算法实习生', highlights: `把召回 P95 降到 [待补充真实数值] ms${extra}` },
        },
      ],
    },
  ],
});

const resumeCreate = await call('POST', '/resumes', {
  body: { title: '演示简历', modules: resumeModules('') },
  headers: { 'op-id': 'smoke-res-1' },
});
const resumeId: string = resumeCreate.json.resume?.id ?? '';
const v1Id: string = resumeCreate.json.version?.id ?? '';
check(
  '简历 v1 落库且 content_md 由六模块真源单向渲染',
  resumeCreate.status === 201 && resumeCreate.json.version?.versionNo === 1 && resumeCreate.json.version?.contentMd?.startsWith('# 林知远'),
  resumeCreate.json?.version?.label,
);
check('缺字段自动补位并如实回报 issues', Array.isArray(resumeCreate.json.issues), resumeCreate.json?.issues?.length);

const verCreate = await call('POST', `/resumes/${resumeId}/versions`, {
  body: { modules: resumeModules('\n落地 BM25+向量双路融合'), changeSummary: '采纳修改建议' },
  headers: { 'op-id': 'smoke-ver-2' },
});
const v2Id: string = verCreate.json.version?.id ?? '';
check(
  '新版本号由服务端 MAX(version_no)+1 给出且记录父版本',
  verCreate.json.version?.versionNo === 2 && verCreate.json.version?.parentVersionId === v1Id,
  { no: verCreate.json.version?.versionNo, parent: verCreate.json.version?.parentVersionId },
);
const verReplay = await call('POST', `/resumes/${resumeId}/versions`, {
  body: { modules: resumeModules('\n落地 BM25+向量双路融合'), changeSummary: '采纳修改建议' },
  headers: { 'op-id': 'smoke-ver-2' },
});
check('同 op_id 回放不重复推进版本链', verReplay.json.replayed === true && verReplay.json.version.id === v2Id, verReplay.json?.version?.versionNo);
const resumeDetail = await call('GET', `/resumes/${resumeId}`);
check(
  '版本链共 2 环且 current_version_id 指向最新',
  resumeDetail.json.versions?.length === 2 && resumeDetail.json.resume?.currentVersionId === v2Id,
  { len: resumeDetail.json.versions?.length, cur: resumeDetail.json.resume?.currentVersionId },
);
check('渲染产物保留占位标记而非编造数值', resumeDetail.json.versions?.[1]?.contentMd?.includes('[待补充真实数值] ms') === true, resumeDetail.json.versions?.[1]?.changeSummary);

const analyzeGlobal = await call('POST', `/resumes/${resumeId}/analyze/global`, {
  body: { analysisMode: 'jd_targeted', jdId: jdCreate.json.item?.id },
});
check(
  '宏观诊断如实标注 stub 引擎与槽位',
  analyzeGlobal.status === 200 && analyzeGlobal.json.engine === 'stub' && String(analyzeGlobal.json.model).startsWith('stub:'),
  { engine: analyzeGlobal.json.engine, model: analyzeGlobal.json.model },
);
check(
  '诊断结构可被前端消费（summary 数组）',
  Array.isArray(analyzeGlobal.json.report?.summary) && analyzeGlobal.json.report.summary.length > 0,
  analyzeGlobal.json.report,
);

const exemplarImport = await call('POST', '/knowledge/exemplars', {
  body: {
    items: [
      {
        doc_title: '模范简历·脱敏样例',
        job_role: 'AI Agent 开发',
        section_type: 'experience',
        content_md: '## 项目·实习经历\n### 向量检索重排（2025.06-2025.09）\n- 技术栈：Python、Milvus、Reranker\n- 用离线评测集量化每段收益',
      },
    ],
  },
  headers: { 'op-id': 'smoke-ex-1' },
});
check('模范简历切片导入 201', exemplarImport.status === 201 && exemplarImport.json.written === 1, exemplarImport.json?.written);
const analyzeSection = await call('POST', `/resumes/${resumeId}/analyze/section`, {
  body: { moduleKey: 'experience', itemId: 'item:exp:1' },
});
check(
  '单块诊断按模块召回模范切片并给出引用',
  analyzeSection.json.exemplarRefs?.length === 1 && analyzeSection.json.result !== undefined,
  analyzeSection.json?.exemplarRefs?.map((r: any) => r.title),
);
const analyzeExtras = await call('POST', `/resumes/${resumeId}/analyze/section`, { body: { moduleKey: 'extras' } });
check('extras 未归类兜底不参与模范召回', analyzeExtras.json.exemplarRefs?.length === 0, analyzeExtras.json?.exemplarRefs);

/* ------------------------------------------- 5. 面试状态机（实战锁态与硬熔断） */
const longAnswer = '把召回链路拆成向量、关键词与重排三段，并用离线评测集量化每段收益。'.repeat(5);
const strictCreate = await call('POST', '/interviews', {
  body: { resumeVersionId: v2Id, mode: 'strict', questionCount: 2, followupLimit: 1, jobRole: 'AI Agent 开发', jdId: jdCreate.json.item?.id },
  headers: { 'op-id': 'smoke-int-1' },
});
const sid: string = strictCreate.json.session?.id ?? '';
const q1: string = strictCreate.json.questions?.[0]?.id ?? '';
const q2: string = strictCreate.json.questions?.[1]?.id ?? '';
check(
  'create 只规划题位槽、不调模型',
  strictCreate.status === 201 && strictCreate.json.questions?.length === 2 && strictCreate.json.questions.every((q: any) => q.prepared === false && q.pendingAction === 'prepare'),
  strictCreate.json?.questions?.map((q: any) => [q.seqIndex, q.questionType]),
);
check(
  '实战进行中在序列化层剥离绑定八股与判分结果',
  strictCreate.json.questions.every((q: any) => q.boundBaguChunkId === '' && q.evalResult === undefined),
  strictCreate.json?.questions?.[0],
);
check('靶向题位带 JD/Skill 溯源三元组', typeof strictCreate.json.questions?.[0]?.sourceTrace?.skillTopic === 'string', strictCreate.json?.questions?.[0]?.sourceTrace);

const lockEval = await call('GET', `/evaluations/${sid}`);
check('实战未交卷查批改 → 403 STRICT_MODE_FORBIDDEN', lockEval.status === 403 && lockEval.json.error?.code === 'STRICT_MODE_FORBIDDEN', lockEval.json?.error?.code);
const lockSkip = await call('POST', `/interviews/${sid}/skip`, { body: { question_id: q1 } });
check('实战跳题 → 403（按库内会话真态裁决，不看请求头善意）', lockSkip.status === 403 && lockSkip.json.error?.code === 'STRICT_MODE_FORBIDDEN', lockSkip.json?.error?.code);
const lockAnalysis = await call('GET', `/interviews/${sid}/questions/${q1}/analysis`);
check('实战中途看解析 → 403', lockAnalysis.status === 403, lockAnalysis.json?.error?.code);
const lockedAsk = await sse('向量检索召回率上不去怎么逐段排查？');
check('存在进行中 strict 会话时专业答疑被服务端锁', lockedAsk.status === 403 && lockedAsk.json?.error?.code === 'STRICT_MODE_FORBIDDEN', { status: lockedAsk.status, code: lockedAsk.json?.error?.code });
const guideAsk = await sse('这个产品怎么用？');
check(
  '锁态只封专业答疑，系统操作引导仍走 SSE 放行',
  guideAsk.status === 200 && guideAsk.contentType.startsWith('text/event-stream') && guideAsk.text.includes('[DONE]'),
  guideAsk.text.slice(0, 60),
);

const prep1 = await call('POST', `/interviews/${sid}/questions/${q1}/prepare`, { body: {}, headers: { 'op-id': 'smoke-prep-1' } });
check(
  '逐题出题只回题干，八股绑定在应试期间持续脱敏',
  prep1.json.question?.prepared === true && prep1.json.question?.mainQuestion?.length > 0 && prep1.json.question?.boundBaguChunkId === '',
  { bound: prep1.json.question?.boundBaguChunkId, stem: prep1.json.question?.mainQuestion?.slice(0, 30) },
);
check('出题后 pending_action 清空（崩溃续跑点已消费）', prep1.json.question?.pendingAction === null, prep1.json.question?.pendingAction);
const prep1Again = await call('POST', `/interviews/${sid}/questions/${q1}/prepare`, { body: {}, headers: { 'op-id': 'smoke-prep-1' } });
check('已出题的题重复 prepare 不再调模型', prep1Again.json.replayed === true, prep1Again.json?.replayed);

const answer1 = await call('POST', `/interviews/${sid}/answer`, {
  body: { question_id: q1, content: '先查分块与 embedding 质量，再上重排。' },
  headers: { 'op-id': 'smoke-a1' },
});
check('首轮作答进入追问', answer1.json.action === 'FOLLOW_UP' && answer1.json.followupRound === 1, { action: answer1.json.action, round: answer1.json.followupRound });
const answer2 = await call('POST', `/interviews/${sid}/answer`, {
  body: { question_id: q1, content: '补充：用离线评测集量化收益，失败样例回填题库。' },
  headers: { 'op-id': 'smoke-a2' },
});
check('追问达上限由代码熔断推进，不依赖模型自律', answer2.json.fuseHit === true && answer2.json.action === 'NEXT_QUESTION', { action: answer2.json.action, fuseHit: answer2.json.fuseHit });
const afterFuse = await call('GET', `/interviews/${sid}`);
const q1State = afterFuse.json.questions?.find((q: any) => q.id === q1);
check(
  '熔断后追问数恰好等于上限且对话线程只多一条追问',
  q1State?.followupCount === 1 && q1State?.followupLimit === 1 && q1State?.qaThread?.filter((t: any) => t.isFollowup).length === 1,
  { count: q1State?.followupCount, thread: q1State?.qaThread?.length },
);

const prep2 = await call('POST', `/interviews/${sid}/questions/${q2}/prepare`, { body: {}, headers: { 'op-id': 'smoke-prep-2' } });
check('末题同样先落题干再作答', prep2.json.question?.prepared === true && prep2.json.question?.boundBaguChunkId === '', prep2.json?.question?.pendingAction);
await call('POST', `/interviews/${sid}/answer`, { body: { question_id: q2, content: longAnswer }, headers: { 'op-id': 'smoke-b1' } });
const answerLast = await call('POST', `/interviews/${sid}/answer`, { body: { question_id: q2, content: longAnswer }, headers: { 'op-id': 'smoke-b2' } });
check('末题熔断即交卷（无剩余题位时 COMPLETED）', answerLast.json.action === 'COMPLETED' && answerLast.json.nextQuestionId === null, answerLast.json?.action);
const completed = await call('GET', `/interviews/${sid}`);
check('状态机推进到 completed', completed.json.session?.status === 'completed', completed.json?.session?.status);

const partial = await call('POST', `/evaluations/${sid}/finalize`, { body: {} });
check(
  '未评完就定稿返回 partial + 缺题清单，而不是静默零分',
  partial.json.status === 'partial' && partial.json.missing_question_ids?.length === 2,
  partial.json,
);
const eval1 = await call('POST', `/evaluations/${sid}/questions/${q1}`, { body: {}, headers: { 'op-id': 'smoke-ev-1' } });
check(
  '单题批改给出分数、标尺与出处引用',
  eval1.json.evalResult?.score === 4.5 && eval1.json.evalResult?.maxScore === 10 && eval1.json.evalResult?.standardAnswerMd?.length > 0 && eval1.json.evalResult?.baguSourceQuote?.length > 0,
  eval1.json?.evalResult,
);
const midFinal = await call('POST', `/evaluations/${sid}/finalize`, { body: {} });
check('部分批改时仍拒绝出整场分', midFinal.json.status === 'partial' && midFinal.json.missing_question_ids?.[0] === q2, midFinal.json?.missing_question_ids);
const eval2 = await call('POST', `/evaluations/${sid}/questions/${q2}`, { body: {}, headers: { 'op-id': 'smoke-ev-2' } });
check('长答案按标尺给到 8 分（stub 可复核）', eval2.json.evalResult?.score === 8, eval2.json?.evalResult?.score);
const finalize = await call('POST', `/evaluations/${sid}/finalize`, { body: {} });
check(
  '整场定稿归一到百分制并置 evaluated',
  finalize.json.status === 'ok' && typeof finalize.json.overallScore === 'number' && finalize.json.overallScore > 0,
  finalize.json,
);
const evalView = await call('GET', `/evaluations/${sid}`);
check(
  '交卷后批改可查，每题保留 source_doc 级溯源',
  evalView.json.session?.status === 'evaluated' && evalView.json.questions?.every((q: any) => q.boundBaguChunkId?.startsWith('bagu-') && q.evalResult),
  evalView.json?.session?.status,
);
const boundIds: string[] = (evalView.json.questions ?? []).map((q: any) => q.boundBaguChunkId);
check(
  '交卷后可见同场各题绑定不同八股切片',
  boundIds.length === 2 && new Set(boundIds).size === 2 && boundIds.every((id) => id.startsWith('bagu-')),
  boundIds,
);
const evalReplay = await call('POST', `/evaluations/${sid}/questions/${q1}`, { body: {}, headers: { 'op-id': 'smoke-ev-1' } });
check(
  '同 op_id 重放批改不二次调用模型，分数一致',
  evalReplay.json.replayed === true && evalReplay.json.evalResult?.score === eval1.json.evalResult?.score,
  { replayed: evalReplay.json.replayed, score: evalReplay.json.evalResult?.score },
);

/* ---------------------------------------------------- 6. 错题本快照与管理 */
const mistakeCommit = await call('POST', '/mistakes/batch', {
  body: { session_id: sid, question_ids: [q1, q2] },
  headers: { 'op-id': 'smoke-mk-1' },
});
check(
  '批量收录 2 条且主键为 mistake:{client}:{question}',
  mistakeCommit.status === 201 && mistakeCommit.json.count === 2 && mistakeCommit.json.items.every((m: any) => m.id === `mistake:${clientId}:${m.questionId}`),
  mistakeCommit.json?.items?.map((m: any) => m.id),
);
check('快照自带整块原文，来源后续删改不影响历史', mistakeCommit.json.items?.every((m: any) => m.baguSnapshotMd?.length > 0 && m.baguSourceDoc?.length > 0), mistakeCommit.json?.items?.[0]?.baguSourceDoc);
const mistakeReplay = await call('POST', '/mistakes/batch', {
  body: { session_id: sid, question_ids: [q1, q2] },
  headers: { 'op-id': 'smoke-mk-1' },
});
check('重放批量收录不重复写', mistakeReplay.json.replayed === true && mistakeReplay.json.count === 2, mistakeReplay.json?.replayed);
const mistakeList = await call('GET', '/mistakes');
check('错题本读回 2 条', mistakeList.json.total === 2, { total: mistakeList.json.total });
const mistakeMaster = await call('PATCH', `/mistakes/${mistakeCommit.json.items[0].id}`, { body: { mastery_status: 'mastered' } });
check('掌握态切换并累计复习次数', mistakeMaster.json.item?.masteryStatus === 'mastered' && mistakeMaster.json.item?.reviewCount === 1, mistakeMaster.json?.item?.reviewCount);
const mistakeBadMastery = await call('PATCH', `/mistakes/${mistakeCommit.json.items[0].id}`, { body: { mastery_status: 'done' } });
check('非法掌握态 → 400', mistakeBadMastery.status === 400 && mistakeBadMastery.json.error?.code === 'VALIDATION_FAILED', mistakeBadMastery.json?.error?.code);
const mistakeFilter = await call('GET', '/mistakes?mastery_status=mastered');
check('按掌握态过滤只回 1 条', mistakeFilter.json.total === 1, { total: mistakeFilter.json.total });
const mistakeDelete = await call('DELETE', `/mistakes/${mistakeCommit.json.items[1].id}`);
const afterMistakeDelete = await call('GET', '/mistakes');
check('软删除错题后列表少一条', mistakeDelete.json.deleted === true && afterMistakeDelete.json.total === 1, { total: afterMistakeDelete.json.total });

/* ------------------------------------------------ 7. 练习模式跳题与解析留痕 */
const practiceCreate = await call('POST', '/interviews', {
  body: { resumeVersionId: v2Id, mode: 'practice', questionCount: 2, followupLimit: 0, jobRole: 'AI Agent 开发' },
  headers: { 'op-id': 'smoke-pr-1' },
});
const psid: string = practiceCreate.json.session?.id ?? '';
const pq1: string = practiceCreate.json.questions?.[0]?.id ?? '';
const pq2: string = practiceCreate.json.questions?.[1]?.id ?? '';
const practiceAnalysisBefore = await call('GET', `/interviews/${psid}/questions/${pq1}/analysis`);
check('未出题时解析接口不编造八股内容（baguChunk 为 null）', practiceAnalysisBefore.status === 200 && practiceAnalysisBefore.json.baguChunk === null, practiceAnalysisBefore.json?.baguChunk);
const practicePrep = await call('POST', `/interviews/${psid}/questions/${pq1}/prepare`, { body: {}, headers: { 'op-id': 'smoke-pp-1' } });
check('练习模式出题成功', practicePrep.json.question?.prepared === true, practicePrep.json?.question?.mainQuestion);
const practiceSkip = await call('POST', `/interviews/${psid}/skip`, { body: { question_id: pq1 } });
check(
  '练习模式跳题写入 practice_flags 与 is_skipped',
  practiceSkip.json.question?.isSkipped === true && practiceSkip.json.question?.practiceFlags?.includes('skipped'),
  practiceSkip.json?.question?.practiceFlags,
);
const practiceAnalysis = await call('GET', `/interviews/${psid}/questions/${pq1}/analysis`);
check(
  '练习模式看解析留痕且返回整块原文',
  practiceAnalysis.json?.practiceFlags?.includes('viewed_analysis') === true && practiceAnalysis.json?.baguChunk?.contentMd?.includes('###'),
  practiceAnalysis.json?.practiceFlags,
);
const skippedEval = await call('POST', `/evaluations/${psid}/questions/${pq1}`, { body: {}, headers: { 'op-id': 'smoke-sp-ev-1' } });
check('跳题按 0 分记账，不因看了解析而给分', skippedEval.json.evalResult?.score === 0 && skippedEval.json.evalResult?.recommendMistake === true, skippedEval.json?.evalResult);
const practiceAsk = await sse('错题本复习节奏怎么安排？', { interviewMode: 'practice' });
check(
  '练习模式下助手返回 SSE 分帧且不含 Key',
  practiceAsk.status === 200 && practiceAsk.text.includes('data:') && !practiceAsk.text.includes('sk-'),
  practiceAsk.text.slice(0, 50),
);

/* --------------------------------------------- 8. 业务对象的跨工作区隔离 */
const otherResumes = await call('GET', '/resumes', { clientId: otherClient });
check('别的匿名工作区读不到我的简历', otherResumes.json.total === 0, { total: otherResumes.json.total });
const otherResumeGet = await call('GET', `/resumes/${resumeId}`, { clientId: otherClient });
check('猜他人简历 id → 404', otherResumeGet.status === 404 && otherResumeGet.json.error?.code === 'NOT_FOUND', otherResumeGet.json?.error?.code);
const otherInterviews = await call('GET', '/interviews', { clientId: otherClient });
check('他人面试会话不可见', otherInterviews.json.total === 0, { total: otherInterviews.json.total });
const otherAnswer = await call('POST', `/interviews/${sid}/answer`, { body: { question_id: q1, content: '越权作答' }, clientId: otherClient });
check('跨工作区作答 → 404 而非改写他人会话', otherAnswer.status === 404, { status: otherAnswer.status, code: otherAnswer.json?.error?.code });
const otherMistakes = await call('GET', '/mistakes', { clientId: otherClient });
check('他人错题本不可见', otherMistakes.json.total === 0, { total: otherMistakes.json.total });
const otherJds = await call('GET', '/target_jds', { clientId: otherClient });
check('他人目标 JD 不可见', otherJds.json.total === 0, { total: otherJds.json.total });
const otherCopilot = await sse('向量检索怎么加 rerank？', { clientId: otherClient });
check('他人的 strict 会话不会锁住我的助手', otherCopilot.status === 200, otherCopilot.status);

/* ------------------------------------------- 9. 新增闭环端点与视觉 OCR 隔离 */
const renameRes = await call('PATCH', `/resumes/${resumeId}`, { body: { title: 'AI Agent 精修版' } });
check('简历重命名 200 且标题生效', renameRes.status === 200 && renameRes.json.resume?.title === 'AI Agent 精修版', renameRes.json);
const syncVer = await call('PATCH', `/resumes/${resumeId}/versions/${v2Id}`, {
  body: { lastAnalysisReport: { versionId: v2Id, analyzedJdId: '', analyzedJdTitle: '通用', analyzedAt: 'now', suggestions: [] } },
});
check('同步版本分析快照 200', syncVer.status === 200 && syncVer.json.version?.id === v2Id, syncVer.json?.version?.id);
const extractRes = await call('POST', '/resumes/extract', { body: { markdown: '# 测试\n熟悉 RAG 与 Agent' } });
check('简历 Markdown 抽取接口返回有效六模块结构', extractRes.status === 200 && Array.isArray(extractRes.json.modules?.modules), extractRes.status);

const skillUpsert = await call('PUT', '/knowledge/skills/skill-smoke-1', {
  body: { name: '字节面经集', company: '字节跳动', jobRole: 'AI Agent 开发', rawContentMd: '考察 RAG 与工具调用' },
});
check('PUT /knowledge/skills/:id 写入/更新成功', skillUpsert.status === 200 && skillUpsert.json.updated === true, skillUpsert.json);
const skillDistill = await call('POST', '/knowledge/skills/distill', {
  body: { name: '字节面经集', company: '字节跳动', jobRole: 'AI Agent 开发', postsMd: '一面问了 Hybrid RAG 和状态机恢复' },
});
check(
  'POST /knowledge/skills/distill 返回结构化策略卡片',
  skillDistill.status === 200 && typeof skillDistill.json.skill?.projectWeight === 'number',
  skillDistill.json?.skill,
);

const uploadForm = new FormData();
uploadForm.append('file', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }), 'page1.jpg');
uploadForm.append('op_id', 'smoke-up-1');
const upRes = await fetch(`${BASE}/storage/upload`, {
  method: 'POST',
  headers: { 'X-Client-ID': clientId, 'X-Op-ID': 'smoke-up-1' },
  body: uploadForm,
});
const upJson = (await upRes.json()) as { storage_key?: string };
check('POST /storage/upload 上传成功返回 storage_key', upRes.status === 201 && Boolean(upJson.storage_key), upJson);
if (upJson.storage_key) {
  const ocrOk = await call('POST', '/parse/vision-ocr', {
    body: { storage_keys: [upJson.storage_key], file_name: 'page1.jpg' },
    headers: { 'op-id': 'smoke-ocr-1' },
  });
  check('POST /parse/vision-ocr 返回转写 Markdown', ocrOk.status === 200 && typeof ocrOk.json.markdown === 'string' && ocrOk.json.markdown.length > 0, ocrOk.json);
  const ocrCross = await call('POST', '/parse/vision-ocr', {
    body: { storage_keys: [upJson.storage_key], file_name: 'page1.jpg' },
    clientId: otherClient,
    headers: { 'op-id': 'smoke-ocr-cross' },
  });
  check('跨工作区视觉 OCR 读取他人 storage_key → 404', ocrCross.status === 404 && ocrCross.json.error?.code === 'NOT_FOUND', ocrCross.json);
}
const ocrOver = await call('POST', '/parse/vision-ocr', {
  body: { storage_keys: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'] },
});
check('视觉 OCR 超过 5 页 → 400 VALIDATION_FAILED', ocrOver.status === 400 && ocrOver.json.error?.code === 'VALIDATION_FAILED', ocrOver.json);

const delPractice = await call('DELETE', `/interviews/${psid}`);
check('软删除练习面试会话成功', delPractice.status === 200 && delPractice.json.deleted === true, delPractice.json);
const delResume = await call('DELETE', `/resumes/${resumeId}`);
check('软删除简历成功', delResume.status === 200 && delResume.json.deleted === true, delResume.json);

console.log(failures === 0 ? '[smoke] 全部通过' : `[smoke] ${failures} 项未通过`);
process.exit(failures === 0 ? 0 : 1);
