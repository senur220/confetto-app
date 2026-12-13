// Confetto shared behaviour, ported from design/confetto.js: icons, the living clip, the confetti engine, the ring.
// Browser only: call these from effects, never during render.

let STILL_CACHE: boolean | null = null;
// Still version: reduced motion, a weak phone, or ?still=1.
export function still(): boolean {
  if (STILL_CACHE == null) {
    const n = navigator as Navigator & { deviceMemory?: number };
    const weak = (n.deviceMemory != null && n.deviceMemory <= 2) || (n.hardwareConcurrency != null && n.hardwareConcurrency <= 2);
    STILL_CACHE = new URLSearchParams(location.search).has('still') || matchMedia('(prefers-reduced-motion: reduce)').matches || weak;
    document.documentElement.classList.toggle('still', STILL_CACHE);
  }
  return STILL_CACHE;
}

/* ---------- Icons: authored, one stroke ---------- */
export const ICONS: Record<string, [string, string]> = {
  spark: ['fill', '<path d="M12 2.5c.7 5.3 3.2 8.1 9.5 9.5-6.3 1.4-8.8 4.2-9.5 9.5-.7-5.3-3.2-8.1-9.5-9.5 6.3-1.4 8.8-4.2 9.5-9.5Z"/>'],
  check: ['', '<path d="M5 12.5l4.5 4.5L19 7.5"/>'],
  redo: ['', '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>'],
  timer: ['', '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.5 2.5M9.5 2.75h5"/>'],
  photo: ['', '<rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 15l-4.5-4.5L8 19"/>'],
  download: ['', '<path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14"/>'],
  share: ['', '<path d="M12 15V4M8 7.5l4-4 4 4"/><path d="M7 11H6a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5a2 2 0 0 0-2-2h-1"/>'],
  trash: ['', '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 11v5M14 11v5"/>'],
  eye: ['', '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>'],
  warn: ['', '<path d="M12 4 2.8 19.5h18.4L12 4ZM12 10v4.5M12 17.3v.2"/>'],
  stop: ['', '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>'],
  ticket: ['', '<path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a3 3 0 0 0 0 6v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a3 3 0 0 0 0-6Z"/><path d="M14.5 5v2.5M14.5 10.75v2.5M14.5 16.5V19"/>'],
  lock: ['', '<rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'],
  nodes: ['', '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M8.5 6h7M7.2 8.2l3.6 7.6M16.8 8.2l-3.6 7.6"/>'],
  link: ['', '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>'],
  play: ['fill', '<path d="M8 5.5v13l11-6.5-11-6.5Z"/>'],
  pause: ['', '<path d="M9 6v12M15 6v12"/>'],
  clock: ['', '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'],
};
export const icon = (name: string, cls = '') => {
  const [kind, body] = ICONS[name] || ICONS.spark;
  return `<svg class="ic ${kind ? 'ic--fill' : ''} ${cls}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
};

/* ---------- Run something only while it is on screen ---------- */
export function whileVisible(el: Element, cb: (v: boolean) => void): () => void {
  if (!('IntersectionObserver' in window)) { cb(true); return () => {}; }
  const io = new IntersectionObserver((es) => cb(es[es.length - 1].isIntersecting), { threshold: 0.01 });
  io.observe(el);
  return () => io.disconnect();
}

// Runs fn(dt, t) every frame while target is on screen. Returns a stop function.
export function loop(target: Element, fn: (dt: number, t: number) => void): () => void {
  let on = false, last = 0, t = 0, dead = false;
  const tick = (now: number) => { if (!on || dead) return; const dt = Math.min(0.1, (now - last) / 1000); last = now; t += dt; fn(dt, t); requestAnimationFrame(tick); };
  const stop = whileVisible(target, (v) => { const was = on; on = v; if (v && !was) { last = performance.now(); requestAnimationFrame(tick); } });
  return () => { dead = true; stop(); };
}

/* ---------- The living clip ----------
   Three stills take turns: the event, the person, the event again. A video file just plays. */
const SHOTS = [2.4, 4.4, 2.4]; // seconds each still stays on; the middle one is the person
const TOTAL = SHOTS[0] + SHOTS[1] + SHOTS[2];
export type Shot = { src: string; pos?: string; zoom?: number; origin?: string };
export type ClipOpt = { shots?: Shot[]; video?: string; poster?: string; badge?: boolean; start?: number; frozen?: number; extra?: string };
export type ClipHandle = { el: HTMLElement; video: HTMLVideoElement | null; stop(): void };

const esc = (s: string) => s.replace(/"/g, '&quot;');
/* The AI mark (owner's watermark, 12 Dec): a two-star sparkle and the letters AI, white fading to soft pink.
   One markup for React (components/AiMark) and for the imperative clips here. `id` names the gradient; it must be unique on the page. */
const STAR1 = 'M9.5 3C9.5 7.41828 6.41828 10.5 2 10.5C6.41828 10.5 9.5 13.5817 9.5 18C9.5 13.5817 12.5817 10.5 17 10.5C12.5817 10.5 9.5 7.41828 9.5 3Z';
const STAR2 = 'M18.5 13C18.5 15.2091 16.9591 16.75 14.75 16.75C16.9591 16.75 18.5 18.2909 18.5 20.5C18.5 18.2909 20.0409 16.75 22.25 16.75C20.0409 16.75 18.5 15.2091 18.5 13Z';
export const aiMarkSvg = (id: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.95"/><stop offset="1" stop-color="#E5B8C8" stop-opacity="0.85"/></linearGradient></defs>` +
  `<path d="${STAR1}" fill="url(#${id})"/><path d="${STAR2}" fill="url(#${id})"/></svg>`;
let markN = 0;
export const AI_MARK = () => `<span class="ai-mark" role="img" aria-label="Generat cu AI" data-clear>${aiMarkSvg(`aimark-c${++markN}`)}<span class="ai-mark__ai" aria-hidden="true">AI</span></span>`;

export function clip(el: HTMLElement, opt: ClipOpt = {}): ClipHandle {
  const STILL = still();
  const shots = opt.shots || [];
  el.setAttribute('data-occlude', '');
  // a real clip has its label burned in at the bottom left: nothing sits or darkens over it (see .clip--video)
  el.classList.toggle('clip--video', !!opt.video);
  el.innerHTML =
    `<div class="clip__media">` +
    (opt.video
      ? `<video muted loop playsinline preload="metadata" ${opt.poster ? `poster="${esc(opt.poster)}"` : ''} src="${esc(opt.video)}"></video>`
      : shots.map((s) => `<img class="clip__shot" alt="" decoding="async" src="${esc(s.src)}" style="object-position:${s.pos || '50% 50%'};--z:${s.zoom || 1};--o:${s.origin || '50% 40%'}">`).join('')) +
    `</div><div class="clip__light"></div><div class="clip__shade"></div>` +
    // every video we play is a generated clip or preview with the mark burned in: no second mark over it
    (opt.badge === false || opt.video ? '' : AI_MARK()) + (opt.extra || '');

  const imgs = [...el.querySelectorAll<HTMLElement>('.clip__shot')];
  const video = el.querySelector('video');
  let part = -1, t = (opt.start || 0) * TOTAL, last = 0, on = false, raf = 0, dead = false;
  let unwatch = () => {};

  const show = (time: number) => {
    const p = time < SHOTS[0] ? 0 : time < SHOTS[0] + SHOTS[1] ? 1 : 2;
    if (p === part) return;
    part = p;
    imgs.forEach((im, i) => im.classList.toggle('is-on', i === Math.min(p, imgs.length - 1)));
  };
  const tick = (now: number) => {
    raf = 0;
    if (!on || dead) return;
    t = (t + Math.min(0.1, (now - last) / 1000)) % TOTAL; last = now;
    show(t);
    raf = requestAnimationFrame(tick);
  };

  if (STILL || opt.frozen != null) {
    show(opt.frozen != null ? opt.frozen * TOTAL : SHOTS[0] + SHOTS[1] * 0.45);
    if (opt.frozen != null && !STILL) imgs.forEach((im) => (im.style.animationPlayState = 'paused'));
  } else {
    show(t);
    unwatch = whileVisible(el, (v) => {
      on = v;
      if (video) { if (v) video.play().catch(() => {}); else video.pause(); }
      if (v && !raf && imgs.length > 1) { last = performance.now(); raf = requestAnimationFrame(tick); }
    });
  }
  return { el, video, stop() { dead = true; unwatch(); if (raf) cancelAnimationFrame(raf); } };
}

// A clip "programme": start and end are the event (a tight crop on the stage side of a still), the middle is the person.
export const programme = (wall: string[], i = 0): Shot[] => {
  const n = wall.length;
  const you = wall[i % n], a = wall[(i + 1) % n], b = wall[(i + 2) % n];
  return [
    { src: a, pos: '50% 0%', zoom: 2.1, origin: '62% 14%' },
    { src: you, pos: '50% 30%', zoom: 1, origin: '50% 42%' },
    { src: b, pos: '50% 0%', zoom: 2.3, origin: '30% 20%' },
  ];
};

/* ---------- Confetti: one canvas, three depth bands ----------
   far: small, slow, dim. mid. near: large, fast, slightly blurred.
   Pieces fade out over anything marked [data-clear] (words, buttons, badges).
   Far and mid pieces also vanish over [data-occlude] (the clip): they pass behind it, near pieces pass in front. */
type Band = { n: number; size: [number, number]; vy: [number, number]; sway: number; alpha: number; blur: number };
const BANDS: Band[] = [
  { n: 80, size: [3, 5], vy: [16, 30], sway: 8, alpha: 0.5, blur: 0 },
  { n: 44, size: [6, 10], vy: [40, 66], sway: 18, alpha: 0.9, blur: 0 },
  { n: 13, size: [15, 24], vy: [92, 140], sway: 34, alpha: 0.95, blur: 2.2 },
];
type Piece = { b: number; x: number; y: number; vx: number; vy: number; w: number; h: number; rot: number; vr: number; flip: number; vf: number; ph: number; col: number; a: number; burst: boolean; life: number };
type Rect = { l: number; t: number; r: number; b: number; kind: number };
const cssColor = (v: string) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

export class Confetti {
  c: HTMLCanvasElement; ctx: CanvasRenderingContext2D; root: ParentNode; density: number; bands: Band[]; fall: boolean;
  pieces: Piece[] = []; rects: Rect[] = []; wind = 0; on = false; raf = 0; last = 0; sinceMeasure = 1;
  cols: [string, string][]; sprites: Record<string, HTMLCanvasElement> | null = null;
  dpr = 1; w = 0; h = 0; STILL: boolean; private offs: (() => void)[] = [];

  // opt.bands and opt.colors replace the defaults; opt.calm: the pieces only fall, no wind from the scroll
  constructor(canvas: HTMLCanvasElement, opt: { root?: ParentNode; density?: number; fall?: boolean; bands?: Band[]; colors?: string[]; calm?: boolean } = {}) {
    this.STILL = still();
    this.c = canvas; this.ctx = canvas.getContext('2d')!;
    this.root = opt.root || document;
    this.density = opt.density ?? 1;
    this.bands = opt.bands || BANDS;
    this.fall = opt.fall !== false; // false: bursts only
    // paper white, cream, the accent and its light sibling; each has a darker back face
    const cols = opt.colors || ['#ffffff', cssColor('--paper') || '#f1e9d8', cssColor('--accent'), cssColor('--accent-text'), '#ffffff', cssColor('--accent')];
    this.cols = cols.map((c) => [c, `color-mix(in oklab, ${c} 62%, black)`]);
    this.resize();
    if (this.fall) this.seed();
    const onResize = () => { this.resize(); if (this.STILL) this.draw(); };
    addEventListener('resize', onResize);
    this.offs.push(() => removeEventListener('resize', onResize));
    if (this.STILL) { this.measure(); this.pieces.forEach((p) => (p.a = this.target(p))); this.draw(); return; }
    let ly = scrollY;
    const onScroll = () => { const d = scrollY - ly; ly = scrollY; if (!opt.calm) this.wind = Math.max(-260, Math.min(260, this.wind + d * 2.2)); this.sinceMeasure = 1; };
    addEventListener('scroll', onScroll, { passive: true });
    this.offs.push(() => removeEventListener('scroll', onScroll));
    this.offs.push(whileVisible(canvas, (v) => { this.on = v; if (v && !this.raf) { this.last = performance.now(); this.raf = requestAnimationFrame((t) => this.frame(t)); } }));
  }
  destroy() { this.on = false; this.offs.forEach((f) => f()); if (this.raf) cancelAnimationFrame(this.raf); }
  resize() {
    const r = this.c.getBoundingClientRect();
    this.dpr = Math.min(2, devicePixelRatio || 1);
    this.w = r.width; this.h = r.height;
    this.c.width = Math.round(r.width * this.dpr); this.c.height = Math.round(r.height * this.dpr);
    this.sinceMeasure = 1;
  }
  make(b: number, band: Band, anywhere: boolean): Piece {
    const s = rnd(band.size[0], band.size[1]);
    return {
      b, x: rnd(-20, this.w + 20), y: anywhere ? rnd(-20, this.h) : rnd(-60, -10), vx: 0, vy: rnd(band.vy[0], band.vy[1]),
      w: s, h: s * rnd(0.5, 0.8), rot: rnd(0, 6.28), vr: rnd(-1.6, 1.6), flip: rnd(0, 6.28), vf: rnd(1.5, 5), ph: rnd(0, 6.28),
      col: (Math.random() * this.cols.length) | 0, a: 0, burst: false, life: 1,
    };
  }
  seed() {
    const k = Math.max(0.5, Math.min(3, (this.w * this.h) / (390 * 844))) * this.density;
    this.bands.forEach((band, b) => { for (let i = 0; i < Math.round(band.n * k); i++) this.pieces.push(this.make(b, band, true)); });
  }
  // n pieces thrown from (x, y) toward `angle` (radians, 0 = right, -PI/2 = up)
  burst(x: number, y: number, n = 28, angle = -Math.PI / 2, spread = 0.9, power = 620) {
    if (this.STILL) return;
    for (let i = 0; i < n; i++) {
      const b = i % 5 === 0 ? 2 : i % 2 ? 1 : 0, p = this.make(b, this.bands[b], true);
      const a = angle + rnd(-spread, spread), v = power * rnd(0.45, 1) * (0.7 + b * 0.25);
      Object.assign(p, { x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, burst: true, a: 1 });
      this.pieces.push(p);
    }
  }
  measure() {
    const cr = this.c.getBoundingClientRect(), out: Rect[] = [];
    const add = (el: Element, kind: number) => {
      const r = el.getBoundingClientRect();
      if (!r.width || r.bottom < cr.top || r.top > cr.bottom || r.right < cr.left || r.left > cr.right) return;
      if (kind === 0 && getComputedStyle(el).opacity === '0') return;
      out.push({ l: r.left - cr.left, t: r.top - cr.top, r: r.right - cr.left, b: r.bottom - cr.top, kind });
    };
    this.root.querySelectorAll('h1,h2,h3,p,label,.btn,.ai-mark,.chip,.wordmark,[data-clear]').forEach((el) => add(el, 0));
    this.root.querySelectorAll('[data-occlude]').forEach((el) => add(el, 1));
    this.rects = out; this.sinceMeasure = 0;
  }
  target(p: Piece) {
    let m = 1;
    for (const r of this.rects) {
      if (r.kind === 1 && p.b === 2) continue;
      const dx = Math.max(r.l - p.x, 0, p.x - r.r), dy = Math.max(r.t - p.y, 0, p.y - r.b);
      const reach = r.kind === 1 ? 5 : 22 + p.w;
      const d = Math.hypot(dx, dy) / reach;
      if (d < m) m = d;
      if (m <= 0) return 0;
    }
    return m;
  }
  frame(now: number) {
    this.raf = 0;
    if (!this.on) return;
    const dt = Math.min(0.05, (now - this.last) / 1000); this.last = now;
    this.sinceMeasure += dt;
    if (this.sinceMeasure > 0.5) this.measure();
    this.wind *= Math.pow(0.04, dt);
    const t = now / 1000;
    for (let i = this.pieces.length - 1; i >= 0; i--) {
      const p = this.pieces[i], band = this.bands[p.b], depth = (p.b + 1) / 3;
      if (p.burst) {
        p.vx *= Math.pow(0.12, dt); p.vy = p.vy * Math.pow(0.2, dt) + 520 * dt; p.life -= dt * 0.28;
        p.x += p.vx * dt; p.y += p.vy * dt;
        if (p.life <= 0 || p.y > this.h + 40) { this.pieces.splice(i, 1); continue; }
      } else {
        p.x += (Math.sin(t * 0.9 + p.ph) * band.sway + this.wind * 0.25 * depth) * dt;
        p.y += (p.vy + Math.abs(this.wind) * 0.5 * depth) * dt;
        if (p.y > this.h + 30) Object.assign(p, this.make(p.b, band, false));
        if (p.x < -30) p.x = this.w + 20; else if (p.x > this.w + 30) p.x = -20;
      }
      p.rot += p.vr * dt; p.flip += p.vf * dt;
      const want = this.target(p) * (p.burst ? Math.min(1, p.life * 2.5) : 1);
      p.a += (want - p.a) * Math.min(1, dt * 9);
    }
    this.draw();
    this.raf = requestAnimationFrame((tt) => this.frame(tt));
  }
  sprite(col: number, face: number, blur: number) {
    const key = col + '-' + face;
    this.sprites ||= {};
    if (!this.sprites[key]) {
      const s = document.createElement('canvas'); s.width = s.height = 64;
      const x = s.getContext('2d')!;
      x.filter = `blur(${blur}px)`; x.fillStyle = this.cols[col][face]; x.fillRect(14, 20, 36, 24);
      this.sprites[key] = s;
    }
    return this.sprites[key];
  }
  draw() {
    const { ctx, dpr } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.c.width, this.c.height);
    for (const p of this.pieces) {
      if (p.a < 0.02) continue;
      const band = this.bands[p.b], f = Math.cos(p.flip), face = f < 0 ? 1 : 0;
      const cos = Math.cos(p.rot) * dpr, sin = Math.sin(p.rot) * dpr, sy = Math.max(0.12, Math.abs(f));
      ctx.setTransform(cos, sin, -sin * sy, cos * sy, p.x * dpr, p.y * dpr);
      ctx.globalAlpha = band.alpha * p.a;
      if (band.blur) {
        const k = p.w / 36; // sprite holds a 36x24 piece in a 64 box
        ctx.drawImage(this.sprite(p.col, face, band.blur), -32 * k, -32 * k, 64 * k, 64 * k);
      } else {
        ctx.fillStyle = this.cols[p.col][face];
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      }
    }
    ctx.globalAlpha = 1;
  }
}

/* ---------- The capture ring's arcs: front on top, then left, then right; each fills with --f1..--f3 ---------- */
export const ring = (g: SVGGElement) => {
  const pt = (deg: number) => { const r = ((deg - 90) * Math.PI) / 180; return `${(50 + 48 * Math.cos(r)).toFixed(2)} ${(50 + 48 * Math.sin(r)).toFixed(2)}`; };
  const arc = (a: number, b: number) => `M${pt(a)} A48 48 0 0 1 ${pt(b)}`;
  g.innerHTML = ([[-52, 52, 'f1'], [188, 292, 'f2'], [68, 172, 'f3']] as const)
    .map(([a, b, v]) => `<path class="ring__track" d="${arc(a, b)}"/><path class="ring__arc" pathLength="100" style="--f:var(--${v},0)" d="${arc(a, b)}"/>`).join('');
};

/* ---------- A drawn ticket code. Decoration only: it encodes nothing. ---------- */
export const qr = (svg: SVGSVGElement, seed = 7) => {
  const bit = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >> 16) & 1;
  const finder = (x: number, y: number) => (x < 7 && y < 7) || (x > 13 && y < 7) || (x < 7 && y > 13);
  const fb = (x: number, y: number) => { const u = x > 13 ? x - 14 : x, v = y > 13 ? y - 14 : y; return u === 0 || u === 6 || v === 0 || v === 6 || (u > 1 && u < 5 && v > 1 && v < 5); };
  let q = '';
  for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) if (finder(x, y) ? fb(x, y) : bit()) q += `<rect x="${x}" y="${y}" width="1.02" height="1.02"/>`;
  svg.setAttribute('viewBox', '0 0 21 21');
  svg.innerHTML = `<g fill="currentColor">${q}</g>`;
};

// A tap anywhere sends a small burst. Returns the off switch.
export const tapBursts = (conf: Confetti) => {
  const on = (e: PointerEvent) => { const r = conf.c.getBoundingClientRect(); conf.burst(e.clientX - r.left, e.clientY - r.top, 14, -Math.PI / 2, 1.5, 300); };
  addEventListener('pointerdown', on, { passive: true });
  return () => removeEventListener('pointerdown', on);
};

export const flash = (f: HTMLElement | null) => { if (!f) return; f.classList.remove('is-on'); void f.offsetWidth; f.classList.add('is-on'); };
