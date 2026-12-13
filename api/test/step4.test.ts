import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { advanceSimulated } from '../src/core';
import { ADMIN, RUNNER, call, fixture, j, listKeys, mkTicket, open, putSample, sessionOf, walk } from './helpers';

const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;
const heartbeat = () => call('POST', '/api/runner/heartbeat', { ...RUNNER, body: { version: 't' } });
const gen = (t: string, templateId = 'hackstage') => call('POST', '/api/session/generate', { token: t, body: { templateId } });

describe('templates', () => {
  it('lists templates and serves assets with ranges', async () => {
    expect(await j(await call('GET', '/api/templates'))).toEqual([
      { id: 'hackstage', title: 'La Hackstage', status: 'live', previewUrl: '/api/templates/hackstage/preview.mp4', posterUrl: '/api/templates/hackstage/poster.jpg' },
      { id: 'festival', title: 'La festival', status: 'live', previewUrl: '/api/templates/festival/preview.mp4', posterUrl: '/api/templates/festival/poster.jpg' },
    ]);
    expect((await call('GET', '/api/templates/hackstage/preview.mp4')).status).toBe(404);
    await env.FILES.put('templates/hackstage/preview.mp4', new Uint8Array(100).map((_, i) => i));
    const r = await call('GET', '/api/templates/hackstage/preview.mp4', { headers: { Range: 'bytes=10-19' } });
    expect([r.status, r.headers.get('Content-Range')]).toEqual([206, 'bytes 10-19/100']);
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });
});

describe('generate', () => {
  it('needs body_ok and a live template', async () => {
    const t = await walk('G1', 'face_ok');
    expect((await gen(t)).status).toBe(409);
    const t2 = await walk('G2', 'body_ok');
    expect((await j(await gen(t2, 'nope'))).error).toBe('TEMPLATE_UNKNOWN');
    expect((await j(await gen(t2, 'hackstage')))).toEqual({ state: 'queued', source: 'simulated' });
  });

  it('creates the job row in the same move to queued; locks the template', async () => {
    const t = await walk('G3', 'body_ok');
    await gen(t);
    const s = await env.DB.prepare('SELECT state, template_id FROM sessions').first<any>();
    const job = await env.DB.prepare('SELECT * FROM jobs').first<any>();
    expect(s).toEqual({ state: 'queued', template_id: 'hackstage' });
    expect(job).toMatchObject({ state: 'queued', source: 'simulated', attempts: 0 });
  });

  it('twice, one after the other, gives one job and the same answer', async () => {
    const t = await walk('G4', 'body_ok');
    const a = await j(await gen(t));
    const b = await j(await gen(t));
    expect(b).toEqual(a);
    expect(await count('SELECT COUNT(*) AS n FROM jobs')).toBe(1);
  });

  it('five at the same moment give exactly one job, every caller sees success', async () => {
    const t = await walk('G5', 'body_ok');
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => gen(t)));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set((await Promise.all(rs.map(j))).map((b) => JSON.stringify(b))).size).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM jobs')).toBe(1);
  });

  it('a live runner makes the job real and counts it; the daily cap refuses; pause makes it simulated', async () => {
    expect((await heartbeat()).status).toBe(200);
    const t = await walk('G6', 'body_ok');
    expect(await j(await gen(t))).toEqual({ state: 'queued', source: 'real' });
    const key = `jobs:${new Date().toISOString().slice(0, 10)}`;
    expect((await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first<any>()).value).toBe('1');
    // cap reached
    await env.DB.prepare('UPDATE meta SET value = ? WHERE key = ?').bind('25', key).run();
    const t2 = await walk('G7', 'body_ok');
    const r = await gen(t2);
    expect([r.status, (await j(r)).error]).toEqual([503, 'DAILY_CAP']);
    expect((await sessionOf(t2)).state).toBe('body_ok');
    // paused
    await call('POST', '/api/admin/pause', { token: 'test-admin-key', body: { paused: true } });
    expect(await j(await gen(t2))).toEqual({ state: 'queued', source: 'simulated' });
  });

  it('queueAhead counts real jobs queued before mine', async () => {
    await heartbeat();
    const a = await walk('Q1', 'queued');
    const b = await walk('Q2', 'queued');
    expect((await sessionOf(a)).queueAhead).toBe(0);
    expect((await sessionOf(b)).queueAhead).toBe(1);
  });
});

describe('simulated path', () => {
  it('runs to delivered: no scans left, ticket used, consent kept', async () => {
    await putSample();
    const t = await walk('S1', 'queued');
    const sid = (await env.DB.prepare('SELECT id FROM sessions').first<any>()).id;
    const s = await sessionOf(t);
    expect(s).toMatchObject({ state: 'delivered', source: 'simulated', templateId: 'hackstage', failReason: null });
    expect(s.clipId).toMatch(/^[0-9a-f]{32}$/);
    expect(await listKeys('scans/')).toEqual([]);
    expect(await listKeys(`scans/${sid}/`)).toEqual([]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'S1'`).first<any>()).status).toBe('used');
    expect(await count('SELECT COUNT(*) AS n FROM consents')).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM clips')).toBe(1);
    const row = await env.DB.prepare('SELECT live, state FROM sessions').first<any>();
    expect(row).toEqual({ live: 0, state: 'delivered' });
    expect((await open('S1')).body.error).toBe('TICKET_USED');
    // events carry no name, e-mail or photo
    const ev = JSON.stringify((await env.DB.prepare('SELECT * FROM events').all()).results);
    expect(ev).not.toMatch(/Ana Test|Holder|@/);
  });

  it('waits for its delays: generating after a tenth, delivered after the full time', async () => {
    const t = await walk('S2', 'queued');
    // walk ran with delay 0 but nothing has read the session yet, so it is still queued
    expect((await env.DB.prepare('SELECT state FROM sessions').first<any>()).state).toBe('queued');
    const sid = (await env.DB.prepare('SELECT id FROM sessions').first<any>()).id;
    const slow = { ...env, SIM_DELAY_SECONDS: '45' } as typeof env;
    const back = (s: number) => env.DB.prepare('UPDATE jobs SET created_at = ?').bind(new Date(Date.now() - s * 1000).toISOString()).run();
    await advanceSimulated(slow, sid);
    expect((await env.DB.prepare('SELECT state FROM sessions').first<any>()).state).toBe('queued');
    await back(10);
    await advanceSimulated(slow, sid);
    expect((await env.DB.prepare('SELECT state FROM sessions').first<any>()).state).toBe('generating');
    await back(46);
    await advanceSimulated(slow, sid);
    expect((await env.DB.prepare('SELECT state FROM sessions').first<any>()).state).toBe('delivered');
    expect((await sessionOf(t)).state).toBe('delivered');
  });

  it('delivers once even when many reads and the cron race', async () => {
    const t = await walk('S3', 'queued');
    await Promise.all([1, 2, 3, 4].map(() => sessionOf(t)));
    expect(await count('SELECT COUNT(*) AS n FROM clips')).toBe(1);
  });
});

describe('clip calls', () => {
  it('page data, byte ranges (206), gone after delete_after, and the shared sample survives a delete', async () => {
    await putSample();
    const t = await walk('K1', 'queued');
    const { clipId } = await sessionOf(t);
    const page = await j(await call('GET', `/api/clip/${clipId}`));
    expect(page).toMatchObject({ source: 'simulated', videoUrl: `/api/clip/${clipId}/video` });
    expect(Date.parse(page.expiresAt) - Date.parse(page.createdAt)).toBeGreaterThan(6.9 * 24 * 3600_000);
    const full = await call('GET', `/api/clip/${clipId}/video`);
    expect([full.status, full.headers.get('Accept-Ranges'), full.headers.get('Content-Length')]).toEqual([200, 'bytes', '1000']);
    const part = await call('GET', `/api/clip/${clipId}/video`, { headers: { Range: 'bytes=100-199' } });
    expect([part.status, part.headers.get('Content-Range'), part.headers.get('Content-Length')]).toEqual([206, 'bytes 100-199/1000', '100']);
    expect(new Uint8Array(await part.arrayBuffer())[0]).toBe(100);
    const open_ = await call('GET', `/api/clip/${clipId}/video`, { headers: { Range: 'bytes=900-' } });
    expect([open_.status, open_.headers.get('Content-Range')]).toEqual([206, 'bytes 900-999/1000']);
    const suffix = await call('GET', `/api/clip/${clipId}/video`, { headers: { Range: 'bytes=-10' } });
    expect([suffix.status, suffix.headers.get('Content-Range')]).toEqual([206, 'bytes 990-999/1000']);
    expect((await call('GET', `/api/clip/${clipId}/video`, { headers: { Range: 'bytes=5000-' } })).status).toBe(416);
    expect((await call('GET', '/api/clip/' + 'a'.repeat(32))).status).toBe(404);

    expect((await call('DELETE', `/api/admin/clip/${clipId}`, { token: 'test-admin-key' })).status).toBe(200);
    const gone = await call('GET', `/api/clip/${clipId}`);
    expect([gone.status, (await j(gone)).error]).toEqual([410, 'CLIP_GONE']);
    expect((await call('GET', `/api/clip/${clipId}/video`)).status).toBe(410);
    expect(await env.FILES.head('templates/hackstage/sample.mp4')).not.toBeNull();
  });
});

describe('full run with the fictional person (test fixtures)', () => {
  it('uploads the fixture photos through the photo routes, passes both checks and gets a clip', async () => {
    await putSample();
    await mkTicket('E2E');
    const token = (await open('E2E')).body.token;
    const as = (m: string, p: string, o: object = {}) => call(m, p, { token, ...o });
    expect((await as('POST', '/api/session/consent', { body: { name: 'Fictional Visitor', accepted: true, textVersion: 'v1', textShown: 't' } })).status).toBe(200);
    for (const s of ['face-front', 'face-left', 'face-right', 'face-smile']) expect((await as('PUT', `/api/session/photo/${s}`, { raw: fixture(s) })).status).toBe(200);
    expect(fixture('face-front').length).toBeGreaterThan(10_000); // a real photo, not a stub
    expect((await j(await as('POST', '/api/session/check/face'))).ok).toBe(true);
    expect((await as('PUT', '/api/session/photo/body', { raw: fixture('body') })).status).toBe(200);
    expect((await j(await as('POST', '/api/session/check/body'))).ok).toBe(true);
    expect((await j(await gen(token))).state).toBe('queued');
    const s = await sessionOf(token);
    expect(s).toMatchObject({ state: 'delivered' });
    expect(s.kind).toBeUndefined();
    expect(await listKeys('scans/')).toEqual([]);
  });
});

describe('demo mode is gone', () => {
  it('has no demo photo route and no kind in any fan answer', async () => {
    const t = await walk('NK1', 'started');
    for (const slot of ['face-front', 'body']) expect((await call('GET', `/api/demo/photo/${slot}`, { token: t })).status).toBe(404);
    expect(Object.keys(await sessionOf(t)).sort()).toEqual(['bodyAttemptsLeft', 'clipId', 'failReason', 'faceAttemptsLeft', 'queueAhead', 'source', 'state', 'templateId'].sort());
  });
  it('the admin ignores a kind and stores every ticket as standard; migration 0004 resets old rows', async () => {
    await call('POST', '/api/admin/tickets', { ...ADMIN, body: { tickets: [{ code: 'OLDKIND', kind: 'demo' }] } });
    expect((await env.DB.prepare(`SELECT kind FROM tickets WHERE code = 'OLDKIND'`).first<any>()).kind).toBe('standard');
    await env.DB.prepare(`UPDATE tickets SET kind = 'demo' WHERE code = 'OLDKIND'`).run(); // a row from before
    const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith('0004'))!;
    for (const q of m.queries) await env.DB.prepare(q).run();
    expect((await env.DB.prepare(`SELECT kind FROM tickets WHERE code = 'OLDKIND'`).first<any>()).kind).toBe('standard');
  });
});

describe('the five scans', () => {
  it('all five are stored for a session and none is left after delivery', async () => {
    await putSample();
    const t = await walk('FIVE', 'body_ok');
    const sid = (await env.DB.prepare('SELECT id FROM sessions').first<any>()).id;
    expect((await listKeys(`scans/${sid}/`)).map((k) => k.split('/').pop()).sort()).toEqual(['body.jpg', 'face-front.jpg', 'face-left.jpg', 'face-right.jpg', 'face-smile.jpg']);
    await gen(t);
    expect((await sessionOf(t)).state).toBe('delivered');
    expect(await listKeys('scans/')).toEqual([]);
  });
  it('a failed face check deletes all four face photos', async () => {
    const t = await walk('FOUR', 'consented');
    const sid = (await env.DB.prepare('SELECT id FROM sessions').first<any>()).id;
    for (const s of ['face-front', 'face-left', 'face-right']) await call('PUT', `/api/session/photo/${s}`, { token: t, raw: fixture(s) });
    await call('PUT', '/api/session/photo/face-smile', { token: t, raw: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new TextEncoder().encode('@@REJECT:NO_FACE@@')]) });
    expect((await listKeys(`scans/${sid}/`)).length).toBe(4);
    const r = await j(await call('POST', '/api/session/check/face', { token: t }));
    expect([r.ok, r.reason]).toEqual([false, 'NO_FACE']);
    expect(await listKeys(`scans/${sid}/`)).toEqual([]);
  });
});
