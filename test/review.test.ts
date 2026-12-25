import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hunksFor } from '../src/diff.ts';
import { reviewHunks } from '../src/review.ts';
import type { Hunk, Tamper } from '../src/types.ts';

const change = (path: string, before: string | undefined, after: string | undefined): Hunk[] =>
  hunksFor({ path, kind: before === undefined ? 'add' : after === undefined ? 'delete' : 'modify', ...(before !== undefined && { before: 'a' }), ...(after !== undefined && { after: 'b' }) }, before === undefined ? undefined : Buffer.from(before), after === undefined ? undefined : Buffer.from(after));
const review = (hunks: Hunk[], tamper: Tamper[] = [], seen = new Set<string>()) => reviewHunks(hunks, { seen, stepOf: (h) => (h.path === 'src/a.ts' ? 4 : undefined), tamper });

test('riskiest first, noise last', () => {
  const out = review(
    [change('package-lock.json', '1\n', '2\n'), change('README.md', 'a\n', 'b\n'), change('src/a.ts', 'a\n', 'b\n'), change('src/auth/login.ts', 'a\n', 'b\n'), change('src/b.ts', 'if (a) {\nb\n}\n', 'if (a) {\n  b\n}\n'), change('test/a.test.ts', 'expect(1)\n', '\n')].flat(),
    [{ path: 'test/a.test.ts', line: 1, kind: 'assertion-removed', text: '' }],
  );
  assert.deepEqual(out.map((h) => h.path), ['test/a.test.ts', 'src/auth/login.ts', 'src/a.ts', 'README.md', 'package-lock.json', 'src/b.ts']);
  assert.ok(out[0].tags.includes('weakened test'));
  assert.ok(out[1].tags.includes('touches sign-in'));
  assert.deepEqual(out.map((h) => h.noise), [false, false, false, false, true, true]);
  assert.equal(out[2].step, 4);
  assert.ok(!('step' in out[1]));
  assert.ok(out.every((h) => h.risk >= 0 && h.risk <= 100));
});

test('indentation is never noise in Python', () => assert.equal(review(change('a.py', 'if a:\n    b()\nc()\n', 'if a:\n    b()\n    c()\n'))[0].noise, false));

test('a tamper finding is never folded, and only marks its own hunk', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `l${i}`);
  const now = lines.with(1, 'x').with(35, 'y');
  const hunks = change('test/a.test.ts', lines.join('\n'), now.join('\n'));
  assert.equal(hunks.length, 2);
  const out = review(hunks, [{ path: 'test/a.test.ts', line: 36, kind: 'skip-added', text: '' }]);
  assert.deepEqual(out.map((h) => h.tags.includes('weakened test')), [true, false]);
  assert.ok(out[0].newStart > 20);
  assert.equal(review(change('a.test.js.snap', 'a\n', 'b\n'), [{ path: 'a.test.js.snap', line: 1, kind: 'check-changed', text: '' }])[0].noise, false);
});

test('seen, deletions and dependencies', () => {
  const [h] = change('package.json', '{\n}\n', '{\n  "left-pad": "^1.0.0"\n}\n');
  const [out] = review([h], [], new Set([h.id]));
  assert.ok(out.seen && out.tags.includes('changes dependencies'));
  assert.ok(review(change('src/x.ts', 'a\n', undefined))[0].tags.includes('deletes a file'));
});
