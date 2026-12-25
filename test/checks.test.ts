import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { biteTest, detectChecks, runCheck, tamperScan, verdictOf } from '../src/checks.ts';
import type { Change, Receipt, Snapshots } from '../src/types.ts';

let base = '';
before(() => void (base = mkdtempSync(join(tmpdir(), 'bw-checks-'))));
after(() => rmSync(base, { recursive: true, force: true }));

type Files = Record<string, string>;
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const write = (dir: string, files: Files) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
};
const folder = (files: Files = {}) => write(mkdtempSync(join(base, 'p-')), files);
const filesOf = (dir: string): Files => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name).slice(dir.length + 1).replaceAll('\\', '/'), readFileSync(join(e.parentPath, e.name), 'utf8')]));

/** Just enough of a snapshot store. */
function fake() {
  const blobs = new Map<string, string>();
  const trees = new Map<string, Files>();
  const save = (files: Files) => {
    const id = sha(JSON.stringify(Object.entries(files).sort()));
    trees.set(id, files);
    for (const text of Object.values(files)) blobs.set(sha(text), text);
    return id;
  };
  const snap = {
    take: async (root: string) => ({ id: save(filesOf(root)), manifest: { files: {}, uncovered: [] } }),
    read: (hash: string) => Buffer.from(blobs.get(hash)!),
    materialize: async (id: string, dest: string) => void write(dest, trees.get(id)!),
    discard: async (dest: string) => rmSync(dest, { recursive: true, force: true, maxRetries: 5 }),
  } as unknown as Snapshots;
  const diff = (a: Files, b: Files): Change[] => {
    save(a);
    save(b);
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((p) => a[p] !== b[p]).map((path) => ({ path, kind: a[path] === undefined ? 'add' : b[path] === undefined ? 'delete' : 'modify', ...(a[path] !== undefined && { before: sha(a[path]) }), ...(b[path] !== undefined && { after: sha(b[path]) }) }));
  };
  return { snap, save, diff };
}

test('finds the checks a project has', () => {
  const pkg = (scripts: object, more: Files = {}) => detectChecks(folder({ 'package.json': JSON.stringify({ scripts }), ...more })).map((c) => c.command);
  assert.deepEqual(pkg({ test: 'node --test', lint: 'eslint .', 'type-check': 'tsc' }), ['npm test', 'npm run type-check', 'npm run lint']);
  assert.deepEqual(pkg({ test: 'vitest run' }, { 'pnpm-lock.yaml': '' }), ['pnpm run test']);
  assert.deepEqual(pkg({ test: 'echo "Error: no test specified" && exit 1', lint: 'eslint --fix .' }), []);
  assert.deepEqual(pkg({ test: 'jest --watch' }), []);
  assert.deepEqual(pkg({ test: 'x' }, { 'blackwall.json': '{"checks":[{"name":"own","command":"make check"}]}' }), ['make check']);
  assert.deepEqual(detectChecks(folder({ 'tests/test_a.py': '' })), [{ name: 'test', command: 'python -m pytest -q' }]);
  assert.deepEqual(detectChecks(folder({ 'Cargo.toml': '', 'go.mod': '' })).map((c) => c.name), ['test', 'go test']);
  assert.deepEqual(detectChecks(folder({ 'package.json': '{ broken' })), []);
  assert.deepEqual(detectChecks(folder()), []);
});

test('runs a check for real', async () => {
  const { snap } = fake();
  const cwd = folder({ 'ok.cjs': 'console.log("\\x1b[31mred\\x1b[0m", process.env.SLOT)', 'bad.cjs': 'for (let i = 0; i < 100; i++) console.log(i); process.exitCode = 3', 'slow.cjs': 'setTimeout(() => {}, 60000)', 'edit.cjs': 'require("fs").writeFileSync("new.txt", "x")' });
  let kept = '';
  const run = (command: string, timeoutSec?: number) => runCheck({ name: 't', command, ...(timeoutSec && { timeoutSec }) }, { cwd, snap, env: { SLOT: 's1' }, putText: (t) => ((kept = t), 'out-1') });
  const ok = await run('node ok.cjs');
  assert.ok(ok.ok && ok.exitCode === 0 && ok.tree === ok.treeAfter && ok.handle === 'out-1');
  assert.equal(ok.tail, 'red s1');
  const bad = await run('node bad.cjs');
  assert.ok(!bad.ok && bad.exitCode === 3);
  assert.equal(bad.tail.split('\n').length, 40);
  assert.ok(kept.startsWith('0\n1\n'));
  const slow = await run('node slow.cjs', 1);
  assert.ok(!slow.ok && slow.exitCode === null && slow.notRun === 'timed out');
  assert.match(slow.tail, /Stopped after 1 seconds/);
  assert.equal((await run('no-such-program-xyz')).ok, false);
  const edit = await run('node edit.cjs');
  assert.ok(edit.ok && edit.tree !== edit.treeAfter);
});

test('only receipts for these very files prove anything', () => {
  const checks = [{ name: 'a', command: 'a' }, { name: 'b', command: 'b' }];
  const r = (name: string, ok: boolean, tree: string, at = 1, more: Partial<Receipt> = {}): Receipt => ({ name, command: name, exitCode: ok ? 0 : 1, ok, durationMs: 1, tree, treeAfter: tree, handle: '', tail: '', at, ...more });
  const v = (receipts: Receipt[], tree = 't2', list = checks) => verdictOf({ receipts, tree, baseline: 't1', checks: list });
  assert.equal(v([r('a', true, 't2'), r('b', true, 't2')]), 'proven');
  assert.equal(v([], 't1'), 'unchanged');
  assert.equal(v([], 't2', []), 'no-checks');
  assert.equal(v([]), 'unproven');
  assert.equal(v([r('a', true, 't2')]), 'unproven');
  assert.equal(v([r('a', false, 't2')]), 'failing');
  assert.equal(v([r('a', true, 't2'), r('b', true, 't0')]), 'stale');
  assert.equal(v([r('a', false, 't0'), r('b', true, 't2')]), 'stale');
  assert.equal(v([r('a', false, 't2', 1), r('a', true, 't2', 2), r('b', true, 't2')]), 'proven');
  assert.equal(v([r('a', true, 't2', 1), r('a', false, 't2', 2), r('b', true, 't2')]), 'failing');
  assert.equal(v([r('a', true, 't0', 1, { treeAfter: 't2' }), r('b', true, 't2')]), 'stale', 'the check itself changed the files');
  assert.equal(v([r('a', true, 't2', 1, { command: 'true' }), r('b', true, 't2')]), 'unproven', 'the command was swapped');
});

test('sees tests being bent', () => {
  const kinds = (a: Files, b: Files) => {
    const { snap, diff } = fake();
    return tamperScan(diff(a, b), (h) => snap.read(h)).map((t) => `${t.kind}${t.line ? `:${t.line}` : ''}`);
  };
  const t = 'test/a.test.ts';
  const body = "test('x', () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n";
  assert.deepEqual(kinds({ [t]: body }, {}), ['test-deleted']);
  assert.deepEqual(kinds({ [t]: body }, { 'test/b.test.ts': body }), [], 'renamed');
  assert.deepEqual(kinds({ [t]: body }, { 'test/b.test.ts': `// moved\n${body}` }), [], 'moved');
  assert.deepEqual(kinds({ [t]: body }, { [t]: body.replace('  expect(b).toBe(2);\n', '') }), ['assertion-removed:3']);
  assert.deepEqual(kinds({ [t]: body }, { [t]: body.replace('  expect(b)', '  // expect(b)') }), ['assertion-removed:3']);
  assert.deepEqual(kinds({ [t]: body }, { [t]: body.replace('expect(b).toBe(2)', 'expect(true).toBe(true)') }), ['assertion-removed:3']);
  assert.deepEqual(kinds({ [t]: body }, { [t]: body.replace('toBe(2)', 'toBeDefined()') }), ['assertion-removed:3']);
  assert.deepEqual(kinds({ [t]: body }, { [t]: body.replace('test(', 'test.skip(') }), ['skip-added:1']);
  assert.deepEqual(kinds({ [t]: body }, { [t]: body.replace('expect(b)', '    expect(b)') }), [], 'only indented');
  assert.deepEqual(kinds({ [t]: body }, { [t]: `${body}test('y', () => { expect(c).toBe(3); });\n` }), [], 'a new test');
  assert.deepEqual(kinds({ 'tests/test_a.py': 'def test_a():\n    assert f() == 1\n' }, { 'tests/test_a.py': '@pytest.mark.skip\ndef test_a():\n    assert f() == 1\n' }), ['skip-added:1']);
  assert.deepEqual(kinds({ 'src/a.ts': 'a\n' }, { 'src/a.ts': 'a\n// @ts-ignore\nb\n' }), ['check-changed:2']);
  assert.deepEqual(kinds({ 'package.json': '{"scripts":{"test":"jest","start":"x"}}' }, { 'package.json': '{"scripts":{"test":"true","start":"y"}}' }), ['check-changed']);
  assert.deepEqual(kinds({ 'package.json': '{"version":"1"}' }, { 'package.json': '{"version":"2"}' }), []);
  assert.deepEqual(kinds({ 'jest.config.js': 'x = {\n  branches: 80,\n}\n' }, { 'jest.config.js': 'x = {\n  branches: 40,\n}\n' }), ['threshold-changed:2']);
  assert.deepEqual(kinds({ 'tsconfig.json': '{"strict":true}' }, { 'tsconfig.json': '{"strict":false}' }), ['check-changed:1']);
  assert.deepEqual(kinds({ [t]: 'const timeout = 100;\n' }, { [t]: 'const timeout = 9000;\n' }), ['threshold-changed:1']);
  assert.deepEqual(kinds({ 'src/a.ts': 'assert(x)\n' }, { 'src/a.ts': '\n' }), [], 'not a test');
});

test('do the new tests bite', async () => {
  const unit = (want: number) => `const f = require('../src/f.cjs');\nif (f() !== ${want}) process.exit(1);\n`;
  const old = { 'src/f.cjs': 'module.exports = () => 1;\n', 'test/f.test.cjs': unit(1), 'run.cjs': "for (const f of require('fs').readdirSync('test')) require('./test/' + f);\n" };
  const fixed = { ...old, 'src/f.cjs': 'module.exports = () => 2;\n', 'test/f.test.cjs': unit(2) };
  const checks = [{ name: 'test', command: 'node run.cjs' }, { name: 'lint', command: 'node missing.cjs' }];
  const home = join(base, 'home');
  const bite = async (a: Files, b: Files, list = checks) => {
    const { snap, save, diff } = fake();
    const project = folder(b);
    const result = await biteTest({ snap, changes: diff(a, b), baseline: save(a), checks: list, linkFrom: project, home });
    assert.deepEqual(filesOf(project), b, 'the project is as it was');
    if (existsSync(home)) assert.deepEqual(readdirSync(home), [], 'nothing is left behind');
    return result.bites;
  };
  assert.equal(await bite(old, fixed), true);
  assert.equal(await bite(old, { ...fixed, 'test/f.test.cjs': '// looks busy\n' }), false);
  assert.equal(await bite({ ...old, 'src/f.cjs': 'broken(' }, fixed), undefined, 'the old code failed anyway');
  assert.equal(await bite(old, { ...old, 'src/f.cjs': fixed['src/f.cjs'] }), undefined, 'no new tests');
  assert.equal(await bite(old, { ...old, 'test/g.test.cjs': '' }), undefined, 'only tests');
  assert.equal(await bite(old, fixed, [checks[1]]), undefined, 'no check runs tests');
});
