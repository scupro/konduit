import { describe, expect, it } from 'vitest';
import { HealthTracker } from '../src/core/health.js';
import { orderCandidates, resolveModel, rotateKeys, runWithFailover, type AttemptResult } from '../src/core/router.js';
import { DEFAULT_SETTINGS, type GatewaySnapshot } from '../src/core/types.js';
import { provider } from './helpers.js';

const cfg = { cooldownBaseMs: 1000, cooldownMaxMs: 60_000, circuitFailureThreshold: 2, circuitOpenMs: 10_000, circuitOpenMaxMs: 40_000 };

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function snap(over: Partial<GatewaySnapshot> = {}): GatewaySnapshot {
  return { providers: [], aliases: [], clientKeys: [], settings: DEFAULT_SETTINGS, ...over };
}

const ok = (): AttemptResult => ({ ok: true, response: new Response('ok') });
const fail = (status: number, kind: any, retryAfterMs?: number): AttemptResult => ({ ok: false, status, kind, error: `e${status}`, retryAfterMs });

describe('circuit breaker', () => {
  it('closed -> open -> half-open -> closed', () => {
    const c = clock();
    const h = new HealthTracker(cfg, c.now);
    expect(h.circuitState('a:m')).toBe('closed');
    h.circuitFailure('a:m');
    expect(h.circuitState('a:m')).toBe('closed');
    h.circuitFailure('a:m');
    expect(h.circuitState('a:m')).toBe('open');
    expect(h.allowRequest('a:m')).toBe(false);
    c.advance(10_001);
    expect(h.circuitState('a:m')).toBe('half-open');
    expect(h.allowRequest('a:m')).toBe(true); // probe
    expect(h.allowRequest('a:m')).toBe(false); // only one probe at a time
    h.circuitSuccess('a:m');
    expect(h.circuitState('a:m')).toBe('closed');
  });

  it('half-open failure re-opens with doubled duration (capped)', () => {
    const c = clock();
    const h = new HealthTracker(cfg, c.now);
    h.circuitFailure('t');
    h.circuitFailure('t');
    c.advance(10_001);
    h.allowRequest('t');
    h.circuitFailure('t');
    expect(h.circuitState('t')).toBe('open');
    c.advance(15_000);
    expect(h.circuitState('t')).toBe('open'); // now 20s
    c.advance(5_001);
    expect(h.circuitState('t')).toBe('half-open');
  });

  it('emits circuit_open events', () => {
    const h = new HealthTracker(cfg);
    const evs: any[] = [];
    h.listeners.push((e) => evs.push(e));
    h.circuitFailure('x', 'boom');
    h.circuitFailure('x', 'boom');
    expect(evs).toEqual([{ type: 'circuit_open', target: 'x', error: 'boom' }]);
  });
});

describe('key cooldown & rotation', () => {
  it('exponential backoff, capped, honouring Retry-After', () => {
    const c = clock();
    const h = new HealthTracker(cfg, c.now);
    expect(h.keyFailure('k')).toBe(1000);
    expect(h.keyFailure('k')).toBe(2000);
    expect(h.keyFailure('k')).toBe(4000);
    expect(h.isKeyAvailable('k')).toBe(false);
    c.advance(4001);
    expect(h.isKeyAvailable('k')).toBe(true);
    expect(h.keyFailure('k2', { retryAfterMs: 30_000 })).toBe(30_000);
    expect(h.keyFailure('k3', { retryAfterMs: 999_999 })).toBe(60_000);
    for (let i = 0; i < 20; i++) h.keyFailure('k4');
    expect(h.keyCooldownUntil('k4') - c.now()).toBe(60_000);
    h.keySuccess('k');
    expect(h.isKeyAvailable('k')).toBe(true);
  });

  it('keeps the last status after success and merges snapshots by newest observation', () => {
    const c = clock();
    const a = new HealthTracker(cfg, c.now);
    const b = new HealthTracker(cfg, c.now);
    a.keyFailure('k', { status: 429, error: 'slow' });
    expect(a.keyState('k')).toMatchObject({ lastStatus: 429, failures: 1 });
    c.advance(10);
    b.keySuccess('k', 200);
    // a's older 429 must not overwrite b's newer 200
    b.restore(a.snapshot());
    expect(b.keyState('k')?.lastStatus).toBe(200);
    expect(b.isKeyAvailable('k')).toBe(true);
    // b's newer 200 replaces a's 429 and clears the cooldown
    a.restore(b.snapshot());
    expect(a.keyState('k')?.lastStatus).toBe(200);
    expect(a.isKeyAvailable('k')).toBe(true);
    // steady successes do not mark state dirty
    a.dirty = false;
    a.keySuccess('k', 200);
    expect(a.dirty).toBe(false);
  });

  it('round-robins and skips cooling/disabled keys', () => {
    const h = new HealthTracker(cfg);
    const p = provider({
      id: 'p',
      keys: [
        { id: 'a', key: 'ka', enabled: true },
        { id: 'b', key: 'kb', enabled: true },
        { id: 'c', key: 'kc', enabled: true },
        { id: 'd', key: 'kd', enabled: false },
      ],
    });
    const firsts = [0, 1, 2, 3].map(() => rotateKeys(p, h)[0].id);
    expect(firsts).toEqual(['a', 'b', 'c', 'a']);
    h.keyFailure('b');
    const all = rotateKeys(p, h).map((k) => k.id);
    expect(all).not.toContain('b');
    expect(all).not.toContain('d');
    expect(all).toHaveLength(2);
  });

  it('weights repeat keys in the ring', () => {
    const h = new HealthTracker(cfg);
    const p = provider({ id: 'p', keys: [{ id: 'a', key: 'ka', enabled: true, weight: 3 }, { id: 'b', key: 'kb', enabled: true }] });
    const firsts = Array.from({ length: 8 }, () => rotateKeys(p, h)[0].id);
    expect(firsts.filter((x) => x === 'a').length).toBe(6);
  });
});

describe('model resolution', () => {
  const a = provider({ id: 'a', priority: 1, models: [{ id: 'gpt-x', enabled: true }, { id: 'off', enabled: false }] });
  const b = provider({ id: 'b', priority: 0, models: [{ id: 'gpt-x', enabled: true }] });
  const relay = provider({ id: 'relay', priority: 5, models: [], allowUnlistedModels: true });

  it('finds all providers serving a model, by priority', () => {
    const r = resolveModel(snap({ providers: [a, b] }), 'gpt-x');
    expect(r.candidates.map((c) => c.target)).toEqual(['b:gpt-x', 'a:gpt-x']);
    expect(resolveModel(snap({ providers: [a, b] }), 'off').candidates).toHaveLength(0);
  });

  it('includes relays that accept unlisted models', () => {
    const r = resolveModel(snap({ providers: [a, relay] }), 'anything');
    expect(r.candidates.map((c) => c.target)).toEqual(['relay:anything']);
  });

  it('supports explicit provider:model', () => {
    const r = resolveModel(snap({ providers: [a, b] }), 'a:gpt-x');
    expect(r.candidates.map((c) => c.target)).toEqual(['a:gpt-x']);
  });

  it('expands aliases in order, nested, with loop prevention', () => {
    const s = snap({
      providers: [a, b, relay],
      aliases: [
        { id: 'top', targets: ['a:gpt-x', 'inner', 'top', 'a:gpt-x'] },
        { id: 'inner', targets: ['relay:foo', 'top', 'gpt-x'] },
      ],
    });
    const r = resolveModel(s, 'top');
    expect(r.candidates.map((c) => c.target)).toEqual(['a:gpt-x', 'relay:foo', 'b:gpt-x', 'relay:gpt-x']);
    expect(r.strategy).toBe('ordered');
  });

  it('skips disabled providers', () => {
    const r = resolveModel(snap({ providers: [{ ...b, enabled: false }, a] }), 'gpt-x');
    expect(r.candidates.map((c) => c.target)).toEqual(['a:gpt-x']);
  });
});

describe('smart ordering', () => {
  it('keeps priority tiers and sinks open circuits', () => {
    const h = new HealthTracker(cfg);
    const p1 = provider({ id: 'p1', priority: 0 });
    const p2 = provider({ id: 'p2', priority: 0 });
    const p3 = provider({ id: 'p3', priority: 1 });
    h.circuitFailure('p1:gpt-x');
    h.circuitFailure('p1:gpt-x');
    const order = orderCandidates(resolveModel(snap({ providers: [p1, p2, p3] }), 'gpt-x'), h, () => 0);
    expect(order.map((c) => c.provider.id)).toEqual(['p2', 'p3', 'p1']);
  });

  it('prefers faster / healthier targets in the same tier', () => {
    const h = new HealthTracker(cfg);
    const fast = provider({ id: 'fast' });
    const slow = provider({ id: 'slow' });
    for (let i = 0; i < 5; i++) {
      h.recordLatency('fast:gpt-x', 200, true);
      h.recordLatency('slow:gpt-x', 20_000, true);
      h.recordLatency('slow:gpt-x', 100, false);
    }
    let fastFirst = 0;
    let seed = 1;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 200; i++) {
      if (orderCandidates(resolveModel(snap({ providers: [slow, fast] }), 'gpt-x'), h, rand)[0].provider.id === 'fast') fastFirst++;
    }
    expect(fastFirst).toBeGreaterThan(160);
  });
});

describe('failover', () => {
  const s = (ps: any[]) => snap({ providers: ps });

  it('rotates to the next key on 429 and cools the key', async () => {
    const h = new HealthTracker(cfg);
    const p = provider({ id: 'p', keys: [{ id: 'k1', key: 'a', enabled: true }, { id: 'k2', key: 'b', enabled: true }] });
    const seen: string[] = [];
    const r = await runWithFailover(resolveModel(s([p]), 'gpt-x').candidates, h, async (_c, k) => {
      seen.push(k.id);
      return k.id === 'k1' ? fail(429, 'rate_limit', 7000) : ok();
    }, { maxHops: 5 });
    expect(r.ok).toBe(true);
    expect(seen).toEqual(['k1', 'k2']);
    expect(h.keyCooldownUntil('k1') - Date.now()).toBeGreaterThan(6000);
  });

  it('fails over across providers on 5xx and opens the circuit', async () => {
    const h = new HealthTracker(cfg);
    const a = provider({ id: 'a', priority: 0, keys: [{ id: 'a1', key: 'x', enabled: true }, { id: 'a2', key: 'y', enabled: true }] });
    const b = provider({ id: 'b', priority: 1 });
    const cands = resolveModel(s([a, b]), 'gpt-x').candidates;
    const seen: string[] = [];
    const attempt = async (c: any, k: any) => {
      seen.push(`${c.provider.id}/${k.id}`);
      return c.provider.id === 'a' ? fail(503, 'server') : ok();
    };
    const r1 = await runWithFailover(cands, h, attempt, { maxHops: 5 });
    expect(r1.ok).toBe(true);
    expect(r1.candidate!.provider.id).toBe('b');
    expect(seen).toEqual(['a/a1', 'b/b-k1']); // 5xx skips remaining keys of the same provider
    await runWithFailover(cands, h, attempt, { maxHops: 5 });
    expect(h.circuitState('a:gpt-x')).toBe('open');
    seen.length = 0;
    await runWithFailover(cands, h, attempt, { maxHops: 5 });
    expect(seen).toEqual(['b/b-k1']); // open circuit is skipped
  });

  it('does not fail over on client (4xx) errors', async () => {
    const h = new HealthTracker(cfg);
    const cands = resolveModel(s([provider({ id: 'a' }), provider({ id: 'b' })]), 'gpt-x').candidates;
    let n = 0;
    const r = await runWithFailover(cands, h, async () => (n++, fail(400, 'client')), { maxHops: 5 });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(400);
    expect(n).toBe(1);
  });

  it('auth failures disable the key for a long time and alert', async () => {
    const h = new HealthTracker(cfg);
    const p = provider({ id: 'p', keys: [{ id: 'bad', key: 'x', enabled: true }, { id: 'good', key: 'y', enabled: true }] });
    const alerts: any[] = [];
    const r = await runWithFailover(resolveModel(s([p]), 'gpt-x').candidates, h, async (_c, k) => (k.id === 'bad' ? fail(401, 'auth') : ok()), {
      maxHops: 5,
      authCooldownMs: 3_600_000,
      onKeyFailure: (i) => alerts.push(i.key.id),
    });
    expect(r.ok).toBe(true);
    expect(alerts).toEqual(['bad']);
    expect(h.keyCooldownUntil('bad') - Date.now()).toBeGreaterThan(3_500_000);
  });

  it('respects maxHops and never repeats a provider/key pair', async () => {
    const h = new HealthTracker({ ...cfg, circuitFailureThreshold: 100 });
    const ps = ['a', 'b', 'c', 'd'].map((id) => provider({ id, keys: [{ id: `${id}1`, key: 'x', enabled: true }, { id: `${id}2`, key: 'y', enabled: true }] }));
    const seen: string[] = [];
    const r = await runWithFailover(resolveModel(s(ps), 'gpt-x').candidates, h, async (c, k) => {
      seen.push(`${c.target}#${k.id}`);
      return fail(429, 'rate_limit');
    }, { maxHops: 5 });
    expect(r.ok).toBe(false);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(r.status).toBe(429);
  });

  it('timeouts and network errors are caught and failed over', async () => {
    const h = new HealthTracker(cfg);
    const cands = resolveModel(s([provider({ id: 'a', priority: 0 }), provider({ id: 'b', priority: 1 })]), 'gpt-x').candidates;
    const r = await runWithFailover(cands, h, async (c) => {
      if (c.provider.id === 'a') {
        const e = new Error('timed out');
        e.name = 'TimeoutError';
        throw e;
      }
      return ok();
    }, { maxHops: 5 });
    expect(r.ok).toBe(true);
    expect(r.attempts[0]).toMatchObject({ target: 'a:gpt-x', status: 504, ok: false });
  });

  it('last resort: tries a cooling key when nothing else is available', async () => {
    const h = new HealthTracker(cfg);
    const p = provider({ id: 'p' });
    h.keyFailure('p-k1');
    const r = await runWithFailover(resolveModel(s([p]), 'gpt-x').candidates, h, async () => ok(), { maxHops: 5 });
    expect(r.ok).toBe(true);
  });

  it('releases the half-open probe when it could not reach a verdict', async () => {
    const c = clock();
    const h = new HealthTracker(cfg, c.now);
    const p = provider({ id: 'p', keys: [{ id: 'k', key: 'x', enabled: true }] });
    h.circuitFailure('p:gpt-x');
    h.circuitFailure('p:gpt-x');
    c.advance(10_001);
    const cands = resolveModel(s([p]), 'gpt-x').candidates;
    await runWithFailover(cands, h, async () => fail(429, 'rate_limit'), { maxHops: 5, now: c.now });
    expect(h.circuitState('p:gpt-x')).toBe('half-open');
    expect(h.allowRequest('p:gpt-x')).toBe(true); // probe slot was released
  });

  it('returns 404 when nothing serves the model', async () => {
    const r = await runWithFailover([], new HealthTracker(cfg), async () => ok(), { maxHops: 5 });
    expect(r.status).toBe(404);
  });
});
