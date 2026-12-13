import { env, exports } from 'cloudflare:workers';

export const BASE = 'https://confetto.test';

export async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined = opts.raw;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  return (exports as any).default.fetch(new Request(BASE + path, { method, headers, body }));
}
export const j = async (r: Response) => (await r.json()) as any;
export const ADMIN = { token: 'test-admin-key' };
export const RUNNER = { token: 'test-runner-key' };

export async function mkTicket(code: string, holder: string | null = null) {
  await env.DB.prepare(`INSERT INTO tickets (code, holder, kind, status, created_at) VALUES (?, ?, 'standard', 'free', ?)`).bind(code, holder, new Date().toISOString()).run();
}

/** A JPEG-looking byte string; markers drive the simulated verifier. */
export const jpeg = (marker = '', size = 64) => {
  const u = new Uint8Array(size + marker.length);
  u.set([0xff, 0xd8, 0xff, 0xe0], 0);
  u.set(new TextEncoder().encode(marker), 8);
  return u;
};

export async function open(code: string) {
  const r = await call('POST', '/api/ticket/open', { body: { code } });
  return { r, body: await r.clone().json().catch(() => null) as any };
}

/** Opens a ticket and walks it to `target`. */
export async function walk(code: string, target: 'started' | 'consented' | 'face_ok' | 'body_ok' | 'queued') {
  await mkTicket(code, 'Ana Test'); // a holder that matches the consent name below
  const { body } = await open(code);
  const token: string = body.token;
  const steps = ['started', 'consented', 'face_ok', 'body_ok', 'queued'];
  const upto = steps.indexOf(target);
  if (upto >= 1) {
    const r = await call('POST', '/api/session/consent', { token, body: { name: 'Ana Test', accepted: true, textVersion: 'v1', textShown: 'text' } });
    if (r.status !== 200) throw new Error('consent ' + r.status);
  }
  if (upto >= 2) {
    for (const slot of ['face-front', 'face-left', 'face-right', 'face-smile']) await call('PUT', `/api/session/photo/${slot}`, { token, raw: jpeg() });
    const r = await call('POST', '/api/session/check/face', { token });
    if (r.status !== 200) throw new Error('face ' + r.status);
  }
  if (upto >= 3) {
    await call('PUT', '/api/session/photo/body', { token, raw: jpeg() });
    const r = await call('POST', '/api/session/check/body', { token });
    if (r.status !== 200) throw new Error('body ' + r.status);
  }
  if (upto >= 4) {
    const r = await call('POST', '/api/session/generate', { token, body: { templateId: 'hackstage' } });
    if (r.status !== 200) throw new Error('generate ' + r.status);
  }
  return token;
}

/** The fictional person's photo (a test fixture), as bytes to upload. */
export const fixture = (slot: string) => Uint8Array.from(atob(JSON.parse(env.FIXTURE_PHOTOS)[slot === 'face-smile' ? 'face-front' : slot]), (c) => c.charCodeAt(0));
export const sessionOf = (token: string) => call('GET', '/api/session', { token }).then(j);
export const listKeys = async (prefix: string) => (await env.FILES.list({ prefix })).objects.map((o) => o.key);
export const putSample = (id = 'hackstage') => env.FILES.put(`templates/${id}/sample.mp4`, new Uint8Array(1000).map((_, i) => i % 256));
