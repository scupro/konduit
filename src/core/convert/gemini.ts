// OpenAI <-> Google Gemini (generateContent API) conversion.
import type { OAChatRequest, OAChatResponse, OAChunk, OAMessage, OAToolCall, OAUsage } from '../wire.js';
import { bytesToBase64, nowSec, parseDataUrl, randomId, safeJsonParse, sseEncode, transformSSE } from '../util.js';

export interface GeminiRequest {
  contents: { role: 'user' | 'model'; parts: any[] }[];
  systemInstruction?: { parts: { text: string }[] };
  tools?: any[];
  toolConfig?: any;
  generationConfig?: Record<string, any>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;

/** JSON-schema keys Gemini's OpenAPI subset rejects. */
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  'additionalProperties',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'examples',
  'default',
  'const',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'patternProperties',
  'unevaluatedProperties',
  'strict',
]);

export function cleanSchema(s: any): any {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== 'object') return s;
  const out: any = {};
  for (const [k, v] of Object.entries(s)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(k)) continue;
    if (k === 'type' && Array.isArray(v)) {
      // ["string","null"] -> "string" + nullable
      const types = v.filter((t) => t !== 'null');
      out.type = types[0] ?? 'string';
      if (types.length !== v.length) out.nullable = true;
      continue;
    }
    if (k === 'format' && typeof v === 'string' && !['enum', 'date-time'].includes(v)) continue;
    out[k] = cleanSchema(v);
  }
  return out;
}

async function imagePart(url: string, fetchFn: FetchLike): Promise<any> {
  const d = parseDataUrl(url);
  if (d) return { inlineData: { mimeType: d.mediaType, data: d.data } };
  if (url.startsWith('gs://') || url.includes('generativelanguage.googleapis.com/'))
    return { fileData: { fileUri: url } };
  // Gemini cannot read arbitrary URLs: download and inline.
  const r = await fetchFn(url);
  if (!r.ok) throw new Error(`failed to fetch image ${url}: ${r.status}`);
  const buf = await r.arrayBuffer();
  if (buf.byteLength > MAX_INLINE_IMAGE_BYTES) throw new Error('image too large to inline');
  const mime = (r.headers.get('content-type') ?? 'image/png').split(';')[0];
  return { inlineData: { mimeType: mime, data: bytesToBase64(buf) } };
}

function textOf(c: OAMessage['content']): string {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  return c
    .filter((p) => p.type === 'text')
    .map((p: any) => p.text)
    .join('\n');
}

export async function openaiToGeminiRequest(req: OAChatRequest, fetchFn: FetchLike = fetch): Promise<GeminiRequest> {
  const contents: GeminiRequest['contents'] = [];
  const system: string[] = [];
  const toolNames = new Map<string, string>(); // tool_call_id -> function name

  const push = (role: 'user' | 'model', parts: any[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const m of req.messages ?? []) {
    if (m.role === 'system' || m.role === 'developer') {
      const t = textOf(m.content);
      if (t) system.push(t);
    } else if (m.role === 'user') {
      const parts: any[] = [];
      if (typeof m.content === 'string') parts.push({ text: m.content });
      else
        for (const p of m.content ?? []) {
          if (p.type === 'text') parts.push({ text: (p as any).text });
          else if (p.type === 'image_url') parts.push(await imagePart((p as any).image_url.url, fetchFn));
        }
      push('user', parts);
    } else if (m.role === 'assistant') {
      const parts: any[] = [];
      const t = textOf(m.content);
      if (t) parts.push({ text: t });
      for (const tc of m.tool_calls ?? []) {
        toolNames.set(tc.id, tc.function.name);
        const part: any = { functionCall: { name: tc.function.name, args: safeJsonParse(tc.function.arguments, {}) } };
        const sig = tc.extra_content?.google?.thought_signature;
        if (sig) part.thoughtSignature = sig;
        parts.push(part);
      }
      push('model', parts);
    } else if (m.role === 'tool') {
      const name = toolNames.get(m.tool_call_id ?? '') ?? m.name ?? 'tool';
      const raw = textOf(m.content);
      const parsed = safeJsonParse<any>(raw, null);
      const response = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: raw };
      push('user', [{ functionResponse: { name, response } }]);
    }
  }

  const out: GeminiRequest = { contents };
  if (system.length) out.systemInstruction = { parts: [{ text: system.join('\n\n') }] };

  const gc: Record<string, any> = {};
  const maxTokens = req.max_completion_tokens ?? req.max_tokens;
  if (maxTokens != null) gc.maxOutputTokens = maxTokens;
  if (req.temperature != null) gc.temperature = req.temperature;
  if (req.top_p != null) gc.topP = req.top_p;
  if (req.stop != null) gc.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  if (req.n != null) gc.candidateCount = req.n;
  if (req.response_format?.type === 'json_object') gc.responseMimeType = 'application/json';
  if (req.response_format?.type === 'json_schema') {
    gc.responseMimeType = 'application/json';
    if (req.response_format.json_schema?.schema) gc.responseSchema = cleanSchema(req.response_format.json_schema.schema);
  }
  if (req.reasoning_effort) {
    const budgets: Record<string, number> = { minimal: 0, low: 1024, medium: 8192, high: 24576 };
    if (budgets[req.reasoning_effort] != null)
      gc.thinkingConfig = { thinkingBudget: budgets[req.reasoning_effort], includeThoughts: true };
  }
  if (Object.keys(gc).length) out.generationConfig = gc;

  if (req.tools?.length) {
    out.tools = [
      {
        functionDeclarations: req.tools
          .filter((t) => t.type === 'function')
          .map((t) => ({
            name: t.function.name,
            description: t.function.description,
            ...(t.function.parameters ? { parameters: cleanSchema(t.function.parameters) } : {}),
          })),
      },
    ];
    const tc = req.tool_choice;
    if (tc === 'none') out.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    else if (tc === 'required') out.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    else if (typeof tc === 'object' && tc?.function?.name)
      out.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [tc.function.name] } };
  }
  return out;
}

export function geminiFinishToOpenAI(r: string | undefined, hasToolCalls: boolean): string | null {
  if (hasToolCalls) return 'tool_calls';
  switch (r) {
    case undefined:
    case null:
    case '':
      return null;
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    default:
      return 'stop';
  }
}

export function geminiUsageToOpenAI(u: any): OAUsage {
  const prompt = u?.promptTokenCount ?? 0;
  const completion = (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0);
  const usage: OAUsage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: u?.totalTokenCount ?? prompt + completion,
  };
  if (u?.cachedContentTokenCount) usage.prompt_tokens_details = { cached_tokens: u.cachedContentTokenCount };
  return usage;
}

function partsToMessage(parts: any[]): { content: string; reasoning: string; toolCalls: OAToolCall[] } {
  let content = '';
  let reasoning = '';
  const toolCalls: OAToolCall[] = [];
  for (const p of parts ?? []) {
    if (p.functionCall) {
      const tc: OAToolCall = {
        id: randomId('call_'),
        type: 'function',
        function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
      };
      if (p.thoughtSignature) tc.extra_content = { google: { thought_signature: p.thoughtSignature } };
      toolCalls.push(tc);
    } else if (typeof p.text === 'string') {
      if (p.thought) reasoning += p.text;
      else content += p.text;
    }
  }
  return { content, reasoning, toolCalls };
}

export function geminiToOpenAIResponse(r: any, model: string): OAChatResponse {
  const choices = (r.candidates ?? [{}]).map((cand: any, i: number) => {
    const { content, reasoning, toolCalls } = partsToMessage(cand.content?.parts ?? []);
    const message: OAMessage = { role: 'assistant', content: content || (toolCalls.length ? null : '') };
    if (toolCalls.length) message.tool_calls = toolCalls;
    if (reasoning) message.reasoning_content = reasoning;
    return { index: cand.index ?? i, message, finish_reason: geminiFinishToOpenAI(cand.finishReason, toolCalls.length > 0) ?? 'stop' };
  });
  return {
    id: r.responseId ? `chatcmpl-${r.responseId}` : randomId('chatcmpl-'),
    object: 'chat.completion',
    created: nowSec(),
    model,
    choices,
    usage: geminiUsageToOpenAI(r.usageMetadata),
  };
}

export function geminiStreamToOpenAI(
  body: ReadableStream<Uint8Array>,
  opts: { model: string; includeUsage?: boolean },
): ReadableStream<Uint8Array> {
  const id = randomId('chatcmpl-');
  const created = nowSec();
  let first = true;
  let toolIdx = 0;
  let sawTools = false;
  let finish: string | null = null;
  let usage: any = null;
  let done = false;
  const mk = (delta: OAChunk['choices'][0]['delta'], fr: string | null = null) =>
    sseEncode({ id, object: 'chat.completion.chunk', created, model: opts.model, choices: [{ index: 0, delta, finish_reason: fr }] });

  const end = () => {
    if (done) return [];
    done = true;
    const out = [mk({}, sawTools ? 'tool_calls' : (finish ?? 'stop'))];
    if (opts.includeUsage)
      out.push(sseEncode({ id, object: 'chat.completion.chunk', created, model: opts.model, choices: [], usage: geminiUsageToOpenAI(usage) }));
    out.push('data: [DONE]\n\n');
    return out;
  };

  return transformSSE(
    body,
    (ev) => {
      if (done) return;
      const d = safeJsonParse<any>(ev.data, null);
      if (!d) return;
      if (d.error) {
        done = true;
        return [sseEncode({ error: d.error }), 'data: [DONE]\n\n'];
      }
      if (d.usageMetadata) usage = d.usageMetadata;
      const out: string[] = [];
      if (first) {
        first = false;
        out.push(mk({ role: 'assistant', content: '' }));
      }
      const cand = d.candidates?.[0];
      if (!cand) return out;
      const { content, reasoning, toolCalls } = partsToMessage(cand.content?.parts ?? []);
      if (reasoning) out.push(mk({ reasoning_content: reasoning }));
      if (content) out.push(mk({ content }));
      if (toolCalls.length) {
        sawTools = true;
        out.push(
          mk({
            tool_calls: toolCalls.map((tc) => ({
              index: toolIdx++,
              id: tc.id,
              type: 'function' as const,
              function: tc.function,
              ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
            })),
          }),
        );
      }
      if (cand.finishReason) finish = geminiFinishToOpenAI(cand.finishReason, false);
      return out;
    },
    () => end(),
  );
}

/* --------------------------- embeddings --------------------------- */

export function openaiToGeminiEmbeddings(input: string | string[], model: string, dimensions?: number) {
  const arr = Array.isArray(input) ? input : [input];
  return {
    requests: arr.map((text) => ({
      model: `models/${model}`,
      content: { parts: [{ text }] },
      ...(dimensions ? { outputDimensionality: dimensions } : {}),
    })),
  };
}

export function geminiToOpenAIEmbeddings(r: any, model: string, inputs: string[]) {
  const data = (r.embeddings ?? []).map((e: any, i: number) => ({ object: 'embedding', index: i, embedding: e.values ?? [] }));
  // Gemini returns no token counts for embeddings; approximate (4 chars/token).
  const approx = inputs.reduce((a, s) => a + Math.ceil(s.length / 4), 0);
  return { object: 'list', data, model, usage: { prompt_tokens: approx, total_tokens: approx } };
}
