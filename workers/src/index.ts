import type { Env, ExecutionContext, ScheduledController } from './env';
import { applyCors, ApiError, assertAllowedOrigin, errorResponse, fromError, json, preflight } from './http';
import { cleanupSessions } from './auth';
import { isDataCron, runDataCron } from './data-cron';
import { handleLogin, handleLogout, handleMe } from './routes/auth';
import { handleGetViews, handleSyncViews } from './routes/views';
import { handleBackupDownload, handleBackupStatus } from './routes/backup';
import {
  handleBookshelfSave,
  handleContentCatalog,
  handleContentDelete,
  handleContentSave,
  handleGetBookshelf,
  handleGetContent,
} from './routes/content';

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

  if (path === '/api/content/catalog' && request.method === 'GET') return handleContentCatalog(request, env);
  if (path === '/api/content') {
    if (request.method === 'GET') return handleGetContent(request, env, url);
    if (request.method === 'PUT' || request.method === 'POST') return handleContentSave(request, env);
    throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  }
  if (path === '/api/content/delete') return handleContentDelete(request, env);
  if (path === '/api/views') {
    if (request.method === 'GET') return handleGetViews(request, env);
    throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  }
  if (path === '/api/views/sync') {
    if (request.method === 'POST') return handleSyncViews(request, env);
    throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  }
  if (path === '/api/bookshelf') {
    if (request.method === 'GET') return handleGetBookshelf(request, env);
    if (request.method === 'PUT') return handleBookshelfSave(request, env);
    throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  }
  if (path === '/api/backup/status') return handleBackupStatus(request, env);
  if (path === '/api/backup/download') return handleBackupDownload(request, env);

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
    const now = controller.scheduledTime || Date.now();
    ctx.waitUntil(cleanupSessions(env, now));
    // 盘后数据 Cron 16:30 / 18:30（Asia/Shanghai）派发 GitHub Actions 更新工作流；其他 cron 只做会话清理。
    if (isDataCron(controller.cron)) {
      ctx.waitUntil(runDataCron(env, controller.cron, now));
    }
  },
};
