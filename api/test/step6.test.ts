import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ADMIN, RUNNER, call, j, listKeys, mkTicket, open, sessionOf, walk } from './helpers';

const adm = (m: string, p: string, body?: unknown) => call(m, p, { ...ADMIN, body });
const hb = () => call('POST', '/api/runner/heartbeat', { ...RUNNER, body: {} });
const sid = async (code: string) => (await env.DB.prepare('SELECT id FROM sessions WHERE ticket_code = ?').bind(code).first<any>()).id as string;

describe('admin tickets', () => {
  it('adds (generating missing codes), lists, refuses bad input, reports duplicates', async () => {
    const r = await adm('POST', '/api/admin/tickets', { tickets: [{ holder: 'Ion' }, { code: 'VIP-0001' }, {}] });
    expect(r.status).toBe(201);
    const b = await j(r);
    expect(b.created.length).toBe(3);
    expect(b.created[0].code).toMatch(/^[A-Z2-9]{10}$/);
    expect(b.created[1]).toMatchObject({ code: 'VIP-0001' });
    expect(b.created[1].kind).toBeUndefined();
    const again = await j(await adm('POST', '/api/admin/tickets', { tickets: [{ code: 'VIP-0001' }] }));
    expect(again).toMatchObject({ created: [], duplicates: ['VIP-0001'] });
    const list = await j(await adm('GET', '/api/admin/tickets'));
    expect(list.length).toBe(3);
    expect(list.find((t: any) => t.code === 'VIP-0001')).toEqual({ code: 'VIP-0001', holder: null, status: 'free', createdAt: expect.any(String) });
    expect((await adm('POST', '/api/admin/tickets', { tickets: [] })).status).toBe(400);
    expect((await adm('POST', '/api/admin/tickets', { tickets: [{ code: 'a b' }] })).status).toBe(400);
  });
  it('a ticket added by the admin opens', async () => {
    await adm('POST', '/api/admin/tickets', { tickets: [{ code: 'OPEN-1' }] });
    expect((await open('OPEN-1')).r.status).toBe(200);
  });
});

describe('unblock and release', () => {
  it('unblock frees a blocked ticket only', async () => {
    await mkTicket('UB');
    expect((await adm('POST', '/api/admin/ticket/UB/unblock')).status).toBe(409);
    await env.DB.prepare(`UPDATE tickets SET status = 'blocked'`).run();
    expect((await adm('POST', '/api/admin/ticket/UB/unblock')).status).toBe(200);
    expect((await open('UB')).r.status).toBe(200);
    expect((await adm('POST', '/api/admin/ticket/NOPE/unblock')).status).toBe(404);
  });
  it('release frees a used ticket and closes a live session with its queued job', async () => {
    const t = await walk('RL', 'queued'); // simulated job, not yet advanced
    expect((await adm('POST', '/api/admin/ticket/RL/release')).status).toBe(200);
    expect((await sessionOf(t)).state).toBe('failed');
    expect(await listKeys('scans/')).toEqual([]);
    expect((await env.DB.prepare('SELECT state FROM jobs').first<any>()).state).toBe('failed');
    expect((await open('RL')).r.status).toBe(200);
    await env.DB.prepare(`UPDATE tickets SET status = 'used' WHERE code = 'RL'`).run();
    await env.DB.prepare(`UPDATE sessions SET live = 0, state = 'delivered'`).run();
    expect((await adm('POST', '/api/admin/ticket/RL/release')).status).toBe(200);
    expect((await env.DB.prepare(`SELECT status FROM tickets`).first<any>()).status).toBe('free');
  });
  it('release is refused with JOB_RUNNING while its job is claimed', async () => {
    await hb();
    await walk('RJ', 'queued');
    await call('POST', '/api/runner/claim', RUNNER);
    const r = await adm('POST', '/api/admin/ticket/RJ/release');
    expect([r.status, (await j(r)).error]).toEqual([409, 'JOB_RUNNING']);
    expect((await env.DB.prepare('SELECT state FROM sessions').first<any>()).state).toBe('generating');
  });
});

describe('review decisions', () => {
  it('approve and reject need a session in review; approve needs a clip', async () => {
    const t = await walk('RV', 'queued');
    const id = await sid('RV');
    expect((await adm('POST', `/api/admin/session/${id}/approve`)).status).toBe(409);
    expect((await adm('POST', `/api/admin/session/${id}/reject`)).status).toBe(409);
    await env.DB.prepare(`UPDATE sessions SET state = 'review'`).run();
    const r = await adm('POST', `/api/admin/session/${id}/approve`);
    expect([r.status, (await j(r)).error]).toEqual([409, 'NO_CLIP']);
    expect((await adm('POST', `/api/admin/session/${id}/reject`)).status).toBe(200);
    expect((await sessionOf(t)).state).toBe('failed');
    expect((await adm('POST', '/api/admin/session/zzz/approve')).status).toBe(404);
  });
  it('expire works before the queue only', async () => {
    const t = await walk('EX', 'body_ok');
    const id = await sid('EX');
    expect(await j(await adm('POST', `/api/admin/session/${id}/expire`))).toEqual({ state: 'expired' });
    expect((await call('GET', '/api/session', { token: t })).status).toBe(410);
    expect(await listKeys('scans/')).toEqual([]);
    const q = await walk('EX2', 'queued');
    expect((await adm('POST', `/api/admin/session/${await sid('EX2')}/expire`)).status).toBe(409);
    void q;
  });
});

describe('overview, pause, events', () => {
  it('overview shows counters, runner, verifier mode, cron and live sessions', async () => {
    await walk('OV', 'consented');
    const o = await j(await adm('GET', '/api/admin/overview'));
    expect(o).toMatchObject({ verifierMode: 'simulated', runnerAlive: false, paused: false, lastCron: null });
    expect(o.counters.sessions).toEqual({ consented: 1 });
    expect(o.counters.tickets).toEqual({ free: 1 });
    expect(o.liveSessions.length).toBe(1);
    expect(o.liveSessions[0]).toMatchObject({ ticketCode: 'OV', state: 'consented' });
    expect(o.liveSessions[0].kind).toBeUndefined();
    await hb();
    expect((await j(await adm('GET', '/api/admin/overview'))).runnerAlive).toBe(true);
  });
  it('pause validates and sticks', async () => {
    expect((await adm('POST', '/api/admin/pause', { paused: 'yes' })).status).toBe(400);
    expect(await j(await adm('POST', '/api/admin/pause', { paused: true }))).toEqual({ paused: true });
    expect((await j(await adm('GET', '/api/admin/overview'))).paused).toBe(true);
  });
  it('events are filterable by session and never hold names, e-mails or photos', async () => {
    const t = await walk('EV', 'face_ok');
    const id = await sid('EV');
    const mine = await j(await adm('GET', `/api/admin/events?session=${id}`));
    expect(mine.length).toBeGreaterThan(2);
    expect(mine.every((e: any) => e.sessionId === id)).toBe(true);
    expect(JSON.stringify(await j(await adm('GET', '/api/admin/events')))).not.toMatch(/Ana Test|Holder|@example/);
    void t;
  });
  it('clip delete is admin-only', async () => {
    expect((await call('DELETE', '/api/admin/clip/x', { token: 'nope' })).status).toBe(401);
    expect((await adm('DELETE', '/api/admin/clip/x')).status).toBe(404);
  });
});

describe('operator clip and review cause', () => {
  const mp4 = new Uint8Array(500).map((_, i) => (i * 3) % 256);
  const review = async (code: string) => {
    await hb();
    const t = await walk(code, 'queued');
    const c = await j(await call('POST', '/api/runner/claim', RUNNER));
    const { clipId } = await j(await call('PUT', `/api/runner/job/${c.jobId}/clip`, { ...RUNNER, raw: mp4, headers: { 'X-Needs-Review': '1' } }));
    return { t, clipId, id: await sid(code) };
  };

  it('plays a clip in review, with byte ranges, for the admin key only', async () => {
    const { clipId } = await review('OC1');
    expect((await call('GET', `/api/clip/${clipId}/video`)).status).toBe(404); // the fan route still hides it
    expect((await call('GET', `/api/admin/clip/${clipId}/video`)).status).toBe(401);
    expect((await call('GET', `/api/admin/clip/${clipId}/video`, { token: 'bad' })).status).toBe(401);
    const full = await call('GET', `/api/admin/clip/${clipId}/video`, ADMIN);
    expect([full.status, full.headers.get('Content-Type'), full.headers.get('Content-Length')]).toEqual([200, 'video/mp4', '500']);
    const part = await call('GET', `/api/admin/clip/${clipId}/video`, { ...ADMIN, headers: { Range: 'bytes=3-12' } });
    expect([part.status, part.headers.get('Content-Range')]).toEqual([206, 'bytes 3-12/500']);
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([...mp4.slice(3, 13)]);
    expect((await call('GET', `/api/admin/clip/${'0'.repeat(32)}/video`, ADMIN)).status).toBe(404);
  });

  it('is gone (410) after the clip was deleted', async () => {
    const { clipId } = await review('OC2');
    await adm('DELETE', `/api/admin/clip/${clipId}`);
    const r = await call('GET', `/api/admin/clip/${clipId}/video`, ADMIN);
    expect([r.status, (await j(r)).error]).toEqual([410, 'CLIP_GONE']);
  });

  it('overview liveSessions carry failReason and clipId', async () => {
    const { id, clipId } = await review('OC3');
    await walk('OC4', 'consented');
    const live = (await j(await adm('GET', '/api/admin/overview'))).liveSessions;
    expect(live.find((s: any) => s.id === id)).toMatchObject({ state: 'review', failReason: 'RUNNER_REVIEW', clipId });
    expect(live.find((s: any) => s.ticketCode === 'OC4')).toMatchObject({ failReason: null, clipId: null });
    // approving clears the reason, so a delivered session carries none
    await adm('POST', `/api/admin/session/${id}/approve`);
    expect((await env.DB.prepare('SELECT fail_reason FROM sessions WHERE id = ?').bind(id).first<any>()).fail_reason).toBeNull();
  });
});

describe('ticket codes are upper case and matched without regard to case', () => {
  it('a ticket added as ab-12cd opens with AB-12CD and with ab-12cd', async () => {
    const r = await adm('POST', '/api/admin/tickets', { tickets: [{ code: '  ab-12cd ' }] });
    expect((await j(r)).created[0].code).toBe('AB-12CD');
    expect((await env.DB.prepare('SELECT code FROM tickets').first<any>()).code).toBe('AB-12CD');
    const a = await open('AB-12CD');
    expect([a.r.status, a.body.state]).toEqual([200, 'started']);
    const b = await call('POST', '/api/ticket/open', { token: a.body.token, body: { code: ' ab-12cd ' } }); // resume, lower case
    expect(await j(b)).toMatchObject({ token: a.body.token, state: 'started' });
    expect((await open('Ab-12Cd')).body.error).toBe('TICKET_BUSY'); // the same ticket
    expect((await adm('POST', '/api/admin/tickets', { tickets: [{ code: 'ab-12cd' }] })).status).toBe(201); // duplicate, case-insensitively
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets').first<any>()).n).toBe(1);
    expect((await adm('POST', '/api/admin/ticket/ab-12cd/release')).status).toBe(200);
  });
});
