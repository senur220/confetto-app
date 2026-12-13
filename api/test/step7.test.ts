import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runCron } from '../src/cron';
import { RUNNER, call, j, jpeg, listKeys, putSample, sessionOf, walk } from './helpers';

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const hb = () => call('POST', '/api/runner/heartbeat', { ...RUNNER, body: {} });
const st = async () => (await env.DB.prepare('SELECT state FROM sessions').first<any>()).state;

describe('cron', () => {
  it('stores lastCron and keeps the health call working', async () => {
    await runCron(env);
    const h = await j(await call('GET', '/api/health'));
    expect(h.lastCron).toMatch(/^\d{4}-/);
    expect(h.ok).toBe(true);
  });

  it('expires sessions idle for 15 minutes and deletes their scans', async () => {
    const t = await walk('E1', 'face_ok');
    const t2 = await walk('E2', 'face_ok');
    await env.DB.prepare(`UPDATE sessions SET updated_at = ? WHERE ticket_code = 'E1'`).bind(ago(16)).run();
    await runCron(env);
    expect((await call('GET', '/api/session', { token: t })).status).toBe(410);
    expect((await sessionOf(t2)).state).toBe('face_ok');
    const ids = (await env.DB.prepare(`SELECT id FROM sessions WHERE ticket_code = 'E1'`).first<any>()).id;
    expect(await listKeys(`scans/${ids}/`)).toEqual([]);
    expect((await listKeys('scans/')).length).toBe(4);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'E1'`).first<any>()).status).toBe('free');
  });

  it('finishes simulated jobs nobody is watching', async () => {
    await putSample();
    await walk('SM', 'queued');
    expect(await st()).toBe('queued');
    await runCron(env);
    expect(await st()).toBe('delivered');
    expect(await listKeys('scans/')).toEqual([]);
  });

  it('a real job queued for 100 minutes keeps waiting; over 120 minutes it goes to review and its job fails', async () => {
    await hb();
    const t = await walk('Q120', 'queued');
    await runCron(env);
    expect(await st()).toBe('queued');
    await env.DB.prepare('UPDATE jobs SET created_at = ?').bind(ago(100)).run();
    await runCron(env);
    expect(await st()).toBe('queued');
    await env.DB.prepare('UPDATE jobs SET created_at = ?').bind(ago(121)).run();
    await runCron(env);
    expect(await sessionOf(t)).toMatchObject({ state: 'review', failReason: 'QUEUE_TIMEOUT' });
    expect((await env.DB.prepare('SELECT state FROM jobs').first<any>()).state).toBe('failed');
  });

  it('a job claimed 100 minutes ago is still claimed after the cron; at 121 minutes it goes to review and frees the claim slot', async () => {
    await hb();
    const t = await walk('C120', 'queued');
    await walk('NEXT', 'queued');
    expect((await call('POST', '/api/runner/claim', RUNNER)).status).toBe(200);
    await env.DB.prepare(`UPDATE jobs SET claimed_at = ? WHERE state = 'claimed'`).bind(ago(100)).run();
    await runCron(env);
    expect((await env.DB.prepare(`SELECT state FROM jobs WHERE state = 'claimed'`).first<any>())?.state).toBe('claimed');
    expect((await sessionOf(t)).state).toBe('generating');
    await env.DB.prepare(`UPDATE jobs SET claimed_at = ? WHERE state = 'claimed'`).bind(ago(121)).run();
    await runCron(env);
    expect(await sessionOf(t)).toMatchObject({ state: 'review', failReason: 'GENERATION_TIMEOUT' });
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'claimed'`).first<any>()).n).toBe(0);
    const c = await j(await call('POST', '/api/runner/claim', RUNNER)); // the next job can be claimed
    expect(c.sessionId).not.toBe((await env.DB.prepare(`SELECT id FROM sessions WHERE ticket_code = 'C120'`).first<any>()).id);
  });

  it('a guest who closed the page for 100 minutes still gets the clip: nothing idles out a queued or generating session', async () => {
    await hb();
    const t = await walk('AWAY', 'queued');
    const c = await j(await call('POST', '/api/runner/claim', RUNNER));
    const old = ago(100);
    await env.DB.prepare('UPDATE sessions SET updated_at = ?, created_at = ?').bind(old, old).run();
    await env.DB.prepare('UPDATE jobs SET claimed_at = ?, created_at = ?, updated_at = ?').bind(old, old, old).run();
    await runCron(env);
    expect((await env.DB.prepare('SELECT state, live FROM sessions').first<any>())).toEqual({ state: 'generating', live: 1 });
    const mine = await sessionOf(t); // the same token, 100 minutes later
    expect(mine.state).toBe('generating');
    // the runner finishes at last; the clip is accepted and delivered
    const up = await call('PUT', `/api/runner/job/${c.jobId}/clip`, { ...RUNNER, raw: jpeg('x', 200), headers: { 'X-Cost-Usd': '1' } });
    expect(up.status).toBe(200);
    expect(await sessionOf(t)).toMatchObject({ state: 'delivered', source: 'real' });
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'AWAY'`).first<any>()).status).toBe('used');
  });

  it('deletes clips past delete_after; the shared sample is never deleted', async () => {
    await putSample();
    await hb();
    await walk('D1', 'queued');
    const c = await j(await call('POST', '/api/runner/claim', RUNNER));
    const { clipId } = await j(await call('PUT', `/api/runner/job/${c.jobId}/clip`, { ...RUNNER, raw: jpeg('x', 300) }));
    await walk('D2', 'queued'); // simulated? runner is alive => real; read it via cron after pausing is not needed
    await env.DB.prepare('UPDATE clips SET delete_after = ?').bind(ago(1)).run();
    await runCron(env);
    expect(await env.FILES.head(`clips/${clipId}.mp4`)).toBeNull();
    expect((await env.DB.prepare('SELECT file_key FROM clips WHERE id = ?').bind(clipId).first<any>()).file_key).toBe('deleted');
    expect((await call('GET', `/api/clip/${clipId}`)).status).toBe(410);
    expect(await env.FILES.head('templates/hackstage/sample.mp4')).not.toBeNull();
    await runCron(env); // idempotent
  });

  it('removes scans of closed sessions and of no session; keeps live ones', async () => {
    const t = await walk('SW', 'face_ok');
    const live = (await env.DB.prepare('SELECT id FROM sessions').first<any>()).id;
    await env.FILES.put('scans/orphan/body.jpg', jpeg());
    await env.FILES.put('scans/closed/body.jpg', jpeg());
    await env.DB.prepare(`INSERT INTO sessions (id, ticket_code, token_hash, state, live, created_at, updated_at) VALUES ('closed', 'SW', 'h', 'failed', 0, 'a', 'a')`).run();
    await runCron(env);
    expect((await listKeys('scans/')).every((k) => k.startsWith(`scans/${live}/`))).toBe(true);
    expect((await listKeys('scans/')).length).toBe(4);
    void t;
  });

  it('clears stale check locks', async () => {
    await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('chk:old', ?), ('chk:new', ?)`).bind(`${Date.now() - 300_000}-a`, `${Date.now()}-b`).run();
    await runCron(env);
    const keys = (await env.DB.prepare(`SELECT key FROM meta WHERE key LIKE 'chk:%'`).all()).results.map((r: any) => r.key);
    expect(keys).toEqual(['chk:new']);
  });
});

describe('the scheduled entry point', () => {
  it('runs the duties and stores lastCron', async () => {
    const { createScheduledController } = await import('cloudflare:test');
    const worker = (await import('../src/index')).default;
    await worker.scheduled(createScheduledController({ cron: '* * * * *' }), env);
    expect((await j(await call('GET', '/api/health'))).lastCron).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});
