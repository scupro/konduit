import { describe, expect, it, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type { Storage } from '../src/core/storage.js';
import { MemoryStorage } from '../src/storage/memory.js';
import { FileStorage } from '../src/storage/file.js';
import { SqliteStorage } from '../src/storage/sqlite.js';
import { D1Storage, type D1Like } from '../src/storage/d1.js';
import { RedisStorage, upstashExec } from '../src/storage/redis.js';
import type { UsageRow } from '../src/core/types.js';
import { UsageAggregator } from '../src/core/usage.js';

const require = createRequire(import.meta.url);

/** D1 binding shim backed by node:sqlite, mimicking the D1 API surface we use. */
function fakeD1(): D1Like {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const stmt = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind: (...p: unknown[]) => stmt(sql, p),
    async all() {
      return { results: db.prepare(sql).all(...params) };
    },
    async run() {
      db.prepare(sql).run(...params);
      return { success: true };
    },
  });
  return {
    prepare: (sql: string) => stmt(sql) as any,
    async batch(stmts: any[]) {
      db.exec('BEGIN');
      try {
        for (const s of stmts) db.prepare(s.sql).run(...s.params);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return [];
    },
    async exec(sql: string) {
      db.exec(sql);
      return {};
    },
  };
}

/** Minimal in-memory Upstash REST server (pipeline endpoint). */
function fakeUpstash() {
  const kv = new Map<string, any>();
  const h = (k: string) => (kv.get(k) ?? kv.set(k, new Map()).get(k)) as Map<string, string>;
  const z = (k: string) => (kv.get(k) ?? kv.set(k, new Map()).get(k)) as Map<string, number>;
  const run = (c: string[]): any => {
    const [cmd, key, ...a] = c;
    switch (cmd.toUpperCase()) {
      case 'HGETALL':
        return [...(kv.get(key) ?? new Map()).entries()].flat();
      case 'HGET':
        return kv.get(key)?.get(a[0]) ?? null;
      case 'HSET':
        for (let i = 0; i < a.length; i += 2) h(key).set(a[i], a[i + 1]);
        return a.length / 2;
      case 'HDEL':
        return kv.get(key)?.delete(a[0]) ? 1 : 0;
      case 'HINCRBY': {
        const m = h(key);
        const v = Number(m.get(a[0]) ?? 0) + Number(a[1]);
        m.set(a[0], String(v));
        return v;
      }
      case 'DEL':
        for (const k of [key, ...a]) kv.delete(k);
        return 1;
      case 'ZADD':
        z(key).set(a[1], Number(a[0]));
        return 1;
      case 'ZRANGEBYSCORE':
        return [...(kv.get(key) ?? new Map()).entries()]
          .filter(([, s]) => s >= Number(a[0]) && s <= Number(a[1]))
          .sort((x, y) => x[1] - y[1])
          .map(([m]) => m);
      case 'ZREMRANGEBYSCORE': {
        const m = kv.get(key) ?? new Map();
        for (const [mem, s] of m) if (s >= Number(a[0]) && s <= Number(a[1])) m.delete(mem);
        return 1;
      }
      case 'EXPIRE':
        return 1;
      case 'GET':
        return kv.get(key) ?? null;
      case 'SET':
        kv.set(key, a[0]);
        return 'OK';
      default:
        throw new Error('unsupported ' + cmd);
    }
  };
  const fetchFn = async (url: string, init: any) => {
    expect(url).toBe('https://upstash.test/pipeline');
    expect(init.headers.authorization).toBe('Bearer tok');
    const cmds = JSON.parse(init.body) as string[][];
    for (const c of cmds) for (const p of c) expect(typeof p).toBe('string');
    return Response.json(cmds.map((c) => ({ result: run(c) })));
  };
  return fetchFn as any;
}

const row = (o: Partial<UsageRow>): UsageRow => ({
  bucket: '2026-11-29T10',
  clientKeyId: 'ck1',
  providerId: 'p1',
  model: 'gpt-x',
  requests: 1,
  errors: 0,
  promptTokens: 10,
  completionTokens: 5,
  latencyMsSum: 100,
  ...o,
});

let tmp: string;
const factories: Record<string, () => Storage> = {
  memory: () => new MemoryStorage(),
  file: () => new FileStorage(join(tmp, 'f.json'), 0),
  sqlite: () => new SqliteStorage(join(tmp, 's.db')),
  d1: () => new D1Storage(fakeD1()),
  upstash: () => new RedisStorage(upstashExec('https://upstash.test', 'tok', fakeUpstash()), 'upstash'),
};

describe.each(Object.keys(factories))('storage adapter: %s', (name) => {
  let st: Storage;
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'konduit-'));
    st = factories[name]();
    await st.init();
    await st.init(); // idempotent
    return () => rmSync(tmp, { recursive: true, force: true });
  });

  it('CRUD config items', async () => {
    await st.put('providers', 'b', { id: 'b', name: 'B' });
    await st.put('providers', 'a', { id: 'a', name: 'A' });
    await st.put('aliases', 'x', { id: 'x', targets: ['a:m'] });
    expect((await st.list<any>('providers')).map((p) => p.id)).toEqual(['a', 'b']);
    expect(await st.get('providers', 'a')).toEqual({ id: 'a', name: 'A' });
    await st.put('providers', 'a', { id: 'a', name: 'A2' });
    expect((await st.get<any>('providers', 'a'))!.name).toBe('A2');
    await st.delete('providers', 'a');
    expect(await st.get('providers', 'a')).toBeNull();
    expect(await st.list('clientKeys')).toEqual([]);
  });

  it('replaceAll swaps whole kinds', async () => {
    await st.put('providers', 'old', { id: 'old' });
    await st.put('aliases', 'keep', { id: 'keep' });
    await st.replaceAll({ providers: [{ id: 'n1' }, { id: 'n2' }] });
    expect((await st.list<any>('providers')).map((p) => p.id)).toEqual(['n1', 'n2']);
    expect((await st.list<any>('aliases')).map((p) => p.id)).toEqual(['keep']);
  });

  it('usage upserts into buckets and queries by range/key', async () => {
    await st.addUsage([row({}), row({ promptTokens: 20 }), row({ clientKeyId: 'ck2' })]);
    await st.addUsage([row({ errors: 1 }), row({ bucket: '2026-11-29T11' }), row({ bucket: '2026-11-20T00' })]);
    const all = await st.queryUsage('2026-11-29T00', '2026-11-29T23');
    const main = all.find((r) => r.clientKeyId === 'ck1' && r.bucket === '2026-11-29T10')!;
    expect(main).toMatchObject({ requests: 3, errors: 1, promptTokens: 40, completionTokens: 15, latencyMsSum: 300 });
    expect(all).toHaveLength(3);
    expect(await st.queryUsage('2026-11-29T00', '2026-11-29T23', 'ck2')).toHaveLength(1);
    await st.pruneUsage('2026-11-29T00');
    expect(await st.queryUsage('2026-01-01T00', '2026-12-31T23')).toHaveLength(3);
  });

  it('state get/set', async () => {
    expect(await st.getState('health')).toBeNull();
    await st.setState('health', '{"a":1}');
    await st.setState('health', '{"a":2}');
    expect(await st.getState('health')).toBe('{"a":2}');
  });
});

describe('file storage persistence', () => {
  it('survives a reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'konduit-'));
    const p = join(dir, 'x.json');
    const a = new FileStorage(p, 0);
    await a.put('providers', 'p', { id: 'p' });
    await a.addUsage([row({})]);
    const b = new FileStorage(p, 0);
    expect(await b.get('providers', 'p')).toEqual({ id: 'p' });
    expect(await b.queryUsage('0', '9')).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('usage aggregator', () => {
  it('folds requests into one upsert per bucket and dimension', async () => {
    const st = new MemoryStorage();
    const calls: number[] = [];
    const orig = st.addUsage.bind(st);
    st.addUsage = async (rows) => {
      calls.push(rows.length);
      return orig(rows);
    };
    const t = Date.parse('2026-11-29T10:15:00Z');
    const agg = new UsageAggregator(st, 60_000, () => t);
    for (let i = 0; i < 50; i++) agg.add({ clientKeyId: 'k', providerId: 'p', model: 'm', ok: i % 10 !== 0, promptTokens: 2, completionTokens: 1, latencyMs: 10 });
    expect(agg.shouldFlush()).toBe(true);
    await agg.flush();
    expect(agg.shouldFlush()).toBe(false);
    const rows = await st.queryUsage('0', '9');
    expect(rows).toEqual([
      { bucket: '2026-11-29T10', clientKeyId: 'k', providerId: 'p', model: 'm', requests: 50, errors: 5, promptTokens: 100, completionTokens: 50, latencyMsSum: 500 },
    ]);
  });

  it('keeps pending rows when a flush fails', async () => {
    const st = new MemoryStorage();
    st.addUsage = async () => {
      throw new Error('down');
    };
    const agg = new UsageAggregator(st, 0);
    agg.add({ clientKeyId: 'k', providerId: 'p', model: 'm', ok: true, promptTokens: 1, completionTokens: 1, latencyMs: 1 });
    const err = console.error;
    console.error = () => {};
    await agg.flush();
    console.error = err;
    expect(agg.pendingCount).toBe(1);
  });
});

describe('time helpers', () => {
  it('isoUTC / hourBucket are standard UTC', async () => {
    const { isoUTC, hourBucket } = await import('../src/core/util.js');
    expect(isoUTC(Date.UTC(2026, 10, 29, 3, 4, 5, 6))).toBe('2026-11-29T03:04:05.006Z');
    expect(hourBucket(Date.UTC(2026, 0, 2, 23, 59))).toBe('2026-01-02T23');
  });
});
