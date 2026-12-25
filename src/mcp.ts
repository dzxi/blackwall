// MCP, both ends. As a client: servers over stdio and streamable HTTP, in the stateless protocol of 2026-07-28 and, for older
// servers, with the handshake it replaced. As a server: the one address where Claude Code and Codex reach the tools of a run.
import { setTimeout as sleep } from 'node:timers/promises';
import { findProgram, killTree, safeEnv, start } from './proc.ts';

export const MODERN = '2026-07-28';
export const LEGACY = '2025-11-25';
const OLDER = [LEGACY, '2025-06-18', '2025-03-26', '2024-11-05'];
/** An older server may never answer a question it does not know, so its greeting goes out after this long. */
const PROBE_MS = 2500;
const LIMIT = 32 * 1024 * 1024;

export interface ServerSpec {
  name: string;
  type: 'stdio' | 'http';
  command?: string;
  args?: string[];
  /** added to the few variables every such program gets */
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServer {
  name: string;
  era: 'modern' | 'legacy';
  /** what the server calls itself; shown, never trusted */
  title: string;
  tools: McpTool[];
  call(tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; output: string }>;
  close(): void;
}

class RpcError extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

interface Wire {
  ask(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<any>;
  tell(method: string, params?: object): Promise<void>;
  /** what every later request must say, once the version is known */
  speak(era: 'modern' | 'legacy', version: string): void;
  close(): void;
  readonly gone: boolean;
}

const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

function stdio(spec: ServerSpec): Wire {
  const program = findProgram(spec.command!, spec.args);
  const child = start(program.file, program.args, { cwd: spec.cwd, env: safeEnv(spec.env), stdio: ['pipe', 'pipe', 'pipe'], ...program.options });
  const open = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>();
  let id = 0;
  let rest = '';
  let errors = '';
  let gone = false;
  const end = (why: string) => {
    if (gone) return;
    gone = true;
    for (const { fail } of open.values()) fail(new Error(why));
    open.clear();
  };
  const send = (message: object) => void child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const take = (line: string) => {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return; // some servers print a greeting; it is not for us
    }
    if (m.method !== undefined) {
      // The server asks us. It may check that we are here, and nothing else.
      if (m.id !== undefined) send(m.method === 'ping' ? { id: m.id, result: {} } : { id: m.id, error: { code: -32601, message: 'Blackwall does not offer this.' } });
      return;
    }
    const waiting = open.get(m.id);
    if (!waiting) return;
    open.delete(m.id);
    if (m.error) waiting.fail(new RpcError(String(m.error.message ?? 'The server refused.'), Number(m.error.code)));
    else waiting.done(m.result);
  };
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()!;
    if (rest.length > LIMIT) {
      end('The server sent a message of more than 32 MB.');
      killTree(child);
    }
    for (const l of lines) if (l.trim()) take(l);
  });
  child.stderr!.setEncoding('utf8').on('data', (t: string) => (errors = (errors + t).slice(-2000)));
  child.stdin!.on('error', () => {}); // it ended; 'close' tells why
  child.on('error', (e) => end(`${spec.command} could not be started: ${e.message}`));
  child.on('close', (code) => end(`The server ended${code ? ` with exit code ${code}` : ''}.${errors.trim() ? ` It said: ${errors.trim().split(/\r?\n/).slice(-3).join(' ')}` : ''}`));
  let meta: object | undefined;
  return {
    get gone() {
      return gone;
    },
    speak: (era, version) => (meta = era === 'modern' ? metaFor(version) : undefined),
    ask(method, params, timeoutMs, signal) {
      return new Promise((done, fail) => {
        if (gone) return fail(new Error('The server is not running.'));
        const mine = ++id;
        const over = (e: Error) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', stop);
          open.delete(mine);
          fail(e);
        };
        const stop = () => {
          send({ method: 'notifications/cancelled', params: { requestId: mine, reason: 'The run was stopped.' } });
          over(new Error('The run was stopped.'));
        };
        const timer = setTimeout(() => over(new Error(`The server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
        open.set(mine, {
          done: (v) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
            done(v);
          },
          fail: over,
        });
        if (signal?.aborted) return stop();
        signal?.addEventListener('abort', stop, { once: true });
        send({ id: mine, method, params: { ...params, ...(meta && !('_meta' in params) && { _meta: meta }) } });
      });
    },
    tell: async (method, params = {}) => send({ method, params }),
    close() {
      if (gone) return;
      child.stdin!.end();
      setTimeout(() => killTree(child), 800).unref();
    },
  };
}

function http(spec: ServerSpec): Wire {
  const url = new URL(spec.url!);
  if (url.protocol !== 'https:' && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)) throw new Error(`${spec.url} is not encrypted. Only https works, except on this computer.`);
  let id = 0;
  let session: string | undefined;
  let spoken: { era: 'modern' | 'legacy'; version: string } | undefined;
  const post = async (message: any, signal: AbortSignal): Promise<any> => {
    const modern = message.method === 'server/discover' || spoken?.era === 'modern';
    const version = spoken?.version ?? (modern ? MODERN : undefined);
    const res = await fetch(url, {
      method: 'POST', redirect: 'error', signal, // a redirect would carry the headers, and the key in them, to another place
      headers: {
        ...spec.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(version && message.method !== 'initialize' && { 'mcp-protocol-version': version }),
        ...(modern && { 'mcp-method': message.method, ...(message.params?.name && { 'mcp-name': message.params.name }) }),
        ...(session && { 'mcp-session-id': session }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
    session = res.headers.get('mcp-session-id') ?? session;
    if (message.id === undefined) return void res.body?.cancel();
    if (res.status === 401 || res.status === 403) throw new RpcError('The server wants you to sign in. Blackwall cannot do that yet: put a key in "headers" if the server takes one.', res.status);
    const kind = res.headers.get('content-type') ?? '';
    let answer: any;
    if (kind.includes('text/event-stream')) {
      let text = '';
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        const events = text.split(/\r?\n\r?\n/);
        text = events.pop()!;
        if (text.length > LIMIT) throw new Error('The server sent a message of more than 32 MB.');
        answer = events.map((e) => e.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n')).filter((d) => d.trim()).map((d) => JSON.parse(d)).find((m) => m.id === message.id && m.method === undefined);
        if (answer) break;
      }
    } else if (kind.includes('json')) answer = await res.json();
    if (answer?.error) throw new RpcError(String(answer.error.message ?? 'The server refused.'), Number(answer.error.code));
    if (!answer || !res.ok) throw new RpcError(`The server answered with HTTP ${res.status}.`, res.status);
    return answer.result;
  };
  return {
    gone: false,
    speak: (era, version) => (spoken = { era, version }),
    ask: (method, params, timeoutMs, signal) => {
      const meta = method === 'server/discover' || spoken?.era === 'modern' ? { _meta: metaFor(spoken?.version ?? MODERN) } : {};
      return post({ id: ++id, method, params: { ...params, ...meta } }, AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]))
        .catch((e) => {
          throw e?.name === 'TimeoutError' ? new Error(`The server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`) : e instanceof TypeError ? new Error(`${url.origin} cannot be reached.`) : e;
        });
    },
    tell: (method, params = {}) => post({ method, params }, AbortSignal.timeout(10_000)),
    close() {
      if (session) void fetch(url, { method: 'DELETE', headers: { ...spec.headers, 'mcp-session-id': session }, signal: AbortSignal.timeout(3000) }).catch(() => {});
    },
  };
}

const ME = { name: 'blackwall', version: '1' };
const metaFor = (version: string) => ({ 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientInfo': ME, 'io.modelcontextprotocol/clientCapabilities': {} });

/** Starts or reaches a server, agrees on a version and reads its tools. */
export async function connectMcp(spec: ServerSpec, timeoutMs = 45_000): Promise<McpServer> {
  const reach = () => (spec.type === 'stdio' ? stdio(spec) : http(spec));
  let wire = reach();
  try {
    let era: 'modern' | 'legacy' = 'legacy';
    let hello: any;
    // A slow start looks like silence, so the first question stays open while the old greeting goes out.
    const discover = wire.ask('server/discover', { _meta: metaFor(MODERN) }, timeoutMs).then((r) => {
      if (!r?.supportedVersions?.includes(MODERN)) throw new Error(`The server speaks ${r?.supportedVersions?.join(', ') || 'no version it names'}, and Blackwall ${MODERN}.`);
      return { era: 'modern' as const, hello: r };
    });
    const quick = await Promise.race([discover.catch(() => undefined), sleep(PROBE_MS, undefined, { ref: false })]);
    if (quick) ({ era, hello } = quick);
    else {
      if (wire.gone) wire = reach(); // it ended over a question it did not know
      const own = wire;
      const greet = own.ask('initialize', { protocolVersion: LEGACY, capabilities: {}, clientInfo: ME }, timeoutMs).then(async (r) => {
        if (!OLDER.includes(r?.protocolVersion)) throw new Error(`The server speaks the unknown version ${r?.protocolVersion}.`);
        own.speak('legacy', r.protocolVersion);
        await own.tell('notifications/initialized');
        return { era: 'legacy' as const, hello: r };
      });
      try {
        ({ era, hello } = await Promise.any([greet, discover]));
      } catch {
        await greet; // its error says more than that of a question old servers do not know
      }
    }
    if (era === 'modern') wire.speak('modern', MODERN);
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20 && (hello.capabilities?.tools || !hello.capabilities); page++) {
      const r = await wire.ask('tools/list', cursor ? { cursor } : {}, timeoutMs);
      for (const t of r?.tools ?? []) if (typeof t?.name === 'string') tools.push({ name: t.name, description: typeof t.description === 'string' ? t.description : undefined, inputSchema: t.inputSchema ?? { type: 'object' } });
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    const info = hello.serverInfo ?? hello._meta?.['io.modelcontextprotocol/serverInfo'];
    return {
      name: spec.name, era, title: [info?.name, info?.version].filter((v) => typeof v === 'string').join(' ') || spec.name, tools,
      async call(tool, input, signal) {
        const r = await wire.ask('tools/call', { name: tool, arguments: input }, 3_600_000, signal);
        if (r?.resultType === 'input_required') return { ok: false, output: 'The server wants to ask the person something, which Blackwall cannot pass on yet. The call was not finished.' };
        return { ok: r?.isError !== true, output: textOf(r) };
      },
      close: () => wire.close(),
    };
  } catch (e) {
    wire.close();
    throw new Error(words(e));
  }
}

function textOf(result: any): string {
  const parts = (Array.isArray(result?.content) ? result.content : []).map((b: any) =>
    b?.type === 'text' ? String(b.text) : b?.type === 'resource' && typeof b.resource?.text === 'string' ? b.resource.text : b?.type === 'resource_link' ? `[${b.name ?? 'file'}: ${b.uri}]` : `[${b?.type ?? 'item'}${b?.mimeType ? `, ${b.mimeType}` : ''}, not shown]`,
  );
  return parts.length ? parts.join('\n') : result?.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : '(no output)';
}

/** The server side: one message in, one answer out, nothing for a notification. */
export async function answerMcp(m: any, tools: { name: string; description: string; schema: object }[], call: (name: string, input: Record<string, unknown>) => Promise<{ ok: boolean; output: string }>): Promise<object | undefined> {
  if (m?.id === undefined || m.id === null) return undefined;
  const reply = (result: object) => ({ jsonrpc: '2.0', id: m.id, result });
  const refuse = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize':
      return reply({ protocolVersion: OLDER.includes(m.params?.protocolVersion) ? m.params.protocolVersion : LEGACY, capabilities: { tools: {} }, serverInfo: ME });
    case 'server/discover':
      return reply({ resultType: 'complete', supportedVersions: [MODERN], capabilities: { tools: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': ME }, ttlMs: 0, cacheScope: 'private' });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ resultType: 'complete', tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema })), ttlMs: 0, cacheScope: 'private' });
    case 'tools/call': {
      const { ok, output } = await call(String(m.params?.name), m.params?.arguments ?? {});
      return reply({ resultType: 'complete', content: [{ type: 'text', text: output }], isError: !ok });
    }
    default:
      return refuse(-32601, 'Blackwall does not offer this.');
  }
}
