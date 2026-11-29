// Cached view of the configuration stored in the storage adapter.
import type { Storage } from './storage.js';
import { DEFAULT_SETTINGS, type Alias, type ClientKey, type GatewaySnapshot, type Provider, type Settings } from './types.js';

export class ConfigStore {
  private cache: GatewaySnapshot | null = null;
  private loadedAt = 0;
  private loading: Promise<GatewaySnapshot> | null = null;

  constructor(
    public storage: Storage,
    /** How long an isolate trusts its cached config. Admin writes in the same isolate bust it. */
    private ttlMs = 10_000,
    private now: () => number = Date.now,
  ) {}

  async snapshot(): Promise<GatewaySnapshot> {
    if (this.cache && this.now() - this.loadedAt < this.ttlMs) return this.cache;
    if (!this.loading) {
      this.loading = this.load().finally(() => (this.loading = null));
    }
    return this.loading;
  }

  private async load(): Promise<GatewaySnapshot> {
    const [providers, aliases, clientKeys, settings] = await Promise.all([
      this.storage.list<Provider>('providers'),
      this.storage.list<Alias>('aliases'),
      this.storage.list<ClientKey>('clientKeys'),
      this.storage.get<Settings>('settings', 'global'),
    ]);
    const snap: GatewaySnapshot = {
      providers: providers.map(normaliseProvider),
      aliases,
      clientKeys,
      settings: mergeSettings(settings),
    };
    this.cache = snap;
    this.loadedAt = this.now();
    return snap;
  }

  invalidate() {
    this.cache = null;
  }
}

export function mergeSettings(s: Partial<Settings> | null | undefined): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...(s ?? {}),
    id: 'global',
    alerts: { ...DEFAULT_SETTINGS.alerts, ...(s?.alerts ?? {}), events: { ...DEFAULT_SETTINGS.alerts.events, ...(s?.alerts?.events ?? {}) } },
  };
}

export function normaliseProvider(p: Provider): Provider {
  return {
    ...p,
    enabled: p.enabled !== false,
    priority: Number.isFinite(p.priority) ? p.priority : 0,
    keys: (p.keys ?? []).map((k) => ({ ...k, enabled: k.enabled !== false })),
    models: (p.models ?? []).map((m) => ({ ...m, enabled: m.enabled !== false })),
  };
}
