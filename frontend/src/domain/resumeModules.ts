import {
  CoreModuleKey,
  ModuleFieldDef,
  PoolModuleKey,
  ResumeEntry,
  ResumeModuleDef,
  ResumeModuleKey,
  ResumeModuleState,
  ResumeModules,
} from '../types';

export const PLACEHOLDER_MARK = '[待补充真实数值]';
const LOOSE_PLACEHOLDER_RE = /\[待补充[^\]]*\]/g;

export interface PlaceholderScanResult {
  count: number;
  snippets: string[];
}

/** 导出/保存前的占位体检：带方括号的 [待补充…] 与裸写的「待补充真实数值」都算 */
export function scanPlaceholders(markdown: string, snippetLimit = 3): PlaceholderScanResult {
  if (!markdown) return { count: 0, snippets: [] };
  const hitRe = /\[待补充[^\]]*\]|待补充真实数值/g;
  const count = (markdown.match(hitRe) ?? []).length;
  if (count === 0) return { count: 0, snippets: [] };
  const lineRe = /\[待补充[^\]]*\]|待补充真实数值/;
  const snippets: string[] = [];
  for (const raw of markdown.split(/\r?\n/)) {
    if (snippets.length >= snippetLimit) break;
    if (!lineRe.test(raw)) continue;
    const line = raw
      .replace(/^[#>\-*\s]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    const clipped = line.length > 72 ? `${line.slice(0, 72)}…` : line;
    if (!snippets.includes(clipped)) snippets.push(clipped);
  }
  return { count, snippets };
}

export const CORE_MODULE_ORDER: CoreModuleKey[] = [
  'basic_info',
  'education',
  'skills',
  'internship',
  'project',
  'extras',
  'summary',
];

export const POOL_MODULE_ORDER: PoolModuleKey[] = [
  'papers',
  'open_source',
  'awards',
  'leadership',
  'languages',
];

const text = (
  key: string,
  label: string,
  placeholder?: string,
  options?: { multiline?: boolean; bulletList?: boolean },
): ModuleFieldDef => ({
  key,
  label,
  placeholder,
  multiline: options?.multiline,
  bulletList: options?.bulletList,
});

export const CORE_MODULES: ResumeModuleDef[] = [
  {
    key: 'basic_info',
    label: '基础信息',
    group: 'core',
    entryLabel: '信息项',
    multiple: true,
    exemplarRecall: false,
    fields: [
      text('label', '标题', '如 姓名 / 求职意向 / 邮箱 / GitHub'),
      text('value', '内容', '如 林知远 / AI Agent 开发实习'),
    ],
  },
  {
    key: 'education',
    label: '教育背景',
    group: 'core',
    entryLabel: '教育经历',
    multiple: true,
    exemplarRecall: false,
    fields: [
      text('school', '学校'),
      text('major', '专业 / 学历', '如 计算机科学与技术（2027 届本科）'),
      text('period', '时间', '如 2023.09 - 2027.06'),
      text('gpa', 'GPA / 排名', `如 3.7/4.0（专业前 5%）`),
      text('courses', '主修课程 / 荣誉', '留空不展示', { multiline: true }),
    ],
  },
  {
    key: 'skills',
    label: '专业技能',
    group: 'core',
    entryLabel: '技能条目',
    multiple: true,
    exemplarRecall: false,
    fields: [
      text('group', '技能方向', '如 语言与工程 / LLM 与 Agent'),
      text('items', '技能内容', '用顿号分隔具体技术锚点', { multiline: true }),
    ],
  },
  {
    key: 'internship',
    label: '实习经历',
    group: 'core',
    entryLabel: '实习经历',
    multiple: true,
    exemplarRecall: true,
    fields: [
      text('company', '公司名称', '如 字节跳动 / 某科技公司'),
      text('role', '岗位名称', '如 AI Agent 开发实习生'),
      text('period', '时间', '如 2026.06 - 2026.09'),
      text('highlights', '工作内容与成果', '输入一条具体产出或指标', { bulletList: true }),
    ],
  },
  {
    key: 'project',
    label: '项目经历',
    group: 'core',
    entryLabel: '项目经历',
    multiple: true,
    exemplarRecall: true,
    fields: [
      text('name', '项目名称', '如 多源技术文档混合检索问答 Agent'),
      text('period', '时间', '如 2026.06 - 2026.10'),
      text('stack', '技术栈', '如 FastAPI / LangGraph / PostgreSQL'),
      text('role', '角色', '如 核心开发 / 检索链路负责人'),
      text('description', '项目描述', '简述项目背景、目标与核心架构', { multiline: true }),
      text('highlights', '项目亮点', '输入一条项目难点、方案取舍或量化成果', { bulletList: true }),
    ],
  },
  {
    key: 'extras',
    label: '附加信息',
    group: 'core',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', '输入竞赛、证书或其他补充内容', { multiline: true })],
  },
  {
    key: 'summary',
    label: '自我评价',
    group: 'core',
    entryLabel: '自我评价',
    multiple: false,
    exemplarRecall: false,
    fields: [text('content', '内容', '落到可被追问的事实，留空不展示', { multiline: true })],
  },
];

export const POOL_MODULES: ResumeModuleDef[] = [
  {
    key: 'papers',
    label: '论文与专利',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', '如 论文题目 / 会议期刊 / 作者排序 / 链接', { multiline: true })],
  },
  {
    key: 'open_source',
    label: '开源经历',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', '如 仓库名、角色、核心 PR 或 Star 指标', { multiline: true })],
  },
  {
    key: 'awards',
    label: '荣誉奖项',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', '如 奖项名称、级别与时间', { multiline: true })],
  },
  {
    key: 'leadership',
    label: '校园经历',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', '如 组织、职务、时间与主要成果', { multiline: true })],
  },
  {
    key: 'languages',
    label: '语言能力',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', '如 CET-6 610 / 雅思 7.5', { multiline: true })],
  },
];

/** 自定义模块无需标题字段，直接写内容，每条可自由增删 */
const CUSTOM_FIELDS: ModuleFieldDef[] = [
  text('content', '内容', '输入该条目内容，留空不占简历位置', { multiline: true }),
];

const ALL_DEFS = [...CORE_MODULES, ...POOL_MODULES];
const defIndex = new Map<string, ResumeModuleDef>(ALL_DEFS.map((d) => [d.key, d]));

export function getModuleDef(key: ResumeModuleKey): ResumeModuleDef {
  const known = defIndex.get(key);
  if (known) return known;
  return {
    key,
    label: key.replace(/^custom:/, '') || '自定义模块',
    group: 'custom',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: CUSTOM_FIELDS,
  };
}

export function isCustomModuleKey(key: ResumeModuleKey): boolean {
  return !defIndex.has(key);
}

export function makeCustomModuleKey(label: string): string {
  return `custom:${label}`;
}

let idSeq = 0;
export function nextEntryId(moduleKey: ResumeModuleKey): string {
  idSeq += 1;
  return `item:${moduleKey}:${Date.now().toString(36)}${idSeq.toString(36)}`;
}

export function createEntry(moduleKey: ResumeModuleKey): ResumeEntry {
  const def = getModuleDef(moduleKey);
  return {
    id: nextEntryId(moduleKey),
    moduleKey,
    title: '',
    fields: Object.fromEntries(def.fields.map((f) => [f.key, ''])),
  };
}

export function createDefaultModules(): ResumeModules {
  return {
    schemaVersion: 2,
    modules: CORE_MODULE_ORDER.map((key) => ({
      moduleKey: key,
      enabled: true,
      entries: [],
    })),
  };
}

function moduleState(modules: ResumeModules, key: ResumeModuleKey): ResumeModuleState {
  let state = modules.modules.find((m) => m.moduleKey === key);
  if (!state) {
    state = { moduleKey: key, enabled: true, entries: [] };
    modules.modules.push(state);
  }
  return state;
}

export function isModuleEnabled(modules: ResumeModules, key: ResumeModuleKey): boolean {
  return modules.modules.some((m) => m.moduleKey === key && m.enabled);
}

export function setModuleEnabled(
  modules: ResumeModules,
  key: ResumeModuleKey,
  enabled: boolean,
): ResumeModules {
  const next = cloneModules(modules);
  const state = moduleState(next, key);
  state.enabled = enabled;
  if (enabled && state.entries.length === 0) state.entries.push(createEntry(key));
  return next;
}

export function removeModule(modules: ResumeModules, key: ResumeModuleKey): ResumeModules {
  const next = cloneModules(modules);
  next.modules = next.modules.filter((m) => m.moduleKey !== key);
  return next;
}

export function addEntry(modules: ResumeModules, key: ResumeModuleKey): ResumeModules {
  const next = cloneModules(modules);
  moduleState(next, key).entries.push(createEntry(key));
  return next;
}

export function removeEntry(modules: ResumeModules, key: ResumeModuleKey, entryId: string): ResumeModules {
  const next = cloneModules(modules);
  const state = moduleState(next, key);
  state.entries = state.entries.filter((e) => e.id !== entryId);
  return next;
}

export function moveEntry(
  modules: ResumeModules,
  key: ResumeModuleKey,
  entryId: string,
  direction: -1 | 1,
): ResumeModules {
  const next = cloneModules(modules);
  const state = moduleState(next, key);
  const from = state.entries.findIndex((e) => e.id === entryId);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= state.entries.length) return modules;
  [state.entries[from], state.entries[to]] = [state.entries[to], state.entries[from]];
  return next;
}

export function setEntryField(
  modules: ResumeModules,
  key: ResumeModuleKey,
  entryId: string,
  fieldKey: string,
  value: string,
): ResumeModules {
  const next = cloneModules(modules);
  const state = moduleState(next, key);
  const entry = state.entries.find((e) => e.id === entryId);
  if (!entry) return modules;
  entry.fields[fieldKey] = value;
  entry.title = deriveEntryTitle(key, entry.fields);
  return next;
}

export function findEntryFields(
  modules: ResumeModules,
  itemId: string,
): Record<string, string> | undefined {
  for (const state of modules.modules) {
    const entry = state.entries.find((e) => e.id === itemId);
    if (entry) return entry.fields;
  }
  return undefined;
}

/** 条目是否有任意非空内容：全空条目不渲染、不占简历位置 */
export function hasEntryContent(entry: ResumeEntry): boolean {
  return Object.values(entry.fields).some((v) => (v ?? '').trim().length > 0);
}

/** 将 bulletList 字段拆为非空子点数组 */
/** 视觉 OCR 常把原文的项目符号（●、⚪、▪ 等）当正文转写，统一剥掉，只保留一层 Markdown 圆点 */
const LEADING_BULLET_GLYPHS = /^[\s\uFE0F]*[-*•·●○◉◦▪▫‣∙⚪⚫🔹🔸🔵▶▸►→✓✔]+[\s\uFE0F]*/;

export function stripLeadingBullet(raw: string): string {
  let out = (raw ?? '').trim();
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(LEADING_BULLET_GLYPHS, '');
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

export function parseBulletItems(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split('\n')
    .map((l) => stripLeadingBullet(l))
    .filter(Boolean);
}

export function normalizeModules(modules: ResumeModules): ResumeModules {
  const next = cloneModules(modules);
  for (const state of next.modules) {
    const def = getModuleDef(state.moduleKey);
    for (const entry of state.entries) {
      entry.moduleKey = state.moduleKey;
      for (const field of def.fields) {
        if (typeof entry.fields[field.key] !== 'string') entry.fields[field.key] = '';
      }
      entry.title = deriveEntryTitle(state.moduleKey, entry.fields);
    }
  }
  return next;
}

export function deriveEntryTitle(moduleKey: ResumeModuleKey, fields: Record<string, string>): string {
  const primary: Record<string, string[]> = {
    basic_info: ['label', 'value'],
    education: ['school', 'major'],
    skills: ['group', 'items'],
    internship: ['company', 'role'],
    project: ['name', 'role'],
    summary: ['content'],
    extras: ['content'],
  };
  const candidates = primary[moduleKey] ?? getModuleDef(moduleKey).fields.map((f) => f.key);
  for (const key of candidates) {
    const value = (fields[key] ?? '').trim();
    if (value) return value.split('\n')[0].slice(0, 36);
  }
  return '';
}

export function countEntries(modules: ResumeModules): number {
  return modules.modules
    .filter((m) => m.enabled)
    .reduce((sum, m) => sum + m.entries.filter(hasEntryContent).length, 0);
}

function cloneModules(modules: ResumeModules): ResumeModules {
  return {
    schemaVersion: modules.schemaVersion,
    modules: modules.modules.map((m) => ({
      moduleKey: m.moduleKey,
      enabled: m.enabled,
      entries: m.entries.map((e) => ({
        id: e.id,
        moduleKey: e.moduleKey,
        title: e.title,
        fields: { ...e.fields },
      })),
    })),
  };
}

/* ---------------------------------------------------------------- 渲染（空值不占位置） */

export function orderedEnabledStates(modules: ResumeModules): ResumeModuleState[] {
  const head = CORE_MODULE_ORDER.filter((k) => k !== 'summary' && isModuleEnabled(modules, k));
  const pool = POOL_MODULE_ORDER.filter((k) => isModuleEnabled(modules, k));
  const custom = modules.modules
    .filter((m) => m.enabled && isCustomModuleKey(m.moduleKey))
    .map((m) => m.moduleKey);
  const tail = isModuleEnabled(modules, 'summary') ? ['summary' as ResumeModuleKey] : [];
  const keys = [...head, ...pool, ...custom, ...tail];
  return keys
    .map((k) => modules.modules.find((m) => m.moduleKey === k))
    .filter((m): m is ResumeModuleState => Boolean(m));
}

/** 六模块结构化字段 → 标准 Markdown（单向生成；空字段/空条目/全空模块一律不渲染、不占位） */
export function renderResumeContentMd(modules: ResumeModules): string {
  const blocks: string[] = [];

  // 1. 基础信息（标题 + 内容多条）
  const basicState = modules.modules.find((m) => m.moduleKey === 'basic_info' && m.enabled);
  const basicItems = (basicState?.entries ?? []).filter(hasEntryContent);
  if (basicItems.length > 0) {
    const nameItem = basicItems.find((e) => /^姓名$/i.test((e.fields.label ?? '').trim()));
    const nameVal = nameItem?.fields.value?.trim();
    const rest = basicItems
      .filter((e) => e !== nameItem)
      .map((e) => {
        const l = (e.fields.label ?? '').trim();
        const v = (e.fields.value ?? '').trim();
        if (!v) return '';
        return l ? `${l}：${v}` : v;
      })
      .filter(Boolean);

    const headLines: string[] = [];
    if (nameVal) headLines.push(`# ${nameVal}`);
    if (rest.length > 0) headLines.push(rest.join(' / '));
    if (headLines.length > 0) blocks.push(headLines.join('\n\n'));
  }

  // 2. 其他模块
  for (const state of orderedEnabledStates(modules)) {
    if (state.moduleKey === 'basic_info') continue;
    const activeEntries = state.entries.filter(hasEntryContent);
    if (activeEntries.length === 0) continue;

    const def = getModuleDef(state.moduleKey);
    const lines: string[] = [`## ${def.label}`];

    for (const entry of activeEntries) {
      const f = entry.fields;

      if (state.moduleKey === 'education') {
        const school = (f.school ?? '').trim();
        const period = (f.period ?? '').trim();
        const major = (f.major ?? '').trim();
        const gpa = (f.gpa ?? '').trim();
        const courses = (f.courses ?? '').trim();
        const header = [school, period ? `（${period}）` : ''].filter(Boolean).join('');
        if (header) lines.push(`### ${header}`);
        if (major) lines.push(`- 专业 / 学历：${major}`);
        if (gpa) lines.push(`- GPA / 排名：${gpa}`);
        if (courses) lines.push(`- 主修课程 / 荣誉：${courses}`);
        continue;
      }

      if (state.moduleKey === 'skills') {
        const group = (f.group ?? '').trim();
        const items = (f.items ?? '').trim().replace(/\n+/g, '、');
        if (group && items) lines.push(`- **${group}**：${items}`);
        else if (items) lines.push(`- ${items}`);
        else if (group) lines.push(`- **${group}**`);
        continue;
      }

      if (state.moduleKey === 'internship') {
        const company = (f.company ?? '').trim();
        const role = (f.role ?? '').trim();
        const period = (f.period ?? '').trim();
        const bullets = parseBulletItems(f.highlights);
        const titlePart = [company, role].filter(Boolean).join(' · ');
        if (titlePart || period) {
          lines.push(`### ${titlePart}${period ? `（${period}）` : ''}`);
        }
        for (const b of bullets) lines.push(`- ${b}`);
        continue;
      }

      if (state.moduleKey === 'project') {
        const name = (f.name ?? '').trim();
        const period = (f.period ?? '').trim();
        const role = (f.role ?? '').trim();
        const stack = (f.stack ?? '').trim();
        const desc = (f.description ?? '').trim();
        const bullets = parseBulletItems(f.highlights);
        if (name || period) {
          lines.push(`### ${name}${period ? `（${period}）` : ''}`);
        }
        const meta = [role ? `角色：${role}` : '', stack ? `技术栈：${stack}` : ''].filter(Boolean);
        if (meta.length > 0) lines.push(`- ${meta.join(' ｜ ')}`);
        if (desc) lines.push(`- 项目描述：${desc.replace(/\n+/g, ' ')}`);
        for (const b of bullets) lines.push(`- ${b}`);
        continue;
      }

      // summary / extras / pool / custom：无标题字段，直接渲染内容
      const content = (f.content ?? '').trim();
      if (!content) continue;
      if (state.moduleKey === 'summary') {
        lines.push(content);
      } else {
        for (const l of content.split('\n').map((x) => stripLeadingBullet(x)).filter(Boolean)) {
          lines.push(`- ${l}`);
        }
      }
    }

    if (lines.length > 1) blocks.push(lines.join('\n'));
  }

  return blocks.length > 0
    ? `${blocks.join('\n\n')}\n`.replace(LOOSE_PLACEHOLDER_RE, PLACEHOLDER_MARK)
    : '';
}

/* ---------------------------------------------------------------- 解析（.md → 结构化模块） */

const HEADING_ALIASES: Record<string, CoreModuleKey> = {
  基础信息: 'basic_info',
  基本信息: 'basic_info',
  个人信息: 'basic_info',
  联系方式: 'basic_info',
  教育背景: 'education',
  教育经历: 'education',
  专业技能: 'skills',
  技能栈: 'skills',
  核心技术栈: 'skills',
  技术栈: 'skills',
  技能: 'skills',
  实习经历: 'internship',
  工作经历: 'internship',
  工作经验: 'internship',
  实习与工作经历: 'internship',
  '实习/工作经历': 'internship',
  工作与实习经历: 'internship',
  研发经历: 'internship',
  项目经历: 'project',
  项目经验: 'project',
  '项目·实习经历': 'project',
  '项目/实习经历': 'project',
  附加信息: 'extras',
  其他: 'extras',
  自我评价: 'summary',
  个人总结: 'summary',
  总结: 'summary',
};

const POOL_ALIASES: Record<string, PoolModuleKey> = {
  论文与专利: 'papers',
  论文: 'papers',
  专利: 'papers',
  开源经历: 'open_source',
  开源影响力: 'open_source',
  开源项目: 'open_source',
  荣誉奖项: 'awards',
  奖项: 'awards',
  竞赛: 'awards',
  校园经历: 'leadership',
  学生工作经历: 'leadership',
  社团经历: 'leadership',
  语言能力: 'languages',
};

function normalizeHeading(raw: string): string {
  return raw.replace(/\s+/g, '').replace(/[（(].*?[)）]$/, '').trim();
}

function matchModuleKey(rawHeading: string): ResumeModuleKey | null {
  const heading = normalizeHeading(rawHeading);
  if (!heading) return null;
  for (const [alias, key] of Object.entries(HEADING_ALIASES)) {
    if (heading === alias || heading.includes(alias)) return key;
  }
  for (const [alias, key] of Object.entries(POOL_ALIASES)) {
    if (heading === alias || heading.includes(alias)) return key;
  }
  return null;
}

function splitKeyValue(line: string): [string, string] | null {
  const cleaned = line.replace(/^[-*]\s*/, '').replace(/\*\*/g, '').trim();
  const sep = cleaned.search(/[：:]/);
  if (sep <= 0) return null;
  const k = cleaned.slice(0, sep).trim();
  const v = cleaned.slice(sep + 1).trim();
  if (!k || !v) return null;
  return [k, v];
}

function stripPeriod(name: string): { name: string; period?: string } {
  const m = name.match(/^(.*?)[（(]\s*([0-9]{4}[^)）]*)[)）]\s*$/);
  if (!m) return { name: name.trim() };
  return { name: m[1].trim(), period: m[2].trim() };
}

interface RawBlock {
  heading: string | null;
  lines: string[];
}

function splitByHeading(md: string): { preamble: string[]; blocks: RawBlock[] } {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const preamble: string[] = [];
  const blocks: RawBlock[] = [];
  let current: RawBlock | null = null;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      if (current) blocks.push(current);
      current = { heading: h2[1].trim(), lines: [] };
      continue;
    }
    if (!current) preamble.push(line);
    else current.lines.push(line);
  }
  if (current) blocks.push(current);
  return { preamble, blocks };
}

/** 规则版 `.md → 模块结构化字段` 抽取，未归类段落自动落入 extras 不丢内容 */
export function parseMarkdownToModules(md: string): ResumeModules {
  const modules = createDefaultModules();
  const pending: Partial<Record<ResumeModuleKey, ResumeEntry[]>> = {};
  const { preamble, blocks } = splitByHeading(md);

  const pushEntry = (key: ResumeModuleKey, entry: ResumeEntry) => {
    pending[key] = [...(pending[key] ?? []), entry];
  };

  // 解析顶部 # 姓名 与基础信息行
  for (const rawLine of preamble) {
    const t = rawLine.trim();
    if (!t) continue;
    if (t.startsWith('#')) {
      const nameEntry = createEntry('basic_info');
      nameEntry.fields.label = '姓名';
      nameEntry.fields.value = t.replace(/^#+\s*/, '').trim();
      if (nameEntry.fields.value) pushEntry('basic_info', nameEntry);
      continue;
    }
    for (const seg of t.split(/\s*[/／|｜]\s*/).map((s) => s.trim()).filter(Boolean)) {
      const kv = splitKeyValue(seg);
      const entry = createEntry('basic_info');
      if (kv) {
        entry.fields.label = kv[0];
        entry.fields.value = kv[1];
      } else {
        entry.fields.label = '';
        entry.fields.value = seg;
      }
      pushEntry('basic_info', entry);
    }
  }

  for (const block of blocks) {
    const heading = block.heading ?? '';
    const key = matchModuleKey(heading);
    const body = block.lines;

    if (key === 'basic_info') {
      for (const line of body) {
        const t = line.trim();
        if (!t) continue;
        const kv = splitKeyValue(t);
        const entry = createEntry('basic_info');
        if (kv) {
          entry.fields.label = kv[0];
          entry.fields.value = kv[1];
        } else {
          entry.fields.value = stripLeadingBullet(t);
        }
        pushEntry('basic_info', entry);
      }
      continue;
    }

    if (key === 'summary') {
      const textBody = body.map((l) => l.trim()).filter(Boolean).join('\n');
      if (textBody) {
        const entry = createEntry('summary');
        entry.fields.content = textBody;
        pushEntry('summary', entry);
      }
      continue;
    }

    if (key === 'skills') {
      for (const line of body) {
        const t = line.trim();
        if (!t) continue;
        const kv = splitKeyValue(t);
        const entry = createEntry('skills');
        if (kv) {
          entry.fields.group = kv[0];
          entry.fields.items = kv[1];
        } else {
          entry.fields.group = '';
          entry.fields.items = stripLeadingBullet(t);
        }
        pushEntry('skills', entry);
      }
      continue;
    }

    if (key === 'education') {
      let current: ResumeEntry | null = null;
      for (const line of body) {
        const t = line.trim();
        if (!t) continue;
        const sub = t.match(/^###\s+(.+)$/);
        if (sub) {
          if (current) pushEntry('education', current);
          current = createEntry('education');
          const { name, period } = stripPeriod(sub[1]);
          current.fields.school = name;
          if (period) current.fields.period = period;
          continue;
        }
        if (t.startsWith('-') || t.startsWith('*')) {
          if (!current) current = createEntry('education');
          const kv = splitKeyValue(t);
          if (kv) {
            if (/学校/.test(kv[0])) current.fields.school = kv[1];
            else if (/专业|学历/.test(kv[0])) current.fields.major = kv[1];
            else if (/GPA|排名/i.test(kv[0])) current.fields.gpa = kv[1];
            else if (/课程|荣誉/.test(kv[0])) current.fields.courses = kv[1];
            else if (/时间/.test(kv[0])) current.fields.period = kv[1];
            else {
              current.fields.school = current.fields.school || kv[0];
              current.fields.major = current.fields.major || kv[1];
            }
          } else {
            current.fields.major = current.fields.major || stripLeadingBullet(t);
          }
          continue;
        }
        if (current) pushEntry('education', current);
        current = createEntry('education');
        const parts = t.split(/[\/／]/).map((p) => p.trim());
        current.fields.school = parts[0] ?? '';
        current.fields.major = parts[1] ?? '';
      }
      if (current) pushEntry('education', current);
      continue;
    }

    if (key === 'internship') {
      let current: ResumeEntry | null = null;
      for (const line of body) {
        const t = line.trim();
        if (!t) continue;
        const sub = t.match(/^###\s+(.+)$/);
        if (sub) {
          if (current) pushEntry('internship', current);
          current = createEntry('internship');
          const { name, period } = stripPeriod(sub[1]);
          const parts = name.split(/\s*[·|｜/-]\s*/);
          current.fields.company = parts[0] ?? name;
          if (parts[1]) current.fields.role = parts.slice(1).join(' · ');
          if (period) current.fields.period = period;
          continue;
        }
        if (!current) current = createEntry('internship');
        const kv = splitKeyValue(t);
        if (kv && /公司|部门/.test(kv[0])) current.fields.company = kv[1];
        else if (kv && /岗位|职责|角色/.test(kv[0])) current.fields.role = kv[1];
        else if (kv && /时间/.test(kv[0])) current.fields.period = kv[1];
        else {
          const item = stripLeadingBullet(t);
          current.fields.highlights = current.fields.highlights ? `${current.fields.highlights}\n${item}` : item;
        }
      }
      if (current) pushEntry('internship', current);
      continue;
    }

    if (key === 'project') {
      let current: ResumeEntry | null = null;
      for (const line of body) {
        const t = line.trim();
        if (!t) continue;
        const sub = t.match(/^###\s+(.+)$/);
        if (sub) {
          if (current) pushEntry('project', current);
          current = createEntry('project');
          const { name, period } = stripPeriod(sub[1]);
          current.fields.name = name;
          if (period) current.fields.period = period;
          continue;
        }
        if (!current) current = createEntry('project');
        const cleanLine = stripLeadingBullet(t);
        if (/角色[：:].+技术栈[：:]/.test(cleanLine)) {
          const [p1, p2] = cleanLine.split(/\s*[|｜]\s*/);
          const kv1 = p1 ? splitKeyValue(p1) : null;
          const kv2 = p2 ? splitKeyValue(p2) : null;
          if (kv1) current.fields.role = kv1[1];
          if (kv2) current.fields.stack = kv2[1];
          continue;
        }
        const kv = splitKeyValue(t);
        if (kv && /职责|角色/.test(kv[0])) current.fields.role = kv[1];
        else if (kv && /技术栈/.test(kv[0])) current.fields.stack = kv[1];
        else if (kv && /项目描述|背景|简介/.test(kv[0])) current.fields.description = kv[1];
        else {
          current.fields.highlights = current.fields.highlights
            ? `${current.fields.highlights}\n${cleanLine}`
            : cleanLine;
        }
      }
      if (current) pushEntry('project', current);
      continue;
    }

    // pool / extras / 未知模块（直接存内容，不丢信息）
    const targetKey = key ?? makeCustomModuleKey(heading || '附加信息');
    const contentLines = body.map((l) => stripLeadingBullet(l)).filter(Boolean);
    for (const item of contentLines) {
      const entry = createEntry(targetKey);
      entry.fields.content = item;
      pushEntry(targetKey, entry);
    }
  }

  for (const [key, entries] of Object.entries(pending)) {
    if (!entries?.length) continue;
    const state = moduleState(modules, key);
    state.enabled = true;
    state.entries.push(...entries);
  }

  const anyModule = modules.modules.some((m) => m.entries.length > 0);
  if (!anyModule && md.trim()) {
    const entry = createEntry('extras');
    entry.fields.content = md.trim();
    moduleState(modules, 'extras').entries.push(entry);
  }

  // 导入解析没有内容的模块（如附加信息 / 自我评价）不默认展示，避免编辑器出现空卡片
  for (const state of modules.modules) {
    if (state.moduleKey !== 'basic_info' && !state.entries.some(hasEntryContent)) state.enabled = false;
  }

  return normalizeModules(modules);
}

export function normalizePlaceholders(value: string): string {
  return value.replace(LOOSE_PLACEHOLDER_RE, PLACEHOLDER_MARK);
}
