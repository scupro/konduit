// In-memory storage (tests, ephemeral dev) and a JSON-file variant for tiny self-hosts.
import type { Kind, Storage } from '../core/storage.js';
import { KINDS, mergeUsage, usageKey } from '../core/storage.js';
import type { UsageRow } from '../core/types.js';

export interface MemoryData {
  config: Record<string, Record<string, unknown>>;
  usage: Record<string, UsageRow>;
  state: Record<string, string>;
}

export class MemoryStorage implements Storage {
  readonly name: string = 'memory';
  protected data: MemoryData = { config: {}, usage: {}, state: {} };

  constructor(initial?: Partial<MemoryData>) {
    if (initial) this.data = { config: {}, usage: {}, state: {}, ...structuredClone(initial) };
    for (const k of KINDS) this.data.config[k] ??= {};
  }

  protected async changed(): Promise<void> {}

  async init() {}

  async list<T>(kind: Kind): Promise<T[]> {
    const m = this.data.config[kind] ?? {};
    return Object.keys(m)
      .sort()
      .map((id) => structuredClone(m[id]) as T);
  }

  async get<T>(kind: Kind, id: string): Promise<T | null> {
    const v = this.data.config[kind]?.[id];
    return v === undefined ? null : (structuredClone(v) as T);
  }

  async put(kind: Kind, id: string, value: unknown) {
    (this.data.config[kind] ??= {})[id] = structuredClone(value);
    await this.changed();
  }

  async delete(kind: Kind, id: string) {
    delete this.data.config[kind]?.[id];
    await this.changed();
  }

  async replaceAll(data: Partial<Record<Kind, { id: string }[]>>) {
    for (const [kind, items] of Object.entries(data)) {
      this.data.config[kind] = Object.fromEntries((items ?? []).map((i) => [i.id, structuredClone(i)]));
    }
    await this.changed();
  }

  async addUsage(rows: UsageRow[]) {
    for (const r of mergeUsage(rows)) {
      const k = usageKey(r);
      const e = this.data.usage[k];
      if (!e) this.data.usage[k] = { ...r };
      else {
        e.requests += r.requests;
        e.errors += r.errors;
        e.promptTokens += r.promptTokens;
        e.completionTokens += r.completionTokens;
        e.latencyMsSum += r.latencyMsSum;
      }
    }
    await this.changed();
  }

  async queryUsage(fromBucket: string, toBucket: string, clientKeyId?: string) {
    return Object.values(this.data.usage)
      .filter((r) => r.bucket >= fromBucket && r.bucket <= toBucket && (!clientKeyId || r.clientKeyId === clientKeyId))
      .map((r) => ({ ...r }))
      .sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  async pruneUsage(beforeBucket: string) {
    for (const [k, r] of Object.entries(this.data.usage)) if (r.bucket < beforeBucket) delete this.data.usage[k];
    await this.changed();
  }

  async getState(key: string) {
    return this.data.state[key] ?? null;
  }

  async setState(key: string, value: string) {
    this.data.state[key] = value;
    await this.changed();
  }
}
