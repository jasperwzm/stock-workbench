import { expect, test, type Page, type Route } from '@playwright/test';

interface FakeFile {
  path: string;
  sha: string;
  title: string;
  body: string;
}

interface ApiState {
  files: Map<string, FakeFile>;
  catalog: string[];
  today: string;
  putCalls: Array<Record<string, any>>;
  conflictOnce: boolean;
  successSha: string;
}

function makeState(): ApiState {
  return {
    files: new Map(),
    catalog: [],
    today: '2026-12-27',
    putCalls: [],
    conflictOnce: false,
    successSha: 'c'.repeat(40),
  };
}

async function routeApi(page: Page, state: ApiState): Promise<void> {
  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/\/+$/, '');
    const fulfill = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.endsWith('/api/auth/me')) {
      return fulfill({ ok: true, authenticated: true, configured: true });
    }
    if (path.endsWith('/api/auth/logout')) {
      return fulfill({ ok: true });
    }
    if (path.endsWith('/api/content/catalog')) {
      return fulfill({ ok: true, paths: state.catalog, today: state.today });
    }
    if (path.endsWith('/api/content') && request.method() === 'GET') {
      const target = url.searchParams.get('path') ?? '';
      const file = state.files.get(target);
      if (!file) return fulfill({ ok: false, error: { code: 'not_found', message: '找不到这篇内容' } }, 404);
      return fulfill({
        ok: true,
        kind: 'review',
        path: file.path,
        sha: file.sha,
        text: `---\ntitle: ${file.title}\n---\n\n${file.body}`,
        body: file.body,
        fields: { title: file.title },
      });
    }
    if (path.endsWith('/api/content') && request.method() === 'PUT') {
      const body = JSON.parse(request.postData() ?? '{}') as Record<string, any>;
      state.putCalls.push(body);
      if (state.conflictOnce && state.putCalls.length === 1) {
        return fulfill(
          {
            ok: false,
            error: { code: 'conflict', message: '远端内容已被更新' },
            conflict: {
              kind: 'review',
              path: 'content/review/2026-12-26.md',
              action: 'update',
              reason: 'updated',
              sha: 'b'.repeat(40),
              text: '---\ntitle: 远端新标题\n---\n\n新的远端正文\n',
              remoteUpdatedAt: '2026-12-27T00:00:00.000Z',
            },
          },
          409,
        );
      }
      const isUpdate = typeof body.path === 'string';
      const target = isUpdate ? body.path : 'content/review/2026-12-27.md';
      return fulfill({
        ok: true,
        kind: 'review',
        path: target,
        sha: state.successSha,
        action: isUpdate ? 'update' : 'create',
        committed: true,
        commitMessage: 'web: 复盘 2026-12-26',
      });
    }
    return fulfill({ ok: false, error: { code: 'not_found', message: `mock 未处理 ${path}` } }, 404);
  });
}

test('复盘写作：草稿落本机、预览脚本隔离、保存后清草稿并切换为编辑地址', async ({ page }) => {
  const state = makeState();
  await routeApi(page, state);
  await page.goto('/stock-workbench/write/?kind=review&new=1&date=2026-12-27');

  const body = page.getByLabel('Markdown 正文');
  await expect(body).toBeVisible();
  await page.getByLabel('副标题（可选）').fill('今天的复盘');
  const draftBody = '<script>window.__previewRan = 1</script>\n\n# 标题\n\n**加粗** 正文';
  await body.fill(draftBody);

  // 输入即写本机草稿（不需要等 30 秒自动保存）。
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith('stock-workbench:draft:v1:review:n:'))
          .map((key) => JSON.parse(localStorage.getItem(key) ?? '{}').form?.body),
      ),
    )
    .toContain(draftBody);

  // 桌面宽度下左右并排：预览 iframe 有 sandbox=""，脚本不能执行（也无法碰到父页面）。
  const preview = page.locator('iframe[title="Markdown 预览"]');
  await expect(preview).toHaveAttribute('sandbox', '');
  const frame = page.frameLocator('iframe[title="Markdown 预览"]');
  await expect(frame.locator('h1')).toHaveText('标题');
  await expect(frame.locator('strong')).toHaveText('加粗');
  expect(await page.evaluate(() => (window as unknown as { __previewRan?: number }).__previewRan)).toBeUndefined();

  await page.getByRole('button', { name: '保存到仓库' }).click();
  await expect(page.locator('[data-editor-status]')).toContainText('已保存到仓库');
  await expect(page).toHaveURL(/kind=review&path=content%2Freview%2F2026-12-27\.md/);

  expect(state.putCalls).toHaveLength(1);
  const sent = state.putCalls[0];
  expect(sent).toMatchObject({
    kind: 'review',
    create: { date: '2026-12-27' },
    fields: { title: '今天的复盘' },
    body: draftBody,
  });
  expect(sent.operationId).toMatch(/[A-Za-z0-9_-]{8,}/);

  // 保存成功后清理的是「已确认保存的这个版本」的草稿。
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage).filter((key) => key.startsWith('stock-workbench:draft:v1:review:n:')),
      ),
    )
    .toEqual([]);
});

test('编辑冲突：远端更新后暂停自动保存，二次确认覆盖时发送远端 SHA', async ({ page }) => {
  const state = makeState();
  state.conflictOnce = true;
  state.files.set('content/review/2026-12-26.md', {
    path: 'content/review/2026-12-26.md',
    sha: 'a'.repeat(40),
    title: '远端旧标题',
    body: '\n远端旧正文\n',
  });
  await routeApi(page, state);

  await page.goto(
    '/stock-workbench/write/?kind=review&path=' +
      encodeURIComponent('content/review/2026-12-26.md'),
  );
  const body = page.getByLabel('Markdown 正文');
  await expect(body).toHaveValue('\n远端旧正文\n');
  await body.fill('\n我的新正文\n');
  await page.getByRole('button', { name: '保存到仓库' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('保存时发现远端已更新');
  await expect(dialog).toContainText('content/review/2026-12-26.md');
  await expect(page.locator('[data-editor-status]')).toContainText('有未处理的冲突');

  // 第一次点不是直接覆盖；需要二次确认。
  await dialog.getByRole('button', { name: '用我的版本覆盖远端' }).click();
  await dialog.getByRole('button', { name: '确认覆盖远端' }).click();

  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-editor-status]')).toContainText('已保存到仓库');
  expect(state.putCalls).toHaveLength(2);
  expect(state.putCalls[0].sha).toBe('a'.repeat(40));
  expect(state.putCalls[1].sha).toBe('b'.repeat(40));
  expect(state.putCalls[1].body).toBe('\n我的新正文\n');
});
