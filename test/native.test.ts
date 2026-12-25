import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { anthropicProvider } from '../src/engines/anthropic.ts';
import { nativeEngine, ProviderError, type Provider, type Reply } from '../src/engines/native.ts';
import type { EngineContext } from '../src/types.ts';
import { fakeContext, tempDir } from './engine-helper.ts';

type Turn = Partial<Reply> | Error | ((messages: any[]) => Partial<Reply>);

/** Answers each request with the next turn, and keeps what it was sent. */
function fakeProvider(turns: Turn[], contextWindow = 100_000) {
  const sent: any[][] = [];
  const provider: Provider = {
    contextWindow,
    priced: true,
    async call({ messages, usage }) {
      sent.push(structuredClone(messages));
      let turn = turns.shift();
      if (!turn) throw new Error('The test has no more replies.');
      if (turn instanceof Error) throw turn;
      if (typeof turn === 'function') turn = turn(messages);
      usage({ model: 'fake', purpose: 'work', input: 1, cacheRead: 0, cacheWrite: 0, output: 1, priced: 'none' });
      const calls = turn.calls ?? [];
      return { texts: [], thinking: [], stop: calls.length ? 'tools' : 'end', context: 10, message: { role: 'assistant', calls: calls.map((c) => c.callId) }, ...turn, calls };
    },
    user: (text) => ({ role: 'user', text }),
    results: (outcomes, more) => [{ role: 'user', outcomes, more }],
    open: (messages) => (messages.at(-1) as any)?.calls ?? [],
  };
  return { provider, sent };
}

const call = (callId: string, name: string, input: Record<string, unknown>) => ({ callId, name, input });
const say = (text: string): Partial<Reply> => ({ texts: [text] });

function setup(t: TestContext, turns: Turn[], over: Partial<EngineContext> = {}, window?: number) {
  const dir = tempDir(t);
  const f = fakeContext(dir, over);
  const p = fakeProvider(turns, window);
  return { ...f, ...p, dir, run: () => nativeEngine(p.provider, 1).run(f.ctx) };
}

test('a refused call reaches the model as an error and is not run', async (t) => {
  const { run, sent, dir, order } = setup(t, [{ calls: [call('1', 'write_file', { path: 'a.txt', content: 'x' })] }, say('ok')], {
    gate: async () => ({ allow: false, reason: 'Blackwall refused this: a.txt is off limits' }),
  });
  assert.deepEqual(await run(), { status: 'end' });
  assert.deepEqual(sent[1].at(-1).outcomes, [{ callId: '1', ok: false, output: 'Blackwall refused this: a.txt is off limits' }]);
  assert.throws(() => readFileSync(join(dir, 'a.txt')));
  assert.ok(!order.includes('afterTool'));
});

test('an edit of a file that someone changed in between is refused', async (t) => {
  const s = setup(t, [
    { calls: [call('1', 'read_file', { path: 'a.txt' })] },
    () => {
      writeFileSync(join(s.dir, 'a.txt'), 'the person was here');
      return { calls: [call('2', 'edit_file', { path: 'a.txt', old_text: 'old', new_text: 'new' })] };
    },
    say('ok'),
  ]);
  writeFileSync(join(s.dir, 'a.txt'), 'old');
  assert.equal((await s.run()).status, 'end');
  assert.match(s.sent[2].at(-1).outcomes[0].output, /changed since you read it/);
  assert.equal(readFileSync(join(s.dir, 'a.txt'), 'utf8'), 'the person was here');
});

test('calls cut off at the length limit are not run, and three cuts in a row stop the run', async (t) => {
  const cut: Turn = { stop: 'length', calls: [call('1', 'write_file', { path: 'a.txt', content: 'hal' })] };
  const one = setup(t, [cut, say('ok')]);
  assert.equal((await one.run()).status, 'end');
  assert.match(one.sent[1].at(-1).outcomes[0].output, /cut off/);
  assert.throws(() => readFileSync(join(one.dir, 'a.txt')));
  assert.ok(!one.order.includes('gate'));
  const three = setup(t, [cut, { stop: 'length' }, { stop: 'length', texts: ['half an ans'] }]);
  assert.match((await three.run()).message!, /three times/);
  assert.ok(!three.sent[2].some((m) => m.role === 'assistant' && !m.calls.length), 'an empty message is not kept');
});

test('a broken stream is asked for again, then is an error and never a clean end', async (t) => {
  const broken = () => new ProviderError('The stream broke.', { retry: true });
  const once = setup(t, [broken(), say('ok')]);
  assert.equal((await once.run()).status, 'end');
  assert.deepEqual(once.sent[0], once.sent[1]);
  assert.deepEqual(await setup(t, [broken(), broken(), broken()]).run(), { status: 'error', message: 'The stream broke.' });
  assert.deepEqual(await setup(t, [new ProviderError('Full up.', { kind: 'limit', resetsAt: 5 })]).run(), { status: 'limit', message: 'Full up.', resetsAt: 5 });
});

test('a full window starts again from the brief, and history before that is only added to', async (t) => {
  const { run, sent, wire } = setup(t, [
    { calls: [call('1', 'recall', { query: 'a' })] },
    { calls: [call('2', 'recall', { query: 'b' })], context: 85_000 },
    say('ok'),
  ]);
  assert.equal((await run()).status, 'end');
  assert.deepEqual(sent[1].slice(0, sent[0].length), sent[0]);
  assert.equal(sent[2].length, 2);
  assert.match(sent[2][1].text, /^THE BRIEF\n\n## Now\nGo on/);
  assert.equal(wire().length, 3);
});

test('a provider that says the window is full gets the brief with the prompt; twice in a row is an error', async (t) => {
  const full = () => new ProviderError('too long', { kind: 'full' });
  const one = setup(t, [full(), say('ok')]);
  assert.equal((await one.run()).status, 'end');
  assert.match(one.sent[1][1].text, /THE BRIEF[\s\S]*Do it\./);
  assert.match((await setup(t, [full(), full()]).run()).message!, /too small/);
});

test('a used-up limit stops before the next model call', async (t) => {
  let left = 5;
  const { run, sent } = setup(t, [() => ((left = 0), { calls: [call('1', 'recall', { query: 'a' })] })], { remaining: () => ({ tokens: left }) });
  assert.equal((await run()).status, 'budget');
  assert.equal(sent.length, 1);
});

test('stopping during a shell command kills it, and the history stays valid for the next turn', async (t) => {
  const s = setup(t, [{ calls: [call('1', 'shell', { command: 'echo started > s.txt; sleep 30' }), call('2', 'shell', { command: 'echo no > n.txt' })] }, say('ok')]);
  setTimeout(() => s.abort.abort(), 1500);
  const began = Date.now();
  assert.equal((await s.run()).status, 'aborted');
  assert.ok(Date.now() - began < 15_000);
  assert.ok(readFileSync(join(s.dir, 's.txt')));
  assert.throws(() => readFileSync(join(s.dir, 'n.txt')));
  const last = s.wire().at(-1) as any;
  assert.deepEqual(last.outcomes.map((o: any) => [o.callId, o.ok]), [['1', false], ['2', false]]);
});

test('a history that ends in open calls is closed before the next request', async (t) => {
  const { run, sent, ctx } = setup(t, [say('ok')]);
  ctx.wire.append({ role: 'system', content: 'Old rules.' });
  ctx.wire.append({ role: 'assistant', calls: ['7'] });
  assert.equal((await run()).status, 'end');
  assert.equal(sent[0][0].content, 'Old rules.');
  assert.deepEqual(sent[0].slice(2).map((m) => m.outcomes?.[0].callId ?? m.text), ['7', 'Do it.']);
});

test('messages from the person go in with the next results', async (t) => {
  const queued = ['use tabs'];
  const { run, sent } = setup(t, [{ calls: [call('1', 'recall', { query: 'a' })] }, say('ok')], { takeSteer: () => queued.splice(0) });
  await run();
  assert.match(sent[1].at(-1).more[0], /use tabs/);
});

test('the same failing call three times in a row stops the run', async (t) => {
  const bad = (id: string): Turn => ({ calls: [call(id, 'read_file', { path: 'none.txt' })] });
  const { run, sent } = setup(t, [bad('1'), bad('2'), bad('3'), say('never')]);
  const r = await run();
  assert.equal(r.status, 'error');
  assert.match(r.message!, /three times in a row \(read_file\)/);
  assert.equal(sent.length, 3);
});

test('read-only calls run together, the others in order, and results keep their order', async (t) => {
  let running = 0;
  let most = 0;
  const { run, sent } = setup(t, [
    { calls: [call('1', 'recall', { query: 'a' }), call('2', 'recall', { query: 'b' }), call('3', 'write_file', { path: 'a', content: '' }), call('4', 'write_file', { path: 'b', content: '' })] },
    say('ok'),
  ], {
    gate: async (c) => {
      most = Math.max(most, ++running);
      if (c.name === 'write_file') assert.equal(running, 1);
      await new Promise((r) => setTimeout(r, c.callId === '1' ? 30 : 5));
      running--;
      return { allow: true, reason: '' };
    },
  });
  assert.equal((await run()).status, 'end');
  assert.equal(most, 2);
  assert.deepEqual(sent[1].at(-1).outcomes.map((o: any) => o.callId), ['1', '2', '3', '4']);
});

test('the Anthropic provider: request, tool use, usage, and a stream that breaks off', async (t) => {
  const bodies: any[] = [];
  let whole = true;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    bodies.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events: any[] = [
      { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Hm.' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'recall', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"a"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 50 } },
      { type: 'message_stop' },
    ];
    for (const e of whole ? events : events.slice(0, 5)) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  process.env.BLACKWALL_TEST_KEY = 'k';
  t.after(() => delete process.env.BLACKWALL_TEST_KEY);
  const provider = anthropicProvider({ id: 'a', kind: 'anthropic', label: 'A', effort: 'high', apiKeyEnv: 'BLACKWALL_TEST_KEY', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const used: any[] = [];
  const ask = (messages: unknown[]) => provider.call({ messages, tools: [], signal: new AbortController().signal, delta: () => {}, usage: (u) => used.push(u) });
  const history: unknown[] = [{ role: 'system', content: 'S' }, provider.user('Hi')];
  const reply = await ask(history);
  assert.equal(reply.stop, 'tools');
  assert.deepEqual(reply.calls, [{ callId: 'toolu_1', name: 'recall', input: { query: 'a' } }]);
  assert.deepEqual(reply.thinking, ['Hm.']);
  assert.equal(reply.context, 1150);
  assert.ok(Math.abs(used[0].usd - (100 * 4 + 1000 * 0.2 + 50 * 20) / 1e6) < 1e-12);
  assert.deepEqual([bodies[0].system, bodies[0].model, bodies[0].thinking.type, bodies[0].output_config.effort, bodies[0].messages.length], ['S', 'claude-opus-5-6', 'adaptive', 'high', 1]);
  // saved and loaded again, the thinking block goes back unchanged
  const saved = JSON.parse(JSON.stringify(reply.message));
  assert.deepEqual(provider.open([...history, saved]), ['toolu_1']);
  await ask([...history, saved, ...provider.results([{ callId: 'toolu_1', ok: false, output: 'no' }], ['more'])]);
  assert.deepEqual(bodies[1].messages[1].content[0], { type: 'thinking', thinking: 'Hm.', signature: 'SIG' });
  assert.equal(bodies[1].messages[2].content[0].is_error, true);
  whole = false;
  await assert.rejects(ask(history), (e: ProviderError) => e instanceof ProviderError && e.retry);
  assert.equal(used.at(-1).input, 100, 'a broken stream is counted as far as it got');
});
