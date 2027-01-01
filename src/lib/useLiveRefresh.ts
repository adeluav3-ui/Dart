'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

/**
 * Reloads the page's server data every `ms` while it is on screen, and as soon
 * as it comes back into view. Realtime can drop on weak mobile connections, and
 * never reports a row that moved away from the user (such as a reassigned job).
 */
export function useLiveRefresh(ms = 20_000) {
  const router = useRouter()

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') router.refresh()
    }
    const timer = setInterval(refresh, ms)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [router, ms])
}
