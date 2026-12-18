// SPDX-License-Identifier: MPL-2.0
import {
  createContext, Fragment, useContext, useLayoutEffect, useRef, useState, type ReactNode,
} from 'react'
import { useMessagePresentationSlot } from '@/features/chat/activity/messagePresentationState'

export const TranscriptRegionWindowContext = createContext(false)

type Observation = { intersect: (near: boolean) => void; measure: (height: number) => void }
type Observers = ReturnType<typeof createObservers>
const scrollers = new WeakMap<Element, Observers>()

function createObservers(root: Element) {
  const targets = new Map<Element, Observation>()
  const intersection = new IntersectionObserver(entries => {
    for (const entry of entries) targets.get(entry.target)?.intersect(entry.isIntersecting)
  }, { root, rootMargin: '100% 0px' })
  const resize = new ResizeObserver(entries => {
    for (const entry of entries) {
      if (entry.target.getAttribute('data-hbs-transcript-region') === 'mounted') {
        targets.get(entry.target)?.measure(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height)
      }
    }
  })
  return { targets, intersection, resize }
}

function observeRegion(root: Element, target: HTMLElement, observation: Observation) {
  let group = scrollers.get(root)
  if (!group) {
    group = createObservers(root)
    scrollers.set(root, group)
  }
  const { targets, intersection, resize } = group
  targets.set(target, observation)
  intersection.observe(target)
  resize.observe(target)
  return () => {
    targets.delete(target)
    intersection.unobserve(target)
    resize.unobserve(target)
    if (!targets.size) {
      intersection.disconnect()
      resize.disconnect()
      scrollers.delete(root)
    }
  }
}

/** The placeholder stays in the transcript's own scroller; disclosure state belongs to its presentation scope. */
export function MeasuredTranscriptRegion({ name, estimate, children }: {
  name: string; estimate: number; children: () => ReactNode
}) {
  const windowed = useContext(TranscriptRegionWindowContext)
    && typeof IntersectionObserver !== 'undefined' && typeof ResizeObserver !== 'undefined'
  const element = useRef<HTMLDivElement>(null)
  const cached = useMessagePresentationSlot<number>(`region-height:${name}`, true)
  const localHeight = useRef<number | undefined>(undefined)
  const height = cached ?? localHeight
  const [near, setNear] = useState(false)
  const mounted = !windowed || near
  const panelOffsets = useRef<number[] | undefined>(undefined)
  useLayoutEffect(() => {
    if (!windowed || !element.current) return
    const target = element.current
    const root = target.closest('[data-hbs-activity-scroll], [data-hbs-msgscroll]')
    if (!root) { setNear(true); return }
    return observeRegion(root, target, {
      intersect(visible) {
        if (!visible && target.contains(document.activeElement)) return
        if (!visible && target.dataset.hbsTranscriptRegion === 'mounted') {
          const panels = target.querySelectorAll<HTMLElement>('[data-hbs-activity-scroll]')
          if (panels.length) panelOffsets.current = Array.from(panels, panel => panel.scrollTop)
        }
        setNear(visible)
      },
      measure(size) { if (size > 0) height.current = size },
    })
  }, [windowed, height])
  useLayoutEffect(() => {
    if (!mounted || !panelOffsets.current || !element.current) return
    const panels = element.current.querySelectorAll<HTMLElement>('[data-hbs-activity-scroll]')
    panels.forEach((panel, index) => { panel.scrollTop = panelOffsets.current?.[index] ?? 0 })
    panelOffsets.current = undefined
  }, [mounted])
  return <div ref={element} data-hbs-transcript-region={mounted ? 'mounted' : 'spacer'}
    className="hbs-transcript-region" style={{ height: mounted ? undefined : height.current ?? estimate }}>
    {mounted && children()}
  </div>
}

const ROWS_PER_REGION = 8

/** Small rails keep their original DOM. Long rails measure groups of adjacent steps. */
export function TranscriptStepWindow<T>({ name, rows, rowKey, renderRow }: {
  name: string; rows: readonly T[]; rowKey: (row: T) => string; renderRow: (row: T) => ReactNode
}) {
  if (rows.length <= ROWS_PER_REGION * 2) return rows.map(renderRow)
  const chunks: ReactNode[] = []
  for (let start = 0; start < rows.length; start += ROWS_PER_REGION) {
    const first = start
    const end = Math.min(rows.length, first + ROWS_PER_REGION)
    const key = rowKey(rows[first]!)
    chunks.push(<MeasuredTranscriptRegion key={key} name={name + ':' + key} estimate={(end - first) * 28 - 2}>
      {() => rows.slice(first, end).map(row => <Fragment key={rowKey(row)}>{renderRow(row)}</Fragment>)}
    </MeasuredTranscriptRegion>)
  }
  return chunks
}
