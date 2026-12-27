import { expect, test, type Page, type Route } from '@playwright/test';

interface BackupState {
  authenticated: boolean;
  monthlyDownloaded: boolean;
  statusCalls: number;
  downloadUrls: string[];
}

function makeState(): BackupState {
  return {
    authenticated: false,
    monthlyDownloaded: false,
    statusCalls: 0,
    downloadUrls: [],
  };
}

function statusPayload(state: BackupState) {
  return {
    ok: true,
    configured: true,
    serverTime: '2026-12-27T08:00:00.000Z',
    currentMonth: '2026-12',
    latest: {
      schemaVersion: 1,
      backupDate: '2026-12-27',
      startedAt: '2026-12-27T01:00:00.000Z',
      finishedAt: '2026-12-27T01:01:00.000Z',
      ok: true,
      failedStep: null,
      error: null,
      app: { version: '0.1.0', commit: 'abcdef1234567890', tag: null, d1SchemaVersion: 5 },
      latest: {
        content: { key: 'daily/content/2026-12-27.zip', size: 2048, fileCount: 16 },
        d1: { key: 'daily/d1/2026-12-27.sql', size: 4096 },
        monthly: { key: 'monthly/full-2026-12.zip', size: 8192 },
      },
    },
    monthlyDownload: {
      month: '2026-12',
      downloaded: state.monthlyDownloaded,
      downloadedAt: state.monthlyDownloaded ? '2026-12-27T08:05:00.000Z' : null,
    },
    retention: { contentDaily: 30, d1Daily: 30, monthly: 12 },
    backups: {
      contentDaily: [
        {
          key: 'daily/content/2026-12-27.zip',
          size: 2048,
          uploadedAt: '2026-12-27T01:00:30.000Z',
          date: '2026-12-27',
        },
      ],
      d1Daily: [
        {
          key: 'daily/d1/2026-12-27.sql',
          size: 4096,
          uploadedAt: '2026-12-27T01:00:31.000Z',
          date: '2026-12-27',
        },
      ],
      monthly: [
        {
          key: 'monthly/full-2026-12.zip',
          size: 8192,
          uploadedAt: '2026-12-27T01:00:32.000Z',
          month: '2026-12',
        },
      ],
    },
  };
}

async function routeBackupApi(page: Page, state: BackupState): Promise<void> {
  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/\/+$/, '');
    const fulfill = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.endsWith('/api/auth/me')) {
      return fulfill({ ok: true, authenticated: state.authenticated, configured: true });
    }
    if (path.endsWith('/api/auth/login')) {
      state.authenticated = true;
      return fulfill({ ok: true, authenticated: true, expiresAt: '2026-12-28T08:00:00.000Z' });
    }
    if (path.endsWith('/api/auth/logout')) {
      state.authenticated = false;
      return fulfill({ ok: true });
    }
    if (path.endsWith('/api/backup/status')) {
      if (!state.authenticated) {
        return fulfill({ ok: false, error: { code: 'unauthorized', message: '请先登录' } }, 401);
      }
      state.statusCalls += 1;
      return fulfill(statusPayload(state));
    }
    if (path.endsWith('/api/backup/download')) {
      if (!state.authenticated) {
        return fulfill({ ok: false, error: { code: 'unauthorized', message: '请先登录' } }, 401);
      }
      state.downloadUrls.push(request.url());
      const key = url.searchParams.get('key') ?? '';
      if (key === 'monthly/full-2026-12.zip') {
        state.monthlyDownloaded = true;
        return route.fulfill({
          status: 200,
          contentType: 'application/zip',
          headers: {
            'content-disposition': 'attachment; filename="stock-workbench-full-2026-12.zip"',
            'cache-control': 'private, no-store',
          },
          body: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        });
      }
      return fulfill({ ok: false, error: { code: 'invalid_backup_key', message: '备份文件标识不合法' } }, 400);
    }
    return fulfill({ ok: false, error: { code: 'not_found', message: `mock 未处理 ${path}` } }, 404);
  });
}

test('数据与备份：未登录只显示登录提示，不加载备份列表或状态', async ({ page }) => {
  const state = makeState();
  await routeBackupApi(page, state);
  await page.goto('/stock-workbench/backup/', { waitUntil: 'networkidle' });

  await expect(page.getByRole('heading', { level: 1, name: '数据与备份' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '登录后查看数据与备份' })).toBeVisible();
  await expect(page.getByLabel('管理员口令')).toBeVisible();
  await expect(page.getByTestId('backup-latest')).toHaveCount(0);
  await expect(page.getByTestId('backup-monthly-reminder')).toHaveCount(0);
  await expect(page.getByTestId('backup-list-monthly')).toHaveCount(0);
  expect(state.statusCalls).toBe(0);
  expect(state.downloadUrls).toEqual([]);
});

test('数据与备份：登录后显示状态 / 列表，本月未下载提示与受保护下载入口', async ({ page }) => {
  const state = makeState();
  await routeBackupApi(page, state);
  await page.goto('/stock-workbench/backup/', { waitUntil: 'networkidle' });

  await page.getByLabel('管理员口令').fill('test-password');
  await page.getByRole('button', { name: '登录' }).click();

  await expect(page.getByTestId('backup-latest')).toContainText('备份成功');
  await expect(page.getByTestId('backup-latest')).toContainText('commit abcdef123456');
  await expect(page.getByTestId('backup-monthly-reminder')).toContainText('本月（2026-12）尚未下载到本机');
  await expect(page.getByTestId('backup-list-monthly')).toContainText('monthly/full-2026-12.zip');
  await expect(page.getByTestId('backup-list-content')).toContainText('daily/content/2026-12-27.zip');
  await expect(page.getByTestId('backup-list-d1')).toContainText('daily/d1/2026-12-27.sql');

  await page.getByRole('button', { name: '下载本月全量包' }).click();
  await expect(page.getByText(/已开始下载 stock-workbench-full-2026-12\.zip/)).toBeVisible();
  await expect(page.getByTestId('backup-monthly-reminder')).toContainText('本月（2026-12）已下载到本机');
  expect(state.downloadUrls).toHaveLength(1);
  expect(state.downloadUrls[0]).toContain('/api/backup/download?key=monthly%2Ffull-2026-12.zip');
  expect(state.downloadUrls[0]).not.toContain('token');

  // 退出后详情从页面消失，只剩登录提示。
  await page.getByRole('button', { name: '退出此设备' }).click();
  await expect(page.getByRole('heading', { name: '登录后查看数据与备份' })).toBeVisible();
  await expect(page.getByTestId('backup-latest')).toHaveCount(0);
});
