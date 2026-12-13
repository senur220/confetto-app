import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ADMIN, RUNNER, call, j, jpeg, listKeys, mkTicket, open } from './helpers';

// Walks a ticket to face_ok, uploads the body photo and runs the body check with an optional multipart "gen" part.
async function bodyCheck(code: string, gen?: BodyInit | Blob | null, bodyMarker = '') {
  await mkTicket(code, 'Ana Test');
  const token: string = (await open(code)).body.token;
  await call('POST', '/api/session/consent', { token, body: { name: 'Ana Test', accepted: true, textVersion: 'v1', textShown: 'text' } });
  for (const slot of ['face-front', 'face-left', 'face-right', 'face-smile']) await call('PUT', `/api/session/photo/${slot}`, { token, raw: jpeg() });
  await call('POST', '/api/session/check/face', { token });
  await call('PUT', '/api/session/photo/body', { token, raw: jpeg(bodyMarker, 100) });
  let raw: BodyInit | undefined;
  if (gen) {
    const f = new FormData();
    f.set('gen', gen as Blob, 'gen.jpg');
    raw = f;
  }
  const r = await call('POST', '/api/session/check/body', { token, raw });
  return { token, r, body: await r.clone().json() as any };
}
const sid = async (token: string) => (await env.DB.prepare('SELECT id FROM sessions').first<{ id: string }>())!.id;
const events = (kind: string) => env.DB.prepare('SELECT detail FROM events WHERE kind = ?').bind(kind).all<{ detail: string }>().then((x) => x.results.map((e) => JSON.parse(e.detail)));
const claimBody = async () => {
  await call('POST', '/api/runner/heartbeat', { ...RUNNER, body: { version: 't' } });
  const c = await j(await call('POST', '/api/runner/claim', RUNNER));
  return { c, bytes: new Uint8Array(await (await call('GET', c.photos.body)).arrayBuffer()) };
};
const queue = async (token: string) => (await call('POST', '/api/runner/heartbeat', { ...RUNNER, body: { version: 't' } }), call('POST', '/api/session/generate', { token, body: { templateId: 'hackstage' } }));
const genBlob = (marker = '') => new Blob([jpeg(marker, 50)], { type: 'image/jpeg' });

describe('headless body copy (gen)', () => {
  it('accepted: stored beside the body photo, served in the body slot, gone after delivery', async () => {
    await env.FILES.put('templates/hackstage/sample.mp4', new Uint8Array(10));
    const { token, r } = await bodyCheck('G1', genBlob('@@GENCOPY@@'), '@@FULLBODY@@');
    expect(await j(r)).toEqual({ ok: true, state: 'body_ok' });
    const id = await sid(token);
    expect((await listKeys(`scans/${id}/`)).sort()).toContain(`scans/${id}/body-gen.jpg`);
    expect((await listKeys(`scans/${id}/`))).toContain(`scans/${id}/body.jpg`);
    expect((await queue(token)).status).toBe(200);
    const { c, bytes } = await claimBody();
    expect(new TextDecoder('latin1').decode(bytes)).toContain('@@GENCOPY@@');
    const full = new Uint8Array(await (await env.FILES.get(`scans/${id}/body.jpg`))!.arrayBuffer());
    expect(new TextDecoder('latin1').decode(full)).toContain('@@FULLBODY@@'); // full photo untouched
    await call('PUT', `/api/runner/job/${c.jobId}/clip`, { ...RUNNER, raw: new Uint8Array(500).fill(7), headers: { 'X-Cost-Usd': '0.1' } });
    expect(await listKeys('scans/')).toEqual([]);
  });

  it('gen_ok false: full photo goes to generation, event written, check unchanged', async () => {
    const { token, r } = await bodyCheck('G2', genBlob('@@GEN_BAD@@'), '@@FULLBODY@@');
    expect(await j(r)).toEqual({ ok: true, state: 'body_ok' });
    expect(await listKeys(`scans/${await sid(token)}/`)).not.toContain(`scans/${await sid(token)}/body-gen.jpg`);
    expect(await events('gen_skipped')).toEqual([{ reason: 'not_same_photo' }]);
    await queue(token);
    expect(new TextDecoder('latin1').decode((await claimBody()).bytes)).toContain('@@FULLBODY@@');
  });

  it('bad gen (not a JPEG) never fails the check', async () => {
    const { token, r } = await bodyCheck('G3', new Blob(['not an image'], { type: 'image/jpeg' }));
    expect(await j(r)).toEqual({ ok: true, state: 'body_ok' });
    expect(await listKeys(`scans/${await sid(token)}/`)).not.toContain(`scans/${await sid(token)}/body-gen.jpg`);
    expect(await events('gen_skipped')).toEqual([{ reason: 'not_jpeg' }]);
  });

  it('a rejected body check stores no gen', async () => {
    const { token, body } = await bodyCheck('G4', genBlob(), '@@REJECT:NOT_FULL_BODY@@');
    expect(body).toMatchObject({ ok: false, reason: 'NOT_FULL_BODY' });
    expect(await listKeys(`scans/${await sid(token)}/`)).not.toContain(`scans/${await sid(token)}/body-gen.jpg`);
  });

  it('without gen nothing changes', async () => {
    const { token, r } = await bodyCheck('G5');
    expect(await j(r)).toEqual({ ok: true, state: 'body_ok' });
    expect((await listKeys(`scans/${await sid(token)}/`)).some((k) => k.endsWith('body-gen.jpg'))).toBe(false);
    expect(await events('gen_skipped')).toEqual([]);
  });

  it('expiry deletes body-gen too', async () => {
    const { token } = await bodyCheck('G6', genBlob());
    const id = await sid(token);
    expect(await listKeys(`scans/${id}/`)).toContain(`scans/${id}/body-gen.jpg`);
    expect((await call('POST', `/api/admin/session/${id}/expire`, ADMIN)).status).toBe(200);
    expect(await listKeys('scans/')).toEqual([]);
  });
});

describe('check/body body shapes', () => {
  const run = async (code: string, raw: BodyInit, headers: Record<string, string>) => {
    await mkTicket(code, 'Ana Test');
    const token: string = (await open(code)).body.token;
    await call('POST', '/api/session/consent', { token, body: { name: 'Ana Test', accepted: true, textVersion: 'v1', textShown: 'text' } });
    for (const slot of ['face-front', 'face-left', 'face-right', 'face-smile']) await call('PUT', `/api/session/photo/${slot}`, { token, raw: jpeg() });
    await call('POST', '/api/session/check/face', { token });
    await call('PUT', '/api/session/photo/body', { token, raw: jpeg('', 100) });
    return j(await call('POST', '/api/session/check/body', { token, raw, headers }));
  };
  it('a non-multipart body counts as no gen', async () => {
    expect(await run('G7', '{"x":1}', { 'Content-Type': 'application/json' })).toEqual({ ok: true, state: 'body_ok' });
  });
  it('an unreadable multipart body counts as no gen', async () => {
    expect(await run('G8', 'garbage', { 'Content-Type': 'multipart/form-data; boundary=zzz' })).toEqual({ ok: true, state: 'body_ok' });
    expect(await events('gen_skipped')).toEqual([{ reason: 'bad_form' }]);
  });
});
