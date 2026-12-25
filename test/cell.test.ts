import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { applyReturn, planReturn } from '../src/cell.ts';
import { openSnapshots } from '../src/snapshot.ts';
import type { Snapshots } from '../src/types.ts';

let dir: string;
let project: string;
let cell: string;
let snap: Snapshots;
let baseline: string;
const put = (root: string, path: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), data);
};
const text = (path: string) => readFileSync(join(project, path), 'utf8');
const plan = async () => planReturn(snap, baseline, (await snap.take(cell)).id, (await snap.take(project)).id);
const brief = async () => Object.fromEntries((await plan()).map((i) => [i.path, `${i.action} ${i.how}`]));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bw-cell-'));
  [project, cell] = [join(dir, 'project'), join(dir, 'cell')];
  put(project, 'both.txt', 'one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n');
  for (const f of ['edit.txt', 'gone.txt', 'mine.txt', 'same.txt']) put(project, f, `${f}\n`);
  put(project, 'pic.bin', Buffer.from([0, 1, 2]));
  snap = openSnapshots(join(dir, 'snaps'));
  baseline = (await snap.take(project)).id;
  await snap.materialize(baseline, cell, project);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('only what the cell changed comes back; the project keeps its own edits', async () => {
  put(cell, 'edit.txt', 'cell\n');
  put(cell, 'new/deep.txt', 'new\n');
  put(cell, 'same.txt', 'equal\n');
  rmSync(join(cell, 'gone.txt'));
  put(cell, 'both.txt', 'ONE\r\ntwo\r\nthree\r\nfour\r\nfive\r\n');
  put(project, 'both.txt', 'one\r\ntwo\r\nthree\r\nfour\r\nFIVE\r\n');
  put(project, 'mine.txt', 'person\n');
  put(project, 'same.txt', 'equal\n');
  assert.deepEqual(await brief(), { 'both.txt': 'write merged', 'edit.txt': 'write clean', 'gone.txt': 'delete clean', 'new/deep.txt': 'write clean' });
  const items = JSON.parse(JSON.stringify(await plan())); // it may travel through the page
  assert.deepEqual((await applyReturn(snap, project, items)).sort(), ['both.txt', 'edit.txt', 'gone.txt', 'new/deep.txt']);
  assert.equal(text('both.txt'), 'ONE\r\ntwo\r\nthree\r\nfour\r\nFIVE\r\n');
  assert.equal(text('edit.txt') + text('new/deep.txt') + text('mine.txt'), 'cell\nnew\nperson\n');
  assert.ok(!existsSync(join(project, 'gone.txt')));
  assert.deepEqual(await plan(), []);
});

test('every kind of clash is a conflict and writes nothing', async () => {
  put(cell, 'both.txt', 'CELL\r\ntwo\r\nthree\r\nfour\r\nfive\r\n');
  put(project, 'both.txt', 'MINE\r\ntwo\r\nthree\r\nfour\r\nfive\r\n');
  put(cell, 'pic.bin', Buffer.from([0, 9]));
  put(project, 'pic.bin', Buffer.from([0, 8]));
  put(cell, 'new.txt', 'cell');
  put(project, 'new.txt', 'mine');
  rmSync(join(cell, 'gone.txt'));
  put(project, 'gone.txt', 'kept');
  put(cell, 'edit.txt', 'cell');
  rmSync(join(project, 'edit.txt'));
  put(cell, 'mine.txt', 'fine');
  assert.deepEqual(await brief(), {
    'both.txt': 'write conflict', 'edit.txt': 'write conflict', 'gone.txt': 'delete conflict',
    'mine.txt': 'write clean', 'new.txt': 'write conflict', 'pic.bin': 'write conflict',
  });
  await assert.rejects(applyReturn(snap, project, await plan()), /Nothing was brought back.*both\.txt/);
  assert.equal(text('mine.txt'), 'mine.txt\n');
});

test('an edit made after the plan stops the return', async () => {
  put(cell, 'edit.txt', 'cell');
  put(cell, 'mine.txt', 'cell');
  put(cell, 'fresh.txt', 'cell');
  const items = await plan();
  put(project, 'edit.txt', 'late');
  put(project, 'fresh.txt', 'late');
  await assert.rejects(applyReturn(snap, project, items), /edit\.txt, fresh\.txt/);
  assert.equal(text('edit.txt') + text('mine.txt') + text('fresh.txt'), 'latemine.txt\nlate');
});

test('a rename that only changes case comes back without losing the file', async () => {
  renameSync(join(cell, 'edit.txt'), join(cell, 'Edit.txt'));
  await applyReturn(snap, project, await plan());
  assert.equal(text('Edit.txt'), 'edit.txt\n');
  assert.deepEqual(readdirSync(project).filter((f) => f.toLowerCase() === 'edit.txt'), ['Edit.txt']);
});

test('a file too large for the cell is not taken for deleted', async () => {
  put(project, 'large.bin', Buffer.alloc(5 * 1024 * 1024 + 1));
  baseline = (await snap.take(project)).id;
  await snap.discard(cell);
  await snap.materialize(baseline, cell, project);
  assert.ok(!existsSync(join(cell, 'large.bin')));
  put(cell, 'edit.txt', 'cell');
  assert.deepEqual(await brief(), { 'edit.txt': 'write clean' });
});
