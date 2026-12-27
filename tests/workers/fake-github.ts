// 测试用的内存 GitHub Contents / Git Trees API；行为覆盖本项目实际调用的接口。
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';

interface FakeFile {
  text: string;
  sha: string;
  updatedAt: string;
}

interface FakeCommit {
  path: string;
  message: string;
  sha: string;
  date: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface FakeDispatch {
  workflow: string;
  ref: string;
  inputs: Record<string, string>;
  token: string;
}

export class FakeGitHub {
  readonly owner = 'jasperwzm';
  readonly repo = 'stock-workbench';
  readonly branch = 'main';
  readonly files = new Map<string, FakeFile>();
  readonly commits: FakeCommit[] = [];
  readonly requests: Array<{ method: string; path: string }> = [];
  readonly dispatches: FakeDispatch[] = [];
  private clock = Date.UTC(2026, 11, 26, 8, 0, 0);
  failNextPut: 'conflict' | 'server' | null = null;
  failNextDispatch: 'server' | 'forbidden' | null = null;

  shaFor(text: string): string {
    return createHash('sha1').update(text).digest('hex');
  }

  private nextDate(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  seed(path: string, text: string): void {
    this.files.set(path, { text, sha: this.shaFor(text), updatedAt: this.nextDate() });
  }

  private recordCommit(path: string, message: string, text: string): FakeFile {
    const file = { text, sha: this.shaFor(text), updatedAt: this.nextDate() };
    this.files.set(path, file);
    this.commits.push({
      path,
      message,
      sha: createHash('sha1').update(`${path}:${message}:${this.clock}`).digest('hex'),
      date: file.updatedAt,
    });
    return file;
  }

  private directory(path: string): Array<Record<string, unknown>> {
    const prefix = path.replace(/\/+$/, '') + '/';
    const immediateFiles = new Map<string, FakeFile>();
    const dirs = new Map<string, string>();
    for (const [filePath, file] of this.files) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash < 0) immediateFiles.set(rest, file);
      else dirs.set(rest.slice(0, slash), `${prefix}${rest.slice(0, slash)}`);
    }
    if (immediateFiles.size === 0 && dirs.size === 0) return [];
    return [
      ...Array.from(dirs, ([name, p]) => ({ type: 'dir', name, path: p, sha: 'dir' })),
      ...Array.from(immediateFiles, ([name, file]) => ({
        type: 'file',
        name,
        path: `${prefix}${name}`,
        sha: file.sha,
        size: Buffer.byteLength(file.text),
      })),
    ];
  }

  async fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const pathname = url.pathname;
    const prefix = `/repos/${this.owner}/${this.repo}`;
    if (!pathname.startsWith(prefix)) return json({ message: 'not found' }, 404);
    const rest = pathname.slice(prefix.length);
    this.requests.push({ method, path: rest });

    if (rest.startsWith('/contents/')) {
      const repoPath = rest
        .slice('/contents/'.length)
        .split('/')
        .map((part) => decodeURIComponent(part))
        .join('/');
      const headers = new Headers(init.headers);
      if (headers.get('authorization') !== 'Bearer test-token') {
        return json({ message: 'bad credentials' }, 401);
      }
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
      if (method === 'GET') {
        const file = this.files.get(repoPath);
        if (file) {
          return json({
            type: 'file',
            path: repoPath,
            name: repoPath.split('/').pop(),
            sha: file.sha,
            encoding: 'base64',
            content: Buffer.from(file.text, 'utf8').toString('base64'),
          });
        }
        const dir = this.directory(repoPath);
        if (dir.length > 0) return json(dir);
        return json({ message: 'Not Found' }, 404);
      }
      if (method === 'PUT') {
        if (!body.message || typeof body.content !== 'string') return json({ message: 'bad request' }, 422);
        if (this.failNextPut) {
          const mode = this.failNextPut;
          this.failNextPut = null;
          if (mode === 'server') return json({ message: 'boom' }, 500);
        }
        const text = Buffer.from(body.content, 'base64').toString('utf8');
        const existing = this.files.get(repoPath);
        if (existing) {
          if (!body.sha) return json({ message: 'sha required' }, 422);
          if (body.sha !== existing.sha) return json({ message: 'sha does not match' }, 409);
          const file = this.recordCommit(repoPath, body.message, text);
          return json({ content: { sha: file.sha, path: repoPath }, commit: { sha: `c-${file.sha}` } }, 200);
        }
        if (body.sha) return json({ message: 'not found' }, 404);
        const file = this.recordCommit(repoPath, body.message, text);
        return json({ content: { sha: file.sha, path: repoPath }, commit: { sha: `c-${file.sha}` } }, 201);
      }
      if (method === 'DELETE') {
        const existing = this.files.get(repoPath);
        if (!existing) return json({ message: 'Not Found' }, 404);
        if (!body.sha) return json({ message: 'sha required' }, 422);
        if (body.sha !== existing.sha) return json({ message: 'sha does not match' }, 409);
        this.files.delete(repoPath);
        this.commits.push({
          path: repoPath,
          message: body.message,
          sha: createHash('sha1').update(`delete:${repoPath}:${this.clock}`).digest('hex'),
          date: this.nextDate(),
        });
        return json({ content: null });
      }
      return json({ message: 'method not allowed' }, 405);
    }

    if (rest.startsWith('/git/trees/')) {
      const tree: Array<{ path: string; type: string; sha: string }> = [];
      for (const [filePath, file] of this.files) {
        tree.push({ path: filePath, type: 'blob', sha: file.sha });
      }
      // 补充目录项，让调用方看到与 GitHub 相似的树。
      const dirs = new Set<string>();
      for (const [filePath] of this.files) {
        const parts = filePath.split('/');
        for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
      }
      for (const d of dirs) tree.push({ path: d, type: 'tree', sha: `tree-${d}` });
      return json({ tree, truncated: false });
    }

    if (rest.startsWith('/commits')) {
      const target = url.searchParams.get('path');
      const matching = this.commits.filter((commit) => !target || commit.path === target);
      if (matching.length > 0) {
        const last = matching[matching.length - 1];
        return json([{ commit: { committer: { date: last.date } } }]);
      }
      // 预置文件（seed）没有写入 commits 数组，但仍像仓库文件一样有最后提交时间。
      const seeded = target ? this.files.get(target) : undefined;
      return json(seeded ? [{ commit: { committer: { date: seeded.updatedAt } } }] : []);
    }

    if (rest.startsWith('/actions/workflows/')) {
      const match = /^\/actions\/workflows\/([^/]+)\/dispatches$/.exec(rest);
      if (!match) return json({ message: 'not found' }, 404);
      if (method !== 'POST') return json({ message: 'method not allowed' }, 405);
      const headers = new Headers(init.headers);
      const auth = headers.get('authorization') ?? '';
      if (auth !== 'Bearer test-token' && auth !== 'Bearer test-dispatch-token') {
        return json({ message: 'bad credentials' }, 401);
      }
      if (this.failNextDispatch) {
        const mode = this.failNextDispatch;
        this.failNextDispatch = null;
        return json({ message: mode === 'forbidden' ? 'forbidden' : 'boom' }, mode === 'forbidden' ? 403 : 500);
      }
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const inputs =
        body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
          ? (body.inputs as Record<string, string>)
          : {};
      this.dispatches.push({
        workflow: decodeURIComponent(match[1]),
        ref: String(body.ref ?? ''),
        inputs,
        token: auth.replace(/^Bearer\s+/i, ''),
      });
      return new Response(null, { status: 204 });
    }

    return json({ message: 'not found', rest }, 404);
  }

  handler = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => this.fetch(input, init);
}
