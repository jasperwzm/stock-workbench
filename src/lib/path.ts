/**
 * GitHub Pages 项目站点部署在 /stock-workbench/ 下。
 * 站内链接一律经 withBase()，不要手写以 / 开头的根路径。
 */
const BASE = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '');

export function withBase(path = '/'): string {
  if (/^(https?:)?\/\//.test(path) || path.startsWith('mailto:') || path.startsWith('#')) {
    return path;
  }
  const p = path.startsWith('/') ? path : `/${path}`;
  if (BASE && (p === BASE || p.startsWith(`${BASE}/`))) return p;
  if (p === '/') return `${BASE}/`;
  if (p.startsWith('?')) return `${BASE}/${p}`;
  return `${BASE}${p}`;
}

/** 去掉部署前缀；返回以 / 开头的站内路径。 */
export function stripBase(pathname: string): string {
  let p = pathname || '/';
  if (BASE && p.startsWith(BASE)) p = p.slice(BASE.length) || '/';
  if (!p.startsWith('/')) p = `/${p}`;
  return p;
}

/** 是否当前栏目：section 路径前缀匹配（例如 /market/ 匹配所有面板）。 */
export function isSectionActive(current: string, section: string): boolean {
  const c = stripBase(current).replace(/\/+$/, '') || '/';
  const s = section.replace(/\/+$/, '') || '/';
  if (s === '/') return c === '/';
  return c === s || c.startsWith(`${s}/`);
}

/** 对内容路径的中文等字符编码，同时保留分隔用的 /。 */
export function encodeRoute(path: string): string {
  return path.split('/').map((part) => encodeURIComponent(part)).join('/');
}
