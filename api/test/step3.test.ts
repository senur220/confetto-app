import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { CheckDown, claudeVerifier } from '../src/verifier';
import { call, j, jpeg, listKeys, mkTicket, open, sessionOf, walk } from './helpers';

const sidOf = async (code: string) => (await env.DB.prepare('SELECT id FROM sessions WHERE ticket_code = ? ORDER BY created_at DESC').bind(code).first<{ id: string }>())!.id;
const put = (t: string, slot: string, bytes: BodyInit = jpeg()) => call('PUT', `/api/session/photo/${slot}`, { token: t, raw: bytes });
const putFaces = async (t: string, marker = '') => {
  for (const s of ['face-front', 'face-left', 'face-right', 'face-smile']) await put(t, s, jpeg(s === 'face-left' ? marker : ''));
};

describe('photo upload', () => {
  it('stores a JPEG under scans/ and enforces step, size and type', async () => {
    const t = await walk('P1', 'consented');
    const sid = await sidOf('P1');
    expect(await j(await put(t, 'face-front'))).toEqual({ ok: true });
    expect(await listKeys(`scans/${sid}/`)).toEqual([`scans/${sid}/face-front.jpg`]);
    expect((await j(await put(t, 'body'))).error).toBe('WRONG_STEP'); // body needs face_ok
    expect((await put(t, 'nose')).status).toBe(404);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
    expect([(await put(t, 'face-left', png)).status]).toEqual([415]);
    const big = await put(t, 'face-left', new Uint8Array(8 * 1024 * 1024 + 1).fill(0xff));
    expect([big.status, (await j(big)).error]).toEqual([413, 'PHOTO_TOO_LARGE']);
    expect((await listKeys(`scans/${sid}/`)).length).toBe(1);
  });
  it('is refused before consent', async () => {
    await mkTicket('P2');
    const { body } = await open('P2');
    expect((await put(body.token, 'face-front')).status).toBe(409);
  });
});

describe('face check', () => {
  it('three face photos are refused; with the smiling one it passes, and the verifier gets four images', async () => {
    const t = await walk('F0', 'consented');
    for (const s of ['face-front', 'face-left', 'face-right']) await put(t, s);
    const r = await call('POST', '/api/session/check/face', { token: t });
    expect([r.status, (await j(r)).error]).toEqual([400, 'PHOTOS_MISSING']);
    expect((await sessionOf(t)).faceAttemptsLeft).toBe(5); // refused, nothing consumed
    expect((await put(t, 'face-smile')).status).toBe(200);
    expect(await j(await call('POST', '/api/session/check/face', { token: t }))).toEqual({ ok: true, state: 'face_ok' });
  });

  it('PHOTOS_MISSING until all four are there, then passes', async () => {
    const t = await walk('F1', 'consented');
    await put(t, 'face-front');
    const miss = await call('POST', '/api/session/check/face', { token: t });
    expect([miss.status, (await j(miss)).error]).toEqual([400, 'PHOTOS_MISSING']);
    await putFaces(t);
    expect(await j(await call('POST', '/api/session/check/face', { token: t }))).toEqual({ ok: true, state: 'face_ok' });
    expect((await call('POST', '/api/session/check/face', { token: t })).status).toBe(409); // WRONG_STEP now
    const sid = await sidOf('F1');
    expect((await listKeys(`scans/${sid}/`)).length).toBe(4); // a pass keeps the photos
  });

  it('a rejection deletes the photos and counts one attempt; the fifth blocks the ticket', async () => {
    const t = await walk('F2', 'consented');
    const sid = await sidOf('F2');
    for (let i = 1; i <= 4; i++) {
      await putFaces(t, '@@REJECT:BLURRY@@');
      expect(await j(await call('POST', '/api/session/check/face', { token: t }))).toEqual({ ok: false, reason: 'BLURRY', attemptsLeft: 5 - i, state: 'consented' });
      expect(await listKeys(`scans/${sid}/`)).toEqual([]);
      expect((await sessionOf(t)).faceAttemptsLeft).toBe(5 - i);
    }
    await putFaces(t, '@@REJECT:NO_FACE@@');
    expect(await j(await call('POST', '/api/session/check/face', { token: t }))).toEqual({ ok: false, reason: 'NO_FACE', attemptsLeft: 0, state: 'blocked' });
    expect(await listKeys(`scans/${sid}/`)).toEqual([]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'F2'`).first<any>()).status).toBe('blocked');
    const s = await env.DB.prepare('SELECT live, state FROM sessions WHERE id = ?').bind(sid).first<any>();
    expect(s).toEqual({ live: 0, state: 'blocked' });
    expect((await open('F2')).body.error).toBe('TICKET_BLOCKED');
  });

  it('two face checks at the same moment consume one attempt', async () => {
    const t = await walk('F3', 'consented');
    await putFaces(t, '@@REJECT:TOO_DARK@@');
    const rs = await Promise.all([1, 2, 3].map(() => call('POST', '/api/session/check/face', { token: t })));
    const bodies = await Promise.all(rs.map(j));
    // the losers are WRONG_STEP (lock held) or PHOTOS_MISSING (arrived after the rejection deleted the photos)
    expect(rs.filter((r) => r.status === 200).length).toBe(1);
    expect(rs.filter((r) => r.status !== 200).every((r) => [400, 409].includes(r.status))).toBe(true);
    expect(bodies.filter((b) => b.ok === false)).toEqual([{ ok: false, reason: 'TOO_DARK', attemptsLeft: 4, state: 'consented' }]);
    expect((await env.DB.prepare(`SELECT face_attempts AS n FROM sessions`).first<any>()).n).toBe(1);
  });

  it('CHECK_DOWN consumes no attempt and keeps the photos', async () => {
    const t = await walk('F4', 'consented');
    const sid = await sidOf('F4');
    await putFaces(t, '@@DOWN@@');
    const r = await call('POST', '/api/session/check/face', { token: t });
    expect([r.status, (await j(r)).error]).toEqual([503, 'CHECK_DOWN']);
    expect((await sessionOf(t)).faceAttemptsLeft).toBe(5);
    expect((await listKeys(`scans/${sid}/`)).length).toBe(4);
    // the lock is released: a retry reaches the verifier again
    expect((await call('POST', '/api/session/check/face', { token: t })).status).toBe(503);
  });
});

describe('body check', () => {
  it('passes and stores the outfit', async () => {
    const t = await walk('B1', 'face_ok');
    await put(t, 'body');
    expect(await j(await call('POST', '/api/session/check/body', { token: t }))).toEqual({ ok: true, state: 'body_ok' });
    const o = (await env.DB.prepare('SELECT outfit FROM sessions').first<any>()).outfit;
    expect(o).toMatch(/outfit/);
  });
  it('rejection deletes only the body photo; the fifth blocks', async () => {
    const t = await walk('B2', 'face_ok');
    const sid = await sidOf('B2');
    for (let i = 1; i <= 4; i++) {
      await put(t, 'body', jpeg('@@REJECT:NOT_FULL_BODY@@'));
      expect(await j(await call('POST', '/api/session/check/body', { token: t }))).toEqual({ ok: false, reason: 'NOT_FULL_BODY', attemptsLeft: 5 - i, state: 'face_ok' });
      expect((await listKeys(`scans/${sid}/`)).length).toBe(4);
      expect((await call('POST', '/api/session/check/body', { token: t })).status).toBe(400); // PHOTOS_MISSING, nothing consumed
    }
    await put(t, 'body', jpeg('@@REJECT:DIFFERENT_PERSON@@'));
    expect((await j(await call('POST', '/api/session/check/body', { token: t }))).state).toBe('blocked');
    expect(await listKeys(`scans/${sid}/`)).toEqual([]);
    expect((await env.DB.prepare(`SELECT status FROM tickets WHERE code = 'B2'`).first<any>()).status).toBe('blocked');
  });
  it('is refused before the face check', async () => {
    const t = await walk('B3', 'consented');
    expect((await call('POST', '/api/session/check/body', { token: t })).status).toBe(409);
  });
});

// ---- the Claude mode, with an injected fetch (no network, no key)
const answer = (o: object) => ({ verdict: 'ok', reason: 'NONE', secondPersonClose: false, peopleCount: 1, samePerson: 'yes', wholeBody: true, wellLit: true, sharp: true, outfit: 'a red jacket and jeans', ...o });
const message = (text: string, stop = 'end_turn') => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: text ? [{ type: 'text', text }] : [], stop_reason: stop, stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});
const reply = (m: object, status = 200) => new Response(JSON.stringify(m), { status, headers: { 'content-type': 'application/json' } });
const photos = [jpeg(), jpeg(), jpeg()];
const fourPhotos = [...photos, jpeg()];

function fake(...steps: Array<() => Response | Promise<Response>>) {
  const calls: any[] = [];
  const f = (async (_url: unknown, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    const s = steps[Math.min(calls.length - 1, steps.length - 1)];
    return s();
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('claude verifier', () => {
  it('asks Haiku 5.5 for structured output and accepts an ok answer; body returns the outfit', async () => {
    const { f, calls } = fake(() => reply(message(JSON.stringify(answer({})))));
    const v = claudeVerifier('k', { fetch: f });
    expect(await v.check('body', photos)).toEqual({ ok: true, outfit: 'a red jacket and jeans' });
    expect(calls[0].model).toBe('claude-haiku-5-5');
    expect(calls[0].output_config.format.type).toBe('json_schema');
    expect(calls[0].messages[0].content.filter((c: any) => c.type === 'image').length).toBe(3);
  });
  it('turns "ok" with a second person close by into a rejection', async () => {
    const { f } = fake(() => reply(message(JSON.stringify(answer({ secondPersonClose: true })))));
    expect(await claudeVerifier('k', { fetch: f }).check('face', photos)).toEqual({ ok: false, reason: 'SECOND_PERSON' });
  });
  it('a "cannot tell" on the same-person question does not reject; "no" does', async () => {
    const a = fake(() => reply(message(JSON.stringify(answer({ samePerson: 'cannot_tell' })))));
    expect((await claudeVerifier('k', { fetch: a.f }).check('face', photos)).ok).toBe(true);
    const b = fake(() => reply(message(JSON.stringify(answer({ samePerson: 'no' })))));
    expect(await claudeVerifier('k', { fetch: b.f }).check('body', photos)).toEqual({ ok: false, reason: 'DIFFERENT_PERSON' });
  });
  it('a refusal (or truncation) is CHECK_DOWN, never read as an answer', async () => {
    const { f } = fake(() => reply(message(JSON.stringify(answer({})), 'refusal')));
    await expect(claudeVerifier('k', { fetch: f }).check('face', photos)).rejects.toBeInstanceOf(CheckDown);
    const g = fake(() => reply(message(JSON.stringify(answer({})), 'max_tokens')));
    await expect(claudeVerifier('k', { fetch: g.f }).check('face', photos)).rejects.toBeInstanceOf(CheckDown);
  });
  it('one retry on an HTTP error: 500 then ok passes, 500 twice is down', async () => {
    const a = fake(() => reply({ type: 'error', error: { type: 'api_error', message: 'x' } }, 500), () => reply(message(JSON.stringify(answer({})))));
    expect((await claudeVerifier('k', { fetch: a.f }).check('face', photos)).ok).toBe(true);
    expect(a.calls.length).toBe(2);
    const b = fake(() => reply({ type: 'error', error: { type: 'api_error', message: 'x' } }, 500));
    await expect(claudeVerifier('k', { fetch: b.f }).check('face', photos)).rejects.toBeInstanceOf(CheckDown);
    expect(b.calls.length).toBe(2);
  });
  it('no retry on a timeout', async () => {
    const { f, calls } = fake(() => new Promise<Response>(() => {}));
    // the SDK aborts its own request; the never-answering fetch must still end
    const hang = ((url: unknown, init: RequestInit) => new Promise<Response>((_, rej) => { calls.push(1); init.signal?.addEventListener('abort', () => rej(new Error('aborted'))); })) as unknown as typeof fetch;
    await expect(claudeVerifier('k', { fetch: hang, timeoutMs: 50 }).check('face', photos)).rejects.toBeInstanceOf(CheckDown);
    expect(calls.length).toBe(1);
    void f;
  });
  it('the face check sends four images with the new instruction', async () => {
    const { f, calls } = fake(() => reply(message(JSON.stringify(answer({})))));
    await claudeVerifier('k', { fetch: f }).check('face', fourPhotos);
    const content = calls[0].messages[0].content;
    expect(content.filter((c: any) => c.type === 'image').length).toBe(4);
    expect(content.find((c: any) => c.type === 'text').text).toMatch(/smiling[\s\S]*same person|same person[\s\S]*accessories are fine|accessories are fine/);
  });
  it('a missing key is down; garbage is down', async () => {
    await expect(claudeVerifier(undefined).check('face', photos)).rejects.toBeInstanceOf(CheckDown);
    const { f } = fake(() => reply(message('not json')));
    await expect(claudeVerifier('k', { fetch: f }).check('face', photos)).rejects.toBeInstanceOf(CheckDown);
  });
});

// ---- the body photo may come from the gallery: the server check is the only real gate
describe('body check gate (Claude mode, mocked model)', () => {
  const body = (o: object, verdict = 'ok') => {
    const { f, calls } = fake(() => reply(message(JSON.stringify(answer({ verdict, ...o })))));
    return { v: claudeVerifier('k', { fetch: f }), calls };
  };
  const two = [jpeg(), jpeg()];

  it('instructs the model on all four requirements and says clothes or place are no reason', async () => {
    const { v, calls } = body({});
    await v.check('body', two);
    const text: string = calls[0].messages[0].content.find((c: any) => c.type === 'text').text;
    expect(text).toMatch(/same person as in the second/); // (a)
    expect(text).toMatch(/top of the head to the feet/); // (b)
    expect(text).toMatch(/exactly one person/); // (c)
    expect(text).toMatch(/bright and sharp enough/); // (d)
    expect(text).toMatch(/Different clothes[^.]*never a reason to refuse/);
    expect(text).toMatch(/NOT_FULL_BODY[\s\S]*SECOND_PERSON[\s\S]*DIFFERENT_PERSON/);
    expect(calls[0].output_config.format.schema.properties.reason.enum).not.toContain('NO_FACE'); // the body check cannot answer with a face-only reason
  });

  it.each([
    ['(a) not the same person as the face photo', { samePerson: 'no' }, 'DIFFERENT_PERSON'],
    ['(b) not whole from head to feet', { wholeBody: false }, 'NOT_FULL_BODY'],
    ['(c) a second person in the photo, even far away', { peopleCount: 2 }, 'SECOND_PERSON'],
    ['(c) a second person close by', { secondPersonClose: true }, 'SECOND_PERSON'],
    ['(d) too dark', { wellLit: false }, 'TOO_DARK'],
    ['(d) too blurred', { sharp: false }, 'BLURRY'],
  ])('%s is refused even when the model says ok', async (_name, signal, reason) => {
    expect(await body(signal).v.check('body', two)).toEqual({ ok: false, reason });
  });

  it.each(['DIFFERENT_PERSON', 'NOT_FULL_BODY', 'SECOND_PERSON', 'TOO_DARK', 'BLURRY'])('a model refusal with %s passes through', async (reason) => {
    expect(await body({ reason }, 'reject').v.check('body', two)).toEqual({ ok: false, reason });
  });

  it('different clothes, hairstyle or place than the face photo are fine; the outfit is described', async () => {
    const { v } = body({ outfit: 'a green dress, on a beach', samePerson: 'yes' });
    expect(await v.check('body', two)).toEqual({ ok: true, outfit: 'a green dress, on a beach' });
    expect(await body({ samePerson: 'cannot_tell' }).v.check('body', two)).toMatchObject({ ok: true }); // unsure never refuses
  });

  it('the body-only signals do not refuse a face check', async () => {
    expect(await body({ wholeBody: false, peopleCount: 3 }).v.check('face', fourPhotos)).toEqual({ ok: true });
  });

  it('through the route: each refusal reason counts one attempt, deletes the body photo and keeps the face photos', async () => {
    for (const reason of ['DIFFERENT_PERSON', 'NOT_FULL_BODY', 'SECOND_PERSON', 'TOO_DARK', 'BLURRY']) {
      const code = 'GATE-' + reason;
      const t = await walk(code, 'face_ok');
      await put(t, 'body', jpeg('@@REJECT:' + reason + '@@'));
      expect(await j(await call('POST', '/api/session/check/body', { token: t }))).toEqual({ ok: false, reason, attemptsLeft: 4, state: 'face_ok' });
      const sid = await sidOf(code);
      expect((await listKeys(`scans/${sid}/`)).length).toBe(4);
    }
  });
});
