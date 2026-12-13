// Runs the face and body checks against a live server with the fictional person's photos, to see the real model's answers.
// Usage: node scripts/live-check.mjs <baseUrl> <ticketCode> "<name on the ticket, or any name if the ticket has no holder>" [--photos <dir>] [--generate <templateId>]
// It opens the ticket, consents, uploads the photos, calls check/face and check/body, and by default stops there: no job is queued.
//   --photos <dir>        read face-front.jpg, face-left.jpg, face-right.jpg, face-smile.jpg and body.jpg from this folder
//                         (default: the fictional person in materiale/demo-person, whose frontal photo stands in for the smile)
//   --generate <id>       after both checks pass, pick that template and queue the job, then poll the session (at most 120 minutes: the video edit can take close to an hour)
//                         and print the clip link when it is delivered. A real job costs money: use it only when told to.
// It leaves a live session on the ticket (it expires after 15 idle minutes; the operator can also release the ticket in the panel).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const flag = (n) => {
  const i = argv.indexOf(n);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) { console.error(n + ' needs a value'); process.exit(2); }
  argv.splice(i, 2);
  return v;
};
const photosDir = flag('--photos');
const templateId = flag('--generate');
const [base, code, name] = argv;
if (!base || !code || !name || argv.length > 3) {
  console.error('usage: node scripts/live-check.mjs <baseUrl> <ticketCode> "<name>" [--photos <dir>] [--generate <templateId>]');
  process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = photosDir ? path.resolve(photosDir) : path.join(here, '..', '..', 'materiale', 'demo-person');
// default folder: no face-smile.jpg, the frontal photo stands in for it
const fileFor = (slot) => (slot === 'face-smile' && !photosDir ? 'face-front' : slot);
const photo = (slot) => readFile(path.join(dir, fileFor(slot) + '.jpg'));
for (const slot of ['face-front', 'face-left', 'face-right', 'face-smile', 'body']) {
  try { await photo(slot); } catch { console.error('missing photo: ' + path.join(dir, fileFor(slot) + '.jpg')); process.exit(2); }
}
const origin = base.replace(/\/+$/, '');

async function call(method, route, { token, body, raw } = {}) {
  const res = await fetch(origin + route, {
    method,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(raw ? { 'Content-Type': 'image/jpeg' } : {}) },
    body: body ? JSON.stringify(body) : raw,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
}
const fail = (step, r) => { console.error(`${step}: HTTP ${r.status} ${r.json?.error ?? ''} ${r.json?.message ?? ''}`.trim()); process.exit(1); };

const opened = await call('POST', '/api/ticket/open', { body: { code } });
if (opened.status !== 200) fail('open', opened);
const token = opened.json.token; // never printed
console.log('open: ok, state', opened.json.state);

const consent = await call('POST', '/api/session/consent', { token, body: { name, accepted: true, textVersion: 'live-check', textShown: 'Consent given by the live-check script with fictional photos.' } });
if (consent.status !== 200) fail('consent', consent);
console.log('consent: ok');

for (const slot of ['face-front', 'face-left', 'face-right', 'face-smile']) {
  const up = await call('PUT', '/api/session/photo/' + slot, { token, raw: await photo(slot) });
  if (up.status !== 200) fail('upload ' + slot, up);
}
console.log('face photos: uploaded (4)');

const face = await call('POST', '/api/session/check/face', { token });
console.log('check/face:', face.status, JSON.stringify(face.json));
if (face.status !== 200 || !face.json.ok) process.exit(face.status === 200 ? 3 : 1);

const up = await call('PUT', '/api/session/photo/body', { token, raw: await photo('body') });
if (up.status !== 200) fail('upload body', up);
console.log('body photo: uploaded');

const body = await call('POST', '/api/session/check/body', { token });
console.log('check/body:', body.status, JSON.stringify(body.json));
const passed = body.status === 200 && body.json?.ok;
if (!passed) {
  console.log('done: the body check did not pass; no job queued.');
  process.exit(3);
}
if (!templateId) {
  console.log('done: both checks passed; stopped before the template step, no job queued.');
  process.exit(0);
}

// optional last step: pick the template, queue the job, wait for the clip
const gen = await call('POST', '/api/session/generate', { token, body: { templateId } });
if (gen.status !== 200) fail('generate', gen);
console.log('generate:', JSON.stringify(gen.json));
const LIMIT = Date.now() + 120 * 60_000;
let last = '';
while (Date.now() < LIMIT) {
  await new Promise((r) => setTimeout(r, 5000));
  const s = await call('GET', '/api/session', { token });
  if (s.status !== 200) fail('session', s);
  const line = `${s.json.state}${s.json.state === 'queued' ? ' (ahead: ' + s.json.queueAhead + ')' : ''}`;
  if (line !== last) { console.log('session:', line); last = line; }
  if (s.json.state === 'delivered') {
    console.log('clip:', `${origin}/c/${s.json.clipId}`);
    process.exit(0);
  }
  if (['failed', 'blocked', 'expired'].includes(s.json.state)) {
    console.error('ended without a clip:', s.json.state, s.json.failReason ?? '');
    process.exit(1);
  }
  // 'review' waits for the operator; keep polling until he decides
}
console.error('gave up after 120 minutes; last state:', last);
process.exit(4);
