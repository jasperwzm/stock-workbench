import { describe, expect, it } from 'vitest';
import {
  bookshelfNoteHref,
  getBookshelf,
  getEssays,
  getLatestNote,
  getNoteBooks,
  getReviews,
  getReviewNeighbors,
  getStrongerPage,
  getTechEntries,
  parseBookshelf,
} from '../../src/lib/content';
import { parseFrontmatter, renderMarkdown, stripMarkdown, summarize } from '../../src/lib/markdown';
import { withBase } from '../../src/lib/path';

describe('frontmatter 与 Markdown 兜底', () => {
  it('全部可省略、可解析简单值', () => {
    expect(parseFrontmatter('# 没有 frontmatter').data).toEqual({});
    expect(parseFrontmatter('# 标题').body).toBe('# 标题');
    const p = parseFrontmatter('---\ntitle: "副标题"\norder: 3\ntags: [a, b]\nflag: true\n---\n正文');
    expect(p.data).toEqual({ title: '副标题', order: 3, tags: ['a', 'b'], flag: true });
    expect(p.body).toBe('正文');
  });

  it('摘要剖析 Markdown 标记并截到约 60 字', () => {
    expect(stripMarkdown('## 标题\n\n**加粗** [链接](https://x) `code`')).toBe('标题 加粗 链接 code');
    const s = summarize(`# 标题\n\n${'字'.repeat(100)}`);
    expect(Array.from(s)).toHaveLength(61);
    expect(s.endsWith('…')).toBe(true);
    const exact = summarize('字'.repeat(60));
    expect(exact).toHaveLength(60);
    expect(exact.endsWith('…')).toBe(false);
  });

  it('Markdown 渲染出普通 HTML', () => {
    expect(renderMarkdown('**bold**\n\n- a\n- b')).toContain('<strong>bold</strong>');
    expect(renderMarkdown('- a\n- b')).toContain('<li>a</li>');
  });
});

describe('写作类数据读取（示例内容）', () => {
  it('复盘按日期倒序、副标题可选、摘要来自正文', () => {
    const reviews = getReviews();
    expect(reviews[0].date).toBe('2026-12-25');
    expect(reviews[0].subtitle).toBe('示例 · 把判断写下来');
    expect(reviews[1].date).toBe('2026-12-24');
    expect(reviews[1].subtitle).toBeUndefined();
    expect(reviews[0].summary.length).toBeGreaterThan(0);
    expect(reviews[0].summary.length).toBeLessThanOrEqual(61);
    expect(getReviewNeighbors('2026-12-25').previous).toBeUndefined();
    expect(getReviewNeighbors('2026-12-25').next?.date).toBe('2026-12-24');
  });

  it('随笔日期与标题取文件名，frontmatter title 可覆盖', () => {
    const essays = getEssays();
    expect(essays[0].date).toBe('2026-12-25');
    expect(essays[0].title).toBe('慢慢来');
    expect(essays.find((e) => e.date === '2026-12-24')?.title).toBe('示例随笔 · 先把想法写下来');
  });

  it('读书笔记按书分组、文件名前缀排序、作者 / 篇数 / 链接', () => {
    const books = getNoteBooks();
    const book = books.find((b) => b.book === '示例书');
    expect(book).toBeDefined();
    expect(book!.count).toBe(2);
    expect(book!.author).toBe('佚名');
    expect(book!.entries.map((e) => e.slug)).toEqual(['01-写在前面', '02-第二章']);
    expect(book!.href).toBe(withBase('/notes/%E7%A4%BA%E4%BE%8B%E4%B9%A6/'));
    expect(getLatestNote()).toBeDefined();
  });

  it('技术分析按 order 排，没写 order 的按文件名排', () => {
    expect(getTechEntries().map((e) => e.title)).toEqual(['均线', '成交量', '示例-没有写-order']);
  });

  it('书单按在读 → 想读 → 已读固定顺序，空组也有', () => {
    const shelf = getBookshelf();
    expect(shelf.groups.map((g) => g.status)).toEqual(['在读', '想读', '已读']);
    expect(shelf.groups.map((g) => g.items.length)).toEqual([1, 1, 1]);
    expect(shelf.groups[0].items[0].noteHref).toContain('/notes/');
    expect(shelf.groups[2].items[0].noteHref).toBeUndefined();
  });

  it('书单解析：自定义顺序也按固定顺序输出，空组补空数组', () => {
    const md = '## 已读\n\n- 已读书 · 作者\n\n## 在读\n\n- 在读本 · 作者 · [笔记](./notes/在读本/a.md)\n\n## 想读\n\n暂无';
    const shelf = parseBookshelf(md);
    expect(shelf.groups.map((g) => g.status)).toEqual(['在读', '想读', '已读']);
    expect(shelf.groups.map((g) => g.items.length)).toEqual([1, 0, 1]);
    expect(shelf.groups[0].items[0].noteHref).toBe(
      withBase('/notes/%E5%9C%A8%E8%AF%BB%E6%9C%AC/a/'),
    );
  });

  it('书单链接：相对 ./notes/…md 转站内路由；没链接就不带', () => {
    expect(bookshelfNoteHref('./notes/书名/01-章.md')).toBe(withBase('/notes/%E4%B9%A6%E5%90%8D/01-%E7%AB%A0/'));
    expect(bookshelfNoteHref('https://example.com')).toBeUndefined();
    expect(bookshelfNoteHref('./notes/书名/01-章.txt')).toBeUndefined();
  });

  it('强更强只读说明页来自 content/strategy/stronger.md', () => {
    const page = getStrongerPage();
    expect(page?.title).toBe('强更强');
    expect(page?.body).toContain('核心');
    expect(page?.body).toContain('顺指数做波段');
  });
});
