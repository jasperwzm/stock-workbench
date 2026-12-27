import { describe, expect, it } from 'vitest';
import {
  addCopy,
  buildSavePayload,
  COPIES_KEY,
  createDraft,
  emptyForm,
  formFromContent,
  parseCopies,
  parseDraft,
  removeCopy,
  signatureOfForm,
  writeDraft,
  editDraftKey,
  newDraftKey,
} from '../../src/lib/writing';
import { buildPreviewDocument } from '../../src/lib/writing-preview';

describe('写作台表单与保存载荷', () => {
  it('复盘编辑载荷只带声明字段 + 正文 + 文件版本号', () => {
    const form = emptyForm('review', '2026-12-26', '2026-12-26');
    form.title = '  副标题  ';
    form.body = '\n正文\n';
    const res = buildSavePayload('review', 'edit', 'content/review/2026-12-26.md', 'a'.repeat(40), form);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload).toEqual({
      kind: 'review',
      path: 'content/review/2026-12-26.md',
      sha: 'a'.repeat(40),
      fields: { title: '副标题' },
      body: '\n正文\n',
    });
    expect(res.key).toBe(JSON.stringify(res.payload));
  });

  it('清空副标题时发送 null；没有正文时也可以是空字符串', () => {
    const form = emptyForm('review', '2026-12-27', '2026-12-27');
    const res = buildSavePayload('review', 'new', null, null, form);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.payload).toEqual({
        kind: 'review',
        create: { date: '2026-12-27' },
        fields: { title: null },
        body: '',
      });
    }
  });

  it('读书笔记新篇带书名 / 篇名 / 可选前缀；技术分析带主题和整数 order 校验', () => {
    const note = emptyForm('notes');
    note.book = '示例书';
    note.name = '新篇';
    note.orderPrefix = '2';
    note.author = '我';
    const n = buildSavePayload('notes', 'new', null, null, note);
    expect(n.ok && n.payload).toEqual({
      kind: 'notes',
      create: { book: '示例书', name: '新篇', orderPrefix: '2' },
      fields: { title: null, author: '我' },
      body: '',
    });
    const tech = emptyForm('tech');
    tech.topic = '均线';
    tech.order = 'abc';
    const t = buildSavePayload('tech', 'new', null, null, tech);
    expect(t.ok).toBe(false);
    tech.order = '3';
    const t2 = buildSavePayload('tech', 'new', null, null, tech);
    expect(t2.ok && t2.payload).toMatchObject({ fields: { order: 3 }, create: { topic: '均线' } });
  });

  it('编辑缺少文件版本号时给出可读错误', () => {
    const form = emptyForm('review', '2026-12-26', '2026-12-26');
    const res = buildSavePayload('review', 'edit', null, null, form);
    expect(res.ok).toBe(false);
  });

  it('从仓库内容生成表单：日期取自路径，标题 / 作者 / order 来自 frontmatter', () => {
    const form = formFromContent(
      'review',
      { title: '副标题' },
      '\n正文\n',
      'content/review/2026-12-26.md',
    );
    expect(form.date).toBe('2026-12-26');
    expect(form.title).toBe('副标题');
    expect(form.body).toBe('\n正文\n');
    expect(signatureOfForm(form)).toBe(signatureOfForm({ ...form }));
  });
});

describe('本机草稿与副本', () => {
  function memoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (key) => map.get(key) ?? null,
      key: (index) => Array.from(map.keys())[index] ?? null,
      removeItem: (key) => void map.delete(key),
      setItem: (key, value) => void map.set(key, value),
    };
  }

  it('按栏目 + 路径 / 草稿 id 分开存；旧草稿与版本号能读回', () => {
    const storage = memoryStorage();
    const form = emptyForm('review', '2026-12-26', '2026-12-26');
    form.body = '草稿正文';
    const draft = createDraft('review', 'edit', 'content/review/2026-12-26.md', 'b'.repeat(40), form);
    writeDraft(storage, editDraftKey('review', 'content/review/2026-12-26.md'), draft);
    const loaded = parseDraft(storage.getItem(editDraftKey('review', 'content/review/2026-12-26.md')));
    expect(loaded).toMatchObject({
      kind: 'review',
      mode: 'edit',
      path: 'content/review/2026-12-26.md',
    });
    expect(loaded?.form.body).toBe('草稿正文');
    expect(loaded?.sha).toBe('b'.repeat(40));
    expect(storage.getItem(newDraftKey('review', 'id'))).toBeNull();
    expect(parseDraft('not json')).toBeNull();
    expect(parseDraft(JSON.stringify({ v: 2 }))).toBeNull();
  });

  it('副本最多保留上限；可删除；读法容错', () => {
    const storage = memoryStorage();
    const form = emptyForm('review', '2026-12-26', '2026-12-26');
    const draft = createDraft('review', 'new', null, null, form);
    for (let i = 0; i < 20; i += 1) addCopy(storage, draft, 1_000 + i);
    const copies = parseCopies(storage.getItem(COPIES_KEY));
    expect(copies).toHaveLength(12);
    expect(copies[0].savedAt).toBe(1_019);
    removeCopy(storage, copies[0].id);
    expect(parseCopies(storage.getItem(COPIES_KEY))).toHaveLength(11);
    expect(parseCopies('garbage')).toEqual([]);
  });
});

describe('预览隔离文档', () => {
  it('用 marked 渲染 Markdown，并带 script-src none 的 CSP 与 HTML 插入', () => {
    const html = buildPreviewDocument('# 标题\n\n<script>parent.hacked=1</script>\n\n**加粗**');
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>加粗</strong>');
    expect(html).toContain('<script>parent.hacked=1</script>');
    expect(html).toContain("script-src 'none'");
    expect(html).toContain('<article class="prose">');
    expect(html).toContain('<html lang="zh-CN" data-theme="light">');
  });

  it('黑夜模式预览自带对应色板，仍禁止脚本', () => {
    const html = buildPreviewDocument('# 标题', 'dark');
    expect(html).toContain('<html lang="zh-CN" data-theme="dark">');
    expect(html).toContain('html[data-theme="dark"]');
    expect(html).toContain('--page:#161a21');
    expect(html).toContain("script-src 'none'");
    expect(html).not.toContain('background:#fffdf8');
  });
});
