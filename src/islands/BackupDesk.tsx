import { useEffect, useState } from 'react';
import { ApiClientError, apiBase, apiRequest } from '../lib/api';

interface BackupListEntry {
  key: string;
  size: number;
  uploadedAt: string;
  date?: string;
  month?: string;
}

interface BackupLatestStatus {
  schemaVersion?: number;
  backupDate?: string;
  startedAt?: string;
  finishedAt?: string;
  ok?: boolean;
  failedStep?: string | null;
  error?: string | null;
  app?: {
    version?: string;
    commit?: string;
    tag?: string | null;
    d1Migrations?: string[];
    d1SchemaVersion?: number;
  };
  latest?: {
    content?: { key?: string; size?: number; fileCount?: number };
    d1?: { key?: string; size?: number };
    monthly?: {
      key?: string;
      size?: number;
      contentFileCount?: number;
      dataFileCount?: number;
    };
  };
}

interface BackupStatusResponse {
  ok: true;
  configured: boolean;
  serverTime: string;
  currentMonth: string;
  latest: BackupLatestStatus | null;
  monthlyDownload: {
    month: string;
    downloaded: boolean;
    downloadedAt: string | null;
  };
  retention: { contentDaily: number; d1Daily: number; monthly: number };
  backups: {
    contentDaily: BackupListEntry[];
    d1Daily: BackupListEntry[];
    monthly: BackupListEntry[];
  };
}

interface MeResponse {
  ok: true;
  authenticated: boolean;
  configured: boolean;
  expiresAt?: string;
}

interface AuthState {
  loading: boolean;
  authenticated: boolean;
  configured: boolean;
  error: string | null;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

function formatBytes(size: number | null | undefined): string {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

function shortCommit(commit: string | undefined): string {
  if (!commit || commit === 'unknown') return commit ?? '—';
  return commit.length > 12 ? commit.slice(0, 12) : commit;
}

export default function BackupDesk() {
  const [auth, setAuth] = useState<AuthState>({
    loading: true,
    authenticated: false,
    configured: true,
    error: null,
  });
  const [loginPassword, setLoginPassword] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [data, setData] = useState<BackupStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [downloading, setDownloading] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  const refreshAuth = async () => {
    setAuth((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const me = await apiRequest<MeResponse>('/api/auth/me');
      setAuth({
        loading: false,
        authenticated: me.authenticated,
        configured: me.configured,
        error: null,
      });
      if (!me.authenticated) setData(null);
    } catch (err) {
      setAuth({
        loading: false,
        authenticated: false,
        configured: true,
        error: err instanceof Error ? err.message : '无法连接保存服务',
      });
      setData(null);
    }
  };

  useEffect(() => {
    void refreshAuth();
    // 只在首次打开页面时检查会话；之后由登录 / 退出按钮更新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadStatus = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await apiRequest<BackupStatusResponse>('/api/backup/status');
      setData(result);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        setAuth((prev) => ({ ...prev, authenticated: false, error: err.message }));
        setData(null);
      } else {
        setLoadError(err instanceof Error ? err.message : '暂时无法读取备份状态');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (auth.authenticated) void loadStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.authenticated]);

  const submitLogin = async () => {
    if (!loginPassword || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      await apiRequest<{ ok: true; authenticated: boolean; expiresAt: string }>('/api/auth/login', {
        method: 'POST',
        body: { password: loginPassword },
      });
      setLoginPassword('');
      setLoginError(null);
      setLoadError(null);
      setDownloadError(null);
      setDownloadNotice(null);
      setAuth({ loading: false, authenticated: true, configured: true, error: null });
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setLoginBusy(false);
    }
  };

  const logout = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // 即使网络失败也清掉页面上的备份详情，避免停留在可见状态。
    } finally {
      setData(null);
      setLoadError(null);
      setDownloadError(null);
      setDownloadNotice(null);
      setAuth((prev) => ({ ...prev, authenticated: false, error: null }));
    }
  };

  const downloadBackup = async (item: BackupListEntry) => {
    if (downloading) return;
    setDownloading(item.key);
    setDownloadError(null);
    setDownloadNotice(null);
    try {
      let response: Response;
      try {
        response = await fetch(`${apiBase()}/api/backup/download?key=${encodeURIComponent(item.key)}`, {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
        });
      } catch {
        throw new Error('无法连接备份服务，请检查网络后重试');
      }
      if (!response.ok) {
        let message = `下载失败（HTTP ${response.status}）`;
        try {
          const payload = (await response.json()) as { error?: { message?: string } };
          if (payload?.error?.message) message = payload.error.message;
        } catch {
          // 响应不是 JSON 时保留 HTTP 状态提示。
        }
        if (response.status === 401) {
          setAuth((prev) => ({ ...prev, authenticated: false, error: message }));
          setData(null);
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') ?? '';
      const match = /filename="([^"]+)"/.exec(disposition);
      const filename = match?.[1] ?? item.key.split('/').pop() ?? 'backup.zip';
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
      const isMonthly = item.key.startsWith('monthly/');
      const isCurrentMonth = isMonthly && item.month === data?.currentMonth;
      setDownloadNotice(
        isCurrentMonth
          ? `已开始下载 ${filename}；本月下载标记已更新。`
          : isMonthly
            ? `已开始下载 ${filename}（${item.month}）；不计入本月（${data?.currentMonth ?? '—'}）下载标记。`
            : `已开始下载 ${filename}。`,
      );
      if (isMonthly) await loadStatus();
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : '下载失败，请稍后再试');
    } finally {
      setDownloading(null);
    }
  };

  const latest = data?.latest ?? null;
  const latestOk = latest ? latest.ok === true : false;

  const renderList = (
    title: string,
    hint: string,
    items: BackupListEntry[],
    labelFor: (item: BackupListEntry) => string,
    testId: string,
  ) => (
    <section className="rounded-card border border-line bg-surface px-5 pt-5 pb-3 shadow-card max-md:px-4" aria-label={title}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line-soft pb-3">
        <h2 className="text-[1.3rem]">{title}</h2>
        <p className="text-[0.76rem] text-muted">{hint}</p>
      </div>
      {items.length === 0 ? (
        <p className="py-4 text-[0.86rem] text-muted" data-testid={`${testId}-empty`}>
          暂无备份
        </p>
      ) : (
        <ul className="list-none p-0" data-testid={testId}>
          {items.map((item) => (
            <li
              key={item.key}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line-soft py-3 last:border-b-0 max-md:items-stretch"
              data-backup-key={item.key}
            >
              <div className="min-w-0 flex-1">
                <p className="font-mono text-[0.84rem] break-all text-ink">{labelFor(item)}</p>
                <p className="mt-[0.15rem] text-[0.74rem] leading-[1.7] text-muted">
                  {formatTime(item.uploadedAt)} · {formatBytes(item.size)}
                </p>
              </div>
              <button
                className="btn btn--outline btn--small min-h-11 shrink-0"
                type="button"
                onClick={() => void downloadBackup(item)}
                disabled={downloading !== null}
              >
                {downloading === item.key ? '下载中…' : '下载'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  return (
    <div className="pb-6">
      <header className="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-line-soft pb-4">
        <p className="max-w-[720px] text-[0.84rem] leading-[1.8] text-muted">
          备份列表、最近结果与下载都先经过管理员登录；正文只来自已提交的 <code className="font-mono">content/</code>，尚未提交的本机草稿不在备份里。恢复操作仍走 GitHub Actions 手动工作流。
        </p>
        {auth.authenticated && (
          <div className="flex flex-wrap gap-2">
            <button
              className="btn btn--outline min-h-11"
              type="button"
              onClick={() => void loadStatus()}
              disabled={loading}
            >
              {loading ? '刷新中…' : '刷新状态'}
            </button>
            <button className="btn btn--ghost min-h-11" type="button" onClick={() => void logout()}>
              退出此设备
            </button>
          </div>
        )}
      </header>

      {auth.loading && (
        <p className="rounded-card border border-line bg-surface p-4 text-[0.9rem] text-ink-soft" role="status">
          正在检查登录状态…
        </p>
      )}

      {!auth.loading && !auth.authenticated && (
        <section className="mx-auto max-w-[560px] rounded-card border border-line bg-surface p-5 shadow-card max-md:p-4">
          <h2 className="font-serif text-[1.5rem]">登录后查看数据与备份</h2>
          <p className="mt-1 text-[0.88rem] leading-[1.8] text-ink-soft">
            阅读页面保持公开；备份状态、备份列表和下载都必须先输入管理员口令。
          </p>
          {auth.error && (
            <p className="mt-3 rounded-[10px] border border-line bg-surface-soft px-3 py-2 text-[0.85rem] text-ink-soft" role="alert">
              {auth.error}
            </p>
          )}
          {!auth.configured && (
            <p className="mt-3 rounded-[10px] border border-line bg-surface-soft px-3 py-2 text-[0.85rem] text-ink-soft">
              保存服务尚未配置：请在构建时设置 <code className="font-mono">PUBLIC_API_BASE</code> 为 Worker 的地址。
            </p>
          )}
          <form
            className="mt-4 flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submitLogin();
            }}
          >
            <label className="flex flex-col gap-1 text-[0.82rem] font-semibold text-ink-soft">
              管理员口令
              <input
                className="min-h-11 rounded-[10px] border border-line bg-paper px-3 text-[0.95rem] text-ink outline-none focus:border-gold"
                type="password"
                autoComplete="current-password"
                value={loginPassword}
                onChange={(event) => setLoginPassword(event.target.value)}
              />
            </label>
            {loginError && (
              <p className="text-[0.85rem] text-ink-soft" role="alert">
                {loginError}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button className="btn btn--primary min-h-11" type="submit" disabled={loginBusy || !loginPassword}>
                {loginBusy ? '正在登录…' : '登录'}
              </button>
              <button className="btn btn--ghost min-h-11" type="button" onClick={() => void refreshAuth()}>
                重新连接
              </button>
            </div>
          </form>
        </section>
      )}

      {auth.authenticated && loading && !data && (
        <p className="rounded-card border border-line bg-surface p-4 text-[0.9rem] text-ink-soft" role="status">
          正在读取备份状态…
        </p>
      )}

      {auth.authenticated && !loading && loadError && !data && (
        <section className="rounded-card border border-line bg-surface p-5 shadow-card">
          <h2 className="font-serif text-[1.35rem]">暂时读不到备份状态</h2>
          <p className="mt-2 text-[0.9rem] text-ink-soft" role="alert">
            {loadError}
          </p>
          <button className="btn btn--primary mt-4 min-h-11" type="button" onClick={() => void loadStatus()}>
            重试读取
          </button>
        </section>
      )}

      {auth.authenticated && data && (
        <div className="flex flex-col gap-[0.9rem]">
          {loadError && (
            <p className="rounded-[12px] border border-line bg-surface-soft px-4 py-3 text-[0.86rem] text-ink-soft" role="alert">
              刷新失败：{loadError}（下面仍是上次读取的数据）
            </p>
          )}

          <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] gap-[0.9rem] max-tab:grid-cols-1">
            <section
              className={`rounded-card border bg-surface px-5 pt-5 pb-4 shadow-card max-md:px-4 ${
                latest && !latestOk ? 'border-danger-border' : 'border-line'
              }`}
              aria-label="最近一次备份结果"
              data-testid="backup-latest"
            >
              <p className="text-[0.72rem] leading-[1.5] font-bold tracking-[0.16em] text-gold-strong uppercase">最近一次备份</p>
              {!latest ? (
                <>
                  <h2 className="mt-1 text-[1.45rem]">还没有备份记录</h2>
                  <p className="mt-2 text-[0.86rem] leading-[1.8] text-ink-soft">
                    备份工作流尚未运行成功，或 R2 里还没有 <code className="font-mono">status/latest.json</code>。旧备份不会被当作成功结果。
                  </p>
                </>
              ) : latestOk ? (
                <>
                  <h2 className="mt-1 text-[1.45rem]">备份成功</h2>
                  <p className="mt-2 text-[0.86rem] leading-[1.8] text-ink-soft">
                    备份日期 {latest.backupDate ?? '—'} · 完成时间 {formatTime(latest.finishedAt)}
                  </p>
                  <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-line-soft pt-3 max-md:grid-cols-1">
                    <div>
                      <dt className="text-[0.7rem] text-muted">content 日备</dt>
                      <dd className="text-[0.82rem] break-words">
                        {latest.latest?.content?.fileCount ?? '—'} 个文件 · {formatBytes(latest.latest?.content?.size)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[0.7rem] text-muted">D1 日备</dt>
                      <dd className="text-[0.82rem] break-words">{formatBytes(latest.latest?.d1?.size)}</dd>
                    </div>
                    <div>
                      <dt className="text-[0.7rem] text-muted">月全量包</dt>
                      <dd className="text-[0.82rem] break-words">{formatBytes(latest.latest?.monthly?.size)}</dd>
                    </div>
                  </dl>
                </>
              ) : (
                <>
                  <h2 className="mt-1 text-[1.45rem]">备份失败</h2>
                  <p className="mt-2 text-[0.86rem] leading-[1.8] text-ink-soft" role="alert">
                    {latest.error || '工作流失败，未记录具体原因。'}
                  </p>
                  <p className="mt-1 text-[0.78rem] text-muted">
                    失败时间 {formatTime(latest.finishedAt)} · 失败阶段 {latest.failedStep || '未知'}；旧备份未被覆盖。
                  </p>
                </>
              )}
              {latest && (
                <p className="mt-3 border-t border-line-soft pt-3 font-mono text-[0.7rem] leading-[1.7] break-all text-faint">
                  schema v{latest.schemaVersion ?? '—'} · app {latest.app?.version ?? '—'} · commit{' '}
                  {shortCommit(latest.app?.commit)}
                  {latest.app?.tag ? ` · tag ${latest.app.tag}` : ''}
                  {typeof latest.app?.d1SchemaVersion === 'number'
                    ? ` · D1 migrations ${latest.app.d1SchemaVersion}`
                    : ''}
                </p>
              )}
            </section>

            <section
              className={`rounded-card border px-5 pt-5 pb-4 shadow-card max-md:px-4 ${
                data.monthlyDownload.downloaded ? 'border-line bg-surface' : 'border-gold-line bg-surface-gold'
              }`}
              aria-label="每月本机下载提示"
              data-testid="backup-monthly-reminder"
            >
              <p className="text-[0.72rem] leading-[1.5] font-bold tracking-[0.16em] text-gold-strong uppercase">
                每月本机下载
              </p>
              <h2 className="mt-1 text-[1.45rem]">
                {data.monthlyDownload.downloaded
                  ? `本月（${data.currentMonth}）已下载到本机`
                  : `本月（${data.currentMonth}）尚未下载到本机`}
              </h2>
              <p className="mt-2 text-[0.85rem] leading-[1.8] text-ink-soft">
                {data.monthlyDownload.downloaded
                  ? `上次下载时间：${formatTime(data.monthlyDownload.downloadedAt)}。到本机的副本不在 R2 的自动保留策略里，请自行保管。`
                  : 'R2 是同一云账号里的备份，不等于异地离线备份。建议每月下载一份月全量包到自己电脑。'}
              </p>
              {(() => {
                const current =
                  data.backups.monthly.find((item) => item.month === data.currentMonth) ??
                  data.backups.monthly[0];
                if (!current) return null;
                const isCurrent = current.month === data.currentMonth;
                return (
                  <button
                    className="btn btn--primary mt-4 min-h-11"
                    type="button"
                    onClick={() => void downloadBackup(current)}
                    disabled={downloading !== null}
                  >
                    {downloading === current.key
                      ? '下载中…'
                      : isCurrent
                        ? '下载本月全量包'
                        : `下载最近月全量包（${current.month}）`}
                  </button>
                );
              })()}
            </section>
          </div>

          {downloadError && (
            <p className="rounded-[12px] border border-line bg-surface-soft px-4 py-3 text-[0.86rem] text-ink-soft" role="alert">
              {downloadError}
            </p>
          )}
          {downloadNotice && (
            <p className="rounded-[12px] border border-line bg-surface-soft px-4 py-3 text-[0.86rem] text-ink-soft" role="status">
              {downloadNotice}
            </p>
          )}

          {renderList(
            '月全量恢复包',
            `保留最近 ${data.retention.monthly} 个月 · 含 content / 数据 / D1 导出`,
            data.backups.monthly,
            (item) => `monthly/full-${item.month}.zip`,
            'backup-list-monthly',
          )}
          {renderList(
            '每日内容备份',
            `保留最近 ${data.retention.contentDaily} 份 · content/ Markdown 与元数据`,
            data.backups.contentDaily,
            (item) => `daily/content/${item.date}.zip`,
            'backup-list-content',
          )}
          {renderList(
            '每日 D1 备份',
            `保留最近 ${data.retention.d1Daily} 份 · D1 SQL 导出`,
            data.backups.d1Daily,
            (item) => `daily/d1/${item.date}.sql`,
            'backup-list-d1',
          )}
        </div>
      )}
    </div>
  );
}
