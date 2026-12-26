import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { isNonEmptyString, parseFrontmatter, summarize } from './markdown';
import { withBase } from './path';

/**
 * 写作类 5 个栏目与强更强说明页都从这里读：仓库根 content/ 下的普通 Markdown。
 * 一期只读；frontmatter 全部可省略，缺省按文件名 / 文件夹名兜底。
 *
 * `import.meta.glob` 在构建时把原文打包进来，因此不需要在运行时读磁盘。
 */
const RAW = import.meta.glob('/content/**/*.md', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>;

interface ContentFile {
  /** 例如 /content/review/2026-12-25.md */
  key: string;
  /** 相对仓库根的路径，用于 git log 取「最近更新日」 */
  repoPath: string;
  body: string;
  data: Record<string, unknown>;
}

let filesCache: ContentFile[] | null = null;
const updatedCache = new Map<string, string>();

function files(): ContentFile[] {
  if (filesCache) return filesCache;
  filesCache = Object.entries(RAW).map(([key, raw]) => {
    const parsed = parseFrontmatter(raw);
    return { key, repoPath: key.replace(/^\//, ''), body: parsed.body, data: parsed.data };
  });
  return filesCache;
}

function lastUpdated(repoPath: string): string {
  const cached = updatedCache.get(repoPath);
  if (cached !== undefined) return cached;

  let date = '';
  try {
    // 读书笔记的「最近更新日」：优先取该文件的最后一次 git 提交日期。
    // 本地新建但尚未提交的文件 git 没有记录，退回到文件修改时间。
    const out = execFileSync('git', ['log', '-1', '--format=%cs', '--', repoPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(out)) date = out;
  } catch {
    // 没有 git / 非仓库环境：走 mtime 兜底。
  }
  if (!date) {
    try {
      const stat = statSync(path.join(process.cwd(), repoPath));
      date = stat.mtime.toISOString().slice(0, 10);
    } catch {
      date = '';
    }
  }
  updatedCache.set(repoPath, date);
  return date;
}

function stringField(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value.trim() : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// ---------------------------------------------------------------------------
// 复盘与计划：content/review/YYYY-MM-DD.md
// ---------------------------------------------------------------------------

export interface ReviewEntry {
  id: string;
  date: string;
  subtitle?: string;
  summary: string;
  body: string;
  href: string;
}

let reviewCache: ReviewEntry[] | null = null;

export function getReviews(): ReviewEntry[] {
  if (reviewCache) return reviewCache;
  const list: ReviewEntry[] = [];
  for (const f of files()) {
    const m = /^\/content\/review\/(\d{4}-\d{2}-\d{2})\.md$/.exec(f.key);
    if (!m) continue;
    list.push({
      id: m[1],
      date: m[1],
      subtitle: stringField(f.data.title),
      summary: summarize(f.body),
      body: f.body,
      href: withBase(`/review/${m[1]}/`),
    });
  }
  // 最近在前
  reviewCache = list.sort((a, b) => b.date.localeCompare(a.date));
  return reviewCache;
}

export interface Neighbors<T> {
  /** 列表中更靠前的一篇（列表的第一项最新的情况下 = 较新的一篇） */
  previous?: T;
  next?: T;
}

export function getReviewNeighbors(date: string): Neighbors<ReviewEntry> {
  const list = getReviews();
  const i = list.findIndex((r) => r.date === date);
  if (i < 0) return {};
  return { previous: list[i - 1], next: list[i + 1] };
}

// ---------------------------------------------------------------------------
// 随笔：content/essays/YYYY-MM-DD-标题.md（无标题时 YYYY-MM-DD.md）
// ---------------------------------------------------------------------------

export interface EssayEntry {
  id: string;
  slug: string;
  date: string;
  title: string;
  summary: string;
  body: string;
  href: string;
}

let essayCache: EssayEntry[] | null = null;

export function getEssays(): EssayEntry[] {
  if (essayCache) return essayCache;
  const list: EssayEntry[] = [];
  for (const f of files()) {
    const m = /^\/content\/essays\/(\d{4}-\d{2}-\d{2})(?:-(.+))?\.md$/.exec(f.key);
    if (!m) continue;
    const slug = f.key.slice('/content/essays/'.length, -'.md'.length);
    const titleOverride = stringField(f.data.title);
    list.push({
      id: slug,
      slug,
      date: m[1],
      title: titleOverride ?? (m[2] ?? '').trim(),
      summary: summarize(f.body),
      body: f.body,
      href: withBase(`/essays/${encodeURIComponent(slug)}/`),
    });
  }
  essayCache = list.sort(
    (a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug, 'zh-CN'),
  );
  return essayCache;
}

export function getEssayNeighbors(slug: string): Neighbors<EssayEntry> {
  const list = getEssays();
  const i = list.findIndex((e) => e.slug === slug);
  if (i < 0) return {};
  return { previous: list[i - 1], next: list[i + 1] };
}

// ---------------------------------------------------------------------------
// 读书笔记：content/notes/<书名>/<篇>.md
// ---------------------------------------------------------------------------

export interface NoteEntry {
  id: string;
  book: string;
  slug: string;
  /** 显示标题：frontmatter title（若写）否则文件名去 .md */
  title: string;
  body: string;
  updated: string;
  href: string;
}

export interface NoteBook {
  book: string;
  author?: string;
  entries: NoteEntry[];
  count: number;
  updated: string;
  href: string;
}

let noteBooksCache: NoteBook[] | null = null;

function buildNoteBooks(): NoteBook[] {
  const books = new Map<string, NoteEntry[]>();
  const authorByBook = new Map<string, string>();

  for (const f of files()) {
    const m = /^\/content\/notes\/([^/]+)\/([^/]+)\.md$/.exec(f.key);
    if (!m) continue;
    const [, book, slug] = m;
    const author = stringField(f.data.author);
    if (author && !authorByBook.has(book)) authorByBook.set(book, author);
    const entry: NoteEntry = {
      id: `${book}/${slug}`,
      book,
      slug,
      title: stringField(f.data.title) ?? slug,
      body: f.body,
      updated: lastUpdated(f.repoPath),
      href: withBase(`/notes/${encodeURIComponent(book)}/${encodeURIComponent(slug)}/`),
    };
    const arr = books.get(book) ?? [];
    arr.push(entry);
    books.set(book, arr);
  }

  const result: NoteBook[] = [];
  for (const [book, entriesRaw] of books) {
    // 按文件名前缀的数字顺序（01-、02-…），不是按日期
    const entries = entriesRaw.sort((a, b) =>
      a.slug.localeCompare(b.slug, 'zh-CN', { numeric: true }),
    );
    result.push({
      book,
      author: authorByBook.get(book),
      entries,
      count: entries.length,
      updated: entries.reduce((max, e) => (e.updated > max ? e.updated : max), ''),
      href: withBase(`/notes/${encodeURIComponent(book)}/`),
    });
  }
  result.sort((a, b) => {
    if (a.updated !== b.updated) return b.updated.localeCompare(a.updated);
    return a.book.localeCompare(b.book, 'zh-CN');
  });
  return result;
}

export function getNoteBooks(): NoteBook[] {
  if (!noteBooksCache) noteBooksCache = buildNoteBooks();
  return noteBooksCache;
}

export function getNoteBook(bookName: string): NoteBook | undefined {
  return getNoteBooks().find((b) => b.book === bookName);
}

/** 「最近读书笔记」：全部单篇里最近更新的一篇。 */
export function getLatestNote(): { book: NoteBook; entry: NoteEntry } | undefined {
  let latest: { book: NoteBook; entry: NoteEntry } | undefined;
  for (const book of getNoteBooks()) {
    for (const entry of book.entries) {
      if (!latest || entry.updated > latest.entry.updated) latest = { book, entry };
    }
  }
  return latest;
}

// ---------------------------------------------------------------------------
// 技术分析：content/tech/<主题>.md，一期平铺；按 order 排，没写给 order 的按文件名
// ---------------------------------------------------------------------------

export interface TechEntry {
  id: string;
  slug: string;
  title: string;
  order?: number;
  summary: string;
  body: string;
  href: string;
}

let techCache: TechEntry[] | null = null;

function compareTech(a: TechEntry, b: TechEntry): number {
  if (a.order !== undefined && b.order !== undefined) {
    if (a.order !== b.order) return a.order - b.order;
  } else if (a.order !== undefined) {
    return -1;
  } else if (b.order !== undefined) {
    return 1;
  }
  return a.title.localeCompare(b.title, 'zh-CN', { numeric: true });
}

export function getTechEntries(): TechEntry[] {
  if (techCache) return techCache;
  const list: TechEntry[] = [];
  for (const f of files()) {
    const m = /^\/content\/tech\/([^/]+)\.md$/.exec(f.key);
    if (!m) continue;
    const slug = m[1];
    list.push({
      id: slug,
      slug,
      // 需求：标题取文件名（不用 frontmatter 覆盖）
      title: slug,
      order: numberField(f.data.order),
      summary: summarize(f.body),
      body: f.body,
      href: withBase(`/tech/${encodeURIComponent(slug)}/`),
    });
  }
  techCache = list.sort(compareTech);
  return techCache;
}

export function getTechNeighbors(slug: string): Neighbors<TechEntry> {
  const list = getTechEntries();
  const i = list.findIndex((e) => e.slug === slug);
  if (i < 0) return {};
  return { previous: list[i - 1], next: list[i + 1] };
}

// ---------------------------------------------------------------------------
// 书单：content/bookshelf.md；三个小标题 → 在读 → 想读 → 已读
// ---------------------------------------------------------------------------

export type ShelfStatus = '在读' | '想读' | '已读';

export const SHELF_ORDER: ShelfStatus[] = ['在读', '想读', '已读'];

export interface BookshelfItem {
  title: string;
  author: string;
  noteHref?: string;
  noteLabel?: string;
  raw: string;
}

export interface BookshelfGroup {
  status: ShelfStatus;
  items: BookshelfItem[];
}

export interface Bookshelf {
  intro: string;
  groups: BookshelfGroup[];
}

/** 把 `./notes/<书名>/<篇>.md` 这样的相对链接变成站内路由（带去 base）。 */
export function bookshelfNoteHref(target: string): string | undefined {
  let p = target.trim().split('#')[0]?.split('?')[0] ?? '';
  if (p.startsWith('./')) p = p.slice(2);
  else if (p.startsWith('/')) p = p.slice(1);
  if (!p.startsWith('notes/') || !p.endsWith('.md')) return undefined;
  p = p.slice(0, -'.md'.length);
  return withBase(`/${p.split('/').map((s) => encodeURIComponent(s)).join('/')}/`);
}

function parseShelfLine(line: string): BookshelfItem | undefined {
  const text = line.trim();
  if (!text) return undefined;
  const linkMatch = /\[([^\]]+)\]\(([^)]+)\)/.exec(text);
  const noteHref = linkMatch ? bookshelfNoteHref(linkMatch[2]) : undefined;
  const noteLabel = linkMatch ? linkMatch[1].trim() : undefined;
  const withoutLink = linkMatch ? text.replace(linkMatch[0], '').trim() : text;
  const parts = withoutLink
    .replace(/^[-*+]\s+/, '')
    .split(/\s*[·・•]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;

  const title = parts[0].replace(/^[-*+]\s+/, '').trim();
  if (!title) return undefined;
  const author = parts.slice(1).join(' · ');
  return { title, author, noteHref, noteLabel, raw: text };
}

export function parseBookshelf(markdown: string): Bookshelf {
  const lines = markdown.split(/\r?\n/);
  const groups = new Map<ShelfStatus, BookshelfItem[]>(SHELF_ORDER.map((s) => [s, []]));
  const introLines: string[] = [];
  let current: ShelfStatus | null = null;

  for (const line of lines) {
    const heading = /^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const label = heading[1].replace(/\s+/g, '');
      const matched = SHELF_ORDER.find((s) => label.includes(s));
      if (matched) {
        current = matched;
        continue;
      }
      current = null;
      continue;
    }
    if (current === null) {
      // 第一个小标题之前的说明文字保留（用于渲染）。
      if (introLines.length || line.trim()) introLines.push(line);
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*\S)\s*$/.exec(line);
    if (!bullet) continue; // 空行 / 「暂无」说明文字
    if (/^暂无[。.]?$/.test(bullet[1].trim())) continue;
    const item = parseShelfLine(bullet[1]);
    if (item) groups.get(current)!.push(item);
  }

  return {
    intro: introLines.join('\n').trim(),
    groups: SHELF_ORDER.map((status) => ({ status, items: groups.get(status)! })),
  };
}

let bookshelfCache: Bookshelf | null = null;

export function getBookshelf(): Bookshelf {
  if (!bookshelfCache) bookshelfCache = parseBookshelf(RAW['/content/bookshelf.md'] ?? '');
  return bookshelfCache;
}

// ---------------------------------------------------------------------------
// 强更强（策略说明页，只读 MD）
// ---------------------------------------------------------------------------

export function getStrongerPage(): { title: string; body: string } | undefined {
  const raw = RAW['/content/strategy/stronger.md'];
  if (!raw) return undefined;
  const f = parseFrontmatter(raw);
  return { title: stringField(f.data.title) ?? '强更强', body: f.body };
}
