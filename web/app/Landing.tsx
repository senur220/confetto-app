'use client';
// Landing v2, the owner's mix (12 Dec): the new hero, steps and organisers; the old page-wide confetti and stage light,
// wall, trust lines and close; a contact sheet behind every "Scrie-ne".
import { useEffect, useRef, useState } from 'react';
import { Ic } from '../components/Ic';
import { AiMark } from '../components/AiMark';
import * as C from '../lib/confetto';
import type { Media } from '../lib/media';
import { ringPhoto } from './landingFace';

// The landing has no ticket code: the button opens /b/, where the ticket's QR code is scanned or its code typed.
const FLOW = '/b/';
const CTA = 'Creează amintire';
// The owner's clip (12 Dec). Phones get the lighter 540 px file.
const HERO = { wide: '/landing/hero.mp4', phone: '/landing/hero-m.mp4', poster: '/landing/hero.jpg' };
const face = (pose: string) => `/landing/face-${pose}.jpg`;
const MAIL = 'support@senurpro.com';
const ORG_MSG = 'Organizez un eveniment și vreau Confetto pentru public.';

/* The stills: the kind of event each one shows, and two tight crops [origin, zoom] that stand for other shots of it. */
const STILLS: Record<string, { kind: string; a: [string, number]; b: [string, number] }> = {
  '01': { kind: 'Concert în sală', a: ['20% 15%', 3.0], b: ['8% 52%', 3.0] },
  '02': { kind: 'Lângă scenă', a: ['62% 12%', 2.8], b: ['20% 14%', 2.6] },
  '03': { kind: 'Festival pe plajă', a: ['84% 20%', 3.4], b: ['4% 45%', 3.0] },
  '04': { kind: 'Festival în deșert', a: ['92% 42%', 3.4], b: ['10% 46%', 3.2] },
  '05': { kind: 'Festival de noapte', a: ['52% 26%', 3.0], b: ['60% 4%', 2.6] },
  '06': { kind: 'Concert în parc', a: ['4% 38%', 3.4], b: ['85% 10%', 2.8] },
  '07': { kind: 'Pe stadion', a: ['92% 44%', 3.0], b: ['6% 40%', 3.2] },
  '08': { kind: 'Festival în pădure', a: ['90% 38%', 3.4], b: ['6% 28%', 3.2] },
  '09': { kind: 'Rock în club', a: ['68% 27%', 3.6], b: ['12% 32%', 3.0] },
  '10': { kind: 'Iarna, în piață', a: ['88% 28%', 3.4], b: ['12% 12%', 2.8] },
  '11': { kind: 'Apus pe plajă', a: ['8% 46%', 3.2], b: ['20% 10%', 2.6] },
};
// Wall columns and the closing fan, ordered so neighbours never share a setting or a colour of light.
const WALL = [['05', '07', '04'], ['08', '03', '09'], ['02', '10', '11'], ['01', '06'], ['09', '04', '02'], ['11', '05', '07']];
const FAN = ['04', '05', '03', '08', '10'];
const ORG = ['11', '05', '02', '01'];
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const css = (o: Record<string, string | number>) => o as React.CSSProperties;
const Lights = ({ faint }: { faint?: boolean }) => <div className={`lights${faint ? ' lights--faint' : ''}`} aria-hidden="true"><i /><i /><i /></div>;

export default function Landing({ media: m }: { media: Media }) {
  const root = useRef<HTMLDivElement>(null);
  const dlg = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [sent, setSent] = useState(false);
  // whatever file wall-NN is now (.webp, .jpg); else the NNth still
  const wallSrc = (id: string) => m.wall.find((f) => f.includes(`wall-${id}.`)) || m.wall[(parseInt(id, 10) - 1) % m.wall.length];
  // A clip cut from one still: the event (a tight crop on its stage), the whole picture, the event again.
  // soft: the close shots framed wider, so a large clip stays sharp (the steps' phone, the organisers' clip).
  const programme = (id: string, soft = false): C.Shot[] => {
    const src = wallSrc(id), s = STILLS[id], z = (k: number) => (soft ? 1 + (k - 1) * 0.3 : k);
    return [{ src, zoom: z(s.a[1]), origin: s.a[0] }, { src }, { src, zoom: z(s.b[1]), origin: s.b[0] }];
  };

  /* The contact sheet. From the organisers' list the message starts written. */
  const openContact = (e: React.MouseEvent<HTMLButtonElement>, fromOrg: boolean) => {
    opener.current = e.currentTarget;
    const d = dlg.current!, form = d.querySelector('form')!, msg = form.elements.namedItem('message') as HTMLTextAreaElement;
    if (sent) { form.reset(); setSent(false); }
    if (fromOrg && !msg.value.trim()) msg.value = ORG_MSG;
    d.showModal();
  };
  const send = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget), v = (k: string) => String(f.get(k) || '').trim();
    const body = `Nume: ${v('name')}\nTelefon: ${v('phone') || '-'}\nE-mail: ${v('email')}\n\nMesaj:\n${v('message')}`;
    // shortcut: mailto needs a mail app on the device, upgrade to a server send when a mail service is approved
    const a = document.createElement('a');
    a.href = `mailto:${MAIL}?subject=${encodeURIComponent(`Confetto: mesaj de la ${v('name')}`)}&body=${encodeURIComponent(body)}`;
    a.click();
    setSent(true);
  };

  useEffect(() => {
    const r = root.current!;
    const $ = <T extends Element = HTMLElement>(s: string) => r.querySelector(s) as T;
    const $$ = (s: string) => [...r.querySelectorAll<HTMLElement>(s)];
    const offs: (() => void)[] = [];
    let dead = false;
    const STILL = C.still();
    const qs = new URLSearchParams(location.search);
    const pas = /^pas-([123])$/.exec(qs.get('at') || ''); // a link to one step
    const at = pas ? 'pasi' : qs.get('at') || location.hash.slice(1); // open the page at a section

    /* Hero: the clip plays while the hero is on screen. Still version: it stays on its poster. */
    if (!STILL) {
      const video = $<HTMLVideoElement>('.hero__video');
      video.muted = true;
      // the clip waits for the page to load and go idle, so the poster, fonts and code come first
      const start = () => { if (dead) return; video.src = matchMedia('(min-width: 720px)').matches ? HERO.wide : HERO.phone; offs.push(C.whileVisible($('#hero'), (v) => { if (v) video.play().catch(() => {}); else video.pause(); })); };
      const idle = () => ('requestIdleCallback' in window ? requestIdleCallback(start, { timeout: 1500 }) : setTimeout(start, 200));
      if (document.readyState === 'complete') idle(); else addEventListener('load', idle, { once: true });
    }

    /* The page's confetti: three depths over the whole page. Pieces fade out over words and buttons and pass behind clips. */
    const conf = new C.Confetti($<HTMLCanvasElement>('#confetti'), { root: r });
    offs.push(() => conf.destroy(), C.tapBursts(conf));

    /* How it works: the phone's three screens. The second is the capture screen in small. */
    const how = $('#pasi'), pin = $('.how__pin'), howRing = $('#howRing'), howPhoto = ringPhoto($('#howPhoto'), face);
    C.qr($<SVGSVGElement>('#qr'));
    offs.push(C.clip($('#howClip'), { shots: programme('07', true) }).stop);
    C.ring(howRing.querySelector('g')!);
    howPhoto.mesh.seeking(0);
    // A window too short to hold the pinned stage gets the plain list (.how--flat), so no step is ever out of reach.
    const fitSteps = () => { how.classList.remove('how--flat'); how.classList.toggle('how--flat', pin.scrollHeight > pin.clientHeight + 1); };

    /* For organisers: one clip per line, in the same pinned frame */
    const gets = $$('.get'), orgClips = $$('.org__clip');
    ORG.forEach((id, i) => offs.push(C.clip(orgClips[i], { shots: programme(id, true), start: 0.3 }).stop));

    /* Close: a hand of five clips from five kinds of event; the middle one plays */
    [...$('#fan').children].forEach((el, k) => offs.push(C.clip(el as HTMLElement, k === 2
      ? { shots: programme(FAN[k]), start: 0.3 }
      : { shots: [{ src: wallSrc(FAN[k]) }], frozen: 0.5 }).stop));

    /* What the scroll moves: the top bar, the phone through its three steps, the organisers' pinned clip */
    const heroActions = $('.hero__actions');
    let pose = 0;
    const onScroll = () => {
      r.classList.toggle('is-scrolled', scrollY > 40);
      r.classList.toggle('is-past-hero', heroActions.getBoundingClientRect().bottom < 60);

      if (how.classList.contains('how--flat')) { if (how.dataset.step !== '2') how.dataset.step = '2'; }
      else {
        const span = how.offsetHeight - innerHeight, prog = span > 0 ? clamp(-how.getBoundingClientRect().top / span) * 3 : 0;
        const step = Math.min(2, Math.floor(prog)), local = Math.min(1, prog - step);
        if (how.dataset.step !== String(step)) how.dataset.step = String(step);
        // inside a step the scroll does the work too: the line reads the ticket, the ring's three arcs fill
        if (!STILL && step === 0) how.style.setProperty('--read', local.toFixed(3));
        if (!STILL && step === 1) {
          const k = Math.min(2, Math.floor(local * 3));
          if (k !== pose) { pose = k; howPhoto.show(k, true); }
          [0, 1, 2].forEach((j) => howRing.style.setProperty(`--f${j + 1}`, (j < k ? 1 : j === k ? clamp((local * 3 - k) * 1.4) : 0).toFixed(3)));
        }
      }

      let on = 0;
      gets.forEach((el, i) => { if (el.getBoundingClientRect().top < innerHeight * 0.55) on = i; });
      gets.forEach((el, i) => el.classList.toggle('is-on', i === on));
      orgClips.forEach((el, i) => el.classList.toggle('is-on', i === on));
    };
    const onResize = () => { fitSteps(); onScroll(); };
    addEventListener('scroll', onScroll, { passive: true }); addEventListener('resize', onResize);
    offs.push(() => { removeEventListener('scroll', onScroll); removeEventListener('resize', onResize); });
    document.fonts.ready.then(() => { if (!dead) onResize(); }); onResize();

    const scrollToY = (top: number, smooth?: boolean) => scrollTo({ top, behavior: smooth && !STILL ? 'smooth' : 'auto' });
    const topOf = (el: Element) => el.getBoundingClientRect().top + scrollY;
    // Links inside the page scroll smoothly and leave the address as it is.
    r.querySelectorAll<HTMLAnchorElement>('a[href^="#"]').forEach((a) => (a.onclick = (e) => {
      const target = document.getElementById(a.getAttribute('href')!.slice(1));
      if (!target) return;
      e.preventDefault(); scrollToY(target.id === 'hero' ? 0 : topOf(target), true);
    }));
    // ?at=<section id> opens the page on that section; ?at=pas-2 opens the steps with the phone on step 2
    if (qs.get('at') && document.getElementById(at)) {
      const jump = () => scrollToY(topOf(document.getElementById(at)!) + (pas ? Math.max(0, how.offsetHeight - innerHeight) * ((+pas[1] - 1) / 3 + 1 / 6) : 0));
      jump(); addEventListener('load', jump);
      offs.push(() => removeEventListener('load', jump));
    }

    /* Things that answer the scroll once */
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('is-seen'); io.unobserve(e.target); } }), { threshold: 0.2 });
    r.querySelectorAll('[data-seen]').forEach((el) => (STILL ? el.classList.add('is-seen') : io.observe(el)));
    offs.push(() => io.disconnect());

    return () => { dead = true; offs.forEach((f) => f()); };
  }, [m]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="landing" ref={root}>
      {/* without scripts nothing waits to be revealed */}
      <noscript dangerouslySetInnerHTML={{ __html: '<style>.landing .get:not(.is-seen), .landing .vows:not(.is-seen) .vow { opacity: 1; transform: none; scale: 1; }</style>' }} />
      <canvas className="confetti" id="confetti" aria-hidden="true" />

      <header className="top">
        <a className="wordmark" href="#hero">Confetto</a>
        <a className="btn btn--primary top__btn" href={FLOW}>{CTA}</a>
      </header>

      <main>
        {/* 1. The clip as the background art, the line that sells it, what Confetto is, and the two ways in */}
        <section className="hero" id="hero">
          <img className="hero__ambient" alt="" aria-hidden="true" src={HERO.poster} fetchPriority="high" />
          <div className="hero__media" role="img" aria-label="Un clip Confetto, generat cu AI.">
            <video className="hero__video" muted loop playsInline preload="none" poster={HERO.poster} aria-hidden="true" />
            <AiMark className="hero__mark" />
          </div>
          <Lights />
          <div className="hero__scrim" aria-hidden="true" />
          <div className="hero__copy">
            <h1 className="hero__say"><span>Ai fost acolo.</span> <span>Acum se și vede.</span></h1>
            <p className="sub hero__sub">Confetto face pentru fiecare om din public un clip scurt și personal, de la festival, concert sau orice alt eveniment. <b>Gata de dat mai departe în câteva minute.</b></p>
            <div className="hero__actions">
              <a className="btn btn--primary" href={FLOW}>{CTA}</a>
              <a className="btn btn--ghost" href="#organizatori">Sunt organizator</a>
            </div>
          </div>
        </section>

        {/* 2. How it works: one phone, three steps, moved by the scroll */}
        <section className="how" id="pasi" data-step="0">
          <div className="how__pin">
            <div className="how__head">
              <p className="label">Cum funcționează</p>
              <h2 className="t-title"><span className="nb">Trei pași, direct</span> <span className="nb">de pe telefon.</span></h2>
            </div>
            <div className="how__stage">
              <div className="how__phone" aria-hidden="true">
                <div className="how__screen"><img className="how__cam" alt="" loading="lazy" decoding="async" src={wallSrc('06')} /><div className="ticket how__ticket"><span>Bilet <span className="num">CF-7K2M</span></span><svg id="qr" /></div></div>
                <div className="how__screen how__face">
                  <div className="ring" id="howRing" style={css({ '--f1': 1, '--f2': 0.55, '--f3': 0 })}>
                    <svg viewBox="0 0 100 100"><g /></svg>
                    <div className="ring__face"><div className="ring__photo" id="howPhoto" /></div>
                  </div>
                  <p className="display how__say">Perfect, stai așa.</p>
                </div>
                <div className="how__screen"><figure className="clip" id="howClip" /></div>
              </div>
              <div className="how__count" aria-hidden="true" data-clear=""><span>01</span><span>02</span><span>03</span></div>
              <ol className="how__steps">
                <li className="how__step"><h3 className="display">Scanezi biletul</h3><p className="sub">Codul QR de pe bilet deschide totul. Nu instalezi nimic.</p></li>
                <li className="how__step"><h3 className="display">Îți faci pozele</h3><p className="sub">Camera te ghidează pas cu pas.</p></li>
                <li className="how__step"><h3 className="display">Primești clipul</h3><p className="sub">În câteva minute, pe un link doar al tău.</p></li>
              </ol>
            </div>
          </div>
        </section>

        {/* 3. Where it fits: every place we have, drifting in columns */}
        <section className="where" id="unde">
          <h2 className="t-title where__title"><span className="nb">Fiecare eveniment,</span> <span className="nb">cu clipul lui.</span></h2>
          <p className="t-sub where__sub">Festival, concert, conferință sau petrecere de firmă.</p>
          <p className="where__more">Șablonul se face pe locul și pe atmosfera evenimentului.</p>
          <div className="wall__grid" id="wall" aria-label="Clipuri generate cu AI, de la multe feluri de evenimente: festivaluri pe plajă, în pădure și în deșert, concerte în sală, în parc și pe stadion" role="img">
            {WALL.map((ids, c) => {
              const tiles = (half: number) => ids.map((id) => (
                <figure className="wall__tile" key={`${half}-${id}`}><img alt="" loading="lazy" src={wallSrc(id)} /><AiMark /><figcaption data-clear="">{STILLS[id].kind}</figcaption></figure>
              ));
              return <div className="wall__col" key={c}><div className="wall__track" style={css({ '--d': `${40 + c * 7}s` })}>{tiles(0)}{tiles(1)}</div></div>;
            })}
          </div>
        </section>

        {/* 4. For organisers */}
        <section className="org" id="organizatori">
          <Lights faint />
          <div className="org__head">
            <p className="label">Pentru organizatori</p>
            <h2 className="t-title">Publicul tău devine cea mai bună reclamă.</h2>
          </div>
          <div className="org__body">
            <div className="org__list">
              <ol className="gets">
                <li className="get" data-seen=""><h3 className="display get__name">Amintiri care circulă</h3><p className="sub">Fiecare invitat pleacă cu un clip pe care chiar vrea <span className="nb">să-l</span> posteze. <b>Evenimentul tău e în el.</b></p></li>
                <li className="get" data-seen=""><h3 className="display get__name">Făcut pe evenimentul tău</h3><p className="sub">Scena, culorile și momentele tale, în șabloane făcute special.</p></li>
                <li className="get" data-seen=""><h3 className="display get__name">Fără aplicații, fără cozi</h3><p className="sub">Merge din browser, cu biletul pe care invitatul îl are deja.</p></li>
                <li className="get" data-seen=""><h3 className="display get__name">Controlul rămâne la tine</h3><p className="sub">Vezi ce se generează, aprobi clipurile și oprești oricând.</p></li>
              </ol>
              <button className="btn btn--primary org__btn" type="button" onClick={(e) => openContact(e, true)}>Scrie-ne</button>
            </div>
            <div className="org__media" aria-hidden="true">
              {ORG.map((id, i) => <figure className={`clip org__clip${i ? '' : ' is-on'}`} key={id} />)}
            </div>
          </div>
        </section>

        {/* 5. Trust */}
        <section className="trust" id="incredere">
          <h2 className="t-title"><span className="nb">Pozele tale</span> <span className="nb">rămân ale tale.</span></h2>
          <ul className="vows t-sub" data-seen="">
            <li className="vow" style={css({ '--i': 0 })}><Ic name="check" /><span data-clear="">Nimic fără acordul tău.</span></li>
            <li className="vow" style={css({ '--i': 1 })}><Ic name="trash" /><span data-clear="">Ștergem pozele imediat ce clipul e gata.</span></li>
            <li className="vow" style={css({ '--i': 2 })}><Ic name="clock" /><span data-clear="">Clipul stă pe link 7 zile, apoi dispare.</span></li>
            <li className="vow" style={css({ '--i': 3 })}><Ic name="eye" /><span data-clear="">Fiecare clip poartă <span className="nb">marcajul <AiMark />.</span></span></li>
          </ul>
        </section>

        {/* 6. The two ways in again */}
        <section className="close" id="contact">
          <Lights faint />
          <div className="fan" id="fan" data-seen="" aria-hidden="true">
            {[-2, -1, 0, 1, 2].map((i) => <figure className="clip fan__card" key={i} style={css({ '--i': i })} />)}
          </div>
          <div className="close__floor" aria-hidden="true" />
          <h2 className="t-title">Următorul clip poate fi de la evenimentul tău.</h2>
          <div className="ways">
            <a className="btn btn--primary" href={FLOW}>{CTA}</a>
            <button className="btn btn--ghost" type="button" onClick={(e) => openContact(e, false)}>Scrie-ne</button>
          </div>
        </section>
      </main>
      <footer className="foot">
        <a className="wordmark" href="#hero">Confetto</a>
        <p className="t-small dim">Făcut de echipa SENUR la HACKSTAGE 2026, cu AI.</p>
      </footer>

      {/* The contact sheet: Esc, the X or a tap outside closes it; focus goes back to the button that opened it. */}
      <dialog className="contact" ref={dlg} aria-labelledby="contactTitle"
        onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}
        onClose={() => opener.current?.focus()}>
        <div className="contact__in">
          <button className="contact__x" type="button" aria-label="Închide" onClick={() => dlg.current?.close()}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
          <h2 className="display contact__title" id="contactTitle">Scrie-ne</h2>
          <p className="sub">Răspundem pe e-mail, de obicei în aceeași zi.</p>
          <form className="contact__form" onSubmit={send} hidden={sent}>
            <div className="field"><label htmlFor="cName">Nume</label><input id="cName" name="name" autoComplete="name" required /></div>
            <div className="field"><label htmlFor="cPhone">Telefon</label><input id="cPhone" name="phone" type="tel" autoComplete="tel" /></div>
            <div className="field"><label htmlFor="cEmail">E-mail</label><input id="cEmail" name="email" type="email" autoComplete="email" required /></div>
            <div className="field"><label htmlFor="cMsg">Mesaj</label><textarea id="cMsg" name="message" rows={4} required /></div>
            <button className="btn btn--primary" type="submit">Trimite mesajul</button>
            <p className="t-small dim">Se deschide aplicația ta de e-mail, cu mesajul gata scris. Sau scrie direct la {MAIL}.</p>
          </form>
          {sent && <p className="contact__done" role="status">Gata. Trimite e-mailul din aplicația care s-a deschis.</p>}
        </div>
      </dialog>
    </div>
  );
}
