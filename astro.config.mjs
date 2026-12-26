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
  vite: {
    // Tailwind 4 走 Vite 插件（@astrojs/tailwind 只支持 Tailwind 3 + Astro ≤ 5）
    plugins: [tailwindcss()],
  },
  devToolbar: { enabled: false },
});
