// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { projectSourceFavicon } from '@shared/runtime/readback/webSources'

export function BrowserPageTabIcon({ controlled, faviconUrl, color, p1, p2 }: { controlled?: boolean; faviconUrl?: string; color?: string | number; p1?: string | number; p2?: string | number }) {
  const uiText = usePrototypeText()
  const [failed, setFailed] = useState<string>()
  if (controlled) return <svg width="12" height="12" viewBox="0 0 24 24" aria-label={uiText('AI 正在控制此网页')} style={{ display: 'block', filter: 'drop-shadow(0 0 3px var(--accent-soft))' }}><path d="M4 3l15 7-6.5 1.8L10.7 18z" fill="var(--accent)" stroke="var(--surface-1)" strokeWidth="1.3" strokeLinejoin="round" /></svg>
  if (faviconUrl && projectSourceFavicon(faviconUrl) && failed !== faviconUrl) return <img src={faviconUrl} alt="" width="12" height="12" onError={() => setFailed(faviconUrl)} style={{ display: 'block', objectFit: 'contain' }} />
  return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke={String(color ?? 'currentColor')} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'block' }}><path d={String(p1 ?? '')} /><path d={String(p2 ?? '')} /></svg>
}
