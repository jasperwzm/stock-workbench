import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4321',
    browserName: 'chromium',
    // 本机 WSL/macOS 用系统 Chrome；CI 可设 PW_CHANNEL=chromium 用 Playwright 自带浏览器。
    channel: process.env.PW_CHANNEL || 'chrome',
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
  },
  webServer: {
    // Astro 7 在 Agent / 非交互环境会把 preview 自动转后台，Playwright 会判定 webServer 提前退出；
    // --ignore-lock 让 preview 前台运行（一次性服务，不写锁文件）。
    command: 'pnpm build && pnpm preview --host 127.0.0.1 --port 4321 --ignore-lock',
    url: 'http://127.0.0.1:4321/stock-workbench/',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
