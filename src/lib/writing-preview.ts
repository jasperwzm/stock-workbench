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
    ':root{--ink:#101217;--ink-soft:#363b44;--accent:#101217;--accent-strong:#101217;--line-soft:#e1e4e9;--surface-soft:#eef0f3;--surface-accent:#eef0f3;--muted:#5d6470;--blockquote-line:#101217;--rule:#cbd0d8;--page:#fbfcfd;--code-bg:#151a21;--code-fg:#e9edf3;--font-serif:"Songti SC","STSong","SimSun",Georgia,serif;--font-mono:ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace;}',
    'html[data-theme="dark"]{color-scheme:dark;--ink:#edeff3;--ink-soft:#c7ccd5;--accent:#edeff3;--accent-strong:#f4f6f8;--line-soft:#262d38;--surface-soft:#1d222b;--surface-accent:#1d222b;--muted:#98a0ad;--blockquote-line:#edeff3;--rule:#343c48;--page:#161a21;--code-bg:#0a0c10;--code-fg:#e9edf3;}',
    'html,body{margin:0;padding:0;background:var(--page);color:var(--ink-soft);}',
    'body{padding:1.15rem;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.85;-webkit-text-size-adjust:100%;}',
    '.prose{overflow-wrap:anywhere;font-size:15px;line-height:1.85;color:var(--ink-soft);}',
    '.prose>:first-child{margin-top:0}.prose p,.prose ul,.prose ol,.prose blockquote,.prose pre,.prose table,.prose hr{margin:1.05em 0}',
    '.prose h1,.prose h2,.prose h3,.prose h4{color:var(--ink);margin:1.8rem 0 .65rem;line-height:1.35;font-family:var(--font-serif);}',
    '.prose h1{font-size:1.8rem}.prose h2{font-size:1.45rem;padding-bottom:.35rem;border-bottom:1px solid var(--line-soft)}.prose h3{font-size:1.2rem}.prose h4{font-size:1.05rem}',
    '.prose strong{color:var(--ink)}.prose a{color:var(--accent-strong);text-decoration:underline;text-underline-offset:3px}',
    '.prose ul,.prose ol{padding-left:1.35em}.prose li+li{margin-top:.25em}.prose li::marker{color:var(--accent)}',
    '.prose blockquote{margin-left:0;padding:.65rem 1rem;border-left:3px solid var(--blockquote-line);background:var(--surface-soft);border-radius:0 10px 10px 0}',
    '.prose blockquote p{margin:.35em 0}.prose hr{border:0;border-top:1px solid var(--rule)}',
    '.prose code{font-family:var(--font-mono);font-size:.86em;padding:.12em .36em;border:1px solid var(--line-soft);border-radius:6px;background:var(--surface-soft)}',
    '.prose pre{overflow-x:auto;padding:1rem 1.1rem;border-radius:12px;background:var(--code-bg);color:var(--code-fg);font-size:.82rem;line-height:1.65}',
    '.prose pre code{padding:0;border:0;background:transparent;color:inherit;font-size:inherit}',
    '.prose table{display:block;width:100%;max-width:100%;overflow-x:auto;border-collapse:collapse;font-size:.86rem;line-height:1.6}',
    '.prose th,.prose td{padding:.5rem .7rem;border:1px solid var(--line-soft);text-align:left;white-space:nowrap}',
    '.prose th{background:var(--surface-accent);color:var(--ink)}.prose img{max-width:100%;border:1px solid var(--line-soft);border-radius:12px}',
    '@media(max-width:767px){body{padding:.85rem}.prose{font-size:16px;line-height:1.8}}',
    '</style>',
    '</head>',
    '<body>',
    `<article class="prose">${rendered}</article>`,
    '</body>',
    '</html>',
  ].join('\n');
}
