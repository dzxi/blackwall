// The agent loop for models we call ourselves.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Engine, EngineContext, EngineResult, ModelCall, ToolCall } from '../types.ts';
import { perform, READ_ONLY, TOOLS, type Seen, type ToolSpec } from './tools.ts';

/** `invalid` says why the input could not be read; the call is then answered with it and not run. */
export type ModelToolCall = ToolCall & { invalid?: string };

export interface Reply {
  /** the provider's own message, kept verbatim in the history */
  message: unknown;
  texts: string[];
  thinking: string[];
  calls: ModelToolCall[];
  stop: 'end' | 'tools' | 'length' | 'refusal';
  /** size of the conversation after this reply, in tokens */
  context: number;
}

export interface Outcome {
  callId: string;
  ok: boolean;
  output: string;
}

export interface Provider {
  contextWindow: number;
  priced: boolean;
  /** The first message is always { role: 'system', content }. `usage` is called for every request that was billed, also a broken one. */
  call(req: {
    messages: unknown[];
    tools: ToolSpec[];
    signal: AbortSignal;
    delta(kind: 'text' | 'thinking', text: string): void;
    usage(call: ModelCall): void;
  }): Promise<Reply>;
  user(text: string): unknown;
  results(outcomes: Outcome[], more: string[]): unknown[];
  /** ids of tool calls at the end of the history that have no result yet */
  open(messages: unknown[]): string[];
}

export class ProviderError extends Error {
  kind: 'error' | 'limit' | 'full';
  retry: boolean;
  waitMs?: number;
  resetsAt?: number;
  constructor(message: string, o: { kind?: 'error' | 'limit' | 'full'; retry?: boolean; waitMs?: number; resetsAt?: number } = {}) {
    super(message);
    this.kind = o.kind ?? 'error';
    this.retry = o.retry ?? false;
    this.waitMs = o.waitMs;
    this.resetsAt = o.resetsAt;
  }
}

const FULL = 0.8;
const NOT_RUN = 'Not run: the run was stopped before this call.';
const CUT_OFF = 'Not run: your message was cut off at the length limit, so this call may be incomplete. Send it again in smaller parts.';

/** About four characters a token. Only used for what the provider has not counted yet. */
export const estimate = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);

export function nativeEngine(provider: Provider, retryMs = 2000): Engine {
  return {
    async run(ctx) {
      try {
        return await loop(ctx, provider, retryMs);
      } catch (e) {
        if (ctx.signal.aborted) return { status: 'aborted', message: 'The run was stopped.' };
        const message = (e as Error).message || String(e);
        return e instanceof ProviderError && e.kind === 'limit' ? { status: 'limit', message, resetsAt: e.resetsAt } : { status: 'error', message };
      }
    },
  };
}

async function loop(ctx: EngineContext, provider: Provider, retryMs: number): Promise<EngineResult> {
  const seen: Seen = new Map();
  let messages = ctx.wire.load();
  let used = messages.length ? estimate(messages) : 0;
  const push = (...added: unknown[]) => {
    for (const m of added) {
      messages.push(m);
      ctx.wire.append(m);
      used += estimate(m);
    }
  };
  // The instructions are saved with the history, so a later turn sends exactly the same start.
  if (!messages.length) push({ role: 'system', content: ctx.system });
  // A crash or a stop can leave calls without a result, and providers refuse such a history.
  const open = provider.open(messages);
  if (open.length) push(...provider.results(open.map((callId) => ({ callId, ok: false, output: NOT_RUN })), []));
  push(provider.user(ctx.prompt));

  if (!provider.priced && ctx.remaining().usd !== undefined)
    ctx.emit({ type: 'note', level: 'warn', text: 'This engine has no price set, so the dollar limit of this run cannot stop it. Use a token limit.' });

  let answered = false; // the model has replied in this turn
  let justCompacted = false;
  let cuts = 0;
  let failing = { key: '', times: 0 };

  const compact = (reason: string) => {
    if (justCompacted) throw new ProviderError(`The context window of ${provider.contextWindow} tokens is too small for this task, even with only a short brief of it.`);
    justCompacted = true;
    ctx.wire.reset(reason);
    messages = [];
    used = 0;
    const now = answered ? 'Go on with the task from where it stands.' : ctx.prompt;
    push({ role: 'system', content: ctx.system }, provider.user(`${ctx.brief()}\n\n## Now\n${now}`));
    seen.clear(); // the file contents are no longer in view
  };

  for (;;) {
    if (ctx.signal.aborted) return { status: 'aborted', message: 'The run was stopped.' };
    const left = ctx.remaining();
    if ((left.usd ?? 1) <= 0 || (left.tokens ?? 1) <= 0) return { status: 'budget', message: 'The limit for this run is used up. Raise it to go on.' };
    if (used >= provider.contextWindow * FULL && !justCompacted) compact(`The conversation reached ${Math.round((used / provider.contextWindow) * 100)}% of the model's context window.`);

    let reply: Reply;
    try {
      reply = await callModel(ctx, provider, messages, retryMs);
    } catch (e) {
      if (!(e instanceof ProviderError) || e.kind !== 'full' || ctx.signal.aborted) throw e;
      compact("The conversation no longer fits the model's context window.");
      continue;
    }
    answered = true;
    justCompacted = false;
    for (const text of reply.thinking) if (text.trim()) ctx.emit({ type: 'thinking', text });
    for (const text of reply.texts) if (text.trim()) ctx.emit({ type: 'text', text });
    if (reply.stop === 'refusal') return { status: 'error', message: 'The model refused to go on with this task.' };

    const said = reply.texts.some((t) => t.trim());
    // Providers reject an empty assistant message in the history.
    if (said || reply.calls.length) push(reply.message);
    used = reply.context || used; // the provider's own count, where there is one

    if (reply.stop === 'length') {
      if (++cuts >= 3) return { status: 'error', message: "The model's answer was cut off at the length limit three times in a row." };
      ctx.emit({ type: 'note', level: 'warn', text: reply.calls.length ? 'The model was cut off at the length limit. Its tool calls were not run.' : 'The model was cut off at the length limit. It was asked to go on.' });
      if (reply.calls.length) push(...provider.results(reply.calls.map((c) => ({ callId: c.callId, ok: false, output: CUT_OFF })), []));
      else push(provider.user(said ? 'Your message was cut off at the length limit. Go on where it stopped.' : 'You reached the length limit before you wrote anything. Think less and answer, or make one small step.'));
      continue;
    }
    cuts = 0;

    if (reply.stop === 'end') {
      if (!said) ctx.emit({ type: 'note', level: 'warn', text: 'The model stopped without writing an answer.' });
      return { status: 'end' };
    }

    const outcomes: Outcome[] = [];
    for (let i = 0; i < reply.calls.length; ) {
      let to = i + 1;
      if (READ_ONLY.has(reply.calls[i].name)) while (to < reply.calls.length && READ_ONLY.has(reply.calls[to].name)) to++;
      const group = reply.calls.slice(i, to);
      outcomes.push(
        ...(await Promise.all(
          group.map(async ({ invalid, ...call }) => ({ callId: call.callId, ...(ctx.signal.aborted ? { ok: false, output: NOT_RUN } : await perform(ctx, seen, call, invalid)) })),
        )),
      );
      i = to;
    }
    const steer = ctx.signal.aborted ? [] : ctx.takeSteer();
    push(...provider.results(outcomes, steer.map((t) => `The person sent this while you were working:\n${t}`)));
    if (ctx.signal.aborted) return { status: 'aborted', message: 'The run was stopped.' };

    for (const [i, { name, input }] of reply.calls.entries()) {
      const key = `${name} ${JSON.stringify(input)}`;
      failing = outcomes[i].ok ? { key: '', times: 0 } : { key, times: failing.key === key ? failing.times + 1 : 1 };
      if (failing.times >= 3) return { status: 'error', message: `Stopped: the agent made the same failing call three times in a row (${name}). Last result: ${ctx.redact(outcomes[i].output).slice(0, 300)}` };
    }
  }
}

async function callModel(ctx: EngineContext, provider: Provider, messages: unknown[], retryMs: number): Promise<Reply> {
  for (let tries = 0; ; tries++) {
    try {
      return await provider.call({
        messages,
        tools: [...TOOLS, ...(ctx.tools ?? []).map(({ name, description, schema }) => ({ name, description, parameters: schema as unknown as ToolSpec['parameters'] }))],
        signal: ctx.signal,
        delta: (kind, text) => ctx.emit({ type: 'delta', kind, text }),
        usage: (call) => ctx.emit({ type: 'usage', call }),
      });
    } catch (e) {
      // Nothing of a broken reply was kept or run, so asking again is safe.
      if (ctx.signal.aborted || !(e instanceof ProviderError) || !e.retry || tries >= 2) throw e;
      ctx.emit({ type: 'note', level: 'warn', text: `${e.message.replace(/[.\s]*$/, '.')} Trying again.` });
      await sleep(e.waitMs ?? retryMs * 2 ** tries, undefined, { signal: ctx.signal });
      const left = ctx.remaining();
      if ((left.usd ?? 1) <= 0 || (left.tokens ?? 1) <= 0) throw e;
    }
  }
}
