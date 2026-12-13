import { describe, expect, it } from 'vitest';
import { call, j } from './helpers';

describe('page shells', () => {
  it('serves the /b/ shell for any ticket code and the /c/ shell for any clip id', async () => {
    for (const p of ['/b/ABC123', '/b/some-other_code', '/b/ABC123/']) {
      const r = await call('GET', p);
      expect([r.status, await r.text()]).toEqual([200, expect.stringContaining('b shell')]);
    }
    for (const p of ['/c/' + 'f'.repeat(32), '/c/x']) {
      const r = await call('GET', p);
      expect([r.status, await r.text()]).toEqual([200, expect.stringContaining('c shell')]);
    }
  });
  it('other paths fall through to the static files; unknown API paths are JSON 404', async () => {
    expect(await (await call('GET', '/')).text()).toContain('root');
    const r = await call('GET', '/api/nothing');
    expect([r.status, (await j(r)).error]).toEqual([404, 'NOT_FOUND']);
    const m = await call('GET', '/api/ticket/open');
    expect([m.status, (await j(m)).error]).toEqual([405, 'METHOD_NOT_ALLOWED']);
  });
});
