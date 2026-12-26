import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../../workers/src/index';
import type { Env } from '../../workers/src/env';
import { SqliteD1 } from './d1';
import { createDefaultState } from '../../src/lib/screener/config';
import type { View } from '../../src/lib/screener/types';

const ORIGIN = 'https://jasperwzm.github.io';
const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-session-secret-0123456789';

interface Context {
  env: Env;
  db: SqliteD1;
  cookie: string;
}

async function api(ctx: { env: Env; cookie?: string }, method: string, path: string, payload?: unknown): Promise<Response> {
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

let ctx: Context;

beforeEach(async () => {
  const db = new SqliteD1();
  db.applyMigrations();
  const env: Env = {
    DB: db,
    ADMIN_PASSWORD: PASSWORD,
    SESSION_SECRET: SECRET,
    ALLOWED_ORIGINS: ORIGIN,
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
  ctx = { env, db, cookie };
});

afterEach(() => {
  ctx.db.close();
});

function cloneView(view: View, patch: Partial<View> = {}): View {
  return { ...structuredClone(view), ...patch };
}

function cloneStateViews(): View[] {
  return structuredClone(createDefaultState().views);
}

interface SyncResponse {
  status: string;
  initialized: boolean;
  generation: number;
  order: { ids: string[]; revision: number };
  views: Array<{ id: string; content: View | null; revision: number; deleted: boolean }>;
  conflicts: Array<Record<string, unknown>>;
  applied: string[];
}

async function sync(payload: unknown): Promise<SyncResponse> {
  const res = await api(ctx, 'POST', '/api/views/sync', payload);
  expect(res.status).toBe(200);
  return (await res.json()) as SyncResponse;
}

async function getState(): Promise<SyncResponse> {
  const res = await api(ctx, 'GET', '/api/views');
  expect(res.status).toBe(200);
  return (await res.json()) as SyncResponse;
}

async function initialSync(views: View[] = cloneStateViews()): Promise<SyncResponse> {
  return sync({
    generation: 1,
    views: views.map((view) => ({ id: view.id, baseRevision: null, content: view })),
    order: { ids: views.map((view) => view.id), baseRevision: 0 },
  });
}

describe('视图同步 · 初始状态与权限', () => {
  it('未登录不能读写；GET 返回空云端状态', async () => {
    const anon = { env: ctx.env };
    expect((await api(anon, 'GET', '/api/views')).status).toBe(401);
    expect((await api(anon, 'POST', '/api/views/sync', { generation: 1 })).status).toBe(401);

    const state = await getState();
    expect(state).toMatchObject({
      ok: true,
      initialized: false,
      generation: 1,
      order: { ids: [], revision: 0 },
      views: [],
    });
  });

  it('第一台设备把本机视图与顺序作为初始云端数据；再次 GET 能读回', async () => {
    const views = cloneStateViews();
    const state = await initialSync(views);
    expect(state.status).toBe('ok');
    expect(state.initialized).toBe(true);
    expect(state.generation).toBe(1);
    expect(state.order.ids).toEqual(views.map((view) => view.id));
    expect(state.order.revision).toBe(1);
    expect(state.views).toHaveLength(3);
    expect(state.views.every((view) => view.revision === 1 && !view.deleted)).toBe(true);
    expect(state.views.map((view) => view.id).sort()).toEqual(views.map((v) => v.id).sort());

    const fetched = await getState();
    expect(fetched.order.ids).toEqual(views.map((view) => view.id));
    expect(fetched.views.find((v) => v.id === views[0].id)?.content?.title).toBe(views[0].title);
  });

  it('不合法载荷在写入前被拒绝（generation / baseRevision / 重复 order / 坏视图）', async () => {
    expect((await api(ctx, 'POST', '/api/views/sync', {})).status).toBe(400);
    expect((await api(ctx, 'POST', '/api/views/sync', { generation: 1, views: 'x' })).status).toBe(400);
    const view = cloneStateViews()[0];
    const badView = { ...view, indices: { sh: 1, sz: null } } as unknown as View;
    const bad = await api(ctx, 'POST', '/api/views/sync', {
      generation: 1,
      views: [{ id: view.id, baseRevision: null, content: badView }],
    });
    expect(bad.status).toBe(400);
    const badOrder = await api(ctx, 'POST', '/api/views/sync', {
      generation: 1,
      order: { ids: ['a', 'a'], baseRevision: 0 },
    });
    expect(badOrder.status).toBe(400);
    expect((await getState()).views).toHaveLength(0);
  });
});

describe('视图同步 · 视图版本、冲突与墓碑', () => {
  it('单视图修改生成新 revision；重试同一变更不会制造冲突或重复 bump', async () => {
    const views = cloneStateViews();
    await initialSync(views);
    const base = views[0];
    const changed = cloneView(base, { title: '改过的标题' });
    const payload = {
      generation: 1,
      views: [{ id: base.id, baseRevision: 1, content: changed }],
    };
    const first = await sync(payload);
    expect(first.status).toBe('ok');
    expect(first.conflicts).toEqual([]);
    expect(first.applied).toEqual([base.id]);
    expect(first.views.find((v) => v.id === base.id)?.revision).toBe(2);
    expect(first.views.find((v) => v.id === base.id)?.content?.title).toBe('改过的标题');

    const retry = await sync(payload);
    expect(retry.status).toBe('ok');
    expect(retry.conflicts).toEqual([]);
    expect(retry.views.find((v) => v.id === base.id)?.revision).toBe(2);
    expect(retry.applied).toEqual([]);
  });

  it('两台设备从同一版本修改同一视图：后到者拿到远端内容冲突；用最新 revision 可再覆盖', async () => {
    const views = cloneStateViews();
    await initialSync(views);
    const base = views[0];
    const a = cloneView(base, { title: 'A 的版本' });
    const b = cloneView(base, { title: 'B 的版本' });

    const resA = await sync({ generation: 1, views: [{ id: base.id, baseRevision: 1, content: a }] });
    expect(resA.status).toBe('ok');
    const resB = await sync({ generation: 1, views: [{ id: base.id, baseRevision: 1, content: b }] });
    expect(resB.status).toBe('conflict');
    expect(resB.applied).toEqual([]);
    const c = resB.conflicts.find((x) => x.type === 'view') as
      | { reason: string; server: { revision: number; content: View } }
      | undefined;
    expect(c?.reason).toBe('updated');
    expect(c?.server.revision).toBe(2);
    expect(c?.server.content.title).toBe('A 的版本');
    expect(resB.views.find((v) => v.id === base.id)?.content?.title).toBe('A 的版本');

    // 用户选择「用我的版本覆盖」：带最新 revision 重试。
    const over = await sync({ generation: 1, views: [{ id: base.id, baseRevision: 2, content: b }] });
    expect(over.status).toBe('ok');
    expect(over.views.find((v) => v.id === base.id)?.revision).toBe(3);
    expect(over.views.find((v) => v.id === base.id)?.content?.title).toBe('B 的版本');
  });

  it('后到者提交与远端相同的内容时按确认处理，不误报冲突', async () => {
    const views = cloneStateViews();
    await initialSync(views);
    const base = views[0];
    const same = cloneView(base, { title: '同样的新标题' });
    await sync({ generation: 1, views: [{ id: base.id, baseRevision: 1, content: same }] });
    const other = await sync({ generation: 1, views: [{ id: base.id, baseRevision: 1, content: same }] });
    expect(other.status).toBe('ok');
    expect(other.conflicts).toEqual([]);
    expect(other.applied).toEqual([]);
  });

  it('不同视图并发修改互不影响；新建视图不需要指定顺序，自动追加到末尾', async () => {
    const views = cloneStateViews();
    await initialSync(views);
    const a = cloneView(views[0], { title: '只改 A' });
    const c = cloneView(views[1], { title: '只改 B' });
    const resA = await sync({ generation: 1, views: [{ id: views[0].id, baseRevision: 1, content: a }] });
    expect(resA.status).toBe('ok');

    const newView = cloneView(views[0], { id: 'v_new_one', title: '新增视图' });
    const resB = await sync({
      generation: 1,
      views: [
        { id: views[1].id, baseRevision: 1, content: c },
        { id: newView.id, baseRevision: null, content: newView },
      ],
    });
    expect(resB.status).toBe('ok');
    expect(resB.conflicts).toEqual([]);
    expect(resB.order.ids).toContain(newView.id);
    expect(resB.order.ids.at(-1)).toBe(newView.id);
    expect(resB.views.find((v) => v.id === views[0].id)?.content?.title).toBe('只改 A');
    expect(resB.views.find((v) => v.id === views[1].id)?.content?.title).toBe('只改 B');
    expect(resB.order.revision).toBe(2);
  });

  it('删除留下长期墓碑并从顺序移除；旧设备编辑删除的视图得到 deleted 冲突；显式恢复生成更新 revision', async () => {
    const views = cloneStateViews();
    await initialSync(views);
    const target = views[0];
    const deleted = await sync({
      generation: 1,
      views: [{ id: target.id, baseRevision: 1, content: null }],
    });
    expect(deleted.status).toBe('ok');
    expect(deleted.views.find((v) => v.id === target.id)).toMatchObject({
      deleted: true,
      content: null,
      revision: 2,
    });
    expect(deleted.order.ids).not.toContain(target.id);

    const tombstone = await getState();
    expect(tombstone.views.find((v) => v.id === target.id)).toMatchObject({
      deleted: true,
      revision: 2,
      content: null,
    });

    const offlineEdit = cloneView(target, { title: '离线改的' });
    const conflict = await sync({
      generation: 1,
      views: [{ id: target.id, baseRevision: 1, content: offlineEdit }],
    });
    expect(conflict.status).toBe('conflict');
    expect(conflict.conflicts[0]).toMatchObject({ type: 'view', id: target.id, reason: 'deleted' });
    const serverView = (conflict.conflicts[0] as { server: { deleted: boolean; revision: number } }).server;
    expect(serverView).toMatchObject({ deleted: true, revision: 2 });

    const restored = await sync({
      generation: 1,
      views: [{ id: target.id, baseRevision: 2, content: offlineEdit }],
    });
    expect(restored.status).toBe('ok');
    expect(restored.views.find((v) => v.id === target.id)).toMatchObject({
      deleted: false,
      revision: 3,
    });
    expect(restored.views.find((v) => v.id === target.id)?.content?.title).toBe('离线改的');
    expect(restored.order.ids).toContain(target.id);
    expect(restored.order.ids.at(-1)).toBe(target.id);
  });
});

describe('视图同步 · 顺序与 generation', () => {
  it('顺序接受带正确基线的版本；旧设备改顺序得到 order 冲突并刷新，服务端不拼接数组', async () => {
    const views = cloneStateViews();
    await initialSync(views);
    const ids = views.map((v) => v.id);
    const firstOrder = [ids[2], ids[0], ids[1]];
    const accepted = await sync({
      generation: 1,
      order: { ids: firstOrder, baseRevision: 1 },
    });
    expect(accepted.status).toBe('ok');
    expect(accepted.order).toEqual({ ids: firstOrder, revision: 2 });

    const staleOrder = [ids[1], ids[2], ids[0]];
    const conflict = await sync({
      generation: 1,
      order: { ids: staleOrder, baseRevision: 1 },
    });
    expect(conflict.status).toBe('conflict');
    expect(conflict.conflicts).toContainEqual(
      expect.objectContaining({ type: 'order', reason: 'updated' }),
    );
    expect(conflict.order.ids).toEqual(firstOrder);
    expect(conflict.order.revision).toBe(2);
    expect((await getState()).order.ids).toEqual(firstOrder);

    // 拿到最新顺序后再改一次就能成功。
    const retried = await sync({
      generation: 1,
      order: { ids: staleOrder, baseRevision: 2 },
    });
    expect(retried.status).toBe('ok');
    expect(retried.order).toEqual({ ids: staleOrder, revision: 3 });
  });

  it('generation 不一致时不写入任何视图，返回完整状态供客户端先存本机副本再接受', async () => {
    const views = cloneStateViews();
    await initialSync(views);
    const base = views[0];
    ctx.db.db.prepare('UPDATE view_sync SET generation = 2 WHERE id = 1').run();
    const oldClient = await sync({
      generation: 1,
      views: [{ id: base.id, baseRevision: 1, content: cloneView(base, { title: '恢复前的修改' }) }],
    });
    expect(oldClient.status).toBe('generation_mismatch');
    expect(oldClient.generation).toBe(2);
    expect(oldClient.views.find((v) => v.id === base.id)?.revision).toBe(1);
    expect(oldClient.views.find((v) => v.id === base.id)?.content?.title).toBe(base.title);
    expect((await getState()).views.find((v) => v.id === base.id)?.revision).toBe(1);
  });
});
