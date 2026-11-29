// Admin API (JSON) used by the dashboard. Everything here requires admin auth.
import { Hono, type Context } from 'hono';
import type { Gateway } from './gateway.js';
import { ADMIN_CLIENT, execCtx } from './gateway.js';
import type { Alias, ClientKey, Provider, Settings, UpstreamKey } from './types.js';
import { mergeSettings, normaliseProvider } from './config.js';
import { fetchUpstreamModels, DEFAULT_BASE_URL } from './providers.js';
import { summariseUsage } from './usage.js';
import { hourBucket, isoUTC, hmacHex, maskSecret, randomId, safeEqual, sha256Hex } from './util.js';
import { PROJECT_NAME, PROJECT_VERSION } from './project.js';
import { KINDS } from './storage.js';

const SESSION_TTL_MS = 7 * 86400_000;
const MASK = '••••';

export async function makeSession(adminToken: string, now: number): Promise<string> {
  const exp = now + SESSION_TTL_MS;
  return `${exp}.${await hmacHex(adminToken, `admin-session:${exp}`)}`;
}

export async function verifyAdmin(adminToken: string | undefined, presented: string | null, now: number): Promise<boolean> {
  if (!adminToken || !presented) return false;
  if (safeEqual(presented, adminToken)) return true; // raw token (scripts / curl)
  const dot = presented.indexOf('.');
  if (dot < 0) return false;
  const exp = Number(presented.slice(0, dot));
  if (!Number.isFinite(exp) || exp < now) return false;
  const sig = await hmacHex(adminToken, `admin-session:${exp}`);
  return safeEqual(presented.slice(dot + 1), sig);
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || randomId('p', 3)
  );
}

function maskProvider(p: Provider, gw: Gateway) {
  return {
    ...p,
    keys: p.keys.map((k) => ({
      id: k.id,
      label: k.label ?? '',
      enabled: k.enabled,
      weight: k.weight ?? 1,
      masked: maskSecret(k.key),
      available: gw.health.isKeyAvailable(k.id),
      cooldownRemainingMs: Math.max(0, gw.health.keyCooldownUntil(k.id) - gw.now()),
    })),
  };
}

function maskSettings(s: Settings) {
  return {
    ...s,
    alerts: {
      ...s.alerts,
      telegramBotToken: s.alerts.telegramBotToken ? maskSecret(s.alerts.telegramBotToken) : '',
      slackWebhookUrl: s.alerts.slackWebhookUrl ? maskSecret(s.alerts.slackWebhookUrl) : '',
    },
  };
}

const isMasked = (v: unknown) => typeof v === 'string' && v.includes(MASK);

function parseKeysText(text: unknown): string[] {
  if (Array.isArray(text)) return text.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof text !== 'string') return [];
  return text
    .split(/[\n,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function newKey(key: string, label?: string): UpstreamKey {
  return { id: randomId('k_', 6), key, label: label ?? '', enabled: true, weight: 1 };
}

/** Merge keys from the UI (masked) with the stored ones (plaintext). */
function mergeKeys(existing: UpstreamKey[], incoming: any[]): UpstreamKey[] {
  const byId = new Map(existing.map((k) => [k.id, k]));
  const out: UpstreamKey[] = [];
  for (const k of incoming ?? []) {
    const old = k.id ? byId.get(k.id) : undefined;
    const plain = typeof k.key === 'string' && k.key && !isMasked(k.key) ? k.key.trim() : undefined;
    if (old) {
      out.push({ ...old, key: plain ?? old.key, label: k.label ?? old.label, enabled: k.enabled ?? old.enabled, weight: k.weight ?? old.weight });
    } else if (plain) {
      out.push({ ...newKey(plain, k.label), enabled: k.enabled ?? true, weight: k.weight ?? 1 });
    }
  }
  return out;
}

function sanitizeProvider(body: any, existing?: Provider): Provider {
  const type = body.type ?? existing?.type ?? 'openai-compatible';
  if (!['openai', 'anthropic', 'gemini', 'openrouter', 'openai-compatible'].includes(type)) throw new Error('invalid provider type');
  const p: Provider = {
    id: existing?.id ?? (body.id ? slug(body.id) : slug(body.name ?? type)),
    name: String(body.name ?? existing?.name ?? type),
    type,
    baseUrl: (body.baseUrl ?? existing?.baseUrl ?? '').trim() || undefined,
    enabled: body.enabled ?? existing?.enabled ?? true,
    priority: Number(body.priority ?? existing?.priority ?? 0),
    weight: Number(body.weight ?? existing?.weight ?? 1),
    keys: existing?.keys ?? [],
    models: Array.isArray(body.models)
      ? body.models
          .filter((m: any) => m && m.id)
          .map((m: any) => ({
            id: String(m.id).trim(),
            enabled: m.enabled !== false,
            ...(m.priority !== undefined && m.priority !== null && m.priority !== '' ? { priority: Number(m.priority) } : {}),
            ...(m.weight ? { weight: Number(m.weight) } : {}),
          }))
      : (existing?.models ?? []),
    allowUnlistedModels: body.allowUnlistedModels ?? existing?.allowUnlistedModels ?? false,
    headers: body.headers ?? existing?.headers,
    timeoutMs: 'timeoutMs' in body ? (Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : undefined) : existing?.timeoutMs,
  };
  if (type === 'openai-compatible' && !p.baseUrl) throw new Error('baseUrl is required for openai-compatible providers');
  if (Array.isArray(body.keys)) p.keys = mergeKeys(existing?.keys ?? [], body.keys);
  if (body.keysText) p.keys = [...p.keys, ...parseKeysText(body.keysText).map((k) => newKey(k))];
  return normaliseProvider(p);
}

export function adminRoutes(gw: Gateway) {
  const app = new Hono();
  const loginFailures = new Map<string, { n: number; at: number }>();

  const write = async (fn: () => Promise<unknown>) => {
    await fn();
    gw.config.invalidate();
  };
  const snap = () => gw.snapshot();
  const bad = (c: Context, msg: string, status: 400 | 404 = 400) => c.json({ error: msg }, status);

  app.post('/login', async (c) => {
    if (!gw.opts.adminToken) return c.json({ error: 'ADMIN_TOKEN is not configured on the server' }, 503);
    const ip = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';
    const f = loginFailures.get(ip);
    if (f && f.n >= 10 && gw.now() - f.at < 15 * 60_000) return c.json({ error: 'too many attempts, try later' }, 429);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.password !== 'string' || !safeEqual(body.password, gw.opts.adminToken)) {
      loginFailures.set(ip, { n: (f && gw.now() - f.at < 15 * 60_000 ? f.n : 0) + 1, at: gw.now() });
      return c.json({ error: 'invalid password' }, 401);
    }
    loginFailures.delete(ip);
    return c.json({ token: await makeSession(gw.opts.adminToken, gw.now()), expiresInMs: SESSION_TTL_MS });
  });

  // ---- everything below needs auth ----
  app.use('*', async (c, next) => {
    if (c.req.path.endsWith('/login')) return next();
    if (!gw.opts.adminToken) return c.json({ error: 'ADMIN_TOKEN is not configured on the server' }, 503);
    const h = c.req.header('authorization');
    const tok = h?.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
    if (!(await verifyAdmin(gw.opts.adminToken, tok, gw.now()))) return c.json({ error: 'unauthorized' }, 401);
    await next();
    c.header('cache-control', 'no-store');
  });

  app.get('/info', async (c) => {
    const s = await snap();
    return c.json({
      name: PROJECT_NAME,
      version: PROJECT_VERSION,
      storage: gw.storage.name,
      runtime: gw.opts.runtime ?? 'unknown',
      counts: {
        providers: s.providers.length,
        keys: s.providers.reduce((a, p) => a + p.keys.length, 0),
        models: s.providers.reduce((a, p) => a + p.models.filter((m) => m.enabled).length, 0),
        aliases: s.aliases.length,
        clientKeys: s.clientKeys.length,
      },
      defaults: DEFAULT_BASE_URL,
    });
  });

  /* ----------------------------- providers ----------------------------- */

  app.get('/providers', async (c) => {
    const s = await snap();
    return c.json(s.providers.sort((a, b) => a.priority - b.priority).map((p) => maskProvider(p, gw)));
  });

  app.post('/providers', async (c) => {
    try {
      const body = await c.req.json();
      const p = sanitizeProvider(body);
      if (await gw.storage.get('providers', p.id)) p.id = `${p.id}-${randomId('', 2)}`;
      await write(() => gw.storage.put('providers', p.id, p));
      return c.json(maskProvider(p, gw), 201);
    } catch (e: any) {
      return bad(c, e.message);
    }
  });

  app.put('/providers/:id', async (c) => {
    const existing = await gw.storage.get<Provider>('providers', c.req.param('id'));
    if (!existing) return bad(c, 'not found', 404);
    try {
      const p = sanitizeProvider(await c.req.json(), normaliseProvider(existing));
      await write(() => gw.storage.put('providers', p.id, p));
      return c.json(maskProvider(p, gw));
    } catch (e: any) {
      return bad(c, e.message);
    }
  });

  app.delete('/providers/:id', async (c) => {
    await write(() => gw.storage.delete('providers', c.req.param('id')));
    return c.json({ ok: true });
  });

  app.post('/providers/:id/keys', async (c) => {
    const existing = await gw.storage.get<Provider>('providers', c.req.param('id'));
    if (!existing) return bad(c, 'not found', 404);
    const body = await c.req.json().catch(() => ({}));
    const keys = parseKeysText(body.keys);
    if (!keys.length) return bad(c, 'no keys given');
    const have = new Set(existing.keys.map((k) => k.key));
    const added = keys.filter((k) => !have.has(k)).map((k) => newKey(k, body.label));
    const p = { ...existing, keys: [...existing.keys, ...added] };
    await write(() => gw.storage.put('providers', p.id, p));
    return c.json({ added: added.length, provider: maskProvider(normaliseProvider(p), gw) });
  });

  app.post('/providers/:id/fetch-models', async (c) => {
    const existing = await gw.storage.get<Provider>('providers', c.req.param('id'));
    if (!existing) return bad(c, 'not found', 404);
    const p = normaliseProvider(existing);
    const key = p.keys.find((k) => k.enabled) ?? p.keys[0];
    if (!key) return bad(c, 'provider has no API key');
    try {
      const models = await fetchUpstreamModels(p, key, gw.fetch);
      const body = await c.req.json().catch(() => ({}));
      if (body.merge) {
        const have = new Set(p.models.map((m) => m.id));
        const added = models.filter((m) => !have.has(m)).map((id) => ({ id, enabled: !!body.enable }));
        p.models = [...p.models, ...added];
        await write(() => gw.storage.put('providers', p.id, p));
      }
      return c.json({ models });
    } catch (e: any) {
      return c.json({ error: e.message }, 502);
    }
  });

  app.post('/providers/:id/reset-health', async (c) => {
    const p = await gw.storage.get<Provider>('providers', c.req.param('id'));
    if (!p) return bad(c, 'not found', 404);
    for (const k of p.keys ?? []) gw.health.resetKey(k.id);
    for (const m of p.models ?? []) gw.health.resetCircuit(`${p.id}:${m.id}`);
    return c.json({ ok: true });
  });

  /* ------------------------------ aliases ------------------------------ */

  app.get('/aliases', async (c) => c.json((await snap()).aliases));

  app.put('/aliases/:id', async (c) => {
    const body = await c.req.json();
    const id = String(c.req.param('id')).trim();
    const targets: string[] = (Array.isArray(body.targets) ? body.targets : String(body.targets ?? '').split(/\n|,/))
      .map((t: string) => t.trim())
      .filter(Boolean);
    if (!targets.length) return bad(c, 'targets required');
    const a: Alias = { id, targets, strategy: body.strategy === 'smart' ? 'smart' : 'ordered', description: body.description ?? '' };
    if (body.renameFrom && body.renameFrom !== id) await gw.storage.delete('aliases', body.renameFrom);
    await write(() => gw.storage.put('aliases', id, a));
    return c.json(a);
  });

  app.delete('/aliases/:id', async (c) => {
    await write(() => gw.storage.delete('aliases', c.req.param('id')));
    return c.json({ ok: true });
  });

  /* ----------------------------- client keys ----------------------------- */

  const cleanKeyFields = (body: any) => ({
    ...(body.name !== undefined ? { name: String(body.name) } : {}),
    ...(body.enabled !== undefined ? { enabled: !!body.enabled } : {}),
    ...(body.allowedModels !== undefined
      ? {
          allowedModels: (Array.isArray(body.allowedModels) ? body.allowedModels : String(body.allowedModels).split(/\n|,/))
            .map((s: string) => s.trim())
            .filter(Boolean),
        }
      : {}),
    ...(body.rpm !== undefined ? { rpm: Number(body.rpm) || undefined } : {}),
    ...(body.dailyRequests !== undefined ? { dailyRequests: Number(body.dailyRequests) || undefined } : {}),
    ...(body.monthlyTokens !== undefined ? { monthlyTokens: Number(body.monthlyTokens) || undefined } : {}),
    ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt || undefined } : {}),
  });

  app.get('/client-keys', async (c) => c.json((await snap()).clientKeys.map(({ hash: _h, ...k }) => k)));

  app.post('/client-keys', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const plain = typeof body.key === 'string' && body.key.length >= 16 ? body.key : `sk-kd-${randomId('', 24)}`;
    const k: ClientKey = {
      id: randomId('ck_', 6),
      name: 'key',
      enabled: true,
      createdAt: isoUTC(gw.now()),
      ...cleanKeyFields(body),
      hash: await sha256Hex(plain),
      prefix: plain.slice(0, 10),
    };
    await write(() => gw.storage.put('clientKeys', k.id, k));
    const { hash: _h, ...rest } = k;
    return c.json({ ...rest, key: plain }, 201);
  });

  app.put('/client-keys/:id', async (c) => {
    const k = await gw.storage.get<ClientKey>('clientKeys', c.req.param('id'));
    if (!k) return bad(c, 'not found', 404);
    const u: ClientKey = { ...k, ...cleanKeyFields(await c.req.json()) };
    await write(() => gw.storage.put('clientKeys', u.id, u));
    const { hash: _h, ...rest } = u;
    return c.json(rest);
  });

  app.delete('/client-keys/:id', async (c) => {
    await write(() => gw.storage.delete('clientKeys', c.req.param('id')));
    return c.json({ ok: true });
  });

  /* ------------------------------ settings ------------------------------ */

  app.get('/settings', async (c) => c.json({ ...maskSettings((await snap()).settings), envCorsOverride: gw.opts.corsOrigins ?? null }));

  app.put('/settings', async (c) => {
    const body = await c.req.json();
    const cur = (await snap()).settings;
    const alerts = { ...cur.alerts, ...(body.alerts ?? {}) };
    for (const f of ['telegramBotToken', 'slackWebhookUrl'] as const) if (isMasked(alerts[f])) alerts[f] = cur.alerts[f];
    const next: Settings = mergeSettings({ ...cur, ...body, alerts, id: 'global' });
    if (typeof body.corsOrigins === 'string') next.corsOrigins = body.corsOrigins.split(/[\n,]/).map((s: string) => s.trim()).filter(Boolean);
    for (const n of ['maxHops', 'cooldownBaseMs', 'cooldownMaxMs', 'circuitFailureThreshold', 'circuitOpenMs', 'circuitOpenMaxMs', 'defaultMaxTokens', 'upstreamTimeoutMs', 'usageRetentionDays'] as const)
      next[n] = Math.max(0, Number(next[n]) || 0) || (mergeSettings(null)[n] as number);
    await write(() => gw.storage.put('settings', 'global', next));
    return c.json(maskSettings(next));
  });

  app.post('/alerts/test', async (c) => {
    const s = (await snap()).settings;
    const p = gw.alerter.send(s.alerts, 'test', 'test', 'Test alert ✅');
    if (!p) return bad(c, 'no alert channel configured');
    await p;
    return c.json({ ok: true });
  });

  /* ------------------------------ monitoring ------------------------------ */

  app.get('/usage', async (c) => {
    const hours = Math.min(24 * 400, Math.max(1, Number(c.req.query('hours') ?? 24)));
    await gw.usage.flush();
    const rows = await gw.storage.queryUsage(hourBucket(gw.now() - (hours - 1) * 3600_000), hourBucket(gw.now()));
    const s = await snap();
    const names: Record<string, string> = { [ADMIN_CLIENT.id]: ADMIN_CLIENT.name };
    for (const k of s.clientKeys) names[k.id] = k.name;
    const providerNames: Record<string, string> = {};
    for (const p of s.providers) providerNames[p.id] = p.name;
    return c.json({ hours, ...summariseUsage(rows), keyNames: names, providerNames });
  });

  app.get('/health', async (c) => {
    const snap = await gw.snapshot();
    if (snap.settings.persistHealth) await gw.loadHealth();
    const now = gw.now();
    const rep = gw.health.report();
    // Every configured upstream key, with its latest status code, used or not.
    const keys = snap.providers.flatMap((p) =>
      p.keys.map((k) => {
        const h = gw.health.keyState(k.id);
        const cooling = !!h && h.cooldownUntil > now;
        const state = !p.enabled || !k.enabled ? 'disabled' : cooling ? 'cooling' : !h?.lastAt ? 'unused' : (h.lastStatus ?? 0) >= 400 ? 'error' : 'ok';
        return {
          id: k.id,
          providerId: p.id,
          providerName: p.name,
          label: k.label ?? '',
          masked: maskSecret(k.key),
          state,
          coolingDown: cooling,
          cooldownRemainingMs: cooling ? h!.cooldownUntil - now : 0,
          failures: h?.failures ?? 0,
          lastStatus: h?.lastStatus,
          lastAt: h?.lastAt,
          lastOkAt: h?.lastOkAt,
          lastErrorStatus: h?.lastErrorStatus,
          lastError: h?.lastError,
          lastErrorAt: h?.lastErrorAt,
        };
      }),
    );
    return c.json({ ...rep, keys, shared: !!snap.settings.persistHealth, now });
  });

  /* ------------------------------- backup ------------------------------- */

  app.get('/export', async (c) => {
    const s = await snap();
    const includeSecrets = c.req.query('secrets') !== '0';
    const providers = includeSecrets ? s.providers : s.providers.map((p) => ({ ...p, keys: p.keys.map((k) => ({ ...k, key: '' })) }));
    c.header('content-disposition', `attachment; filename="konduit-backup-${isoUTC(gw.now()).slice(0, 10)}.json"`);
    return c.json({
      format: 'konduit-backup',
      version: 1,
      exportedAt: isoUTC(gw.now()),
      includeSecrets,
      providers,
      aliases: s.aliases,
      clientKeys: s.clientKeys,
      settings: includeSecrets ? s.settings : maskSettings(s.settings),
    });
  });

  app.post('/import', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || body.format !== 'konduit-backup') return bad(c, 'not a backup file');
    const mode = c.req.query('mode') === 'merge' ? 'merge' : 'replace';
    const data: Record<string, { id: string }[]> = {
      providers: (body.providers ?? []).map(normaliseProvider),
      aliases: body.aliases ?? [],
      clientKeys: body.clientKeys ?? [],
      settings: body.settings ? [mergeSettings(body.settings)] : [],
    };
    if (mode === 'merge') {
      for (const kind of KINDS) for (const it of data[kind] ?? []) await gw.storage.put(kind, it.id, it);
    } else {
      await gw.storage.replaceAll(data);
    }
    gw.config.invalidate();
    return c.json({ ok: true, mode, counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])) });
  });

  /* ------------------------------ playground ------------------------------ */

  app.post('/playground/chat', async (c) => {
    const s = await snap();
    const res = await gw.chatCompletions(await c.req.json(), ADMIN_CLIENT, s, execCtx(c));
    gw.afterRequest(execCtx(c), s);
    return res;
  });

  return app;
}
