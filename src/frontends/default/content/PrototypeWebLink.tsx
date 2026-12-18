// SPDX-License-Identifier: MPL-2.0
import type { ComponentProps } from 'react'
import { useNavigate } from 'react-router-dom'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useWorkbenchStore } from '@/store'

// Keep the router subscription on the link. A pathname change must not invalidate
// the Markdown component map for every message in a parked conversation.
export function PrototypeWebLink({ href, sessionId, onNavigateLink, imageFallback, ...props }: ComponentProps<'a'> & {
  href: string
  sessionId?: string
  onNavigateLink?: (href: string) => boolean
  imageFallback?: boolean
}) {
  const navigate = useNavigate()
  const openWeb = async () => {
    await openPreferredBrowserLink({ url: href, sessionId })
    if (useWorkbenchStore.getState().activeView === 'chat') navigate('/')
  }
  return <a {...props} href={href} onClick={(event) => {
    if (onNavigateLink?.(href)) { event.preventDefault(); return }
    if (/^https?:/iu.test(href)) { event.preventDefault(); void openWeb() }
    else if (imageFallback) event.preventDefault()
  }} />
}
