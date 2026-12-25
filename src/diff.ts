import { isUtf8 } from 'node:buffer';
import { hash as digest } from 'node:crypto';
import type { Change, Hunk } from './types.ts';

/** lines a[a0..a1) became b[b0..b1) */
interface Edit {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

/** `e` is the line's ending, present only when it is not the usual one of the new file. It lets a reversal be exact. */
type Line = Hunk['lines'][number] & { e?: string };

const MAX_EDITS = 2000;

/** NUL bytes, or bytes that are not UTF-8: editing such a file as text would damage it. */
export function isBinary(b: Buffer): boolean {
  return b.includes(0) || !isUtf8(b);
}

/** Lines with their endings, so a change of line ending is a change. */
const split = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const bare = (line: string): string => line.replace(/\r?\n$/, '');

function usualEnding(text: string): string {
  const crlf = text.split('\r\n').length - 1;
  return crlf > (text.split('\n').length - 1) / 2 ? '\r\n' : '\n';
}

/** Myers' shortest edit script between two lists of lines. */
function editsBetween(a: string[], b: string[]): Edit[] {
  let lo = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (lo < aEnd && lo < bEnd && a[lo] === b[lo]) lo++;
  while (aEnd > lo && bEnd > lo && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const n = aEnd - lo;
  const m = bEnd - lo;
  if (!n && !m) return [];
  const whole = [{ a0: lo, a1: aEnd, b0: lo, b1: bEnd }];
  if (!n || !m) return whole;

  const max = Math.min(n + m, MAX_EDITS);
  const mid = max + 1;
  const far = new Int32Array(2 * max + 3); // furthest x reached on each diagonal k = x - y
  const rounds: Int32Array[] = []; // far[-d-1 .. d+1] as it was before round d
  const cameDown = (v: Int32Array, at: number, k: number, d: number) => k === -d || (k !== d && v[at - 1] < v[at + 1]);
  for (let d = 0; d <= max; d++) {
    rounds.push(far.slice(mid - d - 1, mid + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = cameDown(far, mid + k, k, d) ? far[mid + k + 1] : far[mid + k - 1] + 1;
      while (x < n && x - k < m && a[lo + x] === b[lo + x - k]) x++;
      far[mid + k] = x;
      if (x < n || x - k < m) continue;

      const gone = new Uint8Array(n);
      const added = new Uint8Array(m);
      for (let step = d, diagonal = k; step > 0; step--) {
        const v = rounds[step];
        const at = diagonal + step + 1;
        if (cameDown(v, at, diagonal, step)) {
          diagonal++;
          added[v[at + 1] - diagonal] = 1;
        } else {
          diagonal--;
          gone[v[at - 1]] = 1;
        }
      }
      const edits: Edit[] = [];
      for (let i = 0, j = 0; i < n || j < m; ) {
        const i0 = i;
        const j0 = j;
        while (gone[i] || added[j]) {
          if (gone[i]) i++;
          if (added[j]) j++;
        }
        if (i > i0 || j > j0) edits.push({ a0: lo + i0, a1: lo + i, b0: lo + j0, b1: lo + j });
        else {
          i++;
          j++;
        }
      }
      return edits;
    }
  }
  // shortcut: past 2,000 changed lines the middle is one replaced block, split on unique lines first if that reads badly
  return whole;
}

/** The changes of one file. Empty for a binary file, and when one side was never stored. */
export function hunksFor(change: Change, before: Buffer | undefined, after: Buffer | undefined, context = 3): Hunk[] {
  if ((change.kind !== 'add' && !before) || (change.kind !== 'delete' && !after)) return [];
  if ((before && isBinary(before)) || (after && isBinary(after))) return [];
  const a = split(before?.toString() ?? '');
  const b = split(after?.toString() ?? '');
  const usual = usualEnding(after?.toString() ?? '');
  const edits = editsBetween(a, b);
  const hunks: Hunk[] = [];
  const twins = new Map<string, number>();
  for (let i = 0; i < edits.length; ) {
    const first = edits[i];
    const a0 = Math.max(0, first.a0 - context);
    const b0 = first.b0 - (first.a0 - a0);
    const lines: Line[] = [];
    const add = (t: Line['t'], from: string[], start: number, end: number) => {
      for (let n = start; n < end; n++) {
        const s = bare(from[n]);
        const e = from[n].slice(s.length);
        lines.push(e === usual ? { t, s } : { t, s, e });
      }
    };
    let at = a0;
    let last = first;
    do {
      last = edits[i++];
      add(' ', a, at, last.a0);
      add('-', a, last.a0, last.a1);
      add('+', b, last.b0, last.b1);
      at = last.a1;
    } while (i < edits.length && edits[i].a0 - at <= 2 * context);
    const a1 = Math.min(a.length, at + context);
    add(' ', a, at, a1);
    const oldLines = a1 - a0;
    const newLines = last.b1 + (a1 - at) - b0;
    const text = JSON.stringify([change.path, lines.filter((l) => l.t !== ' ')]);
    const nth = twins.get(text) ?? 0; // the same edit made twice in one file must not share an id
    twins.set(text, nth + 1);
    hunks.push({
      id: digest('sha256', nth ? `${text}#${nth}` : text).slice(0, 16),
      path: change.path,
      kind: change.kind,
      oldStart: oldLines ? a0 + 1 : a0, // as in a unified diff: an empty side names the line before it
      oldLines,
      newStart: newLines ? b0 + 1 : b0,
      newLines,
      lines,
    });
  }
  return hunks;
}

/** Takes one hunk back out of the current text. undefined when the text there is no longer what the hunk made. */
export function reverseHunk(current: string, hunk: Hunk): string | undefined {
  const lines = split(current);
  const usual = usualEnding(current);
  const now = hunk.lines.filter((l) => l.t !== '-').map((l) => l.s);
  const matches = (at: number) => at >= 0 && at + now.length <= lines.length && now.every((s, i) => bare(lines[at + i]) === s);
  let at = hunk.newStart - 1;
  if (!now.length) {
    if (lines.length) return undefined; // nothing left to recognise the place by
    at = 0;
  } else if (!matches(at)) {
    const found: number[] = [];
    for (let i = 0; i < lines.length && found.length < 2; i++) if (matches(i)) found.push(i);
    if (found.length !== 1) return undefined; // gone, or two equal places: do not guess
    at = found[0];
  }
  const out = lines.slice(0, at);
  for (const line of hunk.lines as Line[]) {
    if (line.t === '-') out.push(line.s + (line.e ?? usual));
    else if (line.t === ' ') out.push(lines[at++]);
    else at++;
  }
  const all = out.concat(lines.slice(at));
  const text = all.map((l, i) => (i < all.length - 1 && !l.endsWith('\n') ? l + usual : l)).join('');
  return text === current ? undefined : text;
}

/** Three-way merge by lines. Edits that overlap or touch are a conflict, unless both sides made the same one. */
export function merge3(base: string, ours: string, theirs: string): { text: string; conflicts: number } {
  const o = split(base);
  const sides = [split(ours), split(theirs)].map((lines) => ({ lines, edits: editsBetween(o, lines), next: 0 }));
  const usual = usualEnding(ours);
  let text = '';
  let at = 0;
  let conflicts = 0;
  for (;;) {
    const lo = Math.min(...sides.map((s) => s.edits[s.next]?.a0 ?? Infinity));
    if (lo === Infinity) break;
    let hi = lo;
    const used: Edit[][] = [[], []];
    for (let grew = true; grew; ) {
      grew = false;
      sides.forEach((s, n) => {
        for (let e = s.edits[s.next]; e && e.a0 <= hi; e = s.edits[++s.next]) {
          used[n].push(e);
          hi = Math.max(hi, e.a1);
          grew = true;
        }
      });
    }
    const [mine, other] = sides.map((s, n) => {
      let part = '';
      let from = lo;
      for (const e of used[n]) {
        part += o.slice(from, e.a0).join('') + s.lines.slice(e.b0, e.b1).join('');
        from = e.a1;
      }
      return part + o.slice(from, hi).join('');
    });
    text += o.slice(at, lo).join('');
    if (!used[1].length || mine === other) text += mine;
    else if (!used[0].length) text += other;
    else {
      conflicts++;
      const closed = (part: string) => (part && !part.endsWith('\n') ? part + usual : part);
      text += `<<<<<<< ours${usual}${closed(mine)}=======${usual}${closed(other)}>>>>>>> theirs${usual}`;
    }
    at = hi;
  }
  return { text: text + o.slice(at).join(''), conflicts };
}

export function unified(hunks: Hunk[]): string {
  let out = '';
  let path: string | undefined;
  for (const h of hunks) {
    if (h.path !== path) {
      path = h.path;
      out += `--- ${h.kind === 'add' ? '/dev/null' : `a/${path}`}\n+++ ${h.kind === 'delete' ? '/dev/null' : `b/${path}`}\n`;
    }
    out += `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n`;
    for (const l of h.lines as Line[]) out += `${l.t}${l.s}\n${l.e === '' ? '\\ No newline at end of file\n' : ''}`;
  }
  return out;
}
