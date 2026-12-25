// Commands on the page: Ctrl+K opens the console, and "/" in a text box opens the same list under it.
import { api, card, fill, h, prose, say } from './dom.js';
import { filesFor, mentionOf, menuFor } from './match.js';

/** `ctx`: session() for what commands work on, keep(session) for what they changed, go(hash), eye(), clear(). The page fills it in. */
export const host = { session: () => ({}), keep() {}, eye() {}, places: () => [] };
export const asides = new Map(); // runs beside the conversation, by id: their question

let known; // {key, list}
export async function commands() {
  const s = host.session();
  const key = `${s.projectId ?? ''}/${s.runId ?? ''}`;
  if (known?.key !== key) {
    const list = await api('GET', `/api/commands?project=${encodeURIComponent(s.projectId ?? '')}&run=${encodeURIComponent(s.runId ?? '')}`);
    known = { key, list: Array.isArray(list) ? list : [] };
  }
  return known.list;
}
export const forget = () => (known = undefined);

/** Sends one line, as the terminal does, and does what comes back. Returns the text to show, if there is any. */
export async function runLine(line, when, navigate = true) {
  const s = host.session();
  const r = await api('POST', '/api/command', { line, session: s, when });
  forget(); // it may have changed what the next command offers
  if (r.error) throw new Error(r.text);
  if (r.session) host.keep(r.session);
  const { do: act, data, name } = r.act ?? {};
  if (act === 'copy') await navigator.clipboard.writeText(data);
  else if (act === 'save') {
    const url = URL.createObjectURL(new Blob([data], { type: 'text/plain' }));
    h('a', { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } else if (act === 'eye') host.eye();
  else if (act === 'focus') {
    const on = document.body.dataset.focus !== 'on';
    document.body.dataset.focus = on ? 'on' : '';
    say(on ? 'Only what was said, and the proof. /focus again shows every step.' : 'Every step is shown again.');
  } else if (act === 'exit') return 'A page cannot close Blackwall. Close this tab, and press Ctrl+C or type /exit where you started it.';
  if (r.aside) {
    asides.set(r.aside.id, line.replace(/^\/\S+\s*/, '') || line);
    say('Asked on the side. The answer shows here when it is ready.');
  }
  if (r.run) location.hash = `#/run/${r.run.id}`;
  else if (navigate && r.go) location.hash = r.go;
  return r.text;
}

/** A list under a text box. Returns {key(event), draw(), close()}; key() is true when the list took the key. */
function list(box, input, { pick, more = () => [], open = false }) {
  let hits = [];
  let at = 0;
  const id = `hits-${Math.random().toString(36).slice(2, 8)}`;
  box.setAttribute('role', 'listbox');
  box.setAttribute('id', id);
  box.setAttribute('aria-label', 'Commands');
  for (const [k, v] of Object.entries({ role: 'combobox', 'aria-autocomplete': 'list', 'aria-controls': id, 'aria-expanded': 'false', autocomplete: 'off' })) input.setAttribute(k, v);
  const paint = () => {
    box.hidden = !hits.length;
    input.setAttribute('aria-expanded', String(!box.hidden));
    let group;
    fill(box, hits.flatMap((x, i) => {
      const head = open && x.group !== group && h('li', { class: 'group', role: 'presentation' }, (group = x.group));
      return [head, h('li', { id: `${id}-${i}`, role: 'option', 'aria-selected': String(i === at), onpointerdown: (e) => { e.preventDefault(); pick(x); }, onpointermove: () => i !== at && ((at = i), mark()) }, h('code', null, x.text), x.about && h('span', null, x.about))];
    }));
    mark();
  };
  const mark = () => {
    box.querySelectorAll('[role="option"]').forEach((el, i) => {
      el.setAttribute('aria-selected', String(i === at));
      if (i === at) el.scrollIntoView?.({ block: 'nearest' });
    });
    hits.length ? input.setAttribute('aria-activedescendant', `${id}-${at}`) : input.removeAttribute('aria-activedescendant');
  };
  const draw = async () => {
    const line = input.value;
    const typed = !open && input.selectionStart === line.length ? mentionOf(line) : undefined;
    const s = host.session();
    const files = typed === undefined ? [] : await api('GET', `/api/files?project=${encodeURIComponent(s.projectId ?? '')}&run=${encodeURIComponent(s.runId ?? '')}&q=${encodeURIComponent(typed)}`).catch(() => []);
    const all = line.startsWith('/') || open ? await commands().catch(() => []) : [];
    if (input.value !== line) return; // typed on
    const found = typed !== undefined ? filesFor(line, files) : line.startsWith('/') ? menuFor(line, all) : open ? [...more(line), ...menuFor(`/${line}`, all)] : [];
    hits = found.map((x) => ({ ...x, group: x.group ?? x.entry?.group ?? '' }));
    if (open && line.length < 2) hits.sort((a, b) => order(a.group) - order(b.group)); // the whole list reads by group
    at = 0;
    paint();
  };
  const groups = [];
  const order = (g) => (groups.includes(g) ? groups.indexOf(g) : groups.push(g) - 1);
  const close = () => ((hits = []), paint());
  return {
    draw, close,
    key(e) {
      if (!hits.length || e.isComposing) return false;
      const by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (by) (at = (at + by + hits.length) % hits.length), mark();
      else if (e.key === 'Tab' && !e.shiftKey) (input.value = `${hits[at].value} `), void draw();
      else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey) {
        if (!open && hits[at].value === input.value.trim()) return false; // typed in full: Enter sends it
        pick(hits[at]);
      } else if (e.key === 'Escape' && !open) close();
      else return false;
      e.preventDefault();
      return true;
    },
  };
}

/** Gives a text box the command list. `send` is called when a command without arguments is picked. */
export function complete(input, send) {
  const box = h('ul', { class: 'hits', hidden: true });
  const menu = list(box, input, { pick: (x) => {
    const waits = x.file || x.entry?.args?.startsWith('<') || (x.entry?.args && !x.entry.support);
    input.value = waits ? `${x.value} ` : x.value;
    menu.close();
    input.focus();
    if (!waits && x.entry) send();
  } });
  input.onblur = () => menu.close();
  return { box, draw: menu.draw, key: menu.key, close: menu.close };
}

let shown;
/** The console: every command, page and run behind one key. */
export function openConsole(start = '') {
  if (shown) return shown.focus();
  const back = document.activeElement;
  const input = h('input', { type: 'text', 'aria-label': 'Command, page or run', placeholder: 'A command, a page, a run', value: start, spellcheck: 'false' });
  const box = h('ul', { class: 'hits' });
  const answer = h('div', { class: 'answer', role: 'status' });
  const dialog = h('dialog', { class: 'console', 'aria-label': 'Console' }, h('div', { class: 'prompt' }, h('span', { 'aria-hidden': 'true' }), input), box, answer);
  const close = () => dialog.close();
  const run = async (line) => {
    box.hidden = true;
    fill(answer, h('p', { class: 'busy' }, line));
    const from = location.hash;
    try {
      const text = await runLine(line);
      if (!shown) return text && say(text.split('\n')[0]);
      if (!text || location.hash !== from) {
        close();
        if (text) say(text.split('\n')[0]);
        return;
      }
      fill(answer, h('pre', { tabindex: 0 }, text));
      input.select();
    } catch (e) {
      if (!shown) return say(e.message, true);
      fill(answer, h('pre', { class: 'stopped', tabindex: 0 }, e.message));
      input.select();
    }
  };
  const menu = list(box, input, { open: true, more: (line) => {
    const words = line.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? host.places().filter((p) => words.every((w) => `${p.text} ${p.about}`.toLowerCase().includes(w))).slice(0, 8) : host.places().filter((p) => p.group === 'Go to');
  }, pick: (x) => {
    if (x.hash) return close(), (location.hash = x.hash);
    if (x.act) return close(), x.act();
    if (x.entry?.args) {
      input.value = `${x.value} `;
      fill(answer, h('p', { class: 'quiet' }, `${x.text}. ${x.about}${x.entry.args.startsWith('<') ? '' : '. Enter runs it as it is.'}`));
      return void menu.draw();
    }
    input.value = x.value;
    void run(x.value);
  } });
  input.oninput = () => (fill(answer), menu.draw());
  dialog.onkeydown = (e) => {
    if (e.target !== input || menu.key(e)) return;
    if (e.key === 'Enter' && input.value.trim()) e.preventDefault(), void run(input.value.startsWith('/') ? input.value.trim() : `/${input.value.trim()}`);
  };
  dialog.onclick = (e) => e.target === dialog && close();
  dialog.onclose = () => {
    shown = undefined;
    dialog.remove();
    if (back?.isConnected) back.focus({ preventScroll: true });
  };
  shown = input;
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  void menu.draw();
}

/** The answer to a question asked on the side. */
export function showAside(id, text) {
  const asked = asides.get(id);
  asides.delete(id);
  const box = card(asked, prose(text || 'It ended without an answer.'));
  box.removeAttribute('data-at'); // you may have moved on while it was answered
  box.querySelector('.acts').append(h('button', { onclick: () => { location.hash = `#/run/${id}`; box.remove(); } }, 'Open its log'));
}
