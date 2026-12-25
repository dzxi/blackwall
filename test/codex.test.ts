import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codexEngine, shellName, unwrapCommand } from '../src/engines/codex.ts';
import type { EngineContext, ToolCall } from '../src/types.ts';
import { fakeCli, fakeContext, heartbeat, tempDir } from './engine-helper.ts';

const recorded = readFileSync(new URL('./fixtures/codex-edit.jsonl', import.meta.url), 'utf8').trim().split('\n');
const line = (v: object) => JSON.stringify(v);

function setup(t: TestContext, lines: string[], o: Parameters<typeof fakeCli>[2] = {}, over: Partial<EngineContext> = {}) {
  const dir = tempDir(t);
  const f = fakeContext(dir, { gate: () => assert.fail('Codex cannot be asked first'), ...over });
  const { cli, seen } = fakeCli(dir, lines, o);
  return { ...f, dir, cli, run: () => codexEngine(cli).run(f.ctx), seen: () => JSON.parse(readFileSync(seen, 'utf8')) };
}

test('the recorded stream: commands unwrapped, tool_call ignored, usage without a price', async (t) => {
  const { run, all, order } = setup(t, recorded);
  assert.deepEqual(await run(), { status: 'end' });
  assert.deepEqual(all('tool').map((e) => [e.call.name, e.call.input.command]), [
    ['powershell', 'Get-Content add.js'],
    ['powershell', `Set-Content add.js 'export const add = (a, b) => a + b;' -Encoding ascii\nnode -e "import('./add.js').then(m=>console.log(m.add(2,3)))"`],
  ]);
  assert.deepEqual(order, ['tool', 'afterTool', 'tool_result', 'tool', 'afterTool', 'tool_result']);
  assert.deepEqual(all('tool_result').map((e) => [e.ok, e.output]), [[true, 'export const add = (a, b) => a - b;'], [true, '5']]);
  assert.equal(all('text').length, 2);
  assert.equal(all('session')[0].sessionId, '00000000-0000-4000-8000-000000000089');
  assert.deepEqual(all('usage').map((e) => e.call), [{ model: 'codex', purpose: 'work', input: 4582, cacheRead: 42987, cacheWrite: 0, output: 139, priced: 'none' }]);
  assert.equal(all('note').length, 1);
});

test('the command line of a first and of a later turn', async (t) => {
  const first = setup(t, recorded, {}, { engine: { id: 'c', kind: 'codex', label: 'C', model: 'gpt', effort: 'high' } });
  await first.run();
  assert.deepEqual(first.seen().args, ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-C', first.dir, '-c', 'approval_policy="never"', '-m', 'gpt', '-c', 'model_reasoning_effort="high"', '-']);
  assert.match(first.seen().stdin, /^House rules\.[\s\S]*Do it\.$/);
  const later = setup(t, recorded, {}, { sessionId: 'S1', run: { id: 'r', readOnly: true } as EngineContext['run'] });
  await later.run();
  assert.deepEqual(later.seen().args, ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-C', later.dir, '-c', 'approval_policy="never"', 'resume', 'S1', '-']);
  assert.equal(later.seen().stdin, 'Do it.');
  assert.equal(later.all('note').length, 0);
  // Codex numbers its items from 0 in every turn; two turns of a run must not share call ids
  assert.notEqual(first.all('tool')[0].call.callId, later.all('tool')[0].call.callId);
});

test('file changes and failed commands are followed up one at a time, also when the check is slow', async (t) => {
  let running = 0;
  const calls: ToolCall[] = [];
  const { run, all } = setup(t, [
    line({ type: 'thread.started', thread_id: 'T' }),
    line({ type: 'item.completed', item: { id: 'item_0', type: 'file_change', changes: [{ path: 'C:\\p\\a.ts', kind: 'update' }], status: 'completed' } }),
    line({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'npm test', aggregated_output: 'bad\n', exit_code: 1, status: 'failed' } }),
    line({ type: 'item.completed', item: { id: 'item_2', type: 'error', message: 'odd' } }),
    line({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
  ], {}, {
    afterTool: async (c) => {
      assert.equal(++running, 1);
      await new Promise((r) => setTimeout(r, 700)); // longer than the CLI lives
      running--;
      calls.push(c);
      return undefined;
    },
  });
  assert.equal((await run()).status, 'end');
  assert.deepEqual(calls.map((c) => [c.name, c.input]), [['file_change', { changes: [{ path: 'C:\\p\\a.ts', kind: 'update' }] }], ['shell', { command: 'npm test' }]]);
  assert.deepEqual(all('tool_result').map((e) => [e.ok, e.output]), [[true, 'update C:\\p\\a.ts'], [false, 'bad\n[exit code 1]']]);
  assert.match(all('note')[1].text, /odd/);
});

test('a check that throws fails the run instead of the process', async (t) => {
  const { run } = setup(t, recorded, {}, { afterTool: async () => { throw new Error('disk full'); } });
  await assert.rejects(run(), /disk full/);
});

test('a failed turn, a limit, a missing end and a bad exit are never a clean end', async (t) => {
  const failed = (message: string) => [recorded[0], line({ type: 'turn.failed', error: { message } })];
  assert.deepEqual(await setup(t, failed('No such model.'), { exit: 1 }).run(), { status: 'error', message: 'Codex stopped with an error: No such model.' });
  assert.equal((await setup(t, failed("You've hit your usage limit."), { exit: 1 }).run()).status, 'limit');
  assert.match((await setup(t, recorded.slice(0, 5), { stderr: 'gone' }).run()).message!, /without finishing[\s\S]*gone/);
  assert.match((await setup(t, recorded, { exit: 2, stderr: 'late' }).run()).message!, /exit code 2[\s\S]*late/);
  assert.equal((await setup(t, [line({ type: 'error', message: 'Reconnecting 1/5' }), ...recorded]).run()).status, 'end');
});

test('stopping kills the whole process tree', async (t) => {
  const s = setup(t, []);
  const beat = join(s.dir, 'beat');
  const { cli } = fakeCli(s.dir, recorded.slice(0, 2), { after: heartbeat(beat) });
  const ended = codexEngine(cli).run(s.ctx);
  const until = Date.now() + 15_000;
  while (!existsSync(beat) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  s.abort.abort();
  assert.equal((await ended).status, 'aborted');
  const size = statSync(beat).size;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(statSync(beat).size, size);
});

test('a step is named after the shell it ran in', () => {
  for (const c of ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command x', 'powershell.exe -Command x', 'pwsh -Command x']) assert.equal(shellName(c), 'powershell', c);
  for (const c of ['/bin/bash -lc "pwsh -Command x"', 'npm test', '']) assert.equal(shellName(c), 'shell', c);
});

test('unwrapping leaves alone what it does not fully understand', () => {
  assert.equal(unwrapCommand(`/bin/bash -lc 'echo '\\''hi'\\'' $X'`), "echo 'hi' $X");
  assert.equal(unwrapCommand('/bin/zsh -lc ls'), 'ls');
  assert.equal(unwrapCommand('pwsh.exe -NoProfile -Command "a \\\\ \\$b"'), 'a \\ $b');
  assert.equal(unwrapCommand(`"C:\\\\W\\\\powershell.exe" -Command "rg 'x' -g '"'!a/**'"'; npm test"`), "rg 'x' -g '!a/**'; npm test");
  for (const plain of ['npm test', `powershell.exe -Command 'a' ; rm x`, 'git commit -m "bash -c \'x\'"']) assert.equal(unwrapCommand(plain), plain);
});
