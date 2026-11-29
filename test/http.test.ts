import { describe, expect, it, beforeEach } from 'vitest';
import { createApp } from '../src/core/app.js';
import { MemoryStorage } from '../src/storage/memory.js';
import { mockFetch, oaCompletion, parseSSE, provider, sse, type Handler } from './helpers.js';
import type { Provider } from '../src/core/types.js';

const ADMIN = 'admin-secret-123';

interface Setup {
  app: ReturnType<typeof createApp>;
  fetch: ReturnType<typeof mockFetch>;
  key: string;
  waits: Promise<unknown>[];
  req: (path: string, init?: RequestInit & { json?: any; auth?: string | null }) => Promise<Response>;
  admin: (path: string, init?: RequestInit & { json?: any }) => Promise<any>;
}

async function setup(providers: Provider[], routes: Record<string, Handler>, extra: { aliases?: any[] } = {}): Promise<Setup> {
  const storage = new MemoryStorage();
  for (const p of providers) await storage.put('providers', p.id, p);
  for (const a of extra.aliases ?? []) await storage.put('aliases', a.id, a);
  const f = mockFetch(routes);
  const app = createApp({ storage, adminToken: ADMIN, fetch: f as any, random: () => 0 });
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {}, props: {} };
  const req = async (path: string, init: RequestInit & { json?: any; auth?: string | null } = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (init.json !== undefined) headers.set('content-type', 'application/json');
    if (init.auth !== null && !headers.has('x-api-key')) headers.set('authorization', `Bearer ${init.auth ?? s.key}`);
    return app.fetch(
      new Request('http://gw.test' + path, { method: init.method ?? (init.json !== undefined ? 'POST' : 'GET'), headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body }),
      {},
      ctx as any,
    );
  };
  const admin = async (path: string, init: RequestInit & { json?: any } = {}) => {
    const r = await req('/admin/api' + path, { ...init, auth: ADMIN });
    const body = await r.json();
    if (!r.ok) throw Object.assign(new Error(JSON.stringify(body)), { status: r.status });
    return body;
  };
  const s: Setup = { app, fetch: f, key: '', waits, req, admin };
  s.key = (await admin('/client-keys', { json: { name: 'test' } })).key;
  return s;
}

const flush = async (s: Setup) => {
  await Promise.all(s.waits);
  await s.app.gateway.usage.flush();
};

describe('auth', () => {
  it('rejects missing / wrong client keys and accepts x-api-key', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => Response.json(oaCompletion('hi')) });
    expect((await s.req('/v1/models', { auth: null })).status).toBe(401);
    expect((await s.req('/v1/models', { auth: 'sk-wrong' })).status).toBe(401);
    expect((await s.req('/v1/models', { auth: null, headers: { 'x-api-key': s.key } })).status).toBe(200);
  });

  it('admin API requires a session; login issues one', async () => {
    const s = await setup([], {});
    expect((await s.req('/admin/api/info', { auth: 'nope' })).status).toBe(401);
    const bad = await s.req('/admin/api/login', { json: { password: 'x' }, auth: null });
    expect(bad.status).toBe(401);
    const good = await (await s.req('/admin/api/login', { json: { password: ADMIN }, auth: null })).json();
    const r = await s.req('/admin/api/info', { auth: good.token });
    expect(r.status).toBe(200);
    expect((await r.json()).name).toBe('Konduit');
  });

  it('serves the dashboard', async () => {
    const s = await setup([], {});
    const r = await s.req('/admin', { auth: null });
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('Konduit');
    expect(html).toContain('正體中文');
    expect(html).not.toContain('\u7e41\u9ad4\u4e2d\u6587'); // the UI must say 正體中文
  });
});

describe('/v1/chat/completions', () => {
  it('proxies non-stream to an OpenAI-compatible upstream and records usage', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => Response.json(oaCompletion('hello')) });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-konduit-provider')).toBe('a');
    const d = await r.json();
    expect(d.choices[0].message.content).toBe('hello');
    expect(d.model).toBe('gpt-x');
    expect(s.fetch.calls[0].url).toBe('https://a.test/v1/chat/completions');
    expect((s.fetch.calls[0].init.headers as any).authorization).toBe('Bearer sk-a-1');
    await flush(s);
    const u = await s.admin('/usage?hours=1');
    expect(u.total).toMatchObject({ requests: 1, errors: 0, promptTokens: 10, completionTokens: 5 });
    expect(u.byProvider[0].key).toBe('a');
  });

  it('streams and strips the usage chunk unless requested', async () => {
    const body = sse([
      { id: 'x', object: 'chat.completion.chunk', model: 'up', choices: [{ index: 0, delta: { role: 'assistant', content: 'He' }, finish_reason: null }] },
      { id: 'x', object: 'chat.completion.chunk', model: 'up', choices: [{ index: 0, delta: { content: 'y' }, finish_reason: 'stop' }] },
      { id: 'x', object: 'chat.completion.chunk', model: 'up', choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
      '[DONE]',
    ]);
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const evs = parseSSE(await r.text());
    expect(evs.some((e) => e.data !== '[DONE]' && e.data.usage)).toBe(false);
    expect(evs.filter((e) => e.data !== '[DONE]').every((e) => e.data.model === 'gpt-x')).toBe(true);
    expect(s.fetch.calls[0].json.stream_options).toEqual({ include_usage: true });
    await flush(s);
    const u = await s.admin('/usage?hours=1');
    expect(u.total).toMatchObject({ requests: 1, promptTokens: 4, completionTokens: 2 });

    const r2 = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] } });
    expect(parseSSE(await r2.text()).some((e) => e.data !== '[DONE]' && e.data.usage)).toBe(true);
  });

  it('provider timeout bounds time-to-headers only, never cuts a long stream', async () => {
    const chunks = sse([
      { id: 'x', object: 'chat.completion.chunk', model: 'up', choices: [{ index: 0, delta: { role: 'assistant', content: 'a' }, finish_reason: null }] },
      { id: 'x', object: 'chat.completion.chunk', model: 'up', choices: [{ index: 0, delta: { content: 'b' }, finish_reason: null }] },
      { id: 'x', object: 'chat.completion.chunk', model: 'up', choices: [{ index: 0, delta: { content: 'c' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]).split(/(?<=\n\n)/);
    const slowStream = (_u: URL, init: any) => {
      const enc = new TextEncoder();
      let i = 0;
      const stream = new ReadableStream({
        async pull(ctrl) {
          if (init.signal?.aborted) return ctrl.error(init.signal.reason);
          if (i >= chunks.length) return ctrl.close();
          await new Promise((r) => setTimeout(r, 40));
          if (init.signal?.aborted) return ctrl.error(init.signal.reason);
          ctrl.enqueue(enc.encode(chunks[i++]));
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    };
    const s = await setup([provider({ id: 'a', timeoutMs: 60 })], { 'a.test': slowStream as any });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    const text = await r.text(); // ~160ms of streaming, well past the 60ms timeout
    expect(text).toContain('[DONE]');
    expect(parseSSE(text).filter((e) => e.data !== '[DONE]').map((e) => e.data.choices[0].delta.content).join('')).toBe('abc');
  });

  it('streaming answers headers before any upstream responds; routing failure arrives in-band', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async () => {
      await gate;
      return new Response(JSON.stringify({ error: { message: 'model overloaded' } }), { status: 503 });
    };
    const s = await setup([provider({ id: 'a' })], { 'a.test': slow as any });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(200); // returned while the upstream is still silent
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    release();
    const evs = parseSSE(await r.text());
    const err = evs.find((e) => e.data !== '[DONE]' && e.data.error);
    expect(err?.data.error.message).toContain('model overloaded');
    expect(evs.at(-1)?.data).toBe('[DONE]');
  });

  it('a stream that breaks mid-response ends with an in-band API error, not a dropped connection', async () => {
    const first = sse([{ id: 'x', object: 'chat.completion.chunk', model: 'up', choices: [{ index: 0, delta: { role: 'assistant', content: 'par' }, finish_reason: null }] }]);
    const broken = () => {
      let sent = false;
      const stream = new ReadableStream({
        pull(ctrl) {
          if (!sent) { sent = true; ctrl.enqueue(new TextEncoder().encode(first)); return; }
          ctrl.error(Object.assign(new Error('connection reset by upstream'), { name: 'TypeError' }));
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    };
    const s = await setup([provider({ id: 'a' })], { 'a.test': broken as any });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    const evs = parseSSE(await r.text()); // must not throw
    const err = evs.find((e) => e.data !== '[DONE]' && e.data.error);
    expect(err?.data.error).toMatchObject({ type: 'upstream_error', code: 502 });
    expect(err?.data.error.message).toContain('connection reset by upstream');
    expect(evs.at(-1)?.data).toBe('[DONE]');

    const r2 = await s.req('/v1/messages', { json: { model: 'gpt-x', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    const evs2 = parseSSE(await r2.text());
    expect(evs2.at(-1)).toMatchObject({ event: 'error', data: { type: 'error', error: { type: 'api_error' } } });
    await flush(s);
    expect((await s.admin('/usage?hours=1')).total).toMatchObject({ requests: 2, errors: 2 });
  });

  it('routes to Anthropic with conversion (non-stream + stream)', async () => {
    const anth = provider({ id: 'claude', type: 'anthropic', baseUrl: 'https://anthropic.test', models: [{ id: 'claude-x', enabled: true }] });
    const s = await setup([anth], {
      'anthropic.test': (_u, init) =>
        init.json.stream
          ? new Response(
              sse(
                [
                  { type: 'message_start', message: { usage: { input_tokens: 7, output_tokens: 1 } } },
                  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'streamed' } },
                  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
                  { type: 'message_stop' },
                ],
                { named: true },
              ),
            )
          : Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'from claude' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } }),
    });
    const r = await s.req('/v1/chat/completions', { json: { model: 'claude-x', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }] } });
    const d = await r.json();
    expect(d.choices[0].message.content).toBe('from claude');
    expect(d.usage.total_tokens).toBe(5);
    const call = s.fetch.calls[0];
    expect(call.url).toBe('https://anthropic.test/v1/messages');
    expect((call.init.headers as any)['x-api-key']).toBe('sk-claude-1');
    expect(call.json.system).toBe('S');
    expect(call.json.max_tokens).toBe(8192);

    const rs = await s.req('/v1/chat/completions', { json: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    const chunks = parseSSE(await rs.text()).filter((e) => e.data !== '[DONE]').map((e) => e.data);
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('streamed');
    expect(chunks.some((c) => c.usage)).toBe(false);
    await flush(s);
    const u = await s.admin('/usage?hours=1');
    expect(u.total).toMatchObject({ requests: 2, promptTokens: 10, completionTokens: 5 });
  });

  it('routes to Gemini with conversion', async () => {
    const gem = provider({ id: 'gem', type: 'gemini', baseUrl: 'https://gemini.test', models: [{ id: 'gemini-x', enabled: true }] });
    const s = await setup([gem], {
      'gemini.test': (u) => {
        expect(u.pathname).toBe('/v1beta/models/gemini-x:generateContent');
        return Response.json({ candidates: [{ content: { parts: [{ text: 'gem!' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } });
      },
    });
    const d = await (await s.req('/v1/chat/completions', { json: { model: 'gemini-x', messages: [{ role: 'user', content: 'hi' }] } })).json();
    expect(d.choices[0].message.content).toBe('gem!');
    expect((s.fetch.calls[0].init.headers as any)['x-goog-api-key']).toBe('sk-gem-1');
  });

  it('fails over across providers via an alias and reports attempts', async () => {
    const a = provider({ id: 'a', models: [{ id: 'm-a', enabled: true }] });
    const b = provider({ id: 'b', models: [{ id: 'm-b', enabled: true }] });
    const s = await setup(
      [a, b],
      {
        'a.test': () => new Response('{"error":"overloaded"}', { status: 529 }),
        'b.test': (_u, init) => Response.json(oaCompletion('from b:' + init.json.model)),
      },
      { aliases: [{ id: 'best', targets: ['a:m-a', 'b:m-b'] }] },
    );
    const r = await s.req('/v1/chat/completions', { json: { model: 'best', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-konduit-attempts')).toBe('2');
    expect(r.headers.get('x-konduit-model')).toBe('m-b');
    const d = await r.json();
    expect(d.choices[0].message.content).toBe('from b:m-b');
    expect(d.model).toBe('best');
  });

  it('rotates keys on 429 with Retry-After', async () => {
    const p = provider({ id: 'a', keys: [{ id: 'k1', key: 'sk-1', enabled: true }, { id: 'k2', key: 'sk-2', enabled: true }] });
    const s = await setup([p], {
      'a.test': (_u, init) =>
        (init.headers as any).authorization === 'Bearer sk-1'
          ? new Response('slow down', { status: 429, headers: { 'retry-after': '30' } })
          : Response.json(oaCompletion('ok')),
    });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(200);
    const h = await s.admin('/health');
    const k1 = h.keys.find((k: any) => k.id === 'k1');
    expect(k1.coolingDown).toBe(true);
    expect(k1.cooldownRemainingMs).toBeGreaterThan(25_000);
  });

  it('health lists every upstream key with its last status code', async () => {
    const p = provider({ id: 'a', keys: [{ id: 'k1', key: 'sk-1', enabled: true }, { id: 'k2', key: 'sk-2', enabled: true }, { id: 'k3', key: 'sk-3', enabled: false }] });
    const s = await setup([p], {
      'a.test': (_u, init) =>
        (init.headers as any).authorization === 'Bearer sk-1'
          ? new Response('slow down', { status: 429, headers: { 'retry-after': '30' } })
          : Response.json(oaCompletion('ok')),
    });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(200);
    const h = await s.admin('/health');
    const byId = Object.fromEntries(h.keys.map((k: any) => [k.id, k]));
    expect(byId.k1).toMatchObject({ state: 'cooling', lastStatus: 429, lastErrorStatus: 429, providerId: 'a' });
    expect(byId.k2).toMatchObject({ state: 'ok', lastStatus: 200, failures: 0 });
    expect(byId.k3.state).toBe('disabled');
    expect(byId.k1.masked).not.toContain('sk-1');
  });

  it('health records a 400 on the key without cooling it down', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => Response.json({ error: { message: 'bad param' } }, { status: 400 }) });
    await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } });
    const h = await s.admin('/health');
    expect(h.keys[0]).toMatchObject({ state: 'error', lastStatus: 400, coolingDown: false });
  });

  it('forwards upstream 4xx without failover', async () => {
    const s = await setup([provider({ id: 'a' }), provider({ id: 'b' })], {
      'a.test': () => Response.json({ error: { message: 'bad param' } }, { status: 400 }),
      'b.test': () => Response.json(oaCompletion('should not be called')),
    });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe('bad param');
    expect(s.fetch.calls).toHaveLength(1);
  });

  it('returns 502 when everything fails, and 404 for unknown models', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => new Response('down', { status: 500 }) });
    const r = await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(502);
    expect((await r.json()).error.message).toContain('all upstreams failed');
    const r404 = await s.req('/v1/chat/completions', { json: { model: 'nope', messages: [] } });
    expect(r404.status).toBe(404);
    await flush(s);
    expect((await s.admin('/usage?hours=1')).total.errors).toBe(2);
  });

  it('treats a 200 with an error body as an upstream failure', async () => {
    const s = await setup([provider({ id: 'a', priority: 0 }), provider({ id: 'b', priority: 1 })], {
      'a.test': () => Response.json({ error: { message: 'relay broke' } }),
      'b.test': () => Response.json(oaCompletion('b ok')),
    });
    const d = await (await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } })).json();
    expect(d.choices[0].message.content).toBe('b ok');
  });
});

describe('/v1/messages (Anthropic-compatible)', () => {
  it('passes through natively to Anthropic providers', async () => {
    const anth = provider({ id: 'claude', type: 'anthropic', baseUrl: 'https://anthropic.test', models: [{ id: 'claude-x', enabled: true }] });
    const s = await setup([anth], {
      'anthropic.test': (_u, init) => {
        expect(init.json.cache_control ?? init.json.messages[0].content[0].cache_control).toBeTruthy();
        expect((init.headers as any)['anthropic-beta']).toBe('prompt-caching-2024-07-31');
        return Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'native' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } });
      },
    });
    const r = await s.req('/v1/messages', {
      headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
      json: { model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }] },
    });
    expect(r.status).toBe(200);
    const d = await r.json();
    expect(d.content[0].text).toBe('native');
  });

  it('converts to OpenAI upstreams (non-stream and stream)', async () => {
    const s = await setup([provider({ id: 'a' })], {
      'a.test': (_u, init) =>
        init.json.stream
          ? new Response(
              sse([
                { choices: [{ index: 0, delta: { role: 'assistant', content: 'str' } }] },
                { choices: [{ index: 0, delta: { content: 'eam' }, finish_reason: 'stop' }] },
                { choices: [], usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 } },
                '[DONE]',
              ]),
            )
          : Response.json(oaCompletion('converted')),
    });
    const r = await s.req('/v1/messages', { json: { model: 'gpt-x', max_tokens: 50, system: 'sys', messages: [{ role: 'user', content: 'hi' }] } });
    const d = await r.json();
    expect(d.type).toBe('message');
    expect(d.content).toEqual([{ type: 'text', text: 'converted' }]);
    expect(d.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
    expect(s.fetch.calls[0].json.messages[0]).toEqual({ role: 'system', content: 'sys' });

    const rs = await s.req('/v1/messages', { json: { model: 'gpt-x', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    const evs = parseSSE(await rs.text());
    expect(evs[0].event).toBe('message_start');
    expect(evs.at(-1)!.event).toBe('message_stop');
    const text = evs.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta.text).join('');
    expect(text).toBe('stream');
    await flush(s);
    const u = await s.admin('/usage?hours=1');
    expect(u.total).toMatchObject({ requests: 2, promptTokens: 16, completionTokens: 7 });
  });

  it('returns Anthropic-shaped errors', async () => {
    const s = await setup([], {});
    const r = await s.req('/v1/messages', { json: { model: 'none', max_tokens: 5, messages: [] } });
    expect(r.status).toBe(404);
    expect((await r.json()).type).toBe('error');
  });

  it('estimates count_tokens', async () => {
    const s = await setup([], {});
    const r = await s.req('/v1/messages/count_tokens', { json: { model: 'x', messages: [{ role: 'user', content: 'hello world' }] } });
    expect((await r.json()).input_tokens).toBeGreaterThan(0);
  });
});

describe('/v1/embeddings and /v1/models', () => {
  it('proxies embeddings, skipping providers that cannot embed', async () => {
    const anth = provider({ id: 'claude', type: 'anthropic', priority: 0, models: [{ id: 'emb', enabled: true }] });
    const oa = provider({ id: 'a', priority: 1, models: [{ id: 'emb', enabled: true }] });
    const s = await setup([anth, oa], {
      'a.test': () => Response.json({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], model: 'emb', usage: { prompt_tokens: 3, total_tokens: 3 } }),
    });
    const r = await s.req('/v1/embeddings', { json: { model: 'emb', input: 'hi' } });
    expect(r.status).toBe(200);
    expect((await r.json()).data[0].embedding).toEqual([0.1, 0.2]);
    expect(s.fetch.calls[0].url).toBe('https://a.test/v1/embeddings');
  });

  it('lists aliases and enabled models, filtered by key permissions', async () => {
    const s = await setup([provider({ id: 'a', models: [{ id: 'gpt-x', enabled: true }, { id: 'gpt-y', enabled: true }, { id: 'off', enabled: false }] })], {}, { aliases: [{ id: 'smart', targets: ['a:gpt-x'] }] });
    const all = (await (await s.req('/v1/models')).json()).data.map((m: any) => m.id);
    expect(all.sort()).toEqual(['gpt-x', 'gpt-y', 'smart']);
    const limited = await s.admin('/client-keys', { json: { name: 'lim', allowedModels: 'gpt-*' } });
    const ids = (await (await s.req('/v1/models', { auth: limited.key })).json()).data.map((m: any) => m.id);
    expect(ids.sort()).toEqual(['gpt-x', 'gpt-y']);
    const denied = await s.req('/v1/chat/completions', { auth: limited.key, json: { model: 'smart', messages: [{ role: 'user', content: 'x' }] } });
    expect(denied.status).toBe(403);
  });
});

describe('client key limits', () => {
  it('enforces rpm, daily quota and disable', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => Response.json(oaCompletion('ok')) });
    const k = await s.admin('/client-keys', { json: { name: 'r', rpm: 2 } });
    const call = (key: string) => s.req('/v1/chat/completions', { auth: key, json: { model: 'gpt-x', messages: [{ role: 'user', content: 'x' }] } });
    expect((await call(k.key)).status).toBe(200);
    expect((await call(k.key)).status).toBe(200);
    const limited = await call(k.key);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();

    const q = await s.admin('/client-keys', { json: { name: 'q', dailyRequests: 1 } });
    expect((await call(q.key)).status).toBe(200);
    expect((await call(q.key)).status).toBe(429);

    await s.admin('/client-keys/' + k.id, { method: 'PUT', json: { enabled: false } });
    expect((await call(k.key)).status).toBe(401);
  });

  it('enforces monthly token quota across flushes', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => Response.json(oaCompletion('ok')) });
    const q = await s.admin('/client-keys', { json: { name: 'q', monthlyTokens: 20 } });
    const call = () => s.req('/v1/chat/completions', { auth: q.key, json: { model: 'gpt-x', messages: [{ role: 'user', content: 'x' }] } });
    expect((await call()).status).toBe(200); // 15 tokens
    await flush(s);
    expect((await call()).status).toBe(200); // 30 tokens
    await flush(s);
    expect((await call()).status).toBe(429);
  });
});

describe('admin API', () => {
  it('masks upstream keys and preserves them on update', async () => {
    const s = await setup([], {});
    const created = await s.admin('/providers', { json: { name: 'My OpenAI', type: 'openai', keysText: 'sk-live-aaaaaaaaaaaaaaaa1111\nsk-live-bbbbbbbbbbbbbbbb2222', models: [{ id: 'gpt-x' }] } });
    expect(created.id).toBe('my-openai');
    const list = await s.admin('/providers');
    const json = JSON.stringify(list);
    expect(json).not.toContain('aaaaaaaaaaaaaaaa');
    expect(list[0].keys[0].masked).toMatch(/^sk-liv••••1111$/);
    // round-trip the masked list back with one key disabled and one removed
    await s.admin('/providers/my-openai', { method: 'PUT', json: { ...list[0], keys: [{ ...list[0].keys[0], key: list[0].keys[0].masked, enabled: false }] } });
    const stored = await s.app.gateway.storage.get<any>('providers', 'my-openai');
    expect(stored.keys).toHaveLength(1);
    expect(stored.keys[0].key).toBe('sk-live-aaaaaaaaaaaaaaaa1111');
    expect(stored.keys[0].enabled).toBe(false);
    // bulk-add keys (dedupes)
    const add = await s.admin('/providers/my-openai/keys', { json: { keys: 'sk-live-aaaaaaaaaaaaaaaa1111\nsk-new-cccccccccccccccc3333' } });
    expect(add.added).toBe(1);
    // client key list never includes hashes
    expect(JSON.stringify(await s.admin('/client-keys'))).not.toContain('hash');
  });

  it('fetches the upstream model list', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': (u) => (u.pathname === '/v1/models' ? Response.json({ data: [{ id: 'm2' }, { id: 'm1' }] }) : new Response('', { status: 404 })) });
    const r = await s.admin('/providers/a/fetch-models', { json: { merge: true } });
    expect(r.models).toEqual(['m1', 'm2']);
    const p = await s.app.gateway.storage.get<any>('providers', 'a');
    expect(p.models.map((m: any) => m.id)).toEqual(['gpt-x', 'm1', 'm2']);
    expect(p.models.find((m: any) => m.id === 'm1').enabled).toBe(false);
  });

  it('settings mask alert secrets and keep them when unchanged', async () => {
    const s = await setup([], {});
    await s.admin('/settings', { method: 'PUT', json: { maxHops: 3, alerts: { telegramBotToken: '123456:ABCDEFGHIJKLMNOP', telegramChatId: '42' } } });
    const got = await s.admin('/settings');
    expect(got.maxHops).toBe(3);
    expect(got.alerts.telegramBotToken).toContain('••••');
    await s.admin('/settings', { method: 'PUT', json: { ...got, maxHops: 4 } });
    const raw = await s.app.gateway.storage.get<any>('settings', 'global');
    expect(raw.alerts.telegramBotToken).toBe('123456:ABCDEFGHIJKLMNOP');
    expect(raw.maxHops).toBe(4);
  });

  it('sends test alerts to Telegram and Slack', async () => {
    const s = await setup([], {
      'api.telegram.org': (u, init) => {
        expect(u.pathname).toBe('/botTOKEN:1/sendMessage');
        expect(init.json.chat_id).toBe('9');
        return Response.json({ ok: true });
      },
      'hooks.slack.test': () => new Response('ok'),
    });
    await s.admin('/settings', { method: 'PUT', json: { alerts: { telegramBotToken: 'TOKEN:1', telegramChatId: '9', slackWebhookUrl: 'https://hooks.slack.test/x' } } });
    await s.admin('/alerts/test', { method: 'POST' });
    expect(s.fetch.calls.map((c) => new URL(c.url).host).sort()).toEqual(['api.telegram.org', 'hooks.slack.test']);
  });

  it('alerts when an upstream key is rejected', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => new Response('invalid key', { status: 401 }), 'hooks.slack.test': () => new Response('ok') });
    await s.admin('/settings', { method: 'PUT', json: { alerts: { slackWebhookUrl: 'https://hooks.slack.test/x' } } });
    await s.req('/v1/chat/completions', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'x' }] } });
    await Promise.all(s.waits);
    const slack = s.fetch.calls.filter((c) => c.url.startsWith('https://hooks.slack.test'));
    expect(slack).toHaveLength(1);
    expect(slack[0].json.text).toContain('failed with 401');
  });

  it('exports and imports a backup (replace + merge)', async () => {
    const s = await setup([provider({ id: 'a' })], {}, { aliases: [{ id: 'x', targets: ['a:gpt-x'] }] });
    const backup = await s.admin('/export');
    expect(backup.format).toBe('konduit-backup');
    expect(backup.providers[0].keys[0].key).toBe('sk-a-1');
    const safe = await s.admin('/export?secrets=0');
    expect(safe.providers[0].keys[0].key).toBe('');

    const other = await setup([provider({ id: 'zzz' })], {});
    await other.admin('/import', { json: backup });
    const ps = await other.admin('/providers');
    expect(ps.map((p: any) => p.id)).toEqual(['a']);
    expect((await other.admin('/aliases'))[0].id).toBe('x');
    // the imported client key works on the new deployment
    expect((await other.req('/v1/models', { auth: s.key })).status).toBe(200);

    const third = await setup([provider({ id: 'keep' })], {});
    await third.admin('/import?mode=merge', { json: backup });
    expect((await third.admin('/providers')).map((p: any) => p.id).sort()).toEqual(['a', 'keep']);
  });

  it('playground uses the admin session, no client key needed', async () => {
    const s = await setup([provider({ id: 'a' })], { 'a.test': () => Response.json(oaCompletion('pg')) });
    const d = await s.admin('/playground/chat', { json: { model: 'gpt-x', messages: [{ role: 'user', content: 'x' }] } });
    expect(d.choices[0].message.content).toBe('pg');
  });
});

describe('CORS', () => {
  let s: Setup;
  beforeEach(async () => {
    s = await setup([provider({ id: 'a' })], {});
  });
  it('answers preflight with * by default', async () => {
    const r = await s.req('/v1/chat/completions', { method: 'OPTIONS', auth: null, headers: { origin: 'https://app.test', 'access-control-request-method': 'POST' } });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
  });
  it('restricts to configured origins', async () => {
    await s.admin('/settings', { method: 'PUT', json: { corsOrigins: 'https://ok.test' } });
    const ok = await s.req('/v1/models', { headers: { origin: 'https://ok.test' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://ok.test');
    const no = await s.req('/v1/models', { headers: { origin: 'https://evil.test' } });
    expect(no.headers.get('access-control-allow-origin')).toBeNull();
  });
});
