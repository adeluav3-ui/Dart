import type { Metadata, Viewport } from 'next'
import './fonts.css'
import './globals.css'

export const metadata: Metadata = {
  title: {
    template: '%s · GoCart',
    default: 'GoCart',
  },
  description: 'Food, groceries and pharmacy, delivered in Sagamu.',
  manifest: '/manifest.json',
  icons: {
    icon: [
      { url: '/favicon.svg', type: 'image/svg+xml' },
      { url: '/brand/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
    shortcut: '/brand/icon-192.png',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'GoCart',
  },
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
  themeColor: '#0B7A47',
}

import { NavigationProgress } from '@/components/NavigationProgress'
import { SplashScreen } from '@/components/SplashScreen'
import { AuthListener } from '@/components/AuthListener'

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en-NG" style={{ backgroundColor: '#F6F7F5' }}>
      <body>
        <AuthListener />
        <SplashScreen />
        <NavigationProgress />
        {children}
      </body>
    </html>
  )
}
