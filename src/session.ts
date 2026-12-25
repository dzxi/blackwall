// The conversation in a terminal. Lines go to the same commands as on the page, and what runs do comes back over the same stream.
// The line editor is Node's; this file adds the menu under it, the state of the run, and questions.
import { emitKeypressEvents, createInterface, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { Answer, Session } from './commands.ts';
import { filesFor, mentionOf, menuFor, type Entry, type Hit } from '../ui/match.js';
import { onPath, start } from './proc.ts';
import { isActive } from './runner.ts';
import { clean, fit, painter, showEye, TerminalEye, eyeLines, width, type Ability, type Scene, type Tone } from './term.ts';
import type { Ask, Run, TraceEvent } from './types.ts';

export interface Client {
  api(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<any>;
  /** calls back for everything the server tells the page, until aborted */
  listen(on: (type: string, data: any) => void, signal: AbortSignal): Promise<void>;
}

export interface Chat {
  client: Client;
  /** this process is Blackwall itself, so leaving ends its runs */
  own: boolean;
  /** the address of the page, when it was opened too */
  page?: string;
  root?: string;
  input: Scene['input'];
  out: Scene['out'];
  ability: Ability;
  motion: boolean;
  mouse: boolean;
  /** ring when a run needs the person or has ended */
  notify?: boolean;
  /** already typed while the Eye was open */
  typed?: string;
  session?: Session;
}

export const VERDICT = { proven: 'proven', weakened: 'checks pass, but the tests were weakened', failing: 'checks fail', stale: 'proof is out of date', unproven: 'not proven', 'no-checks': 'no checks set up', unchanged: 'nothing changed' } as const;

// ---------- the menu ----------

const required = (e: Entry) => /^</.test(e.args ?? '');
export { menuFor };

// ---------- what the log looks like in a terminal ----------

const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
const short = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** One event of the log as lines, or nothing when it says nothing new. */
export function lineOf(e: TraceEvent, ink: (tone: Tone, text: string) => string = (_, t) => t): string | undefined {
  const d = e.data;
  const pad = '       ';
  switch (e.type) {
    case 'text': return `\n${prose(clean(d.text), ink)}\n`;
    case 'tool': return `${ink('dim', `  ${String(e.step).padStart(3)}  `)}${ink(d.effect === 'read' ? 'dim' : 'ash', clean(d.label))}`;
    case 'gate': return d.verdict === 'deny' ? ink('hot', `${pad}stopped: ${clean(d.reason)}`) : d.verdict === 'late' ? ink('hot', `${pad}happened without asking: ${clean(d.reason)}`) : undefined;
    case 'snapshot': return d.by === 'agent' && d.changes.length ? ink('cold', d.changes.slice(0, 8).map((c: any) => `${pad}${c.kind === 'add' ? '+' : c.kind === 'delete' ? '-' : '~'} ${clean(c.path)}`).join('\n') + (d.changes.length > 8 ? `\n${pad}and ${d.changes.length - 8} more` : '')) : undefined;
    case 'violation': return ink('hot', `${pad}breaks "${clean(d.rule)}" at ${clean(d.path)}${d.line ? `:${d.line}` : ''}`);
    case 'receipt': return `${ink(d.ok ? 'ice' : 'hot', `  check ${d.ok ? 'passed' : d.notRun ? `NOT RUN, ${d.notRun}` : 'FAILED'}: ${clean(d.name)}`)}${ink('dim', ` (${(d.durationMs / 1000).toFixed(1)} s)`)}${d.ok ? '' : `\n${clean(d.tail)}`}`;
    case 'tamper': return ink('hot', d.findings.map((t: any) => `  test weakened: ${clean(t.path)}${t.line ? `:${t.line}` : ''} ${clean(t.text)}`).join('\n'));
    case 'prompt': return d.source === 'you' ? undefined : ink('dim', `  sent back to the agent (${d.source})`);
    case 'note': return ink(d.level === 'warn' ? 'ember' : 'dim', `  ${clean(d.text)}`);
    default: return undefined;
  }
}

/** Enough Markdown for an answer: headings, code, bold. */
function prose(text: string, ink: (tone: Tone, text: string) => string): string {
  let code = false;
  return text.split('\n').map((l) => {
    if (/^\s*```/.test(l)) return (code = !code), ink('dim', l);
    if (code) return ink('ice', l);
    if (/^#{1,4} /.test(l)) return ink('frost', l.replace(/^#+ /, '').toUpperCase());
    return l.replace(/\*\*(.+?)\*\*/g, (_, t: string) => ink('frost', t)).replace(/`([^`]+)`/g, (_, t: string) => ink('ice', t));
  }).join('\n');
}

const LOOKS = ['<( | )>', '<( | )>', '<(|  )>', '<( | )>', '<(  |)>', '<( | )>', '<(---)>', '<( | )>'];

// ---------- the conversation ----------

export async function chat(o: Chat): Promise<void> {
  const { client, input, out, ability } = o;
  const { api } = client;
  const ink = painter(ability.depth);
  const spark = ability.blocks ? ' \u2581\u2582\u2583\u2584\u2585\u2586\u2587\u2588' : ' .:-=+*#@';
  let session: Session = o.session ?? {};
  let commands: Entry[] = [];
  let run: Run | undefined;
  let asides = new Set<string>();
  let asks: (Ask & { since: number })[] = [];
  let doing = '';
  let tail = ''; // the text being written right now
  let rate = Array<number>(24).fill(0);
  let fresh = 0;
  let spent = { usd: 0, tokens: 0, partial: false };
  let sel = 0;
  let closed = ''; // the line for which the menu was closed with Esc
  let more = ''; // lines continued with a backslash
  let pastes: string[] = [];
  let focus = false;
  let leaving = 0;
  let busy = false; // a command is on its way
  const eye = new TerminalEye();
  let drawn = false;
  let paused = false;
  const seen = new Map<string, number>();
  const held = new Map<string, TraceEvent[]>(); // events that came while older ones were being read
  const gone = new AbortController();
  let leave = () => {};
  const left = new Promise<void>((r) => (leave = r));

  const keys = new PassThrough();
  emitKeypressEvents(keys);
  const typing = new PassThrough();
  const rl = createInterface({ input: typing, output: out, terminal: true, historySize: 200, prompt: '' });
  /** The wall on its side: the agent's red, the slit, your blue. */
  const rule = () => {
    const cols = out.columns || 80;
    const half = Math.floor((cols - 2) / 2);
    return `${ink('hot', '\u2500'.repeat(half))}${ink('frost', '\u2542')}${ink('ice', '\u2500'.repeat(cols - 2 - half))}`;
  };
  const mark = () => `${(run ? run.turbo : session.turbo) ? ink('hot', 'TURBO ') : ''}${ink(run && isActive(run) ? 'hot' : 'ice', '> ')}`;
  const setPrompt = () => rl.setPrompt(more ? ink('dim', '. ') : `${rule()}\n${mark()}`);
  /** Shift+Tab. What is typed stays where it is. */
  const turbo = async () => {
    const r: Answer = await api('POST', '/api/command', { line: '/turbo', session });
    if (r.session) session = r.session;
    if (run && r.session) run.turbo = r.session.turbo;
    print(ink(r.session?.turbo ? 'hot' : 'ice', `  ${clean(r.text ?? '')}`));
  };

  // ---------- drawing ----------

  const place = () => {
    const cols = out.columns || 80;
    const lead = rl.getPrompt().split('\n');
    const total = width(lead.at(-1)!) + width(rl.line);
    return { cols, cur: rl.getCursorPos(), rows: lead.length - 1 + Math.floor(total / cols), end: total % cols };
  };
  const question = () => asks[0];
  let files: { typed?: string; list: string[] } = { list: [] };
  /** What fits the line: commands after "/", files after "@". The files are asked for, and drawn when they come. */
  const menuNow = (): Hit[] => {
    if (rl.line === closed) return [];
    const typed = rl.cursor === rl.line.length ? mentionOf(rl.line) : undefined;
    if (typed === undefined) return menuFor(rl.line, commands);
    if (files.typed !== typed) {
      files = { typed, list: [] };
      const asked = files;
      api('GET', `/api/files?project=${session.projectId ?? ''}&run=${session.runId ?? ''}&q=${encodeURIComponent(typed)}`).then((list) => {
        asked.list = list;
        if (files === asked) render();
      }, () => {});
    }
    return filesFor(rl.line, files.list);
  };
  /** The bell, and a system notification where the terminal has them. The words are fixed: an agent's own could carry control codes. */
  const ring = (words: string) => void (o.notify && out.write(`\x1b]9;Blackwall: ${words}\x07\x07`));

  // ---------- the Eye above the chat ----------

  // Nine rows of Eye and a line under it. The terminal scrolls only what is below them.
  // shortcut: what scrolls out of such a region is not kept in scrollback; the page and /export have all of it.
  const EYE_ROWS = 10;
  let top = 0; // rows held by the Eye; 0 when the window is too small or nothing moves
  let foot = 0; // rows from the first row of the input down to the foot of the window
  const toFoot = () => `\x1b[${out.rows || 24};1H`;
  const fits = () => (o.motion && (out.columns || 80) >= 76 && (out.rows || 24) >= 22 ? EYE_ROWS : 0);
  /** Setting the region moves the cursor, so it is saved around it. */
  const margins = () => `\x1b7${top ? `\x1b[${top + 1};${out.rows}r` : '\x1b[r'}\x1b8`;
  /** Moves what is on the screen into the scrollback and starts the chat below the Eye. */
  function pin(): void {
    top = fits();
    out.write(`\r${'\n'.repeat(out.rows || 24)}${top ? `\x1b[${top + 1};${out.rows}r` : ''}${toFoot()}`);
    foot = 0;
  }
  function paintEye(cols: number): string {
    if (!top) return '';
    const indent = ' '.repeat(Math.max(0, Math.floor((cols - 28) / 2)));
    const rows = eyeLines(eye, 28, top - 1, ability.depth).map((line) => `\x1b[2K${indent}${line}`);
    return `\x1b7\x1b[H${[...rows, `\x1b[2K${rule()}`].join('\r\n')}\x1b8`;
  }

  function below(cols: number): string[] {
    const lines: string[] = [];
    const ask = question();
    const room = Math.max(3, (out.rows || 24) - 8 - top);
    lines.push(rule());
    if (ask) {
      const gate = ask.kind === 'gate';
      lines.push(ink('hot', '| ') + ink('frost', fit(gate ? `The agent wants to: ${clean(ask.label ?? '')}` : clean(ask.text).split('\n')[0], cols - 3)));
      if (gate) lines.push(ink('hot', '| ') + fit(clean(ask.text), cols - 3));
      else for (const [i, x] of (ask.options ?? []).entries()) lines.push(ink('hot', '| ') + fit(`${i + 1}  ${clean(x)}`, cols - 3));
      const grant = ask.judgement?.grant && clean(ask.judgement.grant.pattern);
      lines.push(ink('hot', '| ') + ink('dim', fit(!gate ? 'Type your answer, or a number.' : ask.judgement?.effect === 'destructive' ? 'This can destroy something. Type yes and Enter to let it through once, or n for no.' : `y once${grant ? `   r in this run   p always in this project (${grant})` : ''}   n no   or type what to do instead`, cols - 3)));
      return lines;
    }
    const menu = menuNow();
    if (menu.length) {
      const show = Math.min(8, room);
      sel = Math.min(sel, menu.length - 1);
      const from = Math.max(0, Math.min(sel - show + 1, menu.length - show));
      const wide = Math.min(Math.max(...menu.slice(from, from + show).map((m) => width(m.text))), Math.floor(cols * 0.45));
      for (const [i, m] of menu.slice(from, from + show).entries()) {
        const on = i + from === sel;
        const name = fit(clean(m.text), wide);
        lines.push(`${on ? ink('hot', '| ') : '  '}${ink(on ? 'frost' : 'cold', name)}${' '.repeat(Math.max(0, wide - width(name)))}  ${ink('dim', fit(clean(m.about).replace(/\s+/g, ' '), Math.max(4, cols - wide - 6)))}`);
      }
      if (menu.length > show) lines.push(ink('dim', `  ${sel + 1} of ${menu.length}`));
      return lines;
    }
    if (rl.line.startsWith('/') && rl.line.includes(' ')) {
      const e = commands.find((x) => rl.line.slice(1).split(' ')[0] === x.name);
      if (e?.args) lines.push(ink('dim', fit(`  /${e.name} ${e.args}`, cols - 1)));
    }
    if (run && isActive(run)) {
      const written = clean(tail).trimEnd().split('\n').at(-1) ?? '';
      // What the agent is writing goes above the rule.
      if (written) lines.unshift(ink('dim', fit(`  ${written.slice(-(cols - 4))}`, cols - 1)));
      const top = Math.max(1, ...rate);
      const eye = o.motion ? LOOKS[Math.floor(Date.now() / 420) % LOOKS.length] : LOOKS[0];
      const facts = [run.engineId, doing || run.state, `step ${run.step}`, spent.tokens ? `${short(spent.tokens)} tokens` : '', spent.usd ? `$${spent.usd.toFixed(3)}${spent.partial ? '+' : ''}` : '', clock(Date.now() - turnBegan), ].filter(Boolean).join('  ');
      const graph = rate.map((v) => spark[v ? Math.max(1, Math.round((v / top) * (spark.length - 1))) : 0]).join('');
      lines.push(`${top ? '' : ink('hot', eye) + ' '}${ink('ash', fit(facts, Math.max(10, cols - 36)))}  ${ink('ember', cols > 70 ? graph : '')}`);
    } else lines.push(ink('dim', fit(`  ${busy ? 'one moment' : `${session.runId ? 'Goes on in this conversation.' : 'Say what should be done.'}  / for commands${Date.now() - leaving < 3000 ? '   Ctrl+C again to leave' : ''}`}`, cols - 1)));
    return lines;
  }

  function render(): void {
    if (paused || gone.signal.aborted) return;
    const { cols, cur, rows, end } = place();
    const lines = below(cols);
    const down = rows - cur.rows;
    // What was drawn below got shorter: bring the chat down, so the input stays at the foot.
    const need = rows + 1 + lines.length;
    const gap = foot - need;
    foot = need;
    out.write(`\x1b[?2026h\x1b[?25l${paintEye(cols)}${gap > 0 ? `\x1b[${gap}T\x1b[${gap}B` : ''}${down ? `\x1b[${down}B` : ''}\x1b[${end + 1}G\x1b[J${lines.map((l) => `\r\n${l}`).join('')}${lines.length + down ? `\x1b[${lines.length + down}A` : ''}\x1b[${cur.cols + 1}G\x1b[?25h\x1b[?2026l`);
    drawn = true;
  }
  function clearBelow(): void {
    const { cur, rows, end } = place();
    const down = rows - cur.rows;
    if (drawn) out.write(`${down ? `\x1b[${down}B` : ''}\x1b[${end + 1}G\x1b[J${down ? `\x1b[${down}A` : ''}\x1b[${cur.cols + 1}G`);
    drawn = false;
  }
  /** Puts text above the line that is being typed. */
  function print(text: string): void {
    if (gone.signal.aborted) return;
    const { cur, cols } = place();
    foot = Math.max(0, foot - text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(width(line) / cols)), 0));
    // Node moves up by the rows it drew before, so they are given back to it.
    out.write(`${cur.rows ? `\x1b[${cur.rows}A` : ''}\r\x1b[J${text}\n${'\n'.repeat(cur.rows)}`);
    drawn = false;
    setPrompt();
    rl.prompt(true);
    render();
  }

  // ---------- following runs ----------

  let turnBegan = Date.now();
  let ticker: NodeJS.Timeout | undefined;
  const tick = () => {
    rate = [...rate.slice(1), fresh];
    fresh = 0;
    if (o.motion) eye.step(0.21, eye.target());
    render();
  };
  function watch(): void {
    const on = !!run && isActive(run);
    if (on && !ticker) (turnBegan = Date.now()), (rate = rate.map(() => 0)), (ticker = setInterval(tick, o.motion ? 210 : 1000));
    if (!on && ticker && !o.motion) (clearInterval(ticker), (ticker = undefined));
    setPrompt();
  }

  async function follow(id: string, from = 0): Promise<void> {
    if (seen.has(id)) return;
    seen.set(id, from);
    held.set(id, []);
    const old: TraceEvent[] = await api('GET', `/api/runs/${id}/events?last=1000&after=${from}`);
    const queue = held.get(id)!;
    held.delete(id);
    for (const e of [...old, ...queue]) take(e);
  }
  function take(e: TraceEvent): void {
    const last = seen.get(e.runId);
    if (last === undefined) return;
    if (held.has(e.runId)) return void held.get(e.runId)!.push(e);
    if (e.seq <= last) return;
    seen.set(e.runId, e.seq);
    if (run?.id === e.runId) run.step = Math.max(run.step, e.step);
    const beside = asides.has(e.runId);
    if (!beside && e.runId !== session.runId) return;
    if (e.type === 'text') tail = '';
    if (beside) return void (e.type === 'text' && print(ink('cold', `\n  Beside the conversation:\n${clean(e.data.text).replace(/^/gm, '  ')}\n`)));
    if (focus && !['text', 'receipt', 'tamper', 'violation'].includes(e.type)) return;
    const line = lineOf(e, ink);
    if (line !== undefined) print(line);
  }

  async function finished(id: string): Promise<void> {
    if (asides.delete(id)) return;
    if (id !== session.runId) return;
    const now = await api('GET', `/api/runs/${id}`);
    if (id !== session.runId) return;
    if (Date.now() - turnBegan > 10_000) ring(now.run.state === 'done' ? 'the run has ended' : `the run is ${now.run.state}`);
    run = now.run;
    watch();
    const cost = now.spend.usd ? `, $${now.spend.usd.toFixed(3)}${now.spend.partial ? ' or more' : ''}` : now.spend.tokens ? `, ${short(now.spend.tokens)} tokens` : '';
    print(ink(now.verdict === 'proven' ? 'ice' : ['failing', 'weakened'].includes(now.verdict) ? 'hot' : 'cold', `  ${now.run.state}, ${VERDICT[now.verdict as keyof typeof VERDICT]}`) + ink('dim', `, ${now.files} file${now.files === 1 ? '' : 's'} changed${cost}${now.run.stateReason ? `. ${clean(now.run.stateReason)}` : ''}`));
  }

  const on = (type: string, d: any): void => {
    const mine = (id: string) => id === session.runId || asides.has(id);
    if (type === 'event') take(d);
    else if (type === 'run' && d.id === session.runId) (run = d), watch();
    else if (type === 'delta' && d.runId === session.runId) (fresh += d.text.length), (tail = d.kind === 'text' ? (tail + d.text).slice(-2000) : tail);
    else if (type === 'spend' && d.runId === session.runId) spent = { usd: d.spend?.usd ?? 0, tokens: d.spend?.tokens ?? 0, partial: !!d.spend?.partial };
    else if (type === 'pulse' && d.runId === session.runId) doing = d.doing;
    else if (type === 'ask' && mine(d.runId)) asks.push({ ...d, since: Date.now() }), ring('a run needs your answer');
    else if (type === 'answered') asks = asks.filter((a) => a.askId !== d.askId);
    else if (type === 'finished' && mine(d.runId)) void finished(d.runId).catch(() => {});
    else return;
    if (!ticker) render();
  };

  // ---------- what the person does ----------

  async function refresh(): Promise<void> {
    commands = await api('GET', `/api/commands?project=${session.projectId ?? ''}&run=${session.runId ?? ''}`);
  }

  async function submit(line: string): Promise<void> {
    const ask = question();
    if (ask) return answer(ask, line);
    if (line.endsWith('\\')) {
      more += `${line.slice(0, -1)}\n`;
      setPrompt();
      return void rl.prompt();
    }
    const text = (more + line).replace(/\[pasted (\d+): \d+ lines\]/g, (all, n: string) => pastes[Number(n) - 1] ?? all);
    more = '';
    setPrompt();
    if (!text.trim()) return void rl.prompt();
    pastes = [];
    busy = true;
    rl.prompt();
    render();
    let r: Answer;
    try {
      r = await api('POST', '/api/command', { line: text, session });
    } catch (e) {
      r = { text: `Blackwall does not answer: ${(e as Error).message}`, error: true };
    }
    busy = false;
    const before = session.runId;
    if (r.session) session = r.session;
    if (r.aside) (asides.add(r.aside.id), print(ink('dim', '  Asked beside the conversation.')));
    if (r.act) await act(r);
    if (r.text && !(r.act?.do === 'copy' && r.error)) print(r.error ? ink('ember', clean(r.text)) : clean(r.text));
    if (r.run) run = r.run;
    if (session.runId !== before) {
      spent = { usd: 0, tokens: 0, partial: false };
      tail = doing = '';
      if (!r.run) run = session.runId ? (await api('GET', `/api/runs/${session.runId}`)).run : undefined;
      if (session.runId && !r.run && !seen.has(session.runId)) await showEnd(session.runId);
    }
    watch();
    if (r.run) await follow(r.run.id);
    if (r.aside) await follow(r.aside.id);
    void refresh().catch(() => {});
    render();
  }

  /** Going back to a run: the last things that were said, and from then on everything new. */
  async function showEnd(id: string): Promise<void> {
    const events: TraceEvent[] = await api('GET', `/api/runs/${id}/events?last=200`);
    const said = events.filter((e) => e.type === 'text' || (e.type === 'prompt' && e.data.source === 'you')).slice(-4);
    for (const e of said) print(e.type === 'prompt' ? ink('ice', `> ${clean(e.data.text).slice(0, 600)}`) : lineOf(e, ink)!);
    seen.set(id, events.at(-1)?.seq ?? 0);
  }

  async function act(r: Answer): Promise<void> {
    switch (r.act!.do) {
      case 'exit': return tryLeave();
      case 'focus': focus = !focus; return print(ink('dim', focus ? '  Only answers and proof from now on. /focus shows everything again.' : '  Every step shows again.'));
      case 'clear':
        if (run) seen.delete(run.id);
        run = undefined;
        asks = asks.filter((ask) => asides.has(ask.runId));
        drawn = false;
        out.write(`\x1b[2J\x1b[3J${toFoot()}`);
        foot = 0;
        return;
      case 'background':
        if (run) print(ink('dim', '-'.repeat(Math.min(60, (out.columns || 80) - 1))));
        return;
      case 'copy': case 'save':
        if (!(await toClipboard(r.act!.data ?? '', out))) r.text = 'The clipboard could not be reached. Use /export <filename>.';
        return;
      case 'eye': {
        paused = true;
        clearBelow();
        input.off('data', onData);
        out.write('\x1b7\x1b[r\x1b8'); // the opening gets the whole window
        const { quit } = await showEye({ input, out, depth: ability.depth, mouse: o.mouse });
        paused = false;
        out.write(margins());
        listenToKeys();
        rl.prompt(true);
        if (quit) leaving = Date.now();
      }
    }
  }

  async function answer(ask: Ask, line: string): Promise<void> {
    const text = line.trim();
    const choice = ask.kind === 'question' ? (ask.options?.[Number(text) - 1] ?? text) : text;
    if (!choice) return void rl.prompt();
    const body = ask.kind === 'question' ? { text: choice } : /^y(es)?$/i.test(text) && (ask.judgement?.effect !== 'destructive' || /^yes$/i.test(text)) ? { allow: true } : { allow: false, ...(!/^(no?|y)$/i.test(text) && { text }) };
    await settle(ask, body);
    rl.prompt();
  }
  async function settle(ask: Ask, body: object): Promise<void> {
    asks = asks.filter((a) => a !== ask);
    try {
      await api('POST', `/api/asks/${ask.askId}`, body);
      const b = body as { allow?: boolean; hold?: string; text?: string };
      if (ask.kind === 'gate') print(ink(b.allow ? 'ice' : 'ember', `  ${b.allow ? 'let through' : 'refused'}: `) + clean(ask.label ?? '').split('\n')[0] + (b.hold ? ink('dim', b.hold === 'run' ? ' (in this run)' : ' (in this project)') : ''));
    } catch {
      print(ink('dim', '  That question is settled already.'));
    }
  }

  function tryLeave(): void {
    const working = o.own && ((run && isActive(run)) || asides.size > 0);
    if (Date.now() - leaving < 3000 || !working) return leave();
    leaving = Date.now();
    print(ink('ember', '  A run is still working, and it stops when Blackwall closes. Once more to leave.'));
  }

  const setLine = (text: string) => (rl.write(null, { ctrl: true, name: 'e' }), rl.write(null, { ctrl: true, name: 'u' }), rl.write(text));

  function onKey(_: string | undefined, key: Key): void {
    const ask = question();
    const menu = ask ? [] : menuNow();
    const forward = () => typing.write(key.sequence);
    if (key.ctrl && key.name === 'c') {
      clearBelow();
      if (rl.line || more) (more = ''), setPrompt(), setLine('');
      else if (run && isActive(run) && Date.now() - leaving > 3000) {
        leaving = Date.now();
        print(ink('ember', '  Stopping the run. Its changes stay; /rewind takes them back.'));
        void api('POST', `/api/runs/${run.id}/stop`).catch(() => {});
      } else if (Date.now() - leaving < 3000) return leave();
      else leaving = Date.now();
    } else if (key.ctrl && key.name === 'd' && !rl.line) return tryLeave();
    else if (ask?.kind === 'gate' && !rl.line && !key.ctrl && !key.meta && /^[yrpn]$/i.test(key.sequence ?? '') && !(ask.judgement?.effect === 'destructive' && !/n/i.test(key.sequence!))) {
      // A key that was meant for the line must not answer a question that has only just appeared.
      if (Date.now() - ask.since < 700) return;
      const k = key.sequence!.toLowerCase();
      if ('rp'.includes(k) && !ask.judgement?.grant) return;
      void settle(ask, k === 'n' ? { allow: false } : { allow: true, hold: k === 'r' ? 'run' : k === 'p' ? 'project' : 'once' });
      return;
    } else if (key.ctrl && key.name === 'l') {
      // Readline would clear from the first row, which is the Eye's.
      out.write(`\x1b[${top + 1};1H\x1b[J${toFoot()}`);
      foot = 0;
      drawn = false;
      rl.prompt(true);
    } else if (key.name === 'tab' && key.shift) {
      if (!ask) void turbo().catch((e) => print(ink('ember', clean((e as Error).message))));
      return;
    } else if (menu.length && (key.name === 'up' || key.name === 'down')) sel = (sel + (key.name === 'up' ? menu.length - 1 : 1)) % menu.length;
    else if (menu.length && key.name === 'tab') setLine(menu[sel].value + (menu[sel].entry?.args || !menu[sel].entry ? ' ' : '')), (sel = 0);
    else if (key.name === 'tab') return;
    else if (key.name === 'escape') {
      if (menu.length) closed = rl.line;
      else if (run && isActive(run) && !rl.line) return onKey(undefined, { ctrl: true, name: 'c', sequence: '\x03' });
    } else if (key.name === 'return' || key.name === 'enter') {
      const pick = menu[sel];
      if (pick?.file && pick.value !== rl.line) return setLine(`${pick.value} `), (sel = 0), void setImmediate(render);
      // The marked entry is what Enter means, unless the line is a whole command already.
      if (pick?.entry && `/${pick.entry.name}` !== rl.line && !commands.some((e) => 'aliases' in e && e.aliases?.includes(rl.line.slice(1)))) {
        setLine(required(pick.entry) ? `${pick.value} ` : pick.value);
        sel = 0;
        if (required(pick.entry)) return void setImmediate(render);
      }
      rl.write(null, { ctrl: true, name: 'e' });
      clearBelow();
      foot = Math.max(0, foot - place().rows - 1);
      typing.write('\r');
      sel = 0;
    } else {
      if (closed && rl.line !== closed) closed = '';
      sel = 0;
      forward();
    }
    setImmediate(render);
  }

  /** Several lines at once are a paste, not a person who types: they become one piece of the message. */
  function paste(text: string): void {
    const body = clean(text.replace(/\r\n?/g, '\n')).trimEnd();
    if (!body.includes('\n')) return void rl.write(body);
    pastes.push(body);
    rl.write(`[pasted ${pastes.length}: ${body.split('\n').length} lines]`);
    render();
  }
  let pasting: string | undefined;
  const onData = (chunk: Buffer) => {
    let text = chunk.toString('utf8');
    if (o.mouse && pasting === undefined && !text.includes('\x1b[200~')) {
      text = eye.read(text, out, () => {});
      if (!text) return;
    }
    if (pasting !== undefined || text.includes('\x1b[200~')) {
      const [first, rest = ''] = pasting === undefined ? text.split('\x1b[200~') : ['', text];
      if (first) keys.write(first);
      pasting = (pasting ?? '') + rest;
      const end = pasting.indexOf('\x1b[201~');
      if (end < 0) return;
      const body = pasting.slice(0, end);
      text = pasting.slice(end + 6);
      pasting = undefined;
      paste(body);
      if (!text) return;
    }
    // Alone it is the key itself. Node would wait half a second to see whether it begins a longer code.
    if (text === '\x1b') return onKey(undefined, { name: 'escape', sequence: text });
    // The old console window does not mark a paste, but it arrives in one go.
    if (/[^\x1b]\r[^\n]/.test(text) && text.length > 6) return paste(text);
    keys.write(text);
  };
  const listenToKeys = () => {
    input.setRawMode(true);
    input.on('data', onData).resume();
    // The mouse is not asked for here: a terminal that reports it can no longer select text.
    out.write('\x1b[?2004h');
  };
  const restore = () => out.write('\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b7\x1b[r\x1b8\x1b[?25h');

  // ---------- begin and end ----------

  const stream = client.listen(on, gone.signal).catch((e) => {
    if (gone.signal.aborted) return;
    print(ink('hot', `  Blackwall is gone: ${(e as Error).message}`));
    leave();
  });
  if (o.root && !session.projectId) session.projectId = (await api('POST', '/api/projects', { root: o.root })).project.id;
  await refresh();
  const state = await api('GET', '/api/state');
  asks = state.asks.filter((a: Ask) => a.runId === session.runId).map((a: Ask) => ({ ...a, since: 0 }));
  keys.on('keypress', onKey);
  rl.on('line', (line) => void submit(line).catch((e) => print(ink('ember', clean((e as Error).message)))));
  const onSize = () => {
    const { cur } = place();
    top = fits();
    out.write(`${cur.rows ? `\x1b[${cur.rows}A` : ''}\r\x1b[J${margins()}${toFoot()}`);
    foot = 0;
    drawn = false;
    setPrompt();
    rl.prompt(true);
    render();
  };
  out.on('resize', onSize);
  process.on('exit', restore);
  listenToKeys();
  eye.open = 1;
  pin();
  greet(o, state, ink, eye);
  setPrompt();
  rl.prompt();
  if (session.runId) (run = (await api('GET', `/api/runs/${session.runId}`)).run), await showEnd(session.runId), watch();
  if (o.typed) rl.write(o.typed);
  if (o.motion && !ticker) ticker = setInterval(tick, 210);
  render();
  await left;
  clearBelow();
  gone.abort();
  clearInterval(ticker);
  out.off('resize', onSize);
  input.off('data', onData).pause();
  input.setRawMode(false);
  restore();
  process.off('exit', restore);
  rl.close();
  out.write('\n');
  await stream;
}

function greet(o: Chat, state: any, ink: (tone: Tone, text: string) => string, face: TerminalEye): void {
  const cols = o.out.columns || 80;
  const still = !o.motion && cols >= 76;
  const engine = state.engines.find((e: any) => e.id === (o.session?.engineId ?? state.defaultEngine));
  const working = state.runs.filter(isActive).length;
  const facts = [
    ink('frost', `BLACKWALL ${state.version}`),
    '',
    `${ink('dim', 'project  ')}${o.root ? fit(clean(o.root), cols - (still ? 42 : 11)) : 'none, pick one with /cd <folder>'}`,
    `${ink('dim', 'engine   ')}${engine ? fit(clean(engine.label), cols - (still ? 42 : 11)) : ink('ember', 'none found, see /doctor')}`,
    `${ink('dim', 'today    ')}${state.today.calls ? `${short(state.today.tokens)} tokens${state.today.usd ? `, $${state.today.usd.toFixed(2)}` : ''}` : 'nothing spent'}${working ? `, ${working} working` : ''}`,
    `${ink('dim', 'page     ')}${o.page ? 'open the link below when you want' : 'run blackwall in another tab'}`,
  ];
  const eye = still ? eyeLines(face, 28, 9, o.ability.depth) : [];
  const rows = Math.max(eye.length, facts.length);
  const at = Math.floor((eye.length - facts.length) / 2);
  const lines = Array.from({ length: eye.length ? rows : facts.length }, (_, i) => ` ${eye.length ? `${eye[i]}   ` : ''}${facts[eye.length ? i - at : i] ?? ''}`);
  lines.push('');
  if (o.page) lines.push(ink('dim', o.page), '');
  o.out.write(`\n${lines.join('\n')}\n`);
}

function toClipboard(text: string, out: NodeJS.WriteStream): Promise<boolean> {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return Promise.resolve(out.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`) || true);
  return new Promise((done) => {
    const child = process.platform === 'win32' ? start(onPath('clip'), [], { stdio: ['pipe', 'ignore', 'ignore'] }) : start('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => done(false)).on('close', (code) => done(code === 0));
    child.stdin!.on('error', () => {});
    // clip.exe reads the old code page unless the text starts with this mark.
    child.stdin!.end(process.platform === 'win32' ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf16le')]) : text);
  });
}
