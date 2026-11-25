/**
 * 前端隐私脱敏（与 functions/_shared/pii.ts 保持一致）：
 * 模范简历导入时自动遮罩手机号、邮箱、证件号、微信/QQ、姓名行及首行姓名标题，并交由预览校对态人工确认。
 */

export interface DesensitizeResult {
  text: string;
  count: number;
  kinds: string[];
}

const EMAIL_RE = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;
const CN_PHONE_RE = /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d(?:-\d{4}-\d{4}|\s\d{4}\s\d{4}|\d{8})(?!\d)/g;
const ID_CARD_RE = /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g;
const CONTACT_FIELD_RE = /((?:微信|WeChat|VX|vx|QQ|qq|电话|手机|Tel|Phone)\s*[:：]\s*)([^\s|｜,，;；\n]{3,32})/g;
const NAME_FIELD_RE = /((?:姓名|Name)\s*[:：]\s*)([^\s|｜,，;；\n]{2,12})/g;
const GENERIC_H1_RE = /^(?:个人简历|简历|模范简历|求职简历|履历|Resume|CV)$/i;

export function desensitizeMarkdown(
  raw: string,
  options: { maskHeadingName?: boolean } = {},
): DesensitizeResult {
  let text = raw;
  let count = 0;
  const kindSet = new Set<string>();

  const replaceCount = (re: RegExp, replacement: string | ((...args: string[]) => string), kind: string) => {
    text = text.replace(re, (...args) => {
      const match = args[0] as string;
      if (match.includes('[已脱敏')) return match;
      count += 1;
      kindSet.add(kind);
      return typeof replacement === 'function' ? replacement(...(args as string[])) : replacement;
    });
  };

  replaceCount(EMAIL_RE, '[已脱敏邮箱]', '邮箱');
  replaceCount(ID_CARD_RE, '[已脱敏证件号]', '证件号');
  replaceCount(CN_PHONE_RE, '[已脱敏手机]', '手机号');
  replaceCount(CONTACT_FIELD_RE, (_m, prefix) => `${prefix}[已脱敏]`, '联系方式');
  replaceCount(NAME_FIELD_RE, (_m, prefix) => `${prefix}[已脱敏姓名]`, '姓名');

  if (options.maskHeadingName) {
    text = text.replace(/^#\s+([^\n]+)$/m, (full, heading: string) => {
      const trimmed = heading.trim();
      if (trimmed.includes('[已脱敏') || GENERIC_H1_RE.test(trimmed)) return full;
      if (/^[\u4e00-\u9fa5·]{2,4}$/.test(trimmed)) {
        count += 1;
        kindSet.add('姓名');
        return '# [已脱敏姓名]';
      }
      return full;
    });
  }

  return { text, count, kinds: [...kindSet] };
}
