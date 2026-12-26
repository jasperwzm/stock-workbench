import type { D1Database, Env } from './env';
import { sha256Hex } from './crypto';

export type OperationAction = 'create' | 'update' | 'delete';

export interface OperationRow {
  op_id: string;
  request_hash: string;
  action: OperationAction;
  path: string;
  status: string;
  response_json: string | null;
  base_sha: string | null;
  desired_text: string | null;
  created_at: number;
  updated_at: number;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

export async function hashValue(value: unknown): Promise<string> {
  return sha256Hex(stableStringify(value));
}

export async function findOperation(env: Env, opId: string): Promise<OperationRow | null> {
  return env.DB.prepare(
    `SELECT op_id, request_hash, action, path, status, response_json, base_sha, desired_text,
            created_at, updated_at
       FROM content_ops WHERE op_id = ?`,
  )
    .bind(opId)
    .first<OperationRow>();
}

export async function insertPendingOperation(
  env: Env,
  input: {
    opId: string;
    requestHash: string;
    action: OperationAction;
    path: string;
    baseSha: string | null;
    desiredText: string | null;
  },
  now = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO content_ops
       (op_id, request_hash, action, path, status, response_json, base_sha, desired_text, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?)`,
  )
    .bind(
      input.opId,
      input.requestHash,
      input.action,
      input.path,
      input.baseSha,
      input.desiredText,
      now,
      now,
    )
    .run();
}

export async function completeOperation(
  env: Env,
  opId: string,
  response: unknown,
  now = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    "UPDATE content_ops SET status = 'completed', response_json = ?, updated_at = ? WHERE op_id = ?",
  )
    .bind(JSON.stringify(response), now, opId)
    .run();
}

export async function cleanupOperations(db: D1Database, olderThan: number): Promise<void> {
  await db.prepare('DELETE FROM content_ops WHERE updated_at < ?').bind(olderThan).run();
}
