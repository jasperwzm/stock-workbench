// 浏览器、Worker 测试和构建脚本共用的 frontmatter 读取 / 局部修改。
// 线上站点的 frontmatter 约定仍是简单的一行一个 key；这里额外保证编辑时
// 只改声明字段，其它行、顺序、换行风格和正文都原样保留。

export interface ParsedMarkdown {
  data: Record<string, unknown>;
  body: string;
}

export interface EditableContent {
  hasBlock: boolean;
  /** frontmatter 内从第一行到最后的原始行（不含分隔线）。 */
  lines: string[];
  data: Record<string, unknown>;
  /** 关闭 --- 之后、并吃掉紧随其后的第一个换行后的正文原文。 */
  body: string;
  /** 从文件开头到关闭 --- 后面那个换行的完整头部（含 BOM 与换行）。 */
  header: string;
  eol: string;
  bom: string;
}

const BOM = '\uFEFF';

function parseValue(raw: string): unknown {
  const v = raw.trim();
  if (v === '') return '';
  if (v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1);
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((s) => parseValue(s.trim()));
  }
  return v;
}

function parseData(lines: string[]): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const line of lines) {
    const m = /^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!m) continue;
    data[m[1]] = parseValue(m[2]);
  }
  return data;
}

/**
 * 按位置拆出 frontmatter。与早期 `parseFrontmatter` 的差别：
 * - 支持空的 `---\n---` 块；
 * - `body` 不做 trimStart，用作编辑时的「正文原样」。
 */
export function scanEditable(raw: string): EditableContent {
  const bom = raw.startsWith(BOM) ? BOM : '';
  const text = bom ? raw.slice(1) : raw;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const firstEnd = text.indexOf('\n');
  if (firstEnd < 0) {
    return { hasBlock: false, lines: [], data: {}, body: text, header: bom, eol, bom };
  }
  const firstLine = text.slice(0, firstEnd).replace(/\r$/, '');
  if (!/^---[ \t]*$/.test(firstLine)) {
    return { hasBlock: false, lines: [], data: {}, body: text, header: bom, eol, bom };
  }

  // 从第一行之后开始找下一个单独的 --- 行。
  let pos = firstEnd + 1;
  let closeStart = -1;
  let closeEnd = -1;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(pos, lineEnd).replace(/\r$/, '');
    if (/^---[ \t]*$/.test(line)) {
      closeStart = pos;
      closeEnd = lineEnd;
      break;
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  if (closeStart < 0) {
    // 首行是 --- 但没有关闭行：沿用旧解析器的行为，当作没有 frontmatter。
    return { hasBlock: false, lines: [], data: {}, body: text, header: bom, eol, bom };
  }

  let contentEnd = closeStart;
  if (contentEnd > firstEnd + 1 && text[contentEnd - 1] === '\n') contentEnd -= 1;
  if (contentEnd > firstEnd + 1 && text[contentEnd - 1] === '\r') contentEnd -= 1;
  const content = text.slice(firstEnd + 1, contentEnd);
  const lines = content === '' ? [] : content.split(/\r?\n/);

  let after = closeEnd;
  if (text.startsWith('\r\n', after)) after += 2;
  else if (text[after] === '\n') after += 1;

  return {
    hasBlock: true,
    lines,
    data: parseData(lines),
    body: text.slice(after),
    header: bom + text.slice(0, after),
    eol,
    bom,
  };
}

/** 与早期接口保持一致：data + trim 后的 body。 */
export function parseFrontmatter(raw: string): ParsedMarkdown {
  const text = raw.replace(/^\uFEFF/, '');
  const scanned = scanEditable(text);
  return { data: scanned.data, body: scanned.body.trimStart() };
}

export function serializeScalar(value: string | number | boolean): string {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === '') return '""';
  const needsQuote =
    /^\s|\s$/.test(value) ||
    /[\r\n\t]/.test(value) ||
    /[:#\[\]{},&*!%|>'"`@]/.test(value) ||
    /^[-?]/.test(value) ||
    value !== value.trim() ||
    /^(true|false|null|~)$/i.test(value) ||
    /^-?\d+(?:\.\d+)?$/.test(value);
  return needsQuote ? JSON.stringify(value) : value;
}

export type FieldChange = string | number | boolean | null | undefined;

function lineForField(key: string, value: string | number | boolean): string {
  return `${key}: ${serializeScalar(value)}`;
}

function buildHeader(lines: string[], eol: string, bom: string): string {
  return `${bom}---${eol}${lines.join(eol)}${eol}---${eol}`;
}

/**
 * 只改 changes 里指定的字段：已有的行原位替换 / 删除；没有的字段追加在末尾。
 * 其它行不动。值为 null / undefined / 空字符串 表示删除该字段。
 */
export function patchFrontmatter(raw: string, changes: Record<string, FieldChange>): string {
  const scanned = scanEditable(raw);
  const keys = Object.keys(changes);
  if (keys.length === 0) return raw;

  if (!scanned.hasBlock) {
    const added: string[] = [];
    for (const key of keys) {
      const value = changes[key];
      if (value === null || value === undefined || value === '') continue;
      added.push(lineForField(key, value));
    }
    if (added.length === 0) return raw;
    const header = buildHeader(added, '\n', scanned.bom);
    return `${header}\n${scanned.body}`;
  }

  const lines = [...scanned.lines];
  for (const key of keys) {
    const value = changes[key];
    const re = new RegExp(`^${key}[ \\t]*:`);
    const indexes = lines.map((line, i) => (re.test(line) ? i : -1)).filter((i) => i >= 0);
    // 值没变就完全不动这一行（保留旧的引号 / 顺序等写法）；删除不存在的字段也不写空行。
    if (value === null || value === undefined || value === '') {
      if (indexes.length === 0) continue;
      for (let i = indexes.length - 1; i >= 0; i -= 1) lines.splice(indexes[i], 1);
    } else {
      const current = scanned.data[key];
      const same =
        key === 'order'
          ? current === value
          : typeof current === 'string'
            ? current.trim() === String(value).trim()
            : current === value;
      if (same) continue;
      const replacement = lineForField(key, value);
      if (indexes.length > 0) {
        lines[indexes[0]] = replacement;
        for (let i = indexes.length - 1; i >= 1; i -= 1) lines.splice(indexes[i], 1);
      } else {
        lines.push(replacement);
      }
    }
  }

  if (lines.length === 0) return `${scanned.bom}${scanned.body}`;
  // scanned.header 的尾部是「关闭 --- + 它后面的那个换行（若存在）」。只重建前面的字段行。
  const closing = /\r?\n---[ \t]*(\r?\n)?$/.exec(scanned.header);
  const afterClose = closing?.[1] ?? '';
  return `${scanned.bom}---${scanned.eol}${lines.join(scanned.eol)}${scanned.eol}---${afterClose}${scanned.body}`;
}

/** 用新的正文替换旧正文，frontmatter 头部原样不动。 */
export function replaceBody(raw: string, body: string): string {
  const scanned = scanEditable(raw);
  if (!scanned.hasBlock) return body;
  return `${scanned.header}${body}`;
}

export function rewriteContent(
  raw: string,
  changes: Record<string, FieldChange>,
  body?: string,
): string {
  const patched = patchFrontmatter(raw, changes);
  if (body === undefined) return patched;
  return replaceBody(patched, body);
}

/** 从空文件创建正文；有字段时使用站点现有风格：头 + 空行 + 正文。 */
export function createContent(changes: Record<string, FieldChange>, body: string): string {
  const added = Object.entries(changes)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => lineForField(key, value as string | number | boolean));
  if (added.length === 0) return body;
  return `---\n${added.join('\n')}\n---\n\n${body}`;
}

export function hasNonEmptyLine(lines: string[]): boolean {
  return lines.some((line) => line.trim() !== '');
}
