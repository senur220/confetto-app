import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach } from 'vitest';

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch(['events', 'clips', 'jobs', 'consents', 'sessions', 'tickets', 'meta'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  for (let l = await env.FILES.list(); l.objects.length; l = await env.FILES.list()) await env.FILES.delete(l.objects.map((o) => o.key));
});
