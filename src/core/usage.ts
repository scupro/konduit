// Usage aggregation. Requests are folded into hourly buckets in memory and flushed as
// upserts (one row per bucket/key/provider/model), never one row per request.
import type { Storage } from './storage.js';
import { mergeUsage } from './storage.js';
import type { UsageRow } from './types.js';
import { hourBucket } from './util.js';

export interface UsageEvent {
  clientKeyId: string;
  providerId: string;
  model: string;
  ok: boolean;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  at?: number;
}

export class UsageAggregator {
  private pending: UsageRow[] = [];
  private lastFlush = 0;
  private flushing: Promise<void> | null = null;
  /** Local totals not yet visible in storage, for quota checks. */
  constructor(
    private storage: Storage,
    /** Minimum gap between flushes. 0 = flush on every request (still upserts). */
    public flushIntervalMs = 0,
    private now: () => number = Date.now,
  ) {}

  add(e: UsageEvent) {
    this.pending.push({
      bucket: hourBucket(e.at ?? this.now()),
      clientKeyId: e.clientKeyId,
      providerId: e.providerId,
      model: e.model,
      requests: 1,
      errors: e.ok ? 0 : 1,
      promptTokens: e.promptTokens,
      completionTokens: e.completionTokens,
      latencyMsSum: e.latencyMs,
    });
    if (this.pending.length > 200) this.pending = mergeUsage(this.pending);
  }

  get pendingCount() {
    return this.pending.length;
  }

  shouldFlush(): boolean {
    return this.pending.length > 0 && (this.now() - this.lastFlush >= this.flushIntervalMs || this.pending.length >= 100);
  }

  /** Write pending counters. Safe to call concurrently. */
  async flush(): Promise<void> {
    if (this.flushing) await this.flushing;
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    this.lastFlush = this.now();
    this.flushing = this.storage
      .addUsage(batch)
      .catch((err) => {
        // put it back so the next flush retries
        this.pending.push(...batch);
        console.error('usage flush failed', err);
      })
      .finally(() => (this.flushing = null));
    await this.flushing;
  }

  /** Pending (unflushed) totals for one client key since `sinceBucket`. */
  pendingFor(clientKeyId: string, sinceBucket: string) {
    let requests = 0;
    let tokens = 0;
    for (const r of this.pending)
      if (r.clientKeyId === clientKeyId && r.bucket >= sinceBucket) {
        requests += r.requests;
        tokens += r.promptTokens + r.completionTokens;
      }
    return { requests, tokens };
  }
}

/** Summaries for the admin dashboard. */
export function summariseUsage(rows: UsageRow[]) {
  const total = { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, latencyMsSum: 0 };
  const by = (key: (r: UsageRow) => string) => {
    const m = new Map<string, typeof total>();
    for (const r of rows) {
      const k = key(r);
      const e = m.get(k) ?? { requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, latencyMsSum: 0 };
      e.requests += r.requests;
      e.errors += r.errors;
      e.promptTokens += r.promptTokens;
      e.completionTokens += r.completionTokens;
      e.latencyMsSum += r.latencyMsSum;
      m.set(k, e);
    }
    return [...m.entries()]
      .map(([k, v]) => ({ key: k, ...v, avgLatencyMs: v.requests ? Math.round(v.latencyMsSum / v.requests) : 0 }))
      .sort((a, b) => b.requests - a.requests);
  };
  for (const r of rows) {
    total.requests += r.requests;
    total.errors += r.errors;
    total.promptTokens += r.promptTokens;
    total.completionTokens += r.completionTokens;
    total.latencyMsSum += r.latencyMsSum;
  }
  return {
    total: { ...total, avgLatencyMs: total.requests ? Math.round(total.latencyMsSum / total.requests) : 0 },
    byKey: by((r) => r.clientKeyId),
    byProvider: by((r) => r.providerId),
    byModel: by((r) => r.model),
    byBucket: by((r) => r.bucket).sort((a, b) => a.key.localeCompare(b.key)),
  };
}
