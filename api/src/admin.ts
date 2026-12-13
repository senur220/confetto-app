import { runnerAlive } from './core';
import { verifierMode } from './verifier';
import { sendClipMail } from './mail';
import { CLIP_LIFE_MS, Env, addMs, all, bearer, deleteScans, err, getMeta, isSlot, json, logEvent, nowIso, one, preList, readJson, run, scanKey, secretEquals, serveObject, setMeta } from './util';

type Ctx = { req: Request; env: Env; url: URL };

export async function adminAuth(env: Env, req: Request) {
  const t = bearer(req);
  if (!t || !(await secretEquals(t, env.ADMIN_KEY))) throw err(401, 'ADMIN_KEY');
}

const count = async (env: Env, sql: string, ...b: unknown[]) => (await one<{ n: number }>(env.DB, sql, ...b))?.n ?? 0;

export async function overview({ req, env }: Ctx) {
  await adminAuth(env, req);
  const group = async (table: string, col: string) => Object.fromEntries((await all<{ k: string; n: number }>(env.DB, `SELECT ${col} AS k, COUNT(*) AS n FROM ${table} GROUP BY ${col}`)).map((r) => [r.k, r.n]));
  const day = nowIso().slice(0, 10);
  return json({
    verifierMode: verifierMode(env),
    runnerAlive: await runnerAlive(env),
    runnerSeenAt: await getMeta(env.DB, 'runnerSeenAt'),
    lastCron: await getMeta(env.DB, 'lastCron'),
    paused: (await getMeta(env.DB, 'paused')) === '1',
    counters: {
      tickets: await group('tickets', 'status'),
      sessions: await group('sessions', 'state'),
      jobs: await group('jobs', 'state'),
      clips: await count(env, 'SELECT COUNT(*) AS n FROM clips'),
      realJobsToday: Number((await getMeta(env.DB, `jobs:${day}`)) ?? 0),
      dailyCap: Number(env.DAILY_JOB_CAP) > 0 ? Number(env.DAILY_JOB_CAP) : 25,
    },
    liveSessions: await all(env.DB, `SELECT s.id, s.ticket_code AS ticketCode, t.holder, s.state, s.updated_at AS updatedAt, s.fail_reason AS failReason, s.clip_id AS clipId FROM sessions s JOIN tickets t ON t.code = s.ticket_code WHERE s.live = 1 ORDER BY s.created_at DESC LIMIT 100`),
    recentJobs: await all(env.DB, `SELECT id, session_id AS sessionId, state, source, attempts, cost_usd AS costUsd, model, created_at AS createdAt, updated_at AS updatedAt FROM jobs ORDER BY created_at DESC LIMIT 20`),
    recentClips: await all(env.DB, `SELECT id, session_id AS sessionId, source, created_at AS createdAt, delete_after AS deleteAfter FROM clips ORDER BY created_at DESC LIMIT 20`),
  });
}

export async function listTickets({ req, env }: Ctx) {
  await adminAuth(env, req);
  return json(await all(env.DB, 'SELECT code, holder, status, created_at AS createdAt FROM tickets ORDER BY created_at DESC, code LIMIT 2000'));
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'; // no look-alikes
const newCode = () => [...crypto.getRandomValues(new Uint8Array(10))].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');

export async function addTickets({ req, env }: Ctx) {
  await adminAuth(env, req);
  const b = await readJson<{ tickets?: unknown }>(req);
  if (!Array.isArray(b.tickets) || b.tickets.length === 0 || b.tickets.length > 500) throw err(400, 'BAD_REQUEST', 'tickets: 1 to 500 entries');
  const rows = b.tickets.map((x: { code?: unknown; holder?: unknown }) => {
    const code = x.code === undefined || x.code === '' ? newCode() : typeof x.code === 'string' ? x.code.trim().toUpperCase() : x.code;
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(code)) throw err(400, 'BAD_REQUEST', 'code: 4-64 letters, digits, - or _');
    return { code, holder: typeof x.holder === 'string' ? x.holder.slice(0, 100) : null };
  });
  const t = nowIso();
  const res = await env.DB.batch(rows.map((r) => env.DB.prepare('INSERT OR IGNORE INTO tickets (code, holder, kind, status, created_at) VALUES (?, ?, ?, ?, ?)').bind(r.code, r.holder, 'standard', 'free', t)));
  const created = rows.filter((_, i) => res[i].meta.changes === 1);
  const duplicates = rows.filter((_, i) => res[i].meta.changes !== 1).map((r) => r.code);
  await logEvent(env, null, 'tickets_added', { created: created.length, duplicates: duplicates.length });
  return json({ created, duplicates }, 201);
}

export async function unblock({ req, env }: Ctx, rawCode: string) {
  await adminAuth(env, req);
  const code = rawCode.trim().toUpperCase();
  const t = await one<{ status: string }>(env.DB, 'SELECT status FROM tickets WHERE code = ?', code);
  if (!t) throw err(404, 'TICKET_UNKNOWN');
  const r = await run(env.DB, `UPDATE tickets SET status = 'free' WHERE code = ? AND status = 'blocked'`, code);
  if (r.meta.changes !== 1) throw err(409, 'WRONG_STEP');
  await run(env.DB, 'DELETE FROM meta WHERE key = ?', `nm:${code}`);
  await logEvent(env, null, 'ticket_unblocked');
  return json({ ok: true });
}

/** Frees a ticket for a new run. Refuses while its job is claimed; otherwise closes the live session and its queued job. */
export async function release({ req, env }: Ctx, rawCode: string) {
  await adminAuth(env, req);
  const code = rawCode.trim().toUpperCase();
  const tk = await one<{ status: string }>(env.DB, 'SELECT status FROM tickets WHERE code = ?', code);
  if (!tk) throw err(404, 'TICKET_UNKNOWN');
  if (tk.status === 'blocked') throw err(409, 'WRONG_STEP', 'blocked tickets are unblocked, not released');
  const live = await one<{ id: string; state: string }>(env.DB, 'SELECT id, state FROM sessions WHERE ticket_code = ? AND live = 1', code);
  if (live) {
    const t = nowIso();
    const res = await env.DB.batch([
      env.DB
        .prepare(`UPDATE sessions SET state = 'failed', live = 0, fail_reason = 'RELEASED', updated_at = ? WHERE id = ? AND state = ? AND live = 1
                  AND NOT EXISTS (SELECT 1 FROM jobs WHERE session_id = sessions.id AND state = 'claimed')`)
        .bind(t, live.id, live.state),
      env.DB.prepare(`UPDATE jobs SET state = 'failed', updated_at = ? WHERE session_id = ? AND state = 'queued' AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND state = 'failed')`).bind(t, live.id, live.id),
    ]);
    if (res[0].meta.changes !== 1) {
      if (await one(env.DB, `SELECT 1 AS x FROM jobs WHERE session_id = ? AND state = 'claimed'`, live.id)) throw err(409, 'JOB_RUNNING');
      throw err(409, 'WRONG_STEP');
    }
    await deleteScans(env, live.id);
  }
  await run(env.DB, `UPDATE tickets SET status = 'free' WHERE code = ? AND status IN ('used', 'free')`, code);
  await run(env.DB, 'DELETE FROM meta WHERE key = ?', `nm:${code}`);
  await logEvent(env, live?.id ?? null, 'ticket_released');
  return json({ ok: true });
}

export async function sessionPhoto({ req, env }: Ctx, id: string, slot: string) {
  await adminAuth(env, req);
  if (!isSlot(slot)) throw err(404, 'NOT_FOUND');
  const res = await serveObject(req, env, scanKey(id, slot), 'image/jpeg', 'private, no-store');
  if (!res) throw err(404, 'NOT_FOUND', 'no such scan (deleted or never uploaded)');
  return res;
}

export async function approve({ req, env }: Ctx, id: string) {
  await adminAuth(env, req);
  const clip = await one<{ id: string; file_key: string }>(env.DB, 'SELECT id, file_key FROM clips WHERE session_id = ?', id);
  const s = await one<{ state: string }>(env.DB, 'SELECT state FROM sessions WHERE id = ?', id);
  if (!s) throw err(404, 'NOT_FOUND');
  if (s.state !== 'review') throw err(409, 'WRONG_STEP');
  if (!clip) throw err(409, 'NO_CLIP', 'this review has no clip; reject it instead');
  // A clip whose file was deleted (or is gone from storage) is never delivered: the ticket is not consumed and the session stays in review.
  if (clip.file_key === 'deleted' || !(await env.FILES.head(clip.file_key))) throw err(409, 'CLIP_GONE', 'the clip file was deleted; reject the session instead');
  const t = nowIso();
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE sessions SET state = 'delivered', live = 0, fail_reason = NULL, updated_at = ? WHERE id = ? AND state = 'review' AND NOT EXISTS (SELECT 1 FROM clips WHERE session_id = ? AND file_key = 'deleted')`).bind(t, id, id),
    env.DB.prepare(`UPDATE tickets SET status = 'used' WHERE code = (SELECT ticket_code FROM sessions WHERE id = ?) AND changes() = 1`).bind(id),
    env.DB.prepare(`UPDATE clips SET delete_after = ? WHERE session_id = ? AND (SELECT state FROM sessions WHERE id = ?) = 'delivered'`).bind(addMs(CLIP_LIFE_MS), id, id),
  ]);
  if (res[0].meta.changes !== 1) {
    // lost a race with a deletion of the clip, or with another decision
    if (await one(env.DB, `SELECT 1 AS x FROM clips WHERE session_id = ? AND file_key = 'deleted'`, id)) throw err(409, 'CLIP_GONE', 'the clip file was deleted; reject the session instead');
    throw err(409, 'WRONG_STEP');
  }
  await deleteScans(env, id);
  await logEvent(env, id, 'approved');
  await sendClipMail(env, id);
  return json({ state: 'delivered', clipId: clip.id });
}

export async function reject({ req, env }: Ctx, id: string) {
  await adminAuth(env, req);
  const t = nowIso();
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE sessions SET state = 'failed', live = 0, fail_reason = 'REJECTED', updated_at = ? WHERE id = ? AND state = 'review'`).bind(t, id),
    env.DB.prepare(`UPDATE clips SET delete_after = ? WHERE session_id = ? AND changes() = 1`).bind(t, id),
  ]);
  if (res[0].meta.changes !== 1) throw err(409, 'WRONG_STEP');
  await deleteScans(env, id);
  await dropClipFiles(env, id);
  await logEvent(env, id, 'rejected');
  return json({ state: 'failed' });
}

/** Expires a session that has not reached the queue yet. */
export async function expire({ req, env }: Ctx, id: string) {
  await adminAuth(env, req);
  const r = await run(env.DB, `UPDATE sessions SET state = 'expired', live = 0, updated_at = ? WHERE id = ? AND live = 1 AND state IN ${preList}`, nowIso(), id);
  if (r.meta.changes !== 1) throw err(409, 'WRONG_STEP');
  await deleteScans(env, id);
  await logEvent(env, id, 'expired', { by: 'admin' });
  return json({ state: 'expired' });
}

async function dropClipFiles(env: Env, sessionId: string) {
  const rows = await all<{ id: string; file_key: string }>(env.DB, `SELECT id, file_key FROM clips WHERE session_id = ?`, sessionId);
  for (const c of rows) await deleteClipFile(env, c.id, c.file_key);
}

/** Only files under clips/ are ours to delete; a simulated clip points at the shared sample. */
export async function deleteClipFile(env: Env, id: string, key: string) {
  if (key.startsWith('clips/')) {
    await env.FILES.delete(key);
    await run(env.DB, `UPDATE clips SET file_key = 'deleted' WHERE id = ? AND file_key = ?`, id, key);
  }
}

export async function deleteClip({ req, env }: Ctx, id: string) {
  await adminAuth(env, req);
  const c = await one<{ file_key: string }>(env.DB, 'SELECT file_key FROM clips WHERE id = ?', id);
  if (!c) throw err(404, 'NOT_FOUND');
  await run(env.DB, 'UPDATE clips SET delete_after = ? WHERE id = ? AND delete_after > ?', nowIso(), id, nowIso());
  await deleteClipFile(env, id, c.file_key);
  await logEvent(env, null, 'clip_deleted', { clipId: id });
  return json({ ok: true });
}

/** The clip file for the operator: also while the session is in review, and past delete_after as long as the file exists. */
export async function clipVideo({ req, env }: Ctx, id: string) {
  await adminAuth(env, req);
  const c = await one<{ file_key: string }>(env.DB, 'SELECT file_key FROM clips WHERE id = ?', id);
  if (!c) throw err(404, 'NOT_FOUND');
  if (c.file_key === 'deleted') throw err(410, 'CLIP_GONE');
  const res = await serveObject(req, env, c.file_key, 'video/mp4', 'private, no-store');
  if (!res) throw err(410, 'CLIP_GONE');
  return res;
}

export async function pause({ req, env }: Ctx) {
  await adminAuth(env, req);
  const b = await readJson<{ paused?: unknown }>(req);
  if (typeof b.paused !== 'boolean') throw err(400, 'BAD_REQUEST', 'paused: boolean');
  await setMeta(env.DB, 'paused', b.paused ? '1' : '0');
  await logEvent(env, null, b.paused ? 'paused' : 'resumed');
  return json({ paused: b.paused });
}

export async function events({ req, env, url }: Ctx) {
  await adminAuth(env, req);
  const session = url.searchParams.get('session');
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 1000);
  const rows = session
    ? await all(env.DB, 'SELECT id, at, session_id AS sessionId, kind, detail FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?', session, limit)
    : await all(env.DB, 'SELECT id, at, session_id AS sessionId, kind, detail FROM events ORDER BY id DESC LIMIT ?', limit);
  return json(rows);
}

