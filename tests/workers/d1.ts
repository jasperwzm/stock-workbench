// 用 Node 自带 SQLite 模拟 D1 的最小行为：同一份 SQL、同样的约束与事务语义。
// 这比只测字符串拼装更接近 D1；Cloudflare 运行时特有的差异另由 wrangler dry-run 兜底。
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
  D1RunMeta,
} from '../../workers/src/env';

type SqlParam = null | number | bigint | string | Uint8Array;

function toParam(value: unknown): SqlParam {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError(`Unsupported sqlite bind value: ${String(value)}`);
}

class Statement implements D1PreparedStatement {
  constructor(
    readonly db: DatabaseSync,
    readonly query: string,
    readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new Statement(this.db, this.query, values);
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.db.prepare(this.query).get(...(this.params.map(toParam) as never[])) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (column !== undefined) return row[column] as T;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rows = this.db.prepare(this.query).all(...(this.params.map(toParam) as never[])) as T[];
    return { success: true, results: rows };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const result = this.db
      .prepare(this.query)
      .run(...(this.params.map(toParam) as never[]));
    const meta: D1RunMeta = {
      changes: Number(result.changes),
      last_row_id: Number(result.lastInsertRowid),
    };
    return { success: true, results: [], meta };
  }
}

export class SqliteD1 implements D1Database {
  readonly db = new DatabaseSync(':memory:');

  prepare(query: string): D1PreparedStatement {
    return new Statement(this.db, query);
  }

  async exec(query: string): Promise<unknown> {
    this.db.exec(query);
    return { count: 1, duration: 0 };
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const results: D1Result<T>[] = [];
      for (const statement of statements) {
        results.push((await statement.run()) as D1Result<T>);
      }
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 依次执行 workers/migrations 下全部 .sql，模拟 D1 migrations apply。 */
  applyMigrations(dir = path.resolve(process.cwd(), 'workers', 'migrations')): void {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    for (const file of files) {
      this.db.exec(readFileSync(path.join(dir, file), 'utf8'));
    }
  }

  close(): void {
    this.db.close();
  }
}

export function sqliteRow<T = Record<string, unknown>>(db: SqliteD1, sql: string, ...params: unknown[]): T | undefined {
  return db.db.prepare(sql).get(...(params as never[])) as T | undefined;
}
