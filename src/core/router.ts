// Model resolution, candidate ordering, key rotation and chained failover.
import type { Alias, GatewaySnapshot, Provider, UpstreamKey } from './types.js';
import type { HealthTracker } from './health.js';
import { classifyStatus, isRetryable, type FailureKind } from './providers.js';

export interface Candidate {
  provider: Provider;
  /** Upstream model id. */
  model: string;
  /** "providerId:model" — circuit breaker / latency key. */
  target: string;
  priority: number;
  weight: number;
}

export interface Resolution {
  candidates: Candidate[];
  strategy: 'ordered' | 'smart';
  alias?: Alias;
}

export const targetId = (providerId: string, model: string) => `${providerId}:${model}`;

function findProvider(snap: GatewaySnapshot, id: string) {
  return snap.providers.find((p) => p.id === id && p.enabled);
}

function modelEnabled(p: Provider, model: string) {
  const m = p.models.find((x) => x.id === model);
  if (m) return m.enabled ? m : null;
  return p.allowUnlistedModels ? { id: model, enabled: true } : null;
}

/** Parse "providerId:model". Returns null if the prefix is not a configured provider. */
export function parseTarget(snap: GatewaySnapshot, s: string): { provider: Provider; model: string } | null {
  const i = s.indexOf(':');
  if (i <= 0) return null;
  const provider = snap.providers.find((p) => p.id === s.slice(0, i));
  if (!provider) return null;
  return { provider, model: s.slice(i + 1) };
}

/**
 * Resolve the public model name into an ordered list of upstream candidates.
 * Order of precedence: alias -> explicit "provider:model" -> every provider serving that model.
 * Aliases may point to other aliases; cycles are cut with a visited set.
 */
export function resolveModel(
  snap: GatewaySnapshot,
  publicModel: string,
  filter?: (p: Provider) => boolean,
): Resolution {
  const ok = (p: Provider) => p.enabled && (!filter || filter(p));
  const alias = snap.aliases.find((a) => a.id === publicModel);
  if (alias) {
    const out: Candidate[] = [];
    const seenTargets = new Set<string>();
    const visitedAliases = new Set<string>();
    const expand = (a: Alias, depth: number) => {
      if (visitedAliases.has(a.id) || depth > 8) return; // loop prevention
      visitedAliases.add(a.id);
      for (const t of a.targets) {
        const parsed = parseTarget(snap, t);
        if (parsed) {
          const { provider, model } = parsed;
          const tid = targetId(provider.id, model);
          if (seenTargets.has(tid) || !ok(provider)) continue;
          const m = provider.models.find((x) => x.id === model);
          if (m && !m.enabled) continue;
          seenTargets.add(tid);
          out.push({
            provider,
            model,
            target: tid,
            priority: out.length, // alias order is the priority
            weight: m?.weight ?? provider.weight ?? 1,
          });
          continue;
        }
        const nested = snap.aliases.find((x) => x.id === t);
        if (nested) expand(nested, depth + 1);
        else
          for (const c of directCandidates(snap, t, ok))
            if (!seenTargets.has(c.target)) {
              seenTargets.add(c.target);
              out.push({ ...c, priority: out.length });
            }
      }
    };
    expand(alias, 0);
    return { candidates: out, strategy: alias.strategy ?? 'ordered', alias };
  }

  const explicit = parseTarget(snap, publicModel);
  if (explicit && ok(explicit.provider) && modelEnabled(explicit.provider, explicit.model)) {
    const m = explicit.provider.models.find((x) => x.id === explicit.model);
    return {
      candidates: [
        {
          provider: explicit.provider,
          model: explicit.model,
          target: targetId(explicit.provider.id, explicit.model),
          priority: 0,
          weight: m?.weight ?? 1,
        },
      ],
      strategy: 'ordered',
    };
  }
  return { candidates: directCandidates(snap, publicModel, ok), strategy: 'smart' };
}

function directCandidates(snap: GatewaySnapshot, model: string, ok: (p: Provider) => boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const p of snap.providers) {
    if (!ok(p)) continue;
    const m = p.models.find((x) => x.id === model);
    if (m ? !m.enabled : !p.allowUnlistedModels) continue;
    out.push({
      provider: p,
      model,
      target: targetId(p.id, model),
      priority: m?.priority ?? p.priority ?? 0,
      weight: m?.weight ?? p.weight ?? 1,
    });
  }
  return out.sort((a, b) => a.priority - b.priority);
}

/**
 * Order candidates: priority tiers ascending. Inside a tier ("smart"), do a weighted random
 * draw where weight is scaled by recent success rate and penalised by latency.
 * Targets with an open circuit sink to the end.
 */
export function orderCandidates(
  res: Resolution,
  health: HealthTracker,
  rand: () => number = Math.random,
): Candidate[] {
  const open = (c: Candidate) => health.circuitState(c.target) === 'open';
  const live = res.candidates.filter((c) => !open(c));
  const dead = res.candidates.filter(open);
  if (res.strategy === 'ordered') return [...live.sort((a, b) => a.priority - b.priority), ...dead];

  const tiers = new Map<number, Candidate[]>();
  for (const c of live) {
    const t = tiers.get(c.priority) ?? [];
    t.push(c);
    tiers.set(c.priority, t);
  }
  const out: Candidate[] = [];
  for (const p of [...tiers.keys()].sort((a, b) => a - b)) {
    const pool = [...tiers.get(p)!];
    while (pool.length) {
      const scores = pool.map((c) => {
        const lat = health.latencyOf(c.target);
        const latFactor = lat == null ? 1 : 1 / (1 + lat / 2000);
        return Math.max(0.0001, (c.weight || 1) * health.successRate(c.target) * latFactor);
      });
      const total = scores.reduce((a, b) => a + b, 0);
      let r = rand() * total;
      let idx = 0;
      for (; idx < pool.length - 1; idx++) {
        r -= scores[idx];
        if (r <= 0) break;
      }
      out.push(pool.splice(idx, 1)[0]);
    }
  }
  return [...out, ...dead];
}

/**
 * Keys of a provider in rotation order: enabled, not cooling down, starting at the
 * round-robin cursor. Weights repeat a key in the rotation ring.
 */
export function rotateKeys(p: Provider, health: HealthTracker): UpstreamKey[] {
  const enabled = p.keys.filter((k) => k.enabled && k.key);
  if (!enabled.length) return [];
  const ring: UpstreamKey[] = [];
  for (const k of enabled) for (let i = 0; i < Math.max(1, Math.min(10, Math.round(k.weight ?? 1))); i++) ring.push(k);
  const start = health.nextCursor(p.id) % ring.length;
  const seen = new Set<string>();
  const out: UpstreamKey[] = [];
  for (let i = 0; i < ring.length; i++) {
    const k = ring[(start + i) % ring.length];
    if (seen.has(k.id)) continue;
    seen.add(k.id);
    if (health.isKeyAvailable(k.id)) out.push(k);
  }
  return out;
}

/* ------------------------------ failover ------------------------------ */

export type AttemptResult =
  | { ok: true; response: Response }
  | {
      ok: false;
      status: number;
      kind: FailureKind;
      error: string;
      retryAfterMs?: number;
      /** Upstream response to forward to the client if this is the final failure. */
      response?: Response;
    };

export interface AttemptLog {
  target: string;
  keyId: string;
  status: number;
  ok: boolean;
  ms: number;
  error?: string;
}

export interface FailoverOptions {
  maxHops: number;
  /** Cooldown for auth failures (401/403/402). */
  authCooldownMs?: number;
  now?: () => number;
  onKeyFailure?: (info: { provider: Provider; key: UpstreamKey; status: number; error: string; kind: FailureKind }) => void;
}

export interface FailoverResult {
  ok: boolean;
  response?: Response;
  candidate?: Candidate;
  key?: UpstreamKey;
  attempts: AttemptLog[];
  status: number;
  error?: string;
  lastFailure?: Extract<AttemptResult, { ok: false }>;
}

export async function runWithFailover(
  candidates: Candidate[],
  health: HealthTracker,
  attempt: (c: Candidate, key: UpstreamKey) => Promise<AttemptResult>,
  opts: FailoverOptions,
): Promise<FailoverResult> {
  const now = opts.now ?? Date.now;
  const visited = new Set<string>();
  const attempts: AttemptLog[] = [];
  let last: Extract<AttemptResult, { ok: false }> | undefined;

  const tryOne = async (c: Candidate, key: UpstreamKey): Promise<FailoverResult | 'next-key' | 'next-candidate'> => {
    const t0 = now();
    let r: AttemptResult;
    try {
      r = await attempt(c, key);
    } catch (e: any) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      r = { ok: false, status: timeout ? 504 : 502, kind: timeout ? 'timeout' : 'network', error: String(e?.message ?? e) };
    }
    const ms = now() - t0;
    if (r.ok) {
      health.keySuccess(key.id, r.response.status);
      health.circuitSuccess(c.target);
      health.recordLatency(c.target, ms, true);
      attempts.push({ target: c.target, keyId: key.id, status: r.response.status, ok: true, ms });
      return { ok: true, response: r.response, candidate: c, key, attempts, status: r.response.status };
    }
    attempts.push({ target: c.target, keyId: key.id, status: r.status, ok: false, ms, error: r.error });
    last = r;
    health.recordLatency(c.target, ms, false);
    if (!isRetryable(r.kind)) {
      // The upstream is alive and rejected the request itself (bad request): do not fail over.
      health.circuitSuccess(c.target);
      health.keyObserved(key.id, r.status, r.error);
      return { ok: false, response: r.response, candidate: c, key, attempts, status: r.status, error: r.error, lastFailure: r };
    }
    switch (r.kind) {
      case 'rate_limit':
        health.keyFailure(key.id, { retryAfterMs: r.retryAfterMs, status: r.status, error: r.error });
        return 'next-key';
      case 'auth':
        health.keyFailure(key.id, { longMs: opts.authCooldownMs ?? 60 * 60_000, status: r.status, error: r.error });
        opts.onKeyFailure?.({ provider: c.provider, key, status: r.status, error: r.error, kind: r.kind });
        return 'next-key';
      case 'not_found':
        health.circuitFailure(c.target, r.error);
        return 'next-candidate';
      default: // server, network, timeout: provider-side trouble
        health.keyFailure(key.id, { retryAfterMs: r.retryAfterMs, status: r.status, error: r.error });
        health.circuitFailure(c.target, r.error);
        return 'next-candidate';
    }
  };

  outer: for (const c of candidates) {
    if (attempts.length >= opts.maxHops) break;
    const wasHalfOpen = health.circuitState(c.target) === 'half-open';
    if (!health.allowRequest(c.target)) continue;
    for (const key of rotateKeys(c.provider, health)) {
      if (attempts.length >= opts.maxHops) {
        if (wasHalfOpen) health.releaseProbe(c.target);
        break outer;
      }
      const vid = `${c.target}#${key.id}`;
      if (visited.has(vid)) continue; // loop prevention
      visited.add(vid);
      const r = await tryOne(c, key);
      if (r === 'next-key') continue;
      if (r === 'next-candidate') break;
      return r;
    }
    // Probe slot claimed but the probe never reached a verdict (no keys, all rate limited): release it.
    if (wasHalfOpen && health.circuitState(c.target) === 'half-open') health.releaseProbe(c.target);
  }

  // Last resort: nothing could be attempted (every circuit open / every key cooling down).
  if (!attempts.length && candidates.length) {
    for (const c of candidates) {
      const key = [...c.provider.keys]
        .filter((k) => k.enabled && k.key)
        .sort((a, b) => health.keyCooldownUntil(a.id) - health.keyCooldownUntil(b.id))[0];
      if (!key) continue;
      const r = await tryOne(c, key);
      if (typeof r === 'object') return r;
      break;
    }
  }

  if (!candidates.length) return { ok: false, attempts, status: 404, error: 'no provider serves this model' };
  return {
    ok: false,
    attempts,
    status: last?.status ?? 503,
    error: last?.error ?? 'all upstreams unavailable (cooling down or circuit open)',
    response: last?.response,
    lastFailure: last,
  };
}

export { classifyStatus };
