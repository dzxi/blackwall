// What the right side can show besides the log: changes, proof, what was sent, rules and cost.
import { VERDICT, api, count, doing, fill, h, money, place, plural, say, visible } from './dom.js';
import { receipt } from './log.js';

// ---------- changes ----------

/** Of a removed line and the added one that took its place: where they begin and stop to differ. */
export function between(a, b) {
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) from++;
  let end = 0;
  while (end < a.length - from && end < b.length - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return [from, end];
}

/** The lines of a hunk. Where as many lines came as went, the part that differs in each is marked. */
function diffLines(x) {
  const lines = x.lines.map((l) => ({ t: l.t, s: visible(l.s) }));
  let oldNo = x.oldStart;
  let newNo = x.newStart;
  const marks = new Map();
  for (let i = 0; i < lines.length; ) {
    const run = (t, at) => { let k = at; while (lines[k]?.t === t) k++; return k - at; };
    const gone = run('-', i);
    const came = run('+', i + gone);
    if (gone && gone === came) for (let k = 0; k < gone; k++) {
      const [a, b] = [lines[i + k].s, lines[i + gone + k].s];
      const [from, end] = between(a, b);
      if (from + end > Math.min(a.length, b.length) * 0.3) marks.set(i + k, [from, a.length - end]).set(i + gone + k, [from, b.length - end]);
    }
    i += Math.max(1, gone + came);
  }
  return lines.map((l, i) => {
    const m = marks.get(i);
    const text = m && m[1] > m[0] ? [`${l.t} ${l.s.slice(0, m[0])}`, h('mark', null, l.s.slice(m[0], m[1])), `${l.s.slice(m[1])}\n`] : `${l.t} ${l.s}\n`;
    return h('span', { 'data-t': l.t }, h('i', { 'aria-hidden': 'true' }, l.t === '-' ? oldNo++ : l.t === '+' ? newNo++ : (oldNo++, newNo++)), text);
  });
}

/** Review, most risky first. Comments wait here until you send them all at once. */
export async function changes(box, ctx) {
  const { hunks, binary } = await api('GET', `/api/runs/${ctx.id}/review`);
  if (!ctx.wanted()) return undefined;
  const notes = ctx.notes;
  if (!hunks.length && !binary.length && !notes.size) return fill(box, empty('No files are changed.', 'When the agent changes something, the riskiest part shows here first.'));
  const send = h('button', { class: 'main', hidden: true, onclick: doing(async () => {
    await api('POST', `/api/runs/${ctx.id}/say`, { source: 'review', when: 'next', text: [...notes.values()].map((n) => `${n.where}\n${n.quote}\n${n.text}`).join('\n\n') });
    notes.clear();
    ctx.open('log');
  }) });
  const left = h('p', { class: 'quiet', role: 'status' });
  const counts = () => {
    const open = hunks.filter((x) => !x.noise && !x.seen).length;
    fill(left, open ? `${plural(open, 'change')} you have not read` : 'You have read every change.');
    send.hidden = !notes.size;
    fill(send, `Send ${plural(notes.size, 'comment')} to the agent`);
  };
  const seen = (x, el) => {
    if (x.seen) return;
    x.seen = true;
    el.classList.add('seen');
    counts();
    void api('POST', `/api/runs/${ctx.id}/seen`, { hunkId: x.id }).catch(() => {});
  };
  const one = (x) => {
    const where = x.newStart ? `${x.path}:${x.newStart}` : x.path;
    const shown = visible(where);
    const old = notes.get(x.id);
    const comment = h('textarea', { rows: 2, 'aria-label': `Comment on ${shown}`, placeholder: 'What should change here?', hidden: !old, value: old?.text ?? '', oninput: () => {
      if (comment.value.trim()) notes.set(x.id, { where, quote: x.lines.filter((l) => l.t !== ' ').slice(0, 6).map((l) => `${l.t} ${l.s}`).join('\n'), text: comment.value.trim() });
      else notes.delete(x.id);
      counts();
    } });
    const el = h('article', { 'data-path': x.path, class: `hunk${x.seen ? ' seen' : ''}`, tabindex: 0, 'aria-label': `${shown}. ${x.tags.join(', ')}`, onfocus: () => seen(x, el), onkeydown: (e) => {
      if (e.target !== el) return;
      const go = { j: el.nextElementSibling, k: el.previousElementSibling }[e.key];
      if (go) go.focus();
      else if (e.key === 'c') {
        comment.hidden = false;
        comment.focus();
      } else return;
      e.preventDefault();
    } },
    h('header', null, h('code', null, shown), x.tags.map((t) => h('span', { class: x.risk >= 50 ? 'tag hot' : 'tag' }, t)),
      x.step !== undefined && h('button', { onclick: () => ctx.show(x.step) }, `Step ${x.step}`)),
    h('pre', { class: 'diff' }, diffLines(x)),
    comment,
    h('p', { class: 'acts' },
      h('button', { onclick: () => { comment.hidden = false; comment.focus(); } }, 'Comment'),
      h('button', { onclick: doing(async () => { await api('POST', `/api/runs/${ctx.id}/reject`, { hunkId: x.id }); notes.delete(x.id); el.remove(); counts(); say(`Taken out of ${x.path}. Run the checks again to prove what is left.`); ctx.refresh(); }) }, 'Take this out')));
    return el;
  };
  const real = hunks.filter((x) => !x.noise);
  const noise = hunks.filter((x) => x.noise);
  const total = (path, t) => real.reduce((n, x) => n + (x.path === path ? x.lines.filter((l) => l.t === t).length : 0), 0);
  const jump = (path) => {
    const el = [...box.querySelectorAll('.hunk')].find((a) => a.getAttribute('data-path') === path);
    if (!el) return;
    const shut = el.closest('details');
    if (shut) shut.setAttribute('open', '');
    el.focus({ preventScroll: true });
    box.scrollTop = el.offsetTop - 8;
  };
  const paths = [...new Set(real.map((x) => x.path))];
  // An undo or a new turn takes a change away, but not what you wrote about it.
  const lost = h('div');
  const drawLost = () => {
    const list = [...notes].filter(([id]) => !hunks.some((x) => x.id === id));
    lost.hidden = !list.length;
    fill(lost, h('h3', null, 'Your comments on changes that are no longer here'), h('ul', { class: 'plain' }, list.map(([id, n]) => h('li', null, h('code', null, visible(n.where)), ` ${n.text} `, h('button', { onclick: () => { notes.delete(id); drawLost(); counts(); } }, 'Delete')))));
  };
  fill(box, h('div', { class: 'bar' }, left, send),
    paths.length > 1 && h('ul', { class: 'index', 'aria-label': 'Changed files' }, paths.map((p) => h('li', null, h('button', { onclick: () => jump(p) }, h('code', null, visible(p)), h('span', { class: 'plus' }, `+${total(p, '+')}`), h('span', { class: 'minus' }, `−${total(p, '-')}`))))),
    lost,
    h('div', { class: 'hunks' }, real.map(one)),
    noise.length > 0 && h('details', null, h('summary', null, `${plural(noise.length, 'change')} in generated files or white space`), noise.map(one)),
    binary.length > 0 && h('div', null, h('h3', null, 'Changed, but not text'), h('ul', null, binary.map((p) => h('li', null, h('code', null, visible(p)))))));
  drawLost();
  counts();
  if (ctx.file) jump(ctx.file);
}

// ---------- proof ----------

export function proof(box, ctx) {
  const d = ctx.detail;
  const [, why] = VERDICT[d.verdict];
  const busy = !!d.activity;
  fill(box, h('p', null, why),
    h('p', { class: 'quiet' }, 'This comes from exit codes and file hashes. What the agent says about its own work is not used.'),
    d.tamper.length > 0 && h('div', { class: 'stopped' }, h('b', null, 'What was weakened'), h('ul', null, d.tamper.map((t) => h('li', null, `${place(t)} `, t.text)))),
    h('p', { class: 'acts' },
      h('button', { class: 'main', disabled: busy || !d.checks.length, onclick: doing(async () => { await api('POST', `/api/runs/${ctx.id}/check`); await ctx.refresh(); }) }, 'Run the checks'),
      h('button', { disabled: busy || !d.checks.length || !d.files, title: 'Runs the new tests against the old code. If they still pass, they do not test this change.', onclick: doing(async () => { say((await api('POST', `/api/runs/${ctx.id}/bite`)).text); }) }, 'Do the new tests test anything?')),
    d.receipts.map((r) => receipt(r, !r.ok)),
    d.checks.length ? h('div', null, h('h3', null, 'Checks'), h('ul', { class: 'plain' }, d.checks.map((c) => h('li', null, c.name, ' ', h('code', null, visible(c.command))))))
      : h('p', { class: 'acts' }, h('button', { onclick: () => ctx.open('rules') }, 'Add a check')));
}

// ---------- what was sent ----------

export async function sent(box, ctx) {
  const { turns, messages } = await api('GET', `/api/runs/${ctx.id}/sent`);
  if (!ctx.wanted()) return;
  const guest = ['claude', 'codex'].includes(ctx.engineKind());
  fill(box, h('h2', null, 'What the model was given'),
    h('p', { class: 'quiet' }, guest ? 'This is all Blackwall handed over. The engine adds its own instructions and tools, and does not show them.' : 'This is the whole conversation as it goes over the wire, word for word.'),
    turns.length === 0 && empty('Nothing was sent yet.', ''),
    turns.map((t, i) => h('details', { open: i === turns.length - 1 }, h('summary', null, `Turn ${i + 1}`), i === 0 || t.system !== turns[i - 1].system ? [h('h3', null, 'Instructions'), h('pre', null, t.system)] : h('p', { class: 'quiet' }, 'Same instructions as the turn before.'), h('h3', null, 'Message'), h('pre', null, t.prompt))),
    messages.length > 0 && h('h3', null, plural(messages.length, 'message')),
    messages.map((m) => (m.reset ? h('p', { class: 'stopped' }, `Started over from a brief: ${m.reset}`) : h('details', null, h('summary', null, `${m.message.role ?? 'message'}, step ${m.step}, ${count(JSON.stringify(m.message).length)} characters`), h('pre', null, JSON.stringify(m.message, null, 2))))));
}

// ---------- cost ----------

export function cost(box, ctx) {
  const { calls, spend, run } = ctx.detail;
  fill(box, h('h2', null, money(spend) || 'Nothing spent yet'),
    spend.partial && h('p', { class: 'quiet' }, 'Some calls came without a price, so the real cost is not known.'),
    spend.calls > 0 && h('p', null, `${count(spend.input)} tokens read new, ${count(spend.cacheRead)} read from cache, ${count(spend.output)} written.`),
    h('p', { class: 'quiet' }, run.limitUsd || run.limitTokens ? `This run stops at ${run.limitUsd ? `$${run.limitUsd}` : `${count(run.limitTokens)} tokens`}.` : 'This run has no limit.', ' A plan such as Claude Pro is not billed per call; the price shows what the same calls cost on the API.'),
    calls.length > 0 && h('div', { class: 'scroll' }, h('table', null,
      h('thead', null, h('tr', null, ['Step', 'Model', 'New', 'Cached', 'Written', 'Price'].map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', null, calls.map((c) => h('tr', null, h('td', null, c.step), h('td', null, c.model, c.purpose !== 'work' && ` (${c.purpose})`), h('td', null, count(c.input + c.cacheWrite)), h('td', null, count(c.cacheRead)), h('td', null, count(c.output)), h('td', { title: c.priced === 'reported' ? 'Reported by the engine' : 'Worked out from the price list' }, c.usd === undefined || c.usd === null ? 'not priced' : `${c.priced === 'estimated' ? 'about ' : ''}${c.usd < 0 ? '−' : ''}$${Math.abs(c.usd).toFixed(4)}`)))))));
}

// ---------- rules and checks ----------

const readCheck = (l) => {
  if (l.startsWith('{"')) return JSON.parse(l);
  const m = /^([^:]{1,40}):\s+(.+)$/.exec(l);
  const [name, command] = m ? [m[1].trim(), m[2]] : [l.split(' ').slice(0, 2).join(' '), l];
  return { name, command };
};
/** "name: command", or JSON when that would not be read back the same, such as a name with a colon. */
const writeCheck = (c) => {
  const l = `${c.name}: ${c.command}`;
  const back = readCheck(l);
  return back.name === c.name && back.command === c.command ? l : JSON.stringify(c);
};

export async function rules(box, ctx) {
  const p = await api('GET', `/api/projects/${ctx.projectId}`);
  if (!ctx.wanted()) return;
  const line = (r) => (typeof r === 'string' ? r : JSON.stringify(r));
  const lines = (el) => el.value.split('\n').map((l) => l.trim()).filter(Boolean);
  const checksBox = h('textarea', { id: 'checks', rows: 3, spellcheck: 'false', value: p.checks.map(writeCheck).join('\n'), placeholder: 'test: npm test' });
  const rulesBox = h('textarea', { id: 'rules', rows: 6, value: (p.config.rules ?? []).map(line).join('\n'), placeholder: 'Never edit files in migrations/\nDo not use console.log\nPrefer small functions' });
  const protectedBox = h('textarea', { id: 'protected', rows: 2, spellcheck: 'false', value: (p.config.protected ?? []).join('\n'), placeholder: '.github/**' });
  const save = doing(async (e) => {
    e.preventDefault();
    const checks = lines(checksBox).map(readCheck).map((c) => ({ ...p.checks.find((x) => x.name === c.name), ...c }));
    await api('PUT', `/api/projects/${ctx.projectId}/config`, { ...p.config, checks, rules: lines(rulesBox).map((l) => (l.startsWith('{') ? JSON.parse(l) : l)), protected: lines(protectedBox) });
    say('Saved in blackwall.json. The next run follows it.');
    await rules(box, ctx);
    ctx.refresh?.();
  });
  fill(box, h('h2', null, `Rules for ${p.project.name}`),
    p.problem && h('p', { class: 'stopped' }, p.problem, ' Repair the file, then open this page again. Until then nothing can be saved here.'),
    p.rules.length > 0 && h('ul', { class: 'rules' }, p.rules.map((r) => h('li', { 'data-lock': r.lock ? r.lock.verdict ?? 'line' : 'none' }, h('b', null, r.lock ? (r.lock.kind === 'line' ? 'Sent back' : r.lock.verdict === 'deny' ? 'Stopped' : 'Asks you') : 'Advice'), ' ', r.text))),
    p.rules.some((r) => !r.lock) && h('p', { class: 'quiet' }, 'Advice is told to the agent, but Blackwall cannot hold it to that.'),
    !p.problem && h('form', { onsubmit: save }, // saving would replace the file that needs repair
      h('label', { for: 'rules' }, 'Rules, one per line'), rulesBox,
      h('label', { for: 'checks' }, 'Checks, one per line. A run is proven when all of them pass.'), p.checksFound && p.checks.length > 0 && h('p', { class: 'quiet' }, 'Found in this project. Save to keep them.'), checksBox,
      h('label', { for: 'protected' }, 'Files that always need your yes'), protectedBox,
      h('p', { class: 'acts' }, h('button', { class: 'main' }, 'Save rules'))),
    h('h3', null, 'Things you stopped being asked about'),
    p.grants.length ? h('ul', { class: 'plain' }, p.grants.map((g) => h('li', null, g.pattern.startsWith('read:') && 'Reading ', h('code', null, visible(g.pattern.replace(/^read:/, ''))), ` since ${new Date(g.at).toLocaleDateString()} `, h('button', { onclick: doing(async () => { await api('DELETE', `/api/grants/${g.id}`); await rules(box, ctx); }) }, 'Ask me again')))) : h('p', { class: 'quiet' }, 'None. When you allow something for the whole project, it is listed here.'));
}

export const empty = (title, text) => h('div', { class: 'empty' }, h('p', null, title), text && h('p', { class: 'quiet' }, text));
