import { deleteClipFile } from './admin';
import { advanceAllSimulated } from './core';
import { Env, GENERATION_TIMEOUT_MS, IDLE_MS, QUEUE_TIMEOUT_MS, addMs, all, deleteScans, logEvent, nowIso, preList, run, setMeta } from './util';

/** Every-minute duties of CONTRACT.md section 10, plus two sweeps (stale check locks, scans left behind). Each duty is isolated so one failure does not stop the rest. */
export async function runCron(env: Env) {
  await setMeta(env.DB, 'lastCron', nowIso());
  const duties: Array<[string, () => Promise<unknown>]> = [
    ['expire', () => expireIdle(env)],
    ['simulated', () => advanceAllSimulated(env)],
    ['timeouts', () => timeoutJobs(env)],
    ['clips', () => deleteOldClips(env)],
    ['locks', () => run(env.DB, `DELETE FROM meta WHERE key LIKE 'chk:%' AND CAST(value AS INTEGER) < ?`, Date.now() - 120_000)],
    ['scans', () => sweepScans(env)],
  ];
  for (const [name, fn] of duties) {
    try {
      await fn();
    } catch (e) {
      console.error('cron duty failed', name, e);
    }
  }
}

async function expireIdle(env: Env) {
  const rows = (
    await env.DB.prepare(`UPDATE sessions SET state = 'expired', live = 0, updated_at = ? WHERE live = 1 AND state IN ${preList} AND updated_at < ? RETURNING id`)
      .bind(nowIso(), addMs(-IDLE_MS))
      .all<{ id: string }>()
  ).results;
  for (const r of rows) {
    await deleteScans(env, r.id);
    await logEvent(env, r.id, 'expired', { by: 'cron' });
  }
}

/** A real job that waited over QUEUE_TIMEOUT_MS (2 h) in the queue, or was claimed over GENERATION_TIMEOUT_MS (2 h) ago, goes to review (the operator decides). */
async function timeoutJobs(env: Env) {
  const t = nowIso();
  const q = addMs(-QUEUE_TIMEOUT_MS);
  const c = addMs(-GENERATION_TIMEOUT_MS);
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE sessions SET state = 'review', fail_reason = 'QUEUE_TIMEOUT', updated_at = ? WHERE state = 'queued' AND id IN (SELECT session_id FROM jobs WHERE source = 'real' AND state = 'queued' AND created_at < ?) RETURNING id`).bind(t, q),
    env.DB.prepare(`UPDATE jobs SET state = 'failed', updated_at = ? WHERE source = 'real' AND state = 'queued' AND created_at < ? AND session_id IN (SELECT id FROM sessions WHERE state = 'review')`).bind(t, q),
    env.DB.prepare(`UPDATE sessions SET state = 'review', fail_reason = 'GENERATION_TIMEOUT', updated_at = ? WHERE state = 'generating' AND id IN (SELECT session_id FROM jobs WHERE source = 'real' AND state = 'claimed' AND claimed_at < ?) RETURNING id`).bind(t, c),
    env.DB.prepare(`UPDATE jobs SET state = 'failed', updated_at = ? WHERE source = 'real' AND state = 'claimed' AND claimed_at < ? AND session_id IN (SELECT id FROM sessions WHERE state = 'review')`).bind(t, c),
  ]);
  for (const i of [0, 2]) for (const r of res[i].results as { id: string }[]) await logEvent(env, r.id, 'job_timeout', { stage: i === 0 ? 'queue' : 'claimed' });
}

async function deleteOldClips(env: Env) {
  const rows = await all<{ id: string; file_key: string }>(env.DB, `SELECT id, file_key FROM clips WHERE delete_after < ? AND file_key LIKE 'clips/%' LIMIT 100`, nowIso());
  for (const c of rows) await deleteClipFile(env, c.id, c.file_key);
}

/** Scans of closed sessions (or of no session at all) must not survive; a late upload can leave one behind. */
async function sweepScans(env: Env) {
  const l = await env.FILES.list({ prefix: 'scans/', limit: 500 });
  const ids = [...new Set(l.objects.map((o) => o.key.split('/')[1]))];
  if (!ids.length) return;
  const live = new Set(
    (await all<{ id: string }>(env.DB, `SELECT id FROM sessions WHERE live = 1 AND id IN (${ids.map(() => '?').join(',')})`, ...ids)).map((r) => r.id),
  );
  for (const id of ids) if (!live.has(id)) await deleteScans(env, id);
}
