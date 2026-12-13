import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED, CheckDown, claudeVerifier } from '../src/verifier';
import { call, j, jpeg, listKeys, open, sessionOf, walk } from './helpers';

const answer = (o: object) => ({ verdict: 'ok', reason: 'NONE', secondPersonClose: false, peopleCount: 1, samePerson: 'yes', wholeBody: true, wellLit: true, sharp: true, outfit: 'a red jacket', ...o });
const message = (o: object, stop = 'end_turn') => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: JSON.stringify(answer(o)) }], stop_reason: stop, stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});
const ok = (m: object, status = 200) => new Response(JSON.stringify(m), { status, headers: { 'content-type': 'application/json' } });
const model = (o: object) => {
  const calls: any[] = [];
  const f = (async (_u: unknown, init: RequestInit) => { calls.push(JSON.parse(String(init.body))); return ok(message(o)); }) as unknown as typeof fetch;
  return { v: claudeVerifier('k', { fetch: f }), calls };
};
const four = [jpeg(), jpeg(), jpeg(), jpeg()];
const two = [jpeg(), jpeg()];

describe('face check: the model is told these are face close-ups, and a body reason is never a refusal', () => {
  it('the instruction says four close-ups, no body, lenient about turns, glasses, hats, smiles', async () => {
    const { v, calls } = model({});
    await v.check('face', four);
    const text: string = calls[0].messages[0].content.find((c: any) => c.type === 'text').text;
    expect(text).toMatch(/FOUR CLOSE-UP photos of one face/);
    expect(text).toMatch(/front|frontal, neutral[\s\S]*turned[\s\S]*turned[\s\S]*smiling/);
    expect(text).toMatch(/body is NOT expected/);
    expect(text).not.toMatch(/NOT_FULL_BODY \(/); // never offered as a face reason
    expect(calls[0].system).toMatch(/glasses, a hat or cap, a smile, hair over part of the face, mixed or uneven lighting, a busy or colourful background/);
    expect(calls[0].output_config.format.schema.properties.reason.enum).toEqual(['NONE', ...ALLOWED.face]);
    expect(ALLOWED.face).not.toContain('NOT_FULL_BODY');
  });

  it.each(['NOT_FULL_BODY', 'OTHER', 'NONE', 'SOMETHING_NEW'])('a refusal with the foreign reason %s is a pass, with the raw reason noted', async (reason) => {
    const { v } = model({ verdict: 'reject', reason });
    expect(await v.check('face', four)).toEqual({ ok: true, odd: reason });
  });

  it.each([
    ['wellLit false', { wellLit: false }, 'TOO_DARK'],
    ['sharp false', { sharp: false }, 'BLURRY'],
    ['not the same person', { samePerson: 'no' }, 'DIFFERENT_PERSON'],
    ['a second person right beside', { secondPersonClose: true }, 'SECOND_PERSON'],
  ])('a foreign reason still refuses when a code-level signal says so (%s)', async (_n, signal, reason) => {
    expect(await model({ verdict: 'reject', reason: 'NOT_FULL_BODY', ...signal }).v.check('face', four)).toEqual({ ok: false, reason });
  });

  it('an allowed reason is honoured; "cannot tell" never refuses; body-only signals do not touch a face check', async () => {
    expect(await model({ verdict: 'reject', reason: 'NO_FACE' }).v.check('face', four)).toEqual({ ok: false, reason: 'NO_FACE' });
    expect(await model({ samePerson: 'cannot_tell' }).v.check('face', four)).toEqual({ ok: true });
    expect(await model({ wholeBody: false, peopleCount: 4 }).v.check('face', four)).toEqual({ ok: true });
  });
});

describe('body check: the same guard the other way', () => {
  it('a face-only reason on a body check is a pass unless a signal says otherwise', async () => {
    expect(await model({ verdict: 'reject', reason: 'NO_FACE' }).v.check('body', two)).toMatchObject({ ok: true, odd: 'NO_FACE' });
    expect(await model({ verdict: 'reject', reason: 'FACE_COVERED' }).v.check('body', two)).toMatchObject({ ok: true, odd: 'FACE_COVERED' });
    expect(await model({ verdict: 'reject', reason: 'NO_FACE', wholeBody: false }).v.check('body', two)).toEqual({ ok: false, reason: 'NOT_FULL_BODY' });
    expect(await model({ verdict: 'reject', reason: 'NO_FACE', sharp: false }).v.check('body', two)).toEqual({ ok: false, reason: 'BLURRY' });
  });
  it('the body schema offers no face-only reason', async () => {
    const { v, calls } = model({});
    await v.check('body', two);
    expect(calls[0].output_config.format.schema.properties.reason.enum).toEqual(['NONE', ...ALLOWED.body]);
    expect(ALLOWED.body).not.toContain('NO_FACE');
    expect(ALLOWED.body).not.toContain('FACE_COVERED');
  });
});

// ---- through the routes, with the real Claude verifier talking to a mocked model
describe('routes with the Claude verifier and a mocked model', () => {
  const E = env as any;
  afterEach(() => { vi.unstubAllGlobals(); E.VERIFIER_MODE = 'simulated'; delete E.ANTHROPIC_API_KEY; });
  const useModel = (respond: () => Response | Promise<Response>) => {
    E.VERIFIER_MODE = 'claude';
    E.ANTHROPIC_API_KEY = 'test-key';
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (_u: unknown, init: RequestInit) => { calls.push(1); return respond(); });
    return calls;
  };
  const faceStep = async (code: string) => {
    const t = await walk(code, 'consented');
    for (const s of ['face-front', 'face-left', 'face-right', 'face-smile']) await call('PUT', `/api/session/photo/${s}`, { token: t, raw: jpeg() });
    return t;
  };
  const events = async (kind: string) => (await env.DB.prepare('SELECT detail FROM events WHERE kind = ?').bind(kind).all()).results as any[];

  it('production case: a face check answered with NOT_FULL_BODY passes, and check_odd records the raw reason', async () => {
    const t = await faceStep('R1');
    useModel(() => ok(message({ verdict: 'reject', reason: 'NOT_FULL_BODY' })));
    expect(await j(await call('POST', '/api/session/check/face', { token: t }))).toEqual({ ok: true, state: 'face_ok' });
    expect((await events('check_odd')).map((e) => JSON.parse(e.detail))).toEqual([{ kind: 'face', reason: 'NOT_FULL_BODY' }]);
    expect((await sessionOf(t)).faceAttemptsLeft).toBe(5);
  });

  it('a real face refusal counts one attempt out of five; the ticket is blocked only on the fifth', async () => {
    const t = await faceStep('R2');
    useModel(() => ok(message({ verdict: 'reject', reason: 'NO_FACE' })));
    for (let i = 1; i <= 4; i++) {
      const r = await j(await call('POST', '/api/session/check/face', { token: t }));
      expect(r).toEqual({ ok: false, reason: 'NO_FACE', attemptsLeft: 5 - i, state: 'consented' });
      for (const s of ['face-front', 'face-left', 'face-right', 'face-smile']) await call('PUT', `/api/session/photo/${s}`, { token: t, raw: jpeg() });
    }
    const last = await j(await call('POST', '/api/session/check/face', { token: t }));
    expect([last.state, last.attemptsLeft]).toEqual(['blocked', 0]);
  });

  it.each([
    ['an HTTP error twice', () => ok({ type: 'error', error: { type: 'api_error', message: 'x' } }, 500)],
    ['a refusal by the model', () => ok(message({}, 'refusal'))],
    ['an unreadable answer', () => ok({ ...message({}), content: [{ type: 'text', text: 'not json at all' }] })],
    ['a truncated answer', () => ok(message({}, 'max_tokens'))],
  ])('%s is CHECK_DOWN and consumes no attempt; the photos stay and the next press works', async (name, respond) => {
    const t = await faceStep('R3' + name.length + 'X'); // upper case: codes are stored in upper case
    const sid = (await env.DB.prepare('SELECT id FROM sessions ORDER BY created_at DESC').first<any>()).id;
    const calls = useModel(respond);
    for (let i = 0; i < 3; i++) {
      const r = await call('POST', '/api/session/check/face', { token: t });
      expect([r.status, (await j(r)).error]).toEqual([503, 'CHECK_DOWN']);
    }
    expect((await sessionOf(t)).faceAttemptsLeft).toBe(5);
    expect((await listKeys(`scans/${sid}/`)).length).toBe(4);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    // the model is back: the same photos pass
    vi.stubGlobal('fetch', async () => ok(message({})));
    expect(await j(await call('POST', '/api/session/check/face', { token: t }))).toEqual({ ok: true, state: 'face_ok' });
  });

  it('a missing API key is CHECK_DOWN too, with nothing consumed', async () => {
    const t = await faceStep('R5');
    E.VERIFIER_MODE = 'claude';
    const r = await call('POST', '/api/session/check/face', { token: t });
    expect([r.status, (await j(r)).error]).toEqual([503, 'CHECK_DOWN']);
    expect((await sessionOf(t)).faceAttemptsLeft).toBe(5);
  });

  it('CheckDown is what the verifier throws, never a verdict', async () => {
    const f = (async () => ok({ type: 'error', error: { type: 'overloaded_error', message: 'x' } }, 529)) as unknown as typeof fetch;
    await expect(claudeVerifier('k', { fetch: f }).check('face', four)).rejects.toBeInstanceOf(CheckDown);
  });
});
