'use client';
// The face part of the scan (CONTRACT.md, changed 12 Dec 14:40; look from the owner's reference, 12 Dec, in Confetto's own tokens).
// The phone reads the face on the device and takes each of the four photos by itself once the pose and the light are right.
// Five steps in the top bar: front, left, right, smile here, the body after. The camera sits in a circle with a glowing ring; the
// real landmarks are drawn over it; under it a direction cue and a small ring that follows how near the pose is.
// After the owner's first phone test (12 Dec): no stillness gate. The moment a pose is in its (wide) range for 0.15 s, the sharpest
// frame of that moment is kept, the ring flashes green, a tick pops, a tone and a buzz, and the strip already says what comes next.
// The chevron in the bottom strip takes the pose by hand: active after 3 s on one pose, or at once when the model cannot run.
import { useEffect, useRef, useState } from 'react';
import type { FaceLandmarker } from '@mediapipe/tasks-vision';
import { Ic } from '../../components/Ic';
import * as C from '../../lib/confetto';
import type { Slot } from '../../lib/api';
import { closeness, cropOf, eyesOpen, faceInfo, freeFace, judge, loadFace, measure, PROBLEMS, sharpness, smallCanvas, T, type Metrics, type Pose, type Problem } from '../../lib/faceGuide';
import { faceStepOpened, progress } from '../../lib/preload';
import { NO_CAMERA, pvBlob, pvStill, useCamera } from './camera';

export const FACE_SLOTS: Slot[] = ['face-front', 'face-left', 'face-right', 'face-smile'];
const POSES: Pose[] = ['front', 'left', 'right', 'smile']; // left and right are the guest's own
export const STEPS = 5; // four face poses, then the body
// Words: the full instruction (owner, 12 Dec 14:40) in the strip, the short cue under the circle, the confirmed line (director, 12 Dec).
export const SAY: Record<Pose, string> = { front: 'Privește drept în cameră', left: 'Întoarce încet capul spre stânga', right: 'Acum spre dreapta', smile: 'Revino în față și zâmbește' };
export const CUE: Record<Pose, string> = { front: 'Privește în față', left: 'Întoarce spre stânga', right: 'Întoarce spre dreapta', smile: 'Zâmbește' };
export const GOT: Record<Pose, string> = { front: 'Față confirmată', left: 'Profil stâng confirmat', right: 'Profil drept confirmat', smile: 'Zâmbet detectat' };
// the strip at the photo: what comes next, at once (director, 12 Dec; words wait for the owner's OK)
export const NEXT: Record<Pose, string> = { front: 'Gata. Acum întoarce capul spre stânga.', left: 'Gata. Acum spre dreapta.', right: 'Gata. Revino în față și zâmbește.', smile: 'Gata. Fața e scanată.' };
const LONG = 1280; // long side of a saved face photo
const GOT_MS = 400, TAP_AFTER = 3000;
// Ready gate (owner's phone test, 13 Dec): before the first pose, the face in the circle and facing the camera this long; nothing is taken until then.
const GATE_MS = 1200;
const GATE = { place: 'Așază-ți fața în cerc', hold: 'Ține așa' };
const DETECT = 320; // long side of the copy of the frame the model reads; the saved photo comes from the full frame

// face-live: real camera and real detection, but nothing is sent (the preview never calls the API)
export type PvFace = 'face-intro' | 'face-gate' | 'face-gate-fallback' | 'face-hint' | 'face-hold' | 'face-fallback' | 'face-got' | 'face-live';
// redo: take only this pose again (from the face review), then onDone with that one photo at its index
type Props = { wall: string[]; preview: boolean; pvFace?: PvFace; reason: string; redo?: number; onDone: (b: Blob[]) => void; onBack: () => void };

// The landmark mesh: face outline, brows, eyes, lips from MediaPipe's own lists, plus the nose bridge. Lines thin, dots sparse.
const NOSE: [number, number][] = [[168, 6], [6, 197], [197, 195], [195, 5], [5, 4], [4, 1], [98, 97], [97, 2], [2, 326], [326, 327]];
let MESH: [number, number][] | null = null;
export const meshLines = async () => {
  if (MESH) return MESH;
  const { FaceLandmarker: F } = await import('@mediapipe/tasks-vision');
  const pairs = [F.FACE_LANDMARKS_FACE_OVAL, F.FACE_LANDMARKS_LEFT_EYE, F.FACE_LANDMARKS_RIGHT_EYE, F.FACE_LANDMARKS_LEFT_EYEBROW, F.FACE_LANDMARKS_RIGHT_EYEBROW, F.FACE_LANDMARKS_LIPS]
    .flat().map((c) => [c.start, c.end] as [number, number]);
  return (MESH = [...pairs, ...NOSE]);
};
/** Draws the mesh of one face on the canvas over the circle. `w`/`h`: size of the source frame (video or still). */
export function drawMesh(cv: HTMLCanvasElement, lm: { x: number; y: number }[] | null, w: number, h: number) {
  const g = cv.getContext('2d')!, d = devicePixelRatio || 1, W = Math.round(cv.clientWidth * d);
  if (cv.width !== W) { cv.width = W; cv.height = W; }
  g.clearRect(0, 0, W, W);
  if (!lm || !MESH) return;
  const c = cropOf(w, h);
  const at = (k: number) => [((lm[k].x - c.x) / c.w) * W, ((lm[k].y - c.y) / c.h) * W];
  g.strokeStyle = 'rgb(255 255 255 / 0.32)'; g.lineWidth = d;
  g.beginPath();
  for (const [a, b] of MESH) { const [x0, y0] = at(a), [x1, y1] = at(b); g.moveTo(x0, y0); g.lineTo(x1, y1); }
  g.stroke();
  g.fillStyle = 'rgb(255 255 255 / 0.7)';
  const seen = new Set<number>();
  MESH.forEach(([a], n) => { if (n % 3 || seen.has(a)) return; seen.add(a); const [x, y] = at(a); g.beginPath(); g.arc(x, y, 1.6 * d, 0, 7); g.fill(); });
}

const frameBlob = (src: HTMLVideoElement, c: HTMLCanvasElement) => {
  const k = Math.min(1, LONG / Math.max(src.videoWidth, src.videoHeight));
  c.width = Math.round(src.videoWidth * k); c.height = Math.round(src.videoHeight * k);
  c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height);
};
const toBlob = (c: HTMLCanvasElement) => new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('jpeg'))), 'image/jpeg', 0.85));

/* ---------- Pieces shared with the body part ---------- */

/** One gradient for every pink stroke on the page (ring, cue), like the AI mark: accent to soft pink. */
export const ScanDefs = () => (
  <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
    <defs>
      <linearGradient id="scan-grad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="var(--accent)" /><stop offset="1" stopColor="#E5B8C8" />
      </linearGradient>
    </defs>
  </svg>
);

/** The top of every capture screen: five segments, the close button (one step back), the title and the counter. */
export function ScanTop({ step, title, onBack }: { step: number; title: string; onBack: () => void }) {
  return (
    <header className="scan__top">
      <ol className="scan__bar" aria-hidden="true">
        {Array.from({ length: STEPS }, (_, k) => <li key={k} className={k <= step ? 'is-on' : ''} />)}
      </ol>
      <div className="scan__row">
        <button className="scan__x" type="button" onClick={onBack} aria-label="Înapoi">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
        <h1 className="scan__title">{title}</h1>
        <span className="scan__n" aria-label={`Pasul ${step + 1} din ${STEPS}`}>{step + 1}/{STEPS}</span>
      </div>
    </header>
  );
}

/** The bottom strip: the full instruction or the current problem, and the chevron that takes the photo by hand. */
export function ScanStrip({ text, ok, canTap, onTap, label = 'Fă poza acum' }: { text: string; ok?: boolean; canTap: boolean; onTap: () => void; label?: string }) {
  return (
    <div className="scan__strip">
      <p className={ok ? 'is-ok' : ''} role="status" aria-live="polite">{text}</p>
      <button type="button" className="scan__go" onClick={onTap} disabled={!canTap} aria-label={label}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
      </button>
    </div>
  );
}

export const Cue = ({ pose }: { pose: Pose }) => (
  <svg className="cue__glyph" viewBox="0 0 64 40" aria-hidden="true">
    {pose === 'left' && <path d="M58 20H8M24 4L8 20l16 16" />}
    {pose === 'right' && <path d="M6 20h50M40 4l16 16-16 16" />}
    {pose === 'front' && <><circle cx="32" cy="20" r="15" /><circle cx="32" cy="20" r="4" /></>}
    {pose === 'smile' && <><circle cx="32" cy="20" r="17" /><path d="M23 23q9 9 18 0" /><path d="M26 14v1M38 14v1" /></>}
  </svg>
);
export const Tick = () => (
  <svg className="tick" viewBox="0 0 48 48" aria-hidden="true"><path d="M10 25l9 9 19-20" /></svg>
);

/* ---------- The face part ---------- */

export function FaceCapture({ wall, preview: pv, pvFace, reason, redo, onDone, onBack }: Props) {
  const preview = pv && pvFace !== 'face-live'; // stills stand in for the camera
  const [phase, setPhase] = useState<'intro' | 'live'>(redo != null || (pvFace && pvFace !== 'face-intro' && pvFace !== 'face-live') ? 'live' : 'intro');
  const [i, setI] = useState(redo ?? (pvFace === 'face-hint' ? 1 : pvFace === 'face-got' ? 3 : 0));
  const [problem, setProblem] = useState<Problem | null>(pvFace === 'face-hint' ? 'far' : null);
  const [ok, setOk] = useState(pvFace === 'face-hold');
  const [got, setGot] = useState(pvFace === 'face-got'); // the green "confirmed" moment between poses
  const [manual, setManual] = useState(pvFace === 'face-fallback' || pvFace === 'face-gate-fallback');
  // the gate: only for the whole set (a new mount after "Refac toate"), never for a single retake; stills skip it except its own previews
  const [ready, setReady] = useState(redo != null || (preview && pvFace !== 'face-gate' && pvFace !== 'face-gate-fallback'));
  const [hold, setHold] = useState(pvFace === 'face-gate'); // gate: the face is in the circle and the ring is filling
  const readyR = useRef(ready); readyR.current = ready;
  const [canTap, setCanTap] = useState(false);
  const [rate, setRate] = useState(''); // face-live only: detections per second and the delegate, read on the owner's phone
  const [wait, setWait] = useState<number | null>(null); // the model is still on its way: the loader's progress
  const lateModel = useRef(false); // the button came because the model was slow, not broken: auto capture comes back when it arrives
  useEffect(() => {
    if (!manual || !lateModel.current || preview) return;
    let dead = false;
    loadFace().then(() => { if (!dead) { lateModel.current = false; setManual(false); } }).catch(() => {});
    return () => { dead = true; };
  }, [manual, preview]);
  const video = useRef<HTMLVideoElement>(null), still = useRef<HTMLImageElement>(null), mesh = useRef<HTMLCanvasElement>(null);
  const ringPct = useRef<HTMLDivElement>(null), pctText = useRef<HTMLSpanElement>(null), fl = useRef<HTMLDivElement>(null);
  const cam = useCamera(!preview && phase !== 'intro', video);
  const neutral = useRef<number | undefined>(undefined); // the guest's own smile value on the front photo
  const idx = useRef(i), shots = useRef<Blob[]>([]), audio = useRef<AudioContext | null>(null), pause = useRef(false);
  const done = useRef(onDone); done.current = onDone;

  // the small ring: how near the pose is, 100 % at the photo; written straight to the DOM, no re-render
  const setPct = (f: number) => {
    ringPct.current?.style.setProperty('--pct', f.toFixed(3));
    const t = `${Math.round(f * 100)}%`;
    if (pctText.current && pctText.current.textContent !== t) pctText.current.textContent = t;
  };

  // the chevron wakes up after 3 s on one pose (or at once in the fallback)
  useEffect(() => {
    setCanTap(false);
    if (phase !== 'live' || !ready) return; // no pose timer before the gate
    const t = setTimeout(() => setCanTap(true), TAP_AFTER);
    return () => clearTimeout(t);
  }, [i, phase, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // A photo is in: a short tick (sound where allowed, a buzz where there is one), the green confirmed line, then the next pose.
  const took = (b: Blob) => {
    navigator.vibrate?.(30);
    const a = audio.current;
    if (a) {
      const o = a.createOscillator(), g = a.createGain();
      o.frequency.value = 1320; g.gain.setValueAtTime(0.12, a.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + 0.09);
      o.connect(g).connect(a.destination); o.start(); o.stop(a.currentTime + 0.1);
    }
    C.flash(fl.current);
    shots.current[idx.current] = b;
    pause.current = true;
    setPct(1); setOk(false); setProblem(null); setGot(true);
    setTimeout(() => {
      setGot(false); setPct(0);
      if (redo != null || idx.current === POSES.length - 1) { done.current(shots.current); return; }
      setI(++idx.current);
      pause.current = false;
    }, GOT_MS);
  };

  const start = () => {
    try { audio.current ??= new AudioContext(); void audio.current.resume(); } catch {} // created on the tap, so iOS lets it play
    setPhase('live');
  };
  // the close button: one pose back, or out of the step from the first pose
  const back = () => {
    if (redo != null) return onBack(); // a single retake: X goes back to the review as it was
    if (phase === 'live' && idx.current > 0 && !pause.current) { setI(--idx.current); setOk(false); setProblem(null); setPct(0); return; }
    onBack();
  };

  // Live: one detection per camera frame on a small copy of it. In range for T.inRange s (two detections at least): the sharpest
  // full-size frame of that run is the photo. Light, distance and centring only show advice; no face, two faces or black stop it.
  useEffect(() => {
    if (preview || phase !== 'live' || !cam.ready || manual) return;
    const v = video.current!;
    const small = smallCanvas(), faceC = smallCanvas(32, 32), sharpC = smallCanvas(64, 64), best = document.createElement('canvas'), bestOpen = document.createElement('canvas');
    const det = document.createElement('canvas'), dg = det.getContext('2d')!;
    let lm: FaceLandmarker | null = null, handle = 0, dead = false, last = -1, taking = false, cpu = false;
    let run0 = 0, runN = 0, bestScore = -1, bestSmile = 0, openScore = -1, openSmile = 0, cand: Problem | null = null, candT = 0, shown: Problem | null = null, shownOk = false, at = idx.current, pct = 0;
    let count = 0, countT = performance.now(), spent = 0, gate0 = 0, gateIn = false;
    const vfc = typeof v.requestVideoFrameCallback === 'function'; // every new video frame, where the browser has it
    const slow = setTimeout(() => { if (!lm && !dead) { lateModel.current = true; setManual(true); } }, T.fallbackAfter * 1000);
    const waiting = setInterval(() => setWait(lm ? null : progress()), 250);
    const next = () => { handle = vfc ? v.requestVideoFrameCallback(frame) : requestAnimationFrame(frame); };

    function frame() {
      if (dead) return;
      next();
      if (!lm || taking || pause.current || v.readyState < 2) return;
      if (!vfc) { if (v.currentTime === last) return; last = v.currentTime; }
      const now = performance.now();
      if (at !== idx.current) { at = idx.current; run0 = 0; runN = 0; bestScore = -1; openScore = -1; pct = 0; }
      const k = DETECT / Math.max(v.videoWidth, v.videoHeight), w = Math.round(v.videoWidth * k), h = Math.round(v.videoHeight * k);
      if (det.width !== w || det.height !== h) { det.width = w; det.height = h; }
      dg.drawImage(v, 0, 0, w, h);
      let r;
      try { r = lm.detectForVideo(det, now); spent += performance.now() - now; }
      catch {
        // the GPU path can fail only on the first frame: once more on the CPU, then the button
        if (cpu) { setManual(true); return; }
        cpu = true; lm = null;
        loadFace(true).then((f) => { if (!dead) lm = f; }).catch(() => { if (!dead) setManual(true); });
        return;
      }
      count++;
      if (now - countT >= 1000) {
        const dps = Math.round((count * 1000) / (now - countT)), ms = Math.round(spent / count); count = 0; countT = now; spent = 0;
        if (pvFace === 'face-live') { setRate(`${dps} detecții/s · ${ms} ms · ${faceInfo.delegate}`); console.info('face detections/s', dps, 'ms', ms, faceInfo.delegate); }
      }
      const m0 = measure(r, v, small, faceC);
      const m: Metrics = 'box' in m0 ? m0 : { faces: m0.faces, h: 0, cx: 0, cy: 0, yaw: 0, pitch: 0, smile: 0, blink: 0, face: 0, bg: 0, halves: [0, 0] };
      if (mesh.current) drawMesh(mesh.current, 'lm' in m0 ? m0.lm : null, v.videoWidth, v.videoHeight);
      if (pvFace === 'face-live') (window as unknown as { __face: unknown }).__face = { ...m, box: undefined, lm: undefined }; // preview only: numbers for tuning
      if (!readyR.current) { // the gate: front pose in the circle for GATE_MS without a break; the small ring fills once, leaving resets it
        const g = judge(m, 'front'), inC = g.pose && !g.block;
        if (inC !== gateIn) { gateIn = inC; setHold(inC); }
        gate0 = inC ? gate0 || now : 0;
        const f = inC ? Math.min(1, (now - gate0) / GATE_MS) : 0;
        setPct(f);
        if (f < 1) return;
        readyR.current = true; setReady(true); setHold(false); setPct(0); at = -1; // the first pose starts fresh on the next frame
        return;
      }
      const pose = POSES[at], j = judge(m, pose, neutral.current);
      const good = j.pose && !j.block;

      // the line in the strip: a problem must last T.settle before it shows; a solved one goes at once
      if (j.problem !== cand) { cand = j.problem; candT = now; }
      if (cand === null && shown !== null) { shown = null; setProblem(null); }
      else if (cand !== shown && now - candT >= T.settle * 1000) { shown = cand; setProblem(cand); }
      if (good !== shownOk) { shownOk = good; setOk(good); }

      // the ring follows the pose at once (half the way each detection, so a shaky hand does not jitter it)
      pct += ((j.block ? 0 : closeness(m, pose, neutral.current)) - pct) * 0.5;
      setPct(good ? Math.max(pct, 0.9) : Math.min(pct, 0.89));
      if (!good || !('box' in m0)) { run0 = 0; runN = 0; bestScore = -1; openScore = -1; return; }
      run0 ||= now; runN++;
      const s = sharpness(v, m0.box, sharpC);
      // open eyes first, then sharpness; with eyes closed it waits up to T.eyesWait, then keeps the sharpest frame anyway
      if (eyesOpen(m, pose) && s > openScore) { openScore = s; openSmile = m.smile; frameBlob(v, bestOpen); }
      if (s > bestScore) { bestScore = s; bestSmile = m.smile; frameBlob(v, best); }
      const t = now - run0;
      const open = openScore >= 0 && t >= T.inRange * 1000 && runN >= 2;
      if (!open && t < T.eyesWait * 1000) return;
      taking = true;
      if (pose === 'front') neutral.current = open ? openSmile : bestSmile;
      toBlob(open ? bestOpen : best).then((b) => { if (!dead) { took(b); taking = false; } }).catch(() => { taking = false; run0 = 0; runN = 0; bestScore = -1; openScore = -1; });
    }

    Promise.all([loadFace(), meshLines()])
      .then(([f]) => { if (dead) return; lm = f; clearTimeout(slow); clearInterval(waiting); setWait(null); next(); })
      .catch(() => { if (!dead) setManual(true); });
    return () => {
      dead = true;
      if (vfc) v.cancelVideoFrameCallback(handle); else cancelAnimationFrame(handle);
      clearTimeout(slow); clearInterval(waiting); setWait(null); if (mesh.current) drawMesh(mesh.current, null, 1, 1);
    };
  }, [preview, phase, cam.ready, manual]); // eslint-disable-line react-hooks/exhaustive-deps

  // Previews: the real mesh, detected once on the still shown in the circle (the model loads from our origin, nothing is sent).
  useEffect(() => {
    if (!preview || phase !== 'live') return;
    let dead = false;
    const img = still.current;
    if (!img) return;
    const run = async () => {
      await img.decode().catch(() => {});
      const [f] = await Promise.all([loadFace(), meshLines()]);
      if (dead || !img.naturalWidth) return;
      const r = f.detectForVideo(img, performance.now());
      if (mesh.current) drawMesh(mesh.current, r.faceLandmarks[0] || null, img.naturalWidth, img.naturalHeight);
    };
    run().catch((e) => console.warn('preview mesh', e));
    return () => { dead = true; };
  }, [preview, phase, i]);

  // ?preview with no fixed state: the four poses play by themselves on the wall stills.
  useEffect(() => {
    if (!preview || pvFace || phase !== 'live') return;
    let t = 0, prev = 0, raf = 0, busy = false;
    const step = (now: number) => {
      raf = requestAnimationFrame(step);
      const dt = prev ? (now - prev) / 1000 : 0; prev = now;
      if (busy || pause.current) return;
      t += dt;
      setPct(Math.min(1, t / 0.9));
      if (t < 0.9) return;
      setOk(true);
      if (t < 1.05) return;
      busy = true;
      pvBlob(wall, FACE_SLOTS[idx.current]).then((b) => { took(b); t = 0; busy = false; });
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [preview, pvFace, phase]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setPct(pvFace === 'face-gate' ? 0.6 : pvFace === 'face-hold' ? 0.85 : pvFace === 'face-hint' ? 0.32 : pvFace === 'face-got' ? 1 : 0); }, [pvFace, phase]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving the step or the page: camera off (useCamera) and the model freed. Loading starts at once (a reload lands here).
  useEffect(() => {
    if (!preview) { loadFace().catch(() => {}); faceStepOpened(); }
    if (redo != null) try { audio.current ??= new AudioContext(); void audio.current.resume(); } catch {} // the tap was on the review
    const off = () => { freeFace(); setPhase('intro'); };
    addEventListener('pagehide', off);
    return () => { removeEventListener('pagehide', off); freeFace(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // By hand: the frame as it is, with the same circle and instruction.
  const snap = async () => {
    if (pause.current) return;
    if (preview) return took(await pvBlob(wall, FACE_SLOTS[idx.current]));
    const v = video.current;
    if (!v || v.readyState < 2) return;
    const c = document.createElement('canvas'); frameBlob(v, c);
    took(await toBlob(c));
  };

  const pose = POSES[i];
  const ring = (
    <div className={`ring${ok || got ? ' is-ok' : ''}`}>
      <div className={`ring__media${preview ? '' : ' is-mirror'}`}>
        {preview ? <img ref={still} alt="" src={pvStill(wall, FACE_SLOTS[i])} /> : phase === 'live' && <video ref={video} muted playsInline aria-label="Camera din față" />}
        <canvas ref={mesh} className="ring__mesh" aria-hidden="true" />
      </div>
      <svg className="ring__line" viewBox="0 0 100 100" aria-hidden="true">
        <circle className="ring__pink" cx="50" cy="50" r="48" /><circle className="ring__ok" cx="50" cy="50" r="48" />
      </svg>
    </div>
  );

  if (phase === 'intro') return (
    <section className="screen scan is-on">
      <ScanDefs />
      <ScanTop step={0} title="Scanare față" onBack={onBack} />
      {reason && <p className="field__err" role="alert"><Ic name="warn" className="ic--sm" />{reason}</p>}
      <div className="scan__stage">{ring}</div>
      <h2 className="t-title scan__head">Hai să te vedem</h2>
      <p className="scan__lead">Uită-te în cameră și stai liniștit. Durează câteva secunde. Ochelarii pot rămâne.</p>
      <div className="actions"><button className="btn btn--primary" type="button" onClick={start}>Pornește</button></div>
    </section>
  );

  const gateText = hold ? GATE.hold : GATE.place;
  const text = got ? (redo != null ? 'Gata.' : NEXT[pose]) : problem ? PROBLEMS[problem] : wait != null && !manual ? 'Mai pregătim camera…' : !ready ? gateText : SAY[pose];
  return (
    <section className="screen scan is-on">
      <ScanDefs />
      <ScanTop step={i} title="Scanare față" onBack={back} />
      {cam.failed && <div className="face__nocam"><p className="field__err" role="alert"><Ic name="warn" className="ic--sm" />{NO_CAMERA}</p><button className="btn btn--ghost" type="button" onClick={cam.retry}>Încerc din nou</button></div>}
      <div className="scan__stage">{ring}</div>
      {got ? (
        <div className="scan__got" role="status"><Tick /><p>{GOT[pose]}</p></div>
      ) : manual && !ready ? (
        <div className="actions face__gate"><button className="btn btn--primary" type="button" onClick={() => setReady(true)}>Sunt gata</button></div>
      ) : (
        <div className="cue">
          <div className="cue__main"><Cue pose={pose} /><p>{ready ? CUE[pose] : gateText}</p></div>
          <div className="cue__ring" ref={ringPct} aria-hidden="true">
            <svg viewBox="0 0 44 44"><circle cx="22" cy="22" r="19" /><circle className="cue__fill" cx="22" cy="22" r="19" /></svg>
            <span ref={pctText}>0%</span>
          </div>
        </div>
      )}
      {wait != null && !manual && <span className="face__wait" aria-hidden="true"><i style={{ transform: `scaleX(${wait})` }} /></span>}
      {rate && <span className="face__rate">{rate}</span>}
      <ScanStrip text={text} ok={ok || got} canTap={ready && (manual || canTap) && !got && (preview || cam.ready)} onTap={snap} />
      <div className="flash" ref={fl} />
    </section>
  );
}
