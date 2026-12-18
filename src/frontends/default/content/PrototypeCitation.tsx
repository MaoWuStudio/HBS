// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { WebSource } from '@shared/runtime/readback/webSources'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { CitationTemplate } from '../templates/CitationTemplate'
import { CitationPopoverTemplate } from '../templates/CitationPopoverTemplate'
import { PrototypeSource } from './PrototypeSources'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export function PrototypeCitation({ source, number, sessionId }: { source: WebSource; number: number; sessionId?: string }) {
  const uiText = usePrototypeText()
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { notify } = usePrototypeUi()
  const hold = () => { if (timer.current) clearTimeout(timer.current); timer.current = null }
  const leave = () => { hold(); timer.current = setTimeout(() => setPosition(null), 140) }
  const enter = (event: SyntheticEvent<HTMLElement>) => {
    hold()
    const box = event.currentTarget.getBoundingClientRect()
    setPosition({ left: Math.max(8, Math.min(box.left - 10, window.innerWidth - 288)), top: box.bottom + 100 < window.innerHeight ? box.bottom + 6 : Math.max(8, box.top - 86) })
  }
  const open = () => {
    setPosition(null)
    if (!source.openable) { notify(uiText('该来源地址已脱敏，不能打开原始页面。'), 'info'); return }
    void openPreferredBrowserLink({ url: source.url, sessionId }).catch((error) => notify(String(error), 'error'))
  }
  useNativeSurfaceOverlay(Boolean(position), () => Array.from(document.querySelectorAll('[data-screen-label="来源角标浮层"]')))
  useEffect(() => {
    if (!position) return
    const close = () => setPosition(null)
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    window.addEventListener('scroll', close, true); window.addEventListener('resize', close); document.addEventListener('keydown', key)
    return () => { hold(); window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); document.removeEventListener('keydown', key) }
  }, [Boolean(position)])
  useEffect(() => () => hold(), [])
  return <><CitationTemplate values={{ note1: { label: number, aria: uiText('来源 {{number}}：{{title}}', { number, title: source.title || source.domain }), click: open, enter, leave, key: (event) => { if ('key' in event && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); open() } } } }} />
    {position && createPortal(<CitationPopoverTemplate values={{ srcPopLeft: `${position.left}px`, srcPopTop: `${position.top}px`, srcPopHold: hold, srcPopOut: leave }} slots={{ Sources: () => <PrototypeSource source={source} form="row" size={16} sessionId={sessionId} onOpen={() => setPosition(null)} /> }} />, document.body)}
  </>
}
