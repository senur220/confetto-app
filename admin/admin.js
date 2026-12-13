'use strict';
// Confetto operator panel. Plain JS, no build, no packages. The key lives in sessionStorage only and goes out as a Bearer header.
// Rendering: each tab draws its frame once; a region is redrawn only when the signature of the data it shows changes.

// ================================================================ words

const KEY_NAME = 'confettoAdminKey';
const MEM_NAME = 'confettoSessTickets';
const NET_MSG = 'Nu merge legătura cu serverul. Încearcă din nou.';
const SLOTS = [['face-front', 'Din față'], ['face-left', 'Spre stânga'], ['face-right', 'Spre dreapta'], ['face-smile', 'Zâmbind'], ['body', 'Tot corpul']];
const CAPTURE = ['started', 'consented', 'face_ok', 'body_ok'];
const STATE = {
  started: ['A deschis biletul', 'quiet'], consented: ['Face pozele feței', 'quiet'], face_ok: ['Face poza întreagă', 'quiet'],
  body_ok: ['Alege șablonul', 'quiet'], queued: ['La rând', 'on'], generating: ['Se generează', 'on'], review: ['Așteaptă decizia ta', 'you'],
  delivered: ['Clip livrat', 'ok'], blocked: ['Blocat', 'bad'], failed: ['N-a ieșit', 'bad'], expired: ['A expirat', 'quiet'],
};
const TICKET = { free: ['Liber', 'ok'], used: ['Folosit', 'quiet'], blocked: ['Blocat', 'bad'] };
const JOB = { queued: ['La rând', 'quiet'], claimed: ['În lucru', 'on'], done: ['Gata', 'ok'], failed: ['Eșuată', 'bad'] };
const JOB_COUNT = { queued: 'la rând', claimed: 'în lucru', done: 'gata', failed: 'eșuate' };
const REASON = { RUNNER_REVIEW: 'Generatorul a cerut să-l vezi tu', QUEUE_TIMEOUT: 'A stat prea mult la rând', GENERATION_TIMEOUT: 'Generarea a durat prea mult' };
const CHECK = {
  NO_FACE: 'nu se vede fața', FACE_COVERED: 'fața e acoperită', TOO_DARK: 'e prea întuneric', BLURRY: 'poza e mișcată',
  SECOND_PERSON: 'mai apare cineva în cadru', NOT_FULL_BODY: 'nu se vede tot corpul', DIFFERENT_PERSON: 'pare altă persoană',
  NOT_A_PHOTO: 'nu e o poză făcută pe loc', OTHER: 'alt motiv',
};
const ERR = {
  JOB_RUNNING: 'Clipul lui se generează chiar acum. Așteaptă să se termine, apoi încearcă din nou.',
  WRONG_STEP: 'Starea s-a schimbat între timp. Am reîncărcat datele.',
  NO_CLIP: 'Nu există clip de aprobat. Poți doar să respingi.',
  TICKET_UNKNOWN: 'Biletul nu mai există.',
  NOT_FOUND: 'Nu mai există. Am reîncărcat datele.',
  CLIP_GONE: 'Clipul a fost șters deja.',
  BAD_REQUEST: 'Datele trimise nu sunt bune. Verifică ce ai scris.',
};

// ================================================================ pure helpers (no DOM; checked at boot)

function plural(n, one, many) {
  if (n === 1) return one;
  return n + (n >= 20 && (n % 100 === 0 || n % 100 >= 20) ? ' de ' : ' ') + many;
}
function agoS(s) {
  if (s < 60) return s + ' s';
  if (s < 3600) return Math.floor(s / 60) + ' min';
  if (s < 86400) return Math.floor(s / 3600) + ' h';
  return plural(Math.floor(s / 86400), 'o zi', 'zile');
}
function ago(iso, now = Date.now()) {
  if (!iso) return '';
  return agoS(Math.max(0, Math.round((now - Date.parse(iso)) / 1000)));
}
const money = (x) => Number(x || 0).toFixed(2).replace('.', ',') + ' $';
const short = (id) => String(id || '').slice(0, 8);

function isStuck(s, now = Date.now()) {
  const idle = (now - Date.parse(s.updatedAt)) / 1000;
  if (CAPTURE.includes(s.state)) return idle >= 300;
  if (s.state === 'queued' || s.state === 'generating') return idle >= 600;
  return false;
}

function okWhy(g, q) {
  if (!g && !q) return 'Nimeni la rând acum.';
  const a = g ? `${plural(g, 'un clip', 'clipuri')} se generează` : '';
  const b = q ? (q === 1 ? 'un om e la rând' : `${plural(q, 'un om', 'oameni')} sunt la rând`) : '';
  const s = [a, b].filter(Boolean).join(', ');
  return s[0].toUpperCase() + s.slice(1) + '.';
}

function nextMidnight(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit' });
}

// Every true rule of section 6.1, in order. `why` parts are strings or {ago: iso} (drawn as ticking times).
function stateRules(o, { offline = false, lastOk = null, now = Date.now() } = {}) {
  const live = o.liveSessions || [], c = o.counters || {};
  const count = (st) => live.filter((s) => s.state === st).length;
  const r = count('review'), g = count('generating'), q = count('queued');
  const k = live.filter((s) => isStuck(s, now)).length;
  const cronAge = o.lastCron ? (now - Date.parse(o.lastCron)) / 1000 : null;
  const out = [];
  if (offline) out.push({ key: 'offline', tone: 'bad', tag: 'Problemă', say: 'Fără legătură cu serverul.',
    why: ['Ce vezi mai jos e vechi de ', { ago: lastOk }, '. Verifică internetul telefonului.'], btn: 'retry' });
  if (!o.runnerAlive) out.push({ key: 'runnerDown', tone: 'bad', tag: 'Problemă', say: 'Generatorul nu răspunde.', chip: 'Generatorul nu răspunde',
    why: ['Cine cere clip acum primește clipul pregătit, nu unul cu el. Verifică laptopul cu generatorul. ',
      ...(o.runnerSeenAt ? ['Ultimul semn: acum ', { ago: o.runnerSeenAt }, '.'] : ['N-a dat niciun semn încă.'])] });
  if (c.dailyCap != null && (c.realJobsToday || 0) >= c.dailyCap && !o.paused) out.push({ key: 'capReached', tone: 'bad', tag: 'Problemă',
    say: 'Limita de azi e atinsă.', chip: 'Limita de azi e atinsă',
    why: [`S-au generat ${plural(c.dailyCap, 'un clip', 'clipuri')} din ${c.dailyCap}. Cererile noi de clip sunt refuzate până la ${nextMidnight(now)}.`] });
  if (cronAge == null || cronAge > 300) out.push({ key: 'cronLate', tone: 'warn', tag: 'Atenție', say: 'Curățenia automată întârzie.', chip: 'Curățenia automată întârzie',
    why: [...(o.lastCron ? ['A rulat ultima dată acum ', { ago: o.lastCron }, '.'] : ['N-a rulat niciodată.']), ' Sesiunile uitate și clipurile vechi nu se mai închid singure.'] });
  if (r > 0) out.push({ key: 'review', tone: 'you', tag: 'Decizia ta', say: r === 1 ? 'Un om așteaptă decizia ta.' : `${plural(r, 'un om', 'oameni')} așteaptă decizia ta.`,
    why: ['Clipul pleacă la el abia după ce îl aprobi.'], btn: 'review', chip: `${r} de verificat` });
  if (o.paused) out.push({ key: 'paused', tone: 'warn', tag: 'Atenție', say: 'Generarea e oprită.', chip: 'Generarea e oprită',
    why: ['Cine cere clip acum primește clipul pregătit, nu unul cu el.'], btn: 'resume' });
  if (o.verifierMode !== 'claude') out.push({ key: 'verifierSim', tone: 'warn', tag: 'Atenție', say: 'Pozele nu sunt verificate.', chip: 'Pozele nu sunt verificate',
    why: ['Verificarea e simulată și lasă să treacă orice poză.'] });
  if (k > 0) out.push({ key: 'stuck', tone: 'warn', tag: 'Atenție', say: k === 1 ? 'Un om stă pe loc.' : `${plural(k, 'un om', 'oameni')} stau pe loc.`,
    chip: k === 1 ? 'Un om stă pe loc' : `${k} stau pe loc`, why: ['N-a mai făcut nimic de câteva minute. Îl găsești mai jos, în listă.'] });
  if (!out.length) out.push({ key: 'ok', tone: 'ok', tag: 'În regulă', say: 'Totul merge.', why: [okWhy(g, q)] });
  return out;
}

// What the pause block says: what really happens, not only the switch position.
function pauseSay(o, now = Date.now()) {
  const c = o.counters || {};
  if (o.paused) return { word: 'Oprită', tone: 'warn', text: 'Cât e oprită, nimeni nu primește clip cu el: cine cere primește clipul pregătit, fără cost.' };
  if (!o.runnerAlive) return { word: 'Generatorul nu răspunde', tone: 'bad', text: 'Generatorul nu răspunde. Până revine, cine cere clip primește clipul pregătit, nu unul cu el.' };
  if (c.dailyCap != null && (c.realJobsToday || 0) >= c.dailyCap) {
    return { word: 'Limită atinsă', tone: 'bad', text: `Limita de azi e atinsă. Cererile noi de clip sunt refuzate până la ${nextMidnight(now)}.` };
  }
  return { word: 'Pornită', tone: 'ok', text: 'Generatorul răspunde. Fiecare om primește un clip generat cu el.' };
}

function parseDetail(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

// One log row in words: {tone?: 'bad'|'warn'|'you', text, extra?}.
function eventText(kind, d, raw) {
  d = d || {};
  const cost = d.costUsd > 0 ? ` Cost: ${money(d.costUsd)}.` : '';
  const face = d.kind !== 'body';
  switch (kind) {
    case 'ticket_open': return { text: 'A deschis biletul.' };
    case 'consent': return { text: 'Și-a dat acordul.' + (d.holderMatched ? ' Numele se potrivește cu biletul.' : '') };
    case 'name_mismatch': return { tone: 'warn', text: `A scris alt nume decât cel de pe bilet (încercarea ${d.attempt} din 5).` };
    case 'ticket_blocked': return { tone: 'bad', text: d.reason === 'NAME_MISMATCH' ? 'Biletul s-a blocat: nume greșit de cinci ori.' : 'Biletul s-a blocat.' };
    case 'check_ok': return { text: face ? 'Pozele feței au trecut verificarea.' : 'Poza întreagă a trecut verificarea.' };
    case 'check_rejected': {
      const why = CHECK[d.reason] ?? d.reason;
      return { tone: 'warn', text: (face ? `Pozele feței au fost respinse: ${why}.` : `Poza întreagă a fost respinsă: ${why}.`)
        + (d.state === 'blocked' ? ' Biletul s-a blocat.' : ` Încercarea ${d.attempts} din 5.`) };
    }
    case 'check_odd': return { tone: 'warn', text: `Verificarea a dat un motiv care nu se potrivește (${d.reason}). A fost ignorat.` };
    case 'check_down': return { tone: 'bad', text: 'Verificarea pozelor n-a răspuns. Omul poate încerca din nou.' };
    case 'generate': return { text: d.source === 'real' ? 'A cerut clipul. A intrat la rând.' : 'A cerut clipul. Primește clipul pregătit, fără cost.' };
    case 'generating': return { text: 'Se pregătește clipul.' };
    case 'job_claimed': return { text: d.attempt > 1 ? `Generatorul a reluat clipul (încercarea ${d.attempt} din 3).` : 'Generatorul a început clipul.' };
    case 'job_requeued': return { tone: 'warn', text: `Generarea n-a reușit și se reia (încercarea ${d.attempt} din 3).`, extra: d.reason || '' };
    case 'job_failed': return { tone: 'bad', text: 'Generarea a eșuat. Omul nu primește clip.', extra: d.reason || '' };
    case 'job_timeout': return { tone: 'bad', text: d.stage === 'queue' ? 'A stat peste două ore la rând. A ajuns la verificat.' : 'Generarea a durat peste două ore. A ajuns la verificat.' };
    case 'clip_review': return { tone: 'warn', text: 'Clipul e gata, dar generatorul a cerut să-l vezi tu.' + cost };
    case 'delivered': return { text: d.source === 'real' ? 'Clipul a fost livrat.' + cost : 'A primit clipul pregătit, fără cost.' };
    case 'approved': return { tone: 'you', text: 'Operatorul a aprobat clipul. A fost livrat.' };
    case 'rejected': return { tone: 'you', text: 'Operatorul a respins cererea. Biletul rămâne liber.' };
    case 'expired': return d.by === 'admin' ? { tone: 'you', text: 'Operatorul a închis sesiunea.' } : { tone: 'warn', text: 'Sesiunea a expirat după 15 minute fără nicio mișcare.' };
    case 'paused': return { tone: 'you', text: 'Operatorul a oprit generarea.' };
    case 'resumed': return { tone: 'you', text: 'Operatorul a pornit generarea.' };
    case 'tickets_added': return { tone: 'you', text: (!Number(d.created) ? 'Niciun bilet nou.' : d.created === 1 ? 'A fost adăugat un bilet.' : `Au fost adăugate ${plural(Number(d.created) || 0, 'un bilet', 'bilete')}.`)
      + (d.duplicates === 1 ? ' Un cod exista deja.' : d.duplicates > 1 ? ` ${plural(Number(d.duplicates), 'un cod', 'coduri')} existau deja.` : '') };
    case 'ticket_unblocked': return { tone: 'you', text: 'Un bilet a fost deblocat.' };
    case 'ticket_released': return { tone: 'you', text: 'Un bilet a fost eliberat.' };
    case 'clip_deleted': return { tone: 'you', text: 'Operatorul a șters un clip.' };
    default: return { text: String(kind), extra: raw || '' };
  }
}

function filterTickets(list, q, status) {
  const s = (q || '').trim().toLowerCase();
  return list.filter((t) => (!status || t.status === status)
    && (!s || t.code.toLowerCase().includes(s) || (t.holder || '').toLowerCase().includes(s)));
}

// Section 12: a failed assert shows in the console.
(function selfCheck() {
  const A = console.assert;
  A(agoS(5) === '5 s' && agoS(125) === '2 min' && agoS(7300) === '2 h' && agoS(86400) === 'o zi' && agoS(25 * 86400) === '25 de zile', 'ago words');
  A(ago('2026-12-13T10:00:00Z', Date.parse('2026-12-13T10:00:40Z')) === '40 s', 'ago from iso');
  A(plural(1, 'un bilet', 'bilete') === 'un bilet' && plural(2, 'un om', 'oameni') === '2 oameni' && plural(19, 'un om', 'oameni') === '19 oameni', 'plural small');
  A(plural(25, 'un bilet', 'bilete') === '25 de bilete' && plural(101, 'un bilet', 'bilete') === '101 bilete' && plural(100, 'un bilet', 'bilete') === '100 de bilete' && plural(120, 'un bilet', 'bilete') === '120 de bilete', 'plural with de');
  A(money(0.42) === '0,42 $' && money(3) === '3,00 $', 'money');
  A(eventText('consent', { holderMatched: true }).text === 'Și-a dat acordul. Numele se potrivește cu biletul.', 'event consent');
  A(eventText('delivered', { source: 'real', costUsd: 0.42 }).text === 'Clipul a fost livrat. Cost: 0,42 $.', 'event delivered');
  A(eventText('check_rejected', { kind: 'face', reason: 'TOO_DARK', attempts: 2 }).text === 'Pozele feței au fost respinse: e prea întuneric. Încercarea 2 din 5.', 'event rejected');
  const u = eventText('ceva_nou', null, '{"a":1}');
  A(u.text === 'ceva_nou' && u.extra === '{"a":1}' && !u.tone, 'event unknown');
  const tk = [{ code: 'ABC1', holder: 'Ana Pop', status: 'free' }, { code: 'XYZ9', holder: null, status: 'used' }];
  A(filterTickets(tk, 'ana', '').length === 1 && filterTickets(tk, 'xyz', '').length === 1 && filterTickets(tk, '', 'used')[0].code === 'XYZ9' && filterTickets(tk, ' ', '').length === 2, 'ticket filter');
  const now = Date.parse('2026-12-13T12:00:00Z'), recent = new Date(now - 60000).toISOString();
  const base = { verifierMode: 'claude', runnerAlive: true, runnerSeenAt: recent, lastCron: recent, paused: false, counters: { realJobsToday: 1, dailyCap: 50 }, liveSessions: [] };
  A(stateRules(base, { now })[0].key === 'ok' && stateRules(base, { now }).length === 1, 'state: all fine');
  A(stateRules({ ...base, paused: true }, { now })[0].key === 'paused', 'state: paused');
  A(stateRules({ ...base, runnerAlive: false }, { now })[0].key === 'runnerDown', 'state: generator silent');
  const two = stateRules({ ...base, liveSessions: [{ id: 'a', state: 'review', updatedAt: recent }, { id: 'b', state: 'review', updatedAt: recent }] }, { now });
  A(two[0].key === 'review' && two[0].say === '2 oameni așteaptă decizia ta.', 'state: two in review');
  A(pauseSay(base, now).word === 'Pornită' && pauseSay({ ...base, paused: true, runnerAlive: false }, now).word === 'Oprită', 'pause: on, off');
  A(pauseSay({ ...base, runnerAlive: false }, now).tone === 'bad' && pauseSay({ ...base, counters: { realJobsToday: 50, dailyCap: 50 } }, now).word === 'Limită atinsă', 'pause: silent, cap');
  const one = stateRules({ ...base, liveSessions: [{ id: 'c', state: 'started', updatedAt: new Date(now - 400000).toISOString() }] }, { now });
  A(one[0].key === 'stuck' && stateRules({ ...base, paused: true, liveSessions: [{ id: 'c', state: 'started', updatedAt: new Date(now - 400000).toISOString() }] }, { now }).find((x) => x.key === 'stuck').chip === 'Un om stă pe loc', 'stuck chip singular');
  A(okWhy(1, 2) === 'Un clip se generează, 2 oameni sunt la rând.' && okWhy(0, 1) === 'Un om e la rând.', 'ok sentence');
})();

// ================================================================ DOM (browser only)

if (typeof document !== 'undefined') {
  const $ = (s) => document.querySelector(s);
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, '');
      else if (v !== false && v != null) e.setAttribute(k, v);
    }
    for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c.nodeType ? c : String(c));
    return e;
  }

  // ---------------------------------------------------------------- icons (24 box, stroke 1.75, round)
  const NS = 'http://www.w3.org/2000/svg';
  const P = (d) => ['path', { d }];
  const ICONS = {
    acum: [['circle', { cx: 12, cy: 12, r: 9 }], ['circle', { cx: 12, cy: 12, r: 3, fill: 'currentColor' }]],
    bilet: [P('M4 6h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4z'), P('M14 6v2M14 11v2M14 16v2')],
    ochi: [P('M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z'), ['circle', { cx: 12, cy: 12, r: 3 }]],
    jurnal: [P('M5 7h14M5 12h14M5 17h9')],
    copiaza: [['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }], P('M5 15V6a2 2 0 0 1 2-2h8')],
    qr: [P('M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM18 14h2M14 18v2')],
    cauta: [['circle', { cx: 11, cy: 11, r: 6.5 }], P('M20 20l-4.4-4.4')],
    inchide: [P('M6 6l12 12M18 6L6 18')],
    stanga: [P('M15 5l-7 7 7 7')],
    dreapta: [P('M9 5l7 7-7 7')],
    plus: [P('M12 5v14M5 12h14')],
    minus: [P('M5 12h14')],
    tipareste: [P('M7 9V3h10v6M7 17H4v-8h16v8h-3'), P('M7 14h10v7H7z')],
    cos: [P('M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13')],
    iesire: [P('M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10')],
    reincarca: [P('M20 12a8 8 0 1 1-2.4-5.7'), P('M20 4v5h-5')],
    alerta: [P('M12 3.5L2.5 20h19z'), P('M12 10v4.5M12 17.5v.01')],
    ceas: [['circle', { cx: 12, cy: 12, r: 9 }], P('M12 7v5l3 2')],
    bifa: [P('M5 12.5l4.5 4.5L19 7')],
    mai: [['circle', { cx: 5, cy: 12, r: 1.3, fill: 'currentColor' }], ['circle', { cx: 12, cy: 12, r: 1.3, fill: 'currentColor' }], ['circle', { cx: 19, cy: 12, r: 1.3, fill: 'currentColor' }]],
  };
  function icon(name, cls = '') {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', ('ic ' + cls).trim());
    s.setAttribute('aria-hidden', 'true');
    for (const [tag, a] of ICONS[name]) {
      const e = document.createElementNS(NS, tag);
      for (const k in a) e.setAttribute(k, a[k]);
      s.append(e);
    }
    return s;
  }

  // ---------------------------------------------------------------- state
  let key = null;
  try { key = sessionStorage.getItem(KEY_NAME); } catch {}
  let mem = new Map(); // sessionId -> ticketCode, codes only
  try { mem = new Map(JSON.parse(sessionStorage.getItem(MEM_NAME) || '[]')); } catch {}
  let tab = 'acum', reg = {}, overview = null;
  let lastOk = 0, lastFailed = false, fetching = false, manual = false, pending = false;
  let refreshTimer = null, tickTimer = null;
  let pauseBusy = false, pauseEls = null;
  let tickets = [], tkLoaded = false, tkErr = false, tkQ = '', tkStatus = '', tkLimit = 300, tkEls = null;
  const selected = new Set();
  let events = [], evLoaded = false, evErr = false, jSession = '', jQ = '', jProblems = false, jEls = null;
  let rvCur = null, rvFocus = null, rvEls = null;
  const rvDecided = new Set();
  let rvMedia = { gen: 0, urls: [], photos: [] };

  const dlg = $('#dlg');
  const toasts = $('#toasts');
  const R = (el) => ({ el, sig: null });
  const linkOf = (code) => `${location.origin}/b/${code}`;
  // Known ticket code in mono; otherwise a time the operator can read.
  const whoNode = (x, word) => (x.who ? h('span', { class: 'mono' }, x.who) : h('span', {}, `${word} de la ${hm(x.createdAt)}`));
  const chip = (word, tone, extra = '') => h('span', { class: `chip chip--${tone} ${extra}`.trim() }, word);
  const hms = (iso) => new Date(iso).toLocaleTimeString('ro-RO', { hour12: false });
  const dayMonth = (iso) => new Date(iso).toLocaleDateString('ro-RO', { day: 'numeric', month: 'long' });
  const hm = (iso) => new Date(iso).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit' });

  function remember(list) {
    let changed = false;
    for (const s of list || []) {
      if (!s.id || !s.ticketCode || mem.get(s.id) === s.ticketCode) continue;
      mem.delete(s.id); mem.set(s.id, s.ticketCode); changed = true;
    }
    while (mem.size > 500) mem.delete(mem.keys().next().value);
    if (changed) try { sessionStorage.setItem(MEM_NAME, JSON.stringify([...mem])); } catch {}
  }
  function sessionOf(code) {
    let found = null;
    for (const [id, c] of mem) if (c === code) found = id;
    return found;
  }

  // ---------------------------------------------------------------- times, toasts, errors
  function tAgo(iso, pre = '', post = '') {
    return h('time', { datetime: iso, 'data-ago': iso, 'data-pre': pre, 'data-post': post }, pre + ago(iso) + post);
  }
  const parts = (arr) => arr.map((p) => (typeof p === 'string' ? p : tAgo(p.ago)));
  function tickTimes(root = document) {
    const now = Date.now();
    for (const t of root.querySelectorAll('time[data-ago]')) {
      const s = t.dataset.pre + ago(t.dataset.ago, now) + t.dataset.post;
      if (t.textContent !== s) t.textContent = s;
    }
  }

  function toast(text, bad, code) {
    const t = h('div', { class: 'toast' }, bad && icon('alerta'), h('span', {}, text, code && [' ', h('code', {}, code)]));
    toasts.append(t);
    while (toasts.children.length > 3) toasts.firstChild.remove();
    setTimeout(() => t.remove(), 4500);
  }
  function fail(e) {
    if (e.status === 401) return;
    if (e.net) return toast(NET_MSG, true);
    if (ERR[e.code]) {
      toast(ERR[e.code], true);
      if (e.code === 'WRONG_STEP' || e.code === 'NOT_FOUND') refresh();
      return;
    }
    toast('Ceva n-a mers. Încearcă din nou.', true, e.code || String(e.status || ''));
  }

  // Disables the button until the answer comes, so a double tap sends one request.
  async function busy(btn, work, label) {
    if (btn.disabled) return;
    const kids = [...btn.childNodes];
    btn.disabled = true;
    if (label) btn.replaceChildren(label);
    try { return await work(); } catch (e) { fail(e); } finally { btn.disabled = false; if (label) btn.replaceChildren(...kids); }
  }
  function flash(btn) {
    if (btn.dataset.flash) return;
    const kids = [...btn.childNodes];
    btn.dataset.flash = '1';
    btn.replaceChildren(icon('bifa'), 'Copiat');
    setTimeout(() => { btn.replaceChildren(...kids); delete btn.dataset.flash; }, 1200);
  }

  // ---------------------------------------------------------------- api
  async function api(path, { method = 'GET', body, blob } = {}) {
    let res;
    try {
      res = await fetch('/api/admin' + path, {
        method,
        headers: { Authorization: 'Bearer ' + key, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw Object.assign(new Error('net'), { net: true });
    }
    if (res.status === 401) {
      lock('Cheie greșită.');
      throw Object.assign(new Error('401'), { status: 401 });
    }
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw Object.assign(new Error(e.message || e.error || res.statusText), { code: e.error, status: res.status });
    }
    return blob ? res.blob() : res.json();
  }

  // ---------------------------------------------------------------- sheet (one dialog for every sheet)
  let onSheetClose = null;
  function sheet(title, kids, { cls = '', onClose } = {}) {
    if (dlg.open) { const f = onSheetClose; onSheetClose = null; dlg.close(); f?.(); }
    document.body.append(toasts);
    onSheetClose = onClose || null;
    dlg.className = cls;
    dlg.setAttribute('aria-labelledby', 'dlg-title');
    dlg.replaceChildren(h('div', { class: 'sh' },
      h('div', { class: 'sh__head' }, h('h2', { class: 'sh__title', id: 'dlg-title' }, title),
        h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Închide', onclick: closeSheet }, icon('inchide'))),
      h('div', { class: 'sh__body' }, kids)));
    dlg.showModal();
    dlg.append(toasts); // the top layer would hide toasts that belong to this sheet
  }
  function closeSheet() { if (dlg.open) dlg.close(); }
  dlg.addEventListener('close', () => {
    if (dlg.open) return; // a newer sheet opened in the meantime
    document.body.append(toasts);
    const f = onSheetClose;
    onSheetClose = null;
    dlg.replaceChildren();
    f?.();
  });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) closeSheet(); });

  function ask(title, text, act) {
    return new Promise((resolve) => {
      let yes = false;
      const no = h('button', { class: 'btn btn--ghost', type: 'button', onclick: closeSheet }, 'Renunță');
      sheet(title, [h('p', {}, text), h('div', { class: 'sh__acts' }, no,
        h('button', { class: 'btn btn--stop', type: 'button', onclick: () => { yes = true; closeSheet(); } }, act))],
      { onClose: () => resolve(yes) });
      no.focus();
    });
  }

  // ---------------------------------------------------------------- regions
  // Not redrawn while the sheet is open or while focus sits inside (keyboard focus or a field); retried on the next tick.
  function holdsFocus(el) {
    const a = document.activeElement;
    if (!a || a === document.body || !el.contains(a)) return false;
    if (a.matches('input, textarea')) return true;
    try { return a.matches(':focus-visible'); } catch { return true; }
  }
  function patch(r, data, draw) {
    const sig = JSON.stringify(data);
    if (sig === r.sig) return;
    if (dlg.open || holdsFocus(r.el)) return;
    r.sig = sig;
    r.el.replaceChildren(...[draw(data)].flat(Infinity).filter((x) => x != null && x !== false));
  }
  const empty = (title, sub, btn) => h('div', { class: 'empty' }, h('p', { class: 'empty__t' }, title), sub && h('p', { class: 'dim' }, sub), btn);
  const retryBtn = () => h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => refresh(true) }, icon('reincarca'), 'Încearcă din nou');

  // ---------------------------------------------------------------- gate, lock, boot
  function lock(message) {
    key = null;
    try { sessionStorage.removeItem(KEY_NAME); sessionStorage.removeItem(MEM_NAME); } catch {}
    mem.clear();
    clearInterval(refreshTimer); clearInterval(tickTimer);
    closeSheet();
    freeReview();
    overview = null; tickets = []; events = []; tkLoaded = evLoaded = false; selected.clear();
    $('#view').replaceChildren();
    $('#app').hidden = true;
    $('#print').hidden = true;
    $('#print').replaceChildren();
    $('#gate').hidden = false;
    $('#gate-err').textContent = message || '';
    $('#key').value = '';
    $('#key').focus();
  }

  $('#gate-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#gate-go');
    if (btn.disabled) return;
    key = $('#key').value.trim();
    if (!key) return;
    $('#gate-err').textContent = '';
    btn.disabled = true;
    btn.textContent = 'Se verifică…';
    let o;
    try { o = await api('/overview'); } catch (e) {
      if (e.status !== 401) { key = null; $('#gate-err').textContent = NET_MSG; }
      return;
    } finally { btn.disabled = false; btn.textContent = 'Intră'; }
    try { sessionStorage.setItem(KEY_NAME, key); } catch {}
    begin(o);
  });
  $('#logout').addEventListener('click', () => lock(''));
  $('#live').addEventListener('click', () => refresh(true));

  function begin(o) {
    overview = o;
    remember(o.liveSessions);
    lastOk = Date.now(); lastFailed = false;
    $('#gate').hidden = true;
    $('#app').hidden = false;
    clearInterval(refreshTimer); clearInterval(tickTimer);
    refreshTimer = setInterval(() => refresh(), 5000);
    tickTimer = setInterval(tick, 1000);
    route();
  }

  for (const a of document.querySelectorAll('.tabs a')) a.prepend(icon(a.dataset.icon));
  $('#logout').prepend(icon('iesire'));
  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

  // ---------------------------------------------------------------- refresh and the live line
  const isOffline = () => lastFailed && Date.now() - lastOk > 15000;

  async function refresh(byTap) {
    if (!key || document.hidden) return;
    if (fetching) { pending = true; return; }
    fetching = true; pending = false; manual = !!byTap;
    tickLive();
    let ok = false;
    try {
      const o = await api('/overview');
      if (!key) return;
      overview = o;
      remember(o.liveSessions);
      if (tab === 'bilete') await loadTickets();
      if (tab === 'jurnal') await loadEvents();
      ok = true;
    } catch (e) {
      if (e.status === 401) return;
    } finally {
      fetching = false; manual = false;
    }
    if (!key) return;
    if (ok) { lastOk = Date.now(); lastFailed = false; pulse(); } else lastFailed = true;
    render();
    tickLive();
    if (pending) refresh();
  }

  function pulse() {
    const d = $('#live .live__dot');
    d.classList.remove('is-pulse');
    void d.offsetWidth;
    d.classList.add('is-pulse');
  }

  function tickLive() {
    const age = Math.max(0, Math.round((Date.now() - lastOk) / 1000));
    const bad = lastFailed || age > 15;
    const busyNow = fetching && manual;
    $('#live').classList.toggle('live--bad', bad && !busyNow);
    $('#live-text').textContent = busyNow ? 'se actualizează…' : bad ? 'fără legătură de ' + agoS(age) : 'actualizat acum ' + agoS(age);
  }

  function tick() {
    if (!key) return;
    tickTimes();
    tickLive();
    render();
  }

  // ---------------------------------------------------------------- tabs
  const TABS = {
    acum: { build: buildAcum, update: updateAcum },
    bilete: { build: buildBilete, update: updateBilete },
    verificat: { build: buildReview, update: updateReview },
    jurnal: { build: buildJurnal, update: updateJurnal },
  };

  function route() {
    const name = location.hash.slice(1);
    show(TABS[name] ? name : 'acum');
  }
  function go(name) {
    closeSheet();
    if (location.hash.slice(1) === name) show(name); else location.hash = name;
  }
  function show(name) {
    if (!key) return;
    closeSheet();
    freeReview();
    tab = name;
    reg = {};
    for (const a of document.querySelectorAll('.tabs a')) {
      if (a.dataset.tab === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
    const view = $('#view');
    view.replaceChildren();
    TABS[name].build(view);
    render();
    window.scrollTo(0, 0);
    refresh();
  }
  function render() {
    if (!overview || !key) return;
    const r = (overview.liveSessions || []).filter((s) => s.state === 'review').length;
    const b = $('#badge');
    b.hidden = !r;
    b.textContent = r;
    TABS[tab].update();
  }

  // ================================================================ tab Acum

  function buildAcum(root) {
    reg.state = R(h('section', { class: 'state state--ok', 'aria-live': 'polite' }));
    reg.vitals = R(h('section', { class: 'vitals' }));
    reg.people = R(h('section', { class: 'people' }));
    reg.health = R(h('section', { class: 'health' }));
    reg.numbers = R(h('div', { class: 'numbers__in' }));
    reg.gens = R(h('section', { class: 'gens' }));
    reg.clips = R(h('section', { class: 'clips' }));
    const sw = h('button', { class: 'switch', type: 'button', role: 'switch', 'aria-checked': 'true', 'aria-labelledby': 'pause-t', onclick: togglePause },
      h('span', { class: 'switch__track' }, h('span', { class: 'switch__thumb' })));
    const pchip = h('span', { class: 'chip chip--ok' }, 'Pornită');
    const pwords = h('p', { class: 'pause__w' });
    pauseEls = { sw, pchip, pwords };
    const pause = h('section', { class: 'pause' }, h('div', {}, h('p', { class: 'pause__t' }, h('span', { id: 'pause-t' }, 'Generarea de clipuri'), pchip), pwords), sw);
    const numbers = h('details', { class: 'numbers' }, h('summary', {}, 'Toate cifrele'), reg.numbers.el);
    root.append(h('div', { class: 'acum' },
      h('div', { class: 'acum__a' }, reg.state.el, reg.vitals.el, reg.people.el),
      h('div', { class: 'acum__b' }, pause, reg.health.el, numbers, reg.gens.el, reg.clips.el)));
  }

  function updateAcum() {
    const o = overview, now = Date.now(), c = o.counters || {};
    const live = o.liveSessions || [];
    const count = (st) => live.filter((s) => s.state === st).length;
    const r = count('review'), g = count('generating'), q = count('queued');
    const k = live.filter((s) => isStuck(s, now)).length;

    patch(reg.state, stateRules(o, { offline: isOffline(), lastOk: new Date(lastOk).toISOString(), now }), drawState);
    patch(reg.vitals, { q, g, r, k, cap: live.filter((s) => CAPTURE.includes(s.state)).length, real: c.realJobsToday || 0, daily: c.dailyCap || 0 }, drawVitals);

    const on = !o.paused;
    pauseEls.sw.setAttribute('aria-checked', String(on));
    pauseEls.sw.disabled = pauseBusy;
    const say = pauseSay(o, now);
    pauseEls.pchip.className = 'chip chip--' + say.tone;
    pauseEls.pchip.textContent = say.word;
    pauseEls.pwords.textContent = say.text;

    const rank = (s) => ({ review: 0, generating: 1, queued: 2 })[s.state] ?? 3;
    const people = [...live].sort((a, b) => rank(a) - rank(b)
      || (rank(a) < 3 ? Date.parse(a.updatedAt) - Date.parse(b.updatedAt) : Date.parse(b.updatedAt) - Date.parse(a.updatedAt)));
    patch(reg.people, { n: people.length, rows: people.slice(0, 50).map((s) => ({ ...s, stuck: isStuck(s, now) })) }, drawPeople);

    const cronAge = o.lastCron ? (now - Date.parse(o.lastCron)) / 1000 : null;
    patch(reg.health, { alive: !!o.runnerAlive, seen: o.runnerSeenAt || null, mode: o.verifierMode, cron: o.lastCron || null,
      band: cronAge == null || cronAge > 300 ? 'bad' : cronAge > 150 ? 'warn' : 'ok' }, drawHealth);
    patch(reg.numbers, { t: c.tickets || {}, s: c.sessions || {}, j: c.jobs || {}, clips: c.clips || 0 }, drawNumbers);
    patch(reg.gens, (o.recentJobs || []).map((j) => ({ ...j, who: mem.get(j.sessionId) || null })), drawGens);
    patch(reg.clips, (o.recentClips || []).map((x) => ({ ...x, who: mem.get(x.sessionId) || null })), drawClips);
  }

  function drawState(rules) {
    const top = rules[0];
    reg.state.el.className = 'state state--' + top.tone;
    const also = top.key === 'offline' ? [] : rules.slice(1).filter((x) => x.chip);
    const label = { retry: 'Încearcă din nou', review: 'Verifică acum', resume: 'Pornește generarea' }[top.btn];
    return [
      h('p', { class: 'state__tag' }, h('span', { class: 'confetto' }), top.tag),
      h('h1', { class: 'state__say' }, top.say),
      h('p', { class: 'state__why' }, parts(top.why)),
      label && h('button', { class: 'btn btn--primary', type: 'button', onclick: (e) => stateAction(top.btn, e.currentTarget) }, label),
      also.length > 0 && h('ul', { class: 'state__also' }, also.map((x) => h('li', {}, chip(x.chip, x.tone)))),
    ];
  }
  function stateAction(what, btn) {
    if (what === 'retry') return refresh(true);
    if (what === 'review') return go('verificat');
    if (what === 'resume') return busy(btn, () => setPaused(false));
  }

  function drawVitals(d) {
    const pct = d.daily ? Math.min(100, Math.round((d.real / d.daily) * 100)) : 100;
    const cell = (tag, attrs, l, v, s) => h(tag, { class: 'vital', ...attrs }, h('span', { class: 'vital__l' }, l), v, h('span', { class: 'vital__s' }, s));
    return [
      cell('div', {}, 'La rând', h('span', { class: 'vital__v' }, d.q), d.g === 1 ? 'un clip se generează' : d.g ? `${d.g} se generează` : 'nimic în lucru'),
      cell('a', { href: '#verificat' }, 'De verificat', h('span', { class: 'vital__v' + (d.r ? ' vital__v--you' : '') }, d.r), d.r ? 'așteaptă decizia ta' : 'nimic de hotărât'),
      cell('div', {}, 'Își fac pozele', h('span', { class: 'vital__v' }, d.cap), d.k ? h('span', { class: 't-warn' }, d.k === 1 ? 'unul stă pe loc' : `${d.k} stau pe loc`) : 'în fața camerei'),
      h('div', { class: 'vital' }, h('span', { class: 'vital__l' }, 'Generate azi'),
        h('span', { class: 'vital__v' }, d.real, h('span', { class: 'vital__of' }, `din ${d.daily}`)),
        h('div', { class: 'bar', role: 'progressbar', 'aria-label': 'Generate azi', 'aria-valuemin': 0, 'aria-valuemax': d.daily, 'aria-valuenow': Math.min(d.real, d.daily) },
          h('div', { class: 'bar__f' + (pct >= 100 ? ' bar__f--bad' : pct >= 80 ? ' bar__f--warn' : ''), style: `width:${pct}%` }))),
    ];
  }

  function drawPeople(d) {
    const title = h('h2', { class: 'sec__t' }, 'Acum în flux', h('span', { class: 'sec__n' }, d.n));
    if (!d.n) return [title, empty('Nimeni în flux acum.', 'Când cineva își deschide biletul, apare aici.')];
    return [title, h('div', { class: 'list' }, d.rows.map((s) => {
      const [word, tone] = STATE[s.state] || [s.state, 'quiet'];
      return h('button', { class: 'lrow', type: 'button', onclick: () => personSheet(s) },
        h('span', { class: 'lrow__l1' }, h('span', { class: 'mono' }, s.ticketCode), chip(word, tone)),
        h('span', { class: 'lrow__l2' }, h('span', {}, s.holder || 'fără nume'), h('span', { 'aria-hidden': 'true' }, '·'),
          s.stuck ? h('span', { class: 'lrow__stuck' }, icon('ceas', 'ic--sm'), tAgo(s.updatedAt, 'stă de ')) : tAgo(s.updatedAt, 'de ')));
    })), d.n > 50 && h('p', { class: 'more' }, `și încă ${d.n - 50}`)];
  }

  function personSheet(s) {
    const [word] = STATE[s.state] || [s.state];
    const close = h('button', { class: 'btn btn--danger', type: 'button', onclick: () => closeSession(s) }, 'Închide sesiunea');
    sheet(h('span', { class: 'mono' }, s.ticketCode), [
      h('p', { class: 'sh__big' }, s.holder || 'fără nume'),
      h('p', {}, word + '.'),
      h('p', { class: 'dim' }, tAgo(s.updatedAt, 'Ultima mișcare: acum ', '.')),
      h('div', { class: 'sh__stack' },
        s.state === 'review' && h('button', { class: 'btn btn--primary btn--big', type: 'button', onclick: () => { rvFocus = s.id; go('verificat'); } }, 'Verifică acum'),
        h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => { jSession = s.id; jQ = ''; go('jurnal'); } }, icon('jurnal'), 'Vezi jurnalul lui'),
        h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => { tkQ = s.ticketCode; tkStatus = ''; go('bilete'); } }, icon('bilet'), 'Vezi biletul'),
        CAPTURE.includes(s.state) && close),
    ]);
  }
  async function closeSession(s) {
    if (!(await ask(`Închizi sesiunea biletului ${s.ticketCode}?`, 'Omul pierde pozele făcute până acum. Biletul rămâne liber și poate fi deschis din nou.', 'Închide sesiunea'))) return;
    try {
      await api(`/session/${s.id}/expire`, { method: 'POST' });
      toast('Sesiune închisă.');
      refresh(true);
    } catch (e) { fail(e); }
  }

  async function setPaused(paused) {
    await api('/pause', { method: 'POST', body: { paused } });
    overview.paused = paused;
    if (!paused) toast('Generarea e pornită.');
    render();
    refresh();
  }
  async function togglePause() {
    if (pauseBusy || !overview) return;
    const turnOff = !overview.paused;
    if (turnOff && !(await ask('Oprești generarea?', 'Cât e oprită, cine cere clip primește clipul pregătit, nu unul cu el, iar biletul lui se consumă. O poți porni la loc oricând.', 'Oprește generarea'))) return;
    pauseBusy = true;
    render();
    try { await setPaused(turnOff); } catch (e) { fail(e); } finally { pauseBusy = false; render(); }
  }

  function drawHealth(d) {
    const row = (name, c, detail) => h('div', { class: 'hrow' }, h('span', {}, name), c, h('span', { class: 'hrow__d' }, detail));
    const cron = { ok: ['La zi', 'ok'], warn: ['Întârzie', 'warn'], bad: ['Oprită', 'bad'] }[d.band];
    return [
      h('h2', { class: 'sec__t' }, 'Ce merge'),
      h('div', { class: 'list' },
        row('Generatorul', d.alive ? chip('Pornit', 'ok') : chip('Nu răspunde', 'bad'), d.seen ? tAgo(d.seen, 'ultimul semn acum ') : 'niciun semn încă'),
        row('Verificarea pozelor', d.mode === 'claude' ? chip('Cu AI', 'ok') : chip('Simulată', 'warn'), d.mode === 'claude' ? 'fiecare poză e verificată' : 'trece orice poză'),
        row('Curățenia automată', chip(cron[0], cron[1]), d.cron ? tAgo(d.cron, 'a rulat acum ') : 'n-a rulat niciodată')),
    ];
  }

  function drawNumbers(d) {
    const ses = [...Object.keys(STATE), ...Object.keys(d.s).filter((k) => !STATE[k])].filter((k) => d.s[k]).map((k) => [k, d.s[k]]);
    return [
      h('p', {}, h('b', {}, 'Bilete: '), [[d.t.free, 'liber', 'libere'], [d.t.used, 'folosit', 'folosite'], [d.t.blocked, 'blocat', 'blocate']].map(([n, one, many]) => `${n || 0} ${n === 1 ? one : many}`).join(', ')),
      h('p', {}, h('b', {}, 'Oameni: '), ses.length ? ses.map(([k, n]) => `${(STATE[k] || [k])[0]}: ${n}`).join(', ') : '0'),
      h('p', {}, h('b', {}, 'Generări: '), Object.entries(JOB_COUNT).map(([k, w]) => `${d.j[k] || 0} ${w}`).join(', ')),
      h('p', {}, h('b', {}, 'Clipuri păstrate: '), d.clips),
    ];
  }

  function drawGens(jobs) {
    const paid = jobs.filter((j) => j.source === 'real' && j.costUsd > 0);
    const sum = paid.reduce((a, j) => a + Number(j.costUsd), 0);
    return [
      h('h2', { class: 'sec__t' }, 'Ultimele generări'),
      paid.length > 0 && h('p', { class: 'sec__note' }, `Ultimele ${paid.length} plătite au costat ${money(sum)}.`),
      jobs.length ? h('div', { class: 'list' }, jobs.map((j) => {
        const [word, tone] = JOB[j.state] || [j.state, 'quiet'];
        const sub = (j.source === 'real' ? 'plătită' + (j.costUsd > 0 ? ', ' + money(j.costUsd) : '') : 'clip pregătit, fără cost')
          + (j.attempts > 1 ? `, ${j.attempts} încercări` : '') + ', ';
        return h('button', { class: 'lrow', type: 'button', onclick: () => { jSession = j.sessionId; jQ = ''; go('jurnal'); } },
          h('span', { class: 'lrow__l1' }, whoNode(j, 'Generare'), chip(word, tone)),
          h('span', { class: 'lrow__l2' }, h('span', {}, sub, tAgo(j.createdAt, 'acum '))));
      })) : empty('Nicio generare încă.'),
    ];
  }

  function drawClips(clips) {
    return [
      h('h2', { class: 'sec__t' }, 'Clipuri recente'),
      clips.length ? h('div', { class: 'list' }, clips.map((c) => h('button', { class: 'lrow', type: 'button', onclick: () => clipSheet(c) },
        h('span', { class: 'lrow__l1' }, whoNode(c, 'Clip')),
        h('span', { class: 'lrow__l2' }, h('span', {}, (c.source === 'real' ? 'generat' : 'pregătit') + ', ', tAgo(c.createdAt, 'acum '),
          c.deleteAfter ? `, ${Date.parse(c.deleteAfter) <= Date.now() ? 'șters pe' : 'se șterge singur pe'} ${dayMonth(c.deleteAfter)}, ${hm(c.deleteAfter)}` : ''))))) : empty('Niciun clip încă.'),
    ];
  }

  // A clip player that loads its blob once; returns {node, free}.
  function clipPlayer(clipId, isOpen, on = {}) {
    let url = null, dead = false;
    const box = h('div', { class: 'clipbox' });
    const load = async () => {
      box.replaceChildren(h('p', { class: 'dim' }, 'Se încarcă clipul…'));
      try {
        const b = await api(`/clip/${clipId}/video`, { blob: true });
        if (dead || !isOpen()) return;
        url = URL.createObjectURL(b);
        box.replaceChildren(h('video', { src: url, controls: true, playsinline: true, preload: 'metadata' }));
        on.ready?.();
      } catch (e) {
        if (dead || e.status === 401) return;
        if (e.status === 410) on.gone?.();
        box.replaceChildren(...(e.status === 410 ? [h('p', {}, 'Clipul a fost șters.')]
          : [h('p', {}, 'Clipul nu se poate încărca.'), h('button', { class: 'btn btn--ghost', type: 'button', onclick: load }, icon('reincarca'), 'Încearcă din nou')]));
      }
    };
    load();
    return { node: box, free: () => { dead = true; if (url) URL.revokeObjectURL(url); url = null; } };
  }

  function clipSheet(c) {
    let acts = null;
    const player = clipPlayer(c.id, () => dlg.open, { gone: () => { if (acts) acts.hidden = true; } });
    const copy = h('button', { class: 'btn btn--ghost', type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(`${location.origin}/c/${c.id}`); flash(copy); }
      catch { toast('N-am putut copia linkul.', true); }
    } }, icon('copiaza'), 'Copiază linkul clipului');
    acts = h('div', { class: 'sh__stack', hidden: !!c.deleteAfter && Date.parse(c.deleteAfter) <= Date.now() }, copy,
      h('button', { class: 'btn btn--danger', type: 'button', onclick: () => deleteClip(c.id) }, icon('cos'), 'Șterge clipul'));
    sheet(whoNode(c, 'Clip'), [player.node, acts], { onClose: player.free });
  }

  async function deleteClip(id, btn, after) {
    if (!(await ask('Ștergi clipul?', 'Nu se mai poate recupera, iar linkul omului nu va mai merge.', 'Șterge clipul'))) return;
    const work = async () => { await api('/clip/' + id, { method: 'DELETE' }); toast('Clip șters.'); after?.(); refresh(true); };
    if (btn) return busy(btn, work);
    try { await work(); } catch (e) { fail(e); }
  }

  // ================================================================ tab De verificat

  function freeReview() {
    for (const u of rvMedia.urls) URL.revokeObjectURL(u);
    rvMedia.clip?.free();
    rvMedia = { gen: rvMedia.gen + 1, urls: [], photos: [] };
  }
  const reviewList = () => (overview?.liveSessions || []).filter((s) => s.state === 'review')
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));

  function buildReview(root) {
    const label = h('span', {});
    const step = (d) => {
      const list = reviewList();
      const i = list.findIndex((s) => s.id === rvCur);
      if (list.length > 1) { rvCur = list[(i + d + list.length) % list.length].id; render(); }
    };
    const nav = h('div', { class: 'rv-nav', hidden: true },
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Precedentul', onclick: () => step(-1) }, icon('stanga')), label,
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Următorul', onclick: () => step(1) }, icon('dreapta')));
    rvEls = { nav, label };
    reg.rv = R(h('div', {}));
    root.append(h('div', { class: 'rv-head' }, h('h1', { class: 'title' }, 'De verificat'), nav), reg.rv.el);
  }

  function updateReview() {
    const list = reviewList();
    if (rvCur && !list.some((s) => s.id === rvCur)) {
      if (!rvDecided.has(rvCur)) toast('A fost hotărât deja din altă parte.');
      rvCur = null;
    }
    if (rvFocus && list.some((s) => s.id === rvFocus)) rvCur = rvFocus;
    rvFocus = null;
    if (!rvCur && list.length) rvCur = list[0].id;
    const i = list.findIndex((s) => s.id === rvCur);
    rvEls.nav.hidden = list.length < 2;
    rvEls.label.textContent = `${i + 1} din ${list.length}`;
    const s = list[i];
    patch(reg.rv, s ? { id: s.id, clipId: s.clipId || null } : null, drawReview);
    if (s && reg.rvWho) patch(reg.rvWho, { code: s.ticketCode, holder: s.holder, reason: s.failReason || null, at: s.updatedAt }, drawWho);
  }

  function drawWho(d) {
    return [
      h('span', { class: 'mono' }, d.code),
      h('p', { class: 'rv-who__name' }, d.holder || 'fără nume'),
      h('p', { class: 'rv-who__meta' }, d.reason && chip(REASON[d.reason] ?? d.reason, 'warn'), tAgo(d.at, 'așteaptă de ')),
    ];
  }

  function drawReview(d) {
    freeReview();
    reg.rvWho = null;
    if (!d) {
      return h('div', { class: 'empty empty--center' }, icon('bifa', 'ic--big'), h('p', { class: 'empty__t' }, 'Nimic de verificat.'),
        h('p', { class: 'dim' }, 'Când un clip are nevoie de ochiul tău, apare aici și pe fila „De verificat”.'),
        h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => go('acum') }, 'Înapoi la Acum'));
    }
    const gen = rvMedia.gen;
    const who = h('div', { class: 'rv-who' });
    reg.rvWho = R(who);

    // Approve only with a clip that is here, loaded and not deleted (the server would accept it otherwise).
    let loaded = false, gone = !d.clipId, sending = false;
    const canApprove = () => !gone && loaded && !sending;
    const noclip = (title, text) => h('div', { class: 'noclip' }, icon('alerta'), h('p', { class: 'empty__t' }, title), h('p', { class: 'dim' }, text));
    const clip = h('div', { class: 'rv-clip' });
    const hint = h('p', { class: 'rv-hint dim' }, d.clipId ? 'Compară clipul cu pozele, apoi hotărăște.' : 'Fără clip nu ai ce aproba.');
    let del = null, yes = null;
    const clipGone = () => {
      if (gen !== rvMedia.gen) return;
      gone = true;
      rvMedia.clip?.free();
      clip.replaceChildren(noclip('Clipul a fost șters.', 'Poți doar să respingi, ca biletul lui să rămână liber.'));
      if (yes) yes.disabled = true;
      del?.remove();
      hint.textContent = 'Fără clip nu ai ce aproba.';
    };
    if (d.clipId) {
      rvMedia.clip = clipPlayer(d.clipId, () => gen === rvMedia.gen, { ready: () => { loaded = true; if (yes) yes.disabled = !canApprove(); }, gone: clipGone });
      clip.append(rvMedia.clip.node);
      del = h('button', { class: 'btn btn--text t-bad rv-del', type: 'button', onclick: (e) => deleteClip(d.clipId, e.currentTarget, clipGone) }, 'Șterge doar clipul');
    } else {
      clip.append(noclip('Fără clip.', 'Pentru omul acesta nu s-a generat niciun clip. Poți doar să respingi, ca biletul lui să rămână liber.'));
    }

    const tiles = SLOTS.map(([, word], idx) => h('button', { class: 'ph__tile', type: 'button', disabled: true, 'aria-label': word, onclick: () => photoSheet(idx) }, '…'));
    const photos = h('div', { class: 'rv-photos' }, SLOTS.map(([, word], idx) => h('figure', { class: 'ph' }, tiles[idx], h('figcaption', {}, word))));
    SLOTS.forEach(async ([slot, word], idx) => {
      try {
        const b = await api(`/session/${d.id}/photo/${slot}`, { blob: true });
        if (gen !== rvMedia.gen) return;
        const u = URL.createObjectURL(b);
        rvMedia.urls.push(u);
        rvMedia.photos[idx] = u;
        tiles[idx].replaceChildren(h('img', { src: u, alt: word }));
        tiles[idx].disabled = false;
      } catch (e) {
        if (gen !== rvMedia.gen || e.status === 401) return;
        tiles[idx].replaceChildren(e.status === 404 ? 'lipsește' : 'nu s-a încărcat');
      }
    });

    const no = h('button', { class: 'btn btn--danger btn--big', type: 'button' }, 'Respinge');
    yes = h('button', { class: 'btn btn--primary btn--big', type: 'button', disabled: !canApprove() }, 'Aprobă');
    const decided = (msg) => {
      rvDecided.add(d.id);
      overview.liveSessions = overview.liveSessions.filter((s) => s.id !== d.id);
      toast(msg);
      render();
      refresh(true);
    };
    yes.addEventListener('click', async () => {
      if (yes.disabled || !canApprove()) return;
      sending = true;
      yes.disabled = no.disabled = true;
      yes.textContent = 'Se aprobă…';
      try { await api(`/session/${d.id}/approve`, { method: 'POST' }); decided('Clip aprobat. Omul îl primește acum.'); }
      catch (e) { fail(e); sending = false; yes.textContent = 'Aprobă'; yes.disabled = !canApprove(); no.disabled = false; }
    });
    no.addEventListener('click', async () => {
      const code = reviewList().find((s) => s.id === d.id)?.ticketCode || '';
      const ok = !gone
        ? await ask('Respingi clipul?', `Clipul se șterge și omul nu-l mai primește. Biletul ${code} rămâne liber, deci poate încerca din nou.`, 'Respinge clipul')
        : await ask('Respingi cererea?', `Biletul ${code} rămâne liber, deci omul poate încerca din nou.`, 'Respinge');
      if (!ok || no.disabled) return;
      sending = true;
      yes.disabled = no.disabled = true;
      try { await api(`/session/${d.id}/reject`, { method: 'POST' }); decided(!gone ? 'Clip respins. Biletul rămâne liber.' : 'Cerere respinsă. Biletul rămâne liber.'); }
      catch (e) { fail(e); sending = false; yes.disabled = !canApprove(); no.disabled = false; }
    });

    return h('div', { class: 'rv' }, who, clip, photos, hint, del,
      h('div', { class: 'rv-bar' }, no, yes));
  }

  function photoSheet(idx) {
    const have = SLOTS.map((_, i) => i).filter((i) => rvMedia.photos[i]);
    if (!have.length) return;
    let at = idx;
    const title = h('span', {});
    const img = h('img', { class: 'photo-big', alt: '' });
    const showAt = () => { img.src = rvMedia.photos[at]; img.alt = SLOTS[at][1]; title.textContent = SLOTS[at][1]; };
    const step = (dir) => { const p = have.indexOf(at); at = have[(p + dir + have.length) % have.length]; showAt(); };
    showAt();
    sheet(title, [img, have.length > 1 && h('div', { class: 'photo-nav' },
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Poza de dinainte', onclick: () => step(-1) }, icon('stanga')),
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Poza următoare', onclick: () => step(1) }, icon('dreapta')))],
    { cls: 'dlg--photo' });
  }

  // ================================================================ tab Bilete

  async function loadTickets() {
    try { tickets = await api('/tickets'); tkLoaded = true; tkErr = false; } catch (e) { if (e.status === 401) throw e; tkErr = true; }
  }

  function buildBilete(root) {
    const prnLabel = h('span', {}, 'Tipărește');
    const prn = h('button', { class: 'btn btn--ghost', type: 'button', onclick: openPrint }, icon('tipareste'), prnLabel);
    const clr = h('button', { class: 'btn btn--text', type: 'button', hidden: true, onclick: () => { selected.clear(); reg.tkList.sig = null; render(); } }, 'Golește selecția');
    const q = h('input', { type: 'search', class: 'field__input', placeholder: 'Caută cod sau nume', 'aria-label': 'Caută cod sau nume', value: tkQ, autocomplete: 'off',
      oninput: () => { tkQ = q.value; tkLimit = 300; x.hidden = !tkQ; render(); } });
    const x = h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Golește căutarea', hidden: !tkQ,
      onclick: () => { q.value = ''; tkQ = ''; x.hidden = true; q.focus(); render(); } }, icon('inchide'));
    const filters = [['', 'Toate'], ['free', 'Libere'], ['used', 'Folosite'], ['blocked', 'Blocate']].map(([st, word]) => {
      const b = h('button', { class: 'chipbtn', type: 'button', role: 'radio', 'aria-checked': String(tkStatus === st), onclick: () => { tkStatus = st; tkLimit = 300; render(); } },
        h('span', { class: 'chip chip--plain' }, word));
      return { st, word, b };
    });
    tkEls = { prn, prnLabel, clr, q, x, filters };
    reg.tkList = R(h('div', {}));
    root.append(
      h('div', { class: 'head' }, h('h1', { class: 'title' }, 'Bilete')),
      h('div', { class: 'tk-acts' }, h('button', { class: 'btn btn--primary', type: 'button', onclick: addSheet }, icon('plus'), 'Adaugă bilete'), prn, clr),
      h('div', { class: 'search' }, icon('cauta'), q, x),
      h('div', { class: 'chips-scroll', role: 'radiogroup', 'aria-label': 'Starea biletului' }, filters.map((f) => f.b)),
      reg.tkList.el);
  }

  function updateBilete() {
    const n = { '': tickets.length, free: 0, used: 0, blocked: 0 };
    for (const t of tickets) n[t.status] = (n[t.status] || 0) + 1;
    for (const f of tkEls.filters) {
      f.b.firstChild.textContent = `${f.word} ${n[f.st]}`;
      f.b.setAttribute('aria-checked', String(tkStatus === f.st));
    }
    const sel = tickets.filter((t) => selected.has(t.code)).length;
    tkEls.prnLabel.textContent = sel ? `Tipărește ${sel} alese` : n.free ? `Tipărește cele ${n.free} libere` : 'Tipărește';
    tkEls.prn.disabled = !sel && !n.free;
    tkEls.clr.hidden = !sel;

    const live = new Set((overview.liveSessions || []).map((s) => s.ticketCode));
    const list = filterTickets(tickets, tkQ, tkStatus);
    let data;
    if (!tkLoaded) data = { mode: tkErr ? 'err' : 'wait' };
    else if (!tickets.length) data = { mode: 'none' };
    else if (!list.length) data = { mode: 'nomatch' };
    else data = { mode: 'list', k: list.length, n: tickets.length, more: list.length > tkLimit,
      rows: list.slice(0, tkLimit).map((t) => ({ code: t.code, holder: t.holder || '', status: t.status, live: t.status === 'free' && live.has(t.code) })) };
    patch(reg.tkList, data, drawTickets);
  }

  function drawTickets(d) {
    if (d.mode === 'wait') return null;
    if (d.mode === 'err') return empty('Nu pot încărca biletele.', null, retryBtn());
    if (d.mode === 'none') return empty('Niciun bilet încă.', 'Adaugă primele bilete, apoi tipărește-le sau trimite linkul.');
    if (d.mode === 'nomatch') {
      return empty('Niciun bilet nu se potrivește.', null, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => {
        tkQ = ''; tkStatus = ''; tkEls.q.value = ''; tkEls.x.hidden = true; render();
      } }, 'Arată toate biletele'));
    }
    return [
      h('p', { class: 'tk-count' }, d.k === d.n ? plural(d.k, 'un bilet', 'bilete') : `${d.k} din ${plural(d.n, 'un bilet', 'bilete')}`),
      h('div', { class: 'tklist' }, d.rows.map(tkRow)),
      d.more && h('div', { class: 'tk-more' }, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => { tkLimit += 300; render(); } }, 'Arată încă 300')),
    ];
  }

  function tkChip(t) {
    const [word, tone] = t.live ? ['În flux acum', 'on'] : TICKET[t.status] || [t.status, 'quiet'];
    return chip(word, tone);
  }

  function tkRow(t) {
    const open = () => ticketSheet(t.code);
    const pick = h('input', { type: 'checkbox', checked: selected.has(t.code), 'aria-label': 'Alege ' + t.code,
      onchange: () => { if (pick.checked) selected.add(t.code); else selected.delete(t.code); render(); } });
    const link = h('button', { class: 'btn btn--ghost btn--row', type: 'button', onclick: () => copyLink(t.code, link) },
      icon('copiaza'), h('span', { class: 'ph-only' }, 'Link'), h('span', { class: 'dt-only' }, 'Copiază linkul'));
    const qr = h('button', { class: 'btn btn--ghost btn--row', type: 'button', onclick: () => copyQr(t.code, qr) },
      icon('qr'), h('span', { class: 'ph-only' }, 'QR'), h('span', { class: 'dt-only' }, 'Copiază QR'));
    return h('div', { class: 'tk' },
      h('label', { class: 'pick' }, pick),
      h('button', { class: 'tk__code mono', type: 'button', onclick: open }, t.code),
      h('button', { class: 'tk__name', type: 'button', onclick: open }, t.holder || 'fără nume'),
      tkChip(t),
      h('span', { class: 'tk__link mono dt-only' }, linkOf(t.code)),
      h('div', { class: 'tk__acts' }, link, qr, h('button', { class: 'iconbtn dt-only', type: 'button', 'aria-label': 'Mai multe', onclick: open }, icon('mai'))));
  }

  // QR as an SVG built from the module matrix (no HTML strings); qrcode comes from vendor/qrcode.js.
  function qrSvg(text) {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const n = q.getModuleCount();
    const pad = 4; // quiet zone, in modules
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + pad} ${r + pad}h1v1h-1z`;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${n + 2 * pad} ${n + 2 * pad}`);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Cod QR');
    const bg = document.createElementNS(NS, 'rect');
    for (const [k, v] of Object.entries({ width: n + 2 * pad, height: n + 2 * pad, fill: '#fff' })) bg.setAttribute(k, v);
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', '#000');
    svg.append(bg, path);
    return svg;
  }

  // The same matrix on a 600 px canvas (white ground, 4 modules of quiet zone), for the PNG copy and the long-press image.
  function qrCanvas(text) {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const n = q.getModuleCount(), m = n + 8, size = 600, s = size / m;
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, size, size);
    g.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      if (!q.isDark(r, c)) continue;
      const x0 = Math.round((c + 4) * s), y0 = Math.round((r + 4) * s);
      g.fillRect(x0, y0, Math.round((c + 5) * s) - x0, Math.round((r + 5) * s) - y0);
    }
    return cv;
  }

  async function copyLink(code, btn, field) {
    try {
      await navigator.clipboard.writeText(linkOf(code));
      flash(btn);
    } catch {
      if (field) { field.focus(); field.select(); } else ticketSheet(code, true);
      toast('N-am putut copia. Linkul e selectat, copiază-l de aici.', true);
    }
  }
  async function copyQr(code, btn, inSheet) {
    try {
      if (!window.ClipboardItem || !navigator.clipboard?.write) throw new Error('no clipboard image');
      const cv = qrCanvas(linkOf(code));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Promise((ok, no) => cv.toBlob((b) => (b ? ok(b) : no(new Error('png'))), 'image/png')) })]);
      flash(btn);
    } catch {
      if (!inSheet) ticketSheet(code);
      toast('Aici nu pot copia imaginea. Ține apăsat pe cod ca s-o salvezi.', true);
    }
  }

  function ticketSheet(code, selectLink) {
    const t = tickets.find((x) => x.code === code);
    if (!t) return toast('Biletul nu mai există.', true);
    const link = linkOf(code);
    const live = (overview?.liveSessions || []).some((s) => s.ticketCode === code);
    const field = h('input', { class: 'field__input mono', readonly: true, value: link, 'aria-label': 'Linkul biletului' });
    const sid = sessionOf(code);
    const copy = h('button', { class: 'btn btn--primary btn--big', type: 'button', onclick: () => copyLink(code, copy, field) }, icon('copiaza'), 'Copiază linkul');
    const copyImg = h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => copyQr(code, copyImg, true) }, icon('qr'), 'Copiază QR-ul');
    const act = t.status === 'blocked'
      ? h('button', { class: 'btn btn--ghost', type: 'button', onclick: (e) => busy(e.currentTarget, async () => {
        await api(`/ticket/${encodeURIComponent(code)}/unblock`, { method: 'POST' });
        toast('Bilet deblocat.');
        closeSheet();
        refresh(true);
      }) }, 'Deblochează biletul')
      : h('button', { class: 'btn btn--danger', type: 'button', onclick: () => releaseTicket(code) }, 'Eliberează biletul');
    sheet(h('span', { class: 'mono' }, code), [
      h('div', { class: 'qrtile' }, h('img', { src: qrCanvas(link).toDataURL('image/png'), alt: 'Codul QR al biletului ' + code, width: 600, height: 600 })),
      h('p', { class: 'sh__big' }, t.holder || 'fără nume'),
      h('div', {}, tkChip({ ...t, live: t.status === 'free' && live })),
      field,
      h('div', { class: 'sh__stack' }, copy, copyImg,
        sid && h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => { jSession = sid; jQ = ''; go('jurnal'); } }, icon('jurnal'), 'Vezi în jurnal'),
        act),
    ]);
    if (selectLink) { field.focus(); field.select(); }
  }

  async function releaseTicket(code) {
    if (!(await ask(`Eliberezi biletul ${code}?`, 'Dacă are o sesiune deschisă, ea se închide și omul pierde ce a făcut până aici. Biletul poate fi folosit din nou, de la început.', 'Eliberează biletul'))) return;
    try {
      await api(`/ticket/${encodeURIComponent(code)}/release`, { method: 'POST' });
      toast('Bilet eliberat.');
      refresh(true);
    } catch (e) { fail(e); }
  }

  function addSheet() {
    let n = 5;
    const many = h('div', { class: 'sh__body' }), one = h('div', { class: 'sh__body', hidden: true });
    const segMany = h('button', { class: 'seg__b', type: 'button', 'aria-pressed': 'true', onclick: () => pick(true) }, 'Mai multe');
    const segOne = h('button', { class: 'seg__b', type: 'button', 'aria-pressed': 'false', onclick: () => pick(false) }, 'Unul, cu nume');
    const pick = (m) => { many.hidden = !m; one.hidden = m; segMany.setAttribute('aria-pressed', String(m)); segOne.setAttribute('aria-pressed', String(!m)); };

    const num = h('input', { class: 'field__input', type: 'number', min: 1, max: 200, value: 5, inputmode: 'numeric', 'aria-label': 'Câte bilete',
      oninput: () => set(parseInt(num.value, 10), false), onblur: () => set(n) });
    const addMany = h('button', { class: 'btn btn--primary btn--big btn--wide', type: 'button' });
    const set = (v, write = true) => {
      n = Math.min(200, Math.max(1, v || 1));
      if (write) num.value = n;
      addMany.textContent = `Adaugă ${plural(n, 'un bilet', 'bilete')}`;
    };
    set(5);
    addMany.addEventListener('click', () => busy(addMany, async () => {
      const r = await api('/tickets', { method: 'POST', body: { tickets: Array.from({ length: n }, () => ({})) } });
      toast(`Am adăugat ${plural(r.created.length, 'un bilet', 'bilete')}.`);
      closeSheet();
      refresh(true);
    }));
    many.append(
      h('div', { class: 'stepper' },
        h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Mai puține', onclick: () => set(n - 1) }, icon('minus')), num,
        h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Mai multe', onclick: () => set(n + 1) }, icon('plus'))),
      h('p', { class: 'dim' }, 'Codurile se fac singure. Le poți tipări după aceea.'),
      addMany);

    const name = h('input', { class: 'field__input', id: 'f-name', maxlength: 100, required: true, autocomplete: 'off' });
    const code = h('input', { class: 'field__input mono', id: 'f-code', maxlength: 64, autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false',
      oninput: () => { const p = code.selectionStart; code.value = code.value.toUpperCase(); code.setSelectionRange(p, p); } });
    const nameErr = h('p', { class: 'field__err', role: 'alert' }), codeErr = h('p', { class: 'field__err', role: 'alert' });
    const addOne = h('button', { class: 'btn btn--primary btn--big btn--wide', type: 'button' }, 'Adaugă biletul');
    addOne.addEventListener('click', () => {
      nameErr.textContent = codeErr.textContent = '';
      const nm = name.value.trim(), cd = code.value.trim();
      if (!nm) { nameErr.textContent = 'Scrie numele de pe bilet.'; name.focus(); return; }
      if (cd && !/^[A-Za-z0-9_-]{4,64}$/.test(cd)) { codeErr.textContent = 'Codul are între 4 și 64 de litere, cifre, - sau _.'; code.focus(); return; }
      busy(addOne, async () => {
        const r = await api('/tickets', { method: 'POST', body: { tickets: [{ holder: nm, ...(cd ? { code: cd } : {}) }] } });
        if (!r.created?.length) { codeErr.textContent = 'Codul există deja. Alege altul.'; return; }
        toast(`Am adăugat biletul ${r.created[0].code}.`);
        closeSheet();
        refresh(true);
      });
    });
    one.append(
      h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'f-name' }, 'Numele de pe bilet'), name,
        h('p', { class: 'field__hint' }, 'Omul trebuie să scrie același nume când își dă acordul.'), nameErr),
      h('div', { class: 'field' }, h('label', { class: 'field__label', for: 'f-code' }, 'Cod (opțional)'), code,
        h('p', { class: 'field__hint' }, 'Între 4 și 64 de litere, cifre, - sau _. Dacă îl lași gol, se face singur.'), codeErr),
      addOne);

    sheet('Adaugă bilete', [h('div', { class: 'seg' }, segMany, segOne), many, one]);
  }

  // Print view: A4, 8 tickets a sheet (2 x 4). The same page; the print stylesheet hides everything else.
  function openPrint() {
    const list = selected.size ? tickets.filter((t) => selected.has(t.code)) : tickets.filter((t) => t.status === 'free');
    if (!list.length) return toast('Nu sunt bilete de tipărit.', true);
    const sheets = [];
    for (let i = 0; i < list.length; i += 8) sheets.push(list.slice(i, i + 8));
    const card = (t) => h('article', { class: 'tcard' },
      h('div', { class: 'tinfo' },
        h('b', { class: 'tbrand' }, 'Confetto'),
        h('span', { class: 'ttype' }, 'Bilet'),
        h('span', { class: 'tholder' }, t.holder || ''),
        h('span', { class: 'tcode', style: `font-size:${Math.min(6.2, 40 / (t.code.length * 0.62)).toFixed(2)}mm` }, t.code),
        h('span', { class: 'thint' }, 'Scanează codul sau scrie-l în aplicație.')),
      h('div', { class: 'tqr' }, qrSvg(linkOf(t.code))));
    const root = $('#print');
    root.replaceChildren(
      h('div', { class: 'ptool noprint' },
        h('button', { class: 'btn btn--primary', type: 'button', onclick: () => window.print() }, 'Tipărește'),
        h('button', { class: 'btn btn--ghost', type: 'button', onclick: closePrint }, 'Înapoi'),
        h('span', { class: 'muted' }, `${list.length} bilete, ${sheets.length} pagini A4`)),
      ...sheets.map((s) => h('section', { class: 'sheet' }, s.map(card))));
    root.hidden = false;
    $('#app').hidden = true;
    window.scrollTo(0, 0);
  }
  function closePrint() {
    $('#print').hidden = true;
    $('#print').replaceChildren();
    $('#app').hidden = false;
  }

  // ================================================================ tab Jurnal

  async function loadEvents() {
    const forSession = jSession;
    try {
      const list = await api('/events?limit=200' + (forSession ? '&session=' + encodeURIComponent(forSession) : ''));
      if (forSession !== jSession) return; // the filter changed meanwhile; the pending refresh loads the right list
      events = list; evLoaded = true; evErr = false;
    } catch (e) { if (e.status === 401) throw e; evErr = true; }
  }

  function setSession(id) {
    jSession = id;
    jQ = '';
    if (jEls) { jEls.q.value = ''; jEls.x.hidden = true; }
    render();
    refresh(true);
  }

  function buildJurnal(root) {
    const q = h('input', { type: 'search', class: 'field__input', placeholder: 'Caută după bilet', 'aria-label': 'Caută după bilet', value: jQ, autocomplete: 'off', spellcheck: 'false',
      oninput: () => {
        const v = q.value.trim();
        x.hidden = !q.value;
        if (/^[0-9a-f]{32}$/i.test(v)) return setSession(v.toLowerCase());
        jQ = v;
        render();
      } });
    const x = h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Golește căutarea', hidden: !jQ,
      onclick: () => { q.value = ''; jQ = ''; x.hidden = true; q.focus(); render(); } }, icon('inchide'));
    const prob = h('button', { class: 'chipbtn', type: 'button', 'aria-pressed': String(jProblems),
      onclick: () => { jProblems = !jProblems; prob.setAttribute('aria-pressed', String(jProblems)); render(); } }, h('span', { class: 'chip chip--plain' }, 'Doar problemele'));
    const fword = h('span', { class: 'chip chip--plain' });
    const filter = h('div', { class: 'jfilter chipx', hidden: true }, fword,
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Șterge filtrul', onclick: () => setSession('') }, icon('inchide')));
    jEls = { q, x, prob, fword, filter };
    reg.ev = R(h('div', {}));
    root.append(
      h('div', { class: 'head' }, h('h1', { class: 'title' }, 'Jurnal'),
        h('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Reîncarcă', onclick: () => refresh(true) }, icon('reincarca'))),
      h('div', { class: 'jtools' }, h('div', { class: 'search' }, icon('cauta'), q, x), prob),
      filter, reg.ev.el);
  }

  function updateJurnal() {
    jEls.filter.hidden = !jSession;
    jEls.fword.textContent = jSession ? (mem.has(jSession) ? `Doar ${mem.get(jSession)}` : `Doar sesiunea ${short(jSession)}`) : '';
    if (!evLoaded) return patch(reg.ev, { mode: evErr ? 'err' : 'wait' }, drawEvents);
    const s = jQ.toLowerCase();
    const rows = [];
    for (const e of events) {
      if (jSession && e.sessionId !== jSession) continue; // the list may still be the unfiltered one for a moment
      const code = e.sessionId ? mem.get(e.sessionId) || null : null;
      if (s && !((code && code.toLowerCase().includes(s)) || (e.sessionId && e.sessionId.toLowerCase().startsWith(s)))) continue;
      const t = eventText(e.kind, parseDetail(e.detail), e.detail);
      if (jProblems && t.tone !== 'bad' && t.tone !== 'warn') continue;
      rows.push({ id: e.id, at: e.at, sid: e.sessionId || null, code, ...t });
    }
    const filtered = !!(jSession || s || jProblems);
    patch(reg.ev, { mode: rows.length ? 'list' : filtered ? 'nomatch' : 'none', byText: !!s, rows, full: events.length === 200 }, drawEvents);
  }

  function drawEvents(d) {
    if (d.mode === 'wait') return null;
    if (d.mode === 'err') return empty('Nu pot încărca jurnalul.', null, retryBtn());
    if (d.mode === 'none') return empty('Jurnalul e gol.');
    if (d.mode === 'nomatch') {
      return empty('Nimic pentru filtrul ales.', d.byText ? 'Jurnalul leagă o întâmplare de bilet doar pentru oamenii văzuți în flux cât a stat panoul deschis.' : null, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => {
        jProblems = false; jEls.prob.setAttribute('aria-pressed', 'false'); setSession('');
      } }, 'Șterge filtrul'));
    }
    const out = [];
    let day = '';
    for (const e of d.rows) {
      const k = new Date(e.at).toDateString();
      if (k !== day) { day = k; out.push(h('p', { class: 'ev__day' }, dayMonth(e.at))); }
      out.push(h('div', { class: 'ev' },
        h('time', { class: 'ev__t', datetime: e.at }, hms(e.at)),
        h('div', { class: 'ev__who' }, e.sid
          ? h('button', { class: 'linkbtn mono', type: 'button', onclick: () => setSession(e.sid) }, e.code || 'sesiunea ' + short(e.sid))
          : h('span', { class: 'dim' }, 'sistem')),
        h('p', { class: 'ev__s' }, e.tone && h('span', { class: 'dot dot--' + e.tone, 'aria-hidden': 'true' }), e.text,
          e.extra && h('code', { class: 'ev__x mono' }, e.extra))));
    }
    if (d.full) out.push(h('p', { class: 'more' }, 'Vezi ultimele 200 de întâmplări.'));
    return out;
  }

  // ================================================================ boot

  // A bad connection keeps the stored key: show the gate and try again every 5 s.
  function boot() {
    api('/overview').then(begin, (e) => {
      if (e.status === 401) return;
      $('#gate').hidden = false;
      $('#gate-err').textContent = NET_MSG;
      setTimeout(() => { if (key && $('#app').hidden) boot(); }, 5000);
    });
  }
  if (key) boot(); else lock('');
}
