// 写作台的本机草稿、保存载荷与副本工具。纯数据，不依赖 React / DOM（Storage 由调用方传入）。

import { normalizeFieldChanges, parseContentPath, type FileKind } from './content-rules';

export interface WritingForm {
  date: string;
  title: string;
  author: string;
  order: string;
  book: string;
  name: string;
  orderPrefix: string;
  topic: string;
  body: string;
}

export interface DraftPending {
  key: string;
  opId: string;
}

export interface DraftState {
  v: 1;
  kind: FileKind;
  mode: 'new' | 'edit';
  path: string | null;
  sha: string | null;
  form: WritingForm;
  pending: DraftPending | null;
  updatedAt: number;
}

export interface DraftCopy {
  id: string;
  savedAt: number;
  draft: DraftState;
}

export const DRAFT_PREFIX = 'stock-workbench:draft:v1:';
export const COPIES_KEY = 'stock-workbench:draft-copies:v1';
export const MAX_COPIES = 12;

export function emptyForm(kind: FileKind, date = '', today = ''): WritingForm {
  const base: WritingForm = {
    date: date || (kind === 'review' || kind === 'essays' ? today : ''),
    title: '',
    author: '',
    order: '',
    book: '',
    name: '',
    orderPrefix: '',
    topic: '',
    body: '',
  };
  return base;
}

export function createDraft(
  kind: FileKind,
  mode: 'new' | 'edit',
  path: string | null,
  sha: string | null,
  form: WritingForm,
): DraftState {
  return { v: 1, kind, mode, path, sha, form, pending: null, updatedAt: Date.now() };
}

export function signatureOfForm(form: WritingForm): string {
  return JSON.stringify(form);
}

export function formFromContent(
  kind: FileKind,
  fields: { title?: string; author?: string; order?: number },
  body: string,
  path: string,
): WritingForm {
  const form = emptyForm(kind);
  const info = parseContentPath(path);
  form.date = info?.parts.date ?? '';
  form.title = fields.title ?? '';
  form.author = fields.author ?? '';
  form.order = typeof fields.order === 'number' ? String(fields.order) : '';
  form.body = body;
  return form;
}

function trimmedOrNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export type SavePayload = Record<string, unknown>;

export interface BuiltPayload {
  ok: true;
  payload: SavePayload;
  /** 同一份表单内容的重试标识：内容变了就换操作 id。 */
  key: string;
}

export type BuildPayloadResult = BuiltPayload | { ok: false; error: string };

export function buildSavePayload(
  kind: FileKind,
  mode: 'new' | 'edit',
  path: string | null,
  sha: string | null,
  form: WritingForm,
): BuildPayloadResult {
  let rawFields: Record<string, unknown>;
  if (kind === 'review' || kind === 'essays') {
    rawFields = { title: trimmedOrNull(form.title) };
  } else if (kind === 'notes') {
    rawFields = { title: trimmedOrNull(form.title), author: trimmedOrNull(form.author) };
  } else {
    rawFields = { order: form.order.trim() === '' ? null : form.order.trim() };
  }
  const normalized = normalizeFieldChanges(kind, rawFields);
  if (!normalized.ok) return { ok: false, error: normalized.error };

  let payload: SavePayload;
  if (mode === 'edit') {
    if (!path || !sha) return { ok: false, error: '缺少文件路径或版本号，请重新打开这篇内容' };
    payload = { kind, path, sha, fields: normalized.fields, body: form.body };
  } else if (kind === 'review' || kind === 'essays') {
    payload = {
      kind,
      create: { date: form.date },
      fields: normalized.fields,
      body: form.body,
    };
  } else if (kind === 'notes') {
    payload = {
      kind,
      create: {
        book: form.book,
        name: form.name,
        ...(form.orderPrefix.trim() ? { orderPrefix: form.orderPrefix.trim() } : {}),
      },
      fields: normalized.fields,
      body: form.body,
    };
  } else {
    payload = { kind, create: { topic: form.topic }, fields: normalized.fields, body: form.body };
  }
  const key = JSON.stringify(payload);
  return { ok: true, payload, key };
}

export function draftKey(kind: FileKind, mode: 'new' | 'edit', pathOrId: string): string {
  return `${DRAFT_PREFIX}${kind}:${mode === 'edit' ? 'e' : 'n'}:${pathOrId}`;
}

export function newDraftKey(kind: FileKind, draftId: string): string {
  return draftKey(kind, 'new', draftId);
}

export function editDraftKey(kind: FileKind, path: string): string {
  return draftKey(kind, 'edit', path);
}

function isForm(value: unknown): value is WritingForm {
  if (typeof value !== 'object' || value === null) return false;
  const f = value as Record<string, unknown>;
  return (
    typeof f.date === 'string' &&
    typeof f.title === 'string' &&
    typeof f.author === 'string' &&
    typeof f.order === 'string' &&
    typeof f.book === 'string' &&
    typeof f.name === 'string' &&
    typeof f.orderPrefix === 'string' &&
    typeof f.topic === 'string' &&
    typeof f.body === 'string'
  );
}

export function parseDraft(raw: string | null): DraftState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const d = value as Record<string, unknown>;
    if (d.v !== 1 || typeof d.kind !== 'string' || (d.mode !== 'new' && d.mode !== 'edit')) return null;
    if (!isForm(d.form)) return null;
    const pendingRaw = d.pending as Record<string, unknown> | null | undefined;
    const pending =
      pendingRaw && typeof pendingRaw.key === 'string' && typeof pendingRaw.opId === 'string'
        ? { key: pendingRaw.key, opId: pendingRaw.opId }
        : null;
    return {
      v: 1,
      kind: d.kind as FileKind,
      mode: d.mode,
      path: typeof d.path === 'string' ? d.path : null,
      sha: typeof d.sha === 'string' ? d.sha : null,
      form: d.form,
      pending,
      updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function readDraft(storage: Storage, key: string): DraftState | null {
  return parseDraft(storage.getItem(key));
}

export function writeDraft(storage: Storage, key: string, draft: DraftState): void {
  storage.setItem(key, JSON.stringify({ ...draft, updatedAt: Date.now() }));
}

export function removeDraftByKey(storage: Storage, key: string): void {
  storage.removeItem(key);
}

export function parseCopies(raw: string | null): DraftCopy[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter(
      (item): item is DraftCopy =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as DraftCopy).id === 'string' &&
        typeof (item as DraftCopy).savedAt === 'number' &&
        parseDraft(JSON.stringify((item as DraftCopy).draft)) !== null,
    );
  } catch {
    return [];
  }
}

export function addCopy(storage: Storage, draft: DraftState, now = Date.now()): void {
  const copies = parseCopies(storage.getItem(COPIES_KEY));
  const copy: DraftCopy = {
    id: `copy-${now}-${Math.random().toString(36).slice(2, 8)}`,
    savedAt: now,
    draft: { ...draft, updatedAt: now },
  };
  const next = [copy, ...copies].slice(0, MAX_COPIES);
  storage.setItem(COPIES_KEY, JSON.stringify(next));
}

export function removeCopy(storage: Storage, id: string): void {
  const copies = parseCopies(storage.getItem(COPIES_KEY));
  storage.setItem(COPIES_KEY, JSON.stringify(copies.filter((c) => c.id !== id)));
}

export function countWords(text: string): number {
  return text.replace(/\s+/g, '').length;
}
