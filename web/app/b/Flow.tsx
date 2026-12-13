'use client';
// The fan flow /b/{ticketCode}, ported from design/flow.html. One page; the screen follows the session state.
// /b/ with no code starts on the scan screen: the ticket's QR code is read, or its code typed, and the page goes on as /b/{code}.
// ?preview=<screen> renders a screen with fixture data and never calls the API.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Ic } from '../../components/Ic';
import { AiMark } from '../../components/AiMark';
import * as C from '../../lib/confetto';
import { api, ApiError, dropToken, posterKey, saveToken, setToken, tokenFor, type Session, type Slot, type Template } from '../../lib/api';
import { qrReader, ticketCode } from '../../lib/ticket';
import { NO_CAMERA, pvStill, useCamera } from './camera';
import { ENDS, errText, GENERIC, queueText, reasonText, TEMPLATE_NAMES, TICKET_END } from '../../lib/words';
import { preload } from '../../lib/preload';
import Prep from './Prep';
import { BodyGuide, type PvBody } from './BodyGuide';
import { FACE_SLOTS, FaceCapture, ScanDefs, ScanTop, type PvFace } from './FaceGuide';

type Screen = 'loading' | 'scan' | 'started' | 'consented' | 'face-review' | 'face_ok' | 'body-review' | 'body_ok' | 'queued' | 'generating' | 'review' | keyof typeof ENDS;
const STEP: Partial<Record<Screen, number>> = { started: 0.12, consented: 0.3, 'face-review': 0.5, face_ok: 0.55, 'body-review': 0.75, body_ok: 0.8, queued: 1, generating: 1, review: 1 };
const POLL_MS = 3000;
// Back and forward like an app: each step is one history entry, its index in history.state.
// 0 scan, 1 consent, 2 face photos, 3 body photo, 4 picker, 5 the clip being made. Capture and review are one step.
const STEP_IDX: Partial<Record<Screen, number>> = { started: 1, consented: 2, 'face-review': 2, face_ok: 3, 'body-review': 3, body_ok: 4, queued: 5, generating: 5, review: 5 };
const STEP_SCREEN: Screen[] = ['scan', 'started', 'consented', 'face_ok', 'body_ok', 'generating'];
type Hist = { confetto: 1; code?: string; step: number };
const histNow = () => (history.state as Hist | null)?.confetto ? (history.state as Hist) : null;
// Consent words from the owner (12 Dec 13:50). {mark} is the AI mark on screen; the text sent to the API names it by its accessible name.
export const CONSENT = [
  'Din pozele tale facem un clip scurt în care apari tu la eveniment. Clipul e făcut cu inteligență artificială și poartă mereu marcajul {mark}.',
  'Ca să-l generăm, pozele tale trec pe la furnizorii noștri (Cloudflare, Anthropic, Higgsfield).',
  'Ștergem pozele tale de la noi imediat ce clipul e gata sau dacă renunți.',
  'Clipul stă pe link 7 zile, apoi îl ștergem. Păstrăm doar dovada acestui acord: numele scris de tine și ora.',
];
const CONSENT_SENT = CONSENT.map((t) => t.replace('{mark}', 'Generat cu AI'));
export const CONSENT_ICONS = ['spark', 'nodes', 'trash', 'clock'];
const CONSENT_VERSION = '2026-12-12.2';

type Ctx = { wall: string[]; preview: boolean; code: string; pvFace?: PvFace; pvBody?: PvBody; pvPrep?: 'run' | 'slow' };
const css = (o: Record<string, string | number>) => o as React.CSSProperties;

/* ---------- The page ---------- */
export default function Flow({ wall }: { wall: string[] }) {
  const [screen, setScreen] = useState<Screen>('loading');
  const [ctx, setCtx] = useState<Ctx>({ wall, preview: false, code: '' });
  const [view, setView] = useState<Partial<Session>>({});
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // blocks a second tap before React re-renders
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [face, setFace] = useState<{ blobs: Blob[]; urls: string[]; sent: boolean } | null>(null);
  const [body, setBody] = useState<{ blob: Blob; url: string; sent: boolean; gen?: Blob | null } | null>(null);
  const [reason, setReason] = useState('');
  const [redo, setRedo] = useState<number | null>(null); // one face pose taken again from the face review
  const codeRef = useRef('');
  const screenRef = useRef(screen); screenRef.current = screen;
  // the step looked at through Back (null: the live step); the server's step stays in `screen`
  const [seen, setSeen] = useState<number | null>(null);
  const [intro, setIntro] = useState(true), [introN, setIntroN] = useState(0); // introN: ?preview=loading plays it again and again // the opening, once per page load (director, 12 Dec): 1.2 to 2.0 s, then never again
  const lastSrv = useRef<number | null>(null); // the server step the history was last laid out for; null: not yet since a load or a scan

  const go = useCallback((s: Screen) => { setMsg(''); setScreen(s); }, []);

  // Session state to screen. Local sub-steps (review of photos) stay while the state has not moved.
  const apply = useCallback((v: Session) => {
    setView(v);
    switch (v.state) {
      case 'delivered':
        if (!v.clipId) return;
        // the clip data names no template: leave the poster for the clip page, so its frame is never black
        if (v.templateId) try { localStorage.setItem(posterKey(v.clipId), `/api/templates/${v.templateId}/poster.jpg`); } catch {}
        location.replace(`/c/${v.clipId}`); return;
      case 'blocked': case 'failed': case 'expired': return go(v.state);
      case 'started': return go('started');
      // the body part runs while the face check is still out: those screens stay
      case 'consented': return setScreen((s) => (s === 'face-review' || s === 'face_ok' || s === 'body-review' ? s : 'consented'));
      case 'face_ok': return setScreen((s) => (s === 'body-review' ? s : 'face_ok'));
      default: return setScreen(v.state);
    }
  }, [go]);

  const refresh = useCallback(async () => apply(await api.session()), [apply]);

  // One place for API errors: wrong step refetches, a lost session ends, the rest is a sentence on the screen.
  const fail = useCallback((e: unknown) => {
    const code = e instanceof ApiError ? e.code : 'UNKNOWN';
    if (code === 'WRONG_STEP') { refresh().catch(() => setMsg(GENERIC)); return; }
    if (code === 'NO_SESSION' || code === 'SESSION_EXPIRED') { dropToken(codeRef.current); setToken(null); go('expired'); return; }
    if (TICKET_END[code]) { go(TICKET_END[code] as Screen); return; }
    setMsg(errText(code));
  }, [go, refresh]);

  // Back to the scan screen: the ticket is scanned or typed again; its token stays, so the same ticket resumes.
  const pvLive = useRef<Screen | null>(null); // ?preview has no server: the step it was on stands in for GET /api/session
  const toScan = useCallback(() => {
    pvLive.current = screenRef.current;
    codeRef.current = ''; setCtx((c) => ({ ...c, code: '' }));
    setFace(null); setBody(null); setReason(''); setSeen(null); lastSrv.current = null;
    setMsg(''); setScreen('scan');
  }, []);

  const start = useCallback(async (code: string, fresh = false) => {
    setScreen('loading'); setMsg('');
    if (fresh) dropToken(code);
    setToken(tokenFor(code));
    try {
      let r;
      try { r = await api.open(code); }
      catch (e) {
        // a stale token from an old session: open again without it
        if (e instanceof ApiError && e.code === 'NO_SESSION') { dropToken(code); setToken(null); r = await api.open(code); } else throw e;
      }
      saveToken(code, r.token); setToken(r.token);
      await refresh();
    } catch (e) {
      const c = e instanceof ApiError ? e.code : '';
      // too many unknown codes from this address: back to the scan screen, which says so
      if (c === 'RATE_LIMITED') { history.replaceState({ confetto: 1, step: 0 }, '', '/b/'); toScan(); setMsg(errText(c)); return; }
      go((TICKET_END[c] as Screen) || 'error');
    }
  }, [go, refresh, toScan]);

  useEffect(() => {
    C.still();
    const qs = new URLSearchParams(location.search);
    const pv = qs.get('preview');
    const code = decodeURIComponent(location.pathname.split('/')[2] || '');
    codeRef.current = code || 'CF-7K2M';
    if (pv != null) {
      setCtx({ wall, preview: true, code: codeRef.current });
      setView({ queueAhead: 3, templateId: 'hackstage' });
      setTemplates(FIXTURE_TEMPLATES);
      if (pv === 'delivered') { location.replace('/c/?preview=1'); return; }
      if (pv === 'name-mismatch') { setScreen('started'); setMsg(errText('NAME_MISMATCH')); return; }
      if (pv === 'scan-limited') { setScreen('scan'); setMsg(errText('RATE_LIMITED')); return; }
      if (pv === 'loading' || pv === 'loading-slow') { setCtx((c) => ({ ...c, pvPrep: pv === 'loading' ? 'run' : 'slow' })); setScreen('scan'); return; }
      if (pv.startsWith('body-') && pv !== 'body-review') { setCtx((c) => ({ ...c, pvBody: pv as PvBody })); setScreen('face_ok'); return; }
      if (pv.startsWith('face-') && pv !== 'face-review') { setCtx((c) => ({ ...c, pvFace: pv as PvFace })); setScreen('consented'); return; }
      setScreen(((pv in STEP || pv in ENDS || pv === 'loading' || pv === 'scan') ? pv : 'started') as Screen);
      return;
    }
    setCtx((c) => ({ ...c, code }));
    preload('wasm'); // fonts and all flow code, then the camera runtime, while the code is scanned or typed
    if (!code) { setScreen('scan'); return; }
    start(code);
  }, [wall, start]);

  // Keep asking while the clip is being made; the simulated path also advances on these reads.
  useEffect(() => {
    if (ctx.preview || !['queued', 'generating', 'review'].includes(screen)) return;
    const id = setInterval(() => refresh().catch(fail), POLL_MS);
    return () => clearInterval(id);
  }, [screen, ctx.preview, refresh, fail]);

  // Templates for the picker and for the waiting clip.
  useEffect(() => {
    if (ctx.preview || templates || !['body_ok', 'queued', 'generating', 'review', 'failed'].includes(screen)) return;
    api.templates().then(setTemplates).catch(() => setTemplates([]));
  }, [screen, ctx.preview, templates]);


  // Run a step; in preview the step just moves to the next screen.
  const act = async (next: Screen, fn: () => Promise<void>) => {
    if (busyRef.current) return;
    setMsg('');
    if (ctx.preview) { setScreen(next); return; }
    busyRef.current = true; setBusy(true);
    try { await fn(); } catch (e) { fail(e); } finally { busyRef.current = false; setBusy(false); }
  };

  /* ----- steps ----- */
  // A code from the scan screen: the address becomes /b/{code} without a reload, then the ticket opens.
  const openCode = (typed: string) => {
    const code = typed.toUpperCase(); // the API keeps ticket codes in upper case
    // a new entry for the ticket, so Back from its first step returns here
    history.pushState({ confetto: 1, code, step: 1 }, '', ctx.preview ? location.pathname + location.search : `/b/${encodeURIComponent(code)}`);
    lastSrv.current = 1;
    if (ctx.preview) { codeRef.current = code; setCtx((c) => ({ ...c, code })); return go('started'); }
    codeRef.current = code; setCtx((c) => ({ ...c, code }));
    start(code);
  };

  const [mailed, setMailed] = useState(false); // an e-mail was given at consent: the server sends the link there too
  const consent = (name: string, email: string) => act('consented', async () => {
    let r;
    try { r = await api.consent({ name, email: email || undefined, accepted: true, textVersion: CONSENT_VERSION, textShown: [...CONSENT_SENT, 'Am citit și sunt de acord'].join('\n') }); }
    catch (e) { if (e instanceof ApiError && e.code === 'TICKET_BLOCKED') { go('ticket-tries'); return; } throw e; }
    if (email) setMailed(true);
    apply({ ...(view as Session), state: r.state });
  });

  const checked = (step: 'face' | 'body', r: { ok: boolean; reason?: string; state: Session['state'] }) => {
    if (r.ok) { setReason(''); apply({ ...(view as Session), state: r.state }); return; }
    if (r.state === 'blocked') { go('blocked'); return; }
    // a rejection deleted the photos of this step: take them again, with the reason on screen
    setReason(reasonText(r.reason || 'OTHER'));
    if (step === 'face') { setFace(null); setScreen('consented'); } else { setBody(null); setScreen('face_ok'); }
  };

  // The face set goes up and is checked while the body part runs (director, 12 Dec): the server takes the body photo only after face_ok.
  // Errors are parked, not shown mid-capture: the review asks again (loud) when the guest goes on.
  const faceJob = useRef<Promise<'ok' | 'no' | 'retry'> | null>(null);
  const [faceWait, setFaceWait] = useState(false);
  const faceRun = useRef(0);
  const runFace = (f: { blobs: Blob[]; sent: boolean }, loud = false) => {
    const run = ++faceRun.current;
    const job: Promise<'ok' | 'no' | 'retry'> = (async () => {
      try {
        if (!f.sent) { await Promise.all(FACE_SLOTS.map((s, i) => api.photo(s, f.blobs[i]))); f.sent = true; } // all four at once
        const r = await api.check('face');
        if (faceRun.current !== run) return 'no'; // a newer face set took over
        checked('face', r);
        return r.ok ? 'ok' : 'no';
      } catch (e) {
        const code = e instanceof ApiError ? e.code : 'UNKNOWN';
        if (code === 'WRONG_STEP') { const s = await api.session(); apply(s); return s.state === 'face_ok' ? 'ok' : 'no'; } // checked already (another tab)
        if (!loud && ['CHECK_DOWN', 'NETWORK', 'UNKNOWN'].includes(code)) return 'retry';
        fail(e); return 'retry';
      }
    })().catch(() => 'retry' as const);
    faceJob.current = job;
    return job;
  };

  // The guest confirmed the four face photos: they go up and are checked while the body part runs; no face retake after this.
  const faceOn = () => {
    if (screenRef.current !== 'face-review') return;
    if (face && !ctx.preview) void runFace(face);
    go(body ? 'body-review' : 'face_ok');
  };

  // A pending body check can always be left: "Anulează" or the phone's Back stop the wait and keep the review; a late answer is dropped.
  const bodyRun = useRef(0), bodyWait = useRef(false);
  const cancelBody = () => { bodyRun.current++; bodyWait.current = false; busyRef.current = false; setBusy(false); setFaceWait(false); };
  const sendBody = () => act('body_ok', async () => {
    if (!body) return;
    const run = ++bodyRun.current, gone = () => bodyRun.current !== run;
    bodyWait.current = true;
    try {
    if (face && !body.sent) {
      setFaceWait(true);
      try {
        let f = await (faceJob.current ?? 'ok');
        if (f === 'retry') f = await runFace(face, true);
        if (f !== 'ok' || gone()) return;
      } finally { if (!gone()) setFaceWait(false); }
    }
    if (!body.sent) { await api.photo('body', body.blob); body.sent = true; setBody({ ...body }); }
    if (gone()) return;
    const r = await api.check('body', body.gen);
    if (!gone()) checked('body', r);
    } finally { if (!gone()) bodyWait.current = false; }
  });

  const generate = (templateId: string) => act('queued', async () => apply({ ...(view as Session), ...(await api.generate(templateId)) } as Session));

  const again = () => {
    const s = screen;
    if (ctx.preview) return go('started');
    if (s === 'ticket-unknown') {
      // came from the scan screen: go back to it; a link from outside has none behind it
      if (histNow()?.code) return history.back();
      history.replaceState({ confetto: 1, step: 0 }, '', '/b/'); return toScan();
    }
    setFace(null); setBody(null); setReason('');
    start(codeRef.current, s === 'failed' || s === 'expired');
  };

  /* ----- history ----- */
  const srv = STEP_IDX[screen] ?? null; // the server's step, as a history index
  const srvRef = useRef(srv); srvRef.current = srv;

  // Lay out or extend the history when the server's step is known or moves on (never per poll: only on a change).
  useEffect(() => {
    const code = ctx.code;
    if (!code || srv == null) return;
    const url = ctx.preview ? location.pathname + location.search : `/b/${encodeURIComponent(code)}`;
    const h = histNow(), at = h?.code === code ? h.step : null;
    const first = lastSrv.current == null;
    lastSrv.current = srv;
    if (at == null) {
      // opened from a link: the scan screen goes behind, then every step reached so far
      history.replaceState({ confetto: 1, step: 0 }, '', ctx.preview ? url : '/b/');
      for (let k = 1; k <= srv; k++) history.pushState({ confetto: 1, code, step: k }, '', url);
      return setSeen(null);
    }
    if (at < srv) {
      if (first && srv < 5) return setSeen(at); // a reload or Forward onto an earlier step: show that step, done
      for (let k = at + 1; k <= srv; k++) history.pushState({ confetto: 1, code, step: k }, '', url);
    } else if (at > srv) history.replaceState({ confetto: 1, code, step: srv }, '', url); // a new session on the same ticket
    setSeen(null);
  }, [srv, ctx.code, ctx.preview]);

  useEffect(() => {
    const onPop = () => {
      if (bodyWait.current) { cancelBody(); history.forward(); return; } // Back while the body is checked: stop waiting, stay on the review
      const h = histNow();
      if (!h?.code) return toScan();
      if (h.code !== codeRef.current || screenRef.current === 'scan') {
        // Forward from the scan screen into the ticket again
        codeRef.current = h.code; setCtx((c) => ({ ...c, code: h.code! })); lastSrv.current = null;
        if (ctx.preview) { setScreen(pvLive.current && pvLive.current !== 'scan' ? pvLive.current : STEP_SCREEN[h.step] || 'started'); return; }
        return void start(h.code);
      }
      const now = srvRef.current;
      if (now == null) return; // an end screen or loading: nothing to step through
      if (now >= 5 && h.step < now) { history.forward(); return; } // the clip is being made: Back stays here
      setSeen(h.step < now ? h.step : null);
    };
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, [ctx.preview, start, toScan]);

  // From a step looked at through Back, straight to the live one.
  const goOn = () => { const n = (srv ?? 0) - (seen ?? 0); setSeen(null); if (n > 0) history.go(n); };
  const doneStep = seen != null && srv != null && srv < 5 && seen < srv && seen >= 1 ? seen : null;
  // the capture screens carry their own top bar (segments, close, counter): the flow's header steps aside
  const scanning = (screen === 'consented' || screen === 'face-review' || screen === 'face_ok') && doneStep == null;

  /* ----- render ----- */
  const tpl = templates?.find((t) => t.id === view.templateId) || templates?.find((t) => t.status === 'live');
  const w = (i: number) => wall[i % wall.length];
  const chosen = (): C.Shot[] => [{ src: w(1), pos: '50% 0%', zoom: 2.1, origin: '62% 14%' }, { src: tpl?.posterUrl || w(0), pos: '50% 30%' }, { src: w(2), pos: '50% 0%', zoom: 2.3, origin: '30% 20%' }];
  const step = STEP[doneStep != null ? STEP_SCREEN[doneStep] : screen];
  // the template poster carries the burned-in mark: a clip that shows it gets no second mark
  const p = { ctx, msg, busy, chosen, burned: !!tpl?.posterUrl };

  let el: React.ReactNode;
  if (doneStep === 1) el = <Consent {...p} done onSubmit={goOn} />;
  else if (doneStep === 2) el = <FaceReview {...p} done urls={face?.urls || []} onYes={goOn} onRedo={goOn} />;
  else if (doneStep === 3) el = <BodyReview {...p} done url={body?.url || ''} faces={face?.urls || []} onYes={goOn} onRedo={goOn} />;
  else if (screen === 'loading') el = <section className="screen is-on prep-hold" aria-busy="true" aria-label="Se încarcă"><span className="wordmark">Confetto</span></section>;
  else if (screen === 'scan') el = <Scan ctx={ctx} msg={msg} onCode={openCode} />;
  else if (screen === 'started') el = <Consent {...p} onSubmit={consent} />;
  else if (screen === 'consented') el = <FaceCapture wall={ctx.wall} preview={ctx.preview} pvFace={ctx.pvFace} reason={reason} key={redo ?? 'all'} redo={redo ?? undefined} onDone={(blobs) => {
    setReason('');
    if (redo != null && face) { // one pose again: only that photo changes
      const bs = [...face.blobs], us = [...face.urls]; URL.revokeObjectURL(us[redo]); bs[redo] = blobs[redo]; us[redo] = URL.createObjectURL(blobs[redo]);
      setFace({ blobs: bs, urls: us, sent: false });
    } else setFace({ blobs, urls: blobs.map((b) => URL.createObjectURL(b)), sent: false });
    setRedo(null); go('face-review');
  }} onBack={redo != null ? () => { setRedo(null); go('face-review'); } : () => history.back()} />;
  else if (screen === 'face-review') el = <FaceReview {...p} urls={face?.urls || []} onYes={faceOn} onRedo={() => { setRedo(null); setFace(null); go('consented'); }} onRedoOne={(k) => { setRedo(k); go('consented'); }} onBack={() => history.back()} />;
  else if (screen === 'face_ok') el = <BodyGuide wall={ctx.wall} preview={ctx.preview} pvBody={ctx.pvBody} msg={msg} reason={reason} onBack={() => history.back()} onShot={(blob, gen) => { setReason(''); setBody({ blob, url: URL.createObjectURL(blob), sent: false, gen }); go('body-review'); }} onBad={(code) => setMsg(errText(code))} />;
  else if (screen === 'body-review') el = <BodyReview {...p} url={body?.url || ''} faces={face?.urls || []} wait={faceWait} onCancel={cancelBody} onYes={sendBody} onRedo={() => { setBody(null); go('face_ok'); }} />;
  else if (screen === 'body_ok') el = <Picker {...p} templates={templates} onStart={generate} />;
  else if (screen === 'queued' || screen === 'generating') el = <Wait {...p} mailed={mailed} state={screen} queueAhead={view.queueAhead ?? 0} photos={[...(face?.urls || []), ...(body ? [body.url] : [])]} />;
  else if (screen === 'review') el = <ReviewWait {...p} />;
  else el = <End {...p} end={screen} onAgain={again} />;


  return (
    <>
      {el}
      {intro && (!ctx.preview || !!ctx.pvPrep) && <Prep key={(ctx.pvPrep || 'real') + introN} demo={ctx.pvPrep} hold={screen === 'loading'} onDone={() => { setIntro(false); if (ctx.pvPrep) setTimeout(() => { setIntroN((n) => n + 1); setIntro(true); }, 1500); }} />}
      <header className="flowtop" hidden={screen === 'loading' || scanning}>
        <a className="wordmark" href="/">Confetto</a>
        <div className="flowtop__bar" hidden={step == null} role="progressbar" aria-label="Cât mai e până la clip" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((step || 0) * 100)} style={css({ '--p': step || 0 })}><i /></div>
      </header>
    </>
  );
}

const FIXTURE_TEMPLATES: Template[] = [
  { id: 'hackstage', title: 'La Hackstage', status: 'live', previewUrl: '', posterUrl: '' },
  { id: 'festival', title: 'La festival', status: 'live', previewUrl: '', posterUrl: '' },
];

type P = { ctx: Ctx; msg: string; busy: boolean; chosen: () => C.Shot[]; burned: boolean };

// Mounts a living clip on a ref for the life of the component.
function useClip(opt: () => C.ClipOpt, after?: (h: C.ClipHandle) => (() => void) | void, deps: unknown[] = []) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const h = C.clip(ref.current!, opt());
    const off = after?.(h);
    return () => { h.stop(); off?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return ref as React.RefObject<HTMLElement & HTMLDivElement>;
}

const Err = ({ msg, id }: { msg: string; id?: string }) => (msg ? <p className="field__err" id={id} role="alert"><Ic name="warn" className="ic--sm" />{msg}</p> : null);

/* ----- loading ----- */

/* ----- started: consent ----- */
function Consent({ ctx, chosen, msg, busy, done, onSubmit }: P & { done?: boolean; onSubmit: (name: string, email: string) => void }) {
  // the face model (about 18 MB) loads while the guest reads, so the face step starts at once
  useEffect(() => { if (!ctx.preview && !done) preload('face'); }, [ctx.preview, done]);
  const mini = useClip(() => ({ shots: chosen(), badge: false }));
  const [name, setName] = useState(''), [email, setEmail] = useState(''), [agree, setAgree] = useState(false);
  const [tried, setTried] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null), agreeRef = useRef<HTMLInputElement>(null);
  const nameOk = name.trim().length >= 3;
  // the server said the name is not the one on the ticket: say it at the field until the name is changed; never show a name from the server
  const [edited, setEdited] = useState(false);
  const mismatch = msg === errText('NAME_MISMATCH') && !edited;
  useEffect(() => { setEdited(false); if (msg === errText('NAME_MISMATCH')) { nameRef.current?.focus(); nameRef.current?.scrollIntoView({ block: 'center' }); } }, [msg]);
  // The button is never grey: pressing it with something missing shows what is missing.
  const submit = (e: React.FormEvent) => {
    e.preventDefault(); setTried(true);
    if (!nameOk) nameRef.current?.focus();
    else if (!agree) agreeRef.current?.focus();
    else onSubmit(name.trim(), email.trim());
  };
  return (
    <section className="screen is-on">
      <figure className="clip consent__clip" ref={mini} />
      <h1 className="t-title consent__title">Înainte de poze, acordul tău</h1>
      <ul className="terms">
        {CONSENT.map((t, i) => { const [a, b] = t.split('{mark}'); return <li key={i}><Ic name={CONSENT_ICONS[i]} /><p>{a}{b != null && <><AiMark className="ai-mark--inline" />{b}</>}</p></li>; })}
      </ul>
      {done ? <DoneBar onOn={() => onSubmit('', '')} /> : (
      <form className="consent__form" noValidate onSubmit={submit}>
        <div className="consent__fields">
          <div className={`field${(tried && !nameOk) || mismatch ? ' is-missing' : ''}`}>
            <input ref={nameRef} name="name" autoComplete="name" aria-label="Scrie-ți numele" placeholder="Scrie-ți numele" value={name} onChange={(e) => { setName(e.target.value); setEdited(true); }} aria-describedby="nameHelp nameErr" aria-invalid={mismatch || undefined} />
            <p className="t-small dim" id="nameHelp">Scrie numele exact ca pe bilet.</p>
            {tried && !nameOk ? <Err id="nameErr" msg={errText('NAME_TOO_SHORT')} /> : mismatch && <Err id="nameErr" msg={msg} />}
          </div>
          <div className="field"><input type="email" name="email" autoComplete="email" aria-label="E-mail (dacă vrei)" placeholder="E-mail (dacă vrei)" value={email} onChange={(e) => setEmail(e.target.value)} aria-describedby="mailHelp" />
            <p className="t-small dim" id="mailHelp">Îți trimitem linkul clipului când e gata.</p>
          </div>
          <label className="check"><input ref={agreeRef} type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} aria-describedby="agreeErr" /><span className="check__box"><Ic name="check" /></span><span>Am citit și sunt de acord</span></label>
          {tried && !agree && <Err id="agreeErr" msg={errText('CONSENT_REQUIRED')} />}
          {msg !== errText('NAME_MISMATCH') && <Err msg={msg} />}
        </div>
        <div className="actions"><button className="btn btn--primary" type="submit" aria-busy={busy}>De acord, hai la poze</button></div>
      </form>
      )}
    </section>
  );
}

/* ----- no code yet: scan the ticket's QR code, or type the code printed under it ----- */
const UNKNOWN_QR = `${ENDS['ticket-unknown'].title} ${ENDS['ticket-unknown'].next}`;
function Scan({ ctx, msg, onCode }: { ctx: Ctx; msg: string; onCode: (code: string) => void }) {
  const video = useRef<HTMLVideoElement>(null), field = useRef<HTMLInputElement>(null), qr = useRef<SVGSVGElement>(null);
  const [read, setRead] = useState(false), [camMsg, setCamMsg] = useState(''), [typed, setTyped] = useState(''), [fieldMsg, setFieldMsg] = useState(''), [missing, setMissing] = useState(false);
  const latched = useRef(false), rejected = useRef(''); // the first good code wins; a bad QR held in frame is told once
  const cam = useCamera(!ctx.preview && !read, video, 'environment'); // the stream stops as soon as a code is read

  const take = (raw: string) => {
    if (latched.current) return true;
    const code = ticketCode(raw);
    if (!code) return false;
    latched.current = true; setCamMsg(''); setFieldMsg(''); setRead(true);
    setTimeout(() => onCode(code), C.still() ? 0 : 650); // long enough to see it was read
    return true;
  };
  const takeRef = useRef(take); takeRef.current = take;

  useEffect(() => {
    if (!cam.ready || read) return;
    let dead = false, timer = 0;
    qrReader().then((detect) => {
      const tick = async () => {
        if (dead) return;
        const raw = await detect(video.current!);
        if (dead) return;
        if (raw && raw !== rejected.current && !takeRef.current(raw)) { rejected.current = raw; setCamMsg(UNKNOWN_QR); }
        timer = window.setTimeout(tick, 220);
      };
      tick();
    }).catch(() => {});
    return () => { dead = true; clearTimeout(timer); };
  }, [cam.ready, read]);

  useEffect(() => { if (qr.current) C.qr(qr.current); }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!typed.trim()) { setMissing(true); field.current?.focus(); return; }
    if (!take(typed)) { setMissing(true); setFieldMsg(ENDS['ticket-unknown'].title); field.current?.focus(); }
  };

  return (
    <section className={`screen scan is-on${read ? ' is-read' : ''}`}>
      <h1 className="t-title">Scanează biletul</h1>
      <p className="t-small dim scan__help">Ține codul QR în cadru. Se citește singur.</p>
      <div className={`scan__cam${cam.failed && !read ? ' is-off' : ''}`}>
        {ctx.preview
          ? <><img className="scan__still" alt="" src={ctx.wall[5 % ctx.wall.length]} /><div className="ticket scan__ticket"><span>Bilet <span className="num">{ctx.code}</span></span><svg ref={qr} /></div></>
          : <video ref={video} muted playsInline aria-label="Camera din spate" />}
        <div className="scan__guide" aria-hidden="true"><i /><i /><i /><i /></div>
        {read && <p className="chip chip--glass scan__read" role="status"><Ic name="check" />L-am citit. Deschidem biletul…</p>}
        {cam.failed && !read && <button className="scan__retry" type="button" onClick={cam.retry} aria-label="Încerc din nou"><Ic name="redo" /></button>}
      </div>
      {cam.failed && !read && <Err msg={NO_CAMERA} />}
      <Err msg={camMsg} />
      <Err msg={msg} />
      <div className="scan__or" aria-hidden="true"><span>sau</span></div>
      <form className="scan__form" noValidate onSubmit={submit}>
        <div className={`field${missing ? ' is-missing' : ''}`}>
          <label htmlFor="ticketCode">Codul de pe bilet</label>
          <input id="ticketCode" ref={field} value={typed} onChange={(e) => { setTyped(e.target.value); setMissing(false); setFieldMsg(''); }}
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="go" maxLength={80} />
          <Err msg={fieldMsg} />
        </div>
        <button className="btn btn--primary" type="submit" aria-busy={read} disabled={read}>Deschide</button>
      </form>
    </section>
  );
}


// A step the server already accepted, seen again through Back: what was done there and one button on. Nothing is redone.
// Words for these views are ours (12 Dec), not from DESIGN.md: "Gata", "Mergi mai departe" and the three titles.
const DoneBar = ({ onOn }: { onOn: () => void }) => (
  <div className="actions">
    <p className="chip chip--ok done__chip"><Ic name="check" />Gata</p>
    <button className="btn btn--primary" type="button" onClick={onOn}>Mergi mai departe</button>
  </div>
);

/* ----- face review: a 2 s look at the four, with one quiet way to take them again ----- */
const FACE_LABELS = ['Față', 'Stânga', 'Dreapta', 'Zâmbet'];
function FaceReview({ ctx, msg, busy, urls, done, onYes, onRedo, onRedoOne, onBack }: P & { urls: string[]; done?: boolean; onYes: () => void; onRedo: () => void; onRedoOne?: (k: number) => void; onBack?: () => void }) {
  // the photos live only in this page: after a reload a done step has none to show (preview: wall stills)
  const src = (k: number) => urls[k] || (ctx.preview ? pvStill(ctx.wall, FACE_SLOTS[k]) : '');
  const has = !!src(0);
  const [big, setBig] = useState<number | null>(null); // one photo opened full width
  useEffect(() => {
    if (big == null) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setBig(null); };
    addEventListener('keydown', k); return () => removeEventListener('keydown', k);
  }, [big]);
  if (done) return (
    <section className="screen is-on">
      <h1 className="t-title rev__title">Pozele cu fața</h1>
      {has && <div className="rev4">{FACE_ALTS.map((alt, k) => <figure key={k}><img alt={alt} src={src(k)} /></figure>)}</div>}
      <DoneBar onOn={onYes} />
    </section>
  );
  // A real look at the four photos, as they will be used (unmirrored); nothing goes up before "Arată bine" (director, 12 Dec).
  return (
    <section className="screen scan frev is-on">
      <ScanDefs />
      <ScanTop step={3} title="Scanare față" onBack={onBack || onRedo} />
      <h2 className="t-title scan__head">Îți plac pozele?</h2>
      <p className="scan__lead">Uită-te la ochi și la zâmbet. Poți reface orice poză.</p>
      <ul className="frev__grid">
        {FACE_LABELS.map((label, k) => (
          <li key={k}><button type="button" onClick={() => setBig(k)} aria-label={`${FACE_ALTS[k]}: deschide`}>
            {src(k) && <img alt="" src={src(k)} />}<span>{label}</span>
          </button></li>
        ))}
      </ul>
      <Err msg={msg} />
      <div className="actions">
        <button className="btn btn--primary" type="button" onClick={onYes} disabled={busy}>Arată bine, mergem mai departe</button>
        <button className="btn btn--text" type="button" onClick={onRedo} disabled={busy}><Ic name="redo" className="ic--sm" />Refac toate</button>
      </div>
      {big != null && (
        <div className="frev__big" role="dialog" aria-modal="true" aria-label={FACE_ALTS[big]}>
          <figure><img alt={FACE_ALTS[big]} src={src(big)} /><figcaption>{FACE_LABELS[big]}</figcaption></figure>
          <div className="actions">
            <button className="btn btn--primary" type="button" onClick={() => onRedoOne?.(big)} autoFocus>Refac poza asta</button>
            <button className="btn btn--ghost" type="button" onClick={() => setBig(null)}>Închide</button>
          </div>
        </div>
      )}
    </section>
  );
}

const FACE_ALTS = ['Poza din față', 'Poza cu capul spre stânga', 'Poza cu capul spre dreapta', 'Poza în care zâmbești'];
function BodyReview({ ctx, msg, busy, url, faces, wait, done, onYes, onRedo, onCancel }: P & { url: string; faces: string[]; wait?: boolean; done?: boolean; onYes: () => void; onRedo: () => void; onCancel?: () => void }) {
  const src = url || (ctx.preview ? ctx.wall[8 % ctx.wall.length] : '');
  const face = (k: number) => faces[k] || (ctx.preview ? pvStill(ctx.wall, FACE_SLOTS[k]) : '');
  return (
    <section className="screen is-on">
      <h1 className="t-title rev__title">{done ? 'Poza întreagă e gata.' : 'Se vede tot, până la încălțări?'}</h1>
      {src && <div className="shot-card"><figure><img alt="Poza ta întreagă, din cap până în pantofi" src={src} />{busy && !done && <i className="body__line" aria-hidden="true" />}</figure></div>}
      {!!face(0) && <ul className="rev5" aria-label="Pozele cu fața">{FACE_ALTS.map((alt, k) => <li key={k}><img alt={alt} src={face(k)} /></li>)}</ul>}
      {done ? <DoneBar onOn={onYes} /> : <><Err msg={msg} />
      {busy ? <div className="actions look"><p className="look__line" role="status">{wait ? 'Verificăm pozele cu fața. Mai durează puțin.' : 'Ne uităm peste poze. Durează câteva secunde.'}</p>{onCancel && <button className="btn btn--text" type="button" onClick={onCancel}>Anulează</button>}</div> :
      <div className="actions">
        <button className="btn btn--primary" type="button" onClick={onYes} aria-busy={busy}>Da, merg mai departe</button>
        <button className="btn btn--text" type="button" onClick={onRedo} disabled={busy}><Ic name="redo" className="ic--sm" />Refac poza întreagă</button>
      </div>}</>}
    </section>
  );
}

/* ----- body_ok: template picker ----- */
function Picker({ ctx, msg, busy, chosen, templates, onStart }: P & { templates: Template[] | null; onStart: (id: string) => void }) {
  const rail = useRef<HTMLDivElement>(null);
  const list = withSoon(templates, ctx.wall);
  const [sel, setSel] = useState<string | null>(null);
  const pickId = sel ?? list.find((t) => t.status === 'live')?.id ?? null;
  const vids = useRef<(HTMLVideoElement | null)[]>([]);

  useEffect(() => {
    if (!list.length) return;
    const cards = [...rail.current!.querySelectorAll<HTMLElement>('.tpl')];
    const handles = cards.map((b, k) => {
      const t = list[k], live = t.status === 'live';
      return C.clip(b.querySelector('.clip')!, {
        ...(live && t.previewUrl ? { video: t.previewUrl, poster: t.posterUrl || undefined } : { shots: live ? chosen() : [{ src: t.posterUrl, pos: '50% 30%' }] }),
        badge: live && !t.posterUrl, ...(live ? {} : { frozen: 0.5 }),
        extra: live ? '' : `<span class="chip chip--glass clip__tag" aria-hidden="true">${C.icon('lock')}</span>`,
      });
    });
    // the films are full 15 s: only the card in focus plays (effect below); the others stay on their poster and download nothing
    vids.current = handles.map((h) => { if (h.video) { h.stop(); h.video.preload = 'none'; } return h.video; });
    const liveCard = cards.find((b) => !(b as HTMLButtonElement).disabled);
    if (liveCard) rail.current!.scrollLeft = liveCard.offsetLeft - (rail.current!.clientWidth - liveCard.offsetWidth) / 2;
    return () => handles.forEach((h) => h.stop());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templates]);

  // the card in focus plays its film from the start to the end, then loops; switching restarts the new one
  useEffect(() => {
    vids.current.forEach((v, k) => {
      if (!v) return;
      if (list[k]?.id !== pickId || C.still()) { v.pause(); return; } // reduced motion: the poster, as before
      v.preload = 'auto'; v.currentTime = 0; v.play().catch(() => {});
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickId, templates]);

  return (
    <section className="screen picker is-on">
      <h1 className="t-title">Alege cum arată clipul tău</h1>
      <div className="rail-fit">
        <div className="rail" ref={rail} role="group" aria-label="Clipuri din care poți alege">
          {list.map((t) => (
            <button className="tpl" type="button" key={t.id} aria-label={t.status === 'live' ? t.title : `${t.title}, în curând`} disabled={t.status !== 'live'} aria-pressed={t.status === 'live' ? t.id === pickId : undefined} onClick={() => setSel(t.id)}>
              <figure className="clip" />
              <span className="tpl__name">{t.id === pickId && <Ic name="check" />}{t.title}</span>
              {t.status !== 'live' && <span className="tpl__soon"><Ic name="lock" className="ic--sm" />În curând</span>}
            </button>
          ))}
        </div>
      </div>
      <p className="picker__note"><Ic name="lock" className="ic--sm" />După ce pornești, clipul ales rămâne ales.</p>
      <div className="actions">
        <Err msg={msg} />
        <button className="btn btn--primary" type="button" aria-busy={busy} onClick={() => pickId && onStart(pickId)}>Pornește clipul</button>
      </div>
    </section>
  );
}

// The API lists what exists; the picker always shows the range: the two coming templates join it, dimmed.
// Live ones in the middle, the soon ones around them. Stills: wall-04 (festival by day), wall-03 (beach at sunset).
function withSoon(templates: Template[] | null, wall: string[]): Template[] {
  if (!templates) return [];
  const liveOnly = templates.filter((t) => t.status === 'live');
  if (liveOnly.length >= 2) return liveOnly; // two or more live: show exactly what the API returns
  const still = (name: string, k: number) => wall.find((w) => w.includes(name)) || wall[k % wall.length];
  const soon = [
    { id: 'soon-camp', title: TEMPLATE_NAMES[1], status: 'soon' as const, previewUrl: '', posterUrl: still('wall-04', 3) },
    { id: 'soon-plaja', title: TEMPLATE_NAMES[2], status: 'soon' as const, previewUrl: '', posterUrl: still('wall-03', 2) },
  ].map((f) => { const t = templates.find((x) => x.title === f.title); return t ? { ...t, posterUrl: t.posterUrl || f.posterUrl } : f; });
  const live = templates.filter((t) => t.status === 'live' && !soon.some((f) => f.title === t.title));
  return [soon[0], ...live, soon[1]];
}

/* ----- queued, generating: the chosen clip stays on screen and the picture follows the state ----- */
function Wait({ ctx, chosen, state, queueAhead, photos, burned, mailed }: P & { state: 'queued' | 'generating'; queueAhead: number; photos: string[]; mailed: boolean }) {
  const stageRef = useRef<HTMLDivElement>(null), photosRef = useRef<HTMLDivElement>(null);
  const gen = state === 'generating';
  const pics = photos.length ? photos : ctx.preview ? [3, 0, 6, 8].map((i) => ctx.wall[i % ctx.wall.length]) : [];
  const clipRef = useClip(() => ({ shots: [chosen()[1]], badge: !burned, extra: '<div class="wait__veil"></div><div class="wait__scan"></div>' }), (h) => {
    const el = h.el, imgs = [...photosRef.current!.children] as HTMLElement[];
    const set = (k: string, v: number | string) => el.style.setProperty(k, String(v));
    // aim the photos at the clip, so they fly into it
    const c = el.getBoundingClientRect();
    imgs.forEach((im) => { const r = im.getBoundingClientRect(); im.style.setProperty('--tx', `${c.left + c.width / 2 - r.left - r.width / 2}px`); im.style.setProperty('--ty', `${c.top + c.height * 0.45 - r.top - r.height / 2}px`); });
    if (!gen) { set('--wipe', 0); set('--scan', 0); return; }
    if (C.still()) { set('--wipe', 0.55); set('--scan', 1); imgs.forEach((im) => (im.style.opacity = '0')); return; }
    // generating: photos fly in, then the stand-in slowly becomes the person (never quite all the way)
    return C.loop(el, (_dt, t) => {
      const k = Math.min(imgs.length - 1, Math.floor(t / 0.6));
      for (let j = 0; j <= k; j++) imgs[j]?.classList.add('is-in');
      const w = t < 2.6 ? 0 : 0.95 * (1 - Math.exp(-(t - 2.6) / 40));
      set('--wipe', w.toFixed(4)); set('--scan', t < 2.6 ? 0 : 1);
    });
  }, [gen, chosen()[1].src]);

  return (
    <section className="screen wait is-on">
      <h1 className="t-title">Lucrăm la clipul tău</h1>
      <div className="wait__stage" ref={stageRef}>
        <figure className="clip wait__clip" ref={clipRef} />
        <div className="wait__photos" ref={photosRef} aria-hidden="true">
          {pics.map((u, k) => <img key={k} alt="" style={css({ '--k': k })} src={u} />)}
        </div>
      </div>
      <p className="wait__line">Clipul se face în fundal. Poți închide pagina; te așteaptă aici.{mailed && ' Îți scriem și pe e-mail când e gata.'}</p>
      <div className="wait__queue">
        <span className="chip chip--quiet" role="status"><Ic name={gen ? 'spark' : 'clock'} /><span>{queueText(gen ? 0 : queueAhead)}</span></span>
      </div>
    </section>
  );
}

/* ----- review: an operator is looking ----- */
function ReviewWait({ chosen, burned }: P) {
  const ref = useClip(() => ({ shots: chosen(), badge: !burned }));
  return (
    <section className="screen wait wait--review is-on">
      <h1 className="t-title">Un om din echipă se uită acum la clipul tău.</h1>
      <div className="wait__stage"><figure className="clip wait__clip" ref={ref} /></div>
      <p className="wait__line">Mai durează puțin.</p>
      <div className="wait__queue"><span className="chip chip--quiet"><Ic name="eye" />La verificat</span></div>
    </section>
  );
}

/* ----- closed states and ticket errors: one sentence, the next step ----- */
function End({ ctx, chosen, burned, end, onAgain }: P & { end: keyof typeof ENDS; onAgain: () => void }) {
  const e = ENDS[end];
  const obj = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = obj.current!.querySelector<HTMLElement>('.clip');
    if (host) {
      return C.clip(host, { shots: chosen(), frozen: 0.5, badge: !burned }).stop;
    }
    const svg = obj.current!.querySelector('svg');
    if (svg) C.qr(svg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [end]);
  return (
    <section className={`screen end is-on${e.btn ? '' : ' end--nobtn'}`}>
      <div className="end__back" aria-hidden="true"><img alt="" src={ctx.wall[0]} /></div>
      <div className="end__obj" ref={obj}>
        {e.obj === 'clip' ? <figure className="clip" /> : <div className="ticket"><span>Bilet <span className="num">{ctx.code}</span></span><svg /></div>}
        <span className={`chip chip--${e.chip[0]} glass`}><Ic name={e.chip[1]} />{e.chip[2]}</span>
      </div>
      <h1 className="t-title">{e.title}</h1>
      <p className="end__next t-sub dim">{e.next}</p>
      {e.code && <p className="end__code glass num"><Ic name="ticket" />Biletul tău: {ctx.code}</p>}
      {e.btn && <div className="actions"><button className="btn btn--primary" type="button" onClick={onAgain}>{e.btn}</button></div>}
    </section>
  );
}
