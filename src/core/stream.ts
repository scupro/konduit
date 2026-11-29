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
