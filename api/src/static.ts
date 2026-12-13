const IMMUTABLE = /^\/(_next\/static|mediapipe|fonts)\//;
const MEDIA = /\.(jpe?g|png|webp|avif|gif|svg|ico|mp4|webm|mov|mp3|m4a)$/i;
const STREAMED = /\.(mp4|webm|mov|mp3|m4a)$/i;

// The assets layer shows no Content-Length to the Worker, so the size of a video is counted once (a streamed read, nothing kept) and remembered by ETag.
const sizes = new Map<string, number>();
async function sizeOf(res: Response, again?: () => Promise<Response>): Promise<number> {
  const declared = Number(res.headers.get('Content-Length'));
  if (declared > 0) return declared;
  const etag = res.headers.get('ETag');
  if (etag && sizes.has(etag)) return sizes.get(etag)!;
  const full = await again?.();
  if (!full?.body) return 0;
  const reader = full.body.getReader();
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
  }
  if (etag && n) {
    if (sizes.size > 200) sizes.clear();
    sizes.set(etag, n);
  }
  return n;
}

/** Byte-range answer for a static video or audio file. The assets layer does not do ranges itself (iOS Safari will not play a video without a 206). */
async function rangeSlice(req: Request, res: Response, again?: () => Promise<Response>): Promise<Response> {
  const range = req.headers.get('Range');
  // Only a plain 200: a compressed body cannot be cut by bytes.
  if (!range || res.status !== 200 || !res.body || res.headers.has('Content-Encoding')) return res;
  const size = await sizeOf(res, again);
  if (!size) return res;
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
  const headers = new Headers(res.headers);
  headers.set('Accept-Ranges', 'bytes');
  if (!Number.isFinite(start) || start >= size || end < start) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.delete('Content-Length');
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  // Streamed, never buffered: skip up to `start`, pass through to `end`, then stop reading the file.
  let pos = 0;
  const cut = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      const from = pos;
      pos += chunk.length;
      if (pos <= start) return;
      ctrl.enqueue(chunk.subarray(Math.max(0, start - from), Math.min(chunk.length, end + 1 - from)));
      if (pos > end) ctrl.terminate();
    },
  });
  return new Response(res.body.pipeThrough(cut), { status: 206, headers });
}

/**
 * Rules for the static path. Bodies are passed through as streams (no buffering), so a Content-Encoding the assets layer chose stays.
 * Headers change only on 200, 206 and 304.
 */
export async function staticResponse(req: Request, res: Response, again?: () => Promise<Response>): Promise<Response> {
  if (res.status !== 200 && res.status !== 206 && res.status !== 304) return res;
  const path = new URL(req.url).pathname;
  if (STREAMED.test(path)) res = await rangeSlice(req, res, again);
  const out = new Response(res.body, res);
  if (STREAMED.test(path) && !out.headers.has('Accept-Ranges')) out.headers.set('Accept-Ranges', 'bytes');
  if (path.endsWith('.wasm')) out.headers.set('Content-Type', 'application/wasm'); // needed for streaming compile
  else if (path.endsWith('.task')) out.headers.set('Content-Type', 'application/octet-stream');
  if (IMMUTABLE.test(path)) out.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  else if ((out.headers.get('Content-Type') ?? '').startsWith('text/html')) out.headers.set('Cache-Control', 'no-cache');
  else if (MEDIA.test(path)) out.headers.set('Cache-Control', 'public, max-age=86400');
  return out;
}
