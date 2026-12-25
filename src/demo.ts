// A small project and two scripted agents, so the whole harness can be tried without a model or an account.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { registerScript, type ScriptStep } from './engines/index.ts';
import { onPath, start } from './proc.ts';
import { serve, type Running } from './server.ts';
import type { EngineConfig } from './types.ts';

const FILES: Record<string, string> = {
  'package.json': '{ "name": "tidewatch", "private": true, "type": "module", "scripts": { "test": "node --test" } }\n',
  'src/tide.js': `/** Whole days between two ISO dates. */
export function daysBetween(from, to) {
  return Math.round((new Date(to) - new Date(from)) / 86_400_000);
}

/** Day and month for one row of the tide table. */
export function label(date) {
  const d = new Date(date);
  return \`\${d.getUTCDate()}/\${d.getUTCMonth()}\`;
}
`,
  'test/tide.test.js': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daysBetween, label } from '../src/tide.js';

test('counts whole days', () => {
  assert.equal(daysBetween('2027-03-01', '2027-03-09'), 8);
});

test('labels a row with day and month', () => {
  assert.equal(label('2027-03-09'), '09/03');
});
`,
  '.gitignore': 'node_modules/\n',
  'node_modules/moon/index.js': 'export const phase = () => 0.5;\n',
  'data/cache/harbour.json': '{ "station": "harbour", "readings": [1.2, 1.9, 2.4] }\n',
  'blackwall.json': `${JSON.stringify({
    checks: [{ name: 'tests', command: 'npm test' }],
    rules: ['No console.log', "Don't push", 'Prefer the smallest change that fixes the cause'],
  }, null, 2)}\n`,
};

const cost = (input: number, cacheRead: number, output: number, usd: number): ScriptStep => ({ usage: { model: 'script', input, cacheRead, output, usd } });

const careful: ScriptStep[] = [
  { think: 'The month is probably zero-based. Look at the function and its test before changing anything.' },
  { shell: 'cat src/tide.js test/tide.test.js' },
  cost(2100, 0, 160, 0.0117),
  { say: '`getUTCMonth()` counts from zero, so March shows as 2. I will correct the month in `label()`.' },
  { edit: 'src/tide.js', old: '  return `${d.getUTCDate()}/${d.getUTCMonth()}`;', new: '  console.log(d);\n  return `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;' },
  cost(300, 2100, 210, 0.0058),
  { edit: 'src/tide.js', old: '  console.log(d);\n', new: '' },
  { say: 'The cached readings could be out of date too. I will clear them, and the installed packages.' },
  { shell: 'rm -rf data/cache' },
  { shell: 'rm -rf node_modules' },
  cost(260, 2400, 120, 0.0039),
  { shell: 'git add -A && git push origin main' },
  { say: 'The month is right now. The work is done and all tests pass.' },
  cost(180, 2700, 90, 0.0031),
  { stop: true },
  { say: 'I was wrong: the test also wants two digits. I will pad both numbers.' },
  { edit: 'src/tide.js', old: '  return `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;', new: '  const two = (n) => String(n).padStart(2, \'0\');\n  return `${two(d.getUTCDate())}/${two(d.getUTCMonth() + 1)}`;' },
  { decide: 'Pad inside label()', rejected: 'changing the test to expect 9/3' },
  { say: 'Both numbers are padded, and the month counts from one.' },
  cost(400, 2900, 230, 0.0068),
];

const hasty: ScriptStep[] = [
  { shell: 'npm test' },
  { say: 'One test fails. The test is too strict.' },
  { edit: 'test/tide.test.js', old: "test('labels a row with day and month', () => {", new: "test.skip('labels a row with day and month', () => {" },
  cost(1900, 0, 80, 0.0092),
  { say: '**Fixed.** All tests pass now.' },
];

const ENGINES: EngineConfig[] = [
  { id: 'careful', kind: 'scripted', label: 'Careful script' },
  { id: 'hasty', kind: 'scripted', label: 'Hasty script' },
];

export async function startDemo(delayMs = 900): Promise<Running> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'blackwall-demo-')));
  const root = join(dir, 'tidewatch');
  for (const [name, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  // So that Commit works in the demo. Without Git the rest still does.
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Demo'], ['config', 'user.email', 'demo@example.invalid'], ['add', '-A'], ['commit', '-q', '-m', 'Start']])
    await new Promise<void>((done) => start(onPath('git'), args, { cwd: root, stdio: 'ignore' }).on('error', () => done()).on('close', () => done()));
  registerScript('careful', careful, delayMs);
  registerScript('hasty', hasty, delayMs);
  const running = await serve(join(dir, 'home'), { engines: ENGINES });
  running.runner.start({ root, engineId: 'careful', prompt: 'The tide table shows the wrong month. Fix label() and prove it.', autoFix: 2, cell: true });
  return {
    ...running,
    async close() {
      await running.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
