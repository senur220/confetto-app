import { sendClipMail } from './mail';
import { Env, CLIP_LIFE_MS, addMs, bearer, deleteScans, err, genKey, isSlot, isUnique, json, logEvent, nowIso, one, randomHex, readJson, run, scanKey, secretEquals, serveObject, setMeta } from './util';

type Ctx = { req: Request; env: Env; url: URL };

export async function runnerAuth(env: Env, req: Request) {
  const t = bearer(req);
  if (!t || !(await secretEquals(t, env.RUNNER_KEY))) throw err(401, 'RUNNER_KEY');
}

interface Job { id: string; session_id: string; state: string; source: string; media_token: string | null; provider_request_id: string | null; attempts: number; claimed_at: string | null }

const claimedJob = (env: Env) => one<Job>(env.DB, `SELECT * FROM jobs WHERE state = 'claimed'`);

export async function heartbeat({ req, env }: Ctx) {
  await runnerAuth(env, req);
  await readJson(req).catch(() => ({}));
  await setMeta(env.DB, 'runnerSeenAt', nowIso());
  return json({ paused: (await one<{ value: string }>(env.DB, `SELECT value FROM meta WHERE key = 'paused'`))?.value === '1' });
}

async function claimView(env: Env, job: Job) {
  const s = await one<{ template_id: string; outfit: string | null }>(env.DB, 'SELECT template_id, outfit FROM sessions WHERE id = ?', job.session_id);
  const addr = (slot: string) => `/api/media/${job.media_token}/${slot}.jpg`;
  return json({
    jobId: job.id,
    sessionId: job.session_id,
    templateId: s?.template_id,
    outfit: s?.outfit ?? '',
    photos: { faceFront: addr('face-front'), faceLeft: addr('face-left'), faceRight: addr('face-right'), faceSmile: addr('face-smile'), body: addr('body') },
    providerRequestId: job.provider_request_id,
  });
}

export async function claim({ req, env }: Ctx) {
  await runnerAuth(env, req);
  const held = await claimedJob(env);
  if (held) return claimView(env, held);
  // The unique index allows one claimed row; a lost race falls into the catch and returns the winner's job.
  try {
    const res = await env.DB.batch([
      env.DB
        .prepare(`UPDATE jobs SET state = 'claimed', claimed_at = ?, updated_at = ?, attempts = attempts + 1, media_token = ?
                  WHERE id = (SELECT j.id FROM jobs j JOIN sessions s ON s.id = j.session_id
                    WHERE j.state = 'queued' AND j.source = 'real' AND s.state = 'queued' ORDER BY j.created_at, j.id LIMIT 1)`)
        .bind(nowIso(), nowIso(), randomHex(32)),
      env.DB.prepare(`UPDATE sessions SET state = 'generating', updated_at = ? WHERE id = (SELECT session_id FROM jobs WHERE state = 'claimed') AND state = 'queued' AND changes() = 1`).bind(nowIso()),
    ]);
    if (res[0].meta.changes !== 1) return new Response(null, { status: 204 });
  } catch (e) {
    if (!isUnique(e)) throw e;
  }
  const job = await claimedJob(env);
  if (!job) return new Response(null, { status: 204 });
  await logEvent(env, job.session_id, 'job_claimed', { attempt: job.attempts });
  return claimView(env, job);
}

async function ownJob(env: Env, id: string) {
  const job = await one<Job>(env.DB, 'SELECT * FROM jobs WHERE id = ?', id);
  if (!job) throw err(404, 'NOT_FOUND');
  return job;
}

export async function submitted({ req, env }: Ctx, jobId: string) {
  await runnerAuth(env, req);
  const b = await readJson<{ providerRequestId?: unknown; model?: unknown }>(req);
  if (typeof b.providerRequestId !== 'string' || !b.providerRequestId || b.providerRequestId.length > 200) throw err(400, 'BAD_REQUEST', 'providerRequestId required');
  const model = typeof b.model === 'string' ? b.model.slice(0, 100) : null;
  // Saved once; a job is never submitted twice, so a different id on a job that already has one is refused.
  const r = await run(
    env.DB,
    `UPDATE jobs SET provider_request_id = ?, model = ?, updated_at = ? WHERE id = ? AND state = 'claimed' AND (provider_request_id IS NULL OR provider_request_id = ?)`,
    b.providerRequestId, model, nowIso(), jobId, b.providerRequestId,
  );
  if (r.meta.changes !== 1) throw err(409, 'JOB_NOT_YOURS');
  return json({ ok: true });
}

export async function putClip({ req, env }: Ctx, jobId: string) {
  await runnerAuth(env, req);
  const job = await ownJob(env, jobId);
  if (job.state === 'done') {
    const c = await one<{ id: string }>(env.DB, 'SELECT id FROM clips WHERE job_id = ?', jobId);
    if (c) return json({ clipId: c.id }); // a retried upload whose answer was lost
  }
  if (job.state !== 'claimed') throw err(409, 'JOB_NOT_YOURS');
  const cost = Number(req.headers.get('X-Cost-Usd'));
  const costUsd = Number.isFinite(cost) && cost >= 0 ? cost : 0;
  const review = req.headers.get('X-Needs-Review') === '1';
  const buf = await req.arrayBuffer();
  if (buf.byteLength === 0) throw err(400, 'BAD_REQUEST', 'empty clip');

  const clipId = randomHex(16);
  const key = `clips/${clipId}.mp4`;
  await env.FILES.put(key, buf, { httpMetadata: { contentType: 'video/mp4' } });
  const t = nowIso();
  const target = review ? 'review' : 'delivered';
  const res = await env.DB.batch([
    env.DB
      .prepare(`UPDATE jobs SET state = 'done', cost_usd = cost_usd + ?, updated_at = ? WHERE id = ? AND state = 'claimed' AND EXISTS (SELECT 1 FROM sessions WHERE id = jobs.session_id AND state = 'generating')`)
      .bind(costUsd, t, jobId),
    env.DB.prepare(`INSERT INTO clips (id, session_id, job_id, file_key, source, created_at, delete_after) SELECT ?, ?, ?, ?, 'real', ?, ? WHERE changes() = 1`).bind(clipId, job.session_id, jobId, key, t, addMs(CLIP_LIFE_MS)),
    env.DB
      .prepare(`UPDATE sessions SET state = ?, live = ?, clip_id = ?, fail_reason = ?, updated_at = ? WHERE id = ? AND state = 'generating' AND changes() = 1`)
      .bind(target, review ? 1 : 0, clipId, review ? 'RUNNER_REVIEW' : null, t, job.session_id),
    env.DB.prepare(`UPDATE tickets SET status = 'used' WHERE code = (SELECT ticket_code FROM sessions WHERE id = ? AND state = 'delivered') AND changes() = 1`).bind(job.session_id),
  ]);
  if (res[2].meta.changes !== 1) {
    await env.FILES.delete(key).catch(() => {});
    throw err(409, 'JOB_NOT_YOURS');
  }
  if (!review) await deleteScans(env, job.session_id);
  await logEvent(env, job.session_id, review ? 'clip_review' : 'delivered', { source: 'real', costUsd });
  if (!review) await sendClipMail(env, job.session_id);
  return json({ clipId });
}

export async function fail({ req, env }: Ctx, jobId: string) {
  await runnerAuth(env, req);
  const b = await readJson<{ reason?: unknown; final?: unknown; costUsd?: unknown }>(req);
  const reason = (typeof b.reason === 'string' ? b.reason : 'RUNNER_FAILED').slice(0, 200);
  const cost = Number(b.costUsd);
  const costUsd = Number.isFinite(cost) && cost >= 0 ? cost : 0;
  const job = await ownJob(env, jobId);
  if (job.state !== 'claimed') throw err(409, 'JOB_NOT_YOURS');
  const t = nowIso();
  const final = b.final === true || job.attempts >= 3; // at most 3 attempts in total
  if (!final) {
    // Back in the queue; the provider request of the failed attempt is forgotten, the new attempt submits afresh.
    const res = await env.DB.batch([
      env.DB.prepare(`UPDATE sessions SET state = 'queued', updated_at = ? WHERE id = ? AND state = 'generating' AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state = 'claimed')`).bind(t, job.session_id, jobId),
      env.DB
        .prepare(`UPDATE jobs SET state = 'queued', media_token = NULL, claimed_at = NULL, provider_request_id = NULL, cost_usd = cost_usd + ?, updated_at = ? WHERE id = ? AND state = 'claimed' AND changes() = 1`)
        .bind(costUsd, t, jobId),
    ]);
    if (res[1].meta.changes !== 1) throw err(409, 'JOB_NOT_YOURS');
    await logEvent(env, job.session_id, 'job_requeued', { reason, attempt: job.attempts });
    return json({ state: 'queued' });
  }
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE jobs SET state = 'failed', cost_usd = cost_usd + ?, updated_at = ? WHERE id = ? AND state = 'claimed'`).bind(costUsd, t, jobId),
    env.DB.prepare(`UPDATE sessions SET state = 'failed', live = 0, fail_reason = ?, updated_at = ? WHERE id = ? AND state = 'generating' AND changes() = 1`).bind(reason, t, job.session_id),
  ]);
  if (res[0].meta.changes !== 1) throw err(409, 'JOB_NOT_YOURS');
  await deleteScans(env, job.session_id);
  await logEvent(env, job.session_id, 'job_failed', { reason });
  return json({ state: 'failed' });
}

/** Short-lived photo address for the video provider: no header, valid while the job is claimed and for 30 minutes. */
export async function media({ req, env }: Ctx, token: string, slot: string) {
  if (!isSlot(slot) || token.length < 32) throw err(404, 'NOT_FOUND');
  const job = await one<{ session_id: string }>(env.DB, `SELECT session_id FROM jobs WHERE media_token = ? AND state = 'claimed' AND claimed_at > ?`, token, addMs(-30 * 60_000));
  if (!job) throw err(404, 'NOT_FOUND');
  // The body slot carries the headless copy when the session has one.
  const res = (slot === 'body' && (await serveObject(req, env, genKey(job.session_id), 'image/jpeg', 'no-store'))) || (await serveObject(req, env, scanKey(job.session_id, slot), 'image/jpeg', 'no-store'));
  if (!res) throw err(404, 'NOT_FOUND');
  return res;
}
