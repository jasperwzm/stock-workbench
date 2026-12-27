import { expect, test } from '@playwright/test';

const BASE = 'http://127.0.0.1:4321/stock-workbench';
const THEME_KEY = 'stock-workbench:theme';

test('右上角主题开关：白天 / 黑夜切换、刷新与跨页保持', async ({ page }) => {
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });

  const root = page.locator('html');
  const toggle = page.locator('[data-theme-toggle]');
  await expect(root).toHaveAttribute('data-theme', 'light');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(toggle).toBeVisible();

  const box = await toggle.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  // 开关在页头最右侧（视口内，不溢出）。
  expect(box!.x + box!.width).toBeLessThanOrEqual(1440);
  expect(box!.x + box!.width).toBeGreaterThan(1200);

  await toggle.click();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate((key) => localStorage.getItem(key), THEME_KEY)).toBe('dark');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0e1116');

  const scheme = await page.evaluate(
    () => getComputedStyle(document.documentElement).colorScheme,
  );
  expect(scheme).toBe('dark');
  // body 有 0.2s 的配色过渡，等过渡完成再断言最终颜色。
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .toBe('rgb(14, 17, 22)');
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.body).color))
    .toBe('rgb(237, 239, 243)');

  // 太阳 / 月亮图标由 data-theme 控制，只显示当前模式对应图标。
  await expect(page.locator('.theme-toggle__sun')).toBeHidden();
  await expect(page.locator('.theme-toggle__moon')).toBeVisible();

  await page.reload({ waitUntil: 'networkidle' });
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  // 跨页仍然保持黑夜模式。
  await page.goto(`${BASE}/tools/screener/`, { waitUntil: 'networkidle' });
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('[data-theme-toggle]')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.theme-toggle__moon')).toBeVisible();

  // 切回白天并刷新保持。
  await page.locator('[data-theme-toggle]').click();
  await expect(root).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('[data-theme-toggle]')).toHaveAttribute('aria-checked', 'false');
  expect(await page.evaluate((key) => localStorage.getItem(key), THEME_KEY)).toBe('light');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#f3f4f6');
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('没有手动选择时跟随系统深色偏好', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('[data-theme-toggle]')).toHaveAttribute('aria-checked', 'true');

  // 手动切到白天后保存显式选择，系统偏好再变也不覆盖。
  await page.locator('[data-theme-toggle]').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('手机窄屏：开关在页头右侧、可点且不撑破 320px 布局', async ({ page }) => {
  for (const width of [320, 375, 768]) {
    await page.setViewportSize({ width, height: 812 });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    const toggle = page.locator('[data-theme-toggle]');
    await expect(toggle).toBeVisible();
    const box = await toggle.boundingBox();
    expect(box, `${width}px`).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, `${width}px 横向溢出`).toBeLessThanOrEqual(1);

    // 窄屏下点一下能真正切换并持久化。
    await toggle.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.evaluate((key) => localStorage.removeItem(key), THEME_KEY);
  }
});
