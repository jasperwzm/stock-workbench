import type { Env, ExecutionContext, ScheduledController } from './env';
import { applyCors, assertAllowedOrigin, errorResponse, fromError, json, preflight } from './http';
import { cleanupSessions } from './auth';
import { handleLogin, handleLogout, handleMe } from './routes/auth';

async function route(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') return preflight(request, env);
  assertAllowedOrigin(request, env);

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/api/health' && request.method === 'GET') {
    return json({ ok: true, service: 'stock-workbench-api', version: 1 });
  }
  if (path === '/api/auth/login') return handleLogin(request, env);
  if (path === '/api/auth/me') return handleMe(request, env);
  if (path === '/api/auth/logout') return handleLogout(request, env);

  return errorResponse(404, 'not_found', '接口不存在');
}

export default {
  async fetch(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    try {
      return applyCors(await route(request, env), request, env);
    } catch (error) {
      return applyCors(fromError(error), request, env);
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // 目前只有会话清理；2C 接入数据触发后按 controller.cron 分支。
    ctx.waitUntil(cleanupSessions(env, controller.scheduledTime || Date.now()));
  },
};
