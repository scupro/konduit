// Redis-backed storage. Works over the Upstash REST API (Vercel / Netlify / any edge)
// or a classic Redis connection via ioredis (Docker, optional).
import type { Kind, Storage } from '../core/storage.js';
import { mergeUsage } from '../core/storage.js';
import type { UsageRow } from '../core/types.js';

/** Executes a pipeline of Redis commands and returns their results in order. */
export type RedisExec = (cmds: (string | number)[][]) => Promise<any[]>;

export function upstashExec(url: string, token: string, fetchFn: typeof fetch = fetch): RedisExec {
  const base = url.replace(/\/+$/, '');
  return async (cmds) => {
    if (!cmds.length) return [];
    const r = await fetchFn(`${base}/pipeline`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(cmds.map((c) => c.map(String))),
    });
    if (!r.ok) throw new Error(`upstash ${r.status}: ${await r.text()}`);
    const out = (await r.json()) as { result?: any; error?: string }[];
    return out.map((x) => {
      if (x.error) throw new Error(`upstash: ${x.error}`);
      return x.result;
    });
  };
}

/** Wrap an ioredis client. */
export function ioredisExec(client: any): RedisExec {
  return async (cmds) => {
    if (!cmds.length) return [];
    const res: [Error | null, any][] = await client.multi(cmds.map((c) => [String(c[0]).toLowerCase(), ...c.slice(1)])).exec();
    return res.map(([err, v]) => {
      if (err) throw err;
      return v;
    });
  };
}

const METRICS = ['requests', 'errors', 'promptTokens', 'completionTokens', 'latencyMsSum'] as const;

/** Redis HGETALL comes back as an array (REST) or an object (ioredis). */
function toObject(v: any): Record<string, string> {
  if (!v) return {};
  if (Array.isArray(v)) {
    const o: Record<string, string> = {};
    for (let i = 0; i < v.length; i += 2) o[v[i]] = v[i + 1];
    return o;
  }
  return v;
}

function bucketScore(bucket: string): number {
  return Date.parse(bucket + ':00:00Z') / 1000;
}

export class RedisStorage implements Storage {
  constructor(
    private exec: RedisExec,
    readonly name: string,
    private prefix = 'konduit',
    private usageTtlDays = 400,
  ) {}

  private k(...parts: string[]) {
    return [this.prefix, ...parts].join(':');
  }

  async init() {}

  async list<T>(kind: Kind): Promise<T[]> {
    const [h] = await this.exec([['HGETALL', this.k('cfg', kind)]]);
    const o = toObject(h);
    return Object.keys(o)
      .sort()
      .map((id) => JSON.parse(o[id]));
  }

  async get<T>(kind: Kind, id: string): Promise<T | null> {
    const [v] = await this.exec([['HGET', this.k('cfg', kind), id]]);
    return v ? JSON.parse(v) : null;
  }

  async put(kind: Kind, id: string, value: unknown) {
    await this.exec([['HSET', this.k('cfg', kind), id, JSON.stringify(value)]]);
  }

  async delete(kind: Kind, id: string) {
    await this.exec([['HDEL', this.k('cfg', kind), id]]);
  }

  async replaceAll(data: Partial<Record<Kind, { id: string }[]>>) {
    const cmds: (string | number)[][] = [];
    for (const [kind, items] of Object.entries(data)) {
      cmds.push(['DEL', this.k('cfg', kind)]);
      if (items?.length) cmds.push(['HSET', this.k('cfg', kind), ...items.flatMap((i) => [i.id, JSON.stringify(i)])]);
    }
    await this.exec(cmds);
  }

  async addUsage(rows: UsageRow[]) {
    const merged = mergeUsage(rows);
    if (!merged.length) return;
    const cmds: (string | number)[][] = [];
    const buckets = new Set<string>();
    for (const r of merged) {
      const key = this.k('usage', r.bucket);
      const dim = `${r.clientKeyId}|${r.providerId}|${r.model}`;
      for (const m of METRICS) if (r[m]) cmds.push(['HINCRBY', key, `${dim}|${m}`, Math.round(r[m])]);
      buckets.add(r.bucket);
    }
    for (const b of buckets) {
      cmds.push(['ZADD', this.k('usage-buckets'), bucketScore(b), b]);
      cmds.push(['EXPIRE', this.k('usage', b), this.usageTtlDays * 86400]);
    }
    await this.exec(cmds);
  }

  async queryUsage(fromBucket: string, toBucket: string, clientKeyId?: string): Promise<UsageRow[]> {
    const [buckets] = await this.exec([
      ['ZRANGEBYSCORE', this.k('usage-buckets'), bucketScore(fromBucket), bucketScore(toBucket)],
    ]);
    const list: string[] = buckets ?? [];
    if (!list.length) return [];
    const hashes = await this.exec(list.map((b) => ['HGETALL', this.k('usage', b)]));
    const out: UsageRow[] = [];
    list.forEach((bucket, i) => {
      const rows = new Map<string, UsageRow>();
      for (const [field, val] of Object.entries(toObject(hashes[i]))) {
        const parts = field.split('|');
        const metric = parts.pop() as (typeof METRICS)[number];
        const model = parts.slice(2).join('|');
        const [ck, pid] = parts;
        if (clientKeyId && ck !== clientKeyId) continue;
        const dim = `${ck}|${pid}|${model}`;
        let r = rows.get(dim);
        if (!r) {
          r = { bucket, clientKeyId: ck, providerId: pid, model, requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, latencyMsSum: 0 };
          rows.set(dim, r);
        }
        (r as any)[metric] = Number(val);
      }
      out.push(...rows.values());
    });
    return out;
  }

  async pruneUsage(beforeBucket: string) {
    const max = bucketScore(beforeBucket) - 1;
    const [old] = await this.exec([['ZRANGEBYSCORE', this.k('usage-buckets'), 0, max]]);
    const list: string[] = old ?? [];
    if (!list.length) return;
    await this.exec([
      ['DEL', ...list.map((b) => this.k('usage', b))],
      ['ZREMRANGEBYSCORE', this.k('usage-buckets'), 0, max],
    ]);
  }

  async getState(key: string) {
    const [v] = await this.exec([['GET', this.k('state', key)]]);
    return v ?? null;
  }

  async setState(key: string, value: string) {
    await this.exec([['SET', this.k('state', key), value]]);
  }
}
