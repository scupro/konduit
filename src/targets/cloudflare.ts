// Cloudflare Workers entry. D1 is the primary store; health state lives in isolate memory.
import { createApp } from '../core/app.js';
import { D1Storage, type D1Like } from '../storage/d1.js';
import { MemoryStorage } from '../storage/memory.js';

export interface Env {
  DB?: D1Like;
  ADMIN_TOKEN?: string;
  CORS_ORIGINS?: string;
  /** "false" to skip CREATE TABLE IF NOT EXISTS at isolate start (use wrangler migrations). */
  D1_AUTO_MIGRATE?: string;
  CONFIG_CACHE_TTL_MS?: string;
  USAGE_FLUSH_MS?: string;
}

let app: ReturnType<typeof createApp> | null = null;

function getApp(env: Env) {
  if (app) return app;
  if (!env.DB) console.warn('No D1 binding "DB": falling back to in-memory storage (data is lost on restart).');
  app = createApp({
    storage: env.DB ? new D1Storage(env.DB, env.D1_AUTO_MIGRATE !== 'false') : new MemoryStorage(),
    adminToken: env.ADMIN_TOKEN,
    corsOrigins: env.CORS_ORIGINS ? env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    configTtlMs: env.CONFIG_CACHE_TTL_MS ? Number(env.CONFIG_CACHE_TTL_MS) : 10_000,
    // Upsert hourly buckets via waitUntil after every request (rows = buckets, not requests).
    usageFlushMs: env.USAGE_FLUSH_MS ? Number(env.USAGE_FLUSH_MS) : 0,
    runtime: 'cloudflare-workers',
  });
  return app;
}

export default {
  fetch(req: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }) {
    return getApp(env).fetch(req, env as any, ctx as any);
  },
};
