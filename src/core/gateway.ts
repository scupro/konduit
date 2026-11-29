// The gateway engine: owns storage, config cache, health, usage and the proxy handlers.
import type { Storage } from './storage.js';
import { ConfigStore } from './config.js';
import { HealthTracker, type HealthSnapshot } from './health.js';
import { UsageAggregator } from './usage.js';
import { Alerter } from './alerts.js';
import { QuotaChecker, RateLimiter, modelAllowed } from './limits.js';
import {
  buildAnthropicNativeCall,
  buildChatCall,
  buildEmbeddingsCall,
  classifyStatus,
  normaliseChatResponse,
  normaliseEmbeddingsResponse,
  rewriteOpenAIStream,
  supportsEmbeddings,
  type AdapterContext,
  type FetchLike,
} from './providers.js';
import { orderCandidates, resolveModel, runWithFailover, type AttemptResult, type Candidate, type FailoverResult } from './router.js';
import { anthropicToOpenAIRequest, openaiStreamToAnthropic, openaiToAnthropicResponse } from './convert/anthropic.js';
import { anthropicStreamError, anthropicUsageCollector, openaiStreamError, openaiUsageCollector, tapSSE, withKeepalive, earlySSE } from './stream.js';
import type { ClientKey, GatewaySnapshot, Settings, Usage, UpstreamKey } from './types.js';
import type { ANRequest, OAChatRequest } from './wire.js';
import { SSE_HEADERS, hourBucket, isoUTC, jsonResponse, parseRetryAfter, sha256Hex } from './util.js';

const HEALTH_SYNC_MS = 30_000;
const HEALTH_WRITE_MS = 10_000;

export interface WaitUntilCtx {
  waitUntil(p: Promise<unknown>): void;
}

export interface GatewayOptions {
  storage: Storage;
  /** Admin password / token. Admin API is disabled without it. */
  adminToken?: string;
  fetch?: FetchLike;
  /** Overrides settings.corsOrigins when set (comma separated env). */
  corsOrigins?: string[];
  configTtlMs?: number;
  usageFlushMs?: number;
  /** Human-readable runtime label shown in the admin UI. */
  runtime?: string;
  now?: () => number;
  random?: () => number;
}

/** The pseudo client key used by the admin playground. */
export const ADMIN_CLIENT: ClientKey = {
  id: 'admin-playground',
  name: 'Admin playground',
  hash: '',
  prefix: '',
  enabled: true,
  createdAt: isoUTC(0),
};

type ApiFormat = 'openai' | 'anthropic';

export class Gateway {
  readonly storage: Storage;
  readonly config: ConfigStore;
  readonly health: HealthTracker;
  readonly usage: UsageAggregator;
  readonly alerter: Alerter;
  readonly limiter: RateLimiter;
  readonly quota: QuotaChecker;
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly random: () => number;
  private initPromise: Promise<void> | null = null;
  private healthLoadedAt = 0;
  private lastHealthSave = 0;
  private lastPrune = 0;
  /** Background jobs created during a request, drained into waitUntil. */
  private background: Promise<unknown>[] = [];

  constructor(public opts: GatewayOptions) {
    this.storage = opts.storage;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.fetch = opts.fetch ?? ((i, init) => fetch(i, init));
    this.config = new ConfigStore(this.storage, opts.configTtlMs ?? 10_000, this.now);
    this.health = new HealthTracker(
      { cooldownBaseMs: 5000, cooldownMaxMs: 600_000, circuitFailureThreshold: 3, circuitOpenMs: 30_000, circuitOpenMaxMs: 600_000 },
      this.now,
    );
    this.usage = new UsageAggregator(this.storage, opts.usageFlushMs ?? 0, this.now);
    this.alerter = new Alerter((i, init) => this.fetch(String(i), init), 10 * 60_000, this.now);
    this.limiter = new RateLimiter(this.now);
    this.quota = new QuotaChecker(this.storage, this.usage, 30_000, this.now);
    this.health.listeners.push((e) => {
      void this.config.snapshot().then((snap) => {
        const p = this.alerter.send(snap.settings.alerts, 'circuitOpen', e.target, `Circuit OPEN for ${e.target}: ${e.error ?? ''}`);
        if (p) this.background.push(p);
      });
    });
  }

  init(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.storage.init().catch((e) => {
      this.initPromise = null;
      throw e;
    });
    return this.initPromise;
  }

  async snapshot(): Promise<GatewaySnapshot> {
    await this.init();
    const snap = await this.config.snapshot();
    this.applySettings(snap.settings);
    // Shared health: pick up status codes / cooldowns other instances saw (one read per 30 s).
    if (snap.settings.persistHealth && this.now() - this.healthLoadedAt > HEALTH_SYNC_MS) await this.loadHealth();
    return snap;
  }

  /** Merge the stored health snapshot into this instance. */
  async loadHealth(): Promise<void> {
    this.healthLoadedAt = this.now();
    const raw = await this.storage.getState('health').catch(() => null);
    if (raw) {
      try {
        this.health.restore(JSON.parse(raw) as HealthSnapshot);
      } catch {
        /* ignore a corrupt snapshot */
      }
    }
  }

  /** Read-merge-write so one instance does not erase what another recorded. */
  async saveHealth(): Promise<void> {
    await this.loadHealth();
    await this.storage.setState('health', JSON.stringify(this.health.snapshot()));
  }

  private applySettings(s: Settings) {
    Object.assign(this.health.cfg, {
      cooldownBaseMs: s.cooldownBaseMs,
      cooldownMaxMs: s.cooldownMaxMs,
      circuitFailureThreshold: s.circuitFailureThreshold,
      circuitOpenMs: s.circuitOpenMs,
      circuitOpenMaxMs: s.circuitOpenMaxMs,
    });
  }

  corsOrigins(snap: GatewaySnapshot): string[] {
    return this.opts.corsOrigins?.length ? this.opts.corsOrigins : snap.settings.corsOrigins;
  }

  defer(ctx: WaitUntilCtx | undefined, p: Promise<unknown>) {
    const safe = p.catch((e) => console.error('background job failed', e));
    if (ctx) ctx.waitUntil(safe);
  }

  /** Housekeeping after each request: usage flush, health snapshot, pruning, alerts. */
  afterRequest(ctx: WaitUntilCtx | undefined, snap: GatewaySnapshot) {
    if (this.usage.shouldFlush()) this.defer(ctx, this.usage.flush());
    const s = snap.settings;
    // Writes happen only when a key or circuit changed state (error, recovery), at most every 10 s.
    if (s.persistHealth && this.health.dirty && this.now() - this.lastHealthSave > HEALTH_WRITE_MS) {
      this.lastHealthSave = this.now();
      this.health.dirty = false;
      this.defer(ctx, this.saveHealth());
    }
    if (this.now() - this.lastPrune > 6 * 3600_000) {
      this.lastPrune = this.now();
      const cutoff = hourBucket(this.now() - s.usageRetentionDays * 86400_000);
      this.defer(ctx, this.storage.pruneUsage(cutoff));
    }
    const bg = this.background.splice(0);
    for (const p of bg) this.defer(ctx, p);
  }

  /* ----------------------------- client auth ----------------------------- */

  async authenticate(req: Request, snap: GatewaySnapshot): Promise<ClientKey | null> {
    const auth = req.headers.get('authorization');
    let token = auth?.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
    token ??= req.headers.get('x-api-key') ?? req.headers.get('x-goog-api-key');
    if (!token) return null;
    const hash = await sha256Hex(token);
    const key = snap.clientKeys.find((k) => k.hash === hash);
    if (!key || !key.enabled) return null;
    if (key.expiresAt && Date.parse(key.expiresAt) < this.now()) return null;
    return key;
  }

  /** Model permission, rpm and quota checks. Returns an error Response or null. */
  async checkLimits(key: ClientKey, model: string, fmt: ApiFormat, snap: GatewaySnapshot): Promise<Response | null> {
    if (key === ADMIN_CLIENT) return null;
    if (!modelAllowed(key, model)) return apiError(fmt, 403, 'permission_error', `model "${model}" is not allowed for this key`);
    if (key.rpm) {
      const wait = this.limiter.check(key.id, key.rpm);
      if (wait) return apiError(fmt, 429, 'rate_limit_error', 'rate limit exceeded', { 'retry-after': String(Math.ceil(wait / 1000)) });
    }
    const q = await this.quota.check(key);
    if (q) {
      const p = this.alerter.send(snap.settings.alerts, 'quota', key.id, `Client key "${key.name}": ${q}`);
      if (p) this.background.push(p);
      return apiError(fmt, 429, 'rate_limit_error', q);
    }
    return null;
  }

  /* ------------------------------ upstream ------------------------------ */

  private adapterCtx(c: Candidate, key: UpstreamKey, publicModel: string, snap: GatewaySnapshot): AdapterContext {
    return {
      provider: c.provider,
      key,
      model: c.model,
      publicModel,
      defaultMaxTokens: snap.settings.defaultMaxTokens,
      fetch: this.fetch,
    };
  }

  /**
   * No timeout by default (timeoutMs 0 / unset). When one is set it bounds only the wait for
   * the upstream's response headers; once they arrive the timer is cleared, so a long stream
   * or a slow body is never cut off mid-response.
   */
  private async send(url: string, init: RequestInit, timeoutMs: number | undefined): Promise<Response> {
    if (!timeoutMs || timeoutMs <= 0) return this.fetch(url, init);
    const ac = new AbortController();
    const timer = setTimeout(() => { const e = new Error(`upstream timeout after ${timeoutMs}ms`); e.name = "TimeoutError"; ac.abort(e); }, timeoutMs);
    try {
      return await this.fetch(url, { ...init, signal: ac.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Turn a non-2xx upstream response into a failed attempt. */
  private async failure(res: Response): Promise<AttemptResult> {
    const text = await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      kind: classifyStatus(res.status),
      error: text.slice(0, 500) || res.statusText,
      retryAfterMs: parseRetryAfter(res.headers.get('retry-after'), this.now()),
      response: new Response(text, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } }),
    };
  }

  private failover(candidates: Candidate[], snap: GatewaySnapshot, attempt: (c: Candidate, k: UpstreamKey) => Promise<AttemptResult>) {
    return runWithFailover(candidates, this.health, attempt, {
      maxHops: snap.settings.maxHops,
      now: this.now,
      onKeyFailure: ({ provider, key, status, error }) => {
        const p = this.alerter.send(
          snap.settings.alerts,
          'keyFailure',
          key.id,
          `Upstream key ${key.label || key.id} of ${provider.name} failed with ${status}: ${error.slice(0, 200)}`,
        );
        if (p) this.background.push(p);
      },
    });
  }

  private record(
    ctx: WaitUntilCtx | undefined,
    clientKey: ClientKey,
    r: FailoverResult,
    publicModel: string,
    usage: Usage,
    ok: boolean,
    t0: number,
  ) {
    const providerId = r.candidate?.provider.id ?? '-';
    this.usage.add({
      clientKeyId: clientKey.id,
      providerId,
      model: publicModel,
      ok,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      latencyMs: this.now() - t0,
    });
    this.quota.record(clientKey.id, 1, usage.promptTokens + usage.completionTokens);
    // Streams finish after the handler returned, so flush from here too.
    if (ctx && this.usage.shouldFlush()) this.defer(ctx, this.usage.flush());
  }

  private routeHeaders(r: FailoverResult): Record<string, string> {
    const h: Record<string, string> = { 'x-konduit-attempts': String(r.attempts.length) };
    if (r.candidate) {
      h['x-konduit-provider'] = r.candidate.provider.id;
      h['x-konduit-model'] = r.candidate.model;
    }
    return h;
  }

  private failed(fmt: ApiFormat, r: FailoverResult): Response {
    const headers = this.routeHeaders(r);
    if (r.response && r.lastFailure && r.lastFailure.kind === 'client') {
      // Forward the upstream's own 4xx error body (useful for the client to fix its request).
      const h = new Headers(r.response.headers);
      for (const [k, v] of Object.entries(headers)) h.set(k, v);
      return new Response(r.response.body, { status: r.response.status, headers: h });
    }
    const status = r.status === 404 && !r.attempts.length ? 404 : r.status >= 400 ? (r.status === 429 ? 429 : 502) : 502;
    const msg = r.attempts.length
      ? `all upstreams failed after ${r.attempts.length} attempt(s); last error: ${r.error}`
      : (r.error ?? 'no route');
    return apiError(fmt, status, status === 404 ? 'not_found_error' : 'api_error', msg, headers);
  }

  /* ------------------------- /v1/chat/completions ------------------------- */

  async chatCompletions(body: OAChatRequest, clientKey: ClientKey, snap: GatewaySnapshot, ctx?: WaitUntilCtx): Promise<Response> {
    if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages))
      return apiError('openai', 400, 'invalid_request_error', '"model" and "messages" are required');
    const limited = await this.checkLimits(clientKey, body.model, 'openai', snap);
    if (limited) return limited;
    if (body.stream) return earlySSE('openai', () => this.chatRoute(body, clientKey, snap, ctx), SSE_HEADERS);
    return this.chatRoute(body, clientKey, snap, ctx);
  }

  private async chatRoute(body: OAChatRequest, clientKey: ClientKey, snap: GatewaySnapshot, ctx?: WaitUntilCtx): Promise<Response> {
    const t0 = this.now();
    const res = resolveModel(snap, body.model);
    const candidates = orderCandidates(res, this.health, this.random);
    const r = await this.failover(candidates, snap, async (c, key) => {
      const actx = this.adapterCtx(c, key, body.model, snap);
      const call = await buildChatCall(body, actx);
      const up = await this.send(call.url, call.init, c.provider.timeoutMs ?? snap.settings.upstreamTimeoutMs);
      if (!up.ok) return this.failure(up);
      return { ok: true, response: await normaliseChatResponse(up, body, actx) };
    });
    if (!r.ok || !r.response) {
      this.record(ctx, clientKey, r, body.model, { promptTokens: 0, completionTokens: 0 }, false, t0);
      return this.failed('openai', r);
    }
    const headers = { ...this.routeHeaders(r) };
    if (body.stream) {
      const col = openaiUsageCollector();
      let stream = tapSSE(r.response.body!, col.onEvent, ({ completed }) =>
        this.record(ctx, clientKey, r, body.model, col.usage, completed && !col.error, t0),
      openaiStreamError);
      if (!body.stream_options?.include_usage) stream = rewriteOpenAIStream(stream, { model: body.model, includeUsage: false });
      return new Response(withKeepalive(stream), { status: 200, headers: { ...SSE_HEADERS, ...headers } });
    }
    const data = (await r.response.json()) as any;
    this.record(
      ctx,
      clientKey,
      r,
      body.model,
      { promptTokens: data.usage?.prompt_tokens ?? 0, completionTokens: data.usage?.completion_tokens ?? 0 },
      true,
      t0,
    );
    return jsonResponse(data, 200, headers);
  }

  /* ----------------------------- /v1/messages ----------------------------- */

  async messages(
    body: ANRequest,
    clientKey: ClientKey,
    snap: GatewaySnapshot,
    reqHeaders: Headers,
    ctx?: WaitUntilCtx,
  ): Promise<Response> {
    if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages))
      return apiError('anthropic', 400, 'invalid_request_error', '"model" and "messages" are required');
    const limited = await this.checkLimits(clientKey, body.model, 'anthropic', snap);
    if (limited) return limited;
    if (body.stream) return earlySSE('anthropic', () => this.messagesRoute(body, clientKey, snap, reqHeaders, ctx), SSE_HEADERS);
    return this.messagesRoute(body, clientKey, snap, reqHeaders, ctx);
  }

  private async messagesRoute(
    body: ANRequest,
    clientKey: ClientKey,
    snap: GatewaySnapshot,
    reqHeaders: Headers,
    ctx?: WaitUntilCtx,
  ): Promise<Response> {
    const t0 = this.now();
    const candidates = orderCandidates(resolveModel(snap, body.model), this.health, this.random);
    let oaReq: OAChatRequest | null = null;

    const r = await this.failover(candidates, snap, async (c, key) => {
      const actx = this.adapterCtx(c, key, body.model, snap);
      const timeout = c.provider.timeoutMs ?? snap.settings.upstreamTimeoutMs;
      if (c.provider.type === 'anthropic') {
        // Native passthrough: lossless (thinking signatures, cache_control, server tools).
        const call = buildAnthropicNativeCall(body, actx, reqHeaders);
        const up = await this.send(call.url, call.init, timeout);
        if (!up.ok) return this.failure(up);
        if (body.stream) return { ok: true, response: new Response(up.body, { status: 200, headers: SSE_HEADERS }) };
        const data = (await up.json()) as any;
        return { ok: true, response: jsonResponse({ ...data, model: body.model }) };
      }
      oaReq ??= anthropicToOpenAIRequest(body);
      const call = await buildChatCall(oaReq, actx);
      const up = await this.send(call.url, call.init, timeout);
      if (!up.ok) return this.failure(up);
      const oa = await normaliseChatResponse(up, oaReq, actx);
      if (body.stream) {
        return { ok: true, response: new Response(openaiStreamToAnthropic(oa.body!, { model: body.model }), { status: 200, headers: SSE_HEADERS }) };
      }
      return { ok: true, response: jsonResponse(openaiToAnthropicResponse((await oa.json()) as any, body.model)) };
    });

    if (!r.ok || !r.response) {
      this.record(ctx, clientKey, r, body.model, { promptTokens: 0, completionTokens: 0 }, false, t0);
      return this.failed('anthropic', r);
    }
    const headers = this.routeHeaders(r);
    if (body.stream) {
      const col = anthropicUsageCollector();
      const stream = tapSSE(r.response.body!, col.onEvent, ({ completed }) =>
        this.record(ctx, clientKey, r, body.model, col.usage, completed && !col.error, t0),
      anthropicStreamError);
      return new Response(withKeepalive(stream), { status: 200, headers: { ...SSE_HEADERS, ...headers } });
    }
    const data = (await r.response.json()) as any;
    const u = data.usage ?? {};
    this.record(
      ctx,
      clientKey,
      r,
      body.model,
      {
        promptTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        completionTokens: u.output_tokens ?? 0,
      },
      true,
      t0,
    );
    return jsonResponse(data, 200, headers);
  }

  /* ---------------------------- /v1/embeddings ---------------------------- */

  async embeddings(body: any, clientKey: ClientKey, snap: GatewaySnapshot, ctx?: WaitUntilCtx): Promise<Response> {
    if (!body || typeof body.model !== 'string' || body.input == null)
      return apiError('openai', 400, 'invalid_request_error', '"model" and "input" are required');
    const limited = await this.checkLimits(clientKey, body.model, 'openai', snap);
    if (limited) return limited;
    const t0 = this.now();
    const candidates = orderCandidates(
      resolveModel(snap, body.model, (p) => supportsEmbeddings(p.type)),
      this.health,
      this.random,
    );
    const r = await this.failover(candidates, snap, async (c, key) => {
      const actx = this.adapterCtx(c, key, body.model, snap);
      const call = buildEmbeddingsCall(body, actx);
      const up = await this.send(call.url, call.init, c.provider.timeoutMs ?? snap.settings.upstreamTimeoutMs);
      if (!up.ok) return this.failure(up);
      return { ok: true, response: await normaliseEmbeddingsResponse(up, body, actx) };
    });
    if (!r.ok || !r.response) {
      this.record(ctx, clientKey, r, body.model, { promptTokens: 0, completionTokens: 0 }, false, t0);
      return this.failed('openai', r);
    }
    const data = (await r.response.json()) as any;
    this.record(ctx, clientKey, r, body.model, { promptTokens: data.usage?.prompt_tokens ?? 0, completionTokens: 0 }, true, t0);
    return jsonResponse(data, 200, this.routeHeaders(r));
  }

  /* ------------------------------ /v1/models ------------------------------ */

  listModels(snap: GatewaySnapshot, clientKey: ClientKey): Response {
    const seen = new Map<string, string>();
    for (const a of snap.aliases) seen.set(a.id, 'konduit-alias');
    for (const p of snap.providers) {
      if (!p.enabled) continue;
      for (const m of p.models) if (m.enabled && !seen.has(m.id)) seen.set(m.id, p.id);
    }
    const created = Math.floor(this.now() / 1000);
    const data = [...seen.entries()]
      .filter(([id]) => clientKey === ADMIN_CLIENT || modelAllowed(clientKey, id))
      .map(([id, owner]) => ({
        id,
        object: 'model',
        created,
        owned_by: owner,
        // Anthropic-style fields so /v1/models also satisfies Anthropic SDK clients.
        type: 'model',
        display_name: id,
        created_at: isoUTC(created * 1000),
      }));
    return jsonResponse({
      object: 'list',
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data[data.length - 1]?.id ?? null,
    });
  }
}

/** Hono's executionCtx throws when the runtime gave none (e.g. tests); make it optional. */
export function execCtx(c: { executionCtx: unknown }): WaitUntilCtx | undefined {
  try {
    return c.executionCtx as WaitUntilCtx;
  } catch {
    return undefined;
  }
}

export function apiError(fmt: ApiFormat, status: number, type: string, message: string, headers: Record<string, string> = {}): Response {
  if (fmt === 'anthropic') return jsonResponse({ type: 'error', error: { type, message } }, status, headers);
  return jsonResponse({ error: { message, type, code: status } }, status, headers);
}
