export type ResumeTemplateId =
  | 'vernier'
  | 'ats-minimal'
  | 'campus-bar'
  | 'modern-grid'
  | 'academic-serif';

export type ResumeDensity = 'standard' | 'compact';
export type ResumePaperMode = 'auto' | 'white';

export interface ResumeStylePrefs {
  template: ResumeTemplateId;
  density: ResumeDensity;
  paper: ResumePaperMode;
}

export interface ResumeTemplateMeta {
  id: ResumeTemplateId;
  name: string;
  shortName: string;
}

export const DEFAULT_RESUME_STYLE_PREFS: ResumeStylePrefs = {
  template: 'vernier',
  density: 'standard',
  paper: 'auto',
};

export const RESUME_TEMPLATES: readonly ResumeTemplateMeta[] = [
  { id: 'vernier', name: 'Vernier 默认', shortName: '默认' },
  { id: 'ats-minimal', name: '极简大厂 ATS', shortName: 'ATS' },
  { id: 'campus-bar', name: '国内校招经典', shortName: '校招' },
  { id: 'modern-grid', name: '现代左栏网格', shortName: '网格' },
  { id: 'academic-serif', name: '学术出版衬线', shortName: '衬线' },
] as const;

const STORAGE_KEY = 'vernier_resume_style_prefs_v1';

const VALID_TEMPLATES = new Set<string>(RESUME_TEMPLATES.map((t) => t.id));

function sanitizePrefs(raw: unknown): ResumeStylePrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_RESUME_STYLE_PREFS };
  const obj = raw as Record<string, unknown>;
  const template =
    typeof obj.template === 'string' && VALID_TEMPLATES.has(obj.template)
      ? (obj.template as ResumeTemplateId)
      : DEFAULT_RESUME_STYLE_PREFS.template;
  const density: ResumeDensity = obj.density === 'compact' ? 'compact' : 'standard';
  const paper: ResumePaperMode = obj.paper === 'white' ? 'white' : 'auto';
  return { template, density, paper };
}

function readAllPrefs(): Record<string, ResumeStylePrefs> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, ResumeStylePrefs> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      out[key] = sanitizePrefs(val);
    }
    return out;
  } catch {
    return {};
  }
}

export function readResumeStylePrefs(resumeId: string): ResumeStylePrefs {
  if (!resumeId) return { ...DEFAULT_RESUME_STYLE_PREFS };
  const all = readAllPrefs();
  return all[resumeId] ? { ...all[resumeId] } : { ...DEFAULT_RESUME_STYLE_PREFS };
}

export function writeResumeStylePrefs(resumeId: string, prefs: ResumeStylePrefs): void {
  if (!resumeId) return;
  try {
    const all = readAllPrefs();
    all[resumeId] = sanitizePrefs(prefs);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // 忽略隐私模式或配额限制
  }
}

export function getResumeTemplateMeta(id: ResumeTemplateId): ResumeTemplateMeta {
  return RESUME_TEMPLATES.find((t) => t.id === id) ?? RESUME_TEMPLATES[0];
}
