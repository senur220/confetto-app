// One loader for the whole journey (owner, 12 Dec): every file the flow needs is fetched in the background, in stages, each
// starting when the one before is done, so no later screen waits. The loading screen shows stages 1 to 3; the camera steps read it too.
//   1 code     landing or scan screen opens: fonts and every code chunk of the flow
//   2 wasm     while the code is scanned or typed: the MediaPipe runtime
//   3 face     loading screen and consent: face model, then the Face Landmarker is created and warmed up
//   4 pose     during the face step (Data Saver: when the body step opens): pose model bytes only
//   5 posters  during the body step: template posters at full size
// A file that fails is tried twice more, then the flow goes on without it. Bytes are kept in memory and handed to MediaPipe
// directly (blob: URLs and model buffers), so nothing is fetched twice.

export type Stage = 'code' | 'wasm' | 'face' | 'pose' | 'posters';
const ORDER: Stage[] = ['code', 'wasm', 'face', 'pose', 'posters'];
const MP = '/mediapipe/';
// Raw sizes of the pinned files (@mediapipe/tasks-vision 1.4.0): with brotli, Content-Length is the compressed size while the
// reader counts decoded bytes, so these are the honest totals. Anything else falls back to Content-Length, then to a guess.
const KNOWN: Record<string, number> = {
  [MP + 'vision_wasm_internal.js']: 336883,
  [MP + 'vision_wasm_internal.wasm']: 14754812,
  [MP + 'face_landmarker.task']: 3758596,
  [MP + 'pose_landmarker_lite.task']: 5777746,
};
// What each stage is expected to weigh before it starts, so the bar never runs backwards when a stage adds its files.
const FONTS = ['/fonts/bricolage-800-latin.woff2', '/fonts/bricolage-800-ro.woff2', '/fonts/onest-400-800-latin.woff2', '/fonts/onest-ro.woff2'];
const WARM = 1_500_000; // creating and warming the Face Landmarker, counted as this many bytes so 100 % means ready
const GUESS = 60_000;
const PLAN: Record<Stage, number> = { code: 700_000, wasm: 15_091_695, face: 3_758_596 + WARM, pose: 5_777_746, posters: 400_000 };

type Item = { got: number; total: number; done: boolean };
const items: Record<Stage, Map<string, Item>> = { code: new Map(), wasm: new Map(), face: new Map(), pose: new Map(), posters: new Map() };
const ran = new Set<Stage>(), ended = new Set<Stage>();
const waiting = new Map<Stage, (() => void)[]>();
const subs = new Set<() => void>();
const kept: Record<string, Blob> = {};
let raf = 0;
const tell = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; subs.forEach((f) => f()); }); };

/** Bytes of the given stages, 0..1. A stage not yet started counts with its planned weight; a finished one is full. */
export function progress(stages: Stage[] = ['code', 'wasm', 'face']): number {
  let got = 0, total = 0;
  for (const s of stages) {
    let g = 0, t = 0;
    for (const it of items[s].values()) { g += it.done ? it.total : Math.min(it.got, it.total); t += it.total; }
    t = Math.max(t, PLAN[s]);
    if (ended.has(s)) g = t;
    got += g; total += t;
  }
  return total ? got / total : 0;
}
export const isDone = (s: Stage) => ended.has(s);
export const stageNow = (): Stage => ORDER.find((s) => !ended.has(s)) || 'posters';
export function subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; }
export const whenDone = (s: Stage) => (ended.has(s) ? Promise.resolve() : new Promise<void>((r) => waiting.set(s, [...(waiting.get(s) || []), r])));
/** A file of a stage once its fetch is over (undefined if it failed): starts the stage if needed. */
export function fileWhenReady(s: Stage, url: string): Promise<Blob | undefined> {
  preload(s);
  return new Promise((res) => {
    const check = () => { const it = items[s].get(url); if (kept[url] || it?.done || ended.has(s)) { off(); res(kept[url]); return true; } return false; };
    const off = subscribe(() => { check(); });
    check();
  });
}
/** A file fetched by a stage, if it arrived. */
export const file = (url: string): Blob | undefined => kept[url];
export const fileUrl = (url: string, type: string): string => (kept[url] ? URL.createObjectURL(new Blob([kept[url]], { type })) : url);

function finish(s: Stage) {
  ended.add(s); tell();
  waiting.get(s)?.forEach((r) => r()); waiting.delete(s);
}

// One file with real byte progress; the body is kept when `keep`. Three tries in all.
async function get(s: Stage, url: string, keep = false): Promise<void> {
  const it: Item = { got: 0, total: KNOWN[url] || GUESS, done: false };
  items[s].set(url, it); tell();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { credentials: 'same-origin' });
      if (!r.ok || !r.body) throw new Error(String(r.status));
      const len = Number(r.headers.get('content-length')) || 0;
      if (!KNOWN[url] && len && !r.headers.get('content-encoding')) it.total = len;
      const reader = r.body.getReader(), parts: Uint8Array[] = [];
      it.got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        it.got += value.byteLength; if (it.got > it.total) it.total = it.got;
        if (keep) parts.push(value);
        tell();
      }
      if (keep) kept[url] = new Blob(parts as BlobPart[]);
      it.done = true; tell();
      return;
    } catch { await new Promise((r) => setTimeout(r, 600 * (attempt + 1))); }
  }
  it.done = true; tell(); // given up: the flow goes on, the step that needs it shows its own fallback
}

// Something that is not a plain file (a code chunk import, the model warm-up), weighted as `bytes`.
async function task(s: Stage, name: string, bytes: number, run: () => Promise<unknown>) {
  const it: Item = { got: 0, total: bytes, done: false };
  items[s].set(name, it); tell();
  try { await run(); } catch {}
  it.done = true; tell();
}

const RUN: Record<Stage, () => Promise<unknown>> = {
  code: async () => {
    // the flow's own page and its chunks (already loaded on /b/: cache hits), the lazy chunks, the fonts
    const urls = new Set<string>();
    try {
      const html = await (await fetch('/b/', { credentials: 'same-origin' })).text();
      for (const m of html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.(?:js|css))"/g)) urls.add(m[1]);
    } catch {}
    FONTS.forEach((f) => urls.add(f));
    await Promise.all([
      ...[...urls].map((u) => get('code', u)),
      task('code', 'jsqr', 60_000, () => import('jsqr')),
      task('code', 'tasks-vision', 160_000, () => import('@mediapipe/tasks-vision')),
    ]);
  },
  wasm: () => Promise.all([get('wasm', MP + 'vision_wasm_internal.js', true), get('wasm', MP + 'vision_wasm_internal.wasm', true)]),
  face: async () => {
    await get('face', MP + 'face_landmarker.task', true);
    const { loadFace, warmFace } = await import('./faceGuide');
    await task('face', 'warm', WARM, async () => warmFace(await loadFace()));
  },
  pose: () => get('pose', MP + 'pose_landmarker_lite.task', true),
  posters: async () => {
    try {
      const { api } = await import('./api'); // with the session's Bearer token
      const ts = await api.templates();
      await Promise.all(ts.filter((t) => t.posterUrl).map((t) => get('posters', t.posterUrl!)));
    } catch {}
  },
};

async function run(s: Stage) {
  if (ran.has(s)) return whenDone(s);
  ran.add(s); tell();
  const before = ORDER[ORDER.indexOf(s) - 1];
  if (before) { void run(before); await whenDone(before); }
  await RUN[s]().catch(() => {});
  finish(s);
}

/** Starts every stage up to `s` (each after the one before). Safe to call many times. */
export function preload(s: Stage) { void run(s); }

const saveData = () => !!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
/** The face step opened: the pose model comes next, unless the phone asks to save data (then the body step loads it). */
export function faceStepOpened() { if (!saveData()) preload('pose'); }
