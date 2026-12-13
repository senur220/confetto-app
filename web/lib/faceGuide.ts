// Live face guidance (CONTRACT.md, changed 12 Dec 14:40): what the phone checks on each camera frame before it takes a face photo by itself.
// Runs only on the device: MediaPipe Face Landmarker (Apache-2.0), every file served from our own origin under /mediapipe/.
// No video and no detection data leave the phone. This is guidance and photo quality, not identity proof.
import type { FaceLandmarker, FaceLandmarkerResult } from '@mediapipe/tasks-vision';

// Wide ranges after the owner's first phone test (director, 12 Dec): the photo is taken the moment the pose is in range and the
// frame is sharp. Only no face, a second face and a far too dark face stop it; light, distance and centring are advice in the strip.
export const T = {
  frontYaw: 18, frontPitch: 20, // degrees: front and smile poses
  turnMin: 14, turnMax: 60, //     degrees: head turned to one side; taken as soon as it passes turnMin
  smile: 0.3, smileRise: 0.15, //  mean mouth-smile above this, or this much above the guest's own value on the front photo
  faceMin: 0.22, faceMax: 0.85, // face height / visible frame: the photo is taken inside this
  inside: 0.5, //                  face centre anywhere inside the circle
  black: 35, //                    mean face brightness under this: no photo
  blinkFront: 0.5, blinkTurn: 0.6, // eyes open: both eye-blink scores under this (front and smile / the turns)
  eyesWait: 1.5, //                seconds in range waiting for an open-eyed frame, then the best frame anyway
  inRange: 0.15, //                seconds in range (two detections at least); the sharpest frame of that run is kept
  // advice only, the photo still goes ahead
  near: 0.35, wide: 0.65, center: 0.14, dark: 70, bright: 210, backlight: 1.5, backlightBg: 190, shadow: 1.6,
  otherFace: 0.5, //               a second face counts only from this size of the main face: the crowd behind does not (ours)
  settle: 0.4, //                  a line must last this long before it shows (no flicker)
  fallbackAfter: 15, //            seconds without the model: the chevron takes the photo
};

export type Pose = 'front' | 'left' | 'right' | 'smile';
// Words from the owner (12 Dec 14:40). "bright" is ours and still needs his OK.
export const PROBLEMS = {
  none: 'Nu te vedem. Adu fața în cadru.',
  many: 'Mai e cineva în cadru. Rămâi doar tu.',
  dark: 'E prea întuneric. Caută un loc cu mai multă lumină.',
  bright: 'E prea multă lumină pe față. Fă un pas spre umbră.',
  backlight: 'Lumina vine din spate. Întoarce-te cu fața spre lumină.',
  shadow: 'Ai umbre pe față. Întoarce-te puțin spre lumină.',
  far: 'Vino mai aproape.',
  close: 'Dă-te puțin mai în spate.',
  center: 'Adu fața în mijlocul cadrului.',
} as const;
export type Problem = keyof typeof PROBLEMS;

/** One frame, measured. Lengths are fractions of the visible frame (the crop the guest sees in the circle). */
export type Metrics = {
  faces: number;
  h: number; cx: number; cy: number; // face height, centre (0..1 in the visible frame)
  yaw: number; //   degrees, + = turned to the guest's own left
  pitch: number; // degrees, up or down (size only)
  smile: number; // 0..1
  blink: number; // the larger of the two eye-blink scores, 0..1
  face: number; bg: number; //  mean brightness of the face and of the rest of the frame, 0..255
  halves: [number, number]; //  mean brightness of the two halves of the face
};

const front = (p: Pose) => p === 'front' || p === 'smile';
const clamp = (x: number) => Math.max(0, Math.min(1, x));
/** The smile that counts: the fixed level, or a clear rise on the guest's own neutral face, whichever is lower. */
export const smileAt = (neutral?: number) => (neutral == null ? T.smile : Math.min(T.smile, neutral + T.smileRise)); // no front photo yet: the fixed level

/** The line for the strip and whether the photo can be taken. `block`: the problem stops the photo; otherwise it is advice. */
export function judge(m: Metrics, p: Pose, neutral?: number): { problem: Problem | null; block: boolean; pose: boolean } {
  if (m.faces === 0) return { problem: 'none', block: true, pose: false };
  if (m.faces > 1) return { problem: 'many', block: true, pose: false };
  if (m.face < T.black) return { problem: 'dark', block: true, pose: false };
  const off = Math.hypot(m.cx - 0.5, m.cy - 0.5);
  const backlit = m.bg > m.face * T.backlight && m.bg > T.backlightBg;
  const problem: Problem | null =
    backlit ? 'backlight' : m.face < T.dark ? 'dark' : m.face > T.bright ? 'bright' :
    front(p) && Math.max(...m.halves) > Math.min(...m.halves) * T.shadow ? 'shadow' :
    m.h < T.near ? 'far' : m.h > T.wide ? 'close' : off > T.center ? 'center' : null;
  const framed = m.h >= T.faceMin && m.h <= T.faceMax && off <= T.inside;
  const facing = Math.abs(m.yaw) <= T.frontYaw && Math.abs(m.pitch) <= T.frontPitch;
  const d = p === 'left' ? m.yaw : -m.yaw;
  const pose = framed && (p === 'front' ? facing : p === 'smile' ? facing && m.smile > smileAt(neutral) : d >= T.turnMin && d <= T.turnMax);
  return { problem, block: false, pose };
}

/** Eyes open enough for this pose's photo. Never a message: the page waits up to T.eyesWait for such a frame. */
export const eyesOpen = (m: Metrics, p: Pose) => m.blink < (front(p) ? T.blinkFront : T.blinkTurn);

/** How near the guest is to the pose, 0..1, for the percentage ring. 1 exactly when the pose is in range; it moves with the first degree of a turn. */
export function closeness(m: Metrics, p: Pose, neutral?: number): number {
  if (m.faces !== 1) return 0;
  let turn: number;
  if (front(p)) turn = clamp(1 - (Math.abs(m.yaw) - T.frontYaw) / 25) * clamp(1 - (Math.abs(m.pitch) - T.frontPitch) / 25);
  else {
    const d = p === 'left' ? m.yaw : -m.yaw;
    turn = d > T.turnMax ? clamp(1 - (d - T.turnMax) / 20) : clamp(d / T.turnMin);
  }
  const smile = p === 'smile' ? clamp(m.smile / smileAt(neutral)) : 1;
  const size = m.h < T.faceMin ? m.h / T.faceMin : m.h > T.faceMax ? T.faceMax / m.h : 1;
  return turn * smile * Math.sqrt(clamp(size));
}

/* ---------- The model: created by the loader during the loading screen and consent, freed when the face step ends ---------- */
const MP = '/mediapipe/', MODEL = MP + 'face_landmarker.task';
/** The runtime files from the shared loader (blob: URLs, nothing fetched twice); the plain paths if the loader gave up on them. */
export async function fileset() {
  const { fileUrl, whenDone } = await import('./preload'); // lazy, so the rules above stay importable by the node self-check
  await whenDone('wasm');
  return { wasmLoaderPath: fileUrl(MP + 'vision_wasm_internal.js', 'text/javascript'), wasmBinaryPath: fileUrl(MP + 'vision_wasm_internal.wasm', 'application/wasm') };
}
let loading: Promise<FaceLandmarker> | null = null;
export const faceInfo = { delegate: '' }; // which delegate the model runs on, for the face-live numbers
export function loadFace(cpuOnly = false): Promise<FaceLandmarker> {
  if (cpuOnly) freeFace();
  return (loading ??= (async () => {
    const [{ FaceLandmarker }, files, blob] = await Promise.all([import('@mediapipe/tasks-vision'), fileset(), import('./preload').then((l) => l.fileWhenReady('face', MODEL))]);
    const model = blob ? { modelAssetBuffer: new Uint8Array(await blob.arrayBuffer()) } : { modelAssetPath: MODEL };
    const make = (delegate: 'GPU' | 'CPU') => FaceLandmarker.createFromOptions(files, {
      baseOptions: { ...model, delegate },
      runningMode: 'VIDEO', numFaces: 2, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
    });
    if (cpuOnly) { faceInfo.delegate = 'CPU'; return make('CPU'); }
    try { const f = await make('GPU'); faceInfo.delegate = 'GPU'; return f; }
    catch { faceInfo.delegate = 'CPU'; return await make('CPU'); } // some phones have no usable WebGL
  })().catch((e) => { loading = null; throw e; }));
}
/** One detection on a blank frame: shaders and buffers are set up now, so the first camera frame is instant. */
export function warmFace(f: FaceLandmarker) {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  c.getContext('2d')!.fillRect(0, 0, 64, 64);
  try { f.detectForVideo(c, performance.now()); } catch {}
}
export function freeFace() {
  const p = loading; loading = null;
  p?.then((f) => f.close()).catch(() => {});
}

/* ---------- One frame to Metrics ---------- */
// The part of the camera frame the guest sees: the circle's square box cut from the middle of the frame, like object-fit: cover.
export function cropOf(vw: number, vh: number, aspect = 1) {
  const va = vw / vh;
  return va > aspect ? { x: (1 - aspect / va) / 2, y: 0, w: aspect / va, h: 1 } : { x: 0, y: (1 - va / aspect) / 2, w: 1, h: va / aspect };
}
const NOSE = 1, CHEEK_R = 234, CHEEK_L = 454; // image left / right cheek points of the 478-point mesh

type Small = { ctx: CanvasRenderingContext2D; w: number; h: number };
export function smallCanvas(w = 48, h = 64): Small {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  return { ctx: c.getContext('2d', { willReadFrequently: true })!, w, h };
}

/** Measures what judge() needs from one detection. The landmarks are fractions, so the model may read a smaller copy of the frame. */
export function measure(res: FaceLandmarkerResult, video: HTMLVideoElement, s: Small, fs: Small): Metrics & { box: { x: number; y: number; w: number; h: number }; lm: { x: number; y: number }[] } | { faces: 0 | 2 } {
  if (!res.faceLandmarks.length) return { faces: 0 };
  const hs = res.faceLandmarks.map((f) => { let a = 1, b = 0; for (const p of f) { a = Math.min(a, p.y); b = Math.max(b, p.y); } return b - a; });
  const top = hs.indexOf(Math.max(...hs));
  if (hs.some((h, k) => k !== top && h >= hs[top] * T.otherFace)) return { faces: 2 };
  const crop = cropOf(video.videoWidth, video.videoHeight);
  const lm = res.faceLandmarks[top];
  const toC = (p: { x: number; y: number }) => ({ x: (p.x - crop.x) / crop.w, y: (p.y - crop.y) / crop.h });
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of lm) { const q = toC(p); x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); }
  const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };

  // yaw: the size from the transformation matrix, the side from the nose against the cheeks (no sign convention to trust)
  const off = (lm[NOSE].x - (lm[CHEEK_R].x + lm[CHEEK_L].x) / 2) / Math.max(1e-3, Math.abs(lm[CHEEK_L].x - lm[CHEEK_R].x));
  const m = res.facialTransformationMatrixes?.[top]?.data;
  const size = m ? Math.abs(Math.atan2(m[8], m[10])) * 180 / Math.PI : Math.asin(Math.min(1, Math.abs(off) * 2)) * 180 / Math.PI;
  const yaw = Math.sign(off) * size; // the camera frame is not mirrored: nose to the image's right = the guest's own left
  const pitch = m ? Math.atan2(m[9], Math.hypot(m[8], m[10])) * 180 / Math.PI : 0;

  const bs = res.faceBlendshapes?.[top]?.categories || [];
  const sc = (name: string) => bs.find((c) => c.categoryName === name)?.score ?? 0;
  const smile = (sc('mouthSmileLeft') + sc('mouthSmileRight')) / 2;
  const blink = Math.max(sc('eyeBlinkLeft'), sc('eyeBlinkRight'));

  // brightness: the face (inner 70 % of its box) drawn on its own small canvas, so a far face is read as well as a near one;
  // the background is the visible frame drawn small, minus the face box
  const vw = video.videoWidth, vh = video.videoHeight;
  const luma = (d: Uint8ClampedArray, i: number) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  fs.ctx.drawImage(video, (crop.x + (box.x + box.w * 0.15) * crop.w) * vw, (crop.y + (box.y + box.h * 0.15) * crop.h) * vh, box.w * 0.7 * crop.w * vw, box.h * 0.7 * crop.h * vh, 0, 0, fs.w, fs.h);
  const fp = fs.ctx.getImageData(0, 0, fs.w, fs.h).data;
  let sl = 0, sr = 0;
  for (let y = 0; y < fs.h; y++) for (let x = 0; x < fs.w; x++) { const v = luma(fp, (y * fs.w + x) * 4); if (x < fs.w / 2) sl += v; else sr += v; }
  const half = (fs.w * fs.h) / 2, L = sl / half, R = sr / half;
  const { ctx, w, h } = s;
  ctx.drawImage(video, crop.x * vw, crop.y * vh, crop.w * vw, crop.h * vh, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  let sb = 0, nb = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x >= box.x * w && x < (box.x + box.w) * w && y >= box.y * h && y < (box.y + box.h) * h) continue;
    sb += luma(px, (y * w + x) * 4); nb++;
  }
  return {
    faces: 1, h: box.h, cx: box.x + box.w / 2, cy: box.y + box.h / 2, yaw, pitch, smile, blink,
    face: (L + R) / 2, bg: nb ? sb / nb : 0, halves: [L, R],
    box, lm,
  };
}

/** Sharpness of the face (variance of a Laplacian on a small grey copy): the sharpest frame in range is the one kept. */
export function sharpness(video: HTMLVideoElement, box: { x: number; y: number; w: number; h: number }, s: Small, aspect = 1): number {
  const crop = cropOf(video.videoWidth, video.videoHeight, aspect), { ctx, w, h } = s;
  const vw = video.videoWidth, vh = video.videoHeight;
  ctx.drawImage(video, (crop.x + box.x * crop.w) * vw, (crop.y + box.y * crop.h) * vh, box.w * crop.w * vw, box.h * crop.h * vh, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data, g = (x: number, y: number) => d[(y * w + x) * 4 + 1];
  let s1 = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const v = 4 * g(x, y) - g(x - 1, y) - g(x + 1, y) - g(x, y - 1) - g(x, y + 1);
    s1 += v; s2 += v * v; n++;
  }
  return s2 / n - (s1 / n) ** 2;
}
