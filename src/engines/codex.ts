// Codex as an engine. It does not ask before a call, so every finished step is checked right after it.
import { randomUUID } from 'node:crypto';
import { findCli } from '../proc.ts';
import type { Engine, ToolCall } from '../types.ts';
import { runCli, type Cli } from './claude.ts';

const LIMIT = /usage limit|rate limit|quota|too many requests|\b429\b/i;

/** The command as the agent meant it, without the shell Codex wraps around it. */
export function unwrapCommand(command: string): string {
  const inner =
    /^(?:"[^"]*[\\/](?:powershell|pwsh)(?:\.exe)?"|\S*\b(?:powershell|pwsh)(?:\.exe)?)\s+(?:-NoProfile\s+|-NonInteractive\s+|-NoLogo\s+)*-Command\s+([\s\S]+)$/i.exec(command)?.[1] ??
    /^\S*\b(?:bash|zsh|sh)\s+-l?c\s+([\s\S]+)$/.exec(command)?.[1];
  if (inner === undefined) return command;
  // One word, which may be glued together from several quoted pieces: "a"'"'"b"
  let word = '';
  let end = 0;
  for (const m of inner.matchAll(/'([^']*)'|"((?:[^"\\]|\\[^])*)"|\\([^])|([\w@%+=:,./-]+)/g)) {
    if (m.index !== end) break;
    end += m[0].length;
    word += m[1] ?? m[2]?.replace(/\\(["\\$`])/g, '$1') ?? m[3] ?? m[4];
  }
  return end === inner.length ? word : command; // quoted in a way we do not know: show it as it is
}

/** The shell Codex started, which may sit in a folder with a space in its name. */
export const shellName = (command: string): string => (/^(?:"[^"]*[\\/]|\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?["\s]/i.test(command) ? 'powershell' : 'shell');

export function codexEngine(fake?: Cli): Engine {
  return {
    async run(ctx) {
      const cli = fake ?? findCli('codex');
      if (!cli) return { status: 'error', message: 'Codex is not installed, or not on the PATH.' };
      const left = ctx.remaining();
      if ((left.usd ?? 1) <= 0 || (left.tokens ?? 1) <= 0) return { status: 'budget', message: 'The limit for this run is used up. Raise it to go on.' };

      if (!ctx.sessionId) {
        ctx.emit({ type: 'note', level: 'info', text: 'Codex does not ask before each step here. Its own sandbox is the guard, and Blackwall checks the rules after each step.' });
        if (left.usd !== undefined) ctx.emit({ type: 'note', level: 'warn', text: 'Codex reports no cost, so the dollar limit of this run cannot stop it. Use a token limit.' });
      }
      const { model, effort } = ctx.engine;
      const args = [
        'exec', '--json', '--skip-git-repo-check', '-s', ctx.run.readOnly ? 'read-only' : 'workspace-write', '-C', ctx.cwd, '-c', 'approval_policy="never"',
        ...(model ? ['-m', model] : []),
        ...(effort ? ['-c', `model_reasoning_effort="${effort === 'max' ? 'xhigh' : effort}"`] : []),
        // The key goes in the environment: a command line can be read by every program of this user. A question to the person may take hours.
        ...(ctx.mcp ? ['-c', `mcp_servers.blackwall.url="${ctx.mcp.url}"`, '-c', 'mcp_servers.blackwall.bearer_token_env_var="BLACKWALL_TOOLS"', '-c', 'mcp_servers.blackwall.tool_timeout_sec=86400', '-c', 'mcp_servers.blackwall.default_tools_approval_mode="approve"'] : []),
        ...(ctx.sessionId ? ['resume', ctx.sessionId] : []),
        '-',
      ];
      // Codex has no flag for extra instructions, so they open the session; a resumed one still has them.
      const prompt = ctx.sessionId || !ctx.system ? ctx.prompt : `${ctx.system}\n\n---\n\n${ctx.prompt}`;

      const turn = randomUUID().slice(0, 8); // item ids start at 0 again in every turn
      const shown = new Set<string>();
      let completed = false;
      let failure = '';

      const callOf = (item: any): ToolCall | undefined => {
        const callId = `${turn}-${item.id}`;
        switch (item.type) {
          case 'command_execution':
            // Named after the shell it runs in: there "..\\x" is a path, in bash it is not.
            return { callId, name: shellName(String(item.command ?? '')), input: { command: unwrapCommand(String(item.command ?? '')) } };
          case 'file_change':
            return { callId, name: 'file_change', input: { changes: item.changes ?? [] } };
          case 'mcp_tool_call':
            return { callId, name: `${item.server}.${item.tool}`, input: item.arguments && typeof item.arguments === 'object' ? item.arguments : {} };
          case 'web_search':
            return { callId, name: 'WebSearch', input: { query: String(item.query ?? '') } };
        }
        return undefined;
      };

      const onItem = async (item: any, finished: boolean) => {
        // Our own tools pass the wall on their way in and are shown from there.
        const own = item.type === 'mcp_tool_call' && item.server === 'blackwall';
        const call = own ? undefined : callOf(item);
        if (call) {
          if (!shown.has(call.callId)) ctx.emit({ type: 'tool', call });
          shown.add(call.callId);
          if (!finished) return;
          const ok = item.type === 'command_execution' ? item.exit_code === 0 : item.status !== 'failed' && !item.error;
          const output =
            item.type === 'command_execution' ? [item.aggregated_output?.trimEnd(), item.exit_code ? `[exit code ${item.exit_code}]` : item.status === 'declined' ? '[refused by the Codex sandbox]' : ''].filter(Boolean).join('\n')
            : item.type === 'file_change' ? (item.changes ?? []).map((c: any) => `${c.kind} ${c.path}`).join('\n')
            : String(item.error?.message ?? item.status ?? '');
          // What it returns cannot reach Codex; the runner sends broken rules back as a new turn.
          if (item.type !== 'web_search') await ctx.afterTool(call, output);
          ctx.emit({ type: 'tool_result', callId: call.callId, ok, output });
        } else if (item.type === 'agent_message' && finished) {
          if (item.text?.trim()) ctx.emit({ type: 'text', text: item.text });
        } else if (item.type === 'reasoning' && finished) {
          if (item.text?.trim()) ctx.emit({ type: 'thinking', text: item.text });
        } else if (item.type === 'error') {
          ctx.emit({ type: 'note', level: 'warn', text: `Codex: ${item.message ?? 'an unnamed problem'}` });
        } else ctx.emit({ type: 'alive', what: 'working' });
      };

      const end = await runCli(ctx, cli, args, prompt, async (e) => {
        switch (e.type) {
          case 'thread.started':
            return ctx.emit({ type: 'session', sessionId: e.thread_id, model });
          case 'item.started':
          case 'item.updated':
          case 'item.completed':
            return onItem(e.item ?? {}, e.type === 'item.completed');
          case 'turn.completed': {
            completed = true;
            const u = e.usage ?? {};
            const cacheRead = u.cached_input_tokens ?? 0;
            const cacheWrite = u.cache_write_input_tokens ?? 0;
            return ctx.emit({
              type: 'usage',
              call: { model: model ?? 'codex', purpose: 'work', input: Math.max(0, (u.input_tokens ?? 0) - cacheRead - cacheWrite), cacheRead, cacheWrite, output: u.output_tokens ?? 0, priced: 'none' },
            });
          }
          case 'turn.failed':
            completed = false;
            failure = e.error?.message ?? 'The turn failed.';
            return;
          case 'error': // also sent for a lost connection that Codex then repairs, so it does not end the run by itself
            failure = String(e.message ?? '');
            return ctx.emit({ type: 'alive', what: 'waiting for Codex' });
          default:
            return ctx.emit({ type: 'alive', what: 'waiting for the model' });
        }
      }, ctx.mcp && { BLACKWALL_TOOLS: ctx.mcp.token });

      if (ctx.signal.aborted) return { status: 'aborted', message: 'The run was stopped.' };
      if (completed && end.code === 0) return { status: 'end' };
      if (LIMIT.test(failure || end.tail)) return { status: 'limit', message: failure || end.tail };
      const why = failure ? `Codex stopped with an error: ${failure}` : completed ? `Codex ended with exit code ${end.code}.` : `Codex ended without finishing its turn (exit code ${end.code ?? 'unknown'}).`;
      return { status: 'error', message: end.tail && !failure ? `${why}\n${end.tail}` : why };
    },
  };
}
