import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { call, mkTicket, open } from './helpers';
import { sendClipMail } from '../src/mail';
import type { Env } from '../src/util';

// A delivered session whose consent carries `email` (or none), a clip row, and a fake transport.
async function delivered(code: string, email: string | null, name = 'Ana <b>Test') {
  await mkTicket(code, name);
  const token: string = (await open(code)).body.token;
  const r = await call('POST', '/api/session/consent', { token, body: { name, ...(email ? { email } : {}), accepted: true, textVersion: 'v1', textShown: 'text' } });
  expect(r.status).toBe(200);
  const id = (await env.DB.prepare('SELECT id FROM sessions WHERE ticket_code = ?').bind(code).first<{ id: string }>())!.id;
  await env.DB.prepare(`UPDATE sessions SET state = 'delivered', live = 0 WHERE id = ?`).bind(id).run();
  await env.DB.prepare(`INSERT INTO clips (id, session_id, job_id, file_key, source, created_at, delete_after) VALUES (?, ?, 'j', 'clips/x.mp4', 'real', ?, ?)`).bind('c'.repeat(32) + code, id, new Date().toISOString(), new Date().toISOString()).run();
  return id;
}
const fake = (sent: any[], fail = false) => ({ DB: env.DB, FILES: env.FILES, ASSETS: env.ASSETS, EMAIL: { send: async (m: any) => { if (fail) throw Object.assign(new Error('boom ana@x.ro'), { code: 'E_BOOM' }); sent.push(m); } } }) as Env;
const events = async (kind: string) => (await env.DB.prepare('SELECT detail FROM events WHERE kind = ?').bind(kind).all<{ detail: string | null }>()).results.map((e) => e.detail && JSON.parse(e.detail));

describe('clip mail', () => {
  it('sends exactly once, with the link and the escaped name', async () => {
    const id = await delivered('ML1', 'ana@example.com');
    const sent: any[] = [];
    await sendClipMail(fake(sent), id);
    await sendClipMail(fake(sent), id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'ana@example.com', subject: 'Clipul tău e gata', from: 'Confetto <clip@confetto.senurpro.com>' });
    expect(sent[0].html).toContain(`https://confetto.senurpro.com/c/${'c'.repeat(32)}ML1`);
    expect(sent[0].html).toContain('Salut, Ana &lt;b&gt;Test.');
    expect(sent[0].text).toContain('/c/');
    expect(await events('mail_sent')).toHaveLength(1);
  });

  it('sends nothing without an e-mail', async () => {
    const id = await delivered('ML2', null);
    const sent: any[] = [];
    await sendClipMail(fake(sent), id);
    expect(sent).toEqual([]);
    expect(await events('mail_failed')).toEqual([]);
  });

  it('a throwing transport leaves the session delivered and logs the code only', async () => {
    const id = await delivered('ML3', 'ana@example.com');
    await sendClipMail(fake([], true), id);
    expect((await env.DB.prepare('SELECT state FROM sessions WHERE id = ?').bind(id).first<any>()).state).toBe('delivered');
    const ev = await env.DB.prepare(`SELECT detail FROM events WHERE kind = 'mail_failed'`).first<any>();
    expect(JSON.parse(ev.detail)).toEqual({ code: 'E_BOOM' });
    expect(ev.detail).not.toContain('@');
  });

  it('no transport configured: NO_TRANSPORT, nothing claimed', async () => {
    const id = await delivered('ML4', 'ana@example.com');
    await sendClipMail(env as Env, id);
    expect(await events('mail_failed')).toEqual([{ code: 'NO_TRANSPORT' }]);
    expect((await env.DB.prepare('SELECT clip_mail_at FROM consents WHERE ticket_code = ?').bind('ML4').first<any>()).clip_mail_at).toBeNull();
  });
});
