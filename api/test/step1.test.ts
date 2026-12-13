import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ADMIN, call, j, mkTicket, open } from './helpers';

describe('database groundwork', () => {
  it('changes() carries from one statement to the next inside a batch', async () => {
    await mkTicket('probe');
    const res = await env.DB.batch([
      env.DB.prepare(`UPDATE tickets SET holder = 'x' WHERE code = 'probe'`),
      env.DB.prepare(`INSERT INTO meta (key, value) SELECT 'hit', '1' WHERE changes() = 1`),
      env.DB.prepare(`UPDATE tickets SET holder = 'y' WHERE code = 'nope'`),
      env.DB.prepare(`INSERT INTO meta (key, value) SELECT 'miss', '1' WHERE changes() = 1`),
    ]);
    expect(res.map((r) => r.meta.changes)).toEqual([1, 1, 0, 0]);
    const keys = (await env.DB.prepare('SELECT key FROM meta').all()).results.map((r: any) => r.key);
    expect(keys).toEqual(['hit']);
  });

  it('enforces one live session per ticket and one claimed job in the schema', async () => {
    await mkTicket('t1');
    const ins = (id: string, live: number) =>
      env.DB.prepare(`INSERT INTO sessions (id, ticket_code, token_hash, state, live, created_at, updated_at) VALUES (?, 't1', ?, 'started', ?, 'a', 'a')`).bind(id, id, live).run();
    await ins('s1', 1);
    await expect(ins('s2', 1)).rejects.toThrow(/UNIQUE/);
    await ins('s3', 0);
    const job = (id: string, st: string) => env.DB.prepare(`INSERT INTO jobs (id, session_id, state, source, created_at, updated_at) VALUES (?, ?, ?, 'real', 'a', 'a')`).bind(id, id, st).run();
    await job('j1', 'claimed');
    await expect(job('j2', 'claimed')).rejects.toThrow(/UNIQUE/);
    await job('j3', 'queued');
    await job('j4', 'done');
  });

  it('keeps health working', async () => {
    const r = await call('GET', '/api/health');
    expect(await j(r)).toMatchObject({ ok: true, db: true, files: true });
  });
});

describe('ticket open and resume', () => {
  it('unknown, then a fresh session, then resume with the token', async () => {
    expect((await open('nope')).r.status).toBe(404);
    expect((await open('nope')).body.error).toBe('TICKET_UNKNOWN');
    await mkTicket('A-1');
    const first = await open('A-1');
    expect(first.r.status).toBe(200);
    expect(first.body).toEqual({ token: expect.stringMatching(/^[0-9a-f]{64}$/), state: 'started' }); // no kind
    expect(first.body.token).toMatch(/^[0-9a-f]{64}$/);
    // the database stores only the hash
    const row = await env.DB.prepare('SELECT token_hash FROM sessions').first<{ token_hash: string }>();
    expect(row!.token_hash).not.toBe(first.body.token);
    const again = await call('POST', '/api/ticket/open', { token: first.body.token, body: { code: 'A-1' } });
    expect(await j(again)).toMatchObject({ token: first.body.token, state: 'started' });
    const other = await open('A-1');
    expect(other.r.status).toBe(409);
    expect(other.body.error).toBe('TICKET_BUSY');
  });

  it('five opens at the same moment give one live session', async () => {
    await mkTicket('RACE');
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => open('RACE')));
    const codes = rs.map((x) => x.r.status).sort();
    expect(codes).toEqual([200, 409, 409, 409, 409]);
    expect(rs.filter((x) => x.r.status === 409).every((x) => x.body.error === 'TICKET_BUSY')).toBe(true);
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE ticket_code = 'RACE' AND live = 1`).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('an idle session (15 minutes) is taken over by a new phone', async () => {
    await mkTicket('IDLE');
    const a = await open('IDLE');
    await env.DB.prepare(`UPDATE sessions SET updated_at = ?`).bind(new Date(Date.now() - 16 * 60_000).toISOString()).run();
    const b = await open('IDLE');
    expect(b.r.status).toBe(200);
    expect(b.body.token).not.toBe(a.body.token);
    const old = await call('GET', '/api/session', { token: a.body.token });
    expect(old.status).toBe(410);
    expect((await j(old)).error).toBe('SESSION_EXPIRED');
  });

  it('blocked and used tickets are refused', async () => {
    await mkTicket('B1');
    await mkTicket('U1');
    await env.DB.prepare(`UPDATE tickets SET status = 'blocked' WHERE code = 'B1'`).run();
    await env.DB.prepare(`UPDATE tickets SET status = 'used' WHERE code = 'U1'`).run();
    expect([(await open('B1')).r.status, (await open('B1')).body.error]).toEqual([403, 'TICKET_BLOCKED']);
    expect([(await open('U1')).r.status, (await open('U1')).body.error]).toEqual([409, 'TICKET_USED']);
  });

  it('GET /api/session needs a token and returns the view', async () => {
    expect((await call('GET', '/api/session')).status).toBe(401);
    expect((await j(await call('GET', '/api/session', { token: 'f'.repeat(64) }))).error).toBe('NO_SESSION');
    await mkTicket('V1');
    const { body } = await open('V1');
    expect(await j(await call('GET', '/api/session', { token: body.token }))).toEqual({
      state: 'started', faceAttemptsLeft: 5, bodyAttemptsLeft: 5, templateId: null, clipId: null, source: null, failReason: null, queueAhead: 0,
    });
  });

  it('rate limit answers 429', async () => {
    const hs = { 'cf-connecting-ip': '203.0.113.9' };
    let last = 0;
    for (let i = 0; i < 130; i++) last = (await call('POST', '/api/ticket/open', { body: { code: 'x' }, headers: hs })).status;
    expect(last).toBe(429);
  });
});

describe('consent', () => {
  const ok = { name: 'Ana Test', email: 'ana@example.com', accepted: true, textVersion: 'v1', textShown: 'I agree' };
  it('saves the record and moves to consented', async () => {
    await mkTicket('C1');
    const { body } = await open('C1');
    const r = await call('POST', '/api/session/consent', { token: body.token, body: ok });
    expect(await j(r)).toEqual({ state: 'consented' });
    const c = await env.DB.prepare('SELECT * FROM consents').first<any>();
    expect(c).toMatchObject({ ticket_code: 'C1', name: 'Ana Test', email: 'ana@example.com', text_version: 'v1', text_shown: 'I agree' });
  });
  it('refuses without acceptance or with a short name, and not twice', async () => {
    await mkTicket('C2');
    const { body } = await open('C2');
    const t = body.token;
    expect((await j(await call('POST', '/api/session/consent', { token: t, body: { ...ok, accepted: false } }))).error).toBe('CONSENT_REQUIRED');
    expect((await j(await call('POST', '/api/session/consent', { token: t, body: { ...ok, name: ' a ' } }))).error).toBe('NAME_TOO_SHORT');
    expect((await call('POST', '/api/session/consent', { token: t, body: { ...ok, email: undefined } })).status).toBe(200);
    expect((await call('POST', '/api/session/consent', { token: t, body: ok })).status).toBe(409);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM consents').first<any>()).n).toBe(1);
  });
  it('two consents at the same moment save one record', async () => {
    await mkTicket('C3');
    const { body } = await open('C3');
    const rs = await Promise.all([1, 2, 3].map(() => call('POST', '/api/session/consent', { token: body.token, body: ok })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM consents').first<any>()).n).toBe(1);
  });
});

describe('admin key', () => {
  it('rejects a wrong key', async () => {
    const r = await call('GET', '/api/admin/overview', { token: 'bad' });
    expect([r.status, (await j(r)).error]).toEqual([401, 'ADMIN_KEY']);
    expect((await call('GET', '/api/admin/overview', ADMIN)).status).toBe(200);
  });
});
