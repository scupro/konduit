// Storage adapter interface. Every deploy target implements this one contract.
import type { UsageRow } from './types.js';

export type Kind = 'providers' | 'aliases' | 'clientKeys' | 'settings';
export const KINDS: Kind[] = ['providers', 'aliases', 'clientKeys', 'settings'];

export interface Storage {
  /** Human-readable adapter name (shown in the admin UI). */
  readonly name: string;
  /** Create tables / indexes if needed. Must be idempotent. */
  init(): Promise<void>;

  list<T = any>(kind: Kind): Promise<T[]>;
  get<T = any>(kind: Kind, id: string): Promise<T | null>;
  put(kind: Kind, id: string, value: unknown): Promise<void>;
  delete(kind: Kind, id: string): Promise<void>;
  /** Replace everything of the given kinds (used by backup import). */
  replaceAll(data: Partial<Record<Kind, { id: string }[]>>): Promise<void>;

  /** Add counters into hourly buckets (upsert / increment). */
  addUsage(rows: UsageRow[]): Promise<void>;
  /** Rows with fromBucket <= bucket <= toBucket. */
  queryUsage(fromBucket: string, toBucket: string, clientKeyId?: string): Promise<UsageRow[]>;
  /** Delete buckets older than `beforeBucket`. */
  pruneUsage(beforeBucket: string): Promise<void>;

  /** Small key/value state (health snapshot, meta). */
  getState(key: string): Promise<string | null>;
  setState(key: string, value: string): Promise<void>;
}

export function mergeUsage(rows: UsageRow[]): UsageRow[] {
  const m = new Map<string, UsageRow>();
  for (const r of rows) {
    const k = usageKey(r);
    const e = m.get(k);
    if (!e) m.set(k, { ...r });
    else {
      e.requests += r.requests;
      e.errors += r.errors;
      e.promptTokens += r.promptTokens;
      e.completionTokens += r.completionTokens;
      e.latencyMsSum += r.latencyMsSum;
    }
  }
  return [...m.values()];
}

export const usageKey = (r: Pick<UsageRow, 'bucket' | 'clientKeyId' | 'providerId' | 'model'>) =>
  `${r.bucket}|${r.clientKeyId}|${r.providerId}|${r.model}`;
