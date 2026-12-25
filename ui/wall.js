// The wall between the agent and you: the same characters as around the Eye, falling on its side and rising on yours,
// and the slit in the middle. It flows slowly at rest, faster while something works behind it.
import { still } from './dom.js';
import { GLYPHS, LEVELS, TINTS } from './eye.js';
import { Screen, pace } from './gaze.js';

const CELL = 6.5;
const STRATA = [...'||!i;.1|'].map((c) => GLYPHS.indexOf(c));
const BAR = GLYPHS.indexOf('|');
const chance = (n) => {
  const x = Math.sin(n * 91.7 + 4.1) * 43758.5453;
  return x - Math.floor(x);
};

export class Wall {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.heat = 0.25; // how hard the agent is pressing
    this.warm = 0.25; // what is drawn: it follows the heat
    this.marks = []; // {y, kind, at: when it came, if you saw it come}
    this.strikes = []; // {y, at, power}
    this.phase = 0;
    this.resize = new ResizeObserver(() => this.size());
    this.resize.observe(canvas);
    this.size();
  }

  size() {
    const { clientWidth: w, clientHeight: ht } = this.canvas;
    if (!w || !ht) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    this.w = w;
    this.h = ht;
    this.screen = new Screen(this.canvas, CELL);
    this.dpr = dpr;
    this.draw(performance.now());
  }

  set(marks) {
    this.marks = marks;
    if (!this.running) this.draw(performance.now());
  }

  strike(y, power = 1) {
    if (still()) return;
    this.strikes.push({ y, at: performance.now(), power });
    this.run(1200);
  }

  /** Moves for `ms`, or for as long as it is on the page when no time is given. */
  run(ms = Infinity) {
    if (still()) return this.draw(performance.now());
    this.until = Math.max(this.until ?? 0, performance.now() + ms);
    if (this.running) return;
    this.running = true;
    let last = 0;
    const frame = (now) => {
      if (!this.canvas.isConnected || now > this.until || still()) {
        this.running = false;
        if (this.canvas.isConnected) this.draw(now);
        return;
      }
      if (now - last > Math.max(pace(now), this.heat > 0.2 ? 13 : 30)) (last = now), this.draw(now); // half the pictures while idle
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  draw(now) {
    if (!this.screen) return;
    const { ctx, screen } = this;
    const { cols, rows, glyph, color } = screen.grid;
    const t = now / 1000;
    const dt = Math.min(0.1, t - (this.t ?? t));
    this.t = t;
    this.strikes = this.strikes.filter((s) => now - s.at < 1200);
    this.warm = still() ? this.heat : this.warm + (this.heat - this.warm) * (1 - Math.exp(-dt * 3));
    this.phase += dt * (0.25 + this.warm * 1.5);
    const high = this.h / rows;
    const middle = (cols - 1) / 2;
    for (let j = 0, n = 0; j < rows; j++) {
      let hit = 0;
      for (const s of this.strikes) {
        const age = (now - s.at) / 1200;
        const d = ((j + 0.5) * high - s.y) / (18 + age * 90);
        hit += s.power * (1 - age) ** 2 * Math.exp(-d * d);
      }
      for (let i = 0; i < cols; i++, n++) {
        const u = i / (cols - 1);
        const seed = chance(i);
        const way = u < 0.5 ? 1 : -1;
        const x = (j / rows) * (1.1 + seed) * way - this.phase * (0.08 + seed * 0.22) + seed * 7;
        const flow = x - Math.floor(x);
        let light = ((1 - flow) ** 4 * 0.62 * (seed > 0.3 ? 1 : 0.35) + 0.07) * (way > 0 ? 0.5 + this.warm * 0.75 : 0.42 + this.warm * 0.2);
        light += hit * Math.exp(-u * 1.4) * (0.35 + 0.5 * chance(n + Math.floor(t * 20)));
        let g = STRATA[(i * 5 + ((j * 3 + Math.floor(this.phase * 3 * seed)) >> 2)) & 7];
        const mid = Math.abs(i - middle);
        if (mid < 0.6) (light = 0.42 + this.warm * 0.3 + hit * 0.5 + 0.14 * Math.sin(j * 0.35 - this.phase * 5)), (g = BAR);
        else if (mid < 1.6) light += 0.05 + this.warm * 0.1;
        const level = Math.min(LEVELS - 1, Math.max(0, Math.round(light * (LEVELS - 1))));
        glyph[n] = level ? g : 0;
        color[n] = Math.round(Math.min(1, Math.max(0, (u - 0.32) / 0.36)) * (TINTS - 1)) * LEVELS + level;
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    screen.paint();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    for (const m of this.marks) if (m.y > -20 && m.y < this.h + 20) this.mark(m, t);
  }

  /** How each call met the wall. The shape carries the meaning, the colour repeats it. */
  mark({ y, kind, at }, t) {
    const { ctx, w } = this;
    const grown = still() || !at ? 1 : 1 - (1 - Math.min(1, (t - at / 1000) / 0.45)) ** 3; // it shoots across when it happens
    const slot = (x, width, height) => {
      ctx.fillStyle = '#000';
      ctx.fillRect(x, y - height / 2, width, height);
    };
    const beam = (x0, x1, stops, thick) => {
      const g = ctx.createLinearGradient(x0, 0, x1, 0);
      stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c));
      ctx.fillStyle = g;
      ctx.fillRect(x0, y - thick / 2, (x1 - x0) * grown, thick);
      if (grown < 1) {
        ctx.fillStyle = '#fff';
        ctx.fillRect(x0 + (x1 - x0) * grown - 5, y - thick / 2 - 1, 5, thick + 2);
      }
    };
    if (kind === 'quiet') {
      slot(0, w, 5);
      beam(0, w, ['#7a1a26', '#41606e'], 1);
    } else if (kind === 'passed') {
      slot(0, w, 15);
      beam(0, w, ['#ff2b3d', '#ffd9d2', '#bff3ff'], 2);
    } else if (kind === 'sent') {
      slot(0, w, 9);
      beam(0, w, ['#2b4552', '#8fd3e6'], 2);
      ctx.beginPath();
      ctx.moveTo(4, y);
      ctx.lineTo(13, y - 5);
      ctx.lineTo(13, y + 5);
      ctx.fillStyle = '#8fd3e6';
      ctx.fill();
    } else if (kind === 'held') {
      const p = still() ? 1 : 0.6 + 0.4 * Math.sin(t * 4);
      slot(0, w * 0.56, 19);
      beam(0, w * 0.5, ['#ff2b3d', '#ffd9d2'], 4);
      ctx.globalAlpha = p;
      ctx.fillStyle = '#ffd9d2';
      ctx.fillRect(w * 0.5, y - 13, 4, 26);
      ctx.globalAlpha = 1;
    } else if (kind === 'stopped') {
      slot(0, w * 0.3, 13);
      beam(0, w * 0.24, ['#961222', '#ff2b3d'], 3);
      ctx.fillStyle = '#ff2b3d';
      for (const [dx, dy, len] of [[0, -11, 8], [3, -5, 5], [0, 4, 8], [4, 9, 4]]) ctx.fillRect(w * 0.24 + dx, y + dy, 2, len);
    } else if (kind === 'late') {
      // It got through before anyone could look: red all the way to this side.
      slot(0, w, 17);
      beam(0, w, ['#ff2b3d', '#ff2b3d'], 3);
      ctx.fillStyle = '#ff2b3d';
      for (let i = 0; i < 6; i++) ctx.fillRect(w * (0.12 + i * 0.16), y - 7 + (i % 2) * 8, 2, 6);
    }
  }
}
