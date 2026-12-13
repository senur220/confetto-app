'use client';
// The opening (director's design, 12 Dec): shown once when /b/ opens, at least 1.2 s and at most 2.0 s, whatever the downloads do.
//   0–0.7 s   40 confetti pieces in three depths burst from the centre and slow down
//   0.3–1.0 s the mark: the mark scales in from 0.6 with a small overshoot, the wordmark is revealed left to right, one light sweep
//   always    a thin ring in the scan gradient around the mark fills with the real download progress (no number, no line)
//   last 0.3 s an iris grows from the ring and reveals the screen below
// CSS animations on transform and opacity; one rAF loop for the ring, stopped when the opening ends. Downloads keep going after it.
import { useEffect, useRef } from 'react';
import { isDone, preload, progress } from '../../lib/preload';

const IRIS_MS = 300, IRIS_FROM = 900, IRIS_LATEST = 1700; // so the whole opening lasts 1.2 to 2.0 s
const R = 118; // ring radius, px: also the iris' first hole
const C = 2 * Math.PI * R;
const COLORS = ['var(--accent)', 'oklch(0.97 0.004 90)', 'oklch(0.85 0.15 85)'];
// Fixed layout, made once: far pieces small, dim and soft; near ones large and thrown further in the same time (so faster).
const DEPTHS = [
  { n: 14, w: [4, 6], d: [90, 170], o: 0.45, cls: 'is-far' },
  { n: 14, w: [6, 9], d: [150, 250], o: 0.8, cls: '' },
  { n: 12, w: [9, 13], d: [220, 360], o: 1, cls: 'is-near' },
];
const PIECES = DEPTHS.flatMap((dp, j) => Array.from({ length: dp.n }, (_, i) => {
  const r = (k: number) => { const x = Math.sin((i + j * 31) * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); };
  const a = ((i + j * 0.33) / dp.n) * Math.PI * 2 + (r(1) - 0.5) * 0.6;
  const dist = dp.d[0] + r(2) * (dp.d[1] - dp.d[0]);
  const w = dp.w[0] + r(3) * (dp.w[1] - dp.w[0]);
  return {
    x: Math.round(Math.cos(a) * dist * 0.85), y: Math.round(Math.sin(a) * dist * 1.15), fall: Math.round(20 + r(4) * 40),
    rot: Math.round((r(5) - 0.5) * 900), w: Math.round(w), h: Math.round(w * 1.5), c: COLORS[(i + j) % 3], o: dp.o, cls: dp.cls,
  };
}));

type Props = {
  onDone: () => void;
  /** the screen below is not there yet (a ticket link still opening): the opening waits on its last frame */
  hold?: boolean;
  /** previews: 'run' fills the ring over 2.5 s, 'slow' stays at 40 % */
  demo?: 'run' | 'slow';
};

export default function Prep({ onDone, hold, demo }: Props) {
  const root = useRef<HTMLElement>(null), fill = useRef<SVGCircleElement>(null);
  const doneRef = useRef(onDone); doneRef.current = onDone;
  const holdRef = useRef(hold); holdRef.current = hold;

  useEffect(() => {
    if (!demo) preload('face'); // code, then the camera runtime, then the face model: all in the background from here
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const t0 = performance.now();
    const target = () => demo === 'run' ? Math.min(1, (performance.now() - t0) / 2500) : demo === 'slow' ? 0.4 : progress(['code', 'wasm', 'face']);
    const ready = () => !demo && isDone('face');
    let shown = target(), prev = t0, drawn = -1, raf = 0, end = 0;
    const tick = (now: number) => {
      shown += (target() - shown) * (1 - Math.exp(-(now - prev) / 160)); prev = now; // smoothed, never ahead of the real bytes
      if (Math.abs(shown - drawn) > 0.001 && fill.current) { drawn = shown; fill.current.style.strokeDashoffset = String(C * (1 - shown)); }
      const t = now - t0;
      if (!holdRef.current && ((t >= IRIS_FROM && ready()) || t >= IRIS_LATEST)) {
        const el = root.current;
        if (reduce || !el) { end = window.setTimeout(() => doneRef.current(), IRIS_MS); return; } // reduced motion: a cut
        // the hole must reach the farthest corner from the mark
        const cx = innerWidth / 2, cy = innerHeight * 0.46;
        const far = Math.hypot(Math.max(cx, innerWidth - cx), Math.max(cy, innerHeight - cy));
        el.style.setProperty('--iris', `${Math.ceil(far * 2 + 8)}px`);
        el.style.setProperty('--k', (far / R + 0.15).toFixed(3));
        el.classList.add('is-iris');
        end = window.setTimeout(() => doneRef.current(), IRIS_MS);
        return; // the loop ends here: nothing runs after the opening
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); clearTimeout(end); };
  }, [demo]);

  return (
    <section ref={root} className="intro" aria-label="Se încarcă" aria-busy="true" style={{ '--r': `${R}px` } as React.CSSProperties}>
      <i className="intro__black" aria-hidden="true" />
      <i className="intro__iris" aria-hidden="true" />
      <div className="intro__burst" aria-hidden="true">
        {PIECES.map((p, i) => (
          <i key={i} className={`intro__bit ${p.cls}`} style={{
            '--x': p.x, '--y': p.y, '--f': p.fall, '--rot': p.rot, '--o': p.o,
            width: p.w, height: p.h, marginLeft: -p.w / 2, marginTop: -p.h / 2, background: p.c,
          } as React.CSSProperties} />
        ))}
      </div>
      <svg className="intro__ring" viewBox={`0 0 ${2 * R + 4} ${2 * R + 4}`} aria-hidden="true">
        <defs>
          <linearGradient id="intro-grad" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="var(--accent)" /><stop offset="1" stopColor="#E5B8C8" />
          </linearGradient>
        </defs>
        <circle className="intro__track" cx={R + 2} cy={R + 2} r={R} />
        <circle ref={fill} className="intro__fill" cx={R + 2} cy={R + 2} r={R} strokeDasharray={C} strokeDashoffset={C} />
      </svg>
      <div className="intro__mark">
        <i className="intro__tile" aria-hidden="true" />
        <span className="intro__word">
          <span className="intro__in">Confetto<span className="intro__shine" aria-hidden="true"><span>Confetto</span></span></span>
        </span>
      </div>
    </section>
  );
}
