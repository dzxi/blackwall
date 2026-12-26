import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { chat, lineOf, menuFor } from '../src/session.ts';
import { abilityOf, animationsOff, clean, fit, frameDiff, ink, showEye, width } from '../src/term.ts';
import { Eye, GLYPHS, LEVELS, makeGrid, opening, OPENING, TINTS } from '../ui/eye.js';
import { filesFor, mentionOf } from '../ui/match.js';

test('the eye draws at any size, stays inside its tables, and looks where it is told', () => {
  for (const [cols, rows] of [[1, 1], [24, 7], [80, 25], [220, 60]]) {
    const eye = new Eye();
    const g = makeGrid(cols, rows);
    for (let i = 0; i < 40; i++) {
      eye.step(0.05, i % 2 ? { x: 1, y: -1 } : undefined, { heat: i / 40, alert: (i % 3) / 2 });
      eye.draw(g, { cx: cols / 2, cy: rows / 2, size: cols * 0.42, line: i / 40 });
      assert.ok(g.glyph.every((v) => v < GLYPHS.length) && g.color.every((v) => v < LEVELS * TINTS));
    }
  }
  const eye = new Eye();
  for (let i = 0; i < 60; i++) eye.step(0.033, { x: 0.8, y: -0.5 });
  assert.ok(Math.abs(eye.x - 0.8) < 0.02 && Math.abs(eye.y + 0.5) < 0.02);
  eye.step(30, { x: 0, y: 0 }); // the computer slept
  assert.ok(Math.abs(eye.x) <= 1);
  assert.ok(/^[\x20-\x7e]+$/.test(GLYPHS), 'every console font has these');
});

test('the opening starts dark, ends closed, and never goes back', () => {
  assert.deepEqual([opening(0).open, opening(0).wall, opening(OPENING).leave], [0, 0, 1]);
  let last = 0;
  for (let t = 0; t <= OPENING; t += 0.05) (assert.ok(opening(t).name >= last), (last = opening(t).name));
});

/** Just enough of a terminal to see what a frame leaves on it. */
function screen(cols: number, rows: number) {
  const cells = Array.from({ length: rows }, () => Array(cols).fill(' '));
  let [x, y] = [0, 0];
  return {
    cells,
    write(s: string) {
      for (const m of s.matchAll(/\x1b\[([\d;?]*)([A-Za-z])|([^\x1b])/g)) {
        if (m[2] === 'H') [y, x] = m[1].split(';').map((n) => Number(n) - 1);
        else if (m[3]) (cells[y][x++] = m[3]);
      }
    },
  };
}
test('writing only what changed leaves the same picture as writing everything', () => {
  const eye = new Eye();
  const s = screen(60, 18);
  const inks = Array.from({ length: LEVELS * TINTS }, (_, i) => `\x1b[38;5;${i % 256}m`);
  let last;
  let first = 0;
  for (let i = 0; i < 30; i++) {
    const g = makeGrid(60, 18);
    eye.step(0.05);
    eye.draw(g, { cx: 30, cy: 9, size: 26 });
    const out = frameDiff(g, last, 24, inks);
    if (!i) first = out.length;
    s.write(out);
    last = g;
    assert.equal(s.cells.map((r) => r.join('')).join('\n'), Array.from({ length: 18 }, (_, j) => [...g.glyph.slice(j * 60, j * 60 + 60)].map((n) => GLYPHS[n]).join('')).join('\n'));
  }
  assert.equal(frameDiff(last!, last, 24, inks), '');
  assert.ok(first > 0);
});

test('colour and movement are only used where the terminal has them', () => {
  const tty = { isTTY: true, getColorDepth: () => 24 };
  assert.deepEqual(abilityOf(tty, tty, {}).live, true);
  for (const env of [{ TERM: 'dumb' }, { CI: '1' }, { BLACKWALL_PLAIN: '1' }]) assert.equal(abilityOf(tty, tty, env).live, false);
  assert.equal(abilityOf({}, tty, {}).live, false);
  assert.equal(abilityOf(tty, tty, { NO_COLOR: '1' }).depth, 1);
  assert.equal(abilityOf(tty, {}, {}).depth, 1);
  assert.deepEqual([ink(255, 43, 61, 24), ink(255, 43, 61, 8), ink(255, 43, 61, 4), ink(255, 43, 61, 1)], ['\x1b[38;2;255;43;61m', '\x1b[38;5;197m', '\x1b[91m', '']);
  const reg = (hex: string) => `\r\nHKEY_CURRENT_USER\\Control Panel\\Desktop\r\n    UserPreferencesMask    REG_BINARY    ${hex}\r\n`;
  assert.deepEqual([animationsOff(reg('9E1E078012000000')), animationsOff(reg('9012038010000000')), animationsOff('ERROR')], [false, true, false]);
});

test('text from an agent cannot steer the terminal', () => {
  const bad = 'ok\x1b[2J\x1b]0;title\x07\x1b[?1049h\x1b]52;c;ZXZpbA==\x07\r\x08\x9b31mred\u0007 end';
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(clean(bad)), JSON.stringify(clean(bad)));
  assert.equal(clean("rm a\u202eb # \u{1f468}\u200d\u{1f4bb}"), "rm a\\u{202e}b # \u{1f468}\u200d\u{1f4bb}", "what turns the text is written out");
  const e = (type: any, data: object) => ({ seq: 1, runId: 'r', at: 0, step: 1, type, data });
  for (const x of [e('text', { text: bad }), e('tool', { label: bad, effect: 'read' }), e('gate', { verdict: 'deny', reason: bad }), e('note', { level: 'warn', text: bad }), e('snapshot', { by: 'agent', changes: [{ kind: 'add', path: bad }] }), e('receipt', { ok: false, name: bad, durationMs: 1, tail: bad })])
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(lineOf(x)!), x.type);
});

test('width counts wide and combined characters; fit never goes over', () => {
  assert.deepEqual([width('abc'), width('\u6f22\u5b57'), width('e\u0301'), width('\x1b[31mred\x1b[0m')], [3, 4, 1, 3]);
  assert.equal(fit('abcdef', 4), 'abc~');
  assert.ok(width(fit('\u6f22\u5b57\u6f22\u5b57', 5)) <= 5);
});

const entry = (name: string, o: object = {}) => ({ name, summary: `About ${name}`, group: 'Work', support: 'full', ...o }) as any;
test('the menu finds commands by start, part and alias, and offers values', () => {
  const all = [entry('code-review', { aliases: ['review'] }), entry('compact'), entry('config', { args: '[key=value]', choices: ['intro=on', 'intro=off'] }), entry('security-review'), entry('vim', { support: 'none', note: 'gone' })];
  const names = (line: string) => menuFor(line, all).map((m) => m.value);
  assert.deepEqual(names('/co'), ['/code-review', '/compact', '/config']);
  assert.deepEqual(names('/review'), ['/code-review', '/security-review']);
  assert.deepEqual(names('/codere'), ['/code-review']);
  assert.ok(!names('/vi').includes('/vim'), 'what is missing is only named when asked for');
  assert.match(menuFor('/vim', all)[0].about, /not available: gone/);
  assert.deepEqual(names('/config in'), ['/config intro=on', '/config intro=off']);
  assert.deepEqual([names('hello /co'), names('/usr/bin'), names('')], [[], [], []]);
});

test('"@" at the end of a text asks for files, and a name with spaces is quoted', () => {
  assert.deepEqual(['fix @src/a', '@', 'me@example.com', 'see @a.ts now', 'look at @"my fi'].map(mentionOf), ['src/a', '', undefined, undefined, 'my fi']);
  assert.deepEqual(filesFor('fix @a', ['src/a.ts', 'my file.txt']).map((f) => f.value), ['fix @src/a.ts', 'fix @"my file.txt"']);
});

// ---------- the conversation, with a stand-in for the server ----------

function terminal(t: { after(f: () => void): void }) {
  // This fixture emulates an interactive terminal even when CI disables readline editing.
  if (process.env.TERM === 'dumb') {
    process.env.TERM = 'xterm-256color';
    t.after(() => { process.env.TERM = 'dumb'; });
  }
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, fd: 0, setRawMode(this: any, v: boolean) { return (this.isRaw = v), this; } }) as any;
  let text = '';
  const out = Object.assign(new PassThrough(), { isTTY: true, fd: 1, columns: 100, rows: 30 }) as any;
  out.on('data', (d: Buffer) => (text += d));
  t.after(() => (input.destroy(), out.destroy()));
  return { input, out, text: () => text, wait: (ms: number) => new Promise((r) => setTimeout(r, ms)) };
}
const ability = { live: true, depth: 1, blocks: false };

test('the conversation: Enter sends, a question waits for a real answer, Ctrl+C stops the run', async (t) => {
  const term = terminal(t);
  const calls: [string, any][] = [];
  let tell: (type: string, data: any) => void = () => {};
  const run = { id: 'R1', engineId: 'e', state: 'running', step: 1, title: 'T', stateReason: '' };
  const client = {
    async api(method: string, path: string, body?: any) {
      if (method === 'POST') calls.push([path, body]);
      if (path === '/api/state') return { engines: [{ id: 'e', label: 'E' }], defaultEngine: 'e', runs: [], asks: [], version: '9', today: { calls: 0 } };
      if (path.startsWith('/api/commands')) return [entry('stop'), entry('status')];
      if (path === '/api/projects') return { project: { id: 'P' } };
      if (path === '/api/command') {
        if (body.line === '/exit') return { act: { do: 'exit' } };
        if (body.line === '/clear') return { act: { do: 'clear' }, session: { projectId: 'P' }, text: 'A new conversation.' };
        if (body.line === '/resume R1') return { session: { projectId: 'P', runId: 'R1' } };
        return { run, session: { ...body.session, runId: 'R1' } };
      }
      if (path === '/api/runs/R1') return { run };
      if (path.endsWith('events?last=200')) return [{ type: 'text', seq: 5, data: { text: 'Previous answer.' } }];
      if (path.includes('/events')) return [];
      return {};
    },
    listen: (on: typeof tell, signal: AbortSignal) => ((tell = on), new Promise<void>((ok) => signal.addEventListener('abort', () => ok()))),
  };
  const done = chat({ client, own: false, root: '/p', input: term.input, out: term.out, ability, motion: false, mouse: false });
  await term.wait(60);
  assert.ok(!term.text().includes('\x1b7'), 'motion off keeps the greeting still');
  term.input.write('fix it');
  await term.wait(20);
  term.input.write('\r');
  await term.wait(60);
  assert.deepEqual(calls.at(-1), ['/api/command', { line: 'fix it', session: { projectId: 'P' } }]);
  tell('event', { runId: 'R1', seq: 5, step: 1, type: 'tool', data: { label: 'npm test', effect: 'unknown' } });
  tell('event', { runId: 'R1', seq: 5, step: 1, type: 'tool', data: { label: 'npm test', effect: 'unknown' } });
  tell('event', { runId: 'other', seq: 6, step: 1, type: 'tool', data: { label: 'not ours', effect: 'unknown' } });
  await term.wait(20);
  assert.equal(term.text().split('npm test').length, 2, 'an event shows once');
  assert.ok(!term.text().includes('not ours'));

  const ask = (askId: string, effect: string) => tell('ask', { askId, runId: 'R1', kind: 'gate', label: 'do it', text: 'May it?', judgement: { effect, grant: { pattern: 'x' } } });
  const answers = () => calls.filter(([p]) => p.startsWith('/api/asks/')).map(([p, b]) => [p.slice(10), b]);
  ask('A1', 'network');
  await term.wait(20);
  term.input.write('y'); // was on its way before the question could be read
  await term.wait(30);
  assert.deepEqual(answers(), []);
  await term.wait(720);
  term.input.write('r');
  await term.wait(30);
  assert.deepEqual(answers(), [['A1', { allow: true, hold: 'run' }]]);
  ask('A2', 'destructive');
  await term.wait(750);
  term.input.write('y');
  await term.wait(30);
  term.input.write('\r');
  await term.wait(30);
  assert.deepEqual(answers().at(-1), ['A2', { allow: false }], 'one letter is not enough to destroy something');
  ask('A3', 'destructive');
  await term.wait(20);
  term.input.write('yes');
  await term.wait(20);
  term.input.write('\r');
  await term.wait(30);
  assert.deepEqual(answers().at(-1), ['A3', { allow: true }]);

  term.input.write('/sto');
  await term.wait(20);
  term.input.write('\x1b');
  term.input.write('\x15'); // Esc and the next key are two keys
  await term.wait(20);
  term.input.write('\x03');
  await term.wait(30);
  assert.equal(calls.at(-1)![0], '/api/runs/R1/stop');
  term.input.write('\x1b[200~one\rtwo\x1b[201~');
  await term.wait(20);
  term.input.write('\r');
  await term.wait(40);
  assert.equal(calls.at(-1)![1].line, 'one\ntwo');
  term.input.write('/clear\r');
  await term.wait(30);
  const erase = '\x1b[2J\x1b[3J\x1b[1;1H';
  assert.ok(term.text().indexOf(erase) > term.text().indexOf('npm test'));
  const freshScreen = term.text().split(erase).at(-1)!;
  assert.match(freshScreen, /A new conversation\.[\s\S]*Ready[\s\S]*@ files/);
  const beforeResume = term.text().length;
  term.input.write('/resume R1\r');
  await term.wait(30);
  assert.equal(calls.at(-1)![1].session.runId, undefined);
  assert.match(term.text().slice(beforeResume), /Previous answer\./);
  term.input.write('/exit');
  await term.wait(20);
  term.input.write('\r');
  await done;
  assert.equal(term.input.isRaw, false);
  assert.ok(term.text().includes('\x1b[?2004l'));
});

test('Enter takes the file under "@" before it sends, and a question rings the bell', async (t) => {
  const term = terminal(t);
  const sent: string[] = [];
  let tell: (type: string, data: any) => void = () => {};
  const client = {
    async api(_method: string, path: string, body?: any) {
      if (path === '/api/state') return { engines: [], runs: [], asks: [], version: '9', today: { calls: 0 } };
      if (path === '/api/projects') return { project: { id: 'P' } };
      if (path.startsWith('/api/files')) return path.endsWith('q=app') ? ['src/app.ts', 'my app.ts'] : [];
      if (path === '/api/command') return sent.push(body.line), body.line === '/exit' ? { act: { do: 'exit' } } : { run: { id: 'R1', engineId: 'e', state: 'running', step: 1, title: 'T', stateReason: '' }, session: { projectId: 'P', runId: 'R1' } };
      return [];
    },
    listen: (on: typeof tell, signal: AbortSignal) => ((tell = on), new Promise<void>((ok) => signal.addEventListener('abort', () => ok()))),
  };
  const done = chat({ client, own: false, root: '/p', input: term.input, out: term.out, ability, motion: false, mouse: false, notify: true });
  await term.wait(60);
  term.input.write('fix @app');
  await term.wait(120);
  assert.match(term.text(), /my app\.ts/);
  term.input.write('\r');
  await term.wait(40);
  assert.deepEqual(sent, [], 'the first Enter only takes the file');
  term.input.write('\r');
  await term.wait(60);
  assert.deepEqual(sent, ['fix @src/app.ts ']);
  tell('ask', { askId: 'A1', runId: 'R1', kind: 'gate', label: '\x07evil', text: 'May it?', judgement: { effect: 'network' } });
  await term.wait(30);
  assert.ok(term.text().includes('\x1b]9;Blackwall: a run needs your answer\x07\x07'));
  await term.wait(750);
  term.input.write('n');
  await term.wait(30);
  term.input.write('/exit\r');
  await done;
});

test('the Eye gives the terminal back and hands on what was typed', async (t) => {
  const term = terminal(t);
  const shown = showEye({ input: term.input, out: term.out, depth: 24, mouse: true, until: new Promise(() => {}) });
  await term.wait(120);
  term.input.write('\x1b[<35;90;2M'); // the mouse moves: not a key
  await term.wait(60);
  term.input.write('hi');
  assert.deepEqual(await shown, { typed: 'hi', quit: false });
  const text = term.text();
  for (const [on, off] of [['\x1b[?1049h', '\x1b[?1049l'], ['\x1b[?25l', '\x1b[?25h'], ['\x1b[?1003h', '\x1b[?1003l'], ['\x1b[?1006h', '\x1b[?1006l']]) assert.ok(text.indexOf(on) >= 0 && text.lastIndexOf(off) > text.lastIndexOf(on), on.slice(1));
  assert.equal(term.input.isRaw, false);
  assert.deepEqual([term.input.listenerCount('data')], [0]);
});

test('workspace shows only this project’s runs and fits narrow terminals', async (t) => {
  const term = terminal(t);
  const client = {
    async api(_method: string, path: string) {
      if (path !== '/api/state') return [];
      return {
        engines: [{ id: 'e', label: 'Local' }], defaultEngine: 'e', version: '9', asks: [], today: { tokens: 2400 },
        runs: [{ projectId: 'p', title: 'Update\nsearch', state: 'done' }, { projectId: 'other', title: 'Unrelated', state: 'done' }],
      };
    },
    async listen() {},
  };
  for (const cols of [100, 54]) {
    term.out.columns = cols;
    const start = term.text().length;
    const done = chat({ client, own: false, session: { projectId: 'p' }, root: '/app', input: term.input, out: term.out, ability, motion: false, mouse: false });
    await term.wait(30);
    const output = clean(term.text().slice(start));
    term.input.write('\x04');
    await done;
    assert.match(output, /Local/);
    assert.doesNotMatch(output, /Unrelated/);
    assert.ok(output.split('\n').every((line) => width(line) < cols));
    if (cols === 100) assert.match(output, /RECENT RUNS[\s\S]*Update search/);
    else assert.match(output, /Ready[\s\S]*@ files/);
  }
});

test('the prompt shows a single Eye that keeps animating after a message', async (t) => {
  const term = terminal(t);
  term.out.columns = 80;
  const lines: string[] = [];
  const client = {
    async api(_method: string, path: string, body?: any) {
      if (path === '/api/state') return { engines: [], runs: [], asks: [], version: '9', today: { calls: 0 } };
      if (path === '/api/command') {
        lines.push(body.line);
        return body.line === '/exit' ? { act: { do: 'exit' } } : { text: 'Done.' };
      }
      return [];
    },
    async listen() {},
  };
  const done = chat({ client, own: false, input: term.input, out: term.out, ability, motion: true, mouse: true, page: 'x'.repeat(98) });
  await term.wait(220);
  const greeting = clean(term.text().split('> ')[0]).trimStart();
  term.input.write('\x1b[<35;78;2M');
  term.input.write('hello\r');
  await term.wait(260);
  const before = term.text();
  await term.wait(450);
  const after = term.text();
  term.input.write('/exit\r');
  await done;
  assert.match(greeting, /BLACKWALL 9/);
  assert.match(greeting, /WORKSPACE +SHORTCUTS/);
  const header = term.text().split('\x1b7\x1b[H')[1].split('\x1b8')[0].split('\r\n');
  assert.deepEqual(header.map(width), Array(10).fill(79));
  assert.equal(greeting.match(/\blink\b/g)?.length, 1);
  assert.ok(after.length > before.length + 100, 'the Eye continues drawing after the message');
  // Above the chat: only the rows below it scroll, it is painted from the first row, and the region is given back.
  assert.ok(after.includes('\x1b[11;30r') && after.includes('\x1b7\x1b[H'));
  assert.ok(term.text().lastIndexOf('\x1b[r') > term.text().lastIndexOf('\x1b[11;30r'));
  assert.deepEqual(lines, ['hello', '/exit']);
  assert.ok(!term.text().includes('\x1b[?1003h'), 'the chat leaves the mouse alone, so text can be selected');
});
