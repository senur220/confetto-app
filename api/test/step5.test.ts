import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ADMIN, RUNNER, call, j, listKeys, open, putSample, sessionOf, walk } from './helpers';

const hb = () => call('POST', '/api/runner/heartbeat', { ...RUNNER, body: { version: 't' } });
const claim = () => call('POST', '/api/runner/claim', RUNNER);
const mp4 = (n = 500) => new Uint8Array(n).map((_, i) => (i * 7) % 256);
const putClip = (jobId: string, headers: Record<string, string> = { 'X-Cost-Usd': '0.42' }) => call('PUT', `/api/runner/job/${jobId}/clip`, { ...RUNNER, raw: mp4(), headers });
const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;
const realJob = async (code: string) => {
  await hb();
  const t = await walk(code, 'queued');
  return t;
};

describe('runner key', () => {
  it('every runner call needs the key', async () => {
    for (const [m, p] of [['POST', '/api/runner/heartbeat'], ['POST', '/api/runner/claim'], ['PUT', '/api/runner/job/x/clip'], ['POST', '/api/runner/job/x/fail'], ['POST', '/api/runner/job/x/submitted']]) {
      const r = await call(m, p, { token: 'wrong', body: {} });
      expect([r.status, (await j(r)).error]).toEqual([401, 'RUNNER_KEY']);
    }
    expect((await call('POST', '/api/runner/heartbeat', { body: {} })).status).toBe(401);
  });
  it('heartbeat answers paused', async () => {
    expect(await j(await hb())).toEqual({ paused: false });
    await call('POST', '/api/admin/pause', { ...ADMIN, body: { paused: true } });
    expect(await j(await hb())).toEqual({ paused: true });
  });
});

describe('claim', () => {
  it('204 when nothing is queued; simulated jobs are never claimed', async () => {
    expect((await claim()).status).toBe(204);
    await walk('SIM', 'queued'); // no heartbeat => simulated
    expect((await claim()).status).toBe(204);
  });

  it('takes the oldest queued real job and hands over photo addresses', async () => {
    const a = await realJob('R1');
    await new Promise((r) => setTimeout(r, 5));
    await realJob('R2');
    const r = await claim();
    expect(r.status).toBe(200);
    const c = await j(r);
    const sa = (await env.DB.prepare(`SELECT id, outfit FROM sessions WHERE ticket_code = 'R1'`).first<any>())!;
    expect(c).toMatchObject({ sessionId: sa.id, templateId: 'hackstage', outfit: sa.outfit, providerRequestId: null });
    expect(c.photos.faceFront).toMatch(/^\/api\/media\/[0-9a-f]{64}\/face-front\.jpg$/);
    expect(Object.keys(c.photos).sort()).toEqual(['body', 'faceFront', 'faceLeft', 'faceRight', 'faceSmile']);
    expect(c.photos.faceSmile).toMatch(/^\/api\/media\/[0-9a-f]{64}\/face-smile\.jpg$/);
    expect((await call('GET', c.photos.faceSmile)).status).toBe(200);
    expect((await sessionOf(a)).state).toBe('generating');
    expect(await count(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'claimed'`)).toBe(1);
  });

  it('returns the job this runner already holds, with its saved provider id (restart case)', async () => {
    await realJob('H1');
    await realJob('H2');
    const first = await j(await claim());
    expect((await call('POST', `/api/runner/job/${first.jobId}/submitted`, { ...RUNNER, body: { providerRequestId: 'prov-1', model: 'm' } })).status).toBe(200);
    const again = await j(await claim());
    expect(again.jobId).toBe(first.jobId);
    expect(again.providerRequestId).toBe('prov-1');
    expect(again.photos).toEqual(first.photos);
    expect(await count(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'claimed'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued'`)).toBe(1);
  });

  it('parallel claims all see the same single job', async () => {
    await realJob('P1');
    await realJob('P2');
    const rs = await Promise.all([1, 2, 3, 4, 5].map(claim));
    const ids = new Set((await Promise.all(rs.filter((r) => r.status === 200).map(j))).map((c) => c.jobId));
    expect(ids.size).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'claimed'`)).toBe(1);
  });

  it('submitted: saved once, a different id is refused, not-claimed job is not yours', async () => {
    await realJob('SB');
    const c = await j(await claim());
    const sub = (id: string, body: object) => call('POST', `/api/runner/job/${id}/submitted`, { ...RUNNER, body });
    expect((await sub(c.jobId, { providerRequestId: 'p', model: 'x' })).status).toBe(200);
    expect((await sub(c.jobId, { providerRequestId: 'p', model: 'x' })).status).toBe(200);
    const other = await sub(c.jobId, { providerRequestId: 'q' });
    expect([other.status, (await j(other)).error]).toEqual([409, 'JOB_NOT_YOURS']);
    expect((await sub(c.jobId, {})).status).toBe(400);
    await env.DB.prepare(`UPDATE jobs SET state = 'queued'`).run();
    expect((await j(await sub(c.jobId, { providerRequestId: 'p' }))).error).toBe('JOB_NOT_YOURS');
  });
});

describe('media addresses', () => {
  it('serve scans without a header while the job is claimed, for 30 minutes at most', async () => {
    const t = await realJob('M1');
    const c = await j(await claim());
    const r = await call('GET', c.photos.faceFront);
    expect([r.status, r.headers.get('Content-Type')]).toEqual([200, 'image/jpeg']);
    expect((await call('GET', c.photos.body.replace(/\/[^/]+$/, '/nose.jpg'))).status).toBe(404);
    expect((await call('GET', '/api/media/' + 'a'.repeat(64) + '/body.jpg')).status).toBe(404);
    await env.DB.prepare('UPDATE jobs SET claimed_at = ?').bind(new Date(Date.now() - 31 * 60_000).toISOString()).run();
    expect((await call('GET', c.photos.faceFront)).status).toBe(404);
    await env.DB.prepare('UPDATE jobs SET claimed_at = ?').bind(new Date().toISOString()).run();
    expect((await call('GET', c.photos.faceFront)).status).toBe(200);
    await putClip(c.jobId);
    expect((await call('GET', c.photos.faceFront)).status).toBe(404); // job done
    void t;
  });
});

describe('clip upload', () => {
  it('delivers: clip stored, label-less rules are the runner\'s, scans deleted, ticket used, cost saved', async () => {
    const t = await realJob('C1');
    const c = await j(await claim());
    const r = await putClip(c.jobId);
    const { clipId } = await j(r);
    expect(clipId).toMatch(/^[0-9a-f]{32}$/);
    expect(await env.FILES.head(`clips/${clipId}.mp4`)).not.toBeNull();
    expect(await sessionOf(t)).toMatchObject({ state: 'delivered', clipId, source: 'real' });
    expect(await listKeys('scans/')).toEqual([]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'C1'`).first<any>()).status).toBe('used');
    expect((await env.DB.prepare('SELECT state, cost_usd FROM jobs').first<any>())).toEqual({ state: 'done', cost_usd: 0.42 });
    const v = await call('GET', `/api/clip/${clipId}/video`, { headers: { Range: 'bytes=0-9' } });
    expect([v.status, v.headers.get('Content-Range')]).toEqual([206, 'bytes 0-9/500']);
    // retried upload whose answer was lost: same clip, no second row
    expect(await j(await putClip(c.jobId))).toEqual({ clipId });
    expect(await count('SELECT COUNT(*) AS n FROM clips')).toBe(1);
    // the slot is free again
    await realJob('C2');
    expect((await claim()).status).toBe(200);
  });

  it('X-Needs-Review sends the session to review, keeps the scans, hides the clip; approve delivers', async () => {
    const t = await realJob('V1');
    const c = await j(await claim());
    const { clipId } = await j(await putClip(c.jobId, { 'X-Cost-Usd': '1', 'X-Needs-Review': '1' }));
    const s = await sessionOf(t);
    expect(s.state).toBe('review');
    expect(s.clipId).toBeNull();
    expect((await call('GET', `/api/clip/${clipId}`)).status).toBe(404);
    expect((await listKeys('scans/')).length).toBe(5); // four face photos and the body
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'V1'`).first<any>()).status).toBe('free');
    const sid = (await env.DB.prepare('SELECT id FROM sessions').first<any>()).id;
    expect((await call('GET', `/api/admin/session/${sid}/photo/face-front`, ADMIN)).status).toBe(200);
    expect((await call('POST', `/api/admin/session/${sid}/approve`, ADMIN)).status).toBe(200);
    expect(await sessionOf(t)).toMatchObject({ state: 'delivered', clipId });
    expect((await call('GET', `/api/clip/${clipId}`)).status).toBe(200);
    expect(await listKeys('scans/')).toEqual([]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'V1'`).first<any>()).status).toBe('used');
  });

  it('reject deletes the clip and fails the session', async () => {
    const t = await realJob('V2');
    const c = await j(await claim());
    const { clipId } = await j(await putClip(c.jobId, { 'X-Needs-Review': '1' }));
    const sid = (await env.DB.prepare('SELECT id FROM sessions').first<any>()).id;
    expect((await call('POST', `/api/admin/session/${sid}/reject`, ADMIN)).status).toBe(200);
    expect((await sessionOf(t)).state).toBe('failed');
    expect(await env.FILES.head(`clips/${clipId}.mp4`)).toBeNull();
    expect(await listKeys('scans/')).toEqual([]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'V2'`).first<any>()).status).toBe('free');
  });

  it('is refused for a job that is not claimed', async () => {
    await realJob('N1');
    const id = (await env.DB.prepare('SELECT id FROM jobs').first<any>()).id;
    expect((await j(await putClip(id))).error).toBe('JOB_NOT_YOURS');
    expect((await putClip('nope')).status).toBe(404);
  });
});

describe('fail', () => {
  it('non-final puts the job back (3 attempts at most); final fails the session and frees the ticket', async () => {
    const t = await realJob('F1');
    const f = (id: string, final: boolean) => call('POST', `/api/runner/job/${id}/fail`, { ...RUNNER, body: { reason: 'provider said no', final, costUsd: 0.1 } });
    let c = await j(await claim());
    await call('POST', `/api/runner/job/${c.jobId}/submitted`, { ...RUNNER, body: { providerRequestId: 'p1' } });
    expect(await j(await f(c.jobId, false))).toEqual({ state: 'queued' });
    expect((await sessionOf(t)).state).toBe('queued');
    c = await j(await claim());
    expect(c.providerRequestId).toBeNull(); // a new attempt submits afresh
    expect(await j(await f(c.jobId, false))).toEqual({ state: 'queued' });
    c = await j(await claim());
    expect((await env.DB.prepare('SELECT attempts FROM jobs').first<any>()).attempts).toBe(3);
    expect(await j(await f(c.jobId, false))).toEqual({ state: 'failed' }); // third attempt: no more retries
    expect(await sessionOf(t)).toMatchObject({ state: 'failed', failReason: 'provider said no' });
    expect((await env.DB.prepare('SELECT cost_usd FROM jobs').first<any>()).cost_usd).toBeCloseTo(0.3);
    expect(await listKeys('scans/')).toEqual([]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'F1'`).first<any>()).status).toBe('free');
    expect((await open('F1')).r.status).toBe(200); // a new run is possible
    expect((await f(c.jobId, true)).status).toBe(409);
  });
});

void putSample;
