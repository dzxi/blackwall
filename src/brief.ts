import { outcome } from './checks.ts';
import type { Change, Receipt, TraceEvent } from './types.ts';

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)} [cut, ${s.length - n} more characters in the log]`);
const lastLine = (s: string) => clip(s.trimEnd().split('\n').at(-1)?.trim() ?? '', 160);

/**
 * A handover brief built from the trace alone. No model writes it, so nothing in it is a guess, and exact
 * commands, answers and decisions survive. Used when the context is full, on a fork and on an engine change.
 */
export function buildBrief(events: TraceEvent[], opts: { upToStep?: number; canRecall?: boolean } = {}): string {
  const upTo = opts.upToStep ?? Infinity;
  const seen = events.filter((e) => e.step <= upTo);
  const of = (type: TraceEvent['type']) => seen.filter((e) => e.type === type);
  const out: string[] = ['You are continuing work that is already under way. This brief was made from the log, not from memory.'];
  const section = (title: string, lines: string[]) => {
    if (lines.length) out.push(`\n## ${title}\n${lines.join('\n')}`);
  };

  const asked = of('prompt').filter((e) => e.data.source === 'you' || e.data.source === 'review');
  section('What the person asked, word for word', asked.map((e) => `- ${clip(e.data.text, 6000)}`));

  const questions = new Map(of('question').map((e) => [e.data.askId, e.data]));
  section(
    'Answers the person gave',
    of('answer')
      .filter((e) => questions.get(e.data.askId)?.kind === 'question')
      .map((e) => `- ${clip(questions.get(e.data.askId).text, 400)}\n  Answer: ${clip(e.data.text, 800)}`),
  );
  section('Decisions so far', of('decision').map((e) => `- ${e.data.text}${e.data.rejected ? ` (rejected: ${e.data.rejected})` : ''}`));

  const files = new Map<string, string>();
  for (const e of of('snapshot')) for (const c of e.data.changes as Change[]) files.set(c.path, `${c.kind === 'add' ? 'added' : c.kind === 'delete' ? 'deleted' : 'changed'}, step ${e.step}`);
  section('Files changed so far', [...files].slice(-80).map(([path, how]) => `- ${path} (${how})`));

  const results = new Map(of('tool_result').map((e) => [e.data.callId, e.data]));
  const commands = of('tool').filter((e) => typeof e.data.input?.command === 'string');
  section(
    'Commands run, newest last',
    commands.slice(-40).map((e) => {
      const r = results.get(e.data.callId);
      return `- ${clip(e.data.input.command, 300)}\n  ${r ? `${r.ok ? 'worked' : 'failed'}: ${lastLine(r.output)}` : 'no result recorded'}`;
    }),
  );
  const denied = of('gate').filter((e) => e.data.verdict === 'deny');
  section('Not allowed, do not try again', [...new Set(denied.map((e) => `- ${e.data.reason}`))].slice(-15));

  const receipts = new Map<string, Receipt>(of('receipt').map((e) => [e.data.name, e.data]));
  section('Checks, last result', [...receipts.values()].map((r) => `- ${r.name} (${r.command}): ${outcome(r)}${r.ok ? '' : `\n${clip(r.tail, 1500)}`}`));

  const undone = of('undo').at(-1);
  if (undone) section('Undone by the person', [`- Files were put back to how they were after step ${undone.data.toStep}. Do not redo that work unless asked.`]);
  const said = of('text').at(-1);
  if (said) section('Where it stood', [clip(said.data.text, 3000)]);
  out.push(`\nRead the files before you change them.${opts.canRecall ? ' Use recall to search the full log for anything not listed here.' : ''}`);
  return out.join('\n');
}
