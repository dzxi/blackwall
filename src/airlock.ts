// The airlock: a proxy on this computer for what the agent's programs send while a project has a host scope. The wall reads a
// command before it runs; this sees where the traffic really goes, so a redirect or an address built by a script is caught too.
// It sees names and ports only: encrypted traffic stays encrypted. A program that ignores the proxy variables goes past it.
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';

export interface Airlock {
  /** for the environment of what the agent runs */
  env: Record<string, string>;
  close(): void;
}

/** Says why a host may not be reached, or nothing when it may. It may wait for a person. */
type Refuse = (host: string) => Promise<string | undefined>;

/** A proxy the person uses already, such as Burp, stays in the chain. */
export function upstreamOf(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const set = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!set) return undefined;
  const url = new URL(/^\w+:\/\//.test(set) ? set : `http://${set}`);
  // shortcut: only a plain HTTP proxy is chained, add TLS or SOCKS when someone needs it
  if (url.protocol !== 'http:') throw new Error(`Your proxy ${url.protocol}//${url.host} is not a plain HTTP proxy, so the airlock cannot use it. Start Blackwall without it, or switch the airlock off with /config airlock=off.`);
  return url;
}

const bare = (host: string) => host.replace(/^\[|\]$/g, '');

export async function openAirlock(refuse: Refuse, upstream = upstreamOf()): Promise<Airlock> {
  const open = new Set<Duplex>();
  const said = async (host: string) => {
    const why = await refuse(host);
    return why && `Blackwall refused this request: ${why}\n`;
  };
  const sign = upstream?.username ? ['proxy-authorization', `Basic ${Buffer.from(`${decodeURIComponent(upstream.username)}:${decodeURIComponent(upstream.password)}`).toString('base64')}`] : [];

  const pass = async (req: IncomingMessage, res: ServerResponse) => {
    const target = req.url ?? '';
    if (!/^http:\/\//i.test(target)) return void res.writeHead(400).end('This is a proxy. It has no pages.\n');
    const to = new URL(target);
    const no = await said(bare(to.hostname));
    if (no) return void res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }).end(no);
    if (res.destroyed) return;
    // Headers and path go on exactly as they came: a test may be about a doubled header or a "..".
    const headers = req.rawHeaders.filter((_, i) => !/^proxy-/i.test(req.rawHeaders[i - (i % 2)]));
    const path = upstream ? target : target.replace(/^http:\/\/[^/?#]*/i, '').replace(/^(?!\/)/, '/');
    const out = request({ host: bare(upstream?.hostname ?? to.hostname), port: (upstream ?? to).port || 80, method: req.method, path, headers: [...headers, ...sign], agent: false }, (answer) => {
      res.writeHead(answer.statusCode!, answer.statusMessage, answer.rawHeaders);
      answer.pipe(res);
    });
    out.on('error', (e) => (res.headersSent ? res.destroy() : res.writeHead(502, { 'content-type': 'text/plain' }).end(`${e.message}\n`)));
    res.on('close', () => out.destroy());
    req.pipe(out);
  };

  const tunnel = async (req: IncomingMessage, client: Duplex, head: Buffer) => {
    const m = /^(.+):(\d+)$/.exec(req.url ?? '');
    if (!m) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const no = await said(bare(m[1]));
    if (no) return void client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(no)}\r\nconnection: close\r\n\r\n${no}`);
    if (client.destroyed) return;
    const far = upstream ? connect(Number(upstream.port) || 80, bare(upstream.hostname)) : connect(Number(m[2]), bare(m[1]));
    open.add(far);
    far.on('connect', () => {
      // The next proxy answers this request itself, and its answer is passed on as it is.
      if (upstream) far.write(`CONNECT ${req.url} HTTP/1.1\r\nhost: ${req.url}\r\n${sign.length ? `${sign.join(': ')}\r\n` : ''}\r\n`);
      else client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) far.write(head);
      far.pipe(client).pipe(far);
    });
    far.on('error', () => (far.bytesRead ? client.destroy() : client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')));
    far.on('close', () => open.delete(far));
    client.on('close', () => far.destroy());
  };

  const server = createServer((req, res) => void pass(req, res).catch(() => res.destroy()));
  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    open.add(client);
    client.on('error', () => client.destroy()).on('close', () => open.delete(client));
    tunnel(req, client, head).catch(() => client.destroy());
  });
  server.on('clientError', (_, socket) => socket.destroy());
  await new Promise<void>((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const here = 'localhost,127.0.0.1,::1';
  return {
    env: {
      HTTP_PROXY: url, http_proxy: url, HTTPS_PROXY: url, https_proxy: url, ALL_PROXY: url, all_proxy: url, NO_PROXY: here, no_proxy: here,
      NODE_USE_ENV_PROXY: '1', // without it Node's own fetch does not look at the others
    },
    close() {
      server.close();
      server.closeAllConnections();
      for (const s of open) s.destroy();
    },
  };
}
