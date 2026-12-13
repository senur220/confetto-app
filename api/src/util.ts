export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  ADMIN_KEY?: string;
  RUNNER_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  VERIFIER_MODE?: string;
  DAILY_JOB_CAP?: string;
  SIM_DELAY_SECONDS?: string; // tests only; default 45
  EMAIL?: { send(msg: { from: string; to: string; subject: string; html: string; text: string }): Promise<unknown> }; // Cloudflare Email Service (send_email binding)
  RESEND_API_KEY?: string; // fallback transport, used only without the EMAIL binding
  MAIL_FROM?: string;
  SITE_URL?: string;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message = '') {
    super(message || code);
  }
}
export const err = (status: number, code: string, message = '') => new ApiError(status, code, message);

export const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

export const errorResponse = (e: ApiError) => json({ error: e.code, message: e.message }, e.status);

export const nowIso = () => new Date().toISOString();
export const addMs = (ms: number, from = Date.now()) => new Date(from + ms).toISOString();

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export const randomHex = (bytes: number) => toHex(crypto.getRandomValues(new Uint8Array(bytes)));
export const sha256Hex = async (s: string) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));

export async function secretEquals(given: string, expected: string | undefined): Promise<boolean> {
  if (!expected) return false;
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  return a === b;
}

export const bearer = (req: Request): string | null => {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') ?? '');
  return m ? m[1] : null;
};

export async function readJson<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    const v = await req.json();
    if (v && typeof v === 'object') return v as T;
  } catch {}
  throw err(400, 'BAD_REQUEST', 'JSON object body expected');
}

export const run = (db: D1Database, sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds).run();
export const one = <T>(db: D1Database, sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds).first<T>();
export const all = async <T>(db: D1Database, sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).all<T>()).results;

export const getMeta = async (db: D1Database, key: string) => (await one<{ value: string }>(db, 'SELECT value FROM meta WHERE key = ?', key))?.value ?? null;
export const setMeta = (db: D1Database, key: string, value: string) =>
  run(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);

// Events never hold a name, an e-mail or a photo: only ids, states and codes.
export const logEvent = (env: Env, sessionId: string | null, kind: string, detail: unknown = null) =>
  run(env.DB, 'INSERT INTO events (at, session_id, kind, detail) VALUES (?, ?, ?, ?)', nowIso(), sessionId, kind, detail == null ? null : JSON.stringify(detail)).catch(() => {});

export const isUnique = (e: unknown) => /UNIQUE|constraint/i.test(String((e as Error)?.message ?? e));

export const SLOTS = ['face-front', 'face-left', 'face-right', 'face-smile', 'body'] as const;
export type Slot = (typeof SLOTS)[number];
export const isSlot = (s: string): s is Slot => (SLOTS as readonly string[]).includes(s);
export const scanKey = (sessionId: string, slot: Slot) => `scans/${sessionId}/${slot}.jpg`;
/** The body photo with the head cropped off, kept only for the video model. Not a slot: the fan cannot upload it by itself. */
export const genKey = (sessionId: string) => `scans/${sessionId}/body-gen.jpg`;

export async function deleteScans(env: Env, sessionId: string) {
  const prefix = `scans/${sessionId}/`;
  for (;;) {
    const l = await env.FILES.list({ prefix, limit: 100 });
    if (l.objects.length) await env.FILES.delete(l.objects.map((o) => o.key));
    if (!l.truncated) return;
  }
}

// Serves an R2 object with byte-range answers (206).
export async function serveObject(req: Request, env: Env, key: string, type: string, cache = 'private, max-age=60'): Promise<Response | null> {
  const head = await env.FILES.head(key);
  if (!head) return null;
  const size = head.size;
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache };
  const range = req.headers.get('Range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    let start = NaN;
    let end = NaN;
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      } else {
        start = Math.max(0, size - Number(m[2])); // suffix range
        end = size - 1;
      }
    }
    if (!Number.isFinite(start) || start >= size || end < start) {
      return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
    }
    const obj = await env.FILES.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!obj) return null;
    return new Response(obj.body, { status: 206, headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
  }
  const obj = await env.FILES.get(key);
  if (!obj) return null;
  return new Response(obj.body, { status: 200, headers: { ...base, 'Content-Length': String(size) } });
}

// shortcut: per-isolate counters, not global; upgrade to a D1 or Durable Object counter if abuse shows up.
const hits = new Map<string, number[]>();
export function rateLimit(key: string, max: number, windowMs = 60_000) {
  const t = Date.now();
  const arr = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
  arr.push(t);
  hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (t - v[v.length - 1] > windowMs) hits.delete(k);
  if (arr.length > max) throw err(429, 'RATE_LIMITED', 'Too many requests');
}

export const IDLE_MS = 15 * 60_000;
// The video edit model took 52 minutes on the first real job, so a real job gets two hours before the operator is asked.
export const QUEUE_TIMEOUT_MS = 120 * 60_000; // waiting for the runner
export const GENERATION_TIMEOUT_MS = 120 * 60_000; // claimed, until the clip is uploaded
export const CLIP_LIFE_MS = 7 * 24 * 3600_000;
export const PRE_STATES = ['started', 'consented', 'face_ok', 'body_ok'] as const;
export const preList = `('started','consented','face_ok','body_ok')`;

export interface Session {
  id: string;
  ticket_code: string;
  token_hash: string;
  state: string;
  live: number;
  face_attempts: number;
  body_attempts: number;
  template_id: string | null;
  outfit: string | null;
  clip_id: string | null;
  fail_reason: string | null;
  created_at: string;
  updated_at: string;
}
