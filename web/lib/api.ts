// The fan API from CONTRACT.md section 7. Every call goes through req(): bearer from localStorage, errors thrown as ApiError.

export class ApiError extends Error {
  constructor(public code: string, public status: number) { super(code); }
}

export type State = 'started' | 'consented' | 'face_ok' | 'body_ok' | 'queued' | 'generating' | 'delivered' | 'review' | 'blocked' | 'failed' | 'expired';
export type Session = {
  state: State; faceAttemptsLeft: number; bodyAttemptsLeft: number;
  templateId: string | null; clipId: string | null; source: 'real' | 'simulated' | null; failReason: string | null; queueAhead: number | null;
};
export type Check = { ok: boolean; reason?: string; attemptsLeft?: number; state: State };
export type Template = { id: string; title: string; status: 'live' | 'soon'; previewUrl: string; posterUrl: string };
export type ClipInfo = { createdAt: string; expiresAt: string; source: 'real' | 'simulated'; videoUrl: string };
export type Slot = 'face-front' | 'face-left' | 'face-right' | 'face-smile' | 'body';

// The session token is kept under the ticket code and never put in a URL.
const KEY = (code: string) => code;
export const tokenFor = (code: string) => { try { return localStorage.getItem(KEY(code)); } catch { return null; } };
export const saveToken = (code: string, t: string) => { try { localStorage.setItem(KEY(code), t); } catch {} };
export const dropToken = (code: string) => { try { localStorage.removeItem(KEY(code)); } catch {} };

// The flow leaves the chosen template's poster under the clip id when it hands over to /c/.
export const posterKey = (clipId: string) => `confetto-poster:${clipId}`;

let token: string | null = null;
export const setToken = (t: string | null) => { token = t; };

async function req(method: string, path: string, body?: unknown, raw?: Blob | FormData): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (raw instanceof Blob) headers['Content-Type'] = 'image/jpeg'; // FormData sets its own multipart type
  else if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined), cache: 'no-store' });
  } catch {
    throw new ApiError('NETWORK', 0);
  }
  if (!res.ok) {
    let code = 'UNKNOWN';
    try { code = (await res.json()).error || code; } catch {}
    throw new ApiError(code, res.status);
  }
  return res;
}
const json = async <T>(p: Promise<Response>) => (await (await p).json()) as T;

export const api = {
  open: (code: string) => json<{ token: string; state: State }>(req('POST', '/api/ticket/open', { code })),
  session: () => json<Session>(req('GET', '/api/session')),
  consent: (b: { name: string; email?: string; accepted: boolean; textVersion: string; textShown: string }) => json<{ state: State }>(req('POST', '/api/session/consent', b)),
  photo: (slot: Slot, jpeg: Blob) => json<{ ok: true }>(req('PUT', `/api/session/photo/${slot}`, undefined, jpeg)),
  // gen: the body photo from the chin down, for the generator only (optional multipart part)
  check: (step: 'face' | 'body', gen?: Blob | null) => {
    const f = gen ? new FormData() : undefined;
    f?.append('gen', gen!, 'gen.jpg');
    return json<Check>(req('POST', `/api/session/check/${step}`, undefined, f));
  },
  templates: () => json<Template[]>(req('GET', '/api/templates')),
  generate: (templateId: string) => json<{ state: State; source: string }>(req('POST', '/api/session/generate', { templateId })),
  clip: (id: string) => json<ClipInfo>(req('GET', `/api/clip/${id}`)),
};
