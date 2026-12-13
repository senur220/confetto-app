'use client';
// Camera and picture helpers shared by the face and body steps.
import { useEffect, useState } from 'react';
import type { Slot } from '../../lib/api';

// Camera refused: words approved by the director (12 Dec), not yet in docs/DESIGN.md.
export const NO_CAMERA = 'Nu avem voie la cameră. Dă-i voie din setările browserului, apoi apasă din nou.';

/* ---------- Pictures ---------- */
// Long edge at most 1280 px, JPEG 0.85: covers HEIC from the gallery and the 8 MB limit, and keeps uploads short (director, 12 Dec).
export async function toJpeg(src: CanvasImageSource & { videoWidth?: number; width?: number; height?: number; videoHeight?: number }, max = 1280): Promise<Blob> {
  const w = src.videoWidth || (src.width as number), h = src.videoHeight || (src.height as number);
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('jpeg'))), 'image/jpeg', 0.85));
}
export async function fileToJpeg(f: File): Promise<Blob> {
  const bmp = await createImageBitmap(f); // throws if the file is not a picture this browser can read
  try { return await toJpeg(bmp); } finally { bmp.close(); }
}

// A camera (front by default), while `on`. Tracks stop when `on` turns false and on unmount.
export function useCamera(on: boolean, video: React.RefObject<HTMLVideoElement | null>, facing: 'user' | 'environment' = 'user') {
  const [ready, setReady] = useState(false), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!on) return;
    let stream: MediaStream | null = null, dead = false;
    setFailed(false); setReady(false);
    (navigator.mediaDevices?.getUserMedia({ video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1920 } }, audio: false }) ?? Promise.reject())
      .then(async (s) => {
        if (dead) { s.getTracks().forEach((t) => t.stop()); return; }
        stream = s;
        const v = video.current!;
        v.srcObject = s;
        await v.play();
        if (!dead) setReady(true);
      })
      .catch(() => { if (!dead) setFailed(true); });
    // the old stream is fully stopped and let go before a new one opens (iOS Safari refuses a second one), and no frozen frame stays
    return () => { dead = true; stream?.getTracks().forEach((t) => t.stop()); const v = video.current; if (v) v.srcObject = null; };
  }, [on, attempt, video, facing]);
  return { ready, failed, retry: () => setAttempt((a) => a + 1) };
}

// ?preview only: wall stills stand in for the camera, so the capture screens can be looked at without one.
const PV_STILL: Record<Slot, number> = { 'face-front': 0, 'face-left': 3, 'face-right': 6, 'face-smile': 1, body: 8 };
export const pvStill = (wall: string[], s: Slot) => wall[PV_STILL[s] % wall.length];
export const pvBlob = (wall: string[], s: Slot) => fetch(pvStill(wall, s)).then((r) => r.blob());

/** A short tone where sound is allowed (the AudioContext is made on a tap), and a buzz where there is one. */
export function beep(a: AudioContext | null, freq: number, buzz = 20) {
  navigator.vibrate?.(buzz);
  if (!a) return;
  const o = a.createOscillator(), g = a.createGain();
  o.frequency.value = freq; g.gain.setValueAtTime(0.12, a.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + 0.09);
  o.connect(g).connect(a.destination); o.start(); o.stop(a.currentTime + 0.1);
}
