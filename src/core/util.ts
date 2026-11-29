// Small runtime-agnostic helpers (Web APIs only: works on Workers, Node 22, Edge, Deno).

export function randomId(prefix = '', bytes = 12): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return prefix + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

export function maskSecret(s: string | undefined | null): string {
  if (!s) return '';
  if (s.length <= 10) return s.slice(0, 2) + '••••';
  return s.slice(0, 6) + '••••' + s.slice(-4);
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** ISO-8601 UTC timestamp built from UTC fields (independent of any Date.prototype patching). */
export function isoUTC(t: number = Date.now()): string {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}Z`;
}

export function hourBucket(t = Date.now()): string {
  return isoUTC(t).slice(0, 13); // YYYY-MM-DDTHH
}

export function safeJsonParse<T = any>(s: string | undefined | null, fallback: T): T {
  if (s == null || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function parseDataUrl(url: string): { mediaType: string; data: string } | null {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (!m) return null;
  const mediaType = m[1] || 'application/octet-stream';
  if (m[2]) return { mediaType, data: m[3] };
  // URL-encoded (non-base64) data URL
  const bin = decodeURIComponent(m[3]);
  return { mediaType, data: btoa(unescape(encodeURIComponent(bin))) };
}

export function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

/** Parse Retry-After (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(h: string | null | undefined, now = Date.now()): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const t = Date.parse(h);
  if (!Number.isNaN(t)) return Math.max(0, t - now);
  return undefined;
}

/** Glob match supporting "*" wildcards. */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === value;
  const re = new RegExp('^' + pattern.split('*').map(escapeRe).join('.*') + '$');
  return re.test(value);
}

function escapeRe(s: string) {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

export interface SSEEvent {
  event?: string;
  data: string;
}

/** Incremental SSE parser: feed text, get complete events. */
export class SSEParser {
  private buf = '';
  feed(chunk: string): SSEEvent[] {
    this.buf += chunk;
    const out: SSEEvent[] = [];
    // normalise CRLF
    this.buf = this.buf.replace(/\r\n/g, '\n');
    let idx: number;
    while ((idx = this.buf.indexOf('\n\n')) !== -1) {
      const raw = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      const ev = parseEventBlock(raw);
      if (ev) out.push(ev);
    }
    return out;
  }
  flush(): SSEEvent[] {
    const rest = this.buf.trim();
    this.buf = '';
    if (!rest) return [];
    const ev = parseEventBlock(rest);
    return ev ? [ev] : [];
  }
}

function parseEventBlock(raw: string): SSEEvent | null {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const c = line.indexOf(':');
    const field = c === -1 ? line : line.slice(0, c);
    let value = c === -1 ? '' : line.slice(c + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (!data.length && !event) return null;
  return { event, data: data.join('\n') };
}

export function sseEncode(data: unknown, event?: string): string {
  const d = typeof data === 'string' ? data : JSON.stringify(data);
  return (event ? `event: ${event}\n` : '') + `data: ${d}\n\n`;
}

/**
 * Transform an SSE byte stream event-by-event.
 * `onEvent` returns strings to emit (already SSE-encoded). `onEnd` may emit trailing events.
 */
export function transformSSE(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: SSEEvent) => string[] | string | void,
  onEnd?: () => string[] | string | void,
): ReadableStream<Uint8Array> {
  const parser = new SSEParser();
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const emit = (ctrl: TransformStreamDefaultController<Uint8Array>, out: string[] | string | void) => {
    if (!out) return;
    const s = Array.isArray(out) ? out.join('') : out;
    if (s) ctrl.enqueue(enc.encode(s));
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        for (const ev of parser.feed(dec.decode(chunk, { stream: true }))) emit(ctrl, onEvent(ev));
      },
      flush(ctrl) {
        for (const ev of parser.feed(dec.decode())) emit(ctrl, onEvent(ev));
        for (const ev of parser.flush()) emit(ctrl, onEvent(ev));
        if (onEnd) emit(ctrl, onEnd());
      },
    }),
  );
}
