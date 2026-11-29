// Node.js / Docker entry. Long-running process: no serverless timeouts on streams.
import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { createApp } from '../core/app.js';
import type { Storage } from '../core/storage.js';
import { SqliteStorage } from '../storage/sqlite.js';
import { FileStorage } from '../storage/file.js';
import { RedisStorage, ioredisExec, upstashExec } from '../storage/redis.js';
import { MemoryStorage } from '../storage/memory.js';
import { PROJECT_NAME, PROJECT_VERSION } from '../core/project.js';

const env = process.env;

async function makeStorage(): Promise<Storage> {
  const kind = (env.STORAGE ?? (env.REDIS_URL ? 'redis' : env.UPSTASH_REDIS_REST_URL ? 'upstash' : 'sqlite')).toLowerCase();
  const dataDir = env.DATA_DIR ?? './data';
  switch (kind) {
    case 'sqlite':
      return new SqliteStorage(env.SQLITE_PATH ?? join(dataDir, 'konduit.db'));
    case 'file':
      return new FileStorage(env.FILE_PATH ?? join(dataDir, 'konduit.json'));
    case 'memory':
      return new MemoryStorage();
    case 'upstash':
      return new RedisStorage(upstashExec(env.UPSTASH_REDIS_REST_URL!, env.UPSTASH_REDIS_REST_TOKEN!), 'upstash-redis', env.REDIS_PREFIX ?? 'konduit');
    case 'redis': {
      const mod: any = await import('ioredis').catch(() => {
        throw new Error('STORAGE=redis needs the "ioredis" package (npm i ioredis)');
      });
      const Redis = mod.default ?? mod.Redis ?? mod;
      return new RedisStorage(ioredisExec(new Redis(env.REDIS_URL)), 'redis', env.REDIS_PREFIX ?? 'konduit');
    }
    default:
      throw new Error(`unknown STORAGE "${kind}" (sqlite | file | redis | upstash | memory)`);
  }
}

const storage = await makeStorage();
const app = createApp({
  storage,
  adminToken: env.ADMIN_TOKEN,
  corsOrigins: env.CORS_ORIGINS ? env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
  configTtlMs: Number(env.CONFIG_CACHE_TTL_MS ?? 5_000),
  // A long-lived process can batch usage writes.
  usageFlushMs: Number(env.USAGE_FLUSH_MS ?? 5_000),
  runtime: `node-${process.versions.node}`,
});
await app.gateway.init();

const pending = new Set<Promise<unknown>>();
const ctx = {
  waitUntil(p: Promise<unknown>) {
    pending.add(p);
    p.finally(() => pending.delete(p));
  },
  passThroughOnException() {},
  props: {},
};

const port = Number(env.PORT ?? 8787);
const host = env.HOST ?? '0.0.0.0';
const server = serve({ fetch: (req) => app.fetch(req, {}, ctx as any), port, hostname: host }, (info) => {
  console.log(`${PROJECT_NAME} v${PROJECT_VERSION} listening on http://${host}:${info.port} (storage: ${storage.name})`);
  if (!env.ADMIN_TOKEN) console.warn('ADMIN_TOKEN is not set: the admin dashboard is disabled.');
});

// Periodic usage flush (in case traffic stops before the interval elapses).
const timer = setInterval(() => void app.gateway.usage.flush(), 10_000);
timer.unref?.();

async function shutdown() {
  clearInterval(timer);
  await app.gateway.usage.flush().catch(() => {});
  await Promise.allSettled([...pending]);
  if (storage instanceof FileStorage) storage.flushNow();
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
