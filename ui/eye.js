// The Blackwall Eye, drawn in characters. Pure arithmetic over a grid of cells, so the page and the terminal show the same eye.
// It sits in the wall: what is left of its pupil is hot, what is right of it is cold, and the slit itself is the wall.

export const GLYPHS = ' .,:;~=+*xoX#%@|/-\\_!i1';
const RAMP = 15; // the first glyphs, from empty to dense
const [BAR, SLASH, DASH, BACK, FLOOR, BANG, I, ONE] = [15, 16, 17, 18, 19, 20, 21, 22];
const SPOKE = [DASH, BACK, BAR, SLASH]; // by direction, y points down
const STRATA = [BAR, BAR, BANG, I, 3, 1, ONE, BAR];
const TAU = Math.PI * 2;

const HOT = [[0, 0, 0], [40, 6, 12], [104, 12, 26], [186, 20, 40], [255, 43, 61], [255, 122, 112], [255, 217, 200], [255, 246, 238]];
const COLD = [[0, 0, 0], [8, 22, 30], [22, 52, 66], [52, 100, 122], [98, 158, 184], [150, 208, 230], [205, 243, 255], [246, 254, 255]];
export const LEVELS = 32;
export const TINTS = 9;
/** rgb for every level of light and tint, three bytes each: PALETTE[(tint * LEVELS + level) * 3] */
export const PALETTE = new Uint8Array(LEVELS * TINTS * 3);
for (let c = 0; c < TINTS; c++)
  for (let l = 0; l < LEVELS; l++) {
    const at = (l / (LEVELS - 1)) * (HOT.length - 1);
    const i = Math.min(HOT.length - 2, Math.floor(at));
    for (let k = 0; k < 3; k++) {
      const [h, o] = [HOT, COLD].map((ramp) => ramp[i][k] + (ramp[i + 1][k] - ramp[i][k]) * (at - i));
      PALETTE[(c * LEVELS + l) * 3 + k] = Math.round(h + (o - h) * (c / (TINTS - 1)));
    }
  }

// Smooth noise from a table that repeats every 64 cells, so that it closes around the iris.
const SIZE = 64;
const NOISE = new Float32Array(SIZE * SIZE);
for (let i = 0, s = 7; i < NOISE.length; i++) NOISE[i] = (s = (s * 16807) % 2147483647) / 2147483647;
function noise(x, y) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  let fx = x - xi;
  let fy = y - yi;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const x0 = xi & 63;
  const x1 = (xi + 1) & 63;
  const y0 = (yi & 63) * SIZE;
  const y1 = ((yi + 1) & 63) * SIZE;
  const a = NOISE[y0 + x0] + (NOISE[y0 + x1] - NOISE[y0 + x0]) * fx;
  return a + (NOISE[y1 + x0] + (NOISE[y1 + x1] - NOISE[y1 + x0]) * fx - a) * fy;
}
const ridge = (x, y) => 1 - Math.abs(2 * noise(x, y) - 1);
const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const bump = (x, w) => {
  const v = x / w;
  return v > 3 || v < -3 ? 0 : Math.exp(-v * v);
};
const frac = (x) => x - Math.floor(x);

export function makeGrid(cols, rows) {
  const n = cols * rows;
  return { cols, rows, glyph: new Uint8Array(n), color: new Uint16Array(n) };
}

export class Eye {
  constructor() {
    this.t = 0;
    this.x = this.y = this.vx = this.vy = 0; // where it looks, -1 to 1
    this.open = 0;
    this.pupil = 0.4;
    this.heat = 0;
    this.lid = 1; // falls to 0 and back in a blink
    this.blinkAt = 3.2;
    this.glanceAt = 0;
    this.glance = { x: 0, y: 0 };
    this.random = 11;
  }

  #dice() {
    return (this.random = (this.random * 16807) % 2147483647) / 2147483647;
  }

  /** Moves time on. `look`: a point to follow, -1 to 1, or nothing to let it wander. `mood`: open 0 to 1, heat 0 to 1 (work going on), alert 0 to 1 (it wants something from you). */
  step(dt, look, mood = {}) {
    const { open = 1, heat = 0, alert = 0 } = mood;
    dt = Math.min(dt, 0.1);
    this.t += dt;
    if (!look) {
      if (this.t > this.glanceAt) {
        const far = this.#dice() < 0.3 ? 0.25 : 1;
        this.glance = { x: (this.#dice() * 1.7 - 0.85) * far, y: (this.#dice() * 1.3 - 0.6) * far };
        this.glanceAt = this.t + 0.7 + this.#dice() * 2.2;
      }
      look = this.glance;
    }
    // A spring: quick to leave, a hair too far, then still. In short steps, or a slow frame would throw it out.
    for (let left = dt; left > 0; left -= 0.016) {
      const h = Math.min(left, 0.016);
      this.vx += ((look.x - this.x) * 130 - this.vx * 19) * h;
      this.vy += ((look.y - this.y) * 130 - this.vy * 19) * h;
      this.x += this.vx * h;
      this.y += this.vy * h;
    }
    const ease = (from, to, speed) => from + (to - from) * (1 - Math.exp(-dt * speed));
    this.open = ease(this.open, open, 9);
    this.heat = ease(this.heat, Math.max(heat, alert * 0.6), 2.5);
    const breath = 0.05 * Math.sin(this.t * 1.1) + 0.03 * Math.sin(this.t * 2.7);
    this.pupil = ease(this.pupil, 0.34 + alert * 0.45 - heat * 0.12 + breath + Math.hypot(look.x, look.y) * 0.08, 5);
    if (this.t > this.blinkAt) {
      const p = (this.t - this.blinkAt) / 0.24;
      this.lid = p >= 1 ? 1 : Math.abs(2 * p - 1) ** 1.5;
      if (p >= 1) this.blinkAt = this.t + (this.#dice() < 0.18 ? 0.12 : 2.5 + this.#dice() * 5);
    }
  }

  /**
   * Fills the grid. All of `view` is in cells: cx, cy the middle of the eye, size half its width, aspect how much taller than wide a cell is.
   * wall 0 to 1: how much of the wall shows around it. line 0 to 1: how far the slit reaches beyond the eye, up and down the whole wall.
   */
  draw(grid, { cx, cy, size, aspect = 2, wall = 1, line = 0, light: gain = 1 }) {
    const { cols, rows, glyph, color } = grid;
    const { t, x: lx, y: ly, heat } = this;
    const open = this.open * this.lid;
    const R = 0.47;
    const slitW = 0.035 + this.pupil * 0.2;
    const slitH = 0.32 + this.pupil * 0.1;
    const shift = 1 - 0.16 * lx * lx; // turned away, the iris looks narrower
    const spin = t * (0.05 + heat * 0.25);
    const scan = frac(t * 0.13) * 1.6 - 0.8;
    const fine = size > 34; // small eyes keep only what can be read
    for (let j = 0, n = 0; j < rows; j++) {
      const py = ((j + 0.5 - cy) * aspect) / size;
      for (let i = 0; i < cols; i++, n++) {
        const px = (i + 0.5 - cx) / size;
        const ax = Math.abs(px);
        let light = 0;
        let g = -1;
        let cold = smooth(-0.12, 0.42, px - lx * 0.3);
        let depth = -1; // how far inside the lids
        if (ax < 1) {
          const arch = 1 - ax ** 2.25;
          // The inner corner is lower than the outer one, which gives the eye its temper.
          const tilt = px * 0.05;
          const top = -0.5 * arch ** 0.78 * open + tilt + ly * 0.045 * arch * open;
          const low = 0.4 * arch ** 1.05 * open + tilt + ly * 0.03 * arch * open;
          depth = Math.min(py - top, low - py);
          const edge = aspect / size;
          if (depth < 0 && open > 0.02) {
            const above = top - py;
            const crease = bump(above - 0.1 * arch - 0.015, 0.018) * 0.42 * arch;
            if (above > 0 && crease > 0.1) (light = crease), (g = ax < 0.35 ? DASH : px < 0 ? SLASH : BACK);
          }
          if (Math.abs(depth) < edge * 0.62) {
            const run = bump(frac(ax * 0.7 - t * 0.35) - 0.5, 0.12);
            light = 0.5 + 0.28 * arch + run * 0.3 + heat * 0.12;
            const steep = ax > 0.62;
            const up = py < (top + low) / 2;
            g = open < 0.06 ? DASH : steep ? (px < 0 === up ? SLASH : BACK) : up ? DASH : FLOOR;
          }
        }
        if (depth > 0 && g < 0) {
          const ix = (px - lx * 0.3) / shift;
          const iy = py - ly * 0.12;
          const r = Math.hypot(ix, iy) / R;
          const shade = smooth(0, 0.17, depth) * 0.75 + 0.25;
          if (r < 1.12) {
            const a = Math.atan2(iy, ix) / TAU + 0.5; // 0 to 1 around
            const slit = Math.hypot(ix / slitW, iy / slitH);
            // Near the pupil the pattern follows the slit, further out the circle.
            const m = smooth(0.25, 0.8, r);
            const q = slit * 0.27 * (1 - m) + r * m;
            const spoke = SPOKE[Math.round(((a - 0.5) * TAU * 4) / Math.PI + 8) & 3];
            const ring = SPOKE[(Math.round(((a - 0.5) * TAU * 4) / Math.PI + 8) + 2) & 3];
            if (slit < 1) {
              light = bump(slit - 1, 0.16) * 0.8;
              const core = bump(ix, 0.011 + 0.6 / size) * smooth(1, 0.35, Math.abs(iy) / slitH);
              if (core > 0.25) (light = Math.max(light, core * (0.85 + heat * 0.15))), (g = BAR), (cold = 0.5);
            } else {
              const fibre = ridge(a * 64, q * 4 - t * (0.22 + heat)) ** 2.4 * 0.72 + ridge(a * 128, q * 9 + t * 0.15) ** 3 * 0.42;
              const body = smooth(0.24, 0.36, q) * (1 - smooth(0.76, 0.82, q));
              light = (0.17 + fibre * (0.95 - 0.35 * q)) * body * (0.86 + heat * 0.3);
              if (light > 0.24 && light < 0.74) g = spoke;
              light += bump(q - 0.3 - 0.05 * noise(a * 64, t * 0.4), 0.05) * (0.62 + 0.38 * noise(a * 32, t * 0.7)); // the frill around the pupil
              if (fine) {
                const tick = bump(q - 0.875, 0.032) * (frac(a * 56 - spin * 3) < 0.42 ? 0.62 : 0.05);
                if (tick > 0.16) (light = Math.max(light, tick)), (g = spoke);
              }
              const gap = frac(a * 5 + spin) < 0.84 ? 1 : 0.3;
              light += bump(r - 0.93, 0.12) * 0.12; // the ring glows into the iris
              const limb = bump(r - 1.01, fine ? 0.04 : 0.07) * gap * 0.92;
              if (limb > 0.12 && limb > light) (light = limb), (g = ring);
            }
            const glint = bump(ix - 0.15 + lx * 0.06, 0.045) * bump(iy + 0.17 + ly * 0.05, 0.05);
            if (glint > 0.15) (light = Math.max(light, glint * 1.1)), (g = -1), (cold = 1);
          } else {
            const vein = ridge(px * 9 + 20, py * 16 + 9) ** 6 * smooth(0.35, 0.95, ax);
            light = 0.05 + 0.07 * smooth(1.1, 1.6, r) + bump(r - 1.12, 0.1) * 0.1 + vein * 0.4;
          }
          light = light * shade + bump(py - scan, 0.03) * 0.1;
        } else if (depth <= 0 && g < 0) {
          // The wall: columns that carry something down on the hot side and up on the cold one.
          const seed = NOISE[(i * 37) & 4095];
          const away = Math.max(ax - 0.9, 0) * 0.9 + Math.max(Math.abs(py) - 0.42, 0) * 1.15;
          const near = Math.exp(-away * 1.5);
          const flow = frac((j / rows) * (0.7 + seed) * (px < 0 ? 1 : -1) - t * (0.05 + seed * 0.16) * (1 + heat) + seed * 7);
          light = wall * ((1 - flow) ** 5 * 0.58 * (seed > 0.4 ? 1 : 0.2) + 0.045) * (0.18 + near * 0.82);
          if (light > 0.028) g = STRATA[(i * 7 + ((j * 3 + Math.floor(t * 3 * seed)) >> 2)) & 7];
          cold = smooth(-0.5, 0.5, px);
        }
        // The slit reaches out of the eye and becomes the wall itself.
        if (line > 0 && (depth <= 0 || open < 0.05)) {
          const reach = line * Math.max(cy, rows - cy);
          const d = Math.abs(j + 0.5 - cy);
          const beam = bump(i + 0.5 - cx - lx * 0.3 * size * open, 0.62) * smooth(reach, reach * 0.8 - 1, d);
          if (beam > 0.2) (light = Math.max(light, beam * 0.95)), (g = BAR), (cold = 0.5);
          else light += bump((i + 0.5 - cx) / size, 0.06) * smooth(reach, 0, d) * 0.12;
        }
        light *= gain;
        const level = Math.min(LEVELS - 1, Math.max(0, Math.round(light * (LEVELS - 1))));
        glyph[n] = level === 0 ? 0 : g >= 0 ? g : Math.min(RAMP - 1, Math.max(1, Math.round(light * (RAMP - 1))));
        color[n] = Math.round(Math.min(1, Math.max(0, cold)) * (TINTS - 1)) * LEVELS + level;
      }
    }
  }
}

const out = (x) => 1 - (1 - x) ** 3;
export const OPENING = 2.6; // seconds
/** The opening scene at `t` seconds: a line in the dark, the eye opens from it, looks at you, and lets you in. */
export function opening(t) {
  const part = (a, b) => Math.min(1, Math.max(0, (t - a) / (b - a)));
  return {
    line: out(part(0.05, 0.5)) * (1 - out(part(0.5, 0.95))),
    wall: out(part(0.1, 1.1)),
    open: t < 0.5 ? 0 : 1,
    heat: 1 - part(0.9, 1.8),
    name: part(0.95, 1.7), // how much of the name can be read
    leave: part(OPENING - 0.45, OPENING),
  };
}

const NAME = 'BLACKWALL';
/** The name, coming out of the noise letter by letter. */
export const nameAt = (part, t) => [...NAME].map((c, i) => (part * (NAME.length + 3) > i + 3 ? c : part * (NAME.length + 3) > i ? '|/-\\#%=+'[Math.floor(t * 24 + i * 3) & 7] : ' ')).join('  ');
