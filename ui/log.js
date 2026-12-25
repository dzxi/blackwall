// The log of a run, split by the wall: left what the agent said and tried, right what is true on your side.
import { api, clock, doing, fill, h, place, plural, prose, span, visible } from './dom.js';

const EFFECT = { read: 'reads', write: 'changes files', unknown: 'runs', outside: 'reaches outside the project', network: 'uses the network', destructive: 'can destroy' };
const FROM = { you: 'You', checks: 'Checks, sent back', rules: 'Rules, sent back', review: 'Your review', handover: 'Handover', goal: 'Goal, not reached yet', plugin: 'A plugin' };
const SAID = { quiet: 'Read only', passed: 'Passed', sent: 'Sent through', held: 'Held for you', stopped: 'Stopped', late: 'Happened without asking' };
const SIGN = { add: '+', modify: '~', delete: '−' };
const typed = new Map(); // askId -> an answer begun and not sent: the card is made again whenever its run is opened

export class Log {
  /** `on`: {undo(step), fork(step), answered()} */
  constructor(list, wall, on) {
    this.list = list;
    this.wall = wall;
    this.on = on;
    this.clear();
    this.scroller = list.parentElement;
    this.scroller.addEventListener('scroll', () => this.marks(), { passive: true });
    new ResizeObserver(() => this.marks()).observe(list);
  }

  clear() {
    this.calls = new Map(); // callId -> row
    this.steps = new Map(); // step -> row
    this.asks = new Map(); // askId -> card
    this.rows = [];
    this.events = [];
    this.last = 0;
    this.list.replaceChildren();
  }

  marks() {
    const { offsetTop, clientHeight } = this.scroller;
    this.wall.set(this.rows.filter((r) => r.kind && r.el.isConnected).filter((r) => r.el.offsetHeight !== 0).map((r) => ({ y: this.at(r), kind: r.kind, at: r.came })).filter((m) => m.y > offsetTop && m.y < offsetTop + clientHeight));
  }

  /** Where a row meets the wall, measured on the canvas. */
  at(r) {
    return r.el.offsetTop - this.scroller.scrollTop + this.scroller.offsetTop + 19;
  }

  row(e, kind) {
    const r = { step: e.step, kind, left: h('div', { class: 'beyond' }), sr: h('span', { class: 'sr' }, SAID[kind]), right: h('div', { class: 'here' }) };
    r.el = h('li', { class: this.live ? 'row new' : 'row', 'data-step': e.step }, r.left, h('div', { class: 'gap' }, r.sr), r.right);
    this.rows.push(r);
    this.list.append(r.el);
    return r;
  }

  mark(r, kind) {
    r.kind = kind;
    fill(r.sr, SAID[kind]);
    r.el.dataset.kind = kind;
    if (this.live) r.came = performance.now();
    if (this.live) this.wall.strike(this.at(r), kind === 'quiet' ? 0.35 : 1);
  }

  /** Adds one event. Events must come in order. */
  add(e) {
    if (e.seq <= this.last) return;
    const near = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 90;
    this.put(e);
    if (near) this.scroller.scrollTop = this.scroller.scrollHeight;
    this.marks();
  }

  put(e) {
    this.last = e.seq;
    this.events.push(e);
    this[`on_${e.type}`]?.(e, e.data);
  }

  /** Puts older events above. A result needs the row of its call, so every row is made again. */
  prepend(older) {
    const all = [...older, ...this.events];
    const { live, scroller } = this;
    const below = scroller.scrollHeight - scroller.scrollTop;
    this.live = false;
    this.clear();
    all.forEach((e) => this.put(e));
    this.live = live;
    scroller.scrollTop = scroller.scrollHeight - below;
    this.marks();
  }

  on_prompt(e, d) {
    const r = this.row(e);
    const long = d.text.length > 700;
    r.right.append(h('p', { class: 'who' }, FROM[d.source] ?? d.source, h('time', null, clock(e.at))),
      long ? h('details', null, h('summary', null, d.text.trim().split('\n')[0].slice(0, 160)), h('div', { class: 'said' }, d.text)) : h('div', { class: 'said' }, d.text));
    this.mark(r, 'sent');
  }

  on_text(e, d) {
    this.row(e).left.append(prose(d.text));
  }

  on_thinking(e, d) {
    this.row(e).left.append(h('details', { class: 'thought' }, h('summary', null, 'Thought'), prose(d.text)));
  }

  on_tool(e, d) {
    const r = this.row(e);
    this.calls.set(d.callId, r);
    this.steps.set(e.step, r);
    r.call = d; // until it is judged or over: a question may still come for it
    r.el.dataset.tool = '';
    r.output = h('div', { class: 'output' });
    r.status = h('span', { class: 'status' });
    r.left.append(h('details', { class: 'call' },
      h('summary', null, h('span', { class: 'step' }, e.step), h('code', null, visible(d.label)), h('span', { class: 'effect', 'data-effect': d.effect }, EFFECT[d.effect]), r.status),
      parts(d.segments),
      h('pre', null, input(d)), r.output));
    this.mark(r, d.effect === 'read' ? 'quiet' : 'passed');
  }

  on_gate(e, d) {
    const r = this.calls.get(d.callId);
    if (!r) return;
    r.call = undefined;
    this.mark(r, d.verdict === 'deny' ? 'stopped' : d.verdict === 'late' ? 'late' : 'passed');
    if (d.verdict === 'deny' && d.by !== 'you') r.right.append(h('p', { class: 'stopped' }, h('b', null, 'Stopped. '), visible(d.reason)));
    if (d.verdict === 'late') r.right.append(h('p', { class: 'stopped' }, h('b', null, 'This engine did not ask first. '), visible(d.reason), ' You can go back to before it.'));
  }

  on_tool_result(e, d) {
    const r = this.calls.get(d.callId);
    if (!r) return;
    r.call = undefined;
    const failed = !d.ok && r.kind !== 'stopped';
    fill(r.status, failed && 'failed', d.durationMs > 2000 && ` ${span(d.durationMs)}`);
    r.el.classList.toggle('failed', failed);
    fill(r.output, h('pre', null, d.output || 'No output.'), handles(d.output));
  }

  on_snapshot(e, d) {
    if (d.by === 'undo' || d.by === 'return') return;
    const r = d.by === 'agent' && this.steps.get(e.step) || this.row(e);
    const words = { outside: 'Changed by you or another program', checks: 'Changed by the checks' }[d.by];
    const shown = d.changes.slice(0, 6);
    r.right.append(h('div', { class: 'files' }, words && h('p', { class: 'who' }, words),
      h('ul', null, shown.map((c) => h('li', { 'data-kind': c.kind }, h('span', { 'aria-hidden': 'true' }, SIGN[c.kind]), h('span', { class: 'sr' }, { add: 'Added', modify: 'Changed', delete: 'Deleted' }[c.kind]), ' ', h('a', { href: `#/run/${e.runId}/changes/${encodeURIComponent(c.path)}`, title: 'See the change' }, visible(c.path)))),
        d.changes.length > 6 && h('li', null, `and ${d.changes.length - 6} more`)),
      d.by === 'agent' && h('p', { class: 'acts' },
        h('button', { onclick: doing(() => this.on.undo(e.step)), title: 'Put later changes back. This one stays.' }, 'Go back to here'),
        h('button', { onclick: doing(() => this.on.fork(e.step)), title: 'Start another run from the files as they were after this step' }, 'Branch from here'))));
  }

  on_violation(e, d) {
    (this.steps.get(e.step) ?? this.row(e)).right.append(h('p', { class: 'stopped' }, h('b', null, `Breaks “${d.rule}” `), `at ${place(d)}`, d.text?.trim() && h('code', { class: 'line' }, visible(d.text.trim()))));
  }

  on_question(e, d) {
    const gate = d.kind === 'gate';
    // With calls side by side the step is that of the newest one, so the call is found by what it does.
    const own = gate && (this.calls.get(d.callId) ?? this.rows.find((x) => x.call && x.call.label === d.label && JSON.stringify(x.call.segments) === JSON.stringify(d.judgement?.segments)));
    const r = own || (gate && this.steps.get(e.step)) || this.row(e);
    if (!gate) r.left.append(prose(d.text));
    const card = askCard(d, this.on.answered, own?.call && input(own.call));
    r.call = undefined;
    this.asks.set(d.askId, card);
    r.right.append(card);
    this.mark(r, 'held');
  }

  on_answer(e, d) {
    const card = this.asks.get(d.askId);
    if (!card) return;
    const r = this.rows.find((x) => x.right.contains(card));
    fill(card, h('p', { class: 'who' }, 'You answered'), h('div', { class: 'said' }, visible(d.text)));
    card.className = 'answered';
    if (r.kind === 'held') this.mark(r, 'sent');
  }

  on_receipt(e, d) {
    this.row(e).right.append(receipt(d));
  }

  on_tamper(e, d) {
    this.row(e).right.append(h('div', { class: 'stopped' }, h('b', null, 'The tests themselves were weakened'), h('ul', null, d.findings.map((t) => h('li', null, `${place(t)} `, t.text)))));
  }

  on_state(e, d) {
    if (!['held', 'failed', 'stopped', 'done'].includes(d.state) || (d.state === 'done' && !d.reason)) return;
    this.row(e).right.append(h('p', { class: d.state === 'failed' ? 'stopped' : 'quiet' }, { held: 'Paused. ', failed: 'Failed. ', stopped: 'Stopped. ', done: 'Finished. ' }[d.state], d.reason));
  }

  on_undo(e, d) {
    this.row(e).right.append(h('div', null, h('p', null, d.toStep ? `You went back to step ${d.toStep}. ` : 'You took the whole run back. ', plural(d.restored.length, 'file'), ' put back.'),
      d.skipped.length > 0 && h('p', { class: 'quiet' }, 'Left alone: ', d.skipped.map((s) => `${visible(s.path)} (${s.reason})`).join(', '))));
  }

  on_decision(e, d) {
    this.row(e).left.append(h('div', null, h('p', { class: 'decision' }, h('b', null, 'Chose '), d.text), d.rejected && h('p', { class: 'quiet' }, 'Instead of ', d.rejected)));
  }

  on_handover(e, d) {
    this.row(e).left.append(h('details', null, h('summary', null, `Handed from ${d.from} to ${d.to}`), h('pre', null, d.brief)));
  }

  on_compact(e, d) {
    this.row(e).left.append(h('details', null, h('summary', null, d.asked ? 'You had its memory rebuilt from the log.' : 'Its memory was full. Blackwall rebuilt it from the log.'), h('pre', null, d.brief)));
  }

  on_note(e, d) {
    this.row(e).right.append(h('p', { class: d.level === 'warn' ? 'stopped' : 'quiet' }, d.text));
  }

  /** Scrolls to a step and flashes it, from a change or a search hit. */
  show(step) {
    const r = this.steps.get(step) ?? this.rows.findLast((x) => x.step <= step);
    if (!r) return;
    this.scroller.scrollTop = r.el.offsetTop - this.scroller.clientHeight / 3;
    r.el.classList.remove('found');
    void r.el.offsetWidth;
    r.el.classList.add('found');
  }
}

function input(d) {
  if (typeof d.input.command === 'string') return visible(d.input.command);
  return visible(Object.entries(d.input).map(([k, v]) => (typeof v === 'string' && v.includes('\n') ? `${k}:\n${v}` : `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)).join('\n'));
}

/** The commands inside a command, and what each one does. `cut`: the command itself is not all there, so one is worth a list too. */
const parts = (list, cut) => list?.length > (cut ? 0 : 1) && h('ol', { class: 'segments' }, list.map((s) => h('li', { 'data-effect': s.effect }, h('code', null, visible(s.text)), ' ', s.why)));

/** Long output is stored once and read only when someone wants it. */
export function handles(text, show = String) {
  return [...new Set((text ?? '').match(/\bout-[0-9a-f]{12}\b/g) ?? [])].map((id) => h('button', { onclick: doing(async (e) => {
    const b = e.currentTarget;
    b.replaceWith(h('pre', { class: 'full' }, show((await api('GET', `/api/output/${id}`)).text)));
  }) }, 'Show all of it'));
}

export function receipt(d, open = false) {
  return h('details', { class: `receipt ${d.ok ? 'ok' : 'bad'}`, open },
    h('summary', null, h('b', null, d.ok ? 'Passed' : d.notRun ? `Not run, ${d.notRun}` : d.exitCode === null ? 'Did not finish' : 'Failed'), ` ${d.name} `, h('span', { class: 'quiet' }, `in ${span(d.durationMs)}, on files ${d.tree.slice(0, 7)}`)),
    h('p', null, h('code', null, visible(d.command)), d.exitCode !== null && ` ended with ${d.exitCode}`),
    d.treeAfter !== d.tree && h('p', { class: 'quiet' }, 'This check changed files while it ran.'),
    h('pre', null, d.tail || 'No output.'),
    d.handle && h('button', { onclick: doing(async (e) => {
      const b = e.currentTarget;
      b.replaceWith(h('pre', { class: 'full' }, (await api('GET', `/api/output/${d.handle}`)).text));
    }) }, 'Show all of it'));
}

const CUT = /\n\[\d+ characters left out\. Full text: out-[0-9a-f]{12}\]\n/;

/** One question that waits for you. `whole`: all of the call it is about, because its label may be cut. */
export function askCard(ask, after, whole) {
  const send = (body) => doing(async () => {
    await api('POST', `/api/asks/${ask.askId}`, body());
    typed.delete(ask.askId);
    after?.();
  });
  const kept = { value: typed.get(ask.askId) ?? '', oninput: (e) => typed.set(ask.askId, e.target.value) };
  if (ask.kind === 'question') {
    const text = h('textarea', { ...kept, rows: 2, 'aria-label': 'Your answer', placeholder: 'Your answer' });
    return h('div', { class: 'ask' }, h('p', null, 'It has a question and waits for you.'),
      ask.options?.length > 0 && h('p', { class: 'acts' }, ask.options.map((o) => h('button', { onclick: send(() => ({ text: o })) }, visible(o)))),
      text, h('p', { class: 'acts' }, h('button', { class: 'main', onclick: send(() => ({ text: text.value })) }, 'Answer')));
  }
  const j = ask.judgement;
  const why = h('input', { ...kept, type: 'text', 'aria-label': 'Reason, sent to the agent', placeholder: 'Say why, or what to do instead (optional)' });
  const all = visible(j?.segments?.map((s) => s.text).join('\n') || ask.label || '');
  // The log keeps the two ends of a very long command. If it has only one part, that part is all of it, and one box is enough.
  const [head, tail] = (whole ?? '').split(CUT);
  const command = !whole || (j?.segments?.length === 1 && tail !== undefined && all.startsWith(head) && all.endsWith(tail)) ? all : whole;
  const more = handles(command, visible);
  return h('div', { class: 'ask' },
    h('p', null, visible(ask.text)),
    h('pre', { tabindex: 0 }, command), more,
    parts(j?.segments, more.length),
    why,
    h('p', { class: 'acts' },
      h('button', { class: j?.effect !== 'destructive' && 'main', onclick: send(() => ({ allow: true, hold: 'once', text: why.value })) }, 'Let it through once'),
      h('button', { onclick: send(() => ({ allow: false, text: why.value })) }, 'No')),
    j?.grant && h('p', { class: 'acts small' }, h('span', { class: 'quiet' }, 'Stop asking about ', j.grant.pattern.startsWith('read:') && 'reading ', h('code', null, visible(j.grant.pattern.replace(/^read:/, '')))),
      h('button', { onclick: send(() => ({ allow: true, hold: 'run', text: why.value })) }, 'in this run'),
      h('button', { onclick: send(() => ({ allow: true, hold: 'project', text: why.value })) }, 'in this project')));
}
