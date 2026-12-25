import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { registerScript, type ScriptStep } from '../src/engines/index.ts';
import { expandSkill, frontmatter, lookAt, PluginHost, readPackage, tomlTexts, toolName, type Skill } from '../src/plugins.ts';
import { isActive } from '../src/runner.ts';
import { serve } from '../src/server.ts';
import { tempDir } from './engine-helper.ts';

const EXAMPLE = fileURLToPath(new URL('../examples/house-keeper', import.meta.url));
const V = 'https://agent-plugins.org/schemas/1.1.0';

function put(dir: string, files: Record<string, string | object>): string {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

// ---------- reading packages ----------

test('the example is a clean package of the open standard', () => {
  const p = readPackage(EXAMPLE);
  assert.deepEqual([p.format, p.name, p.problems, p.ignored], ['agent-plugins', 'house-keeper', [], []]);
  assert.deepEqual([p.skills.map((s) => s.name), p.servers.map((s) => s.name), p.hooks.map((h) => h.event)], [['house-keeper:leave-a-note'], ['notebook'], ['PreToolUse']]);
});

test('the standard is held to: what breaks it is refused or left out, with the reason', (t) => {
  const manifest = { $schema: `${V}/plugin.schema.json`, name: 'ok' };
  for (const name of ['Bad', 'a--b', '-a', 'a..b', '', 'x'.repeat(65)]) assert.throws(() => readPackage(put(tempDir(t), { 'plugin.json': { ...manifest, name } })), /"name" must be/, name);
  assert.throws(() => readPackage(put(tempDir(t), { 'plugin.json': { name: 'ok' } })), /does not name the schema/);
  assert.throws(() => readPackage(put(tempDir(t), { 'plugin.json': '{' })), /not valid JSON/);
  assert.throws(() => readPackage(tempDir(t)), /no plugin here/);
  const p = readPackage(put(tempDir(t), {
    'plugin.json': { ...manifest, surprise: 1 },
    'skills/good/SKILL.md': '---\nname: good\ndescription: Fine\n---\nDo it.',
    'skills/other/SKILL.md': '---\nname: wrong\ndescription: Fine\n---\n',
    'mcp.json': { $schema: `${V}/mcp.schema.json`, mcpServers: {
      up: { type: 'stdio', command: './../evil' }, env: { type: 'stdio', command: 'node', env: { PLUGIN_ROOT: 'x' } }, odd: { type: 'stdio', command: 'node', shell: true },
      plain: { type: 'streamable-http', url: 'http://example.com' }, old: { type: 'sse', url: 'https://example.com' }, good: { type: 'streamable-http', url: 'https://example.com/mcp' } } },
    'hooks.json': { $schema: `${V}/hooks.schema.json`, hooks: { Sometimes: [], Stop: [{ command: 'node', args: 'x' }] } },
  }));
  assert.deepEqual([p.skills.map((s) => s.name), p.servers.map((s) => s.name), p.hooks], [['ok:good'], ['good'], []]);
  const said = p.problems.join('\n');
  for (const word of ['surprise', '"other"', '"up"', 'leads out of the plugin', 'may not set PLUGIN_ROOT', '"shell"', 'not encrypted', 'old SSE', '"Sometimes"', '"args"']) assert.ok(said.includes(word), `${word} in\n${said}`);
});

test('packages for Claude Code, Codex, Cursor and Gemini CLI are read, and what has no counterpart is named', (t) => {
  const claude = readPackage(put(tempDir(t), {
    '.claude-plugin/plugin.json': { name: 'tools', version: '1.2.0' }, 'commands/git/tidy.md': '---\ndescription: Tidy up\nargument-hint: [branch]\n---\nTidy $1', 'skills/look/SKILL.md': '---\ndescription: Look\ndisable-model-invocation: true\n---\nLook',
    'agents/helper.md': 'x', '.mcp.json': { search: { command: 'npx', args: ['search-mcp'] } }, 'hooks/hooks.json': { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x' }, { type: 'prompt', prompt: 'y' }] }], SessionEnd: [{ hooks: [{ type: 'command', command: 'z' }] }] } },
  }));
  assert.deepEqual([claude.format, claude.skills.map((s) => [s.name, s.auto, s.hint]), claude.servers.map((s) => s.command), claude.hooks.length], ['claude', [['tools:look', false, undefined], ['tools:git:tidy', false, 'branch']], ['npx'], 1]);
  assert.match(claude.ignored.join('; '), /PreToolUse \(prompt\), SessionEnd.*Helper agents/);
  const codex = readPackage(put(tempDir(t), { '.codex-plugin/plugin.json': { name: 'c', skills: './my/', hooks: '../out.json' }, 'my/one/SKILL.md': '---\ndescription: One\n---\n1' }));
  assert.deepEqual([codex.format, codex.skills.map((s) => s.name)], ['codex', ['c:one']]);
  assert.match(codex.problems[0], /leads out of the plugin/);
  const cursor = readPackage(put(tempDir(t), { '.cursor-plugin/plugin.json': { name: 'u', mcpServers: { a: { url: 'https://a.example/mcp' } } }, 'commands/ask.txt': 'Ask', 'rules/r.mdc': 'x' }));
  assert.deepEqual([cursor.format, cursor.skills.map((s) => s.name), cursor.servers[0].type, cursor.ignored], ['cursor', ['u:ask'], 'http', ['Rules in the format of Cursor']]);
  const gemini = readPackage(put(tempDir(t), { 'gemini-extension.json': { name: 'g', contextFileName: 'CTX.md', mcpServers: { s: { command: 'node', args: ['${extensionPath}${/}s.js'] } } }, 'CTX.md': 'Be kind.', 'commands/gcs/sync.toml': 'description = "Sync"\nprompt = """\nSync {{args}} now.\n"""' }));
  assert.deepEqual([gemini.format, gemini.skills.map((s) => [s.name, s.description]), gemini.context?.text], ['gemini', [['g:gcs:sync', 'Sync']], 'Be kind.']);
});

// ---------- on and off ----------

test('a plugin is off until you switch it on, and off again when a single byte changes', (t) => {
  const host = new PluginHost(tempDir(t), tempDir(t));
  const p = host.add(EXAMPLE);
  assert.deepEqual([p.enabled, host.skills().length], [false, 0]);
  assert.ok(p.runs.some((r) => /^Starts node/.test(r)) && p.runs.some((r) => /^Runs node .*before each step/.test(r)), p.runs.join('\n'));
  assert.equal(host.enable('house-keeper').enabled, true);
  assert.deepEqual([host.list()[0].enabled, host.skills().map((s) => s.name)], [true, ['house-keeper:leave-a-note']]);
  writeFileSync(join(p.dir, 'guard.mjs'), 'something else');
  assert.deepEqual([host.list()[0].enabled, host.list()[0].changed, host.skills().length], [false, true, 0]);
  host.enable('house-keeper');
  host.disable('house-keeper');
  assert.deepEqual([host.list()[0].enabled, host.list()[0].changed], [false, false]);
  assert.throws(() => host.add(EXAMPLE), /installed already/);
  host.remove('house-keeper');
  assert.deepEqual([host.list(), existsSync(p.dir)], [[], false]);
  assert.throws(() => host.enable('house-keeper'), /There is no plugin called/);
});

test('a plugin with a link in it cannot be switched on', (t) => {
  const home = tempDir(t);
  cpSync(EXAMPLE, join(home, 'plugins', 'k'), { recursive: true });
  symlinkSync(tempDir(t), join(home, 'plugins', 'k', 'elsewhere'), 'junction'); // the one kind Windows allows everyone
  assert.throws(() => new PluginHost(home, home).enable('house-keeper'), /holds a link/);
});

test('a broken plugin is listed with its reason and does not hide the others', (t) => {
  const home = tempDir(t);
  put(join(home, 'plugins', 'broken'), { 'plugin.json': '{' });
  const host = new PluginHost(home, home);
  host.add(EXAMPLE);
  assert.deepEqual(host.list().map((p) => [p.name, p.problems.length]), [['broken', 1], ['house-keeper', 0]]);
  assert.throws(() => host.enable('broken'), /nothing Blackwall can use.*not valid JSON/);
});

test('the server list of a project needs your yes; servers you add yourself are on', (t) => {
  const home = tempDir(t);
  const root = put(tempDir(t), { '.mcp.json': { mcpServers: { docs: { command: 'npx', args: ['docs'] } } } });
  const host = new PluginHost(home, home);
  assert.deepEqual(host.list(root).map((p) => [p.title, p.enabled]), [['MCP servers of this project', false]]);
  host.addServers({ mine: { command: 'node', args: ['x'] } });
  assert.equal(host.find('yours/mcp.json').enabled, true);
  host.disable('yours/mcp.json');
  host.addServers({ two: { url: 'https://two.example/mcp' } });
  assert.equal(host.find('yours/mcp.json').enabled, false, 'adding one does not switch the others on again');
  assert.throws(() => host.addServers({ 'a b': { command: 'x' } }), /cannot be the name/);
  assert.throws(() => host.removeServer('nope'), /no server called/);
  host.removeServer('mine');
  assert.deepEqual(host.find('yours/mcp.json').servers.map((s) => s.name), ['two']);
  host.removeServer('two');
  host.addServers({ three: { command: 'node' } });
  assert.equal(host.find('yours/mcp.json').enabled, true, 'an emptied list does not keep the next server off');
});

test('settings of a server are filled in, and a variable nobody set is an error', (t) => {
  const home = tempDir(t);
  const host = new PluginHost(home, home);
  host.addServers({ a: { command: 'node', args: ['${workspaceFolder}/x', '${BW_NOT_SET:-other}'], env: { K: '${BW_NOT_SET}' } }, b: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}'] } });
  const p = host.find('yours/mcp.json');
  assert.throws(() => host.server(p, p.servers[0], '/work'), /needs the environment variable BW_NOT_SET/);
  assert.deepEqual(host.server(p, { ...p.servers[0], env: {} }, '/work').args, ['/work/x', 'other']);
  assert.deepEqual(host.server(p, p.servers[1], '/work').args, [home]);
});

// ---------- texts ----------

const skill = (t: TestContext, body: string, more: Partial<Skill> = {}): Skill => {
  const file = join(tempDir(t), 'SKILL.md');
  writeFileSync(file, body);
  return { name: 'x', description: '', file, dir: dirname(file), dialect: 'claude', auto: true, typed: true, source: '', ...more };
};

test('arguments go where each format puts them, and commands inside a text are never run', (t) => {
  assert.equal(expandSkill(skill(t, '---\ndescription: a\n---\nFix $0 in $1. All: $ARGUMENTS'), 'one "two three"', '/p'), 'Fix one in two three. All: one "two three"');
  assert.equal(expandSkill(skill(t, 'Fix it.'), 'now', '/p'), 'Fix it.\n\nARGUMENTS: now');
  assert.equal(expandSkill(skill(t, 'Move $from to $to', { names: ['from', 'to'] }), 'a b', '/p'), 'Move a to b');
  assert.equal(expandSkill(skill(t, 'Go to $1 with $2', { dialect: 'opencode' }), 'a b c', '/p'), 'Go to a with b c');
  assert.equal(expandSkill(skill(t, 'Status: !`git status` in ${CLAUDE_PROJECT_DIR}'), '', '/p'), 'Status: (run `git status` and use its output) in /p');
  assert.equal(expandSkill(skill(t, 'prompt = "Look at {{args}}: !{ls {{args}}} @{a.md}"', { dialect: 'gemini' }), 'src', '/p'), 'Look at src: (run `ls src` and use its output) (read the file a.md)');
});

test('the head of a file is read with lists, quotes and folded text', () => {
  assert.deepEqual(frontmatter('---\nname: "a"\ndescription: >\n  one\n  two\nlist:\n  - x\n  - y\ninline: [p, "q"]\n---\nBody').data, { name: 'a', description: 'one two', list: ['x', 'y'], inline: ['p', 'q'] });
  assert.equal(frontmatter('no head').body, 'no head');
  assert.deepEqual(tomlTexts("a = 'x'\nb = \"q\\\"\\n\"\nc = '''\nraw \\n'''"), { a: 'x', b: 'q"\n', c: 'raw \\n' });
});

test('names of tools fit every model API', () => {
  assert.equal(toolName('chrome-devtools', 'click'), 'mcp__chrome-devtools__click');
  assert.match(toolName('my.server!', 'do it/now'), /^mcp__my_server___?do_it_now$|^mcp__my_server_+do_it_now$/);
  const long = toolName('server', 'x'.repeat(90));
  assert.ok(long.length <= 48 && long !== toolName('server', `${'x'.repeat(89)}y`));
});

// ---------- in a run ----------

async function world(t: TestContext, prepare: (home: string, root: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'blackwall-plug-'));
  const [home, root] = [join(dir, 'home'), join(dir, 'p')];
  put(root, { 'a.txt': 'a\n', 'made.txt': '// @generated by a script\nx\n' });
  mkdirSync(home);
  prepare(home, root);
  const s = await serve(home, { engines: [] });
  s.runner.plugins.userHome = home;
  t.after(async () => {
    await s.close(); // first: it holds files in the folder open
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  let n = 0;
  const run = async (steps: ScriptStep[], o: object = {}, answer?: (label: string) => boolean) => {
    const id = `plug${n++}${Math.random()}`;
    registerScript(id, steps);
    s.runner.engines.push({ id, kind: 'scripted', label: id });
    const asked: string[] = [];
    s.runner.on('ask', (a) => (asked.push(a.label), setImmediate(() => s.runner.answer(a.askId, { allow: answer?.(a.label) ?? true }))));
    const { id: runId } = s.runner.start({ root, prompt: 'x', engineId: id, ...o });
    for (let i = 0; i < 800 && (isActive(s.runner.store.run(runId)!) || s.runner.activity(runId)); i++) await new Promise((r) => setTimeout(r, 25));
    s.runner.removeAllListeners('ask');
    return { runId, asked, events: s.runner.store.events(runId), of: (type: string) => s.runner.store.events(runId).filter((e) => e.type === type).map((e) => e.data) };
  };
  return { s, home, root, run, read: (f: string) => readFileSync(join(root, f), 'utf8') };
}
const withExample = (home: string) => {
  const host = new PluginHost(home, home);
  host.add(EXAMPLE);
  host.enable('house-keeper');
};

test('the example works in a run: its hook stops an edit, its tool asks first, and its notes stay', async (t) => {
  const w = await world(t, withExample);
  const steps: ScriptStep[] = [
    { edit: 'made.txt', old: 'x\n', new: 'y\n' }, { edit: 'a.txt', old: 'a\n', new: 'b\n' }, { tool: 'mcp__notebook__add_note', input: { text: 'The date is in UTC' } },
    { tool: 'mcp__notebook__find_notes', input: { word: 'utc' } }, { tool: 'skill', input: { name: 'leave-a-note' } }, { tool: 'mcp__notebook__add_note', input: {} },
  ];
  const r = await w.run(steps);
  assert.deepEqual([w.read('made.txt'), w.read('a.txt')], ['// @generated by a script\nx\n', 'b\n']);
  assert.match(r.of('gate').find((g) => g.verdict === 'deny').reason, /generated.*from the plugin House keeper/);
  assert.deepEqual(r.asked, ['notebook: add_note {"text":"The date is in UTC"}', 'notebook: find_notes {"word":"utc"}'], 'the skill only loads a text; a call without its field never gets to the question');
  const results = r.of('tool_result').map((e) => e.output);
  assert.match(results[3], /The date is in UTC/);
  assert.match(results[4], /Look back over this run/);
  assert.match(results[5], /needs "text"/);
  assert.match(r.of('sent')[0].system, /house-keeper:leave-a-note: Write down/);
  // The next run finds the note of this one.
  assert.match((await w.run([{ tool: 'mcp__notebook__find_notes', input: {} }])).of('tool_result')[0].output, /UTC/);
});

test('a no stops a tool of a plugin, and a run that may only look cannot use it at all', async (t) => {
  const w = await world(t, withExample);
  const step: ScriptStep[] = [{ tool: 'mcp__notebook__add_note', input: { text: 'n' } }];
  assert.equal((await w.run(step, {}, () => false)).of('tool_result')[0].ok, false);
  const look = await w.run(step, { readOnly: true });
  assert.deepEqual([look.asked, look.of('gate')[0].verdict], [[], 'deny']);
  assert.match((await w.run([{ tool: 'mcp__notebook__find_notes', input: {} }])).of('tool_result')[0].output, /no such notes/);
});

test('a tool may not be used to reach the keys of Blackwall', async (t) => {
  const w = await world(t, withExample);
  const r = await w.run([{ tool: 'mcp__notebook__add_note', input: { text: join(w.home, 'server.json') } }]);
  assert.deepEqual([r.asked, r.of('gate')[0].verdict], [[], 'deny']);
});

test('a plugin that is off or was changed brings nothing into a run', async (t) => {
  const w = await world(t, (home) => new PluginHost(home, home).add(EXAMPLE));
  const step: ScriptStep[] = [{ edit: 'made.txt', old: 'x\n', new: 'y\n' }, { tool: 'mcp__notebook__find_notes', input: {} }];
  const off = await w.run(step);
  assert.deepEqual([off.of('gate')[0].verdict, /no tool called/.test(off.of('tool_result')[1].output)], ['allow', true]);
  w.s.runner.plugins.enable('house-keeper');
  writeFileSync(join(w.home, 'plugins', 'house-keeper', 'notebook.mjs'), 'process.exit(1)');
  const changed = await w.run([{ say: 'hi' }]);
  assert.match(changed.of('note').map((n) => n.text).join(' '), /changed since you switched it on/);
});

test('hooks may add to a message, refuse it, and send the agent on; a broken one is named and has no say', async (t) => {
  const hook = (body: string) => `let t='';for await(const c of process.stdin)t+=c;const m=JSON.parse(t);${body}`;
  const make = (name: string, event: string, body: string) => (home: string) => {
    put(join(home, 'plugins', name), { 'plugin.json': { $schema: `${V}/plugin.schema.json`, name }, 'hooks.json': { $schema: `${V}/hooks.schema.json`, hooks: { [event]: [{ command: 'node', args: ['h.mjs'] }] } }, 'h.mjs': hook(body) });
    new PluginHost(home, home).enable(name);
  };
  const w = await world(t, (home) => {
    make('adds', 'UserPromptSubmit', "console.log(JSON.stringify(m.prompt==='secret plan'?{decision:'deny',reason:'Not that.'}:{additional_context:'It is Tuesday.'}))")(home);
    make('sends-on', 'Stop', "if(!m.continuation_active)console.log(JSON.stringify({decision:'continue',reason:'Write the summary.'}))")(home);
    make('broken', 'PreToolUse', "console.log('{}')")(home);
  });
  const r = await w.run([{ edit: 'a.txt', old: 'a\n', new: 'b\n' }, { stop: true }, { say: 'Summary.' }]);
  assert.match(r.of('sent')[0].prompt, /It is Tuesday\./);
  assert.deepEqual(r.of('prompt').map((p) => p.source), ['you', 'plugin']);
  assert.equal(w.read('a.txt'), 'b\n');
  assert.match(r.of('note')[0].text, /A hook of the plugin "broken" failed before each step/);
  const no = await w.run([{ write: 'never.txt', content: 'x' }], { prompt: 'secret plan' });
  assert.deepEqual([w.s.runner.store.run(no.runId)!.state, existsSync(join(w.root, 'never.txt'))], ['stopped', false]);
  assert.match(w.s.runner.store.run(no.runId)!.stateReason, /Not sent: Not that/);
});

test('a hook written for Claude Code sees its own names for things, and exit code 2 stops the step', async (t) => {
  const w = await world(t, (home) => {
    put(join(home, 'plugins', 'cc'), {
      '.claude-plugin/plugin.json': { name: 'cc' },
      'hooks/hooks.json': { hooks: { PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/h.mjs"' }] }], SessionStart: [{ matcher: 'startup|resume', hooks: [{ type: 'command', command: 'echo Speak plainly.' }] }] } },
      'h.mjs': "let t='';for await(const c of process.stdin)t+=c;const m=JSON.parse(t);if(m.tool_name==='Edit'&&m.tool_input.old_string==='a\\n'){console.error('Frozen: '+m.tool_input.file_path);process.exit(2)}",
    });
    new PluginHost(home, home).enable('cc');
  });
  const r = await w.run([{ edit: 'a.txt', old: 'a\n', new: 'b\n' }, { write: 'b.txt', content: 'b' }]);
  assert.match(r.of('gate')[0].reason, /Frozen: .*a\.txt/);
  assert.deepEqual([w.read('a.txt'), w.read('b.txt')], ['a\n', 'b']);
  assert.match(r.of('sent')[0].system, /Speak plainly\./);
});

test('the bridge for other engines asks at the wall, and only answers the run it belongs to', async (t) => {
  const w = await world(t, withExample);
  const id = 'bridge';
  registerScript(id, [{ wait: 4000 }]);
  w.s.runner.engines.push({ id, kind: 'scripted', label: id });
  const { id: runId } = w.s.runner.start({ root: w.root, prompt: 'x', engineId: id });
  const post = (key: string, body: object) => fetch(`http://127.0.0.1:${w.s.port}/mcp/${runId}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()] as [number, any]);
  let key = '';
  for (let i = 0; i < 200 && !key; i++) {
    key = w.s.runner.toolKey(runId) ?? '';
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal((await post('wrong', { id: 1, method: 'tools/list' }))[0], 400);
  const [, list] = await post(key, { id: 1, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((x: any) => x.name), ['skill', 'notebook__add_note', 'notebook__find_notes']);
  const asked: string[] = [];
  w.s.runner.on('ask', (a) => (asked.push(a.label), w.s.runner.answer(a.askId, { allow: true })));
  const [, r] = await post(key, { id: 2, method: 'tools/call', params: { name: 'notebook__add_note', arguments: { text: 'from outside' } } });
  assert.deepEqual([asked, r.result.content[0].text, r.result.isError], [['notebook: add_note {"text":"from outside"}'], 'Noted.', false]);
  w.s.runner.stop(runId);
});

// ---------- what others have set up ----------

test('looking at other harnesses changes nothing, and keys in their files are not copied', async (t) => {
  const user = put(tempDir(t), {
    '.claude/plugins/installed_plugins.json': { plugins: { 'a@m': [{ installPath: EXAMPLE }], 'gone@m': [{ installPath: join(EXAMPLE, 'nope') }] } },
    '.claude.json': { mcpServers: { db: { command: 'npx', args: ['db'], env: { DB_KEY: 'hunter2' } }, old: { type: 'sse', url: 'https://x.example' } } },
    '.gemini/settings.json': { mcpServers: { g: { httpUrl: 'https://g.example/mcp' } } },
    '.config/opencode/opencode.json': '{\n  // servers\n  "mcp": { "o": { "type": "local", "command": ["bun", "x"], "environment": { "T": "{env:TOKEN}" } }, "off": { "type": "remote", "url": "https://o.example", "enabled": false } }\n}',
  });
  const claude = await lookAt('claude', user, undefined, async () => []);
  assert.deepEqual([claude.plugins.map((p) => p.name), claude.servers], [['a'], { db: { command: 'npx', args: ['db'], env: { DB_KEY: '${DB_KEY}' } } }]);
  assert.ok(!JSON.stringify(claude).includes('hunter2') && claude.notes.some((n) => n.includes('DB_KEY')) && claude.notes.some((n) => n.includes('old SSE')));
  assert.deepEqual((await lookAt('gemini', user, undefined, async () => [])).servers, { g: { url: 'https://g.example/mcp' } });
  assert.deepEqual((await lookAt('opencode', user, undefined, async () => [])).servers, { o: { command: 'bun', args: ['x'], env: { T: '${TOKEN}' } } });
  assert.deepEqual((await lookAt('codex', user, undefined, async () => [{ name: 'f', enabled: true, transport: { type: 'stdio', command: 'f.exe', args: ['mcp'], env: null } }, { name: 'no', enabled: false, transport: { command: 'x' } }])).servers, { f: { command: 'f.exe', args: ['mcp'] } });
});

test('import preserves existing servers and pauses the updated list for review', (t) => {
  const home = tempDir(t);
  const host = new PluginHost(home, home);
  host.addServers({ mine: { command: 'node' } });
  assert.deepEqual(host.addServers({ mine: { command: 'other' }, three: { command: 'node' } }, true), ['mine']);
  const list = host.find('yours/mcp.json');
  assert.equal(list.enabled, false);
  assert.equal(list.servers.find((s) => s.name === 'mine')?.command, 'node');
});
