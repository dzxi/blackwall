// Small helpers. Everything a model wrote reaches the page as text nodes, never as HTML.

const hex = (c) => `\\u{${c.codePointAt(0).toString(16)}}`;
/** Characters that turn a line around are written out, or a name could change how the words beside it read. */
export const straight = (text) => text.replace(/[\u202a-\u202e\u2066-\u2069]/g, hex);
/** What goes into an element: no empty values, and no text that turns around. */
const kept = (kids) => kids.flat(9).filter((k) => k !== undefined && k !== null && k !== false && k !== '').map((k) => (typeof k === 'string' ? straight(k) : k));

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el[k] = v;
    else if (k === 'value' || k === 'checked') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kept(kids));
  return el;
}

const labelOf = (el) => (el.getAttribute('href') ? `${el.className} ${el.getAttribute('href')}` : el.id || el.name || el.textContent);

/** Replaces what is inside. The control that had the focus gets it back; when it is gone, the area around it does. */
export const fill = (el, ...kids) => {
  const active = document.activeElement;
  const held = active !== el && el.contains(active) ? labelOf(active) : undefined;
  el.replaceChildren(...kept(kids));
  if (held !== undefined) {
    const same = [...el.querySelectorAll('a, button, input, select, textarea, summary')].find((x) => !x.disabled && labelOf(x) === held);
    (same ?? el.closest('[tabindex]') ?? document.getElementById('main')).focus({ preventScroll: true });
  }
  return el;
};

export async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({ error: 'Blackwall sent an answer this page cannot read.' }));
  if (!res.ok) throw new Error(data.error);
  return data;
}

/** How the page may move. 'auto' follows what the system was told. */
export const look = { motion: 'auto' };
export const less = matchMedia('(prefers-reduced-motion: reduce)');
export const still = () => look.motion === 'off' || (look.motion === 'auto' && less.matches);

// ---------- words and numbers ----------

export const money = (s) => (!s?.calls ? '' : s.usd ? `$${s.usd < 0.995 ? s.usd.toFixed(3) : s.usd.toFixed(2)}${s.partial ? ' or more' : ''}` : `${count(s.tokens)} tokens`);
export const count = (n) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`);
export function span(ms) {
  const s = Math.round(ms / 1000);
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}
export function ago(at) {
  const s = (Date.now() - at) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(at).toLocaleDateString();
}
export const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const place = (at) => visible(at.line ? `${at.path}:${at.line}` : at.path); // no line: it is about the whole file
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const VERDICT = {
  proven: ['Proven', 'Every check passed on exactly these files.'],
  weakened: ['Tests weakened', 'The checks pass, but this run made the tests ask for less. Look at what it changed in them.'],
  failing: ['Checks fail', 'At least one check failed on these files.'],
  stale: ['Out of date', 'Files changed after the checks ran, so the old result no longer counts.'],
  unproven: ['Not proven', 'The checks have not run on these files.'],
  'no-checks': ['No checks', 'Nothing here can prove the work. Add a check under Rules.'],
  unchanged: ['Nothing changed', 'This run left every file as it was.'],
};

// ---------- text a model wrote ----------

/** For what you judge by: commands, paths, changed lines. Whatever cannot be seen is written out too, so the command you read is the one that runs. */
export const visible = (text) => text.replace(/(?!\r\n|[\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, hex);

/** A link says where it goes, unless its text is that address already. */
function link(text, href) {
  const { host, origin } = new URL(href);
  // Set apart, or a character before it could turn the host around as well.
  return h('bdi', null, h('a', { href, title: visible(href), target: '_blank', rel: 'noreferrer noopener' }, visible(text)), !(text === href && href.startsWith(origin)) && ` (${host})`);
}

function inline(text) {
  const out = [];
  let rest = text;
  // Each part ends where the next could begin or has a longest length, so odd text cannot make the search slow.
  const token = /(?<!`)(`+)(?!`)([^`]+?)\1|\*\*([^*]+)\*\*|\[([^[\]]+)\]\((https?:\/\/[^\s)]{1,2000})\)/;
  for (let m; (m = token.exec(rest)); rest = rest.slice(m.index + m[0].length)) {
    out.push(rest.slice(0, m.index));
    if (m[2]) out.push(h('code', null, visible(m[2])));
    else if (m[3]) out.push(h('strong', null, inline(m[3])));
    else out.push(URL.canParse(m[5]) ? link(m[4], m[5]) : m[0]);
  }
  out.push(rest);
  return out;
}

/** A block of code with its language and a button to copy it. */
function block(code, language) {
  const copy = h('button', { onclick: doing(async () => {
    await navigator.clipboard.writeText(code);
    copy.textContent = 'Copied';
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
  }) }, 'Copy');
  return h('div', { class: 'block' }, h('p', null, h('span', null, language.split(/\s/)[0]), copy), h('pre', null, h('code', null, visible(code))));
}

/** Fences, headings, lists and paragraphs. Anything else is shown as it was written. */
export function prose(text) {
  const box = h('div', { class: 'prose' });
  const parts = text.split(/^```([^\n]*)\n([\s\S]*?)(?:^```\s*$|$(?![\s\S]))/m);
  for (let i = 0; i < parts.length; i += 3) {
    for (const block of parts[i].split(/\n\s*\n/)) {
      if (!block.trim()) continue;
      const lines = block.trim().split('\n');
      const item = /^\s*(?:[-*]|\d+[.)])\s+/;
      if (/^#{1,6}\s/.test(lines[0])) {
        box.append(h('h4', null, inline(lines[0].replace(/^#+\s*/, ''))));
        lines.shift();
      }
      if (!lines.length) continue;
      if (lines.every((l) => item.test(l) || /^\s{2,}/.test(l)))
        box.append(h(/^\s*\d/.test(lines[0]) ? 'ol' : 'ul', null, lines.filter((l) => l.trim()).map((l) => h('li', null, inline(l.replace(item, ''))))));
      else box.append(h('p', null, lines.flatMap((l, n) => (n ? [h('br'), ...inline(l)] : inline(l)))));
    }
    if (parts[i + 2] !== undefined) box.append(block(parts[i + 2].replace(/\n$/, ''), parts[i + 1].trim()));
  }
  return box;
}

// ---------- dialogs and messages ----------

/** A question in the page. Resolves to the form's values, or undefined when it was closed. */
export function dialog(title, body, action, { danger = false } = {}) {
  return new Promise((done) => {
    const box = h('dialog', { 'aria-label': title });
    const form = h('form', { method: 'dialog' }, h('h2', null, title), body,
      h('footer', null, h('button', { type: 'button', onclick: () => box.close() }, 'Cancel'), action && h('button', { class: danger ? 'main danger' : 'main', value: 'ok' }, action)));
    box.append(form);
    box.onclose = () => {
      const ok = box.returnValue === 'ok';
      const values = new FormData(form);
      box.remove();
      done(ok ? values : undefined);
    };
    document.body.append(box);
    box.showModal();
  });
}

const messages = h('div', { class: 'messages', role: 'status', 'aria-live': 'polite' });
document.body.append(messages);
export function say(text, bad = false) {
  const m = h('p', { class: bad ? 'bad' : '' }, text, h('button', { 'aria-label': 'Close this message', onclick: () => m.remove() }, 'Close'));
  messages.append(m);
  if (!bad) setTimeout(() => m.remove(), 6000);
}

const textField = 'textarea, input[type="text"], input[type="search"], input[type="url"], input[type="tel"]';
let inBox, onPage; // what was selected there at the last look: a click that leaves it as it is must not copy it again
const again = () => (inBox = onPage = undefined);
function copySelection(target) {
  const box = target.matches?.(textField);
  const text = box ? target.value.slice(target.selectionStart, target.selectionEnd) :
    target.matches?.('input') ? '' : document.getSelection()?.toString();
  if (text === inBox || (!box && text === onPage)) return; // the page gives out what is selected in a box, too
  box ? (inBox = text) : (onPage = text);
  if (text?.trim()) navigator.clipboard?.writeText(text).catch(() => {});
}

addEventListener('selectstart', again); // the same words, selected once more
document.addEventListener('selectionchange', ({ target: box }) => { // a text box only tells that nothing is selected any more
  if (box.matches?.(textField) && box.selectionStart === box.selectionEnd) again();
});
addEventListener('mouseup', (e) => {
  if (e.button === 0) copySelection(e.target);
});
addEventListener('keyup', (e) => {
  if ((e.shiftKey && /^(Arrow\w+|Home|End|PageUp|PageDown)$/.test(e.key)) ||
      ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a')) again(), copySelection(e.target);
});
addEventListener('contextmenu', async (e) => {
  const field = e.target;
  if (e.button !== 2 || e.shiftKey || !field.matches?.(textField) || field.matches(':disabled, [readonly]') || !navigator.clipboard?.readText) return;
  e.preventDefault();
  field.focus();
  const { value, selectionStart, selectionEnd } = field;
  try {
    const text = await navigator.clipboard.readText();
    if (text && document.activeElement === field && !field.matches(':disabled, [readonly]') &&
        field.value === value && field.selectionStart === selectionStart && field.selectionEnd === selectionEnd) {
      // Use the browser's edit operation to keep undo and input events.
      if (!document.execCommand('insertText', false, text)) say('Paste with the keyboard shortcut.', true);
    }
  } catch {
    say('Clipboard access was blocked. Paste with the keyboard shortcut.', true);
  }
});

/** The page or run that is open, whatever its tab. */
export const whereabouts = () => location.hash.split('/').slice(0, 3).join('/');

/** Text that is too long for a message: the answer to a command. It goes away with the page it was asked on. */
export function card(title, text) {
  document.querySelectorAll('.aside').forEach((el) => el.remove());
  const box = h('aside', { class: 'aside', 'data-at': whereabouts(), 'aria-label': title }, h('p', { class: 'who' }, title), typeof text === 'string' ? h('pre', { tabindex: 0 }, text) : text, h('p', { class: 'acts small' }, h('button', { onclick: () => box.remove() }, 'Close')));
  document.body.append(box);
  return box;
}

/** Wraps a click: no double clicks, and a failure is shown instead of lost. */
export const doing = (fn) => async (e) => {
  const button = e?.currentTarget;
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    return await fn(e);
  } catch (err) {
    say(err.message, true);
  } finally {
    if (button) button.disabled = false;
  }
};
