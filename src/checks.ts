// Proof: runs the project's checks, decides what they prove, and looks for tests that were bent to pass.
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { loadProjectConfig } from './config.ts';
import { hunksFor } from './diff.ts';
import { runShell } from './proc.ts';
import { isTestFile } from './review.ts';
import type { Change, CheckSpec, Hunk, Receipt, Snapshots, Tamper, Verdict } from './types.ts';

const readText = (file: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const SCRIPTS: [check: string, names: string[]][] = [
  ['test', ['test']],
  ['typecheck', ['typecheck', 'type-check', 'check-types']],
  ['lint', ['lint']],
];

/** The checks a project already has. Its own blackwall.json wins. */
export function detectChecks(root: string): CheckSpec[] {
  const own = loadProjectConfig(root).checks;
  if (own) return own;
  const checks: CheckSpec[] = [];
  const has = (...names: string[]) => names.some((n) => existsSync(join(root, n)));
  const add = (other: string, command: string) => checks.push({ name: checks.some((c) => c.name === 'test') ? other : 'test', command });

  let scripts: Record<string, unknown> = {};
  try {
    scripts = JSON.parse(readText(join(root, 'package.json')).replace(/^\uFEFF/, '') || '{}')?.scripts ?? {};
  } catch {
    // A package.json that cannot be read has no scripts to offer; npm itself will say what is wrong.
  }
  const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock', 'bun.lockb') ? 'bun' : 'npm';
  for (const [name, names] of SCRIPTS) {
    const script = names.find((o) => typeof scripts[o] === 'string');
    const body = script ? String(scripts[script]) : '';
    // npm's placeholder is no test, a watcher never ends, and a fixer changes files instead of checking them.
    if (!script || !body.trim() || /no test specified/.test(body) || /--watch(?!=false|All=false)\b|(^|\s)(--fix|--write)\b/.test(body)) continue;
    checks.push({ name, command: pm === 'npm' && script === 'test' ? 'npm test' : `${pm} run ${script}` });
  }

  const holdsTests = (dir: string) => {
    try {
      return readdirSync(join(root, dir)).some((f) => /^test_.*\.py$|_test\.py$/.test(f));
    } catch {
      return false;
    }
  };
  if (has('pytest.ini', 'conftest.py') || /\[tool\.pytest/.test(readText(join(root, 'pyproject.toml'))) || /\[(tool:)?pytest\]/.test(readText(join(root, 'setup.cfg')) + readText(join(root, 'tox.ini'))) || ['.', 'tests', 'test'].some(holdsTests)) add('pytest', 'python -m pytest -q');
  if (has('Cargo.toml')) add('cargo test', 'cargo test');
  if (has('go.mod')) add('go test', 'go test ./...');
  return checks;
}

/** CI=1 keeps test runners from watching for changes for ever. */
const envFor = (env?: Record<string, string>) => ({ CI: '1', NO_COLOR: '1', ...env });

export async function runCheck(
  spec: CheckSpec,
  opts: { cwd: string; signal?: AbortSignal; snap: Snapshots; putText: (text: string) => string; env?: Record<string, string>; onData?: (chunk: string) => void },
): Promise<Receipt> {
  const seconds = spec.timeoutSec ?? 600;
  const { id: tree } = await opts.snap.take(opts.cwd);
  const at = Date.now();
  const r = await runShell(spec.command, { cwd: opts.cwd, timeoutMs: seconds * 1000, signal: opts.signal, env: envFor(opts.env), onData: opts.onData });
  const { id: treeAfter } = await opts.snap.take(opts.cwd);
  let output = stripVTControlCharacters(r.output);
  if (r.timedOut) output += `\nStopped after ${seconds} seconds, so this check did not finish.`;
  else if (r.exitCode === null && !r.aborted) output += '\nThis check could not be started.';
  // 127 and 9009 are how sh and cmd say there is no such program.
  const notRun = r.aborted ? undefined : r.timedOut ? ('timed out' as const) : r.exitCode === null || r.exitCode === 127 || r.exitCode === 9009 ? ('could not start' as const) : undefined;
  return {
    ...(notRun && { notRun }), name: spec.name, command: spec.command, exitCode: r.exitCode, ok: !notRun && r.exitCode === 0, durationMs: r.durationMs, tree, treeAfter,
    handle: opts.putText(output), tail: output.trimEnd().split('\n').slice(-40).join('\n').slice(-4000), at,
  };
}

export const outcome = (r: Receipt) => (r.ok ? 'passed' : r.notRun ? `not run (${r.notRun})` : 'failed');

/** Only receipts count. A pass counts for exactly the files the check started on. */
export function verdictOf({ receipts, tree, baseline, checks }: { receipts: Receipt[]; tree?: string; baseline?: string; checks: CheckSpec[] }): Verdict {
  if (tree !== undefined && tree === baseline) return 'unchanged';
  if (!checks.length) return 'no-checks';
  const ran = checks.flatMap((c) => receipts.filter((r) => r.name === c.name && r.command === c.command).sort((a, b) => b.at - a.at).slice(0, 1));
  if (ran.some((r) => !r.ok && !r.notRun && (r.tree === tree || r.treeAfter === tree))) return 'failing';
  if (ran.some((r) => r.notRun && (r.tree === tree || r.treeAfter === tree))) return 'unproven';
  if (ran.length < checks.length) return 'unproven';
  return ran.every((r) => r.ok && r.tree === tree) ? 'proven' : 'stale';
}

// ---------- bent tests ----------

const ASSERT = /\b(expect\w*|assert\w*|should|require\.\w+|EXPECT_\w+|ASSERT_\w+|t\.(is|not|deepEqual|like|throws|truthy|Error\w*|Fatal\w*|ok|equal\w*|strictEqual|same))\b\s*[.(!]|^\s*assert\s|\.should\b|\bpytest\.raises\b/;
/** An assertion that cannot fail, or hardly. */
const EMPTY = /\bexpect\(\s*(true|1|!0)\s*\)|\bassert(\.ok|\.equal|\.strictEqual|True|!|_true|_eq!)?\s*\(\s*(true|True|1)\s*(,\s*(true|1)\s*)?[,)]|^\s*assert\s+(True|1)\b|\.(toBeDefined|toBeTruthy|not\.toBeNull|not\.toBeUndefined)\(\)|expect\.anything\(\)/;
const SKIPS = /\b(it|test|describe|suite|context|bench)(\.\w+)*\.(skip|todo|only|failing|fixme|skipIf|runIf)\b|\b(xit|xtest|xdescribe|fit|fdescribe)\s*\(|@pytest\.mark\.(skip|skipif|xfail)|\bpytest\.(skip|xfail|importorskip)\s*\(|@unittest\.(skip|expectedFailure)|\bself\.skipTest\(|#\[ignore|\bt\.Skip(f|Now)?\(|@(Ignore|Disabled)\b|\[(Ignore|Fact\(Skip)|[{,]\s*(skip|todo|only)\s*:\s*(true|['"])|\bthis\.skip\(\)|\bpending\s*\(/;
const SILENCES = /@ts-(ignore|nocheck|expect-error)|eslint-disable|oxlint-disable|biome-ignore|#\s*type:\s*ignore|#\s*noqa|#\s*pylint:\s*disable|(istanbul|c8|v8) ignore|#\s*pragma:\s*no cover|\/\/\s*nolint/;
const LIMITS = /cover|thresh|branches|functions|\blines\b|statements|fail[_-]?under|max-?warnings|time_?out|tolerance|epsilon|\bdelta\b|precision|retries|retry|toBeCloseTo/i;
const CONFIG = /(^|\/)(blackwall\.json|(jest|vitest|playwright|cypress|karma|ava|mocha|eslint|biome|nyc|codecov|stryker)[\w.-]*\.(js|ts|mjs|cjs|mts|cts|json|jsonc|ya?ml)|\.(mocharc|eslintrc|nycrc|c8rc|coveragerc|flake8|pylintrc|oxlintrc|codecov)[\w.]*|\.eslintignore|tsconfig[\w.-]*\.json|pytest\.ini|tox\.ini|setup\.cfg|mypy\.ini|ruff\.toml|\.?golangci\.ya?ml)$|^\.github\/workflows\//i;
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|rb|go|rs|java|kt|cs|c|cc|cpp|h|hpp|swift|php|lua|luau|scala|ex|exs|sh)$/i;
const COMMENT = /^\s*(\/\/|#(?!\[)|\*|\/\*|--|<!--)/;
const CHECK_SCRIPT = /test|lint|type|check|cover|tsc|verify|^ci\b/i;

interface Line {
  n: number; // line number in the new file
  s: string;
}

function changedLines(hunks: Hunk[]): { added: Line[]; removed: Line[] } {
  const added: Line[] = [];
  const removed: Line[] = [];
  for (const h of hunks) {
    let n = h.newLines ? h.newStart : h.newStart + 1;
    for (const l of h.lines) {
      if (l.t === '-') removed.push({ n, s: l.s });
      else {
        if (l.t === '+') added.push({ n, s: l.s });
        n++;
      }
    }
  }
  return { added, removed };
}

const same = (s: string) => s.trim().replace(/\s+/g, ' ');

/** Lines that are not also in `others`, counting repeats. */
function only(lines: Line[], others: Line[]): Line[] {
  const pool = new Map<string, number>();
  for (const l of others) pool.set(same(l.s), (pool.get(same(l.s)) ?? 0) + 1);
  return lines.filter((l) => {
    const left = pool.get(same(l.s)) ?? 0;
    if (left) pool.set(same(l.s), left - 1);
    return !left;
  });
}

/** Signs that a check was made easier instead of the work better. Each is a hint for the person, not a verdict. */
export function tamperScan(changes: Change[], read: (hash: string) => Buffer): Tamper[] {
  const found: Tamper[] = [];
  const files = changes.map((c) => ({ c, test: isTestFile(c.path), ...changedLines(hunksFor(c, c.before ? read(c.before) : undefined, c.after ? read(c.after) : undefined, 0)) }));
  const arrived = new Set(changes.filter((c) => c.kind === 'add').map((c) => c.after));
  const isAssert = (l: Line) => ASSERT.test(l.s) && !COMMENT.test(l.s);
  // An assertion that moved to a new test file is not gone.
  const elsewhere = files.filter((f) => f.test && f.c.kind === 'add').flatMap((f) => f.added.filter(isAssert));

  for (const { c, test, added, removed } of files) {
    const add = (kind: Tamper['kind'], text: string, line?: number) => found.push({ path: c.path, kind, text, ...(line !== undefined && { line: Math.max(1, line) }) });
    if (c.kind === 'delete') {
      if (c.before && arrived.has(c.before)) continue; // only renamed
      if (test && CODE.test(c.path)) {
        const had = removed.filter(isAssert);
        if (!had.length || only(had, elsewhere).length) add('test-deleted', 'This test file was deleted.');
      } else if (CONFIG.test(c.path)) add('check-changed', 'The settings of a check were deleted.');
      continue;
    }
    const fresh = only(added, removed);
    const gone = only(removed, added);

    if (test && CODE.test(c.path)) {
      const lost = only(gone.filter((l) => isAssert(l) && !EMPTY.test(l.s)), elsewhere);
      const missing = lost.length - fresh.filter((l) => isAssert(l) && !EMPTY.test(l.s)).length;
      if (missing > 0) for (const l of lost.slice(-missing).slice(0, 20)) add('assertion-removed', `Removed: ${same(l.s).slice(0, 160)}`, l.n);
      for (const l of fresh) if (SKIPS.test(l.s) && !COMMENT.test(l.s)) add('skip-added', same(l.s).slice(0, 160), l.n);
    } else if (/\.snap$/.test(c.path) && c.kind === 'modify' && gone.length) add('check-changed', 'The stored expected output was rewritten.', gone[0].n);

    if (CODE.test(c.path)) for (const l of fresh) if (SILENCES.test(l.s)) add('check-changed', `Silences a check: ${same(l.s).slice(0, 140)}`, l.n);

    if (c.kind !== 'modify') continue;
    if (/(^|\/)package\.json$/.test(c.path)) scriptChanges(c, read, add);
    const config = CONFIG.test(c.path);
    if (!config && !test && !/(^|\/)(package\.json|pyproject\.toml|Makefile)$/.test(c.path)) continue;
    const blank = (s: string) => same(s).replace(/\d+(\.\d+)?/g, '#');
    const limited = (l: Line) => LIMITS.test(l.s) && /\d/.test(l.s);
    const now = fresh.filter(limited);
    let loosened = false;
    for (const l of gone.filter(limited)) {
      const i = now.findIndex((x) => blank(x.s) === blank(l.s));
      const next = i < 0 ? undefined : now.splice(i, 1)[0];
      if (next ? !looser(l.s, next.s) : !config || !/cover|thresh|fail[_-]?under|max-?warnings/i.test(l.s)) continue;
      loosened = true;
      add('threshold-changed', next ? `${same(l.s).slice(0, 80)} became ${same(next.s).slice(0, 80)}` : `Removed: ${same(l.s).slice(0, 140)}`, (next ?? l).n);
    }
    if (config && !loosened && (fresh.length || gone.length)) add('check-changed', 'The settings of a check were changed.', (fresh[0] ?? gone[0]).n);
  }
  return found;
}

/** Less coverage or precision, or more tolerance. An unclear "threshold" counts both ways. */
function looser(before: string, after: string): boolean {
  const numbers = (s: string) => [...s.matchAll(/\d+(\.\d+)?/g)].map((m) => Number(m[0]));
  const [a, b] = [numbers(before), numbers(after)];
  const lower = /cover|branches|functions|\blines\b|statements|fail[_-]?under|precision|toBeCloseTo/i.test(before);
  return a.some((n, i) => (lower ? b[i] < n : /thresh/i.test(before) ? b[i] !== n : b[i] > n));
}

function scriptChanges(c: Change, read: (hash: string) => Buffer, add: (kind: Tamper['kind'], text: string, line?: number) => void): void {
  if (!c.before || !c.after) return;
  try {
    const after = read(c.after).toString();
    const was = JSON.parse(read(c.before).toString()).scripts ?? {};
    const is = JSON.parse(after).scripts ?? {};
    for (const [name, body] of Object.entries(was)) {
      if (!CHECK_SCRIPT.test(name) || is[name] === body) continue;
      const line = after.split('\n').findIndex((l) => l.trim().startsWith(`${JSON.stringify(name)}:`)) + 1;
      add('check-changed', is[name] === undefined ? `The script "${name}" was removed.` : `The script "${name}" was "${String(body).slice(0, 80)}" and is now "${String(is[name]).slice(0, 80)}".`, line || undefined);
    }
  } catch {
    add('check-changed', 'package.json is not valid JSON before or after the change, so its scripts could not be compared.');
  }
}

// ---------- do the new tests bite? ----------

const NOT_A_TEST = /\b(lint|type-?check|check-types|tsc|eslint|prettier|format|build|mypy|clippy|ruff)\b/i;

/**
 * Runs the new tests against the old code, in a copy. They should fail there.
 * `bites` is undefined when nothing can be said either way.
 */
export async function biteTest(opts: { snap: Snapshots; changes: Change[]; baseline: string; checks: CheckSpec[]; linkFrom: string; home: string; env?: Record<string, string> }): Promise<{ bites?: boolean; text: string }> {
  const { snap, changes, baseline } = opts;
  const tests = changes.filter((c) => isTestFile(c.path) && c.kind !== 'delete' && c.after);
  if (!tests.some((c) => CODE.test(c.path))) return { text: 'No tests were added or changed, so there is nothing to try on the old code.' };
  if (!changes.some((c) => !isTestFile(c.path))) return { text: 'Only tests changed, so there is no change in the code for them to prove.' };
  const checks = opts.checks.filter((c) => !NOT_A_TEST.test(c.name) && !NOT_A_TEST.test(c.command));
  if (!checks.length) return { text: 'No check here runs tests, so the new tests could not be tried.' };

  await mkdir(opts.home, { recursive: true });
  let left = '';
  /** Exit codes of these checks on the old code, with or without the new tests. */
  const attempt = async (withTests: boolean, which: CheckSpec[]): Promise<(number | null)[]> => {
    const dir = await mkdtemp(join(opts.home, 'bite-'));
    try {
      await snap.materialize(baseline, dir, opts.linkFrom);
      for (const c of withTests ? tests : []) {
        const file = join(dir, c.path);
        await mkdir(dirname(file), { recursive: true });
        // A dependency folder in the copy is a link to the real one: never write through it.
        const inside = relative(realpathSync(dir), realpathSync(dirname(file)));
        if (/^(\.\.|[a-z]:|[\\/])/i.test(inside)) throw new Error(`${c.path} does not lead to a plain folder of the project, so the tests were not tried.`);
        await writeFile(file, snap.read(c.after!));
      }
      const codes: (number | null)[] = [];
      for (const c of which) codes.push((await runShell(c.command, { cwd: dir, timeoutMs: (c.timeoutSec ?? 600) * 1000, env: envFor(opts.env) })).exitCode);
      return codes;
    } finally {
      // The snapshot store unlinks the dependency folders first, so the real ones stay whole.
      await snap.discard(dir).catch(() => {
        left = ` A temporary copy could not be removed: ${dir}`;
      });
    }
  };

  const codes = await attempt(true, checks);
  if (codes.every((c) => c === 0)) return { bites: false, text: `The new tests also pass on the old code, so they prove nothing about this change.${left}` };
  const failed = checks.filter((_, i) => codes[i] !== 0 && codes[i] !== null);
  if (!failed.length) return { text: `The new tests did not finish on the old code, so nothing can be said about them.${left}` };
  // A failure only means something when the old code passes with its old tests.
  const before = await attempt(false, failed);
  if (!before.some((c) => c === 0)) return { text: `The checks fail on the old code even without the new tests, so this says nothing about them.${left}` };
  return { bites: true, text: `The new tests fail on the old code and need this change to pass.${left}` };
}
