// 内容路径、命名、栏目字段规则 —— 浏览器、Worker、测试共用。
// 这些函数不读取文件系统，也不依赖 Node API。

import { scanEditable } from './frontmatter';

export const CONTENT_KINDS = ['review', 'essays', 'notes', 'tech', 'bookshelf'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];
export type FileKind = Exclude<ContentKind, 'bookshelf'>;
export type FieldName = 'title' | 'author' | 'order';

export const MAX_CONTENT_BYTES = 512 * 1024;
export const MAX_TITLE_CHARS = 200;
export const MAX_AUTHOR_CHARS = 120;
export const MAX_NAME_CHARS = 60;

export const KIND_LABELS: Record<ContentKind, string> = {
  review: '复盘',
  essays: '随笔',
  notes: '读书笔记',
  tech: '技术分析',
  bookshelf: '书单',
};

export const ALLOWED_FIELDS: Record<ContentKind, FieldName[]> = {
  review: ['title'],
  essays: ['title'],
  notes: ['title', 'author'],
  tech: ['order'],
  bookshelf: [],
};

export interface ContentPathInfo {
  kind: FileKind;
  path: string;
  /** 例如 review 的日期、随笔 slug、书名 / 篇名等。 */
  parts: Record<string, string>;
}

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !/[\u0000-\u001f\u007f/\\]/.test(segment) &&
    segment.normalize('NFC') === segment
  );
}

export function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d &&
    y >= 1900 &&
    y <= 2200
  );
}

export function parseContentPath(input: string): ContentPathInfo | null {
  if (typeof input !== 'string' || input.includes('\\') || input.includes('\0')) return null;
  const path = input.normalize('NFC');
  let m = /^content\/review\/(\d{4}-\d{2}-\d{2})\.md$/.exec(path);
  if (m && isValidDate(m[1])) return { kind: 'review', path, parts: { date: m[1] } };
  m = /^content\/essays\/(\d{4}-\d{2}-\d{2})(?:-(.+))?\.md$/.exec(path);
  if (m && isValidDate(m[1]) && (!m[2] || isSafeSegment(m[2]))) {
    return { kind: 'essays', path, parts: { date: m[1], slug: m[2] ?? '' } };
  }
  m = /^content\/notes\/([^/]+)\/([^/]+)\.md$/.exec(path);
  if (m && isSafeSegment(m[1]) && isSafeSegment(m[2])) {
    return { kind: 'notes', path, parts: { book: m[1], entry: m[2] } };
  }
  m = /^content\/tech\/([^/]+)\.md$/.exec(path);
  if (m && isSafeSegment(m[1])) {
    return { kind: 'tech', path, parts: { topic: m[1] } };
  }
  return null;
}

export function pathBelongsToKind(kind: ContentKind, path: string): boolean {
  if (kind === 'bookshelf') return path.normalize('NFC') === 'content/bookshelf.md';
  const info = parseContentPath(path);
  return info?.kind === kind;
}

export function normalizePathKey(path: string): string {
  return path.normalize('NFC').toLocaleLowerCase('en');
}

export function sanitizeName(raw: string, max = MAX_NAME_CHARS): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: '名称不能为空' };
  // 最小清洗：Unicode NFC、控制字符去掉、路径分隔符不能带出目录。
  let name = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/]+/g, '-').trim();
  name = name.replace(/\s+/g, ' ');
  if (!name) return { ok: false, error: '名称不能为空' };
  if (name === '.' || name === '..') return { ok: false, error: '名称不能是 . 或 ..' };
  if (name.length > max) return { ok: false, error: `名称过长（最多 ${max} 个字符）` };
  if (new TextEncoder().encode(name).byteLength > 240) return { ok: false, error: '名称过长' };
  return { ok: true, name };
}

export function todayShanghai(now = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function normalizeOrderPrefix(value: unknown): { ok: true; prefix: string } | { ok: false; error: string } {
  if (value === null || value === undefined || value === '') return { ok: true, prefix: '' };
  let n: number;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d{1,3}$/.test(value.trim())) n = Number(value.trim());
  else return { ok: false, error: '顺序前缀只能填 1–3 位数字' };
  if (!Number.isInteger(n) || n < 0 || n > 999) {
    return { ok: false, error: '顺序前缀只能填 1–3 位数字' };
  }
  if (n === 0) return { ok: true, prefix: '' };
  return { ok: true, prefix: String(n).padStart(2, '0') };
}

function existsIn(existingPaths: string[], path: string): boolean {
  const key = normalizePathKey(path);
  return existingPaths.some((p) => normalizePathKey(p) === key);
}

export function reviewPath(date: string): string {
  return `content/review/${date}.md`;
}

export function chooseReviewPath(
  date: string,
  existingPaths: string[],
): { ok: true; path: string; exists: boolean } | { ok: false; error: string } {
  if (!isValidDate(date)) return { ok: false, error: '日期必须是 YYYY-MM-DD' };
  const path = reviewPath(date);
  return { ok: true, path, exists: existsIn(existingPaths, path) };
}

/** 同一天多余的无题随笔自动 -2 / -3…；有标题也按同规则避免覆盖。 */
export function chooseEssayPath(
  date: string,
  titleRaw: string,
  existingPaths: string[],
): { ok: true; path: string } | { ok: false; error: string } {
  if (!isValidDate(date)) return { ok: false, error: '日期必须是 YYYY-MM-DD' };
  let suffix = '';
  if (titleRaw.trim()) {
    const cleaned = sanitizeName(titleRaw);
    if (!cleaned.ok) return cleaned;
    suffix = `-${cleaned.name}`;
  }
  for (let i = 1; i <= 999; i += 1) {
    const file = i === 1 ? `${date}${suffix}.md` : `${date}${suffix}-${i}.md`;
    const path = `content/essays/${file}`;
    if (!existsIn(existingPaths, path)) return { ok: true, path };
  }
  return { ok: false, error: '同一天同名随笔太多了，请换一个标题' };
}

export function chooseNotePath(
  bookRaw: string,
  nameRaw: string,
  prefixRaw: unknown,
  existingPaths: string[],
): { ok: true; path: string; book: string; filename: string } | { ok: false; error: string } {
  const book = sanitizeName(bookRaw);
  if (!book.ok) return { ok: false, error: book.error };
  const name = sanitizeName(nameRaw);
  if (!name.ok) return { ok: false, error: name.error };
  const prefix = normalizeOrderPrefix(prefixRaw);
  if (!prefix.ok) return prefix;
  const filename = `${prefix.prefix ? `${prefix.prefix}-` : ''}${name.name}.md`;
  const path = `content/notes/${book.name}/${filename}`;
  if (existsIn(existingPaths, path)) {
    return { ok: false, error: `这本书下已经有《${name.name}》这篇笔记，请换一个篇名或打开已有笔记` };
  }
  return { ok: true, path, book: book.name, filename };
}

/** 在已有书目录里，按 Unicode 规范化 + 英文小写找同名书，返回仓库里的真实写法。 */
export function resolveExistingBook(bookRaw: string, existingBooks: string[]): string | null {
  const name = sanitizeName(bookRaw);
  if (!name.ok) return null;
  const key = name.name.toLocaleLowerCase('en');
  return existingBooks.find((b) => b.normalize('NFC').toLocaleLowerCase('en') === key) ?? null;
}

export function chooseTechPath(
  topicRaw: string,
  existingPaths: string[],
): { ok: true; path: string; topic: string } | { ok: false; error: string } {
  const topic = sanitizeName(topicRaw);
  if (!topic.ok) return { ok: false, error: topic.error };
  const path = `content/tech/${topic.name}.md`;
  if (existsIn(existingPaths, path)) {
    return { ok: false, error: `技术分析主题「${topic.name}」已存在，请直接打开编辑` };
  }
  return { ok: true, path, topic: topic.name };
}

export function invalidateAllPathsUnder(prefix: string): (path: string) => boolean {
  const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return (path) => path.startsWith(p);
}

// ---------------------------------------------------------------------------
// 字段变更：只允许栏目声明的字段；空 / null 表示删除。
// ---------------------------------------------------------------------------

export type NormalizedFields = Partial<Record<FieldName, string | number | null>>;

export function normalizeFieldChanges(
  kind: ContentKind,
  input: unknown,
): { ok: true; fields: NormalizedFields } | { ok: false; error: string } {
  if (input === undefined || input === null) return { ok: true, fields: {} };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'fields 必须是对象' };
  }
  const allowed = new Set(ALLOWED_FIELDS[kind]);
  const fields: NormalizedFields = {};
  for (const [key, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (!allowed.has(key as FieldName)) {
      return { ok: false, error: `栏目不支持修改字段：${key}` };
    }
    if (rawValue === null || rawValue === undefined || rawValue === '') {
      if (key === 'order') fields.order = null;
      else fields[key as 'title' | 'author'] = null;
      continue;
    }
    if (key === 'order') {
      const value = typeof rawValue === 'number' ? rawValue : Number(rawValue);
      if (!Number.isFinite(value) || !Number.isInteger(value) || value < -9999 || value > 99999) {
        return { ok: false, error: 'order 必须是整数（-9999 到 99999）' };
      }
      fields.order = value;
      continue;
    }
    if (typeof rawValue !== 'string') {
      return { ok: false, error: `${key} 必须是字符串` };
    }
    if (/[\r\n\t\u0000-\u001f\u007f]/.test(rawValue)) {
      return { ok: false, error: `${key} 不能包含换行或控制字符` };
    }
    const value = rawValue.trim();
    if (key === 'title' && value.length > MAX_TITLE_CHARS) {
      return { ok: false, error: `标题最多 ${MAX_TITLE_CHARS} 字` };
    }
    if (key === 'author' && value.length > MAX_AUTHOR_CHARS) {
      return { ok: false, error: `作者最多 ${MAX_AUTHOR_CHARS} 字` };
    }
    fields[key as 'title' | 'author'] = value === '' ? null : value;
  }
  return { ok: true, fields };
}

/** 已保存的解析结果里，只挑出编辑器需要的声明字段（缺失返回空字符串 / undefined）。 */
export function pickEditableFields(
  kind: ContentKind,
  data: Record<string, unknown>,
): { title: string; author: string; order?: number } {
  const allowed = new Set(ALLOWED_FIELDS[kind]);
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const order = typeof data.order === 'number' && Number.isFinite(data.order) ? data.order : undefined;
  return {
    title: allowed.has('title') ? str(data.title) : '',
    author: allowed.has('author') ? str(data.author) : '',
    order: allowed.has('order') ? order : undefined,
  };
}

/** 提交前最终校验：路径与栏目一致、正文可解析、已知字段类型合理、大小受限。 */
export function validateContent(
  kind: ContentKind,
  path: string,
  text: string,
): { ok: true } | { ok: false; error: string } {
  if (!pathBelongsToKind(kind, path)) return { ok: false, error: '路径与栏目不匹配' };
  if (typeof text !== 'string') return { ok: false, error: '正文必须是字符串' };
  if (new TextEncoder().encode(text).byteLength > MAX_CONTENT_BYTES) {
    return { ok: false, error: '文件超过 512 KB，暂不允许在线保存' };
  }
  if (text.includes('\u0000')) return { ok: false, error: '内容里不能包含 NUL 字符' };
  if (kind === 'bookshelf') return { ok: true };

  const scanned = scanEditable(text);
  if (scanned.hasBlock) {
    const lines = scanned.lines;
    // 站点现有解析器只认一行一个简单值；这里把明显会坏掉的情况挡在提交前。
    for (const line of lines) {
      if (line.trim() === '') continue;
      if (/^[ \t]/.test(line)) continue;
      const m = /^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
      if (!m) return { ok: false, error: 'frontmatter 的写法无法解析（每行应为 key: value）' };
    }
    if (kind === 'tech' && 'order' in scanned.data) {
      const order = scanned.data.order;
      if (typeof order !== 'number' || !Number.isFinite(order) || !Number.isInteger(order)) {
        return { ok: false, error: 'order 必须是整数' };
      }
    }
    if ('title' in scanned.data && typeof scanned.data.title !== 'string') {
      return { ok: false, error: 'title 必须是文本' };
    }
    if ('author' in scanned.data && typeof scanned.data.author !== 'string') {
      return { ok: false, error: 'author 必须是文本' };
    }
  }
  return { ok: true };
}

export function commitLabel(kind: ContentKind, path: string, deleting = false): string {
  let label = KIND_LABELS[kind];
  if (kind === 'bookshelf') return deleting ? `web: 删除书单` : 'web: 书单';
  const info = parseContentPath(path);
  if (kind === 'review') label = `复盘 ${info?.parts.date ?? ''}`;
  else if (kind === 'essays') {
    label = `随笔 ${info?.parts.date ?? ''}${info?.parts.slug ? `-${info.parts.slug}` : ''}`;
  } else if (kind === 'notes') label = `读书笔记 ${info?.parts.book ?? ''}/${info?.parts.entry ?? ''}`;
  else if (kind === 'tech') label = `技术分析 ${info?.parts.topic ?? ''}`;
  return `web: ${deleting ? '删除 ' : ''}${label.trim()}`;
}
