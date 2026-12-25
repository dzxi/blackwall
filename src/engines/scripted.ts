// Replays a fixed list of steps through the same wall as a real agent. For tests and the demo.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Engine, EngineContext, ModelCall } from '../types.ts';
import { markSeen, perform, type Seen } from './tools.ts';

export type ScriptStep =
  | { say: string }
  | { think: string }
  | { write: string; content: string }
  | { edit: string; old: string; new: string }
  | { delete: string }
  | { shell: string }
  | { ask: string; options?: string[] }
  | { decide: string; rejected?: string }
  | { usage: Partial<ModelCall> }
  | { tool: string; input: Record<string, unknown> } // any tool by name, also one from a plugin
  | { wait: number } // milliseconds
  /** Ends the turn. The next turn of the same run (after failed checks, or a new message) goes on behind it. */
  | { stop: true };

export function scriptedEngine(steps: ScriptStep[], delayMs = 0): Engine {
  const reached = new Map<string, number>(); // run id -> next step
  return {
    async run(ctx) {
      try {
        ctx.emit({ type: 'session', sessionId: ctx.sessionId ?? randomUUID(), model: 'script' });
        for (let i = reached.get(ctx.run.id) ?? 0; i < steps.length; i++) {
          if (delayMs) await sleep(delayMs, undefined, { signal: ctx.signal });
          ctx.signal.throwIfAborted();
          const left = ctx.remaining();
          if ((left.usd ?? 1) <= 0 || (left.tokens ?? 1) <= 0) return { status: 'budget', message: 'The limit for this run is used up. Raise it to go on.' };
          reached.set(ctx.run.id, i + 1);
          const step = steps[i];
          if ('stop' in step) break;
          await play(ctx, step);
        }
        ctx.signal.throwIfAborted();
        return { status: 'end' };
      } catch (e) {
        return ctx.signal.aborted ? { status: 'aborted', message: 'The run was stopped.' } : { status: 'error', message: (e as Error).message };
      }
    },
  };
}

async function play(ctx: EngineContext, step: Exclude<ScriptStep, { stop: true }>): Promise<void> {
  const call = async (name: string, input: Record<string, unknown>) => {
    const seen: Seen = new Map();
    if (typeof input.path === 'string') await markSeen(seen, resolve(ctx.cwd, input.path));
    await perform(ctx, seen, { callId: `script-${randomUUID()}`, name, input });
  };
  if ('say' in step) {
    ctx.emit({ type: 'delta', kind: 'text', text: step.say });
    ctx.emit({ type: 'text', text: step.say });
  } else if ('think' in step) ctx.emit({ type: 'thinking', text: step.think });
  else if ('write' in step) await call('write_file', { path: step.write, content: step.content });
  else if ('edit' in step) await call('edit_file', { path: step.edit, old_text: step.old, new_text: step.new });
  else if ('delete' in step) await call('shell', { command: `rm '${step.delete.replaceAll("'", "'\\''")}'` });
  else if ('shell' in step) await call('shell', { command: step.shell });
  else if ('tool' in step) await call(step.tool, step.input);
  else if ('ask' in step) await call('ask_user', { question: step.ask, ...(step.options && { options: step.options }) });
  else if ('decide' in step) ctx.emit({ type: 'decision', text: step.decide, rejected: step.rejected });
  else if ('usage' in step) ctx.emit({ type: 'usage', call: { model: 'script', purpose: 'work', input: 0, cacheRead: 0, cacheWrite: 0, output: 0, priced: step.usage.usd === undefined ? 'none' : 'reported', ...step.usage } });
  else await sleep(step.wait, undefined, { signal: ctx.signal });
}
