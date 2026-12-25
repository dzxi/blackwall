import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { answerMcp, connectMcp, LEGACY, MODERN } from '../src/mcp.ts';
import { tempDir } from './engine-helper.ts';

/** A server over stdio whose answers are written as code: `on(m)` gets a message and returns a result, an error or nothing. */
function stdioServer(t: TestContext, on: string, before = '') {
  const file = join(tempDir(t), 'server.mjs');
  writeFileSync(file, `import { createInterface } from 'node:readline';
${before}
const on = ${on};
createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); const r = on(m); if (r && m.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...r })); });`);
  return { name: 's', type: 'stdio' as const, command: 'node', args: [file] };
}
const TOOLS = `{ result: { resultType: 'complete', tools: [{ name: 'echo', description: 'Says it back', inputSchema: { type: 'object' } }] } }`;

test('a modern server is used without a handshake, and every request says its version', async (t) => {
  const s = await connectMcp(stdioServer(t, `(m) => m.method === 'server/discover' ? { result: { supportedVersions: ['${MODERN}'], capabilities: { tools: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'New', version: '2' } } } }
    : m.method === 'tools/list' ? ${TOOLS}
    : m.method === 'tools/call' ? { result: { content: [{ type: 'text', text: JSON.stringify([m.params.arguments, m.params._meta['io.modelcontextprotocol/protocolVersion']]) }] } }
    : { error: { code: 1, message: 'unexpected ' + m.method } }`));
  t.after(() => s.close());
  assert.deepEqual([s.era, s.title, s.tools.map((x) => x.name)], ['modern', 'New 2', ['echo']]);
  assert.deepEqual(await s.call('echo', { a: 1 }), { ok: true, output: `[{"a":1},"${MODERN}"]` });
});

const OLD = `(m) => m.method === 'initialize' ? (hello = true, { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Old' } } })
  : !hello ? { error: { code: -32601, message: 'Method not found' } }
  : m.method === 'tools/list' ? (m.params.cursor ? { result: { tools: [{ name: 'two' }] } } : { result: { tools: [{ name: 'one' }], nextCursor: 'x' } })
  : m.method === 'tools/call' ? { result: { content: [{ type: 'text', text: 'no such thing' }, { type: 'image', mimeType: 'image/png', data: 'AA' }], isError: true } } : undefined`;

test('an older server gets the handshake it knows, and its list is read to the end', async (t) => {
  const s = await connectMcp(stdioServer(t, OLD, 'let hello = false;'));
  t.after(() => s.close());
  assert.deepEqual([s.era, s.title, s.tools.map((x) => x.name)], ['legacy', 'Old', ['one', 'two']]);
  assert.deepEqual(await s.call('one', {}), { ok: false, output: 'no such thing\n[image, image/png, not shown]' });
});

test('an older server that never answers an unknown question, or ends over it, still connects', async (t) => {
  const silent = await connectMcp(stdioServer(t, OLD.replace("{ error: { code: -32601, message: 'Method not found' } }", 'undefined'), 'let hello = false;'));
  silent.close();
  const touchy = await connectMcp(stdioServer(t, OLD.replace("{ error: { code: -32601, message: 'Method not found' } }", 'process.exit(3)'), 'let hello = false;'));
  touchy.close();
  assert.deepEqual([silent.era, touchy.era], ['legacy', 'legacy']);
});

test('a server that cannot start, ends early or stays silent says so in words', async (t) => {
  await assert.rejects(connectMcp({ name: 'x', type: 'stdio', command: 'no-such-program-here' }), /could not be started/);
  await assert.rejects(connectMcp(stdioServer(t, '() => undefined', "console.error('needs a key'); process.exit(4);")), /exit code 4.*needs a key/s);
  await assert.rejects(connectMcp(stdioServer(t, '() => undefined'), 3500), /did not answer within/);
});

test('keys in the environment do not reach a server unless its settings name them', async (t) => {
  process.env.BW_TEST_SECRET = 'hunter2';
  t.after(() => delete process.env.BW_TEST_SECRET);
  const show = OLD.replace(/text: 'no such thing'/, "text: String(process.env.BW_TEST_SECRET) + ' ' + String(process.env.GIVEN)").replace(', { type: \'image\', mimeType: \'image/png\', data: \'AA\' }', '');
  const s = await connectMcp({ ...stdioServer(t, show, 'let hello = false;'), env: { GIVEN: 'yes' } });
  t.after(() => s.close());
  assert.equal((await s.call('one', {})).output, 'undefined yes');
});

async function httpServer(t: TestContext, on: (m: any, req: IncomingMessage, res: ServerResponse) => object | undefined) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const m = JSON.parse(body);
    const r = on(m, req, res);
    if (res.writableEnded) return;
    if (!r) return void res.writeHead(202).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...r }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
}

test('over HTTP, answers come as JSON or as a stream, with the headers each version asks for', async (t) => {
  const seen: unknown[] = [];
  const url = await httpServer(t, (m, req, res) => {
    seen.push([m.method, req.headers['mcp-protocol-version'], req.headers['mcp-method'], req.headers['mcp-name'], req.headers['x-key']]);
    if (m.method === 'server/discover') return { result: { supportedVersions: [MODERN], capabilities: { tools: {} } } };
    if (m.method === 'tools/list') return { result: { tools: [{ name: 'a' }] } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'streamed' }] } })}\n\n`);
    return undefined;
  });
  const s = await connectMcp({ name: 'h', type: 'http', url, headers: { 'x-key': 'k' } });
  assert.deepEqual(await s.call('a', {}), { ok: true, output: 'streamed' });
  assert.deepEqual(seen, [['server/discover', MODERN, 'server/discover', undefined, 'k'], ['tools/list', MODERN, 'tools/list', undefined, 'k'], ['tools/call', MODERN, 'tools/call', 'a', 'k']]);
});

test('an older HTTP server keeps its session', async (t) => {
  const sessions: unknown[] = [];
  const url = await httpServer(t, (m, req, res) => {
    sessions.push(req.headers['mcp-session-id']);
    if (m.method === 'initialize') return res.setHeader('mcp-session-id', 'S1'), { result: { protocolVersion: LEGACY, capabilities: { tools: {} }, serverInfo: {} } };
    if (m.method === 'server/discover') return void res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'No session' } })) as undefined;
    return m.method === 'tools/list' ? { result: { tools: [] } } : undefined;
  });
  assert.equal((await connectMcp({ name: 'h', type: 'http', url })).era, 'legacy');
  assert.deepEqual(sessions, [undefined, undefined, 'S1', 'S1']);
});

test('a key never travels unencrypted or along a redirect, and a sign-in is named', async (t) => {
  await assert.rejects(connectMcp({ name: 'x', type: 'http', url: 'http://example.com/mcp' }), /not encrypted/);
  let reached = false;
  const target = await httpServer(t, () => ((reached = true), { result: {} }));
  const url = await httpServer(t, (_m, _q, res) => void res.writeHead(307, { location: target }).end() as undefined);
  await assert.rejects(connectMcp({ name: 'x', type: 'http', url, headers: { authorization: 'Bearer secret' } }));
  assert.equal(reached, false);
  const locked = await httpServer(t, (_m, _q, res) => void res.writeHead(401).end() as undefined);
  await assert.rejects(connectMcp({ name: 'x', type: 'http', url: locked }), /wants you to sign in/);
});

test('our own server answers old and new clients, and nothing for a notification', async () => {
  const tools = [{ name: 'a', description: 'A', schema: { type: 'object' } }];
  const ask = (m: object) => answerMcp(m, tools, async (name, input) => ({ ok: name === 'a', output: JSON.stringify(input) })) as Promise<any>;
  assert.equal((await ask({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).result.protocolVersion, '2025-06-18');
  assert.deepEqual((await ask({ id: 1, method: 'server/discover' })).result.supportedVersions, [MODERN]);
  assert.equal((await ask({ id: 2, method: 'tools/list' })).result.tools[0].inputSchema.type, 'object');
  assert.deepEqual((await ask({ id: 3, method: 'tools/call', params: { name: 'a', arguments: { x: 1 } } })).result.content, [{ type: 'text', text: '{"x":1}' }]);
  assert.equal((await ask({ id: 4, method: 'tools/call', params: { name: 'b' } })).result.isError, true);
  assert.equal((await ask({ id: 5, method: 'resources/list' })).error.code, -32601);
  assert.equal(await ask({ method: 'notifications/initialized' }), undefined);
});
