import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { localModels } from '../src/engines/index.ts';
import { nativeEngine, type ProviderError } from '../src/engines/native.ts';
import { openaiProvider } from '../src/engines/openai.ts';
import type { EngineConfig, ModelCall } from '../src/types.ts';
import { fakeContext, tempDir } from './engine-helper.ts';

async function serve(t: TestContext, answer: (res: ServerResponse, n: number) => void) {
  const requests: { url: string; auth?: string; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    requests.push({ url: req.url!, auth: req.headers.authorization, body: body && JSON.parse(body) });
    answer(res, requests.length);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const delta = (d: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason }] });
const stream = (res: ServerResponse, chunks: object[], done = true) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join('') + (done ? 'data: [DONE]' : ''));
};
const config = (baseUrl: string, more: Partial<EngineConfig> = {}): EngineConfig => ({ id: 'o', kind: 'openai', label: 'O', model: 'm', baseUrl, ...more });

function ask(c: EngineConfig) {
  const used: ModelCall[] = [];
  const deltas: string[] = [];
  const reply = openaiProvider(c).call({ messages: [{ role: 'user', content: 'hi' }], tools: [], signal: new AbortController().signal, delta: (kind, text) => deltas.push(`${kind}:${text}`), usage: (u) => used.push(u) });
  return { reply, used, deltas };
}

test('a whole run: tool call in fragments, result, answer, usage and price', async (t) => {
  const { requests, baseUrl } = await serve(t, (res, n) =>
    n === 1
      ? stream(res, [
          delta({ role: 'assistant', reasoning: 'hm' }), delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'recall', arguments: '{"que' } }] }),
          delta({ tool_calls: [{ index: 0, function: { arguments: 'ry":"ü"}' } }] }), delta({}, 'tool_calls'),
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60 } } },
        ])
      : stream(res, [delta({ content: 'All ' }), delta({ content: 'done.' }), delta({}, 'stop')]),
  );
  const f = fakeContext(tempDir(t));
  const r = await nativeEngine(openaiProvider(config(baseUrl, { price: { input: 1, output: 10, cacheRead: 0.5 } }))).run(f.ctx);
  assert.deepEqual(r, { status: 'end' });
  assert.deepEqual(f.all('text').map((e) => e.text), ['All done.']);
  assert.deepEqual(f.all('thinking').map((e) => e.text), ['hm']);
  const { usd, ...row } = f.all('usage')[0].call;
  assert.deepEqual(row, { model: 'm', purpose: 'work', input: 40, cacheRead: 60, cacheWrite: 0, output: 10, priced: 'estimated' });
  assert.ok(Math.abs(usd! - 170e-6) < 1e-12);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].body.tools.length, 7);
  assert.deepEqual(requests[1].body.messages.map((m: any) => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.deepEqual(requests[1].body.messages[3], { role: 'tool', tool_call_id: 'c1', content: 'recalled ü' });
  assert.ok(f.all('usage')[1].call.input > 0, 'a server that does not count is estimated');
});

test('a stream without a finish reason is an error', async (t) => {
  const { baseUrl } = await serve(t, (res) => stream(res, [delta({ content: 'half an ans' })], false));
  const { reply, used } = ask(config(baseUrl));
  await assert.rejects(reply, (e: ProviderError) => e.retry && /without a finish reason/.test(e.message));
  assert.equal(used.length, 1);
  const f = fakeContext(tempDir(t));
  assert.equal((await nativeEngine(openaiProvider(config(baseUrl)), 1).run(f.ctx)).status, 'error');
});

test('several calls that all have index 0, whole arguments as an object, and broken arguments', async (t) => {
  const { baseUrl } = await serve(t, (res) =>
    stream(res, [
      delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'recall', arguments: { query: 'x' } } }] }),
      delta({ tool_calls: [{ index: 0, id: 'b', function: { name: 'shell', arguments: '{"command": "rm' } }] }), delta({}, 'stop'),
    ]),
  );
  const { calls, stop, message } = await ask(config(baseUrl)).reply;
  assert.equal(stop, 'tools');
  assert.deepEqual(calls[0], { callId: 'a', name: 'recall', input: { query: 'x' } });
  assert.match(calls[1].invalid!, /not a valid JSON object/);
  assert.equal((message as any).tool_calls[1].function.arguments, '{}');
  assert.deepEqual(openaiProvider(config('')).open([message, { role: 'tool', tool_call_id: 'a', content: '' }]), ['b']);
});

test('a cut-off answer, errors in and before the stream, and nobody at the address', async (t) => {
  const kind = async (answer: (res: ServerResponse) => void) => ask(config((await serve(t, answer)).baseUrl)).reply.then((r) => r.stop, (e: ProviderError) => `${e.kind} ${e.retry}`);
  const error = (status: number, message: string, headers = {}) => (res: ServerResponse) => void res.writeHead(status, headers).end(JSON.stringify({ error: { message } }));
  assert.equal(await kind((res) => stream(res, [delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'shell', arguments: '{"comm' } }] }), delta({}, 'length')])), 'length');
  assert.equal(await kind((res) => stream(res, [{ error: { message: 'crashed' } }])), 'error false');
  assert.equal(await kind(error(400, "This model's maximum context length is 4096 tokens")), 'full false');
  assert.equal(await kind(error(500, 'oops')), 'error true');
  assert.equal(await kind(error(429, 'slow down', { 'retry-after': '3600' })), 'limit false');
  assert.equal(await kind(error(429, 'slow down', { 'retry-after': '2' })), 'limit true');
  await assert.rejects(ask(config('http://127.0.0.1:9/v1')).reply, /Nothing answers at|failed/);
});

test('the key comes from the named variable, and a missing one is said', async (t) => {
  const { requests, baseUrl } = await serve(t, (res) => stream(res, [delta({ content: 'x' }, 'stop')]));
  const c = config(baseUrl, { apiKeyEnv: 'BLACKWALL_TEST_OPENAI' });
  await assert.rejects(ask(c).reply, /set BLACKWALL_TEST_OPENAI/);
  process.env.BLACKWALL_TEST_OPENAI = 'k1';
  t.after(() => delete process.env.BLACKWALL_TEST_OPENAI);
  await ask(c).reply;
  assert.equal(requests[0].auth, 'Bearer k1');
});

test('local models are listed; no server means none', async (t) => {
  const { baseUrl } = await serve(t, (res) => void res.end(JSON.stringify({ data: [{ id: 'qwen:8b' }, { id: 'nomic-embed-text' }] })));
  assert.deepEqual(await localModels('ollama', 'Ollama', baseUrl), [{ id: 'ollama:qwen:8b', kind: 'openai', label: 'Ollama: qwen:8b', model: 'qwen:8b', baseUrl }]);
  assert.deepEqual(await localModels('x', 'X', 'http://127.0.0.1:9/v1'), []);
});
