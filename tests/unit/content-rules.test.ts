import { describe, expect, it } from 'vitest';
import {
  chooseEssayPath,
  chooseNotePath,
  chooseReviewPath,
  chooseTechPath,
  commitLabel,
  isValidDate,
  normalizeFieldChanges,
  parseContentPath,
  pickEditableFields,
  resolveExistingBook,
  sanitizeName,
  todayShanghai,
  validateContent,
} from '../../src/lib/content-rules';

describe('内容路径与命名', () => {
  it('识别五个栏目路径，拒绝越界与非法日期', () => {
    expect(parseContentPath('content/review/2026-12-26.md')).toMatchObject({
      kind: 'review',
      parts: { date: '2026-12-26' },
    });
    expect(parseContentPath('content/review/2026-02-30.md')).toBeNull();
    expect(parseContentPath('content/review/../../x.md')).toBeNull();
    expect(parseContentPath('content/essays/2026-12-26-标题.md')).toMatchObject({
      kind: 'essays',
      parts: { slug: '标题' },
    });
    expect(parseContentPath('content/notes/示例书/01-篇名.md')).toMatchObject({
      kind: 'notes',
      parts: { book: '示例书', entry: '01-篇名' },
    });
    expect(parseContentPath('content/notes/../x/篇.md')).toBeNull();
    expect(parseContentPath('content/tech/均线.md')).toMatchObject({ kind: 'tech' });
    expect(parseContentPath('content/strategy/stronger.md')).toBeNull();
    expect(isValidDate('2024-02-29')).toBe(true);
    expect(isValidDate('2023-02-29')).toBe(false);
  });

  it('清洗名称：NFC、路径分隔符、控制字符、空名与 ..', () => {
    expect(sanitizeName('  a/b\\c\u0007  ')).toEqual({ ok: true, name: 'a-b-c' });
    expect(sanitizeName('e\u0301')).toEqual({ ok: true, name: 'é' });
    expect(sanitizeName('   ').ok).toBe(false);
    expect(sanitizeName('..').ok).toBe(false);
    expect(sanitizeName('x'.repeat(61)).ok).toBe(false);
  });

  it('复盘当天已存在时返回 exists，不覆盖', () => {
    const res = chooseReviewPath('2026-12-26', ['content/review/2026-12-26.md']);
    expect(res).toEqual({ ok: true, path: 'content/review/2026-12-26.md', exists: true });
    expect(chooseReviewPath('2026-12-26', [])).toEqual({
      ok: true,
      path: 'content/review/2026-12-26.md',
      exists: false,
    });
  });

  it('同日无题随笔自动 -2 / -3；有标题冲突也自动加序号', () => {
    const existing = [
      'content/essays/2026-12-26.md',
      'content/essays/2026-12-26-2.md',
      'content/essays/2026-12-26-标题.md',
    ];
    expect(chooseEssayPath('2026-12-26', '', existing)).toEqual({
      ok: true,
      path: 'content/essays/2026-12-26-3.md',
    });
    expect(chooseEssayPath('2026-12-26', '标题', existing)).toEqual({
      ok: true,
      path: 'content/essays/2026-12-26-标题-2.md',
    });
    expect(chooseEssayPath('2026-12-26', '', [])).toEqual({
      ok: true,
      path: 'content/essays/2026-12-26.md',
    });
    expect(chooseEssayPath('bad', '', []).ok).toBe(false);
  });

  it('读书笔记前缀补零、无前缀平铺、重名报可读错误；按忽略大小写查重', () => {
    const picked = chooseNotePath('示例书', '写在前面', 1, []);
    expect(picked).toMatchObject({
      ok: true,
      path: 'content/notes/示例书/01-写在前面.md',
    });
    expect(chooseNotePath('示例书', '读书笔记', undefined, [])).toEqual(
      expect.objectContaining({ ok: true, path: 'content/notes/示例书/读书笔记.md' }),
    );
    const duplicate = chooseNotePath('示例书', '写在前面', '01', [
      'content/notes/示例书/01-写在前面.md',
    ]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error).toContain('已经有');
    expect(chooseNotePath('书', '篇', 'abc', []).ok).toBe(false);
    expect(resolveExistingBook('example', ['Example', '另一本'])).toBe('Example');
  });

  it('技术分析重名不覆盖；提交信息按栏目生成', () => {
    const duplicate = chooseTechPath('均线', ['content/tech/均线.md']);
    expect(duplicate.ok).toBe(false);
    expect(chooseTechPath('新主题', [])).toEqual({
      ok: true,
      path: 'content/tech/新主题.md',
      topic: '新主题',
    });
    expect(commitLabel('review', 'content/review/2026-12-26.md')).toBe('web: 复盘 2026-12-26');
    expect(commitLabel('notes', 'content/notes/书/01-篇.md', true)).toBe(
      'web: 删除 读书笔记 书/01-篇',
    );
  });

  it('默认日期按 Asia/Shanghai 计算', () => {
    expect(todayShanghai(Date.UTC(2026, 11, 26, 15, 59))).toBe('2026-12-26');
    expect(todayShanghai(Date.UTC(2026, 11, 26, 16, 0))).toBe('2026-12-27');
  });
});

describe('栏目字段与提交前校验', () => {
  it('只允许栏目声明字段，拒绝 tags 等未声明字段', () => {
    expect(normalizeFieldChanges('review', { title: ' 副标题 ' })).toEqual({
      ok: true,
      fields: { title: '副标题' },
    });
    expect(normalizeFieldChanges('review', { author: 'x' }).ok).toBe(false);
    expect(normalizeFieldChanges('tech', { order: '12' })).toEqual({ ok: true, fields: { order: 12 } });
    expect(normalizeFieldChanges('tech', { order: 1.5 }).ok).toBe(false);
    expect(normalizeFieldChanges('notes', { title: '', author: null })).toEqual({
      ok: true,
      fields: { title: null, author: null },
    });
    expect(normalizeFieldChanges('review', { title: 'a\nb' }).ok).toBe(false);
  });

  it('选择栏目展示字段', () => {
    expect(pickEditableFields('notes', { title: 't', author: 'a', order: 2 })).toEqual({
      title: 't',
      author: 'a',
      order: undefined,
    });
    expect(pickEditableFields('tech', { order: 3, title: 'ignored' })).toEqual({
      title: '',
      author: '',
      order: 3,
    });
  });

  it('拒绝栏目 / 路径不一致、坏 frontmatter 与超大内容', () => {
    expect(validateContent('review', 'content/tech/a.md', '正文').ok).toBe(false);
    expect(validateContent('review', 'content/review/2026-12-26.md', '正文').ok).toBe(true);
    expect(
      validateContent('review', 'content/review/2026-12-26.md', '---\ntitle: x\nnot yaml\n---\n正文').ok,
    ).toBe(false);
    expect(validateContent('tech', 'content/tech/a.md', '---\norder: 三\n---\n正文').ok).toBe(false);
    expect(validateContent('review', 'content/review/2026-12-26.md', '字'.repeat(200_000)).ok).toBe(false);
    expect(validateContent('review', 'content/review/2026-12-26.md', '正文\u0000').ok).toBe(false);
  });
});
