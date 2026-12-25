import { existsSync, readFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { VERSION, type Answer, type Session } from './commands.ts';
import { homeDir, loadSettings, UI_DEFAULTS } from './config.ts';
import { isActive } from './runner.ts';
import { serve, Taken } from './server.ts';
import { chat, lineOf, VERDICT, type Client } from './session.ts';
import { abilityOf, clean, lessMotion, painter, showEye } from './term.ts';
import { isProjectFolder, isTrusted, runnableIn, sameFolder, trustFolder } from './trust.ts';
import type { Ask, Run, TraceEvent } from './types.ts';

const HELP = `Blackwall runs coding agents and keeps the final say.

  blackwall [folder]                    start the prompt here and show the optional page link
  blackwall chat [folder]               only the prompt here
  blackwall -p "task or /command"       one answer, then done (for scripts; questions are refused)
  blackwall run "task" [options]        run a task here and show every step
  blackwall undo <run> [--step N] [--force]
                                        put files back to how they were after step N (0 = before the run);
                                        --force also overwrites files that were changed after the run
  blackwall runs                        list recent runs
  blackwall engines                     list the engines found on this computer
  blackwall doctor                      find out what is missing
  blackwall plugin | mcp | import | config | skills | usage | status | commands
                                        the same as the slash command of that name
  blackwall demo                        open the workstation with a scripted agent, no model needed
  blackwall eye                         look into the Eye

Options
  -c, --continue           go on with the last run in this folder
  -r, --resume <id>        go on with this run
  --engine <id>            which engine; with run, repeat it to race several, each in its own cell
  --model <name>           which model the engine should use
  --effort <level>         low, medium, high, xhigh or max
  -w, --cell, --worktree   work in a separate copy
  --read-only              look, change nothing (also: --permission-mode plan)
  --turbo                  do not ask before deletes, network use or files outside; your rules still hold
  --trust                  trust this folder without the question, for scripts
  --only <glob>            files it may change without asking; repeat for more
  --limit <usd>            stop when this much is spent (also: --max-budget-usd)
  -n, --name <title>       what the run is called
  --output-format <f>      with -p: text, json or stream-json
  --yes-to-nothing         refuse every question instead of asking (for scripts)
  --no-intro               start without the Eye (for good: blackwall config intro=off)
  -v, --version            -h, --help

Exit code of run and -p: 0 proven or nothing to prove, 2 not proven or failing, 1 it did not finish.`;

function clientFor(port: number, token: string, guest = false): Client {
  // Not fetch: it gives up after five minutes, and an answer may wait for a long check.
  const send = (method: string, path: string, body?: string, signal?: AbortSignal) => new Promise<IncomingMessage>((ok, fail) => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(guest && { 'x-guest': '1' }) };
    request({ host: '127.0.0.1', port, method, path, headers, signal, agent: false }, (res) => ok(res.setEncoding('utf8'))).on('error', fail).end(body);
  });
  const api: Client['api'] = async (method, path, body, signal) => {
    const res = await send(method, path, method === 'GET' ? undefined : JSON.stringify(body ?? {}), signal);
    let text = '';
    for await (const chunk of res) text += chunk;
    const data = JSON.parse(text);
    if (res.statusCode !== 200) throw new Error(data.error);
    return data;
  };
  const listen: Client['listen'] = async (on, signal) => {
    const res = await send('GET', '/api/stream', undefined, signal);
    let buffer = '';
    for await (const chunk of res) {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
        const m = /^event: (\w+)\ndata: (.*)$/.exec(buffer.slice(0, end));
        if (m) on(m[1], JSON.parse(m[2]));
      }
    }
    throw new Error('the connection ended');
  };
  return { api, listen };
}

interface Connection {
  url: string;
  client: Client;
  api: Client['api'];
  own: boolean;
  /** ends this Blackwall, whatever still works in it */
  close: () => Promise<void>;
  /** the end of one command: others may have started runs in this process meanwhile */
  leave: () => Promise<void>;
}

/** Uses the Blackwall that is already open, so two processes never manage the same files. */
async function connect(): Promise<Connection> {
  const home = homeDir();
  const file = join(home, 'server.json');
  for (const since = Date.now(); ; await new Promise((r) => setTimeout(r, 200))) {
    if (existsSync(file)) {
      try {
        const { port, token, url } = JSON.parse(readFileSync(file, 'utf8'));
        const client = clientFor(port, token, true);
        // The port may belong to another program by now.
        if (!Array.isArray(await client.api('GET', '/api/asks', undefined, AbortSignal.timeout(5000)))) throw new Error('not Blackwall');
        const nothing = async () => {};
        return { url, client, api: client.api, close: nothing, leave: nothing, own: false };
      } catch {
        // Left behind by a Blackwall that is gone.
      }
    }
    try {
      const s = await serve(home);
      const client = clientFor(s.port, s.token);
      const leave = async () => {
        let enough = false;
        process.once('SIGINT', () => (enough = true));
        if (s.runner.working) console.error('Done here. Another run still works in this process, so it stays until that one ends. Ctrl+C stops that run too.');
        while (s.needed && !enough) await new Promise((r) => setTimeout(r, 200));
        await s.close();
      };
      return { url: s.url, client, api: client.api, close: s.close, leave, own: true };
    } catch (e) {
      // Another one is just starting or ending.
      if (!(e instanceof Taken) || Date.now() - since > 15_000) throw e;
    }
  }
}

async function stayOpen(url: string, close: () => Promise<void>): Promise<void> {
  console.log(`Open Blackwall at ${url}\nPress Ctrl+C to close it. Runs stop when it closes.`);
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await close();
    process.exit(0);
  };
  process.on('SIGINT', stop).on('SIGTERM', stop).on('SIGHUP', stop);
}

/** Opens the keyboard for one question only: while it is open, Ctrl+C is a key and not a signal. Gives nothing when the question was left with Ctrl+C or Ctrl+D. */
async function askPerson(text: string, stopRuns: () => Promise<unknown>): Promise<string | undefined> {
  const keys = createInterface({ input: process.stdin, output: process.stdout });
  const left = new AbortController();
  keys.on('SIGINT', () => void stopRuns().then(() => left.abort())).on('close', () => left.abort());
  try {
    return await keys.question(text, { signal: left.signal });
  } catch (e) {
    if (left.signal.aborted) return undefined;
    throw e;
  } finally {
    keys.close();
  }
}

const OPTIONS = {
  engine: { type: 'string', multiple: true }, cell: { type: 'boolean', short: 'w' }, worktree: { type: 'boolean' }, 'read-only': { type: 'boolean' }, turbo: { type: 'boolean' }, trust: { type: 'boolean' }, only: { type: 'string', multiple: true },
  limit: { type: 'string' }, 'max-budget-usd': { type: 'string' }, 'yes-to-nothing': { type: 'boolean' }, step: { type: 'string' }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  print: { type: 'boolean', short: 'p' }, continue: { type: 'boolean', short: 'c' }, resume: { type: 'string', short: 'r' }, model: { type: 'string' }, effort: { type: 'string' }, name: { type: 'string', short: 'n' },
  'permission-mode': { type: 'string' }, 'output-format': { type: 'string' }, 'no-intro': { type: 'boolean' }, version: { type: 'boolean', short: 'v' },
} as const;
const parse = () => parseArgs({ allowPositionals: true, options: OPTIONS });
type Options = ReturnType<typeof parse>['values'];

const readOnly = (o: Options) => o['read-only'] || o['permission-mode'] === 'plan' || undefined;

function limitOf(o: Options): number | undefined {
  const limit = o.limit ?? o['max-budget-usd'];
  if (limit !== undefined && !(Number(limit) > 0 && Number.isFinite(Number(limit)))) throw new Error('--limit needs an amount in dollars, for example --limit 1.50');
  return limit === undefined ? undefined : Number(limit);
}

/** An option that would do nothing is an error: whoever typed --read-only relies on it. */
function refuse(o: Options, names: (keyof Options)[], why: string): void {
  const name = names.find((n) => o[n] !== undefined);
  if (name) throw new Error(`--${name} ${why}`);
}

/** What the options say about the conversation to begin or go on with. */
async function sessionFor(api: Client['api'], root: string, o: Options): Promise<Session> {
  const { project } = await api('POST', '/api/projects', { root });
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  if (o.effort && !efforts.includes(o.effort)) throw new Error(`--effort needs one of ${efforts.join(', ')}.`);
  const session: Session = { projectId: project.id, engineId: o.engine?.[0], model: o.model, effort: o.effort as Session['effort'], cell: o.cell || o.worktree || undefined, turbo: o.turbo || undefined };
  if (!o.continue && !o.resume) return session;
  const runs: Run[] = (await api('GET', '/api/state')).runs;
  const run = o.resume ? (await api('GET', `/api/runs/${encodeURIComponent(o.resume)}`)).run as Run : runs.find((r) => r.projectId === project.id);
  if (!run) throw new Error('There is no run in this folder to go on with.');
  refuse(o, ['cell', 'worktree', 'only'], 'goes with a new run, not with one that goes on.');
  if (o.engine && (o.engine.length > 1 || o.engine[0] !== run.engineId)) throw new Error(`This run works with ${run.engineId}. To move it: blackwall -c -p "/handover ${o.engine[0]}"`);
  const change = { model: o.model, effort: o.effort, turbo: o.turbo, readOnly: readOnly(o), limitUsd: limitOf(o), title: o.name };
  if (Object.values(change).some((v) => v !== undefined)) await api('POST', `/api/runs/${run.id}/adjust`, change);
  return { ...session, projectId: run.projectId, runId: run.id };
}

async function runTask(prompt: string, o: Options): Promise<number> {
  const format = o['output-format'] ?? 'text';
  if (!['text', 'json', 'stream-json'].includes(format)) throw new Error('--output-format needs text, json or stream-json.');
  if (o['output-format'] && !o.print) throw new Error('--output-format goes with -p.');
  if (o['permission-mode'] && o['permission-mode'] !== 'plan') throw new Error('Of the permission modes only "plan" exists here. What may happen without asking is set per project: /permissions.');
  const limit = limitOf(o);
  if (prompt.startsWith('/') && !o.continue && !o.resume) refuse(o, ['read-only', 'permission-mode', 'limit', 'max-budget-usd', 'only', 'name'], 'goes with a task in your own words, not with a slash command.');
  const { api, leave } = await connect();
  try {
    const session = await sessionFor(api, process.cwd(), o);
    const state = await api('GET', '/api/state');
    const engineIds = o.engine ?? [state.defaultEngine].filter(Boolean);
    if (!engineIds.length) throw new Error('No engine was found. Install Claude Code or Codex, start Ollama, or set ANTHROPIC_API_KEY.');
    const limitUsd = limit ?? state.limitUsd;
    const after = new Map<string, number>();
    let runs: Run[];
    if (session.runId || prompt.startsWith('/')) {
      if (session.runId) after.set(session.runId, (await api('GET', `/api/runs/${session.runId}/events?last=1`)).at(-1)?.seq ?? 0);
      const r: Answer = await api('POST', '/api/command', { line: prompt, session });
      const run = r.run ?? r.aside;
      if (!run) {
        const text = r.text ?? (r.act ? 'This command only works in the page or the prompt.' : '');
        console.log(format === 'text' ? clean(text) : JSON.stringify({ type: 'result', result: text, is_error: !!r.error }));
        return r.error || (r.act && !r.text) ? 1 : 0;
      }
      runs = [run];
    } else {
      runs = await api('POST', '/api/runs', { projectId: session.projectId, prompt, engineIds, cell: session.cell, readOnly: readOnly(o), turbo: o.turbo, scope: o.only, limitUsd, model: o.model, effort: o.effort, title: o.name });
    }
    const stopRuns = () => Promise.allSettled(runs.map((r) => api('POST', `/api/runs/${r.id}/stop`)));
    process.once('SIGINT', () => void stopRuns());
    const alone = o['yes-to-nothing'] || o.print || !process.stdin.isTTY;
    const ink = painter(o.print ? 1 : abilityOf(process.stdin, process.stdout).depth);
    for (const r of runs) after.set(r.id, after.get(r.id) ?? 0);
    const over = new Map<string, boolean>();
    const said = new Map<string, string>();
    let code = 0;
    const open = new Set(runs.map((r) => r.id));
    while (open.size) {
      await new Promise((r) => setTimeout(r, 400));
      for (const q of (await api('GET', '/api/asks')) as Ask[]) {
        if (!after.has(q.runId)) continue;
        if (alone) {
          await api('POST', `/api/asks/${q.askId}`, { allow: false, text: 'Nobody is here to answer.' });
          continue;
        }
        const text = await askPerson(q.kind === 'gate' ? `\n  ${clean(q.label ?? '')}\n  ${clean(q.text)}\n  Allow once? [y/N] ` : `\n  ${clean(q.text)}${q.options ? `\n  ${clean(q.options.join(' / '))}` : ''}\n  > `, stopRuns);
        if (text === undefined) break; // the questions may be gone now, so they are read again
        await api('POST', `/api/asks/${q.askId}`, q.kind === 'gate' ? { allow: /^y(es)?$/i.test(text.trim()) } : { text });
      }
      for (const id of [...open]) {
        const events: TraceEvent[] = await api('GET', `/api/runs/${id}/events?last=1000&after=${after.get(id)}`);
        for (const e of events) {
          if (format === 'stream-json') console.log(JSON.stringify(e));
          const line = o.print ? undefined : lineOf(e, ink);
          if (line) console.log(runs.length > 1 ? line.replace(/^/gm, `[${runs.find((r) => r.id === id)!.engineId}] `) : line);
          after.set(id, e.seq);
          if (e.type === 'text') said.set(id, e.data.text);
          if (e.type === 'state') over.set(id, !isActive(e.data));
        }
        if (!over.get(id)) continue;
        const now = await api('GET', `/api/runs/${id}`);
        if (now.activity) continue;
        open.delete(id);
        code = Math.max(code, now.run.state !== 'done' ? 1 : ['proven', 'unchanged'].includes(now.verdict) ? 0 : 2);
        if (o.print) {
          const result = said.get(id) ?? '';
          if (format !== 'text') console.log(JSON.stringify({ type: 'result', session_id: id, is_error: now.run.state !== 'done', state: now.run.state, reason: now.run.stateReason, verdict: now.verdict, files_changed: now.files, num_turns: now.run.step, total_cost_usd: now.spend.usd, cost_is_partial: now.spend.partial, tokens: now.spend.tokens, result }));
          else console.log(clean(result) || `${now.run.state}. ${clean(now.run.stateReason)}`);
          if (now.run.state !== 'done' && format === 'text' && result) console.error(`${now.run.state}. ${clean(now.run.stateReason)}`);
          continue;
        }
        const spent = now.spend.usd ? `, $${now.spend.usd.toFixed(3)}${now.spend.partial ? ' or more' : ''}` : `, ${now.spend.tokens} tokens`;
        console.log(`\n${now.run.engineId}: ${now.run.state}, ${VERDICT[now.verdict as keyof typeof VERDICT]}, ${now.files} file${now.files === 1 ? '' : 's'} changed${spent}${now.run.stateReason ? `\n${clean(now.run.stateReason)}` : ''}`);
        if (now.files) console.log(now.run.cell ? 'Open Blackwall to compare it and bring it back.' : `To take it all back: blackwall undo ${id}`);
      }
    }
    return code;
  } finally {
    await leave();
  }
}

/** The page, the prompt, or both. While the server starts, the Eye opens. */
async function openUp(folder: string | undefined, o: Options, page: boolean, begin = connect): Promise<void> {
  const ability = abilityOf(process.stdin, process.stdout);
  if (!ability.live) {
    if (!page) throw new Error('The prompt needs a terminal. For scripts use blackwall -p "task".');
    const s = await begin();
    if (folder) await s.api('POST', '/api/projects', { root: folder });
    if (s.own) return stayOpen(s.url, s.close);
    console.log(`Blackwall is already open at ${s.url}`);
    return;
  }
  const ui = { ...UI_DEFAULTS, ...loadSettings(homeDir()).ui };
  const still = ui.motion === 'auto' ? lessMotion() : Promise.resolve(ui.motion === 'off');
  const starting = begin();
  starting.catch(() => {}); // reported below, once the screen is ours again
  const motion = !(await still);
  const { columns, rows } = process.stdout;
  let typed = '';
  if (ui.intro && motion && !o['no-intro'] && !process.env.BLACKWALL_NO_INTRO && columns >= 48 && rows >= 16) {
    const r = await showEye({ input: process.stdin, out: process.stdout, depth: ability.depth, mouse: ui.mouse, until: starting });
    typed = r.typed;
    if (r.quit) return (await starting).close();
  }
  let s = await starting;
  if (page && !s.own) {
    if (folder) await s.api('POST', '/api/projects', { root: folder });
    console.log(`Blackwall is already open at ${s.url}`);
    return;
  }
  try {
    let session: Session = {};
    const shown = begin === connect ? undefined : await s.api('GET', '/api/state');
    const demo: Run | undefined = shown?.runs[0];
    let root = folder ?? shown?.projects[0].root ?? process.cwd();
    if (demo) session = { projectId: demo.projectId, runId: demo.id };
    else try {
      session = await sessionFor(s.api, root, o);
    } catch (e) {
      if (folder || o.continue || o.resume || o.effort) throw e;
      root = ''; // started from the home folder or a whole drive: a project is picked later
    }
    const hangUp = () => void s.close().finally(() => process.exit(0));
    process.once('SIGHUP', hangUp).once('SIGTERM', hangUp);
    // The Blackwall this prompt works through may end with the command that started it. Then the prompt opens its own and goes on.
    const client: Client = {
      api: (...a) => s.client.api(...a),
      async listen(on, signal) {
        for (;;) {
          try {
            return await s.client.listen(on, signal);
          } catch (e) {
            if (signal.aborted || s.own) throw e;
            s = await connect();
          }
        }
      },
    };
    await chat({ client, get own() { return s.own; }, page: page ? s.url : undefined, root: root || undefined, input: process.stdin, out: process.stdout, ability, motion, mouse: ui.mouse, notify: ui.notify, typed, session });
  } finally {
    await s.close();
  }
  process.exit(0); // a program an agent left behind must not keep the terminal
}

/** Asked once for each folder, before anything of it is read or run. */
async function askTrust(root: string, o: Options): Promise<void> {
  const home = homeDir();
  if (!isProjectFolder(root) || isTrusted(home, root)) return;
  if (o.trust) return trustFolder(home, root);
  if (o.print || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`This folder is not trusted yet: ${root}\nRun blackwall there once and answer the question, or add --trust.`);
  const found = runnableIn(root).map((x) => `    ${clean(x)}\n`).join('');
  const question = (`\n  Do you trust the files in this folder?\n    ${clean(root)}\n\n  Working here can run programs that the folder brings along: its checks,\n  and the settings and hooks that engines such as Claude Code load from it.\n${found ? `\n  Found here:\n${found}` : ''}\n    1. Yes, I trust this folder\n    2. No, exit\n\n  Type 1 or 2: `);
  const answer = await askPerson(question, async () => {});
  if (!/^\s*(1|y|yes)\s*$/i.test(answer ?? '')) {
    console.log('  Nothing was read or run.');
    process.exit(1);
  }
  trustFolder(home, root);
}

/** These are slash commands with another spelling. Their arguments go through untouched. */
const DIRECT: Record<string, string> = { doctor: 'doctor', plugin: 'plugin', plugins: 'plugin', mcp: 'mcp', import: 'import', config: 'config', skills: 'skills', usage: 'usage', status: 'status', commands: 'help' };

async function main(): Promise<void> {
  const [first, ...others] = process.argv.slice(2);
  // The agent and the checks get this name. Turbo, settings and answers are the person's to give.
  if (process.env.BLACKWALL_INSIDE && sameFolder(process.env.BLACKWALL_INSIDE, homeDir()) && !['-v', '--version', '-h', '--help', 'help'].includes(first))
    throw new Error('This was started from inside a Blackwall run. Only the person may use the command of Blackwall, in a terminal of their own.');
  if (first && Object.hasOwn(DIRECT, first)) {
    const { api, leave } = await connect();
    try {
      // A command that only asks something gets no project from a folder nobody vouched for.
      const { project } = isTrusted(homeDir(), process.cwd()) ? await api('POST', '/api/projects', { root: process.cwd() }).catch(() => ({ project: undefined })) : { project: undefined };
      const r: Answer = await api('POST', '/api/command', { line: `/${DIRECT[first]} ${others.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`, session: { projectId: project?.id } });
      if (r.error) throw new Error(clean(r.text ?? ''));
      console.log(clean(r.text ?? ''));
    } finally {
      await leave();
    }
    return;
  }
  const { values: o, positionals: p } = parse();
  if (o.version) return console.log(VERSION);
  if (o.help || p[0] === 'help') return console.log(HELP);
  if (o.print) {
    let text = p.join(' ');
    if (!process.stdin.isTTY) {
      let piped = '';
      // A script may leave the input open without ever writing to it.
      const quiet = text ? setTimeout(() => process.stdin.destroy(), 3000) : undefined;
      try {
        for await (const chunk of process.stdin.setEncoding('utf8')) {
          clearTimeout(quiet);
          if ((piped += chunk).length > 10_000_000) throw new Error('More than 10 MB came in. Save it to a file and name the file.');
        }
      } catch (e) {
        if (piped || !process.stdin.destroyed) throw e;
      }
      clearTimeout(quiet);
      text = [text, piped.trim()].filter(Boolean).join('\n\n');
    }
    if (!text) throw new Error('Say what to do: blackwall -p "explain this project"');
    await askTrust(process.cwd(), o);
    process.exitCode = await runTask(text, o);
    return;
  }
  switch (p[0]) {
    case 'run': {
      if (!p[1]) throw new Error('Say what to do: blackwall run "fix the failing test"');
      await askTrust(process.cwd(), o);
      process.exitCode = await runTask(p.slice(1).join(' '), o);
      return;
    }
    case 'undo': {
      if (!p[1]) throw new Error('Name the run: blackwall undo <run>. See blackwall runs.');
      if (p[2]) throw new Error(`Did you mean --step ${p[2]}? Nothing was undone.`); // without this, everything would be
      if (o.step !== undefined && !/^\d+$/.test(o.step)) throw new Error('--step needs a whole number of 0 or more, for example --step 3. Nothing was undone.');
      const { api, leave } = await connect();
      try {
        const step = Number(o.step ?? 0);
        const plan = await api('GET', `/api/runs/${encodeURIComponent(p[1])}/undo?step=${step}`);
        const r = await api('POST', `/api/runs/${encodeURIComponent(p[1])}/undo`, { step, force: o.force ? plan.map((i: any) => i.path) : [] });
        for (const f of r.restored) console.log(`  put back  ${f}`);
        for (const s of r.skipped) console.log(`  left alone  ${s.path}: ${s.reason}`);
        if (r.skipped.length) console.log('Use --force to overwrite the files that were left alone.');
        if (!plan.length) console.log('There is nothing to undo.');
      } finally {
        await leave();
      }
      return;
    }
    case 'runs': {
      const { api, leave } = await connect();
      // The folders are not read again for a list, so it says what held at the end of each run.
      for (const r of (await api('GET', '/api/state')).runs) console.log(`${r.id}  ${new Date(r.createdAt).toLocaleString()}  ${r.engineId.padEnd(10)} ${(r.verdict === 'proven' ? 'proven when it ended' : VERDICT[r.verdict as keyof typeof VERDICT]).padEnd(22)} ${clean(r.title)}`);
      return leave();
    }
    case 'engines': {
      const { api, leave } = await connect();
      for (const e of (await api('GET', '/api/state')).engines) console.log(`${e.id.padEnd(24)} ${e.label}`);
      return leave();
    }
    case 'demo': {
      const { startDemo } = await import('./demo.ts');
      return openUp(undefined, o, true, async () => {
        const s = await startDemo();
        const client = clientFor(s.port, s.token);
        return { url: s.url, client, api: client.api, close: s.close, leave: s.close, own: true };
      });
    }
    case 'eye': {
      const { live, depth } = abilityOf(process.stdin, process.stdout);
      if (!live) throw new Error('The Eye needs a terminal.');
      await showEye({ input: process.stdin, out: process.stdout, depth, mouse: { ...UI_DEFAULTS, ...loadSettings(homeDir()).ui }.mouse });
      return;
    }
    default: {
      const only = p[0] === 'chat';
      const name = only ? p[1] : p[0];
      const folder = name && resolve(name);
      if (folder && !existsSync(folder)) throw new Error(`"${name}" is not a command or a folder. Try blackwall --help.`);
      if (!o.continue && !o.resume) refuse(o, ['read-only', 'permission-mode', 'limit', 'max-budget-usd', 'only', 'name'], 'goes with a task: blackwall run "what to do". In the prompt there is /plan for looking without changing.');
      refuse(o, ['output-format', 'yes-to-nothing'], 'goes with a task: blackwall -p "what to do".');
      await askTrust(folder || process.cwd(), o);
      return openUp(folder || undefined, o, !only);
    }
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
