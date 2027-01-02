import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'http://127.0.0.1:4321/stock-workbench';
const STORAGE_KEY = 'stock-workbench:screener:v1';
const snapshotsDir = path.join(process.cwd(), 'data', 'snapshots');
const manifest = JSON.parse(
  fs.readFileSync(path.join(snapshotsDir, 'manifest.json'), 'utf8'),
) as { dataCutoff: string };
const sentimentSnapshot = JSON.parse(
  fs.readFileSync(path.join(snapshotsDir, 'sentiment.json'), 'utf8'),
) as { rows: unknown[][] };
const rpsSnapshot = JSON.parse(
  fs.readFileSync(path.join(snapshotsDir, 'rps.json'), 'utf8'),
) as {
  date: string;
  rankedCount: number;
  strongCounts: Record<string, number>;
  rows: unknown[][];
};
const panoramaSnapshot = JSON.parse(
  fs.readFileSync(path.join(snapshotsDir, 'panorama.json'), 'utf8'),
) as {
  date: string;
  latest: {
    aboveMa20: number;
    aboveMa60: number;
    aboveMa120: number;
    aboveMa250: number;
    upRatio: number;
    medianReturn: number;
    newHigh250: number;
    newLow250: number;
    totalAmount: number;
    amountMa250: number;
    amountTop1Share: number;
    amountTop10Share: number;
  };
  history: {
    columns: string[];
    rows: unknown[][];
  };
};
const sectorHeatmapSnapshot = JSON.parse(
  fs.readFileSync(path.join(snapshotsDir, 'sector-heatmap.json'), 'utf8'),
) as {
  date: string;
  counts: { industries: number; industries2: number; concepts: number };
};
const CUTOFF = manifest.dataCutoff;
const latestSentiment = sentimentSnapshot.rows[sentimentSnapshot.rows.length - 1] as [
  string,
  number,
  number,
  number,
  number,
  number,
  number,
];
const fmt = (n: number) => new Intl.NumberFormat('zh-CN').format(n);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantileLinear(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

test('导航与首页（验收 2、6）', async ({ page }) => {
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await expect(page).toHaveTitle(/Jasper交易工作台/);
  await expect(page.locator('.desktop-nav .nav-link')).toHaveText([
    '市场环境',
    '策略',
    '复盘',
    '工具',
    '知识库',
  ]);

  // 悬停展开——9 个面板直达
  await page.locator('.desktop-nav .nav-link').first().hover();
  await expect(page.locator('#nav-dropdown-market')).toBeVisible();
  await expect(page.locator('#nav-dropdown-market .nav-dropdown__label')).toHaveCount(9);
  await page.locator('#nav-dropdown-market').getByRole('link', { name: /恐贪指数/ }).click();
  await expect(page).toHaveURL(/\/market\/fear-greed\/$/);
  await expect(page.getByRole('heading', { level: 1, name: '恐贪指数' })).toBeVisible();
  await expect(page.locator('.data-freshness')).toContainText(CUTOFF);
  await expect(page.locator('.data-freshness')).toContainText('自建口径');

  // 首页：5 个入口、最近复盘 / 最近读书笔记、市场环境入口
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await expect(page.locator('.category-card')).toHaveCount(5);
  await expect(page.locator('.recent-card')).toHaveCount(2);
  await expect(page.locator('.recent-card--review')).toContainText('2026-12-25');
  // 最近一篇读书笔记随 content/notes 的最新内容变化；只校验卡片渲染出笔记元信息。
  await expect(page.locator('.recent-card--note')).toContainText('最近读书笔记');
  await expect(page.locator('.recent-card--note')).toContainText(/共 \d+ 篇/);
  await expect(page.locator('.market-gateway')).toContainText('市场环境');
});

test('手机抽屉 + 手风琴 + 点链关闭（验收 1、2）', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await expect(page.locator('.desktop-nav')).toBeHidden();
  await page.locator('[data-menu-button]').click();
  await expect(page.locator('#mobile-nav')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('nav-open'))).toBe(true);

  // 三个手风琴组（市场环境 / 策略 / 知识库）+ 复盘 / 工具直接链接
  await expect(page.locator('.drawer-summary')).toHaveCount(3);
  await expect(page.locator('.drawer-toplink')).toHaveCount(2);
  await page.locator('.drawer-summary').first().click();
  await expect(page.locator('.drawer-sub a:visible')).toHaveCount(10); // 总览 + 9 个面板
  const heights = await page.locator('.drawer-sub a:visible').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(44);

  await page.locator('.drawer-sub a:visible').filter({ hasText: '情绪面板' }).first().click();
  await expect(page).toHaveURL(/\/market\/sentiment\/$/);
  await expect(page.locator('#mobile-nav')).toBeHidden();
  await expect(page.locator('.drawer-sub a:visible')).toHaveCount(0); // 抽屉隐藏后不再有可见子链接
  await expect(page.getByRole('heading', { level: 1, name: '情绪面板' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('写作类列表 / 详情 / 书单 / 强更强（验收 5）', async ({ page }) => {
  await page.goto(`${BASE}/review/`, { waitUntil: 'networkidle' });
  await expect(page.locator('.timeline-item')).toHaveCount(2);
  await page.locator('.timeline-item').first().getByRole('link').click();
  await expect(page).toHaveURL(/\/review\/2026-12-25\/$/);
  await expect(page.locator('.prose')).toBeVisible();
  await expect(page.locator('.prev-next')).toBeVisible();
  await page.locator('.prev-next a').click();
  await expect(page).toHaveURL(/\/review\/2026-12-24\/$/);

  await page.goto(`${BASE}/notes/`, { waitUntil: 'networkidle' });
  await page.locator('.book-card').filter({ hasText: '《示例书》' }).first().click();
  await expect(page.locator('.chapter-card')).toHaveCount(2);
  await page.locator('.chapter-card').first().click();
  await expect(page.locator('.prose')).toBeVisible();
  await page.getByRole('link', { name: /返回本书/ }).click();
  await expect(page).toHaveURL(/\/notes\/%E7%A4%BA%E4%BE%8B%E4%B9%A6\/$/);

  await page.goto(`${BASE}/bookshelf/`, { waitUntil: 'networkidle' });
  await expect(page.locator('.shelf-group h2')).toHaveText(['在读', '想读', '已读']);
  await expect(page.locator('.shelf-group').nth(0).locator('.shelf-item__note')).toBeVisible();
  await page.locator('.shelf-group').nth(0).locator('.shelf-item__note').click();
  await expect(page).toHaveURL(/\/notes\/.+01-/);

  await page.goto(`${BASE}/strategy/stronger/`, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { level: 1, name: '强更强' })).toBeVisible();
  await expect(page.locator('.prose')).toContainText('顺指数做波段');
});

test('筛选台：预置 golden / 编辑自动存 / 刷新不丢 / 视图管理（验收 3）', async ({ page }) => {
  await page.goto(`${BASE}/tools/screener/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.screener');
  await expect(page.locator('.view-tab')).toHaveText([
    '上证 · EMA5 多头',
    '创业板 · EMA5 多头',
    '混合 · 上证EMA20 + 创业板5/20',
  ]);
  await expect(page.locator('.chart-summary')).toContainText('累计 3051 天');
  await expect(page.locator('.chart-summary')).toContainText('2006 年，178 天');
  await page.locator('.view-tab').nth(1).click();
  await expect(page.locator('.chart-summary')).toContainText('累计 1332 天');
  await expect(page.locator('.chart-summary')).toContainText('2013 年，145 天');
  await page.locator('.view-tab').nth(2).click();
  await expect(page.locator('.chart-summary')).toContainText('累计 1202 天');
  await expect(page.locator('.chart-summary')).toContainText('2015 年，114 天');

  // 编辑条件 + 自动保存 + 刷新不丢
  await page.locator('.view-tab').nth(0).click();
  await page.getByLabel('上证 EMA50', { exact: true }).uncheck();
  await expect(page.locator('.condition-card__head span').first()).toHaveText('1 条');
  await page.locator('.view-tab').nth(2).click();
  await expect(page.locator('.condition-list')).toHaveCount(1);
  await page.getByLabel('混合条件第 1 条：比较符').selectOption('lt');
  const stored = await page.evaluate((k) => localStorage.getItem(k), STORAGE_KEY);
  expect(stored).toContain('"op":"lt"');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.screener');
  await expect(page.locator('.view-tab')).toHaveCount(3);
  await expect(page.locator('.view-tab').nth(2)).toHaveAttribute('aria-pressed', 'true');

  // 管理视图：改名 / 新增 / 复制 / 上下移 / 删除
  await page.getByRole('button', { name: '管理视图' }).click();
  const input = page.locator('#view-manager .text-input');
  await input.fill('改名后的视图');
  await input.press('Enter');
  await expect(page.locator('.view-tab').nth(2)).toHaveText('改名后的视图');

  await page.getByRole('button', { name: '＋ 新增视图' }).click();
  await expect(page.locator('.view-tab')).toHaveCount(4);
  await expect(page.locator('.view-tab').nth(3)).toContainText('新视图');
  await page.getByRole('button', { name: '复制当前' }).click();
  await expect(page.locator('.view-tab')).toHaveCount(5);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.locator('.view-tab')).toHaveCount(4);

  // 恢复默认预置只补齐缺少的预置，不删自建视图、不覆盖已改视图
  await expect(page.locator('#view-manager')).toBeVisible();
  await page.getByRole('button', { name: '恢复默认预置' }).click();
  await expect(page.locator('.view-tab')).toHaveCount(4);
  await expect(page.locator('.view-tab').nth(2)).toHaveText('改名后的视图');

  // 全部重置需要二次确认，才恢复三个默认预置
  const acceptReset = (dialog: import('@playwright/test').Dialog) => dialog.accept();
  page.on('dialog', acceptReset);
  await page.getByRole('button', { name: '全部重置' }).click();
  await expect(page.locator('.view-tab')).toHaveText([
    '上证 · EMA5 多头',
    '创业板 · EMA5 多头',
    '混合 · 上证EMA20 + 创业板5/20',
  ]);
  page.off('dialog', acceptReset);
});

test('筛选台：一键多头排列与 CSV / PNG / JSON 导入导出（验收 3）', async ({ page, context }) => {
  await page.goto(`${BASE}/tools/screener/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.screener');

  // 把上证选中的 50 放回、补 10 / 20，再一键多头排列
  await page.getByLabel('上证 EMA10', { exact: true }).check();
  await page.getByLabel('上证 EMA20', { exact: true }).check();
  await page.getByRole('button', { name: '一键多头排列' }).click();
  await expect(page.locator('.condition-card__head span').first()).toHaveText('4 条');
  const afterBullish = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '{}').views[0].indices.sh.conditions.map((c: { left: string; op: string; right: string }) => [c.left, c.op, c.right]), STORAGE_KEY);
  expect(afterBullish).toEqual([
    ['close', 'gt', 'ema5'],
    ['ema5', 'gt', 'ema10'],
    ['ema10', 'gt', 'ema20'],
    ['ema20', 'gt', 'ema50'],
  ]);

  // 导出 CSV / PNG
  const csvDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 CSV' }).click();
  const csv = await csvDownload;
  expect(csv.suggestedFilename()).toContain('年度明细');
  const csvPath = await csv.path();
  const text = fs.readFileSync(csvPath, 'utf8');
  expect(text.includes('视图')).toBe(true);
  expect(text).toContain('合计');
  const cutoffYear = CUTOFF.slice(0, 4);
  expect(text).toContain(CUTOFF < `${cutoffYear}-12-31` ? `${cutoffYear}*` : `${cutoffYear},`);

  const pngDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 PNG' }).click();
  const png = await pngDownload;
  expect(png.suggestedFilename()).toMatch(/\.png$/);
  expect(fs.readFileSync(await png.path()).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

  // 导出配置 JSON → 改个名字导入回来
  await page.getByRole('button', { name: '管理视图' }).click();
  const jsonDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出配置 JSON' }).click();
  const jsonFile = await jsonDownload;
  const rawConfig = JSON.parse(fs.readFileSync(await jsonFile.path(), 'utf8'));
  rawConfig.views[0].title = '导入后的名字';

  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#view-manager input[type=file]').setInputFiles({
    name: 'screener-config.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(rawConfig)),
  });
  await expect(page.locator('.screener-notice')).toContainText('已导入 3 个视图');
  await expect(page.locator('.view-tab').first()).toHaveText('导入后的名字');

  // 坏文件不覆盖
  await page.getByRole('button', { name: '管理视图' }).click();
  await page.locator('#view-manager input[type=file]').setInputFiles({
    name: 'bad.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{bad json'),
  });
  await expect(page.locator('.screener-notice')).toContainText('当前视图没有被改动');
  await expect(page.locator('.view-tab').first()).toHaveText('导入后的名字');

  void context;
});

test('筛选台：年度满足天数图支持缩放、拖动与回到最新', async ({ page }) => {
  await page.goto(`${BASE}/tools/screener/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.screener');
  const chart = page.locator('.echart').first();
  await expect(chart).toHaveCount(1);
  const hint = page.locator('.screener-chart-hint');
  const yearsFromHint = async () => {
    const text = await hint.innerText();
    return Number(text.match(/共\s*(\d+)\s*年/)?.[1] ?? 0);
  };
  const initialYears = await yearsFromHint();
  expect(initialYears).toBeGreaterThan(3);
  await expect(page.getByRole('button', { name: '缩小', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeDisabled();

  await chart.scrollIntoViewIfNeeded();
  await expect(page.locator('.echart canvas').first()).toBeVisible();

  const box = await chart.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width * 0.5, box!.y + 140);
  await page.mouse.wheel(0, -600);
  await expect.poll(yearsFromHint).toBeLessThan(initialYears);
  await expect(page.getByRole('button', { name: '放大', exact: true })).toBeEnabled();
  const zoomedYears = await yearsFromHint();

  const beforeDrag = await chart.getAttribute('aria-label');
  const canvasBox = await page.locator('.echart canvas').first().boundingBox();
  expect(canvasBox).not.toBeNull();
  const dragY = canvasBox!.y + Math.min(140, canvasBox!.height * 0.4);
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5, dragY);
  await page.mouse.down();
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5 + 120, dragY, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => chart.getAttribute('aria-label'))
    .not.toBe(beforeDrag);

  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  await expect(chart).toHaveAttribute('aria-label', new RegExp(CUTOFF.slice(0, 4)));
  await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '缩小', exact: true }).click();
  await expect.poll(yearsFromHint).toBeGreaterThan(zoomedYears);
});

test('九个面板可打开 · 情绪面板有数据与范围切换（验收 4）', async ({ page }) => {
  await page.goto(`${BASE}/market/`, { waitUntil: 'networkidle' });
  await expect(page.locator('.panel-card')).toHaveCount(9);
  await expect(page.locator('.panel-card .tag--live')).toHaveCount(5);
  await expect(page.locator('.panel-card .tag--placeholder')).toHaveCount(4);
  const names = await page.locator('.panel-card__name').allInnerTexts();
  expect(names).toEqual([
    '恐贪指数',
    '情绪面板',
    '指数估值表',
    '板块热力图',
    '市场全景图',
    '四市场温度计',
    '市场整体概况',
    '美股面板',
    '相对强度 RPS',
  ]);
  await page.locator('.panel-card').nth(1).click();
  await expect(page.locator('.snapshot-grid')).toContainText(fmt(latestSentiment[2]));
  await expect(page.locator('.snapshot-grid')).toContainText(fmt(latestSentiment[4]));
  await expect(page.locator('.snapshot-grid')).toContainText(
    `${latestSentiment[5]} : ${latestSentiment[6]}`,
  );
  await expect(page.locator('.echart')).toHaveCount(2);
  await page.getByRole('button', { name: '近 3 年' }).click();
  await expect(page.locator('.echart').first()).toHaveAttribute('aria-label', /近 3 年/);
  await expect(page.locator('.sentiment-range__hint')).toContainText(`截至 ${CUTOFF}`);

  for (const [slug, label] of [
    ['valuation', '指数估值表'],
    ['temperature', '四市场温度计'],
    ['overall', '市场整体概况'],
    ['us', '美股面板'],
  ] as const) {
    await page.goto(`${BASE}/market/${slug}/`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { level: 1, name: label })).toBeVisible();
    await expect(page.locator('.placeholder-box')).toContainText('口径待定，暂未接入');
    await expect(page.locator('.panel-pill')).toHaveCount(9);
  }
});

test('情绪面板：两张历史图共用时间范围并支持缩放、拖动', async ({ page }) => {
  await page.goto(`${BASE}/market/sentiment/`, { waitUntil: 'networkidle' });
  const charts = page.locator('.echart');
  await expect(charts).toHaveCount(2);
  const hint = page.locator('.sentiment-range__hint');
  await expect(hint).toContainText(`截至 ${CUTOFF}`);
  await expect(charts.first()).toHaveAttribute('aria-label', /近 1 年/);

  const countFromHint = async () => {
    const text = await hint.innerText();
    return Number(text.match(/(\d+)\s*个交易日/)?.[1] ?? 0);
  };
  const initialCount = await countFromHint();
  expect(initialCount).toBeGreaterThan(0);

  await charts.nth(0).scrollIntoViewIfNeeded();
  await expect(page.locator('.echart canvas').nth(0)).toBeVisible();
  await charts.nth(1).scrollIntoViewIfNeeded();
  await expect(page.locator('.echart canvas').nth(1)).toBeVisible();

  await page.getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(countFromHint).toBeLessThan(initialCount);
  await expect(charts.nth(0)).toHaveAttribute('aria-label', /自定义区间/);
  await expect(charts.nth(1)).toHaveAttribute('aria-label', /自定义区间/);

  await page.getByRole('button', { name: '近 3 年' }).click();
  await expect(charts.nth(0)).toHaveAttribute('aria-label', /近 3 年/);
  await expect(charts.nth(1)).toHaveAttribute('aria-label', /近 3 年/);
  await page.getByRole('button', { name: '全部' }).click();
  await expect(hint).toContainText('全部数据');
  const allCount = await countFromHint();

  await charts.nth(0).scrollIntoViewIfNeeded();
  const box = await charts.nth(0).boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width * 0.5, box!.y + 140);
  await page.mouse.wheel(0, -600);
  await expect.poll(countFromHint).toBeLessThan(allCount);
  await expect(charts.nth(0)).toHaveAttribute('aria-label', /自定义区间/);
  await expect(charts.nth(1)).toHaveAttribute('aria-label', /自定义区间/);

  const beforeDrag = await charts.nth(0).getAttribute('aria-label');
  const canvasBox = await page.locator('.echart canvas').nth(0).boundingBox();
  expect(canvasBox).not.toBeNull();
  const dragY = canvasBox!.y + Math.min(140, canvasBox!.height * 0.4);
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5, dragY);
  await page.mouse.down();
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5 + 120, dragY, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => charts.nth(0).getAttribute('aria-label'))
    .not.toBe(beforeDrag);

  await expect(
    page.getByText('两张图共用同一可见区间', { exact: false }),
  ).toBeVisible();
});

test('板块热力图：行业 / 概念切换、周期切换与图例', async ({ page }) => {
  await page.goto(`${BASE}/market/sector-heatmap/`, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { level: 1, name: '板块热力图' })).toBeVisible();
  await expect(page.locator('.data-freshness')).toContainText(sectorHeatmapSnapshot.date);
  await expect(page.locator('.placeholder-box')).toHaveCount(0);

  const section = page.locator('section[aria-labelledby="sector-live-title"]');
  await expect(section).toBeVisible();
  const chart = page.locator('.echart');
  await expect(chart).toHaveCount(1);
  await expect(chart).toHaveAttribute(
    'aria-label',
    new RegExp(`申万一级板块热力图（当日，按当日成交额，红涨绿跌，共 ${sectorHeatmapSnapshot.counts.industries} 个板块）`),
  );
  const summary = page.locator('.sector-heatmap__summary');
  await expect(summary).toContainText(`共 ${sectorHeatmapSnapshot.counts.industries} 个板块`);
  await expect(section).toContainText('色块面积 = 当日成交额');
  await expect(section).toContainText('跌 -5%');
  await expect(section).toContainText('涨 +5%');

  await page.getByRole('button', { name: '概念', exact: true }).click();
  await expect(chart).toHaveAttribute(
    'aria-label',
    new RegExp(`概念板块热力图（当日，按当日成交额，红涨绿跌，共 ${sectorHeatmapSnapshot.counts.concepts} 个板块）`),
  );
  await expect(summary).toContainText(`共 ${sectorHeatmapSnapshot.counts.concepts} 个板块`);
  await expect(page.getByRole('button', { name: '概念', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: '近 20 日', exact: true }).click();
  await expect(chart).toHaveAttribute('aria-label', /概念板块热力图（近 20 日，按当日成交额/);
  await expect(section).toContainText('跌 -15%');
  await expect(section).toContainText('涨 +15%');

  await page.getByRole('button', { name: '申万二级', exact: true }).click();
  await expect(chart).toHaveAttribute(
    'aria-label',
    new RegExp(`申万二级板块热力图（近 20 日，按当日成交额，红涨绿跌，共 ${sectorHeatmapSnapshot.counts.industries2} 个板块）`),
  );
  await expect(page.getByRole('button', { name: '申万二级', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(section).toContainText('点击色块可放大查看');

  await chart.scrollIntoViewIfNeeded();
  const canvas = page.locator('.echart canvas').first();
  await expect(canvas).toBeVisible();
  const canvasBox = await canvas.boundingBox();
  expect(canvasBox).not.toBeNull();
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.2, canvasBox!.y + canvasBox!.height * 0.3);
  await expect(chart).toContainText('近 20 日');
  await expect(chart).toContainText('成交额');
  await expect(chart).toContainText('领涨股');
  await page.mouse.click(canvasBox!.x + canvasBox!.width * 0.2, canvasBox!.y + canvasBox!.height * 0.3);
  await expect(canvas).toBeVisible();

  await page.setViewportSize({ width: 375, height: 812 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    .toBe(true);
});

test('市场全景图：最新读数、五张历史图与范围切换', async ({ page }) => {
  await page.goto(`${BASE}/market/panorama/`, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { level: 1, name: '市场全景图' })).toBeVisible();
  await expect(page.locator('.data-freshness')).toContainText(panoramaSnapshot.date);

  const latest = panoramaSnapshot.latest;
  const latestSection = page.locator('section[aria-labelledby="panorama-live-title"]');
  await expect(latestSection).toContainText(`${latest.aboveMa20.toFixed(1)}%`);
  await expect(latestSection).toContainText(`${latest.aboveMa60.toFixed(1)}%`);
  const snapshot = page.locator('.snapshot-grid');
  await expect(snapshot).toContainText(`${latest.upRatio.toFixed(1)}%`);
  const medianText = `${latest.medianReturn > 0 ? '+' : ''}${latest.medianReturn.toFixed(2)}%`;
  await expect(snapshot).toContainText(medianText);
  await expect(snapshot).toContainText(fmt(latest.newHigh250));
  await expect(snapshot).toContainText(fmt(latest.newLow250));
  await expect(snapshot).toContainText(`${latest.amountTop1Share.toFixed(1)}%`);
  await expect(snapshot).toContainText(`${latest.amountTop10Share.toFixed(1)}%`);
  await expect(snapshot).toContainText('250 日中位数');

  await expect(page.locator('.echart')).toHaveCount(5);
  await expect(page.locator('#panorama-crowding-title')).toBeVisible();

  const historyColumns = panoramaSnapshot.history.columns;
  const top1Index = historyColumns.indexOf('amountTop1Share');
  const top10Index = historyColumns.indexOf('amountTop10Share');
  const totalIndex = historyColumns.indexOf('totalAmount');
  const maIndex = historyColumns.indexOf('amountMa250');
  const historyRows = panoramaSnapshot.history.rows;
  const top1Values = historyRows
    .map((row) => Number(row[top1Index]))
    .filter((value) => Number.isFinite(value));
  const expectedMedian = median(top1Values.slice(-250));
  const q02 = quantileLinear(top1Values, 0.02);
  const q98 = quantileLinear(top1Values, 0.98);
  const currentTop1 = top1Values[top1Values.length - 1];
  const expectedPercentile =
    (top1Values.filter((value) => value <= currentTop1).length / top1Values.length) * 100;
  const lastRow = historyRows[historyRows.length - 1];
  const lastTotal = Number(lastRow[totalIndex]);
  const lastMa = Number(lastRow[maIndex]);
  const expectedDeviation = (lastTotal / lastMa - 1) * 100;
  const expectedRegime = expectedDeviation > 0 ? '放量' : expectedDeviation < 0 ? '缩量' : '持平';
  const fmtOne = (value: number) => `${value.toFixed(1)}%`;
  const signedOne = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(1)}%`;
  const crowdingSummary = page.locator('.panorama-crowding-summary');
  await expect(crowdingSummary).toContainText(signedOne(expectedDeviation));
  await expect(crowdingSummary).toContainText(expectedRegime);
  await expect(crowdingSummary).toContainText(fmtOne(latest.amountTop1Share));
  await expect(crowdingSummary).toContainText(`250 日滚动中位数 ${fmtOne(expectedMedian)}`);
  await expect(crowdingSummary).toContainText(fmtOne(q02));
  await expect(crowdingSummary).toContainText(fmtOne(q98));
  await expect(crowdingSummary).toContainText(`${expectedPercentile.toFixed(0)}% 分位`);
  await expect(crowdingSummary).toContainText(fmtOne(Number(lastRow[top10Index])));

  await expect(page.locator('.echart').nth(3)).toHaveAttribute('aria-label', /全市场成交额/);
  await expect(page.locator('.echart').nth(4)).toHaveAttribute('aria-label', /市场拥挤度/);
  const hint = page.locator('.panorama-range__hint');
  await expect(hint).toContainText(`截至 ${CUTOFF}`);
  await expect(hint).toContainText('个交易日');
  await expect(page.locator('.echart').first()).toHaveAttribute('aria-label', /近 1 年/);
  await page.locator('.echart').first().scrollIntoViewIfNeeded();
  await expect(page.locator('.echart canvas').first()).toBeVisible();

  await page.getByRole('button', { name: '近 3 年' }).click();
  await expect(page.locator('.echart').first()).toHaveAttribute('aria-label', /近 3 年/);
  await page.getByRole('button', { name: '全部' }).click();
  await expect(page.locator('.echart').first()).toHaveAttribute('aria-label', /全部/);
  await expect(hint).toContainText('全部数据');

  const countFromHint = async () => {
    const text = await hint.innerText();
    return Number(text.match(/(\d+)\s*个交易日/)?.[1] ?? 0);
  };
  const allCount = await countFromHint();
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(countFromHint).toBeLessThan(allCount);
  await expect(page.locator('.echart').first()).toHaveAttribute('aria-label', /自定义区间/);
  await page.getByRole('button', { name: '全部' }).click();
  await expect.poll(countFromHint).toBe(allCount);

  await page.locator('.echart').first().scrollIntoViewIfNeeded();
  const box = await page.locator('.echart').first().boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width * 0.5, box!.y + 140);
  await page.mouse.wheel(0, -600);
  await expect.poll(countFromHint).toBeLessThan(allCount);
  await expect(page.locator('.echart').first()).toHaveAttribute('aria-label', /自定义区间/);

  const beforeDrag = await page.locator('.echart').first().getAttribute('aria-label');
  const canvasBox = await page.locator('.echart canvas').first().boundingBox();
  expect(canvasBox).not.toBeNull();
  const dragY = canvasBox!.y + Math.min(140, canvasBox!.height * 0.4);
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5, dragY);
  await page.mouse.down();
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5 + 120, dragY, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => page.locator('.echart').first().getAttribute('aria-label'))
    .not.toBe(beforeDrag);

  await page.setViewportSize({ width: 375, height: 812 });
  // ECharts 在 ResizeObserver 回调里随容器缩放 canvas，等布局稳定后再断言无横向溢出。
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    .toBe(true);
});

test('相对强度 RPS：概览、筛选、搜索、排序与分页', async ({ page }) => {
  await page.goto(`${BASE}/market/rps/`, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { level: 1, name: '相对强度 RPS' })).toBeVisible();
  await expect(page.locator('.data-freshness')).toContainText(rpsSnapshot.date);
  const summary = page.getByTestId('rps-summary');
  await expect(summary).toContainText(fmt(rpsSnapshot.rankedCount));

  const cards = page.locator('[aria-labelledby="rps-overview-title"] .grid > div');
  await expect(cards).toHaveCount(5);
  await expect(cards.first()).toContainText(fmt(rpsSnapshot.strongCounts['250']));

  const rows = page.locator('[aria-labelledby="rps-table-title"] tbody tr');
  await expect(rows).toHaveCount(50);
  await expect(rows.first().locator('td')).toHaveCount(12);

  await page.getByRole('button', { name: 'RPS250 ≥ 90', exact: true }).click();
  await expect(summary).toContainText(fmt(rpsSnapshot.strongCounts['250']));
  await expect(summary).toContainText('共');

  await page.getByRole('button', { name: '全部个股', exact: true }).click();
  await page.getByLabel('搜索代码或名称').fill('600519');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('贵州茅台');

  await page.getByLabel('搜索代码或名称').fill('');
  const firstBefore = await rows.first().locator('td').nth(2).innerText();
  const secondBefore = await rows.first().locator('td').nth(3).innerText();
  expect(Number(firstBefore)).toBeGreaterThanOrEqual(Number(secondBefore));

  await page.getByRole('button', { name: '250日涨幅' }).click();
  await expect(page.locator('th[aria-sort="descending"]')).toContainText('250日涨幅');
  await page.getByRole('button', { name: '250日涨幅' }).click();
  await expect(page.locator('th[aria-sort="ascending"]')).toContainText('250日涨幅');

  await page.getByRole('button', { name: '下一页' }).click();
  await expect(summary).toContainText('第 2 /');
  await page.getByRole('button', { name: '上一页' }).click();
  await expect(summary).toContainText('第 1 /');
});

test('恐贪指数：每日历史曲线加载、范围切换与缩放交互', async ({ page }) => {
  await page.goto(`${BASE}/market/fear-greed/`, { waitUntil: 'networkidle' });
  await expect(page.locator('.echart')).toHaveCount(1);
  await expect(page.locator('.echart')).toHaveAttribute('aria-label', /每日恐贪指数历史曲线（近 1 年）/);
  await expect(page.locator('.sentiment-range__hint')).toContainText(`截至 ${CUTOFF}`);
  await expect(page.locator('.sentiment-range__hint')).toContainText('个交易日');
  await page.locator('.echart').scrollIntoViewIfNeeded();
  await expect(page.locator('.echart canvas').first()).toBeVisible();

  const countFromHint = async () => {
    const text = await page.locator('.sentiment-range__hint').innerText();
    return Number(text.match(/(\d+)\s*个交易日/)?.[1] ?? 0);
  };
  const initialCount = await countFromHint();
  expect(initialCount).toBeGreaterThan(0);

  // 放大 → 自定义区间；回到最新 → 保持缩放并跳到截止日。
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(countFromHint).toBeLessThan(initialCount);
  await expect(page.locator('.echart')).toHaveAttribute('aria-label', /自定义区间/);
  await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  await expect(page.locator('.echart')).toHaveAttribute('aria-label', new RegExp(CUTOFF));
  await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeDisabled();

  await page.getByRole('button', { name: '近 3 年' }).click();
  await expect(page.locator('.echart')).toHaveAttribute('aria-label', /近 3 年/);
  await page.getByRole('button', { name: '全部' }).click();
  await expect(page.locator('.echart')).toHaveAttribute('aria-label', /全部/);
  await expect(page.locator('.sentiment-range__hint')).toContainText('全部数据');
  const allCount = await countFromHint();

  // 鼠标滚轮直接缩放时间轴，不再停留在预设区间。
  const box = await page.locator('.echart').boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width * 0.5, box!.y + 140);
  await page.mouse.wheel(0, -600);
  await expect.poll(countFromHint).toBeLessThan(allCount);
  await expect(page.locator('.echart')).toHaveAttribute('aria-label', /自定义区间/);

  // 按住图表左右拖动，时间窗口平移可查看更早历史。
  const beforeDrag = await page.locator('.echart').getAttribute('aria-label');
  const canvasBox = await page.locator('.echart canvas').first().boundingBox();
  expect(canvasBox).not.toBeNull();
  const dragY = canvasBox!.y + Math.min(140, canvasBox!.height * 0.4);
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5, dragY);
  await page.mouse.down();
  await page.mouse.move(canvasBox!.x + canvasBox!.width * 0.5 + 120, dragY, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => page.locator('.echart').getAttribute('aria-label'))
    .not.toBe(beforeDrag);

  await expect(page.getByText('每个交易日只有一个盘后读数', { exact: false })).toBeVisible();
});
