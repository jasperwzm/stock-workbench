import { describe, expect, it } from 'vitest';
import {
  parseEditableBookshelf,
  rebuildBookshelf,
  validateShelfGroups,
} from '../../src/lib/bookshelf-edit';

const RAW = [
  '# 书单',
  '',
  '> 开头说明要原样保留。',
  '',
  '## 在读',
  '',
  '- 示例书 · 佚名 · [笔记](./notes/示例书/01-写在前面.md)',
  '- 第二本 · 作者乙',
  '',
  '这一组的说明文字也保留。',
  '',
  '## 想读',
  '',
  '暂无',
  '',
  '## 已读',
  '',
  '- 旧书 · 作者甲',
  '',
  '## 其它章节',
  '',
  '不属于三组，不该被动。',
  '',
].join('\n');

function groups() {
  return [
    {
      status: '在读' as const,
      items: [
        { title: '示例书', author: '佚名', noteTarget: './notes/示例书/01-写在前面.md', noteLabel: '笔记' },
        { title: '改过的书', author: '新作者', noteTarget: '', noteLabel: '' },
      ],
    },
    {
      status: '想读' as const,
      items: [{ title: '想读的新书', author: '', noteTarget: '', noteLabel: '' }],
    },
    {
      status: '已读' as const,
      items: [{ title: '读完的书', author: '', noteTarget: './notes/书/读完.md', noteLabel: '笔记' }],
    },
  ];
}

describe('书单结构化编辑', () => {
  it('能读出三组条目与链接，忽略暂无', () => {
    const parsed = parseEditableBookshelf(RAW);
    expect(parsed.find((g) => g.status === '在读')?.items).toEqual([
      {
        title: '示例书',
        author: '佚名',
        noteTarget: './notes/示例书/01-写在前面.md',
        noteLabel: '笔记',
      },
      { title: '第二本', author: '作者乙', noteTarget: '', noteLabel: '' },
    ]);
    expect(parsed.find((g) => g.status === '想读')?.items).toEqual([]);
    expect(parsed.find((g) => g.status === '已读')?.items).toHaveLength(1);
  });

  it('只重建三组列表条目，保留开头说明、非列表文字与其它章节', () => {
    const validated = validateShelfGroups(groups());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const next = rebuildBookshelf(RAW, validated.groups);
    expect(next).toContain('> 开头说明要原样保留。');
    expect(next).toContain('## 其它章节\n\n不属于三组，不该被动。');
    expect(next).toContain('这一组的说明文字也保留。');
    expect(next).toContain('- 改过的书 · 新作者');
    expect(next).toContain('- 想读的新书');
    expect(next).toContain('- 读完的书 · [笔记](./notes/书/读完.md)');
    expect(next).not.toContain('- 第二本 · 作者乙');
    // 再次重建应稳定。
    expect(rebuildBookshelf(next, validated.groups)).toBe(next);
  });

  it('原来没有的组，有条目时补上标准标题；空组不硬造', () => {
    const raw = '# 书单\n\n## 在读\n\n- 一本书\n';
    const validated = validateShelfGroups([
      { status: '在读', items: [] },
      { status: '想读', items: [{ title: '新书', author: '', noteTarget: '', noteLabel: '' }] },
    ]);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const next = rebuildBookshelf(raw, validated.groups);
    expect(next).toContain('## 想读\n\n- 新书');
    expect(next).not.toContain('- 一本书');
    expect(next).not.toContain('## 已读');
  });

  it('拒绝非法分组、缺书名、换行与带括号 / 空格的链接', () => {
    expect(validateShelfGroups('x').ok).toBe(false);
    expect(
      validateShelfGroups([
        { status: '在读', items: [{ title: '', author: '', noteTarget: '', noteLabel: '' }] },
      ]).ok,
    ).toBe(false);
    expect(
      validateShelfGroups([
        { status: '在读', items: [{ title: 'a\nb', author: '', noteTarget: '', noteLabel: '' }] },
      ]).ok,
    ).toBe(false);
    expect(
      validateShelfGroups([
        { status: '在读', items: [{ title: '书', author: '', noteTarget: 'a b', noteLabel: '' }] },
      ]).ok,
    ).toBe(false);
    expect(
      validateShelfGroups([{ status: '想读', items: [{ title: '书', noteTarget: '', noteLabel: '标签' }] }]).ok,
    ).toBe(false);
    expect(validateShelfGroups([{ status: '重读', items: [] }]).ok).toBe(false);
  });
});
