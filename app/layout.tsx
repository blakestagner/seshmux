import { Hanken_Grotesk, JetBrains_Mono } from 'next/font/google';
import '../styles/globals.scss';

// Redesign typefaces. `variable` exposes a CSS custom property that tokens.scss
// wires into --sans / --mono (keeping the system fallback chain there).
const hankenGrotesk = Hanken_Grotesk({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-hanken-grotesk',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

export const metadata = {
  title: 'seshmux — mission control',
  description: 'Local-first mission control for AI coding agents',
};

// Mobile: honor the device width so the responsive layer (bottom nav, full-width
// rail) engages instead of the page rendering at desktop width and zooming out.
export const viewport = {
  width: 'device-width',
  initialScale: 1,
};

// Render at REQUEST time, not build time. The version below is read from
// process.env at render: a static prerender (the default) would bake in the
// build-time value (empty).
export const dynamic = 'force-dynamic';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${hankenGrotesk.variable} ${jetbrainsMono.variable}`}
    >
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `document.documentElement.dataset.theme = localStorage.getItem('seshmux-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');document.documentElement.dataset.accent = localStorage.getItem('seshmux-accent') || 'iris';`,
          }}
        />
        {/* No secret may be in this page: anything on this computer can ask for it. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `window.__SESHMUX_VERSION=${JSON.stringify(process.env.SESHMUX_VERSION || '')};`,
          }}
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
