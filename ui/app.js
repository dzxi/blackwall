import { asides, complete, host, openConsole, runLine, showAside } from './console.js';
import { VERDICT, ago, api, card, dialog, doing, fill, h, less, money, plural, say, span, still, straight, visible, whereabouts } from './dom.js';
import { Gaze } from './gaze.js';
import { Log } from './log.js';
import { RunMap, Signal, mapWords, traceOf } from './map.js';
import { applyLook, plugins, settings, setup, usage } from './pages.js';
import { changes, cost, proof, rules, sent } from './panels.js';
import { Wall } from './wall.js';

const rail = document.getElementById('rail');
const main = document.getElementById('main');
const ACTIVE = ['queued', 'running', 'waiting', 'checking'];
const STATE = { queued: 'Waits its turn', running: 'Working', waiting: 'Needs you', checking: 'Checking', held: 'Paused', done: 'Finished', failed: 'Failed', stopped: 'Stopped' };
const TABS = { log: 'Log', map: 'Map', changes: 'Changes', proof: 'Proof', sent: 'Sent', rules: 'Rules', cost: 'Cost' };

const app = { engines: [], projects: [], asks: [], quotas: {}, runs: new Map() };
let view; // {id, detail, tab, log, wall, notes, ...} of the open run
let turn = 0; // counts page changes, so a slow answer for an earlier page is dropped
const answered = new Set(); // questions that are over; a list the server read earlier may still hold them
let session = {}; // what /model, /effort and such chose for the next new run
let task; // the form for a new run, while it shows: {project, redraw}
const drafts = new Map(); // by run id, or 'new' for the form: what you typed and have not sent, as long as the page is open
let leave; // keeps what was typed on the page that shows, before another takes its place

// ---------- the Eye ----------

const sky = h('canvas', { class: 'gaze', 'aria-hidden': 'true' });
const wordmark = h('p', { class: 'wordmark', 'aria-hidden': 'true' });
document.body.append(sky, wordmark);
const stage = { w: 0, top: 0 }; // the room the form leaves for it
const gaze = new Gaze(sky, { place: (w, ht) => {
  const wide = stage.w || w;
  const top = stage.top || ht * 0.5;
  return { x: wide / 2, y: top * 0.54, size: Math.min(wide * 0.43, top * 0.9) };
} });
const small = h('canvas', { class: 'mini', 'aria-hidden': 'true' });
const mini = new Gaze(small, { dots: 1, place: (w, ht) => ({ x: w / 2, y: ht / 2, size: w * 0.5 }) });

/** What the Eye feels: work going on makes it hot, a question for you makes it stare. */
function feel() {
  const busy = [...app.runs.values()].filter((r) => ['running', 'checking'].includes(r.state)).length;
  gaze.mood = mini.mood = { heat: busy ? Math.min(1, 0.55 + busy * 0.15) : 0, alert: app.asks.length ? 1 : 0 };
}

/** The opening scene. Any key or click ends it, and still does what it was meant to do. */
function open() {
  if (still()) return say('Movement is off, so the Eye stays still. Settings has the switch.');
  document.body.dataset.opening = 'on';
  sky.hidden = false;
  const end = gaze.play({
    name: (text, leave) => { wordmark.textContent = text; wordmark.style.opacity = 1 - leave; },
    leave: () => {
      document.body.dataset.opening = '';
      wordmark.textContent = '';
      removeEventListener('keydown', end);
      removeEventListener('pointerdown', end);
      setTimeout(settle, 700);
    },
  });
  addEventListener('keydown', end);
  addEventListener('pointerdown', end);
}
/** Away from the start page the Eye is not seen, so it does not work either. */
function settle() {
  sky.hidden = document.body.dataset.view !== 'home' && document.body.dataset.opening !== 'on';
  if (!sky.hidden) gaze.wake();
}
function enter(name) {
  leave?.();
  leave = undefined;
  document.body.dataset.turbo = '';
  document.body.dataset.view = name;
  main.onpointermove = null;
  task = undefined;
  if (name === 'home') settle();
  else setTimeout(settle, 700);
}

// ---------- loading and live updates ----------

async function load() {
  const s = await api('GET', '/api/state');
  Object.assign(app, s, { runs: new Map(s.runs.map((r) => [r.id, r])), asks: app.asks });
  takeAsks(s.asks);
  drawRail();
}

/** Adds to the questions the stream already brought: those may be newer than the list. */
function takeAsks(list) {
  const all = new Map([...app.asks, ...list].map((a) => [a.askId, a]));
  app.asks = [...all.values()].filter((a) => !answered.has(a.askId));
}

/** Shows one event of the open run. */
function show(v, e) {
  if (e.type === 'text' || e.type === 'thinking') v.stream.textContent = '';
  if (e.type === 'tool') v.signal.hit(e.data.effect === 'read' ? 'quiet' : 'passed');
  if (e.type === 'gate' && e.data.verdict !== 'allow') v.signal.hit('stopped');
  if (v.tab === 'map') v.mapSoon ??= setTimeout(() => ((v.mapSoon = undefined), view === v && v.tab === 'map' && drawPanel()), 120);
  v.log.add(e);
  if (e.type === 'snapshot' || e.type === 'receipt') soon();
}

/** Adds what the stream did not bring. New events wait meanwhile, because the log takes them only in order. */
async function catchUp(v) {
  if (v.waitingEvents) return;
  v.waitingEvents = [];
  const missed = [];
  try {
    for (let page; !page || page.length === 1000; ) {
      page = await api('GET', `/api/runs/${v.id}/events?last=1000&after=${v.log.last}${missed.length ? `&before=${missed[0].seq}` : ''}`);
      missed.unshift(...page);
    }
  } finally {
    missed.push(...v.waitingEvents);
    v.waitingEvents = undefined;
    missed.forEach((e) => show(v, e));
    if (missed.length) soon();
  }
}

/** Calls `ready` once the stream is open or has failed. */
function listen(ready) {
  const stream = new EventSource('/api/stream');
  const on = (type, fn) => stream.addEventListener(type, (e) => fn(JSON.parse(e.data)));
  let lost; // undefined until the first answer
  stream.onerror = () => {
    if (lost === false) say('Blackwall does not answer. If you closed it, start it again from the command line.', true);
    lost = true;
    ready();
  };
  stream.onopen = async () => {
    const back = lost;
    lost = false;
    ready();
    if (!back) return;
    document.querySelector('.messages').replaceChildren();
    app.asks = [];
    try {
      await load();
      route();
      if (view) await catchUp(view);
    } catch (e) {
      say(e.message, true);
    }
  };
  on('run', (run) => {
    const known = app.runs.get(run.id);
    app.runs.set(run.id, { verdict: 'unchanged', files: 0, ...known, ...run });
    drawRail();
    if (view?.id === run.id) {
      view.detail.run = run;
      drawHead();
      soon();
    }
  });
  on('event', (e) => {
    if (view?.id !== e.runId) return;
    if (view.waitingEvents) view.waitingEvents.push(e);
    else show(view, e);
  });
  on('delta', (d) => {
    if (view?.id !== d.runId) return;
    view.signal.add(d.text.length);
    if (d.kind === 'text') {
      const near = view.scroller.scrollHeight - view.scroller.scrollTop - view.scroller.clientHeight < 90;
      view.stream.textContent += straight(d.text);
      if (near) view.scroller.scrollTop = view.scroller.scrollHeight;
    }
    view.wall.heat = Math.min(1, view.wall.heat + 0.03);
  });
  on('pulse', (p) => {
    if (view?.id !== p.runId) return;
    view.pulse = p;
    view.wall.heat = view.detail.run.state === 'waiting' ? 0.2 : p.silentMs > 20_000 ? 0.3 : 0.55; // waiting for you is rest
    drawStatus();
  });
  on('spend', (s) => {
    const run = app.runs.get(s.runId);
    if (run) run.spend = s.spend;
    if (view?.id !== s.runId) return;
    view.detail.spend = s.spend;
    view.detail.calls.push(s.row);
    drawHead();
    if (view.tab === 'cost') drawPanel();
  });
  on('quota', (q) => {
    app.quotas[q.engineId] = q;
    drawRail();
  });
  on('queue', (q) => {
    if (view?.id !== q.runId) return;
    fill(view.waiting, q.now + q.next > 0 && `${plural(q.now + q.next, 'message')} waiting to be read`);
  });
  on('ask', (a) => {
    takeAsks([a]);
    nudge(`${app.runs.get(a.runId)?.title ?? 'A run'} needs your answer`, a.runId);
    drawRail();
  });
  on('answered', (a) => {
    answered.add(a.askId);
    takeAsks([]);
    drawRail();
  });
  on('finished', (f) => {
    nudge(`${app.runs.get(f.runId)?.title ?? 'A run'}: ${STATE[f.state]}`, f.runId);
    if (asides.has(f.runId)) showAside(f.runId, f.state === 'done' ? f.answer : `${STATE[f.state]}. ${f.reason}`);
    load().catch((e) => say(e.message, true));
  });
  on('settings', () => load().then(relook).catch((e) => say(e.message, true)));
  on('limit', (l) => say(`A run hit its plan limit. It can go on at ${new Date(l.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`));
}

/** Puts the look to work while the page is open. What stood still while movement was off has to be woken. */
function relook() {
  applyLook(app.ui);
  [gaze, mini, view?.map].forEach((x) => x?.wake());
  if (view) drawHead();
}
less.addEventListener('change', relook);

/** Tells you outside the page, while you look elsewhere and only once you allowed it. */
function nudge(text, runId) {
  if (!app.ui?.notify || document.hasFocus() || globalThis.Notification?.permission !== 'granted') return;
  const note = new Notification('Blackwall', { body: text, tag: runId });
  note.onclick = () => {
    window.focus();
    location.hash = `#/run/${runId}`;
    note.close();
  };
}

let timer;
/** The verdict is worked out from disk, so it is fetched once things settle, not on every event. */
function soon() {
  clearTimeout(timer);
  timer = setTimeout(() => refresh().catch((e) => say(e.message, true)), 350);
}
async function refresh() {
  const id = view?.id;
  if (!id) return;
  const detail = await api('GET', `/api/runs/${id}`);
  if (view?.id !== id) return;
  view.detail = detail;
  app.runs.set(id, { ...app.runs.get(id), ...detail.run, verdict: detail.verdict, files: detail.files, spend: detail.spend });
  drawRail();
  drawHead();
  if (['proof', 'cost', 'changes', 'map'].includes(view.tab) && !view.panel.contains(document.activeElement)) drawPanel();
}

// ---------- rail ----------

const project = (id) => app.projects.find((p) => p.id === id);
const engineName = (id) => app.engines.find((e) => e.id === id)?.label ?? id;

function drawRail() {
  feel();
  document.title = app.asks.length ? `(${app.asks.length}) Blackwall needs you` : 'Blackwall';
  const runs = [...app.runs.values()].sort((a, b) => b.createdAt - a.createdAt);
  fill(rail,
    h('a', { class: 'name', href: '#/', 'aria-label': 'Blackwall, start page' }, small, h('span', null, 'Blackwall')),
    h('p', { class: 'start' }, h('a', { class: 'new', href: '#/' }, 'New run'), h('button', { class: 'find', title: 'Every command, page and run', onclick: () => openConsole() }, 'Find ', h('kbd', null, 'Ctrl K'))),
    app.asks.length > 0 && h('section', { class: 'needs', 'aria-label': 'Needs you' }, h('h2', null, `${plural(app.asks.length, 'question')} for you`),
      app.asks.map((a) => h('a', { href: `#/run/${a.runId}` }, h('b', null, app.runs.get(a.runId)?.title ?? 'A run'), h('span', null, visible(a.label ?? a.text))))),
    h('div', { class: 'projects' }, app.projects.map((p) => {
      const own = runs.filter((r) => r.projectId === p.id);
      return h('section', null, h('h2', { title: p.root }, p.name),
        own.length ? own.slice(0, 12).map((r) => h('a', { class: 'run', href: `#/run/${r.id}`, 'data-state': r.state, 'data-verdict': r.verdict, 'aria-current': view?.id === r.id && 'page' },
          h('b', null, r.title), h('span', null, r.raceId && `${engineName(r.engineId)}: `, ACTIVE.includes(r.state) || ['held', 'failed'].includes(r.state) ? STATE[r.state] : r.verdict === 'proven' ? 'Proven when it ended' : VERDICT[r.verdict]?.[0], r.cell && ', in a cell')))
          : h('p', { class: 'quiet' }, 'No runs yet.'));
    })),
    h('footer', null,
      h('ul', { class: 'pages' }, Object.entries(PAGES).map(([k, t]) => h('li', null, h('a', { href: `#/${k}`, 'aria-current': document.body.dataset.view === k && 'page' }, t)))),
      Object.entries(app.quotas).map(([id, q]) => h('div', { class: 'quota' }, h('p', null, `${engineName(id)}: ${Math.round(q.used * 100)}% of the ${words(q.window)} limit used`, q.resetsAt && `, resets ${new Date(q.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`), h('i', { style: `--w:${Math.min(100, q.used * 100)}%`, 'data-high': String(q.used > 0.85) }))),
      app.today?.calls > 0 && h('p', null, `Today: ${money(app.today)}`),
      h('p', null, app.version && `${app.version}, `, `${app.memoryMb} MB of memory`)));
}
const PAGES = { setup: 'Setup', usage: 'Usage', plugins: 'Plugins', settings: 'Settings' };
const words = (w) => ({ five_hour: '5-hour', seven_day: '7-day', primary: '5-hour', secondary: 'weekly' })[w] ?? String(w).replaceAll('_', ' ');

// ---------- new run ----------

function home() {
  view = undefined;
  enter('home');
  drawRail();
  const draft = drafts.get('new');
  const text = h('textarea', { id: 'task', rows: 3, placeholder: 'Fix the failing date test, and say what was wrong', required: true });
  const where = h('select', { id: 'where', onchange: () => detail() }, app.projects.map((p) => h('option', { value: p.id }, p.name)), h('option', { value: '' }, 'Add a folder…'));
  const at = project(draft?.where) ?? project(session.projectId);
  if (at) where.value = at.id;
  const picked = new Set(app.engines.map((e) => e.id).filter((id) => (draft ? draft.picked.has(id) : id === app.defaultEngine)));
  const engines = h('div', { class: 'engines', role: 'group', 'aria-label': 'Engine' });
  const go = h('button', { class: 'main' }, 'Send it through');
  const cell = h('input', { type: 'checkbox', id: 'cell' });
  const readOnly = h('input', { type: 'checkbox', id: 'readonly' });
  const turbo = h('input', { type: 'checkbox', id: 'turbo', onchange: () => ((session.turbo = turbo.checked), drawChosen()) });
  const only = h('input', { type: 'text', id: 'only', placeholder: 'src/**, test/**' });
  const limit = h('input', { type: 'number', id: 'limit', min: '0', step: '0.05', inputmode: 'decimal', placeholder: 'No limit', value: app.limitUsd ?? '' });
  const fixes = h('input', { type: 'number', id: 'fixes', min: '0', max: '9', value: app.autoFix ?? 2 });
  const about = h('p', { class: 'quiet' });
  const chosen = h('p', { class: 'chosen' });
  const armed = h('span', { class: 'armed', role: 'status' });
  // The whole form comes back with the text, or a run would start without the limits you had set for it.
  const fields = [text, cell, readOnly, only, limit, fixes];
  draft?.fields.forEach(([value, checked], i) => Object.assign(fields[i], { value, checked }));
  leave = () => ((text.value + only.value).trim() ? drafts.set('new', { where: where.value, picked, fields: fields.map((el) => [el.value, el.checked]) }) : drafts.delete('new'));
  let info;

  const drawEngines = () => {
    fill(engines, app.engines.map((e) => {
      const q = app.quotas[e.id];
      const est = info?.estimates?.[e.id];
      return h('button', { type: 'button', name: e.id, 'aria-pressed': String(picked.has(e.id)), onclick: () => {
        picked.has(e.id) ? picked.delete(e.id) : picked.add(e.id);
        drawEngines();
      } }, h('b', null, e.label), h('span', null, [q && `${Math.round(q.used * 100)}% used`, est && `usually ${span(est.low)} to ${span(est.high)}`].filter(Boolean).join(', ') || (e.missingKey ? 'API key missing' : e.model || (e.kind === 'scripted' ? 'Demo' : 'CLI'))));
    }), app.engines.length === 0 && h('p', { class: 'quiet' }, 'No engines found. ', h('a', { href: '#/setup' }, 'Connect a provider →')));
    const race = picked.size > 1;
    fill(go, race ? `Race ${picked.size} engines` : 'Send it through');
    cell.disabled = race;
    if (race) cell.checked = true;
  };
  const detail = async () => {
    if (!where.value) {
      const added = await addFolder();
      if (!added) where.value = app.projects[0]?.id ?? '';
      else {
        await load();
        fill(where, app.projects.map((p) => h('option', { value: p.id }, p.name)), h('option', { value: '' }, 'Add a folder…'));
        where.value = added.project.id;
      }
    }
    if (!where.value) return fill(about, 'Pick a folder to work in.');
    info = await api('GET', `/api/projects/${where.value}`);
    fill(about, info.problem ? h('span', { class: 'stopped' }, `${info.problem} `) : info.checks.length ? `Proof: ${info.checks.map((c) => c.name).join(', ')}. ` : 'No checks here yet, so a run cannot be proven. ', info.rules.length > 0 && `${plural(info.rules.length, 'rule')}. `,
      h('button', { type: 'button', onclick: () => { location.hash = `#/project/${where.value}`; } }, 'Rules and checks'));
    drawEngines();
  };
  const drawChosen = () => {
    const has = Object.entries({ model: 'Model', effort: 'Effort', style: 'Style' }).filter(([k]) => session[k]);
    fill(chosen, has.map(([k, t]) => `${t}: ${session[k]}  `), has.length > 0 && h('button', { type: 'button', onclick: () => { session = {}; drawChosen(); } }, 'As the engine is set up'));
    chosen.hidden = !has.length;
    turbo.checked = !!session.turbo;
    fill(armed, session.turbo && ['Turbo: this run will not ask before deletes or network use.', h('button', { type: 'button', onclick: () => ((session.turbo = false), drawChosen()) }, 'Switch turbo off')]);
  };
  const command = doing(async () => {
    const line = text.value.trim();
    const out = await runLine(line);
    text.value = '';
    if (out) card(line, out);
  });

  const menu = complete(text, () => form.requestSubmit());
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    if (/^\/[\p{L}\d]/u.test(text.value)) return void command({ currentTarget: go });
    void doing(async () => {
      if (!where.value) throw new Error('Pick a project folder first.');
      if (!picked.size) throw new Error('Pick an engine first.');
      const runs = await api('POST', '/api/runs', {
        projectId: where.value, prompt: text.value, engineIds: [...picked], cell: cell.checked, readOnly: readOnly.checked, turbo: turbo.checked,
        scope: only.value.split(',').map((x) => x.trim()).filter(Boolean), limitUsd: Number(limit.value) || undefined, autoFix: Number(fixes.value),
        model: session.model, effort: session.effort, style: session.style,
      });
      text.value = only.value = '';
      drafts.delete('new');
      session.turbo = undefined; // it was for this run
      location.hash = `#/run/${runs[0].id}`;
    })({ currentTarget: go });
  } },
  h('h1', null, h('label', { for: 'task' }, 'What do you want done?')), h('div', { class: 'ask-box' }, text, menu.box), chosen,
  h('div', { class: 'line' }, h('label', { for: 'where' }, 'In'), where, about), engines,
  h('details', { class: 'options' }, h('summary', null, 'Limits and reach'),
    h('div', null,
      h('p', null, cell, h('label', { for: 'cell' }, 'Work in a cell, a separate copy you bring back when it is good')),
      h('p', null, readOnly, h('label', { for: 'readonly' }, 'Look only, change nothing')),
      h('p', null, turbo, h('label', { for: 'turbo' }, 'Turbo: do not ask before deletes, network use or files outside')),
      h('p', null, h('label', { for: 'only' }, 'May change only'), only),
      h('p', null, h('label', { for: 'limit' }, 'Stop at, in dollars'), limit),
      h('p', null, h('label', { for: 'fixes' }, 'Send failing checks back, at most'), fixes, 'times'))),
  h('p', { class: 'acts' }, h('span', { class: 'quiet hint' }, 'Type / for commands. Ctrl+Enter sends.'), armed, go));
  text.onkeydown = (e) => {
    if (menu.key(e)) return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
  };

  main.className = 'home';
  fill(main, form);
  new ResizeObserver(() => {
    if (!form.isConnected) return;
    const narrow = innerWidth <= 820;
    Object.assign(stage, { w: main.clientWidth, top: narrow ? 240 : form.offsetTop - main.scrollTop });
    gaze.wake();
  }).observe(form);
  text.oninput = () => {
    const box = text.getBoundingClientRect();
    gaze.watch(box.left + box.width / 2, box.top + box.height / 2);
    void menu.draw();
  };
  task = { project: () => where.value, redraw: () => {
    if (session.engineId && !picked.has(session.engineId)) (picked.clear(), picked.add(session.engineId));
    if (session.projectId && session.projectId !== where.value) (where.value = session.projectId), detail().catch((e) => say(e.message, true));
    drawChosen();
    drawEngines();
  } };
  drawChosen();
  drawEngines();
  if (app.projects.length) detail().catch((e) => say(e.message, true));
  else fill(about, h('button', { type: 'button', onclick: doing(detail) }, 'Pick a folder to work in'));
  text.focus({ preventScroll: true });
}

async function addFolder() {
  const list = h('ul', { class: 'folders', tabindex: -1 });
  const path = h('input', { type: 'text', name: 'root', 'aria-label': 'Folder', required: true });
  const go = async (dir) => {
    try {
      const d = await api('GET', `/api/folders?in=${encodeURIComponent(dir)}`);
      path.value = d.dir;
      fill(list, h('li', null, h('button', { type: 'button', onclick: () => go(d.up) }, 'Up one folder')), d.folders.map((f) => h('li', null, h('button', { type: 'button', onclick: () => go(`${d.dir}/${f}`) }, f))));
    } catch (e) {
      say(e.message, true);
    }
  };
  await go('');
  const values = await dialog('Add a project folder', h('div', null, path, list), 'Use this folder');
  if (!values) return undefined;
  const root = values.get('root');
  const trusted = await dialog('Do you trust the files in this folder?', h('div', null, h('p', null, h('code', null, visible(root))), h('p', null, 'Working here can run programs that the folder brings along: its checks, and the settings and hooks that engines load from it.')), 'Yes, I trust it');
  if (!trusted) return undefined;
  try {
    return await api('POST', '/api/projects', { root, trust: true });
  } catch (e) {
    say(e.message, true);
    return undefined;
  }
}

function projectPage(id) {
  view = undefined;
  enter('project');
  session.projectId = id;
  drawRail();
  main.className = 'plainpage';
  const box = h('div', { class: 'panel' });
  fill(main, box);
  rules(box, { projectId: id, wanted: () => true }).catch((e) => say(e.message, true));
}

function sidePage(name) {
  view = undefined;
  enter(name);
  drawRail();
  const mine = turn;
  const wanted = () => mine === turn;
  const show = { setup: () => setup(main, app, wanted, load), settings: () => settings(main, app, wanted, { eye: open }), plugins: () => plugins(main, session.projectId ?? app.projects[0]?.id, wanted), usage: () => usage(main, app, wanted) }[name];
  show().catch((e) => wanted() && fill(main, h('div', { class: 'empty stopped' }, h('p', null, e.message))));
}

// ---------- one run ----------

async function openRun(id, tab = 'log', file) {
  if (view?.id === id) return openTab(tab, file);
  const mine = turn;
  const [detail, events] = await Promise.all([api('GET', `/api/runs/${id}`), api('GET', `/api/runs/${id}/events?last=300`)]);
  if (mine !== turn) return;
  const canvas = h('canvas', { class: 'wall', 'aria-hidden': 'true' });
  const list = h('ol', { class: 'rows' });
  const scroller = h('div', { class: 'scroller', role: 'log', 'aria-label': 'Log of this run', tabindex: 0 });
  const stream = h('div', { class: 'stream' });
  const draft = drafts.get(id) ?? drafts.set(id, { text: '', notes: new Map() }).get(id);
  const v = {
    id, detail, tab: 'log', draft, notes: draft.notes, stream, scroller, projectId: detail.run.projectId,
    agent: h('header', { class: 'agent' }), truth: h('header', { class: 'truth' }), tabs: h('nav', { class: 'tabs', 'aria-label': 'What this side shows' }),
    panel: h('section', { class: 'panel', hidden: true, tabindex: -1 }), status: h('div', { class: 'status', role: 'status' }), signal: new Signal(), waiting: h('p', { class: 'quiet' }),
  };
  view = v;
  enter('run');
  session.projectId = v.projectId;
  main.className = 'work';
  const more = events.length >= 300 && h('button', { class: 'more', onclick: doing(async () => {
    const older = await api('GET', `/api/runs/${id}/events?last=1000&before=${v.log.events[0].seq}`);
    v.log.prepend(older);
    if (older.length < 1000) more.remove();
  }) }, 'Show earlier steps');
  scroller.append(...[more, list, stream].filter(Boolean));
  fill(main, h('div', { class: 'dark', 'aria-hidden': 'true' }), canvas, h('div', { class: 'lit', 'aria-hidden': 'true' }), v.agent, h('div', { class: 'top' }, v.truth, v.tabs), scroller, v.panel, h('div', { class: 'foot' }, v.signal.canvas, v.status), composer(v));
  v.wall = new Wall(canvas);
  v.log = new Log(list, v.wall, { undo: (step) => goBack(step), fork: (step) => branch(step) });
  events.forEach((e) => v.log.add(e));
  v.log.live = true;
  drawRail();
  drawHead();
  openTab(tab, file);
  // Whoever reads the end stays there when the log or the space for it changes, so a question is seen with its buttons.
  let atEnd = true;
  let end = 0; // where the log ended when it was last measured
  const follow = new ResizeObserver(() => {
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
    end = scroller.scrollHeight - scroller.clientHeight;
  });
  for (const el of [scroller, list, stream]) follow.observe(el);
  scroller.addEventListener('scroll', () => {
    // This may come before the new end was followed. Who was at the old one has not left it.
    atEnd = Math.min(end, scroller.scrollHeight - scroller.clientHeight) - scroller.scrollTop < 90;
    scroller.scrollLeft = 0; // the rows reach under the scrollbar, and focus on a button may push them sideways
  }, { passive: true });
  catchUp(v).catch((e) => say(e.message, true));
}

function openTab(tab, file) {
  view.file = file && decodeURIComponent(file);
  view.tab = TABS[tab] ? tab : 'log';
  view.panel.hidden = view.tab === 'log';
  main.dataset.tab = view.tab;
  drawTabs();
  if (view.tab !== 'log') drawPanel();
}

function drawTabs() {
  const { files } = view.detail;
  fill(view.tabs, Object.entries(TABS).map(([k, t]) => h('a', { href: `#/run/${view.id}/${k}`, 'aria-current': view.tab === k && 'page' }, t, k === 'changes' && files > 0 && ` ${files}`)));
}

function drawPanel() {
  const v = view;
  const mine = (v.draws = (v.draws ?? 0) + 1);
  const wanted = () => v.draws === mine;
  const ctx = {
    wanted, file: v.file,
    id: v.id, detail: v.detail, notes: v.notes, projectId: v.projectId, refresh, engineKind: () => app.engines.find((e) => e.id === v.detail.run.engineId)?.kind,
    open: (t) => view === v && (location.hash = `#/run/${v.id}/${t}`),
    show: (step) => {
      location.hash = `#/run/${v.id}/log`;
      setTimeout(() => v.log.show(step), 30);
    },
  };
  const at = v.panel.scrollTop;
  v.file = undefined; // once: later redraws stay where you are
  Promise.resolve({ map: drawMap, changes, proof, sent, rules, cost }[v.tab](v.panel, ctx)).then(() => wanted() && !ctx.file && (v.panel.scrollTop = at)).catch((e) => wanted() && fill(v.panel, h('p', { class: 'stopped' }, e.message)));
}

/** All events of a run, also those the log has not loaded. */
async function everything(v) {
  v.older ??= [];
  for (let first = v.older[0]?.seq ?? v.log.events[0]?.seq ?? 1, pages = 0; first > 1 && !v.whole && pages < 20; pages++) {
    const page = await api('GET', `/api/runs/${v.id}/events?last=1000&before=${first}`);
    v.older.unshift(...page);
    if (page.length < 1000) v.whole = true;
    first = page[0]?.seq ?? 1;
  }
  const from = v.log.events[0]?.seq ?? Infinity;
  return [...v.older.filter((e) => e.seq < from), ...v.log.events];
}

async function drawMap(box, ctx) {
  const v = view;
  const events = await everything(v);
  if (!ctx.wanted()) return;
  const { run, verdict } = v.detail;
  const trace = traceOf(events);
  if (!trace.steps.length) return void fill(box, h('div', { class: 'empty' }, h('p', null, 'Nothing to draw yet.'), h('p', { class: 'quiet' }, 'Every call the agent makes becomes a strand here, and every file it touches a point outside the wall.')));
  const fresh = !v.map;
  v.map ??= new RunMap(ctx.show);
  const state = { proven: verdict === 'proven', active: ACTIVE.includes(run.state) };
  const table = box.querySelector('.astable')?.getAttribute('open') !== null && !fresh;
  if (!box.contains(v.map.canvas)) fill(box, h('div', { class: 'stage' }, v.map.canvas, v.map.tip), h('div', { class: 'maplegend' }));
  v.map.set(events, { ...state, fresh });
  const legend = box.querySelector('.maplegend');
  fill(legend, !still() && h('button', { onclick: () => v.map.set(events, { ...state, fresh: true }) }, 'Play it again'), mapWords(trace, ctx.show));
  if (table) legend.querySelector('.astable')?.setAttribute('open', '');
}

function drawHead() {
  const v = view;
  const { run, verdict, spend, files: changed, race, gone } = v.detail;
  const files = gone ? 0 : changed;
  const active = ACTIVE.includes(run.state) || !!v.detail.activity && run.state === 'checking';
  if (active) v.wall?.run(), (v.signal.canvas.hidden = still()), v.signal.wake();
  else {
    if (v.wall) v.wall.heat = 0.2;
    v.wall?.run(); // it keeps flowing, only calmer
    v.signal.canvas.hidden = true;
    v.pulse = undefined;
    v.stream.textContent = '';
  }
  fill(v.agent, h('h1', null, run.title), h('p', null, h('b', null, engineName(run.engineId)), run.cell && ' in a cell', run.readOnly && ', look only', spend.calls > 0 && `, ${money(spend)}`, run.limitUsd && ` of $${run.limitUsd}`),
    race.length > 1 && h('ul', { class: 'race', 'aria-label': 'Engines on the same task' }, race.map((r) => h('li', null, h('a', { href: `#/run/${r.id}/${v.tab}`, 'aria-current': r.id === run.id && 'page', 'data-verdict': r.verdict },
      h('b', null, engineName(r.engineId)), h('span', null, ACTIVE.includes(r.state) ? STATE[r.state] : `${VERDICT[r.verdict][0]}, ${plural(r.files, 'file')}, ${money(r.spend) || 'no cost'}, ${span((r.endedAt ?? Date.now()) - r.createdAt)}`))))));
  const act = (label, fn, props) => h('button', { ...props, onclick: doing(fn) }, label);
  const post = (path, body) => api('POST', `/api/runs/${v.id}/${path}`, body);
  fill(v.truth,
    h('p', { class: 'verdict', 'data-verdict': active ? 'open' : verdict, title: VERDICT[verdict][1] }, active ? STATE[run.state] : VERDICT[verdict][0]),
    h('p', { class: 'acts' },
      active && act('Stop', () => post('stop'), { class: 'danger' }),
      run.state === 'held' && !gone && act('Go on', () => goOn(run), { class: 'main' }),
      ['failed', 'stopped'].includes(run.state) && !gone && act('Go on', () => post('resume')),
      !active && files > 0 && run.cell && act('Bring back', bringBack, { class: verdict === 'proven' ? 'main' : '' }),
      !active && run.cell && !gone && act('Throw away', throwAway),
      !active && files > 0 && !run.cell && act('Commit', commit, { class: verdict === 'proven' ? 'main' : '' }),
      !active && files > 0 && act('Undo all', () => goBack(0)),
      act(run.turbo ? 'Turbo is on' : 'Turbo', () => setTurbo(!run.turbo), { class: run.turbo ? 'turbo on' : 'turbo', 'aria-pressed': String(!!run.turbo), title: 'Stop asking before deletes, network use and files outside (Alt+T)' })));
  document.body.dataset.turbo = run.turbo ? 'on' : '';
  drawTabs();
  drawStatus();
  v.drawComposer?.();
}

async function setTurbo(on) {
  await api('POST', `/api/runs/${view.id}/adjust`, { turbo: on });
  await refresh();
}

function drawStatus() {
  const v = view;
  const { run } = v.detail;
  if (!ACTIVE.includes(run.state)) return fill(v.status, h('p', null, STATE[run.state], run.endedAt && ` ${ago(run.endedAt)}, after ${span(run.endedAt - run.createdAt)}`));
  const quiet = v.pulse?.silentMs ?? 0;
  const rate = v.signal.rate();
  fill(v.status, h('p', { class: quiet > 90_000 && run.state === 'running' ? 'stopped' : '' },
    run.state === 'running' ? `${(v.pulse?.doing ?? 'working').replace(/^./, (c) => c.toUpperCase())}, ${span(Date.now() - run.createdAt)}` : STATE[run.state],
    rate > 0 && `, ${rate} characters a second`,
    run.state === 'queued' && `. ${run.stateReason}`,
    quiet > 20_000 && run.state === 'running' && `. No sign of life for ${span(quiet)}.`));
}

function composer(v) {
  const text = h('textarea', { rows: 2, value: v.draft.text, 'aria-label': 'Message to the agent', placeholder: 'Send something through the wall, or / for commands' });
  leave = () => (v.draft.text = text.value);
  const engine = h('select', { 'aria-label': 'Engine' }, app.engines.map((e) => h('option', { value: e.id }, e.label)));
  engine.value = v.detail.run.engineId;
  const active = () => ACTIVE.includes(v.detail.run.state);
  const send = (when) => doing(async () => {
    const other = engine.value !== v.detail.run.engineId;
    if (!text.value.trim() && !other) return;
    menu.close();
    if (/^\/[\p{L}\d]/u.test(text.value)) {
      const line = text.value.trim();
      const out = await runLine(line, when);
      text.value = v.draft.text = '';
      if (out) card(line, out);
      if (view === v) await refresh();
      return;
    }
    if (other) await api('POST', `/api/runs/${v.id}/handover`, { engineId: engine.value, text: text.value });
    else await api('POST', `/api/runs/${v.id}/say`, { text: text.value, when });
    text.value = v.draft.text = '';
    await refresh();
    draw();
  });
  const next = h('button', { class: 'main', onclick: send('next') });
  const now = h('button', { title: 'It reads this before its next step', onclick: send('now') }, 'Send now');
  const draw = () => {
    const other = engine.value !== v.detail.run.engineId;
    fill(next, other ? `Hand over to ${engineName(engine.value)}` : active() ? 'Send when it is done' : 'Send');
    now.hidden = other || !active();
  };
  const menu = complete(text, () => next.click());
  engine.onchange = draw;
  text.onfocus = draw;
  text.oninput = () => void menu.draw();
  text.onkeydown = (e) => {
    if (menu.key(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      next.click();
    }
  };
  v.drawComposer = draw;
  draw();
  return h('div', { class: 'composer' }, h('div', { class: 'ask-box' }, text, menu.box), h('p', { class: 'acts' }, engine, v.waiting, now, next));
}

// ---------- things you do to a run ----------

async function goBack(step) {
  const v = view;
  const plan = await api('GET', `/api/runs/${v.id}/undo?step=${step}`);
  if (view !== v) return undefined;
  if (!plan.length) return say(step ? 'Nothing was changed after this step.' : 'There is nothing to undo.');
  const row = (i) => h('li', null, h('input', { type: 'checkbox', name: 'path', value: i.path, id: `u-${i.path}`, checked: !i.conflict, disabled: !i.conflict }),
    h('label', { for: `u-${i.path}` }, h('code', null, visible(i.path)), i.action === 'delete' ? ' will be deleted' : ' will be put back', i.conflict && h('b', null, ` ${i.why} Tick it to undo it anyway.`)));
  const values = await dialog(step ? `Go back to step ${step}` : 'Undo the whole run', h('div', null, h('p', null, 'Files the commands changed are included. Nothing outside the project folder is.'), h('ul', { class: 'plain' }, plan.map(row))), step ? 'Go back' : 'Undo all');
  if (!values) return;
  const force = values.getAll('path').filter((p) => plan.find((i) => i.path === p)?.conflict);
  const r = await api('POST', `/api/runs/${v.id}/undo`, { step, force });
  say(`${plural(r.restored.length, 'file')} put back.${r.skipped.length ? ` ${r.skipped.length} left alone.` : ''}`);
  await refresh();
}

async function branch(step) {
  const run = view.detail.run;
  const values = await dialog(`Branch from step ${step}`, h('div', null, h('p', null, 'A new run starts in its own cell, from the files as they were after this step.'),
    h('textarea', { name: 'prompt', rows: 4, 'aria-label': 'What to do from here', placeholder: 'Try it another way: …', required: true }),
    h('select', { name: 'engine', 'aria-label': 'Engine' }, app.engines.map((e) => h('option', { value: e.id, selected: e.id === run.engineId }, e.label)))), 'Branch');
  if (!values) return;
  const made = await api('POST', `/api/runs/${run.id}/fork`, { step, engineId: values.get('engine'), prompt: values.get('prompt') });
  location.hash = `#/run/${made.id}`;
}

async function goOn(run) {
  const over = run.stateReason.startsWith('The limit for this run');
  const resets = app.quotas[run.engineId]?.resetsAt;
  const values = await dialog('Go on', h('div', null, h('p', null, run.stateReason),
    over && run.limitUsd && h('p', null, h('label', { for: 'raise' }, 'New limit in dollars, for the whole run'), h('input', { id: 'raise', name: 'limitUsd', type: 'number', step: '0.05', min: '0', value: run.limitUsd * 2 })),
    over && run.limitTokens && h('p', null, h('label', { for: 'raiset' }, 'New limit in tokens, for the whole run'), h('input', { id: 'raiset', name: 'limitTokens', type: 'number', min: '0', value: run.limitTokens * 2 })),
    !over && resets > Date.now() && h('p', null, h('input', { type: 'checkbox', id: 'later', name: 'later', checked: true }), h('label', { for: 'later' }, `Wait and go on by itself at ${new Date(resets).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Keep Blackwall open.`))), 'Go on');
  if (!values) return;
  await api('POST', `/api/runs/${run.id}/resume`, { limitUsd: Number(values.get('limitUsd')) || undefined, limitTokens: Number(values.get('limitTokens')) || undefined, at: values.get('later') ? resets + 30_000 : undefined });
  if (values.get('later')) say('It goes on by itself when the limit resets.');
}

async function bringBack() {
  const { id } = view;
  const items = await api('GET', `/api/runs/${id}/return`);
  if (view?.id !== id) return;
  const HOW = { merged: ' will be merged with your own edits', conflict: ' clashes with your edits' };
  const clash = items.some((i) => i.how === 'conflict');
  const ok = await dialog('Bring this back into your project', h('div', null, h('ul', { class: 'plain' }, items.map((i) => h('li', { class: i.how === 'conflict' ? 'stopped' : '' }, h('code', null, visible(i.path)), HOW[i.how] ?? (i.action === 'delete' ? ' will be deleted' : ' will be copied over')))),
    h('p', null, clash ? 'You and the agent changed the same lines. Ask it to redo the work on the new files, or undo your edit first.' : 'The checks run again afterwards, on the combined files.')), clash ? undefined : 'Bring back');
  if (!ok) return;
  await api('POST', `/api/runs/${id}/return`);
  await refresh();
}

async function throwAway() {
  const { id } = view;
  if (!(await dialog('Throw this cell away', h('p', null, 'Its copy of the files is deleted. Your project is not touched, and the log stays.'), 'Throw away', { danger: true }))) return;
  await api('POST', `/api/runs/${id}/discard`);
  await refresh();
}

async function commit() {
  const { id } = view;
  const d = await api('GET', `/api/runs/${id}/commit`);
  if (view?.id !== id) return;
  const values = await dialog(`Commit ${plural(d.paths.length, 'file')}`, h('div', null, h('p', { class: 'quiet' }, 'Only files this run changed: ', visible(d.paths.slice(0, 8).join(', ')), d.paths.length > 8 && ` and ${d.paths.length - 8} more`),
    h('textarea', { name: 'message', rows: 12, 'aria-label': 'Commit message', value: d.message })), 'Commit');
  if (!values) return;
  say((await api('POST', `/api/runs/${id}/commit`, { message: values.get('message') })).output.split('\n')[0]);
}

// ---------- start ----------

Object.assign(host, {
  session: () => ({ ...session, turbo: view ? undefined : session.turbo, projectId: view?.projectId ?? (task?.project() || session.projectId), runId: view?.id }),
  // Turbo that was set on a run, or that a run began with, is not for the next one.
  keep: ({ runId, ...s }) => ((session = runId ? { ...s, turbo: undefined } : s), task?.redraw()),
  eye: open,
  places: () => [
    { text: 'New run', about: 'n', group: 'Go to', hash: '#/' }, ...Object.entries(PAGES).map(([k, t]) => ({ text: t, about: '', group: 'Go to', hash: `#/${k}` })),
    ...app.projects.map((p) => ({ text: p.name, about: 'Rules and checks', group: 'Projects', hash: `#/project/${p.id}` })),
    ...[...app.runs.values()].sort((a, b) => b.createdAt - a.createdAt).map((r) => ({ text: r.title, about: `${engineName(r.engineId)}, ${ago(r.createdAt)}`, group: 'Runs', hash: `#/run/${r.id}` })),
  ],
});

function route() {
  const mine = ++turn;
  const [, kind, id, tab, file] = location.hash.split('/');
  if (kind === 'run' && id) openRun(id, tab, file).catch((e) => { if (mine === turn) { say(e.message, true); location.hash = '#/'; } });
  else if (kind === 'project' && id) projectPage(id);
  else if (Object.hasOwn(PAGES, kind ?? '')) sidePage(kind);
  else home();
}

addEventListener('hashchange', () => {
  document.querySelectorAll('dialog').forEach((d) => d.close()); // it asks about the page you just left
  document.querySelectorAll('.aside[data-at]').forEach((el) => el.getAttribute('data-at') !== whereabouts() && el.remove());
  route();
});
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') return e.preventDefault(), openConsole();
  if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyT' && view?.detail) return e.preventDefault(), void doing(() => setTurbo(!view.detail.run.turbo))();
  if (e.key === 'Escape' && !document.querySelector('dialog[open]')) document.querySelector('.aside')?.remove();
  if (e.target.closest?.('input, textarea, select, dialog') || e.ctrlKey || e.metaKey || e.altKey) return;
  const tab = Object.keys(TABS)[Number(e.key) - 1];
  if (e.key === 'n') location.hash = '#/';
  else if (e.key === '/' && view) main.querySelector('.composer textarea').focus();
  else if (tab && view) location.hash = `#/run/${view.id}/${tab}`;
  else return;
  e.preventDefault();
});

try {
  await new Promise(listen); // first, so nothing falls between the first answers and the stream
  await load();
  applyLook(app.ui);
  const memory = globalThis.sessionStorage; // once for each tab: a reload is not a new start
  if (!location.hash && app.setupDone === false && !app.engines.some((e) => e.kind === 'scripted')) history.replaceState(null, '', '#/setup');
  const first = location.hash !== '#/setup' && app.ui?.intro && !still() && memory?.getItem('eye') !== 'seen';
  if (first) document.body.dataset.opening = 'on';
  route();
  if (first) memory?.setItem('eye', 'seen'), open();
} catch (e) {
  fill(main, h('div', { class: 'empty' }, h('p', null, e.message)));
}
