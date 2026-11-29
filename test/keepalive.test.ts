import { describe, expect, it, vi } from 'vitest';
import { withKeepalive } from '../src/core/stream.js';

const enc = new TextEncoder();
async function readAll(s: ReadableStream<Uint8Array>) {
  const dec = new TextDecoder();
  let out = '';
  const r = s.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) return out;
    out += dec.decode(value);
  }
}

describe('withKeepalive', () => {
  it('pings while the upstream is silent, only between whole events', async () => {
    vi.useFakeTimers();
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const up = new ReadableStream<Uint8Array>({ start: (c) => { ctrl = c; } });
    const p = readAll(withKeepalive(up, 1000));
    await vi.advanceTimersByTimeAsync(5_000); // silent prompt processing
    ctrl.enqueue(enc.encode('data: {"a":')); // half an event
    await vi.advanceTimersByTimeAsync(10_000); // must NOT ping mid-event
    ctrl.enqueue(enc.encode('1}\n\n'));
    await vi.advanceTimersByTimeAsync(5_000);
    ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
    ctrl.close();
    await vi.advanceTimersByTimeAsync(10);
    const out = await p;
    vi.useRealTimers();
    expect(out.startsWith(': keep-alive\n\n')).toBe(true);
    expect(out).toContain('data: {"a":1}\n\n');
    const body = out.replace(/: keep-alive\n\n/g, '');
    expect(body).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
    expect(out.split('data: {"a":1}\n\n')[1]).toMatch(/^(: keep-alive\n\n)+data: \[DONE\]/);
  });
});
