import type { Env } from '../env';
import {
  ApiError,
  json,
  readJson,
} from '../http';
import {
  authConfigured,
  clearLoginLimit,
  clearSessionCookie,
  createSession,
  getLoginLimit,
  loginBucket,
  recordLoginFailure,
  revokeSessionFromRequest,
  serializeSessionCookie,
  verifyPassword,
  verifySession,
} from '../auth';

function methodNotAllowed(): never {
  throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
}

export async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') methodNotAllowed();
  if (!authConfigured(env)) {
    throw new ApiError(503, 'not_configured', '保存服务尚未配置管理员口令或签名密钥');
  }
  const body = await readJson(request, 8192);
  const password = body.password;
  if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
    throw new ApiError(400, 'invalid_password', '请输入管理员口令');
  }

  const now = Date.now();
  const bucket = await loginBucket(request, env);
  const limit = await getLoginLimit(env, bucket);
  if (limit && limit.locked_until > now) {
    const retry = Math.max(1, Math.ceil((limit.locked_until - now) / 1000));
    return json(
      {
        ok: false,
        error: {
          code: 'rate_limited',
          message: `口令错误次数过多，请 ${Math.ceil(retry / 60)} 分钟后再试`,
        },
      },
      { status: 429, headers: { 'Retry-After': String(retry) } },
    );
  }

  const valid = await verifyPassword(env, password);
  if (!valid) {
    const result = await recordLoginFailure(env, bucket, now);
    const locked = result.lockedUntil > 0;
    return json(
      {
        ok: false,
        error: {
          code: 'invalid_credentials',
          message: locked
            ? `口令不正确；尝试次数过多，已暂时锁定 ${Math.ceil((result.lockedUntil - now) / 60000)} 分钟`
            : '口令不正确',
        },
      },
      { status: 401 },
    );
  }

  await clearLoginLimit(env, bucket);
  const { token, expiresAt } = await createSession(env, request, now);
  const cookie = await serializeSessionCookie(token, env);
  return json(
    { ok: true, authenticated: true, expiresAt: new Date(expiresAt).toISOString() },
    { headers: { 'Set-Cookie': cookie } },
  );
}

export async function handleMe(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') methodNotAllowed();
  const session = await verifySession(request, env);
  const body: Record<string, unknown> = {
    ok: true,
    authenticated: Boolean(session),
    configured: authConfigured(env),
  };
  if (session) body.expiresAt = new Date(session.expiresAt).toISOString();
  return json(body);
}

export async function handleLogout(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') methodNotAllowed();
  await revokeSessionFromRequest(request, env);
  return json({ ok: true }, { headers: { 'Set-Cookie': clearSessionCookie() } });
}
