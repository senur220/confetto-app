import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ADMIN, RUNNER, call, j, listKeys, putSample, sessionOf, walk } from './helpers';

const adm = (m: string, p: string, body?: unknown) => call(m, p, { ...ADMIN, body });
const gen = (t: string, templateId: string) => call('POST', '/api/session/generate', { token: t, body: { templateId } });

describe('the two edit templates', () => {
  it('the list is hackstage then festival, both live; sala is gone', async () => {
    const list = await j(await call('GET', '/api/templates'));
    expect(list.map((t: any) => [t.id, t.title, t.status])).toEqual([['hackstage', 'La Hackstage', 'live'], ['festival', 'La festival', 'live']]);
    const t = await walk('TP1', 'body_ok');
    const r = await gen(t, 'sala');
    expect([r.status, (await j(r)).error]).toEqual([400, 'TEMPLATE_UNKNOWN']);
    expect((await sessionOf(t)).state).toBe('body_ok'); // nothing moved
    await env.FILES.put('templates/sala/preview.mp4', new Uint8Array(10));
    expect((await call('GET', '/api/templates/sala/preview.mp4')).status).toBe(404); // out of the picker, though the file stays
  });

  it('assets are served per template, with ranges', async () => {
    await env.FILES.put('templates/festival/preview.mp4', new Uint8Array(100).map((_, i) => i));
    await env.FILES.put('templates/festival/poster.jpg', new Uint8Array([0xff, 0xd8, 0xff, 1]));
    const r = await call('GET', '/api/templates/festival/preview.mp4', { headers: { Range: 'bytes=5-9' } });
    expect([r.status, r.headers.get('Content-Range')]).toEqual([206, 'bytes 5-9/100']);
    expect((await call('GET', '/api/templates/festival/poster.jpg')).status).toBe(200);
    expect((await call('GET', '/api/templates/hackstage/preview.mp4')).status).toBe(404); // not uploaded yet
  });

  it.each(['hackstage', 'festival'])('the simulated path for %s delivers that template\'s own sample', async (id) => {
    await env.FILES.put(`templates/${id}/sample.mp4`, new Uint8Array(300).fill(id === 'festival' ? 9 : 5));
    const t = await walk('SIM-' + id.toUpperCase(), 'body_ok');
    expect((await j(await gen(t, id)))).toEqual({ state: 'queued', source: 'simulated' });
    const s = await sessionOf(t);
    expect(s).toMatchObject({ state: 'delivered', templateId: id });
    expect((await env.DB.prepare('SELECT file_key FROM clips').first<any>()).file_key).toBe(`templates/${id}/sample.mp4`);
    const v = await call('GET', `/api/clip/${s.clipId}/video`);
    expect(new Uint8Array(await v.arrayBuffer())[0]).toBe(id === 'festival' ? 9 : 5);
  });

  it('a clip delivered earlier from sala still plays', async () => {
    await env.FILES.put('templates/sala/sample.mp4', new Uint8Array(200).fill(7));
    const t = await walk('OLD1', 'queued'); // delivered through the simulated path below, then pointed at sala
    const s = await sessionOf(t);
    expect(s.state).toBe('delivered');
    await env.DB.prepare(`UPDATE clips SET file_key = 'templates/sala/sample.mp4' WHERE id = ?`).bind(s.clipId).run();
    const page = await call('GET', `/api/clip/${s.clipId}`);
    expect(page.status).toBe(200);
    const v = await call('GET', `/api/clip/${s.clipId}/video`, { headers: { Range: 'bytes=0-9' } });
    expect([v.status, v.headers.get('Content-Range')]).toEqual([206, 'bytes 0-9/200']);
  });
});

describe('claim and photo address', () => {
  it('the claim carries faceSmile next to the other four, and its address serves the photo', async () => {
    await call('POST', '/api/runner/heartbeat', { ...RUNNER, body: {} });
    await walk('CL1', 'queued');
    const c = await j(await call('POST', '/api/runner/claim', RUNNER));
    expect(Object.keys(c.photos).sort()).toEqual(['body', 'faceFront', 'faceLeft', 'faceRight', 'faceSmile']);
    for (const addr of Object.values(c.photos) as string[]) expect((await call('GET', addr)).status).toBe(200);
    expect(c.templateId).toBe('hackstage');
  });
});

describe('approve refuses a clip whose file was deleted', () => {
  const review = async (code: string) => {
    await call('POST', '/api/runner/heartbeat', { ...RUNNER, body: {} });
    const t = await walk(code, 'queued');
    const c = await j(await call('POST', '/api/runner/claim', RUNNER));
    const { clipId } = await j(await call('PUT', `/api/runner/job/${c.jobId}/clip`, { ...RUNNER, raw: new Uint8Array(80).fill(2), headers: { 'X-Needs-Review': '1' } }));
    return { t, clipId, id: c.sessionId as string };
  };
  const ticket = async (code: string) => (await env.DB.prepare('SELECT status FROM tickets WHERE code = ?').bind(code).first<any>()).status;

  it('after the operator deleted the clip: CLIP_GONE 409, ticket not consumed, session still in review', async () => {
    const { t, clipId, id } = await review('AP1');
    expect((await adm('DELETE', `/api/admin/clip/${clipId}`)).status).toBe(200);
    const r = await adm('POST', `/api/admin/session/${id}/approve`);
    expect([r.status, (await j(r)).error]).toEqual([409, 'CLIP_GONE']);
    expect(await ticket('AP1')).toBe('free');
    expect((await sessionOf(t)).state).toBe('review');
    expect((await listKeys('scans/')).length).toBe(5); // the scans are kept for the decision
  });

  it('when the object is gone from storage although the row says otherwise', async () => {
    const { t, clipId, id } = await review('AP2');
    await env.FILES.delete(`clips/${clipId}.mp4`);
    const r = await adm('POST', `/api/admin/session/${id}/approve`);
    expect([r.status, (await j(r)).error]).toEqual([409, 'CLIP_GONE']);
    expect(await ticket('AP2')).toBe('free');
    expect((await sessionOf(t)).state).toBe('review');
  });

  it('the database condition holds even if the deletion lands between the check and the move', async () => {
    const { clipId, id } = await review('AP3');
    // the row says deleted while the object is still there: the move must not happen
    await env.DB.prepare(`UPDATE clips SET file_key = 'deleted' WHERE id = ?`).bind(clipId).run();
    expect((await j(await adm('POST', `/api/admin/session/${id}/approve`))).error).toBe('CLIP_GONE');
    expect((await env.DB.prepare('SELECT state FROM sessions WHERE id = ?').bind(id).first<any>()).state).toBe('review');
  });

  it('reject still works on such a session and frees the ticket; approve of a good clip still delivers', async () => {
    const bad = await review('AP4');
    await adm('DELETE', `/api/admin/clip/${bad.clipId}`);
    expect((await adm('POST', `/api/admin/session/${bad.id}/reject`)).status).toBe(200);
    expect([(await sessionOf(bad.t)).state, await ticket('AP4')]).toEqual(['failed', 'free']);
    const good = await review('AP5');
    expect((await adm('POST', `/api/admin/session/${good.id}/approve`)).status).toBe(200);
    expect([(await sessionOf(good.t)).state, await ticket('AP5')]).toEqual(['delivered', 'used']);
  });

  it('deleting the clip of a delivered session is allowed and leaves the session delivered (the clip page says gone)', async () => {
    await putSample();
    const t = await walk('AP6', 'queued');
    const s = await sessionOf(t);
    expect((await adm('DELETE', `/api/admin/clip/${s.clipId}`)).status).toBe(200);
    expect((await sessionOf(t)).state).toBe('delivered');
    expect((await call('GET', `/api/clip/${s.clipId}`)).status).toBe(410);
    expect(await env.FILES.head('templates/hackstage/sample.mp4')).not.toBeNull(); // the shared sample is never deleted
  });
});
