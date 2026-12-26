import { afterEach, describe, expect, it } from 'vitest';
import worker from '../../workers/src/index';
import type { Env } from '../../workers/src/env';
import { SqliteD1, sqliteRow } from './d1';

const ORIGIN = 'https://jasperwzm.github.io';
const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-session-secret-0123456789';

interface Harness {
  env: Env;
  db: SqliteD1;
}

function harness(overrides: Partial<Env> = {}): Harness {
  const db = new SqliteD1();
  db.applyMigrations();
  const env: Env = {
    DB: db,
    ADMIN_PASSWORD: PASSWORD,
    SESSION_SECRET: SECRET,
    ALLOWED_ORIGINS: `${ORIGIN},http://127.0.0.1:4321`,
    ...overrides,
  };
  return { env, db };
}

function request(
  url: string,
  init: RequestInit & { ip?: string; origin?: string | null } = {},
): Request {
  const headers = new Headers(init.headers);
  if (init.ip !== undefined) headers.set('cf-connecting-ip', init.ip);
  if (init.origin !== null) headers.set('origin', init.origin ?? ORIGIN);
  return new Request(`https://api.example${url}`, { ...init, headers });
}

async function login(env: Env, password = PASSWORD, ip = '203.0.113.10'): Promise<Response> {
  return worker.fetch(
    request('/api/auth/login', {
      method: 'POST',
      ip,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    }),
    env,
  );
}

function cookieOf(response: Response): string {
  const header = response.headers.get('set-cookie');
  if (!header) throw new Error('missing set-cookie');
  return header.split(';')[0];
}

async function me(env: Env, cookie: string | null = null, origin: string | null = ORIGIN): Promise<Response> {
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  return worker.fetch(request('/api/auth/me', { headers, origin }), env);
}

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

describe('管理员登录与会话', () => {
  it('正确口令登录后返回签名 Cookie，me 认可，退出后服务端撤销', async () => {
    const { env, db } = harness();
    cleanup.push(() => db.close());

    const res = await login(env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; authenticated: boolean; expiresAt: string };
    expect(body).toMatchObject({ ok: true, authenticated: true });
    expect(body.expiresAt).toBeTruthy();

    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('sw_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=None');
    expect(setCookie).toContain('Max-Age=2592000');
    expect(setCookie).not.toContain(PASSWORD);

    const cookie = cookieOf(res);
    expect(cookie).toMatch(/^sw_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    const meRes = await me(env, cookie);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ ok: true, authenticated: true, configured: true });
    expect(meRes.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(meRes.headers.get('access-control-allow-credentials')).toBe('true');

    const logout = await worker.fetch(
      request('/api/auth/logout', { method: 'POST', headers: { cookie } }),
      env,
    );
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
    const session = sqliteRow<{ revoked_at: number | null }>(
      db,
      'SELECT revoked_at FROM sessions WHERE revoked_at IS NOT NULL',
    );
    expect(session?.revoked_at).toBeTypeOf('number');

    const after = await me(env, cookie);
    expect(await after.json()).toMatchObject({ authenticated: false });
  });

  it('错误口令返回 401；同一 IP 连续 5 次失败后暂时限流，其他 IP 仍可登录', async () => {
    const { env, db } = harness();
    cleanup.push(() => db.close());

    for (let i = 0; i < 5; i += 1) {
      const res = await login(env, 'wrong-password');
      expect(res.status).toBe(401);
      expect((await res.json()) as { error: { code: string } }).toMatchObject({
        error: { code: 'invalid_credentials' },
      });
    }

    const locked = await login(env, PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.headers.get('retry-after')).toBeTruthy();
    expect((await locked.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'rate_limited' },
    });

    const other = await login(env, PASSWORD, '203.0.113.11');
    expect(other.status).toBe(200);
  });

  it('过期会话即使 Cookie 签名有效也会被拒绝', async () => {
    const { env, db } = harness();
    cleanup.push(() => db.close());
    const cookie = cookieOf(await login(env));
    db.db.prepare('UPDATE sessions SET expires_at = 1').run();
    expect(await (await me(env, cookie)).json()).toMatchObject({ authenticated: false });
  });

  it('轮换管理员口令或签名密钥后旧 Cookie 失效，必须重新登录', async () => {
    const { env, db } = harness();
    cleanup.push(() => db.close());
    const cookie = cookieOf(await login(env));

    const newPasswordEnv: Env = { ...env, ADMIN_PASSWORD: 'a different admin password' };
    expect(await (await me(newPasswordEnv, cookie)).json()).toMatchObject({ authenticated: false });
    const oldLogin = await login(newPasswordEnv, PASSWORD);
    expect(oldLogin.status).toBe(401);
    expect((await login(newPasswordEnv, 'a different admin password')).status).toBe(200);

    const newSecretEnv: Env = { ...env, SESSION_SECRET: 'another session secret 0123456789' };
    expect(await (await me(newSecretEnv, cookie)).json()).toMatchObject({ authenticated: false });
  });

  it('未配置 Secret 时 /me 报 configured:false，登录返回 503', async () => {
    const { env, db } = harness({ ADMIN_PASSWORD: undefined, SESSION_SECRET: undefined });
    cleanup.push(() => db.close());

    const meRes = await me(env, null);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ ok: true, authenticated: false, configured: false });
    const res = await login(env);
    expect(res.status).toBe(503);
    expect((await res.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'not_configured' },
    });
  });
});

describe('跨源与基础路由', () => {
  it('OPTIONS 预检返回允许的来源、凭证和方法；非白名单来源的写请求被拒绝', async () => {
    const { env, db } = harness();
    cleanup.push(() => db.close());

    const preflight = await worker.fetch(
      request('/api/auth/login', { method: 'OPTIONS', origin: ORIGIN }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Content-Type');

    const bad = await login(env);
    expect(bad.status).toBe(200);
    const badOrigin = await worker.fetch(
      request('/api/auth/login', {
        method: 'POST',
        origin: 'https://evil.example',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      }),
      env,
    );
    expect(badOrigin.status).toBe(403);
    expect((await badOrigin.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'origin_not_allowed' },
    });

    const health = await worker.fetch(
      request('/api/health', { origin: null, headers: { origin: '' } }),
      env,
    );
    expect(health.status).toBe(200);
    const missing = await worker.fetch(
      request('/api/nope', { headers: { origin: ORIGIN } }),
      env,
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'not_found' },
    });
  });

  it('请求体要求 JSON，拒绝非 JSON 或非对象内容', async () => {
    const { env, db } = harness();
    cleanup.push(() => db.close());
    const plain = await worker.fetch(
      request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ password: PASSWORD }),
      }),
      env,
    );
    expect(plain.status).toBe(415);
    const array = await worker.fetch(
      request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([PASSWORD]),
      }),
      env,
    );
    expect(array.status).toBe(400);
  });

  it('scheduled 清理过期会话', async () => {
    const { env, db } = harness();
    cleanup.push(() => db.close());
    db.db
      .prepare(
        "INSERT INTO sessions (token_hash, created_at, expires_at, revoked_at) VALUES ('old', 0, 1, NULL)",
      )
      .run();
    const promises: Promise<unknown>[] = [];
    await worker.scheduled(
      { cron: '0 0 * * *', scheduledTime: 10_000 },
      env,
      { waitUntil: (p) => promises.push(p) },
    );
    await Promise.all(promises);
    expect(sqliteRow(db, 'SELECT token_hash FROM sessions')).toBeUndefined();
  });
});
