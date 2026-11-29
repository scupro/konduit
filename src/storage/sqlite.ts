// Node built-in SQLite storage (node:sqlite, Node >= 22.13). No native addon needed.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SqlStorage, type SqlDriver } from './sql.js';

export function openSqlite(path: string): any {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  // Loaded lazily via require so bundlers / test runners never try to resolve it statically.
  const require = createRequire(import.meta.url);
  const process_ = (globalThis as any).process;
  const origEmit = process_?.emitWarning;
  if (process_) process_.emitWarning = () => {}; // silence the ExperimentalWarning once
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    return db;
  } finally {
    if (process_) process_.emitWarning = origEmit;
  }
}

export function sqliteDriver(db: any): SqlDriver {
  return {
    async all(sql, params = []) {
      return db.prepare(sql).all(...(params as any[]));
    },
    async run(sql, params = []) {
      db.prepare(sql).run(...(params as any[]));
    },
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        for (const s of stmts) db.prepare(s.sql).run(...((s.params ?? []) as any[]));
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    async exec(sql) {
      db.exec(sql);
    },
  };
}

export class SqliteStorage extends SqlStorage {
  constructor(pathOrDb: string | any) {
    super(sqliteDriver(typeof pathOrDb === 'string' ? openSqlite(pathOrDb) : pathOrDb), 'sqlite');
  }
}
