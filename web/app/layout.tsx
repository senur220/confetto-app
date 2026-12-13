import type { Metadata, Viewport } from 'next';
import './styles/confetto.css';
import { KeyboardSafe } from '../components/KeyboardSafe';

export const metadata: Metadata = { title: 'Confetto' };
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover', themeColor: '#000000', interactiveWidget: 'resizes-content' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ro">
      {/* the first screen's heading font, fetched with the CSS instead of after it */}
      <head><link rel="preload" href="/fonts/bricolage-800-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /></head>
      <body>{children}<KeyboardSafe /></body>
    </html>
  );
}
