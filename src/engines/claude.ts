// Claude Code as an engine. Its HTTP hooks bring every tool call to the wall; this file only reads the stream.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findCli, killTree, start } from '../proc.ts';
import type { Engine, EngineContext, EngineResult } from '../types.ts';
import { priced, priceOf } from './anthropic.ts';

export interface Cli {
  file: string;
  args: string[];
}

export interface CliEnd {
  code: number | null;
  /** last lines of stderr and of anything on stdout that was not JSON */
  tail: string;
}

/** Runs a CLI that prints one JSON object per line. Lines are handled one after the other, also when the handler is slow. */
export function runCli(ctx: EngineContext, cli: Cli, args: string[], stdin: string, onEvent: (event: any) => void | Promise<void>, more: Record<string, string> = {}): Promise<CliEnd> {
  return new Promise((done, fail) => {
    // Set when Blackwall itself was started from inside Claude Code; the child would take itself for a nested session.
    const { CLAUDECODE: _, CLAUDE_CODE_ENTRYPOINT: __, ...env } = process.env;
    const child = start(cli.file, [...cli.args, ...args], { cwd: ctx.cwd, env: { ...env, ...ctx.env, ...more }, stdio: ['pipe', 'pipe', 'pipe'] });
    let tail = '';
    let rest = '';
    let queue = Promise.resolve();
    let broken: unknown;
    const keep = (text: string) => void (tail = (tail + text).slice(-4000));
    const take = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return keep(`${line}\n`);
      }
      queue = queue
        .then(() => (broken ? undefined : onEvent(event)))
        .catch((e) => {
          broken = e;
          killTree(child);
        });
    };
    const stop = () => killTree(child);
    let ended = false;
    const finish = (code: number | null) => {
      if (ended) return;
      ended = true;
      ctx.signal.removeEventListener('abort', stop);
      take(rest);
      void queue.then(() => (broken ? fail(broken) : done({ code, tail: tail.trim().split(/\r?\n/).slice(-8).join('\n') })));
    };
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      lines.forEach(take);
    });
    child.stderr!.setEncoding('utf8').on('data', keep);
    child.on('error', (e) => {
      keep(e.message);
      finish(null);
    });
    child.on('close', finish);
    // A process the agent left running can keep the pipes open after the CLI itself ended.
    child.on('exit', (code) => setTimeout(() => finish(code), 1000));
    child.stdin!.on('error', () => {}); // it ended before it read the prompt; its exit code tells the story
    child.stdin!.end(stdin);
    if (ctx.signal.aborted) stop();
    else ctx.signal.addEventListener('abort', stop, { once: true });
  });
}

const ABORTED: EngineResult = { status: 'aborted', message: 'The run was stopped.' };
const LIMIT = /(usage|session|weekly|rate|5-hour|hit your|reached your|\d+-hour).{0,20}limit|limit reached/i;

export function claudeEngine(fake?: Cli): Engine {
  return {
    async run(ctx) {
      const cli = fake ?? findCli('claude');
      if (!cli) return { status: 'error', message: 'Claude Code is not installed, or not on the PATH.' };
      const left = ctx.remaining();
      if ((left.usd ?? 1) <= 0 || (left.tokens ?? 1) <= 0) return { status: 'budget', message: 'The limit for this run is used up. Raise it to go on.' };

      // mkdtemp makes the folder for this user only. On Windows it takes the rights of the user's own Temp folder.
      const dir = mkdtempSync(join(tmpdir(), 'blackwall-claude-'));
      try {
        const settings = join(dir, 'settings.json');
        const system = join(dir, 'system.md');
        const hook = [{ hooks: [{ type: 'http', url: ctx.hook.url, headers: { 'x-blackwall': ctx.hook.token }, timeout: 86_400, onFailure: 'block' }] }];
        // Said out loud, because a settings file in the project may say the opposite, and these win over it.
        writeFileSync(settings, JSON.stringify({ disableAllHooks: false, hooks: { PreToolUse: hook, PostToolUse: hook } }), { mode: 0o600 });
        writeFileSync(system, ctx.system, { mode: 0o600 });
        const servers = join(dir, 'mcp.json');
        if (ctx.mcp) writeFileSync(servers, JSON.stringify({ mcpServers: { blackwall: { type: 'http', url: ctx.mcp.url, headers: { authorization: `Bearer ${ctx.mcp.token}` } } } }), { mode: 0o600 });
        const { model, effort } = ctx.engine;
        const args = [
          '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          '--settings', settings, '--setting-sources', 'project', '--strict-mcp-config',
          '--tools', 'Bash,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch', '--permission-prompts', 'none',
          ...(ctx.mcp ? ['--mcp-config', servers] : []),
          ...(model ? ['--model', model] : []),
          ...(effort ? ['--effort', effort] : []),
          ...(left.usd !== undefined ? ['--max-budget-usd', String(left.usd)] : []),
          ...(ctx.sessionId ? ['--resume', ctx.sessionId] : []),
          ...(ctx.system ? ['--append-system-prompt-file', system] : []),
        ];
        const reader = readClaude(ctx);
        const end = await runCli(ctx, cli, args, ctx.prompt, reader.event);
        reader.flush();
        return ctx.signal.aborted ? ABORTED : reader.result(end);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
  };
}

type Tokens = Record<string, any>;

function readClaude(ctx: EngineContext) {
  let model = ctx.engine.model ?? 'claude';
  let session = ctx.sessionId;
  let result: any;
  let rejected: { resetsAt?: number } | undefined;
  let estimated = 0;
  const shown = new Set<string>(); // blocks already passed on; the same message id comes back in several lines
  const open = new Map<string, { model: string; usage: Tokens }>(); // messages that are still being written
  const counted = new Set<string>();

  const count = (id: string) => {
    const m = open.get(id);
    open.delete(id);
    if (!m || counted.has(id)) return;
    counted.add(id);
    const u = m.usage;
    const call = priced(
      { model: m.model, input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 },
      ctx.engine.price ?? priceOf(m.model),
      u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    );
    estimated += call.usd ?? 0;
    ctx.emit({ type: 'usage', call });
  };

  const once = (key: string) => !shown.has(key) && !!shown.add(key);

  const stream = (line: any) => {
    const e = line.event ?? {};
    const id: string = line.api_message_id ?? e.message?.id ?? [...open.keys()].at(-1) ?? '';
    const own = !line.parent_tool_use_id; // a helper agent's words are not the answer
    if (e.type === 'message_start') open.set(id, { model: e.message.model ?? model, usage: { ...e.message.usage } });
    else if (e.type === 'message_delta') {
      const m = open.get(id);
      if (m) for (const [k, v] of Object.entries(e.usage ?? {})) if (v !== null) m.usage[k] = v;
    } else if (e.type === 'message_stop') count(id);
    else if (e.type === 'content_block_delta' && own) {
      if (e.delta?.type === 'text_delta') ctx.emit({ type: 'delta', kind: 'text', text: e.delta.text });
      else if (e.delta?.type === 'thinking_delta' && e.delta.thinking) ctx.emit({ type: 'delta', kind: 'thinking', text: e.delta.thinking });
      else ctx.emit({ type: 'alive', what: 'preparing the next step' });
    }
  };

  const event = (line: any) => {
    switch (line.type) {
      case 'system':
        if (line.subtype === 'init') {
          model = line.model ?? model;
          session = line.session_id;
          ctx.emit({ type: 'session', sessionId: line.session_id, model });
        } else ctx.emit({ type: 'alive', what: line.subtype === 'status' ? 'waiting for the model' : String(line.subtype ?? 'working').replaceAll('_', ' ') });
        break;
      case 'stream_event':
        stream(line);
        break;
      case 'assistant':
        for (const b of line.message?.content ?? []) {
          if (b.type === 'tool_use' && once(b.id)) ctx.emit({ type: 'tool', call: { callId: b.id, name: b.name, input: b.input ?? {} } });
          const text = b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : '';
          if (text?.trim() && !line.parent_tool_use_id && once(`${line.message.id} ${b.type} ${text}`)) ctx.emit({ type: b.type, text });
        }
        break;
      case 'user':
        if (!Array.isArray(line.message?.content)) break;
        for (const b of line.message.content)
          if (b.type === 'tool_result' && once(`result ${b.tool_use_id}`)) ctx.emit({ type: 'tool_result', callId: b.tool_use_id, ok: b.is_error !== true, output: plainText(b.content) });
        break;
      case 'rate_limit_event': {
        const info = line.rate_limit_info ?? {};
        const window = info.rateLimitType ?? 'usage';
        const resetsAt = info.resetsAt ? info.resetsAt * 1000 : undefined;
        const used = info.utilization ?? info.unifiedWindows?.[window]?.utilization ?? (info.status === 'rejected' ? 1 : undefined);
        if (used !== undefined) ctx.emit({ type: 'quota', window, used, resetsAt });
        rejected = info.status === 'rejected' && !info.isUsingOverage ? { resetsAt } : undefined;
        break;
      }
      case 'result':
        result = line;
        break;
      default:
        ctx.emit({ type: 'alive', what: 'working' });
    }
  };

  /** Message rows are estimates; one more row brings their sum to what Claude Code reports. */
  const settle = () => {
    // The total goes on counting when a session is resumed, so the last one is kept with the run.
    const last = (ctx.wire.load() as { claudeSession?: string; totalUsd?: number }[]).findLast((m) => m?.claudeSession === session)?.totalUsd ?? 0;
    const total: unknown = result?.total_cost_usd;
    if (typeof total !== 'number') {
      // Stopped before the result: remember the estimate, so the next turn does not count it again.
      if (estimated) ctx.wire.append({ claudeSession: session, totalUsd: last + estimated });
      return;
    }
    const spent = total >= last ? total - last : total;
    ctx.wire.append({ claudeSession: session, totalUsd: total });
    ctx.emit({ type: 'usage', call: { model, purpose: 'correction to the reported cost', input: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: spent - estimated, priced: 'reported' } });
  };

  return {
    event,
    flush() {
      for (const id of [...open.keys()]) count(id);
      settle();
    },
    result({ code, tail }: CliEnd): EngineResult {
      const said = [typeof result?.result === 'string' ? result.result : '', ...(result?.errors ?? []).map(String)].filter(Boolean).join('\n');
      if (result?.subtype === 'error_max_budget_usd') return { status: 'budget', message: 'The limit for this run is used up. Raise it to go on.' };
      const failed = !result || result.is_error || result.subtype !== 'success' || code !== 0;
      if ((rejected && (failed || LIMIT.test(said))) || (failed && (result?.api_error_status === 429 || LIMIT.test(said || tail))))
        return { status: 'limit', message: said || "Claude Code's usage limit is reached.", resetsAt: rejected?.resetsAt };
      if (!failed) return { status: 'end' };
      if (result && (result.is_error || result.subtype !== 'success')) return { status: 'error', message: `Claude Code stopped with an error: ${said || String(result.subtype).replaceAll('_', ' ')}` };
      const why = result ? `Claude Code ended with exit code ${code}.` : `Claude Code ended without a result (exit code ${code ?? 'unknown'}).`;
      return { status: 'error', message: tail ? `${why}\n${tail}` : why };
    },
  };
}

function plainText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b?.type === 'text' ? b.text : `[${b?.type ?? 'item'}]`)).join('\n');
}
