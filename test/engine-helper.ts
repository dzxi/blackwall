// A stand-in for the runner's side of EngineContext, and a fake CLI that replays a recorded stream.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { EngineContext, EngineEvent, ToolCall } from '../src/types.ts';

export type Of<T extends EngineEvent['type']> = Extract<EngineEvent, { type: T }>;

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'blackwall-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

export function fakeContext(cwd: string, over: Partial<EngineContext> = {}) {
  const events: EngineEvent[] = [];
  const order: string[] = [];
  const abort = new AbortController();
  let wire: unknown[] = [];
  const ctx: EngineContext = {
    run: { id: 'r1', readOnly: false } as EngineContext['run'],
    engine: { id: 'e', kind: 'scripted', label: 'E' },
    cwd,
    prompt: 'Do it.',
    system: 'House rules.',
    signal: abort.signal,
    emit: (e) => {
      events.push(e);
      if (e.type === 'tool' || e.type === 'tool_result') order.push(e.type);
    },
    gate: async () => (order.push('gate'), { allow: true, reason: '' }),
    afterTool: async (_: ToolCall) => void order.push('afterTool'),
    ask: async () => 'blue',
    takeSteer: () => [],
    wire: { load: () => [...wire], append: (m) => void wire.push(JSON.parse(JSON.stringify(m))), reset: () => void (wire = []) },
    recall: (q) => `recalled ${q}`,
    brief: () => 'THE BRIEF',
    remaining: () => ({}),
    cap: (text) => (text.length > 8000 ? `${text.slice(0, 8000)}[capped]` : text),
    readOutput: (handle, offset) => `${handle}@${offset}`,
    hook: { url: 'http://127.0.0.1:1/hook/r1', token: 'tok-1' },
    redact: (text) => text.replaceAll('hunter2', '[secret]'),
    ...over,
  };
  const all = <T extends EngineEvent['type']>(type: T) => events.filter((e): e is Of<T> => e.type === type);
  return { ctx, events, order, abort, all, wire: () => wire };
}

/** A node script that prints `lines`, and saves how it was called to `seen`. */
export function fakeCli(dir: string, lines: string[], o: { exit?: number; stderr?: string; before?: string; after?: string } = {}) {
  const script = join(dir, 'fake-cli.mjs');
  const seen = join(dir, 'seen.json');
  writeFileSync(join(dir, 'lines.jsonl'), lines.join('\n'));
  writeFileSync(
    script,
    `import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
let stdin = ''; for await (const c of process.stdin) stdin += c;
const at = (f) => args.includes(f) ? args[args.indexOf(f) + 1] : undefined;
const read = (f) => at(f) && existsSync(at(f)) ? readFileSync(at(f), 'utf8') : undefined;
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, stdin, settings: read('--settings'), system: read('--append-system-prompt-file'), nested: process.env.CLAUDECODE }));
${o.before ?? ''}
process.stdout.write(readFileSync(${JSON.stringify(join(dir, 'lines.jsonl'))}));
process.stderr.write(${JSON.stringify(o.stderr ?? '')});
${o.after ?? ''}
process.exitCode = ${o.exit ?? 0};
`,
  );
  return { cli: { file: process.execPath, args: [script] }, seen };
}

/** Code for a CLI that starts a grandchild, which writes to `beat` until it is killed. */
export const heartbeat = (beat: string) => `
const { spawn } = await import('node:child_process');
spawn(process.execPath, ['-e', ${JSON.stringify(`setInterval(() => require('fs').appendFileSync(${JSON.stringify(beat)}, '.'), 30)`)}], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 60000));`;
