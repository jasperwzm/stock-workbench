import { marked } from 'marked';
import { parseFrontmatter, type ParsedMarkdown } from './frontmatter';

export { parseFrontmatter };
export type { ParsedMarkdown };

/** 去掉 Markdown 标记，得到用于摘要 / 阅读提示的纯文本。 */
export function stripMarkdown(md: string): string {
  let s = md;
  // 围栏代码块与行内代码
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`]*)`/g, '$1');
  // 图片与链接
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  // HTML 标签
  s = s.replace(/<[^>]+>/g, ' ');
  // 标题、引用、列表、分隔线
  s = s.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '');
  s = s.replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, ' ');
  // 强调符号、表格竖线、转义
  s = s.replace(/[*_~]/g, '');
  s = s.replace(/\\/g, '');
  s = s.replace(/\|/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** 「正文前约 60 字摘要」：按字符（coda point）截断，超出加省略号。 */
export function summarize(mdBody: string, max = 60): string {
  const text = stripMarkdown(mdBody);
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join('').trimEnd()}…`;
}

export function renderMarkdown(mdBody: string): string {
  return marked.parse(mdBody, { async: false, gfm: true, breaks: false });
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
