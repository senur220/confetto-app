import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { namesMatch } from '../src/names';
import { ADMIN, RUNNER, call, j, jpeg, mkTicket, open, walk } from './helpers';

const consent = (token: string, name: string) =>
  call('POST', '/api/session/consent', { token, body: { name, accepted: true, textVersion: 'v1', textShown: 't' } });
const adm = (m: string, p: string, body?: unknown) => call(m, p, { ...ADMIN, body });

describe('name matching', () => {
  const yes: Array<[string, string]> = [
    ['Ion Popescu', 'Ion Popescu'],
    ['ion popescu', 'ION POPESCU'],
    ['Popescu Ion', 'Ion Popescu'], // order
    ['Stefan Ionescu', 'Ștefan Ionescu'], // diacritics, typed without
    ['Ștefan Ionescu', 'Stefan Ionescu'], // diacritics, typed with
    ['Ştefan Ionescu', 'Ștefan Ionescu'], // cedilla form against comma form
    ['Ana-Maria Țurcanu', 'Ana Maria Turcanu'], // hyphen
    ['Ion-Andrei Popescu', 'Ion Popescu'], // extra given name
    ['Ion Andrei Popescu', 'Ion Popescu'], // extra middle name typed
    ['Ion Popescu', 'Ion Andrei Popescu'], // extra middle name on the ticket
    ['  Ion   Popescu. ', 'Ion Popescu'], // spaces and punctuation
    ['Madonna', 'Madonna'], // one-word holder
    ['Madonna Ciccone', 'Madonna'],
  ];
  const no: Array<[string, string]> = [
    ['Ion', 'Ion Popescu'], // one word against a two-word holder
    ['Popescu', 'Ion Popescu'],
    ['Ion Ionescu', 'Ion Popescu'],
    ['Maria Popescu', 'Ion Popescu'],
    ['Ion Popescu Jr Ionescu Maria', 'Ion Marin'],
    ['Mad', 'Madonna'],
    ['Ana', 'Madonna'],
    ['---', 'Ion Popescu'],
    ['', 'Ion Popescu'],
  ];
  it.each(yes)('%s matches %s', (typed, holder) => expect(namesMatch(typed, holder)).toBe(true));
  it.each(no)('%s does not match %s', (typed, holder) => expect(namesMatch(typed, holder)).toBe(false));
});

describe('name check on consent', () => {
  it('a matching name passes and stores holder_matched = 1; the typed name is kept as typed', async () => {
    await mkTicket('NM1', 'Ion Popescu');
    const t = (await open('NM1')).body.token;
    expect((await consent(t, 'popescu ion-andrei')).status).toBe(200);
    expect(await env.DB.prepare('SELECT name, holder_matched FROM consents').first()).toEqual({ name: 'popescu ion-andrei', holder_matched: 1 });
  });

  it('a mismatch answers NAME_MISMATCH 422 and never says the holder', async () => {
    await mkTicket('NM2', 'Ion Popescu');
    const t = (await open('NM2')).body.token;
    const r = await consent(t, 'Maria Ionescu');
    expect([r.status, (await j(r)).error]).toEqual([422, 'NAME_MISMATCH']);
    expect(JSON.stringify(await (await consent(t, 'Ion Ionescu')).text())).not.toMatch(/Popescu/);
    expect((await env.DB.prepare('SELECT state FROM sessions').first<any>()).state).toBe('started');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM consents').first<any>()).n).toBe(0);
  });

  it('the fifth failed try blocks the ticket; every try and the block are in the event log, without names', async () => {
    await mkTicket('NM3', 'Ion Popescu');
    const t = (await open('NM3')).body.token;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await consent(t, 'Gheorghe Vasilescu');
      codes.push(r.status);
      if (i === 4) expect((await j(r)).error).toBe('TICKET_BLOCKED');
    }
    expect(codes).toEqual([422, 422, 422, 422, 403]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'NM3'`).first<any>()).status).toBe('blocked');
    expect(await env.DB.prepare('SELECT state, live FROM sessions').first()).toEqual({ state: 'blocked', live: 0 });
    expect((await open('NM3')).body.error).toBe('TICKET_BLOCKED');
    const ev = (await env.DB.prepare('SELECT kind, detail FROM events').all()).results as any[];
    expect(ev.filter((e) => e.kind === 'name_mismatch').length).toBe(5);
    expect(ev.filter((e) => e.kind === 'ticket_blocked').length).toBe(1);
    expect(JSON.stringify(ev)).not.toMatch(/Vasilescu|Gheorghe|Popescu|Ion/);
  });

  it('after the operator unblocks, the count starts over; a good name clears it too', async () => {
    await mkTicket('NM4', 'Ion Popescu');
    let t = (await open('NM4')).body.token;
    for (let i = 0; i < 5; i++) await consent(t, 'Alt Nume');
    expect((await adm('POST', '/api/admin/ticket/NM4/unblock')).status).toBe(200);
    t = (await open('NM4')).body.token;
    expect((await consent(t, 'Alt Nume')).status).toBe(422); // first try again, not blocked
    for (let i = 0; i < 3; i++) await consent(t, 'Alt Nume');
    expect((await consent(t, 'Ion Popescu')).status).toBe(200); // fourth failure then success
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key = 'nm:NM4'`).first<any>()).n).toBe(0);
  });

  it('a ticket without a holder takes any name of two characters; holder_matched stays null', async () => {
    await mkTicket('NM5', null);
    const t = (await open('NM5')).body.token;
    expect((await j(await consent(t, 'x'))).error).toBe('NAME_TOO_SHORT');
    expect((await consent(t, 'Oricine Altcineva')).status).toBe(200);
    expect((await env.DB.prepare('SELECT holder_matched FROM consents').first<any>()).holder_matched).toBeNull();
  });

  it('the holder never reaches the phone: open, session and error answers', async () => {
    await mkTicket('NM6', 'Zorilă Veridic');
    const o = await open('NM6');
    const t = o.body.token;
    const bodies = [JSON.stringify(o.body), await (await consent(t, 'Cu Totul Altcineva')).text(), await (await call('GET', '/api/session', { token: t })).text()];
    for (const b of bodies) expect(b).not.toMatch(/Zoril|Veridic/i);
    expect((await consent(t, 'veridic zorila')).status).toBe(200);
    expect(await (await call('GET', '/api/session', { token: t })).text()).not.toMatch(/Zoril|Veridic/i);
  });

  it('the admin can add one ticket with a holder and the check applies to it', async () => {
    const r = await adm('POST', '/api/admin/tickets', { tickets: [{ code: 'nm-7', holder: 'Ștefan Ionescu' }] });
    expect((await j(r)).created[0]).toMatchObject({ code: 'NM-7', holder: 'Ștefan Ionescu' });
    const t = (await open('nm-7')).body.token;
    expect((await consent(t, 'Ionescu Stefan')).status).toBe(200);
  });
});

describe('security baseline', () => {
  const HEADERS: Record<string, string> = {
    'strict-transport-security': 'max-age=31536000',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
  const has = (r: Response) => { for (const [k, v] of Object.entries(HEADERS)) expect(r.headers.get(k), k).toBe(v); };

  it('the four headers are on API answers, errors, static pages and shells', async () => {
    has(await call('GET', '/api/health'));
    has(await call('GET', '/api/nothing')); // 404
    has(await call('POST', '/api/ticket/open', { body: { code: 'ZZZZ' } })); // 404 from a handler
    has(await call('GET', '/api/admin/overview')); // 401
    has(await call('GET', '/api/admin/overview', ADMIN));
    has(await call('GET', '/')); // static file
    has(await call('GET', '/b/ANYCODE')); // shell
    has(await call('GET', '/c/ANYID'));
    has(await call('GET', '/missing-file.txt'));
  });

  it('headers also stay on byte-range answers', async () => {
    await env.FILES.put('templates/hackstage/preview.mp4', new Uint8Array(100));
    const r = await call('GET', '/api/templates/hackstage/preview.mp4', { headers: { Range: 'bytes=0-9' } });
    expect(r.status).toBe(206);
    has(r);
  });

  it('photos, clips and admin answers are no-store', async () => {
    await call('POST', '/api/runner/heartbeat', { ...RUNNER, body: {} });
    const t = await walk('NS2', 'queued');
    const c = await j(await call('POST', '/api/runner/claim', RUNNER));
    expect((await call('GET', c.photos.faceFront)).headers.get('Cache-Control')).toBe('no-store');
    const sid = c.sessionId;
    expect((await call('GET', `/api/admin/session/${sid}/photo/face-front`, ADMIN)).headers.get('Cache-Control')).toContain('no-store');
    const { clipId } = await j(await call('PUT', `/api/runner/job/${c.jobId}/clip`, { ...RUNNER, raw: new Uint8Array(50).fill(1), headers: { 'X-Needs-Review': '1' } }));
    expect((await call('GET', `/api/admin/clip/${clipId}/video`, ADMIN)).headers.get('Cache-Control')).toContain('no-store');
    for (const p of ['/api/admin/overview', '/api/admin/tickets', '/api/admin/events']) expect((await call('GET', p, ADMIN)).headers.get('Cache-Control'), p).toBe('no-store');
    expect((await call('GET', '/api/admin/overview', { token: 'bad' })).headers.get('Cache-Control')).toBe('no-store');
    void t;
  });
});

describe('unknown-code limit on ticket open', () => {
  const tryCode = (code: string, ip = '198.51.100.7') => call('POST', '/api/ticket/open', { body: { code }, headers: { 'cf-connecting-ip': ip } });

  it('the 11th unknown code in the window gets 429; a known code still opens; other addresses are unaffected', async () => {
    await mkTicket('GOOD1');
    const s: number[] = [];
    for (let i = 0; i < 11; i++) s.push((await tryCode('NOPE' + i)).status);
    expect(s).toEqual([404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 429]);
    const limited = await tryCode('NOPE-AGAIN');
    expect([limited.status, (await j(limited)).error]).toEqual([429, 'RATE_LIMITED']);
    expect((await tryCode('GOOD1')).status).toBe(200); // a real code is not blocked by the counter
    expect((await tryCode('NOPE-X', '198.51.100.8')).status).toBe(404);
  });

  it('the window passes: after 10 minutes the count starts over', async () => {
    for (let i = 0; i < 12; i++) await tryCode('Q' + i);
    expect((await tryCode('Q-LATE')).status).toBe(429);
    const old = `1:${Date.now() - 11 * 60_000}`;
    await env.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'unk:198.51.100.7'`).bind(old).run();
    expect((await tryCode('Q-NEW')).status).toBe(404);
  });
});
