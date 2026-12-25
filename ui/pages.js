// Settings, plugins and usage: whole pages beside the runs.
import { VERDICT, api, count, dialog, doing, fill, h, look, money, plural, say, span, still, visible } from './dom.js';
import { runLine } from './console.js';

const page = (main, title, about, ...kids) => {
  main.className = 'plainpage';
  const box = h('div', { class: 'sheet' }, h('header', null, h('h1', null, title), about && h('p', { class: 'quiet' }, about)), ...kids);
  fill(main, box);
  return box;
};

// ---------- settings ----------

const KEYS = [['/', 'Commands, in any text box'], ['@', 'A file of the project, in any text box'], ['Ctrl K', 'The console: every command, page and run'], ['n', 'A new run'], ['1 to 7', 'The tabs of a run'], ['j k', 'Next and earlier change, under Changes'], ['c', 'Comment on the change you are at'], ['Enter', 'Send. Shift+Enter starts a new line'], ['Alt t', 'Turbo on or off for the run you see'], ['Mouse', 'Selecting text copies it. A right click in a text box pastes'], ['Esc', 'Close what is open, or skip the opening']];

/** Puts the settings to work on this page. */
export function applyLook(ui) {
  look.motion = ui?.motion === 'full' || ui?.motion === 'off' ? ui.motion : 'auto';
  Object.assign(document.documentElement?.dataset ?? {}, { theme: ui?.theme ?? 'wall', motion: still() ? 'off' : 'on' });
}

export async function settings(main, app, wanted, on) {
  const s = await api('GET', '/api/settings');
  if (!wanted()) return;
  const set = (key) => doing(async (e) => {
    const el = e.currentTarget;
    const value = el.type === 'checkbox' ? (el.checked ? 'on' : 'off') : el.value;
    try {
      await runLine(`/config ${key}=${value}`);
    } catch (err) {
      await settings(main, app, wanted, on); // back to what is really set
      throw err;
    }
  });
  const pick = (key, value, options) => h('select', { id: key, onchange: set(key) }, options.map(([v, text]) => h('option', { value: v, selected: v === value }, text)));
  const tick = (key, value) => h('input', { type: 'checkbox', id: key, checked: value, onchange: set(key) });
  const row = (key, label, about, control) => h('div', { class: 'setting' }, h('label', { for: key }, label), control, h('p', { class: 'quiet' }, about));
  page(main, 'Settings', 'Saved at once, for the page and the terminal.',
    h('section', null, h('h2', null, 'Look'),
      row('intro', 'Opening', 'The Eye opens when Blackwall starts. Any key skips it.', h('span', { class: 'acts' }, tick('intro', s.ui.intro), h('button', { onclick: on.eye }, 'Play it now'))),
      row('motion', 'Movement', 'Off holds every picture still.', pick('motion', s.ui.motion, [['auto', 'As the system is set'], ['full', 'Always on'], ['off', 'Off']])),
      row('theme', 'Colours', 'Red is the agent and blue is you in every one.', pick('theme', s.ui.theme, [['wall', 'Obsidian'], ['midnight', 'Midnight'], ['slate', 'Slate'], ['crimson', 'Crimson'], ['contrast', 'High contrast']])),
      row('notify', 'Notifications', 'Tells you when a run needs an answer or has ended: the terminal rings, and the page sends a notification while you look elsewhere.', h('span', { class: 'acts' }, tick('notify', s.ui.notify), globalThis.Notification?.permission === 'default' && h('button', { onclick: (e) => { const el = e.currentTarget; void Notification.requestPermission().then((p) => p !== 'default' && el.remove()); } }, 'Allow in this browser'))),
      row('mouse', 'Mouse in the terminal', 'Lets the Eye follow the mouse during the opening. The chat leaves the mouse alone, so you can select text.', tick('mouse', s.ui.mouse))),
    h('section', null, h('h2', null, 'Runs'),
      row('defaultEngine', 'Engine', 'The one a new run starts with.', pick('defaultEngine', s.defaultEngine ?? '', [...(s.defaultEngine ? [] : [['', 'First one found']]), ...app.engines.map((e) => [e.id, e.label])])),
      row('limitUsd', 'Stop at, in dollars', 'For each new run. Empty means no limit.', h('input', { type: 'number', id: 'limitUsd', min: '0', step: '0.05', value: s.limitUsd ?? '', onchange: set('limitUsd') })),
      row('autoFix', 'Send failing checks back', 'How many times the agent may try to repair what the checks found.', h('input', { type: 'number', id: 'autoFix', min: '0', max: '9', value: s.autoFix ?? 2, onchange: set('autoFix') }))),
    h('section', null, h('h2', null, 'Bug bounty'),
      row('tripwires', 'Tripwire', 'Gives the agent a fake key. The run stops if a call carries it, a sign that something it read took it over.', tick('tripwires', s.tripwires)),
      row('replayProof', 'Replay proof', 'A finding counts only after Blackwall has run its proof and its control itself.', tick('replayProof', s.replayProof)),
      row('airlock', 'Airlock', 'While a project has a scope, what commands send goes through Blackwall, so a redirect cannot leave the scope. Programs that ignore proxy settings, such as nmap, go past it.', tick('airlock', s.airlock)),
      row('scopeImport', 'Scope import', 'Lets /scope import read the scope file of a program.', tick('scopeImport', s.scopeImport))),
    h('section', null, h('h2', null, 'Keys'), h('dl', { class: 'keys' }, KEYS.map(([k, t]) => h('div', null, h('dt', null, k.split(' ').map((x) => (x === 'to' ? ' to ' : h('kbd', null, x)))), h('dd', null, t))))),
    h('p', { class: 'quiet' }, 'All of this is in ', h('code', null, s.file), '. You can also add models in Setup.'));
}


export async function setup(main, app, wanted, load) {
  const list = h('div', { class: 'sources', role: 'group', 'aria-label': 'Default engine' });
  let selected = app.defaultEngine;
  const draw = () => {
    if (!app.engines.some((e) => e.id === selected)) selected = app.engines.find((e) => !e.missingKey)?.id;
    fill(list, app.engines.map((e) => h('button', {
      name: e.id, 'aria-pressed': String(e.id === selected), onclick: () => { selected = e.id; draw(); },
    }, h('b', null, e.label), h('span', { class: e.missingKey ? 'stopped' : 'quiet' },
      e.missingKey ? 'Missing API key' : ['claude', 'codex'].includes(e.kind) ? 'CLI detected' : 'Configured'),
    e.id === selected && h('strong', null, '✓ Default'))),
    !app.engines.length && h('p', { class: 'quiet' }, 'No engines detected yet. Add a model or start a local server.'));
  };
  draw();
  const scan = doing(async () => {
    await api('POST', '/api/engines/refresh');
    await load();
    draw();
    say(`Found ${plural(app.engines.length, 'engine')}.`);
  });
  const presets = {
    OpenAI: ['https://api.openai.com/v1', 'OPENAI_API_KEY'],
    Anthropic: ['', 'ANTHROPIC_API_KEY'],
    OpenRouter: ['https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'],
    'OpenAI compatible': ['', ''],
  };
  const provider = h('select', null, Object.keys(presets).map((name) => h('option', { value: name }, name)));
  const model = h('input', { type: 'text', required: true, placeholder: 'Model ID' });
  const url = h('input', { type: 'text', placeholder: 'https://…/v1' });
  const key = h('input', { type: 'text', placeholder: 'Optional for local servers', pattern: '[A-Z][A-Z0-9_]{0,80}_(KEY|TOKEN)', title: 'Variable name ending in _KEY or _TOKEN', autocomplete: 'off' });
  const endpoint = h('label', null, 'API base URL', url);
  provider.onchange = () => {
    [url.value, key.value] = presets[provider.value];
    endpoint.hidden = !!url.value || provider.value === 'Anthropic';
    url.required = !endpoint.hidden;
    key.readOnly = endpoint.hidden;
  };
  provider.onchange();
  const add = h('details', { class: 'add-api', open: !app.engines.length },
    h('summary', null, 'Add an API provider'),
    h('form', { onsubmit: doing(async (event) => {
      event.preventDefault();
      const { id } = await api('POST', '/api/engines', { kind: provider.value === 'Anthropic' ? 'anthropic' : 'openai',
        model: model.value.trim(), baseUrl: url.value.trim(), apiKeyEnv: key.value.trim() });
      await load();
      selected ??= id;
      draw();
      model.value = '';
      add.open = false;
      say('Model saved. Authentication is checked on the first run.');
    }) }, h('label', null, 'Provider', provider), h('label', null, 'Model', model), endpoint,
    h('label', null, 'Key variable', key), h('button', null, 'Add model'),
    h('p', { class: 'quiet' }, 'Use the environment variable name only. Set its value outside Blackwall and restart the app.')));
  const finish = (skip) => doing(async () => {
    await api('POST', '/api/setup', skip ? {} : { defaultEngine: selected });
    await load();
    if (wanted()) location.hash = '#/';
  });
  const box = page(main, 'Set up Blackwall', 'Connect your models and bring your tools with you.',
    h('section', null, h('div', { class: 'acts' }, h('h2', null, 'Providers'), h('button', { onclick: scan }, '↻ Rescan')),
      h('p', null, 'Choose the default engine for new runs.'), list, add,
      h('details', null, h('summary', null, 'Claude Code, Codex & local models'),
        h('p', { class: 'quiet' }, 'Sign in from a terminal with ', h('code', null, 'claude auth login'), ' or ', h('code', null, 'codex login'),
          '. For Ollama or LM Studio, start the local server with a model loaded. Then rescan.'))),
    imports(() => say('Review and enable copied plugins on the Plugins page.')),
    h('footer', { class: 'acts' }, h('button', { onclick: finish(true) }, app.setupDone ? 'Back to workspace' : 'Skip for now'),
      h('button', { class: 'main', onclick: finish(false) }, 'Open workspace →')));
  box.className = 'sheet setup';
  main.scrollTop = 0;
}

function imports(again) {
  const from = h('input', { type: 'text', id: 'from', placeholder: 'C:\\path\\to\\plugin', required: true });
  const install = doing(async (e) => {
    e.preventDefault();
    const text = await runLine(`/plugin install ${from.value.trim()}`, undefined, false);
    say(text.split('\n')[0]);
    from.value = '';
    await again();
  });
  const take = (tool, label) => h('button', { onclick: doing(async () => {
    const text = await runLine(`/import ${tool}`, undefined, false);
    if (!/\b[1-9]\d* (plugin|server)s?\b/.test(text)) return dialog(`Import from ${label}`, h('pre', null, text));
    if (!(await dialog(`Found in ${label}`, h('div', null, h('pre', null, text.split('\nNothing was changed.')[0]), h('p', { class: 'quiet' }, 'Plugins stay off. Existing server names are kept. Adding servers pauses your entire personal MCP list until you enable it in Plugins.')), 'Copy it in'))) return;
    await dialog(`Import report · ${label}`, h('pre', null, await runLine(`/import ${tool} --yes`, undefined, false)));
    await again();
  }) }, label);
  return h('section', null, h('h2', null, 'Import plugins'),
      h('p', null, 'Preview plugins and MCP servers before copying. Your originals stay in place.'),
      h('p', { class: 'acts' }, take('claude', 'Claude Code'), take('codex', 'Codex'), take('cursor', 'Cursor'), take('gemini', 'Gemini CLI'), take('opencode', 'OpenCode')),
      h('form', { class: 'bring', onsubmit: install }, h('label', { for: 'from' }, 'From a folder'), from, h('button', null, 'Copy folder')));
}

// ---------- plugins ----------

const FORMAT = { 'agent-plugins': 'Agent Plugins', claude: 'Claude Code plugin', codex: 'Codex plugin', cursor: 'Cursor plugin', gemini: 'Gemini CLI extension', 'mcp.json': 'List of MCP servers', folder: 'Folder' };

export async function plugins(main, projectId, wanted) {
  const again = () => plugins(main, projectId, wanted);
  // Here you agree to what you read, so nothing in it may hide. Only the key stays as it is, because it goes back.
  const d = JSON.parse(JSON.stringify(await api('GET', `/api/plugins?project=${encodeURIComponent(projectId ?? '')}`)), (k, v) => (typeof v === 'string' && k !== 'key' ? visible(v) : v));
  if (!wanted()) return;
  const quote = (s) => (/\s/.test(s) ? `"${s}"` : s);
  const act = (line, done) => async () => {
    const text = await runLine(line);
    if (done ?? text) say(done ?? text.split('\n')[0]);
    await again();
  };
  const enable = (p) => async () => {
    const has = [p.skills.length && plural(p.skills.length, 'skill'), p.servers.length && plural(p.servers.length, 'MCP server'), p.hooks.length && plural(p.hooks.length, 'hook'), p.context && 'instructions'].filter(Boolean).join(', ');
    const ok = await dialog(`Switch on ${p.title}`, h('div', null, h('p', null, `It adds ${has || 'nothing Blackwall can use'}.`),
      p.runs.length ? [h('p', null, 'These programs and addresses are used with your rights, outside the wall, whenever a run uses them:'), h('ul', { class: 'runs' }, p.runs.map((r) => h('li', null, h('code', null, r))))] : h('p', null, 'It starts no programs.'),
      p.context && h('details', null, h('summary', null, 'The instructions it adds to every run'), h('pre', null, p.context.text)),
      h('p', { class: 'quiet' }, 'What the agent does through it still has to pass your rules. When its files change, it is switched off until you agree again.')), 'Switch on');
    if (ok) await act(`/plugin enable ${quote(p.key)}`, `${p.title} is on for new runs.`)();
  };
  const card = (p) => h('article', { class: 'plugin', 'data-on': String(p.enabled) },
    h('header', null, h('h3', null, p.title), h('span', { class: 'tag' }, FORMAT[p.format] ?? p.format, p.version && ` ${p.version}`, p.where === 'project' && ', from this project'),
      p.enabled ? h('button', { onclick: doing(act(`/plugin disable ${quote(p.key)}`, `${p.title} is off.`)) }, 'Switch off') : h('button', { class: p.changed ? 'main' : '', onclick: doing(enable(p)) }, p.changed ? 'Look again' : 'Switch on')),
    p.description && h('p', null, p.description),
    p.changed && h('p', { class: 'stopped' }, 'Its files changed after you agreed to it, so it is off.'),
    h('ul', { class: 'parts' }, p.skills.map((s) => h('li', null, h('b', null, 'Skill'), ` ${s.name}`)), p.servers.map((s) => h('li', null, h('b', null, 'Server'), ` ${s.name}`)), p.hooks.map((k) => h('li', null, h('b', null, 'Hook'), ` ${k.event}`)), p.context && h('li', null, h('b', null, 'Instructions'), ` ${p.context.file}`)),
    p.problems.length > 0 && h('ul', { class: 'stopped' }, p.problems.map((t) => h('li', null, t))),
    p.ignored.length > 0 && h('details', null, h('summary', { class: 'quiet' }, `${plural(p.ignored.length, 'part')} Blackwall cannot use`), h('ul', { class: 'quiet' }, p.ignored.map((t) => h('li', null, t)))),
    p.where === 'yours' && p.format !== 'mcp.json' && h('p', { class: 'acts small' }, h('button', { onclick: doing(async () => {
      if (await dialog(`Remove ${p.title}`, h('p', null, 'Its folder is deleted from Blackwall. What you copied it from stays.'), 'Remove', { danger: true })) await act(`/plugin remove ${quote(p.key)}`)();
    }) }, 'Remove')));
  page(main, 'Plugins', 'Skills, MCP servers and hooks, in the open Agent Plugins format or taken over from other tools. Nothing runs before you switch it on.',
    h('section', { class: 'plugins' }, d.plugins.map(card), !d.plugins.length && h('div', { class: 'none' }, h('p', null, 'No plugins yet.'), h('p', { class: 'quiet' }, 'Put a plugin folder into ', h('code', null, d.folder), ', or bring one in below. An example lies in ', h('code', null, 'examples/house-keeper'), '.'))),
    imports(again),
    d.loose.length > 0 && h('section', null, h('h2', null, 'Skills found in this project and your home folder'), h('ul', { class: 'loose' }, d.loose.map((s) => h('li', null, h('code', null, `/${s.name}`), ' ', s.description, h('span', { class: 'quiet' }, ` ${s.source}`))))));
}

// ---------- usage ----------

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MEASURES = {
  usd: ['Cost', (d) => d.usd, (v) => `$${v < 10 ? v.toFixed(2) : Math.round(v)}`], output: ['Written', (d) => d.output, count], input: ['Read new', (d) => d.input + d.cacheWrite, count], cacheRead: ['Read from cache', (d) => d.cacheRead, count], calls: ['Model calls', (d) => d.calls, count],
};
const nice = (max) => {
  const p = 10 ** Math.floor(Math.log10(max || 1));
  return [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => k >= max) ?? max;
};
const dayName = (day) => new Date(`${day}T12:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });

export async function usage(main, app, wanted, days = 30) {
  const u = await api('GET', `/api/usage?days=${days}`);
  if (!wanted()) return;
  const sum = (k) => u.days.reduce((n, d) => n + d[k], 0);
  const usd = sum('usd');
  const calls = sum('calls');
  const runs = u.engines.reduce((n, e) => n + e.runs, 0);
  const engineName = (id) => app.engines.find((e) => e.id === id)?.label ?? id;
  const range = h('p', { class: 'acts range', role: 'group', 'aria-label': 'Time' }, [7, 30, 90].map((n) => h('button', { 'aria-pressed': String(n === days), onclick: doing(() => usage(main, app, wanted, n)) }, `${n} days`)));
  if (!calls && !runs) return void page(main, 'Usage', 'What your runs cost and what came of them.', range, h('div', { class: 'none' }, h('p', null, `No runs in the last ${days} days.`), h('p', { class: 'quiet' }, 'Every model call is written down with its tokens and price. After the first run you see it here.')));

  // one measure at a time, so there is one scale
  let measure = usd ? 'usd' : 'output';
  const chart = h('div', { class: 'columns' });
  const picks = h('p', { class: 'acts range', role: 'group', 'aria-label': 'What to show' });
  const tip = h('div', { class: 'tip', role: 'status', hidden: true });
  const draw = () => {
    const [label, of, words] = MEASURES[measure];
    fill(picks, Object.entries(MEASURES).map(([k, [t]]) => h('button', { 'aria-pressed': String(k === measure), onclick: () => ((measure = k), draw()) }, t)));
    const top = nice(Math.max(...u.days.map(of)));
    const bars = u.days.map((d, i) => h('i', { style: `--h:${(of(d) / top) * 100}%;--i:${i}` }));
    const plot = h('div', { class: 'plot', role: 'img', 'aria-label': `${label} for each of ${days} days. The table below has the numbers.` }, bars);
    plot.onpointermove = (e) => {
      const box = plot.getBoundingClientRect();
      const i = Math.min(u.days.length - 1, Math.max(0, Math.floor(((e.clientX - box.left) / box.width) * u.days.length)));
      bars.forEach((b, k) => b.setAttribute('data-on', String(k === i)));
      fill(tip, h('b', null, words(of(u.days[i]))), h('span', null, dayName(u.days[i].day)), u.days[i].partial && measure === 'usd' && h('span', null, 'Some calls had no price.'));
      tip.hidden = false;
      tip.style.left = `${Math.min(Math.max(((i + 0.5) / u.days.length) * box.width, 60), box.width - 60)}px`;
    };
    plot.onpointerleave = () => ((tip.hidden = true), bars.forEach((b) => b.setAttribute('data-on', 'false')));
    fill(chart, h('ol', { class: 'scale', 'aria-hidden': 'true' }, [1, 0.5, 0].map((k) => h('li', null, words(top * k)))), plot, tip,
      h('p', { class: 'ends', 'aria-hidden': 'true' }, h('span', null, dayName(u.days[0].day)), h('span', null, 'Today')));
  };
  draw();

  const order = ['proven', 'no-checks', 'unproven', 'stale', 'weakened', 'failing', 'unchanged'].filter((v) => u.verdicts[v]);
  const most = Math.max(1, ...Object.values(u.verdicts));
  const week = new Week(u.hours);
  const quotas = Object.entries(u.quotas ?? {});
  page(main, 'Usage', 'Added up from the log on this computer. Nothing is sent anywhere.', range,
    h('dl', { class: 'figures' },
      h('div', null, h('dt', null, 'Cost'), h('dd', null, usd ? `$${usd.toFixed(2)}` : 'no prices'), u.days.some((d) => d.partial) && h('dd', { class: 'quiet' }, usd ? 'or more: some calls had no price' : 'these engines report none')),
      h('div', null, h('dt', null, 'Tokens'), h('dd', null, count(sum('input') + sum('cacheWrite') + sum('cacheRead') + sum('output'))), h('dd', { class: 'quiet' }, `${count(sum('output'))} of them written`)),
      h('div', null, h('dt', null, 'Runs'), h('dd', null, count(runs)), h('dd', { class: 'quiet' }, `${plural(u.verdicts.proven ?? 0, 'run')} proven by checks`)),
      quotas.map(([id, q]) => h('div', null, h('dt', null, `${engineName(id)} plan`), h('dd', null, `${Math.round(q.used * 100)}%`), h('dd', { class: 'meter' }, h('i', { style: `--w:${Math.min(100, q.used * 100)}%`, 'data-high': String(q.used > 0.85) })), q.resetsAt && h('dd', { class: 'quiet' }, `resets ${new Date(q.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`)))),
    h('section', null, h('div', { class: 'bar' }, h('h2', null, 'Day by day'), picks), chart),
    h('section', null, h('h2', null, 'Your week'), h('p', { class: 'quiet' }, 'Model calls by weekday and hour.'), week.box),
    h('div', { class: 'two' },
      h('section', null, h('h2', null, 'What came of it'), h('ul', { class: 'verdicts' }, order.map((v) => h('li', { 'data-verdict': v }, h('span', null, VERDICT[v][0]), h('i', { style: `--w:${(u.verdicts[v] / most) * 100}%` }), h('b', null, u.verdicts[v]))))),
      h('section', null, h('h2', null, 'Engines'), h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, ['Engine', 'Runs', 'Proven', 'Usual time', 'Cost'].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', null, u.engines.map((e) => h('tr', null, h('td', null, engineName(e.id)), h('td', null, e.runs), h('td', null, e.runs ? `${Math.round((e.proven / e.runs) * 100)}%` : ''), h('td', null, e.medianMs ? span(e.medianMs) : ''), h('td', null, money({ calls: 1, usd: e.usd, tokens: e.tokens, partial: e.partial && e.usd > 0 }))))))))),
    h('details', { class: 'astable' }, h('summary', null, 'Every day as a table'), h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, ['Day', ...Object.values(MEASURES).map(([t]) => t)].map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', null, u.days.filter((d) => d.calls).map((d) => h('tr', null, h('td', null, dayName(d.day)), Object.values(MEASURES).map(([, of, words]) => h('td', null, words(of(d)))))))))));
}

/** The hours of the week as seven ridges, one behind the other. Point at one to read it. */
class Week {
  constructor(hours) {
    this.hours = hours;
    this.top = Math.max(1, ...hours.flat());
    this.canvas = h('canvas', { role: 'img', 'aria-label': `Model calls by weekday and hour. ${this.words()}` });
    this.tip = h('div', { class: 'tip', role: 'status', hidden: true });
    this.box = h('div', { class: 'week' }, this.canvas, this.tip);
    this.canvas.onpointermove = (e) => this.point(e);
    this.canvas.onpointerleave = () => ((this.on = undefined), (this.tip.hidden = true), this.draw());
    this.began = performance.now();
    new ResizeObserver(() => this.wake()).observe(this.canvas);
  }

  words() {
    const all = this.hours.flatMap((row, d) => row.map((n, t) => ({ n, d, t }))).sort((a, b) => b.n - a.n)[0];
    return `Most on ${DAYS[all.d]} at ${all.t}:00, ${plural(all.n, 'call')}.`;
  }

  wake() {
    if (this.moving) return;
    this.moving = true;
    const tick = (now) => {
      const done = still() || now - this.began > 1600;
      this.draw(now);
      if (done || !this.canvas.isConnected) return (this.moving = false);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  point(e) {
    const { left, top } = this.canvas.getBoundingClientRect();
    const { x0, x1, y0, step } = this.at;
    const t = Math.round(((e.clientX - left - x0) / (x1 - x0)) * 24 - 0.5);
    const d = Math.min(6, Math.max(0, Math.round((e.clientY - top - y0 + step * 0.35) / step)));
    this.on = t >= 0 && t < 24 ? { t, d } : undefined;
    this.tip.hidden = !this.on;
    if (this.on) {
      fill(this.tip, h('b', null, plural(this.hours[d][t], 'call')), h('span', null, `${DAYS[d]}, ${t}:00 to ${t + 1}:00`));
      Object.assign(this.tip.style, { left: `${Math.min(Math.max(x0 + ((t + 0.5) / 24) * (x1 - x0), 70), x1 - 60)}px`, top: `${Math.max(0, y0 + d * step - step * 1.7)}px` });
    }
    if (!this.moving) this.draw();
  }

  draw(now = performance.now()) {
    const { canvas, hours, on } = this;
    const { clientWidth: w, clientHeight: ht } = canvas;
    if (!w || !ht) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    canvas.width = w * dpr;
    canvas.height = ht * dpr;
    const c = canvas.getContext('2d');
    c.scale(dpr, dpr);
    const step = (ht - 92) / 6;
    const at = (this.at = { x0: 46, x1: w - 12, y0: 62, step });
    const x = (t) => at.x0 + (t / 24) * (at.x1 - at.x0);
    const tall = Math.min(58, step * 1.9);
    c.font = "350 12px Bahnschrift, 'Segoe UI', sans-serif";
    c.textBaseline = 'middle';
    for (let d = 0; d < 7; d++) {
      const y = at.y0 + d * step;
      const p = still() ? 1 : 1 - (1 - Math.min(1, Math.max(0, (now - this.began - d * 90) / 900))) ** 3;
      const v = (t) => {
        // Smooth between the middles of the hours; in the middle itself it is the exact number.
        const u = t - 0.5;
        const i = Math.floor(u);
        const f = (1 - Math.cos((u - i) * Math.PI)) / 2;
        const get = (k) => (k < 0 || k > 23 ? 0 : hours[d][k]);
        return ((get(i) * (1 - f) + get(i + 1) * f) / this.top) * tall * p;
      };
      const path = () => {
        c.beginPath();
        for (let t = 0; t <= 24.001; t += 0.125) c.lineTo(x(t), y - v(t));
      };
      path();
      c.lineTo(x(24), y + 3);
      c.lineTo(x(0), y + 3);
      const g = c.createLinearGradient(0, y - tall, 0, y);
      g.addColorStop(0, 'rgb(111 182 210 / 0.5)');
      g.addColorStop(1, 'rgb(14 25 34 / 0.2)');
      c.fillStyle = '#0e1922'; // hides the ridge behind it
      c.fill();
      c.fillStyle = g;
      c.fill();
      path();
      c.strokeStyle = on?.d === d ? '#ffffff' : '#bff3ff';
      c.globalAlpha = on && on.d !== d ? 0.45 : 1;
      c.lineWidth = 2;
      c.stroke();
      c.globalAlpha = 1;
      c.textAlign = 'left';
      c.fillStyle = on?.d === d ? '#dcebf0' : '#8db0bf';
      c.fillText(DAYS[d].slice(0, 3), 4, y - 4);
      if (on?.d === d) {
        c.fillStyle = '#fff';
        c.beginPath();
        c.arc(x(on.t + 0.5), y - v(on.t + 0.5), 4.5, 0, 7);
        c.fill();
      }
    }
    c.fillStyle = '#8db0bf';
    c.textAlign = 'center';
    for (const t of w > 480 ? [0, 3, 6, 9, 12, 15, 18, 21, 24] : [0, 6, 12, 18, 24]) c.fillText(`${t}:00`, Math.min(x(t), w - 18), ht - 10);
  }
}
