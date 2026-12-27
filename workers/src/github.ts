import type { Env } from './env';

export interface GitHubConfig {
  owner: string;
  repo: string;
  branch: string;
  token: string;
}

export interface GitHubFile {
  path: string;
  sha: string;
  text: string;
}

export interface GitHubDirEntry {
  name: string;
  path: string;
  sha: string;
  type: string;
}

export class GitHubError extends Error {
  status: number;
  responseText: string;

  constructor(status: number, message: string, responseText = '') {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.responseText = responseText;
  }
}

export function githubConfig(env: Env): GitHubConfig {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    throw new GitHubError(503, 'GitHub 写令牌或仓库信息尚未配置');
  }
  return {
    owner: env.GITHUB_OWNER,
    repo: env.GITHUB_REPO,
    branch: env.GITHUB_BRANCH || 'main',
    token: env.GITHUB_TOKEN,
  };
}

/** 盘后 Cron 派发专用凭据：优先 GITHUB_DISPATCH_TOKEN（仅 Actions 写），未单独配置时退回 GITHUB_TOKEN。 */
export function githubDispatchConfig(env: Env): GitHubConfig {
  const token = env.GITHUB_DISPATCH_TOKEN || env.GITHUB_TOKEN;
  if (!token || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    throw new GitHubError(503, 'GitHub 工作流派发令牌或仓库信息尚未配置');
  }
  return {
    owner: env.GITHUB_OWNER,
    repo: env.GITHUB_REPO,
    branch: env.GITHUB_BRANCH || 'main',
    token,
  };
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUtf8(base64: string): string {
  const binary = atob(base64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function contentUrl(config: GitHubConfig, path: string): string {
  const encoded = path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(
    config.repo,
  )}/contents/${encoded}`;
}

async function request(
  config: GitHubConfig,
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'stock-workbench-worker',
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (error) {
    throw new GitHubError(502, `无法连接 GitHub：${error instanceof Error ? error.message : '未知错误'}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GitHubError(res.status, `GitHub 返回 ${res.status}`, text);
  }
  return res;
}

export async function getGitHubFile(
  config: GitHubConfig,
  path: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<GitHubFile | null> {
  const url = `${contentUrl(config, path)}?ref=${encodeURIComponent(config.branch)}`;
  let res: Response;
  try {
    res = await request(config, url, { method: 'GET' }, fetchImpl);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
  const json = (await res.json()) as {
    type?: string;
    sha?: string;
    content?: string;
    encoding?: string;
  };
  if (Array.isArray(json)) throw new GitHubError(500, '目标路径是目录，不是文件');
  if (json.type !== 'file' || typeof json.sha !== 'string') return null;
  if (json.encoding !== 'base64' || typeof json.content !== 'string') {
    throw new GitHubError(500, 'GitHub 没有返回可读取的文件内容');
  }
  return { path, sha: json.sha, text: base64ToUtf8(json.content) };
}

export async function listGitHubDirectory(
  config: GitHubConfig,
  path: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<GitHubDirEntry[]> {
  const url = `${contentUrl(config, path)}?ref=${encodeURIComponent(config.branch)}`;
  let res: Response;
  try {
    res = await request(config, url, { method: 'GET' }, fetchImpl);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return [];
    throw error;
  }
  const json = (await res.json()) as unknown;
  if (!Array.isArray(json)) return [];
  return json.map((entry) => {
    const item = entry as { name?: string; path?: string; sha?: string; type?: string };
    return {
      name: String(item.name ?? ''),
      path: String(item.path ?? ''),
      sha: String(item.sha ?? ''),
      type: String(item.type ?? ''),
    };
  });
}

/** 一次请求拿全仓库 content/ 下的 Markdown 路径，给写作台判断当天是否已有复盘等。 */
export async function listContentPaths(
  config: GitHubConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string[]> {
  const url = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(
    config.repo,
  )}/git/trees/${encodeURIComponent(config.branch)}?recursive=1`;
  const res = await request(config, url, { method: 'GET' }, fetchImpl);
  const json = (await res.json()) as {
    tree?: Array<{ path?: string; type?: string }>;
    truncated?: boolean;
  };
  return (json.tree ?? [])
    .filter(
      (entry) =>
        entry.type === 'blob' &&
        typeof entry.path === 'string' &&
        entry.path.startsWith('content/') &&
        entry.path.endsWith('.md'),
    )
    .map((entry) => entry.path as string);
}

export interface PutResult {
  sha: string;
}

export async function putGitHubFile(
  config: GitHubConfig,
  path: string,
  text: string,
  message: string,
  sha?: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<PutResult> {
  const body: Record<string, string> = {
    message,
    content: utf8ToBase64(text),
    branch: config.branch,
  };
  if (sha) body.sha = sha;
  const res = await request(
    config,
    contentUrl(config, path),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    fetchImpl,
  );
  const json = (await res.json()) as { content?: { sha?: string } };
  if (!json.content?.sha) throw new GitHubError(502, 'GitHub 没有返回新的文件版本号');
  return { sha: json.content.sha };
}

export async function deleteGitHubFile(
  config: GitHubConfig,
  path: string,
  sha: string,
  message: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  await request(
    config,
    contentUrl(config, path),
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, sha, branch: config.branch }),
    },
    fetchImpl,
  );
}

export async function lastCommitDate(
  config: GitHubConfig,
  path: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string | null> {
  try {
    const url = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(
      config.repo,
    )}/commits?path=${encodeURIComponent(path)}&per_page=1&sha=${encodeURIComponent(config.branch)}`;
    const res = await request(config, url, { method: 'GET' }, fetchImpl);
    const list = (await res.json()) as Array<{ commit?: { committer?: { date?: string } } }>;
    return list[0]?.commit?.committer?.date ?? null;
  } catch {
    return null;
  }
}

/** 手动/计划触发 Actions workflow_dispatch（2C 的 Cron 会用到）。 */
export async function dispatchWorkflow(
  config: GitHubConfig,
  workflowFile: string,
  inputs: Record<string, string> = {},
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  const url = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(
    config.repo,
  )}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
  await request(
    config,
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: config.branch, inputs }),
    },
    fetchImpl,
  );
}
