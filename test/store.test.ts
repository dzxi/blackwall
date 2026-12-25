import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openStore } from '../src/store.ts';
import type { ModelCall, Run, Store } from '../src/types.ts';

let dir: string;
let store: Store;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bw-store-'));
  store = openStore(join(dir, 'data'));
});
after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const newRun = (projectId: string, more: Partial<Run> = {}) =>
  store.createRun({
    projectId, title: 't', prompt: 'p', engineId: 'e', root: dir, cell: false, scope: [], readOnly: false, autoFix: 0, ...more,
  });
const folder = (name: string) => {
  mkdirSync(join(dir, name), { recursive: true });
  return join(dir, name);
};
const call = (more: Partial<ModelCall> = {}): ModelCall => ({
  model: 'm', purpose: 'work', input: 10, cacheRead: 20, cacheWrite: 30, output: 40, priced: 'none', ...more,
});

test('a project is one project however its path is written', () => {
  const p = store.project(folder('Proj'));
  assert.equal(p.name, 'Proj');
  assert.equal(store.project(join(dir, 'Proj', '..', 'Proj')).id, p.id);
  if (process.platform === 'win32') assert.equal(store.project(join(dir, 'PROJ')).id, p.id);
  assert.deepEqual(store.projectById(p.id), p);
  assert.equal(store.projects().filter((x) => x.id === p.id).length, 1);
  assert.throws(() => store.project(join(dir, 'nowhere')), /does not exist/);
});

test('runs are created, patched, cleared and listed newest first', () => {
  const p = store.project(folder('runs'));
  const a = newRun(p.id);
  const b = newRun(p.id, { raceId: 'r1' });
  assert.equal(a.state, 'queued');
  assert.equal(store.updateRun(a.id, { state: 'running', sessionId: 's' }).sessionId, 's');
  assert.equal(store.updateRun(a.id, { sessionId: undefined }).sessionId, undefined);
  assert.equal(store.run(a.id)!.state, 'running');
  assert.deepEqual(store.runs({ projectId: p.id }).map((r) => r.id), [b.id, a.id]);
  assert.deepEqual(store.runs({ projectId: p.id, limit: 1 }).map((r) => r.id), [b.id]);
  assert.deepEqual(store.runs({ raceId: 'r1' }).map((r) => r.id), [b.id]);
  assert.equal(store.run('none'), undefined);
  assert.throws(() => store.updateRun('none', {}), /no run/);
});

test('events page in both directions', () => {
  const r = newRun(store.project(folder('events')).id);
  const other = newRun(r.projectId);
  const seqs = [1, 2, 3, 4, 5].map((n) => {
    store.append(other.id, 0, 'text', { text: 'noise' });
    return store.append(r.id, n, n % 2 ? 'text' : 'note', { text: `n${n}` }).seq;
  });
  const got = (o?: Parameters<Store['events']>[1]) => store.events(r.id, o).map((e) => e.step);
  assert.deepEqual(got(), [1, 2, 3, 4, 5]);
  assert.deepEqual(got({ after: seqs[1] }), [3, 4, 5]);
  assert.deepEqual(got({ before: seqs[2] }), [1, 2]);
  assert.deepEqual(got({ last: 2 }), [4, 5]);
  assert.deepEqual(got({ last: 1, before: seqs[3], types: ['text'] }), [3]);
  assert.deepEqual(got({ limit: 2 }), [1, 2]);
  assert.deepEqual(got({ types: [] }), []);
  assert.throws(() => store.append('none', 0, 'text', {}));
  assert.equal(got().length, 5);
});

test('search finds what was said and done, only in this run, and takes any input', () => {
  const r = newRun(store.project(folder('search')).id);
  const other = newRun(r.projectId);
  store.append(other.id, 1, 'text', { text: 'walrus' });
  store.append(r.id, 1, 'prompt', { text: 'please fix the walrus' });
  store.append(r.id, 2, 'tool', { label: 'Run tests', input: { command: 'npm test\nnewline' } });
  store.append(r.id, 3, 'tool_result', { output: 'Error in src/snapshot.ts:41' });
  store.append(r.id, 4, 'decision', { text: 'use sqlite', rejected: 'leveldb' });
  store.append(r.id, 5, 'wire', { message: 'hiddenword' });
  const steps = (q: string) => store.search(r.id, q).map((e) => e.step);
  assert.deepEqual(steps('walrus'), [1]);
  assert.deepEqual(steps('newline'), [2]);
  assert.deepEqual(steps('src/snapshot.ts'), [3]);
  assert.deepEqual(steps('leveldb'), [4]);
  assert.deepEqual(steps('sqlite notthere'), [4]); // falls back to any word
  assert.deepEqual(steps('hiddenword'), []);
  for (const odd of ['', '"', '" OR *', 'a AND', 'NEAR(', 'body:x', '\0', 'a\0b', '\ud800', '½', '-x ^y', "';--", 'x '.repeat(5000), '((('])
    assert.ok(Array.isArray(store.search(r.id, odd)), odd);
});

test('spend adds up and says when it is only a lower bound', () => {
  const p = store.project(folder('spend'));
  const [a, b] = [newRun(p.id), newRun(p.id)];
  const row = store.addCall(a.id, 'e', 1, call({ usd: 0.5, priced: 'reported' }));
  assert.deepEqual(store.calls(a.id), [row]);
  assert.deepEqual(store.spend({ runId: a.id }), { usd: 0.5, tokens: 100, input: 10, cacheRead: 20, cacheWrite: 30, output: 40, calls: 1, partial: false });
  store.addCall(b.id, 'e', 1, call());
  assert.equal('usd' in store.calls(b.id)[0], false);
  const both = store.spend({ projectId: p.id });
  assert.deepEqual([both.usd, both.tokens, both.calls, both.partial], [0.5, 200, 2, true]);
  assert.deepEqual([store.spend({ since: Date.now() + 1000 }).calls, store.spend({ runId: 'none' }).partial], [0, false]);
});

test('texts come back whole, and a handle cannot name another file', () => {
  const text = 'line\r\n\u00e9\u{1f600}'.repeat(1000);
  const h = store.putText(text);
  assert.match(h, /^out-[0-9a-f]{12}$/);
  assert.equal(store.putText(text), h);
  assert.equal(store.getText(h), text);
  assert.equal(store.getText(store.putText('')), '');
  for (const bad of ['out-000000000000', '../blackwall.db', 'out-../../x', '']) assert.equal(store.getText(bad), undefined);
});

test('grants and seen marks are kept once, and everything survives a reopen', () => {
  const p = store.project(folder('keep'));
  const r = newRun(p.id);
  store.addGrant(p.id, { tool: 'shell', pattern: 'npm test' });
  store.addGrant(p.id, { tool: 'shell', pattern: 'npm test' });
  store.addGrant(p.id, { tool: 'host', pattern: 'x.org' });
  assert.equal(store.grants(p.id).length, 2);
  store.removeGrant(store.grants(p.id)[0].id);
  store.markSeen(r.id, 'h1');
  store.markSeen(r.id, 'h1');
  store.append(r.id, 1, 'text', { text: 'durable' });
  store.close();
  store = openStore(join(dir, 'data'));
  assert.deepEqual(store.grants(p.id).map((g) => g.pattern), ['x.org']);
  assert.deepEqual(store.seen(r.id), new Set(['h1']));
  assert.equal(store.search(r.id, 'durable').length, 1);
});
