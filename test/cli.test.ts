// Runs the real command line against a stand-in for a Blackwall that is already open.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serve } from '../src/server.ts';
import { trustFolder } from '../src/trust.ts';
import { tempDir } from './engine-helper.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Makes the pipes look like a terminal. As in a real one, Ctrl+C is a key only while raw mode is on.
const TERMINAL = `
process.stdin.isTTY = process.stdout.isTTY = true;
process.stdin.setRawMode = (on) => (process.stdout.write(on ? '<raw>' : '<normal>'), process.stdin);
`;

type Answer = (key: string, body: any) => unknown;

async function open(t: TestContext, answer: Answer, { trusted = true } = {}) {
  const dir = tempDir(t);
  if (trusted) trustFolder(dir, dir);
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    const key = `${req.method} ${req.url!.split('?')[0]}`;
    if (req.method !== 'GET') calls.push(`${key} ${text}`);
    else if (req.url!.includes('undo')) calls.push(`${key} ${req.url}`);
    const said = answer(key, text && JSON.parse(text)) ?? {};
    res.end(JSON.stringify(key === 'GET /api/asks' && !Array.isArray(said) ? [] : said));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  writeFileSync(join(dir, 'server.json'), JSON.stringify({ port, token: 'tok', pid: process.pid, url: `http://abc.localhost:${port}/?k=once` }));
  writeFileSync(join(dir, 'terminal.mjs'), TERMINAL);

  const cli = (args: string[], o: { terminal?: boolean; env?: object; onOutput?: (all: string, write: (keys: string) => void) => void } = {}) =>
    new Promise<{ code: number | null; output: string }>((done) => {
      const load = o.terminal ? ['--import', pathToFileURL(join(dir, 'terminal.mjs')).href] : [];
      const child = spawn(process.execPath, [...load, CLI, ...args], { cwd: dir, env: { ...process.env, BLACKWALL_HOME: dir, ...o.env }, windowsHide: true });
      const timer = setTimeout(() => child.kill(), 15_000);
      let output = '';
      const take = (d: Buffer) => {
        output += d;
        o.onOutput?.(output, (keys) => child.stdin.write(keys));
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.on('close', (code) => {
        clearTimeout(timer);
        done({ code, output });
      });
    });
  return { cli, calls, port, dir };
}

const RUN = { id: 'r1', engineId: 'one', state: 'done', stateReason: '' };
const report = (state: string) => ({ run: { ...RUN, state }, verdict: 'unchanged', files: 0, spend: { usd: 0, tokens: 1 } });
const event = (seq: number, type: string, data: unknown) => ({ seq, runId: 'r1', at: 1, step: 1, type, data });
const start: Record<string, unknown> = { 'POST /api/projects': { project: { id: 'p' } }, 'GET /api/state': { defaultEngine: 'one' }, 'POST /api/runs': [RUN], 'GET /api/asks': [] };

test('a folder nobody vouched for is asked about first, and nothing happens on no', async (t) => {
  const { cli, calls } = await open(t, (key) => start[key] ?? (key.endsWith('/events') ? [event(1, 'state', { state: 'done' })] : report('done')), { trusted: false });
  const script = await cli(['run', 'x']);
  assert.equal(script.code, 1);
  assert.match(script.output, /not trusted yet/);
  const answer = (key: string) => {
    let sent = false;
    return cli(['run', 'x'], { terminal: true, onOutput: (all, write) => {
      if (sent || !all.includes('Type 1 or 2:')) return;
      sent = true;
      write(key + '\r');
    } });
  };
  const no = await answer('2');
  assert.equal(no.code, 1, no.output);
  assert.match(no.output, /Nothing was read or run/);
  assert.deepEqual(calls, []);
  const yes = await answer('1');
  assert.equal(yes.code, 0, yes.output);
  assert.doesNotMatch((await cli(['run', 'x'])).output, /not trusted/);
});

test('it runs from node_modules too, where npm install -g puts it, with the files the package lists', async (t) => {
  const dir = tempDir(t);
  const [from, to] = [fileURLToPath(new URL('..', import.meta.url)), join(dir, 'node_modules', 'blackwall')];
  mkdirSync(to, { recursive: true });
  for (const f of ['package.json', ...JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')).files]) if (existsSync(join(from, f))) cpSync(join(from, f), join(to, f), { recursive: true });
  symlinkSync(join(from, 'node_modules', '@anthropic-ai'), join(dir, 'node_modules', '@anthropic-ai'), 'junction');
  const { code, output } = await new Promise<{ code: number | null; output: string }>((done) => {
    const child = spawn(process.execPath, [join(to, 'bin', 'blackwall.mjs'), 'config'], { cwd: dir, env: { ...process.env, BLACKWALL_HOME: join(dir, 'home') }, windowsHide: true });
    let output = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (output += d));
    child.on('close', (code) => done({ code, output }));
  });
  assert.equal(code, 0, output);
  assert.match(output, /theme +wall/);
  assert.doesNotMatch(output, /Warning/);
});

test('options hold for a run that goes on, and one that would do nothing is refused', async (t) => {
  const state = { defaultEngine: 'one', runs: [{ ...RUN, projectId: 'p' }] };
  const { cli, calls } = await open(t, (key) => key === 'GET /api/state' ? state : key === 'POST /api/command' ? { text: 'ok' } : start[key] ?? (key.endsWith('/events') ? [event(1, 'state', { state: 'done' })] : report('done')));
  const on = await cli(['-c', '-p', 'look again', '--read-only', '--limit', '1.5', '--model', 'm']);
  assert.equal(on.code, 0, on.output);
  assert.deepEqual(calls.slice(1).map((c) => c.split(' ')[1]), ['/api/runs/r1/adjust', '/api/command'], 'before the message goes out');
  assert.deepEqual(JSON.parse(calls[1].slice(calls[1].indexOf('{'))), { model: 'm', readOnly: true, limitUsd: 1.5 });
  calls.length = 0;
  await Promise.all(([
    [['-c', '-p', 'x', '--engine', 'two'], /works with one/], [['-c', '-p', 'x', '--only', 'src/**'], /--only goes with a new run/],
    [['-p', '/context', '--read-only'], /--read-only goes with a task/], [['chat', '--read-only'], /--read-only goes with a task/],
    [['run', 'x', '--limit', 'abc'], /--limit needs an amount/], [['chat', '--output-format', 'json'], /--output-format goes with a task/],
  ] as [string[], RegExp][]).map(async ([args, says]) => {
    const r = await cli(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.output, says);
  }));
  assert.ok(calls.every((c) => c.startsWith('POST /api/projects')), calls.join());
});

test('it does not answer from inside a run', async (t) => {
  const { cli, calls, dir } = await open(t, () => ({}));
  for (const args of [['config', 'tripwires=off'], [], ['undo', 'r1']]) assert.match((await cli(args, { env: { BLACKWALL_INSIDE: dir } })).output, /inside a Blackwall run/);
  assert.equal((await cli(['--version'], { env: { BLACKWALL_INSIDE: dir } })).code, 0);
  assert.deepEqual(calls, []);
});

test('several started at the same moment share one process', async (t) => {
  const { cli, dir } = await open(t, () => ({}));
  const env = { BLACKWALL_HOME: join(dir, 'fresh') };
  const all = await Promise.all([1, 2, 3].map(() => cli(['runs'], { env })));
  assert.deepEqual(all, [1, 2, 3].map(() => ({ code: 0, output: '' })));
  assert.ok(!existsSync(join(dir, 'fresh', 'server.json')));
});

test('a prompt outlives the process it worked through', async (t) => {
  const { cli, dir } = await open(t, () => ({}));
  const home = join(dir, 'home2');
  const first = await serve(home, { engines: [] });
  trustFolder(home, dir);
  let closed = false;
  const r = await cli(['chat', '--no-intro'], { terminal: true, env: { BLACKWALL_HOME: home, TERM: 'xterm', CI: '' }, onOutput: (all, write) => {
    if (closed || !all.includes('<raw>')) return;
    closed = true;
    setTimeout(() => void first.close().then(() => setTimeout(() => (write('/status\r'), setTimeout(() => write('/exit\r'), 1500)), 3000)), 1500);
  } });
  assert.doesNotMatch(r.output, /Blackwall is gone/);
  assert.match(r.output, /0\.\d+\.\d+/, '/status is answered');
  assert.equal(r.code, 0, r.output);
});

test('undo with a mistyped step changes nothing', async (t) => {
  const { cli, calls } = await open(t, (key) => (key.startsWith('GET /api/runs') ? [] : { restored: [], skipped: [] }));
  for (const step of ['2x', '1.5', '']) {
    const r = await cli(['undo', 'r1', `--step=${step}`]);
    assert.equal(r.code, 1, step);
    assert.match(r.output, /--step needs a whole number of 0 or more/);
  }
  assert.deepEqual(calls, []);
  assert.match((await cli(['undo', 'r1', '2'])).output, /Did you mean --step 2/);
  assert.equal((await cli(['undo', 'r1', '--step', '2'])).code, 0);
  assert.match(calls.at(-1)!, /"step":2/);
});

test('a Blackwall that is already open is opened at its own address', async (t) => {
  const { cli, port } = await open(t, () => ({}));
  assert.match((await cli([])).output, new RegExp(`already open at http://abc\\.localhost:${port}/\\?k=once`));
});

test('a broken rule about a whole file is printed without a line', async (t) => {
  const events = [event(1, 'violation', { rule: 'Keep it', path: 'package.json', line: 0, text: '' }), event(2, 'state', { state: 'done' })];
  const { cli } = await open(t, (key) => start[key] ?? (key.endsWith('/events') ? events : report('done')));
  const { code, output } = await cli(['run', 'x']);
  assert.equal(code, 0, output);
  assert.match(output, /breaks "Keep it" at package\.json\r?\n/);
});

test('Ctrl+C stops the run, also while a question is open', async (t) => {
  let stopped = false;
  const ask = { askId: 'q1', runId: 'r1', kind: 'question', text: 'Which one?' };
  const { cli, calls } = await open(t, (key) => {
    if (key === 'POST /api/runs/r1/stop') return void (stopped = true);
    if (key === 'GET /api/asks') return stopped ? [] : [ask];
    return start[key] ?? (key.endsWith('/events') ? [event(1, 'state', { state: stopped ? 'stopped' : 'waiting' })] : report('stopped'));
  });
  let sent = false;
  const { code, output } = await cli(['run', 'x'], { terminal: true, onOutput: (all, write) => {
    if (sent || !all.includes('Which one?')) return;
    sent = true;
    write('\x03');
  } });
  assert.ok(stopped, output);
  assert.equal(code, 1, output);
  assert.ok(!calls.some((c) => c.startsWith('POST /api/asks')), 'no answer is made up');
});

test('the keyboard is left alone while no question is open, so Ctrl+C reaches the run', async (t) => {
  const { cli } = await open(t, (key) => start[key] ?? (key.endsWith('/events') ? [event(1, 'state', { state: 'done' })] : report('done')));
  const { code, output } = await cli(['run', 'x'], { terminal: true });
  assert.equal(code, 0, output);
  assert.doesNotMatch(output, /<raw>/);
});
