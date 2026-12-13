import * as admin from './admin';
import { runCron } from './cron';
import * as fan from './fan';
import * as runner from './runner';
import { staticResponse } from './static';
import { ApiError, Env, err, errorResponse, getMeta, json, setMeta } from './util';

type Ctx = { req: Request; env: Env; url: URL };
type Handler = (c: Ctx, ...m: string[]) => Response | Promise<Response>;

const seg = '([^/]+)';
const routes: Array<[string, RegExp, Handler]> = [
  ['POST', /^\/api\/ticket\/open$/, fan.ticketOpen],
  ['GET', /^\/api\/session$/, fan.getSession],
  ['POST', /^\/api\/session\/consent$/, fan.consent],
  ['PUT', new RegExp(`^/api/session/photo/${seg}$`), fan.putPhoto],
  ['POST', /^\/api\/session\/check\/face$/, (c) => fan.check(c, 'face')],
  ['POST', /^\/api\/session\/check\/body$/, (c) => fan.check(c, 'body')],
  ['GET', /^\/api\/templates$/, () => fan.listTemplates()],
  ['GET', new RegExp(`^/api/templates/${seg}/(preview\\.mp4|poster\\.jpg)$`), fan.templateAsset],
  ['POST', /^\/api\/session\/generate$/, fan.generate],
  ['GET', new RegExp(`^/api/clip/${seg}$`), fan.clipPage],
  ['GET', new RegExp(`^/api/clip/${seg}/video$`), fan.clipVideo],

  ['POST', /^\/api\/runner\/heartbeat$/, runner.heartbeat],
  ['POST', /^\/api\/runner\/claim$/, runner.claim],
  ['POST', new RegExp(`^/api/runner/job/${seg}/submitted$`), runner.submitted],
  ['PUT', new RegExp(`^/api/runner/job/${seg}/clip$`), runner.putClip],
  ['POST', new RegExp(`^/api/runner/job/${seg}/fail$`), runner.fail],
  ['GET', new RegExp(`^/api/media/${seg}/${seg}\\.jpg$`), runner.media],

  ['GET', /^\/api\/admin\/overview$/, admin.overview],
  ['GET', /^\/api\/admin\/tickets$/, admin.listTickets],
  ['POST', /^\/api\/admin\/tickets$/, admin.addTickets],
  ['POST', new RegExp(`^/api/admin/ticket/${seg}/unblock$`), admin.unblock],
  ['POST', new RegExp(`^/api/admin/ticket/${seg}/release$`), admin.release],
  ['GET', new RegExp(`^/api/admin/session/${seg}/photo/${seg}$`), admin.sessionPhoto],
  ['POST', new RegExp(`^/api/admin/session/${seg}/approve$`), admin.approve],
  ['POST', new RegExp(`^/api/admin/session/${seg}/reject$`), admin.reject],
  ['POST', new RegExp(`^/api/admin/session/${seg}/expire$`), admin.expire],
  ['GET', new RegExp(`^/api/admin/clip/${seg}/video$`), admin.clipVideo],
  ['DELETE', new RegExp(`^/api/admin/clip/${seg}$`), admin.deleteClip],
  ['POST', /^\/api\/admin\/pause$/, admin.pause],
  ['GET', /^\/api\/admin\/events$/, admin.events],
];

async function health(env: Env) {
  const stamp = String(Date.now());
  let db = false;
  let files = false;
  try {
    await setMeta(env.DB, 'health', stamp);
    db = (await getMeta(env.DB, 'health')) === stamp;
  } catch {}
  try {
    await env.FILES.put('health.txt', stamp);
    files = (await (await env.FILES.get('health.txt'))?.text()) === stamp;
  } catch {}
  const lastCron = await getMeta(env.DB, 'lastCron').catch(() => null);
  return json({ ok: db && files, db, files, lastCron });
}

const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

/** The four security headers go on every response, API and static assets alike (all requests pass through this Worker). */
function secure(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return secure(await handle(req, env));
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await runCron(env);
  },
};

async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  try {
    if (path === '/api/health') return await health(env);
    if (path.startsWith('/api/')) {
      const ctx: Ctx = { req, env, url };
      let pathMatched = false;
      for (const [method, re, handler] of routes) {
        const m = re.exec(path);
        if (!m) continue;
        pathMatched = true;
        if (method !== req.method) continue;
        return await handler(ctx, ...m.slice(1).map(decodeURIComponent));
      }
      throw pathMatched ? err(405, 'METHOD_NOT_ALLOWED') : err(404, 'NOT_FOUND');
    }
    // Static export has no dynamic routes: any code or id gets the same page shell.
    if (/^\/b\/[^/]+\/?$/.test(path) && !path.endsWith('.html')) return staticResponse(req, await env.ASSETS.fetch(new Request(new URL('/b/', url), req)));
    if (/^\/c\/[^/]+\/?$/.test(path) && !path.endsWith('.html')) return staticResponse(req, await env.ASSETS.fetch(new Request(new URL('/c/', url), req)));
    return staticResponse(req, await env.ASSETS.fetch(req), () => env.ASSETS.fetch(new Request(req.url)));
  } catch (e) {
    if (e instanceof ApiError) return errorResponse(e);
    console.error('unhandled', e);
    return errorResponse(new ApiError(500, 'INTERNAL', 'Unexpected error'));
  }
}
