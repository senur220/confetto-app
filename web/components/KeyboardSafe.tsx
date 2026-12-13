'use client';
// Keeps the field being typed in visible above the phone's keyboard, on every page.
// Android resizes the page itself (viewport interactive-widget=resizes-content); iOS does not, so the visual viewport is followed:
// while the keyboard is open <html> gets .kb-open and --kb (its height), the sticky bottom button stops floating
// (it would sit over the field), and the focused field with its message is scrolled to the middle of what is visible.
import { useEffect } from 'react';

const TEXT = 'input:not([type=checkbox]):not([type=radio]):not([type=file]), textarea';

export function KeyboardSafe() {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    let timer = 0;

    const centre = () => {
      const el = document.activeElement as HTMLElement | null;
      if (!el?.matches?.(TEXT)) return;
      const box = (el.closest('.field') as HTMLElement) || el; // the field with its help line and message
      const r = box.getBoundingClientRect();
      const top = vv ? vv.offsetTop : 0, h = vv ? vv.height : innerHeight;
      const delta = r.top + Math.min(r.height, h * 0.6) / 2 - (top + h / 2);
      if (Math.abs(delta) > 8) window.scrollBy({ top: delta, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    };
    // iOS pans the visual viewport while typing (offsetTop moves), so the keyboard is what the visual viewport lacks in height
    const measure = (andCentre = true) => {
      const kb = vv ? Math.max(0, Math.round(innerHeight - vv.height)) : 0;
      const typing = !!(document.activeElement as HTMLElement | null)?.matches?.(TEXT);
      root.style.setProperty('--kb', `${kb}px`);
      // Android with resizes-content shrinks the page itself (kb stays 0), so on a touch screen typing alone counts
      root.classList.toggle('kb-open', typing && (kb > 120 || !vv || matchMedia('(pointer: coarse)').matches));
      if (!andCentre) return;
      clearTimeout(timer);
      timer = window.setTimeout(centre, 60);
    };
    // the keyboard slides in over ~300 ms: measure on focus and again when the visual viewport settles
    const onFocus = (e: FocusEvent) => { if ((e.target as HTMLElement)?.matches?.(TEXT)) { measure(); setTimeout(measure, 320); } };
    const onBlur = () => setTimeout(measure, 50);

    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onBlur);
    const onResize = () => measure();
    const onPan = () => measure(false); // scrolling while typing only updates the state, it never moves the page back
    vv?.addEventListener('resize', onResize);
    vv?.addEventListener('scroll', onPan);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onBlur);
      vv?.removeEventListener('resize', onResize);
      vv?.removeEventListener('scroll', onPan);
      clearTimeout(timer);
    };
  }, []);
  return null;
}
