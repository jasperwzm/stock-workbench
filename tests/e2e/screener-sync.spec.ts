import { expect, test, type Page, type Route } from '@playwright/test';

const PAGE = 'http://127.0.0.1:4321/stock-workbench/tools/screener/';

interface FakeView {
  id: string;
  content: Record<string, unknown>;
  revision: number;
  deleted: boolean;
  updatedAt: number;
}

function makeCloudView(): FakeView {
  return {
    id: 'v_cloud',
    content: {
      id: 'v_cloud',
      title: '云端视图',
      indices: {
        sh: {
          enabled: true,
          selection: { ema: [5, 50], ma: [] },
          logic: 'and',
          conditions: [
            { id: 'c1', left: 'close', op: 'gt', right: 'ema5' },
            { id: 'c2', left: 'ema5', op: 'gt', right: 'ema50' },
          ],
        },
        sz: {
          enabled: false,
          selection: { ema: [], ma: [] },
          logic: 'and',
          conditions: [],
        },
      },
      mode: 'separate',
      mixed: { logic: 'and', conditions: [] },
    },
    revision: 1,
    deleted: false,
    updatedAt: 1_800_000_000_000,
  };
}

async function installFakeApi(page: Page): Promise<{ syncCalls: Array<Record<string, unknown>> }> {
  let authenticated = false;
  const row = makeCloudView();
  const syncCalls: Array<Record<string, unknown>> = [];

  const snapshot = () => ({
    ok: true,
    initialized: true,
    generation: 1,
    order: { ids: [row.id], revision: 1 },
    views: [row],
  });

  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/\/+$/, '');
    const fulfill = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.endsWith('/api/auth/me')) {
      return fulfill({ ok: true, authenticated, configured: true });
    }
    if (path.endsWith('/api/auth/login')) {
      authenticated = true;
      return fulfill({ ok: true, authenticated: true, expiresAt: new Date().toISOString() });
    }
    if (path.endsWith('/api/auth/logout')) {
      authenticated = false;
      return fulfill({ ok: true });
    }
    if (path.endsWith('/api/views') && request.method() === 'GET') {
      return fulfill(snapshot());
    }
    if (path.endsWith('/api/views/sync') && request.method() === 'POST') {
      const body = JSON.parse(request.postData() ?? '{}') as {
        generation: number;
        views?: Array<{ id: string; baseRevision: number | null; content: Record<string, unknown> | null }>;
        order?: { ids: string[]; baseRevision: number };
      };
      syncCalls.push(body as unknown as Record<string, unknown>);
      if (!authenticated) return fulfill({ ok: false, error: { code: 'unauthorized', message: '请先登录' } }, 401);
      const applied: string[] = [];
      for (const change of body.views ?? []) {
        if (change.id === row.id && change.content) {
          row.content = change.content;
          row.revision += 1;
          row.updatedAt += 1;
          applied.push(change.id);
        }
      }
      return fulfill({ ...snapshot(), status: 'ok', conflicts: [], applied });
    }
    return fulfill({ ok: false, error: { code: 'not_found', message: 'not found' } }, 404);
  });
  return { syncCalls };
}

test('筛选台云端同步冒烟：登录后默认本机跟随云端，本地修改提交并保持状态', async ({ page }) => {
  const api = await installFakeApi(page);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.screener');
  await expect(page.locator('.screener-sync')).toContainText('仅本机');

  await page.getByRole('button', { name: '登录同步' }).click();
  await page.getByLabel('管理员口令').fill('test-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();

  // 本机只有未改过的默认预置 → 直接跟随云端，不把默认预置反向上传。
  await expect(page.locator('.screener-sync')).toContainText('已同步');
  await expect(page.locator('.view-tab')).toHaveText(['云端视图']);
  expect(api.syncCalls).toHaveLength(0);

  // 修改标题：自动保存到本机，并带上云端 revision 提交。
  await page.getByRole('button', { name: '管理视图' }).click();
  const input = page.locator('#view-manager .text-input');
  await input.fill('改动后的云端视图');
  await input.press('Enter');
  await expect.poll(() => api.syncCalls.length).toBeGreaterThan(0);
  const call = api.syncCalls[0] as {
    generation: number;
    views: Array<{ id: string; baseRevision: number | null; content: { title: string } }>;
  };
  expect(call.generation).toBe(1);
  expect(call.views[0]).toMatchObject({ id: 'v_cloud', baseRevision: 1 });
  expect(call.views[0].content.title).toBe('改动后的云端视图');
  await expect(page.locator('.screener-sync')).toContainText('已同步');
  await expect(page.locator('.view-tab')).toHaveText(['改动后的云端视图']);

  // 刷新后本机读到改动，同步元数据也保留。
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.screener');
  await expect(page.locator('.view-tab')).toHaveText(['改动后的云端视图']);
});
