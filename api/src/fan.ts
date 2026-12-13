import { TEMPLATES, advanceSimulated, authSession, dailyKey, expirePre, isPaused, runnerAlive, sessionJob } from './core';
import { nameWords, namesMatch } from './names';
import { CheckDown, verifierFor } from './verifier';
import {
  Env, IDLE_MS, PRE_STATES, Session, Slot, bearer, deleteScans, err, genKey, isSlot, isUnique, json, logEvent, nowIso, one, randomHex, rateLimit,
  readJson, run, scanKey, serveObject, sha256Hex,
} from './util';

type Ctx = { req: Request; env: Env; url: URL };
const isPre = (s: string) => (PRE_STATES as readonly string[]).includes(s);
const MAX_PHOTO = 8 * 1024 * 1024;
/** Rejected tries per step (face, body) before the ticket is blocked. A check that fails for our own reasons (CheckDown) never counts. */
const MAX_CHECK_ATTEMPTS = 5;

// More than 10 unknown codes from one address in 10 minutes answer RATE_LIMITED until the window passes (counted in D1, so it holds across isolates).
const UNKNOWN_MAX = 10;
const UNKNOWN_WINDOW_MS = 10 * 60_000;
async function unknownCodeTry(env: Env, req: Request) {
  const now = Date.now();
  const row = await one<{ value: string }>(
    env.DB,
    `INSERT INTO meta (key, value) VALUES (?1, '1:' || ?2) ON CONFLICT(key) DO UPDATE SET value = CASE
       WHEN CAST(substr(value, instr(value, ':') + 1) AS INTEGER) < ?3 THEN '1:' || ?2
       ELSE (CAST(substr(value, 1, instr(value, ':') - 1) AS INTEGER) + 1) || substr(value, instr(value, ':')) END RETURNING value`,
    'unk:' + (req.headers.get('CF-Connecting-IP') ?? 'unknown'), String(now), now - UNKNOWN_WINDOW_MS,
  );
  if (Number(row?.value.split(':')[0]) > UNKNOWN_MAX) throw err(429, 'RATE_LIMITED', 'Too many unknown codes');
}

// ------------------------------------------------------------ ticket open

export async function ticketOpen({ req, env }: Ctx) {
  rateLimit('ip:' + (req.headers.get('CF-Connecting-IP') ?? 'unknown'), 120);
  const body = await readJson<{ code?: unknown }>(req);
  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : ''; // codes are stored upper case
  const ticket = code && code.length <= 64 ? await one<{ code: string; status: string }>(env.DB, 'SELECT code, status FROM tickets WHERE code = ?', code) : null;
  if (!ticket) {
    await unknownCodeTry(env, req);
    throw err(404, 'TICKET_UNKNOWN');
  }

  // Resume: the bearer token belongs to the live session of this ticket.
  const token = bearer(req);
  if (token) {
    const s = await one<Session>(env.DB, 'SELECT * FROM sessions WHERE token_hash = ? AND ticket_code = ? AND live = 1', await sha256Hex(token), code);
    if (s && !(isPre(s.state) && Date.now() - Date.parse(s.updated_at) > IDLE_MS)) {
      await run(env.DB, 'UPDATE sessions SET updated_at = ? WHERE id = ? AND state = ?', nowIso(), s.id, s.state);
      return json({ token, state: s.state });
    }
  }
  if (ticket.status === 'blocked') throw err(403, 'TICKET_BLOCKED');
  if (ticket.status === 'used') throw err(409, 'TICKET_USED');

  for (let attempt = 0; attempt < 3; attempt++) {
    const newToken = randomHex(32);
    const id = randomHex(16);
    const t = nowIso();
    try {
      const r = await run(
        env.DB,
        `INSERT INTO sessions (id, ticket_code, token_hash, state, live, face_attempts, body_attempts, created_at, updated_at)
         SELECT ?, ?, ?, 'started', 1, 0, 0, ?, ? WHERE EXISTS (SELECT 1 FROM tickets WHERE code = ? AND status = 'free')`,
        id, code, await sha256Hex(newToken), t, t, code,
      );
      if (r.meta.changes === 1) {
        await logEvent(env, id, 'ticket_open');
        return json({ token: newToken, state: 'started' });
      }
      const st = (await one<{ status: string }>(env.DB, 'SELECT status FROM tickets WHERE code = ?', code))?.status;
      throw st === 'blocked' ? err(403, 'TICKET_BLOCKED') : err(409, 'TICKET_USED');
    } catch (e) {
      if (!isUnique(e)) throw e;
      // Someone holds the live session. If it has been idle for 15 minutes the new phone takes over.
      const live = await one<Session>(env.DB, 'SELECT * FROM sessions WHERE ticket_code = ? AND live = 1', code);
      if (live && isPre(live.state) && Date.now() - Date.parse(live.updated_at) > IDLE_MS) await expirePre(env, live);
      else if (live) throw err(409, 'TICKET_BUSY');
    }
  }
  throw err(409, 'TICKET_BUSY');
}

// ------------------------------------------------------------ GET session

export async function getSession({ req, env }: Ctx) {
  let s = await authSession(env, req);
  if (s.state === 'queued' || s.state === 'generating') {
    await advanceSimulated(env, s.id);
    s = (await one<Session>(env.DB, 'SELECT * FROM sessions WHERE id = ?', s.id)) ?? s;
  }
  const job = await sessionJob(env, s.id);
  let queueAhead = 0;
  if (job && job.source === 'real' && job.state === 'queued') {
    queueAhead = (await one<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM jobs WHERE source = 'real' AND state IN ('queued', 'claimed') AND (created_at < ? OR (created_at = ? AND id < ?))`, job.created_at, job.created_at, job.id))?.n ?? 0;
  } else if (job && job.source === 'real' && job.state === 'claimed') queueAhead = 0;
  return json({
    state: s.state,
    faceAttemptsLeft: Math.max(0, MAX_CHECK_ATTEMPTS - s.face_attempts),
    bodyAttemptsLeft: Math.max(0, MAX_CHECK_ATTEMPTS - s.body_attempts),
    templateId: s.template_id,
    clipId: s.state === 'delivered' ? s.clip_id : null,
    source: job?.source ?? null,
    failReason: s.fail_reason,
    queueAhead,
  });
}

// ---------------------------------------------------------------- consent

export async function consent({ req, env }: Ctx) {
  const s = await authSession(env, req);
  if (s.state !== 'started') throw err(409, 'WRONG_STEP');
  const b = await readJson<{ name?: unknown; email?: unknown; accepted?: unknown; textVersion?: unknown; textShown?: unknown }>(req);
  if (b.accepted !== true) throw err(400, 'CONSENT_REQUIRED');
  const name = typeof b.name === 'string' ? b.name.trim().slice(0, 100) : '';
  if ([...name].length < 2) throw err(400, 'NAME_TOO_SHORT');
  let email: string | null = null;
  if (typeof b.email === 'string' && b.email.trim()) {
    email = b.email.trim().slice(0, 200);
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw err(400, 'BAD_REQUEST', 'email looks wrong');
  }
  if (typeof b.textVersion !== 'string' || typeof b.textShown !== 'string' || !b.textVersion || !b.textShown) throw err(400, 'CONSENT_REQUIRED', 'textVersion and textShown are required');
  // The name on the consent must be the name on the ticket (the holder is never sent to the phone).
  const holder = (await one<{ holder: string | null }>(env.DB, 'SELECT holder FROM tickets WHERE code = ?', s.ticket_code))?.holder ?? '';
  let matched: number | null = null;
  if (nameWords(holder).length) {
    if (!namesMatch(name, holder)) await nameMismatch(env, s);
    matched = 1;
  }
  const t = nowIso();
  // The state change is the claim; the consent row is written only if it won.
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE sessions SET state = 'consented', updated_at = ? WHERE id = ? AND state = 'started'`).bind(t, s.id),
    env.DB
      .prepare(`INSERT INTO consents (id, ticket_code, name, email, text_version, text_shown, created_at, holder_matched) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`)
      .bind(randomHex(16), s.ticket_code, name, email, b.textVersion.slice(0, 40), b.textShown.slice(0, 8000), t, matched),
  ]);
  if (res[0].meta.changes !== 1) throw err(409, 'WRONG_STEP');
  await run(env.DB, 'DELETE FROM meta WHERE key = ?', nameFailKey(s.ticket_code));
  await logEvent(env, s.id, 'consent', matched ? { holderMatched: true } : null);
  return json({ state: 'consented' });
}

export const nameFailKey = (ticketCode: string) => `nm:${ticketCode}`;
const MAX_NAME_TRIES = 5;

/** Counts a failed name try on the ticket; the fifth blocks the ticket. Always throws. The events never hold the typed name or the holder. */
async function nameMismatch(env: Env, s: Session): Promise<never> {
  const row = await one<{ value: string }>(
    env.DB,
    `INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) RETURNING value`,
    nameFailKey(s.ticket_code),
  );
  const n = Number(row?.value ?? 1);
  await logEvent(env, s.id, 'name_mismatch', { attempt: n });
  if (n >= MAX_NAME_TRIES) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE sessions SET state = 'blocked', live = 0, fail_reason = 'NAME_MISMATCH', updated_at = ? WHERE id = ? AND state = 'started'`).bind(nowIso(), s.id),
      env.DB.prepare(`UPDATE tickets SET status = 'blocked' WHERE code = ? AND changes() = 1`).bind(s.ticket_code),
    ]);
    await logEvent(env, s.id, 'ticket_blocked', { reason: 'NAME_MISMATCH' });
    throw err(403, 'TICKET_BLOCKED');
  }
  throw err(422, 'NAME_MISMATCH', 'The name does not match the ticket');
}

// ----------------------------------------------------------------- photos

export async function putPhoto({ req, env }: Ctx, slotName: string) {
  const s = await authSession(env, req);
  if (!isSlot(slotName)) throw err(404, 'NOT_FOUND');
  const need = slotName === 'body' ? 'face_ok' : 'consented';
  if (s.state !== need) throw err(409, 'WRONG_STEP');
  if (Number(req.headers.get('Content-Length') ?? 0) > MAX_PHOTO) throw err(413, 'PHOTO_TOO_LARGE');
  const buf = await req.arrayBuffer();
  if (buf.byteLength > MAX_PHOTO) throw err(413, 'PHOTO_TOO_LARGE');
  const u = new Uint8Array(buf);
  if (u.length < 4 || u[0] !== 0xff || u[1] !== 0xd8 || u[2] !== 0xff) throw err(415, 'PHOTO_NOT_IMAGE');
  await env.FILES.put(scanKey(s.id, slotName), buf, { httpMetadata: { contentType: 'image/jpeg' } });
  // A closing session must not keep a scan that landed after its cleanup.
  const now = await one<{ state: string; live: number }>(env.DB, 'SELECT state, live FROM sessions WHERE id = ?', s.id);
  if (!now?.live || now.state !== s.state) {
    await deleteScans(env, s.id);
    throw err(409, 'WRONG_STEP');
  }
  return json({ ok: true });
}

// ----------------------------------------------------------------- checks

async function acquireLock(env: Env, key: string, value: string) {
  const r = await run(
    env.DB,
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) < ?',
    key, value, Date.now() - 120_000,
  );
  return r.meta.changes === 1;
}

export async function check({ req, env }: Ctx, kind: 'face' | 'body') {
  const s0 = await authSession(env, req);
  const from = kind === 'face' ? 'consented' : 'face_ok';
  const to = kind === 'face' ? 'face_ok' : 'body_ok';
  if (s0.state !== from) throw err(409, 'WRONG_STEP');

  // One check at a time per session: the lock row is the claim, so parallel presses consume one attempt.
  const lockKey = `chk:${s0.id}`;
  const lockVal = `${Date.now()}-${randomHex(4)}`;
  if (!(await acquireLock(env, lockKey, lockVal))) throw err(409, 'WRONG_STEP');
  try {
    const s = await one<Session>(env.DB, 'SELECT * FROM sessions WHERE id = ?', s0.id);
    if (!s || s.state !== from || !s.live) throw err(409, 'WRONG_STEP');
    const attempts = kind === 'face' ? s.face_attempts : s.body_attempts;
    const keys: string[] = kind === 'face' ? (['face-front', 'face-left', 'face-right', 'face-smile'] as Slot[]).map((x) => scanKey(s.id, x)) : [scanKey(s.id, 'body'), scanKey(s.id, 'face-front')];
    const objs = await Promise.all(keys.map((k) => env.FILES.get(k)));
    if (objs.some((o) => !o)) throw err(400, 'PHOTOS_MISSING');
    const photos = await Promise.all(objs.map(async (o) => new Uint8Array(await o!.arrayBuffer())));

    // Optional headless copy of the body photo (multipart part "gen"). It never fails a check: any problem with it only skips it.
    let gen: Uint8Array | undefined;
    let genSkip: string | undefined;
    if (kind === 'body' && /^multipart\/form-data/i.test(req.headers.get('Content-Type') ?? '')) {
      try {
        if (Number(req.headers.get('Content-Length') ?? 0) > 3 * MAX_PHOTO) genSkip = 'too_large';
        else {
          const f = (await req.formData()).get('gen');
          if (f && typeof f !== 'string') {
            const u = new Uint8Array(await f.arrayBuffer());
            if (u.length > MAX_PHOTO) genSkip = 'too_large';
            else if (u.length < 4 || u[0] !== 0xff || u[1] !== 0xd8 || u[2] !== 0xff) genSkip = 'not_jpeg';
            else gen = u;
          }
        }
      } catch {
        genSkip = 'bad_form';
      }
    }

    let verdict;
    try {
      verdict = await verifierFor(env).check(kind, photos, gen);
    } catch (e) {
      if (e instanceof CheckDown) {
        await logEvent(env, s.id, 'check_down', { kind });
        throw err(503, 'CHECK_DOWN', e.message);
      }
      throw e;
    }

    const t = nowIso();
    if (verdict.ok) {
      const r = kind === 'body'
        ? await run(env.DB, `UPDATE sessions SET state = ?, outfit = ?, updated_at = ? WHERE id = ? AND state = ?`, to, verdict.outfit ?? null, t, s.id, from)
        : await run(env.DB, `UPDATE sessions SET state = ?, updated_at = ? WHERE id = ? AND state = ?`, to, t, s.id, from);
      if (r.meta.changes !== 1) throw err(409, 'WRONG_STEP');
      if (gen && verdict.genOk) await env.FILES.put(genKey(s.id), gen, { httpMetadata: { contentType: 'image/jpeg' } }).catch(() => { genSkip = 'store_failed'; });
      if (genSkip || (gen && !verdict.genOk)) await logEvent(env, s.id, 'gen_skipped', { reason: genSkip ?? 'not_same_photo' });
      if (verdict.odd) await logEvent(env, s.id, 'check_odd', { kind, reason: verdict.odd });
      await logEvent(env, s.id, 'check_ok', { kind });
      return json({ ok: true, state: to });
    }

    // Rejected: the photos of this step go, one attempt is counted, the second rejection blocks.
    const col = kind === 'face' ? 'face_attempts' : 'body_attempts';
    const used = attempts + 1;
    let state: string = from;
    if (used >= MAX_CHECK_ATTEMPTS) {
      const res = await env.DB.batch([
        env.DB
          .prepare(`UPDATE sessions SET ${col} = ?, state = 'blocked', live = 0, fail_reason = ?, updated_at = ? WHERE id = ? AND state = ? AND ${col} = ?`)
          .bind(used, verdict.reason, t, s.id, from, attempts),
        env.DB.prepare(`UPDATE tickets SET status = 'blocked' WHERE code = ? AND changes() = 1`).bind(s.ticket_code),
      ]);
      if (res[0].meta.changes !== 1) throw err(409, 'WRONG_STEP');
      state = 'blocked';
      await deleteScans(env, s.id);
    } else {
      const r = await run(env.DB, `UPDATE sessions SET ${col} = ?, updated_at = ? WHERE id = ? AND state = ? AND ${col} = ?`, used, t, s.id, from, attempts);
      if (r.meta.changes !== 1) throw err(409, 'WRONG_STEP');
      await env.FILES.delete(keys.slice(0, kind === 'face' ? 4 : 1));
    }
    await logEvent(env, s.id, 'check_rejected', { kind, reason: verdict.reason, attempts: used, state });
    return json({ ok: false, reason: verdict.reason, attemptsLeft: Math.max(0, MAX_CHECK_ATTEMPTS - used), state });
  } finally {
    await run(env.DB, 'DELETE FROM meta WHERE key = ? AND value = ?', lockKey, lockVal).catch(() => {});
  }
}

// -------------------------------------------------------------- templates

export function listTemplates() {
  return json(TEMPLATES.map((t) => ({ id: t.id, title: t.title, status: t.status, previewUrl: `/api/templates/${t.id}/preview.mp4`, posterUrl: `/api/templates/${t.id}/poster.jpg` })));
}

export async function templateAsset({ req, env }: Ctx, id: string, file: string) {
  if (!TEMPLATES.some((t) => t.id === id)) throw err(404, 'NOT_FOUND');
  const res = await serveObject(req, env, `templates/${id}/${file}`, file.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg', 'public, max-age=300');
  if (!res) throw err(404, 'NOT_FOUND');
  return res;
}

// --------------------------------------------------------------- generate

const CAP_DEFAULT = 25;

export async function generate({ req, env }: Ctx) {
  const s = await authSession(env, req);
  const b = await readJson<{ templateId?: unknown }>(req);
  const tpl = TEMPLATES.find((t) => t.id === b.templateId && t.status === 'live');
  if (!tpl) throw err(400, 'TEMPLATE_UNKNOWN');
  const already = async (cur: Session) => {
    const job = await sessionJob(env, cur.id);
    if (job && cur.template_id === tpl.id && ['queued', 'generating', 'review', 'delivered'].includes(cur.state)) return json({ state: cur.state, source: job.source });
    throw err(409, 'WRONG_STEP');
  };
  if (s.state !== 'body_ok') return already(s);

  // A job is real only if the runner is alive and the system is not paused; otherwise simulated (no cost).
  const source = (await runnerAlive(env)) && !(await isPaused(env)) ? 'real' : 'simulated';
  const cap = Number(env.DAILY_JOB_CAP) > 0 ? Number(env.DAILY_JOB_CAP) : CAP_DEFAULT;
  const key = dailyKey();
  const t = nowIso();
  const jobId = randomHex(16);
  // One batch: the move to queued, the job row and the day counter. The cap sits in the move's own condition.
  const res = await env.DB.batch([
    env.DB
      .prepare(`UPDATE sessions SET state = 'queued', template_id = ?, updated_at = ? WHERE id = ? AND state = 'body_ok'
                AND (? = 'simulated' OR COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = ?), 0) < ?)`)
      .bind(tpl.id, t, s.id, source, key, cap),
    env.DB.prepare(`INSERT INTO jobs (id, session_id, state, source, attempts, created_at, updated_at) SELECT ?, ?, 'queued', ?, 0, ?, ? WHERE changes() = 1`).bind(jobId, s.id, source, t, t),
    env.DB
      .prepare(`INSERT INTO meta (key, value) SELECT ?, '1' WHERE changes() = 1 AND ? = 'real' ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`)
      .bind(key, source),
  ]);
  if (res[0].meta.changes === 1) {
    await logEvent(env, s.id, 'generate', { template: tpl.id, source });
    return json({ state: 'queued', source });
  }
  const cur = await one<Session>(env.DB, 'SELECT * FROM sessions WHERE id = ?', s.id);
  if (cur?.state === 'body_ok') throw err(503, 'DAILY_CAP');
  return already(cur ?? s);
}

// ------------------------------------------------------------------ clips

interface ClipRow { id: string; file_key: string; source: string; created_at: string; delete_after: string; state: string }
const clipRow = (env: Env, id: string) =>
  one<ClipRow>(env.DB, 'SELECT c.id, c.file_key, c.source, c.created_at, c.delete_after, s.state FROM clips c JOIN sessions s ON s.id = c.session_id WHERE c.id = ?', id);

const gone = (c: ClipRow) => c.file_key === 'deleted' || Date.parse(c.delete_after) <= Date.now();

export async function clipPage({ env }: Ctx, id: string) {
  const c = await clipRow(env, id);
  if (!c || c.state === 'review') throw err(404, 'CLIP_UNKNOWN');
  if (gone(c)) throw err(410, 'CLIP_GONE');
  return json({ createdAt: c.created_at, expiresAt: c.delete_after, source: c.source, videoUrl: `/api/clip/${c.id}/video` });
}

export async function clipVideo({ req, env }: Ctx, id: string) {
  const c = await clipRow(env, id);
  if (!c || c.state === 'review') throw err(404, 'CLIP_UNKNOWN');
  if (gone(c)) throw err(410, 'CLIP_GONE');
  const res = await serveObject(req, env, c.file_key, 'video/mp4');
  if (!res) throw err(410, 'CLIP_GONE');
  return res;
}
