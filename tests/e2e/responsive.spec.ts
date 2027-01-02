import { expect, test } from '@playwright/test';

const BASE = 'http://127.0.0.1:4321/stock-workbench';
const PATHS = [
  '/',
  '/market/',
  '/market/fear-greed/',
  '/market/sentiment/',
  '/market/rps/',
  '/market/panorama/',
  '/market/sector-heatmap/',
  '/market/valuation/',
  '/review/',
  '/review/2026-12-25/',
  '/notes/',
  '/notes/%E7%A4%BA%E4%BE%8B%E4%B9%A6/',
  '/notes/%E7%A4%BA%E4%BE%8B%E4%B9%A6/02-%E7%AC%AC%E4%BA%8C%E7%AB%A0/',
  '/bookshelf/',
  '/tech/',
  '/essays/2026-12-25-%E6%85%A2%E6%85%A2%E6%9D%A5/',
  '/strategy/stronger/',
  '/tools/screener/',
  '/backup/',
];

test('关键页面在 320 / 375 / 768 / 1024 / 1440 宽度下都没有横向溢出', async ({ page }) => {
  test.setTimeout(180_000);
  for (const width of [320, 375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of PATHS) {
      await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
      const m = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        inner: window.innerWidth,
      }));
      expect(m.doc, `${width}px ${path}`).toBeLessThanOrEqual(m.inner + 1);
    }
  }
});

test('筛选台手机单列：视图 tab 横滑、条件行不撑破', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${BASE}/tools/screener/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.screener');
  await expect(page.locator('.view-tabs')).toBeVisible();
  await expect(page.locator('.view-tab')).toHaveCount(3);
  const rows = await page.locator('.condition-row').evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().width),
  );
  expect(rows.length).toBeGreaterThan(0);
  for (const w of rows) expect(w).toBeLessThanOrEqual(375);
});
