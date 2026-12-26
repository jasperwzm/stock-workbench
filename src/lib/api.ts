// 前端访问 Worker API 的薄封装。所有写接口都走这里，正文 / Secrets 不进打包结果。
const env = import.meta.env as Record<string, string | undefined>;
const CONFIGURED_BASE = (env.PUBLIC_API_BASE ?? '').trim().replace(/\/+$/, '');

export function apiBase(): string {
  return CONFIGURED_BASE;
}

export class ApiClientError extends Error {
  status: number;
  code: string;
  payload: unknown;

  constructor(status: number, code: string, message: string, payload: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  keepalive?: boolean;
  signal?: AbortSignal;
}

/** 失败统一抛 ApiClientError：status=0 表示网络层失败（没有收到 HTTP 响应）。 */
export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const url = `${CONFIGURED_BASE}${path}`;
  const headers = new Headers({ Accept: 'application/json' });
  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store',
    signal: options.signal,
  };
  if (options.keepalive) init.keepalive = true;
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    init.body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new ApiClientError(
      0,
      'network_error',
      '无法连接保存服务，草稿仍在本机；请检查网络后重试',
      null,
    );
  }

  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiClientError(
      response.status,
      error?.code ?? 'http_error',
      error?.message ?? `保存服务返回了 ${response.status}，草稿仍在本机`,
      payload,
    );
  }
  return payload as T;
}
