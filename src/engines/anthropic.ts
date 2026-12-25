import Anthropic from '@anthropic-ai/sdk';
import type { EngineConfig, ModelCall } from '../types.ts';
import { ProviderError, type Provider, type Reply } from './native.ts';

export const DEFAULT_MODEL = 'claude-opus-5-6';

type Price = NonNullable<EngineConfig['price']>;

// shortcut: list prices of 2026-12, for models that cost the same at any length; update when they change.
const PRICES: Record<string, Price> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

export const priceOf = (model: string): Price | undefined => PRICES[Object.keys(PRICES).find((id) => model.startsWith(id)) ?? ''];

/** A ledger row with its cost estimated from a price list, or without a cost when there is none. */
export function priced(row: Pick<ModelCall, 'model' | 'input' | 'cacheRead' | 'cacheWrite' | 'output'>, price: Price | undefined, longWrites = 0): ModelCall {
  const call = { purpose: 'work', ...row };
  if (!price) return { ...call, priced: 'none' };
  const write = price.cacheWrite ?? price.input * 1.25;
  const usd =
    (row.input * price.input + row.output * price.output + row.cacheRead * (price.cacheRead ?? price.input) + (row.cacheWrite - longWrites) * write + longWrites * price.input * 2) / 1e6;
  return { ...call, usd, priced: 'estimated' };
}

type Message = Anthropic.MessageParam;

export function anthropicProvider(config: EngineConfig): Provider {
  const model = config.model ?? DEFAULT_MODEL;
  const price = config.price ?? priceOf(model);
  // Models before 4.6 know neither adaptive thinking nor (mostly) effort.
  const old = /haiku-4|sonnet-4-5|opus-4-[015]|claude-3/.test(model);
  let client: Anthropic | undefined;

  const connect = () => {
    const env = process.env;
    const apiKey = env[config.apiKeyEnv ?? 'ANTHROPIC_API_KEY'];
    const authToken = config.apiKeyEnv ? undefined : env.ANTHROPIC_AUTH_TOKEN;
    // Without a key the SDK would go and look for credential files, which Blackwall never reads.
    if (!apiKey && !authToken) throw new ProviderError(`There is no key: set ${config.apiKeyEnv ?? 'ANTHROPIC_API_KEY'} and start Blackwall again.`);
    return new Anthropic({ ...(apiKey ? { apiKey } : { authToken }), ...(config.baseUrl && { baseURL: config.baseUrl }) });
  };

  return {
    contextWindow: config.contextWindow ?? (old ? 200_000 : 1_000_000),
    priced: !!price,

    async call({ messages, tools, signal, delta, usage }): Promise<Reply> {
      client ??= connect();
      const [{ content: system }, ...rest] = messages as [{ content: string }, ...Message[]];
      const stream = client.messages.stream(
        {
          model,
          max_tokens: 64_000,
          ...(system && { system }),
          messages: rest,
          tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
          cache_control: { type: 'ephemeral' },
          ...(!old && { thinking: { type: 'adaptive' as const, display: 'summarized' as const } }),
          ...(!old && config.effort && { output_config: { effort: config.effort } }),
        },
        { signal },
      );
      stream.on('text', (text) => delta('text', text));
      stream.on('thinking', (text) => delta('thinking', text));

      let message: Anthropic.Message | undefined;
      try {
        message = await stream.finalMessage();
      } catch (e) {
        throw explain(e);
      } finally {
        // A stream that broke or was stopped is billed too, as far as it got.
        const billed = (message ?? stream.currentMessage)?.usage;
        if (billed)
          usage(
            priced({ model, input: billed.input_tokens ?? 0, cacheRead: billed.cache_read_input_tokens ?? 0, cacheWrite: billed.cache_creation_input_tokens ?? 0, output: billed.output_tokens ?? 0 }, price),
          );
      }

      const { content, stop_reason: reason, usage: u } = message;
      const reply = {
        message: { role: 'assistant', content },
        texts: content.flatMap((b) => (b.type === 'text' ? [b.text] : [])),
        thinking: content.flatMap((b) => (b.type === 'thinking' ? [b.thinking] : [])),
        calls: content.flatMap((b) => (b.type === 'tool_use' ? [{ callId: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }] : [])),
        context: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0),
      };
      switch (reason) {
        case 'end_turn':
        case 'stop_sequence':
          return { ...reply, stop: 'end' };
        case 'tool_use':
          return { ...reply, stop: 'tools' };
        case 'max_tokens':
          return { ...reply, stop: 'length' };
        case 'refusal':
          return { ...reply, stop: 'refusal' };
        case 'model_context_window_exceeded':
          throw new ProviderError("The conversation no longer fits the model's context window.", { kind: 'full' });
        case null:
          throw new ProviderError('The model stream ended early.', { retry: true });
        default:
          throw new ProviderError(`The model stopped for a reason Blackwall does not handle: ${reason}.`);
      }
    },

    user: (text): Message => ({ role: 'user', content: [{ type: 'text', text }] }),

    results: (outcomes, more): Message[] => [
      {
        role: 'user',
        content: [
          ...outcomes.map((o) => ({ type: 'tool_result' as const, tool_use_id: o.callId, content: o.output, is_error: !o.ok })),
          ...more.map((text) => ({ type: 'text' as const, text })),
        ],
      },
    ],

    open(messages) {
      const last = messages.at(-1) as Message | undefined;
      return last?.role === 'assistant' && Array.isArray(last.content) ? last.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])) : [];
    },
  };
}

function explain(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const message = (e as Error).message ?? String(e);
  if (e instanceof Anthropic.APIConnectionError) return new ProviderError(`The connection to the Anthropic API failed: ${message}`, { retry: true });
  if (e instanceof Anthropic.RateLimitError) {
    const seconds = Number(e.headers?.get('retry-after'));
    return new ProviderError(`Anthropic's rate limit is reached. ${message}`, { kind: 'limit', resetsAt: seconds > 0 ? Date.now() + seconds * 1000 : undefined });
  }
  if (e instanceof Anthropic.APIError) {
    if (e instanceof Anthropic.AuthenticationError) return new ProviderError('Anthropic did not accept the key.');
    // An error event inside a stream has no status; the SDK has not retried those.
    const passing = !(e instanceof Anthropic.APIUserAbortError) && (e.status === undefined || e.status >= 500);
    return new ProviderError(`The Anthropic API answered with an error: ${message}`, { kind: /prompt is too long|context window/i.test(message) ? 'full' : 'error', retry: passing });
  }
  return new ProviderError(`The model stream broke: ${message}`, { retry: true });
}
