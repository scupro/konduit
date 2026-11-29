import type { Provider } from '../src/core/types.js';

export function sse(events: (object | string)[], opts: { named?: boolean } = {}): string {
  return events
    .map((e) => {
      if (typeof e === 'string') return `data: ${e}\n\n`;
      const ev = opts.named && (e as any).type ? `event: ${(e as any).type}\n` : '';
      return `${ev}data: ${JSON.stringify(e)}\n\n`;
    })
    .join('');
}

/** A ReadableStream that emits the given text in small chunks (exercises the SSE parser). */
export function chunkedStream(text: string, size = 7): ReadableStream<Uint8Array> {
  const enc = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({
    pull(ctrl) {
      if (i >= enc.length) return ctrl.close();
      ctrl.enqueue(enc.slice(i, i + size));
      i += size;
    },
  });
}

export async function readText(s: ReadableStream<Uint8Array> | null): Promise<string> {
  return new Response(s).text();
}

export function parseSSE(text: string): { event?: string; data: any }[] {
  return text
    .split('\n\n')
    .filter((b) => b.trim())
    .map((b) => {
      let event: string | undefined;
      let data = '';
      for (const l of b.split('\n')) {
        if (l.startsWith('event: ')) event = l.slice(7);
        if (l.startsWith('data: ')) data += l.slice(6);
      }
      return { event, data: data === '[DONE]' ? '[DONE]' : JSON.parse(data) };
    });
}

export type Handler = (url: URL, init: RequestInit & { json?: any }) => Response | Promise<Response>;

/** Mock fetch that routes by host and records calls. */
export function mockFetch(routes: Record<string, Handler>) {
  const calls: { url: string; init: RequestInit; json: any }[] = [];
  const fn = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    let json: any;
    try {
      json = init.body ? JSON.parse(String(init.body)) : undefined;
    } catch {}
    calls.push({ url: input, init, json });
    const h = routes[url.host] ?? routes['*'];
    if (!h) return new Response('no route ' + url.host, { status: 599 });
    return h(url, { ...init, json });
  };
  return Object.assign(fn, { calls });
}

export function provider(p: Partial<Provider> & { id: string }): Provider {
  return {
    name: p.id,
    type: 'openai-compatible',
    baseUrl: `https://${p.id}.test/v1`,
    enabled: true,
    priority: 0,
    keys: [{ id: `${p.id}-k1`, key: `sk-${p.id}-1`, enabled: true }],
    models: [{ id: 'gpt-x', enabled: true }],
    ...p,
  } as Provider;
}

export function oaCompletion(content: string, extra: any = {}) {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'upstream-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ...extra,
  };
}
