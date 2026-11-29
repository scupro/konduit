-- Konduit D1 / SQLite schema v1. Keep in sync with SCHEMA_SQL in src/storage/sql.ts.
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
