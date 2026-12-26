import type { Env } from '../env';
import { ApiError, json, readJson } from '../http';
import { requireSession } from '../auth';
import {
  chooseEssayPath,
  chooseNotePath,
  chooseReviewPath,
  chooseTechPath,
  commitLabel,
  isValidDate,
  normalizeFieldChanges,
  parseContentPath,
  pathBelongsToKind,
  pickEditableFields,
  resolveExistingBook,
  sanitizeName,
  todayShanghai,
  validateContent,
  type ContentKind,
  type FileKind,
  type NormalizedFields,
} from '../../../src/lib/content-rules';
import { createContent, replaceBody, rewriteContent, scanEditable } from '../../../src/lib/frontmatter';
import {
  parseEditableBookshelf,
  rebuildBookshelf,
  validateShelfGroups,
} from '../../../src/lib/bookshelf-edit';
import {
  deleteGitHubFile,
  getGitHubFile,
  GitHubError,
  githubConfig,
  lastCommitDate,
  listContentPaths,
  listGitHubDirectory,
  putGitHubFile,
  type GitHubConfig,
  type GitHubFile,
} from '../github';
import {
  completeOperation,
  findOperation,
  hashValue,
  insertPendingOperation,
  type OperationRow,
} from '../operations';

const FILE_KINDS: FileKind[] = ['review', 'essays', 'notes', 'tech'];

function isFileKind(value: unknown): value is FileKind {
  return typeof value === 'string' && (FILE_KINDS as string[]).includes(value);
}

function requireKind(value: unknown): FileKind {
  if (!isFileKind(value)) throw new ApiError(400, 'invalid_kind', '栏目类型不合法');
  return value;
}

function requireOperationId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(value)) {
    throw new ApiError(400, 'invalid_operation_id', '缺少或非法的操作标识');
  }
  return value;
}

function requireSha(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/i.test(value)) {
    throw new ApiError(400, 'invalid_sha', '缺少或非法的文件版本号');
  }
  return value;
}

function requireBodyText(value: unknown): string {
  if (typeof value !== 'string') throw new ApiError(400, 'invalid_body', '正文必须是文本');
  return value;
}

function pathKind(path: string): ContentKind {
  if (path === 'content/bookshelf.md') return 'bookshelf';
  const info = parseContentPath(path);
  if (!info) throw new ApiError(400, 'invalid_path', '内容路径不合法');
  return info.kind;
}

async function respondConflict(
  config: GitHubConfig,
  kind: ContentKind,
  path: string,
  action: OperationRow['action'],
  reason: 'updated' | 'deleted' | 'exists',
  remote: GitHubFile | null,
  code: 'conflict' | 'exists' = 'conflict',
  message?: string,
): Promise<Response> {
  const remoteUpdatedAt = remote ? await lastCommitDate(config, path) : null;
  const defaultMessage =
    reason === 'exists'
      ? '同名文件已经存在，请打开已有文件或换一个名称'
      : reason === 'deleted'
        ? '这篇内容已在另一台设备被删除。请选择用我的版本恢复、接受删除或暂不处理。'
        : '远端内容已被另一台设备更新。请选择用我的版本覆盖、载入远端或暂不处理。';
  return json(
    {
      ok: false,
      error: { code, message: message ?? defaultMessage },
      conflict: {
        kind,
        path,
        action,
        reason,
        sha: remote?.sha ?? null,
        text: remote?.text ?? null,
        remoteUpdatedAt,
      },
    },
    { status: 409 },
  );
}

function successPayload(
  kind: ContentKind,
  path: string,
  action: OperationRow['action'],
  sha: string | null,
): Record<string, unknown> {
  const base = { ok: true, kind, path, action };
  if (action === 'delete') {
    return { ...base, deleted: true, committed: true, commitMessage: commitLabel(kind, path, true) };
  }
  return {
    ...base,
    sha,
    committed: true,
    commitMessage: commitLabel(kind, path),
  };
}

async function completeAndRespond(
  env: Env,
  op: OperationRow,
  kind: ContentKind,
  sha: string | null,
): Promise<Response> {
  const response = successPayload(kind, op.path, op.action, sha);
  await completeOperation(env, op.op_id, response);
  return json(response);
}

async function executePendingOperation(
  env: Env,
  config: GitHubConfig,
  op: OperationRow,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const kind = pathKind(op.path);
  if (op.action === 'update') {
    const remote = await getGitHubFile(config, op.path, fetchImpl);
    if (remote && remote.text === op.desired_text) return completeAndRespond(env, op, kind, remote.sha);
    if (!remote) {
      return respondConflict(config, kind, op.path, op.action, 'deleted', remote);
    }
    if (remote.sha !== op.base_sha) {
      return respondConflict(config, kind, op.path, op.action, 'updated', remote);
    }
    try {
      const result = await putGitHubFile(
        config,
        op.path,
        op.desired_text ?? '',
        commitLabel(kind, op.path),
        op.base_sha ?? undefined,
        fetchImpl,
      );
      return completeAndRespond(env, op, kind, result.sha);
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 409 || error.status === 422)) {
        const again = await getGitHubFile(config, op.path, fetchImpl);
        if (again && again.text === op.desired_text) return completeAndRespond(env, op, kind, again.sha);
        return respondConflict(config, kind, op.path, op.action, 'updated', again);
      }
      throw error;
    }
  }

  if (op.action === 'create') {
    let remote = await getGitHubFile(config, op.path, fetchImpl);
    if (remote) {
      if (remote.text === op.desired_text) return completeAndRespond(env, op, kind, remote.sha);
      return respondConflict(config, kind, op.path, op.action, 'exists', remote, 'exists');
    }
    try {
      const result = await putGitHubFile(
        config,
        op.path,
        op.desired_text ?? '',
        commitLabel(kind, op.path),
        undefined,
        fetchImpl,
      );
      return completeAndRespond(env, op, kind, result.sha);
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 409 || error.status === 422)) {
        remote = await getGitHubFile(config, op.path, fetchImpl);
        if (remote && remote.text === op.desired_text) return completeAndRespond(env, op, kind, remote.sha);
        return respondConflict(config, kind, op.path, op.action, 'exists', remote, 'exists');
      }
      throw error;
    }
  }

  // delete
  const remote = await getGitHubFile(config, op.path, fetchImpl);
  if (!remote) return completeAndRespond(env, op, kind, null);
  if (remote.sha !== op.base_sha) {
    return respondConflict(config, kind, op.path, op.action, 'updated', remote);
  }
  try {
    await deleteGitHubFile(config, op.path, remote.sha, commitLabel(kind, op.path, true), fetchImpl);
    return completeAndRespond(env, op, kind, null);
  } catch (error) {
    if (error instanceof GitHubError && (error.status === 404 || error.status === 409 || error.status === 422)) {
      const again = await getGitHubFile(config, op.path, fetchImpl);
      if (!again) return completeAndRespond(env, op, kind, null);
      return respondConflict(config, kind, op.path, op.action, 'updated', again);
    }
    throw error;
  }
}

async function replayOrExecute(
  env: Env,
  config: GitHubConfig,
  op: OperationRow,
  requestHash: string,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (op.request_hash !== requestHash) {
    throw new ApiError(409, 'operation_reused', '同一个操作标识被用在了不同的保存内容上，请刷新后重试');
  }
  if (op.status === 'completed' && op.response_json) {
    return json(JSON.parse(op.response_json) as Record<string, unknown>);
  }
  return executePendingOperation(env, config, op, fetchImpl);
}

function listDirPaths(entries: Array<{ path: string; type: string }>): string[] {
  return entries
    .filter((entry) => entry.type === 'file' || entry.type === 'blob')
    .map((entry) => entry.path);
}

interface CreateInput {
  date?: string;
  book?: string;
  name?: string;
  orderPrefix?: unknown;
  topic?: string;
}

function stringField(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string') throw new ApiError(400, 'invalid_create', `${field} 必须是文本`);
  const text = value.trim();
  if (!text) throw new ApiError(400, 'invalid_create', `${field} 不能为空`);
  if (text.length > max) throw new ApiError(400, 'invalid_create', `${field} 过长`);
  return text;
}

async function resolveCreate(
  config: GitHubConfig,
  kind: FileKind,
  create: CreateInput,
  fields: NormalizedFields,
  body: string,
  fetchImpl: typeof fetch,
): Promise<
  | { kind: 'path'; path: string; desiredText: string; conflictResponse?: undefined }
  | { kind: 'existing'; response: Response }
> {
  if (kind === 'review') {
    const date = create.date ?? todayShanghai();
    if (!isValidDate(date)) throw new ApiError(400, 'invalid_date', '日期必须是 YYYY-MM-DD');
    const existing = await listGitHubDirectory(config, 'content/review', fetchImpl);
    const picked = chooseReviewPath(date, listDirPaths(existing));
    if (!picked.ok) throw new ApiError(400, 'invalid_create', picked.error);
    if (picked.exists) {
      const remote = await getGitHubFile(config, picked.path, fetchImpl);
      return {
        kind: 'existing',
        response: await respondConflict(
          config,
          'review',
          picked.path,
          'create',
          'exists',
          remote,
          'exists',
          '这一天已经有复盘了，已定位到已有的一篇',
        ),
      };
    }
    const desiredText = createContent(fields, body);
    return { kind: 'path', path: picked.path, desiredText };
  }

  if (kind === 'essays') {
    const date = create.date ?? todayShanghai();
    if (!isValidDate(date)) throw new ApiError(400, 'invalid_date', '日期必须是 YYYY-MM-DD');
    const existing = await listGitHubDirectory(config, 'content/essays', fetchImpl);
    const picked = chooseEssayPath(date, typeof fields.title === 'string' ? fields.title : '', listDirPaths(existing));
    if (!picked.ok) throw new ApiError(400, 'invalid_create', picked.error);
    const desiredText = createContent(fields, body);
    return { kind: 'path', path: picked.path, desiredText };
  }

  if (kind === 'notes') {
    const bookRaw = stringField(create.book, '书名');
    const name = stringField(create.name, '篇名');
    const bookClean = sanitizeName(bookRaw);
    if (!bookClean.ok) throw new ApiError(400, 'invalid_create', bookClean.error);
    const bookDirs = (await listGitHubDirectory(config, 'content/notes', fetchImpl))
      .filter((entry) => entry.type === 'dir')
      .map((entry) => entry.name);
    const resolvedBook = resolveExistingBook(bookClean.name, bookDirs) ?? bookClean.name;
    const entries = await listGitHubDirectory(config, `content/notes/${resolvedBook}`, fetchImpl);
    const picked = chooseNotePath(resolvedBook, name, create.orderPrefix, listDirPaths(entries));
    if (!picked.ok) {
      const duplicate = picked.error.includes('已经有');
      throw new ApiError(duplicate ? 409 : 400, duplicate ? 'name_taken' : 'invalid_create', picked.error);
    }
    const desiredText = createContent(fields, body);
    return { kind: 'path', path: picked.path, desiredText };
  }

  // tech
  const topic = stringField(create.topic, '主题名');
  const existing = await listGitHubDirectory(config, 'content/tech', fetchImpl);
  const picked = chooseTechPath(topic, listDirPaths(existing));
  if (!picked.ok) {
    const duplicate = picked.error.includes('已存在');
    throw new ApiError(duplicate ? 409 : 400, duplicate ? 'name_taken' : 'invalid_create', picked.error);
  }
  const desiredText = createContent(fields, body);
  return { kind: 'path', path: picked.path, desiredText };
}

export async function handleGetContent(request: Request, env: Env, url: URL): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  const path = url.searchParams.get('path') ?? '';
  if (path !== 'content/bookshelf.md' && !parseContentPath(path)) {
    throw new ApiError(400, 'invalid_path', '内容路径不合法');
  }
  const kind = pathKind(path);
  if (kind === 'bookshelf') {
    return handleGetBookshelf(request, env);
  }
  const config = githubConfig(env);
  const remote = await getGitHubFile(config, path);
  if (!remote) throw new ApiError(404, 'not_found', '仓库里找不到这篇内容，可能已被删除');
  const scanned = scanEditable(remote.text);
  return json({
    ok: true,
    kind,
    path,
    sha: remote.sha,
    text: remote.text,
    body: scanned.body,
    fields: pickEditableFields(kind, scanned.data),
  });
}

export async function handleContentCatalog(request: Request, env: Env): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  const config = githubConfig(env);
  return json({
    ok: true,
    paths: await listContentPaths(config),
    today: todayShanghai(),
  });
}

export async function handleContentSave(request: Request, env: Env): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'PUT' && request.method !== 'POST') {
    throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  }
  const payload = await readJson(request);
  const kind = requireKind(payload.kind);
  const operationId = requireOperationId(payload.operationId);
  const bodyText = requireBodyText(payload.body);
  const normalized = normalizeFieldChanges(kind, payload.fields);
  if (!normalized.ok) throw new ApiError(400, 'invalid_fields', normalized.error);
  const fields = normalized.fields;
  const config = githubConfig(env);

  const createRaw = payload.create;
  const hasCreate = createRaw !== undefined && createRaw !== null;
  if (hasCreate && (typeof createRaw !== 'object' || Array.isArray(createRaw))) {
    throw new ApiError(400, 'invalid_create', 'create 必须是对象');
  }
  const hasUpdate = typeof payload.path === 'string' || typeof payload.sha === 'string';
  if (hasCreate && hasUpdate) throw new ApiError(400, 'invalid_request', '不能同时指定新建信息和文件版本号');

  if (!hasCreate) {
    if (typeof payload.path !== 'string' || typeof payload.sha !== 'string') {
      throw new ApiError(400, 'invalid_request', '编辑已有内容需要 path 与 sha');
    }
    const path = payload.path;
    if (!pathBelongsToKind(kind, path)) throw new ApiError(400, 'invalid_path', '路径与栏目不匹配');
    const sha = requireSha(payload.sha);
    const requestHash = await hashValue({ action: 'save', kind, path, sha, fields, body: bodyText });
    const existingOp = await findOperation(env, operationId);
    if (existingOp) return replayOrExecute(env, config, existingOp, requestHash, globalThis.fetch);

    const remote = await getGitHubFile(config, path);
    if (!remote) {
      return respondConflict(config, kind, path, 'update', 'deleted', null);
    }
    if (remote.sha !== sha) {
      return respondConflict(config, kind, path, 'update', 'updated', remote);
    }
    const scanned = scanEditable(remote.text);
    const effective: Record<string, string | number | null> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value === null) {
        if (key in scanned.data) effective[key] = null;
      } else if (key === 'order') {
        if (scanned.data.order !== value) effective[key] = value;
      } else if (typeof scanned.data[key] === 'string' && String(scanned.data[key]).trim() === value) {
        // 值没变：保持原有写法（引号、顺序等）不动。
      } else {
        effective[key] = value;
      }
    }
    let desired = remote.text;
    if (Object.keys(effective).length > 0) desired = rewriteContent(remote.text, effective);
    if (bodyText !== scanned.body) desired = replaceBody(desired, bodyText);
    if (desired === remote.text) {
      return json({
        ok: true,
        kind,
        path,
        action: 'update',
        sha: remote.sha,
        committed: false,
        commitMessage: null,
      });
    }
    const valid = validateContent(kind, path, desired);
    if (!valid.ok) throw new ApiError(400, 'invalid_content', valid.error);

    await insertPendingOperation(env, {
      opId: operationId,
      requestHash,
      action: 'update',
      path,
      baseSha: remote.sha,
      desiredText: desired,
    });
    const op = await findOperation(env, operationId);
    if (!op) throw new ApiError(500, 'internal_error', '保存操作记录没有写入成功');
    return executePendingOperation(env, config, op);
  }

  // 新建
  const create = createRaw as CreateInput;
  if (kind === 'review' || kind === 'essays') {
    if (create.date !== undefined && typeof create.date !== 'string') {
      throw new ApiError(400, 'invalid_create', 'date 必须是文本');
    }
    if (create.date && !isValidDate(create.date)) {
      throw new ApiError(400, 'invalid_date', '日期必须是 YYYY-MM-DD');
    }
  }
  if (kind === 'notes' || kind === 'tech') {
    // 在 resolveCreate 里逐项给出可读提示；先确认字段存在，避免把 undefined 当字符串处理。
    if (kind === 'notes' && (typeof create.book !== 'string' || !create.book.trim() || typeof create.name !== 'string' || !create.name.trim())) {
      throw new ApiError(400, 'invalid_create', '读书笔记需要选择或填写书名，并填写篇名');
    }
    if (kind === 'tech' && (typeof create.topic !== 'string' || !create.topic.trim())) {
      throw new ApiError(400, 'invalid_create', '技术分析需要填写主题名');
    }
  }
  const requestHash = await hashValue({ action: 'save', kind, create, fields, body: bodyText });
  const existingOp = await findOperation(env, operationId);
  if (existingOp) return replayOrExecute(env, config, existingOp, requestHash, globalThis.fetch);

  const resolved = await resolveCreate(config, kind, create, fields, bodyText, globalThis.fetch);
  if (resolved.kind === 'existing') return resolved.response;
  const valid = validateContent(kind, resolved.path, resolved.desiredText);
  if (!valid.ok) throw new ApiError(400, 'invalid_content', valid.error);
  await insertPendingOperation(env, {
    opId: operationId,
    requestHash,
    action: 'create',
    path: resolved.path,
    baseSha: null,
    desiredText: resolved.desiredText,
  });
  const op = await findOperation(env, operationId);
  if (!op) throw new ApiError(500, 'internal_error', '保存操作记录没有写入成功');
  return executePendingOperation(env, config, op);
}

export async function handleContentDelete(request: Request, env: Env): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  const payload = await readJson(request);
  const kind = requireKind(payload.kind);
  if (typeof payload.path !== 'string') throw new ApiError(400, 'invalid_path', '缺少要删除的路径');
  const path = payload.path;
  if (path === 'content/bookshelf.md') {
    throw new ApiError(400, 'invalid_request', '书单文件不能整篇删除，请在书单编辑里增删条目');
  }
  if (!pathBelongsToKind(kind, path)) throw new ApiError(400, 'invalid_path', '路径与栏目不匹配');
  const sha = requireSha(payload.sha);
  const operationId = requireOperationId(payload.operationId);
  const requestHash = await hashValue({ action: 'delete', kind, path, sha });
  const config = githubConfig(env);
  const existingOp = await findOperation(env, operationId);
  if (existingOp) return replayOrExecute(env, config, existingOp, requestHash, globalThis.fetch);

  const remote = await getGitHubFile(config, path);
  if (!remote) {
    return json({ ok: true, kind, path, action: 'delete', deleted: true, committed: false, alreadyGone: true });
  }
  if (remote.sha !== sha) {
    return respondConflict(config, kind, path, 'delete', 'updated', remote);
  }
  await insertPendingOperation(env, {
    opId: operationId,
    requestHash,
    action: 'delete',
    path,
    baseSha: remote.sha,
    desiredText: null,
  });
  const op = await findOperation(env, operationId);
  if (!op) throw new ApiError(500, 'internal_error', '删除操作记录没有写入成功');
  return executePendingOperation(env, config, op);
}

export async function handleGetBookshelf(request: Request, env: Env): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'GET') throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  const config = githubConfig(env);
  const remote = await getGitHubFile(config, 'content/bookshelf.md');
  if (!remote) throw new ApiError(404, 'not_found', '找不到 content/bookshelf.md');
  return json({
    ok: true,
    path: 'content/bookshelf.md',
    sha: remote.sha,
    text: remote.text,
    groups: parseEditableBookshelf(remote.text),
  });
}

export async function handleBookshelfSave(request: Request, env: Env): Promise<Response> {
  await requireSession(request, env);
  if (request.method !== 'PUT') throw new ApiError(405, 'method_not_allowed', '该接口不支持这个请求方法');
  const payload = await readJson(request);
  const operationId = requireOperationId(payload.operationId);
  const sha = requireSha(payload.sha);
  const validated = validateShelfGroups(payload.groups);
  if (!validated.ok) throw new ApiError(400, 'invalid_bookshelf', validated.error);
  const requestHash = await hashValue({ action: 'bookshelf', sha, groups: validated.groups });
  const config = githubConfig(env);
  const existingOp = await findOperation(env, operationId);
  if (existingOp) return replayOrExecute(env, config, existingOp, requestHash, globalThis.fetch);
  const remote = await getGitHubFile(config, 'content/bookshelf.md');
  if (!remote) throw new ApiError(404, 'not_found', '找不到 content/bookshelf.md');
  if (remote.sha !== sha) {
    return respondConflict(config, 'bookshelf', 'content/bookshelf.md', 'update', 'updated', remote);
  }
  const desired = rebuildBookshelf(remote.text, validated.groups);
  if (desired === remote.text) {
    return json({
      ok: true,
      kind: 'bookshelf',
      path: 'content/bookshelf.md',
      action: 'update',
      sha: remote.sha,
      committed: false,
      commitMessage: null,
    });
  }
  const valid = validateContent('bookshelf', 'content/bookshelf.md', desired);
  if (!valid.ok) throw new ApiError(400, 'invalid_content', valid.error);
  await insertPendingOperation(env, {
    opId: operationId,
    requestHash,
    action: 'update',
    path: 'content/bookshelf.md',
    baseSha: remote.sha,
    desiredText: desired,
  });
  const op = await findOperation(env, operationId);
  if (!op) throw new ApiError(500, 'internal_error', '保存操作记录没有写入成功');
  return executePendingOperation(env, config, op);
}
