import {
  AnalysisMode,
  DiffSuggestion,
  ExemplarChunk,
  ExemplarRef,
  ResumeModules,
  TargetJd,
  UserPersona,
} from '../types';
import { isExemplarRecallModule } from './exemplarDocs';
import { matchJdKeywords } from './jdMatch';
import { getModuleDef, normalizePlaceholders, parseBulletItems, PLACEHOLDER_MARK } from './resumeModules';

export interface LocalAnalysisInput {
  modules: ResumeModules;
  persona: UserPersona;
  jd: TargetJd | null;
  exemplars: ExemplarChunk[];
  analysisMode: AnalysisMode;
  useExemplarRag: boolean;
  /** 已有建议：保留用户已决策项，避免重新分析把「已采纳 / 已拒绝」冲掉 */
  previous?: DiffSuggestion[];
}

/** 仅对已填写的经历类条目检查量化指标与虚词，留空模块不占简历位置也不误报 */
const REQUIRED_FIELDS: Record<string, string[]> = {
  education: ['school', 'major'],
  internship: ['company', 'role'],
  project: ['name'],
};

const RISK_TERMS = [
  { term: '精通', hint: '「精通」是面试官必追问的虚词，改为可验证的表述（如「读过源码并能现场推导」）' },
  { term: '熟练运用各类', hint: '「各类」过泛，收敛到本项目真实用到的技术' },
  { term: '深入理解底层原理', hint: '宣称「深入理解底层原理」需准备源码级追问' },
];

function fieldLabel(moduleKey: string, fieldKey: string): string {
  return getModuleDef(moduleKey).fields.find((f) => f.key === fieldKey)?.label ?? fieldKey;
}

function entryField(modules: ResumeModules, moduleKey: string, itemId: string, fieldKey: string): string {
  const state = modules.modules.find((m) => m.moduleKey === moduleKey);
  const entry = state?.entries.find((e) => e.id === itemId);
  return entry?.fields[fieldKey] ?? '';
}

function pickExemplars(exemplars: ExemplarChunk[], moduleKey: string, jobRole: string): ExemplarRef[] {
  if (!isExemplarRecallModule(moduleKey)) return [];
  return exemplars
    .filter(
      (e) =>
        e.isEnabled &&
        isExemplarRecallModule(e.moduleKey) &&
        e.moduleKey === moduleKey &&
        (!jobRole || e.jobRole === jobRole),
    )
    .slice(0, 2)
    .map((e) => ({
      id: e.id,
      title: `${e.docTitle} · ${e.moduleLabel}`,
      excerpt: e.contentMd.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'))[0] ?? e.contentMd,
    }));
}

/**
 * 无后端 / 无模型额度时的本地确定性诊断器：只产出「字段级补丁」这类可安全落库的建议，
 * 缺失事实一律用 [待补充真实数值] 占位，绝不虚构数据。
 */
export function analyzeLocally(input: LocalAnalysisInput): DiffSuggestion[] {
  const { modules, persona, jd, exemplars, analysisMode, useExemplarRag, previous = [] } = input;
  const resolvedIds = new Set(previous.filter((s) => s.status !== 'pending').map((s) => s.id));
  // 同一 (条目, 字段) 已有建议时不再重复生成，避免与服务端建议或上一轮结果叠罗汉
  const covered = new Set<string>();
  for (const s of previous) {
    for (const p of s.fieldPatches) {
      covered.add(`${s.itemId}:${p.fieldKey}:${p.bulletIndex ?? 'all'}`);
    }
  }
  const list: DiffSuggestion[] = [];

  const push = (s: DiffSuggestion) => {
    if (resolvedIds.has(s.id)) return;
    const keys = s.fieldPatches.map((p) => `${s.itemId}:${p.fieldKey}:${p.bulletIndex ?? 'all'}`);
    if (keys.length && keys.every((k) => covered.has(k))) return;
    for (const k of keys) covered.add(k);
    const old = previous.find((p) => p.id === s.id);
    list.push(old ? { ...s, status: old.status, editedValues: old.editedValues } : s);
  };

  for (const state of modules.modules) {
    if (!state.enabled) continue;
    const def = getModuleDef(state.moduleKey);

    for (const entry of state.entries) {
      const scaffold = {
        moduleKey: state.moduleKey,
        moduleLabel: def.label,
        itemId: entry.id,
        itemTitle: entry.title || def.entryLabel,
        exemplarRefs:
          useExemplarRag && def.exemplarRecall
            ? pickExemplars(exemplars, state.moduleKey, persona.targetRole)
            : [],
      };

      // 空条目直接跳过（留空不占简历位置，不做误报）
      const hasAnyVal = Object.values(entry.fields).some((v) => (v ?? '').trim().length > 0);
      if (!hasAnyVal) continue;

      /* 规则 A：已填写条目中核心标识留空 → 提醒补齐 */
      const requiredKeys = REQUIRED_FIELDS[state.moduleKey] ?? [];
      const emptyFields = def.fields.filter(
        (f) => requiredKeys.includes(f.key) && !(entry.fields[f.key] ?? '').trim(),
      );
      if (emptyFields.length) {
        push({
          id: `local:${entry.id}:empty`,
          ...scaffold,
          status: 'pending',
          originalMd: `${def.entryLabel}「${entry.title || '未命名'}」缺少 ${emptyFields.map((f) => f.label).join('、')}`,
          suggestedMd: emptyFields.map((f) => `${f.label}：${PLACEHOLDER_MARK}`).join('\n'),
          fieldPatches: emptyFields.map((f) => ({
            fieldKey: f.key,
            fieldLabel: f.label,
            originalValue: '',
            suggestedValue: PLACEHOLDER_MARK,
          })),
          reasons: [
            `该条目缺少「${emptyFields.map((f) => f.label).join('、')}」，建议补齐以便面试官快速定位。`,
          ],
          riskWarnings: [],
        });
      }

      /* 规则 B：实习/项目亮点逐条子点诊断（支持同一项目拆出多条独立亮点修改，每条只展示红绿两行） */
      if (state.moduleKey === 'project' || state.moduleKey === 'internship') {
        const highlights = entryField(modules, state.moduleKey, entry.id, 'highlights');
        const bullets = parseBulletItems(highlights);
        const hLabel = fieldLabel(state.moduleKey, 'highlights');
        bullets.forEach((line, bIdx) => {
          if (/\d|\[待补充/.test(line)) return;
          const isGeneric = /(提升了|改善了|优化了|搭建了|尝试引入|记录单次|整理常见)/.test(line);
          if (!isGeneric && bIdx !== bullets.length - 1) return;
          const suggestedLine = normalizePlaceholders(
            `${line.replace(/[。；;]+$/, '')}，在 ${PLACEHOLDER_MARK} 测试样本上验证核心指标对比并沉淀失败归因`,
          );
          push({
            id: `local:${entry.id}:highlights:b${bIdx}`,
            ...scaffold,
            status: 'pending',
            originalMd: line,
            suggestedMd: suggestedLine,
            fieldPatches: [
              {
                fieldKey: 'highlights',
                fieldLabel: `${hLabel}${bIdx + 1}`,
                originalValue: line,
                suggestedValue: suggestedLine,
                bulletIndex: bIdx,
              },
            ],
            reasons: [
              `亮点${bIdx + 1} 缺少可验证的量化口径或对比基线，建议补充评测集规模与前后对比指标。`,
            ],
            riskWarnings: ['面试官会追问该条亮点的评测样本规模与分子/分母口径，无真实数据时请保留占位符。'],
          });
        });
      }

      /* 规则 C：高风险虚词 */
      for (const [fk, value] of Object.entries(entry.fields)) {
        const hit = RISK_TERMS.find((r) => (value ?? '').includes(r.term));
        if (!hit) continue;
        const suggestedValue = normalizePlaceholders(
          value.replace(hit.term, `${hit.term === '精通' ? '掌握' : '熟悉'}（能现场推导原理）`),
        );
        push({
          id: `local:${entry.id}:risk:${fk}`,
          ...scaffold,
          status: 'pending',
          originalMd: value,
          suggestedMd: suggestedValue,
          fieldPatches: [
            {
              fieldKey: fk,
              fieldLabel: fieldLabel(state.moduleKey, fk),
              originalValue: value,
              suggestedValue,
            },
          ],
          reasons: [hit.hint],
          riskWarnings: [hit.hint],
        });
      }
    }
  }

  /* 规则 D：JD 靶向模式补考点缺口 */
  if (analysisMode === 'jd_targeted' && jd) {
    const rendered = modules.modules
      .filter((m) => m.enabled)
      .flatMap((m) => m.entries.flatMap((e) => Object.values(e.fields)))
      .join('\n');
    const match = matchJdKeywords(rendered, jd.contentMd);
    const skillState = modules.modules.find((m) => m.enabled && m.moduleKey === 'skills');
    const lastSkill = skillState?.entries[skillState.entries.length - 1];
    const gaps = match.missing.filter((k) => /[a-zA-Z]/.test(k)).slice(0, 3);
    if (lastSkill && gaps.length) {
      const items = entryField(modules, 'skills', lastSkill.id, 'items');
      const suggestedValue = `${items}、${gaps.map(() => PLACEHOLDER_MARK).join('、')}（JD 高频考点：${gaps.join('、')}）`;
      push({
        id: `local:${lastSkill.id}:jdgap`,
        moduleKey: 'skills',
        moduleLabel: getModuleDef('skills').label,
        itemId: lastSkill.id,
        itemTitle: lastSkill.title,
        exemplarRefs: [],
        status: 'pending',
        originalMd: items,
        suggestedMd: suggestedValue,
        fieldPatches: [
          {
            fieldKey: 'items',
            fieldLabel: fieldLabel('skills', 'items'),
            originalValue: items,
            suggestedValue,
          },
        ],
        reasons: [
          `JD 关键词覆盖率 ${match.score}%；未命中的技术考点：${gaps.join('、')}。仅在真实具备时补齐。`,
        ],
        riskWarnings: ['不要在技能栈里写没有实际用过、无法现场推导的技术。'],
      });
    }
  }

  return list;
}

/** 整体阶段的结构性缺口（空模块不占版面，不视为缺口） */
export function localStructureSignals(modules: ResumeModules): string[] {
  const signals: string[] = [];
  for (const state of modules.modules) {
    if (!state.enabled) continue;
    const def = getModuleDef(state.moduleKey);
    for (const entry of state.entries) {
      const hasAny = Object.values(entry.fields).some((v) => (v ?? '').trim().length > 0);
      if (!hasAny) continue;
      const requiredKeys = REQUIRED_FIELDS[state.moduleKey] ?? [];
      const empties = def.fields.filter(
        (f) => requiredKeys.includes(f.key) && !(entry.fields[f.key] ?? '').trim(),
      );
      if (empties.length) {
        signals.push(`「${def.label}」${entry.title || def.entryLabel} 缺 ${empties.map((f) => f.label).join('、')}`);
      }
    }
  }
  return signals;
}
