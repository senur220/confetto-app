import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { staticResponse } from '../src/static';
import { call } from './helpers';

const cc = async (p: string, headers: Record<string, string> = {}) => {
  const r = await call('GET', p, { headers });
  return { status: r.status, cc: r.headers.get('Cache-Control'), type: r.headers.get('Content-Type'), r };
};

describe('cache rules on the static path', () => {
  it('immutable for /_next/static, /mediapipe and /fonts', async () => {
    for (const p of ['/_next/static/chunks/app.js', '/mediapipe/vision_wasm_internal.wasm', '/mediapipe/face_landmarker.task', '/fonts/onest.woff2']) {
      const r = await cc(p);
      expect([p, r.status, r.cc]).toEqual([p, 200, 'public, max-age=31536000, immutable']);
    }
  });

  it('a day for other images and media', async () => {
    for (const p of ['/wall/pic.jpg', '/wall/clip.mp4', '/favicon.ico']) {
      const r = await cc(p);
      expect([p, r.status, r.cc]).toEqual([p, 200, 'public, max-age=86400']);
    }
  });

  it('HTML pages and the page shells stay no-cache', async () => {
    for (const p of ['/', '/b/ANYCODE', '/c/ANYID', '/b/', '/index.html']) {
      const r = await cc(p);
      expect([p, r.cc]).toEqual([p, 'no-cache']);
    }
  });

  it('other static files keep what the assets layer gives; errors and redirects are not touched', async () => {
    const json = await cc('/data.json');
    expect(json.cc).not.toBe('public, max-age=31536000, immutable');
    expect(json.cc).not.toBe('public, max-age=86400');
    const missing = await cc('/mediapipe/nope.wasm');
    expect(missing.status).toBe(404);
    expect(missing.cc ?? '').not.toContain('immutable');
  });

  it('.wasm is application/wasm and .task is application/octet-stream', async () => {
    expect((await cc('/mediapipe/vision_wasm_internal.wasm')).type).toBe('application/wasm');
    expect((await cc('/mediapipe/face_landmarker.task')).type).toBe('application/octet-stream');
  });

  it('bodies are passed through intact, with the same Content-Encoding and Content-Length as the assets layer gives', async () => {
    for (const p of ['/mediapipe/vision_wasm_internal.wasm', '/mediapipe/face_landmarker.task', '/wall/clip.mp4']) {
      const direct = await env.ASSETS.fetch(new Request('https://confetto.test' + p, { headers: { 'Accept-Encoding': 'gzip, br' } }));
      const via = await call('GET', p, { headers: { 'Accept-Encoding': 'gzip, br' } });
      expect([p, via.headers.get('Content-Encoding')]).toEqual([p, direct.headers.get('Content-Encoding')]);
      expect([p, via.headers.get('Content-Length')]).toEqual([p, direct.headers.get('Content-Length')]);
      expect([p, via.headers.get('ETag')]).toEqual([p, direct.headers.get('ETag')]);
      expect(new Uint8Array(await via.arrayBuffer())).toEqual(new Uint8Array(await direct.arrayBuffer()));
    }
  });

  it('a Range request on a video answers 206 with the right bytes through the real assets layer', async () => {
    const all = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
    const r = await call('GET', '/wall/clip.mp4', { headers: { Range: 'bytes=10-19' } });
    expect([r.status, r.headers.get('Content-Range'), r.headers.get('Content-Length')]).toEqual([206, 'bytes 10-19/1000', '10']);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(all.slice(10, 20));
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=86400');
    expect(r.headers.get('Strict-Transport-Security')).toBe('max-age=31536000'); // security headers survive
    const last = await call('GET', '/wall/clip.mp4', { headers: { Range: 'bytes=-4' } }); // second call: size now remembered by ETag
    expect(new Uint8Array(await last.arrayBuffer())).toEqual(all.slice(996));
    expect((await call('GET', '/wall/clip.mp4', { headers: { Range: 'bytes=5000-' } })).status).toBe(416);
  });

  it('API answers keep their own rules', async () => {
    expect((await cc('/api/health')).cc).toBe('no-store');
    expect((await cc('/api/admin/overview')).cc).toBe('no-store');
    await env.FILES.put('templates/hackstage/poster.jpg', new Uint8Array([0xff, 0xd8, 0xff, 1]));
    expect((await cc('/api/templates/hackstage/poster.jpg')).cc).toBe('public, max-age=300');
  });
});

describe('byte ranges on static video (the assets layer gives none)', () => {
  const all = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
  // a body that arrives in 100-byte chunks, like a real file stream
  const file = (headers: Record<string, string> = {}) =>
    new Response(new ReadableStream({ start(c) { for (let i = 0; i < 1000; i += 100) c.enqueue(all.slice(i, i + 100)); c.close(); } }), {
      status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': '1000', ...headers },
    });
  const ask = (range?: string, headers?: Record<string, string>) =>
    staticResponse(new Request('https://confetto.test/wall/clip.mp4', range ? { headers: { Range: range } } : {}), file(headers));

  it('a range inside the file: 206, the exact bytes, Content-Range and Content-Length', async () => {
    const r = await ask('bytes=150-349');
    expect([r.status, r.headers.get('Content-Range'), r.headers.get('Content-Length'), r.headers.get('Accept-Ranges')]).toEqual([206, 'bytes 150-349/1000', '200', 'bytes']);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(all.slice(150, 350));
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=86400');
  });
  it('open-ended, suffix, single byte and last byte ranges', async () => {
    expect(new Uint8Array(await (await ask('bytes=990-')).arrayBuffer())).toEqual(all.slice(990));
    expect(new Uint8Array(await (await ask('bytes=-5')).arrayBuffer())).toEqual(all.slice(995));
    expect(new Uint8Array(await (await ask('bytes=0-0')).arrayBuffer())).toEqual(all.slice(0, 1));
    const r = await ask('bytes=900-5000'); // end past the file is cut to the file
    expect(r.headers.get('Content-Range')).toBe('bytes 900-999/1000');
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(all.slice(900));
  });
  it('an unsatisfiable range is 416 with the size', async () => {
    const r = await ask('bytes=5000-');
    expect([r.status, r.headers.get('Content-Range')]).toEqual([416, 'bytes */1000']);
  });
  it('no Range header: the whole file, with Accept-Ranges so a player knows it may ask', async () => {
    const r = await ask();
    expect([r.status, r.headers.get('Accept-Ranges')]).toEqual([200, 'bytes']);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(all);
  });
  it('without a Content-Length the size is counted once with a second read, then remembered by ETag', async () => {
    let reads = 0;
    const again = async () => { reads++; return file(); };
    const bare = () => new Response(file().body, { status: 200, headers: { 'Content-Type': 'video/mp4', ETag: '"abc"' } });
    const req = (r: string) => new Request('https://confetto.test/wall/clip.mp4', { headers: { Range: r } });
    const first = await staticResponse(req('bytes=0-9'), bare(), again);
    expect([first.status, first.headers.get('Content-Range'), reads]).toEqual([206, 'bytes 0-9/1000', 1]);
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(all.slice(0, 10));
    const second = await staticResponse(req('bytes=20-29'), bare(), again);
    expect([second.status, second.headers.get('Content-Range'), reads]).toEqual([206, 'bytes 20-29/1000', 1]); // not read again
  });
  it('a compressed or length-less body is passed through whole, never cut', async () => {
    expect((await ask('bytes=10-19', { 'Content-Encoding': 'gzip' })).status).toBe(200);
    const noLen = await staticResponse(new Request('https://confetto.test/wall/clip.mp4', { headers: { Range: 'bytes=10-19' } }), new Response('abc', { headers: { 'Content-Type': 'video/mp4' } })); // and no way to learn the size
    expect(noLen.status).toBe(200);
  });
  it('images and HTML are never range-cut', async () => {
    const r = await staticResponse(new Request('https://confetto.test/wall/pic.jpg', { headers: { Range: 'bytes=1-2' } }), new Response('abcdef', { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '6' } }));
    expect(r.status).toBe(200);
  });
});
