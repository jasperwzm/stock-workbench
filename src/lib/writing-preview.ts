import { renderMarkdown } from './markdown';

/**
 * 编辑预览的完整 HTML。调用方必须把它放进 `sandbox=""` 的 iframe：
 * 不允许脚本、同源访问、表单提交或跳转；即便内容里有原始 HTML / 事件属性也不会在编辑页执行。
 * 这里再叠一层 CSP 作为纵深防御（即使预览被误放进普通 iframe，脚本也会被挡住）。
 */
export type PreviewTheme = 'light' | 'dark';

export function buildPreviewDocument(markdown: string, theme: PreviewTheme = 'light'): string {
  let rendered: string;
  try {
    rendered = renderMarkdown(markdown);
  } catch {
    const escaped = markdown
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    rendered = `<pre>${escaped}</pre>`;
  }
  const dark = theme === 'dark';
  return [
    '<!doctype html>',
    `<html lang="zh-CN" data-theme="${dark ? 'dark' : 'light'}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src * data: blob:; style-src 'unsafe-inline'; font-src * data:; script-src 'none'; form-action 'none'; base-uri 'none'">`,
    '<style>',
    ':root{--ink:#1d1b17;--ink-soft:#403a31;--gold:#8a6a2f;--gold-strong:#6b4d1d;--line-soft:#ebe4d5;--surface-soft:#f8f4ea;--surface-gold:#f1e7d3;--muted:#746a5b;--blockquote-line:#cbb382;--rule:#d7cebb;--page:#fffdf8;--code-bg:#211d17;--code-fg:#f1e7d2;--font-serif:"Songti SC","STSong","SimSun",Georgia,serif;--font-mono:ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace;}',
    'html[data-theme="dark"]{color-scheme:dark;--ink:#f2eadc;--ink-soft:#d9cfbd;--gold:#c9a55f;--gold-strong:#e6c583;--line-soft:#2d2820;--surface-soft:#242019;--surface-gold:#2b2418;--muted:#aca18e;--blockquote-line:#6b5835;--rule:#3d362b;--page:#1d1a14;--code-bg:#0f0d0a;--code-fg:#efe6d4;}',
    'html,body{margin:0;padding:0;background:var(--page);color:var(--ink-soft);}',
    'body{padding:1.15rem;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.85;-webkit-text-size-adjust:100%;}',
    '.prose{overflow-wrap:anywhere;font-size:15px;line-height:1.85;color:var(--ink-soft);}',
    '.prose>:first-child{margin-top:0}.prose p,.prose ul,.prose ol,.prose blockquote,.prose pre,.prose table,.prose hr{margin:1.05em 0}',
    '.prose h1,.prose h2,.prose h3,.prose h4{color:var(--ink);margin:1.8rem 0 .65rem;line-height:1.35;font-family:var(--font-serif);}',
    '.prose h1{font-size:1.8rem}.prose h2{font-size:1.45rem;padding-bottom:.35rem;border-bottom:1px solid var(--line-soft)}.prose h3{font-size:1.2rem}.prose h4{font-size:1.05rem}',
    '.prose strong{color:var(--ink)}.prose a{color:var(--gold-strong);text-decoration:underline;text-underline-offset:3px}',
    '.prose ul,.prose ol{padding-left:1.35em}.prose li+li{margin-top:.25em}.prose li::marker{color:var(--gold)}',
    '.prose blockquote{margin-left:0;padding:.65rem 1rem;border-left:3px solid var(--blockquote-line);background:var(--surface-soft);border-radius:0 10px 10px 0}',
    '.prose blockquote p{margin:.35em 0}.prose hr{border:0;border-top:1px solid var(--rule)}',
    '.prose code{font-family:var(--font-mono);font-size:.86em;padding:.12em .36em;border:1px solid var(--line-soft);border-radius:6px;background:var(--surface-soft)}',
    '.prose pre{overflow-x:auto;padding:1rem 1.1rem;border-radius:12px;background:var(--code-bg);color:var(--code-fg);font-size:.82rem;line-height:1.65}',
    '.prose pre code{padding:0;border:0;background:transparent;color:inherit;font-size:inherit}',
    '.prose table{display:block;width:100%;max-width:100%;overflow-x:auto;border-collapse:collapse;font-size:.86rem;line-height:1.6}',
    '.prose th,.prose td{padding:.5rem .7rem;border:1px solid var(--line-soft);text-align:left;white-space:nowrap}',
    '.prose th{background:var(--surface-gold);color:var(--ink)}.prose img{max-width:100%;border:1px solid var(--line-soft);border-radius:12px}',
    '@media(max-width:767px){body{padding:.85rem}.prose{font-size:16px;line-height:1.8}}',
    '</style>',
    '</head>',
    '<body>',
    `<article class="prose">${rendered}</article>`,
    '</body>',
    '</html>',
  ].join('\n');
}
