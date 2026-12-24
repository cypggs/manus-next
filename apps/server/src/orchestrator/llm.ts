/**
 * DeepSeek V4 / OpenAI-compatible chat-completions client (native fetch, SSE + non-stream).
 *
 * INVARIANT (DeepSeek V4 multi-turn tool calling): every `role: 'assistant'` message that
 * carries `tool_calls` MUST be re-sent with `reasoning_content: msg.reasoning_content ?? ''`.
 * `toWireMessages()` is the single choke point that enforces this for every request.
 */

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      reasoning_content?: string | null;
      tool_calls?: LlmToolCall[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface LlmToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmRequest {
  model: string;
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
  toolChoice?: 'auto' | 'none' | 'required';
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
}

export interface LlmCallOptions {
  signal?: AbortSignal;
  /** When provided the request is streamed (SSE) and visible content deltas are forwarded. */
  onContentDelta?: (delta: string) => void;
  timeoutMs?: number;
}

export interface LlmResult {
  content: string;
  reasoning_content: string;
  tool_calls: LlmToolCall[];
  finish_reason: string | null;
  usage?: Record<string, unknown>;
  model?: string;
}

export interface LlmClient {
  complete(req: LlmRequest, opts?: LlmCallOptions): Promise<LlmResult>;
}

export class LlmHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string
  ) {
    super(`DeepSeek API error ${status}: ${body.slice(0, 500)}`);
    this.name = 'LlmHttpError';
  }
}

/** Convert in-memory messages into the exact wire format, enforcing the reasoning_content invariant. */
export function toWireMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const out: Record<string, unknown> = { role: 'assistant', content: m.content ?? '' };
      if (m.tool_calls && m.tool_calls.length > 0) {
        out.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.function.name, arguments: tc.function.arguments ?? '' }
        }));
        out.reasoning_content = m.reasoning_content ?? '';
      }
      return out;
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
    }
    return { role: m.role, content: m.content };
  });
}

export function buildRequestBody(req: LlmRequest, stream: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: toWireMessages(req.messages),
    stream
  };
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools;
    body.tool_choice = req.toolChoice ?? 'auto';
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (req.jsonMode) body.response_format = { type: 'json_object' };
  if (stream) body.stream_options = { include_usage: true };
  return body;
}

export interface DeepSeekClientOptions {
  apiKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  defaultTimeoutMs?: number;
}

export class DeepSeekClient implements LlmClient {
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly opts: DeepSeekClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRetries = opts.maxRetries ?? 2;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 180_000;
  }

  async complete(req: LlmRequest, opts: LlmCallOptions = {}): Promise<LlmResult> {
    if (!this.opts.apiKey) {
      throw new Error('DEEPSEEK_API_KEY is not configured (set it in ~/.config/manus-next/secrets.env)');
    }
    const stream = typeof opts.onContentDelta === 'function';
    const body = JSON.stringify(buildRequestBody(req, stream));
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? abortError();
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.defaultTimeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      let emitted = false;
      try {
        const baseUrl = this.opts.baseUrl.replace(/\/+$/, '');
        const res = await this.fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: stream ? 'text/event-stream' : 'application/json',
            authorization: `Bearer ${this.opts.apiKey}`
          },
          body,
          signal
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new LlmHttpError(res.status, text);
        }
        if (!stream) {
          const json = (await res.json()) as ChatCompletionResponse;
          return parseCompletion(json);
        }
        return await parseStream(res, (d) => {
          emitted = true;
          opts.onContentDelta?.(d);
        });
      } catch (err) {
        lastErr = err;
        if (opts.signal?.aborted) throw opts.signal.reason ?? err;
        const retryable =
          !emitted &&
          ((err instanceof LlmHttpError && (err.status === 429 || err.status >= 500)) ||
            (!(err instanceof LlmHttpError) && !(err instanceof SyntaxError)));
        if (!retryable || attempt === this.maxRetries) throw err;
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }
    throw lastErr;
  }
}

function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

interface ChatCompletionResponse {
  model?: string;
  choices?: Array<{
    message?: { content?: string | null; reasoning_content?: string | null; tool_calls?: LlmToolCall[] };
    finish_reason?: string | null;
  }>;
  usage?: Record<string, unknown>;
}

function parseCompletion(json: ChatCompletionResponse): LlmResult {
  const choice = json.choices?.[0];
  const msg = choice?.message ?? {};
  return {
    content: msg.content ?? '',
    reasoning_content: msg.reasoning_content ?? '',
    tool_calls: (msg.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${i}`,
      type: 'function' as const,
      function: { name: tc.function?.name ?? '', arguments: tc.function?.arguments ?? '' }
    })),
    finish_reason: choice?.finish_reason ?? null,
    usage: json.usage,
    model: json.model
  };
}

interface StreamChunk {
  model?: string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: Record<string, unknown>;
}

/** Accumulates an OpenAI-compatible SSE stream into a complete LlmResult. Exported for tests. */
export class StreamAccumulator {
  content = '';
  reasoning = '';
  finish: string | null = null;
  usage: Record<string, unknown> | undefined;
  model: string | undefined;
  private calls = new Map<number, { id: string; name: string; args: string }>();

  constructor(private readonly onContent?: (d: string) => void) {}

  push(chunk: StreamChunk): void {
    if (chunk.model) this.model = chunk.model;
    if (chunk.usage) this.usage = chunk.usage;
    for (const choice of chunk.choices ?? []) {
      const d = choice.delta ?? {};
      if (d.reasoning_content) this.reasoning += d.reasoning_content;
      if (d.content) {
        this.content += d.content;
        this.onContent?.(d.content);
      }
      for (const tc of d.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const cur = this.calls.get(idx) ?? { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        this.calls.set(idx, cur);
      }
      if (choice.finish_reason) this.finish = choice.finish_reason;
    }
  }

  result(): LlmResult {
    const tool_calls = [...this.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, c]) => c.name)
      .map(([i, c]) => ({
        id: c.id || `call_${i}`,
        type: 'function' as const,
        function: { name: c.name, arguments: c.args }
      }));
    return {
      content: this.content,
      reasoning_content: this.reasoning,
      tool_calls,
      finish_reason: this.finish,
      usage: this.usage,
      model: this.model
    };
  }
}

async function parseStream(res: Response, onContent: (d: string) => void): Promise<LlmResult> {
  if (!res.body) throw new Error('DeepSeek stream response has no body');
  const acc = new StreamAccumulator(onContent);
  const decoder = new TextDecoder();
  let buffer = '';
  const reader = res.body.getReader();
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    try {
      acc.push(JSON.parse(data) as StreamChunk);
    } catch {
      /* ignore keep-alive / malformed fragments */
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handleLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) handleLine(buffer);
  return acc.result();
}
