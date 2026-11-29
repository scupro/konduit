// Provider adapters: build upstream HTTP requests and normalise responses to OpenAI format.
import type { Provider, ProviderType, UpstreamKey } from './types.js';
import type { ANRequest, OAChatRequest, OAChatResponse } from './wire.js';
import { openaiToAnthropicRequest, anthropicToOpenAIResponse, anthropicStreamToOpenAI } from './convert/anthropic.js';
import {
  openaiToGeminiRequest,
  geminiToOpenAIResponse,
  geminiStreamToOpenAI,
  openaiToGeminiEmbeddings,
  geminiToOpenAIEmbeddings,
} from './convert/gemini.js';
import { SSE_HEADERS, jsonResponse, safeJsonParse, transformSSE, sseEncode } from './util.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface UpstreamCall {
  url: string;
  init: RequestInit;
}

export interface AdapterContext {
  provider: Provider;
  key: UpstreamKey;
  /** Model id sent upstream. */
  model: string;
  /** Model name reported back to the client. */
  publicModel: string;
  defaultMaxTokens: number;
  fetch: FetchLike;
}

export const DEFAULT_BASE_URL: Record<ProviderType, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  openrouter: 'https://openrouter.ai/api/v1',
  'openai-compatible': '',
};

export function baseUrl(p: Provider): string {
  return (p.baseUrl || DEFAULT_BASE_URL[p.type] || '').replace(/\/+$/, '');
}

function json(body: unknown, headers: Record<string, string>): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

function isOpenAIStyle(t: ProviderType) {
  return t === 'openai' || t === 'openrouter' || t === 'openai-compatible';
}

function openaiHeaders(p: Provider, k: UpstreamKey): Record<string, string> {
  const h: Record<string, string> = { authorization: `Bearer ${k.key}`, ...(p.headers ?? {}) };
  if (p.type === 'openrouter') {
    h['HTTP-Referer'] ??= 'https://github.com/deregut/konduit';
    h['X-Title'] ??= 'Konduit';
  }
  return h;
}

function anthropicHeaders(p: Provider, k: UpstreamKey, extra?: Record<string, string>): Record<string, string> {
  return {
    'x-api-key': k.key,
    'anthropic-version': '2023-06-01',
    ...(extra ?? {}),
    ...(p.headers ?? {}),
  };
}

function geminiBase(p: Provider): string {
  const b = baseUrl(p);
  return /\/v1(beta|alpha)?$/.test(b) ? b : `${b}/v1beta`;
}

/* --------------------------------- chat --------------------------------- */

export async function buildChatCall(req: OAChatRequest, ctx: AdapterContext): Promise<UpstreamCall> {
  const p = ctx.provider;
  if (isOpenAIStyle(p.type)) {
    const body: any = { ...req, model: ctx.model };
    if (body.stream) body.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
    if (p.type === 'openai') {
      body.messages = body.messages.map((m: any) => {
        if (!m.tool_calls && m.reasoning_content === undefined) return m;
        const { reasoning_content: _r, ...rest } = m;
        if (rest.tool_calls) rest.tool_calls = rest.tool_calls.map(({ extra_content: _e, ...tc }: any) => tc);
        return rest;
      });
    }
    return { url: `${baseUrl(p)}/chat/completions`, init: json(body, openaiHeaders(p, ctx.key)) };
  }
  if (p.type === 'anthropic') {
    const body = openaiToAnthropicRequest({ ...req, model: ctx.model }, { defaultMaxTokens: ctx.defaultMaxTokens });
    return { url: `${baseUrl(p)}/v1/messages`, init: json(body, anthropicHeaders(p, ctx.key)) };
  }
  if (p.type === 'gemini') {
    const body = await openaiToGeminiRequest(req, ctx.fetch);
    const action = req.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return {
      url: `${geminiBase(p)}/models/${encodeURIComponent(ctx.model)}:${action}`,
      init: json(body, { 'x-goog-api-key': ctx.key.key, ...(p.headers ?? {}) }),
    };
  }
  throw new Error(`unsupported provider type ${p.type}`);
}

export class UpstreamBodyError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'UpstreamBodyError';
  }
}

export async function normaliseChatResponse(
  res: Response,
  req: OAChatRequest,
  ctx: AdapterContext,
): Promise<Response> {
  const p = ctx.provider;
  // Streams always carry usage here; the gateway strips it later if the client did not ask.
  if (req.stream) {
    if (!res.body) throw new Error('upstream returned no body for a stream');
    let body: ReadableStream<Uint8Array>;
    if (isOpenAIStyle(p.type)) body = rewriteOpenAIStream(res.body, { model: ctx.publicModel, includeUsage: true });
    else if (p.type === 'anthropic')
      body = anthropicStreamToOpenAI(res.body, { model: ctx.publicModel, includeUsage: true });
    else body = geminiStreamToOpenAI(res.body, { model: ctx.publicModel, includeUsage: true });
    return new Response(body, { status: 200, headers: SSE_HEADERS });
  }
  const data = (await res.json()) as any;
  let out: OAChatResponse;
  if (isOpenAIStyle(p.type)) {
    // Some relays answer 200 with an error body: surface it as an upstream failure.
    if (data?.error && !data?.choices) throw new UpstreamBodyError(502, JSON.stringify(data.error).slice(0, 500));
    out = { ...data, model: ctx.publicModel };
  }
  else if (p.type === 'anthropic') out = anthropicToOpenAIResponse(data, ctx.publicModel);
  else out = geminiToOpenAIResponse(data, ctx.publicModel);
  return jsonResponse(out);
}

/**
 * Pass an OpenAI SSE stream through, rewriting the model name and dropping the
 * usage-only chunk when the client did not ask for it.
 */
export function rewriteOpenAIStream(
  body: ReadableStream<Uint8Array>,
  opts: { model: string; includeUsage: boolean },
): ReadableStream<Uint8Array> {
  let sawDone = false;
  return transformSSE(
    body,
    (ev) => {
      if (ev.data === '[DONE]') {
        sawDone = true;
        return 'data: [DONE]\n\n';
      }
      const d = safeJsonParse<any>(ev.data, null);
      if (!d) return;
      if (!opts.includeUsage && Array.isArray(d.choices) && d.choices.length === 0 && d.usage) return;
      if (!opts.includeUsage && d.usage && d.choices?.length) delete d.usage;
      if (d.model) d.model = opts.model;
      return sseEncode(d);
    },
    () => (sawDone ? undefined : 'data: [DONE]\n\n'),
  );
}

/* ---------------------- native Anthropic passthrough ---------------------- */

export function buildAnthropicNativeCall(req: ANRequest, ctx: AdapterContext, clientHeaders: Headers): UpstreamCall {
  const extra: Record<string, string> = {};
  const beta = clientHeaders.get('anthropic-beta');
  if (beta) extra['anthropic-beta'] = beta;
  const ver = clientHeaders.get('anthropic-version');
  if (ver) extra['anthropic-version'] = ver;
  return {
    url: `${baseUrl(ctx.provider)}/v1/messages`,
    init: json({ ...req, model: ctx.model }, anthropicHeaders(ctx.provider, ctx.key, extra)),
  };
}

/* ------------------------------ embeddings ------------------------------ */

export function supportsEmbeddings(t: ProviderType) {
  return t !== 'anthropic';
}

export function buildEmbeddingsCall(body: any, ctx: AdapterContext): UpstreamCall {
  const p = ctx.provider;
  if (isOpenAIStyle(p.type)) {
    return { url: `${baseUrl(p)}/embeddings`, init: json({ ...body, model: ctx.model }, openaiHeaders(p, ctx.key)) };
  }
  if (p.type === 'gemini') {
    return {
      url: `${geminiBase(p)}/models/${encodeURIComponent(ctx.model)}:batchEmbedContents`,
      init: json(openaiToGeminiEmbeddings(body.input, ctx.model, body.dimensions), {
        'x-goog-api-key': ctx.key.key,
        ...(p.headers ?? {}),
      }),
    };
  }
  throw new Error(`${p.type} does not support embeddings`);
}

export async function normaliseEmbeddingsResponse(res: Response, body: any, ctx: AdapterContext): Promise<Response> {
  const data = (await res.json()) as any;
  if (ctx.provider.type === 'gemini') {
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return jsonResponse(geminiToOpenAIEmbeddings(data, ctx.publicModel, inputs));
  }
  return jsonResponse({ ...data, model: ctx.publicModel });
}

/* -------------------------------- models -------------------------------- */

export async function fetchUpstreamModels(p: Provider, key: UpstreamKey, fetchFn: FetchLike): Promise<string[]> {
  let url: string;
  let headers: Record<string, string>;
  if (isOpenAIStyle(p.type)) {
    url = `${baseUrl(p)}/models`;
    headers = openaiHeaders(p, key);
  } else if (p.type === 'anthropic') {
    url = `${baseUrl(p)}/v1/models?limit=1000`;
    headers = anthropicHeaders(p, key);
  } else {
    url = `${geminiBase(p)}/models?pageSize=1000`;
    headers = { 'x-goog-api-key': key.key };
  }
  const r = await fetchFn(url, { headers });
  if (!r.ok) throw new Error(`upstream ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = (await r.json()) as any;
  if (p.type === 'gemini') {
    return (d.models ?? [])
      .map((m: any) => String(m.name ?? '').replace(/^models\//, ''))
      .filter(Boolean)
      .sort();
  }
  return (d.data ?? []).map((m: any) => String(m.id)).filter(Boolean).sort();
}

/* --------------------------- error classification --------------------------- */

export type FailureKind = 'rate_limit' | 'server' | 'auth' | 'not_found' | 'client' | 'network' | 'timeout';

export function classifyStatus(status: number): FailureKind {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'auth'; // out of credit: treat like a bad key
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status >= 500) return 'server';
  return 'client';
}

/** Failures worth trying another key/provider for. */
export function isRetryable(kind: FailureKind): boolean {
  return kind !== 'client';
}
