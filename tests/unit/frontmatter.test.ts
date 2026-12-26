import { describe, expect, it } from 'vitest';
import {
  createContent,
  parseFrontmatter,
  patchFrontmatter,
  replaceBody,
  rewriteContent,
  scanEditable,
} from '../../src/lib/frontmatter';

describe('frontmatter 精确保留', () => {
  it('保留未知字段、字段顺序与正文；只替换声明的字段', () => {
    const raw = '---\ntags: [a, b]\ntitle: 旧标题\nauthor: 旧作者\n---\n\n正文 **保持**\n';
    const next = rewriteContent(raw, { title: '新标题' });
    expect(next).toBe('---\ntags: [a, b]\ntitle: 新标题\nauthor: 旧作者\n---\n\n正文 **保持**\n');
    expect(parseFrontmatter(next).data).toEqual({ tags: ['a', 'b'], title: '新标题', author: '旧作者' });
    expect(parseFrontmatter(next).body).toBe('正文 **保持**\n');
  });

  it('可以删除字段、追加字段；值没有变化时原写法不动', () => {
    const raw = '---\ntags: [a, b]\ntitle: "旧标题"\n---\n\n正文';
    expect(patchFrontmatter(raw, { title: '旧标题' })).toBe(raw);
    expect(patchFrontmatter(raw, { title: null })).toBe('---\ntags: [a, b]\n---\n\n正文');
    expect(patchFrontmatter(raw, { author: '新作者' })).toBe(
      '---\ntags: [a, b]\ntitle: "旧标题"\nauthor: 新作者\n---\n\n正文',
    );
  });

  it('没有 frontmatter 时创建头部；清空字段后移除空块', () => {
    expect(patchFrontmatter('正文', { title: '标题' })).toBe('---\ntitle: 标题\n---\n\n正文');
    expect(patchFrontmatter('正文', { title: null })).toBe('正文');
    expect(patchFrontmatter('---\ntitle: x\n---\n\n正文', { title: null })).toBe('\n正文');
  });

  it('支持空 frontmatter 块与 CRLF，并保留正文原样', () => {
    const empty = '---\n---\n\n正文';
    const scanned = scanEditable(empty);
    expect(scanned.hasBlock).toBe(true);
    expect(scanned.lines).toEqual([]);
    expect(scanned.body).toBe('\n正文');
    expect(parseFrontmatter(empty).data).toEqual({});
    expect(parseFrontmatter(empty).body).toBe('正文');

    const crlf = '---\r\ntitle: 旧\r\n---\r\n\r\n正文\r\n第二行\r\n';
    expect(patchFrontmatter(crlf, { title: '新' })).toBe('---\r\ntitle: 新\r\n---\r\n\r\n正文\r\n第二行\r\n');
    expect(replaceBody(crlf, '\n新正文')).toBe('---\r\ntitle: 旧\r\n---\r\n\n新正文');
  });

  it('字面量固定写入 JSON 字符串，含冒号 / 引号也只会被解析成文本', () => {
    expect(patchFrontmatter('', { title: 'A: B' })).toBe('---\ntitle: "A: B"\n---\n\n');
    const p = parseFrontmatter(patchFrontmatter('', { title: '他说 "你好"' }));
    expect(p.data.title).toBe('他说 "你好"');
  });

  it('createContent 在无字段时只写正文，有字段时采用空行分隔', () => {
    expect(createContent({}, '# 正文')).toBe('# 正文');
    expect(createContent({ title: '副标题' }, '# 正文')).toBe('---\ntitle: 副标题\n---\n\n# 正文');
    expect(createContent({ title: null, author: '' }, '# 正文')).toBe('# 正文');
  });
});
