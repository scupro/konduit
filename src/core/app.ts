// HTTP surface (Hono). Shared by every deploy target.
import { Hono, type Context } from 'hono';
import { Gateway, apiError, execCtx, type GatewayOptions } from './gateway.js';
import { adminRoutes } from './admin.js';
import { UI_HTML } from '../ui/generated.js';
import { PROJECT_NAME, PROJECT_VERSION } from './project.js';

export function createApp(input: Gateway | GatewayOptions) {
  const gw = input instanceof Gateway ? input : new Gateway(input);
  const app = new Hono();

  // ---- CORS for the public API ----
  app.use('/v1/*', async (c, next) => {
    const snap = await gw.snapshot();
    const allowed = gw.corsOrigins(snap);
    const origin = c.req.header('origin');
    let allow: string | null = null;
    if (allowed.includes('*')) allow = '*';
    else if (origin && allowed.includes(origin)) allow = origin;
    if (c.req.method === 'OPTIONS') {
      const h: Record<string, string> = {};
      if (allow) {
        h['access-control-allow-origin'] = allow;
        h['access-control-allow-methods'] = 'GET,POST,OPTIONS';
        h['access-control-allow-headers'] =
          c.req.header('access-control-request-headers') ??
          'authorization,content-type,x-api-key,anthropic-version,anthropic-beta';
        h['access-control-max-age'] = '86400';
        if (allow !== '*') h['vary'] = 'Origin';
      }
      return new Response(null, { status: 204, headers: h });
    }
    await next();
    if (allow) {
      c.res.headers.set('access-control-allow-origin', allow);
      c.res.headers.set('access-control-expose-headers', 'x-konduit-provider,x-konduit-model,x-konduit-attempts');
      if (allow !== '*') c.res.headers.append('vary', 'Origin');
    }
  });

  // ---- client-key auth for /v1 ----
  const withClient = async (
    c: Context,
    fmt: 'openai' | 'anthropic',
    fn: (key: NonNullable<Awaited<ReturnType<Gateway['authenticate']>>>, snap: Awaited<ReturnType<Gateway['snapshot']>>) => Promise<Response>,
  ) => {
    const snap = await gw.snapshot();
    const key = await gw.authenticate(c.req.raw, snap);
    if (!key) return apiError(fmt, 401, 'authentication_error', 'invalid or missing API key');
    try {
      return await fn(key, snap);
    } finally {
      gw.afterRequest(execCtx(c), snap);
    }
  };

  const readJson = async (c: Context) => c.req.json().catch(() => null);

  app.post('/v1/chat/completions', (c) =>
    withClient(c, 'openai', async (key, snap) => gw.chatCompletions(await readJson(c), key, snap, execCtx(c))),
  );
  app.post('/v1/messages', (c) =>
    withClient(c, 'anthropic', async (key, snap) => gw.messages(await readJson(c), key, snap, c.req.raw.headers, execCtx(c))),
  );
  app.post('/v1/messages/count_tokens', (c) =>
    withClient(c, 'anthropic', async () => {
      // Rough estimate (≈4 chars/token) so clients that pre-count (e.g. Claude Code) keep working on any upstream.
      const body = await readJson(c);
      const chars = JSON.stringify(body?.messages ?? []).length + JSON.stringify(body?.system ?? '').length + JSON.stringify(body?.tools ?? []).length;
      return Response.json({ input_tokens: Math.ceil(chars / 4) });
    }),
  );
  app.post('/v1/embeddings', (c) =>
    withClient(c, 'openai', async (key, snap) => gw.embeddings(await readJson(c), key, snap, execCtx(c))),
  );
  app.get('/v1/models', (c) => withClient(c, 'openai', async (key, snap) => gw.listModels(snap, key)));

  // Aliases without the /v1 prefix (some clients drop it).
  app.post('/chat/completions', (c) => app.fetch(rewrite(c.req.raw, '/v1/chat/completions'), c.env, execCtx(c) as any));
  app.get('/models', (c) => app.fetch(rewrite(c.req.raw, '/v1/models'), c.env, execCtx(c) as any));

  // ---- admin ----
  app.route('/admin/api', adminRoutes(gw));
  app.get('/admin', (c) => c.html(UI_HTML));
  app.get('/admin/', (c) => c.html(UI_HTML));
  app.get('/', (c) => c.redirect('/admin'));
  app.get('/healthz', (c) => c.json({ ok: true, name: PROJECT_NAME, version: PROJECT_VERSION, storage: gw.storage.name }));

  app.notFound((c) =>
    c.req.path.startsWith('/v1/')
      ? apiError('openai', 404, 'not_found_error', `unknown endpoint ${c.req.method} ${c.req.path}`)
      : c.json({ error: 'not found' }, 404),
  );
  app.onError((err, c) => {
    console.error(err);
    return c.req.path.startsWith('/v1/messages')
      ? apiError('anthropic', 500, 'api_error', String(err?.message ?? err))
      : apiError('openai', 500, 'server_error', String(err?.message ?? err));
  });

  return Object.assign(app, { gateway: gw });
}

function rewrite(req: Request, path: string): Request {
  const u = new URL(req.url);
  u.pathname = path;
  return new Request(u, req);
}
