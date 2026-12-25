import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { listCommands, matrix, type Answer, type Session } from '../src/commands.ts';
import { registerScript, type ScriptStep } from '../src/engines/index.ts';
import { isActive } from '../src/runner.ts';
import { serve } from '../src/server.ts';
import { usageOf } from '../src/usage.ts';

async function world(t: TestContext, steps: ScriptStep[] = [{ write: 'a.txt', content: 'b\n' }, { say: 'First answer.' }, { stop: true }, { say: 'Second answer.' }], files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'blackwall-cmd-'));
  const root = join(dir, 'p');
  mkdirSync(root);
  writeFileSync(join(root, 'a.txt'), 'a\n');
  for (const [f, text] of Object.entries(files)) (mkdirSync(join(root, f, '..'), { recursive: true }), writeFileSync(join(root, f), text));
  const id = `cmd${Math.random()}`;
  registerScript(id, steps);
  const s = await serve(join(dir, 'home'), { engines: [{ id, kind: 'scripted', label: 'Test engine' }, { id: `${id}b`, kind: 'scripted', label: 'Other' }] });
  registerScript(`${id}b`, [{ say: 'From the other.' }]);
  s.runner.plugins.userHome = dir;
  t.after(async () => {
    await s.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const post = async (path: string, body: object) => (await fetch(`http://127.0.0.1:${s.port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as any;
  const get = async (path: string) => (await fetch(`http://127.0.0.1:${s.port}${path}`, { headers: { authorization: `Bearer ${s.token}` } })).json() as any;
  let session: Session = { projectId: (await post('/api/projects', { root })).project.id };
  /** Types a line the way both clients do, and waits until nothing works any more. */
  const type = async (line: string): Promise<Answer> => {
    const r: Answer = await post('/api/command', { line, session });
    session = r.session ?? session;
    const mine = [r.run?.id, r.aside?.id].filter((x) => x !== undefined);
    for (let i = 0; i < 400 && s.runner.store.runs({ limit: 50 }).some((x) => isActive(x) || (mine.includes(x.id) && s.runner.activity(x.id))); i++) await new Promise((ok) => setTimeout(ok, 20));
    return r;
  };
  const run = () => s.runner.store.run(session.runId!)!;
  const of = (type: any, runId = session.runId!) => s.runner.store.events(runId, { types: [type] }).map((e) => e.data);
  return { s, dir, root, id, type, get, post, run, of, session: () => session, read: (f: string) => readFileSync(join(root, f), 'utf8') };
}

test('every command Claude Code documents is known here, supported or with a reason', async (t) => {
  const w = await world(t);
  const list = listCommands({ home: '', userHome: w.dir, runner: w.s.runner, settings: { engines: [], autoFix: 2 }, loops: new Map(), changed() {}, refreshEngines: async () => {} }, {});
  const known = new Set(list.flatMap((c) => [c.name, ...(('aliases' in c && c.aliases) || [])]));
  const theirs = readFileSync(new URL('./claude-commands.txt', import.meta.url), 'utf8').trim().split(/\s+/);
  assert.ok(theirs.length > 120);
  assert.deepEqual(theirs.filter((n) => !known.has(n)), []);
  // One that is not here says so, and never looks as if it had worked.
  for (const c of list.filter((x) => x.support === 'none')) {
    const r = await w.type(`/${c.name}`);
    assert.ok(r.error && /not available in Blackwall/.test(r.text!) && !r.run, c.name);
  }
});

test('docs/COMMANDS.md is what the table says (npm run docs)', () => {
  assert.equal(readFileSync(new URL('../docs/COMMANDS.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n'), matrix());
});

test('plain words start a run and go on in it; /clear and /resume leave it and come back', async (t) => {
  const w = await world(t);
  await w.type('Change a.txt');
  const first = w.run().id;
  assert.equal(w.read('a.txt'), 'b\n');
  await w.type('/usr/bin is missing, why?');
  assert.equal(w.run().id, first, 'a path is not a command');
  assert.deepEqual(w.of('text').map((x) => x.text), ['First answer.', 'Second answer.']);
  assert.equal((await w.type('/copy 2')).act?.data, 'First answer.');
  assert.equal((await w.type('/ clear my first try')).act?.do, 'clear');
  assert.equal(w.session().runId, undefined);
  assert.match((await w.type('/resume')).text!, /my first try/);
  await w.type('/resume first try');
  assert.equal(w.run().id, first);
});

test('a mistake is answered in words and changes nothing', async (t) => {
  const w = await world(t);
  const cases: [string, RegExp][] = [
    ['', /empty/], ['/hlep', /Did you mean \/help/], ['/zzzzqq', /\/help lists all/], ['/rewind 1', /no run in this conversation/], ['/copy x', /number of 1 or more/], ['/model a b; rm', /not the name of a model/],
    ['/effort lots', /Use one of low/], ['/config nope=1', /no setting "nope"/], ['/config intro=perhaps', /intro/], ['/loop 5s hi', /1 minute/], ['/loop stop 9', /no loop 9/], ['/code-review ultra', /not supported here/],
    ['/plugin enable nope', /no plugin called/], ['/plugin dance x', /no \/plugin dance/], ['/mcp test nope', /no server called/], ['/cd nowhere', /not a folder/], ['/cd ~', /whole drive or your home/], ['/import vim', /not known here/],
    ['/permissions allow rm -rf', /has not asked about/], ['/race one do it', /at least two engines/], ['/output-style loud', /Styles:/], ['/engine nope', /no engine called/], ['/export', /no run/], ['/btw', /Ask something/],
  ];
  for (const [line, said] of cases) {
    const r = await w.type(line);
    assert.ok(r.error, `${line} -> ${r.text}`);
    assert.match(r.text!, said, line);
  }
  assert.equal(w.s.runner.store.runs().length, 0);
});

test('files are found by part of their name, the closest first, and never outside the project', async (t) => {
  const w = await world(t, [], { 'src/deep/login.ts': '', 'login.md': '', 'src/blog/index.ts': '', 'node_modules/login/index.js': '' });
  const find = (q: string) => w.get(`/api/files?project=${w.session().projectId}&q=${encodeURIComponent(q)}`);
  assert.deepEqual(await find('login'), ['login.md', 'src/deep/login.ts', 'src/blog/index.ts']); // the last only has the letters in order
  assert.deepEqual(await find('sdlog'), ['src/deep/login.ts']);
  assert.deepEqual(await find('..'), []);
  assert.deepEqual(await w.get('/api/files?project=nope&q=a'), []);
});

test('/challenge gives the change, not the talk about it, to another engine that cannot write', async (t) => {
  const w = await world(t, [{ write: 'a.txt', content: 'b\n' }, { say: 'It is certainly right.' }]);
  assert.match((await w.type('/challenge')).text!, /no run/);
  await w.type('Change a.txt');
  const mine = w.session().runId;
  const { aside, text } = await w.type('/challenge');
  assert.match(text!, /^Other looks for/);
  assert.deepEqual([w.session().runId, aside!.engineId, aside!.readOnly], [mine, `${w.id}b`, true]);
  const sent = w.of('sent', aside!.id)[0].prompt;
  assert.match(sent, /Change a\.txt[\s\S]*-a\n\+b/);
  assert.doesNotMatch(sent, /certainly right/);
});

test('/report writes up what was reproduced, and says what was not', async (t) => {
  const finding = (o: object) => JSON.stringify({ title: 'Open door', proof: 'node -e "process.exit(0)"', control: 'node -e "process.exit(1)"', ...o });
  const w = await world(t, [
    { write: 'findings/a.json', content: finding({ severity: 'high', where: 'GET /door', impact: 'Anyone gets in.', steps: ['Knock.', 'Enter.'], fix: 'Lock it.' }) },
    { write: 'findings/b.json', content: finding({ title: 'Nothing', control: 'node -e "process.exit(0);"' }) },
  ]);
  assert.match((await w.type('/report')).text!, /no findings/);
  await w.type('look');
  const { text } = await w.type('/report out.md');
  assert.match(text!, /^Saved to/);
  const made = w.read('out.md');
  for (const part of [/^# Open door\n\n\*\*Severity:\*\* high {2}\n\*\*Where:\*\* GET \/door/, /1\. Knock\.\n2\. Enter\./, /Anyone gets in\./, /Reproduced\./, /Lock it\./, /## Not ready to send\n\n- Nothing: Proves nothing/]) assert.match(made, part);
  assert.ok((await w.type('/report out.md')).error, 'it never writes over a file');
  writeFileSync(join(w.root, 'findings/a.json'), finding({ proof: 'node -e "process.exit(0 )"' }));
  assert.match((await w.type('/report')).text!, /Open door: not replayed in its present form/);
});

test('/rewind shows the steps, puts files back, and never guesses', async (t) => {
  const w = await world(t);
  await w.type('Change a.txt');
  assert.match((await w.type('/rewind')).text!, /1 {2}~a\.txt/);
  assert.equal(w.read('a.txt'), 'b\n');
  assert.ok((await w.type('/rewind one')).error);
  assert.match((await w.type('/undo 0')).text!, /Put back 1 file/);
  assert.equal(w.read('a.txt'), 'a\n');
  await w.type('/redo');
  assert.equal(w.read('a.txt'), 'b\n');
  assert.match((await w.type('/diff')).text!, /-a\n\+b/);
});

test('/plan cannot change files until you say go', async (t) => {
  const w = await world(t, [{ write: 'a.txt', content: 'too early\n' }, { say: 'The plan.' }, { stop: true }, { write: 'a.txt', content: 'planned\n' }]);
  await w.type('/plan change a.txt');
  assert.deepEqual([w.read('a.txt'), w.run().readOnly, w.run().title], ['a\n', true, '/plan change a.txt']);
  assert.equal((await w.type('/plan open')).text, 'The plan.');
  await w.type('/plan go');
  assert.equal(w.read('a.txt'), 'planned\n');
});

test('a goal sends the agent on until it says the goal is met', async (t) => {
  const w = await world(t, [{ say: 'Half way.' }, { stop: true }, { say: 'GOAL NOT MET, one more.' }, { stop: true }, { say: 'GOAL MET: all done.' }, { stop: true }, { say: 'Never reached.' }]);
  await w.type('/goal the file is right');
  assert.deepEqual(w.of('prompt').map((p) => p.source), ['you', 'goal', 'goal']);
  assert.equal(w.run().goal, undefined);
  assert.match(w.of('sent')[0].system, /The person set a goal: the file is right/);
});

test('/compact starts the engine fresh from a brief, and /btw stays beside the conversation', async (t) => {
  const w = await world(t);
  await w.type('Change a.txt');
  await w.type('/compact the date format');
  await w.type('Go on');
  const sent = w.of('sent').at(-1).prompt;
  assert.ok(sent.includes('Change a.txt') && sent.includes('the date format') && sent.trimEnd().endsWith('Go on'), sent);
  const before = w.of('prompt').length;
  const r = await w.type('/btw why b?');
  assert.ok(r.aside && r.aside.id !== w.run().id && r.aside.readOnly);
  assert.equal(w.of('prompt').length, before);
  assert.match(w.of('sent', r.aside!.id)[0].prompt, /Change a\.txt[\s\S]*why b\?/);
});

test('/branch goes on in a copy with the next message; /fork works beside', async (t) => {
  const w = await world(t);
  await w.type('Change a.txt');
  const first = w.run().id;
  await w.type('/branch other way');
  assert.equal(w.run().id, first);
  await w.type('Try it differently');
  assert.deepEqual([w.run().parentId, w.run().cell, w.run().title], [first, true, 'other way']);
  await w.type('/resume ' + first);
  assert.match((await w.type('/fork also this')).text!, /Started in the background/);
  assert.equal(w.run().id, first);
  assert.match((await w.type('/discard')).text!, /worked in your project/);
});

test('model, effort and style hold for this conversation and the next', async (t) => {
  const w = await world(t);
  await w.type('Change a.txt');
  for (const line of ['/model some-model', '/effort high', '/output-style concise']) assert.equal((await w.type(line)).error, undefined, line);
  assert.deepEqual([w.run().model, w.run().effort, w.run().style], ['some-model', 'high', 'concise']);
  await w.type('/clear');
  await w.type('Another');
  assert.deepEqual([w.run().model, w.run().effort], ['some-model', 'high']);
  assert.match(w.of('sent')[0].system, /at most five sentences/);
  await w.type('/model default');
  assert.equal(w.run().model, undefined);
});

test('settings are saved, checked, and reach the page', async (t) => {
  const w = await world(t);
  assert.match((await w.type('/config intro=off limitUsd=2.5 motion=full')).text!, /Saved/);
  assert.deepEqual((await w.get('/api/state')).ui, { intro: false, motion: 'full', mouse: true, notify: true, theme: 'wall' });
  assert.equal((await w.get('/api/settings')).limitUsd, 2.5);
  const file = join(w.dir, 'home', 'settings.json');
  const good = readFileSync(file, 'utf8');
  assert.ok((await w.type('/config limitUsd=lots')).error);
  assert.equal(readFileSync(file, 'utf8'), good);
  await w.type('/theme contrast');
  assert.equal((await w.get('/api/state')).ui.theme, 'contrast');
});

test('/scope writes the hosts into blackwall.json and keeps the rest of it', async (t) => {
  const w = await world(t, undefined, { 'blackwall.json': '{"rules":["Don\'t push"]}' });
  await w.type('/scope add https://App.example.com/login *.example.org');
  await w.type('/scope exclude admin.example.org');
  assert.deepEqual(JSON.parse(w.read('blackwall.json')), { rules: ["Don't push"], hosts: { in: ['app.example.com', '*.example.org'], out: ['admin.example.org'] } });
  assert.ok((await w.type('/scope add *')).error);
  assert.match((await w.type('/scope remove app.example.com')).text!, /In scope: \*\.example\.org/);
});

test('/scope import reads a scope file, unless it is switched off', async (t) => {
  const w = await world(t, undefined, { 'scope.csv': 'identifier,asset_type,eligible_for_submission\nexample.com,URL,true\n' });
  await w.type('/config scopeImport=off');
  assert.match((await w.type('/scope import scope.csv')).text!, /switched off/);
  await w.type('/config scopeImport=on');
  assert.match((await w.type('/scope import scope.csv')).text!, /In scope: example\.com/);
});

test('commands and skills from files work under their own name, and built-in names win', async (t) => {
  const w = await world(t, undefined, { '.claude/commands/fix/issue.md': '---\ndescription: Fix an issue\nargument-hint: <number>\n---\nFix issue $0 now', '.claude/commands/help.md': 'Not this', '.agents/skills/tone/SKILL.md': '---\nname: tone\ndescription: Tone\nuser-invocable: false\n---\nx' });
  const names = (await w.get(`/api/commands?project=${w.session().projectId}`)).map((c: any) => c.name);
  assert.ok(names.includes('fix:issue') && !names.includes('tone'));
  assert.equal(names.filter((n: string) => n === 'help').length, 1);
  await w.type('/fix:issue 42');
  assert.deepEqual([w.run().title, w.of('sent')[0].prompt.trim()], ['/fix:issue 42', 'Fix issue 42 now']);
  assert.match((await w.type('/help fix:issue')).text!, /Fix an issue/);
});

test('/export refuses to overwrite, /loop skips a busy run and stops, /race needs two engines', async (t) => {
  const w = await world(t);
  await w.type('Change a.txt');
  await w.type('/export talk.txt');
  assert.match(w.read('talk.txt'), /You:\nChange a\.txt[\s\S]*Agent:\nFirst answer\./);
  assert.match((await w.type('/export talk.txt')).text!, /exists already/);
  assert.match((await w.type('/loop 5m /recap')).text!, /steps? ?,|Repeats every 5 min/);
  assert.match((await w.type('/loop')).text!, /every 5 min.*1 time.*\/recap/);
  assert.match((await w.type('/loop stop')).text!, /Stopped 1 loop/);
  Object.assign(w.session(), { turbo: true, model: 'of-one-engine' });
  await w.type(`/race ${w.id},${w.id}b Say hello`);
  const race = w.s.runner.store.runs({ raceId: w.run().raceId });
  assert.deepEqual(race.map((r) => [r.turbo, r.model]), [[true, undefined], [true, undefined]]);
});

test('/import shows first and copies only with --yes; copied things are off', async (t) => {
  const w = await world(t);
  mkdirSync(join(w.dir, '.gemini'));
  writeFileSync(join(w.dir, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: { g: { command: 'node', args: ['g.js'] } } }));
  // The command looks into the home folder of this computer; the test gives it one of its own.
  const { runCommand } = await import('../src/commands.ts');
  const host = { home: join(w.dir, 'home'), userHome: w.dir, runner: w.s.runner, settings: { engines: [], autoFix: 2 }, loops: new Map(), changed() {}, refreshEngines: async () => {} };
  assert.match((await runCommand(host, '/import gemini', w.session())).text!, /1 server \(g\)[\s\S]*Nothing was changed/);
  assert.ok(!existsSync(join(w.dir, 'home', 'mcp.json')));
  await runCommand(host, '/import gemini --yes', w.session());
  assert.deepEqual(w.s.runner.plugins.list().map((p) => [p.servers[0].name, p.enabled]), [['g', false]]);
  assert.match((await w.type('/mcp test g')).text!, /is off/);
});

test('reading commands all answer, with and without a run', async (t) => {
  const w = await world(t);
  const lines = ['/help', '/help goal', '/status', '/usage', '/cost', '/context', '/permissions', '/fewer-permission-prompts', '/hooks', '/mcp', '/plugin', '/skills', '/skill-doctor', '/reload-plugins', '/memory', '/tasks', '/notifications', '/insights', '/rate-limit-options', '/privacy-settings', '/keybindings', '/changelog', '/rules', '/config', '/model', '/effort', '/engine', '/output-style', '/theme', '/cell', '/login', '/goal', '/recap', '/proof', '/commit', '/doctor'];
  const needsRun = ['/context', '/recap', '/proof', '/commit'];
  for (const line of lines) {
    const r = await w.type(line);
    assert.ok(r.text, line);
    assert.equal(!!r.error, needsRun.includes(line), `${line}: ${r.text}`);
  }
  await w.type('Change a.txt');
  for (const line of lines) {
    const r = await w.type(line);
    assert.ok(r.text && !r.error, `${line}: ${r.text}`);
  }
});

test('usage is summed by day, hour and engine, and says when a price is missing', () => {
  const now = new Date(2026, 11, 24, 12).getTime();
  const call = (at: number, over: object) => ({ id: 1, runId: 'r', engineId: 'a', step: 1, at, model: 'm', purpose: 'work', input: 10, cacheRead: 5, cacheWrite: 0, output: 1, usd: 0.5, priced: 'reported' as const, ...over });
  const run = (over: object) => ({ id: 'r', engineId: 'a', state: 'done', verdict: 'proven', createdAt: now - 1000, endedAt: now, ...over }) as any;
  const u = usageOf([call(now, {}), call(now - 86_400_000, { usd: undefined, priced: 'none' }), call(now - 40 * 86_400_000, {})], [run({}), run({ verdict: 'failing', engineId: 'b', state: 'done' })], 7, now);
  assert.deepEqual(u.days.map((d) => d.day.slice(5)), ['12-18', '12-19', '12-20', '12-21', '12-22', '12-23', '12-24']);
  assert.deepEqual([u.days[6].usd, u.days[6].partial, u.days[5].partial, u.days[5].calls], [0.5, false, true, 1]);
  assert.equal(u.hours[3][12], 1); // a Thursday
  assert.deepEqual(u.engines.map((e) => [e.id, e.runs, e.proven, e.failed, e.tokens]), [['a', 1, 1, 0, 32], ['b', 1, 0, 1, 0]]);
  assert.deepEqual(u.verdicts, { proven: 1, failing: 1 });
});
