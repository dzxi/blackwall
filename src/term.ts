// Drawing in a terminal: what this one can do, the opening with the Eye, and putting everything back as it was.
import { execFile } from 'node:child_process';
import { writeSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { onPath } from './proc.ts';
import { Eye, GLYPHS, LEVELS, makeGrid, nameAt, OPENING, opening, PALETTE, TINTS, type Grid } from '../ui/eye.js';

export interface Ability {
  /** can take a prompt with a menu, and redraw it */
  live: boolean;
  /** bits of colour: 24, 8, 4, or 1 for none */
  depth: number;
  /** thin blocks for small graphs; the font of the old console window lacks them */
  blocks: boolean;
}

type Out = { isTTY?: boolean; getColorDepth?: (env?: object) => number };
export function abilityOf(input: { isTTY?: boolean }, out: Out, env: NodeJS.ProcessEnv = process.env): Ability {
  const live = !!input.isTTY && !!out.isTTY && env.TERM !== 'dumb' && !env.CI && !env.BLACKWALL_PLAIN;
  const depth = !out.isTTY || env.NO_COLOR || env.TERM === 'dumb' ? 1 : (out.getColorDepth?.(env) ?? 1);
  // Windows Terminal sets no COLORTERM, but says who it is.
  return { live, depth: env.WT_SESSION && depth > 1 ? 24 : depth, blocks: process.platform !== 'win32' || !!env.WT_SESSION || !!env.TERM_PROGRAM };
}

/** Has the person switched animations off for the whole computer? Unknown counts as no. */
export function lessMotion(): Promise<boolean> {
  const ask = (file: string, args: string[], yes: (out: string) => boolean) =>
    new Promise<boolean>((done) => execFile(file, args, { windowsHide: true, timeout: 1500, encoding: 'utf8' }, (e, out) => done(!e && yes(out))));
  if (process.platform === 'win32') return ask(onPath('reg'), ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'UserPreferencesMask'], animationsOff);
  if (process.platform === 'darwin') return ask('defaults', ['read', 'com.apple.universalaccess', 'reduceMotion'], (o) => o.trim() === '1');
  return ask('gsettings', ['get', 'org.gnome.desktop.interface', 'enable-animations'], (o) => o.trim() === 'false');
}
/** "Animation effects" in the Windows settings is the second bit of the fifth byte. */
export function animationsOff(regOutput: string): boolean {
  const mask = /REG_BINARY\s+([0-9A-F]+)/i.exec(regOutput)?.[1];
  return !!mask && mask.length >= 10 && (Number.parseInt(mask.slice(8, 10), 16) & 2) === 0;
}

// ---------- colour ----------

const ESC = '\x1b[';
/** The code that sets a text colour, in the best way this terminal knows. */
export function ink(r: number, g: number, b: number, depth: number): string {
  if (depth >= 24) return `${ESC}38;2;${r};${g};${b}m`;
  if (depth >= 8) {
    const six = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)));
    const gray = Math.max(r, g, b) - Math.min(r, g, b) < 12;
    return `${ESC}38;5;${gray ? (r < 8 ? 16 : Math.min(255, 232 + Math.floor((r - 8) / 10))) : 16 + 36 * six(r) + 6 * six(g) + six(b)}m`;
  }
  if (depth < 4) return '';
  const top = Math.max(r, g, b);
  if (top < 60) return `${ESC}90m`;
  if (Math.min(r, g, b) > 170) return `${ESC}97m`;
  const base = r > b * 1.25 ? 1 : b > r * 1.25 ? 6 : 7;
  return `${ESC}${(top > 175 ? 90 : 30) + base}m`;
}
const INK = { hot: [255, 82, 92], ember: [255, 143, 146], ash: [185, 138, 134], cold: [141, 176, 191], ice: [191, 243, 255], frost: [220, 235, 240], dim: [104, 128, 138] } as const;
export type Tone = keyof typeof INK;
export const painter = (depth: number) => (tone: Tone, text: string) => (depth < 4 || !text ? text : `${ink(...(INK[tone] as unknown as [number, number, number]), depth)}${text}${ESC}39m`);

/** Text of an agent or a file, without the codes that could move the cursor, recolour the window or type for you. What turns or hides text is written out; only the joiner inside emoji stays. */
export const clean = (text: string): string => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/(?!\u200d)[\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** How many columns a text takes. */
export function width(text: string): number {
  let n = 0;
  for (const ch of stripVTControlCharacters(text)) {
    const c = ch.codePointAt(0)!;
    if (/\p{M}|\u200d|[\ufe00-\ufe0f]/u.test(ch)) continue;
    n += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0x1f300 && c <= 0x1faff) ? 2 : 1;
  }
  return n;
}
/** Cuts plain text to a number of columns. */
export function fit(text: string, columns: number): string {
  if (width(text) <= columns) return text;
  let out = '';
  for (const ch of text) {
    if (width(out + ch) > columns - 1) break;
    out += ch;
  }
  return `${out}~`;
}

// ---------- the Eye on the screen ----------

interface Label {
  row: number;
  text: string;
  tone: Tone;
}

/** Writes only the cells that changed since the last frame, in as few codes as it takes. */
export function frameDiff(grid: Grid, last: Grid | undefined, depth: number, inks: string[]): string {
  const { cols, rows, glyph, color } = grid;
  let out = '';
  let now = '';
  for (let j = 0; j < rows; j++) {
    let at = -1; // where the cursor is in this row
    for (let i = 0; i < cols; i++) {
      const n = j * cols + i;
      if (last && last.glyph[n] === glyph[n] && (glyph[n] === 0 || depth < 4 || last.color[n] === color[n])) continue;
      if (at < 0 || i - at > 5) out += `${ESC}${j + 1};${i + 1}H`;
      else for (let k = at; k < i; k++) {
        const m = j * cols + k;
        if (glyph[m] && inks[color[m]] !== now) out += now = inks[color[m]];
        out += GLYPHS[glyph[m]];
      }
      if (glyph[n] && inks[color[n]] !== now) out += now = inks[color[n]];
      out += GLYPHS[glyph[n]];
      at = i + 1;
    }
  }
  return out;
}

const inksFor = (depth: number) => Array.from({ length: LEVELS * TINTS }, (_, i) => ink(PALETTE[i * 3], PALETTE[i * 3 + 1], PALETTE[i * 3 + 2], depth));

/** Follow recent pointer reports, then let the eye wander again. */
export class TerminalEye extends Eye {
  look?: { x: number; y: number };
  lastMove = -Infinity;

  read(text: string, out: Scene['out'], click: () => void): string {
    return text.replace(/\x1b\[<(\d+);(\d+);(\d+)[Mm]/g, (_, button: string, x: string, y: string) => {
      this.look = { x: clampSide((2 * Number(x)) / out.columns - 1), y: clampSide((2 * Number(y)) / out.rows - 1) };
      this.lastMove = performance.now();
      if (Number(button) < 3) click();
      return '';
    });
  }

  target() {
    return performance.now() - this.lastMove < 1500 ? this.look : undefined;
  }
}

export function eyeLines(eye: Eye, cols: number, rows: number, depth: number): string[] {
  const grid = makeGrid(cols, rows);
  eye.draw(grid, { cx: cols / 2, cy: rows / 2, size: cols / 2 - 0.5, wall: 0 });
  const inks = inksFor(depth);
  return Array.from({ length: rows }, (_, j) => {
    let line = '';
    let now = '';
    for (let i = 0; i < cols; i++) {
      const n = j * cols + i;
      if (grid.glyph[n] && inks[grid.color[n]] !== now) line += now = inks[grid.color[n]];
      line += GLYPHS[grid.glyph[n]];
    }
    return line + (now && `${ESC}39m`);
  });
}

type Tty = NodeJS.ReadStream & { fd: 0 };
export interface Scene {
  input: Tty;
  out: NodeJS.WriteStream & { fd: number };
  depth: number;
  /** ask the terminal where the mouse is */
  mouse: boolean;
  /** the opening lets go when this is settled; without it the eye stays until a key is pressed */
  until?: Promise<unknown>;
}

/**
 * Shows the Eye on a screen of its own and gives the screen back as it was. Any key ends it; what was typed is returned, so nothing is lost.
 * The mouse is only asked for while the Eye is open. A terminal that does not report it gets an eye that looks around by itself.
 */
export async function showEye({ input, out, depth, mouse, until }: Scene): Promise<{ typed: string; quit: boolean }> {
  const inks = inksFor(depth);
  const eye = new TerminalEye();
  let typed = '';
  let quit = false;
  let over = false;
  let settled = false;
  let last: Grid | undefined;
  let grid = makeGrid(1, 1);
  const restore = `${ESC}?1003l${ESC}?1006l${ESC}0m${ESC}?25h${ESC}?1049l`;
  // Also when the program dies: a terminal that keeps reporting the mouse is unusable.
  const atExit = () => writeSync(out.fd, restore);
  const wasRaw = input.isRaw;
  const onData = (chunk: Buffer) => {
    const text = eye.read(chunk.toString('utf8'), out, () => (over = true));
    if (!text) return;
    over = true;
    if (text.includes('\x03')) quit = true;
    else typed += clean(text).replace(/[\r\n\t]/g, '');
  };
  process.once('exit', atExit);
  void until?.then(() => (settled = true), () => (settled = true));
  out.write(`${ESC}?1049h${ESC}?25l${ESC}2J${mouse ? `${ESC}?1003h${ESC}?1006h` : ''}`);
  input.setRawMode(true).on('data', onData).resume();
  try {
    const began = performance.now();
    let before = began;
    for (;;) {
      const now = performance.now();
      const t = (now - began) / 1000;
      const held = until ? (settled ? 0 : Math.max(0, t - (OPENING - 0.5))) : Math.max(0, t - 2);
      const scene = opening(t - held);
      if (over || t - held >= OPENING) break;
      const { columns: cols, rows } = out;
      if (grid.cols !== cols || grid.rows !== rows) {
        [grid, last] = [makeGrid(cols, rows), undefined];
        out.write(`${ESC}2J`);
      }
      eye.step((now - before) / 1000, eye.target(), { open: scene.open * (scene.leave ? 0 : 1), heat: scene.heat });
      before = now;
      // A terminal that cannot keep up gets fewer frames, not a queue of old ones.
      if (!out.writableNeedDrain) {
        const size = Math.min(cols * 0.42, (rows - 7) * 1.9);
        eye.draw(grid, { cx: cols / 2, cy: rows / 2 - 1.5, size, wall: scene.wall * (1 - scene.leave), line: Math.max(scene.line, scene.leave), light: 1 - scene.leave * 0.35 });
        const labels: Label[] = [{ row: Math.min(rows - 3, Math.round(rows / 2 - 1.5 + size * 0.29 + 3)), text: nameAt(scene.name * (1 - scene.leave), t), tone: 'frost' }, { row: rows - 1, text: t > 1.2 ? (until ? 'any key to go on' : 'any key to leave') : '', tone: 'dim' }];
        for (const l of labels) clearFor(grid, l);
        out.write(`${ESC}?2026h${frameDiff(grid, last, depth, inks)}${labels.map((l) => put(l, cols, depth)).join('')}${ESC}?2026l`);
        last = { ...grid, glyph: grid.glyph.slice(), color: grid.color.slice() };
      }
      await new Promise((r) => setTimeout(r, Math.max(8, 42 - (performance.now() - now))));
    }
  } finally {
    process.off('exit', atExit);
    input.off('data', onData);
    out.write(restore);
    // Reports of the mouse that are still on their way must not land in the prompt.
    if (mouse) await new Promise<void>((done) => (input.on('data', onLate), setTimeout(() => (input.off('data', onLate), done()), 60)));
    input.pause();
    input.setRawMode(wasRaw);
  }
  return { typed, quit };

  function onLate(chunk: Buffer) {
    typed += clean(chunk.toString('utf8').replace(/\x1b\[<[\d;]*[Mm]?/g, '')).replace(/[\r\n\t]/g, '');
  }
}

const clampSide = (v: number) => Math.max(-1, Math.min(1, v));
const startOf = (l: Label, cols: number) => Math.max(0, Math.floor((cols - l.text.length) / 2));
function clearFor(grid: Grid, l: Label): void {
  if (!l.text || l.row < 0 || l.row >= grid.rows) return;
  const at = startOf(l, grid.cols);
  grid.glyph.fill(0, l.row * grid.cols + Math.max(0, at - 2), l.row * grid.cols + Math.min(grid.cols, at + l.text.length + 2));
}
const put = (l: Label, cols: number, depth: number) => (l.text ? `${ESC}${l.row + 1};${startOf(l, cols) + 1}H${painter(depth)(l.tone, l.text.slice(0, cols))}` : '');
