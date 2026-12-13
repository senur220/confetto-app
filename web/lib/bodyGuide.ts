// Live body guidance (CONTRACT.md, changed 12 Dec 15:05): what the phone checks before it takes the whole-body photo by itself,
// and the same check, once, on a photo chosen from the gallery. Runs only on the device: MediaPipe Pose Landmarker (lite model,
// Apache-2.0), served from our own origin. Nothing but the one chosen photo is uploaded. The server check stays the real gate.
import type { PoseLandmarker, PoseLandmarkerResult } from '@mediapipe/tasks-vision';

// Starting numbers from the director (12 Dec), made instant after the owner's first phone test: no stillness gate. The photo is taken
// as soon as the whole body is in frame (and the sharpest frame of that moment is kept). Lines marked "ours" are not from him.
export const TB = {
  vis: 0.6, //                 nose, shoulders, hips, knees, ankles: each seen with at least this confidence
  hMin: 0.6, hMax: 0.9, //     head to ankle, fraction of the frame height
  centre: 1 / 6, //            body centre within the middle third: at most this far from the middle
  level: 0.18, //              shoulders roughly level: height difference / shoulder width (ours)
  facing: 0.14, //             facing the phone: shoulder width / body height; side-on is about half this (ours)
  black: 35, //                mean brightness of the body box under this: no photo
  dark: 60, bright: 215, //    advice only, 0..255
  backlight: 1.5, backlightBg: 190, // as for the face (ours)
  inRange: 0.15, //            seconds in frame (two detections at least); the sharpest frame of that run is kept
  otherBody: 0.5, //           a second person counts from half the main one's height: the crowd far behind does not (ours)
  settle: 0.4, fallbackAfter: 15,
};
export const ASPECT = 3 / 4; // the body frame on screen
// the visible part of the frame, like object-fit: cover (faceGuide.cropOf; repeated so the rules load in the node self-check)
const cropOf = (vw: number, vh: number, a: number) => { const va = vw / vh; return va > a ? { x: (1 - a / va) / 2, y: 0, w: a / va, h: 1 } : { x: 0, y: (1 - va / a) / 2, w: 1, h: va / a }; };

// Words from the director (12 Dec), most important first.
export const BODY_PROBLEMS = {
  none: 'Nu te vedem.',
  many: 'Mai e cineva în cadru. Rămâi doar tu.',
  feet: 'Dă-te mai în spate, nu ți se văd picioarele.',
  head: 'Nu ți se vede capul.',
  far: 'Vino mai aproape.',
  centre: 'Vino în mijloc.',
  facing: 'Stai drept, cu fața spre telefon.',
  dark: 'E prea întuneric.',
  backlight: 'Lumina vine din spate.',
} as const;
export type BodyProblem = keyof typeof BODY_PROBLEMS;

// Landmark numbers of the 33-point pose model.
export const P = { nose: 0, shL: 11, shR: 12, hipL: 23, hipR: 24, kneeL: 25, kneeR: 26, ankL: 27, ankR: 28 };

export type BodyMetrics = {
  people: number;
  head: boolean; shoulders: [boolean, boolean]; hips: boolean; knees: boolean; feet: boolean; // seen
  h: number; cx: number; // head-to-ankle height and body centre, fractions of the visible frame
  level: number; facing: number;
  light: number; bg: number; // mean brightness of the body box and of the rest
};

/** The line to show (most important first) and whether it stops the photo. Out of frame, a second person or black stop it;
 *  centring, facing and light are advice in the strip, and the photo still goes ahead. */
export function judgeBody(m: BodyMetrics): { problem: BodyProblem | null; block: boolean } {
  const stop = (problem: BodyProblem) => ({ problem, block: true });
  if (m.people === 0) return stop('none');
  if (m.people > 1) return stop('many');
  if (!m.feet || !m.knees || m.h > TB.hMax) return stop('feet');
  if (!m.head) return stop('head');
  if (m.h < TB.hMin) return stop('far');
  if (m.light < TB.black) return stop('dark');
  const backlit = m.bg > m.light * TB.backlight && m.bg > TB.backlightBg;
  const problem: BodyProblem | null =
    Math.abs(m.cx - 0.5) > TB.centre ? 'centre' :
    !m.shoulders[0] || !m.shoulders[1] || !m.hips || m.level > TB.level || m.facing < TB.facing ? 'facing' :
    backlit ? 'backlight' : m.light < TB.dark ? 'dark' : null;
  return { problem, block: false };
}

type Src = HTMLVideoElement | HTMLCanvasElement | HTMLImageElement | ImageBitmap;
const size = (s: Src) => s instanceof HTMLVideoElement ? [s.videoWidth, s.videoHeight] : s instanceof HTMLImageElement ? [s.naturalWidth, s.naturalHeight] : [s.width, s.height];
export type Spot = { x: number; y: number } | null; // a badge place in the visible frame (unmirrored), null when not seen

/** Measures one detection. `box` is the body in the visible frame (for sharpness); `spots` place the tick badges (head, shoulders, feet). */
export function measureBody(res: PoseLandmarkerResult, src: Src, small: CanvasRenderingContext2D, aspect = ASPECT) {
  const none = { people: 0, head: false, shoulders: [false, false] as [boolean, boolean], hips: false, knees: false, feet: false, h: 0, cx: 0, level: 0, facing: 0, light: 0, bg: 0 };
  if (!res.landmarks.length) return { m: none, box: null, spots: [null, null, null, null] as Spot[] };
  const [vw, vh] = size(src), c = cropOf(vw, vh, aspect);
  const toC = (p: { x: number; y: number }) => ({ x: (p.x - c.x) / c.w, y: (p.y - c.y) / c.h });
  const tall = res.landmarks.map((l) => { let a = 1, b = 0; for (const p of l) { a = Math.min(a, p.y); b = Math.max(b, p.y); } return b - a; });
  const top = tall.indexOf(Math.max(...tall));
  const people = tall.some((t, k) => k !== top && t >= tall[top] * TB.otherBody) ? 2 : 1;
  const l = res.landmarks[top];
  const inFrame = (k: number) => { const q = toC(l[k]); return (l[k].visibility ?? 1) >= TB.vis && q.x >= 0 && q.x <= 1 && q.y >= 0 && q.y <= 1; };
  const seen = (...ks: number[]) => ks.every(inFrame);
  const nose = toC(l[P.nose]), sL = toC(l[P.shL]), sR = toC(l[P.shR]);
  const shY = (sL.y + sR.y) / 2, ankY = (toC(l[P.ankL]).y + toC(l[P.ankR]).y) / 2;
  const headTop = nose.y - 0.6 * (shY - nose.y); // the top of the head is about this far above the nose
  const h = ankY - headTop;
  const shW = Math.abs(sL.x - sR.x);
  const xs = l.map((p) => toC(p).x), ys = l.map((p) => toC(p).y);
  const box = { x: Math.max(0, Math.min(...xs)), y: Math.max(0, headTop), w: 0, h: 0 };
  box.w = Math.min(1, Math.max(...xs)) - box.x; box.h = Math.min(1, Math.max(...ys)) - box.y;

  // brightness: the visible frame drawn small; the body box against the rest
  const W = small.canvas.width, H = small.canvas.height;
  small.drawImage(src as CanvasImageSource, c.x * vw, c.y * vh, c.w * vw, c.h * vh, 0, 0, W, H);
  const d = small.getImageData(0, 0, W, H).data;
  let sb = 0, nb = 0, so = 0, no = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, v = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    if (x >= box.x * W && x < (box.x + box.w) * W && y >= box.y * H && y < (box.y + box.h) * H) { sb += v; nb++; } else { so += v; no++; }
  }
  const m = {
    people, head: seen(P.nose) && headTop >= 0, shoulders: [seen(P.shL), seen(P.shR)] as [boolean, boolean],
    hips: seen(P.hipL, P.hipR), knees: seen(P.kneeL, P.kneeR), feet: seen(P.ankL, P.ankR),
    h, cx: (Math.min(...xs) + Math.max(...xs)) / 2, level: shW ? Math.abs(sL.y - sR.y) / shW : 1, facing: h > 0 ? shW / h : 0,
    light: nb ? sb / nb : 0, bg: no ? so / no : 0,
  };
  const feet = { x: (toC(l[P.ankL]).x + toC(l[P.ankR]).x) / 2, y: ankY };
  const spots: Spot[] = [m.head ? { x: nose.x, y: headTop } : null, m.shoulders[0] ? sL : null, m.shoulders[1] ? sR : null, m.feet ? feet : null];
  return { m, box, spots };
}

/* ---------- The model: the face model is freed first; the pose model bytes come from the loader (stage 4) ---------- */
const MODEL = '/mediapipe/pose_landmarker_lite.task';
let loading: Promise<PoseLandmarker> | null = null;
export function loadPose(cpuOnly = false): Promise<PoseLandmarker> {
  if (cpuOnly) freePose();
  return (loading ??= (async () => {
    const { fileset, freeFace } = await import('./faceGuide');
    freeFace(); // one model in memory at a time
    const [{ PoseLandmarker }, blob] = await Promise.all([
      import('@mediapipe/tasks-vision'), import('./preload').then((l) => l.fileWhenReady('pose', MODEL)),
    ]);
    const files = await fileset();
    const model = blob ? { modelAssetBuffer: new Uint8Array(await blob.arrayBuffer()) } : { modelAssetPath: MODEL };
    const make = (delegate: 'GPU' | 'CPU') => PoseLandmarker.createFromOptions(files, { baseOptions: { ...model, delegate }, runningMode: 'VIDEO', numPoses: 2 });
    if (cpuOnly) return make('CPU');
    try { return await make('GPU'); } catch { return await make('CPU'); }
  })().catch((e) => { loading = null; throw e; }));
}
/* ---------- The generator's copy: the body photo from the chin down (director, 13 Dec); the guest never sees it ---------- */
type Lm = { x: number; y: number; visibility?: number };
/** The cut line as a fraction of the image height (mouth 9/10, shoulders 11/12), or null when it cannot be trusted. */
export function cutAt(l: Lm[] | undefined): number | null {
  if (!l || [9, 10, 11, 12].some((k) => !l[k] || (l[k].visibility ?? 1) < TB.vis)) return null;
  const mouth = (l[9].y + l[10].y) / 2, sh = (l[11].y + l[12].y) / 2, y = mouth + 0.45 * (sh - mouth);
  return y >= 0.05 && y <= 0.45 ? y : null;
}
/** The same JPEG with everything above the chin cropped away, or null (no model in time, no person, low confidence, odd cut, any error). Never more than ~1 s. */
export function headless(jpeg: Blob): Promise<Blob | null> {
  const work = async () => {
    const lm = await Promise.race([loadPose(), new Promise<null>((r) => setTimeout(() => r(null), 800))]);
    if (!lm) return null;
    const bmp = await createImageBitmap(jpeg);
    try {
      const ls = lm.detectForVideo(bmp, performance.now()).landmarks;
      const tall = ls.map((l) => Math.max(...l.map((p) => p.y)) - Math.min(...l.map((p) => p.y)));
      const f = cutAt(ls[tall.indexOf(Math.max(...tall))]);
      if (f == null) return null;
      const y = Math.round(f * bmp.height), c = document.createElement('canvas');
      c.width = bmp.width; c.height = bmp.height - y;
      c.getContext('2d')!.drawImage(bmp, 0, y, c.width, c.height, 0, 0, c.width, c.height);
      return await new Promise<Blob | null>((res) => c.toBlob(res, 'image/jpeg', 0.85)); // the main photo's quality (camera.toJpeg)
    } finally { bmp.close(); }
  };
  return Promise.race([work(), new Promise<null>((r) => setTimeout(() => r(null), 1000))]).catch(() => null);
}

export function freePose() {
  const p = loading; loading = null;
  p?.then((f) => f.close()).catch(() => {});
}
