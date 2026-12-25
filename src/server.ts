import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isProjectFolder, trustFolder } from './trust.ts';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE, checkProjectConfig, loadProjectConfig, loadSettings, OUTPUT_STYLES, saveSetup, SWITCHES, UI_DEFAULTS, writeJson } from './config.ts';
import { detectChecks } from './checks.ts';
import { listCommands, runCommand, VERSION, type Host, type Session } from './commands.ts';
import { detectEngines } from './engines/index.ts';
import { unified } from './diff.ts';
import { findFiles } from './engines/tools.ts';
import { compileRules } from './rules.ts';
import { Runner, type StartOptions } from './runner.ts';
import { openSnapshots } from './snapshot.ts';
import { openStore } from './store.ts';
import type { EngineConfig, ProjectConfig, Run } from './types.ts';
import { firstDay, usageOf } from './usage.ts';

const UI = fileURLToPath(new URL('../ui/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const COOKIE = 'blackwall';

export interface Running {
  /** opens the page signed in, once; then there is a new one */
  readonly url: string;
  port: number;
  token: string;
  runner: Runner;
  readonly needed: boolean;
  close(): Promise<void>;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Another process holds this home. */
export class Taken extends Error {}

export async function serve(home: string, opts: { port?: number; engines?: EngineConfig[] } = {}): Promise<Running> {
  mkdirSync(home, { recursive: true });
  // Two processes must never manage the same files. The system gives this lock back even when a process is killed.
  const lock = new DatabaseSync(join(home, 'lock.db'), { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (e) {
    lock.close();
    throw new Taken('Another Blackwall is open with the same settings folder, and it does not answer. Close it and try again.', { cause: e });
  }
  try {
    return await open(home, opts, () => lock.close());
  } catch (e) {
    lock.close();
    throw e;
  }
}

async function open(home: string, opts: { port?: number; engines?: EngineConfig[] }, release: () => void): Promise<Running> {
  const secret = () => randomBytes(24).toString('hex');
  const token = secret(); // for the command line
  const session = secret(); // for the page
  let link = secret(); // turns into the page's cookie, once: a browser's command line shows its address to every program
  // A cookie for 127.0.0.1 goes to every port there, also to a server that the agent starts. A name of our own keeps it here.
  const ownHost = `${randomBytes(8).toString('hex')}.localhost`;
  const settings = loadSettings(home);
  const store = openStore(home);
  const snaps = openSnapshots(join(home, 'snapshots'));
  const runner = new Runner(home, store, snaps);
  const host: Host = { home, userHome: homedir(), runner, settings, loops: new Map(), changed: () => push('settings', uiSettings()), refreshEngines: () => refreshEngines() };
  const uiSettings = () => ({ ...UI_DEFAULTS, ...host.settings.ui });
  const refreshEngines = async () => {
    const detected = opts.engines ?? await detectEngines();
    const found = [...host.settings.engines, ...detected];
    runner.engines = [...new Map(found.map((e) => [e.id, e] as const).reverse()).values()].reverse();
  };
  const streams = new Set<ServerResponse>();
  let port = 0;

  const push = (type: string, data: unknown) => {
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const s of streams) s.write(frame);
  };
  for (const type of ['run', 'delta', 'spend', 'quota', 'ask', 'answered', 'pulse', 'queue', 'finished', 'limit']) runner.on(type, (d) => push(type, d));
  runner.on('event', (e) => push('event', e));
  await refreshEngines();

  const projectView = (id: string) => {
    const project = store.projectById(id);
    if (!project) throw new HttpError(404, 'That project does not exist.');
    let config: ProjectConfig = {};
    let problem: string | undefined;
    try {
      config = loadProjectConfig(project.root);
    } catch (e) {
      problem = (e as Error).message;
    }
    return {
      project, config, problem, checks: problem ? [] : (config.checks ?? detectChecks(project.root)), checksFound: !problem && !config.checks,
      rules: compileRules(config.rules ?? []), grants: store.grants(id), spend: store.spend({ projectId: id }),
      estimates: Object.fromEntries(runner.engines.map((e) => [e.id, runner.estimate(id, e.id)])),
    };
  };
  // One run that cannot be read must not take the whole list with it.
  const lost = { verdict: 'unproven' as const, receipts: [], tamper: [], checks: [], files: 0, gone: true };
  const summary = async (run: Run) => ({ ...run, ...(await runner.report(run.id).catch(() => lost)), spend: store.spend({ runId: run.id }), activity: runner.activity(run.id) });

  type Handler = (p: { id: string; body: any; query: URLSearchParams }) => unknown;
  const routes: Record<string, Handler> = {
    'GET /api/state': async () => {
      // The newest of each project too, or a busy project would hide the runs of all others.
      const newest = [...store.runs({ limit: 60 }), ...store.projects().flatMap((p) => store.runs({ projectId: p.id, limit: 3 }))];
      const runs = [];
      for (const r of [...new Map(newest.map((r) => [r.id, r])).values()].sort((a, b) => b.createdAt - a.createdAt)) {
        runs.push(await summary(r));
        await breathe(); // an agent at work may be waiting for a yes
      }
      // Everything below is read after the wait, or a question asked meanwhile would be missing.
      return {
        setupDone: !!host.settings.setupDone,
        engines: runner.engines.map(({ apiKeyEnv, ...e }) => ({ ...e, missingKey: apiKeyEnv ? !process.env[apiKeyEnv] : e.kind === 'anthropic' && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN })), projects: store.projects(), asks: runner.asks(), quotas: Object.fromEntries(runner.quotas),
        runs, defaultEngine: host.settings.defaultEngine ?? runner.engines[0]?.id, version: VERSION, ui: uiSettings(),
        limitUsd: host.settings.limitUsd, autoFix: host.settings.autoFix, today: store.spend({ since: new Date().setHours(0, 0, 0, 0) }),
        memoryMb: Math.round(process.memoryUsage.rss() / 1048576), home: homedir(),
      };
    },
    'GET /api/asks': () => runner.asks(),
    'GET /api/commands': ({ query }) => listCommands(host, { projectId: query.get('project') ?? undefined, runId: query.get('run') ?? undefined }),
    'GET /api/files': ({ query }) => {
      const root = store.run(query.get('run') ?? '')?.root ?? store.projectById(query.get('project') ?? '')?.root;
      return root ? findFiles(root, query.get('q') ?? '') : [];
    },
    'POST /api/command': ({ body }) => runCommand(host, String(body.line ?? ''), sessionOf(body.session), { when: body.when === 'now' ? 'now' : 'next' }),
    'GET /api/settings': () => ({ ui: uiSettings(), defaultEngine: host.settings.defaultEngine, limitUsd: host.settings.limitUsd, autoFix: host.settings.autoFix, ...Object.fromEntries(SWITCHES.map((k) => [k, host.settings[k] !== false])), styles: Object.entries(OUTPUT_STYLES).map(([id, s]) => ({ id, about: s.about })), file: join(home, 'settings.json') }),
    'GET /api/plugins': ({ query }) => {
      const root = store.projectById(query.get('project') ?? '')?.root;
      return { plugins: runner.plugins.list(root), loose: runner.plugins.loose(root).map(({ name, description, source, auto }) => ({ name, description, source, auto })), folder: join(home, 'plugins') };
    },
    'GET /api/usage': async ({ query }) => {
      const days = Math.min(Math.max(Math.trunc(Number(query.get('days'))) || 30, 1), 365);
      const runs = store.runs({ limit: 400 }).filter((r) => r.createdAt >= firstDay(days));
      return { ...usageOf(store.callsSince(firstDay(days)), await Promise.all(runs.map(async (r) => ({ ...r, verdict: (await runner.report(r.id)).verdict }))), days), quotas: Object.fromEntries(runner.quotas) };
    },
    'POST /api/engines/refresh': async () => {
      host.settings = loadSettings(home);
      await refreshEngines();
      return runner.engines.map(({ apiKeyEnv: _, ...e }) => e);
    },
    'POST /api/setup': ({ body }) => {
      const { defaultEngine } = body;
      if (defaultEngine !== undefined) runner.engine(defaultEngine);
      host.settings = saveSetup(home, { setupDone: true, ...(defaultEngine && { defaultEngine }) });
      host.changed();
    },
    'POST /api/engines': async ({ body }) => {
      const { model, apiKeyEnv, kind } = body;
      if (typeof model !== 'string' || !/^[\w.:/@[\]-]{1,100}$/.test(model)) throw new Error('Enter a model ID.');
      if (kind !== 'anthropic' && kind !== 'openai') throw new Error('Unknown API type.');
      if (apiKeyEnv && (typeof apiKeyEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,80}_(KEY|TOKEN)$/.test(apiKeyEnv))) throw new Error('Enter an environment variable name ending in _KEY or _TOKEN.');
      const engine: EngineConfig = { id: `anthropic:${model}`, kind, label: `Claude API · ${model}`, model };
      if (kind === 'openai') {
        const url = new URL(body.baseUrl);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash)
          throw new Error('Use an HTTPS API base URL without credentials or parameters. HTTP works on localhost.');
        engine.baseUrl = url.href.replace(/\/+$/, '');
        engine.id = `${engine.baseUrl}:${model}`;
        engine.label = `${url.host} · ${model}`;
        if (apiKeyEnv) engine.apiKeyEnv = apiKeyEnv;
      }
      if (runner.engines.some((e) => e.id === engine.id)) throw new Error('This model is already configured.');
      host.settings = saveSetup(home, {}, engine);
      await refreshEngines();
      host.changed();
      return { id: engine.id };
    },
    'POST /api/projects': ({ body }) => {
      const root = resolve(String(body.root ?? ''));
      if (!body.root || !existsSync(root) || !statSync(root).isDirectory()) throw new HttpError(400, 'That folder does not exist.');
      if (!isProjectFolder(root)) throw new HttpError(400, 'Pick a project folder, not a whole drive or your home folder.');
      if (body.trust === true) trustFolder(home, root);
      return projectView(store.project(root).id);
    },
    'GET /api/projects/:id': ({ id }) => projectView(id),
    'PUT /api/projects/:id/config': ({ id, body }) => {
      const project = store.projectById(id);
      if (!project) throw new HttpError(404, 'That project does not exist.');
      if (typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'The configuration must be an object.');
      writeJson(join(project.root, CONFIG_FILE), checkProjectConfig(body));
      return projectView(id);
    },
    'DELETE /api/grants/:id': ({ id }) => store.removeGrant(Number(id)),
    'GET /api/folders': ({ query }) => {
      const dir = resolve(query.get('in') || homedir());
      const folders = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('$')).map((d) => d.name);
      return { dir, up: resolve(dir, '..'), folders: folders.sort((a, b) => a.localeCompare(b)) };
    },
    'POST /api/runs': async ({ body }) => {
      const engineIds: string[] = body.engineIds ?? [];
      if (!engineIds.length) throw new HttpError(400, 'Pick at least one engine.');
      const project = store.projectById(String(body.projectId));
      if (!project) throw new HttpError(400, 'Pick a project first.');
      const base: Omit<StartOptions, 'engineId'> = {
        root: project.root, prompt: String(body.prompt ?? ''), cell: !!body.cell, readOnly: !!body.readOnly, turbo: body.turbo === true,
        scope: Array.isArray(body.scope) ? body.scope.map(String).filter(Boolean) : [], autoFix: Number.isInteger(body.autoFix) ? body.autoFix : host.settings.autoFix,
        limitUsd: positive(body.limitUsd), limitTokens: positive(body.limitTokens),
        ...sessionOf({ model: body.model, effort: body.effort, style: body.style }), ...(typeof body.title === 'string' && body.title && { title: body.title.slice(0, 200) }),
      };
      return engineIds.length > 1 ? runner.race(base, engineIds) : [runner.start({ ...base, engineId: engineIds[0] })];
    },
    'GET /api/runs/:id': async ({ id }) => {
      const report = await runner.report(id, true);
      const run = store.run(id)!;
      const race = run.raceId ? await Promise.all(store.runs({ raceId: run.raceId }).map(summary)) : [];
      return { run, ...report, spend: store.spend({ runId: id }), calls: store.calls(id), activity: runner.activity(id), race };
    },
    'GET /api/runs/:id/events': ({ id, query }) => {
      const types = ['prompt', 'text', 'thinking', 'tool', 'gate', 'tool_result', 'snapshot', 'decision', 'violation', 'question', 'answer', 'receipt', 'tamper', 'state', 'undo', 'handover', 'compact', 'note'] as const;
      return store.events(id, { types: [...types], before: Number(query.get('before')) || undefined, after: Number(query.get('after')) || undefined, last: Math.min(Number(query.get('last')) || 300, 1000) });
    },
    'GET /api/runs/:id/review': ({ id }) => runner.review(id),
    'GET /api/runs/:id/patch': ({ id }) => ({ patch: unified(runner.review(id).hunks) }),
    'GET /api/runs/:id/sent': ({ id }) => {
      const events = store.events(id, { types: ['sent', 'wire', 'wire_reset'] });
      return { turns: events.filter((e) => e.type === 'sent').map((e) => ({ step: e.step, ...e.data })), messages: events.filter((e) => e.type !== 'sent' && !e.data.message?.claudeSession).map((e) => ({ step: e.step, reset: e.data.reason, message: e.data.message })) };
    },
    'GET /api/runs/:id/search': ({ id, query }) => store.search(id, query.get('q') ?? '', 40).filter((e) => e.type !== 'wire' && e.type !== 'sent'),
    'POST /api/runs/:id/say': ({ id, body }) => runner.say(id, String(body.text ?? ''), body.when === 'now' ? 'now' : 'next', body.source === 'review' ? 'review' : 'you'),
    'POST /api/runs/:id/adjust': ({ id, body }) => void runner.adjust(id, {
      ...sessionOf({ model: body.model, effort: body.effort, turbo: body.turbo }), ...(body.readOnly === true && { readOnly: true }),
      ...(positive(body.limitUsd) && { limitUsd: positive(body.limitUsd) }), ...(typeof body.title === 'string' && body.title && { title: body.title.slice(0, 200) }),
    }),
    'POST /api/runs/:id/stop': ({ id }) => runner.stop(id),
    'POST /api/runs/:id/resume': ({ id, body }) => {
      const patch: Partial<Run> = {};
      if (positive(body.limitUsd)) patch.limitUsd = positive(body.limitUsd);
      if (positive(body.limitTokens)) patch.limitTokens = positive(body.limitTokens);
      store.updateRun(id, patch);
      if (positive(body.at)) runner.resumeAt(id, body.at);
      else runner.resume(id);
    },
    'POST /api/runs/:id/handover': ({ id, body }) => runner.handover(id, String(body.engineId), body.text ? String(body.text) : undefined),
    'POST /api/runs/:id/fork': ({ id, body }) => runner.fork(id, stepOf(body.step), String(body.engineId), String(body.prompt ?? '')),
    'POST /api/runs/:id/check': ({ id }) => runner.check(id),
    'POST /api/runs/:id/bite': ({ id }) => runner.bite(id),
    'GET /api/runs/:id/undo': ({ id, query }) => runner.undoPlan(id, stepOf(query.get('step') ?? undefined)),
    'POST /api/runs/:id/undo': ({ id, body }) => (body.redo ? runner.redo(id) : runner.undo(id, stepOf(body.step), Array.isArray(body.force) ? body.force.map(String) : [])),
    'POST /api/runs/:id/reject': ({ id, body }) => runner.reject(id, String(body.hunkId)),
    'POST /api/runs/:id/seen': ({ id, body }) => store.markSeen(id, String(body.hunkId)),
    'GET /api/runs/:id/return': async ({ id }) => (await runner.returnPlan(id)).items,
    'POST /api/runs/:id/return': ({ id }) => runner.bringBack(id),
    'POST /api/runs/:id/discard': ({ id }) => runner.discard(id),
    'GET /api/runs/:id/commit': ({ id }) => runner.commitDraft(id),
    'POST /api/runs/:id/commit': async ({ id, body }) => ({ output: await runner.commit(id, String(body.message ?? '')) }),
    'POST /api/asks/:id': ({ id, body }) => runner.answer(id, { allow: typeof body.allow === 'boolean' ? body.allow : undefined, hold: ['run', 'project'].includes(body.hold) ? body.hold : 'once', text: body.text ? String(body.text) : undefined }),
    'GET /api/output/:id': ({ id }) => ({ text: store.getText(id) ?? 'This output is no longer stored.' }),
  };

  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const signedIn = (req: IncomingMessage) => {
    const bearer = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const cookie = /(?:^|;\s*)blackwall=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
    return same(bearer, token) || (req.headers.host === `${ownHost}:${port}` && same(cookie, session));
  };
  const urlNow = () => `http://${ownHost}:${port}/?k=${link}`;
  // Lets the command line find this process. The folder is private to this user, and the runner keeps agents out of it.
  const lockFile = join(home, 'server.json');
  const publish = () => writeJson(lockFile, { port, token, pid: process.pid, url: urlNow() });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const host = req.headers.host;
    const origin = `http://${host}`;
    // A web page elsewhere can reach a local port. The Host check stops DNS rebinding, the Origin check stops cross-site calls.
    if (host !== `127.0.0.1:${port}` && host !== `${ownHost}:${port}`) throw new HttpError(403, 'Blackwall answers only on its own address.');
    if (req.headers.origin && req.headers.origin !== origin) throw new HttpError(403, 'Requests from other sites are refused.');
    const url = new URL(req.url ?? '/', origin);
    const parts = url.pathname.split('/');

    if (parts[1] === 'hook') {
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST.');
      return json(res, 200, await runner.hook(parts[2], String(req.headers['x-blackwall'] ?? ''), await readBody(req)));
    }
    if (parts[1] === 'mcp') {
      // Nothing is pushed from here, so there is no stream to open.
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST.');
      const answer = await runner.mcp(parts[2], req.headers.authorization?.replace(/^Bearer /, '') ?? '', await readBody(req));
      if (answer) return json(res, 200, answer);
      res.writeHead(202);
      return res.end();
    }
    if (url.pathname === '/' && url.searchParams.has('k')) {
      if (host === `${ownHost}:${port}` && same(url.searchParams.get('k')!, link)) {
        link = secret();
        publish();
        res.setHeader('set-cookie', `${COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/`);
      } else if (!signedIn(req)) throw new HttpError(403, 'This link was used before, or is from an earlier start. Run blackwall again for a new one.');
      res.writeHead(303, { location: '/' });
      return res.end();
    }
    if (!signedIn(req)) throw new HttpError(401, 'Open Blackwall from the command line to sign in.');
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(': open\n\n');
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return;
    }
    if (parts[1] === 'api') {
      const hasId = parts.length > 3;
      const key = `${req.method} ${hasId ? [...parts.slice(0, 3), ':id', ...parts.slice(4)].join('/') : url.pathname}`;
      const exact = `${req.method} ${url.pathname}`;
      const route = Object.hasOwn(routes, exact) ? routes[exact] : Object.hasOwn(routes, key) ? routes[key] : undefined;
      if (!route) throw new HttpError(404, 'There is nothing at this address.');
      const id = hasId ? decodeURIComponent(parts[3]) : '';
      if (parts[2] === 'runs' && id && !store.run(id)) throw new HttpError(404, 'That run does not exist.');
      return json(res, 200, (await route({ id, body: req.method === 'GET' ? {} : await readBody(req), query: url.searchParams })) ?? { ok: true });
    }
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = resolve(UI, name);
    if (!/^[\w.-]+$/.test(name) || !TYPES[extname(name)] || !existsSync(file)) throw new HttpError(404, 'There is nothing at this address.');
    res.writeHead(200, {
      'content-type': TYPES[extname(name)], 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    createReadStream(file).pipe(res);
  };

  let guests = 0;
  let guestAt = 0;
  const server = createServer((req, res) => {
    if (req.headers['x-guest'] && req.url !== '/api/stream') {
      guests++;
      res.on('close', () => (guests--, (guestAt = Date.now())));
    }
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.end();
      json(res, e instanceof HttpError ? e.status : 400, { error: e instanceof Error ? e.message : String(e) });
    });
  });
  server.requestTimeout = 0; // a hook may wait for the person for hours
  await new Promise<void>((ok, fail) => server.once('error', fail).listen(opts.port ?? 0, '127.0.0.1', ok));
  port = (server.address() as { port: number }).port;
  runner.hookBase = `http://127.0.0.1:${port}`;
  const heartbeat = setInterval(() => streams.forEach((s) => s.write(': still here\n\n')), 25_000);

  publish();

  void snaps.prune(runner.stillNeeded()).catch((e) => console.error(`Could not clean up old snapshots: ${e.message}`));

  return {
    get url() {
      return urlNow();
    },
    port, token, runner,
    /** Another command line works through this process: it has a run going, or asked a moment ago. */
    get needed() {
      return runner.working || guests > 0 || Date.now() - guestAt < 1500;
    },
    async close() {
      clearInterval(heartbeat);
      for (const l of host.loops.values()) clearInterval(l.timer);
      for (const s of streams) s.end();
      rmSync(lockFile, { force: true });
      await runner.close();
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
      release();
    },
  };
}

/** Only what a session may hold, in the types it may have: it comes from outside. */
function sessionOf(v: any): Session {
  const text = (k: string) => (typeof v?.[k] === 'string' && v[k] ? { [k]: v[k] } : {});
  if (v?.model && !/^[\w.:/@[\]-]{1,100}$/.test(v.model)) throw new HttpError(400, 'That is not the name of a model.');
  return {
    ...text('projectId'), ...text('runId'), ...text('engineId'), ...text('model'), ...text('style'), ...(typeof v?.cell === 'boolean' && { cell: v.cell }), ...(typeof v?.turbo === 'boolean' && { turbo: v.turbo }),
    ...(['low', 'medium', 'high', 'xhigh', 'max'].includes(v?.effort) && { effort: v.effort }),
    ...(typeof v?.branch?.runId === 'string' && { branch: { runId: v.branch.runId, ...(typeof v.branch.name === 'string' && { name: v.branch.name }) } }),
  };
}

/** A mistyped step must not turn into 0, which means everything. */
function stepOf(v: unknown): number {
  const n = v === undefined ? 0 : typeof v === 'string' && v.trim() ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new HttpError(400, 'The step must be a whole number, 0 or more.');
  return n;
}

const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) throw new HttpError(413, 'That is too large.');
    chunks.push(chunk);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'That is not valid JSON.');
  }
}
