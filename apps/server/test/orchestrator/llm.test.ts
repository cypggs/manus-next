import { describe, expect, it, vi } from 'vitest';
import {
  DeepSeekClient,
  LlmHttpError,
  StreamAccumulator,
  buildRequestBody,
  toWireMessages,
  type LlmMessage
} from '../../src/orchestrator/llm.js';

describe('DeepSeek V4 wire invariant (reasoning_content preservation)', () => {
  it('always includes reasoning_content on assistant messages with tool_calls, verbatim or empty string', () => {
    const messages: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'I should call bash first',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'sandbox_bash', arguments: '{"command":"ls"}' } }]
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: undefined,
        tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'sandbox_read_file', arguments: '' } }]
      },
      { role: 'tool', tool_call_id: 'call_2', content: 'file body' },
      { role: 'assistant', content: 'plain final text', reasoning_content: 'final reasoning' }
    ];
    const wire = toWireMessages(messages);
    expect(wire[2]).toMatchObject({ role: 'assistant', reasoning_content: 'I should call bash first' });
    expect(wire[4]).toMatchObject({ role: 'assistant', reasoning_content: '' });
    expect('reasoning_content' in wire[4]).toBe(true);
    expect(wire[6]).not.toHaveProperty('tool_calls');
    expect(wire[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'ok' });
  });

  it('DeepSeekClient sends wire messages with reasoning_content and parses tool_calls response', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<Record<string, unknown>>; model: string; stream: boolean };
      expect(body.stream).toBe(false);
      expect(body.model).toBe('deepseek-flash');
      for (const m of body.messages) {
        if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
          expect('reasoning_content' in m).toBe(true);
        }
      }
      return new Response(
        JSON.stringify({
          model: 'deepseek-flash',
          choices: [
            {
              message: {
                content: '',
                reasoning_content: 'next step reasoning',
                tool_calls: [{ id: 'tc_9', type: 'function', function: { name: 'update_plan', arguments: '{"steps":[]}' } }]
              },
              finish_reason: 'tool_calls'
            }
          ],
          usage: { total_tokens: 99 }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const client = new DeepSeekClient({ apiKey: 'sk-unit-test-placeholder', baseUrl: 'https://api.deepseek.com/v1', fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await client.complete({
      model: 'deepseek-flash',
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'prev', type: 'function', function: { name: 'sandbox_bash', arguments: '{}' } }]
        },
        { role: 'tool', tool_call_id: 'prev', content: 'done' }
      ],
      tools: [{ type: 'function', function: { name: 'update_plan', description: 'plan', parameters: { type: 'object', properties: {} } } }]
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-unit-test-placeholder');
    expect(res.tool_calls).toHaveLength(1);
    expect(res.tool_calls[0].function.name).toBe('update_plan');
    expect(res.reasoning_content).toBe('next step reasoning');
  });

  it('parses streamed SSE across arbitrary chunk boundaries and accumulates tool_calls by index', async () => {
    const chunks: unknown[] = [
      { model: 'deepseek-flash', choices: [{ delta: { reasoning_content: '思考A' } }] },
      { model: 'deepseek-flash', choices: [{ delta: { reasoning_content: '思考B' } }] },
      { choices: [{ delta: { content: '你好' } }] },
      { choices: [{ delta: { content: '，世界' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'sandbox_bash', arguments: '{"com' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'mand":"ls"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'update_plan', arguments: '{}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { total_tokens: 50 } }
    ];
    const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
    const bytes = new TextEncoder().encode(sse);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split at irregular byte offsets (including inside UTF-8 multibyte chars & data: lines).
        let offset = 0;
        for (const size of [1, 3, 17, 2, 5, 101, 7, 300, 1, 4096]) {
          if (offset >= bytes.length) break;
          controller.enqueue(bytes.slice(offset, Math.min(bytes.length, offset + size)));
          offset += size;
        }
        if (offset < bytes.length) controller.enqueue(bytes.slice(offset));
        controller.close();
      }
    });
    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const client = new DeepSeekClient({ apiKey: 'sk-unit-test-placeholder', baseUrl: 'https://example.test/v1/', fetchImpl: fetchImpl as unknown as typeof fetch });
    const deltas: string[] = [];
    const res = await client.complete(
      { model: 'deepseek-flash', messages: [{ role: 'user', content: 'stream please' }] },
      { onContentDelta: (d) => deltas.push(d) }
    );
    expect(res.content).toBe('你好，世界');
    expect(res.reasoning_content).toBe('思考A思考B');
    expect(deltas.join('')).toBe('你好，世界');
    expect(res.tool_calls.map((t) => [t.id, t.function.name, t.function.arguments])).toEqual([
      ['call_a', 'sandbox_bash', '{"command":"ls"}'],
      ['call_b', 'update_plan', '{}']
    ]);
    expect(res.finish_reason).toBe('tool_calls');
    expect(fetchImpl.mock.calls[0][0]).toBe('https://example.test/v1/chat/completions');
  });

  it('StreamAccumulator standalone behavior', () => {
    const acc = new StreamAccumulator();
    acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'f', arguments: '{"a":' } }] } }] });
    acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] });
    expect(acc.result().tool_calls[0]).toEqual({ id: 'x', type: 'function', function: { name: 'f', arguments: '{"a":1}' } });
  });

  it('retries on 429 and 500 but never retries on 400', async () => {
    let attempts = 0;
    const retryFetch = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) return new Response('{"error":"rate limited"}', { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok', reasoning_content: 'r' }, finish_reason: 'stop' }] }), { status: 200 });
    });
    const client = new DeepSeekClient({ apiKey: 'sk-test', baseUrl: 'https://example.test/v1', fetchImpl: retryFetch as unknown as typeof fetch, maxRetries: 2 });
    const ok = await client.complete({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] });
    expect(ok.content).toBe('ok');
    expect(attempts).toBe(3);

    const badFetch = vi.fn(async () => new Response('{"error":{"message":"Bad request: reasoning_content missing"}}', { status: 400 }));
    const badClient = new DeepSeekClient({ apiKey: 'sk-test', baseUrl: 'https://example.test/v1', fetchImpl: badFetch as unknown as typeof fetch });
    await expect(badClient.complete({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(LlmHttpError);
    expect(badFetch).toHaveBeenCalledTimes(1);
  });

  it('throws helpful error without apiKey and supports jsonMode / tool_choice body fields', async () => {
    const client = new DeepSeekClient({ apiKey: '', baseUrl: 'https://example.test/v1' });
    await expect(client.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(/DEEPSEEK_API_KEY/);

    const body = buildRequestBody(
      {
        model: 'm',
        messages: [{ role: 'user', content: 'json please' }],
        jsonMode: true,
        maxTokens: 128,
        temperature: 0.2,
        tools: [{ type: 'function', function: { name: 't', description: 'd', parameters: { type: 'object' } } }],
        toolChoice: 'required'
      },
      true
    );
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.tool_choice).toBe('required');
    expect(body.max_tokens).toBe(128);
    expect(body.stream_options).toEqual({ include_usage: true });
  });
});
