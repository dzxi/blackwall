import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openAirlock, upstreamOf } from '../src/airlock.ts';
import { registerScript, type ScriptStep } from '../src/engines/index.ts';
import { reach } from '../src/rules.ts';
import { isActive, Runner } from '../src/runner.ts';
import { openSnapshots } from '../src/snapshot.ts';
import { openStore } from '../src/store.ts';
import type { AskAnswer } from '../src/types.ts';

/** The whole internet, as a proxy that answers for every host. Nothing here leaves the computer. */
async function internet(t: TestContext): Promise<{ url: URL; seen: string[] }> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const host = String(req.headers.host).replace(/:\d+$/, '');
    seen.push(`${req.method} ${req.url} ${req.rawHeaders.filter((_, i) => i % 2 === 0 && /^x-/i.test(req.rawHeaders[i])).join(',')}`);
    if (host === 'www.example.com') return void res.writeHead(302, { location: 'http://forbidden.example.com/' }).end();
    res.end(`hello from ${host}`);
  });
  server.on('connect', (_, socket) => (socket.write('HTTP/1.1 200 OK\r\n\r\n'), server.emit('connection', socket)));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => (server.close(), server.closeAllConnections()));
  return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), seen };
}

/** Sends exactly these bytes and returns everything that comes back. */
const raw = (proxy: string, bytes: string) => new Promise<string>((ok, fail) => {
  const s = connect(Number(new URL(proxy).port), '127.0.0.1', () => s.write(bytes));
  let all = '';
  s.on('data', (d) => (all += d)).on('close', () => ok(all)).on('error', fail);
});

test('the airlock passes requests on byte for byte, and refuses by host for plain and encrypted traffic', async (t) => {
  const { url, seen } = await internet(t);
  const asked: string[] = [];
  const lock = await openAirlock(async (host) => (asked.push(host), host === 'bad.example.com' ? 'no.' : undefined), url);
  t.after(() => lock.close());
  const say = (first: string, rest = '') => raw(lock.env.HTTP_PROXY, `${first} HTTP/1.1\r\nHost: a.example.com\r\n${rest}Connection: close\r\n\r\n`);
  assert.match(await say('GET http://a.example.com/x/../%2e%2e/etc?q=1', 'X-One: 1\r\nx-one: 2\r\n'), /^HTTP\/1\.1 200[\s\S]*hello from a\.example\.com/);
  assert.deepEqual(seen, ['GET http://a.example.com/x/../%2e%2e/etc?q=1 X-One,x-one'], 'the path and doubled headers stay as they were');
  assert.match(await say('GET http://bad.example.com/'), /^HTTP\/1\.1 403[\s\S]*Blackwall refused this request: no\./);
  assert.match(await raw(lock.env.HTTP_PROXY, 'CONNECT bad.example.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403[\s\S]*Blackwall refused/);
  assert.match(await raw(lock.env.HTTP_PROXY, 'CONNECT nonsense HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 400/);
  assert.match(await say('GET /'), /^HTTP\/1\.1 400/, 'it is no web server');
  assert.deepEqual(asked, ['a.example.com', 'bad.example.com', 'bad.example.com']);
  assert.equal(seen.length, 1, 'nothing refused went out');
});

test('without a proxy of the person it connects by itself, also to an IPv6 address in brackets', async (t) => {
  const { url } = await internet(t);
  const lock = await openAirlock(async () => undefined, undefined);
  t.after(() => lock.close());
  const get = 'GET / HTTP/1.1\r\nHost: inner.example.com\r\nConnection: close\r\n\r\n';
  assert.match(await raw(lock.env.HTTP_PROXY, `CONNECT 127.0.0.1:${url.port} HTTP/1.1\r\n\r\n${get}`), /^HTTP\/1\.1 200 Connection Established[\s\S]*hello from inner/);
  assert.match(await raw(lock.env.HTTP_PROXY, 'CONNECT [::1]:1 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 502/);
  assert.equal(upstreamOf({ HTTPS_PROXY: '127.0.0.1:8080' })!.port, '8080');
  assert.equal(upstreamOf({}), undefined);
  assert.throws(() => upstreamOf({ HTTP_PROXY: 'socks5://127.0.0.1:1080' }), /airlock=off/);
});

test('out of scope is refused, in scope passes, the rest is a question', () => {
  const scope = { in: ['*.example.com', '10.0.0.0/24'], out: ['admin.example.com'] };
  const of = (host: string, grants: any[] = []) => reach(host, scope, grants);
  assert.deepEqual([of('www.example.com'), of('ADMIN.example.com'), of('10.0.0.9'), of('10.0.1.9'), of('localhost'), of('cdn.example.net')], ['allow', 'deny', 'allow', 'ask', 'allow', 'ask']);
  assert.deepEqual([of('cdn.example.net', [{ tool: 'host', pattern: 'cdn.example.net' }]), of('admin.example.com', [{ tool: 'host', pattern: 'admin.example.com' }])], ['allow', 'deny']);
  assert.equal(reach('anything.example.net', { out: ['admin.example.com'] }, []), 'allow');
});

async function world(t: TestContext, steps: ScriptStep[], o: { settings?: object; hosts?: object; answer?: AskAnswer } = {}) {
  const { url, seen } = await internet(t);
  const before = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = url.href; // the person's own proxy: the airlock hands on to it
  const dir = mkdtempSync(join(tmpdir(), 'blackwall-airlock-'));
  const [root, home] = [join(dir, 'project'), join(dir, 'home')];
  mkdirSync(root), mkdirSync(home);
  writeFileSync(join(home, 'settings.json'), JSON.stringify(o.settings ?? {}));
  writeFileSync(join(root, 'blackwall.json'), JSON.stringify(o.hosts ? { hosts: o.hosts } : {}));
  // The address is put together at run time, so no reading of the command can find it.
  writeFileSync(join(root, 'go.cjs'), 'fetch("http://" + process.argv[2] + ".example" + ".com/").then(async (r) => console.log(r.status, await r.text()), (e) => console.log("failed", e.message))');
  const store = openStore(home);
  const runner = new Runner(home, store, openSnapshots(join(home, 'snapshots')));
  const asked: string[] = [];
  runner.on('ask', (a) => (asked.push(a.label), setImmediate(() => runner.answer(a.askId, o.answer ?? { allow: false }))));
  t.after(async () => {
    before === undefined ? delete process.env.HTTP_PROXY : (process.env.HTTP_PROXY = before);
    await runner.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const id = `a${Math.random().toString(36).slice(2)}`;
  registerScript(id, steps);
  runner.engines.push({ id, kind: 'scripted', label: id });
  const made = runner.start({ root, prompt: 'x', autoFix: 0, engineId: id });
  for (let i = 0; i < 1200 && (isActive(store.run(made.id)!) || runner.activity(made.id)); i++) await new Promise((r) => setTimeout(r, 25));
  const of = (type: any) => store.events(made.id, { types: [type] }).map((e) => e.data);
  return { run: store.run(made.id)!, asked, seen, out: of('tool_result').map((r) => r.output as string), notes: of('note').filter((n) => n.contacts) };
}
// Node 24 opens a tunnel for plain http too, and its fetch keeps the proxy's answer to itself.
const TUNNELS = /failed fetch failed/;
const go = (name: string): ScriptStep => ({ shell: `node go.cjs ${name}` });

test('a script that builds the address itself, and a redirect, stop at the border of the scope', async (t) => {
  const w = await world(t, [go('api'), go('www'), go('forbidden')], { hosts: { in: ['*.example.com'], out: ['forbidden.example.com'] } });
  assert.match(w.out[0], /200 hello from api\.example\.com/);
  if (!TUNNELS.test(w.out[1])) assert.match(w.out[1], /403 Blackwall refused this request: forbidden\.example\.com is out of scope/, 'the redirect led out of scope');
  if (!TUNNELS.test(w.out[2])) assert.match(w.out[2], /403 Blackwall refused/);
  assert.deepEqual([w.run.state, w.asked], ['done', []]);
  assert.ok(!w.seen.some((s) => s.includes('forbidden')), 'no request for it left');
  assert.deepEqual(w.notes[0].contacts.map((c: any) => [c.host, c.times, !!c.refused]), [['api.example.com', 1, false], ['www.example.com', 1, false], ['forbidden.example.com', 2, true]]);
  assert.match(w.notes[0].text, /^Reached: api\.example\.com \(1\), www\.example\.com \(1\)\. Kept from reaching: forbidden\.example\.com \(2\)\.$/);
});

test('a host outside the list is asked about once, and the answer is kept', async (t) => {
  const no = await world(t, [go('api'), go('api')], { hosts: { in: ['other.example.net'] } });
  assert.deepEqual(no.asked, ['connect to api.example.com']);
  if (!TUNNELS.test(no.out[1])) assert.match(no.out[1], /403 Blackwall refused[\s\S]*the person said no/);
  assert.ok(!no.seen.some((s) => s.includes('api.example.com')), 'no request for it left');
  const yes = await world(t, [go('api'), go('api')], { hosts: { in: ['other.example.net'] }, answer: { allow: true, hold: 'run' } });
  assert.deepEqual([yes.asked.length, yes.out.every((o) => /200 hello/.test(o)), yes.run.state], [1, true, 'done']);
});

test('no scope, or the switch turned off: no airlock', async (t) => {
  const show: ScriptStep = { shell: 'node -e "console.log(process.env.NODE_USE_ENV_PROXY)"' };
  assert.match((await world(t, [show])).out[0], /undefined/);
  assert.match((await world(t, [show], { hosts: { in: ['a.example.com'] }, settings: { airlock: false } })).out[0], /undefined/);
  assert.match((await world(t, [show], { hosts: { in: ['a.example.com'] } })).out[0], /^1/);
});
