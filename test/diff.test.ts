import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hunksFor, isBinary, merge3, reverseHunk, unified } from '../src/diff.ts';

const hunks = (a: string, b: string, context?: number) =>
  hunksFor({ path: 'f.txt', kind: 'modify', before: 'x', after: 'y' }, Buffer.from(a), Buffer.from(b), context);
const numbered = (n: number, end = '\n') => Array.from({ length: n }, (_, i) => `line ${i}${end}`);

test('hunks carry the right lines and positions', () => {
  const a = numbered(30);
  const b = [...a];
  b[2] = 'changed\n';
  b.splice(20, 1);
  const h = hunks(a.join(''), b.join(''));
  assert.equal(h.length, 2);
  assert.deepEqual([h[0].oldStart, h[0].oldLines, h[0].newStart, h[0].newLines], [1, 6, 1, 6]);
  assert.deepEqual([h[1].oldStart, h[1].oldLines, h[1].newStart, h[1].newLines], [18, 7, 18, 6]);
  assert.match(unified(h), /^--- a\/f\.txt\n\+\+\+ b\/f\.txt\n@@ -1,6 \+1,6 @@\n line 0\n line 1\n-line 2\n\+changed\n/);
});

test('ids stay when the hunk only moves, and equal edits differ', () => {
  const a = numbered(40).join('');
  const one = hunks(a, a.replace('line 30\n', 'new\n'))[0];
  const moved = hunks(a, `top\n${a.replace('line 30\n', 'new\n')}`)[1];
  assert.equal(moved.id, one.id);
  const twin = hunks('a\n' + a + 'a\n', 'b\n' + a + 'b\n');
  assert.equal(new Set(twin.map((h) => h.id)).size, 2);
});

test('added, deleted, empty, binary and unstored files', () => {
  const add = hunksFor({ path: 'n', kind: 'add', after: 'y' }, undefined, Buffer.from('a\nb'));
  assert.deepEqual([add[0].oldStart, add[0].oldLines, add[0].newStart, add[0].newLines], [0, 0, 1, 2]);
  assert.match(unified(add), /^--- \/dev\/null\n.*\n.*\n\+a\n\+b\n\\ No newline at end of file\n$/);
  assert.equal(reverseHunk('a\nb', add[0]), '');
  const del = hunksFor({ path: 'n', kind: 'delete', before: 'x' }, Buffer.from('a\r\nb'), undefined);
  assert.equal(reverseHunk('', del[0]), 'a\r\nb');
  assert.deepEqual(hunksFor({ path: 'n', kind: 'add', after: 'y' }, undefined, Buffer.alloc(0)), []);
  assert.deepEqual(hunksFor({ path: 'n', kind: 'modify', before: 'x' }, Buffer.from('a'), undefined), []);
  assert.deepEqual(hunksFor({ path: 'n', kind: 'modify' }, Buffer.from([0, 1]), Buffer.from('a')), []);
  assert.ok(isBinary(Buffer.from([0xff, 0xfe])) && isBinary(Buffer.from('a\0')) && !isBinary(Buffer.from('\u00e9')));
});

test('reversing keeps CRLF, mixed endings and a missing last newline', () => {
  for (const [a, b] of [
    ['a\r\nb\r\nc\r\n', 'a\r\nX\r\nc\r\n'],
    ['a\r\nb\nc\r\n', 'a\r\nc\r\n'],
    ['a\nb', 'a\nb\n'],
    ['a\nb\n', 'a\nb'],
    ['a\r\nb\r\n', 'a\nb\n'],
    ['a\r\nb', 'z'],
    ['\ufeffa\nb\n', '\ufeffa\nc\n'],
  ])
    assert.equal(reverseHunk(b, hunks(a, b)[0]), a, JSON.stringify([a, b]));
});

test('a hunk is found again after a shift, and refused when changed or ambiguous', () => {
  const a = numbered(20).join('');
  const b = a.replace('line 10\n', 'agent\n');
  const [h] = hunks(a, b);
  assert.equal(reverseHunk(`mine\n${b}`, h), `mine\n${a}`);
  assert.equal(reverseHunk(b.replace('agent', 'mine'), h), undefined);
  assert.equal(reverseHunk(a, h), undefined);
  assert.equal(reverseHunk(`x\n${b}${b}`, h), undefined);
});

test('random edits: hunks undo exactly, and merges agree with either side', () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const edit = (from: string[], lo: number, hi: number) => {
    const out: string[] = [];
    from.forEach((l, i) => {
      const what = i >= lo && i < hi ? rnd(6) : 9;
      if (what === 0) return;
      if (what === 1) out.push(`${'xyz'[rnd(3)]}\n`);
      out.push(what === 2 ? `${'abc'[rnd(3)]}\n` : l);
    });
    return out;
  };
  for (let round = 0; round < 3000; round++) {
    const a = Array.from({ length: 1 + rnd(25) }, () => `${'abc'[rnd(3)]}\n`);
    const b = edit(a, 0, a.length);
    const context = rnd(4);
    let text = b.join('');
    const found = hunks(a.join(''), text, context);
    // With no context a pure deletion leaves nothing to find its place by.
    if (context) {
      for (const h of found.reverse()) text = reverseHunk(text, h) ?? assert.fail(JSON.stringify([a, b, h]));
      assert.equal(text, a.join(''));
    }
    assert.deepEqual(merge3(a.join(''), b.join(''), a.join('')), { text: b.join(''), conflicts: 0 });
    assert.deepEqual(merge3(a.join(''), a.join(''), b.join('')), { text: b.join(''), conflicts: 0 });
    // Edits on two sides of an untouched marker always merge to both.
    const mid = 'MARK 1\nMARK 2\n';
    const c = edit(a, 0, a.length).join('');
    const base = a.join('') + mid + a.join('');
    assert.deepEqual(merge3(base, b.join('') + mid + a.join(''), a.join('') + mid + c), { text: b.join('') + mid + c, conflicts: 0 });
  }
});

test('merge3 conflicts on overlap, not on equal edits', () => {
  assert.deepEqual(merge3('a\nb\nc\n', 'a\nX\nc\n', 'a\nX\nc\n'), { text: 'a\nX\nc\n', conflicts: 0 });
  const clash = merge3('a\r\nb\r\nc\r\n', 'a\r\nX\r\nc\r\n', 'a\r\nY\r\nc\r\n');
  assert.deepEqual(clash, { text: 'a\r\n<<<<<<< ours\r\nX\r\n=======\r\nY\r\n>>>>>>> theirs\r\nc\r\n', conflicts: 1 });
  assert.equal(merge3('a\n', 'a\nx\n', 'a\ny\n').conflicts, 1);
  assert.equal(merge3('a\nb\n', 'b\n', 'a\nB\n').conflicts, 1); // edits that touch
});

test('a rewrite of thousands of lines stays quick', () => {
  const a = numbered(20000).join('');
  const b = a.replaceAll('line', 'row');
  const began = Date.now();
  const h = hunks(a, b);
  assert.equal(reverseHunk(b, h[0]), a);
  assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
});
