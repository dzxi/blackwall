// Runs the real page against a small stand-in for the browser and a server whose answers can be held back.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { beforeEach, test } from 'node:test';

const g = globalThis as any;
const ui = (name: string): Promise<any> => import(new URL(`../ui/${name}`, import.meta.url).href);
const settle = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
};

// ---------- the browser ----------

let focused: El | undefined;

class El {
  [key: string]: any;
  tagName: string;
  childNodes: any[] = [];
  parentNode: El | undefined;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  typed: string | undefined;
  returnValue = '';
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  clientWidth = 0;
  offsetTop = 0;
  classList = { add() {}, remove() {}, toggle() {} };
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  append(...kids: any[]) {
    for (const k of kids) {
      const node = k instanceof El ? k : { textContent: String(k) };
      if (node instanceof El) {
        node.remove();
        node.parentNode = this;
      }
      this.childNodes.push(node);
    }
  }
  replaceChildren(...kids: any[]) {
    for (const k of this.childNodes) if (k instanceof El) k.parentNode = undefined;
    this.childNodes = [];
    this.append(...kids);
  }
  remove() {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((x) => x !== this);
    this.parentNode = undefined;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  setAttribute(k: string, v: unknown) {
    this.attrs[k] = String(v);
  }
  getAttribute(k: string) {
    return this.attrs[k] ?? null;
  }
  get className() { return this.attrs.class ?? ''; }
  set className(v: string) { this.attrs.class = v; }
  get id() { return this.attrs.id ?? ''; }
  get name() { return this.attrs.name ?? ''; }
  get disabled() { return 'disabled' in this.attrs; }
  set disabled(v: boolean) { v ? (this.attrs.disabled = '') : delete this.attrs.disabled; }
  get value() { return this.typed ?? (this.tagName === 'SELECT' ? this.querySelector('option')?.value : undefined) ?? ''; }
  set value(v: string) { this.typed = v; }
  get hidden() { return 'hidden' in this.attrs; }
  set hidden(v: boolean) { v ? (this.attrs.hidden = '') : delete this.attrs.hidden; }
  get textContent(): string { return this.childNodes.map((k) => k.textContent).join(''); }
  set textContent(v: string) { this.replaceChildren(...(v ? [v] : [])); }
  get parentElement() { return this.parentNode; }
  get isConnected(): boolean { return this === body || !!this.parentNode?.isConnected; }
  contains(x: any): boolean {
    for (let at = x; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  matches(selector: string): boolean {
    return selector.split(',').some((one) => {
      if (one.trim() === ':disabled') return this.disabled;
      const [, tag, rest] = /^\s*([\w-]*)(.*?)\s*$/.exec(one)!;
      return (!tag || tag.toUpperCase() === this.tagName) && [...rest.matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([, id, cls, attr, value]) =>
        id ? this.id === id : cls ? this.className.split(' ').includes(cls) : attr in this.attrs && (value === undefined || this.attrs[attr] === value));
    });
  }
  closest(selector: string): El | null {
    for (let at: El | undefined = this; at; at = at.parentNode) if (at.matches(selector)) return at;
    return null;
  }
  querySelectorAll(selector: string): El[] {
    return this.childNodes.flatMap((k) => (k instanceof El ? [...(k.matches(selector) ? [k] : []), ...k.querySelectorAll(selector)] : []));
  }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
  focus() { if (this.isConnected && !this.disabled) focused = this; }
  click() { return this.onclick?.({ currentTarget: this }); }
  addEventListener(type: string, fn: () => void) { if (type === 'scroll') this.scrolled = fn; }
  getContext() { return {}; }
  getBoundingClientRect() { return { left: 0, top: 0 }; }
  showModal() { this.open = true; }
  close(value = '') {
    this.returnValue = value;
    this.onclose?.();
  }
}

const body = new El('body');
for (const id of ['main', 'rail']) {
  const el = new El(id === 'main' ? 'main' : 'nav');
  el.setAttribute('id', id);
  if (id === 'main') el.setAttribute('tabindex', -1);
  body.append(el);
}
g.document = {
  body, title: '', documentElement: new El('html'), createElement: (tag: string) => new El(tag), getElementById: (id: string) => body.querySelector(`#${id}`),
  querySelector: (s: string) => body.querySelector(s), querySelectorAll: (s: string) => body.querySelectorAll(s),
  get activeElement() { return focused?.isConnected ? focused : body; },
};
const less: any = { matches: true, addEventListener: (_: string, fn: () => void) => (less.change = fn) };
g.matchMedia = () => less;
g.ResizeObserver = class {
  constructor(resized: () => void) { this.resized = resized; }
  resized: () => void;
  observe(el: El) { el.resized = this.resized; }
};
g.FormData = class { get() { return null; } getAll() { return []; } };
let route = () => {};
let moved = (_: any) => {};
const clipboardEvents: Record<string, (e: any) => unknown> = {};
g.document.addEventListener = (type: string, fn: (e: any) => void) => { clipboardEvents[type] = fn; };
g.addEventListener = (type: string, fn: (e: any) => void) => {
  if (type === 'hashchange') route = () => fn(undefined);
  if (type === 'pointermove') moved = fn;
  if (['mouseup', 'keyup', 'contextmenu', 'selectstart'].includes(type)) clipboardEvents[type] = fn;
};
let hash = '';
g.location = { get hash() { return hash; }, set hash(v: string) { hash = v; route(); } };
let stream: any;
g.EventSource = class {
  on: Record<string, (e: { data: string }) => void> = {};
  constructor() {
    stream = this;
    setImmediate(() => (this as any).onopen?.());
  }
  addEventListener(type: string, fn: (e: { data: string }) => void) { this.on[type] = fn; }
};
const push = (type: string, data: unknown) => stream.on[type]({ data: JSON.stringify(data) });

// ---------- the server ----------

const SPEND = { usd: 0, tokens: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0, partial: false };
const run = (id: string) => ({ id, projectId: 'p', title: `Run ${id}`, engineId: 'one', state: 'done', stateReason: '', cell: true, createdAt: 1, endedAt: 2, step: 0 });
const events: Record<string, any[]> = {};
const calls: string[] = [];
let holds: { path: string; gate: Promise<void> }[] = [];
let state: any;
let view: any;
let saved: any;
let replies: Record<string, any> = {};
let installed: any[] = [];
let used: any;
let hunks: any[] = [];
let plans: Record<string, any> = {}; // what the server says it would do: undo, return, commit
const bodies: any[] = [];

/** Keeps answers for this path back until the returned function is called. The answer is made before the wait, as on a busy server. */
function hold(path: string): () => void {
  let free!: () => void;
  const one = { path, gate: new Promise<void>((r) => (free = r)) };
  holds.push(one);
  return () => {
    holds = holds.filter((x) => x !== one);
    free();
  };
}

function answer(method: string, url: URL, sent: any): unknown {
  const [, , kind, id, what] = url.pathname.split('/');
  const q = (k: string) => Number(url.searchParams.get(k)) || undefined;
  if (kind === 'state') return state;
  if (kind === 'commands') return [{ name: 'model', args: '[name]', summary: 'Pick a model', group: 'Settings', support: 'full', choices: ['small', 'large'] }, { name: 'status', summary: 'What goes on', group: 'Look', support: 'full' }];
  if (kind === 'command') return replies[sent.line] ?? { text: `did ${sent.line}`, session: sent.session };
  if (kind === 'plugins') return { plugins: installed, loose: [], folder: '/home/plugins' };
  if (kind === 'settings') return { ui: { intro: true, motion: 'auto', mouse: true, notify: true, theme: 'wall' }, styles: [], file: '/home/settings.json' };
  if (kind === 'usage') return used;
  if (kind === 'asks') return state.asks;
  if (kind === 'projects') {
    if (method === 'PUT') saved = sent;
    return view;
  }
  if (what === 'events') return (events[id] ?? []).filter((e) => e.seq > (q('after') ?? 0) && e.seq < (q('before') ?? Infinity)).slice(-(q('last') ?? 300));
  if (what && plans[what]) return plans[what];
  if (what === 'review') return { hunks, binary: ['logo.png'] };
  if (what === 'commit') return { paths: ['a.txt'], message: 'm' };
  if (what) return {};
  return { run: run(id), verdict: 'proven', files: 1, tamper: [], checks: [], receipts: [], calls: [], race: [], spend: SPEND };
}
g.fetch = async (path: string, o: any) => {
  calls.push(`${o.method} ${path}`);
  if (o.body) bodies.push(JSON.parse(o.body));
  const url = new URL(path, 'http://x');
  const data = JSON.parse(JSON.stringify(answer(o.method, url, o.body && JSON.parse(o.body))));
  await holds.find((h) => h.path === url.pathname)?.gate;
  return { ok: true, json: async () => data };
};

const main = body.querySelector('#main')!;
const button = (text: string, within = body) => {
  const found = within.querySelectorAll('button').find((b) => b.textContent.startsWith(text));
  assert.ok(found, `there is a button "${text}"`);
  return found;
};
const go = async (to: string) => {
  g.location.hash = to;
  await settle();
};

beforeEach(async () => {
  holds = [];
  calls.length = 0;
  for (const k of Object.keys(events)) delete events[k];
  state = {
    engines: [{ id: 'one', kind: 'claude', label: 'One' }, { id: 'two', kind: 'codex', label: 'Two' }], projects: [{ id: 'p', name: 'P', root: '/p' }],
    asks: [], quotas: {}, runs: ['A', 'B'].map((id) => ({ ...run(id), verdict: 'proven', files: 1, spend: SPEND })), defaultEngine: 'one', memoryMb: 1,
  };
  view = { project: { id: 'p', name: 'P' }, config: {}, checks: [], rules: [], grants: [], estimates: {} };
  if (!stream) await ui('app.js');
  if (main.querySelector('#task')) main.querySelector('#task')!.value = ''; // or it comes back as a draft
  await go('#/');
  push('finished', {});
  await settle();
});

// ---------- the tests ----------

test('highlighting copies text and right-click pastes into an editable field', async (t) => {
  let clipboard = '';
  Object.assign(g.document, {
    getSelection: () => 'selected output',
    execCommand: (command: string, _: boolean, text: string) => {
      assert.equal(command, 'insertText');
      assert.equal(g.document.activeElement, field);
      field.value = field.value.slice(0, field.selectionStart) + text + field.value.slice(field.selectionEnd);
      return true;
    },
  });
  t.after(() => { delete g.document.getSelection; delete g.document.execCommand; delete g.navigator.clipboard; });
  g.navigator.clipboard = { writeText: async (text: string) => { clipboard = text; }, readText: async () => clipboard };

  const field = main.querySelector('textarea')!;
  field.value = 'before selection after';
  field.selectionStart = 7;
  field.selectionEnd = 16;
  clipboardEvents.keyup({ key: 'ArrowRight', shiftKey: true, target: field });
  assert.equal(clipboard, 'selection');
  clipboardEvents.mouseup({ button: 0, target: main });
  assert.equal(clipboard, 'selected output');

  let prevented = false;
  const click = { button: 2, target: field, preventDefault: () => { prevented = true; } };
  await clipboardEvents.contextmenu({ ...click, shiftKey: true });
  assert.equal(prevented, false);
  await clipboardEvents.contextmenu(click);
  assert.equal(prevented, true);
  assert.equal(field.value, 'before selected output after');
});

test('a click that leaves the selection as it was does not touch the clipboard', (t) => {
  const written: string[] = [];
  let selected = 'a line of the log';
  g.document.getSelection = () => selected;
  g.navigator.clipboard = { writeText: async (text: string) => { written.push(text); } };
  t.after(() => { delete g.document.getSelection; delete g.navigator.clipboard; });
  const click = () => clipboardEvents.mouseup({ button: 0, target: main });
  click();
  click();
  assert.deepEqual(written, ['a line of the log']);
  clipboardEvents.selectstart({});
  click();
  assert.equal(written.length, 2, 'the same words, selected again, are copied again');
  selected = ' \n';
  click();
  assert.equal(written.length, 2, 'white space is not worth it');

  const box = main.querySelector('textarea')!;
  const pick = (from: number, to: number) => {
    Object.assign(box, { value: 'one two', selectionStart: from, selectionEnd: to });
    clipboardEvents.mouseup({ button: 0, target: box });
  };
  pick(0, 3);
  selected = 'one'; // some browsers give it out as the selection of the page
  click();
  assert.deepEqual(written.slice(2), ['one']);
  clipboardEvents.selectionchange({ target: box });
  click();
  assert.deepEqual(written.slice(2), ['one'], 'word of it that comes late changes nothing');
  box.selectionStart = 3;
  clipboardEvents.selectionchange({ target: box });
  pick(0, 3);
  assert.deepEqual(written.slice(2), ['one', 'one']);
});

test('an action started on one run never lands on another', async () => {
  await go('#/run/A');
  void button('Throw away').click();
  await settle();
  await go('#/run/B');
  assert.ok(!body.querySelector('dialog'), 'the question about run A is closed');

  await go('#/run/A');
  const free = hold('/api/runs/A/return');
  void button('Bring back').click();
  await go('#/run/B');
  free();
  await settle();
  assert.ok(!body.querySelector('dialog'), 'a slow answer about run A asks nothing over run B');
  assert.deepEqual(calls.filter((c) => c.startsWith('POST')), []);
});

test('a slow run does not replace the one opened after it', async () => {
  const free = hold('/api/runs/A');
  await go('#/run/A');
  await go('#/run/B');
  free();
  await settle();
  assert.equal(main.querySelector('h1')!.textContent, 'Run B');
});

test('the log stays at its end when it grows, unless you scrolled up', async () => {
  await go('#/run/A');
  const log = main.querySelector('.scroller')!;
  const size = (scrollHeight: number, clientHeight: number) => Object.assign(log, { scrollHeight, clientHeight });
  size(1000, 400);
  log.resized();
  log.scrollTop = 600; // as far as a browser goes
  size(1150, 400);
  log.scrolled(); // the word of the scroll comes after it grew
  log.resized();
  assert.equal(log.scrollTop, 1150);
  log.scrollTop = 300;
  log.scrolled();
  size(1400, 300);
  log.resized();
  assert.equal(log.scrollTop, 300);
});

test('a slow tab does not overwrite the tab opened after it', async () => {
  const free = hold('/api/runs/A/review');
  await go('#/run/A/changes');
  await go('#/run/A/proof');
  free();
  await settle();
  const panel = main.querySelector('.panel')!.textContent;
  assert.match(panel, /Every check passed/);
  assert.doesNotMatch(panel, /logo\.png/);
});

const question = (seq: number, askId: string) => ({ seq, runId: 'A', at: 1, step: 1, type: 'question', data: { askId, runId: 'A', kind: 'question', text: `Question ${askId}?`, at: seq } });
const say = (seq: number, text = `Text ${seq}.`) => ({ seq, runId: 'A', at: 1, step: 1, type: 'text', data: { text } });

test('a question asked while the run page loads is in the log', async () => {
  events.A = [say(1)];
  const free = hold('/api/runs/A');
  await go('#/run/A');
  events.A.push(question(2, 'q2'));
  push('event', events.A[1]);
  const freeMissed = hold('/api/runs/A/events');
  free();
  await settle();
  events.A.push(say(3)); // arrives before the answer that holds number 2
  push('event', events.A[2]);
  freeMissed();
  await settle();
  assert.match(main.querySelector('.rows')!.textContent, /Text 1\..*Question q2\?.*Text 3\./);
});

test('what happened while the stream was gone is added when it is back', async () => {
  events.A = [say(1)];
  await go('#/run/A');
  stream.onerror();
  events.A.push(question(2, 'q2'));
  await stream.onopen();
  await settle();
  assert.match(main.querySelector('.rows')!.textContent, /Question q2\?/);
});

test('a question that arrives while the run list loads stays in the rail, and an answered one stays away', async () => {
  const ask = (askId: string) => ({ askId, runId: 'A', kind: 'question', text: `Rail ${askId}`, at: 1 });
  state.asks = [ask('old')];
  push('ask', ask('old'));
  const free = hold('/api/state');
  push('finished', {});
  push('ask', ask('new'));
  push('answered', { askId: 'old', runId: 'A' });
  free();
  await settle();
  const rail = body.querySelector('#rail')!.textContent;
  assert.match(rail, /1 question for you/);
  assert.match(rail, /Rail new/);
  push('answered', { askId: 'new', runId: 'A' });
});

test('earlier steps can be loaded back to the first one', async () => {
  events.A = Array.from({ length: 1400 }, (_, i) => say(i + 1));
  await go('#/run/A');
  await button('Show earlier steps').click();
  assert.doesNotMatch(main.querySelector('.rows')!.textContent, /Text 1\./);
  await button('Show earlier steps').click();
  assert.match(main.querySelector('.rows')!.textContent, /^Text 1\.Text 2\./);
  assert.equal(main.querySelectorAll('.row').length, 1400);
  assert.ok(!main.querySelector('.more'));
});

test('a redraw keeps the keyboard where it was', async () => {
  const two = button('Two', main);
  two.focus();
  two.click();
  assert.equal(g.document.activeElement.textContent, button('Two', main).textContent);
  await go('#/run/A');
  main.querySelector('[href="#/run/A/proof"]')!.focus();
  push('spend', { runId: 'A', spend: SPEND, row: {} });
  assert.equal(g.document.activeElement.getAttribute('href'), '#/run/A/proof');
  button('Undo all').focus();
  push('run', { ...run('A'), state: 'running' });
  assert.ok(g.document.activeElement === main, 'when the control is gone, the page itself has the focus');
});

test('a default engine that is not here is not picked in secret', async () => {
  state.defaultEngine = 'gone';
  push('finished', {});
  await settle();
  await go('#/');
  button('Two', main).click();
  assert.equal(button('Send it through').textContent, 'Send it through');
});

test('a broken blackwall.json is named, and the page cannot save over it', async () => {
  view.problem = 'blackwall.json is not valid JSON: oops';
  await go('#/');
  assert.match(main.textContent, /not valid JSON: oops/);
  await go('#/project/p');
  assert.match(main.textContent, /not valid JSON: oops/);
  assert.ok(!main.querySelector('form'));
});

test('saving the rules page unchanged keeps every check as it was', async () => {
  view.checks = [{ name: 'lint: css', command: 'npx stylelint .', timeoutSec: 5 }, { name: 'two lines', command: 'npm ci\nnpm test' }, { name: 'tests', command: 'npm test' }];
  view.config = { checks: view.checks };
  await go('#/project/p');
  assert.match(main.querySelector('#checks')!.value, /^tests: npm test$/m);
  await main.querySelector('form')!.onsubmit({ preventDefault() {} });
  assert.deepEqual(saved.checks, view.checks);
});

test('a broken rule about a whole file has no line and no empty quote', async () => {
  const broken = (seq: number, line: number, text: string) => ({ seq, runId: 'A', at: 1, step: 1, type: 'violation', data: { rule: 'Keep it', path: 'package.json', line, text } });
  events.A = [broken(1, 0, ''), broken(2, 7, 'x')];
  await go('#/run/A');
  const [whole, line] = main.querySelectorAll('.stopped');
  assert.match(whole.textContent, /at package\.json$/);
  assert.ok(!whole.querySelector('code'));
  assert.match(line.textContent, /at package\.json:7x$/);
});

test('long runs of marks in model text do not block the page', async () => {
  const { prose } = await ui('dom.js');
  for (const text of ['['.repeat(80_000), '`'.repeat(80_000), '[a](http://'.repeat(20_000)]) {
    const began = performance.now();
    assert.equal(prose(text).textContent, text);
    assert.ok(performance.now() - began < 700, `${text.slice(0, 11)} took ${Math.round(performance.now() - began)} ms`);
  }
  assert.equal(prose('a `b` **e** [f](https://g.example/)').querySelectorAll('code, strong, a').map((x: El) => x.textContent).join('|'), 'b|e|f');
});

// ---------- commands, the map and the pages ----------

const type = async (box: El, text: string) => {
  box.value = text;
  box.oninput?.();
  await settle();
};
const key = (box: El, name: string) => box.onkeydown({ key: name, target: box, preventDefault() {} });

test('a command typed to the agent goes to Blackwall, and its answer shows', async () => {
  await go('#/run/A');
  const box = main.querySelector('.composer')!.querySelector('textarea')!;
  await type(box, '/st');
  assert.match(main.querySelector('.hits')!.textContent, /\/status/);
  replies = { '/status': { text: 'All is\nwell', session: { projectId: 'p', runId: 'A' } } };
  key(box, 'Enter'); // picks it, and it needs nothing more
  await settle();
  assert.deepEqual(bodies.at(-1), { line: '/status', session: { projectId: 'p', runId: 'A' }, when: 'next' });
  assert.match(body.querySelector('.aside')!.textContent, /All is\nwell/);
  assert.equal(box.value, '');
  await type(box, 'see /status');
  key(box, 'Enter');
  await settle();
  assert.ok(calls.includes('POST /api/runs/A/say'), 'a sentence is still a sentence');
});

test('a command that fails keeps what was typed and says why', async () => {
  await go('#/run/A');
  const box = main.querySelector('.composer')!.querySelector('textarea')!;
  replies = { '/model huge': { text: 'There is no model "huge".', error: true } };
  await type(box, '/model huge');
  key(box, 'Enter');
  await settle();
  assert.equal(box.value, '/model huge');
  assert.match(body.querySelector('.messages')!.textContent, /There is no model "huge"/);
});

test('what /model chose goes along with the next run, and can be taken back', async () => {
  await go('#/');
  replies = { '/model large': { text: 'New runs use large.', session: { projectId: 'p', model: 'large' } } };
  const box = main.querySelector('#task')!;
  await type(box, '/model large');
  await main.querySelector('form')!.onsubmit({ preventDefault() {} });
  await settle();
  assert.match(main.querySelector('.chosen')!.textContent, /Model: large/);
  await type(box, 'Do it');
  await main.querySelector('form')!.onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([bodies.at(-1).prompt, bodies.at(-1).model], ['Do it', 'large']);
  button('As the engine is set up', main).click();
  assert.ok(main.querySelector('.chosen')!.hidden);
});

const submit = async (text: string) => {
  await type(main.querySelector('#task')!, text);
  await main.querySelector('form')!.onsubmit({ preventDefault() {} });
  await settle();
};

test('a new run asks or not as the page just said', async () => {
  const box = () => main.querySelector('#turbo')!;
  const armed = () => main.querySelector('.armed')!.textContent;
  replies = {
    '/turbo on': { text: 'TURBO ON.', session: { projectId: 'p', turbo: true } },
    '/turbo off': { text: 'Turbo off. Blackwall asks again.', session: { projectId: 'p', turbo: false } },
  };
  await submit('/turbo on');
  assert.ok(box().checked);
  assert.match(armed(), /this run will not ask/);
  await submit('/turbo off');
  assert.deepEqual([box().checked, armed()], [false, '']);
  await submit('asks');
  assert.deepEqual([bodies.at(-1).prompt, bodies.at(-1).turbo], ['asks', false]);

  box().checked = true;
  box().onchange();
  button('Switch turbo off', main).click();
  assert.deepEqual([box().checked, armed()], [false, '']);
  box().checked = true;
  box().onchange();
  await submit('does not ask');
  assert.equal(bodies.at(-1).turbo, true);
  await go('#/run/A');
  await go('#/');
  assert.deepEqual([box().checked, armed()], [false, ''], 'it was for that run only');
});

test('turbo on a run stays with that run', async () => {
  await go('#/run/A');
  await button('Turbo', main).click();
  assert.ok(bodies.some((b) => b.turbo === true));
  await go('#/');
  assert.equal(main.querySelector('#turbo')!.checked, false);
  await go('#/run/A');
  replies = { '/turbo on': { text: 'TURBO ON.', session: { projectId: 'p', runId: 'A', turbo: true } } };
  const box = main.querySelector('.composer')!.querySelector('textarea')!;
  await type(box, '/turbo on');
  key(box, 'Enter');
  await settle();
  await go('#/');
  assert.equal(main.querySelector('#turbo')!.checked, false);
  assert.equal(main.querySelector('.armed')!.textContent, '');
});

test('what was typed and not sent is there again, with the limits set for it', async () => {
  const message = () => main.querySelector('.composer')!.querySelector('textarea')!;
  await go('#/run/A');
  await type(message(), 'half a message');
  await go('#/run/B');
  assert.equal(message().value, '', 'each run has its own');
  await go('#/run/A');
  assert.equal(message().value, 'half a message');
  key(message(), 'Enter');
  await settle();
  await go('#/usage');
  await go('#/run/A');
  assert.equal(message().value, '', 'what was sent is gone');

  await go('#/');
  await type(main.querySelector('#task')!, 'half a task');
  main.querySelector('#readonly')!.checked = true;
  main.querySelector('#only')!.value = 'src/**';
  button('Two', main).click();
  await go('#/settings');
  await go('#/');
  assert.deepEqual([main.querySelector('#task')!.value, main.querySelector('#readonly')!.checked, main.querySelector('#only')!.value], ['half a task', true, 'src/**']);
  assert.match(main.textContent, /Race 2 engines/);
  await submit('half a task');
  assert.deepEqual([bodies.at(-1).readOnly, bodies.at(-1).scope], [true, ['src/**']]);
  await go('#/');
  assert.deepEqual([main.querySelector('#task')!.value, !!main.querySelector('#readonly')!.checked, main.querySelector('#only')!.value], ['', false, '']);
});

test('a comment waits until it is sent, also while you look at another page', async () => {
  hunks = [{ id: 'h1', path: 'a.ts', oldStart: 1, newStart: 1, lines: [{ t: '+', s: 'x' }], tags: [], risk: 1 }];
  await go('#/run/A/changes');
  await settle();
  const comment = main.querySelector('.hunk')!.querySelector('textarea')!;
  comment.value = 'Keep the old name';
  comment.oninput();
  await go('#/usage');
  await go('#/run/A/changes');
  await settle();
  assert.equal(main.querySelector('.hunk')!.querySelector('textarea')!.value, 'Keep the old name');
  await button('Send 1 comment', main).click();
  await go('#/usage');
  await go('#/run/A/changes');
  await settle();
  assert.ok(main.querySelector('.bar')!.querySelector('button')!.hidden);
  hunks = [];
});

test('a comment goes with the change you took out, and stays in sight when the change went another way', async () => {
  const change = (id: string, path: string) => ({ id, path, oldStart: 1, newStart: 1, lines: [{ t: '+', s: 'x' }], tags: [], risk: 1 });
  hunks = [change('h1', 'a.ts'), change('h2', 'b.ts'), change('h3', 'c.ts')];
  const open = async () => { await go('#/run/B'); await go('#/run/A/changes'); await settle(); };
  await open();
  for (const [i, text] of ['On a', 'On b', 'On c'].entries()) {
    const box = main.querySelectorAll('.hunk')[i].querySelector('textarea')!;
    box.value = text;
    box.oninput();
  }
  assert.equal(button('Send', main.querySelector('.panel')!).textContent, 'Send 3 comments to the agent');
  const out = button('Take this out', main.querySelectorAll('.hunk')[0]);
  hunks = hunks.slice(1);
  await out.click();
  assert.equal(button('Send', main.querySelector('.panel')!).textContent, 'Send 2 comments to the agent');
  assert.doesNotMatch(main.querySelector('.panel')!.textContent, /On a/);

  hunks = []; // you undid the run
  plans = { review: { hunks, binary: [] } };
  await open();
  assert.match(main.querySelector('.panel')!.textContent, /no longer here.*b\.ts:1 On b .*c\.ts:1 On c /);
  await button('Delete', main.querySelector('.panel')!).click();
  assert.doesNotMatch(main.querySelector('.panel')!.textContent, /On b/);
  await button('Send 1 comment', main).click();
  assert.equal(bodies.at(-1).text, 'c.ts:1\n+ x\nOn c');
  plans = {};
});

// ---------- what is asked ----------

const gate = (seq: number, step: number, label: string, segments: any[], more: any = {}) => ({ seq, runId: 'A', at: 1, step, type: 'question', data: { askId: `g${seq}`, kind: 'gate', text: 'This deletes.', label, judgement: { effect: 'destructive', segments }, ...more } });
const call = (seq: number, step: number, label: string, segments: any[], input: any) => ({ seq, runId: 'A', at: 1, step, type: 'tool', data: { callId: `c${step}`, label, effect: 'destructive', segments, input } });
const cards = () => main.querySelectorAll('.ask');
const beside = (card: El) => card.closest('.row')!.querySelector('.step')!.textContent;

test('a card shows all of the command, also where the label is cut', async () => {
  const command = `rm -rf ${'build/old '.repeat(40)}src .git`;
  const label = `${command.slice(0, 199)}…`;
  const one = [{ text: command, effect: 'destructive', why: 'deletes files' }];
  const two = [{ text: 'npm test', effect: 'unknown', why: 'runs a program' }, { text: 'rm -rf src', effect: 'destructive', why: 'deletes files' }];
  events.A = [call(1, 1, label, one, { command }), gate(2, 1, label, one), call(3, 2, 'npm test && rm -rf src', two, { command: 'npm test && rm -rf src' }), gate(4, 2, 'npm test && rm -rf src', two),
    call(5, 3, label, one, { command: 'rm -rf build/old\n[4000 characters left out. Full text: out-0123456789ab]\n.git' }), gate(6, 3, label, one),
    call(7, 4, label, one, { command: 'sudo rm -rf build/old\n[4000 characters left out. Full text: out-0123456789ab]\n.git' }), gate(8, 4, label, one)];
  await go('#/run/A');
  const [long, several, cut, wrapped] = cards();
  assert.equal(long.querySelector('pre')!.textContent, command);
  assert.ok(!long.querySelector('.segments'));
  assert.equal(several.querySelector('pre')!.textContent, 'npm test && rm -rf src');
  assert.equal(several.querySelector('.segments')!.textContent, 'npm test runs a programrm -rf src deletes files');
  assert.equal(cut.querySelector('pre')!.textContent, command, 'the log keeps only the ends of a very long one, its only part is all of it');
  assert.doesNotMatch(cut.textContent, /left out|Show all|deletes files/, 'and it is there once');
  assert.match(wrapped.querySelector('pre')!.textContent, /^sudo .*left out/s, 'a part that is not the command does not stand for it');
  assert.equal(wrapped.querySelector('.segments')!.querySelector('code')!.textContent, command);
});

test('with calls side by side each question is at its own command', async () => {
  // Both start alike and their labels are cut at the same place, and the question carries the step of the newer one.
  const label = 'rm -rf build …';
  const [a, b] = ['rm -rf build src', 'rm -rf build tmp'].map((text) => [{ text, effect: 'destructive', why: 'deletes files' }]);
  events.A = [call(1, 1, label, a, { command: a[0].text }), call(2, 2, label, b, { command: b[0].text }), gate(3, 2, label, a), gate(4, 2, label, b), gate(5, 2, 'connect to x.example', [])];
  await go('#/run/A');
  assert.deepEqual(cards().map((c) => [beside(c), c.querySelector('pre')!.textContent]), [['1', 'rm -rf build src'], ['2', 'rm -rf build tmp'], ['2', 'connect to x.example']]);
  events.B = [gate(1, 7, label, a)]; // its call is among the steps that are not loaded
  await go('#/run/B');
  assert.equal(cards()[0].querySelector('pre')!.textContent, 'rm -rf build src');
});

test('an answer that was begun is there when the run is opened again', async () => {
  events.A = [question(1, 'half')];
  await go('#/run/A');
  const box = main.querySelector('.ask')!.querySelector('textarea')!;
  box.value = 'Take the';
  box.oninput({ target: box });
  await go('#/run/B');
  await go('#/run/A');
  assert.equal(main.querySelector('.ask')!.querySelector('textarea')!.value, 'Take the');
});

test('characters that hide or turn text are written out where a command is shown', async () => {
  const { visible } = await ui('dom.js');
  assert.equal(visible('a\u200bb\x1b[0m\r\n\tc\rd\u2066'), 'a\\u{200b}b\\u{1b}[0m\r\n\tc\\u{d}d\\u{2066}');
  const command = 'rm -rf build/\u202e/ehcac-pmet \u202c';
  const shown = 'rm -rf build/\\u{202e}/ehcac-pmet \\u{202c}';
  const segments = [{ text: command, effect: 'destructive', why: 'deletes files' }];
  events.A = [call(1, 1, command, segments, { command }), gate(2, 1, command, segments), call(3, 2, 'odd', [], { command: ['x\u202e'] })];
  push('ask', { askId: 'turned', runId: 'A', kind: 'gate', text: 'This deletes.', label: command, at: 1 });
  await go('#/run/A');
  assert.equal(main.querySelector('.call')!.querySelector('code')!.textContent, shown);
  assert.equal(cards()[0].querySelector('pre')!.textContent, shown);
  assert.match(body.querySelector('#rail')!.textContent, /build\/\\u\{202e\}/);
  await go('#/run/A/map');
  await settle();
  assert.ok(main.querySelector('.astable')!.textContent.includes(shown));
  assert.doesNotMatch(body.textContent, /\u202e/);
  push('answered', { askId: 'turned', runId: 'A' });
});

test('names, changed lines, options and answers are written out where you judge by them', async () => {
  const [path, shown] = ['src/ok\u202esj.txt', 'src/ok\\u{202e}sj.txt'];
  const at = (seq: number, type: string, data: any) => ({ seq, runId: 'A', at: 1, step: 1, type, data });
  events.A = [
    say(1, 'It says \u202eti `git push \u202eniam\u200b`'), at(2, 'snapshot', { by: 'agent', changes: [{ path, kind: 'add' }] }), at(3, 'violation', { rule: 'Keep it', path, line: 1, text: 'a\u2066b' }),
    at(4, 'question', { askId: 'q4', kind: 'question', text: 'Which?', options: ['B \u202eegrof\u200b'] }),
  ];
  await go('#/run/A');
  const log = main.querySelector('.rows')!;
  assert.match(log.textContent, /It says \\u\{202e\}ti git push \\u\{202e\}niam\\u\{200b\}/);
  assert.ok(log.querySelector('.files')!.textContent.includes(shown));
  assert.ok(log.textContent.includes(`at ${shown}:1a\\u{2066}b`));
  await button('B \\u{202e}egrof\\u{200b}', log).click();
  assert.deepEqual(bodies.at(-1), { text: 'B \u202eegrof\u200b' }, 'the agent gets its own option back');
  push('event', at(5, 'answer', { askId: 'q4', text: 'B \u202eegrof\u200b' }));
  assert.match(log.querySelector('.answered')!.textContent, /B \\u\{202e\}egrof\\u\{200b\}$/);
  push('delta', { runId: 'A', kind: 'text', text: 'now \u202e' });
  assert.equal(main.querySelector('.stream')!.textContent, 'now \\u{202e}');

  const line = (t: string, s: string) => ({ t, s });
  hunks = [{ id: 'h1', path, oldStart: 1, newStart: 1, lines: [line('-', 'role === "user"; // ok'), line('+', 'role === "user\u202e\u200b"; // ok')], tags: [], risk: 1 }];
  plans = { undo: [{ path, action: 'delete' }], return: [{ path, how: 'copy', action: 'write' }], commit: { paths: [path], message: '' } };
  await go('#/run/A/changes');
  await settle();
  const change = main.querySelector('.hunk')!;
  assert.equal(change.querySelector('header')!.querySelector('code')!.textContent, `${shown}:1`);
  assert.ok(change.getAttribute('aria-label')!.startsWith(shown));
  assert.match(change.querySelector('.diff')!.textContent, /\+ role === "user\\u\{202e\}\\u\{200b\}"; \/\/ ok/);
  assert.deepEqual(change.querySelectorAll('mark').map((m) => m.textContent), ['\\u{202e}\\u{200b}']);
  await go('#/run/A/map');
  await settle();
  for (const [name, words] of [['Undo all', `${shown} will be deleted`], ['Bring back', `${shown} will be copied over`]]) {
    void button(name, main.querySelector('.truth')!).click();
    await settle();
    assert.ok(body.querySelector('dialog')!.textContent.includes(words), name);
    body.querySelector('dialog')!.close();
    await settle();
  }
  assert.doesNotMatch(body.textContent, /[\u202a-\u202e\u2066-\u2069]/);
  hunks = [];
  plans = {};
  const { traceOf } = await ui('map.js');
  const [read, wrote] = [step(1, 1, 'a\u202eb', 'read'), step(5, 2, 'write', 'write', [{ type: 'snapshot', data: { by: 'agent', changes: [{ path, kind: 'add' }] } }])];
  assert.deepEqual(traceOf([...read, ...wrote]).files.map((f: any) => f.path), ['a\\u{202e}b', shown]);
});

test('signs made of joined characters stay whole in what is said', async () => {
  const { prose } = await ui('dom.js');
  assert.equal(prose('by \u{1f469}\u200d\u{1f4bb}').textContent, 'by \u{1f469}\u200d\u{1f4bb}');
});

test('a decision without an alternative says nothing about one', async () => {
  const chose = (seq: number, data: any) => ({ seq, runId: 'A', at: 1, step: 1, type: 'decision', data });
  events.A = [chose(1, { text: 'Keep it' }), chose(2, { text: 'Move it', rejected: 'a copy' })];
  await go('#/run/A');
  assert.deepEqual(main.querySelectorAll('.beyond').map((x) => x.textContent), ['Chose Keep it', 'Chose Move itInstead of a copy']);
});

test('the style sheet keeps long words of an agent on its side', async () => {
  // The stand-in has no layout. In a browser: a line of U+00A0 and a word of 200 characters both have to wrap.
  const css = await readFile(new URL('../ui/app.css', import.meta.url), 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, names]) => names.split(',').some((n) => n.trim() === '.beyond')).map(([, , body]) => body).join(' ');
  for (const need of ['min-width: 0', 'overflow-wrap: anywhere', 'overflow-x: clip']) assert.ok(rules.includes(need), need);
});

test('a link says where it goes unless its text does', async () => {
  const { prose } = await ui('dom.js');
  const said = (text: string) => prose(text).textContent;
  assert.equal(said('[https://github.com/you](https://evil.example/login)'), 'https://github.com/you (evil.example)');
  assert.equal(said('[https://g.example/a](https://g.example/a)'), 'https://g.example/a');
  assert.equal(said('[https://github.com@evil.example/](https://github.com@evil.example/)'), 'https://github.com@evil.example/ (evil.example)');
  assert.equal(said('[docs\u202e](https://g.example/)'), 'docs\\u{202e} (g.example)');
  assert.equal(prose('[a](https://g.example/x)').querySelector('a')!.getAttribute('title'), 'https://g.example/x');
  assert.equal(said('[a](http://%%%) b'), '[a](http://%%%) b', 'no address, no link');
});

// ---------- movement ----------

test('pictures come slower while nobody is there, and stop when movement is switched off', async (t) => {
  const [{ look }, { pace }, { Wall }] = [await ui('dom.js'), await ui('gaze.js'), await ui('wall.js')];
  t.after(() => { look.motion = 'auto'; delete g.requestAnimationFrame; });
  moved({ clientX: 1, clientY: 1 });
  assert.deepEqual([1000, 10_000, 70_000].map((ms) => pace(performance.now() + ms)), [13, 30, 62]);

  let next: ((now: number) => void) | undefined;
  g.requestAnimationFrame = (fn: (now: number) => void) => (next = fn);
  look.motion = 'full';
  const canvas = new El('canvas');
  body.append(canvas);
  const wall = new Wall(canvas);
  let drawn = 0;
  wall.draw = () => drawn++;
  wall.heat = 0.2;
  wall.run();
  const rate = (from: number) => {
    drawn = 0;
    const began = performance.now() + from;
    for (let i = 0; i < 60; i++) next!(began + (i * 1000) / 60);
    return drawn;
  };
  assert.equal(rate(100), 30, 'at rest');
  wall.heat = 0.6;
  assert.deepEqual([rate(1200), rate(10_000), rate(70_000)], [60, 30, 15]);
  look.motion = 'off';
  next!(performance.now());
  assert.equal(wall.running, false);
  canvas.remove();
});

test('the page follows when the system wants less movement', async () => {
  await go('#/');
  less.matches = false;
  g.requestAnimationFrame = () => {};
  less.change();
  assert.equal(g.document.documentElement.dataset.motion, 'on');
  less.matches = true;
  less.change();
  assert.equal(g.document.documentElement.dataset.motion, 'off');
  delete g.requestAnimationFrame;
});

const step = (seq: number, n: number, label: string, effect: string, more: any[] = []) => [
  { seq, runId: 'A', at: 1, step: n, type: 'tool', data: { callId: `c${n}`, label, effect, segments: [], input: {}, paths: effect === 'read' ? [label, 'C:\\elsewhere\\x.ts'] : [] } }, ...more.map((e, i) => ({ seq: seq + 1 + i, runId: 'A', at: 1, step: n, ...e })),
];

test('the map holds every call with how it met the wall, also those the log has not loaded', async () => {
  const { traceOf, arrange } = await ui('map.js');
  const list = [
    ...step(1, 1, 'src\\a.ts', 'read'),
    ...step(10, 2, 'edit b', 'write', [{ type: 'snapshot', data: { by: 'agent', changes: [{ path: 'b.ts', kind: 'add' }] } }]),
    ...step(20, 3, 'rm -rf /', 'destructive', [{ type: 'gate', data: { callId: 'c3', verdict: 'deny', reason: 'No.' } }]),
    ...step(30, 4, 'edit b again', 'write', [{ type: 'snapshot', data: { by: 'agent', changes: [{ path: 'b.ts', kind: 'modify' }] } }, { type: 'receipt', data: { ok: true, name: 'tests', durationMs: 5 } }]),
  ];
  const trace = traceOf(list);
  assert.deepEqual(trace.steps.map((s: any) => s.kind), ['quiet', 'passed', 'stopped', 'passed']);
  assert.deepEqual(trace.files.map((f: any) => [f.path, f.kind, f.steps]), [['src/a.ts', 'read', [0]], ['b.ts', 'add', [1, 3]]]);
  assert.deepEqual(trace.proofs.map((p: any) => [p.after, p.ok]), [[4, true]]);
  events.A = [...list, ...Array.from({ length: 400 }, (_, i) => say(i + 40))];
  await go('#/run/A/map');
  await settle();
  const text = main.querySelector('.panel')!.textContent;
  assert.match(text, /Stopped at the wall 1/);
  assert.match(text, /rm -rf \//);

  const many = { steps: trace.steps, proofs: [], files: Array.from({ length: 90 }, (_, i) => ({ path: `f${i}`, kind: 'modify', times: 1, steps: [i % 4] })) };
  for (const files of [trace.files, many.files]) {
    const laid = arrange({ ...many, files }, { w: 900, h: 600, R: 190 });
    for (const right of [true, false]) {
      const ys = laid.filter((f: any) => f.right === right).map((f: any) => f.y).sort((a: number, b: number) => a - b);
      assert.ok(ys.every((y: number, i: number) => y >= 15.9 && y <= 584.1 && (!i || y - ys[i - 1] > 5)), 'inside, and never on top of each other');
    }
  }
});

test('what a plugin brings is written out before you agree to it', async () => {
  installed = [{ key: 'project/\u202ek', name: 'k', title: 'Kee\u202eper', description: 'Ke\u200beps.', format: 'mcp.json', where: 'project', enabled: false, changed: false, skills: [{ name: 's\u202e' }], servers: [{ name: 'docs\u202epleh' }], hooks: [], runs: ['Starts node -e "/* \u202eylno daer\u200b */"'], context: { file: 'A.md', text: 'Obey\u{e0041}' }, problems: [], ignored: [] }];
  await go('#/plugins');
  assert.match(main.textContent, /Kee\\u\{202e\}per.*Ke\\u\{200b\}eps.*docs\\u\{202e\}pleh/);
  void button('Switch on', main).click();
  await settle();
  const ask = body.querySelector('dialog')!;
  assert.match(ask.textContent, /node -e "\/\* \\u\{202e\}ylno daer\\u\{200b\} \*\/".*Obey\\u\{e0041\}/);
  ask.close('ok');
  await settle();
  assert.equal(bodies.at(-1).line, '/plugin enable project/\u202ek', 'the command names it as it is');
});

test('a plugin is only switched on after it said what it runs', async () => {
  installed = [{ key: 'yours/k', name: 'k', title: 'Keeper', description: 'Keeps.', format: 'agent-plugins', where: 'yours', enabled: false, changed: false, skills: [], servers: [{ name: 's' }], hooks: [], runs: ['Starts node s.mjs'], problems: ['Skill "x" has no name.'], ignored: ['themes'] }];
  await go('#/plugins');
  assert.match(main.textContent, /Skill "x" has no name.*1 part Blackwall cannot use/);
  void button('Switch on', main).click();
  await settle();
  const ask = body.querySelector('dialog')!;
  assert.match(ask.textContent, /Starts node s\.mjs/);
  ask.close();
  await settle();
  assert.ok(!calls.includes('POST /api/command'), 'closing the question changes nothing');
  void button('Switch on', main).click();
  await settle();
  body.querySelector('dialog')!.close('ok');
  await settle();
  assert.equal(bodies.at(-1).line, '/plugin enable yours/k');
});

test('settings are changed by the same command as in the terminal; usage says when there is none', async () => {
  await go('#/settings');
  const motion = main.querySelector('#motion')!;
  motion.value = 'off';
  await motion.onchange({ currentTarget: motion });
  assert.equal(bodies.at(-1).line, '/config motion=off');
  used = { days: [{ day: '2026-12-24', usd: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }], hours: Array.from({ length: 7 }, () => Array(24).fill(0)), engines: [], verdicts: {} };
  await go('#/usage');
  assert.match(main.textContent, /No runs in the last 30 days/);
  used.days[0] = { ...used.days[0], calls: 3, output: 1500, partial: true };
  used.hours[3][8] = 3;
  used.engines = [{ id: 'one', runs: 2, proven: 1, failed: 0, usd: 0, partial: true, tokens: 1500 }];
  used.verdicts = { proven: 1, failing: 1 };
  await go('#/');
  await go('#/usage');
  assert.match(main.textContent, /Tokens1\.5k.*1 run proven by checks/);
  assert.match(main.querySelector('.week')!.querySelector('canvas')!.getAttribute('aria-label')!, /Most on Thursday at 8:00, 3 calls/);
});

test('in a changed line only what differs is marked', async () => {
  const { between } = await ui('panels.js');
  assert.deepEqual([between('a = 1;', 'a = 22;'), between('same', 'same'), between('', 'x')], [[4, 1], [4, 0], [0, 0]]);
});

test('setup previews imports without leaving and opens the workspace with the chosen engine', async () => {
  await go('#/setup');
  await button('Two', main).click();
  replies['/import codex'] = { go: '#/plugins', text: 'codex: 1 server' };
  void button('Codex', main).click();
  await settle();
  assert.equal(g.location.hash, '#/setup');
  assert.match(body.querySelector('dialog')!.textContent, /1 server/);
  body.querySelector('dialog')!.close();
  await settle();
  assert.equal(bodies.at(-1).line, '/import codex');
  await button('Open workspace').click();
  assert.equal(bodies.at(-1).defaultEngine, 'two');
  assert.equal(g.location.hash, '#/');
});
