// Observe an SSE stream without changing it, to extract token usage at the end.
import { SSEParser, safeJsonParse, type SSEEvent } from './util.js';
import type { Usage } from './types.js';

/**
 * Pass bytes through untouched; parse SSE on the side. `onFinish` fires exactly once,
 * on normal end, upstream error, or client cancel.
 */
export function tapSSE(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: SSEEvent) => void,
  onFinish: (info: { completed: boolean; error?: unknown }) => void,
  /**
   * When the upstream stream breaks mid-response, emit this SSE text and close cleanly instead
   * of erroring the stream. An errored stream reaches the client as a dropped connection
   * ("network error"); an in-band error event reaches it as a real API error.
   */
  errorEvent?: (error: unknown) => string,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const parser = new SSEParser();
  const dec = new TextDecoder();
  let finished = false;
  const finish = (completed: boolean, error?: unknown) => {
    if (finished) return;
    finished = true;
    try {
      onFinish({ completed, error });
    } catch (e) {
      console.error('tapSSE onFinish failed', e);
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          for (const ev of parser.flush()) onEvent(ev);
          finish(true);
          ctrl.close();
          return;
        }
        for (const ev of parser.feed(dec.decode(value, { stream: true }))) onEvent(ev);
        ctrl.enqueue(value);
      } catch (e) {
        finish(false, e);
        if (!errorEvent) return ctrl.error(e);
        try {
          ctrl.enqueue(new TextEncoder().encode(errorEvent(e)));
          ctrl.close();
        } catch {
          ctrl.error(e);
        }
      }
    },
    async cancel(reason) {
      finish(false, reason);
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/** Collect usage from an OpenAI chat.completion.chunk stream. */
export function openaiUsageCollector() {
  const usage: Usage = { promptTokens: 0, completionTokens: 0 };
  let sawError = false;
  return {
    usage,
    get error() {
      return sawError;
    },
    onEvent(ev: SSEEvent) {
      if (ev.data === '[DONE]') return;
      const d = safeJsonParse<any>(ev.data, null);
      if (!d) return;
      if (d.error) sawError = true;
      if (d.usage) {
        usage.promptTokens = d.usage.prompt_tokens ?? usage.promptTokens;
        usage.completionTokens = d.usage.completion_tokens ?? usage.completionTokens;
      }
    },
  };
}

/** Collect usage from an Anthropic Messages stream. */
export function anthropicUsageCollector() {
  const usage: Usage = { promptTokens: 0, completionTokens: 0 };
  let sawError = false;
  const take = (u: any) => {
    if (!u) return;
    const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    if (input) usage.promptTokens = Math.max(usage.promptTokens, input);
    if (u.output_tokens != null) usage.completionTokens = Math.max(usage.completionTokens, u.output_tokens);
  };
  return {
    usage,
    get error() {
      return sawError;
    },
    onEvent(ev: SSEEvent) {
      const d = safeJsonParse<any>(ev.data, null);
      if (!d) return;
      if (d.type === 'error') sawError = true;
      if (d.type === 'message_start') take(d.message?.usage);
      if (d.type === 'message_delta') take(d.usage);
    },
  };
}

const errMessage = (e: unknown): string => {
  const m = e instanceof Error ? `${e.name === 'Error' ? '' : e.name + ': '}${e.message}` : String(e);
  return `upstream stream interrupted: ${m}`.slice(0, 500);
};

/** In-band error for an OpenAI-format stream (what OpenAI itself sends), followed by [DONE]. */
export const openaiStreamError = (e: unknown): string =>
  `data: ${JSON.stringify({ error: { message: errMessage(e), type: 'upstream_error', code: 502 } })}\n\ndata: [DONE]\n\n`;

/** In-band error for an Anthropic-format stream (Anthropic's own `event: error`). */
export const anthropicStreamError = (e: unknown): string =>
  `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: errMessage(e) } })}\n\n`;

/**
 * Keep a slow SSE response alive. Local/CPU models can take minutes to process a long agent
 * prompt before the first token; with no bytes on the wire, client read timeouts fire and the
 * agent reports a connection error. While the upstream is silent, emit an SSE comment line
 * (ignored by every SSE client) every `intervalMs`, only ever between whole events.
 */
export function withKeepalive(body: ReadableStream<Uint8Array>, intervalMs = 15_000): ReadableStream<Uint8Array> {
  if (!intervalMs || intervalMs <= 0) return body;
  const reader = body.getReader();
  const ping = new TextEncoder().encode(': keep-alive\n\n');
  let timer: ReturnType<typeof setInterval> | undefined;
  let atBoundary = true; // nothing sent yet, or the last bytes ended an event
  let closed = false;
  let tail = '';
  const dec = new TextDecoder();
  const stop = () => {
    closed = true;
    if (timer) clearInterval(timer);
  };
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      let last = Date.now();
      timer = setInterval(() => {
        if (closed || !atBoundary || Date.now() - last < intervalMs) return;
        try {
          ctrl.enqueue(ping);
          last = Date.now();
        } catch {
          stop();
        }
      }, Math.min(intervalMs, 5_000));
      (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value?.length) continue;
            ctrl.enqueue(value);
            last = Date.now();
            tail = (tail + dec.decode(value, { stream: true })).slice(-4);
            atBoundary = tail.endsWith('\n\n') || tail.endsWith('\r\n\r\n');
          }
          stop();
          ctrl.close();
        } catch (e) {
          stop();
          try { ctrl.error(e); } catch {}
        }
      })();
    },
    cancel(reason) {
      stop();
      return reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Answer a streaming request at once: send 200 + SSE headers immediately and keep the line
 * alive while routing/failover waits for an upstream to answer (a CPU model can need minutes
 * for a long agent prompt before it sends anything). Clients would otherwise hit their
 * connect/header timeout and report a connection error. A routing failure after the headers
 * went out arrives as an in-band API error event in the client's own format.
 */
export function earlySSE(
  fmt: 'openai' | 'anthropic',
  produce: () => Promise<Response>,
  headers: Record<string, string>,
  keepaliveMs = 15_000,
): Response {
  const enc = new TextEncoder();
  const errorText = (status: number, message: string) =>
    fmt === 'openai'
      ? `data: ${JSON.stringify({ error: { message, type: status === 429 ? 'rate_limit_error' : 'upstream_error', code: status } })}\n\ndata: [DONE]\n\n`
      : `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message } })}\n\n`;
  let inner: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const source = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      try {
        const res = await produce();
        const ct = res.headers.get('content-type') ?? '';
        if (res.ok && res.body && ct.includes('text/event-stream')) {
          inner = res.body.getReader();
          for (;;) {
            const { done, value } = await inner.read();
            if (done) break;
            ctrl.enqueue(value);
          }
        } else {
          const text = await res.text().catch(() => '');
          const j = safeJsonParse<any>(text, null);
          const msg = j?.error?.message ?? (typeof j?.error === 'string' ? j.error : '') ?? '';
          ctrl.enqueue(enc.encode(errorText(res.status || 502, String(msg || text || res.statusText || 'upstream error').slice(0, 500))));
        }
        ctrl.close();
      } catch (e) {
        try {
          ctrl.enqueue(enc.encode(errorText(502, `gateway error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500))));
          ctrl.close();
        } catch {}
      }
    },
    cancel(reason) {
      return inner?.cancel(reason).catch(() => {});
    },
  });
  return new Response(withKeepalive(source, keepaliveMs), { status: 200, headers });
}
