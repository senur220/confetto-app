import { sendClipMail } from './mail';
import { CLIP_LIFE_MS, Env, IDLE_MS, PRE_STATES, Session, addMs, all, bearer, deleteScans, err, getMeta, logEvent, nowIso, one, randomHex, rateLimit, run, sha256Hex } from './util';

// Template list. shortcut: hard-coded; the contract has no template table. Add entries here (status 'live' needs sample.mp4 in R2 for the simulated path).
export const TEMPLATES = [
  { id: 'hackstage', title: 'La Hackstage', status: 'live' as const },
  { id: 'festival', title: 'La festival', status: 'live' as const },
];

export const day = () => nowIso().slice(0, 10);
export const dailyKey = () => `jobs:${day()}`;

export async function isPaused(env: Env) {
  return (await getMeta(env.DB, 'paused')) === '1';
}

export async function runnerAlive(env: Env) {
  const seen = await getMeta(env.DB, 'runnerSeenAt');
  if (seen && Date.now() - Date.parse(seen) < 90_000) return true;
  return !!(await one(env.DB, `SELECT 1 AS x FROM jobs WHERE state = 'claimed'`));
}

// ---------------------------------------------------------------- fan auth

/** Finds the session of the bearer token. Idle pre-queue sessions expire here too (15 minutes without a request). */
export async function authSession(env: Env, req: Request): Promise<Session> {
  const token = bearer(req);
  if (!token) throw err(401, 'NO_SESSION', 'Missing session token');
  const hash = await sha256Hex(token);
  rateLimit('s:' + hash, 240);
  const s = await one<Session>(env.DB, 'SELECT * FROM sessions WHERE token_hash = ?', hash);
  if (!s) throw err(401, 'NO_SESSION', 'Unknown session token');
  if (s.state === 'expired') throw err(410, 'SESSION_EXPIRED');
  if ((PRE_STATES as readonly string[]).includes(s.state)) {
    if (Date.now() - Date.parse(s.updated_at) > IDLE_MS) {
      await expirePre(env, s);
      throw err(410, 'SESSION_EXPIRED');
    }
    await run(env.DB, 'UPDATE sessions SET updated_at = ? WHERE id = ? AND state = ?', nowIso(), s.id, s.state);
  }
  return s;
}

/** started … body_ok → expired, claimed by the state itself. Returns true when this call made the move. */
export async function expirePre(env: Env, s: Pick<Session, 'id' | 'state'>) {
  const r = await run(env.DB, `UPDATE sessions SET state = 'expired', live = 0, updated_at = ? WHERE id = ? AND state = ? AND live = 1`, nowIso(), s.id, s.state);
  if (r.meta.changes !== 1) return false;
  await deleteScans(env, s.id);
  await logEvent(env, s.id, 'expired', { from: s.state });
  return true;
}

export async function sessionJob(env: Env, sessionId: string) {
  return one<{ id: string; state: string; source: 'real' | 'simulated'; created_at: string }>(env.DB, 'SELECT id, state, source, created_at FROM jobs WHERE session_id = ?', sessionId);
}

// -------------------------------------------------------- simulated path

const simDelayMs = (env: Env) => {
  const n = Number(env.SIM_DELAY_SECONDS);
  return (Number.isFinite(n) && env.SIM_DELAY_SECONDS !== undefined && env.SIM_DELAY_SECONDS !== '' ? n : 45) * 1000;
};

/** Moves a simulated job along: queued → generating soon after generate, → delivered (sample clip) after about 45 s. Safe to call from many places at once. */
export async function advanceSimulated(env: Env, sessionId: string): Promise<void> {
  const row = await one<{ job_id: string; created_at: string; template_id: string | null; state: string }>(
    env.DB,
    `SELECT j.id AS job_id, j.created_at, s.template_id, s.state FROM jobs j JOIN sessions s ON s.id = j.session_id
     WHERE j.session_id = ? AND j.source = 'simulated' AND j.state = 'queued' AND s.state IN ('queued', 'generating')`,
    sessionId,
  );
  if (!row) return;
  const delay = simDelayMs(env);
  const age = Date.now() - Date.parse(row.created_at);
  let state = row.state;
  if (state === 'queued' && age >= delay * 0.1) {
    const r = await run(env.DB, `UPDATE sessions SET state = 'generating', updated_at = ? WHERE id = ? AND state = 'queued'`, nowIso(), sessionId);
    if (r.meta.changes === 1) await logEvent(env, sessionId, 'generating', { source: 'simulated' });
    state = 'generating';
  }
  if (state !== 'generating' || age < delay) return;
  const clipId = randomHex(16);
  const t = nowIso();
  const res = await env.DB.batch([
    env.DB
      .prepare(`UPDATE jobs SET state = 'done', updated_at = ? WHERE id = ? AND state = 'queued' AND source = 'simulated' AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND state = 'generating')`)
      .bind(t, row.job_id, sessionId),
    env.DB
      .prepare(`INSERT INTO clips (id, session_id, job_id, file_key, source, created_at, delete_after) SELECT ?, ?, ?, ?, 'simulated', ?, ? WHERE changes() = 1`)
      .bind(clipId, sessionId, row.job_id, `templates/${row.template_id}/sample.mp4`, t, addMs(CLIP_LIFE_MS)),
    env.DB.prepare(`UPDATE sessions SET state = 'delivered', live = 0, clip_id = ?, updated_at = ? WHERE id = ? AND state = 'generating' AND changes() = 1`).bind(clipId, t, sessionId),
    env.DB.prepare(`UPDATE tickets SET status = 'used' WHERE code = (SELECT ticket_code FROM sessions WHERE id = ?) AND changes() = 1`).bind(sessionId),
  ]);
  if (res[0].meta.changes === 1 && res[2].meta.changes === 1) {
    await deleteScans(env, sessionId);
    await logEvent(env, sessionId, 'delivered', { source: 'simulated' });
    await sendClipMail(env, sessionId);
  }
}

export async function advanceAllSimulated(env: Env) {
  const rows = await all<{ session_id: string }>(env.DB, `SELECT session_id FROM jobs WHERE source = 'simulated' AND state = 'queued'`);
  for (const r of rows) await advanceSimulated(env, r.session_id);
}
