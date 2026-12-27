import { useEffect, useRef, useState } from 'react';
import { ApiClientError, apiRequest } from '../lib/api';
import {
  SHELF_STATUSES,
  parseEditableBookshelf,
  validateShelfGroups,
  type ShelfGroupEdit,
  type ShelfItemEdit,
  type ShelfStatus,
} from '../lib/bookshelf-edit';
import { withBase } from '../lib/path';

const AUTOSAVE_MS = 30_000;
const DRAFT_KEY = 'stock-workbench:draft:v1:bookshelf';
const COPIES_KEY = 'stock-workbench:bookshelf-copies:v1';
const MAX_COPIES = 12;

interface BookshelfResponse {
  ok: true;
  path: string;
  sha: string;
  groups: ShelfGroupEdit[];
}

interface SaveResponse {
  ok: true;
  path: string;
  sha?: string;
  committed?: boolean;
}

interface ConflictInfo {
  kind: string;
  path: string;
  action: 'create' | 'update' | 'delete';
  reason: 'updated' | 'deleted' | 'exists';
  sha: string | null;
  text: string | null;
  remoteUpdatedAt: string | null;
}

interface ShelfDraft {
  v: 1;
  sha: string | null;
  groups: ShelfGroupEdit[];
  pending: { key: string; opId: string } | null;
  updatedAt: number;
}

interface ShelfCopy {
  id: string;
  savedAt: number;
  sha: string | null;
  groups: ShelfGroupEdit[];
}

interface AuthState {
  loading: boolean;
  authenticated: boolean;
  configured: boolean;
  error: string | null;
}

function emptyGroups(): ShelfGroupEdit[] {
  return SHELF_STATUSES.map((status) => ({ status, items: [] }));
}

function canonical(groups: ShelfGroupEdit[]): ShelfGroupEdit[] | null {
  const validated = validateShelfGroups(groups);
  return validated.ok ? validated.groups : null;
}

function groupsSignature(groups: ShelfGroupEdit[]): string {
  return JSON.stringify(groups);
}

/** 读本机草稿用：允许尚未填书名的空行（保存前再由 validateShelfGroups 校验）。 */
function looseGroups(input: unknown): ShelfGroupEdit[] | null {
  if (!Array.isArray(input)) return null;
  const byStatus = new Map<ShelfStatus, ShelfItemEdit[]>();
  for (const raw of input) {
    if (typeof raw !== 'object' || raw === null) return null;
    const group = raw as Record<string, unknown>;
    if (typeof group.status !== 'string' || !(SHELF_STATUSES as readonly string[]).includes(group.status)) {
      return null;
    }
    if (!Array.isArray(group.items)) return null;
    const items: ShelfItemEdit[] = [];
    for (const rawItem of group.items) {
      if (typeof rawItem !== 'object' || rawItem === null) return null;
      const item = rawItem as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === 'string' ? v : '');
      items.push({
        title: str(item.title),
        author: str(item.author),
        noteTarget: str(item.noteTarget),
        noteLabel: str(item.noteLabel),
      });
    }
    byStatus.set(group.status as ShelfStatus, items);
  }
  return SHELF_STATUSES.map((status) => ({ status, items: byStatus.get(status) ?? [] }));
}

function makeOpId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

function formatLocal(ts: number | null | undefined): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

function formatRemote(iso: string | null): string {
  if (!iso) return '未知（无法取得远端提交时间）';
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : iso;
}

function parseDraft(raw: string | null): ShelfDraft | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const d = value as Record<string, unknown>;
    if (d.v !== 1 || !Array.isArray(d.groups)) return null;
    const normalized = looseGroups(d.groups);
    if (!normalized) return null;
    const pendingRaw = d.pending as Record<string, unknown> | null | undefined;
    return {
      v: 1,
      sha: typeof d.sha === 'string' ? d.sha : null,
      groups: normalized,
      pending:
        pendingRaw && typeof pendingRaw.key === 'string' && typeof pendingRaw.opId === 'string'
          ? { key: pendingRaw.key, opId: pendingRaw.opId }
          : null,
      updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export default function BookshelfDesk() {
  const [auth, setAuthState] = useState<AuthState>({
    loading: true,
    authenticated: false,
    configured: true,
    error: null,
  });
  const authRef = useRef(auth);
  const applyAuth = (next: AuthState) => {
    authRef.current = next;
    setAuthState(next);
  };
  const [loginPassword, setLoginPassword] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);
  const loadingRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [groups, setGroupsState] = useState<ShelfGroupEdit[]>(emptyGroups());
  const groupsRef = useRef<ShelfGroupEdit[]>(groups);
  const [sha, setShaState] = useState<string | null>(null);
  const shaRef = useRef<string | null>(null);
  const [savedJson, setSavedJsonState] = useState<string>('');
  const savedJsonRef = useRef<string>('');
  const [pending, setPendingState] = useState<{ key: string; opId: string } | null>(null);
  const pendingRef = useRef<{ key: string; opId: string } | null>(null);
  const [draftUpdatedAt, setDraftUpdatedAt] = useState<number | null>(null);

  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const applySaving = (value: boolean) => {
    savingRef.current = value;
    setSaving(value);
  };
  const queuedRef = useRef(false);
  const [autoBlocked, setAutoBlockedState] = useState(false);
  const autoBlockedRef = useRef(false);
  const applyAutoBlocked = (value: boolean) => {
    autoBlockedRef.current = value;
    setAutoBlockedState(value);
  };

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [storageOk, setStorageOk] = useState(true);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);

  const [conflict, setConflictState] = useState<ConflictInfo | null>(null);
  const conflictRef = useRef<ConflictInfo | null>(null);
  const applyConflict = (value: ConflictInfo | null) => {
    conflictRef.current = value;
    setConflictState(value);
  };
  const [conflictOpen, setConflictOpen] = useState(false);
  const [overwriteArmed, setOverwriteArmed] = useState(false);

  const [copies, setCopies] = useState<ShelfCopy[]>([]);
  const [noteTargets, setNoteTargets] = useState<string[]>([]);
  const saveRef = useRef<(reason: string, options?: { shaOverride?: string; keepalive?: boolean }) => Promise<void>>(
    async () => {},
  );

  const storage = (): Storage | null => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  };
  const dirty = loaded && groupsSignature(groups) !== savedJson;
  const shelfValidation = validateShelfGroups(groups);

  const applyGroups = (next: ShelfGroupEdit[]) => {
    groupsRef.current = next;
    setGroupsState(next);
  };
  const applySha = (next: string | null) => {
    shaRef.current = next;
    setShaState(next);
  };
  const applySavedJson = (next: string) => {
    savedJsonRef.current = next;
    setSavedJsonState(next);
  };
  const applyPending = (next: { key: string; opId: string } | null) => {
    pendingRef.current = next;
    setPendingState(next);
  };
  const clearConflict = () => {
    applyConflict(null);
    setConflictOpen(false);
    setOverwriteArmed(false);
  };
  const markChanged = () => {
    applyAutoBlocked(false);
    setError(null);
  };

  const persistDraft = (): void => {
    const st = storage();
    if (!st) {
      setStorageOk(false);
      return;
    }
    const d: ShelfDraft = {
      v: 1,
      sha: shaRef.current,
      groups: groupsRef.current,
      pending: pendingRef.current,
      updatedAt: Date.now(),
    };
    try {
      st.setItem(DRAFT_KEY, JSON.stringify(d));
      setStorageOk(true);
      setDraftUpdatedAt(d.updatedAt);
    } catch {
      setStorageOk(false);
    }
  };

  const removeDraft = () => {
    const st = storage();
    if (!st) return;
    try {
      st.removeItem(DRAFT_KEY);
    } catch {
      // ignore
    }
  };

  const writeLocalCopy = () => {
    const st = storage();
    if (!st) return;
    try {
      const list = parseCopies(st.getItem(COPIES_KEY));
      const copy: ShelfCopy = {
        id: `shelf-copy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        savedAt: Date.now(),
        sha: shaRef.current,
        groups: groupsRef.current,
      };
      st.setItem(COPIES_KEY, JSON.stringify([copy, ...list].slice(0, MAX_COPIES)));
      setCopies(parseCopies(st.getItem(COPIES_KEY)));
    } catch {
      setStorageOk(false);
    }
  };

  const parseCopies = (raw: string | null): ShelfCopy[] => {
    if (!raw) return [];
    try {
      const value = JSON.parse(raw) as unknown;
      if (!Array.isArray(value)) return [];
      return value.filter(
        (item): item is ShelfCopy =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as ShelfCopy).id === 'string' &&
          typeof (item as ShelfCopy).savedAt === 'number' &&
          Array.isArray((item as ShelfCopy).groups) &&
          looseGroups((item as ShelfCopy).groups) !== null,
      );
    } catch {
      return [];
    }
  };

  const loadBookshelf = async (): Promise<void> => {
    if (loadingRef.current || loadedRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await apiRequest<BookshelfResponse>('/api/bookshelf');
      const serverGroups = canonical(res.groups) ?? emptyGroups();
      const serverJson = groupsSignature(serverGroups);
      const st = storage();
      const draft = st ? parseDraft(st.getItem(DRAFT_KEY)) : null;
      let nextGroups = serverGroups;
      let nextSha = res.sha;
      let nextSavedJson = serverJson;
      let nextPending: { key: string; opId: string } | null = null;
      let noticeText: string | null = null;
      let updatedAt: number | null = null;
      if (draft) {
        const draftJson = groupsSignature(draft.groups);
        if (draftJson === serverJson) {
          removeDraft();
        } else {
          nextGroups = draft.groups;
          nextSha = draft.sha ?? res.sha;
          nextPending = draft.pending;
          updatedAt = draft.updatedAt;
          if (draft.sha !== res.sha) {
            noticeText = '本机书单草稿基于较早的版本；保存时若远端有变化，会先进入冲突。';
          }
        }
      }
      applyGroups(nextGroups);
      applySha(nextSha);
      applySavedJson(nextSavedJson);
      applyPending(nextPending);
      setDraftUpdatedAt(updatedAt);
      setDraftNotice(noticeText);
      setLoaded(true);
      loadedRef.current = true;
      setStorageOk(true);
      setCopies(st ? parseCopies(st.getItem(COPIES_KEY)) : []);
      void loadNoteTargets();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        applyAuth({ ...authRef.current, authenticated: false, error: err.message });
      } else {
        setLoadError(err instanceof Error ? err.message : '无法读取书单');
      }
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  };

  const loadNoteTargets = async (): Promise<void> => {
    try {
      const catalog = await apiRequest<{ ok: true; paths: string[] }>('/api/content/catalog');
      setNoteTargets(
        catalog.paths
          .filter((path) => path.startsWith('content/notes/'))
          .map((path) => `./${path.slice('content/'.length)}`)
          .sort((a, b) => a.localeCompare(b, 'zh-CN')),
      );
    } catch {
      // 只是链接候选，拿不到也能手动填。
    }
  };

  const saveNow = async (
    reason: string,
    options?: { shaOverride?: string; keepalive?: boolean },
  ): Promise<void> => {
    if (!authRef.current.authenticated) return;
    if (!loadedRef.current) return;
    if (conflictRef.current) {
      if (reason === 'manual' || reason === 'auto') setConflictOpen(true);
      return;
    }
    if (savingRef.current) {
      queuedRef.current = true;
      return;
    }
    const validated = validateShelfGroups(groupsRef.current);
    if (!validated.ok) {
      setError(validated.error);
      applyAutoBlocked(true);
      return;
    }
    const normalizedGroups = validated.groups;
    const baseSha = options?.shaOverride ?? shaRef.current;
    if (!baseSha) {
      setError('缺少书单文件版本号，请先重新读取书单。');
      applyAutoBlocked(true);
      return;
    }
    const key = JSON.stringify({ groups: normalizedGroups, sha: baseSha });
    const opId = pendingRef.current && pendingRef.current.key === key ? pendingRef.current.opId : makeOpId();
    const snapshotJson = groupsSignature(normalizedGroups);
    applySaving(true);
    setError(null);
    setNotice(null);
    applyAutoBlocked(false);
    queuedRef.current = false;
    applyPending({ key, opId });

    try {
      const res = await apiRequest<SaveResponse>('/api/bookshelf', {
        method: 'PUT',
        body: { groups: normalizedGroups, sha: baseSha, operationId: opId },
        keepalive: options?.keepalive,
      });
      const latestGroups = groupsRef.current;
      const latestJson = groupsSignature(latestGroups);
      applySha(res.sha ?? baseSha);
      applySavedJson(snapshotJson);
      applyPending(null);
      if (latestJson === snapshotJson) {
        applyGroups(normalizedGroups);
        removeDraft();
      } else {
        persistDraft();
      }
      setLastSavedAt(Date.now());
      setDraftNotice(null);
      setNotice('已保存到仓库，站点发布通常需要几分钟。');
    } catch (err) {
      if (err instanceof ApiClientError && (err.code === 'conflict' || err.code === 'exists')) {
        const payload = err.payload as { conflict?: ConflictInfo } | null;
        if (payload?.conflict) {
          applyPending(null);
          applyConflict(payload.conflict);
          setConflictOpen(true);
          setOverwriteArmed(false);
          applyAutoBlocked(true);
          setError(null);
        } else {
          setError(err.message);
          applyAutoBlocked(true);
        }
      } else if (err instanceof ApiClientError && err.status === 401) {
        applyAuth({ ...authRef.current, authenticated: false, error: err.message });
        setError(err.message);
        applyAutoBlocked(true);
      } else {
        setError(err instanceof Error ? err.message : '保存失败；本机草稿还在。');
        applyAutoBlocked(true);
      }
    } finally {
      applySaving(false);
      if (queuedRef.current && !savingRef.current && !conflictRef.current) {
        queuedRef.current = false;
        window.setTimeout(() => void saveRef.current('queue'), 0);
      }
    }
  };

  const updateItem = (status: ShelfStatus, index: number, patch: Partial<ShelfItemEdit>) => {
    const next = groupsRef.current.map((group) =>
      group.status !== status
        ? group
        : {
            ...group,
            items: group.items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
          },
    );
    markChanged();
    applyGroups(next);
  };

  const addItem = (status: ShelfStatus) => {
    const next = groupsRef.current.map((group) =>
      group.status === status
        ? {
            ...group,
            items: [...group.items, { title: '', author: '', noteTarget: '', noteLabel: '' }],
          }
        : group,
    );
    markChanged();
    applyGroups(next);
  };

  const removeItem = (status: ShelfStatus, index: number) => {
    const next = groupsRef.current.map((group) =>
      group.status === status
        ? { ...group, items: group.items.filter((_, i) => i !== index) }
        : group,
    );
    markChanged();
    applyGroups(next);
  };

  const moveItem = (from: ShelfStatus, index: number, to: ShelfStatus) => {
    if (from === to) return;
    const item = groupsRef.current.find((g) => g.status === from)?.items[index];
    if (!item) return;
    const next = groupsRef.current.map((group) => {
      if (group.status === from) return { ...group, items: group.items.filter((_, i) => i !== index) };
      if (group.status === to) return { ...group, items: [...group.items, item] };
      return group;
    });
    markChanged();
    applyGroups(next);
  };

  const addShelfCopyFromCurrent = () => {
    writeLocalCopy();
    setNotice('已把当前书单另存为本机副本。');
  };

  const resolveOverwrite = async () => {
    const c = conflictRef.current;
    if (!c) return;
    setOverwriteArmed(false);
    if (!c.sha) {
      setError('远端书单文件不在了；请载入远端版本，或刷新后重试。');
      setConflictOpen(true);
      return;
    }
    const nextSha = c.sha;
    clearConflict();
    applyAutoBlocked(false);
    applySha(nextSha);
    applyPending(null);
    await saveNow('overwrite', { shaOverride: nextSha });
  };

  const resolveLoadRemote = () => {
    const c = conflictRef.current;
    if (!c) return;
    writeLocalCopy();
    if (!c.text) {
      setError('远端书单没有返回正文；当前本机内容已另存为副本。');
      setConflictOpen(false);
      return;
    }
    const remoteGroups = canonical(parseEditableBookshelf(c.text)) ?? emptyGroups();
    applyGroups(remoteGroups);
    applySha(c.sha);
    applySavedJson(groupsSignature(remoteGroups));
    applyPending(null);
    removeDraft();
    clearConflict();
    applyAutoBlocked(false);
    setError(null);
    setNotice('已载入远端书单；本机改动已另存为副本，可在页面下方找回。');
    setDraftNotice(null);
  };

  const loadCopy = (copy: ShelfCopy) => {
    const normalized = looseGroups(copy.groups);
    if (!normalized) return;
    applyGroups(normalized);
    applySha(copy.sha);
    applySavedJson(groupsSignature(normalized));
    applyPending(null);
    clearConflict();
    applyAutoBlocked(false);
    setError(null);
    setNotice('已载入本机副本。它是较早的版本；保存时若远端有变化会先提示冲突。');
  };

  const refreshAuth = async (): Promise<void> => {
    applyAuth({ ...authRef.current, loading: true, error: null });
    try {
      const me = await apiRequest<{ ok: true; authenticated: boolean; configured: boolean }>('/api/auth/me');
      applyAuth({ loading: false, authenticated: me.authenticated, configured: me.configured, error: null });
    } catch (err) {
      applyAuth({
        loading: false,
        authenticated: false,
        configured: true,
        error: err instanceof Error ? err.message : '无法连接保存服务',
      });
    }
  };

  const submitLogin = async () => {
    if (!loginPassword || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      await apiRequest('/api/auth/login', { method: 'POST', body: { password: loginPassword } });
      setLoginPassword('');
      applyAuth({ loading: false, authenticated: true, configured: true, error: null });
      if (loadedRef.current) applyAutoBlocked(false);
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
      // ignore
    }
    applyAuth({ loading: false, authenticated: false, configured: true, error: null });
    setNotice('已退出此设备。本机草稿仍保留，重新登录后可继续。');
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const st = storage();
      if (st) setCopies(parseCopies(st.getItem(COPIES_KEY)));
      try {
        const me = await apiRequest<{ ok: true; authenticated: boolean; configured: boolean }>(
          '/api/auth/me',
        );
        if (cancelled) return;
        applyAuth({ loading: false, authenticated: me.authenticated, configured: me.configured, error: null });
      } catch (err) {
        if (cancelled) return;
        applyAuth({
          loading: false,
          authenticated: false,
          configured: true,
          error: err instanceof Error ? err.message : '无法连接保存服务',
        });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (auth.authenticated && !loadedRef.current && !loadingRef.current) void loadBookshelf();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.authenticated]);

  useEffect(() => {
    if (!loaded) return;
    if (dirty || pending) {
      const st = storage();
      if (!st) {
        setStorageOk(false);
        return;
      }
      try {
        st.setItem(
          DRAFT_KEY,
          JSON.stringify({
            v: 1,
            sha: shaRef.current,
            groups: groupsRef.current,
            pending: pendingRef.current,
            updatedAt: Date.now(),
          } satisfies ShelfDraft),
        );
        setStorageOk(true);
        setDraftUpdatedAt(Date.now());
      } catch {
        setStorageOk(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, sha, pending, loaded, dirty]);

  useEffect(() => {
    if (!loaded || !auth.authenticated || !dirty || saving || conflict || autoBlocked) return;
    const timer = window.setTimeout(() => void saveRef.current('auto'), AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [loaded, auth.authenticated, dirty, saving, conflict, autoBlocked, groups]);

  useEffect(() => {
    const maybeSave = () => {
      if (!loadedRef.current || !authRef.current.authenticated || conflictRef.current || savingRef.current) return;
      if (groupsSignature(groupsRef.current) === savedJsonRef.current) return;
      void saveRef.current('visibility', { keepalive: true });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') maybeSave();
    };
    const onPageHide = () => maybeSave();
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!loadedRef.current) return;
      if (groupsSignature(groupsRef.current) !== savedJsonRef.current || savingRef.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    const onOnline = () => {
      if (autoBlockedRef.current) {
        applyAutoBlocked(false);
        setNotice('网络已恢复，将自动重试保存。');
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  saveRef.current = saveNow;

  const statusText = (() => {
    if (!loaded) return '';
    if (saving) return '正在保存书单…';
    if (conflict) return '有未处理的书单冲突，自动保存已暂停';
    if (dirty) return `草稿仅本机${lastSavedAt ? `（上次保存 ${formatLocal(lastSavedAt)}）` : ''}`;
    if (lastSavedAt) return `已保存到仓库 · ${formatLocal(lastSavedAt)} · 站点发布通常需要几分钟`;
    return '已载入仓库当前书单';
  })();

  return (
    <div className="wrap pt-8 max-md:pt-5">
      <nav className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.8rem] text-muted" aria-label="面包屑">
        <a className="text-muted no-underline hover:text-accent-strong" href={withBase('/')}>
          首页
        </a>
        <span aria-hidden="true">/</span>
        <a className="text-muted no-underline hover:text-accent-strong" href={withBase('/bookshelf/')}>
          书单
        </a>
        <span aria-hidden="true">/</span>
        <span className="text-ink">编辑书单</span>
      </nav>
      <header className="mb-5 flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div>
          <p className="flex items-center gap-[0.5rem] text-[0.74rem] leading-[1.5] font-semibold tracking-[0.02em] text-accent-strong">
            <span className="inline-block h-[2px] w-4 bg-ink" aria-hidden="true"></span>
            写作台
          </p>
          <h1 className="mt-1 mb-1 font-sans text-[clamp(1.9rem,4.6vw,2.5rem)] leading-tight font-semibold">编辑书单</h1>
          <p className="max-w-[720px] text-[0.82rem] leading-[1.75] text-muted">
            保存时只重建「在读、想读、已读」三组列表条目，开头说明与其它章节原样保留。书单文件本身不能整篇删除；这里也不自动改读书笔记的文件。
          </p>
          <p className="mt-1 font-mono text-[0.74rem] text-faint">content/bookshelf.md</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a className="btn btn--outline min-h-11" href={withBase('/bookshelf/')}>
            返回书单
          </a>
          {auth.authenticated && (
            <button className="btn btn--ghost min-h-11" type="button" onClick={() => void logout()}>
              退出此设备
            </button>
          )}
        </div>
      </header>

      {auth.loading && !loaded && (
        <p className="rounded-card border border-line bg-surface p-4 text-[0.9rem] text-ink-soft" role="status">
          正在检查登录状态…
        </p>
      )}

      {!auth.loading && !auth.authenticated && !loaded && (
        <section className="mx-auto max-w-[560px] rounded-card border border-line bg-surface p-5 max-md:p-4">
          <h2 className="font-sans text-[1.5rem]">登录后编辑书单</h2>
          <p className="mt-1 text-[0.88rem] leading-[1.8] text-ink-soft">
            阅读书单保持公开；写入书单需要管理员口令。退出后本机草稿仍在，云端写入停止。
          </p>
          {auth.error && (
            <p className="mt-3 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.85rem] text-ink-soft" role="alert">
              {auth.error}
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
                className="min-h-11 rounded-[2px] border border-line bg-paper px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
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

      {auth.authenticated && !loaded && loading && (
        <p className="rounded-card border border-line bg-surface p-4 text-[0.9rem] text-ink-soft" role="status">
          正在读取书单…
        </p>
      )}

      {auth.authenticated && !loaded && !loading && loadError && (
        <section className="rounded-card border border-line bg-surface p-5">
          <h2 className="font-sans text-[1.35rem]">暂时读不到书单</h2>
          <p className="mt-2 text-[0.9rem] text-ink-soft" role="alert">
            {loadError}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              className="btn btn--primary min-h-11"
              type="button"
              onClick={() => void loadBookshelf()}
            >
              重试读取
            </button>
            <a className="btn btn--outline min-h-11" href={withBase('/bookshelf/')}>
              返回书单
            </a>
          </div>
        </section>
      )}

      {loaded && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border border-line bg-surface px-4 py-3 text-[0.84rem] text-ink-soft">
            <span role="status" aria-live="polite" data-shelf-status>
              {statusText}
            </span>
            {conflict && (
              <button
                className="btn btn--outline btn--small min-h-11"
                type="button"
                onClick={() => setConflictOpen(true)}
              >
                处理冲突
              </button>
            )}
            {error && (
              <button
                className="btn btn--outline btn--small min-h-11"
                type="button"
                onClick={() => {
                  applyAutoBlocked(false);
                  setError(null);
                  void saveNow('manual');
                }}
              >
                重试保存
              </button>
            )}
            <span className="text-[0.74rem] text-faint">
              本机草稿 {formatLocal(draftUpdatedAt || lastSavedAt)}
            </span>
          </div>

          {!storageOk && (
            <p className="mb-4 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.86rem] text-ink-soft" role="alert">
              本机草稿写入失败（浏览器禁用了 local storage 或存储已满）。现在只有当前页面里的内容；请不要刷新或关闭页面，先复制书单留底。
            </p>
          )}
          {error && (
            <p className="mb-4 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.86rem] text-ink-soft" role="alert">
              {error}
            </p>
          )}
          {notice && (
            <p className="mb-4 rounded-[2px] border border-ink bg-accent-soft px-3 py-2 text-[0.86rem] text-accent-strong" role="status">
              {notice}
            </p>
          )}
          {draftNotice && (
            <p className="mb-4 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.86rem] text-ink-soft">
              {draftNotice}
            </p>
          )}
          {!shelfValidation.ok && (
            <p className="mb-4 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.86rem] text-ink-soft" role="alert">
              {shelfValidation.error}
            </p>
          )}

          <datalist id="shelf-note-targets">
            {noteTargets.map((target) => (
              <option key={target} value={target} />
            ))}
          </datalist>

          <div className="grid grid-cols-3 items-start gap-[0.9rem] max-tab:grid-cols-1">
            {groups.map((group) => (
              <section
                key={group.status}
                className="shelf-group rounded-card border border-line bg-surface px-[1rem] pt-[1rem] pb-[0.8rem]"
                aria-label={`${group.status}书单`}
              >
                <header className="flex items-center justify-between gap-2 border-b border-line-soft pb-[0.7rem]">
                  <h2 className="font-sans text-[1.3rem] text-accent-strong">{group.status}</h2>
                  <span className="text-[0.72rem] text-muted">{group.items.length} 本</span>
                </header>
                <div className="mt-3 grid gap-3">
                  {group.items.length === 0 && (
                    <p className="text-[0.84rem] text-faint">暂无。点下方按钮添加一本。</p>
                  )}
                  {group.items.map((item, index) => (
                    <div
                      key={`${group.status}-${index}`}
                      className="grid gap-2 rounded-[2px] border border-line-soft bg-surface-soft p-3"
                    >
                      <label className="flex flex-col gap-1 text-[0.74rem] font-semibold text-ink-soft">
                        书名 *
                        <input
                          className="min-h-11 rounded-[2px] border border-line bg-surface px-2.5 text-[0.9rem] text-ink outline-none focus:border-ink"
                          type="text"
                          maxLength={200}
                          value={item.title}
                          onChange={(event) => updateItem(group.status, index, { title: event.target.value })}
                          aria-label={`${group.status}第 ${index + 1} 本书名`}
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[0.74rem] font-semibold text-ink-soft">
                        作者
                        <input
                          className="min-h-11 rounded-[2px] border border-line bg-surface px-2.5 text-[0.9rem] text-ink outline-none focus:border-ink"
                          type="text"
                          maxLength={120}
                          value={item.author}
                          onChange={(event) => updateItem(group.status, index, { author: event.target.value })}
                          aria-label={`${group.status}第 ${index + 1} 本作者`}
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[0.74rem] font-semibold text-ink-soft">
                        笔记链接（可选）
                        <input
                          className="min-h-11 rounded-[2px] border border-line bg-surface px-2.5 font-mono text-[0.8rem] text-ink outline-none focus:border-ink"
                          type="text"
                          list="shelf-note-targets"
                          value={item.noteTarget}
                          onChange={(event) =>
                            updateItem(group.status, index, { noteTarget: event.target.value })
                          }
                          placeholder="./notes/书名/篇名.md"
                          aria-label={`${group.status}第 ${index + 1} 本笔记链接`}
                        />
                      </label>
                      <div className="flex flex-wrap items-end justify-between gap-2">
                        <label className="flex flex-col gap-1 text-[0.74rem] font-semibold text-ink-soft">
                          状态
                          <select
                            className="min-h-11 rounded-[2px] border border-line bg-surface px-2 text-[0.86rem] text-ink outline-none focus:border-ink"
                            value={group.status}
                            onChange={(event) =>
                              moveItem(group.status, index, event.target.value as ShelfStatus)
                            }
                            aria-label={`${group.status}第 ${index + 1} 本状态`}
                          >
                            {SHELF_STATUSES.map((status) => (
                              <option key={status} value={status}>
                                {status}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          className="btn btn--ghost btn--small min-h-11"
                          type="button"
                          onClick={() => removeItem(group.status, index)}
                          aria-label={`移除${group.status}第 ${index + 1} 本`}
                        >
                          移除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <button
                  className="btn btn--outline btn--small mt-3 min-h-11 w-full"
                  type="button"
                  onClick={() => addItem(group.status)}
                >
                  添加一本到「{group.status}」
                </button>
              </section>
            ))}
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              className="btn btn--primary min-h-11"
              type="button"
              onClick={() => {
                if (conflictRef.current) {
                  setConflictOpen(true);
                  return;
                }
                applyAutoBlocked(false);
                setError(null);
                void saveNow('manual');
              }}
            >
              {saving ? '保存中…（再点一次排队）' : '保存书单'}
            </button>
            <button
              className="btn btn--outline min-h-11"
              type="button"
              onClick={() => {
                addShelfCopyFromCurrent();
              }}
            >
              另存本机副本
            </button>
            <span className="text-[0.78rem] text-muted">
              {groups.reduce((sum, group) => sum + group.items.length, 0)} 本 · 输入后约 30 秒自动保存
            </span>
          </div>

          <div className="mt-6 rounded-card border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-sans text-[1.2rem]">本机副本</h2>
              <span className="text-[0.75rem] text-faint">最多保留 {MAX_COPIES} 份；只在本机浏览器，不在云端备份里。</span>
            </div>
            {copies.length === 0 ? (
              <p className="mt-2 text-[0.84rem] text-muted">载入远端版本或点「另存本机副本」时，会留在这里。</p>
            ) : (
              <ul className="mt-3 grid list-none gap-2 p-0">
                {copies.map((copy) => (
                  <li
                    key={copy.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[2px] border border-line-soft bg-surface-soft px-3 py-2"
                  >
                    <span className="text-[0.82rem] text-ink-soft">
                      书单副本 · {formatLocal(copy.savedAt)} · {copy.groups.reduce((n, g) => n + g.items.length, 0)} 本
                    </span>
                    <span className="ml-auto flex flex-wrap gap-2">
                      <button className="btn btn--outline btn--small min-h-11" type="button" onClick={() => loadCopy(copy)}>
                        载入副本
                      </button>
                      <button
                        className="btn btn--ghost btn--small min-h-11"
                        type="button"
                        onClick={() => {
                          const st = storage();
                          if (!st) return;
                          try {
                            const rest = copies.filter((c) => c.id !== copy.id);
                            st.setItem(COPIES_KEY, JSON.stringify(rest));
                            setCopies(rest);
                          } catch {
                            setStorageOk(false);
                          }
                        }}
                      >
                        删除副本
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {conflict && conflictOpen && (
            <div className="fixed inset-0 z-[160] grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true" aria-labelledby="shelf-conflict-title">
              <div className="max-h-[90vh] w-full max-w-[640px] overflow-y-auto rounded-card border border-line bg-surface p-5 shadow-[var(--shadow-float)]">
                <h2 id="shelf-conflict-title" className="font-sans text-[1.45rem]">
                  保存书单时发现远端已更新
                </h2>
                <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[0.84rem] text-ink-soft">
                  <dt className="text-muted">文件</dt>
                  <dd className="font-mono break-all">{conflict.path}</dd>
                  <dt className="text-muted">本机草稿时间</dt>
                  <dd>{formatLocal(draftUpdatedAt)}（浏览器 localStorage）</dd>
                  <dt className="text-muted">远端最后提交</dt>
                  <dd>{formatRemote(conflict.remoteUpdatedAt)}</dd>
                </dl>
                <p className="mt-3 text-[0.86rem] leading-[1.8] text-ink-soft">
                  两边内容都还在。自动保存已暂停；选择之后才会继续。载入远端前会先留一份本机副本。
                </p>
                {overwriteArmed && (
                  <div className="mt-3 rounded-[2px] border border-ink bg-accent-soft px-3 py-2 text-[0.86rem] text-accent-strong" role="alert">
                    确认用当前本机书单覆盖远端 content/bookshelf.md？远端在这之后的改动会被覆盖，Git 历史仍可找回。
                  </div>
                )}
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    className="btn btn--primary min-h-11"
                    type="button"
                    onClick={() => {
                      if (!overwriteArmed) {
                        setOverwriteArmed(true);
                        return;
                      }
                      void resolveOverwrite();
                    }}
                  >
                    {overwriteArmed ? '确认覆盖远端' : '用我的版本覆盖远端'}
                  </button>
                  {conflict.text && (
                    <button className="btn btn--outline min-h-11" type="button" onClick={resolveLoadRemote}>
                      载入远端版本（先留本机副本）
                    </button>
                  )}
                  <button
                    className="btn btn--ghost min-h-11"
                    type="button"
                    onClick={() => {
                      setConflictOpen(false);
                      setOverwriteArmed(false);
                    }}
                  >
                    暂不处理
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
