import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claudeEngine } from '../src/engines/claude.ts';
import type { EngineContext } from '../src/types.ts';
import { fakeCli, fakeContext, heartbeat, tempDir } from './engine-helper.ts';

const recorded = readFileSync(new URL('./fixtures/claude-edit.jsonl', import.meta.url), 'utf8').trim().split('\n');
const result = JSON.parse(recorded.at(-1)!);
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

function setup(t: TestContext, lines: string[], o: Parameters<typeof fakeCli>[2] = {}, over: Partial<EngineContext> = {}) {
  const dir = tempDir(t);
  const f = fakeContext(dir, { gate: () => assert.fail('the hooks do this'), afterTool: () => assert.fail('the hooks do this'), ...over });
  const { cli, seen } = fakeCli(dir, lines, o);
  return { ...f, dir, run: () => claudeEngine(cli).run(f.ctx), seen: () => JSON.parse(readFileSync(seen, 'utf8')) };
}
const ending = (change: object) => [...recorded.slice(0, -1), JSON.stringify({ ...result, ...change })];

test('the recorded stream: tools, results, text, quota, and each message counted once', async (t) => {
  const { run, all, wire } = setup(t, recorded);
  assert.deepEqual(await run(), { status: 'end' });
  assert.deepEqual(all('tool').map((e) => e.call.name), ['Read', 'Edit', 'Bash']);
  assert.deepEqual(all('tool_result').map((e) => [e.callId, e.ok]), all('tool').map((e) => [e.call.callId, true]));
  assert.equal(all('tool_result')[2].output, '5');
  assert.deepEqual(all('text').map((e) => e.text), [result.result]);
  assert.equal(all('delta').map((e) => e.text).join(''), result.result);
  assert.equal(all('session')[0].sessionId, result.session_id);
  assert.deepEqual(all('quota')[0], { type: 'quota', window: 'five_hour', used: 0.8, resetsAt: 1767258000_000 });
  const rows = all('usage').map((e) => e.call);
  assert.equal(rows.length, 4); // three messages and the correction
  const sum = (k: 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'usd') => rows.reduce((n, r) => n + (r[k] ?? 0), 0);
  assert.deepEqual([sum('input'), sum('output'), sum('cacheRead'), sum('cacheWrite')], [6, 440, 26645, 5385]);
  close(sum('usd'), result.total_cost_usd);
  close(rows[3].usd!, 0); // the price list agrees with what Claude Code reported
  assert.equal(wire().length, 1);
});

test('the command line, the prompt on stdin, and a settings file that is gone afterwards', async (t) => {
  process.env.CLAUDECODE = '1';
  t.after(() => delete process.env.CLAUDECODE);
  const { run, seen } = setup(t, recorded, {}, { remaining: () => ({ usd: 1.5 }), sessionId: 'old', engine: { id: 'c', kind: 'claude', label: 'C', model: 'opus', effort: 'high' }, prompt: 'Grüße "x"\n--help' });
  await run();
  const { args, stdin, settings, system, nested } = seen();
  assert.equal(stdin, 'Grüße "x"\n--help');
  assert.equal(system, 'House rules.');
  assert.equal(nested, undefined);
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual(['--model', '--effort', '--max-budget-usd', '--resume', '--permission-prompts', '--setting-sources'].map(after), ['opus', 'high', '1.5', 'old', 'none', 'project']);
  assert.equal(after('--tools'), 'Bash,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch');
  const hook = { type: 'http', url: 'http://127.0.0.1:1/hook/r1', headers: { 'x-blackwall': 'tok-1' }, timeout: 86400, onFailure: 'block' };
  assert.deepEqual(JSON.parse(settings), { disableAllHooks: false, hooks: { PreToolUse: [{ hooks: [hook] }], PostToolUse: [{ hooks: [hook] }] } });
  assert.ok(!existsSync(after('--settings')));
});

test('a resumed session reports only what this turn cost', async (t) => {
  const { run, all, ctx } = setup(t, ending({ total_cost_usd: 0.5 }));
  ctx.wire.append({ claudeSession: result.session_id, totalUsd: 0.4 });
  await run();
  close(all('usage').reduce((n, e) => n + (e.call.usd ?? 0), 0), 0.1);
  // a turn that was cut short is remembered by its estimate, so the next one does not pay for it twice
  const cut = setup(t, recorded.slice(0, -1));
  cut.ctx.wire.append({ claudeSession: result.session_id, totalUsd: 0.4 });
  await cut.run();
  close((cut.wire().at(-1) as any).totalUsd, 0.4 + result.total_cost_usd);
});

test('limits, budget and errors get their own status', async (t) => {
  const failed = { is_error: true, result: "You've hit your session limit · resets 4pm" };
  const rejected = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1798100400, rateLimitType: 'five_hour' } });
  const status = async (lines: string[], o = {}) => setup(t, lines, o).run();
  assert.deepEqual(await status([...recorded.slice(0, -1), rejected, JSON.stringify({ ...result, ...failed })], { exit: 1 }), { status: 'limit', message: failed.result, resetsAt: 1798100400_000 });
  assert.equal((await status(ending({ is_error: true, api_error_status: 429, result: 'Too many' }), { exit: 1 })).status, 'limit');
  assert.equal((await status(ending({ is_error: true, subtype: 'error_max_budget_usd', result: undefined }), { exit: 1 })).status, 'budget');
  assert.deepEqual(await status(ending({ is_error: true, subtype: 'error_during_execution', result: undefined, errors: ['It broke.'] }), { exit: 1 }), { status: 'error', message: 'Claude Code stopped with an error: It broke.' });
});

test('no result line, a non-zero exit, or a CLI that cannot start is an error with its last words', async (t) => {
  const none = await setup(t, recorded.slice(0, -1), { stderr: 'boom\n' }).run();
  assert.equal(none.status, 'error');
  assert.match(none.message!, /without a result[\s\S]*boom/);
  const bad = await setup(t, recorded, { exit: 3, stderr: 'late trouble' }).run();
  assert.match(bad.message!, /exit code 3[\s\S]*late trouble/);
  const text = await setup(t, ['error: unknown option'], { exit: 1 }).run();
  assert.match(text.message!, /unknown option/);
  const { ctx } = fakeContext(tempDir(t));
  assert.equal((await claudeEngine({ file: 'no-such-program-here', args: [] }).run(ctx)).status, 'error');
});

test('stopping kills the whole process tree', async (t) => {
  const s = setup(t, recorded.slice(0, 3));
  const beat = join(s.dir, 'beat');
  const { cli } = fakeCli(s.dir, recorded.slice(0, 3), { after: heartbeat(beat) });
  const ended = claudeEngine(cli).run(s.ctx);
  const until = Date.now() + 15_000;
  while (!existsSync(beat) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  s.abort.abort();
  assert.equal((await ended).status, 'aborted');
  const size = statSync(beat).size;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(statSync(beat).size, size);
  assert.ok(s.all('usage').length === 1, 'what was started is still counted');
});
