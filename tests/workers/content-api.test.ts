import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../workers/src/index';
import type { Env } from '../../workers/src/env';
import { SqliteD1 } from './d1';
import { FakeGitHub } from './fake-github';

const ORIGIN = 'https://jasperwzm.github.io';
const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-session-secret-0123456789';

interface Context {
  env: Env;
  db: SqliteD1;
  github: FakeGitHub;
  cookie: string;
}

async function api(
  ctx: Pick<Context, 'env' | 'cookie'>,
  method: string,
  path: string,
  payload?: unknown,
): Promise<Response> {
  const headers = new Headers({ origin: ORIGIN });
  if (ctx.cookie) headers.set('cookie', ctx.cookie);
  if (payload !== undefined) headers.set('content-type', 'application/json');
  return worker.fetch(
    new Request(`https://api.example${path}`, {
      method,
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }),
    ctx.env,
  );
}

async function createContext(): Promise<Context> {
  const db = new SqliteD1();
  db.applyMigrations();
  const github = new FakeGitHub();
  vi.stubGlobal('fetch', github.handler);
  const env: Env = {
    DB: db,
    ADMIN_PASSWORD: PASSWORD,
    SESSION_SECRET: SECRET,
    ALLOWED_ORIGINS: ORIGIN,
    GITHUB_TOKEN: 'test-token',
    GITHUB_OWNER: 'jasperwzm',
    GITHUB_REPO: 'stock-workbench',
    GITHUB_BRANCH: 'main',
  };
  const login = await worker.fetch(
    new Request('https://api.example/api/auth/login', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    }),
    env,
  );
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  return { env, db, github, cookie };
}

function reviewText(title: string, body = '\n旧正文\n') {
  return `---\ntags: [x, y]\ntitle: ${title}\n---\n${body}`;
}

let ctx: Context;
const cleanup: Array<() => void> = [];

beforeEach(async () => {
  ctx = await createContext();
});

afterEach(() => {
  vi.unstubAllGlobals();
  ctx.db.close();
  for (const fn of cleanup.splice(0)) fn();
});

describe('内容 API · 鉴权与读取', () => {
  it('未登录不能读取或写内容；白名单来源仍然生效', async () => {
    ctx.github.seed('content/review/2026-12-26.md', reviewText('旧标题'));
    const anonymous = { env: ctx.env, cookie: '' };
    const getRes = await api(anonymous, 'GET', '/api/content?path=content/review/2026-12-26.md');
    expect(getRes.status).toBe(401);
    const putRes = await api(anonymous, 'PUT', '/api/content', {
      kind: 'review',
      operationId: 'op-unauth-1',
      path: 'content/review/2026-12-26.md',
      sha: ctx.github.files.get('content/review/2026-12-26.md')!.sha,
      body: '正文',
    });
    expect(putRes.status).toBe(401);
    expect(ctx.github.files.get('content/review/2026-12-26.md')!.text).toContain('旧标题');
  });

  it('登录后读取仓库最新正文、字段与版本号；路径与栏目不合法会被拒绝', async () => {
    ctx.github.seed('content/review/2026-12-26.md', reviewText('旧标题'));
    const res = await api(ctx, 'GET', '/api/content?path=content/review/2026-12-26.md');
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      kind: string;
      path: string;
      sha: string;
      text: string;
      body: string;
      fields: { title: string };
    };
    expect(json).toMatchObject({ kind: 'review', path: 'content/review/2026-12-26.md' });
    expect(json.sha).toBe(ctx.github.files.get('content/review/2026-12-26.md')!.sha);
    expect(json.text).toBe(reviewText('旧标题'));
    expect(json.body).toBe('\n旧正文\n');
    expect(json.fields.title).toBe('旧标题');

    expect((await api(ctx, 'GET', '/api/content?path=content/../package.json')).status).toBe(400);
    expect((await api(ctx, 'GET', '/api/content?path=content/review/2026-12-26.md&kind=tech')).status).toBe(200);
    expect((await api(ctx, 'GET', '/api/content?path=content/missing/x.md')).status).toBe(400);
    expect((await api(ctx, 'GET', '/api/content?path=content/tech/新主题.md')).status).toBe(404);
    expect((await api(ctx, 'GET', '/api/content/catalog')).status).toBe(200);
  });

  it('catalog 从仓库树返回当前 content Markdown 路径', async () => {
    ctx.github.seed('content/review/2026-12-26.md', reviewText('旧标题'));
    ctx.github.seed('content/tech/均线.md', '正文');
    const res = await api(ctx, 'GET', '/api/content/catalog');
    expect(res.status).toBe(200);
    const json = (await res.json()) as { paths: string[]; today: string };
    expect(json.paths.sort()).toEqual([
      'content/review/2026-12-26.md',
      'content/tech/均线.md',
    ]);
    expect(json.paths.every((p) => p.startsWith('content/'))).toBe(true);
    expect(json.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('内容 API · 更新、幂等与冲突', () => {
  it('只改声明字段，保留未知 frontmatter、顺序和正文格式之外的一切；同一操作重试不二次提交', async () => {
    const path = 'content/review/2026-12-26.md';
    ctx.github.seed(path, reviewText('旧标题'));
    const before = ctx.github.files.get(path)!;
    const payload = {
      kind: 'review',
      operationId: 'op-update-0001',
      path,
      sha: before.sha,
      fields: { title: '新标题' },
      body: '\n新正文\n',
    };
    const res = await api(ctx, 'PUT', '/api/content', payload);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; sha: string; committed: boolean; commitMessage: string };
    expect(json).toMatchObject({
      ok: true,
      committed: true,
      commitMessage: 'web: 复盘 2026-12-26',
    });
    const after = ctx.github.files.get(path)!;
    expect(after.text).toBe('---\ntags: [x, y]\ntitle: 新标题\n---\n\n新正文\n');
    expect(after.sha).toBe(json.sha);
    expect(ctx.github.commits).toHaveLength(1);

    const replay = await api(ctx, 'PUT', '/api/content', payload);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(json);
    expect(ctx.github.commits).toHaveLength(1);
    expect(ctx.github.requests.filter((r) => r.method === 'PUT')).toHaveLength(1);

    const reused = await api(ctx, 'PUT', '/api/content', { ...payload, body: '\n不同正文\n' });
    expect(reused.status).toBe(409);
    expect((await reused.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'operation_reused' },
    });
  });

  it('值没变不重写原写法；没有改动时 committed:false 且不产生提交', async () => {
    const path = 'content/review/2026-12-26.md';
    const raw = '---\ntitle: "带引号标题"\n---\n\n正文\n';
    ctx.github.seed(path, raw);
    const file = ctx.github.files.get(path)!;
    const res = await api(ctx, 'PUT', '/api/content', {
      kind: 'review',
      operationId: 'op-noop-0001',
      path,
      sha: file.sha,
      fields: { title: '带引号标题' },
      body: '\n正文\n',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, committed: false, sha: file.sha });
    expect(ctx.github.files.get(path)!.text).toBe(raw);
    expect(ctx.github.commits).toHaveLength(0);
  });

  it('远端 SHA 不一致返回 409 并带回远端正文；不会覆盖另一设备刚写的内容', async () => {
    const path = 'content/review/2026-12-26.md';
    ctx.github.seed(path, reviewText('旧标题'));
    const shown = ctx.github.files.get(path)!;
    // 模拟另一台设备改过：换了内容与 sha。
    ctx.github.seed(path, reviewText('另一台设备改的标题'));
    const remote = ctx.github.files.get(path)!;
    const res = await api(ctx, 'PUT', '/api/content', {
      kind: 'review',
      operationId: 'op-conflict-1',
      path,
      sha: shown.sha,
      fields: { title: '我的标题' },
      body: '\n我的正文\n',
    });
    expect(res.status).toBe(409);
    const json = (await res.json()) as {
      error: { code: string };
      conflict: { sha: string; text: string; reason: string; remoteUpdatedAt: string | null };
    };
    expect(json.error.code).toBe('conflict');
    expect(json.conflict).toMatchObject({ sha: remote.sha, text: remote.text, reason: 'updated' });
    expect(json.conflict.remoteUpdatedAt).toBeTruthy();
    expect(ctx.github.files.get(path)!.text).toBe(remote.text);

    // 用户选「用我的覆盖」：用远端 SHA 重新提交，成功且保留未知字段。
    const overwrite = await api(ctx, 'PUT', '/api/content', {
      kind: 'review',
      operationId: 'op-overwrite-1',
      path,
      sha: remote.sha,
      fields: { title: '我的标题' },
      body: '\n我的正文\n',
    });
    expect(overwrite.status).toBe(200);
    expect(ctx.github.files.get(path)!.text).toContain('title: 我的标题');
    expect(ctx.github.files.get(path)!.text).toContain('tags: [x, y]');
  });

  it('GitHub 暂时失败后保留 pending 操作，重试同一 operationId 成功且只产生一次提交', async () => {
    const path = 'content/review/2026-12-26.md';
    ctx.github.seed(path, reviewText('旧标题'));
    const payload = {
      kind: 'review',
      operationId: 'op-retry-0001',
      path,
      sha: ctx.github.files.get(path)!.sha,
      fields: { title: '重试后标题' },
      body: '\n重试后正文\n',
    };
    ctx.github.failNextPut = 'server';
    const failed = await api(ctx, 'PUT', '/api/content', payload);
    expect(failed.status).toBe(502);
    expect(ctx.github.commits).toHaveLength(0);

    const retried = await api(ctx, 'PUT', '/api/content', payload);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ ok: true, committed: true });
    expect(ctx.github.commits).toHaveLength(1);
    expect(ctx.github.files.get(path)!.text).toContain('重试后标题');
  });

  it('提交已成功但响应丢失（操作仍为 pending）时，重试能识别远端正文已到位而不重复提交', async () => {
    const path = 'content/review/2026-12-26.md';
    ctx.github.seed(path, reviewText('旧标题'));
    const payload = {
      kind: 'review',
      operationId: 'op-lost-response',
      path,
      sha: ctx.github.files.get(path)!.sha,
      fields: { title: '已提交但响应丢了' },
      body: '\n正文\n',
    };
    expect((await api(ctx, 'PUT', '/api/content', payload)).status).toBe(200);
    expect(ctx.github.commits).toHaveLength(1);
    ctx.db.db.prepare("UPDATE content_ops SET status='pending', response_json=NULL WHERE op_id=?").run(
      payload.operationId,
    );
    const replay = await api(ctx, 'PUT', '/api/content', payload);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ ok: true, committed: true });
    expect(ctx.github.commits).toHaveLength(1);
    expect((await api(ctx, 'PUT', '/api/content', payload)).status).toBe(200);
    expect(ctx.github.commits).toHaveLength(1);
  });

  it('非法字段 / 不匹配路径 / 坏 sha 在提交前被拦住', async () => {
    const path = 'content/review/2026-12-26.md';
    ctx.github.seed(path, reviewText('旧标题'));
    const sha = ctx.github.files.get(path)!.sha;
    const baseline = { kind: 'review', operationId: 'op-validate-1', path, sha, body: '\n正文\n' };
    const tags = await api(ctx, 'PUT', '/api/content', { ...baseline, fields: { tags: ['x'] } });
    expect(tags.status).toBe(400);
    expect((await tags.json()) as { error: { code: string } }).toMatchObject({ error: { code: 'invalid_fields' } });
    const mismatch = await api(ctx, 'PUT', '/api/content', {
      ...baseline,
      kind: 'tech',
      fields: { order: 1 },
    });
    expect(mismatch.status).toBe(400);
    const badSha = await api(ctx, 'PUT', '/api/content', { ...baseline, sha: 'nope' });
    expect(badSha.status).toBe(400);
    expect(ctx.github.commits).toHaveLength(0);
  });
});

describe('内容 API · 新建规则', () => {
  it('新建复盘按日期落路径；当天已存在时返回 exists 与已有正文；同一操作重试不重复提交', async () => {
    const payload = {
      kind: 'review',
      operationId: 'op-create-review-1',
      create: { date: '2026-12-27' },
      fields: { title: '今天的复盘' },
      body: '# 盘后\n',
    };
    const res = await api(ctx, 'PUT', '/api/content', payload);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { path: string; action: string; sha: string };
    expect(json).toMatchObject({ path: 'content/review/2026-12-27.md', action: 'create' });
    const file = ctx.github.files.get('content/review/2026-12-27.md')!;
    expect(file.text).toBe('---\ntitle: 今天的复盘\n---\n\n# 盘后\n');
    expect(ctx.github.commits).toHaveLength(1);
    expect(ctx.github.commits[0].message).toBe('web: 复盘 2026-12-27');

    expect(await (await api(ctx, 'PUT', '/api/content', payload)).json()).toEqual(json);
    expect(ctx.github.commits).toHaveLength(1);

    const exists = await api(ctx, 'PUT', '/api/content', {
      ...payload,
      operationId: 'op-create-review-2',
    });
    expect(exists.status).toBe(409);
    const conflict = (await exists.json()) as {
      error: { code: string };
      conflict: { path: string; sha: string; text: string; reason: string };
    };
    expect(conflict.error.code).toBe('exists');
    expect(conflict.conflict).toMatchObject({
      path: 'content/review/2026-12-27.md',
      sha: file.sha,
      text: file.text,
      reason: 'exists',
    });
  });

  it('新建无题随笔同一天自动加序号；有标题随笔按标题命名', async () => {
    ctx.github.seed('content/essays/2026-12-27.md', '已有');
    const untitled = await api(ctx, 'PUT', '/api/content', {
      kind: 'essays',
      operationId: 'op-essay-1',
      create: { date: '2026-12-27' },
      body: '第二篇无题',
    });
    expect(untitled.status).toBe(200);
    expect(await untitled.json()).toMatchObject({
      path: 'content/essays/2026-12-27-2.md',
      action: 'create',
    });

    const titled = await api(ctx, 'PUT', '/api/content', {
      kind: 'essays',
      operationId: 'op-essay-2',
      create: { date: '2026-12-27' },
      fields: { title: '慢慢来' },
      body: '有标题的随笔',
    });
    expect(titled.status).toBe(200);
    expect(await titled.json()).toMatchObject({ path: 'content/essays/2026-12-27-慢慢来.md' });
    expect(ctx.github.files.get('content/essays/2026-12-27-慢慢来.md')!.text).toBe(
      '---\ntitle: 慢慢来\n---\n\n有标题的随笔',
    );

    const collision = await api(ctx, 'PUT', '/api/content', {
      kind: 'essays',
      operationId: 'op-essay-3',
      create: { date: '2026-12-27' },
      fields: { title: '慢慢来' },
      body: '再写一篇同名',
    });
    expect(collision.status).toBe(200);
    expect(await collision.json()).toMatchObject({
      path: 'content/essays/2026-12-27-慢慢来-2.md',
    });
  });

  it('读书笔记支持已有书 / 新书、顺序前缀、作者；重名返回 409 且不覆盖', async () => {
    ctx.github.seed('content/notes/示例书/01-写在前面.md', '---\nauthor: 旧作者\n---\n\n正文');
    const res = await api(ctx, 'PUT', '/api/content', {
      kind: 'notes',
      operationId: 'op-note-1',
      create: { book: '示例书', name: '新篇', orderPrefix: 2 },
      fields: { title: '显示标题', author: '我' },
      body: '新笔记正文',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ path: 'content/notes/示例书/02-新篇.md' });
    expect(ctx.github.files.get('content/notes/示例书/02-新篇.md')!.text).toBe(
      '---\ntitle: 显示标题\nauthor: 我\n---\n\n新笔记正文',
    );

    const newBook = await api(ctx, 'PUT', '/api/content', {
      kind: 'notes',
      operationId: 'op-note-2',
      create: { book: '新书', name: '第一篇' },
      body: '新书笔记',
    });
    expect(newBook.status).toBe(200);
    expect(await newBook.json()).toMatchObject({ path: 'content/notes/新书/第一篇.md' });

    const dup = await api(ctx, 'PUT', '/api/content', {
      kind: 'notes',
      operationId: 'op-note-3',
      create: { book: '示例书', name: '新篇', orderPrefix: 2 },
      body: '试图覆盖',
    });
    expect(dup.status).toBe(409);
    expect((await dup.json()) as { error: { code: string } }).toMatchObject({ error: { code: 'name_taken' } });
    expect(ctx.github.files.get('content/notes/示例书/02-新篇.md')!.text).toContain('新笔记正文');
  });

  it('已有书按忽略大小写 / Unicode 规范化匹配，不创建另一个大小写不同的目录', async () => {
    ctx.github.seed('content/notes/Example/01-a.md', '正文');
    const res = await api(ctx, 'PUT', '/api/content', {
      kind: 'notes',
      operationId: 'op-note-case-1',
      create: { book: 'example', name: 'b' },
      body: '第二篇',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ path: 'content/notes/Example/b.md' });
    expect(ctx.github.files.has('content/notes/example/b.md')).toBe(false);
  });

  it('技术分析主题名就是文件名；重名返回可读错误；order 可为整数', async () => {
    ctx.github.seed('content/tech/均线.md', '---\norder: 1\n---\n\n正文');
    const created = await api(ctx, 'PUT', '/api/content', {
      kind: 'tech',
      operationId: 'op-tech-1',
      create: { topic: '成交量' },
      fields: { order: 3 },
      body: '成交量正文',
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ path: 'content/tech/成交量.md' });
    expect(ctx.github.files.get('content/tech/成交量.md')!.text).toBe(
      '---\norder: 3\n---\n\n成交量正文',
    );
    const dup = await api(ctx, 'PUT', '/api/content', {
      kind: 'tech',
      operationId: 'op-tech-2',
      create: { topic: '均线' },
      body: '试图覆盖',
    });
    expect(dup.status).toBe(409);
    expect((await dup.json()) as { error: { code: string } }).toMatchObject({ error: { code: 'name_taken' } });
  });
});

describe('内容 API · 删除与书单', () => {
  it('删除带版本校验与幂等；远端已改时先冲突；书单不能整篇删除', async () => {
    const path = 'content/review/2026-12-26.md';
    ctx.github.seed(path, reviewText('旧标题'));
    ctx.github.seed('content/bookshelf.md', '# 书单\n');
    const sha = ctx.github.files.get(path)!.sha;
    const payload = { kind: 'review', path, sha, operationId: 'op-delete-0001' };
    const res = await api(ctx, 'POST', '/api/content/delete', payload);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, deleted: true });
    expect(ctx.github.files.has(path)).toBe(false);
    expect(ctx.github.commits).toHaveLength(1);
    expect(ctx.github.commits[0].message).toBe('web: 删除 复盘 2026-12-26');
    expect(await (await api(ctx, 'POST', '/api/content/delete', payload)).json()).toMatchObject({
      ok: true,
      deleted: true,
    });
    expect(ctx.github.commits).toHaveLength(1);

    const second = 'content/review/2026-12-27.md';
    ctx.github.seed(second, reviewText('第二篇'));
    const oldSha = ctx.github.files.get(second)!.sha;
    ctx.github.seed(second, reviewText('另一台设备改过'));
    const stale = await api(ctx, 'POST', '/api/content/delete', {
      kind: 'review',
      path: second,
      sha: oldSha,
      operationId: 'op-delete-0002',
    });
    expect(stale.status).toBe(409);
    expect((await stale.json()) as { error: { code: string } }).toMatchObject({ error: { code: 'conflict' } });
    expect(ctx.github.files.has(second)).toBe(true);

    const bookshelf = await api(ctx, 'POST', '/api/content/delete', {
      kind: 'review',
      path: 'content/bookshelf.md',
      sha: ctx.github.files.get('content/bookshelf.md')!.sha,
      operationId: 'op-delete-bookshelf',
    });
    expect(bookshelf.status).toBe(400);
    expect(ctx.github.files.has('content/bookshelf.md')).toBe(true);
  });

  it('书单读取三组条目；保存只重建三组列表，保留开头说明与其它章节', async () => {
    const raw = [
      '# 书单',
      '',
      '> 开头说明保留',
      '',
      '## 在读',
      '',
      '- 旧书 · 作者 · [笔记](./notes/示例书/01-写在前面.md)',
      '',
      '## 想读',
      '',
      '暂无',
      '',
      '## 已读',
      '',
      '',
      '## 其它',
      '',
      '别动我',
      '',
    ].join('\n');
    ctx.github.seed('content/bookshelf.md', raw);
    const file = ctx.github.files.get('content/bookshelf.md')!;
    const getRes = await api(ctx, 'GET', '/api/bookshelf');
    expect(getRes.status).toBe(200);
    const got = (await getRes.json()) as {
      sha: string;
      groups: Array<{ status: string; items: Array<{ title: string }> }>;
    };
    expect(got.sha).toBe(file.sha);
    expect(got.groups.find((g) => g.status === '在读')!.items[0].title).toBe('旧书');

    const groups = got.groups.map((group) =>
      group.status === '在读'
        ? {
            status: group.status,
            items: [
              { title: '新书', author: '作者甲', noteTarget: './notes/示例书/01-写在前面.md', noteLabel: '笔记' },
            ],
          }
        : group.status === '想读'
          ? { status: group.status, items: [{ title: '计划读', author: '', noteTarget: '', noteLabel: '' }] }
          : { status: group.status, items: [] },
    );
    const payload = { groups, sha: file.sha, operationId: 'op-bookshelf-0001' };
    const saved = await api(ctx, 'PUT', '/api/bookshelf', payload);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      ok: true,
      committed: true,
      path: 'content/bookshelf.md',
      commitMessage: 'web: 书单',
    });
    const text = ctx.github.files.get('content/bookshelf.md')!.text;
    expect(text).toContain('> 开头说明保留');
    expect(text).toContain('## 其它\n\n别动我');
    expect(text).toContain('- 新书 · 作者甲 · [笔记](./notes/示例书/01-写在前面.md)');
    expect(text).toContain('- 计划读');
    expect(text).not.toContain('- 旧书 · 作者 ·');
    expect(await (await api(ctx, 'PUT', '/api/bookshelf', payload)).json()).toMatchObject({ ok: true });
    expect(ctx.github.commits).toHaveLength(1);

    const stale = await api(ctx, 'PUT', '/api/bookshelf', { ...payload, operationId: 'op-bookshelf-0002' });
    expect(stale.status).toBe(409);
    expect((await stale.json()) as { error: { code: string } }).toMatchObject({ error: { code: 'conflict' } });
  });
});
