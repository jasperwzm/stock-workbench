import { useEffect, useRef, useState } from 'react';
import {
  ApiClientError,
  apiBase,
  apiRequest,
} from '../lib/api';
import {
  KIND_LABELS,
  parseContentPath,
  pickEditableFields,
  todayShanghai,
  type FileKind,
} from '../lib/content-rules';
import { scanEditable } from '../lib/frontmatter';
import { withBase } from '../lib/path';
import {
  addCopy,
  buildSavePayload,
  editDraftKey,
  emptyForm,
  formFromContent,
  MAX_COPIES,
  newDraftKey,
  parseCopies,
  readDraft,
  removeCopy,
  removeDraftByKey,
  signatureOfForm,
  writeDraft,
  type DraftCopy,
  type DraftPending,
  type DraftState,
  type WritingForm,
} from '../lib/writing';
import { useTheme } from './useTheme';

const LIST_PATHS: Record<FileKind, string> = {
  review: '/review/',
  essays: '/essays/',
  notes: '/notes/',
  tech: '/tech/',
};

const AUTOSAVE_MS = 30_000;

interface MeResponse {
  ok: true;
  authenticated: boolean;
  configured: boolean;
  expiresAt?: string;
}

interface ContentResponse {
  ok: true;
  kind: FileKind;
  path: string;
  sha: string;
  text: string;
  body: string;
  fields: { title?: string; author?: string; order?: number };
}

interface CatalogResponse {
  ok: true;
  paths: string[];
  today: string;
}

interface SaveResponse {
  ok: true;
  kind: FileKind;
  path: string;
  sha?: string;
  action?: string;
  committed?: boolean;
  deleted?: boolean;
  alreadyGone?: boolean;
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

interface ConflictPayload {
  ok: false;
  error: { code: string; message: string };
  conflict?: ConflictInfo;
}

interface Core {
  kind: FileKind;
  mode: 'new' | 'edit';
  path: string | null;
  draftId: string | null;
  draftKey: string;
  sha: string | null;
  form: WritingForm;
  savedSig: string;
  pending: DraftPending | null;
  updatedAt: number | null;
}

interface AuthState {
  loading: boolean;
  authenticated: boolean;
  configured: boolean;
  error: string | null;
}

interface LocationTarget {
  kind: FileKind;
  mode: 'new' | 'edit';
  path: string | null;
  draftId: string | null;
  date: string | null;
  book: string | null;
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

function formFromRaw(
  kind: FileKind,
  path: string,
  text: string,
): WritingForm {
  const scanned = scanEditable(text);
  const fields = pickEditableFields(kind, scanned.data);
  return formFromContent(kind, fields, scanned.body, path);
}

function newBaselineForm(kind: FileKind, date: string, book: string | null = null): WritingForm {
  const form = emptyForm(kind, date, date);
  if (kind === 'notes' && book) form.book = book;
  return form;
}

function writeUrlForEdit(kind: FileKind, path: string): string {
  return `${withBase('/write/')}?${new URLSearchParams({ kind, path }).toString()}`;
}

function writeUrlForNew(kind: FileKind, draftId: string): string {
  return `${withBase('/write/')}?${new URLSearchParams({ kind, new: '1', draftId }).toString()}`;
}

function kindFromQuery(value: string | null): FileKind | null {
  if (value === 'review' || value === 'essays' || value === 'notes' || value === 'tech') return value;
  return null;
}

export default function WritingDesk() {
  const theme = useTheme();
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

  const [target, setTarget] = useState<LocationTarget | null>(null);
  const [unsupported, setUnsupported] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);
  const initializedRef = useRef(false);
  const loadedRef = useRef(false);
  const loadingRef = useRef(false);
  const [loadingContent, setLoadingContent] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorCanRetry, setLoadErrorCanRetry] = useState(false);

  const [core, setCoreState] = useState<Core | null>(null);
  const coreRef = useRef<Core | null>(null);

  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const applySaving = (value: boolean) => {
    savingRef.current = value;
    setSaving(value);
  };
  const queuedManualRef = useRef(false);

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
  const [storageChecked, setStorageChecked] = useState(false);

  const [conflict, setConflictState] = useState<ConflictInfo | null>(null);
  const conflictRef = useRef<ConflictInfo | null>(null);
  const applyConflict = (value: ConflictInfo | null) => {
    conflictRef.current = value;
    setConflictState(value);
  };
  const [conflictOpen, setConflictOpen] = useState(false);
  const [overwriteArmed, setOverwriteArmed] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [acceptedRemoteDelete, setAcceptedRemoteDelete] = useState(false);

  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [copies, setCopies] = useState<DraftCopy[]>([]);
  const [pane, setPane] = useState<'edit' | 'preview'>('edit');
  const [wide, setWide] = useState(false);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);

  const saveNowRef = useRef<(reason: string, options?: { shaOverride?: string; keepalive?: boolean }) => Promise<void>>(
    async () => {},
  );
  const [previewDoc, setPreviewDoc] = useState('');
  const previewBody = core?.form.body ?? '';
  const previewVisible = Boolean(core) && (wide || pane === 'preview');
  useEffect(() => {
    if (!previewVisible) {
      setPreviewDoc('');
      return;
    }
    let cancelled = false;
    void import('../lib/writing-preview')
      .then(({ buildPreviewDocument }) => {
        if (!cancelled) setPreviewDoc(buildPreviewDocument(previewBody, theme));
      })
      .catch(() => {
        if (!cancelled) setPreviewDoc('');
      });
    return () => {
      cancelled = true;
    };
  }, [previewBody, theme, previewVisible]);
  const dirty = core ? signatureOfForm(core.form) !== core.savedSig : false;
  const existsPathForDate =
    core && core.mode === 'new' && core.kind === 'review' && catalog
      ? `content/review/${core.form.date}.md`
      : null;
  const catalogHasDate =
    Boolean(existsPathForDate) &&
    Boolean(catalog?.paths.some((p) => p.toLocaleLowerCase('en') === existsPathForDate!.toLocaleLowerCase('en')));
  const storage = (): Storage | null => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  };

  const persistDraft = (next: Core) => {
    const st = storage();
    if (!st) {
      setStorageOk(false);
      setStorageChecked(true);
      return;
    }
    const d: DraftState = {
      v: 1,
      kind: next.kind,
      mode: next.mode,
      path: next.path,
      sha: next.sha,
      form: next.form,
      pending: next.pending,
      updatedAt: Date.now(),
    };
    try {
      writeDraft(st, next.draftKey, d);
      setStorageOk(true);
      setStorageChecked(true);
      setCopies(parseCopies(st.getItem('stock-workbench:draft-copies:v1')));
    } catch {
      setStorageOk(false);
      setStorageChecked(true);
    }
  };

  const commitCore = (next: Core | null, persist = true) => {
    coreRef.current = next;
    setCoreState(next);
    if (next && persist) {
      const d = signatureOfForm(next.form) !== next.savedSig;
      if (d || next.pending) persistDraft(next);
    }
  };

  const patchCore = (patch: Partial<Core>, persist = true) => {
    const cur = coreRef.current;
    if (!cur) return;
    commitCore({ ...cur, ...patch }, persist);
  };

  const removeDraftIfMatches = (key: string, formSig: string, opId: string | null) => {
    const st = storage();
    if (!st) return;
    try {
      const d = readDraft(st, key);
      if (!d) return;
      const matches = signatureOfForm(d.form) === formSig || (opId !== null && d.pending?.opId === opId);
      if (matches) removeDraftByKey(st, key);
    } catch {
      // 读取 / 清理草稿失败不阻断保存成功状态；下次打开仍能从远端拿到实际正文。
    }
  };

  const clearConflict = () => {
    applyConflict(null);
    setConflictOpen(false);
    setOverwriteArmed(false);
  };

  const markDraftChanged = () => {
    // 用户继续编辑 / 重试后，结束「失败后停止自动重试」状态。
    applyAutoBlocked(false);
    setError(null);
  };

  const updateForm = (patch: Partial<WritingForm>) => {
    const cur = coreRef.current;
    if (!cur) return;
    const nextForm = { ...cur.form, ...patch };
    const next = { ...cur, form: nextForm, updatedAt: Date.now() };
    markDraftChanged();
    // 新建复盘改了日期，之前「当天已有」的冲突不再适用。
    if (
      conflictRef.current?.reason === 'exists' &&
      conflictRef.current.action === 'create' &&
      cur.mode === 'new' &&
      cur.kind === 'review' &&
      patch.date !== undefined &&
      patch.date !== cur.form.date
    ) {
      clearConflict();
    }
    commitCore(next);
  };

  const saveNow = async (
    reason: string,
    options?: { shaOverride?: string; keepalive?: boolean },
  ): Promise<void> => {
    const cur = coreRef.current;
    if (!cur || !authRef.current.authenticated) return;
    if (conflictRef.current) {
      if (reason === 'manual' || reason === 'auto') setConflictOpen(true);
      return;
    }
    if (savingRef.current) {
      queuedManualRef.current = true;
      return;
    }
    const sha = options?.shaOverride ?? cur.sha;
    const built = buildSavePayload(cur.kind, cur.mode, cur.path, sha, cur.form);
    if (!built.ok) {
      setError(built.error);
      applyAutoBlocked(true);
      return;
    }
    const opId =
      cur.pending && cur.pending.key === built.key ? cur.pending.opId : makeOpId();
    const snapshotForm = cur.form;
    const snapshotSig = signatureOfForm(snapshotForm);
    const opCore: Core = {
      ...cur,
      ...(options?.shaOverride ? { sha: options.shaOverride } : {}),
      pending: { key: built.key, opId },
    };
    applySaving(true);
    setError(null);
    setNotice(null);
    applyAutoBlocked(false);
    queuedManualRef.current = false;
    commitCore(opCore);

    try {
      const res = await apiRequest<SaveResponse>('/api/content', {
        method: 'PUT',
        body: { ...built.payload, operationId: opId },
        keepalive: options?.keepalive,
      });
      const latest = coreRef.current ?? opCore;
      let next: Core = {
        ...latest,
        pending: null,
        sha: res.sha ?? latest.sha,
        savedSig: snapshotSig,
        updatedAt: Date.now(),
      };
      const oldDraftKey = latest.draftKey;
      let nextDraftKey = oldDraftKey;
      if (latest.mode === 'new' && res.path) {
        next = {
          ...next,
          mode: 'edit',
          path: res.path,
          draftId: null,
          draftKey: editDraftKey(latest.kind, res.path),
        };
        nextDraftKey = next.draftKey;
        try {
          window.history.replaceState(null, '', writeUrlForEdit(latest.kind, res.path));
        } catch {
          // 地址栏替换失败不影响已经保存到仓库的状态。
        }
      }
      const currentSigNow = signatureOfForm(latest.form);
      const sameNow = currentSigNow === snapshotSig;
      // 只清理确认为本次保存版本的那份草稿；保存中继续输入的内容仍会保留。
      if (oldDraftKey !== nextDraftKey) removeDraftIfMatches(oldDraftKey, snapshotSig, opId);
      if (sameNow) {
        removeDraftIfMatches(nextDraftKey, snapshotSig, opId);
      }
      commitCore(next, !sameNow);
      setLastSavedAt(Date.now());
      setDraftNotice(null);
      setStorageChecked(true);
      setNotice('已保存到仓库，站点发布通常需要几分钟。');
      // 本次在途期间的新改动仍在本机草稿里；自动保存计时器会在 saving=false 后重新起算。
    } catch (err) {
      let handled = false;
      if (err instanceof ApiClientError) {
        if (err.code === 'conflict' || err.code === 'exists') {
          const payload = err.payload as ConflictPayload | null;
          if (payload?.conflict) {
            // 发生冲突后不再自动提交；先停掉 pending，让用户的选择使用新的操作标识。
            patchCore({ pending: null });
            applyConflict(payload.conflict);
            setConflictOpen(true);
            setOverwriteArmed(false);
            applyAutoBlocked(true);
            setError(null);
            handled = true;
          }
        } else if (err.status === 401) {
          applyAuth({ ...authRef.current, authenticated: false, error: err.message });
          setError(err.message);
          applyAutoBlocked(true);
          handled = true;
        } else {
          setError(err.message);
          applyAutoBlocked(true);
          handled = true;
        }
      }
      if (!handled) {
        setError('保存失败，请稍后重试；本机草稿还在。');
        applyAutoBlocked(true);
      }
    } finally {
      applySaving(false);
      if (queuedManualRef.current && !savingRef.current && !conflictRef.current) {
        queuedManualRef.current = false;
        window.setTimeout(() => {
          void saveNowRef.current('queue');
        }, 0);
      }
    }
  };

  const resolveOverwrite = async () => {
    const c = conflictRef.current;
    if (!c) return;
    setOverwriteArmed(false);
    if (c.action === 'delete') {
      clearConflict();
      await deleteContent(c.sha);
      return;
    }
    if (c.reason === 'deleted' || !c.sha) {
      // 远端被删除：用当前草稿新建回同一个复盘路径（未知 frontmatter 可能不在本机草稿里）。
      if (c.kind !== 'review') {
        setError('远端已被删除；请先载入远端版本或另存副本，再重新新建。');
        setConflictOpen(true);
        return;
      }
      const date = parseContentPath(c.path)?.parts.date;
      const next: Core = {
        ...(coreRef.current as Core),
        mode: 'new',
        path: null,
        draftId: coreRef.current?.draftId ?? `restore-${Date.now().toString(36)}`,
        draftKey: coreRef.current?.draftKey ?? newDraftKey('review', `restore-${Date.now().toString(36)}`),
        sha: null,
        pending: null,
        form: { ...(coreRef.current as Core).form, date: date ?? (coreRef.current as Core).form.date },
        savedSig: '',
      };
      clearConflict();
      applyAutoBlocked(false);
      commitCore(next);
      window.setTimeout(() => {
        void saveNowRef.current('manual');
      }, 0);
      return;
    }
    const sha = c.sha;
    clearConflict();
    applyAutoBlocked(false);
    patchCore({ sha, pending: null });
    await saveNow('overwrite', { shaOverride: sha });
  };

  const resolveLoadRemote = () => {
    const c = conflictRef.current;
    const cur = coreRef.current;
    if (!c || !cur) return;
    saveCurrentAsCopy();
    if (!c.text) {
      // 远端已删除：接受删除。草稿另存副本。
      const st = storage();
      if (st) {
        try {
          removeDraftByKey(st, cur.draftKey);
        } catch {
          // ignore
        }
      }
      clearConflict();
      setAcceptedRemoteDelete(true);
      setDeleted(false);
      return;
    }
    const remoteForm = formFromRaw(c.kind as FileKind, c.path, c.text);
    const path = c.path;
    const next: Core = {
      ...cur,
      mode: 'edit',
      path,
      draftId: null,
      draftKey: editDraftKey(cur.kind, path),
      sha: c.sha,
      form: remoteForm,
      savedSig: signatureOfForm(remoteForm),
      pending: null,
      updatedAt: null,
    };
    const st = storage();
    if (st) {
      try {
        removeDraftByKey(st, cur.draftKey);
        removeDraftByKey(st, next.draftKey);
      } catch {
        // ignore
      }
    }
    clearConflict();
    applyAutoBlocked(false);
    setError(null);
    setNotice('已载入远端版本；本机改动已另存为副本，可在页面下方找回。');
    commitCore(next, false);
    try {
      window.history.replaceState(null, '', writeUrlForEdit(next.kind, path));
    } catch {
      // ignore
    }
  };

  const saveCurrentAsCopy = () => {
    const cur = coreRef.current;
    const st = storage();
    if (!cur || !st) return;
    try {
      addCopy(st, {
        v: 1,
        kind: cur.kind,
        mode: cur.mode,
        path: cur.path,
        sha: cur.sha,
        form: cur.form,
        pending: null,
        updatedAt: Date.now(),
      });
      setCopies(parseCopies(st.getItem('stock-workbench:draft-copies:v1')));
    } catch {
      setStorageOk(false);
      setStorageChecked(true);
    }
  };

  const deleteContent = async (shaOverride?: string | null) => {
    const cur = coreRef.current;
    if (!cur || cur.mode !== 'edit' || !cur.path) return;
    const sha = shaOverride ?? cur.sha;
    if (!sha) {
      setError('缺少文件版本号，无法删除。请重新打开这篇内容。');
      return;
    }
    if (savingRef.current) return;
    applySaving(true);
    setDeleteBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest<SaveResponse>('/api/content/delete', {
        method: 'POST',
        body: { kind: cur.kind, path: cur.path, sha, operationId: makeOpId() },
      });
      const st = storage();
      if (st) {
        try {
          removeDraftByKey(st, cur.draftKey);
        } catch {
          // ignore
        }
      }
      clearConflict();
      setConfirmDelete(false);
      setDeleted(true);
      setAutoBlockedState(false);
      autoBlockedRef.current = false;
    } catch (err) {
      if (err instanceof ApiClientError && (err.code === 'conflict' || err.code === 'exists')) {
        const payload = err.payload as ConflictPayload | null;
        if (payload?.conflict) {
          applyConflict(payload.conflict);
          setConflictOpen(true);
          setOverwriteArmed(false);
          setConfirmDelete(false);
          setError(null);
          return;
        }
      }
      if (err instanceof ApiClientError && err.status === 401) {
        applyAuth({ ...authRef.current, authenticated: false, error: err.message });
      }
      setError(err instanceof Error ? err.message : '删除失败，请稍后重试');
    } finally {
      applySaving(false);
      setDeleteBusy(false);
    }
  };

  const openExistingPath = async (path: string, copyCurrent: boolean) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoadingContent(true);
    setLoadError(null);
    setLoadErrorCanRetry(false);
    if (copyCurrent) saveCurrentAsCopy();
    try {
      const content = await apiRequest<ContentResponse>(
        `/api/content?path=${encodeURIComponent(path)}`,
      );
      if (copyCurrent) {
        const cur = coreRef.current;
        const st = storage();
        if (cur && st) {
          try {
            removeDraftByKey(st, cur.draftKey);
          } catch {
            // ignore
          }
        }
      }
      loadedRef.current = true;
      initializedRef.current = true;
      setInitialized(true);
      const st = storage();
      let draftForPath: DraftState | null = null;
      if (st) {
        try {
          draftForPath = readDraft(st, editDraftKey(content.kind, content.path));
        } catch {
          // ignore
        }
      }
      applyLocalContent(content, draftForPath);
      try {
        window.history.replaceState(null, '', writeUrlForEdit(content.kind, content.path));
      } catch {
        // ignore
      }
      clearConflict();
      applyAutoBlocked(false);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        applyAuth({ ...authRef.current, authenticated: false, error: err.message });
      } else {
        setLoadError(err instanceof Error ? err.message : '无法打开已有内容');
        setLoadErrorCanRetry(true);
      }
    } finally {
      loadingRef.current = false;
      setLoadingContent(false);
    }
  };

  const applyLocalContent = (content: ContentResponse, d: DraftState | null) => {
    const remoteForm = formFromContent(content.kind, content.fields, content.body, content.path);
    const remoteSig = signatureOfForm(remoteForm);
    let form = remoteForm;
    let sha = content.sha;
    let pending: DraftPending | null = null;
    let updatedAt: number | null = null;
    let draftNoticeText: string | null = null;
    if (d && d.kind === content.kind && d.path === content.path && d.mode === 'edit') {
      if (signatureOfForm(d.form) === remoteSig) {
        // 远端已经是草稿的内容（例如上次响应丢了，但提交成功了）。
        const st = storage();
        if (st) {
          try {
            removeDraftByKey(st, editDraftKey(content.kind, content.path));
          } catch {
            // ignore
          }
        }
      } else {
        form = d.form;
        sha = d.sha ?? content.sha;
        pending = d.pending;
        updatedAt = d.updatedAt;
        if (d.sha !== content.sha) {
          draftNoticeText = '本机草稿基于较早的版本；保存时若远端仍在变化会先进入冲突，不会静默覆盖。';
        }
      }
    }
    const next: Core = {
      kind: content.kind,
      mode: 'edit',
      path: content.path,
      draftId: null,
      draftKey: editDraftKey(content.kind, content.path),
      sha,
      form,
      savedSig: remoteSig,
      pending,
      updatedAt,
    };
    setDraftNotice(draftNoticeText);
    setLastSavedAt(null);
    commitCore(next);
  };

  const loadNewTarget = async (t: LocationTarget, draftId: string) => {
    const st = storage();
    const key = newDraftKey(t.kind, draftId);
    let d: DraftState | null = null;
    if (st) {
      try {
        d = readDraft(st, key);
        setStorageOk(true);
        setStorageChecked(true);
      } catch {
        setStorageOk(false);
        setStorageChecked(true);
      }
    }
    let catalogValue: CatalogResponse | null = null;
    try {
      catalogValue = await apiRequest<CatalogResponse>('/api/content/catalog');
      setCatalog(catalogValue);
    } catch {
      // catalog 只是辅助提示，拿不到不阻塞新建。
    }
    const fallbackToday = catalogValue?.today ?? todayShanghai();
    const date = t.date || fallbackToday;
    if (d && d.kind === t.kind && d.mode === 'new') {
      const baseline = newBaselineForm(t.kind, d.form.date || date, t.book);
      const next: Core = {
        kind: t.kind,
        mode: 'new',
        path: null,
        draftId,
        draftKey: key,
        sha: d.sha,
        form: d.form,
        savedSig: signatureOfForm(baseline),
        pending: d.pending,
        updatedAt: d.updatedAt,
      };
      setDraftNotice(
        d.form.body || d.form.title || d.form.name || d.form.topic
          ? '已恢复上次未提交的本机草稿。'
          : null,
      );
      setInitialized(true);
      initializedRef.current = true;
      loadedRef.current = true;
      commitCore(next, false);
      setStorageChecked(true);
      return;
    }
    if (t.kind === 'review' && catalogValue) {
      const existing = `content/review/${date}.md`;
      if (catalogValue.paths.some((p) => p.toLocaleLowerCase('en') === existing.toLocaleLowerCase('en'))) {
        // 当天已有复盘：直接打开已有的一篇，不另建。
        loadedRef.current = true;
        initializedRef.current = true;
        setInitialized(true);
        loadingRef.current = true;
        setLoadingContent(true);
        try {
          const content = await apiRequest<ContentResponse>(
            `/api/content?path=${encodeURIComponent(existing)}`,
          );
          applyLocalContent(content, null);
          setNotice('这一天已有复盘，已为你打开已有的一篇。');
          try {
            window.history.replaceState(null, '', writeUrlForEdit(t.kind, existing));
          } catch {
            // ignore
          }
        } catch (err) {
          if (err instanceof ApiClientError && err.status === 401) {
            applyAuth({ ...authRef.current, authenticated: false, error: err.message });
            loadedRef.current = false;
            initializedRef.current = false;
            setInitialized(false);
          } else {
            setLoadError(err instanceof Error ? err.message : '无法打开已有复盘');
            setLoadErrorCanRetry(true);
            loadedRef.current = false;
          }
        } finally {
          loadingRef.current = false;
          setLoadingContent(false);
        }
        return;
      }
    }
    const form = newBaselineForm(t.kind, date, t.book);
    const next: Core = {
      kind: t.kind,
      mode: 'new',
      path: null,
      draftId,
      draftKey: key,
      sha: null,
      form,
      savedSig: signatureOfForm(form),
      pending: null,
      updatedAt: null,
    };
    setDraftNotice(null);
    setLastSavedAt(null);
    setInitialized(true);
    initializedRef.current = true;
    loadedRef.current = true;
    commitCore(next, false);
    setStorageChecked(true);
  };

  const loadTarget = async (t: LocationTarget, draftId: string | null) => {
    if (loadingRef.current || loadedRef.current) return;
    loadingRef.current = true;
    setLoadingContent(true);
    setLoadError(null);
    setLoadErrorCanRetry(false);
    try {
      if (t.mode === 'new' && draftId) {
        await loadNewTarget(t, draftId);
        return;
      }
      const path = t.path as string;
      let content: ContentResponse | null = null;
      let fetchError: unknown = null;
      try {
        content = await apiRequest<ContentResponse>(
          `/api/content?path=${encodeURIComponent(path)}`,
        );
      } catch (err) {
        fetchError = err;
      }
      const st = storage();
      let d: DraftState | null = null;
      try {
        if (st) d = readDraft(st, editDraftKey(t.kind, path));
      } catch {
        setStorageOk(false);
        setStorageChecked(true);
      }
      if (content) {
        applyLocalContent(content, d);
        setInitialized(true);
        initializedRef.current = true;
        loadedRef.current = true;
      } else if (d && d.kind === t.kind && d.path === path) {
        // 保存服务暂时不可用：先把本机草稿放进编辑器，允许继续写；远端版本号仍用草稿里的。
        const baseline = d.form;
        const next: Core = {
          kind: t.kind,
          mode: 'edit',
          path,
          draftId: null,
          draftKey: editDraftKey(t.kind, path),
          sha: d.sha,
          form: d.form,
          savedSig: signatureOfForm(baseline),
          pending: d.pending,
          updatedAt: d.updatedAt,
        };
        setInitialized(true);
        initializedRef.current = true;
        loadedRef.current = true;
        commitCore(next, false);
        setLoadError(
          fetchError instanceof Error
            ? `${fetchError.message}；已载入本机草稿，取得远端版本前不会自动覆盖。`
            : '无法连接保存服务；已载入本机草稿。',
        );
        setLoadErrorCanRetry(true);
        setDraftNotice('无法确认远端版本：编辑可以继续，保存前请确认网络恢复。');
        if (fetchError instanceof ApiClientError && fetchError.status === 401) {
          applyAuth({ ...authRef.current, authenticated: false, error: fetchError.message });
        }
      } else {
        if (fetchError instanceof ApiClientError && fetchError.status === 401) {
          applyAuth({ ...authRef.current, authenticated: false, error: fetchError.message });
          loadedRef.current = false;
        } else {
          setLoadError(
            fetchError instanceof Error ? fetchError.message : '无法读取这篇内容',
          );
          setLoadErrorCanRetry(true);
        }
      }
    } finally {
      loadingRef.current = false;
      setLoadingContent(false);
    }
  };

  const refreshAuth = async (): Promise<void> => {
    applyAuth({ ...authRef.current, loading: true, error: null });
    try {
      const me = await apiRequest<MeResponse>('/api/auth/me');
      applyAuth({
        loading: false,
        authenticated: me.authenticated,
        configured: me.configured,
        error: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '无法连接保存服务';
      applyAuth({
        loading: false,
        authenticated: false,
        configured: Boolean(apiBase()),
        error: message,
      });
    }
  };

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
      const nextAuth: AuthState = {
        loading: false,
        authenticated: true,
        configured: true,
        error: null,
      };
      applyAuth(nextAuth);
      applyAutoBlocked(false);
      setError(null);
      if (initializedRef.current && coreRef.current && !conflictRef.current) {
        setNotice('已重新登录，正在继续保存本机改动。');
        window.setTimeout(() => {
          void saveNowRef.current('manual');
        }, 0);
      }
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
      // 即使网络失败也先退出本地视图；服务端会话的撤销会在下一次退出时继续尝试。
    }
    applyAuth({
      loading: false,
      authenticated: false,
      configured: authRef.current.configured,
      error: null,
    });
    setLoginError(null);
    setNotice('已退出此设备。本机草稿仍保留，重新登录后可继续。');
  };

  const loadCopy = (copy: DraftCopy) => {
    const st = storage();
    if (!st) return;
    const d = copy.draft;
    try {
      if (d.mode === 'edit' && d.path) {
        writeDraft(st, editDraftKey(d.kind, d.path), { ...d, updatedAt: Date.now() });
        window.location.assign(writeUrlForEdit(d.kind, d.path));
      } else {
        const newId = `copy-${copy.id}`;
        writeDraft(st, newDraftKey(d.kind, newId), { ...d, mode: 'new', path: null, draftId: null, updatedAt: Date.now() } as DraftState);
        window.location.assign(writeUrlForNew(d.kind, newId));
      }
    } catch {
      setStorageOk(false);
      setStorageChecked(true);
    }
  };

  const removeCopyById = (id: string) => {
    const st = storage();
    if (!st) return;
    try {
      removeCopy(st, id);
      setCopies(parseCopies(st.getItem('stock-workbench:draft-copies:v1')));
    } catch {
      // ignore
    }
  };

  // ---------- 生命周期：读取地址栏、登录状态与本机副本 ----------
  useEffect(() => {
    const st = storage();
    if (st) {
      try {
        setCopies(parseCopies(st.getItem('stock-workbench:draft-copies:v1')));
      } catch {
        // ignore
      }
    }
    const mq = window.matchMedia('(min-width: 1024px)');
    setWide(mq.matches);
    const onMq = (event: MediaQueryListEvent) => setWide(event.matches);
    mq.addEventListener('change', onMq);

    const params = new URLSearchParams(window.location.search);
    const kind = kindFromQuery(params.get('kind')) ?? 'review';
    const rawPath = params.get('path');
    let parsed: LocationTarget;
    if (rawPath) {
      const info = parseContentPath(rawPath);
      if (!info || info.kind !== kind) {
        setUnsupported('内容路径与栏目不匹配');
        setTarget(null);
        applyAuth({ ...authRef.current, loading: false });
        return () => mq.removeEventListener('change', onMq);
      }
      parsed = { kind, mode: 'edit', path: info.path, draftId: null, date: null, book: null };
    } else {
      let draftId = params.get('draftId');
      if (!draftId) {
        draftId = makeOpId();
        params.set('draftId', draftId);
      }
      parsed = {
        kind,
        mode: 'new',
        path: null,
        draftId,
        date: params.get('date') && /^\d{4}-\d{2}-\d{2}$/.test(params.get('date')!) ? params.get('date') : null,
        book: params.get('book')?.slice(0, 80) || null,
      };
    }
    setTarget(parsed);
    void refreshAuth();
    return () => mq.removeEventListener('change', onMq);
  }, []);

  // ---------- 生命周期：登录后加载目标内容 ----------
  useEffect(() => {
    if (!auth.authenticated || !target || loadedRef.current || loadingRef.current) return;
    const draftId = target.draftId ?? new URLSearchParams(window.location.search).get('draftId');
    void loadTarget(target, draftId);
  }, [auth.authenticated, target]);

  // ---------- 生命周期：每次核心表单变化立即写本机草稿 ----------
  useEffect(() => {
    if (!core) return;
    if (dirty || core.pending) persistDraft(core);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [core]);

  // ---------- 生命周期：自动保存计时器 ----------
  useEffect(() => {
    if (!initialized || !core || !auth.authenticated) return;
    if (saving || conflict || autoBlocked || deleted || acceptedRemoteDelete) return;
    if (!dirty) return;
    const timer = window.setTimeout(() => {
      void saveNowRef.current('auto');
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [initialized, core, auth.authenticated, saving, conflict, autoBlocked, dirty, deleted, acceptedRemoteDelete]);

  // ---------- 生命周期：页面隐藏 / 关闭、离开提醒、恢复联网 ----------
  useEffect(() => {
    const maybeSave = () => {
      const c = coreRef.current;
      if (!c || !authRef.current.authenticated || conflictRef.current || savingRef.current) return;
      if (signatureOfForm(c.form) === c.savedSig) return;
      void saveNowRef.current('visibility', { keepalive: true });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') maybeSave();
    };
    const onPageHide = () => maybeSave();
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const c = coreRef.current;
      if (!c) return;
      if (signatureOfForm(c.form) !== c.savedSig || savingRef.current) {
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

  saveNowRef.current = saveNow;

  // ---------- 渲染 ----------
  const goBack = withBase(LIST_PATHS[core?.kind ?? target?.kind ?? 'review']);
  const kindLabel = core?.kind ? KIND_LABELS[core.kind] : target?.kind ? KIND_LABELS[target.kind] : '写作台';
  const pathParts = core?.path ? (parseContentPath(core.path)?.parts ?? {}) : {};
  const noteBookOptions = catalog
    ? Array.from(
        new Set(
          catalog.paths
            .filter((path) => path.startsWith('content/notes/'))
            .map((path) => /^content\/notes\/([^/]+)\//.exec(path)?.[1] ?? '')
            .filter(Boolean),
        ),
      ).sort((a, b) => a.localeCompare(b, 'zh-CN'))
    : [];

  const statusBlock = (() => {
    if (!core) return null;
    if (saving) return '正在保存到仓库…';
    if (conflict) return '有未处理的冲突，自动保存已暂停';
    if (dirty) return `草稿仅本机${lastSavedAt ? `（上次保存 ${formatLocal(lastSavedAt)}）` : ''}`;
    if (lastSavedAt) return `已保存到仓库 · ${formatLocal(lastSavedAt)} · 站点发布通常需要几分钟`;
    if (core.mode === 'new') return '新内容 · 草稿仅本机';
    return '已载入仓库当前正文';
  })();

  return (
    <div className="wrap pt-8 max-md:pt-5">
      <nav className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.8rem] text-muted" aria-label="面包屑">
        <a className="text-muted no-underline hover:text-accent-strong" href={withBase('/')}>
          首页
        </a>
        <span aria-hidden="true">/</span>
        <span>写作台</span>
        <span aria-hidden="true">/</span>
        <span className="text-ink">{kindLabel}</span>
      </nav>

      <header className="mb-5 flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div className="min-w-0">
          <p className="flex items-center gap-[0.5rem] text-[0.74rem] leading-[1.5] font-semibold tracking-[0.02em] text-accent-strong">
            <span className="inline-block h-[2px] w-4 bg-ink" aria-hidden="true"></span>
            写作台
          </p>
          <h1 className="mt-1 mb-1 font-sans text-[clamp(1.9rem,4.6vw,2.5rem)] leading-tight font-semibold">{kindLabel}</h1>
          <p className="text-[0.82rem] leading-[1.7] text-muted">
            内容保存到 <code className="rounded-[2px] bg-surface-soft px-1">content/</code>，以 Git 提交为准。输入的每一刻先写本机草稿，停笔约 30 秒或切走页面时自动保存。
          </p>
          {core?.path && (
            <p className="mt-1 font-mono text-[0.74rem] break-all text-faint">{core.path}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a className="btn btn--outline min-h-11" href={goBack}>
            返回列表
          </a>
          {auth.authenticated && (
            <button className="btn btn--ghost min-h-11" type="button" onClick={() => void logout()}>
              退出此设备
            </button>
          )}
        </div>
      </header>

      {unsupported && (
        <section className="rounded-card border border-line bg-surface p-5">
          <h2 className="font-sans text-[1.35rem]">{unsupported}</h2>
          <p className="mt-2 text-[0.9rem] text-ink-soft">请从列表页的写作入口进入，或返回写作台。</p>
        </section>
      )}

      {!unsupported && auth.loading && !core && (
        <p className="rounded-card border border-line bg-surface p-4 text-[0.9rem] text-ink-soft" role="status">
          正在检查登录状态…
        </p>
      )}

      {!unsupported && !auth.loading && !auth.authenticated && !core && (
        <section className="mx-auto max-w-[560px] rounded-card border border-line bg-surface p-5 max-md:p-4">
          <h2 className="font-sans text-[1.5rem]">登录后编辑</h2>
          <p className="mt-1 text-[0.88rem] leading-[1.8] text-ink-soft">
            阅读始终公开。进入写作台、把保存写入仓库需要管理员口令；一个口令、没有账号体系。
          </p>
          {auth.error && (
            <p className="mt-3 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.85rem] text-ink-soft" role="alert">
              {auth.error}
            </p>
          )}
          {!auth.configured && (
            <p className="mt-3 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.85rem] text-ink-soft">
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
                className="min-h-11 rounded-[2px] border border-line bg-paper px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                type="password"
                autoComplete="current-password"
                value={loginPassword}
                onChange={(event) => setLoginPassword(event.target.value)}
                aria-label="管理员口令"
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
              <button
                className="btn btn--ghost min-h-11"
                type="button"
                onClick={() => void refreshAuth()}
              >
                重新连接
              </button>
            </div>
          </form>
        </section>
      )}

      {!unsupported && initialized && !core && loadError && (
        <section className="rounded-card border border-line bg-surface p-5">
          <h2 className="font-sans text-[1.35rem]">暂时读不到这篇内容</h2>
          <p className="mt-2 text-[0.9rem] text-ink-soft" role="alert">
            {loadError}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            {loadErrorCanRetry && target && (
              <button
                className="btn btn--primary min-h-11"
                type="button"
                onClick={() => {
                  loadedRef.current = false;
                  initializedRef.current = false;
                  setInitialized(false);
                  setLoadError(null);
                  void loadTarget(target, target.draftId);
                }}
              >
                重试读取
              </button>
            )}
            <a className="btn btn--outline min-h-11" href={goBack}>
              返回列表
            </a>
          </div>
        </section>
      )}

      {!unsupported && !core && auth.authenticated && loadingContent && (
        <p className="rounded-card border border-line bg-surface p-4 text-[0.9rem] text-ink-soft" role="status">
          正在读取仓库最新正文…
        </p>
      )}

      {acceptedRemoteDelete && core && (
        <section className="rounded-card border border-line bg-surface p-5">
          <h2 className="font-sans text-[1.4rem]">已接受远端删除</h2>
          <p className="mt-2 text-[0.9rem] leading-[1.8] text-ink-soft">
            这篇文章在远端已被删除，本机当时的改动已另存为「本机副本」，可以在下方找回或载入。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <a className="btn btn--primary min-h-11" href={goBack}>
              返回列表
            </a>
            <button
              className="btn btn--outline min-h-11"
              type="button"
              onClick={() => {
                setAcceptedRemoteDelete(false);
                window.location.assign(withBase('/write/') + `?kind=${core.kind}&new=1`);
              }}
            >
              写一篇新的
            </button>
          </div>
        </section>
      )}

      {deleted && (
        <section className="rounded-card border border-line bg-surface p-5">
          <h2 className="font-sans text-[1.4rem]">已删除</h2>
          <p className="mt-2 text-[0.9rem] leading-[1.8] text-ink-soft">
            已从仓库删除。站点发布通常需要几分钟；删除也会留在 Git 历史里，可在本机或 Git 里找回。对应的未提交本机草稿已清理，避免它把文章又带回来。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <a className="btn btn--primary min-h-11" href={goBack}>
              返回列表
            </a>
            <button
              className="btn btn--outline min-h-11"
              type="button"
              onClick={() => window.location.assign(`${withBase('/write/')}?kind=review&new=1`)}
            >
              再写一篇
            </button>
          </div>
        </section>
      )}

      {!unsupported && core && !deleted && !acceptedRemoteDelete && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border border-line bg-surface px-4 py-3 text-[0.84rem] text-ink-soft">
            <span role="status" aria-live="polite" data-editor-status>
              {statusBlock}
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
            <span className="text-[0.74rem] text-faint">本机草稿 {formatLocal(core.updatedAt || lastSavedAt)}</span>
          </div>

          {storageChecked && !storageOk && (
            <p className="mb-4 rounded-[2px] border border-line bg-surface-soft px-3 py-2 text-[0.86rem] text-ink-soft" role="alert">
              本机草稿写入失败（浏览器禁用了 local storage 或存储已满）。现在只有当前页面里的内容；请不要刷新或关闭页面，先复制正文留底。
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
          {catalogHasDate && core.kind === 'review' && core.mode === 'new' && (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-[2px] border border-ink bg-accent-soft px-3 py-2 text-[0.86rem] text-accent-strong">
              <span>这一天已经有一篇复盘。可以直接打开已有的一篇，避免新建重复日期。</span>
              <button
                className="btn btn--outline btn--small min-h-11"
                type="button"
                onClick={() => void openExistingPath(`content/review/${core.form.date}.md`, true)}
              >
                打开已有复盘（本机草稿另存副本）
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid min-w-0 flex-1 grid-cols-2 gap-3 max-md:grid-cols-1">
              {core.kind === 'review' && (
                <>
                  {core.mode === 'new' ? (
                    <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                      日期
                      <input
                        className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                        type="date"
                        value={core.form.date}
                        onChange={(event) => updateForm({ date: event.target.value })}
                        aria-label="复盘日期"
                      />
                    </label>
                  ) : (
                    <div className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                      日期
                      <span className="flex min-h-11 items-center rounded-[2px] border border-line-soft bg-surface-soft px-3 font-mono text-[0.9rem]">
                        {pathParts.date ?? '—'}
                      </span>
                    </div>
                  )}
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    副标题（可选）
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      maxLength={200}
                      value={core.form.title}
                      onChange={(event) => updateForm({ title: event.target.value })}
                      placeholder="给今天的复盘起一行小标题"
                    />
                  </label>
                </>
              )}

              {core.kind === 'essays' && (
                <>
                  {core.mode === 'new' ? (
                    <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                      日期
                      <input
                        className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                        type="date"
                        value={core.form.date}
                        onChange={(event) => updateForm({ date: event.target.value })}
                        aria-label="随笔日期"
                      />
                    </label>
                  ) : (
                    <div className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                      日期
                      <span className="flex min-h-11 items-center rounded-[2px] border border-line-soft bg-surface-soft px-3 font-mono text-[0.9rem]">
                        {pathParts.date ?? '—'}
                      </span>
                    </div>
                  )}
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    {core.mode === 'new' ? '标题（可选）' : '显示标题（可选，写入 frontmatter）'}
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      maxLength={200}
                      value={core.form.title}
                      onChange={(event) => updateForm({ title: event.target.value })}
                      placeholder={
                        core.mode === 'new'
                          ? '留空为无题随笔；有标题会成为文件名的一部分'
                          : `留空时页面显示文件名：${pathParts.slug || '未命名'}；不会改文件名`
                      }
                    />
                  </label>
                </>
              )}

              {core.kind === 'notes' && core.mode === 'new' && (
                <>
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    书名 *
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      list="write-note-books"
                      maxLength={60}
                      value={core.form.book}
                      onChange={(event) => updateForm({ book: event.target.value })}
                      placeholder="选择已有书名，或填写新书名"
                      aria-label="书名"
                    />
                    <datalist id="write-note-books">
                      {noteBookOptions.map((book) => (
                        <option key={book} value={book} />
                      ))}
                    </datalist>
                  </label>
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    篇名 *
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      maxLength={60}
                      value={core.form.name}
                      onChange={(event) => updateForm({ name: event.target.value })}
                      placeholder="会成为文件名，例如 03-篇名.md"
                      aria-label="篇名"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    作者（可选）
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      maxLength={120}
                      value={core.form.author}
                      onChange={(event) => updateForm({ author: event.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    顺序前缀（可选，1–3 位数字）
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      inputMode="numeric"
                      maxLength={3}
                      value={core.form.orderPrefix}
                      onChange={(event) => updateForm({ orderPrefix: event.target.value })}
                      placeholder="例如 3 → 03-篇名.md；留空则篇名.md"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    显示标题（可选）
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      maxLength={200}
                      value={core.form.title}
                      onChange={(event) => updateForm({ title: event.target.value })}
                      placeholder="留空时页面显示篇名"
                    />
                  </label>
                </>
              )}

              {core.kind === 'notes' && core.mode === 'edit' && (
                <>
                  <div className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    书名
                    <span className="flex min-h-11 items-center rounded-[2px] border border-line-soft bg-surface-soft px-3 font-mono text-[0.9rem]">
                      {pathParts.book ?? '—'}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    篇名
                    <span className="flex min-h-11 items-center rounded-[2px] border border-line-soft bg-surface-soft px-3 font-mono text-[0.9rem]">
                      {pathParts.entry ?? '—'}
                    </span>
                  </div>
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    显示标题（可选）
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      maxLength={200}
                      value={core.form.title}
                      onChange={(event) => updateForm({ title: event.target.value })}
                      placeholder={`留空时页面显示篇名：${pathParts.entry || '—'}；不会改书名或篇名`}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    作者（可选）
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      maxLength={120}
                      value={core.form.author}
                      onChange={(event) => updateForm({ author: event.target.value })}
                    />
                  </label>
                </>
              )}

              {core.kind === 'tech' && (
                <>
                  {core.mode === 'new' ? (
                    <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                      主题名 *
                      <input
                        className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                        type="text"
                        maxLength={60}
                        value={core.form.topic}
                        onChange={(event) => updateForm({ topic: event.target.value })}
                        placeholder="会成为文件名，例如 均线.md"
                        aria-label="主题名"
                      />
                    </label>
                  ) : (
                    <div className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                      主题
                      <span className="flex min-h-11 items-center rounded-[2px] border border-line-soft bg-surface-soft px-3 font-mono text-[0.9rem]">
                        {pathParts.topic ?? '—'}
                      </span>
                    </div>
                  )}
                  <label className="flex flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                    排序 order（可选，整数）
                    <input
                      className="min-h-11 rounded-[2px] border border-line bg-surface px-3 text-[0.95rem] text-ink outline-none focus:border-ink"
                      type="text"
                      inputMode="numeric"
                      value={core.form.order}
                      onChange={(event) => updateForm({ order: event.target.value })}
                      placeholder="数字越小越靠前；留空按文件名"
                      aria-label="排序 order"
                    />
                  </label>
                </>
              )}
            </div>
            {core.mode === 'edit' && (
              <button
                className="btn btn--danger min-h-11"
                type="button"
                disabled={saving || deleteBusy}
                onClick={() => setConfirmDelete(true)}
              >
                删除这篇
              </button>
            )}
          </div>

          <div className="mt-4">
            <div className={`mb-2 flex flex-wrap items-center gap-2 ${wide ? 'hidden' : 'flex'}`}>
              <button
                className={`btn btn--small min-h-11 ${pane === 'edit' ? 'btn--primary' : 'btn--outline'}`}
                type="button"
                aria-pressed={pane === 'edit'}
                onClick={() => setPane('edit')}
              >
                编辑
              </button>
              <button
                className={`btn btn--small min-h-11 ${pane === 'preview' ? 'btn--primary' : 'btn--outline'}`}
                type="button"
                aria-pressed={pane === 'preview'}
                onClick={() => setPane('preview')}
              >
                预览
              </button>
              <span className="text-[0.75rem] text-faint">预览不触发保存；原始 HTML 在无脚本的隔离环境里显示。</span>
            </div>
            <div className={wide ? 'grid grid-cols-2 items-stretch gap-4' : 'grid grid-cols-1'}>
              {(wide || pane === 'edit') && (
                <label className="flex min-w-0 flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                  Markdown 正文
                  <textarea
                    className="min-h-[62vh] w-full resize-y rounded-card border border-line bg-surface p-4 font-mono text-[0.88rem] leading-[1.85] text-ink outline-none focus:border-ink"
                    value={core.form.body}
                    onChange={(event) => updateForm({ body: event.target.value })}
                    spellCheck={false}
                    aria-label="Markdown 正文"
                  />
                </label>
              )}
              {(wide || pane === 'preview') && (
                <div className="flex min-w-0 flex-col gap-1 text-[0.8rem] font-semibold text-ink-soft">
                  <span>预览</span>
                  <iframe
                    className="min-h-[62vh] w-full rounded-card border border-line bg-surface"
                    sandbox=""
                    title="Markdown 预览"
                    srcDoc={previewDoc}
                  />
                </div>
              )}
            </div>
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
              {saving ? '保存中…（再点一次排队）' : '保存到仓库'}
            </button>
            <span className="text-[0.78rem] text-muted">
              {core.form.body.replace(/\s+/g, '').length} 字符 · {formatLocal(core.updatedAt || lastSavedAt)}
            </span>
          </div>

          <div className="mt-6 rounded-card border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-sans text-[1.2rem]">本机副本</h2>
              <span className="text-[0.75rem] text-faint">最多保留 {MAX_COPIES} 份；只在本机浏览器，不在云端备份里。</span>
            </div>
            {copies.length === 0 ? (
              <p className="mt-2 text-[0.84rem] text-muted">
                载入远端版本、或打开已有复盘时，会先把当前本机内容另存一份到这里。
              </p>
            ) : (
              <ul className="mt-3 grid list-none gap-2 p-0">
                {copies.map((copy) => (
                  <li
                    key={copy.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[2px] border border-line-soft bg-surface-soft px-3 py-2"
                  >
                    <span className="text-[0.82rem] text-ink-soft">
                      {KIND_LABELS[copy.draft.kind]} · {copy.draft.path ?? '未命名草稿'} · {formatLocal(copy.savedAt)}
                    </span>
                    <span className="text-[0.74rem] text-faint">
                      {copy.draft.form.body.replace(/\s+/g, '').length} 字符
                    </span>
                    <span className="ml-auto flex flex-wrap gap-2">
                      <button
                        className="btn btn--outline btn--small min-h-11"
                        type="button"
                        onClick={() => loadCopy(copy)}
                      >
                        载入副本
                      </button>
                      <button
                        className="btn btn--ghost btn--small min-h-11"
                        type="button"
                        onClick={() => removeCopyById(copy.id)}
                      >
                        删除副本
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {confirmDelete && (
            <div className="fixed inset-0 z-[150] grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true" aria-labelledby="delete-title">
              <div className="w-full max-w-[520px] rounded-card border border-line bg-surface p-5 shadow-[var(--shadow-float)]">
                <h2 id="delete-title" className="font-sans text-[1.4rem]">
                  确认删除这篇？
                </h2>
                <p className="mt-2 font-mono text-[0.78rem] break-all text-muted">{core.path}</p>
                <p className="mt-3 text-[0.88rem] leading-[1.8] text-ink-soft">
                  删除会提交到 Git（历史仍可找回），并触发站点重新发布。删除读书笔记不会自动改书单链接。
                  {dirty && ' 本机还有未保存的修改；继续删除会同时清理这篇的本机草稿，无法再从草稿恢复。'}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    className="btn btn--danger min-h-11"
                    type="button"
                    disabled={deleteBusy}
                    onClick={() => void deleteContent()}
                  >
                    {deleteBusy ? '正在删除…' : '确认删除'}
                  </button>
                  <button
                    className="btn btn--outline min-h-11"
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            </div>
          )}

          {conflict && conflictOpen && (
            <div className="fixed inset-0 z-[160] grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true" aria-labelledby="conflict-title">
              <div className="max-h-[90vh] w-full max-w-[640px] overflow-y-auto rounded-card border border-line bg-surface p-5 shadow-[var(--shadow-float)]">
                <h2 id="conflict-title" className="font-sans text-[1.45rem]">
                  {conflict.reason === 'exists'
                    ? '这一天已经有复盘了'
                    : conflict.reason === 'deleted'
                      ? '这篇内容在远端被删除了'
                      : conflict.action === 'delete'
                        ? '删除时发现远端已更新'
                        : '保存时发现远端已更新'}
                </h2>
                <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[0.84rem] text-ink-soft">
                  <dt className="text-muted">文件</dt>
                  <dd className="font-mono break-all">{conflict.path}</dd>
                  <dt className="text-muted">本机草稿时间</dt>
                  <dd>{formatLocal(core.updatedAt)}（浏览器 localStorage）</dd>
                  <dt className="text-muted">远端最后提交</dt>
                  <dd>{formatRemote(conflict.remoteUpdatedAt)}</dd>
                </dl>
                {conflict.reason === 'exists' ? (
                  <p className="mt-3 text-[0.86rem] leading-[1.8] text-ink-soft">
                    为了不覆盖已有内容，先不新建。可以打开已有的一篇；打开前当前本机草稿会另存为「本机副本」，之后可在页面下方找回。
                  </p>
                ) : (
                  <p className="mt-3 text-[0.86rem] leading-[1.8] text-ink-soft">
                    两边内容都还在：你的改动在本机草稿，远端的完整内容在仓库里。自动保存已暂停；选择之后才会继续。载入远端前会先留一份本机副本。
                  </p>
                )}
                {overwriteArmed && (
                  <div className="mt-3 rounded-[2px] border border-ink bg-accent-soft px-3 py-2 text-[0.86rem] text-accent-strong" role="alert">
                    {conflict.action === 'delete'
                      ? `确认删除远端的新版本 ${conflict.path}？远端自你打开后发生的修改会被这次删除覆盖。`
                      : `确认用当前本机内容覆盖远端 ${conflict.path}？远端自你打开后的修改会被覆盖，旧版本仍可从 Git 历史找回。`}
                  </div>
                )}
                <div className="mt-4 flex flex-wrap gap-2">
                  {conflict.reason === 'exists' ? (
                    <button
                      className="btn btn--primary min-h-11"
                      type="button"
                      onClick={() => {
                        const path = conflict.path;
                        clearConflict();
                        void openExistingPath(path, true);
                      }}
                    >
                      打开已有复盘
                    </button>
                  ) : (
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
                      {overwriteArmed
                        ? conflict.action === 'delete'
                          ? '确认删除远端内容'
                          : '确认覆盖远端'
                        : conflict.action === 'delete'
                          ? '用我的版本覆盖远端（删除）'
                          : conflict.reason === 'deleted'
                            ? '用我的版本恢复'
                            : '用我的版本覆盖远端'}
                    </button>
                  )}
                  {conflict.reason !== 'exists' && conflict.text && (
                    <button
                      className="btn btn--outline min-h-11"
                      type="button"
                      onClick={resolveLoadRemote}
                    >
                      载入远端版本（先留本机副本）
                    </button>
                  )}
                  {conflict.reason === 'deleted' && (
                    <button
                      className="btn btn--outline min-h-11"
                      type="button"
                      onClick={resolveLoadRemote}
                    >
                      接受远端删除（先留本机副本）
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
                {conflict.action === 'delete' && conflict.reason !== 'exists' && (
                  <p className="mt-3 text-[0.78rem] text-muted">
                    想保留这篇：选「载入远端版本」会取消这次删除；只想先放下：选「暂不处理」，自动保存保持暂停。
                  </p>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
