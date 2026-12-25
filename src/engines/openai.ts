// Any server that speaks the OpenAI chat completions protocol: Ollama, LM Studio, vLLM, hosted ones.
import { randomUUID } from 'node:crypto';
import type { EngineConfig } from '../types.ts';
import { priced } from './anthropic.ts';
import { estimate, ProviderError, type ModelToolCall, type Provider, type Reply } from './native.ts';

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export function openaiProvider(config: EngineConfig): Provider {
  return {
    contextWindow: config.contextWindow ?? 32_000,
    priced: !!config.price,

    async call({ messages, tools, signal, delta, usage }): Promise<Reply> {
      const { model, baseUrl, apiKeyEnv } = config;
      if (!baseUrl || !model) throw new ProviderError(`The engine "${config.label}" needs a baseUrl and a model.`);
      const key = apiKeyEnv && process.env[apiKeyEnv];
      if (apiKeyEnv && !key) throw new ProviderError(`There is no key: set ${apiKeyEnv} and start Blackwall again.`);

      let res: Response;
      try {
        res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          signal,
          redirect: 'error', // the conversation goes to the configured address and nowhere else
          headers: { 'content-type': 'application/json', ...(key && { authorization: `Bearer ${key}` }) },
          body: JSON.stringify({
            model,
            messages,
            tools: tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })),
            stream: true,
            stream_options: { include_usage: true },
            ...(config.effort && { reasoning_effort: config.effort }),
          }),
        });
      } catch (e) {
        if (signal.aborted) throw e;
        const cause = (e as Error).cause as NodeJS.ErrnoException | undefined;
        if (cause?.code === 'ECONNREFUSED') throw new ProviderError(`Nothing answers at ${baseUrl}. Is the model server running?`);
        throw new ProviderError(`The connection to ${baseUrl} failed: ${cause?.message ?? (e as Error).message}`, { retry: true });
      }
      if (!res.ok || !res.body) throw await refused(res, baseUrl);

      let text = '';
      let thinking = '';
      let finish: string | undefined;
      let counted: any;
      const calls: { index: number; id?: string; name: string; args: string }[] = [];
      try {
        for await (const data of sse(res.body)) {
          if (data === '[DONE]') break;
          const chunk = JSON.parse(data);
          if (chunk.error) throw failure(String(chunk.error.message ?? chunk.error), Number(chunk.error.code) || undefined);
          if (chunk.usage) counted = chunk.usage;
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          const d = choice.delta ?? {};
          if (d.content) delta('text', d.content), (text += d.content);
          const thought = d.reasoning_content ?? d.reasoning;
          if (typeof thought === 'string' && thought) delta('thinking', thought), (thinking += thought);
          for (const part of d.tool_calls ?? []) {
            const index = part.index ?? 0;
            let call = calls.findLast((c) => c.index === index);
            // Some servers send every call with index 0, so a new id starts a new call.
            if (!call || (part.id && call.id && part.id !== call.id)) calls.push((call = { index, name: '', args: '' }));
            call.id ??= part.id || undefined;
            if (part.function?.name && !call.name) call.name = part.function.name;
            const args = part.function?.arguments;
            call.args += typeof args === 'string' ? args : args ? JSON.stringify(args) : '';
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      } catch (e) {
        if (signal.aborted || e instanceof ProviderError) throw e;
        throw new ProviderError(`The model stream broke: ${(e as Error).message}`, { retry: true });
      } finally {
        // A server that does not count still costs tokens, so the limit works on an estimate.
        const cacheRead = counted?.prompt_tokens_details?.cached_tokens ?? 0;
        counted ??= { prompt_tokens: estimate(messages), completion_tokens: Math.ceil((text.length + thinking.length + calls.reduce((n, c) => n + c.args.length, 0)) / 4) };
        usage(priced({ model, input: Math.max(0, (counted.prompt_tokens ?? 0) - cacheRead), cacheRead, cacheWrite: 0, output: counted.completion_tokens ?? 0 }, config.price));
      }
      if (!finish) throw new ProviderError('The model stream ended without a finish reason, so the answer may be incomplete.', { retry: true });

      const parsed: ModelToolCall[] = calls.map((c) => {
        const call = { callId: c.id ?? `call_${randomUUID()}`, name: c.name };
        try {
          const input = JSON.parse(c.args || '{}');
          if (typeof input === 'object' && input && !Array.isArray(input)) return { ...call, input };
        } catch {}
        return { ...call, input: {}, invalid: `The arguments of this call were not a valid JSON object: ${c.args.slice(0, 300)}` };
      });
      const message: WireMessage = {
        role: 'assistant',
        content: text || null,
        // Broken arguments would make some servers refuse every later request.
        ...(parsed.length && { tool_calls: parsed.map((c) => ({ id: c.callId, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.input) } })) }),
      };
      const stop = finish === 'length' ? 'length' : finish === 'content_filter' ? 'refusal' : parsed.length ? 'tools' : 'end';
      return { message, texts: [text], thinking: [thinking], calls: parsed, stop, context: (counted.prompt_tokens ?? 0) + (counted.completion_tokens ?? 0) };
    },

    user: (content): WireMessage => ({ role: 'user', content }),

    results: (outcomes, more): WireMessage[] => [
      ...outcomes.map((o) => ({ role: 'tool' as const, tool_call_id: o.callId, content: o.ok ? o.output : `Error: ${o.output}` })),
      ...more.map((content) => ({ role: 'user' as const, content })),
    ],

    open(messages) {
      const list = messages as WireMessage[];
      const at = list.findLastIndex((m) => m.role !== 'tool');
      const answered = new Set(list.slice(at + 1).map((m) => m.tool_call_id));
      return (list[at]?.tool_calls ?? []).map((c) => c.id).filter((id) => !answered.has(id));
    },
  };
}

/** The data lines of a server-sent event stream. */
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  const data = (line: string) => (line.startsWith('data:') ? line.slice(5).trim() : '');
  for await (const chunk of body) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
    rest = lines.pop()!;
    for (const line of lines) if (data(line)) yield data(line);
  }
  if (data(rest)) yield data(rest);
}

async function refused(res: Response, baseUrl: string): Promise<ProviderError> {
  const body = await res.text().catch(() => '');
  let message = body.slice(0, 500);
  try {
    const { error } = JSON.parse(body);
    message = String(error?.message ?? error ?? message);
  } catch {}
  if (res.status === 401 || res.status === 403) return new ProviderError(`${baseUrl} did not accept the key: ${message}`);
  return failure(message || res.statusText, res.status, Number(res.headers.get('retry-after')) || undefined);
}

function failure(message: string, status?: number, retryAfter?: number): ProviderError {
  if (/context.{0,20}(length|window|size)|too many tokens|prompt is too long/i.test(message)) return new ProviderError(`The conversation is too long for the model: ${message}`, { kind: 'full' });
  if (status === 429) {
    const brief = retryAfter !== undefined && retryAfter <= 30;
    return new ProviderError(`The model server's rate limit is reached: ${message}`, {
      kind: 'limit', retry: brief, waitMs: brief ? retryAfter * 1000 : undefined, resetsAt: retryAfter && Date.now() + retryAfter * 1000,
    });
  }
  return new ProviderError(`The model server answered with an error${status ? ` (${status})` : ''}: ${message}`, { retry: !!status && status >= 500 });
}
