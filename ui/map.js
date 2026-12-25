// A run drawn as an iris. The ring is the wall. Inside it, clockwise in the order they came, are the agent's calls;
// outside are your files, tied to the calls that touched them. Everything drawn is an event of the log.
import { count, fill, h, place, plural, span, still, visible } from './dom.js';
import { pace } from './gaze.js';

const TAU = Math.PI * 2;
const GAP = 0.2; // radians left open at the top, where a run begins and ends
const SAID = { quiet: 'Only read', passed: 'Let through', held: 'Waits for you', stopped: 'Stopped at the wall', late: 'Happened without asking' };
const DID = { add: 'Added', modify: 'Changed', delete: 'Deleted', read: 'Read' };
const INK = { quiet: '#a0545f', passed: '#ff5a62', held: '#ffd9d2', stopped: '#ff2b3d', late: '#ff2b3d' };
const FILE = { add: '#bff3ff', modify: '#6fb6d2', delete: '#ff7a80', read: '#567482' };

/** The calls, files and checks of a list of events. */
export function traceOf(events) {
  const steps = new Map(); // by callId
  const byStep = new Map(); // by step number: the last call of that step
  const files = new Map();
  const proofs = [];
  const file = (path) => files.get(path) ?? files.set(path, { path, kind: 'read', times: 0, steps: new Set() }).get(path);
  for (const { type, data: d, step, at } of events) {
    if (type === 'tool') {
      const s = { step, at, label: d.label, kind: d.effect === 'read' ? 'quiet' : 'passed', files: new Map(), notes: [] };
      steps.set(d.callId, s);
      byStep.set(step, s);
      if (d.effect === 'read') for (const path of d.paths ?? []) if (path !== '.' && !/^([a-z]:)?[\\/]/i.test(path)) s.files.set(visible(path.replaceAll('\\', '/')), 'read');
    } else if (type === 'gate' && steps.has(d.callId)) {
      const s = steps.get(d.callId);
      s.kind = d.verdict === 'deny' ? 'stopped' : d.verdict === 'late' ? 'late' : 'passed';
      if (d.verdict !== 'allow') s.notes.push(visible(d.reason));
    } else if (type === 'question' && d.kind === 'gate' && byStep.has(step)) byStep.get(step).kind = 'held';
    else if (type === 'tool_result' && steps.has(d.callId)) Object.assign(steps.get(d.callId), { ms: d.durationMs, failed: !d.ok });
    else if (type === 'violation' && byStep.has(step)) byStep.get(step).notes.push(`Breaks "${d.rule}" at ${place(d)}`);
    else if (type === 'snapshot' && d.by === 'agent' && byStep.has(step)) for (const c of d.changes) byStep.get(step).files.set(visible(c.path), c.kind);
    else if (type === 'receipt') proofs.push({ after: steps.size, step, name: d.name, ok: d.notRun ? null : d.ok, ms: d.durationMs });
  }
  const list = [...steps.values()];
  list.forEach((s, i) => {
    for (const [path, kind] of s.files) {
      const f = file(path);
      f.steps.add(i);
      f.times++;
      if (kind !== 'read') f.kind = f.kind === 'add' && kind === 'modify' ? 'add' : kind;
    }
  });
  return { steps: list, files: [...files.values()].map((f) => ({ ...f, steps: [...f.steps] })), proofs };
}

export const angleOf = (i, n) => -Math.PI / 2 + GAP + ((i + 0.5) / Math.max(1, n)) * (TAU - 2 * GAP);

/** Gives every file a place outside the ring, level with the calls that touched it. Names are written sideways, so what counts is that no two on a side are at the same height. */
export function arrange(trace, { w, h: ht, R }) {
  const n = trace.steps.length;
  const files = trace.files.map((f) => {
    let [x, y] = [0, 0];
    for (const i of f.steps) (x += Math.cos(angleOf(i, n))), (y += Math.sin(angleOf(i, n)));
    const a = Math.atan2(y, x);
    return { ...f, right: Math.cos(a) > -1e-9, y: ht / 2 + Math.sin(a) * R * 1.4 };
  });
  for (const right of [true, false]) {
    const side = files.filter((f) => f.right === right).sort((a, b) => a.y - b.y);
    const [top, end] = [16, ht - 16];
    const gap = Math.min(21, (end - top) / Math.max(1, side.length - 1));
    let last = top - gap;
    for (const f of side) last = f.y = Math.max(f.y, last + gap);
    last = end + gap;
    for (const f of side.reverse()) last = f.y = Math.min(f.y, last - gap);
    for (const f of side) {
      const v = (f.y - ht / 2) / (ht / 2 + R * 0.12);
      f.x = w / 2 + (right ? 1 : -1) * Math.max(R * 0.05, R * 1.55 * Math.sqrt(Math.max(0, 1 - v * v)));
    }
    if (gap < 13) side.forEach((f) => (f.crowded = true));
  }
  return files;
}

const hash = (n) => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};
const clamp = (x) => Math.min(1, Math.max(0, x));
const out = (x) => 1 - (1 - clamp(x)) ** 3;

export class RunMap {
  /** `open(step)` is called when a call is chosen. */
  constructor(open) {
    this.open = open;
    this.canvas = h('canvas', { class: 'map', tabindex: 0, role: 'img', 'aria-label': 'Map of this run. Left and right arrows go through the calls, Enter opens one in the log.' });
    this.ctx = this.canvas.getContext('2d');
    this.tip = h('div', { class: 'tip', role: 'status', hidden: true });
    this.files = [];
    this.born = []; // when each call began to be drawn, on this map's clock
    this.clock = 0;
    this.lean = { x: 0, y: 0, tx: 0, ty: 0 };
    Object.assign(this.canvas, {
      onpointermove: (e) => this.point(e), onpointerleave: () => ((this.lean.tx = this.lean.ty = 0), this.pick(undefined)),
      onclick: () => this.hit?.step && this.open(this.hit.step.step), onblur: () => this.pick(undefined),
      onkeydown: (e) => {
        const n = this.trace.steps.length;
        const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (by && n) this.pick({ step: this.trace.steps[((this.hit?.i ?? (by > 0 ? -1 : 0)) + by + n) % n], i: ((this.hit?.i ?? (by > 0 ? -1 : 0)) + by + n) % n });
        else if (e.key === 'Enter' && this.hit?.step) this.open(this.hit.step.step);
        else return;
        e.preventDefault();
      },
    });
    new ResizeObserver(() => this.size()).observe(this.canvas);
  }

  /** New events: only what was not there before grows in. `fresh`: draw the whole run again from its beginning. */
  set(events, { fresh = false, proven = false, active = false } = {}) {
    this.trace = traceOf(events);
    this.lay();
    this.proven = proven;
    this.active = active;
    const n = this.trace.steps.length;
    if (fresh) (this.born = []), (this.clock = 0);
    const pace = Math.min(0.16, 2.4 / Math.max(1, n));
    for (let i = this.born.length, k = 0; i < n; i++, k++) this.born[i] = still() ? -9 : this.clock + 0.25 + k * pace;
    this.born.length = n;
    this.strands = Math.max(1, Math.min(46, Math.round(760 / Math.max(1, n))));
    this.wake();
  }

  lay() {
    if (this.w && this.trace) this.files = arrange(this.trace, this);
  }

  size() {
    const { clientWidth: w, clientHeight: ht } = this.canvas;
    if (!w || !ht) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = w * dpr;
    this.canvas.height = ht * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    Object.assign(this, { w, h: ht, cx: w / 2, cy: ht / 2, R: Math.min(w * 0.25, ht * 0.335) });
    this.lay();
    // The colours of a strand from the pupil to the wall, shared by all strands of a kind.
    this.inks = Object.fromEntries(Object.entries(INK).map(([k, c]) => {
      const g = this.ctx.createRadialGradient(this.cx, this.cy, this.R * 0.2, this.cx, this.cy, this.R);
      g.addColorStop(0, '#2a060c');
      g.addColorStop(0.45, k === 'quiet' ? '#5c2430' : '#a5182c');
      g.addColorStop(1, c);
      return [k, g];
    }));
    this.draw(performance.now());
    this.wake();
  }

  wake() {
    if (this.moving) return;
    if (still()) return this.draw(performance.now());
    this.moving = true;
    const tick = (now) => {
      if (!this.canvas.isConnected || still()) return (this.moving = false);
      if (now - (this.last ?? 0) > pace(now)) this.draw(now);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  point(e) {
    const box = this.canvas.getBoundingClientRect();
    const [x, y] = [e.clientX - box.left - this.cx, e.clientY - box.top - this.cy];
    Object.assign(this.lean, { tx: Math.tanh(x / this.w * 2.4), ty: Math.tanh(y / this.h * 2.4) });
    const near = this.files.map((f) => [Math.hypot(f.x - this.cx - x, f.y - this.cy - y), f]).sort((a, b) => a[0] - b[0])[0];
    if (near?.[0] < 20) return this.pick({ file: near[1] });
    const n = this.trace.steps.length;
    const r = Math.hypot(x, y) / this.R;
    const a = (Math.atan2(y, x) + Math.PI / 2 + TAU) % TAU;
    const proof = this.trace.proofs.find((p) => r > 1.02 && r < 1.25 && Math.abs(((this.sealAt(p) + Math.PI / 2 + TAU) % TAU) - a) < 0.06);
    if (proof) return this.pick({ proof });
    const i = Math.floor(((a - GAP) / (TAU - 2 * GAP)) * n);
    this.pick(r > 0.2 && r < 1.1 && i >= 0 && i < n ? { step: this.trace.steps[i], i } : undefined);
  }

  pick(hit) {
    if (hit?.step === this.hit?.step && hit?.file === this.hit?.file && hit?.proof === this.hit?.proof) return;
    this.hit = hit;
    this.canvas.style.cursor = hit?.step ? 'pointer' : '';
    this.tip.hidden = !hit;
    if (hit) {
      const { step: s, file: f, proof: p } = hit;
      if (s) fill(this.tip, h('b', null, `Step ${s.step}. ${SAID[s.kind]}${s.failed && s.kind !== 'stopped' ? ', and it failed' : ''}`), h('code', null, visible(s.label)), s.ms > 0 && h('span', null, span(s.ms)), s.notes.map((t) => h('span', { class: 'stopped' }, t)), [...s.files].slice(0, 6).map(([path, kind]) => h('span', null, `${DID[kind]} `, h('code', null, path))), s.files.size > 6 && h('span', null, `and ${s.files.size - 6} more`));
      else if (f) fill(this.tip, h('b', null, `${DID[f.kind]}, in ${plural(f.steps.length, 'call')}`), h('code', null, f.path));
      else fill(this.tip, h('b', null, `${p.ok ? 'Passed' : 'Failed'}: ${p.name}`), h('span', null, `after step ${p.step}, ${span(p.ms)}`));
      const at = f ? f : (([a, r]) => ({ x: this.cx + Math.cos(a) * r, y: this.cy + Math.sin(a) * r }))(s ? [angleOf(hit.i, this.trace.steps.length), this.R * 1.06] : [this.sealAt(p), this.R * 1.13]);
      const left = at.x < this.w / 2;
      Object.assign(this.tip.style, { left: left ? '' : `${Math.min(at.x + 18, this.w - 260)}px`, right: left ? `${Math.min(this.w - at.x + 18, this.w - 260)}px` : '', top: `${Math.min(Math.max(at.y - 20, 8), this.h - 130)}px` });
    }
    if (still()) this.draw(performance.now());
  }

  sealAt(p) {
    const n = this.trace.steps.length;
    return angleOf(Math.min(n, p.after) - 0.5, n) + 0.05 * (1 + this.trace.proofs.filter((q) => q.after === p.after).indexOf(p));
  }

  draw(now) {
    if (!this.w || !this.trace) return;
    const { ctx, cx, cy, R, w, h: ht, trace, hit, lean } = this;
    const dt = Math.min((now - (this.last ?? now)) / 1000, 0.1);
    this.last = now;
    this.clock += dt;
    const t = this.clock;
    const n = trace.steps.length;
    for (const k of ['x', 'y']) lean[k] += (lean[`t${k}`] - lean[k]) * (1 - Math.exp(-dt * 7));
    ctx.clearRect(0, 0, w, ht);

    // Their side: dark, with heat in it.
    const bed = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 1.5);
    bed.addColorStop(0, '#24050b');
    bed.addColorStop(0.6, '#090103');
    bed.addColorStop(0.665, '#020102');
    bed.addColorStop(0.67, this.proven ? 'rgb(120 215 245 / 0.17)' : 'rgb(255 43 61 / 0.13)');
    bed.addColorStop(1, 'rgb(0 0 0 / 0)');
    ctx.fillStyle = bed;
    ctx.fillRect(0, 0, w, ht);

    const on = (i) => (!hit || (hit.step ? hit.i === i : hit.file ? hit.file.steps.includes(i) : false) ? 1 : 0.2);
    const grown = (i) => (still() ? 1 : out((t - this.born[i]) / 0.7));
    // One light goes round in the order of the run, so that a finished run still shows how it went.
    const sweep = still() || hit ? -9 : ((t / Math.max(9, Math.min(24, n * 0.7))) % 1) * (n + 3) - 1.5;
    const lit = (i) => Math.exp(-(((i - sweep) / Math.max(0.9, n * 0.035)) ** 2));
    // The pupil leans towards you, the ring stays: the strands between them bend.
    const [px, py] = [cx + lean.x * R * 0.1, cy + lean.y * R * 0.1];
    const at = (a, r) => {
      const k = clamp(1 - r);
      return [cx + (px - cx) * k * 1.2 + Math.cos(a) * r * R, cy + (py - cy) * k * 1.2 + Math.sin(a) * r * R];
    };
    const wide = (TAU - 2 * GAP) / Math.max(1, n);
    ctx.lineCap = 'round';
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < n; i++) {
      const s = trace.steps[i];
      const p = grown(i);
      if (p <= 0) continue;
      const a = angleOf(i, n);
      const end = s.kind === 'stopped' ? 0.93 : 1;
      const meets = s.kind !== 'quiet';
      ctx.strokeStyle = this.inks[s.kind];
      const light = on(i) * (0.55 + 0.45 * lit(i));
      for (let k = 0; k < this.strands; k++) {
        const seed = hash(i * 31 + k);
        const off = this.strands === 1 ? 0 : (k + 0.5) / this.strands - 0.5 + (seed - 0.5) * 0.05;
        const sway = Math.sin(t * (0.5 + seed) + seed * 40) * 0.014;
        const from = a + off * wide * 0.96;
        const to = meets ? a + off * wide * (s.kind === 'stopped' ? 0.6 : 0.1) : from; // what goes through is drawn together at one point
        const r0 = 0.3 + 0.07 * hash(k * 7 + i);
        const r1 = r0 + (end * (meets ? 1 : 0.72 + 0.24 * seed) - r0) * p;
        const [x0, y0] = at(from, r0);
        const [x1, y1] = at(from + sway + (seed - 0.5) * wide * 0.22, r0 + (r1 - r0) * 0.55);
        const [x2, y2] = at(from + (to - from) * p, r1);
        ctx.globalAlpha = clamp(light * (meets ? 0.42 + 0.5 * seed : 0.34 + 0.4 * seed));
        ctx.lineWidth = (meets ? 1.1 : 0.9) + (seed > 0.8 ? 0.7 : 0);
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.quadraticCurveTo(x1, y1, x2, y2);
        ctx.stroke();
      }
    }

    // What got through, tied to the files it touched.
    for (const f of this.files) {
      const q = f;
      const far = Math.atan2(f.y - cy, f.x - cx);
      for (const i of f.steps) {
        const p = still() ? 1 : out((t - this.born[i] - 0.5) / 0.6);
        if (p <= 0) continue;
        const kind = trace.steps[i].files.get(f.path);
        const a = angleOf(i, n);
        const [x0, y0] = at(a, 1);
        const [x1, y1] = [cx + Math.cos(a) * R * 1.24, cy + Math.sin(a) * R * 1.24];
        const [x2, y2] = [cx + Math.cos(far) * R * 1.2, cy + Math.sin(far) * R * 1.2];
        const strong = hit ? (hit.file === f || hit.i === i ? 1 : 0.1) : 0.4 + 0.5 * lit(i);
        ctx.strokeStyle = trace.steps[i].kind === 'late' ? INK.late : FILE[kind];
        ctx.globalAlpha = strong * (kind === 'read' ? 0.5 : 0.85);
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        if (p === 1) ctx.bezierCurveTo(x1, y1, x2, y2, q.x, q.y);
        else for (let m = 1; m <= 14; m++) ctx.lineTo(...bezier((m / 14) * p, x0, y0, x1, y1, x2, y2, q.x, q.y));
        ctx.stroke();
        if (still() || strong < 0.3) continue;
        // A bead of light runs along it as the sweep passes, and all the time while you point at it.
        const u = hit ? (t * 0.7 + hash(i)) % 1 : clamp((sweep - i) / 2 + 0.5);
        if (u <= 0 || u >= 1 || p < 1) continue;
        const [bx, by] = bezier(u, x0, y0, x1, y1, x2, y2, q.x, q.y);
        this.bead(bx, by, 7, ctx.strokeStyle, Math.sin(u * Math.PI));
      }
    }

    // The wall itself: one piece per call.
    for (let i = 0; i < n; i++) {
      const s = trace.steps[i];
      const p = grown(i);
      const a = angleOf(i, n);
      const pad = Math.min(wide * 0.12, 0.02);
      const hard = ['stopped', 'held', 'late'].includes(s.kind);
      ctx.globalAlpha = p * on(i) * (hard ? 1 : 0.5 + 0.5 * lit(i));
      ctx.strokeStyle = hard ? INK[s.kind] : this.proven ? '#bff3ff' : '#5d92a8';
      ctx.lineWidth = hard ? 5 : 2;
      ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.arc(cx, cy, R * 1.012, a - wide / 2 + pad, a + wide / 2 - pad);
      ctx.stroke();
      if (s.kind === 'passed' || s.kind === 'late') {
        const [gx, gy] = at(a, 1.005);
        this.bead(gx, gy, 6 + 5 * lit(i), s.kind === 'late' ? '#ff2b3d' : '#ffd9d2', p * on(i));
      }
      if (s.kind === 'held' && !still()) this.bead(...at(a, 0.98), 13 + 4 * Math.sin(t * 4), '#ffd9d2', 0.9 * on(i));
      if (s.kind === 'stopped' && !still()) {
        // Sparks where it hit, each time the light comes by, and when it happened.
        const e = Math.max(lit(i), clamp(1 - (t - this.born[i] - 0.5) / 1.4) * (t > this.born[i] + 0.5 ? 1 : 0), hit?.i === i ? 1 : 0);
        for (let k = 0; e > 0.05 && k < 9; k++) {
          const u = (t * (0.9 + hash(k)) + hash(k * 3 + i)) % 1;
          this.bead(...at(a + (hash(k + i) - 0.5) * (0.06 + u * 0.22), 0.97 - u * 0.26), 3.2, '#ff7a80', e * (1 - u));
        }
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;

    // Step numbers, as many as fit.
    ctx.font = "500 11px 'Cascadia Mono', Consolas, monospace";
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#7e9dab';
    const every = [1, 2, 5, 10, 20, 50, 100, 200, 500].find((k) => (TAU * R) / Math.max(1, n) * k > 30) ?? 1000;
    for (let i = 0; i < n; i += every) if (grown(i) > 0.5) ctx.fillText(trace.steps[i].step, ...at(angleOf(i, n) - Math.min(0.07, wide * 0.3), 1.075));

    for (const p of trace.proofs) {
      const born = this.born[Math.min(n, p.after) - 1] ?? 0;
      const k = still() ? 1 : out((t - born - 0.8) / 0.5);
      if (k <= 0) continue;
      const a = this.sealAt(p);
      const [x, y] = [cx + Math.cos(a) * R * 1.13, cy + Math.sin(a) * R * 1.13];
      ctx.globalAlpha = k * (!hit || hit.proof === p ? 1 : 0.25);
      ctx.fillStyle = p.ok ? '#bff3ff' : '#ff2b3d';
      ctx.beginPath();
      ctx.arc(x, y, 8 * k, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = p.ok ? '#06222b' : '#fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (p.ok) ctx.moveTo(x - 3.5, y), ctx.lineTo(x - 1, y + 3), ctx.lineTo(x + 4, y - 3);
      else ctx.moveTo(x - 3, y - 3), ctx.lineTo(x + 3, y + 3), ctx.moveTo(x + 3, y - 3), ctx.lineTo(x - 3, y + 3);
      ctx.stroke();
    }

    ctx.font = "12px 'Cascadia Mono', Consolas, monospace";
    for (const f of this.files) {
      const k = still() ? 1 : out((t - Math.min(...f.steps.map((i) => this.born[i])) - 0.9) / 0.4);
      if (k <= 0) continue;
      const { x, y, right } = f;
      const strong = !hit || hit.file === f || hit.step?.files.has(f.path);
      ctx.globalAlpha = k * (strong ? 1 : 0.25);
      const r = (3.2 + Math.min(4, Math.sqrt(f.times) * 1.1)) * k;
      ctx.lineWidth = 2;
      ctx.fillStyle = ctx.strokeStyle = FILE[f.kind];
      ctx.beginPath();
      if (f.kind === 'delete') ctx.moveTo(x - r, y - r), ctx.lineTo(x + r, y + r), ctx.moveTo(x + r, y - r), ctx.lineTo(x - r, y + r);
      else ctx.arc(x, y, r, 0, TAU);
      f.kind === 'add' ? ctx.fill() : ctx.stroke();
      if (f.crowded && !(hit && strong)) continue;
      ctx.textAlign = right ? 'left' : 'right';
      ctx.fillStyle = f.kind === 'read' ? '#8db0bf' : '#dcebf0';
      const room = (right ? w - x : x) - r - 16;
      const chars = Math.max(6, Math.floor(room / 7.1));
      ctx.fillText(f.path.length > chars ? `…${f.path.slice(1 - chars)}` : f.path, x + (right ? r + 8 : -r - 8), y);
    }
    ctx.globalAlpha = 1;
    this.pupil(t, px, py, R);
  }

  /** The slit in the middle. It is wide while the run works and closes to a line when it is over. */
  pupil(t, x, y, R) {
    const { ctx } = this;
    const half = R * 0.235;
    const goal = this.trace.steps.some((s) => s.kind === 'held') ? 0.17 : this.active ? 0.1 : 0.055;
    this.slit = (this.slit ?? goal) + (goal - (this.slit ?? goal)) * 0.06;
    const bulge = R * (this.slit + (still() ? 0 : 0.008 * Math.sin(t * 1.3)));
    const lens = (k) => {
      ctx.beginPath();
      ctx.moveTo(x, y - half);
      ctx.quadraticCurveTo(x + bulge * 2 * k, y, x, y + half);
      ctx.quadraticCurveTo(x - bulge * 2 * k, y, x, y - half);
    };
    ctx.fillStyle = '#000';
    lens(1);
    ctx.fill();
    ctx.strokeStyle = this.proven ? '#bff3ff' : '#ff5a62';
    ctx.lineWidth = 1.4;
    ctx.shadowColor = ctx.strokeStyle;
    ctx.shadowBlur = 14;
    ctx.stroke();
    ctx.shadowBlur = 0;
    const core = ctx.createLinearGradient(0, y - half, 0, y + half);
    core.addColorStop(0, 'rgb(255 255 255 / 0)');
    core.addColorStop(0.5, this.proven ? '#f4feff' : '#fff1ec');
    core.addColorStop(1, 'rgb(255 255 255 / 0)');
    ctx.fillStyle = core;
    ctx.fillRect(x - 1, y - half * 0.92, 2, half * 1.84);
  }

  bead(x, y, r, color, alpha) {
    const { ctx } = this;
    this.beads ??= new Map();
    let dot = this.beads.get(color);
    if (!dot) {
      dot = Object.assign(document.createElement('canvas'), { width: 32, height: 32 });
      const c = dot.getContext('2d');
      const g = c.createRadialGradient(16, 16, 0, 16, 16, 16);
      g.addColorStop(0, '#fff');
      g.addColorStop(0.18, color);
      g.addColorStop(1, 'rgb(0 0 0 / 0)');
      c.fillStyle = g;
      c.fillRect(0, 0, 32, 32);
      this.beads.set(color, dot);
    }
    ctx.globalAlpha = clamp(alpha);
    ctx.drawImage(dot, x - r, y - r, r * 2, r * 2);
  }
}

const bezier = (u, x0, y0, x1, y1, x2, y2, x3, y3) => {
  const v = 1 - u;
  const [a, b, c, d] = [v * v * v, 3 * v * v * u, 3 * v * u * u, u * u * u];
  return [a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3];
};

/** What the signs mean, only those that are on the map, and the same facts as a table. */
export function mapWords(trace, open) {
  const kinds = [...new Set(trace.steps.map((s) => s.kind))];
  const files = [...new Set(trace.files.map((f) => f.kind))];
  return [
    h('ul', { class: 'legend' }, Object.keys(SAID).filter((k) => kinds.includes(k)).map((k) => h('li', { 'data-kind': k }, SAID[k], ` ${count(trace.steps.filter((s) => s.kind === k).length)}`)),
      Object.keys(DID).filter((k) => files.includes(k)).map((k) => h('li', { 'data-file': k }, `${DID[k]} ${plural(trace.files.filter((f) => f.kind === k).length, 'file')}`)),
      [true, false, null].map((ok) => [ok, trace.proofs.filter((p) => p.ok === ok).length]).map(([ok, n]) => n > 0 && h('li', { 'data-proof': String(ok) }, `${plural(n, 'check')} ${ok ? 'passed' : ok === null ? 'not run' : 'failed'}`))),
    h('details', { class: 'astable' }, h('summary', null, 'As a table'), h('div', { class: 'scroll' }, h('table', null,
      h('thead', null, h('tr', null, ['Step', 'Call', 'At the wall', 'Files', 'Time'].map((c) => h('th', { scope: 'col' }, c)))),
      h('tbody', null, trace.steps.map((s) => h('tr', null, h('td', null, h('button', { onclick: () => open(s.step) }, s.step)), h('td', null, h('code', null, visible(s.label.slice(0, 80)))), h('td', null, SAID[s.kind]), h('td', null, [...s.files].map(([p, k]) => `${DID[k].toLowerCase()} ${p}`).join(', ')), h('td', null, s.ms ? span(s.ms) : ''))))))),
  ];
}

/** How much the model writes, second by second, over the last minute. It is measured from the text as it arrives. */
export class Signal {
  constructor() {
    this.canvas = h('canvas', { class: 'signal', 'aria-hidden': 'true' });
    this.ctx = this.canvas.getContext('2d');
    this.bits = []; // {at, n}
    this.hits = []; // {at, kind}
    this.top = 40;
  }

  add(n) {
    this.bits.push({ at: performance.now(), n });
    this.wake();
  }

  hit(kind) {
    this.hits.push({ at: performance.now(), kind });
    this.wake();
  }

  /** Characters a second, over the last three. */
  rate(now = performance.now()) {
    return Math.round(this.bits.reduce((sum, b) => sum + (now - b.at < 3000 ? b.n : 0), 0) / 3);
  }

  wake() {
    if (this.moving || still()) return;
    this.moving = true;
    const tick = (now) => {
      if (!this.canvas.isConnected || this.canvas.hidden || still()) return (this.moving = false);
      if (now - (this.last ?? 0) > pace(now)) (this.last = now), this.draw(now);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  draw(now) {
    const { ctx, canvas } = this;
    const { clientWidth: w, clientHeight: ht } = canvas;
    if (!w || !ht) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(ht * dpr)) (canvas.width = Math.round(w * dpr)), (canvas.height = Math.round(ht * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, ht);
    const long = 60_000;
    for (const k of ['bits', 'hits']) while (this[k][0] && now - this[k][0].at > long + 2000) this[k].shift();
    const n = Math.ceil(w / 3);
    const rate = new Float32Array(n + 1);
    const width = long / n;
    // Each piece of text is spread over its neighbours, so the line flows instead of jumping.
    for (const b of this.bits) {
      const at = n - (now - b.at) / width;
      for (let i = Math.max(0, Math.floor(at - 4)); i <= Math.min(n, at + 4); i++) rate[i] += (b.n / (width / 1000)) * 0.24 * Math.exp(-(((i - at) / 1.7) ** 2));
    }
    this.top += (Math.max(40, ...rate) * 1.15 - this.top) * 0.08;
    const y = (v) => ht - 3 - (v / this.top) * (ht - 8);
    const line = () => {
      ctx.beginPath();
      for (let i = 0; i <= n; i++) ctx.lineTo((i / n) * w, y(rate[i]));
    };
    const area = ctx.createLinearGradient(0, 0, 0, ht);
    area.addColorStop(0, 'rgb(255 43 61 / 0.55)');
    area.addColorStop(1, 'rgb(255 43 61 / 0)');
    line();
    ctx.lineTo(w, ht);
    ctx.lineTo(0, ht);
    ctx.fillStyle = area;
    ctx.fill();
    line();
    const edge = ctx.createLinearGradient(0, 0, w, 0);
    edge.addColorStop(0, 'rgb(150 18 34 / 0)');
    edge.addColorStop(0.6, '#ff2b3d');
    edge.addColorStop(1, '#ffd9d2');
    ctx.strokeStyle = edge;
    ctx.lineWidth = 2;
    ctx.stroke();
    for (const s of this.hits) {
      const x = w - ((now - s.at) / long) * w;
      ctx.globalAlpha = clamp(x / 60);
      ctx.fillStyle = s.kind === 'stopped' || s.kind === 'late' ? '#ff2b3d' : s.kind === 'quiet' ? '#7a3a44' : '#ffd9d2';
      ctx.fillRect(x - 1, s.kind === 'quiet' ? ht - 9 : ht - 20, 2, 18);
    }
    ctx.globalAlpha = 1;
  }
}
