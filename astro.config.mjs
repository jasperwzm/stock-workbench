import { defineConfig } from 'astro/config';
import react from '@astrojs/react';

// GitHub Pages 项目站点：https://jasperwzm.github.io/stock-workbench/
export default defineConfig({
  site: 'https://jasperwzm.github.io',
  base: '/stock-workbench/',
  output: 'static',
  trailingSlash: 'always',
  integrations: [react()],
  devToolbar: { enabled: false },
});
