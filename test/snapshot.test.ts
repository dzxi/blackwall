import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runShell } from '../src/proc.ts';
import { openSnapshots } from '../src/snapshot.ts';
import type { Snapshots } from '../src/types.ts';

let dir: string;
let root: string;
let snap: Snapshots;
const put = (path: string, data: string | Buffer, base = root) => {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), data);
};
const text = (path: string, base = root) => readFileSync(join(base, path), 'utf8');
const id = async (base = root) => (await snap.take(base)).id;
const planned = async (from: string, to: string) => snap.planRestore(root, snap.diff(from, to));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bw-snap-'));
  root = join(dir, 'project');
  mkdirSync(root);
  snap = openSnapshots(join(dir, 'snaps'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('undo of shell-made edits, deletes, moves and new folders, byte for byte', async () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  put('crlf.txt', 'a\r\nb\nc\r\n');
  put('pic.bin', bytes);
  put('sub/deep/gone.txt', 'gone\r\n');
  put('empty', '');
  put('.env', 'KEY=1\r\n');
  put('.gitignore', '.env\n');
  const before = await id();
  const r = await runShell('echo x >> crlf.txt; echo y > pic.bin; rm -rf sub empty; echo KEY=2 > .env; mkdir -p made/by; echo z > made/by/shell.txt', { cwd: root });
  assert.equal(r.exitCode, 0, r.output);
  const after = await id();
  assert.deepEqual(snap.diff(before, after).map((c) => `${c.kind} ${c.path}`), [
    'modify .env', 'modify crlf.txt', 'delete empty', 'add made/by/shell.txt', 'modify pic.bin', 'delete sub/deep/gone.txt',
  ]);
  const plan = await planned(before, after);
  assert.ok(plan.every((p) => !p.conflict));
  const { restored, skipped } = await snap.restore(root, plan);
  assert.deepEqual([restored.length, skipped], [6, []]);
  assert.equal(text('crlf.txt'), 'a\r\nb\nc\r\n');
  assert.deepEqual(readFileSync(join(root, 'pic.bin')), bytes);
  assert.equal(text('.env'), 'KEY=1\r\n');
  assert.ok(!existsSync(join(root, 'made')));
  assert.equal(await id(), before);
  assert.deepEqual(await planned(before, after), []); // nothing left to do
});

test("the person's later edit is a conflict and stays unless forced", async () => {
  for (const f of ['a', 'b', 'c']) put(f, 'old');
  const before = await id();
  put('a', 'agent');
  put('b', 'agent');
  rmSync(join(root, 'c'));
  put('new', 'agent');
  const after = await id();
  for (const f of ['a', 'c', 'new']) put(f, 'mine');
  const plan = await planned(before, after);
  assert.deepEqual(plan.map((p) => `${p.path} ${p.conflict}`), ['a true', 'b false', 'c true', 'new true']);
  const first = await snap.restore(root, plan);
  assert.deepEqual([first.restored, first.skipped.map((s) => s.path)], [['b'], ['new', 'a', 'c']]);
  assert.equal(text('a') + text('b') + text('c') + text('new'), 'mineoldminemine');
  await snap.restore(root, plan, ['a', 'new']);
  assert.equal(text('a') + text('c'), 'oldmine');
  assert.ok(!existsSync(join(root, 'new')));
});

test('an edit between the preview and the undo is left alone', async () => {
  put('a', 'old');
  const before = await id();
  put('a', 'agent');
  put('n', 'agent');
  const plan = await planned(before, await id());
  put('a', 'late!');
  put('n', 'late!');
  assert.deepEqual((await snap.restore(root, JSON.parse(JSON.stringify(plan)))).restored, []);
  assert.equal(text('a') + text('n'), 'late!late!');
});

test('a same-size edit is noticed, at once and with its old time put back', async () => {
  put('a', 'one');
  const first = await id();
  const time = statSync(join(root, 'a')).mtime;
  put('a', 'two');
  utimesSync(join(root, 'a'), time, time);
  const second = await id();
  assert.notEqual(second, first);
  await sleep(2300);
  await id(); // now the hash is cached
  put('a', 'six');
  utimesSync(join(root, 'a'), time, time);
  assert.deepEqual(snap.diff(second, await id()).map((c) => c.path), ['a']);
});

test('equal trees have equal ids, whatever the root, order or time', async () => {
  const other = join(dir, 'other');
  put('b/x', '1');
  put('a', '2');
  put('a', '2', other);
  put('b/x', '1', other);
  utimesSync(join(other, 'a'), 1, 1);
  const one = await id();
  assert.equal(await id(other), one);
  assert.equal(await openSnapshots(join(dir, 'snaps2')).take(root).then((t) => t.id), one);
  renameSync(join(other, 'a'), join(other, 'c'));
  assert.notEqual(await id(other), one);
});

test('skipped folders, large files, links and odd names', async () => {
  for (const d of ['node_modules', '.git', 'x/dist', 'x/__pycache__']) put(`${d}/f`, '1');
  put('build', 'a file may have such a name');
  put('__proto__', 'p');
  put('sp ace/\u00e9\u{1f600}.txt', 'u');
  put('big', Buffer.alloc(5 * 1024 * 1024 + 1));
  put('fits', Buffer.alloc(5 * 1024 * 1024));
  const outside = join(dir, 'outside');
  put('keep', 'k', outside);
  symlinkSync(outside, join(root, 'link'), 'junction');
  const { id: tree, manifest } = await snap.take(root);
  assert.deepEqual(Object.keys(manifest.files), ['__proto__', 'build', 'fits', 'sp ace/\u00e9\u{1f600}.txt']);
  assert.deepEqual(manifest.uncovered.map((u) => u.path), ['big', 'link']);
  assert.match(manifest.uncovered[0].reason, /5 MB/);
  assert.deepEqual(snap.load(tree), manifest);
});

test('Library and Temp are skipped only where Unity makes them', async () => {
  for (const f of ['Library/a', 'game/Library/b', 'game/Temp/c', 'game/ProjectSettings/d']) put(f, '1');
  assert.deepEqual(Object.keys((await snap.take(root)).manifest.files), ['Library/a', 'game/ProjectSettings/d']);
});

test('a small file that grew past the limit is not undone without a word', async () => {
  put('a', 'old');
  const before = await id();
  put('a', Buffer.alloc(5 * 1024 * 1024 + 1));
  const [item] = await planned(before, await id());
  assert.equal(item.conflict, true);
  await snap.restore(root, [item], ['a']);
  assert.equal(text('a'), 'old');
});

test('paths that leave the root are refused before anything is touched', async () => {
  put('ok', 'x');
  put('victim', 'v', dir);
  const bad = ['../victim', 'a/../../victim', '', '.', 'a//b', '/victim', '.. /victim', join(dir, 'victim')];
  if (process.platform === 'win32') bad.push('..\\victim', 'C:victim', 'ok:stream', '\\\\host\\share\\x');
  for (const path of bad) {
    const items = [{ path: 'ok', action: 'delete' as const, conflict: false }, { path, action: 'delete' as const, conflict: false }];
    await assert.rejects(snap.restore(root, items, [path]), /Refused/, path);
    await assert.rejects(snap.planRestore(root, [{ path, kind: 'add', after: 'x' }]), /Refused/, path);
  }
  assert.equal(text('ok') + text('victim', dir), 'xv');
});

test('undo does not write or delete through a folder that became a link', async () => {
  put('d/f', 'old');
  const before = await id();
  put('d/f', 'new');
  put('d/n', 'new');
  const after = await id();
  const outside = join(dir, 'outside');
  renameSync(join(root, 'd'), outside);
  symlinkSync(outside, join(root, 'd'), 'junction');
  const plan = await planned(before, after);
  assert.ok(plan.every((p) => p.conflict));
  const { restored, skipped } = await snap.restore(root, plan, ['d/f', 'd/n']);
  assert.deepEqual([restored.length, skipped.length], [0, 2]);
  assert.equal(text('f', outside) + text('n', outside), 'newnew');
});

test('a file that became a folder, and a folder that became a file, come back', async () => {
  put('a', 'file');
  put('b/c', 'inner');
  const before = await id();
  rmSync(join(root, 'a'));
  put('a/x', '1');
  rmSync(join(root, 'b'), { recursive: true });
  put('b', '2');
  const { skipped } = await snap.restore(root, await planned(before, await id()));
  assert.deepEqual(skipped, []);
  assert.equal(await id(), before);
});

test('a rename that only changes case is undone without losing the file', async () => {
  put('Foo.ts', 'x');
  const before = await id();
  renameSync(join(root, 'Foo.ts'), join(root, 'foo.ts'));
  const { skipped } = await snap.restore(root, await planned(before, await id()));
  assert.deepEqual([skipped, readdirSync(root), text('Foo.ts')], [[], ['Foo.ts'], 'x']);
});

test('a restore writes a temp file and renames it over, read-only files included', async () => {
  put('a', 'old');
  const before = await id();
  put('a', 'new');
  const after = await id();
  chmodSync(join(root, 'a'), 0o444);
  const names = new Set<string>();
  const watcher = watch(root, (_, name) => name && names.add(name));
  await sleep(100);
  const { skipped } = await snap.restore(root, await planned(before, after));
  await sleep(200);
  watcher.close();
  assert.deepEqual([skipped, text('a'), readdirSync(root)], [[], 'old', ['a']]);
  assert.equal(statSync(join(root, 'a')).mode & 0o200, 0); // still read-only
  assert.ok([...names].some((n) => /^\.blackwall-.*\.tmp$/.test(n)), [...names].join());
});

test('a damaged saved copy leaves the file as it is, and the next snapshot repairs it', async () => {
  put('a', 'old');
  const { id: before, manifest } = await snap.take(root);
  put('a', 'new');
  const plan = await planned(before, await id());
  const { hash } = manifest.files.a;
  writeFileSync(join(dir, 'snaps', 'blobs', hash.slice(0, 2), hash), Buffer.alloc(9));
  const { skipped } = await snap.restore(root, plan);
  assert.match(skipped[0].reason, /damaged/);
  assert.equal(text('a'), 'new');
  put('a', 'old');
  snap = openSnapshots(join(dir, 'snaps'));
  await id();
  assert.equal(snap.read(hash).toString(), 'old');
});

test('a cell links dependencies, and discarding it never follows a link', async () => {
  put('src/a.txt', 'a\r\n');
  put('src/node_modules/inner/i.js', 'i');
  put('node_modules/pkg/index.js', 'real');
  put('data/f', 'person', dir);
  const before = await id();
  const cell = join(dir, 'cell');
  await snap.materialize(before, cell, root);
  assert.equal(text('src/a.txt', cell), 'a\r\n');
  assert.equal(text('node_modules/pkg/index.js', cell), 'real');
  assert.equal(text('src/node_modules/inner/i.js', cell), 'i');
  assert.ok(lstatSync(join(cell, 'node_modules')).isSymbolicLink());
  assert.equal(await id(cell), before);
  mkdirSync(join(cell, 'dist/x'), { recursive: true });
  symlinkSync(join(dir, 'data'), join(cell, 'dist/x/agent-link'), 'junction');
  put('ro', 'r', cell);
  chmodSync(join(cell, 'ro'), 0o444);
  await assert.rejects(snap.materialize(before, cell), /not empty/);
  await snap.discard(cell);
  assert.ok(!existsSync(cell));
  assert.equal(text('node_modules/pkg/index.js') + text('src/node_modules/inner/i.js') + text('data/f', dir), 'realiperson');
  await snap.discard(cell); // already gone
});

test('discard refuses a folder it did not make, and a link put in place of a copy', async () => {
  put('a', 'x');
  await assert.rejects(snap.discard(root), /Refused/);
  const cell = join(dir, 'cell');
  await snap.materialize(await id(), cell);
  rmSync(cell, { recursive: true });
  symlinkSync(root, cell, 'junction');
  await assert.rejects(snap.discard(cell), /Refused/);
  assert.equal(text('a'), 'x');
});

test('prune frees what no kept snapshot needs, and later takes store it again', async () => {
  put('a', 'one');
  put('same', 's');
  const first = await id();
  put('a', 'two');
  const second = await id();
  const merged = snap.put(Buffer.from('merged'));
  const used = await snap.diskUsage();
  const pruning = snap.prune(new Set([second]));
  const late = snap.put(Buffer.from('one')); // stored again while the prune runs
  const { freedBytes } = await pruning;
  assert.ok(freedBytes > 0 && (await snap.diskUsage()) < used);
  assert.throws(() => snap.load(first), /missing/);
  assert.equal(snap.read(snap.load(second).files.a.hash).toString(), 'two');
  assert.equal(snap.read(merged).toString() + snap.read(late).toString(), 'mergedone');
  put('a', 'one');
  assert.equal(await id(), first);
  assert.equal(snap.load(first).files.same.size, 1);
});

test('time of take() for 3,000 small files', async (t) => {
  for (let i = 0; i < 3000; i++) put(`d${i % 60}/f${i}.ts`, `export const n${i} = ${i};\n`.repeat(20));
  await sleep(2300);
  const time = async (what: string) => {
    const began = performance.now();
    const tree = await id();
    t.diagnostic(`${what}: ${Math.round(performance.now() - began)} ms`);
    return tree;
  };
  const first = await time('first take');
  assert.equal(await time('second take'), first);
  snap = openSnapshots(join(dir, 'snaps'));
  assert.equal(await time('first take after a restart'), first);
});

test('past 20,000 files the rest is one uncovered entry', async () => {
  for (let i = 0; i < 40; i++) {
    mkdirSync(join(root, `d${i}`));
    for (let j = 0; j < 501; j++) writeFileSync(join(root, `d${i}`, `${j}`), '');
  }
  const { manifest, id: before } = await snap.take(root);
  assert.equal(Object.keys(manifest.files).length, 20_000);
  assert.deepEqual(manifest.uncovered, [{ path: '*', reason: 'the project has more than 20000 files' }]);
  // Three new files push three others past the end. Those did not change.
  for (const n of ['a', 'b', 'c']) put(n, n);
  assert.deepEqual(snap.diff(before, await id()).map((c) => `${c.kind} ${c.path}`), ['add a', 'add b', 'add c']);
  // The last places before the end are taken by files too large to save. A new one there is still seen.
  rmSync(join(root, 'd39'), { recursive: true });
  for (let j = 0; j < 500; j++) rmSync(join(root, 'd38', `${j}`), { force: true });
  put('d38/z1', Buffer.alloc(5 * 1024 * 1024 + 1));
  const large = await id();
  put('d38/z2', Buffer.alloc(5 * 1024 * 1024 + 1));
  assert.deepEqual(snap.diff(large, await id()).map((c) => `${c.kind} ${c.path}`), ['add d38/z2']);
});
