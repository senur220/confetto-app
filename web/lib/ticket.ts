// A ticket's QR holds the full address https://<host>/b/{code} or the bare code; a typed code is the bare code.
// Returns the code as written (case kept), or null when it cannot be a ticket code.
export function ticketCode(raw: string): string | null {
  let c = raw.trim();
  if (/^https?:\/\//i.test(c)) {
    try {
      const m = new URL(c).pathname.match(/^\/b\/([^/]+)\/?$/);
      c = m ? decodeURIComponent(m[1]) : '';
    } catch { return null; }
  }
  return /^[A-Za-z0-9_-]{4,64}$/.test(c) ? c : null;
}

// Reads QR codes from a playing <video>: the browser's own BarcodeDetector when it knows QR, else jsQR (loaded only then).
type Detect = (v: HTMLVideoElement) => Promise<string | null>;
export async function qrReader(): Promise<Detect> {
  const BD = (globalThis as { BarcodeDetector?: { new (o: object): { detect(s: CanvasImageSource): Promise<{ rawValue: string }[]> }; getSupportedFormats?(): Promise<string[]> } }).BarcodeDetector;
  if (BD && (await BD.getSupportedFormats?.().catch((): string[] => []))?.includes('qr_code')) {
    const d = new BD({ formats: ['qr_code'] });
    return async (v) => { try { return (await d.detect(v))[0]?.rawValue ?? null; } catch { return null; } };
  }
  const jsQR = (await import('jsqr')).default;
  const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true })!;
  return async (v) => {
    if (!v.videoWidth) return null;
    const k = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight)); // a smaller frame reads faster and still holds a ticket QR
    c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
    g.drawImage(v, 0, 0, c.width, c.height);
    return jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
  };
}
