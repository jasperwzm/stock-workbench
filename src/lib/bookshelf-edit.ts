// 书单的结构化编辑：只替换三组列表里的条目，开头说明、其它章节与非列表文字保持原样。
// 与站点展示用的 parseBookshelf 保持同样的识别口径（详见 src/lib/content.ts）。

export const SHELF_STATUSES = ['在读', '想读', '已读'] as const;
export type ShelfStatus = (typeof SHELF_STATUSES)[number];

export interface ShelfItemEdit {
  title: string;
  author: string;
  noteTarget: string;
  noteLabel: string;
}

export interface ShelfGroupEdit {
  status: ShelfStatus;
  items: ShelfItemEdit[];
}

export interface ShelfItemLimits {
  title: number;
  author: number;
  target: number;
  label: number;
}

export const SHELF_LIMITS: ShelfItemLimits = { title: 200, author: 120, target: 500, label: 40 };

export function isShelfStatus(value: unknown): value is ShelfStatus {
  return typeof value === 'string' && (SHELF_STATUSES as readonly string[]).includes(value);
}

function isHeadingLine(line: string): boolean {
  return /^\s{0,3}#{1,3}\s+/.test(line);
}

function statusOfHeading(line: string): ShelfStatus | null {
  const m = /^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
  if (!m) return null;
  const label = m[1].replace(/\s+/g, '');
  return SHELF_STATUSES.find((status) => label.includes(status)) ?? null;
}

function isItemBullet(line: string): boolean {
  return /^\s*[-*+]\s+(.*\S)\s*$/.test(line);
}

function parseItemBullet(line: string): ShelfItemEdit | null {
  const bullet = /^\s*[-*+]\s+(.*\S)\s*$/.exec(line);
  if (!bullet) return null;
  const content = bullet[1].trim();
  if (/^暂无[。.]?$/.test(content)) return null;
  const linkMatch = /\[([^\]]+)\]\(([^)]+)\)/.exec(content);
  let noteLabel = '';
  let noteTarget = '';
  let withoutLink = content;
  if (linkMatch) {
    noteLabel = linkMatch[1].trim();
    noteTarget = linkMatch[2].trim();
    withoutLink = content.replace(linkMatch[0], '').trim();
  }
  const parts = withoutLink
    .replace(/^[-*+]\s+/, '')
    .split(/\s*[·・•]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return {
    title: parts[0],
    author: parts.slice(1).join(' · '),
    noteTarget,
    noteLabel,
  };
}

export function parseEditableBookshelf(raw: string): ShelfGroupEdit[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const groups = new Map<ShelfStatus, ShelfItemEdit[]>(
    SHELF_STATUSES.map((status) => [status, []]),
  );
  let current: ShelfStatus | null = null;
  for (const line of lines) {
    if (isHeadingLine(line)) {
      current = statusOfHeading(line);
      continue;
    }
    if (!current) continue;
    if (!isItemBullet(line)) continue;
    const item = parseItemBullet(line);
    if (item) groups.get(current)!.push(item);
  }
  return SHELF_STATUSES.map((status) => ({ status, items: groups.get(status)! }));
}

export type ValidatedGroups = Array<{ status: ShelfStatus; items: ShelfItemEdit[] }>;

function cleanSingleLine(
  value: unknown,
  field: string,
  limit: number,
): { ok: true; value: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: '' };
  if (typeof value !== 'string') return { ok: false, error: `${field} 必须是文本` };
  if (/[\r\n\t\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: `${field} 不能包含换行或控制字符` };
  const trimmed = value.trim();
  if (trimmed.length > limit) return { ok: false, error: `${field} 最多 ${limit} 字` };
  return { ok: true, value: trimmed };
}

export function validateShelfGroups(input: unknown): { ok: true; groups: ValidatedGroups } | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: '书单条目格式不正确' };
  const byStatus = new Map<ShelfStatus, ShelfItemEdit[]>();
  for (const rawGroup of input) {
    if (typeof rawGroup !== 'object' || rawGroup === null) return { ok: false, error: '书单分组格式不正确' };
    const group = rawGroup as Record<string, unknown>;
    if (!isShelfStatus(group.status)) return { ok: false, error: '书单分组状态不合法' };
    if (byStatus.has(group.status)) return { ok: false, error: `书单分组重复：${group.status}` };
    if (!Array.isArray(group.items)) return { ok: false, error: `${group.status} 的条目必须是数组` };
    if (group.items.length > 500) return { ok: false, error: '书单条目过多' };
    const items: ShelfItemEdit[] = [];
    for (let i = 0; i < group.items.length; i += 1) {
      const rawItem = group.items[i];
      if (typeof rawItem !== 'object' || rawItem === null) return { ok: false, error: '书单条目格式不正确' };
      const item = rawItem as Record<string, unknown>;
      const title = cleanSingleLine(item.title, '书名', SHELF_LIMITS.title);
      if (!title.ok) return title;
      if (!title.value) return { ok: false, error: `第 ${i + 1} 个条目缺少书名` };
      const author = cleanSingleLine(item.author, '作者', SHELF_LIMITS.author);
      if (!author.ok) return author;
      const target = cleanSingleLine(item.noteTarget, '笔记链接', SHELF_LIMITS.target);
      if (!target.ok) return target;
      if (target.value && !/^[^\s()]+$/.test(target.value)) {
        return { ok: false, error: '笔记链接不能包含空白或圆括号' };
      }
      const label = cleanSingleLine(item.noteLabel, '链接文字', SHELF_LIMITS.label);
      if (!label.ok) return label;
      if (label.value && !target.value) return { ok: false, error: '填写链接文字前需要先填写笔记链接' };
      items.push({
        title: title.value,
        author: author.value,
        noteTarget: target.value,
        noteLabel: label.value,
      });
    }
    byStatus.set(group.status, items);
  }
  // 前端总是提交三组；缺组则视为该组为空，方便 API 调用方只发改动组。
  const groups: ValidatedGroups = SHELF_STATUSES.map((status) => ({
    status,
    items: byStatus.get(status) ?? [],
  }));
  return { ok: true, groups };
}

function serializeItem(item: ShelfItemEdit): string {
  let line = `- ${item.title}`;
  if (item.author) line += ` · ${item.author}`;
  if (item.noteTarget) line += ` · [${item.noteLabel || '笔记'}](${item.noteTarget})`;
  return line;
}

function headerEndOfBlock(lines: string[], start: number): number {
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isHeadingLine(lines[i])) return i;
  }
  return lines.length;
}

/**
 * 用新的三组条目重建书单。
 * - 不修改第一个小标题之前的任何说明；
 * - 不属于这三组的小标题与内容原样保留；
 * - 组内的非列表文字原样保留，仅把列表行替换为新的标准 Markdown 条目；
 * - 原来没有的组标题，在有条目时追加到文末。
 */
export function rebuildBookshelf(raw: string, groups: ValidatedGroups): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const groupsByStatus = new Map(groups.map((g) => [g.status, g.items]));

  const headingIndexes: number[] = [];
  for (let i = 0; i < lines.length; i += 1) if (isHeadingLine(lines[i])) headingIndexes.push(i);
  const blocks = headingIndexes.map((start, i) => ({
    start,
    end: i + 1 < headingIndexes.length ? headingIndexes[i + 1] : lines.length,
    status: statusOfHeading(lines[start]),
  }));

  const firstBlockFor = new Map<ShelfStatus, number>();
  for (const block of blocks) {
    if (block.status && !firstBlockFor.has(block.status)) firstBlockFor.set(block.status, block.start);
  }

  // 从后往前改，前面的 index 不会失效。
  for (let b = blocks.length - 1; b >= 0; b -= 1) {
    const block = blocks[b];
    if (!block.status) continue;
    const items = groupsByStatus.get(block.status) ?? [];
    const blockLines = lines.slice(block.start, block.end);
    const isFirst = firstBlockFor.get(block.status) === block.start;
    let transformed: string[];

    if (!isFirst) {
      // 同一个状态出现多个分组时，条目统一放进第一个分组，后面的只清掉旧列表行。
      transformed = blockLines.filter((line) => !isItemBullet(line));
    } else if (blockLines.some((line) => isItemBullet(line))) {
      const itemLines = items.map(serializeItem);
      let replaced = false;
      transformed = [];
      for (const line of blockLines) {
        if (isItemBullet(line)) {
          if (!replaced) {
            transformed.push(...itemLines);
            replaced = true;
          }
        } else {
          transformed.push(line);
        }
      }
      // replace 在遍历中一定会发生（前面判断过有 bullet）。
    } else if (items.length > 0) {
      let before = [...blockLines];
      while (before.length > 1 && before[before.length - 1].trim() === '') before.pop();
      if (before.length > 0 && before[before.length - 1].trim() !== '') before.push('');
      transformed = [...before, ...items.map(serializeItem)];
      // 若不是最后一块，或原文在这里有换行，给下一段留一个空行。
      if (block.end < lines.length || raw.endsWith('\n')) transformed.push('');
    } else {
      transformed = blockLines;
    }
    lines.splice(block.start, block.end - block.start, ...transformed);
  }

  const existing = new Set(blocks.map((b) => b.status).filter(Boolean) as ShelfStatus[]);
  let result = lines.join('\n');
  // 给原本不存在的分组补标题（只为有条目的组补，空组不必硬造标题）。
  for (const status of SHELF_STATUSES) {
    const items = groupsByStatus.get(status) ?? [];
    if (existing.has(status) || items.length === 0) continue;
    const base = result.replace(/\n+$/, '');
    result = `${base}${base ? '\n\n' : ''}## ${status}\n\n${items.map(serializeItem).join('\n')}\n`;
  }
  return result.replace(/\n/g, eol);
}
