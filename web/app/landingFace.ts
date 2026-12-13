// The landing's small capture screen (How it works, step 2): the fictional person's three face photos stacked in one
// place, with a fine triangle mesh that turns with the head. Ported from design/confetto.js (faceMesh, ringPhoto).
// Browser only. The photos are measured in photo pixels (864 x 1152): centre, half-width, half-height, angles in degrees.
type Pose = { cx: number; cy: number; a: number; b: number; yaw: number; pitch: number; roll: number };
type Name = 'front' | 'left' | 'right';
const FACE: Record<Name, Pose> = {
  front: { cx: 431, cy: 398, a: 133, b: 193, yaw: 0, pitch: 0, roll: 0 },
  left: { cx: 452, cy: 453, a: 122, b: 170, yaw: 34, pitch: 0, roll: 6 },
  right: { cx: 424, cy: 431, a: 155, b: 207, yaw: -28, pitch: 0, roll: -1 },
};
const F0 = FACE.front;
// The photos are laid over each other so the head stays in one place and only turns.
const facePose = (name: Name): Pose => { const p = FACE[name], k = F0.b / p.b; return { cx: F0.cx, cy: F0.cy, a: p.a * k, b: F0.b, yaw: p.yaw, pitch: p.pitch, roll: p.roll }; };
const alignFace = (img: HTMLImageElement, name: Name) => {
  const p = FACE[name];
  img.style.transformOrigin = `${(p.cx / 8.64).toFixed(2)}% ${(p.cy / 11.52).toFixed(2)}%`;
  img.style.transform = `translate(${((F0.cx - p.cx) / 8.64).toFixed(2)}%, ${((F0.cy - p.cy) / 11.52).toFixed(2)}%) scale(${(F0.b / p.b).toFixed(3)})`;
};

type P3 = { u: number; v: number; z: number };
let MODEL: { P: P3[]; tris: number[][]; edges: { a: number; b: number; t: number[] }[] } | null = null;
// A small 3D face: points on a curved mask, triangulated once (Bowyer-Watson in the flat face plane).
const faceModel = () => {
  if (MODEL) return MODEL;
  const P: P3[] = [];
  const narrow = (v: number) => (v > 0 ? 1 - 0.2 * v * v : 1); // the jaw is narrower than the forehead
  const halfW = (v: number) => Math.sqrt(Math.max(0, 1 - v * v)) * narrow(v);
  const add = (u: number, v: number, d = 0.05) => { if (P.every((p) => (p.u - u) ** 2 + (p.v - v) ** 2 > d * d)) P.push({ u, v, z: 0 }); };
  for (const s of [-1, 1]) { // eyes, brows, sides of the nose
    for (let k = 0; k < 8; k++) add(s * 0.48 + Math.cos((k * Math.PI) / 4) * 0.19, -0.14 + Math.sin((k * Math.PI) / 4) * 0.07);
    add(s * 0.48, -0.14);
    for (let k = 0; k < 4; k++) add(s * (0.2 + k * 0.17), -0.3 - Math.sin((k / 3) * Math.PI) * 0.06);
    add(s * 0.1, 0.08); add(s * 0.18, 0.3);
  }
  [[0, -0.22], [0, -0.04], [0, 0.24], [0, 0.35], [0, 0.82]].forEach(([u, v]) => add(u, v)); // bridge, tip, base, chin
  for (let k = 0; k < 10; k++) add(Math.cos((k * Math.PI) / 5) * 0.33, 0.58 + Math.sin((k * Math.PI) / 5) * 0.085); // mouth
  [-0.15, 0, 0.15].forEach((u) => add(u, 0.58, 0.04));
  const N = 34; // outline
  for (let k = 0; k < N; k++) { const g = (k / N) * 2 * Math.PI, v = -Math.cos(g); add(Math.sin(g) * narrow(v), v, 0.02); }
  let seed = 11; // fill: a jittered hex grid, the same every time
  const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const s = 0.19;
  for (let r = 0, v = -0.93; v < 0.95; v += s * 0.866, r++)
    for (let u = -1 + ((r % 2) * s) / 2; u < 1; u += s) {
      const uu = u + (rand() - 0.5) * 0.07, vv = v + (rand() - 0.5) * 0.07;
      if (Math.abs(uu) < halfW(vv) - 0.07) add(uu, vv, 0.12);
    }
  // depth: the curve of the head, plus nose and lips, minus the eye sockets
  const bump = (u: number, v: number, u0: number, v0: number, su: number, sv: number) => Math.exp(-((u - u0) ** 2) / su - ((v - v0) ** 2) / sv);
  for (const p of P) {
    const r2 = (p.u / narrow(p.v)) ** 2 + p.v * p.v;
    p.z = 0.95 * Math.sqrt(Math.max(0.06, 1 - r2 * 0.94))
      + 0.36 * bump(p.u, p.v, 0, 0.2, 0.02, 0.05) + 0.08 * bump(p.u, p.v, 0, 0.58, 0.08, 0.012)
      - 0.07 * (bump(p.u, p.v, 0.48, -0.14, 0.03, 0.01) + bump(p.u, p.v, -0.48, -0.14, 0.03, 0.01));
  }
  const n = P.length, pts = [...P, { u: -10, v: -10 }, { u: 10, v: -10 }, { u: 0, v: 10 }];
  type Tri = { t: number[]; x: number; y: number; r2: number };
  const circ = (t: number[]): Tri => {
    const [a, b, c] = t.map((i) => pts[i]), A = a.u * a.u + a.v * a.v, B = b.u * b.u + b.v * b.v, C = c.u * c.u + c.v * c.v;
    const d = 2 * (a.u * (b.v - c.v) + b.u * (c.v - a.v) + c.u * (a.v - b.v));
    const x = (A * (b.v - c.v) + B * (c.v - a.v) + C * (a.v - b.v)) / d, y = (A * (c.u - b.u) + B * (a.u - c.u) + C * (b.u - a.u)) / d;
    return { t, x, y, r2: (a.u - x) ** 2 + (a.v - y) ** 2 };
  };
  let T = [circ([n, n + 1, n + 2])];
  for (let i = 0; i < n; i++) {
    const p = pts[i], keep: Tri[] = [], rim = new Map<string, number[] | null>();
    for (const tr of T) {
      if (!((p.u - tr.x) ** 2 + (p.v - tr.y) ** 2 < tr.r2)) { keep.push(tr); continue; }
      for (let k = 0; k < 3; k++) { const a = tr.t[k], b = tr.t[(k + 1) % 3], key = a < b ? `${a}_${b}` : `${b}_${a}`; rim.set(key, rim.has(key) ? null : [a, b]); }
    }
    T = keep;
    for (const e of rim.values()) if (e) T.push(circ([e[0], e[1], i]));
  }
  const tris: number[][] = [];
  for (const { t } of T) {
    if (t.some((i) => i >= n)) continue;
    let [a, b, c] = t;
    const area = (P[b].u - P[a].u) * (P[c].v - P[a].v) - (P[c].u - P[a].u) * (P[b].v - P[a].v);
    const longest = Math.max(Math.hypot(P[a].u - P[b].u, P[a].v - P[b].v), Math.hypot(P[b].u - P[c].u, P[b].v - P[c].v), Math.hypot(P[c].u - P[a].u, P[c].v - P[a].v));
    if (!(Math.abs(area) > 0.0015) || longest > 0.42) continue; // slivers along the outline
    if (area < 0) [b, c] = [c, b]; // one winding, so a flipped triangle means "facing away"
    tris.push([a, b, c]);
  }
  const em = new Map<string, { a: number; b: number; t: number[] }>();
  tris.forEach((t, k) => {
    for (let j = 0; j < 3; j++) {
      const a = t[j], b = t[(j + 1) % 3], key = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (!em.has(key)) em.set(key, { a, b, t: [] });
      em.get(key)!.t.push(k);
    }
  });
  return (MODEL = { P, tris, edges: [...em.values()] });
};

function faceMesh(svg: SVGSVGElement) {
  const M = faceModel(), n = M.P.length;
  svg.setAttribute('viewBox', '0 0 864 1152');
  svg.innerHTML = '<path class="mesh__lines"/><path class="mesh__dots"/><path class="mesh__brackets"/>';
  const [lines, dots, brackets] = [...svg.children];
  const X = new Float32Array(n), Y = new Float32Array(n), vis = new Uint8Array(M.tris.length), used = new Uint8Array(n);
  const cur: Pose = { ...F0 }, target: Pose = { ...F0 }, box = { x0: 0, x1: 0, y0: 0, y1: 0, set: false };
  let seek = 0, clock = 0;
  const f1 = (v: number) => v.toFixed(1);
  const draw = (wobble = 0) => {
    const k = Math.PI / 180, th = (cur.yaw + wobble) * k, ph = cur.pitch * k, ro = cur.roll * k;
    const ct = Math.cos(th), st = Math.sin(th), cp = Math.cos(ph), sp = Math.sin(ph), cr = Math.cos(ro), sr = Math.sin(ro);
    for (let i = 0; i < n; i++) {
      const p = M.P[i], x = p.u * cur.a, y = p.v * cur.b, z = p.z * cur.a * 0.95;
      const x1 = x * ct + z * st, z1 = -x * st + z * ct, y1 = y * cp - z1 * sp;
      X[i] = cur.cx + x1 * cr - y1 * sr; Y[i] = cur.cy + x1 * sr + y1 * cr;
    }
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    M.tris.forEach(([a, b, c], j) => {
      vis[j] = (X[b] - X[a]) * (Y[c] - Y[a]) - (X[c] - X[a]) * (Y[b] - Y[a]) > 0 ? 1 : 0;
      if (vis[j]) for (const i of [a, b, c]) { if (X[i] < x0) x0 = X[i]; if (X[i] > x1) x1 = X[i]; if (Y[i] < y0) y0 = Y[i]; if (Y[i] > y1) y1 = Y[i]; }
    });
    let d = '', dd = '';
    used.fill(0);
    for (const e of M.edges) if (e.t.some((j) => vis[j])) { d += `M${f1(X[e.a])} ${f1(Y[e.a])}L${f1(X[e.b])} ${f1(Y[e.b])}`; used[e.a] = used[e.b] = 1; }
    for (let i = 0; i < n; i++) if (used[i]) dd += `M${f1(X[i])} ${f1(Y[i])}h.01`;
    lines.setAttribute('d', d); dots.setAttribute('d', dd);
    // corner brackets around what is visible; the box eases, so it does not twitch as triangles turn away
    const mx = (x1 - x0) * 0.12, my = (y1 - y0) * 0.09, e = box.set ? 0.25 : 1;
    box.x0 += (x0 - mx - box.x0) * e; box.x1 += (x1 + mx - box.x1) * e; box.y0 += (y0 - my - box.y0) * e; box.y1 += (y1 + my - box.y1) * e; box.set = true;
    const L = (box.x1 - box.x0) * 0.2, r = L * 0.5, { x0: l, x1: rr, y0: tp, y1: bt } = box;
    brackets.setAttribute('d',
      `M${f1(l)} ${f1(tp + L)}V${f1(tp + r)}Q${f1(l)} ${f1(tp)} ${f1(l + r)} ${f1(tp)}H${f1(l + L)}` +
      `M${f1(rr - L)} ${f1(tp)}H${f1(rr - r)}Q${f1(rr)} ${f1(tp)} ${f1(rr)} ${f1(tp + r)}V${f1(tp + L)}` +
      `M${f1(rr)} ${f1(bt - L)}V${f1(bt - r)}Q${f1(rr)} ${f1(bt)} ${f1(rr - r)} ${f1(bt)}H${f1(rr - L)}` +
      `M${f1(l + L)} ${f1(bt)}H${f1(l + r)}Q${f1(l)} ${f1(bt)} ${f1(l)} ${f1(bt - r)}V${f1(bt - L)}`);
  };
  const api = {
    to(p: Name) { Object.assign(target, facePose(p)); },
    jump(p: Name) { Object.assign(target, facePose(p)); Object.assign(cur, target); box.set = false; draw(0); },
    // seeking: the mesh still hunts for the pose (a small wobble); 0 once the pose is right
    seeking(v: number) { seek = v; svg.classList.toggle('is-locked', !v); if (!v) draw(0); },
    step(dt: number) {
      clock += dt;
      const e = 1 - Math.exp(-dt * 7);
      let moved = 0;
      for (const key of Object.keys(target) as (keyof Pose)[]) { const d = target[key] - cur[key]; cur[key] += d * e; moved += Math.abs(d); }
      if (moved > 0.02 || seek) draw(seek * Math.sin(clock * 5.2) * 2.4);
    },
  };
  draw(0);
  return api;
}

// The fictional person's photos stacked in one place inside el (.ring__photo), with the mesh over them.
export const ringPhoto = (el: HTMLElement, src: (pose: Name) => string, poses: Name[] = ['front', 'left', 'right']) => {
  el.innerHTML = poses.map((p) => `<img alt="" src="${src(p)}">`).join('') + '<svg class="mesh" aria-hidden="true"></svg>';
  const imgs = [...el.querySelectorAll('img')];
  imgs.forEach((im, i) => alignFace(im, poses[i]));
  const mesh = faceMesh(el.querySelector('svg')!);
  const show = (i: number, jump?: boolean) => { imgs.forEach((im, k) => (im.style.opacity = k === i ? '1' : '0')); if (jump) mesh.jump(poses[i]); else mesh.to(poses[i]); };
  show(0, true);
  return { mesh, show };
};
