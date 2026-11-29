// Client-key limits: requests/minute (in-memory sliding window), daily requests, monthly tokens.
import type { ClientKey } from './types.js';
import type { Storage } from './storage.js';
import type { UsageAggregator } from './usage.js';
import { globMatch, isoUTC } from './util.js';

export function modelAllowed(key: ClientKey, model: string): boolean {
  if (!key.allowedModels?.length) return true;
  return key.allowedModels.some((p) => globMatch(p.trim(), model));
}

export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private now: () => number = Date.now) {}

  /** Returns ms to wait if over the limit, else 0 (and records the hit). */
  check(id: string, rpm: number): number {
    const t = this.now();
    const arr = (this.hits.get(id) ?? []).filter((x) => t - x < 60_000);
    if (arr.length >= rpm) {
      this.hits.set(id, arr);
      return 60_000 - (t - arr[0]);
    }
    arr.push(t);
    this.hits.set(id, arr);
    return 0;
  }
}

interface QuotaCacheEntry {
  at: number;
  dayRequests: number;
  monthTokens: number;
}

export class QuotaChecker {
  private cache = new Map<string, QuotaCacheEntry>();
  constructor(
    private storage: Storage,
    private usage: UsageAggregator,
    private cacheMs = 30_000,
    private now: () => number = Date.now,
  ) {}

  /** Returns a reason string when over quota, else null. */
  async check(key: ClientKey): Promise<string | null> {
    if (!key.dailyRequests && !key.monthlyTokens) return null;
    const dayStart = isoUTC(this.now()).slice(0, 10) + 'T00';
    const monthStart = isoUTC(this.now()).slice(0, 7) + '-01T00';
    let e = this.cache.get(key.id);
    if (!e || this.now() - e.at > this.cacheMs) {
      const rows = await this.storage.queryUsage(monthStart, '9999', key.id);
      let dayRequests = 0;
      let monthTokens = 0;
      for (const r of rows) {
        monthTokens += r.promptTokens + r.completionTokens;
        if (r.bucket >= dayStart) dayRequests += r.requests;
      }
      // Add usage that is still buffered in this isolate and not yet in storage.
      dayRequests += this.usage.pendingFor(key.id, dayStart).requests;
      monthTokens += this.usage.pendingFor(key.id, monthStart).tokens;
      e = { at: this.now(), dayRequests, monthTokens };
      this.cache.set(key.id, e);
    }
    if (key.dailyRequests && e.dayRequests >= key.dailyRequests) return 'daily request quota exceeded';
    if (key.monthlyTokens && e.monthTokens >= key.monthlyTokens) return 'monthly token quota exceeded';
    return null;
  }

  /** Count a finished request into the cached totals until the next refresh. */
  record(id: string, requests: number, tokens: number) {
    const e = this.cache.get(id);
    if (!e) return;
    e.dayRequests += requests;
    e.monthTokens += tokens;
  }
}
