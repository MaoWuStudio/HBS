// SPDX-License-Identifier: MPL-2.0
import { createContext, lazy, Suspense, useContext, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { revealElementWithinScroller } from '@/lib/localScrollAlignment'
import type { WorkbenchMediaLightboxItem } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './PrototypeImageGeneration.css'

const Lightbox = lazy(() => import('@/features/chat/attachments/WorkbenchMediaLightbox').then(m => ({ default: m.WorkbenchMediaLightbox })))
type Entry = WorkbenchMediaLightboxItem
export const SessionMediaIndex = createContext<(() => readonly Entry[]) | null>(null)
type Contribution = (includePeers: boolean) => readonly Entry[]
type Selection = { items: Entry[]; index: number; label: string }
const Gallery = createContext<{
  sources: Set<Contribution>
  present: (value: Selection) => void
  active: boolean
  readOnly: boolean
} | null>(null)

/** The same vertical strip and keyboard behavior for images, videos, and scenes. */
export function MediaFilmstrip({ label, selected, imageHeight, children }: {
  label: string; selected: number; imageHeight?: number; children: ReactNode
}) {
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    const count = buttons.length
    if (count <= 1) return
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : (selected + (event.key === 'ArrowUp' ? -1 : 1) + count) % count
    const next = buttons[index]
    if (next) {
      next.click()
      next.focus({ preventScroll: true })
      revealElementWithinScroller(event.currentTarget, next, 'y')
    }
  }
  return <div className="hbs-img-gen-filmstrip"
    data-hbs-image-gen-filmstrip={imageHeight !== undefined ? '' : undefined}
    role="tablist" aria-orientation="vertical" aria-label={label}
    style={{ maxHeight: imageHeight }}
    {...({ focusgroup: 'tablist block nomemory' } as Record<string, unknown>)}
    onKeyDown={navigate}
  >{children}</div>
}

function Viewer({ selection, close }: { selection: Selection; close: () => void }) {
  const sessionItems = useContext(SessionMediaIndex)
  return <Suspense fallback={null}>
    <Lightbox sessionItems={sessionItems ?? undefined} items={selection.items} initialIndex={selection.index} screenLabel={selection.label} onClose={close} />
  </Suspense>
}

/** Only mounted parts of this reply can contribute. Keep the order stable while previews resolve. */
export function TurnMediaGallery({ visible, readOnly, children }: { visible: boolean; readOnly: boolean; children: ReactNode }) {
  const sources = useMemo(() => new Set<Contribution>(), [])
  const [selection, select] = useState<Selection>()
  useLayoutEffect(() => { if (!visible || readOnly) select(undefined) }, [visible, readOnly])
  const value = useMemo(() => ({ sources, present: select, active: !!selection, readOnly }), [sources, selection, readOnly])
  return <Gallery.Provider value={value}>
    {children}
    {visible && selection && <Viewer selection={selection} close={() => select(undefined)} />}
  </Gallery.Provider>
}

export function useTurnMediaGallery(collect: Contribution, label: string) {
  const gallery = useContext(Gallery)
  const sources = gallery?.sources
  const [local, select] = useState<Selection>()
  const latest = useRef(collect)
  useLayoutEffect(() => { latest.current = collect })
  const contribute = useMemo<Contribution>(() => includePeers => latest.current(includePeers), [])
  useLayoutEffect(() => {
    sources?.add(contribute)
    return () => { sources?.delete(contribute) }
  }, [sources, contribute])
  const text = usePrototypeText()
  function open(id: string) {
    const entries = new Map<string, Entry>()
    // Resolve virtualized siblings once, then prefer the mounted owner's actions and view state.
    for (const item of contribute(true)) entries.set(item.id, item)
    for (const source of sources ?? []) {
      if (source !== contribute) for (const item of source(false)) entries.set(item.id, item)
    }
    const items = Array.from(entries.values(), item => gallery?.readOnly
      ? { ...item, onQuoteToComposer: undefined, onAnnotate: undefined, onCaptureFrame: undefined, reviewFrame: undefined, renderMediaEditor: undefined }
      : item)
    const index = items.findIndex(item => item.id === id)
    if (index < 0) return false
    const mixed = items.some(item => item.kind !== 'image')
    const present = gallery?.present ?? select
    present({ items, index, label: mixed ? text('媒体预览') : label })
    return true
  }
  return {
    active: gallery?.active || !!local,
    open,
    viewer: local && <Viewer selection={local} close={() => select(undefined)} />,
  }
}
