// In-memory health tracking: per-key cooldowns, per-target circuit breakers, latency EWMA.
// State lives in the isolate/process. It can optionally be snapshotted to storage.

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface HealthConfig {
  cooldownBaseMs: number;
  cooldownMaxMs: number;
  circuitFailureThreshold: number;
  circuitOpenMs: number;
  circuitOpenMaxMs: number;
}

export interface KeyHealth {
  /** Consecutive failures (reset by a success). */
  failures: number;
  cooldownUntil: number;
  /** Status code of the most recent upstream answer with this key (200, 429, 401, ...). */
  lastStatus?: number;
  /** When the most recent answer arrived (ms epoch). */
  lastAt?: number;
  lastOkAt?: number;
  /** Most recent error: its status, message and time. Kept after recovery for context. */
  lastErrorStatus?: number;
  lastError?: string;
  lastErrorAt?: number;
}

interface Circuit {
  state: CircuitState;
  failures: number;
  openedAt: number;
  openUntil: number;
  /** Current open duration (grows on repeated failure). */
  openMs: number;
  /** A half-open probe is in flight. */
  probing: boolean;
  lastError?: string;
}

interface Latency {
  ewma: number;
  samples: number;
  successes: number;
  failures: number;
}

export interface HealthSnapshot {
  keys: Record<string, KeyHealth>;
  circuits: Record<string, Circuit>;
  latency: Record<string, Latency>;
  savedAt: number;
}

export type CircuitEvent = { type: 'circuit_open'; target: string; error?: string };

export class HealthTracker {
  private keys = new Map<string, KeyHealth>();
  private circuits = new Map<string, Circuit>();
  private latency = new Map<string, Latency>();
  /** Round-robin cursor per provider. */
  private cursors = new Map<string, number>();
  dirty = false;
  listeners: ((e: CircuitEvent) => void)[] = [];

  constructor(
    public cfg: HealthConfig,
    private now: () => number = Date.now,
  ) {}

  /* ------------------------------ keys ------------------------------ */

  isKeyAvailable(keyId: string): boolean {
    const k = this.keys.get(keyId);
    return !k || k.cooldownUntil <= this.now();
  }

  keyCooldownUntil(keyId: string): number {
    return this.keys.get(keyId)?.cooldownUntil ?? 0;
  }

  /**
   * Put a key on cooldown. Uses Retry-After when given, else exponential backoff:
   * base * 2^(failures-1), capped.
   */
  keyFailure(keyId: string, opts: { retryAfterMs?: number; status?: number; error?: string; longMs?: number } = {}): number {
    const k = this.keys.get(keyId) ?? { failures: 0, cooldownUntil: 0 };
    k.failures++;
    let ms: number;
    if (opts.longMs != null) ms = opts.longMs;
    else if (opts.retryAfterMs != null) ms = Math.min(opts.retryAfterMs, this.cfg.cooldownMaxMs);
    else ms = Math.min(this.cfg.cooldownBaseMs * 2 ** (k.failures - 1), this.cfg.cooldownMaxMs);
    const now = this.now();
    k.cooldownUntil = now + ms;
    k.lastStatus = opts.status;
    k.lastAt = now;
    k.lastErrorStatus = opts.status;
    k.lastError = opts.error;
    k.lastErrorAt = now;
    this.keys.set(keyId, k);
    this.dirty = true;
    return ms;
  }

  /**
   * Record a successful answer. Only a recovery (failing -> ok) marks state dirty, so
   * steady traffic never causes storage writes.
   */
  keySuccess(keyId: string, status = 200) {
    const now = this.now();
    const k = this.keys.get(keyId) ?? { failures: 0, cooldownUntil: 0 };
    if (k.failures || k.cooldownUntil > now || (k.lastStatus != null && k.lastStatus >= 400)) this.dirty = true;
    k.failures = 0;
    k.cooldownUntil = 0;
    k.lastStatus = status;
    k.lastAt = now;
    k.lastOkAt = now;
    this.keys.set(keyId, k);
  }

  /**
   * Record an upstream error that is not the key's fault (e.g. 400 bad request): the key is
   * alive, so no cooldown, but its last status still shows it.
   */
  keyObserved(keyId: string, status: number, error?: string) {
    const now = this.now();
    const k = this.keys.get(keyId) ?? { failures: 0, cooldownUntil: 0 };
    if (k.lastStatus !== status) this.dirty = true;
    k.lastStatus = status;
    k.lastAt = now;
    k.lastErrorStatus = status;
    k.lastError = error;
    k.lastErrorAt = now;
    this.keys.set(keyId, k);
  }

  keyState(keyId: string): KeyHealth | undefined {
    return this.keys.get(keyId);
  }

  resetKey(keyId: string) {
    this.keys.delete(keyId);
    this.dirty = true;
  }

  /** Next cursor value for round-robin rotation in a provider's key pool. */
  nextCursor(providerId: string): number {
    const c = this.cursors.get(providerId) ?? 0;
    this.cursors.set(providerId, c + 1);
    return c;
  }

  /* ---------------------------- circuits ---------------------------- */

  private circuit(target: string): Circuit {
    let c = this.circuits.get(target);
    if (!c) {
      c = { state: 'closed', failures: 0, openedAt: 0, openUntil: 0, openMs: this.cfg.circuitOpenMs, probing: false };
      this.circuits.set(target, c);
    }
    // time-based transition open -> half-open
    if (c.state === 'open' && c.openUntil <= this.now()) {
      c.state = 'half-open';
      c.probing = false;
    }
    return c;
  }

  circuitState(target: string): CircuitState {
    return this.circuits.has(target) ? this.circuit(target).state : 'closed';
  }

  /** Whether a request may be sent to the target now. Claims the half-open probe slot. */
  allowRequest(target: string): boolean {
    const c = this.circuit(target);
    if (c.state === 'closed') return true;
    if (c.state === 'open') return false;
    if (c.probing) return false;
    c.probing = true;
    return true;
  }

  releaseProbe(target: string) {
    const c = this.circuits.get(target);
    if (c) c.probing = false;
  }

  circuitSuccess(target: string) {
    const c = this.circuit(target);
    if (c.state !== 'closed' || c.failures) this.dirty = true;
    c.state = 'closed';
    c.failures = 0;
    c.probing = false;
    c.openMs = this.cfg.circuitOpenMs;
  }

  circuitFailure(target: string, error?: string) {
    const c = this.circuit(target);
    c.lastError = error;
    this.dirty = true;
    if (c.state === 'half-open') {
      c.openMs = Math.min(c.openMs * 2, this.cfg.circuitOpenMaxMs);
      this.open(target, c);
      return;
    }
    c.failures++;
    if (c.state === 'closed' && c.failures >= this.cfg.circuitFailureThreshold) this.open(target, c);
  }

  private open(target: string, c: Circuit) {
    c.state = 'open';
    c.openedAt = this.now();
    c.openUntil = this.now() + c.openMs;
    c.probing = false;
    for (const l of this.listeners) l({ type: 'circuit_open', target, error: c.lastError });
  }

  resetCircuit(target: string) {
    this.circuits.delete(target);
    this.dirty = true;
  }

  /* ---------------------------- latency ---------------------------- */

  recordLatency(target: string, ms: number, ok: boolean) {
    const l = this.latency.get(target) ?? { ewma: ms, samples: 0, successes: 0, failures: 0 };
    if (ok) {
      l.ewma = l.samples === 0 ? ms : l.ewma * 0.8 + ms * 0.2;
      l.samples++;
      l.successes++;
    } else l.failures++;
    this.latency.set(target, l);
  }

  latencyOf(target: string): number | undefined {
    const l = this.latency.get(target);
    return l && l.samples ? l.ewma : undefined;
  }

  /** 0..1 recent success ratio with a mild prior so new targets are not penalised. */
  successRate(target: string): number {
    const l = this.latency.get(target);
    if (!l) return 1;
    return (l.successes + 2) / (l.successes + l.failures + 2);
  }

  /* --------------------------- persistence --------------------------- */

  snapshot(): HealthSnapshot {
    return {
      keys: Object.fromEntries(this.keys),
      circuits: Object.fromEntries(this.circuits),
      latency: Object.fromEntries(this.latency),
      savedAt: this.now(),
    };
  }

  /**
   * Merge a stored snapshot (written by this or another instance). For each key and circuit
   * the newer observation wins, so instances converge on the latest status codes and cooldowns.
   */
  restore(s: HealthSnapshot | null | undefined) {
    if (!s) return;
    for (const [k, v] of Object.entries(s.keys ?? {})) {
      const mine = this.keys.get(k);
      const theirsAt = v.lastAt ?? v.lastErrorAt ?? 0;
      const mineAt = mine ? mine.lastAt ?? mine.lastErrorAt ?? 0 : -1;
      if (theirsAt > mineAt) this.keys.set(k, { ...v });
    }
    for (const [k, v] of Object.entries(s.circuits ?? {})) {
      const mine = this.circuits.get(k);
      if (!mine || (v.openedAt ?? 0) > (mine.openedAt ?? 0)) this.circuits.set(k, { ...v, probing: false });
    }
    for (const [k, v] of Object.entries(s.latency ?? {})) if (!this.latency.has(k)) this.latency.set(k, v);
  }

  /** Human-readable status for the admin UI. */
  report() {
    const now = this.now();
    return {
      keys: [...this.keys.entries()].map(([id, k]) => ({
        id,
        failures: k.failures,
        coolingDown: k.cooldownUntil > now,
        cooldownRemainingMs: Math.max(0, k.cooldownUntil - now),
        lastStatus: k.lastStatus,
        lastAt: k.lastAt,
        lastOkAt: k.lastOkAt,
        lastErrorStatus: k.lastErrorStatus,
        lastError: k.lastError,
        lastErrorAt: k.lastErrorAt,
      })),
      circuits: [...this.circuits.keys()].map((t) => {
        const c = this.circuit(t);
        return {
          target: t,
          state: c.state,
          failures: c.failures,
          openRemainingMs: c.state === 'open' ? Math.max(0, c.openUntil - now) : 0,
          lastError: c.lastError,
        };
      }),
      latency: [...this.latency.entries()].map(([t, l]) => ({
        target: t,
        ewmaMs: Math.round(l.ewma),
        successes: l.successes,
        failures: l.failures,
      })),
    };
  }
}
