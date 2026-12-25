// The Eye on the page: the grid of eye.js as glowing characters on a canvas. It follows the pointer and shows what goes on.
import { still } from './dom.js';
import { Eye, GLYPHS, OPENING, PALETTE, makeGrid, nameAt, opening } from './eye.js';

const pointer = { x: 0, y: 0, at: -1e9 };
const seen = (e) => Object.assign(pointer, { x: e.clientX, y: e.clientY, at: performance.now() });
addEventListener('pointermove', seen, { passive: true });
addEventListener('pointerdown', seen, { passive: true });

/** Milliseconds between two pictures: about 60 a second on any screen, 30 while nobody moves, 15 when nobody has for a while. */
export const pace = (now) => {
  const idle = now - pointer.at;
  return idle > 60_000 ? 62 : idle > 4000 ? 30 : 13;
};

const canvas2d = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });

/** Characters with a glow, from a grid of glyphs and colours as eye.js makes them. */
export class Screen {
  /** `cell`: how wide a character is, in pixels of the page. `dots`: plain pixels instead of characters. */
  constructor(canvas, cell, dots) {
    const { clientWidth: w, clientHeight: ht } = canvas;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    // Whole device pixels per character, or the picture gets a pattern of its own.
    const cw = Math.max(1, Math.round(cell * dpr));
    const ch = cw * 2;
    const cols = Math.ceil((w * dpr) / cw);
    const rows = Math.ceil((ht * dpr) / ch);
    Object.assign(this, { dpr, cw, ch, dots, ctx: canvas.getContext('2d') });
    canvas.width = w * dpr;
    canvas.height = ht * dpr;
    this.grid = makeGrid(cols, rows);
    this.tone = canvas2d(cols, rows);
    this.glow = canvas2d(Math.ceil(cols / 5), Math.ceil(rows / 5));
    this.image = new ImageData(cols, rows);
    this.image.data.fill(255);
    this.lit = new ImageData(cols, rows); // the same, by how much ink a character has: a dash must not glow like a block
    this.lit.data.fill(255);
    this.shine = canvas2d(cols, rows);
    if (!this.dots) {
      this.drawn = new Uint8Array(cols * rows); // the characters that are on the mask now
      this.mask = canvas2d(cols * cw, rows * ch);
      this.sheet = canvas2d(GLYPHS.length * cw, ch);
      const s = this.sheet.getContext('2d');
      s.fillStyle = '#fff';
      s.font = `600 ${ch * 0.82}px 'Cascadia Mono', Consolas, monospace`;
      s.textAlign = 'center';
      s.textBaseline = 'middle';
      [...GLYPHS].forEach((g, i) => s.fillText(g, (i + 0.5) * cw, ch * 0.52));
      const ink = s.getImageData(0, 0, this.sheet.width, ch).data;
      this.ink = [...GLYPHS].map((_, i) => {
        let sum = 0;
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) sum += ink[(y * this.sheet.width + i * cw + x) * 4 + 3];
        return Math.min(1, (sum / 255 / (cw * ch)) * 1.7);
      });
    }
  }

  /** Shows the grid. What was on the canvas is gone. */
  paint() {
    const { ctx, grid, image, tone, glow, cw, ch } = this;
    const { cols, rows, glyph, color } = grid;
    const px = image.data;
    const lit = this.lit.data;
    for (let n = 0, o = 0; n < color.length; n++, o += 4) {
      const c = color[n] * 3;
      px[o] = PALETTE[c];
      px[o + 1] = PALETTE[c + 1];
      px[o + 2] = PALETTE[c + 2];
      if (this.dots) continue;
      const k = this.ink[glyph[n]];
      lit[o] = PALETTE[c] * k;
      lit[o + 1] = PALETTE[c + 1] * k;
      lit[o + 2] = PALETTE[c + 2] * k;
    }
    tone.getContext('2d').putImageData(image, 0, 0);
    const [w, h] = [cols * cw, rows * ch];
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = !!this.dots;
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(tone, 0, 0, w, h);
    if (this.dots) return;
    // The characters are a stencil over the colours. Only those that changed are cut again.
    const m = this.mask.getContext('2d');
    for (let j = 0, n = 0; j < rows; j++)
      for (let i = 0; i < cols; i++, n++) {
        const g = glyph[n];
        if (g === this.drawn[n]) continue;
        this.drawn[n] = g;
        m.clearRect(i * cw, j * ch, cw, ch);
        if (g) m.drawImage(this.sheet, g * cw, 0, cw, ch, i * cw, j * ch, cw, ch);
      }
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(this.mask, 0, 0);
    // Light spills over: once close by, once far.
    this.shine.getContext('2d').putImageData(this.lit, 0, 0);
    ctx.globalCompositeOperation = 'lighter';
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = 0.62;
    ctx.drawImage(this.shine, 0, 0, w, h);
    const g = glow.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.drawImage(this.shine, 0, 0, glow.width, glow.height);
    ctx.globalAlpha = 0.75;
    ctx.drawImage(glow, 0, 0, w, h);
    ctx.globalAlpha = 1;
  }
}

export class Gaze {
  /** `place(w, h)`: where the eye belongs, {x, y, size} in pixels, size being half its width. `cells`: the most characters to draw. `dots`: plain pixels of this size, for an eye too small to read. */
  constructor(canvas, { place, cells = 13_000, dots } = {}) {
    Object.assign(this, { canvas, place, cells, dots });
    this.eye = new Eye();
    this.mood = { heat: 0, alert: 0 };
    this.at = undefined; // where it is now
    this.wall = dots ? 0 : 1;
    this.observer = new ResizeObserver(() => this.size());
    this.observer.observe(canvas);
  }

  size() {
    const { clientWidth: w, clientHeight: ht } = this.canvas;
    if (!w || !ht) return;
    this.screen = new Screen(this.canvas, this.dots ?? Math.max(6.5, Math.sqrt((w * ht) / (2 * this.cells))), this.dots);
    Object.assign(this, { w, h: ht });
    if (!this.scene) this.at = this.place?.(w, ht);
    this.frame(performance.now(), true);
    this.wake();
  }

  /** Starts moving, if it may. It stops by itself when it is no longer on the page. */
  wake() {
    if (this.moving || still()) return;
    this.moving = true;
    const tick = (now) => {
      if (!this.canvas.isConnected || this.canvas.hidden || (still() && !this.scene)) return (this.moving = false);
      this.frame(now);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** Watches a place on the page for a while, whatever the pointer does. */
  watch(x, y, ms = 1500) {
    this.watching = { x, y, until: performance.now() + ms };
  }

  /** Plays the opening scene, then moves to its place. `on.name(text, part)` gets the name as it appears; `on.leave()` is called when the page may show. Returns a function that ends it early. */
  play(on) {
    this.scene = { t: 0, on };
    Object.assign(this.eye, { open: 0, blinkAt: this.eye.t + 4 });
    this.wake();
    return () => this.scene && (this.scene.t = Math.max(this.scene.t, OPENING - 0.45));
  }

  frame(now, whole = false) {
    if (!this.screen) return;
    if (!whole && now - this.last < (this.scene || this.watching ? 13 : pace(now))) return;
    const dt = Math.min((now - (this.last ?? now)) / 1000, 0.1);
    this.last = now;
    const { eye, w, h } = this;
    const { dpr, cw, ch, grid } = this.screen;
    const home = this.place?.(w, h) ?? { x: w / 2, y: h / 2, size: w * 0.46 };
    let show = { line: 0, wall: 1, open: 1, heat: 0 };
    if (this.scene) {
      const s = this.scene;
      s.t += dt;
      show = opening(s.t);
      const centre = { x: innerWidth / 2, y: innerHeight * 0.46, size: Math.min(innerWidth * 0.4, innerHeight * 0.78) };
      if (!s.left) this.at = centre;
      s.on.name?.(nameAt(show.name, s.t), show.leave);
      if (show.leave > 0 && !s.left) (s.left = true), s.on.leave?.();
      if (s.t >= OPENING) this.scene = undefined;
    }
    this.at ??= home;
    if (!this.scene || this.scene.left) {
      const near = 1 - Math.exp(-dt * 5.5);
      for (const k of ['x', 'y', 'size']) this.at[k] += (home[k] - this.at[k]) * near;
    }
    let look;
    if (this.watching && now > this.watching.until) this.watching = undefined;
    const target = this.watching ?? (now - pointer.at < 6000 ? pointer : undefined);
    if (target) {
      const box = this.dots ? this.canvas.getBoundingClientRect() : { left: 0, top: 0 };
      const reach = Math.max(innerWidth, 600) * 0.32;
      look = { x: Math.tanh((target.x - box.left - this.at.x) / reach), y: Math.tanh((target.y - box.top - this.at.y) / (reach * 0.7)) };
    }
    if (still()) (eye.open = 1), (eye.lid = 1);
    eye.step(dt, look, { ...this.mood, open: show.open, heat: Math.max(this.mood.heat, show.heat) });
    eye.draw(grid, { cx: (this.at.x * dpr) / cw, cy: (this.at.y * dpr) / ch, size: (this.at.size * dpr) / cw, wall: this.wall * show.wall, line: show.line });
    this.screen.paint();
  }
}
