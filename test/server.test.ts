import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { registerScript } from '../src/engines/index.ts';
import { serve, Taken, type Running } from '../src/server.ts';

let dir: string;
let s: Running;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'blackwall-server-'));
  mkdirSync(join(dir, 'p'));
  writeFileSync(join(dir, 'p', 'a.txt'), 'a\n');
  registerScript('web', [{ write: 'a.txt', content: 'b\n' }, { say: 'Done.' }]);
  s = await serve(join(dir, 'home'), { engines: [{ id: 'web', kind: 'scripted', label: 'Web' }] });
});
after(async () => {
  await s.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// node:http, because fetch does not let a test forge Host and Origin.
function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; headers: any; text: string }> {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port: s.port, method, path, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => ok({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', fail).end(body === undefined ? undefined : JSON.stringify(body));
  });
}
/** Follows the link the way a browser does. The link changes after each use. */
async function signIn(): Promise<{ host: string; cookie: string }> {
  const { host, search } = new URL(s.url);
  const r = await call('GET', `/${search}`, { host });
  assert.equal(r.status, 303);
  return { host, cookie: r.headers['set-cookie'][0].split(';')[0] };
}
const mine = () => ({ authorization: `Bearer ${s.token}` });

test('a second Blackwall cannot take the same settings folder', async () => {
  await assert.rejects(serve(join(dir, 'home')), Taken);
  // One that could not start gives the folder back.
  const broken = join(dir, 'broken-home');
  mkdirSync(broken);
  writeFileSync(join(broken, 'settings.json'), '{');
  for (let i = 0; i < 2; i++) await assert.rejects(serve(broken), /not valid JSON/);
});

test('a busy project does not hide the runs of another', async () => {
  const { store } = s.runner;
  for (const d of ['quiet', 'busy']) mkdirSync(join(dir, d));
  const quiet = store.project(join(dir, 'quiet'));
  const busy = store.project(join(dir, 'busy'));
  const add = (projectId: string, title: string) => store.createRun({ projectId, title, prompt: title, engineId: 'web', root: dir, cell: false, scope: [], readOnly: false, autoFix: 0 } as any);
  add(quiet.id, 'the quiet one');
  for (let i = 0; i < 70; i++) add(busy.id, `busy ${i}`);
  const { runs } = JSON.parse((await call('GET', '/api/state', { authorization: `Bearer ${s.token}` })).text);
  assert.ok(runs.some((r: any) => r.title === 'the quiet one'));
});

test('nothing is served without the token', async () => {
  for (const path of ['/', '/api/state', '/api/stream', '/app.js', '/api/output/out-000000000000']) assert.equal((await call('GET', path)).status, 401, path);
  assert.equal((await call('GET', '/api/state', { authorization: `Bearer ${'0'.repeat(48)}` })).status, 401);
  assert.equal((await call('GET', '/?k=wrong')).status, 403);
});

test('another site cannot reach it, even with the cookie', async () => {
  const cookie = await signIn();
  assert.equal((await call('GET', '/api/state', cookie)).status, 200);
  assert.equal((await call('GET', '/api/state', { ...cookie, host: `evil.example:${s.port}` })).status, 403);
  assert.equal((await call('POST', '/api/runs', { ...cookie, origin: 'https://evil.example' }, {})).status, 403);
  assert.equal((await call('POST', '/api/runs', { ...cookie, 'content-type': 'text/plain' }, {})).status, 415);
});

test('the link signs the browser in once, with a cookie scripts cannot read', async () => {
  const { host, search } = new URL(s.url);
  const r = await call('GET', `/${search}`, { host });
  assert.equal(r.status, 303);
  assert.match(r.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.equal((await call('GET', `/${search}`, { host })).status, 403);
  assert.notEqual(new URL(s.url).search, search);
  assert.equal(JSON.parse(readFileSync(join(dir, 'home', 'server.json'), 'utf8')).url, s.url, 'the command line can open the next one');
});

test('the cookie is worth nothing under the address that every local server shares', async () => {
  const { host, cookie } = await signIn();
  assert.match(host, /^[0-9a-f]{16}\.localhost:\d+$/);
  assert.ok(!cookie.includes(s.token));
  assert.equal((await call('GET', '/api/state', { cookie })).status, 401);
  assert.equal((await call('GET', '/api/state', { authorization: `Bearer ${cookie.split('=')[1]}` })).status, 401);
});

test('a mistyped step is refused, not read as everything', async () => {
  const project = JSON.parse((await call('POST', '/api/projects', mine(), { root: join(dir, 'p') })).text).project;
  const [run] = JSON.parse((await call('POST', '/api/runs', mine(), { projectId: project.id, prompt: 'x', engineIds: ['web'], readOnly: true })).text);
  for (const step of [null, 'x', -1, 1.5, '']) assert.equal((await call('POST', `/api/runs/${run.id}/undo`, mine(), { step })).status, 400, String(step));
  assert.equal((await call('GET', `/api/runs/${run.id}/undo?step=NaN`, mine())).status, 400);
});

test('a broken blackwall.json is shown with its problem', async () => {
  mkdirSync(join(dir, 'broken'));
  writeFileSync(join(dir, 'broken', 'blackwall.json'), '{ "checks": [');
  const r = await call('POST', '/api/projects', mine(), { root: join(dir, 'broken') });
  assert.equal(r.status, 200);
  const view = JSON.parse(r.text);
  assert.ok(view.problem);
  assert.deepEqual(view.checks, []);
});

test('only the page files are served', async () => {
  assert.equal((await call('GET', '/app.js', mine())).status, 200);
  assert.match((await call('GET', '/', mine())).headers['content-security-policy'], /default-src 'none'/);
  for (const path of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/src/server.ts', '/server.json']) assert.equal((await call('GET', path, mine())).status, 404, path);
});

test('a hook call without the token of a live run is refused', async () => {
  const r = await call('POST', '/hook/nobody', {}, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'x', tool_input: {} });
  assert.equal(JSON.parse(r.text).hookSpecificOutput.permissionDecision, 'deny');
});

test('a whole run over HTTP: start, review, undo', async () => {
  const post = async (path: string, body: unknown) => {
    const r = await call('POST', path, mine(), body);
    assert.equal(r.status, 200, r.text);
    return JSON.parse(r.text);
  };
  const get = async (path: string) => JSON.parse((await call('GET', path, mine())).text);
  const { project } = await post('/api/projects', { root: join(dir, 'p') });
  const [run] = await post('/api/runs', { projectId: project.id, prompt: 'Change a', engineIds: ['web'] });
  let d = await get(`/api/runs/${run.id}`);
  for (let i = 0; i < 200 && (d.activity || d.run.state !== 'done'); i++) {
    await new Promise((r) => setTimeout(r, 25));
    d = await get(`/api/runs/${run.id}`);
  }
  assert.equal(d.run.state, 'done');
  assert.equal(d.verdict, 'no-checks');
  assert.equal((await get(`/api/runs/${run.id}/review`)).hunks.length, 1);
  assert.match((await get(`/api/runs/${run.id}/patch`)).patch, /^\+b/m);
  const sent = await get(`/api/runs/${run.id}/sent`);
  assert.equal(sent.turns[0].prompt, 'Change a');
  assert.ok((await get(`/api/runs/${run.id}/events?last=50`)).every((e: any) => !['wire', 'sent'].includes(e.type)));
  assert.deepEqual((await get(`/api/runs/${run.id}/undo?step=0`)).map((i: any) => i.path), ['a.txt']);
  assert.deepEqual((await post(`/api/runs/${run.id}/undo`, { step: 0 })).restored, ['a.txt']);
  const bad = await call('PUT', `/api/projects/${project.id}/config`, mine(), { checks: 'no' });
  assert.equal(bad.status, 400);
  assert.equal((await call('POST', '/api/projects', mine(), { root: join(dir, 'missing') })).status, 400);
});

test('a run that goes on read-only writes nothing more', async () => {
  const post = async (path: string, body: object) => JSON.parse((await call('POST', path, mine(), body)).text);
  const over = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const r = JSON.parse((await call('GET', `/api/runs/${id}`, mine())).text);
      if (!r.activity && !['queued', 'working', 'waiting', 'checking'].includes(r.run.state)) return r.run;
      await new Promise((ok) => setTimeout(ok, 25));
    }
    throw new Error('It did not end.');
  };
  registerScript('web', [{ say: 'Hello.' }, { stop: true }, { write: 'a.txt', content: 'changed\n' }]);
  const { project } = await post('/api/projects', { root: join(dir, 'p') });
  const before = readFileSync(join(dir, 'p', 'a.txt'), 'utf8');
  const [run] = await post('/api/runs', { projectId: project.id, prompt: 'x', engineIds: ['web'] });
  await over(run.id);
  await post(`/api/runs/${run.id}/adjust`, { readOnly: true, limitUsd: 1.5, turbo: true, model: 'm', prompt: 'not a field' });
  await post(`/api/runs/${run.id}/say`, { text: 'go on' });
  const now = await over(run.id);
  assert.deepEqual([now.readOnly, now.limitUsd, now.turbo, now.model, now.prompt], [true, 1.5, true, 'm', 'x']);
  assert.equal(readFileSync(join(dir, 'p', 'a.txt'), 'utf8'), before);
  assert.ok(JSON.parse((await call('GET', `/api/runs/${run.id}/events`, mine())).text).some((e: any) => e.type === 'gate' && e.data.verdict === 'deny'));
});

test('setup persists the selected model and keeps API credentials out of state', async () => {
  const state = async () => JSON.parse((await call('GET', '/api/state', mine())).text);
  assert.equal((await state()).setupDone, false);
  const model = { kind: 'openai', model: 'lab/model', baseUrl: 'https://example.org/v1/', apiKeyEnv: 'BW_TEST_KEY' };
  const add = (changes = {}) => call('POST', '/api/engines', mine(), { ...model, ...changes });
  assert.equal((await add({ baseUrl: 'http://example.org' })).status, 400);
  assert.equal((await add({ apiKeyEnv: 'sk-secret' })).status, 400);
  assert.equal((await call('POST', '/api/setup', mine(), { defaultEngine: 'missing' })).status, 400);
  const added = await add();
  assert.equal(added.status, 200);
  const { id } = JSON.parse(added.text);
  assert.equal((await add()).status, 400);
  assert.equal((await call('POST', '/api/setup', mine(), { defaultEngine: id })).status, 200);
  const current = await state();
  assert.equal(current.defaultEngine, id);
  assert.equal(current.setupDone, true);
  assert.ok(current.engines.some((e: any) => e.id === id));
  assert.doesNotMatch(JSON.stringify(current), /BW_TEST_KEY/);
  const saved = JSON.parse(readFileSync(join(dir, 'home', 'settings.json'), 'utf8'));
  assert.equal(saved.engines[0].apiKeyEnv, model.apiKeyEnv);
  assert.equal(saved.setupDone, true);
  assert.equal(saved.defaultEngine, id);
});
