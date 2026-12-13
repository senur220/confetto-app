'use client';
// The body part of the scan, step 5 of 5 (CONTRACT.md, changed 12 Dec 15:05; look from the owner's reference in Confetto tokens).
// Two ways: a live photo the phone takes by itself the moment the whole body is in frame (the sharpest frame of that moment), or a photo from the gallery, checked
// once on the phone before it goes up. Live has two modes: "Singur" (front camera, phone leaned on something, the guest 2 to 3 m
// away: big words, the screen's edge turns green) and "Mă ajută cineva" (rear camera, a helper reads the screen).
// Over the camera: corner brackets, a body outline, a tick badge at the head, each shoulder and the feet as each is really seen,
// and a scan line while it checks. The server check stays the real gate.
import { useEffect, useRef, useState } from 'react';
import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { Ic } from '../../components/Ic';
import * as C from '../../lib/confetto';
import { ASPECT, BODY_PROBLEMS, freePose, headless, judgeBody, loadPose, measureBody, TB, type BodyProblem, type Spot } from '../../lib/bodyGuide';
import { sharpness, smallCanvas } from '../../lib/faceGuide';
import { preload, progress } from '../../lib/preload';
import { beep, fileToJpeg, NO_CAMERA, pvBlob, pvStill, toJpeg, useCamera } from './camera';
import { ScanDefs, ScanStrip, ScanTop, Tick } from './FaceGuide';

export type PvBody = 'body-choice' | 'body-hint' | 'body-hold' | 'body-refused' | 'body-live';
type Props = { wall: string[]; preview: boolean; pvBody?: PvBody; reason: string; msg: string; onShot: (b: Blob, gen: Blob | null) => void; onBad: (code: string) => void; onBack: () => void };
type Mode = 'self' | 'helper';

// Words: the director's problem lines (lib/bodyGuide); the rest are ours (12 Dec) and wait for the owner's OK.
const SAY = 'Stai drept, cu tot corpul în cadru.';
const GOT = 'Corp confirmat';
const TAP_AFTER = 3000, GOT_MS = 400;
const DETECT = 320; // long side of the copy of the frame the model reads; the photo comes from the full frame
const BADGES = ['capul', 'umărul stâng', 'umărul drept', 'picioarele'];

// The body outline: one figure, drawn in the frame's 3:4 box, head near the top and feet near the bottom.
export const Figure = () => (
  <svg className="body__fig" viewBox="0 0 150 200" aria-hidden="true">
    <circle cx="75" cy="27" r="12" />
    <path d="M69 40v4q-14 2-19 8q-4 5-4 14l-2 40q0 5 4 5h2q3 0 3-5l2-32l1 37l-1 76q0 6 6 6h6q3 0 3-4l2-66h4l2 66q0 4 3 4h6q6 0 6-6l-1-76l1-37l2 32q0 5 3 5h2q4 0 4-5l-2-40q0-9-4-14q-5-6-19-8v-4" />
  </svg>
);

export function BodyGuide({ wall, preview: pv, pvBody, reason, msg, onShot, onBad, onBack }: Props) {
  const preview = pv && pvBody !== 'body-live';
  const [phase, setPhase] = useState<'choice' | 'live' | 'refused'>(pvBody === 'body-hint' || pvBody === 'body-hold' ? 'live' : pvBody === 'body-refused' ? 'refused' : 'choice');
  const [mode, setMode] = useState<Mode>('self');
  const [problem, setProblem] = useState<BodyProblem | null>(pvBody === 'body-hint' ? 'feet' : pvBody === 'body-refused' ? 'feet' : null);
  const [ok, setOk] = useState(pvBody === 'body-hold');
  const [got, setGot] = useState(false);
  const [manual, setManual] = useState(false);
  const [canTap, setCanTap] = useState(false);
  const [wait, setWait] = useState<number | null>(null);
  const [picked, setPicked] = useState<{ blob: Blob; url: string } | null>(null); // a gallery photo the phone did not accept
  const [checking, setChecking] = useState(false);
  const video = useRef<HTMLVideoElement>(null), still = useRef<HTMLImageElement>(null), frame = useRef<HTMLDivElement>(null), fl = useRef<HTMLDivElement>(null), file = useRef<HTMLInputElement>(null);
  const badges = useRef<(HTMLSpanElement | null)[]>([]);
  const audio = useRef<AudioContext | null>(null), pause = useRef(false), lateModel = useRef(false);
  const shot = useRef(onShot); shot.current = onShot;
  const cam = useCamera(!preview && phase === 'live', video, mode === 'self' ? 'user' : 'environment');
  const mirror = !preview && mode === 'self';
  const [note, setNote] = useState(''); // the rear camera could not open: the front one is used, and the guest is told
  // rear camera refused or missing: fall back to the front one, once, with one line
  useEffect(() => { if (cam.failed && mode === 'helper' && phase === 'live') { setNote('Camera din spate nu a pornit. Folosim camera din față.'); setMode('self'); } }, [cam.failed]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = (m: Mode) => { audioOn(); setNote(''); setMode(m); setPicked(null); setProblem(null); setPhase('live'); };
  const flip = () => { setNote(''); setOk(false); setProblem(null); setMode((m) => (m === 'self' ? 'helper' : 'self')); };

  useEffect(() => { if (!pv) { preload('pose'); preload('posters'); } }, [pv]);
  // gone (Back, or the face check refused the face set): no late photo, no late gallery answer
  const alive = useRef(true), gotT = useRef(0);
  useEffect(() => () => { alive.current = false; clearTimeout(gotT.current); freePose(); }, []);

  // the tick badges follow the body: placed by transform from the frame's size, shown only while that part is seen
  const place = (spots: Spot[]) => {
    const el = frame.current; if (!el) return;
    const w = el.clientWidth, h = el.clientHeight;
    spots.forEach((s, k) => {
      const b = badges.current[k]; if (!b) return;
      b.classList.toggle('is-on', !!s);
      if (s) b.style.transform = `translate(${((mirror ? 1 - s.x : s.x) * w).toFixed(1)}px, ${(s.y * h).toFixed(1)}px)`;
    });
  };

  const audioOn = () => { try { audio.current ??= new AudioContext(); void audio.current.resume(); } catch {} };
  const took = (b: Blob) => {
    beep(audio.current, 1320, 30);
    navigator.vibrate?.(30);
    C.flash(fl.current);
    pause.current = true; setOk(false); setProblem(null); setGot(true);
    const gen = headless(b); // the generator's copy, made while the model is still loaded; at most ~1 s, never an error
    const id = window.setTimeout(() => void gen.then((g) => { if (alive.current && gotT.current === id) shot.current(b, g); }), GOT_MS); // X meanwhile: dropped
    gotT.current = id;
  };

  // the chevron wakes up after 5 s of live checking (or at once without the model)
  useEffect(() => {
    setCanTap(false);
    if (phase !== 'live') return;
    const t = setTimeout(() => setCanTap(true), TAP_AFTER);
    return () => clearTimeout(t);
  }, [phase, mode]);

  useEffect(() => {
    if (!manual || !lateModel.current || preview) return;
    let dead = false;
    loadPose().then(() => { if (!dead) { lateModel.current = false; setManual(false); } }).catch(() => {});
    return () => { dead = true; };
  }, [manual, preview]);

  // Live: one detection per camera frame on a small copy of it. The whole body in frame for TB.inRange s (two detections at least):
  // the sharpest full frame of that run is the photo. Centring, facing and light only show advice.
  useEffect(() => {
    if (preview || phase !== 'live' || !cam.ready || manual) return;
    const v = video.current!;
    const small = document.createElement('canvas'); small.width = 36; small.height = 48;
    const sc = small.getContext('2d', { willReadFrequently: true })!, sharpC = smallCanvas(48, 64), best = document.createElement('canvas');
    const det = document.createElement('canvas'), dg = det.getContext('2d')!;
    let lm: PoseLandmarker | null = null, handle = 0, dead = false, last = -1, cpu = false, taking = false;
    let run0 = 0, runN = 0, bestScore = -1, cand: BodyProblem | null = null, candT = 0, shown: BodyProblem | null = null, shownOk = false;
    const vfc = typeof v.requestVideoFrameCallback === 'function';
    const slow = setTimeout(() => { if (!lm && !dead) { lateModel.current = true; setManual(true); } }, TB.fallbackAfter * 1000);
    const waiting = setInterval(() => setWait(lm ? null : progress(['code', 'wasm', 'pose'])), 250);
    const next = () => { handle = vfc ? v.requestVideoFrameCallback(frameFn) : requestAnimationFrame(frameFn); };
    const keep = () => { best.width = v.videoWidth; best.height = v.videoHeight; best.getContext('2d')!.drawImage(v, 0, 0); };

    function frameFn() {
      if (dead) return;
      next();
      if (!lm || taking || pause.current || v.readyState < 2) return;
      if (!vfc) { if (v.currentTime === last) return; last = v.currentTime; }
      const now = performance.now();
      const k = DETECT / Math.max(v.videoWidth, v.videoHeight), w = Math.round(v.videoWidth * k), h = Math.round(v.videoHeight * k);
      if (det.width !== w || det.height !== h) { det.width = w; det.height = h; }
      dg.drawImage(v, 0, 0, w, h);
      let r;
      try { r = lm.detectForVideo(det, now); }
      catch {
        if (cpu) { setManual(true); return; }
        cpu = true; lm = null;
        loadPose(true).then((f) => { if (!dead) lm = f; }).catch(() => { if (!dead) setManual(true); });
        return;
      }
      const { m, box, spots } = measureBody(r, v, sc);
      place(spots);
      if (pvBody === 'body-live') (window as unknown as { __body: unknown }).__body = m; // preview only: numbers for tuning
      const j = judgeBody(m), good = !j.block;
      if (j.problem !== cand) { cand = j.problem; candT = now; }
      if (cand === null && shown !== null) { shown = null; setProblem(null); }
      else if (cand !== shown && now - candT >= TB.settle * 1000) { shown = cand; setProblem(cand); }
      if (good !== shownOk) { shownOk = good; setOk(good); }
      if (!good || !box) { run0 = 0; runN = 0; bestScore = -1; return; }
      run0 ||= now; runN++;
      const s = sharpness(v, box, sharpC, ASPECT);
      if (s > bestScore) { bestScore = s; keep(); }
      if (now - run0 < TB.inRange * 1000 || runN < 2) return;
      taking = true;
      toJpeg(best).then((b) => { if (!dead) took(b); }).catch(() => { taking = false; run0 = 0; runN = 0; bestScore = -1; });
    }

    loadPose()
      .then((f) => { if (dead) return; lm = f; clearTimeout(slow); clearInterval(waiting); setWait(null); next(); })
      .catch(() => { if (!dead) setManual(true); });
    return () => {
      dead = true;
      if (vfc) v.cancelVideoFrameCallback(handle); else cancelAnimationFrame(handle);
      clearTimeout(slow); clearInterval(waiting); setWait(null); place([null, null, null, null]);
    };
  }, [preview, phase, cam.ready, manual, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Previews: the badges from a real detection on the still (the model loads from our origin, nothing is sent).
  useEffect(() => {
    if (!preview || phase === 'choice') return;
    let dead = false;
    const run = async () => {
      const img = still.current; if (!img) return;
      await img.decode().catch(() => {});
      const f = await loadPose();
      if (dead || !img.naturalWidth) return;
      const c = document.createElement('canvas'); c.width = 36; c.height = 48;
      const { spots } = measureBody(f.detectForVideo(img, performance.now()), img, c.getContext('2d', { willReadFrequently: true })!);
      place(pvBody === 'body-hint' ? [spots[0], spots[1], spots[2], null] : spots);
    };
    run().catch((e) => console.warn('preview pose', e));
    return () => { dead = true; };
  }, [preview, phase]); // eslint-disable-line react-hooks/exhaustive-deps

  // By hand: the frame as it is.
  const snap = async () => {
    if (pause.current) return;
    if (preview) return took(await pvBlob(wall, 'body'));
    const v = video.current;
    if (!v || v.readyState < 2) return;
    took(await toJpeg(v));
  };

  // Gallery: decode (the browser turns it upright from its EXIF), long side 1280, the same check once; refused → the line and "Alege altă poză".
  const pick = async (f?: File) => {
    if (!f) return;
    if (!f.type.startsWith('image/') && f.type !== '') return onBad('PHOTO_NOT_IMAGE');
    setChecking(true);
    try {
      const bmp = await createImageBitmap(f, { imageOrientation: 'from-image' });
      const blob = await toJpeg(bmp);
      let p: BodyProblem | null = null;
      try {
        const lm = await Promise.race([loadPose(), new Promise<null>((r) => setTimeout(() => r(null), 8000))]);
        if (lm) {
          const c = document.createElement('canvas'); c.width = 36; c.height = 48;
          const { m } = measureBody(lm.detectForVideo(bmp, performance.now()), bmp, c.getContext('2d', { willReadFrequently: true })!, bmp.width / bmp.height);
          const j = judgeBody(m); p = j.block ? j.problem : null; // advice does not refuse a chosen photo
        }
      } catch {} // the model is not there: the server check decides
      bmp.close();
      if (!alive.current) return;
      if (!p) { const g = await headless(blob); if (alive.current) onShot(blob, g); return; }
      setPicked({ blob, url: URL.createObjectURL(blob) }); setProblem(p); setPhase('refused');
    } catch { onBad('PHOTO_NOT_IMAGE'); }
    finally { setChecking(false); }
  };
  const choose = () => file.current?.click();
  const fileInput = <input ref={file} type="file" accept="image/*" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />;

  // X: live or refused goes to the choice; the choice goes one step back. Never blocked by the camera, the model or a check.
  const back = () => { clearTimeout(gotT.current); gotT.current = 0; if (phase !== 'choice') { setPhase('choice'); setProblem(null); setOk(false); setGot(false); setNote(''); pause.current = false; return; } onBack(); };
  const top = <><ScanDefs /><ScanTop step={4} title="Scanare corp" onBack={back} /></>;
  const media = preview || phase === 'choice'
    ? <img ref={still} alt="" src={phase === 'refused' && picked ? picked.url : pvStill(wall, 'body')} />
    : phase === 'refused' && picked ? <img alt="Poza aleasă" src={picked.url} /> : <video ref={video} muted playsInline aria-label={mode === 'self' ? 'Camera din față' : 'Camera din spate'} />;
  const box = (scanning: boolean) => (
    <div className={`body__frame${ok || got ? ' is-ok' : ''}${mirror && phase === 'live' ? ' is-mirror' : ''}`} ref={frame}>
      {media}
      <Figure />
      <i className="body__corner" /><i className="body__corner" /><i className="body__corner" /><i className="body__corner" />
      {scanning && <i className="body__line" aria-hidden="true" />}
      {got && <span className="body__got"><Tick /></span>}
      {phase === 'live' && !preview && !cam.ready && !cam.failed && <p className="body__starting" role="status">Pornim camera…</p>}
      {phase === 'live' && <button type="button" className="body__flip" onClick={flip} aria-label="Schimbă camera"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9a8 8 0 0 1 14.3-3.5M20 4v4h-4M20 15a8 8 0 0 1-14.3 3.5M4 20v-4h4" /></svg></button>}
      {BADGES.map((name, k) => <span key={k} className="body__badge" ref={(el) => { badges.current[k] = el; }} aria-label={`Se vede ${name}`}><Tick /></span>)}
      <div className="flash" ref={fl} />
    </div>
  );

  if (phase === 'choice') return (
    <section className="screen scan body is-on">
      {top}
      {reason && <p className="field__err" role="alert"><Ic name="warn" className="ic--sm" />{reason}</p>}
      <div className="body__stage is-small">{box(false)}</div>
      <h2 className="t-title scan__head">Acum tot corpul</h2>
      <p className="scan__lead">Din cap până în pantofi. Cine face poza?</p>
      {msg && <p className="field__err" role="alert"><Ic name="warn" className="ic--sm" />{msg}</p>}
      <div className="actions">
        <button className="btn btn--primary body__opt" type="button" onClick={() => live('helper')}>Mă fotografiază cineva<small>Camera din spate</small></button>
        <button className="btn btn--ghost body__opt" type="button" onClick={() => live('self')}>Singur, cu telefonul sprijinit<small>Camera din față</small></button>
        <button className="btn btn--text" type="button" onClick={choose} aria-busy={checking} disabled={checking}><Ic name="photo" className="ic--sm" />{checking ? 'Verific poza…' : 'Alege o poză din telefon'}</button>
      </div>
      {fileInput}
    </section>
  );

  if (phase === 'refused') return (
    <section className="screen scan body is-on">
      {top}
      <div className="body__stage">{box(false)}</div>
      <p className="body__refused" role="alert">{problem ? BODY_PROBLEMS[problem] : ''}</p>
      <div className="actions">
        <button className="btn btn--primary" type="button" onClick={choose} disabled={checking}>{checking ? 'Verific poza…' : 'Alege altă poză'}</button>
        <button className="btn btn--text" type="button" onClick={() => { setPicked(null); setProblem(null); setPhase('choice'); }}>Fac poza acum</button>
      </div>
      {fileInput}
    </section>
  );

  const text = got ? GOT : problem ? BODY_PROBLEMS[problem] : wait != null && !manual ? 'Mai pregătim camera…' : SAY;
  return (
    <section className={`screen scan body is-on${mode === 'self' ? ' is-far' : ''}${ok || got ? ' is-ok' : ''}`}>
      {top}
      {note && <p className="body__note" role="status">{note}</p>}
      <div className="body__modes" role="radiogroup" aria-label="Cine face poza">
        {(['self', 'helper'] as Mode[]).map((k) => (
          <button key={k} type="button" role="radio" aria-checked={mode === k} className={mode === k ? 'is-on' : ''} onClick={() => setMode(k)}>{k === 'self' ? 'Singur' : 'Mă ajută cineva'}</button>
        ))}
      </div>
      {cam.failed && <div className="face__nocam"><p className="field__err" role="alert"><Ic name="warn" className="ic--sm" />{NO_CAMERA}</p><button className="btn btn--ghost" type="button" onClick={cam.retry}>Încearcă din nou</button><button className="btn btn--text" type="button" onClick={choose} disabled={checking}><Ic name="photo" className="ic--sm" />Alege o poză din telefon</button></div>}
      <div className="body__stage">{box(!ok && !got && !manual)}</div>
      {wait != null && !manual && <span className="face__wait" aria-hidden="true"><i style={{ transform: `scaleX(${wait})` }} /></span>}
      <ScanStrip text={text} ok={ok || got} canTap={(manual || canTap) && !got && (preview || cam.ready)} onTap={snap} />
      <i className="body__edge" aria-hidden="true" />
      {fileInput}
    </section>
  );
}
