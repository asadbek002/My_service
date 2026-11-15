import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { NoZoom, ServiceWorkerRegister, TrackVisit, Translator } from './sw-register';
import { earlyScript } from '../lib/i18n/early';
import { QueryProvider } from '../components/query-provider';
import { SITE_URL } from '../lib/site';
import './styles.css';


export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: 'MyService',
  applicationName: 'MyService',
  twitter: { card: 'summary_large_image' },
  // Search Console / Yandex Webmaster: set the codes they give at build time (or verify by DNS).
  verification: { google: process.env.NEXT_PUBLIC_GOOGLE_VERIFICATION || undefined, yandex: process.env.NEXT_PUBLIC_YANDEX_VERIFICATION || undefined },
  description: "Ta'mirlash servisi uchun buyurtmalar, to'lovlar va hisobot",
  manifest: '/manifest.webmanifest',
  // Search results show the site's icon: Google wants a square that is a multiple of 48 px (favicon.ico is
  // 48 px, the PNG 96 px); browsers take the SVG.
  icons: {
    icon: [{ url: '/favicon.ico', sizes: '48x48' }, { url: '/favicon-96.png', sizes: '96x96', type: 'image/png' }, { url: '/icon.svg', type: 'image/svg+xml' }],
    apple: '/apple-touch-icon.png',
  },
  appleWebApp: { capable: true, title: 'MyService', statusBarStyle: 'default' },
  formatDetection: { telephone: false },
};

// viewport-fit=cover lets the tab bar sit above the iPhone home indicator (safe-area insets).
// No pinch-zoom: the app behaves like an installed app (Android honours this; iOS needs NoZoom below).
export const viewport: Viewport = { width: 'device-width', initialScale: 1, maximumScale: 1, userScalable: false, viewportFit: 'cover', themeColor: '#EEF2F1' };

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="uz" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: earlyScript }} />
        {/* Fonts live in public/fonts (see styles.css); the Latin files are needed on the first paint. */}
        <link rel="preload" href="/fonts/geologica-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="preload" href="/fonts/martian-mono-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      <body>
        <QueryProvider>{children}</QueryProvider>
        <ServiceWorkerRegister />
        <TrackVisit />
        <NoZoom />
        <Translator />
      </body>
    </html>
  );
}
