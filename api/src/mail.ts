import { Env, logEvent, nowIso, one, run } from './util';

const DEFAULT_FROM = 'Confetto <clip@confetto.senurpro.com>';
const DEFAULT_SITE = 'https://confetto.senurpro.com';
// Tokens from web/app/styles/confetto.css: --bg, --text, --text-dim, --accent, --on-accent.
const BG = '#000000', INK = '#f6f5f2', DIM = '#c2bcbe', PINK = '#fd3fa8';
const FONT = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export function clipMail(name: string, link: string) {
  const greet = name.trim() ? `Salut, ${name.trim()}.` : 'Salut.';
  const body = 'Clipul tău de la eveniment te așteaptă. Îl poți vedea, descărca și trimite mai departe.';
  const pre = 'Îl vezi și îl descarci de pe link. Rămâne acolo 7 zile.';
  const small = 'Linkul rămâne activ 7 zile. Clipul este făcut cu AI.';
  const foot = 'Ai primit acest e-mail pentru că ți-ai scris adresa când ți-ai dat acordul în Confetto. Nu îți mai scriem.';
  const team = 'Echipa SENUR · confetto.senurpro.com';
  const text = `Clipul tău e gata\n\n${greet} ${body}\n\nVezi clipul: ${link}\n\n${small}\n\n${foot}\n${team}\n`;
  const html = `<!doctype html>
<html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>Clipul tău e gata</title></head>
<body style="margin:0;padding:0;background:${BG};color:${INK};font-family:${FONT};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(pre)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BG};"><tr><td align="center" style="padding:32px 20px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background:${BG};"><tr><td align="left" style="text-align:left;font-family:${FONT};color:${INK};">
<div style="font-size:18px;font-weight:700;line-height:1;color:${INK};"><span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${PINK};margin-right:8px;"></span>Confetto</div>
<div style="height:32px;line-height:32px;font-size:0;">&nbsp;</div>
<h1 style="margin:0;font-size:30px;line-height:1.1;font-weight:800;color:${INK};">Clipul tău e gata</h1>
<p style="margin:16px 0 0;font-size:16px;line-height:1.5;color:${DIM};">${name.trim() ? `Salut, ${esc(name.trim())}.` : 'Salut.'} ${esc(body)}</p>
<div style="height:28px;line-height:28px;font-size:0;">&nbsp;</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${PINK}" style="background:${PINK};border-radius:999px;padding:14px 26px;"><a href="${esc(link)}" style="font-family:${FONT};font-size:16px;font-weight:700;color:#000000;text-decoration:none;display:inline-block;">Vezi clipul</a></td></tr></table>
<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:${DIM};">${esc(small)}</p>
<p style="margin:8px 0 0;font-size:13px;line-height:1.5;word-break:break-all;"><a href="${esc(link)}" style="color:${DIM};">${esc(link)}</a></p>
<div style="margin-top:32px;border-top:1px solid rgba(246,245,242,0.12);padding-top:16px;font-size:12px;line-height:1.5;color:${DIM};opacity:0.7;">${esc(foot)}<br>${esc(team)}</div>
</td></tr></table></td></tr></table></body></html>`;
  return { subject: 'Clipul tău e gata', html, text };
}

/** Mails the clip link once per consent. Never throws: delivery must not depend on it. The event log gets codes only. */
export async function sendClipMail(env: Env, sessionId: string): Promise<void> {
  try {
    const row = await one<{ cid: string; name: string; email: string | null; clip_mail_at: string | null; clip_id: string | null }>(
      env.DB,
      `SELECT co.id AS cid, co.name, co.email, co.clip_mail_at, (SELECT id FROM clips WHERE session_id = s.id ORDER BY created_at DESC LIMIT 1) AS clip_id
         FROM sessions s JOIN consents co ON co.ticket_code = s.ticket_code WHERE s.id = ? ORDER BY co.created_at DESC LIMIT 1`,
      sessionId,
    );
    if (!row?.email || row.clip_mail_at || !row.clip_id) return;
    if (!env.EMAIL && !env.RESEND_API_KEY) return void (await logEvent(env, sessionId, 'mail_failed', { code: 'NO_TRANSPORT' }));
    // The claim: only the caller whose UPDATE changes a row sends.
    const r = await run(env.DB, 'UPDATE consents SET clip_mail_at = ? WHERE id = ? AND clip_mail_at IS NULL', nowIso(), row.cid);
    if (r.meta.changes !== 1) return;
    const { subject, html, text } = clipMail(row.name, `${(env.SITE_URL || DEFAULT_SITE).replace(/\/+$/, '')}/c/${row.clip_id}`);
    const msg = { from: env.MAIL_FROM || DEFAULT_FROM, to: row.email, subject, html, text };
    try {
      if (env.EMAIL) await env.EMAIL.send(msg);
      else {
        const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(msg) });
        if (!res.ok) throw Object.assign(new Error('resend'), { code: `HTTP_${res.status}` });
      }
    } catch (e) {
      await run(env.DB, 'UPDATE consents SET clip_mail_at = NULL WHERE id = ?', row.cid).catch(() => {});
      const code = String((e as { code?: unknown })?.code ?? 'SEND_FAILED').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'SEND_FAILED';
      return void (await logEvent(env, sessionId, 'mail_failed', { code }));
    }
    await logEvent(env, sessionId, 'mail_sent');
  } catch {
    await logEvent(env, sessionId, 'mail_failed', { code: 'INTERNAL' });
  }
}
