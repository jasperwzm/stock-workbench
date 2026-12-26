import type { Env } from './env';
import { GitHubError } from './github';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function errorResponse(status: number, code: string, message: string, details?: unknown): Response {
  return json({ ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } }, { status });
}

export function fromError(error: unknown): Response {
  if (error instanceof ApiError) {
    return errorResponse(error.status, error.code, error.message, error.details);
  }
  if (error instanceof GitHubError) {
    if (error.status === 503) return errorResponse(503, 'github_not_configured', 'GitHub 写入令牌或仓库信息尚未配置');
    if (error.status === 401 || error.status === 403) {
      return errorResponse(502, 'github_auth_error', 'GitHub 写入凭据无效或权限不足，请检查 Worker Secret');
    }
    if (error.status === 409 || error.status === 422) {
      return errorResponse(409, 'github_conflict', '仓库版本发生了变化，请重试');
    }
    return errorResponse(502, 'github_error', '暂时无法访问 GitHub 仓库，请稍后再试');
  }
  console.error('unhandled api error', error);
  return errorResponse(500, 'internal_error', '服务暂时不可用，请稍后再试');
}

/** 读取并解析 JSON；限制体积，避免匿名请求把内存撑爆。 */
export async function readJson(request: Request, maxBytes = 1_500_000): Promise<Record<string, unknown>> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new ApiError(415, 'unsupported_media_type', '请求必须使用 application/json');
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new ApiError(413, 'body_too_large', '请求内容过大');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'invalid_json', '请求不是合法的 JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError(400, 'invalid_json', '请求必须是一个 JSON 对象');
  }
  return value as Record<string, unknown>;
}

export function allowedOrigins(env: Env): string[] {
  return (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isOriginAllowed(env: Env, origin: string | null): boolean {
  if (!origin) return true;
  return allowedOrigins(env).includes(origin);
}

export function corsHeaders(request: Request, env: Env): Headers {
  const origin = request.headers.get('origin');
  const headers = new Headers();
  if (origin && isOriginAllowed(env, origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Vary', 'Origin');
  }
  return headers;
}

export function applyCors(response: Response, request: Request, env: Env): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of corsHeaders(request, env)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** 浏览器跨站写请求的 Origin 白名单检查。curl / Actions 等没有 Origin 的调用放行。 */
export function assertAllowedOrigin(request: Request, env: Env): void {
  const origin = request.headers.get('origin');
  if (origin && !isOriginAllowed(env, origin)) {
    throw new ApiError(403, 'origin_not_allowed', '请求来源不在白名单内');
  }
}

export function preflight(request: Request, env: Env): Response {
  const headers = corsHeaders(request, env);
  headers.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type');
  headers.set('Access-Control-Max-Age', '600');
  if (request.headers.get('origin') && !isOriginAllowed(env, request.headers.get('origin'))) {
    return new Response(null, { status: 403, headers });
  }
  return new Response(null, { status: 204, headers });
}

export function bearerToken(request: Request): string | null {
  const value = request.headers.get('authorization');
  if (!value) return null;
  const m = /^Bearer\s+(.+)$/i.exec(value.trim());
  return m ? m[1].trim() : null;
}
