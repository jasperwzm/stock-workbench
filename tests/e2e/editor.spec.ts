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
  shelf: { sha: string; groups: Array<Record<string, any>> } | null;
  shelfPutCalls: Array<Record<string, any>>;
}

function makeState(): ApiState {
  return {
    files: new Map(),
    catalog: [],
    today: '2026-12-27',
    putCalls: [],
    conflictOnce: false,
    successSha: 'c'.repeat(40),
    shelf: null,
    shelfPutCalls: [],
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
    if (path.endsWith('/api/bookshelf') && request.method() === 'GET') {
      if (!state.shelf) {
        return fulfill({ ok: false, error: { code: 'not_found', message: '找不到书单' } }, 404);
      }
      return fulfill({
        ok: true,
        path: 'content/bookshelf.md',
        sha: state.shelf.sha,
        groups: state.shelf.groups,
      });
    }
    if (path.endsWith('/api/bookshelf') && request.method() === 'PUT') {
      const body = JSON.parse(request.postData() ?? '{}') as Record<string, any>;
      state.shelfPutCalls.push(body);
      return fulfill({
        ok: true,
        path: 'content/bookshelf.md',
        sha: state.successSha,
        committed: true,
      });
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
      let target = isUpdate ? body.path : 'content/review/2026-12-27.md';
      if (!isUpdate) {
        if (body.kind === 'essays') {
          const slug = String(body.fields?.title ?? '').trim();
          target = `content/essays/${body.create.date}${slug ? `-${slug}` : ''}.md`;
        } else if (body.kind === 'notes') {
          const prefix = body.create.orderPrefix ? `${String(body.create.orderPrefix).padStart(2, '0')}-` : '';
          target = `content/notes/${body.create.book}/${prefix}${body.create.name}.md`;
        } else if (body.kind === 'tech') {
          target = `content/tech/${body.create.topic}.md`;
        }
      }
      return fulfill({
        ok: true,
        kind: body.kind,
        path: target,
        sha: state.successSha,
        action: isUpdate ? 'update' : 'create',
        committed: true,
        commitMessage: 'web: 测试保存',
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
  const csp = await page.locator('meta[http-equiv="content-security-policy"]').getAttribute('content');
  expect(csp).toContain("script-src 'self'");
  const scriptDirective = csp?.split(';').find((part) => part.trim().startsWith('script-src')) ?? '';
  expect(scriptDirective).not.toContain("'unsafe-inline'");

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

test('随笔 / 读书笔记 / 技术分析的新建表单发出各自的载荷', async ({ page }) => {
  const state = makeState();
  state.catalog = ['content/notes/示例书/01-旧篇.md'];
  await routeApi(page, state);

  // 随笔：标题进入文件名（由服务端实现）与 frontmatter。
  await page.goto('/stock-workbench/write/?kind=essays&new=1&date=2026-12-27');
  await expect(page.getByLabel('Markdown 正文')).toBeVisible();
  await page.getByLabel('标题（可选）').fill('慢慢来');
  await page.getByLabel('Markdown 正文').fill('随笔正文');
  await page.getByRole('button', { name: '保存到仓库' }).click();
  await expect(page.locator('[data-editor-status]')).toContainText('已保存到仓库');
  expect(state.putCalls[0]).toMatchObject({
    kind: 'essays',
    create: { date: '2026-12-27' },
    fields: { title: '慢慢来' },
    body: '随笔正文',
  });
  await expect(page).toHaveURL(/kind=essays&path=content%2Fessays%2F2026-12-27-/);

  // 读书笔记：书名可从已有书目录预填（URL 的 book 参数），datalist 不含未选中的书。
  await page.goto(
    '/stock-workbench/write/?kind=notes&new=1&book=' + encodeURIComponent('示例书'),
  );
  const bookInput = page.getByLabel('书名');
  await expect(bookInput).toHaveValue('示例书');
  await expect(page.locator('#write-note-books option')).toHaveAttribute('value', '示例书');
  await page.getByLabel('篇名').fill('新篇');
  await page.getByLabel('作者（可选）').fill('我');
  await page.getByLabel('顺序前缀（可选，1–3 位数字）').fill('3');
  await page.getByLabel('显示标题（可选）').fill('新篇显示标题');
  await page.getByLabel('Markdown 正文').fill('笔记正文');
  await page.getByRole('button', { name: '保存到仓库' }).click();
  await expect(page.locator('[data-editor-status]')).toContainText('已保存到仓库');
  expect(state.putCalls[1]).toMatchObject({
    kind: 'notes',
    create: { book: '示例书', name: '新篇', orderPrefix: '3' },
    fields: { title: '新篇显示标题', author: '我' },
    body: '笔记正文',
  });
  await expect(page).toHaveURL(/kind=notes&path=content%2Fnotes%2F/);

  // 技术分析：主题名是文件名，order 以数字提交。
  await page.goto('/stock-workbench/write/?kind=tech&new=1');
  await page.getByLabel('主题名').fill('成交量');
  await page.getByLabel('排序 order').fill('2');
  await page.getByLabel('Markdown 正文').fill('技术分析正文');
  await page.getByRole('button', { name: '保存到仓库' }).click();
  await expect(page.locator('[data-editor-status]')).toContainText('已保存到仓库');
  expect(state.putCalls[2]).toMatchObject({
    kind: 'tech',
    create: { topic: '成交量' },
    fields: { order: 2 },
    body: '技术分析正文',
  });
  await expect(page).toHaveURL(/kind=tech&path=content%2Ftech%2F/);
});


test('书单编辑：三组条目增删改并保存，只提交结构化 groups + SHA', async ({ page }) => {
  const state = makeState();
  state.catalog = ['content/notes/示例书/01-旧篇.md'];
  state.shelf = {
    sha: 'd'.repeat(40),
    groups: [
      {
        status: '在读',
        items: [
          { title: '旧书', author: '作者甲', noteTarget: '', noteLabel: '' },
        ],
      },
      { status: '想读', items: [] },
      { status: '已读', items: [] },
    ],
  };
  await routeApi(page, state);

  await page.goto('/stock-workbench/write/bookshelf/');
  const firstTitle = page.getByLabel('在读第 1 本书名');
  await expect(firstTitle).toHaveValue('旧书');

  // 新增一本到想读，并填书名、作者、笔记链接。
  await page.getByRole('button', { name: '添加一本到「想读」' }).click();
  await page.getByLabel('想读第 1 本书名').fill('新想读的书');
  await page.getByLabel('想读第 1 本作者').fill('作者乙');
  await page.getByLabel('想读第 1 本笔记链接').fill('./notes/示例书/01-旧篇.md');
  // 修改已有条目，并通过状态下拉把它移到已读。
  await page.getByLabel('在读第 1 本书名').fill('读过的书');
  await page.getByLabel('在读第 1 本状态').selectOption('已读');
  await expect(page.getByLabel('已读第 1 本书名')).toHaveValue('读过的书');

  await page.getByRole('button', { name: '保存书单' }).click();
  await expect(page.locator('[data-shelf-status]')).toContainText('已保存到仓库');

  expect(state.shelfPutCalls).toHaveLength(1);
  const sent = state.shelfPutCalls[0];
  expect(sent.sha).toBe('d'.repeat(40));
  expect(sent.operationId).toMatch(/[A-Za-z0-9_-]{8,}/);
  const byStatus = new Map<string, Array<Record<string, unknown>>>(
    sent.groups.map((g: any) => [String(g.status), g.items as Array<Record<string, unknown>>]),
  );
  expect(byStatus.get('在读')).toEqual([]);
  expect(byStatus.get('已读')?.[0]).toMatchObject({ title: '读过的书', author: '作者甲' });
  expect(byStatus.get('想读')?.[0]).toMatchObject({
    title: '新想读的书',
    author: '作者乙',
    noteTarget: './notes/示例书/01-旧篇.md',
  });
});
