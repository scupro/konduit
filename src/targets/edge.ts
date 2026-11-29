// Shared factory for Vercel / Netlify: Upstash Redis over REST as storage.
import { createApp } from '../core/app.js';
import { RedisStorage, upstashExec } from '../storage/redis.js';
import { MemoryStorage } from '../storage/memory.js';

type EnvGetter = (name: string) => string | undefined;

let app: ReturnType<typeof createApp> | null = null;

export function edgeApp(getEnv: EnvGetter, runtime: string) {
  if (app) return app;
  // Accept both Upstash's own names and the names Vercel's Upstash/KV integration injects.
  const url = getEnv('UPSTASH_REDIS_REST_URL') ?? getEnv('KV_REST_API_URL');
  const token = getEnv('UPSTASH_REDIS_REST_TOKEN') ?? getEnv('KV_REST_API_TOKEN');
  const cors = getEnv('CORS_ORIGINS');
  if (!url || !token) console.warn('UPSTASH_REDIS_REST_URL/TOKEN not set: using in-memory storage (not persistent).');
  app = createApp({
    storage:
      url && token
        ? new RedisStorage(upstashExec(url, token), 'upstash-redis', getEnv('REDIS_PREFIX') ?? 'konduit')
        : new MemoryStorage(),
    adminToken: getEnv('ADMIN_TOKEN'),
    corsOrigins: cors ? cors.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    configTtlMs: Number(getEnv('CONFIG_CACHE_TTL_MS') ?? 10_000),
    usageFlushMs: Number(getEnv('USAGE_FLUSH_MS') ?? 0),
    runtime,
  });
  return app;
}

/** Minimal ExecutionContext for Hono built from a platform waitUntil. */
export function execContext(waitUntil?: (p: Promise<unknown>) => void) {
  return {
    waitUntil: (p: Promise<unknown>) => (waitUntil ? waitUntil(p) : void p),
    passThroughOnException() {},
    props: {},
  };
}
