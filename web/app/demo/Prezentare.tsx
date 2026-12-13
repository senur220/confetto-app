'use client';
// The platform presentation (owner's order, 12 Dec): one page a presenter scrolls. The scroll is the timeline: every screen below
// is a function of the scroll position, so it plays forwards and backwards. No camera, no API call, no upload, nothing generated.
// The screens are the product's own markup and classes (flow.css), filled with the fictional person's stills and the sample clip.
// One scroll handler (rAF), transform and opacity for motion. Reduced motion: the nine screens as a plain list.
import { useEffect, useId, useRef, useState } from 'react';
import { Ic } from '../../components/Ic';
import { AiMark } from '../../components/AiMark';
import * as C from '../../lib/confetto';
import { loadFace } from '../../lib/faceGuide';
import { TEMPLATE_NAMES, queueText } from '../../lib/words';
import { Cue, CUE, drawMesh, GOT, meshLines, NEXT, SAY, ScanDefs, ScanStrip, ScanTop, Tick } from '../b/FaceGuide';
import { Figure } from '../b/BodyGuide';
import { CONSENT, CONSENT_ICONS } from '../b/Flow';

const A = '/demo/', V = '?v=3'; // the site caches /demo/* for a day: bump V when a demo file is replaced
// the fictional person (materiale/demo-person); the public copy's smile still is a copy of the front one
const FACES = [A + 'face-front.jpg' + V, A + 'face-left.jpg' + V, A + 'face-right.jpg' + V, A + 'face-smile.jpg' + V];
const BODY = A + 'body.jpg' + V, POSTER = A + 'poster.jpg' + V, PREVIEW = A + 'preview.mp4' + V, SAMPLE = A + 'sample.mp4' + V, POSTER2 = A + 'poster-2.jpg' + V, SAMPLE2 = A + 'sample-2.mp4' + V;
const HERO = { wide: '/landing/hero.mp4', phone: '/landing/hero-m.mp4', poster: '/landing/hero.jpg' };
const NAME = 'Ana', CODE = 'CF-7K2M';
const POSES = ['front', 'left', 'right', 'smile'] as const;
const FACE_LABELS = ['Față', 'Stânga', 'Dreapta', 'Zâmbet'];
const BADGE_AT = [[50, 18], [36, 32], [62, 32], [50, 92]]; // head, shoulders, feet on body.jpg shown whole in the 3:4 frame (% of the frame)

// len: scroll length in svh; rest: where the scene reads best (keys and ?scena=N land there)
const SCENES = [
  { len: 150, rest: 0, title: 'Ai fost acolo. Acum se și vede.', line: '' },
  { len: 140, rest: 0.94, title: 'Scanezi biletul', line: 'Codul QR de pe bilet deschide totul. Nimic de instalat.' },
  { len: 140, rest: 0.94, title: 'Îți dai acordul', line: 'Scrii numele și alegi tu ce se întâmplă cu pozele.' },
  { len: 210, rest: 0.97, title: 'Camera te ghidează', line: 'Față, stânga, dreapta, zâmbet. Patru poze, în câteva secunde.' },
  { len: 120, rest: 0.5, title: 'Tu alegi pozele', line: 'Le vezi pe toate și refaci ce nu-ți place.' },
  { len: 210, rest: 0.97, title: 'O poză din cap până în pantofi', line: 'Cu un prieten, singur sau din galerie.' },
  { len: 130, rest: 0.6, title: 'Alegi momentul', line: 'Șabloane făcute pe evenimentul la care ești.' },
  { len: 150, rest: 0.9, title: 'Clipul se face singur', line: 'Clipul se face în fundal. Îl primești pe link, pe e-mail sau prin SMS.' },
  { len: 170, rest: 0.98, title: 'Amintirea care rămâne.', line: '' },
];
const SUM = SCENES.reduce((s, x) => s + x.len, 0);

const cl = (x: number) => Math.max(0, Math.min(1, x));
const seg = (p: number, a: number, b: number) => cl((p - a) / (b - a));
const ease = (t: number) => 1 - Math.pow(1 - t, 3);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// Writes to the DOM only when a value changes. Keys: 'text', 'value', 'checked', '.class', '--var', or a style property.
const memo = new WeakMap<Element, Map<string, string>>();
function put(el: Element | null | undefined, key: string, val: string | number | boolean) {
  if (!el) return;
  const v = String(val);
  let m = memo.get(el); if (!m) memo.set(el, (m = new Map()));
  if (m.get(key) === v) return;
  m.set(key, v);
  if (key === 'text') el.textContent = v;
  else if (key === 'value') (el as HTMLInputElement).value = v;
  else if (key === 'checked') (el as HTMLInputElement).checked = v === 'true';
  else if (key[0] === '.') el.classList.toggle(key.slice(1), v === 'true');
  else if (key[0] === '@') el.setAttribute(key.slice(1), v);
  else if (key.startsWith('--')) (el as HTMLElement).style.setProperty(key, v);
  else ((el as HTMLElement).style as unknown as Record<string, string>)[key] = v;
}
// a button pressed between a and b: the product's own :active look (scale 0.97), plus a ring of light from its centre
const press = (el: Element | null | undefined, p: number, a: number, b: number) => put(el, '.is-press', p >= a && p < b);

type Upd = (p: number) => void;
type Reg = (k: number, f: Upd) => void;
type Ctx = { reg: Reg; wall: string[] };

const Top = ({ p }: { p: number }) => (
  <header className="flowtop"><span className="wordmark">Confetto</span><div className="flowtop__bar" style={{ '--p': p } as React.CSSProperties}><i /></div></header>
);

/* ---------- 1. The ticket ---------- */
function SScan({ reg, wall }: Ctx) {
  const root = useRef<HTMLElement>(null), qr = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (qr.current) C.qr(qr.current);
    const r = root.current!, $ = (s: string) => r.querySelector(s);
    const slide = $('.prz-slide'), guide = $('.scan__guide'), chip = $('.scan__read'), tick = $('.prz-tick'), input = $('#przCode');
    reg(1, (p) => {
      const t = 1 - ease(seg(p, 0.04, 0.34));
      put(slide, 'transform', `translateY(${(t * 150).toFixed(1)}%) rotate(${(t * -10).toFixed(2)}deg)`);
      put(guide, '--sw', seg(p, 0.36, 0.68).toFixed(3));
      const read = p >= 0.7;
      put(r, '.is-read', read); put(chip, '.is-hidden', !read); put(tick, '.is-hidden', !read);
      put(input, 'value', CODE.slice(0, Math.round(seg(p, 0.72, 0.86) * CODE.length)));
    });
  }, [reg]);
  return (
    <section ref={root} className="screen scan is-on">
      <h1 className="t-title">Scanează biletul</h1>
      <p className="t-small dim scan__help">Ține codul QR în cadru. Se citește singur.</p>
      <div className="scan__cam">
        <img className="scan__still" alt="" src={wall[5 % wall.length]} />
        <div className="prz-slide"><div className="ticket scan__ticket"><span>Bilet <span className="num">{CODE}</span></span><svg ref={qr} /></div></div>
        <div className="scan__guide" aria-hidden="true"><i /><i /><i /><i /></div>
        <span className="prz-tick is-hidden"><Tick /></span>
        <p className="chip chip--glass scan__read is-hidden" role="status"><Ic name="check" />L-am citit. Deschidem biletul…</p>
      </div>
      <div className="scan__or" aria-hidden="true"><span>sau</span></div>
      <div className="scan__form">
        <div className="field"><label htmlFor="przCode">Codul de pe bilet</label><input id="przCode" readOnly tabIndex={-1} /></div>
        <span className="btn btn--primary">Deschide</span>
      </div>
    </section>
  );
}

/* ---------- 2. Consent ---------- */
function SConsent({ reg, wall }: Ctx) {
  const root = useRef<HTMLDivElement>(null), mini = useRef<HTMLElement>(null);
  useEffect(() => {
    const h = C.clip(mini.current!, { shots: [{ src: wall[1 % wall.length], pos: '50% 0%', zoom: 2.1, origin: '62% 14%' }, { src: POSTER, pos: '50% 30%' }, { src: wall[2 % wall.length], pos: '50% 0%', zoom: 2.3, origin: '30% 20%' }], badge: false });
    const r = root.current!, scr = r.closest('.prz-scr') as HTMLElement | null, $ = (s: string) => r.querySelector(s);
    const name = $('input[name=name]'), box = $('input[type=checkbox]'), btn = $('.btn--primary');
    reg(2, (p) => {
      if (scr) { const max = scr.scrollHeight - scr.clientHeight; const y = Math.round(ease(seg(p, 0.02, 0.2)) * max); if (scr.scrollTop !== y) scr.scrollTop = y; }
      put(name, 'value', NAME.slice(0, Math.round(seg(p, 0.24, 0.48) * NAME.length)));
      put(box, 'checked', p >= 0.58);
      press(btn, p, 0.76, 0.86);
    });
    return () => h.stop();
  }, [reg, wall]);
  return (
    <div ref={root}>
      <Top p={0.12} />
      <section className="screen is-on">
        <figure className="clip consent__clip" ref={mini} />
        <h1 className="t-title consent__title">Înainte de poze, acordul tău</h1>
        <ul className="terms">
          {CONSENT.map((t, i) => { const [a, b] = t.split('{mark}'); return <li key={i}><Ic name={CONSENT_ICONS[i]} /><p>{a}{b != null && <><AiMark className="ai-mark--inline" />{b}</>}</p></li>; })}
        </ul>
        <div className="consent__form">
          <div className="consent__fields">
            <div className="field"><input name="name" readOnly tabIndex={-1} aria-label="Scrie-ți numele" placeholder="Scrie-ți numele" /><p className="t-small dim">Scrie numele exact ca pe bilet.</p></div>
            <div className="field"><input readOnly tabIndex={-1} aria-label="E-mail (dacă vrei)" placeholder="E-mail (dacă vrei)" /></div>
            <label className="check"><input type="checkbox" readOnly tabIndex={-1} /><span className="check__box"><Ic name="check" /></span><span>Am citit și sunt de acord</span></label>
          </div>
          <div className="actions"><span className="btn btn--primary">De acord, hai la poze</span></div>
        </div>
      </section>
    </div>
  );
}

/* ---------- 3. The face scan: the real view, the four poses in turn ---------- */
function SFace({ reg }: Ctx) {
  const root = useRef<HTMLElement>(null), mesh = useRef<HTMLCanvasElement>(null);
  const lms = useRef<({ lm: { x: number; y: number }[]; w: number; h: number } | null)[]>([]), drawn = useRef(-1);
  useEffect(() => {
    // the real mesh, detected once on each still (the model loads from our origin; nothing is sent)
    let dead = false;
    (async () => {
      const [f] = await Promise.all([loadFace(), meshLines()]);
      for (let k = 0; k < 4; k++) {
        const img = new Image(); img.src = FACES[k]; await img.decode();
        if (dead) return;
        const r = f.detectForVideo(img, performance.now());
        lms.current[k] = r.faceLandmarks[0] ? { lm: r.faceLandmarks[0], w: img.naturalWidth, h: img.naturalHeight } : null;
      }
      drawn.current = -1;
    })().catch(() => {});
    const r = root.current!, $ = (s: string) => r.querySelector(s), $$ = (s: string) => [...r.querySelectorAll(s)];
    const ring = $('.ring'), img = $('.ring__media img') as HTMLImageElement, cue = $('.cue'), got = $('.scan__got'), gotP = $('.scan__got p');
    const cues = $$('.prz-cue'), cueP = $('.cue__main p'), pct = $('.cue__ring'), pctT = $('.cue__ring span'), strip = $('.scan__strip p');
    const n = $('.scan__n'), bars = $$('.scan__bar li'), flash = $('.flash');
    reg(3, (p) => {
      const i = Math.min(3, Math.floor(p * 4)), q = p * 4 - i, pose = POSES[i];
      const f = ease(seg(q, 0.06, 0.58)), isGot = q >= 0.6;
      if (img && img.getAttribute('src') !== FACES[i]) img.src = FACES[i];
      if (drawn.current !== i && mesh.current) { const m = lms.current[i]; drawMesh(mesh.current, m ? m.lm : null, m?.w || 1, m?.h || 1); if (m) drawn.current = i; }
      put(ring, '.is-ok', isGot);
      put(cue, '.is-hidden', isGot); put(got, '.is-hidden', !isGot);
      cues.forEach((c, k) => put(c, '.is-hidden', k !== i));
      put(cueP, 'text', CUE[pose]); put(gotP, 'text', GOT[pose]);
      put(pct, '--pct', isGot ? 1 : f.toFixed(3)); put(pctT, 'text', `${Math.round((isGot ? 1 : f) * 100)}%`);
      put(strip, 'text', isGot ? NEXT[pose] : SAY[pose]); put(strip, '.is-ok', isGot);
      put(n, 'text', `${i + 1}/5`); bars.forEach((b, k) => put(b, '.is-on', k <= i));
      put(flash, 'opacity', q >= 0.6 && q < 0.7 ? (1 - seg(q, 0.6, 0.7)).toFixed(2) : 0);
    });
    return () => { dead = true; };
  }, [reg]);
  return (
    <section ref={root} className="screen scan is-on">
      <ScanDefs />
      <ScanTop step={0} title="Scanare față" onBack={() => {}} />
      <div className="scan__stage">
        <div className="ring">
          <div className="ring__media"><img alt="" src={FACES[0]} /><canvas ref={mesh} className="ring__mesh" aria-hidden="true" /></div>
          <svg className="ring__line" viewBox="0 0 100 100" aria-hidden="true"><circle className="ring__pink" cx="50" cy="50" r="48" /><circle className="ring__ok" cx="50" cy="50" r="48" /></svg>
        </div>
      </div>
      <div className="scan__got is-hidden" role="status"><Tick /><p /></div>
      <div className="cue">
        <div className="cue__main">{POSES.map((ps) => <span key={ps} className="prz-cue"><Cue pose={ps} /></span>)}<p /></div>
        <div className="cue__ring" aria-hidden="true"><svg viewBox="0 0 44 44"><circle cx="22" cy="22" r="19" /><circle className="cue__fill" cx="22" cy="22" r="19" /></svg><span>0%</span></div>
      </div>
      <ScanStrip text={SAY.front} canTap={false} onTap={() => {}} />
      <div className="flash" />
    </section>
  );
}

/* ---------- 4. The face review ---------- */
function SFaceReview({ reg }: Ctx) {
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const r = root.current!, btn = r.querySelector('.btn--primary');
    reg(4, (p) => press(btn, p, 0.62, 0.74));
  }, [reg]);
  return (
    <section ref={root} className="screen scan frev is-on">
      <ScanDefs />
      <ScanTop step={3} title="Scanare față" onBack={() => {}} />
      <h2 className="t-title scan__head">Îți plac pozele?</h2>
      <p className="scan__lead">Uită-te la ochi și la zâmbet. Poți reface orice poză.</p>
      <ul className="frev__grid">{FACE_LABELS.map((l, k) => <li key={k}><button type="button" tabIndex={-1}><img alt="" src={FACES[k]} /><span>{l}</span></button></li>)}</ul>
      <div className="actions">
        <span className="btn btn--primary">Arată bine, mergem mai departe</span>
        <span className="btn btn--text"><Ic name="redo" className="ic--sm" />Refac toate</span>
      </div>
    </section>
  );
}

/* ---------- 5. The body: the choice, the live view, the five-photo review ---------- */
function SBody({ reg }: Ctx) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const r = root.current!, $ = (s: string) => r.querySelector(s), $$ = (s: string) => [...r.querySelectorAll(s)];
    const [choice, live, rev] = $$('.prz-sub'), opt = $('.body__opt'), frame = $('.body__frame'), line = $('.body__line');
    const badges = $$('.body__badge'), gotB = $('.body__got'), strip = $('.scan__strip p'), flash = $('.body__frame .flash'), yes = $('.prz-sub:last-child .btn--primary');
    reg(5, (p) => {
      const at = p < 0.22 ? 0 : p < 0.68 ? 1 : 2;
      [choice, live, rev].forEach((s, k) => put(s, '.is-on', k === at));
      press(opt, p, 0.12, 0.2);
      const q = seg(p, 0.22, 0.68), isGot = q >= 0.72;
      put(line, '--y', `${(ease(seg(q, 0.05, 0.7)) * 100).toFixed(1)}%`); put(line, '.is-hidden', isGot);
      badges.forEach((b, k) => put(b, '.is-on', q >= 0.22 + k * 0.12));
      put(frame, '.is-ok', isGot); put(gotB, '.is-hidden', !isGot);
      put(strip, 'text', isGot ? 'Corp confirmat' : 'Stai drept, cu tot corpul în cadru.'); put(strip, '.is-ok', isGot);
      put(flash, 'opacity', q >= 0.72 && q < 0.82 ? (1 - seg(q, 0.72, 0.82)).toFixed(2) : 0);
      press(yes, p, 0.86, 0.94);
    });
  }, [reg]);
  const frame = (
    <div className="body__frame">
      <img className="prz-amb" alt="" src={BODY} /><img className="prz-whole" alt="" src={BODY} />
      <Figure />
      <i className="body__corner" /><i className="body__corner" /><i className="body__corner" /><i className="body__corner" />
      <i className="body__line prz-line" aria-hidden="true" />
      <span className="body__got is-hidden"><Tick /></span>
      <span className="body__flip"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9a8 8 0 0 1 14.3-3.5M20 4v4h-4M20 15a8 8 0 0 1-14.3 3.5M4 20v-4h4" /></svg></span>
      {BADGE_AT.map(([x, y], k) => <span key={k} className="body__badge" style={{ left: `calc(${x}% - 15px)`, top: `calc(${y}% - 15px)`, transform: 'none' }}><Tick /></span>)}
      <div className="flash" />
    </div>
  );
  return (
    <div ref={root} className="prz-subs">
      <section className="screen scan body prz-sub is-on">
        <ScanDefs /><ScanTop step={4} title="Scanare corp" onBack={() => {}} />
        <div className="body__stage is-small"><div className="body__frame"><img className="prz-amb" alt="" src={BODY} /><img className="prz-whole" alt="" src={BODY} /><Figure /><i className="body__corner" /><i className="body__corner" /><i className="body__corner" /><i className="body__corner" /></div></div>
        <h2 className="t-title scan__head">Acum tot corpul</h2>
        <p className="scan__lead">Din cap până în pantofi. Cine face poza?</p>
        <div className="actions">
          <span className="btn btn--primary body__opt">Mă fotografiază cineva<small>Camera din spate</small></span>
          <span className="btn btn--ghost body__opt">Singur, cu telefonul sprijinit<small>Camera din față</small></span>
          <span className="btn btn--text"><Ic name="photo" className="ic--sm" />Alege o poză din telefon</span>
        </div>
      </section>
      <section className="screen scan body prz-sub">
        <ScanDefs /><ScanTop step={4} title="Scanare corp" onBack={() => {}} />
        <div className="body__modes" role="radiogroup" aria-label="Cine face poza"><button type="button" tabIndex={-1} role="radio" aria-checked="false">Singur</button><button type="button" tabIndex={-1} role="radio" aria-checked="true" className="is-on">Mă ajută cineva</button></div>
        <div className="body__stage">{frame}</div>
        <ScanStrip text="Stai drept, cu tot corpul în cadru." canTap={false} onTap={() => {}} />
      </section>
      <section className="screen prz-sub">
        <Top p={0.75} />
        <h1 className="t-title rev__title">Se vede tot, până la încălțări?</h1>
        <div className="shot-card"><figure><img alt="" src={BODY} /></figure></div>
        <ul className="rev5">{FACES.map((u, k) => <li key={k}><img alt="" src={u} /></li>)}</ul>
        <div className="actions">
          <span className="btn btn--primary">Da, merg mai departe</span>
          <span className="btn btn--text"><Ic name="redo" className="ic--sm" />Refac poza întreagă</span>
        </div>
      </section>
    </div>
  );
}

/* ---------- 6. The template picker ---------- */
function SPicker({ reg, wall }: Ctx) {
  const root = useRef<HTMLDivElement>(null);
  const still = (name: string, k: number) => wall.find((w) => w.includes(name)) || wall[k % wall.length];
  const list = [
    { id: 'camp', title: TEMPLATE_NAMES[1], live: false, src: still('wall-04', 3) },
    { id: 'sala', title: TEMPLATE_NAMES[0], live: true, src: POSTER },
    { id: 'plaja', title: TEMPLATE_NAMES[2], live: false, src: still('wall-03', 2) },
  ];
  useEffect(() => {
    const r = root.current!, rail = r.querySelector('.rail') as HTMLElement, cards = [...r.querySelectorAll('.tpl')] as HTMLElement[];
    const hs = cards.map((b, k) => C.clip(b.querySelector('.clip')!, list[k].live
      ? { video: PREVIEW, poster: POSTER, badge: false }
      : { shots: [{ src: list[k].src, pos: '50% 30%' }], badge: false, frozen: 0.5, extra: `<span class="chip chip--glass clip__tag" aria-hidden="true">${C.icon('lock')}</span>` }));
    const centre = () => { const c = cards[1]; rail.scrollLeft = c.offsetLeft - (rail.clientWidth - c.offsetWidth) / 2; };
    let centred = false; addEventListener('resize', centre);
    const name = cards[1].querySelector('.tpl__name .ic'), btn = r.querySelector('.btn--primary');
    reg(6, (p) => { if (rail.clientWidth) centre(); put(cards[1], '.is-press', p >= 0.22 && p < 0.3); put(cards[1], '@aria-pressed', p >= 0.3); put(name, '.is-hidden', p < 0.3); press(btn, p, 0.72, 0.82); });
    return () => { hs.forEach((h) => h.stop()); removeEventListener('resize', centre); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reg]);
  return (
    <div ref={root}>
      <Top p={0.8} />
      <section className="screen picker is-on">
        <h1 className="t-title">Alege cum arată clipul tău</h1>
        <div className="rail-fit"><div className="rail">
          {list.map((t) => (
            <button type="button" tabIndex={-1} className="tpl" key={t.id} disabled={!t.live}>
              <figure className="clip" />
              <span className="tpl__name">{t.live && <Ic name="check" />}{t.title}</span>
              {!t.live && <span className="tpl__soon"><Ic name="lock" className="ic--sm" />În curând</span>}
            </button>
          ))}
        </div></div>
        <p className="picker__note"><Ic name="lock" className="ic--sm" />După ce pornești, clipul ales rămâne ales.</p>
        <div className="actions"><span className="btn btn--primary">Pornește clipul</span></div>
      </section>
    </div>
  );
}

/* ---------- 7. Generating ---------- */
const Mail = () => <svg className="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5.5" width="18" height="13" rx="2.5" /><path d="M4 7l8 6 8-6" /></svg>;
const Sms = () => <svg className="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5h16v10H9l-5 4v-14Z" /><path d="M8 10.5h.01M12 10.5h.01M16 10.5h.01" /></svg>;
function SWait({ reg }: Ctx) {
  const root = useRef<HTMLDivElement>(null), clipEl = useRef<HTMLElement>(null);
  useEffect(() => {
    const h = C.clip(clipEl.current!, { shots: [{ src: POSTER, pos: '50% 30%' }], badge: false, frozen: 0.5, extra: '<div class="wait__veil"></div><div class="wait__scan"></div>' });
    const r = root.current!, imgs = [...r.querySelectorAll('.wait__photos img')] as HTMLElement[], chips = r.querySelector('.prz-send');
    // aim the photos at the clip, as the product does (rects are on screen, so divide by the phone's scale)
    const aim = () => {
      const s = (r.closest('.prz-screen') as HTMLElement | null)?.getBoundingClientRect().width || 0;
      const k = s ? s / (r.closest('.prz-screen') as HTMLElement).offsetWidth : 1;
      const c = h.el.getBoundingClientRect();
      imgs.forEach((im) => { const m = im.getBoundingClientRect(); im.style.setProperty('--tx', `${(c.left + c.width / 2 - m.left - m.width / 2) / k}px`); im.style.setProperty('--ty', `${(c.top + c.height * 0.45 - m.top - m.height / 2) / k}px`); });
    };
    let aimed = false;
    reg(7, (p) => {
      if (!aimed && p > 0 && p < 1) { aim(); aimed = true; }
      const n = Math.floor(seg(p, 0.04, 0.4) * (imgs.length + 0.99));
      imgs.forEach((im, j) => put(im, '.is-in', j < n));
      const w = 0.95 * ease(seg(p, 0.4, 1));
      put(h.el, '--wipe', w.toFixed(4)); put(h.el, '--scan', p >= 0.4 ? 1 : 0);
      put(chips, '.is-hidden', p < 0.55);
    });
    return () => h.stop();
  }, [reg]);
  return (
    <div ref={root}>
      <Top p={1} />
      <section className="screen wait is-on">
        <h1 className="t-title">Lucrăm la clipul tău</h1>
        <div className="wait__stage">
          <figure className="clip wait__clip" ref={clipEl} />
          <div className="wait__photos" aria-hidden="true">{[...FACES, BODY].map((u, k) => <img key={k} alt="" style={{ '--k': k } as React.CSSProperties} src={u} />)}</div>
        </div>
        <p className="wait__line">Clipul se face în fundal. Poți închide pagina; te așteaptă aici.</p>
        <div className="wait__queue"><span className="chip chip--quiet" role="status"><Ic name="spark" /><span>{queueText(0)}</span></span></div>
        {/* presentation only: the product does not send by e-mail or SMS yet; these two chips are not wired to anything */}
        <div className="wait__queue prz-send is-hidden"><span className="chip chip--quiet"><Mail /><span>Pe e-mail</span></span><span className="chip chip--quiet"><Sms /><span>Prin SMS</span></span></div>
      </section>
    </div>
  );
}

/* ---------- 8. The clip, on the phone and then on the whole page ---------- */
function Player() {
  const v = useRef<HTMLVideoElement>(null), v2 = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(true), [muted, setMuted] = useState(true);
  useEffect(() => { if (v.current) v.current.muted = muted; }, [muted]);
  const all = () => [v.current!, v2.current!];
  const toggle = () => { const p = v.current!.paused; all().forEach((e) => { if (p) void e.play(); else e.pause(); }); };
  // the same phone frame as the earlier scenes, one per clip
  const clip = (r: React.RefObject<HTMLVideoElement | null>, src: string, poster: string, name: string, first: boolean) => (
    <figure className="prz-player__clip">
      <div className="prz-phone"><div className="prz-glass">
        <video ref={r} className="prz-video" src={src} poster={poster} muted={first ? muted : true} playsInline preload="auto"
          onPlay={first ? () => setPaused(false) : undefined} onPause={first ? () => setPaused(true) : undefined} onClick={toggle} aria-label={`Clipul de exemplu ${name}, făcut cu AI`} />
        <AiMark className="prz-player__mark" />
      </div></div>
      <figcaption className="prz-player__cap">{name}</figcaption>
    </figure>
  );
  return (
    <div className="prz-player">
      <div className="prz-player__pair">
        {clip(v, SAMPLE, POSTER, 'La Hackstage', true)}
        {clip(v2, SAMPLE2, POSTER2, 'La festival', false)}
      </div>
      <div className="prz-player__ui">
        <p className="prz-player__ai"><AiMark className="ai-mark--inline" />Clip făcut cu AI.</p>
        <div className="prz-player__ctl">
          <button type="button" className="prz-round" onClick={toggle} aria-label={paused ? 'Pornește' : 'Pauză'}><Ic name={paused ? 'play' : 'pause'} /></button>
          <button type="button" className="prz-round" onClick={() => setMuted((m) => !m)} aria-label={muted ? 'Pornește sunetul' : 'Oprește sunetul'}>
            <svg className="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4v-5Z" />{muted ? <path d="M16 9.5l5 5M21 9.5l-5 5" /> : <path d="M16 9a4.5 4.5 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" />}</svg>
          </button>
          <button type="button" className="prz-round" onClick={() => all().forEach((e) => { e.currentTime = 0; void e.play(); })} aria-label="Încă o dată"><Ic name="redo" /></button>
        </div>
        <div className="prz-player__end">
          <a className="btn btn--primary" href="/b/">Creează amintire</a>
          <a className="btn btn--ghost" href="mailto:support@senurpro.com">Scrie-ne</a>
        </div>
      </div>
    </div>
  );
}

/* ---------- 0. The landing's hero ---------- */
function Hero() {
  const aiId = useId();
  const vid = useRef<HTMLVideoElement>(null);
  useEffect(() => { vid.current!.src = matchMedia('(min-width: 720px)').matches ? HERO.wide : HERO.phone; }, []);
  return (
    <div className="prz-hero" data-clear="">
      <img className="prz-hero__amb" alt="" aria-hidden="true" src={HERO.poster} />
      <div className="prz-hero__media"><video ref={vid} className="prz-hero__video" poster={HERO.poster} muted loop playsInline autoPlay preload="auto" aria-hidden="true" /><AiMark className="prz-hero__mark" /></div>
      <div className="prz-lights" aria-hidden="true"><i /><i /><i /></div>
      <div className="prz-hero__copy">
        <h1 className="t-title prz-hero__say">
          <span className="vh">Ai fost acolo. Vibe-ul trece. Creează amintirea care rămâne.</span>
          <span className="prz-hero__big" aria-hidden="true"><span><span className="prz-ai"><span className="prz-ai__star" dangerouslySetInnerHTML={{ __html: C.aiMarkSvg('przai' + aiId.replace(/[^a-zA-Z0-9_-]/g, '')) }} /><span className="prz-ai__l">AI</span></span> fost acolo. Vibe-ul trece.</span><span>Creează amintirea care rămâne.</span></span>
        </h1>
        <span className="btn btn--primary prz-hero__btn">Generează povestea<i className="prz-ripple" /></span>
      </div>
    </div>
  );
}

const SCREENS = [null, SScan, SConsent, SFace, SFaceReview, SBody, SPicker, SWait] as const;

export default function Prezentare({ wall }: { wall: string[] }) {
  const [mode, setMode] = useState<'stage' | 'list' | null>(null);
  useEffect(() => { setMode(matchMedia('(prefers-reduced-motion: reduce)').matches ? 'list' : 'stage'); }, []);
  if (!mode) return <main className="prz" />;
  return mode === 'list' ? <List wall={wall} /> : <Stage wall={wall} />;
}

// One frame of the phone: the glass and, inside it, the product's screen at its own size (390 x 844 on a wide screen, scaled).
function Phone({ children, glass }: { children: React.ReactNode; glass?: React.RefObject<HTMLDivElement | null> }) {
  return (
    <div className="prz-phone" data-occlude=""><div className="prz-glass" ref={glass}><div className="prz-screen">{children}</div></div></div>
  );
}
// the phone screen's logical size and scale: wide screens show a 390 x 844 phone scaled into the frame; a phone shows its own size
function fit(glass: HTMLElement | null) {
  if (!glass) return;
  const w = glass.clientWidth, h = glass.clientHeight, wide = innerWidth > 720;
  const s = wide ? h / 844 : 1;
  const scr = glass.firstElementChild as HTMLElement;
  scr.style.setProperty('--lw', `${wide ? 390 : w}px`); scr.style.setProperty('--lh', `${wide ? 844 : h}px`);
  scr.style.transform = s === 1 ? '' : `scale(${s})`;
}

function Stage({ wall }: { wall: string[] }) {
  const ups = useRef<Upd[]>([]);
  const reg = useRef<Reg>((k, f) => { ups.current[k] = f; }).current;
  const sec = useRef<HTMLElement>(null), stage = useRef<HTMLDivElement>(null), slot = useRef<HTMLDivElement>(null), phone = useRef<HTMLDivElement>(null);
  const glass = useRef<HTMLDivElement>(null), film = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const st = stage.current!, sc = sec.current!, ph = phone.current!, gl = glass.current!, fo = film.current!;
    const scrs = [...st.querySelectorAll('.prz-scr')] as HTMLElement[], caps = [...st.querySelectorAll('.prz-cap')] as HTMLElement[];
    const hero = st.querySelector('.prz-hero') as HTMLElement, btn = st.querySelector('.prz-hero__btn') as HTMLElement, ripple = st.querySelector('.prz-ripple') as HTMLElement;
    const heroVid = hero.querySelector('video') as HTMLVideoElement, rail = st.querySelector('.prz-rail') as HTMLElement, videos = [...fo.querySelectorAll('video')] as HTMLVideoElement[];
    const conf = new C.Confetti(canvas.current!, { root: st });
    let geo = { unit: 1, top: 0, W: 0, H: 0, ph: { x: 0, y: 0, w: 1, h: 1 }, gl: { x: 0, y: 0, w: 1, h: 1, r: 40 }, bt: { x: 0, y: 0, w: 1, h: 1 } };
    const starts: number[] = [];
    const measure = () => {
      fit(gl);
      const W = st.clientWidth, H = st.clientHeight, s = slot.current!.getBoundingClientRect(), b = btn.getBoundingClientRect(), sr = st.getBoundingClientRect();
      const gx = s.left - sr.left + ph.clientLeft + gl.offsetLeft, gy = s.top - sr.top + gl.offsetTop;
      geo = {
        unit: (sc.offsetHeight - H) / SUM, top: sc.offsetTop, W, H,
        ph: { x: s.left - sr.left, y: s.top - sr.top, w: s.width, h: s.height },
        gl: { x: gx, y: gy, w: gl.offsetWidth, h: gl.offsetHeight, r: parseFloat(getComputedStyle(gl).borderTopLeftRadius) || 0 },
        bt: { x: b.left - sr.left, y: b.top - sr.top, w: b.width, h: b.height },
      };
      let acc = 0; SCENES.forEach((x, k) => { starts[k] = acc; acc += x.len; });
    };
    let lastK = -1, lastY = -1, prev0 = 0, prev8 = 0, raf = 0;
    const where = (y: number) => {
      const u = (y - geo.top) / geo.unit;
      let k = 0; while (k < SCENES.length - 1 && u >= starts[k + 1]) k++;
      return { k, p: cl((u - starts[k]) / SCENES[k].len) };
    };
    const frame = () => {
      raf = 0;
      const y = scrollY; if (y === lastY) return; lastY = y;
      const { k, p } = where(y);
      if (k !== lastK) {
        lastK = k; st.dataset.k = String(k);
        scrs.forEach((s) => put(s, '.is-on', Number(s.dataset.k) === k || (k === 0 && s.dataset.k === '1') || (k === 8 && s.dataset.k === '7')));
        caps.forEach((c, j) => put(c, '.is-on', j === k && k > 0));
        if (k === 0) heroVid.play().catch(() => {}); else heroVid.pause();
        videos.forEach((v) => { if (k === 8) v.play().catch(() => {}); else v.pause(); });
      }
      // every scene from its own clamped progress, so a jump or a scroll back always lands in the right state
      // the caption arrives with the scroll, not on a timer
      put(caps[k], 'opacity', k > 0 ? ease(seg(p, 0, 0.08)).toFixed(3) : 0); put(caps[k], 'transform', k > 0 ? `translateY(${((1 - ease(seg(p, 0, 0.08))) * 14).toFixed(1)}px)` : '');
      for (let j = 1; j <= 7; j++) ups.current[j]?.(j < k ? 1 : j > k ? 0 : p);
      const total = cl(((y - geo.top) / geo.unit - starts[1]) / (SUM - starts[1]));
      put(rail, '--f', total.toFixed(4)); put(rail, '.is-hidden', k === 0);
      rail.querySelectorAll('li').forEach((li, j) => put(li, '.is-on', k >= j + 1));

      // 0: the hero, the tap, the phone growing out of the button
      const p0 = k === 0 ? p : 1;
      put(ripple, '--r', ease(seg(p0, 0.3, 0.5)).toFixed(3)); put(ripple, 'opacity', p0 > 0.3 && p0 < 0.5 ? (1 - seg(p0, 0.3, 0.5)).toFixed(2) : 0);
      put(btn, '.is-press', p0 >= 0.3 && p0 < 0.38);
      if (prev0 < 0.32 && p0 >= 0.32) { const b = geo.bt; conf.burst(b.x + b.w / 2, b.y + b.h / 2, 30); }
      prev0 = p0;
      const g = ease(seg(p0, 0.38, 0.95)), P = geo.ph, B = geo.bt;
      const sx = lerp(B.w / P.w, 1, g), sy = lerp(B.h / P.h, 1, g);
      const tx = lerp(B.x + B.w / 2 - (P.x + P.w / 2), 0, g), ty = lerp(B.y + B.h / 2 - (P.y + P.h / 2), 0, g);
      // 8: the phone with the first clip gives way to the two phones side by side
      const p8 = k === 8 ? p : 0, e8 = seg(p8, 0.25, 0.5);
      put(ph, 'transform', g >= 1 ? '' : `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`);
      put(ph, 'opacity', (seg(p0, 0.38, 0.5) * (1 - e8)).toFixed(3));
      put(hero, 'opacity', (1 - seg(p0, 0.45, 0.85)).toFixed(3)); put(hero, '.is-gone', p0 >= 0.85);
      put(st, '.is-film', k === 8 && p8 >= 0.3);
      put(fo, 'opacity', e8.toFixed(3)); put(fo, '.is-hidden', k !== 8);
      // the clip plays clean: the page confetti fades out as it grows and comes back on the way up
      put(canvas.current, 'opacity', (1 - seg(p8, 0.18, 0.3)).toFixed(3));
      prev8 = p8;
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(frame); };
    const onResize = () => { measure(); lastY = -1; onScroll(); };
    measure();
    const q = Number(new URLSearchParams(location.search).get('scena'));
    if (q >= 0 && q < SCENES.length && location.search.includes('scena')) scrollTo({ top: Math.round(geo.top + (starts[q] + SCENES[q].rest * SCENES[q].len) * geo.unit), behavior: 'instant' });
    lastY = -1; frame();
    addEventListener('scroll', onScroll, { passive: true }); addEventListener('resize', onResize);

    // keys: one scene per press; the scroll is eased there, so the scene plays out on its way
    let tween = 0;
    const goTo = (y: number) => {
      cancelAnimationFrame(tween);
      const y0 = scrollY, d = y - y0, ms = Math.max(500, Math.min(2400, (Math.abs(d) / innerHeight) * 750)), t0 = performance.now();
      const step = (t: number) => { const f = cl((t - t0) / ms); scrollTo({ top: y0 + d * (f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2), behavior: 'instant' }); if (f < 1) tween = requestAnimationFrame(step); };
      tween = requestAnimationFrame(step);
    };
    const restY = (k: number) => geo.top + (starts[k] + SCENES[k].rest * SCENES[k].len) * geo.unit;
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && e.target.closest('button, a, input')) return;
      const fwd = ['ArrowDown', 'ArrowRight', 'PageDown'].includes(e.key) || (e.key === ' ' && !e.shiftKey);
      const back = ['ArrowUp', 'ArrowLeft', 'PageUp'].includes(e.key) || (e.key === ' ' && e.shiftKey);
      if (!fwd && !back) return;
      e.preventDefault();
      const { k } = where(scrollY), at = restY(k), near = Math.abs(scrollY - at) < 8;
      if (fwd) goTo(scrollY < at - 8 ? at : restY(Math.min(SCENES.length - 1, k + 1)));
      else goTo(scrollY > at + 8 && !near ? at : restY(Math.max(0, k - 1)));
    };
    const stop = () => cancelAnimationFrame(tween);
    addEventListener('keydown', onKey); addEventListener('wheel', stop, { passive: true }); addEventListener('touchstart', stop, { passive: true });
    return () => {
      conf.destroy(); cancelAnimationFrame(raf); cancelAnimationFrame(tween);
      removeEventListener('scroll', onScroll); removeEventListener('resize', onResize); removeEventListener('keydown', onKey);
      removeEventListener('wheel', stop); removeEventListener('touchstart', stop);
    };
  }, [reg]);

  return (
    <main className="prz">
      <canvas className="confetti" ref={canvas} aria-hidden="true" />
      <section className="prz-track" ref={sec} style={{ height: `calc(${SUM}svh + 100svh)` }} aria-label="Prezentarea Confetto">
        <div className="prz-stage" ref={stage} data-k="0">
          <Hero />
          <div className="prz-caps" data-clear="">
            {SCENES.map((s, k) => (
              <div key={k} className="prz-cap">
                {k > 0 && k < 8 && <p className="prz-cap__n">{String(k).padStart(2, '0')}</p>}
                <h2 className="t-title prz-cap__t">{s.title}</h2>
                {s.line && <p className="prz-cap__l">{s.line}</p>}
              </div>
            ))}
          </div>
          <div className="prz-slot" ref={slot}>
            <div ref={phone} className="prz-phone-wrap">
              <Phone glass={glass}>
                {SCREENS.map((S, k) => S && <div key={k} className="prz-scr" data-k={k}><S reg={reg} wall={wall} /></div>)}
              </Phone>
            </div>
          </div>
          <div className="prz-film is-hidden" ref={film}><Player /></div>
          <ol className="prz-rail is-hidden" aria-hidden="true">{SCENES.slice(1).map((_, j) => <li key={j} />)}</ol>
        </div>
      </section>
    </main>
  );
}

// Reduced motion: the nine screens, one under the other, each in its finished state. Nothing moves by itself.
function List({ wall }: { wall: string[] }) {
  const ups = useRef<Upd[]>([]);
  const reg = useRef<Reg>((k, f) => { ups.current[k] = f; }).current;
  const glasses = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(() => {
    const all = () => { glasses.current.forEach((g) => fit(g)); ups.current.forEach((f, k) => f?.(SCENES[k].rest)); };
    all(); addEventListener('resize', all);
    return () => removeEventListener('resize', all);
  }, []);
  return (
    <main className="prz prz--list">
      <Hero />
      {SCENES.map((s, k) => {
        const S = SCREENS[k];
        return k === 0 ? null : (
          <section key={k} className="prz-item">
            <div className="prz-cap is-on">
              {k < 8 && <p className="prz-cap__n">{String(k).padStart(2, '0')}</p>}
              <h2 className="t-title prz-cap__t">{s.title}</h2>
              {s.line && <p className="prz-cap__l">{s.line}</p>}
            </div>
            {S ? (
              <div className="prz-phone-wrap">
                <div className="prz-phone"><div className="prz-glass" ref={(el) => { glasses.current[k] = el; }}><div className="prz-screen"><div className="prz-scr is-on" data-k={k}><S reg={reg} wall={wall} /></div></div></div></div>
              </div>
            ) : <div className="prz-film prz-film--list"><Player /></div>}
          </section>
        );
      })}
    </main>
  );
}
