export const GLYPHS: string;
export const LEVELS: number;
export const TINTS: number;
export const PALETTE: Uint8Array;
export const OPENING: number;
export interface Grid { cols: number; rows: number; glyph: Uint8Array; color: Uint16Array }
export function makeGrid(cols: number, rows: number): Grid;
export interface View { cx: number; cy: number; size: number; aspect?: number; wall?: number; line?: number; light?: number }
export class Eye {
  t: number;
  x: number;
  y: number;
  open: number;
  blinkAt: number;
  step(dt: number, look?: { x: number; y: number }, mood?: { open?: number; heat?: number; alert?: number }): void;
  draw(grid: Grid, view: View): void;
}
export function opening(t: number): { line: number; wall: number; open: number; heat: number; name: number; leave: number };
export function nameAt(part: number, t: number): string;
