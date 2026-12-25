import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkInput, perform, type Seen } from '../src/engines/tools.ts';
import { registerScript, getEngine, scriptedEngine } from '../src/engines/index.ts';
import { fakeContext, tempDir } from './engine-helper.ts';

const setup = (t: Parameters<typeof tempDir>[0], over = {}) => {
  const dir = tempDir(t);
  const f = fakeContext(dir, over);
  const seen: Seen = new Map();
  let n = 0;
  const call = (name: string, input: Record<string, unknown>) => perform(f.ctx, seen, { callId: `c${++n}`, name, input });
  return { ...f, dir, call, file: (name: string) => join(dir, name) };
};

test('every call is shown, judged, run and recorded, in that order; a bad one never reaches the gate', async (t) => {
  const { call, order, file } = setup(t);
  assert.equal((await call('write_file', { path: 'a/b.txt', content: 'x' })).ok, true);
  assert.equal(readFileSync(file('a/b.txt'), 'utf8'), 'x');
  assert.deepEqual(order.splice(0), ['tool', 'gate', 'afterTool', 'tool_result']);
  assert.match((await call('write_file', { path: 'c.txt' })).output, /needs "content"/);
  assert.match((await call('nope', {})).output, /no tool called/);
  assert.deepEqual(order, ['tool', 'tool_result', 'tool', 'tool_result']);
  assert.match(checkInput({ callId: '', name: 'read_file', input: { path: 3 } })!, /must be a string/);
  assert.match(checkInput({ callId: '', name: 'recall', input: {} })!, /needs a "query"/);
});

test('edit_file refuses an unread file and one that changed since', async (t) => {
  const { call, file } = setup(t);
  writeFileSync(file('a.txt'), 'one\ntwo\n');
  assert.match((await call('edit_file', { path: 'a.txt', old_text: 'one', new_text: '1' })).output, /Read this file first/);
  assert.match((await call('write_file', { path: 'a.txt', content: 'gone' })).output, /Read this file first/);
  assert.equal((await call('read_file', { path: 'a.txt' })).output, '1\tone\n2\ttwo');
  writeFileSync(file('a.txt'), 'one\ntwo, by the person\n');
  assert.match((await call('edit_file', { path: 'a.txt', old_text: 'one', new_text: '1' })).output, /changed since you read it/);
  assert.equal(readFileSync(file('a.txt'), 'utf8'), 'one\ntwo, by the person\n');
  await call('read_file', { path: 'a.txt' });
  assert.equal((await call('edit_file', { path: 'a.txt', old_text: 'one', new_text: '1' })).ok, true);
  // its own edit does not count as a change by someone else
  assert.equal((await call('edit_file', { path: 'a.txt', old_text: '1', new_text: '$& $1' })).ok, true);
  assert.equal(readFileSync(file('a.txt'), 'utf8'), '$& $1\ntwo, by the person\n');
});

test('edits keep CRLF and the byte order mark, and need a unique match', async (t) => {
  const { call, file } = setup(t);
  writeFileSync(file('w.txt'), '\uFEFFa\r\nb\r\na\r\n');
  assert.equal((await call('read_file', { path: 'w.txt' })).output, '1\ta\n2\tb\n3\ta');
  assert.match((await call('edit_file', { path: 'w.txt', old_text: 'a', new_text: 'z' })).output, /occurs 2 times/);
  assert.equal((await call('edit_file', { path: 'w.txt', old_text: 'a\nb', new_text: 'a\nnew\nb' })).ok, true);
  assert.equal(readFileSync(file('w.txt'), 'utf8'), '\uFEFFa\r\nnew\r\nb\r\na\r\n');
  assert.equal((await call('edit_file', { path: 'w.txt', old_text: 'new', new_text: 'n1\nn2' })).ok, true);
  assert.equal(readFileSync(file('w.txt'), 'utf8'), '\uFEFFa\r\nn1\r\nn2\r\nb\r\na\r\n');
  assert.equal((await call('write_file', { path: 'w.txt', content: 'p\nq\n' })).ok, true);
  assert.equal(readFileSync(file('w.txt'), 'utf8'), '\uFEFFp\r\nq\r\n');
});

test('a file with hidden values cannot be replaced whole, only edited', async (t) => {
  const { call, file } = setup(t);
  writeFileSync(file('.env'), 'KEY=hunter2\nMODE=a\n');
  assert.match((await call('read_file', { path: '.env' })).output, /KEY=\[secret\]/);
  assert.match((await call('write_file', { path: '.env', content: 'KEY=[secret]\nMODE=b\n' })).output, /hidden from you/);
  assert.equal((await call('edit_file', { path: '.env', old_text: 'MODE=a', new_text: 'MODE=b' })).ok, true);
  assert.equal(readFileSync(file('.env'), 'utf8'), 'KEY=hunter2\nMODE=b\n');
});

test('files that cannot be written back unchanged are refused', async (t) => {
  const { call, file } = setup(t);
  writeFileSync(file('latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  writeFileSync(file('bin'), Buffer.from([1, 0, 2]));
  for (const path of ['latin.txt', 'bin']) assert.match((await call('read_file', { path })).output, /not a UTF-8 text file/);
  assert.match((await call('read_file', { path: '.' })).output, /folder/);
});

test('a long file comes in pages without a hole', async (t) => {
  const { call, file } = setup(t);
  const lines = Array.from({ length: 900 }, (_, i) => `line number ${i + 1} ${'x'.repeat(20)}`);
  writeFileSync(file('long.txt'), lines.join('\n'));
  const got: string[] = [];
  for (let offset: number | undefined = 1; offset; ) {
    const { output } = await call('read_file', { path: 'long.txt', offset });
    assert.ok(output.length <= 8000, 'under the size at which the runner cuts');
    got.push(...output.split('\n').filter((l) => !l.startsWith('[')).map((l) => l.split('\t')[1]));
    offset = Number(/go on with offset (\d+)/.exec(output)?.[1]) || undefined;
  }
  assert.deepEqual(got, lines);
});

test('search finds, filters, skips dependencies and secrets, and stops a runaway pattern', async (t) => {
  const { call, dir, file } = setup(t);
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(file('src/a.ts'), 'const Needle = 1;\r\n');
  writeFileSync(file('b.md'), 'needle');
  writeFileSync(file('.env'), 'KEY=needle');
  writeFileSync(file('node_modules/c.ts'), 'needle');
  const { output } = await call('search', { pattern: 'needle', ignore_case: true });
  assert.match(output, /^b\.md:1: needle$/m);
  assert.match(output, /^src\/a\.ts:1: const Needle = 1;$/m);
  assert.match(output, /1 file that may hold secrets not searched/);
  assert.doesNotMatch(output, /KEY|node_modules/);
  assert.equal((await call('search', { glob: '*.ts' })).output, 'src/a.ts');
  assert.equal((await call('search', { glob: '**/*.ts', path: 'src' })).output, 'src/a.ts');
  assert.match((await call('search', { pattern: '(' })).output, /regular expression/i);
  writeFileSync(file('slow.txt'), 'a'.repeat(60) + '!');
  assert.match((await call('search', { pattern: '^(a+)+$', path: 'slow.txt' })).output, /takes too long/);
});

test('shell reports the exit code, respects its time limit, and output is redacted', async (t) => {
  const { call, all } = setup(t);
  const bad = await call('shell', { command: 'echo hunter2; exit 3' });
  assert.equal(bad.ok, false);
  assert.match(bad.output, /\[secret\]\s+\[exit code 3\]/);
  assert.doesNotMatch(JSON.stringify(all('tool_result')), /hunter2/);
  const began = Date.now();
  assert.match((await call('shell', { command: 'sleep 20', timeout_seconds: 1 })).output, /stopped after 1 seconds/);
  assert.ok(Date.now() - began < 10_000);
});

test('ask_user and recall pass through, and a note from afterTool reaches the model', async (t) => {
  const { call } = setup(t, { afterTool: async () => 'NOTE' });
  assert.equal((await call('ask_user', { question: 'Colour?' })).output, 'blue\n\nNOTE');
  assert.match((await call('recall', { query: 'x' })).output, /^recalled x/);
  assert.match((await call('recall', { handle: 'out-1', offset: 5 })).output, /^out-1@5/);
});

test('a script plays through the wall, and a later turn goes on behind the stop', async (t) => {
  const { ctx, all, file, order } = setup(t);
  registerScript('demo', [
    { think: 'hm' }, { write: 'a.txt', content: 'one' }, { edit: 'a.txt', old: 'one', new: 'two' }, { ask: 'Colour?' }, { decide: 'blue', rejected: 'red' },
    { usage: { output: 5, usd: 0.1 } }, { say: 'First.' }, { stop: true }, { delete: 'a.txt' }, { shell: 'echo hi' }, { wait: 1 }, { say: 'Second.' },
  ]);
  const engine = { id: 'demo', kind: 'scripted' as const, label: 'Demo' };
  assert.equal((await getEngine(engine).run(ctx)).status, 'end');
  assert.equal(readFileSync(file('a.txt'), 'utf8'), 'two');
  assert.deepEqual(all('text').map((e) => e.text), ['First.']);
  assert.equal(order.filter((o) => o === 'gate').length, 3);
  assert.equal((await getEngine(engine).run(ctx)).status, 'end');
  assert.throws(() => readFileSync(file('a.txt')));
  assert.deepEqual(all('text').map((e) => e.text), ['First.', 'Second.']);
  assert.ok(all('tool_result').every((e) => e.ok));
  assert.throws(() => getEngine({ ...engine, id: 'other' }), /No script/);
});

test('a script can be stopped while it waits', async (t) => {
  const { ctx, abort } = setup(t);
  setTimeout(() => abort.abort(), 50);
  assert.equal((await scriptedEngine([{ wait: 60_000 }]).run(ctx)).status, 'aborted');
});
