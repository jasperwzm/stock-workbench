import type { Env } from './env';
import { ApiError } from './http';
import {
  hmacSha256Base64Url,
  randomToken,
  sha256Hex,
  timingSafeEqual,
} from './crypto';

export const SESSION_COOKIE = 'sw_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_LOCK_MS = 15 * 60 * 1000;

export interface Session {
  tokenHash: string;
  expiresAt: number;
}

interface LoginLimitRow {
  bucket: string;
  window_start: number;
  failures: number;
  locked_until: number;
}

export function authConfigured(env: Env): boolean {
  return Boolean(env.ADMIN_PASSWORD && env.SESSION_SECRET);
}

export function sessionCookieName(): string {
  return SESSION_COOKIE;
}

function getCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

async function credentialTag(env: Env): Promise<string> {
  return (await sha256Hex(`admin-password:${env.ADMIN_PASSWORD ?? ''}`)).slice(0, 16);
}

async function cookieValue(token: string, env: Env): Promise<string> {
  const tag = await credentialTag(env);
  const signature = await hmacSha256Base64Url(`${token}.${tag}`, env.SESSION_SECRET ?? '');
  return `${token}.${signature}`;
}

export async function serializeSessionCookie(token: string, env: Env): Promise<string> {
  const value = await cookieValue(token, env);
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${Math.floor(
    SESSION_TTL_MS / 1000,
  )}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0`;
}

/**
 * 只认带有效 HMAC 的 Cookie；签名材料包含当前口令指纹，轮换口令也会让旧 Cookie 失效。
 * 会话是否被撤销 / 过期最终以 D1 为准。
 */
export async function verifySession(request: Request, env: Env, now = Date.now()): Promise<Session | null> {
  if (!authConfigured(env)) return null;
  const value = getCookie(request, SESSION_COOKIE);
  if (!value) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const token = value.slice(0, dot);
  const provided = value.slice(dot + 1);
  if (token.length < 32 || provided.length < 32) return null;

  const expected = await cookieValue(token, env);
  if (!timingSafeEqual(expected, value)) return null;

  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT expires_at, revoked_at FROM sessions WHERE token_hash = ?',
  )
    .bind(tokenHash)
    .first<{ expires_at: number; revoked_at: number | null }>();
  if (!row || row.revoked_at !== null || row.expires_at <= now) return null;
  return { tokenHash, expiresAt: row.expires_at };
}

export async function requireSession(request: Request, env: Env, now = Date.now()): Promise<Session> {
  const session = await verifySession(request, env, now);
  if (!session) throw new ApiError(401, 'unauthorized', '请先登录后再操作');
  return session;
}

export async function createSession(
  env: Env,
  request: Request,
  now = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = now + SESSION_TTL_MS;
  const userAgent = (request.headers.get('user-agent') ?? '').slice(0, 300);
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, created_at, expires_at, revoked_at, user_agent) VALUES (?, ?, ?, NULL, ?)',
  )
    .bind(tokenHash, now, expiresAt, userAgent)
    .run();
  return { token, expiresAt };
}

/** 退出时由服务端把这一条会话标为已撤销；签名无效的 Cookie 不去动数据库。 */
export async function revokeSessionFromRequest(request: Request, env: Env, now = Date.now()): Promise<void> {
  if (!authConfigured(env)) return;
  const value = getCookie(request, SESSION_COOKIE);
  if (!value) return;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return;
  const token = value.slice(0, dot);
  if (token.length < 32) return;
  const expected = await cookieValue(token, env);
  if (!timingSafeEqual(expected, value)) return;
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(now, tokenHash)
    .run();
}

export async function cleanupSessions(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
}

export async function verifyPassword(env: Env, candidate: string): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false;
  // 先各自哈希再比较，避免长度差与逐字符提前返回泄露口令。
  const a = await sha256Hex(`login:${candidate}`);
  const b = await sha256Hex(`login:${env.ADMIN_PASSWORD}`);
  return timingSafeEqual(a, b);
}

export async function loginBucket(request: Request, env: Env): Promise<string> {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  return (await sha256Hex(`login-ip:${env.SESSION_SECRET ?? ''}:${ip}`)).slice(0, 40);
}

export async function getLoginLimit(env: Env, bucket: string): Promise<LoginLimitRow | null> {
  return env.DB.prepare(
    'SELECT bucket, window_start, failures, locked_until FROM login_limits WHERE bucket = ?',
  )
    .bind(bucket)
    .first<LoginLimitRow>();
}

export async function recordLoginFailure(
  env: Env,
  bucket: string,
  now = Date.now(),
): Promise<{ lockedUntil: number; failures: number }> {
  const row = await getLoginLimit(env, bucket);
  let windowStart = now;
  let failures = 1;
  if (row && now - row.window_start < LOGIN_WINDOW_MS && row.locked_until <= now) {
    windowStart = row.window_start;
    failures = row.failures + 1;
  }
  if (row && row.locked_until > now) {
    return { lockedUntil: row.locked_until, failures: row.failures };
  }
  let lockedUntil = 0;
  if (failures >= LOGIN_MAX_FAILURES) {
    lockedUntil = now + LOGIN_LOCK_MS;
    failures = 0;
  }
  await env.DB.prepare(
    `INSERT INTO login_limits (bucket, window_start, failures, locked_until) VALUES (?, ?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       window_start = excluded.window_start,
       failures = excluded.failures,
       locked_until = excluded.locked_until`,
  )
    .bind(bucket, windowStart, failures, lockedUntil)
    .run();
  return { lockedUntil, failures };
}

export async function clearLoginLimit(env: Env, bucket: string): Promise<void> {
  await env.DB.prepare('DELETE FROM login_limits WHERE bucket = ?').bind(bucket).run();
}
