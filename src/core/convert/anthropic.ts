// Bidirectional OpenAI <-> Anthropic conversion: requests, responses and SSE streams.
import type {
  ANContentBlock,
  ANMessage,
  ANRequest,
  ANResponse,
  ANUsage,
  OAChatRequest,
  OAChatResponse,
  OAChunk,
  OAContentPart,
  OAMessage,
  OAToolCall,
  OAUsage,
} from '../wire.js';
import { nowSec, parseDataUrl, randomId, safeJsonParse, sseEncode, transformSSE, type SSEEvent } from '../util.js';

/* ======================================================================
 * OpenAI request  ->  Anthropic request
 * ==================================================================== */

const EFFORT_BUDGET: Record<string, number> = { minimal: 1024, low: 2048, medium: 8192, high: 24576 };

function textOf(content: OAMessage['content']): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((p) => p.type === 'text')
    .map((p) => (p as any).text as string)
    .join('\n');
}

function oaPartToAn(p: OAContentPart): ANContentBlock | null {
  if (p.type === 'text') return { type: 'text', text: (p as any).text ?? '' };
  if (p.type === 'image_url') {
    const url: string = (p as any).image_url?.url ?? '';
    const d = parseDataUrl(url);
    if (d) return { type: 'image', source: { type: 'base64', media_type: d.mediaType, data: d.data } };
    return { type: 'image', source: { type: 'url', url } };
  }
  return null;
}

export function openaiToAnthropicRequest(req: OAChatRequest, opts: { defaultMaxTokens?: number } = {}): ANRequest {
  const systemParts: string[] = [];
  const messages: ANMessage[] = [];

  const push = (role: 'user' | 'assistant', blocks: ANContentBlock[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      (last.content as ANContentBlock[]).push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (const m of req.messages ?? []) {
    switch (m.role) {
      case 'system':
      case 'developer': {
        const t = textOf(m.content);
        if (t) systemParts.push(t);
        break;
      }
      case 'user': {
        const blocks: ANContentBlock[] =
          typeof m.content === 'string'
            ? [{ type: 'text', text: m.content }]
            : ((m.content ?? []).map(oaPartToAn).filter(Boolean) as ANContentBlock[]);
        push('user', blocks);
        break;
      }
      case 'assistant': {
        const blocks: ANContentBlock[] = [];
        const t = textOf(m.content);
        if (t) blocks.push({ type: 'text', text: t });
        for (const tc of m.tool_calls ?? []) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: safeJsonParse(tc.function.arguments, {}),
          });
        }
        if (!blocks.length) blocks.push({ type: 'text', text: '' });
        push('assistant', blocks);
        break;
      }
      case 'tool': {
        const c = m.content;
        const content: string | ANContentBlock[] =
          typeof c === 'string' || c == null
            ? (c ?? '')
            : (c.map(oaPartToAn).filter(Boolean) as ANContentBlock[]);
        push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id ?? '', content }]);
        break;
      }
    }
  }

  // Anthropic requires tool_result blocks first inside a user message.
  for (const msg of messages) {
    if (msg.role === 'user' && Array.isArray(msg.content)) {
      const results = msg.content.filter((b) => b.type === 'tool_result');
      if (results.length && results.length !== msg.content.length) {
        msg.content = [...results, ...msg.content.filter((b) => b.type !== 'tool_result')];
      }
    }
  }
  // Must start with a user turn.
  if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });

  const out: ANRequest = {
    model: req.model,
    messages,
    max_tokens: req.max_tokens ?? req.max_completion_tokens ?? opts.defaultMaxTokens ?? 8192,
  };
  if (systemParts.length) out.system = systemParts.join('\n\n');
  if (req.stream) out.stream = true;
  if (req.temperature != null) out.temperature = Math.min(1, req.temperature);
  if (req.top_p != null) out.top_p = req.top_p;
  if (req.stop != null) out.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  if (req.user) out.metadata = { user_id: req.user };

  if (req.tools?.length) {
    out.tools = req.tools
      .filter((t) => t.type === 'function')
      .map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters ?? { type: 'object', properties: {} },
      }));
  }
  if (req.tool_choice != null && out.tools?.length) {
    const tc = req.tool_choice;
    if (tc === 'auto') out.tool_choice = { type: 'auto' };
    else if (tc === 'none') out.tool_choice = { type: 'none' };
    else if (tc === 'required') out.tool_choice = { type: 'any' };
    else if (typeof tc === 'object' && tc.function?.name) out.tool_choice = { type: 'tool', name: tc.function.name };
  }
  if (req.parallel_tool_calls === false && out.tools?.length) {
    out.tool_choice = { ...(out.tool_choice ?? { type: 'auto' }), disable_parallel_tool_use: true };
  }
  if (req.reasoning_effort && EFFORT_BUDGET[req.reasoning_effort]) {
    const budget = EFFORT_BUDGET[req.reasoning_effort];
    out.thinking = { type: 'enabled', budget_tokens: budget };
    if (out.max_tokens <= budget) out.max_tokens = budget + 4096;
    delete out.temperature; // thinking requires default temperature
    delete out.top_p;
  }
  return out;
}

/* ======================================================================
 * Anthropic response  ->  OpenAI response
 * ==================================================================== */

export function anthropicStopToOpenAI(r: string | null | undefined): string | null {
  switch (r) {
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
      return 'stop';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    case null:
    case undefined:
      return null;
    default:
      return 'stop';
  }
}

export function anthropicUsageToOpenAI(u: Partial<ANUsage> | undefined): OAUsage {
  const cacheRead = u?.cache_read_input_tokens ?? 0;
  const cacheWrite = u?.cache_creation_input_tokens ?? 0;
  const prompt = (u?.input_tokens ?? 0) + cacheRead + cacheWrite;
  const completion = u?.output_tokens ?? 0;
  const usage: OAUsage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
  if (cacheRead) usage.prompt_tokens_details = { cached_tokens: cacheRead };
  return usage;
}

export function anthropicToOpenAIResponse(r: ANResponse, model?: string): OAChatResponse {
  let text = '';
  let reasoning = '';
  const toolCalls: OAToolCall[] = [];
  for (const b of r.content ?? []) {
    if (b.type === 'text') text += (b as any).text;
    else if (b.type === 'thinking') reasoning += (b as any).thinking ?? '';
    else if (b.type === 'tool_use') {
      toolCalls.push({
        id: (b as any).id,
        type: 'function',
        function: { name: (b as any).name, arguments: JSON.stringify((b as any).input ?? {}) },
      });
    }
  }
  const message: OAMessage = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoning) message.reasoning_content = reasoning;
  return {
    id: r.id ? `chatcmpl-${r.id}` : randomId('chatcmpl-'),
    object: 'chat.completion',
    created: nowSec(),
    model: model ?? r.model,
    choices: [{ index: 0, message, finish_reason: anthropicStopToOpenAI(r.stop_reason) }],
    usage: anthropicUsageToOpenAI(r.usage),
  };
}

/* ======================================================================
 * Anthropic SSE stream  ->  OpenAI SSE stream
 * ==================================================================== */

export function anthropicStreamToOpenAI(
  body: ReadableStream<Uint8Array>,
  opts: { model: string; includeUsage?: boolean },
): ReadableStream<Uint8Array> {
  const id = randomId('chatcmpl-');
  const created = nowSec();
  let usage: Partial<ANUsage> = {};
  let finish: string | null = null;
  let toolIndex = -1;
  const blockKind = new Map<number, string>();
  let done = false;

  const chunk = (delta: OAChunk['choices'][0]['delta'], finish_reason: string | null = null): string =>
    sseEncode({
      id,
      object: 'chat.completion.chunk',
      created,
      model: opts.model,
      choices: [{ index: 0, delta, finish_reason }],
    } satisfies OAChunk);

  const end = (): string[] => {
    if (done) return [];
    done = true;
    const out = [chunk({}, finish ?? 'stop')];
    if (opts.includeUsage) {
      out.push(
        sseEncode({
          id,
          object: 'chat.completion.chunk',
          created,
          model: opts.model,
          choices: [],
          usage: anthropicUsageToOpenAI(usage),
        } satisfies OAChunk),
      );
    }
    out.push('data: [DONE]\n\n');
    return out;
  };

  return transformSSE(
    body,
    (ev: SSEEvent) => {
      if (done) return;
      const d = safeJsonParse<any>(ev.data, null);
      if (!d) return;
      const type = d.type ?? ev.event;
      switch (type) {
        case 'message_start':
          usage = { ...(d.message?.usage ?? {}) };
          return chunk({ role: 'assistant', content: '' });
        case 'content_block_start': {
          const b = d.content_block ?? {};
          blockKind.set(d.index, b.type);
          if (b.type === 'tool_use') {
            toolIndex++;
            return chunk({
              tool_calls: [{ index: toolIndex, id: b.id, type: 'function', function: { name: b.name, arguments: '' } }],
            });
          }
          if (b.type === 'text' && b.text) return chunk({ content: b.text });
          return;
        }
        case 'content_block_delta': {
          const dl = d.delta ?? {};
          if (dl.type === 'text_delta') return chunk({ content: dl.text });
          if (dl.type === 'thinking_delta') return chunk({ reasoning_content: dl.thinking });
          if (dl.type === 'input_json_delta')
            return chunk({ tool_calls: [{ index: toolIndex, function: { arguments: dl.partial_json ?? '' } }] });
          return;
        }
        case 'message_delta':
          if (d.usage) usage = { ...usage, ...d.usage };
          if (d.delta?.stop_reason !== undefined) finish = anthropicStopToOpenAI(d.delta.stop_reason);
          return;
        case 'message_stop':
          return end();
        case 'error':
          done = true;
          return [sseEncode({ error: d.error ?? d }), 'data: [DONE]\n\n'];
        default:
          return;
      }
    },
    () => end(),
  );
}

/* ======================================================================
 * Anthropic request  ->  OpenAI request   (for the /v1/messages endpoint)
 * ==================================================================== */

function anBlockToOaPart(b: ANContentBlock): OAContentPart | null {
  if (b.type === 'text') return { type: 'text', text: (b as any).text };
  if (b.type === 'image') {
    const s = (b as any).source;
    if (s?.type === 'base64') return { type: 'image_url', image_url: { url: `data:${s.media_type};base64,${s.data}` } };
    if (s?.type === 'url') return { type: 'image_url', image_url: { url: s.url } };
  }
  return null;
}

function toolResultContent(c: string | ANContentBlock[] | undefined): string | OAContentPart[] {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  const parts = c.map(anBlockToOaPart).filter(Boolean) as OAContentPart[];
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => (p as any).text).join('\n');
  return parts;
}

export function anthropicToOpenAIRequest(req: ANRequest): OAChatRequest {
  const messages: OAMessage[] = [];
  if (req.system) {
    const sys = typeof req.system === 'string' ? req.system : req.system.map((s) => s.text).join('\n\n');
    if (sys) messages.push({ role: 'system', content: sys });
  }
  for (const m of req.messages ?? []) {
    const blocks: ANContentBlock[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (m.role === 'user') {
      const parts: OAContentPart[] = [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          let content = toolResultContent((b as any).content);
          if ((b as any).is_error && typeof content === 'string') content = `[tool error] ${content}`;
          messages.push({ role: 'tool', tool_call_id: (b as any).tool_use_id, content });
        } else {
          const p = anBlockToOaPart(b);
          if (p) parts.push(p);
        }
      }
      if (parts.length) {
        const allText = parts.every((p) => p.type === 'text');
        messages.push({
          role: 'user',
          content: allText ? parts.map((p) => (p as any).text).join('\n') : parts,
        });
      }
    } else {
      let text = '';
      const toolCalls: OAToolCall[] = [];
      for (const b of blocks) {
        if (b.type === 'text') text += (b as any).text;
        else if (b.type === 'tool_use')
          toolCalls.push({
            id: (b as any).id,
            type: 'function',
            function: { name: (b as any).name, arguments: JSON.stringify((b as any).input ?? {}) },
          });
      }
      const msg: OAMessage = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    }
  }

  const out: OAChatRequest = { model: req.model, messages };
  if (req.max_tokens != null) out.max_tokens = req.max_tokens;
  if (req.temperature != null) out.temperature = req.temperature;
  if (req.top_p != null) out.top_p = req.top_p;
  if (req.stop_sequences?.length) out.stop = req.stop_sequences;
  if (req.stream) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }
  if (req.metadata?.user_id) out.user = req.metadata.user_id;
  if (req.tools?.length) {
    out.tools = req.tools
      .filter((t) => t.input_schema) // skip server tools (web_search, etc.)
      .map((t) => ({
        type: 'function' as const,
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      }));
    if (!out.tools.length) delete out.tools;
  }
  if (req.tool_choice && out.tools) {
    const tc = req.tool_choice;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: tc.name } };
    if (tc.disable_parallel_tool_use) out.parallel_tool_calls = false;
  }
  if (req.thinking?.type === 'enabled') {
    const b = req.thinking.budget_tokens;
    out.reasoning_effort = b <= 2048 ? 'low' : b <= 8192 ? 'medium' : 'high';
  }
  return out;
}

/* ======================================================================
 * OpenAI response  ->  Anthropic response
 * ==================================================================== */

export function openaiStopToAnthropic(r: string | null | undefined): string {
  switch (r) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

export function openaiUsageToAnthropic(u: Partial<OAUsage> | undefined | null): ANUsage {
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  const out: ANUsage = {
    input_tokens: Math.max(0, (u?.prompt_tokens ?? 0) - cached),
    output_tokens: u?.completion_tokens ?? 0,
  };
  if (cached) out.cache_read_input_tokens = cached;
  return out;
}

export function openaiToAnthropicResponse(r: OAChatResponse, model?: string): ANResponse {
  const choice = r.choices?.[0];
  const msg = choice?.message ?? { role: 'assistant', content: '' };
  const content: ANContentBlock[] = [];
  if (msg.reasoning_content) content.push({ type: 'thinking', thinking: msg.reasoning_content, signature: '' });
  const text = textOf(msg.content);
  if (text) content.push({ type: 'text', text });
  for (const tc of msg.tool_calls ?? []) {
    content.push({
      type: 'tool_use',
      id: tc.id || randomId('toolu_'),
      name: tc.function.name,
      input: safeJsonParse(tc.function.arguments, {}),
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: r.id?.startsWith('msg_') ? r.id : randomId('msg_'),
    type: 'message',
    role: 'assistant',
    model: model ?? r.model,
    content,
    stop_reason: openaiStopToAnthropic(choice?.finish_reason),
    stop_sequence: null,
    usage: openaiUsageToAnthropic(r.usage),
  };
}

/* ======================================================================
 * OpenAI SSE stream  ->  Anthropic SSE stream
 * ==================================================================== */

export function openaiStreamToAnthropic(
  body: ReadableStream<Uint8Array>,
  opts: { model: string },
): ReadableStream<Uint8Array> {
  const msgId = randomId('msg_');
  let started = false;
  let blockIndex = -1;
  let openBlock: null | { kind: 'text' | 'thinking' | 'tool'; toolIdx?: number } = null;
  let usage: Partial<OAUsage> | null = null;
  let finish: string | null = null;
  let ended = false;

  const ev = (type: string, data: any) => sseEncode({ type, ...data }, type);

  const start = (): string[] => {
    if (started) return [];
    started = true;
    return [
      ev('message_start', {
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: opts.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    ];
  };
  const close = (): string[] => {
    if (!openBlock) return [];
    openBlock = null;
    return [ev('content_block_stop', { index: blockIndex })];
  };
  const open = (kind: 'text' | 'thinking' | 'tool', block: any, toolIdx?: number): string[] => {
    const out = close();
    blockIndex++;
    openBlock = { kind, toolIdx };
    out.push(ev('content_block_start', { index: blockIndex, content_block: block }));
    return out;
  };
  const end = (): string[] => {
    if (ended) return [];
    ended = true;
    const out = [...start(), ...close()];
    const u = openaiUsageToAnthropic(usage);
    out.push(
      ev('message_delta', {
        delta: { stop_reason: openaiStopToAnthropic(finish), stop_sequence: null },
        usage: { output_tokens: u.output_tokens, input_tokens: u.input_tokens, ...(u.cache_read_input_tokens ? { cache_read_input_tokens: u.cache_read_input_tokens } : {}) },
      }),
    );
    out.push(ev('message_stop', {}));
    return out;
  };

  return transformSSE(
    body,
    (e) => {
      if (ended) return;
      if (e.data === '[DONE]') return end();
      const d = safeJsonParse<any>(e.data, null);
      if (!d) return;
      if (d.error) {
        ended = true;
        return [...start(), ev('error', { error: { type: 'api_error', message: d.error.message ?? String(d.error) } })];
      }
      const out: string[] = [...start()];
      if (d.usage) usage = d.usage;
      const c = d.choices?.[0];
      if (!c) return out;
      const delta = c.delta ?? {};
      if (delta.reasoning_content || delta.reasoning) {
        if (openBlock?.kind !== 'thinking') out.push(...open('thinking', { type: 'thinking', thinking: '' }));
        out.push(
          ev('content_block_delta', {
            index: blockIndex,
            delta: { type: 'thinking_delta', thinking: delta.reasoning_content ?? delta.reasoning },
          }),
        );
      }
      if (typeof delta.content === 'string' && delta.content.length) {
        if (openBlock?.kind !== 'text') out.push(...open('text', { type: 'text', text: '' }));
        out.push(ev('content_block_delta', { index: blockIndex, delta: { type: 'text_delta', text: delta.content } }));
      }
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        if (openBlock?.kind !== 'tool' || openBlock.toolIdx !== idx) {
          out.push(
            ...open(
              'tool',
              { type: 'tool_use', id: tc.id || randomId('toolu_'), name: tc.function?.name ?? '', input: {} },
              idx,
            ),
          );
        }
        if (tc.function?.arguments) {
          out.push(
            ev('content_block_delta', {
              index: blockIndex,
              delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
            }),
          );
        }
      }
      if (c.finish_reason) finish = c.finish_reason;
      return out;
    },
    () => end(),
  );
}
