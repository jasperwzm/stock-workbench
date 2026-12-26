import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';

// GitHub Pages 项目站点：https://jasperwzm.github.io/stock-workbench/
export default defineConfig({
  site: 'https://jasperwzm.github.io',
  base: '/stock-workbench/',
  output: 'static',
  trailingSlash: 'always',
  integrations: [react()],
  security: {
    // 发布站的基础 CSP：脚本由 Astro 给内联模块算 hash，只允许自身脚本与 hash 过的启动脚本。
    // 内容里的原始 HTML 仍照常渲染，但 <script>、事件属性不再能执行。
    csp: {
      directives: [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'self'",
        "form-action 'self'",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "connect-src 'self' https://*.workers.dev http://127.0.0.1:8787 http://localhost:8787",
        "frame-src 'self'",
      ],
      // ECharts 等会在 DOM 上写 style 属性；样式 inline 只放宽到 style，不放宽 script。
      styleDirective: {
        resources: ["'self'", "'unsafe-inline'"],
      },
    },
  },
  vite: {
    // Tailwind 4 走 Vite 插件（@astrojs/tailwind 只支持 Tailwind 3 + Astro ≤ 5）
    plugins: [tailwindcss()],
  },
  devToolbar: { enabled: false },
});
