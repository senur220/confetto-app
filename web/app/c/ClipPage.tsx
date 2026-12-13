'use client';
// The clip page /c/{clipId}. ?preview=1 (or ?preview=gone) renders it with fixture data and no network.
import { useEffect, useRef, useState } from 'react';
import { Ic } from '../../components/Ic';
import { AiMark } from '../../components/AiMark';
import * as C from '../../lib/confetto';
import { api, ApiError, posterKey, type ClipInfo } from '../../lib/api';
import { errText, GENERIC } from '../../lib/words';

// Copy-link fallback: words approved by the director (12 Dec), not yet in docs/DESIGN.md.
const COPIED = 'Linkul e copiat.';
const posterFor = (clipId: string) => { try { return localStorage.getItem(posterKey(clipId)) || undefined; } catch { return undefined; } };
const dateRo = (iso: string) => new Intl.DateTimeFormat('ro-RO', { day: 'numeric', month: 'long' }).format(new Date(iso));

export default function ClipPage({ wall }: { wall: string[] }) {
  const [info, setInfo] = useState<ClipInfo | null>(null);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [id, setId] = useState('');

  useEffect(() => {
    C.still();
    const pv = new URLSearchParams(location.search).get('preview');
    if (pv != null) {
      if (pv === 'gone') { setErr('CLIP_GONE'); return; }
      const now = Date.now();
      setInfo({ createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 7 * 864e5).toISOString(), source: 'simulated', videoUrl: '' });
      return;
    }
    const cid = decodeURIComponent(location.pathname.split('/')[2] || '');
    setId(cid);
    if (!cid) { setErr('CLIP_GONE'); return; }
    api.clip(cid).then(setInfo).catch((e) => setErr(e instanceof ApiError ? e.code : 'UNKNOWN'));
  }, []);

  if (err) {
    return (
      <main className="cpage cpage--gone">
        <header className="cpage__top"><a className="wordmark" href="/">Confetto</a></header>
        <div className="cpage__back" aria-hidden="true"><img alt="" src={wall[0]} /></div>
        <span className="chip chip--warn glass"><Ic name={err === 'CLIP_GONE' ? 'trash' : 'warn'} />{err === 'CLIP_GONE' ? 'Șters' : 'Eroare'}</span>
        <h1 className="t-title">{err === 'CLIP_GONE' ? errText('CLIP_GONE') : GENERIC}</h1>
        {err !== 'CLIP_GONE' && <div className="actions"><button className="btn btn--primary" type="button" onClick={() => location.reload()}>Încerc din nou</button></div>}
      </main>
    );
  }
  if (!info) return <main className="cpage" aria-busy="true" />;
  return <Ready info={info} wall={wall} id={id} note={note} setNote={setNote} />;
}

function Ready({ info, wall, id, note, setNote }: { info: ClipInfo; wall: string[]; id: string; note: string; setNote: (s: string) => void }) {
  const clipRef = useRef<HTMLElement>(null), canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const h = C.clip(clipRef.current!, {
      ...(info.videoUrl ? { video: info.videoUrl, poster: posterFor(id) } : { shots: C.programme(wall, 0) }),
    });
    // the clip data names no template, so the poster is only known when this phone made the clip; else a shimmer until the first frame
    const el = clipRef.current!, v0 = h.video;
    if (v0 && !v0.poster) { el.classList.add('is-loading'); v0.addEventListener('loadeddata', () => el.classList.remove('is-loading'), { once: true }); }
    const v = h.video;
    // a tap on the picture: first turns the sound on, then pauses and plays
    const tap = () => { if (!v) return; if (v.muted) { v.muted = false; v.play().catch(() => {}); } else if (v.paused) v.play().catch(() => {}); else v.pause(); };
    clipRef.current!.addEventListener('click', tap);
    return () => { h.stop(); clipRef.current?.removeEventListener('click', tap); };
  }, [info, wall]);

  // One burst of confetti on the first open of this clip.
  useEffect(() => {
    const conf = new C.Confetti(canvas.current!, { fall: false });
    let first = true;
    try { const k = `confetto-seen:${id || 'preview'}`; first = !localStorage.getItem(k); localStorage.setItem(k, '1'); } catch {}
    if (first || new URLSearchParams(location.search).has('preview')) {
      const w = innerWidth, h = innerHeight;
      setTimeout(() => { conf.burst(-10, h + 10, 46, -Math.PI / 3.2, 0.5, 1100); conf.burst(w + 10, h + 10, 46, -Math.PI + Math.PI / 3.2, 0.5, 1100); }, 300);
    }
    return () => conf.destroy();
  }, [id]);

  const share = async () => {
    setNote('');
    const url = location.href.split('?')[0];
    try {
      if (navigator.share) { await navigator.share({ title: 'Confetto', url }); return; }
      await navigator.clipboard.writeText(url); setNote(COPIED);
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') setNote('');
    }
  };

  return (
    <main className="cpage">
      <canvas className="confetti" ref={canvas} aria-hidden="true" />
      <header className="cpage__top"><a className="wordmark" href="/">Confetto</a></header>
      <div className="cpage__back" aria-hidden="true">{info.videoUrl ? <video src={info.videoUrl} poster={posterFor(id)} muted autoPlay loop playsInline preload="metadata" /> : <img alt="" src={wall[0]} />}</div>
      <h1 className="t-title">Clipul tău e gata</h1>
      <div className="cpage__stage"><figure className="clip cpage__clip" ref={clipRef} aria-label="Clipul tău" /></div>
      <div className="cpage__ai">
        <span className="cpage__tags">
          <AiMark />
        </span>
        <p className="t-small dim">Clipul e făcut cu inteligență artificială, din pozele tale și cu acordul tău.</p>
      </div>
      <ul className="cpage__facts">
        <li><Ic name="check" />Pozele tale au fost șterse.</li>
        <li><Ic name="clock" />Linkul merge până pe {dateRo(info.expiresAt)}.</li>
      </ul>
      <div className="actions">
        <a className="btn btn--primary" href={info.videoUrl || undefined} download="confetto.mp4" aria-disabled={!info.videoUrl}><Ic name="download" />Descarcă</a>
        <button className="btn btn--ghost" type="button" onClick={share}><Ic name="share" />Trimite-l cuiva</button>
        <p className="cpage__note" role="status">{note}</p>
      </div>
    </main>
  );
}
