// Cloudflare D1 storage (primary store on Workers).
import { SqlStorage, type SqlDriver } from './sql.js';

/** Structural subset of the D1 binding so tests can supply a shim. */
export interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      all<T = any>(): Promise<{ results: T[] }>;
      run(): Promise<unknown>;
    };
  };
  batch(stmts: any[]): Promise<unknown>;
  exec(sql: string): Promise<unknown>;
}

export function d1Driver(db: D1Like): SqlDriver {
  return {
    async all(sql, params = []) {
      const r = await db.prepare(sql).bind(...params).all();
      return r.results as any[];
    },
    async run(sql, params = []) {
      await db.prepare(sql).bind(...params).run();
    },
    async batch(stmts) {
      // D1 batches are transactional. Keep each batch under D1's statement limits.
      for (let i = 0; i < stmts.length; i += 50) {
        await db.batch(stmts.slice(i, i + 50).map((s) => db.prepare(s.sql).bind(...(s.params ?? []))));
      }
    },
    async exec(sql) {
      // D1 exec() wants one statement per line; collapse each statement onto one line.
      const statements = sql
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      for (const s of statements) await db.prepare(s).bind().run();
    },
  };
}

export class D1Storage extends SqlStorage {
  constructor(db: D1Like, autoMigrate = true) {
    super(d1Driver(db), 'cloudflare-d1', autoMigrate);
  }
}
