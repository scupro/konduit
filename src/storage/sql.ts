// SQL storage shared by Cloudflare D1 and Node SQLite. Both speak SQLite.
import type { Kind, Storage } from '../core/storage.js';
import { mergeUsage } from '../core/storage.js';
import type { UsageRow } from '../core/types.js';

/** The smallest SQL surface both D1 and node:sqlite can provide. */
export interface SqlDriver {
  all<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  /** Run statements atomically when possible. */
  batch(stmts: { sql: string; params?: unknown[] }[]): Promise<void>;
  exec(sql: string): Promise<void>;
}

/** Keep in sync with migrations/0001_init.sql. */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS config_items (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS usage_hourly (
  bucket TEXT NOT NULL,
  client_key_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms_sum INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, client_key_id, provider_id, model)
);
CREATE INDEX IF NOT EXISTS idx_usage_key_bucket ON usage_hourly (client_key_id, bucket);
CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const UPSERT_USAGE = `INSERT INTO usage_hourly
  (bucket, client_key_id, provider_id, model, requests, errors, prompt_tokens, completion_tokens, latency_ms_sum)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (bucket, client_key_id, provider_id, model) DO UPDATE SET
    requests = requests + excluded.requests,
    errors = errors + excluded.errors,
    prompt_tokens = prompt_tokens + excluded.prompt_tokens,
    completion_tokens = completion_tokens + excluded.completion_tokens,
    latency_ms_sum = latency_ms_sum + excluded.latency_ms_sum`;

export class SqlStorage implements Storage {
  constructor(
    private db: SqlDriver,
    readonly name: string,
    private autoMigrate = true,
  ) {}

  async init() {
    if (this.autoMigrate) await this.db.exec(SCHEMA_SQL);
  }

  async list<T>(kind: Kind): Promise<T[]> {
    const rows = await this.db.all<{ data: string }>('SELECT data FROM config_items WHERE kind = ? ORDER BY id', [kind]);
    return rows.map((r) => JSON.parse(r.data));
  }

  async get<T>(kind: Kind, id: string): Promise<T | null> {
    const rows = await this.db.all<{ data: string }>('SELECT data FROM config_items WHERE kind = ? AND id = ?', [kind, id]);
    return rows[0] ? JSON.parse(rows[0].data) : null;
  }

  async put(kind: Kind, id: string, value: unknown) {
    await this.db.run(
      `INSERT INTO config_items (kind, id, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      [kind, id, JSON.stringify(value), Date.now()],
    );
  }

  async delete(kind: Kind, id: string) {
    await this.db.run('DELETE FROM config_items WHERE kind = ? AND id = ?', [kind, id]);
  }

  async replaceAll(data: Partial<Record<Kind, { id: string }[]>>) {
    const stmts: { sql: string; params?: unknown[] }[] = [];
    for (const [kind, items] of Object.entries(data)) {
      stmts.push({ sql: 'DELETE FROM config_items WHERE kind = ?', params: [kind] });
      for (const it of items ?? [])
        stmts.push({
          sql: 'INSERT INTO config_items (kind, id, data, updated_at) VALUES (?, ?, ?, ?)',
          params: [kind, it.id, JSON.stringify(it), Date.now()],
        });
    }
    await this.db.batch(stmts);
  }

  async addUsage(rows: UsageRow[]) {
    const merged = mergeUsage(rows);
    if (!merged.length) return;
    await this.db.batch(
      merged.map((r) => ({
        sql: UPSERT_USAGE,
        params: [
          r.bucket,
          r.clientKeyId,
          r.providerId,
          r.model,
          r.requests,
          r.errors,
          r.promptTokens,
          r.completionTokens,
          Math.round(r.latencyMsSum),
        ],
      })),
    );
  }

  async queryUsage(fromBucket: string, toBucket: string, clientKeyId?: string): Promise<UsageRow[]> {
    const params: unknown[] = [fromBucket, toBucket];
    let sql = `SELECT bucket, client_key_id, provider_id, model, requests, errors, prompt_tokens, completion_tokens, latency_ms_sum
      FROM usage_hourly WHERE bucket >= ? AND bucket <= ?`;
    if (clientKeyId) {
      sql += ' AND client_key_id = ?';
      params.push(clientKeyId);
    }
    const rows = await this.db.all<any>(sql + ' ORDER BY bucket', params);
    return rows.map((r) => ({
      bucket: r.bucket,
      clientKeyId: r.client_key_id,
      providerId: r.provider_id,
      model: r.model,
      requests: Number(r.requests),
      errors: Number(r.errors),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      latencyMsSum: Number(r.latency_ms_sum),
    }));
  }

  async pruneUsage(beforeBucket: string) {
    await this.db.run('DELETE FROM usage_hourly WHERE bucket < ?', [beforeBucket]);
  }

  async getState(key: string) {
    const rows = await this.db.all<{ value: string }>('SELECT value FROM kv_state WHERE key = ?', [key]);
    return rows[0]?.value ?? null;
  }

  async setState(key: string, value: string) {
    await this.db.run(
      `INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, Date.now()],
    );
  }
}
