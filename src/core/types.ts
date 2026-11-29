// Shared domain types for the gateway.

export type ProviderType = 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'openai-compatible';

export interface UpstreamKey {
  id: string;
  key: string;
  label?: string;
  enabled: boolean;
  /** Relative weight inside the pool (default 1). */
  weight?: number;
}

export interface ModelEntry {
  /** Model id as the upstream knows it. */
  id: string;
  enabled: boolean;
  /** Lower = preferred. Falls back to provider priority when unset. */
  priority?: number;
  /** Relative weight for smart routing inside the same priority tier. */
  weight?: number;
}

export interface Provider {
  id: string;
  name: string;
  type: ProviderType;
  /** Base URL. For OpenAI-style providers it should include /v1 (e.g. https://api.openai.com/v1). */
  baseUrl?: string;
  enabled: boolean;
  /** Lower = preferred (0 is highest). */
  priority: number;
  weight?: number;
  keys: UpstreamKey[];
  models: ModelEntry[];
  /** Accept model ids that are not listed in `models` (useful for relays). */
  allowUnlistedModels?: boolean;
  /** Extra request headers sent upstream. */
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface Alias {
  /** Public model name clients use. */
  id: string;
  /** Ordered list of "providerId:model" targets. */
  targets: string[];
  /** ordered: strict order; smart: same-tier reordering by health/latency. */
  strategy?: 'ordered' | 'smart';
  description?: string;
}

export interface ClientKey {
  id: string;
  name: string;
  /** SHA-256 hex of the full key. The plaintext key is shown only once. */
  hash: string;
  /** First characters of the key, for display. */
  prefix: string;
  enabled: boolean;
  /** Allowed public model names / aliases; supports "*" wildcards. Empty = all. */
  allowedModels?: string[];
  /** Requests per minute (per isolate / per process, best effort). */
  rpm?: number;
  /** Max requests per UTC day. */
  dailyRequests?: number;
  /** Max total tokens per UTC month. */
  monthlyTokens?: number;
  expiresAt?: string;
  createdAt: string;
}

export interface AlertSettings {
  telegramBotToken?: string;
  telegramChatId?: string;
  slackWebhookUrl?: string;
  /** Which events to send. */
  events?: { keyFailure?: boolean; circuitOpen?: boolean; quota?: boolean };
}

export interface Settings {
  id: 'global';
  /** Allowed CORS origins for /v1/*. ["*"] = any. */
  corsOrigins: string[];
  /** Max upstream attempts (all providers/keys) per request. */
  maxHops: number;
  /** Base cooldown for a key after 429/5xx, milliseconds. */
  cooldownBaseMs: number;
  cooldownMaxMs: number;
  /** Consecutive failures before the circuit opens. */
  circuitFailureThreshold: number;
  circuitOpenMs: number;
  circuitOpenMaxMs: number;
  /** Default max_tokens when converting to Anthropic and the client gave none. */
  defaultMaxTokens: number;
  /** Request timeout to upstream (ms). */
  upstreamTimeoutMs: number;
  /** Keep usage buckets this many days. */
  usageRetentionDays: number;
  /** Share key/circuit health across instances via storage. Writes only on state changes (≤ 1 per 10 s per instance). */
  persistHealth: boolean;
  alerts: AlertSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  id: 'global',
  corsOrigins: ['*'],
  maxHops: 6,
  cooldownBaseMs: 5_000,
  cooldownMaxMs: 10 * 60_000,
  circuitFailureThreshold: 3,
  circuitOpenMs: 30_000,
  circuitOpenMaxMs: 10 * 60_000,
  defaultMaxTokens: 8192,
  upstreamTimeoutMs: 0, // 0 = no timeout
  usageRetentionDays: 90,
  persistHealth: true,
  alerts: { events: { keyFailure: true, circuitOpen: true, quota: true } },
};

export interface GatewaySnapshot {
  providers: Provider[];
  aliases: Alias[];
  clientKeys: ClientKey[];
  settings: Settings;
}

/** Aggregated usage counters for one (bucket, key, provider, model). */
export interface UsageRow {
  /** UTC hour bucket, e.g. "2026-11-29T10". */
  bucket: string;
  clientKeyId: string;
  providerId: string;
  model: string;
  requests: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  latencyMsSum: number;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}
