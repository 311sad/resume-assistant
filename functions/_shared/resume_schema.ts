/**
 * 简历结构化真源（sections_json）的服务端契约：模块定义、校验、渲染与模范召回门控。
 * 与 frontend/src/domain/resumeModules.ts 保持一致：
 * - basic_info：多条可增删（标题 + 内容）；
 * - internship：公司名称 + 岗位名称 + 时间 + 工作内容与成果；
 * - project：项目名称 + 时间 + 技术栈 + 角色 + 项目描述 + 项目亮点（支持子点）；
 * - extras / summary / pool / custom：无标题字段，直接写内容；
 * - 空字段 / 空条目 / 全空模块一律不渲染、不占简历位置。
 */

export type CoreModuleKey =
  | 'basic_info'
  | 'education'
  | 'skills'
  | 'internship'
  | 'project'
  | 'extras'
  | 'summary';

export type PoolModuleKey = 'papers' | 'open_source' | 'awards' | 'leadership' | 'languages';

export type ResumeModuleKey = CoreModuleKey | PoolModuleKey | (string & {});

export interface ModuleFieldDef {
  key: string;
  label: string;
  placeholder?: string;
  multiline?: boolean;
  bulletList?: boolean;
}

export interface ResumeModuleDef {
  key: ResumeModuleKey;
  label: string;
  group: 'core' | 'pool' | 'custom';
  entryLabel: string;
  multiple: boolean;
  exemplarRecall: boolean;
  fields: ModuleFieldDef[];
}

export interface ResumeEntry {
  id: string;
  moduleKey: ResumeModuleKey;
  title: string;
  fields: Record<string, string>;
}

export interface ResumeModuleState {
  moduleKey: ResumeModuleKey;
  enabled: boolean;
  entries: ResumeEntry[];
}

export interface ResumeModules {
  schemaVersion: number;
  modules: ResumeModuleState[];
}

export const SECTIONS_SCHEMA_VERSION = 2;
export const PLACEHOLDER_MARK = '[待补充真实数值]';
const LOOSE_PLACEHOLDER_RE = /\[待补充[^\]]*\]/g;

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

export const CORE_MODULES: ResumeModuleDef[] = [
  {
    key: 'basic_info',
    label: '基础信息',
    group: 'core',
    entryLabel: '信息项',
    multiple: true,
    exemplarRecall: false,
    fields: [text('label', '标题'), text('value', '内容')],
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
      text('major', '专业 / 学历'),
      text('period', '时间'),
      text('gpa', 'GPA / 排名'),
      text('courses', '主修课程 / 荣誉', undefined, { multiline: true }),
    ],
  },
  {
    key: 'skills',
    label: '专业技能',
    group: 'core',
    entryLabel: '技能条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('group', '技能方向'), text('items', '技能内容', undefined, { multiline: true })],
  },
  {
    key: 'internship',
    label: '实习经历',
    group: 'core',
    entryLabel: '实习经历',
    multiple: true,
    exemplarRecall: true,
    fields: [
      text('company', '公司名称'),
      text('role', '岗位名称'),
      text('period', '时间'),
      text('highlights', '工作内容与成果', undefined, { bulletList: true }),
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
      text('name', '项目名称'),
      text('period', '时间'),
      text('stack', '技术栈'),
      text('role', '角色'),
      text('description', '项目描述', undefined, { multiline: true }),
      text('highlights', '项目亮点', undefined, { bulletList: true }),
    ],
  },
  {
    key: 'extras',
    label: '附加信息',
    group: 'core',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', undefined, { multiline: true })],
  },
  {
    key: 'summary',
    label: '自我评价',
    group: 'core',
    entryLabel: '自我评价',
    multiple: false,
    exemplarRecall: false,
    fields: [text('content', '内容', undefined, { multiline: true })],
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
    fields: [text('content', '内容', undefined, { multiline: true })],
  },
  {
    key: 'open_source',
    label: '开源经历',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', undefined, { multiline: true })],
  },
  {
    key: 'awards',
    label: '荣誉奖项',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', undefined, { multiline: true })],
  },
  {
    key: 'leadership',
    label: '校园经历',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', undefined, { multiline: true })],
  },
  {
    key: 'languages',
    label: '语言能力',
    group: 'pool',
    entryLabel: '条目',
    multiple: true,
    exemplarRecall: false,
    fields: [text('content', '内容', undefined, { multiline: true })],
  },
];

const CUSTOM_FIELDS: ModuleFieldDef[] = [text('content', '内容', undefined, { multiline: true })];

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

export function isModuleEnabled(modules: ResumeModules, key: ResumeModuleKey): boolean {
  return modules.modules.some((m) => m.moduleKey === key && m.enabled);
}

export function hasEntryContent(entry: ResumeEntry): boolean {
  return Object.values(entry.fields).some((v) => (v ?? '').trim().length > 0);
}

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

function bulletLines(value: string): string[] {
  return value
    .split('\n')
    .map((l) => stripLeadingBullet(l))
    .filter(Boolean);
}

/** 单向渲染：空字段、空条目、全空模块一律跳过，不占简历位置 */
export function renderResumeContentMd(modules: ResumeModules): string {
  const blocks: string[] = [];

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
        const titlePart = [company, role].filter(Boolean).join(' · ');
        if (titlePart || period) lines.push(`### ${titlePart}${period ? `（${period}）` : ''}`);
        for (const b of bulletLines(f.highlights ?? '')) lines.push(`- ${b}`);
        continue;
      }
      if (state.moduleKey === 'project') {
        const name = (f.name ?? '').trim();
        const period = (f.period ?? '').trim();
        const role = (f.role ?? '').trim();
        const stack = (f.stack ?? '').trim();
        const desc = (f.description ?? '').trim();
        if (name || period) lines.push(`### ${name}${period ? `（${period}）` : ''}`);
        const meta = [role ? `角色：${role}` : '', stack ? `技术栈：${stack}` : ''].filter(Boolean);
        if (meta.length > 0) lines.push(`- ${meta.join(' ｜ ')}`);
        if (desc) lines.push(`- 项目描述：${desc.replace(/\n+/g, ' ')}`);
        for (const b of bulletLines(f.highlights ?? '')) lines.push(`- ${b}`);
        continue;
      }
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

/* ---------------------------------------------------------------- 校验与规范化 */

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface NormalizeResult {
  modules: ResumeModules;
  issues: ValidationIssue[];
}

export function normalizeSections(input: unknown): NormalizeResult {
  const issues: ValidationIssue[] = [];
  const rawRoot = (input && typeof input === 'object' ? input : {}) as Partial<ResumeModules>;
  const rawList = Array.isArray(rawRoot.modules) ? rawRoot.modules : [];
  if (!Array.isArray(rawRoot.modules)) {
    issues.push({ path: 'modules', message: '缺少 modules 数组，已按默认模块补空壳' });
  }

  const seenKeys = new Set<string>();
  const seenItemIds = new Set<string>();
  const modules: ResumeModuleState[] = [];

  rawList.forEach((item, idx) => {
    if (!item || typeof item !== 'object') {
      issues.push({ path: `modules[${idx}]`, message: '模块不是对象，已忽略' });
      return;
    }
    const state = item as Partial<ResumeModuleState>;
    const key = typeof state.moduleKey === 'string' ? state.moduleKey.trim() : '';
    if (!key) {
      issues.push({ path: `modules[${idx}].moduleKey`, message: '缺少 moduleKey，已忽略' });
      return;
    }
    if (seenKeys.has(key)) {
      issues.push({ path: `modules[${idx}].moduleKey`, message: `重复模块 ${key}，只保留第一条` });
      return;
    }
    seenKeys.add(key);

    const def = getModuleDef(key);
    if (def.group === 'custom' && !key.startsWith('custom:')) {
      issues.push({ path: `modules[${idx}].moduleKey`, message: `未知模块 key "${key}"，已按自定义模块处理` });
    }

    const rawEntries = Array.isArray(state.entries) ? state.entries : [];
    const entries: ResumeEntry[] = [];
    rawEntries.forEach((rawEntry, eIdx) => {
      if (!rawEntry || typeof rawEntry !== 'object') return;
      const e = rawEntry as Partial<ResumeEntry>;
      const id =
        typeof e.id === 'string' && e.id.trim()
          ? e.id.trim()
          : `item:${key}:${idx}_${eIdx}`;
      if (seenItemIds.has(id)) {
        issues.push({ path: `modules[${idx}].entries[${eIdx}].id`, message: `重复条目 id ${id}，已忽略` });
        return;
      }
      seenItemIds.add(id);

      const rawFields = e.fields && typeof e.fields === 'object' ? (e.fields as Record<string, unknown>) : {};
      const fields: Record<string, string> = {};
      for (const field of def.fields) {
        const val = rawFields[field.key];
        fields[field.key] = typeof val === 'string' ? val : val == null ? '' : String(val);
      }
      entries.push({
        id,
        moduleKey: key,
        title: typeof e.title === 'string' && e.title.trim() ? e.title.trim() : deriveEntryTitle(def, fields),
        fields,
      });
    });

    modules.push({ moduleKey: key, enabled: state.enabled !== false, entries });
  });

  for (const key of CORE_MODULE_ORDER) {
    if (!seenKeys.has(key)) modules.push({ moduleKey: key, enabled: key === 'basic_info', entries: [] });
  }

  const schemaVersion =
    typeof rawRoot.schemaVersion === 'number' && Number.isInteger(rawRoot.schemaVersion)
      ? rawRoot.schemaVersion
      : SECTIONS_SCHEMA_VERSION;

  return { modules: { schemaVersion, modules }, issues };
}

export function deriveEntryTitle(def: ResumeModuleDef, fields: Record<string, string>): string {
  const primary = def.fields.find((f) =>
    ['name', 'company', 'school', 'group', 'label', 'content'].includes(f.key),
  );
  const value = primary ? (fields[primary.key] ?? '').trim() : '';
  return value ? value.split('\n')[0].slice(0, 36) : def.entryLabel;
}

export function findEntry(modules: ResumeModules, itemId: string): ResumeEntry | null {
  for (const state of modules.modules) {
    const hit = state.entries.find((e) => e.id === itemId);
    if (hit) return hit;
  }
  return null;
}

export interface FieldPatchInput {
  moduleKey: ResumeModuleKey;
  itemId: string;
  fieldKey: string;
  newValue: string;
}

export interface PatchApplyResult {
  modules: ResumeModules;
  applied: FieldPatchInput[];
  rejected: { patch: FieldPatchInput; reason: string }[];
}

export function applyFieldPatches(modules: ResumeModules, patches: FieldPatchInput[]): PatchApplyResult {
  const applied: FieldPatchInput[] = [];
  const rejected: PatchApplyResult['rejected'] = [];
  const next: ResumeModules = {
    schemaVersion: modules.schemaVersion,
    modules: modules.modules.map((state) => ({
      ...state,
      entries: state.entries.map((entry) => ({ ...entry, fields: { ...entry.fields } })),
    })),
  };

  for (const patch of patches) {
    const state = next.modules.find((m) => m.moduleKey === patch.moduleKey);
    if (!state) {
      rejected.push({ patch, reason: `模块 ${patch.moduleKey} 不存在` });
      continue;
    }
    const entry = state.entries.find((e) => e.id === patch.itemId);
    if (!entry) {
      rejected.push({ patch, reason: `条目 ${patch.itemId} 不存在` });
      continue;
    }
    const def = getModuleDef(patch.moduleKey);
    const field = def.fields.find((f) => f.key === patch.fieldKey);
    if (!field) {
      rejected.push({ patch, reason: `${patch.moduleKey} 没有字段 ${patch.fieldKey}` });
      continue;
    }
    entry.fields[field.key] = String(patch.newValue ?? '');
    entry.title = deriveEntryTitle(def, entry.fields);
    applied.push(patch);
  }

  return { modules: next, applied, rejected };
}

export function exemplarEntries(modules: ResumeModules): ResumeEntry[] {
  const out: ResumeEntry[] = [];
  for (const state of modules.modules) {
    if (!state.enabled) continue;
    if (!getModuleDef(state.moduleKey).exemplarRecall) continue;
    out.push(...state.entries.filter(hasEntryContent));
  }
  return out;
}

export interface ExemplarChunkRow {
  moduleKey: ResumeModuleKey;
  moduleId: string;
  itemId: string;
  category: string;
  title: string;
  contentMd: string;
}

export function toExemplarChunks(modules: ResumeModules): ExemplarChunkRow[] {
  const rows: ExemplarChunkRow[] = [];
  for (const entry of exemplarEntries(modules)) {
    const def = getModuleDef(entry.moduleKey);
    const contentMd = renderEntryMarkdown(entry);
    if (!contentMd.trim()) continue;
    rows.push({
      moduleKey: entry.moduleKey,
      moduleId: entry.moduleKey,
      itemId: entry.id,
      category: def.label,
      title: entry.title,
      contentMd,
    });
  }
  return rows;
}

export function renderEntryMarkdown(entry: ResumeEntry): string {
  if (!hasEntryContent(entry)) return '';
  return renderResumeContentMd({
    schemaVersion: SECTIONS_SCHEMA_VERSION,
    modules: [{ moduleKey: entry.moduleKey, enabled: true, entries: [entry] }],
  });
}

export function countPlaceholders(text: string): number {
  const matches = text.match(LOOSE_PLACEHOLDER_RE);
  return matches ? matches.length : 0;
}
