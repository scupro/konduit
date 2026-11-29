import { describe, expect, it } from 'vitest';
import {
  anthropicStreamToOpenAI,
  anthropicToOpenAIRequest,
  anthropicToOpenAIResponse,
  openaiStreamToAnthropic,
  openaiToAnthropicRequest,
  openaiToAnthropicResponse,
} from '../src/core/convert/anthropic.js';
import { geminiStreamToOpenAI, geminiToOpenAIResponse, openaiToGeminiRequest, cleanSchema } from '../src/core/convert/gemini.js';
import { chunkedStream, parseSSE, readText, sse } from './helpers.js';
import type { OAChatRequest } from '../src/core/wire.js';

const tool = {
  type: 'function' as const,
  function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
};

describe('OpenAI -> Anthropic request', () => {
  it('maps system, images, tools, tool results and options', () => {
    const req: OAChatRequest = {
      model: 'claude',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'developer', content: 'and kind' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            { type: 'image_url', image_url: { url: 'https://x.test/cat.jpg' } },
          ],
        },
        { role: 'assistant', content: 'checking', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Taipei"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '{"temp":25}' },
        { role: 'user', content: 'thanks' },
      ],
      tools: [tool],
      tool_choice: 'required',
      parallel_tool_calls: false,
      stop: 'END',
      temperature: 1.5,
      max_completion_tokens: 300,
      stream: true,
    };
    const out = openaiToAnthropicRequest(req);
    expect(out.system).toBe('be brief\n\nand kind');
    expect(out.max_tokens).toBe(300);
    expect(out.temperature).toBe(1);
    expect(out.stop_sequences).toEqual(['END']);
    expect(out.stream).toBe(true);
    expect(out.tools).toEqual([{ name: 'get_weather', description: 'Weather', input_schema: tool.function.parameters }]);
    expect(out.tool_choice).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect(out.messages).toHaveLength(3);
    const [u, a, u2] = out.messages as any[];
    expect(u.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
    expect(u.content[2]).toEqual({ type: 'image', source: { type: 'url', url: 'https://x.test/cat.jpg' } });
    expect(a.content[1]).toEqual({ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Taipei' } });
    // tool result + following user text are merged into one user turn, tool_result first
    expect(u2.content[0]).toEqual({ type: 'tool_result', tool_use_id: 'call_1', content: '{"temp":25}' });
    expect(u2.content[1]).toEqual({ type: 'text', text: 'thanks' });
  });

  it('uses the default max_tokens and maps reasoning_effort to thinking', () => {
    const out = openaiToAnthropicRequest({ model: 'c', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high', temperature: 0.2 }, { defaultMaxTokens: 1000 });
    expect(out.thinking).toEqual({ type: 'enabled', budget_tokens: 24576 });
    expect(out.max_tokens).toBeGreaterThan(24576);
    expect(out.temperature).toBeUndefined();
  });
});

describe('Anthropic -> OpenAI response', () => {
  it('maps text, thinking, tool_use, stop reason and usage', () => {
    const r = anthropicToOpenAIResponse(
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude',
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Tainan' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 5 },
      },
      'smart',
    );
    expect(r.model).toBe('smart');
    expect(r.choices[0].finish_reason).toBe('tool_calls');
    expect(r.choices[0].message.content).toBe('Let me check.');
    expect(r.choices[0].message.reasoning_content).toBe('hmm');
    expect(r.choices[0].message.tool_calls![0]).toEqual({ id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tainan"}' } });
    expect(r.usage).toMatchObject({ prompt_tokens: 15, completion_tokens: 7, total_tokens: 22, prompt_tokens_details: { cached_tokens: 5 } });
  });

  it('maps max_tokens to length', () => {
    const r = anthropicToOpenAIResponse({ id: 'm', type: 'message', role: 'assistant', model: 'c', content: [{ type: 'text', text: 'x' }], stop_reason: 'max_tokens', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    expect(r.choices[0].finish_reason).toBe('length');
  });
});

describe('Anthropic SSE -> OpenAI SSE', () => {
  it('converts text and tool streaming with usage', async () => {
    const up = sse(
      [
        { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 12, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'get_weather', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"Taipei"}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
        { type: 'message_stop' },
      ],
      { named: true },
    );
    const out = parseSSE(await readText(anthropicStreamToOpenAI(chunkedStream(up), { model: 'm', includeUsage: true })));
    const chunks = out.filter((e) => e.data !== '[DONE]').map((e) => e.data);
    expect(chunks[0].choices[0].delta.role).toBe('assistant');
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('Hello');
    const tc = chunks.flatMap((c) => c.choices[0]?.delta?.tool_calls ?? []);
    expect(tc[0]).toMatchObject({ index: 0, id: 'toolu_9', function: { name: 'get_weather' } });
    expect(tc.map((t) => t.function.arguments).join('')).toBe('{"city":"Taipei"}');
    const fin = chunks.find((c) => c.choices[0]?.finish_reason);
    expect(fin.choices[0].finish_reason).toBe('tool_calls');
    expect(chunks.at(-1).usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 20 });
    expect(out.at(-1)!.data).toBe('[DONE]');
  });
});

describe('Anthropic request -> OpenAI request', () => {
  it('maps system blocks, tool_result to tool messages, images and tool choice', () => {
    const out = anthropicToOpenAIRequest({
      model: 'm',
      max_tokens: 100,
      system: [{ type: 'text', text: 'sys' }],
      stream: true,
      stop_sequences: ['X'],
      tools: [{ name: 'f', description: 'd', input_schema: { type: 'object' } }, { type: 'web_search_20250305', name: 'web_search' } as any],
      tool_choice: { type: 'tool', name: 'f' },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QQ==' } }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'res' }] }, { type: 'text', text: 'next' }] },
      ],
    });
    expect(out.messages[0]).toEqual({ role: 'system', content: 'sys' });
    expect((out.messages[1].content as any[])[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QQ==' } });
    expect(out.messages[2].tool_calls![0]).toEqual({ id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } });
    expect(out.messages[3]).toEqual({ role: 'tool', tool_call_id: 't1', content: 'res' });
    expect(out.messages[4]).toEqual({ role: 'user', content: 'next' });
    expect(out.tools).toHaveLength(1); // server tool dropped
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'f' } });
    expect(out.stream_options).toEqual({ include_usage: true });
    expect(out.stop).toEqual(['X']);
  });
});

describe('OpenAI response -> Anthropic response', () => {
  it('maps content, tool calls, stop reason and usage', () => {
    const r = openaiToAnthropicResponse({
      id: 'c',
      object: 'chat.completion',
      created: 1,
      model: 'x',
      choices: [{ index: 0, message: { role: 'assistant', content: 'yo', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"q":2}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34, prompt_tokens_details: { cached_tokens: 10 } },
    }, 'alias');
    expect(r.model).toBe('alias');
    expect(r.stop_reason).toBe('tool_use');
    expect(r.content).toEqual([
      { type: 'text', text: 'yo' },
      { type: 'tool_use', id: 'call_1', name: 'f', input: { q: 2 } },
    ]);
    expect(r.usage).toEqual({ input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 10 });
  });
});

describe('OpenAI SSE -> Anthropic SSE', () => {
  it('produces a well-formed event sequence', async () => {
    const up = sse([
      { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
      { choices: [{ index: 0, delta: { content: 'Hi ' } }] },
      { choices: [{ index: 0, delta: { content: 'there' } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'f', arguments: '' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } },
      '[DONE]',
    ]);
    const evs = parseSSE(await readText(openaiStreamToAnthropic(chunkedStream(up, 5), { model: 'm' })));
    expect(evs.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(evs[1].data.content_block).toEqual({ type: 'text', text: '' });
    expect(evs[5].data.content_block).toMatchObject({ type: 'tool_use', id: 'call_a', name: 'f' });
    expect(evs[6].data.delta).toEqual({ type: 'input_json_delta', partial_json: '{"x":1}' });
    expect(evs[8].data.delta.stop_reason).toBe('tool_use');
    expect(evs[8].data.usage).toMatchObject({ input_tokens: 9, output_tokens: 3 });
  });

  it('closes the message even if upstream ends without [DONE]', async () => {
    const up = sse([{ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] }]);
    const evs = parseSSE(await readText(openaiStreamToAnthropic(chunkedStream(up), { model: 'm' })));
    expect(evs.at(-1)!.event).toBe('message_stop');
    expect(evs.find((e) => e.event === 'message_delta')!.data.delta.stop_reason).toBe('end_turn');
  });
});

describe('Gemini conversion', () => {
  it('builds a generateContent request', async () => {
    const fetchImg = async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } });
    const g = await openaiToGeminiRequest(
      {
        model: 'gemini-2.5-flash',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'https://img.test/a.jpg' } }] },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Kaohsiung"}' }, extra_content: { google: { thought_signature: 'SIG' } } }] },
          { role: 'tool', tool_call_id: 'c1', content: '{"t":30}' },
        ],
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', additionalProperties: false, properties: { city: { type: ['string', 'null'] } } } } }],
        tool_choice: 'required',
        max_tokens: 50,
        temperature: 0.3,
      },
      fetchImg as any,
    );
    expect(g.systemInstruction).toEqual({ parts: [{ text: 'sys' }] });
    expect(g.contents[0].parts[1]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: 'AQID' } });
    expect(g.contents[1]).toEqual({ role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'Kaohsiung' } }, thoughtSignature: 'SIG' }] });
    expect(g.contents[2]).toEqual({ role: 'user', parts: [{ functionResponse: { name: 'get_weather', response: { t: 30 } } }] });
    expect(g.tools![0].functionDeclarations[0].parameters).toEqual({ type: 'object', properties: { city: { type: 'string', nullable: true } } });
    expect(g.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
    expect(g.generationConfig).toEqual({ maxOutputTokens: 50, temperature: 0.3 });
  });

  it('maps responses with function calls and usage', () => {
    const r = geminiToOpenAIResponse(
      {
        candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text: 'Sure' }, { functionCall: { name: 'f', args: { a: 1 } }, thoughtSignature: 'S' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 14 },
      },
      'g',
    );
    const m = r.choices[0].message;
    expect(m.content).toBe('Sure');
    expect(m.reasoning_content).toBe('thinking...');
    expect(m.tool_calls![0].function).toEqual({ name: 'f', arguments: '{"a":1}' });
    expect(m.tool_calls![0].extra_content).toEqual({ google: { thought_signature: 'S' } });
    expect(r.choices[0].finish_reason).toBe('tool_calls');
    expect(r.usage).toMatchObject({ prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 });
  });

  it('streams', async () => {
    const up = sse([
      { candidates: [{ content: { parts: [{ text: 'Hel' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } },
    ]);
    const evs = parseSSE(await readText(geminiStreamToOpenAI(chunkedStream(up), { model: 'g', includeUsage: true })));
    const chunks = evs.filter((e) => e.data !== '[DONE]').map((e) => e.data);
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('Hello');
    expect(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason).toBe('stop');
    expect(chunks.at(-1).usage).toMatchObject({ prompt_tokens: 3, completion_tokens: 2 });
    expect(evs.at(-1)!.data).toBe('[DONE]');
  });

  it('cleans JSON schema for Gemini', () => {
    expect(cleanSchema({ $schema: 'x', type: 'object', properties: { a: { type: 'string', format: 'uri', default: 'x' } } })).toEqual({ type: 'object', properties: { a: { type: 'string' } } });
  });
});
