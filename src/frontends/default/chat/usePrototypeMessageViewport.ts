// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { useWorkbenchStore } from '@/store'
import {
  forgetEphemeralSessionViewOnUnmount,
  getOrCreateSessionViewMemory,
  updateSessionViewMemory,
} from '@/features/chat/history/sessionViewMemory'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { PrototypeMessageBlock, PrototypeMessageProjection } from './prototypeMessageProjection'

export interface PrototypeMessageScrollControls {
  scrollToLatest(): void
  /** Explicit navigation within this column, including compact side chats. */
}
interface View { top: number; height: number; width: number; scrollUnderfilled: boolean }
interface ReadingAnchor { id: string; offset: number; messageId?: string; screenOffset?: number; pageAlignment?: boolean }
interface ScrollSample { movedDown: boolean; user: boolean; epoch: number }
interface TranscriptViewportHistory {
  detached: boolean
  hasOlder: boolean
  hasNewer: boolean
  rememberAnchor(id: string | null): void
  loadEdge(direction: 'older' | 'newer', anchor?: string, canCommit?: (messages: readonly ChatMessage[]) => boolean): Promise<boolean>
  returnToLatest(): void
}
const OVERSCAN = 720
// Separate wheel notches can end individually while the reader is still scrolling.
const READING_MOTION_IDLE_MS = 160
const SMOOTH_SCROLL_IDLE_MS = 180
const LONG_SCROLL_GLIDE_MIN_PX = 72
const LONG_SCROLL_GLIDE_MAX_PX = 220
const MAX_OFFWINDOW_CACHED_BLOCKS = 256
const NON_SCROLLABLE_EPSILON_PX = 2
const TAIL_CLAMP_TOLERANCE_PX = 2
const SCROLL_TO_BOTTOM_SHOW_MIN_PX = 160
const SCROLL_TO_BOTTOM_SHOW_MAX_PX = 480
const SCROLL_TO_BOTTOM_SHOW_RATIO = 0.5
const SCROLL_TO_BOTTOM_HIDE_PX = 64
const overscanFor = (height: number) => Math.max(OVERSCAN, Math.min(2200, Math.round(height * 2.0)))
const edgePrefetchMargin = (height: number) => Math.max(240, Math.min(640, Math.round((height || 640) * 0.75)))
const nearBottom = (node: HTMLElement) => node.scrollHeight - node.scrollTop - node.clientHeight < 96
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))

function scrollToBottomThresholds(clientHeight: number): { show: number; hide: number } {
  const show = Math.max(
    SCROLL_TO_BOTTOM_SHOW_MIN_PX,
    Math.min(SCROLL_TO_BOTTOM_SHOW_MAX_PX, Math.round(clientHeight * SCROLL_TO_BOTTOM_SHOW_RATIO)),
  )
  return { show, hide: Math.min(SCROLL_TO_BOTTOM_HIDE_PX, Math.round(show * 0.4)) }
}

function shouldShowScrollToBottom({
  detached,
  followingLatest,
  smoothScrolling,
  scroll,
  previouslyShown,
}: {
  detached: boolean
  followingLatest: boolean
  smoothScrolling: boolean
  scroll: HTMLElement | null
  previouslyShown: boolean
}): boolean {
  if (detached) return true
  if (followingLatest || smoothScrolling || !scroll) return false
  const clientHeight = scroll.clientHeight
  if (clientHeight <= 0) return false
  const maxScrollTop = Math.max(0, scroll.scrollHeight - clientHeight)
  const { show, hide } = scrollToBottomThresholds(clientHeight)
  if (maxScrollTop < show) return false
  const bottomGap = Math.max(0, maxScrollTop - scroll.scrollTop)
  return previouslyShown ? bottomGap > hide : bottomGap >= show
}

function estimateTextBlockHeight(text: string): number {
  if (!text) return 0
  const explicitLines = text.split('\n').length - 1
  return Math.ceil(text.length / 72) * 23 + explicitLines * 14
}

function blockEstimate(block: PrototypeMessageBlock): number {
  if (block.block.kind === 'voice-call') return 132
  if (block.block.kind === 'system') return 60
  if (block.block.kind !== 'reply') {
    const message = block.block.message
    const attachmentCount = message.attachments?.length ?? 0
    const hasImageAttachment = message.attachments?.some(att => att.type === 'image') ?? false
    const attachmentHeight = hasImageAttachment ? 92 : attachmentCount > 0 ? 44 : 0
    return Math.min(420, 88 + attachmentHeight + Math.ceil((message.content?.length ?? 0) / 80) * 22)
  }
  let hasImageGeneration = false
  let viewImageBatches = 0
  let memberHeight = 0
  for (const message of block.block.members) {
    memberHeight += 56 + estimateTextBlockHeight(message.content)
    const calls = message.toolCalls ?? []
    if (calls.length > 0) {
      let hasViewImageInMember = false
      for (const call of calls) {
        if (call.name === GENERATE_IMAGE_TOOL_NAME && call.arguments?.delivery !== 'file_only') hasImageGeneration = true
        else if (resolveBuiltinToolLogicalName(call.name) === 'view_image' || call.name.toLowerCase() === 'view_image') hasViewImageInMember = true
      }
      if (hasViewImageInMember) viewImageBatches += 1
      else memberHeight += 32
    }
  }
  const hasImageGallery = hasImageGeneration || block.deliveries.some(d => d.artifacts.some(a => a.kind === 'image'))
  const galleryHeight = hasImageGallery ? 432 : 0
  const viewImageHeight = viewImageBatches * 116
  const hasNonImageArtifact = block.deliveries.length > 0
    ? block.deliveries.some(d => d.artifacts.some(a => a.kind !== 'image'))
    : block.artifacts.some(a => a.kind !== 'image')
  const artifactHeight = block.deliveries.some(delivery => delivery.generatedVideo || delivery.generatedScene) ? 320 : hasNonImageArtifact ? 68 : 0
  return Math.max(140, Math.min(4800, memberHeight + galleryHeight + viewImageHeight + artifactHeight))
}
const estimates = new WeakMap<PrototypeMessageBlock, number>()
function estimatedHeight(block: PrototypeMessageBlock) {
  const cached = estimates.get(block)
  if (cached !== undefined) return cached
  const height = blockEstimate(block)
  estimates.set(block, height)
  return height
}

function lowerBound(offsets: readonly number[], offset: number): number {
  let low = 0, high = Math.max(0, offsets.length - 1)
  while (low < high) { const mid = (low + high + 1) >>> 1; if (offsets[mid] <= offset) low = mid; else high = mid - 1 }
  return Math.min(low, Math.max(0, offsets.length - 2))
}

function sameVirtualRange(offsets: readonly number[], before: number, top: number, height: number): boolean {
  const overscan = overscanFor(height || 640)
  return lowerBound(offsets, before - overscan) === lowerBound(offsets, top - overscan)
    && lowerBound(offsets, before + height + overscan) === lowerBound(offsets, top + height + overscan)
}

/** One scroll owner for each actual message column; persisted history remains untouched. */
export function usePrototypeMessageViewport({ sessionId, composerScope = 'main', persistMemory = true, projection, visible, readOnly, virtualizeReadOnly = false, findActive = false, prepareForScroll = false, scrollControlsRef, onScrolledUpChange, historyWindow }: {
  sessionId: string | null; composerScope?: string; persistMemory?: boolean; projection: Pick<PrototypeMessageProjection, 'blocks' | 'blockByMessageId'>; visible: boolean; readOnly: boolean
  /** Read-only task transcripts have an explicit scroll owner; embedded readers may not. */
  virtualizeReadOnly?: boolean
  findActive?: boolean
  prepareForScroll?: boolean
  scrollControlsRef?: RefObject<PrototypeMessageScrollControls | null>; onScrolledUpChange?: (up: boolean) => void
  historyWindow?: TranscriptViewportHistory
}) {
  const { blocks, blockByMessageId } = projection
  const root = useRef<HTMLDivElement>(null)
  const memoryEnabled = !readOnly && persistMemory
  const visitedSessionsRef = useRef(new Set<string>())
  const memoryEntry = useMemo(
    () => (memoryEnabled && sessionId ? getOrCreateSessionViewMemory(composerScope, sessionId) : null),
    [composerScope, memoryEnabled, sessionId],
  )
  const measuredMap = useMemo(
    () => memoryEntry?.measured ?? new Map<string, number>(),
    [memoryEntry, readOnly, sessionId],
  )
  const measured = useRef(measuredMap)
  measured.current = measuredMap
  const elements = useRef(new Map<string, HTMLDivElement>())
  const presentation = useMemo(
    () => memoryEntry?.presentation ?? new Map<string, unknown>(),
    [memoryEntry, readOnly, sessionId],
  )
  const observer = useRef<ResizeObserver | null>(null)
  const latest = useRef(!readOnly)
  const reading = useRef<ReadingAnchor | null>(null)
  const programmedTop = useRef<number | null>(null)
  const observedTop = useRef(0)
  const smoothScroll = useRef(false)
  const smoothReturnOriginTop = useRef<number | null>(null)
  const smoothScrollToken = useRef(0)
  const smoothIdleTimer = useRef<number | undefined>(undefined)
  const finishSmoothScrollRef = useRef<(() => void) | null>(null)
  const pauseScrollEvents = useRef<(() => void) | null>(null)
  const selectionOwner = useRef(false)
  const revealEpoch = useRef(0)
  const capturedBaseOffset = useRef(0)
  const liveTop = useRef(0)
  const identity = useRef<string | null | undefined>(undefined)
  const lastWidth = useRef(0)
  const notified = useRef<boolean | null>(null)
  const change = useRef(onScrolledUpChange); change.current = onScrolledUpChange
  const [view, setView] = useState<View>({ top: 0, height: 0, width: 0, scrollUnderfilled: false })
  const mountedView = useRef(view)
  const [version, setVersion] = useState(0)
  const [pinned, setPinned] = useState<string | null>(null)
  const [requested, setRequested] = useState<string | null>(null)
  const [selectionRange, setSelectionRange] = useState<readonly [string, string] | null>(null)
  const [allSelected, setAllSelected] = useState(false)
  const [prepared, setPrepared] = useState<{ session: string | null; first: string; last: string }>()
  const [hasScroller, setHasScroller] = useState<boolean | null>(null)
  const priorOffsets = useRef<number[]>([])
  const offsets = useMemo(() => {
    const result = [0]
    for (const block of blocks) result.push(result[result.length - 1] + (measuredMap.get(block.id) ?? estimatedHeight(block)))
    if (priorOffsets.current.length === result.length && result.every((value, i) => value === priorOffsets.current[i])) return priorOffsets.current
    priorOffsets.current = result
    return result
  }, [blocks, measuredMap, version])
  const indexed = useRef<ReadonlyMap<string, number>>(new Map())
  const positions = useMemo(() => {
    if (indexed.current.size === blocks.length && blocks.every((block, index) => indexed.current.get(block.id) === index)) return indexed.current
    const result = new Map<string, number>()
    blocks.forEach((block, index) => result.set(block.id, index))
    indexed.current = result
    return result
  }, [blocks])
  const previousPositions = useRef<ReadonlyMap<string, number> | null>(null)
  const previousCacheSession = useRef<string | null | undefined>(undefined)
  const tailBlockIds = useRef(new Set<string>())
  const offWindowCacheOrder = useRef(new Set<string>())
  useLayoutEffect(() => {
    const evictBlockCache = (id: string) => {
      measured.current.delete(id)
      const prefix = JSON.stringify([id])
      for (const key of presentation.keys()) if (key.startsWith(prefix)) presentation.delete(key)
    }
    if (previousCacheSession.current !== sessionId) {
      previousCacheSession.current = sessionId
      previousPositions.current = null
      tailBlockIds.current.clear()
      offWindowCacheOrder.current.clear()
    }
    for (const id of positions.keys()) offWindowCacheOrder.current.delete(id)
    if (!historyWindow?.detached) {
      tailBlockIds.current = new Set(positions.keys())
    }
    const retainPagedBlocks = Boolean(historyWindow?.detached || historyWindow?.hasOlder)
    for (const id of previousPositions.current?.keys() ?? []) {
      if (positions.has(id)) continue
      if (!retainPagedBlocks) {
        evictBlockCache(id)
        continue
      }
      if (tailBlockIds.current.has(id)) continue
      offWindowCacheOrder.current.delete(id)
      offWindowCacheOrder.current.add(id)
    }
    while (offWindowCacheOrder.current.size > MAX_OFFWINDOW_CACHED_BLOCKS) {
      const oldest = offWindowCacheOrder.current.values().next().value
      if (oldest === undefined) break
      offWindowCacheOrder.current.delete(oldest)
      if (!positions.has(oldest) && !tailBlockIds.current.has(oldest)) evictBlockCache(oldest)
    }
    previousPositions.current = positions
  }, [historyWindow?.detached, historyWindow?.hasOlder, positions, presentation, sessionId])
  const state = useRef({ blocks, offsets, blockByMessageId, visible, sessionId })
  state.current = { blocks, offsets, blockByMessageId, visible, sessionId }
  const historyAccess = useRef(historyWindow)
  historyAccess.current = historyWindow
  const scroller = useCallback(() => root.current?.closest<HTMLElement>('[data-hbs-msgscroll]') ?? null, [])
  const baseOffset = useCallback((scroll: HTMLElement) => root.current ? root.current.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop : 0, [])
  const clearSmoothIdleTimer = useCallback(() => {
    if (smoothIdleTimer.current !== undefined) {
      window.clearTimeout(smoothIdleTimer.current)
      smoothIdleTimer.current = undefined
    }
  }, [])
  const armSmoothIdleTimer = useCallback((token: number) => {
    clearSmoothIdleTimer()
    smoothIdleTimer.current = window.setTimeout(() => {
      smoothIdleTimer.current = undefined
      if (smoothScroll.current && smoothScrollToken.current === token) {
        finishSmoothScrollRef.current?.()
      }
    }, SMOOTH_SCROLL_IDLE_MS)
  }, [clearSmoothIdleTimer])
  const report = useCallback((scroll: HTMLElement | null = scroller()) => {
    const detached = Boolean(historyAccess.current?.detached)
    if (!readOnly && !detached && !smoothScroll.current && scroll && scroll.clientHeight > 0
      && scroll.scrollHeight - scroll.clientHeight <= NON_SCROLLABLE_EPSILON_PX) {
      if (!latest.current) {
        latest.current = true
        reading.current = null
      }
    }
    const up = shouldShowScrollToBottom({
      detached,
      followingLatest: latest.current,
      smoothScrolling: smoothScroll.current,
      scroll,
      previouslyShown: notified.current === true,
    })
    if (notified.current !== up) { notified.current = up; change.current?.(up) }
  }, [readOnly, scroller])
  const updateReadingAnchor = useCallback((top: number) => {
    const current = state.current
    const index = lowerBound(current.offsets, top)
    const block = current.blocks[index]
    reading.current = block ? { id: block.id, messageId: block.messageIds[0], offset: top - current.offsets[index] } : null
  }, [])
  const capture = useCallback((scroll: HTMLElement, updateAnchor = false, base = baseOffset(scroll)) => {
    // A task's heading can precede the transcript within the same scroll owner.
    // Keep that negative offset so a live update does not scroll the heading away.
    capturedBaseOffset.current = base
    const top = scroll.scrollTop - base
    liveTop.current = top
    if (updateAnchor || !reading.current) updateReadingAnchor(top)
    const height = scroll.clientHeight, width = scroll.clientWidth
    const scrollUnderfilled = height > 0 && scroll.scrollHeight <= height + 160
    // Keep the normal overscan on both edges. A scroll within the same row
    // range only changes navigation's live coordinate.
    const previous = mountedView.current
    if (previous.height !== height || previous.width !== width || previous.scrollUnderfilled !== scrollUnderfilled
      || (!smoothScroll.current && previous.top !== top && !sameVirtualRange(state.current.offsets, previous.top, top, height))) {
      mountedView.current = { top, height, width, scrollUnderfilled }
      setView(mountedView.current)
    }
    report(scroll)
    return top
  }, [baseOffset, report, updateReadingAnchor])
  const position = useCallback((scroll: HTMLElement, top: number) => {
    const target = Math.max(0, Math.min(top, scroll.scrollHeight - scroll.clientHeight))
    if (Math.abs(scroll.scrollTop - target) < .5) {
      observedTop.current = scroll.scrollTop
      return
    }
    scroll.scrollTop = target
    programmedTop.current = scroll.scrollTop
    observedTop.current = scroll.scrollTop
  }, [])
  const beginSmoothScrollToBottom = useCallback((scroll: HTMLElement) => {
    const token = ++smoothScrollToken.current
    smoothScroll.current = true
    programmedTop.current = null
    armSmoothIdleTimer(token)
    const result: unknown = scroll.scrollTo({ top: scroll.scrollHeight, behavior: 'smooth' })
    if (result instanceof Promise) {
      void result.then(() => {
        if (smoothScroll.current && smoothScrollToken.current === token) {
          finishSmoothScrollRef.current?.()
        }
      }).catch(() => undefined)
    }
  }, [armSmoothIdleTimer])
  const scrollToLatest = useCallback(() => {
    revealEpoch.current += 1
    setRequested(null)
    const scroll = scroller()
    latest.current = true
    reading.current = null
    const reducedMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const canSmoothScroll = Boolean(scroll && typeof scroll.scrollTo === 'function' && !reducedMotion)
    if (historyAccess.current?.detached) {
      smoothScrollToken.current += 1
      clearSmoothIdleTimer()
      smoothScroll.current = false
      smoothReturnOriginTop.current = null
      flushSync(() => {
        historyAccess.current?.returnToLatest()
        setVersion(value => value + 1)
      })
      if (historyAccess.current?.detached) {
        report(scroll)
        return
      }
      if (scroll) {
        const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight)
        if (canSmoothScroll && maxTop > 1) {
          const clientHeight = scroll.clientHeight || 640
          const glideDistance = Math.min(LONG_SCROLL_GLIDE_MAX_PX, Math.max(LONG_SCROLL_GLIDE_MIN_PX, Math.round(clientHeight * 0.28)))
          position(scroll, Math.max(0, maxTop - glideDistance))
          beginSmoothScrollToBottom(scroll)
        } else {
          position(scroll, scroll.scrollHeight)
        }
        capture(scroll)
      }
      report(scroll)
      return
    }
    if (!scroll) {
      smoothScrollToken.current += 1
      clearSmoothIdleTimer()
      smoothScroll.current = false
      smoothReturnOriginTop.current = null
      report(null)
      return
    }
    const clientHeight = scroll.clientHeight || 640
    const currentBottomGap = scroll.scrollHeight - scroll.scrollTop - clientHeight
    if (!canSmoothScroll || currentBottomGap <= 1) {
      smoothScrollToken.current += 1
      clearSmoothIdleTimer()
      smoothScroll.current = false
      smoothReturnOriginTop.current = null
      flushSync(() => setVersion(value => value + 1))
      position(scroll, scroll.scrollHeight)
      capture(scroll)
      report(scroll)
      return
    }
    const effectiveOverscan = overscanFor(clientHeight)
    const contiguousRunway = clientHeight + effectiveOverscan * 2
    if (currentBottomGap <= contiguousRunway) {
      smoothReturnOriginTop.current = Math.max(0, scroll.scrollTop - baseOffset(scroll))
      smoothScroll.current = true
      flushSync(() => setVersion(value => value + 1))
      beginSmoothScrollToBottom(scroll)
      capture(scroll)
    } else {
      smoothScrollToken.current += 1
      clearSmoothIdleTimer()
      smoothReturnOriginTop.current = null
      smoothScroll.current = false
      flushSync(() => setVersion(value => value + 1))
      const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight)
      const glideDistance = Math.min(LONG_SCROLL_GLIDE_MAX_PX, Math.max(LONG_SCROLL_GLIDE_MIN_PX, Math.round(clientHeight * 0.28)))
      position(scroll, Math.max(0, maxTop - glideDistance))
      beginSmoothScrollToBottom(scroll)
      capture(scroll)
    }
    report(scroll)
  }, [baseOffset, beginSmoothScrollToBottom, capture, clearSmoothIdleTimer, position, report, scroller])

  const preserveReadingPosition = useCallback((scroll: HTMLElement) => {
    // Replacing a page cannot remove an active selection or a keyboard-focused
    // message control. Once selection/focus moves away the edge can be retried.
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && selection.anchorNode && root.current?.contains(selection.anchorNode)) return null
    const focused = document.activeElement?.closest('[data-hbs-message-block]')
    if (focused && root.current?.contains(focused)) return null
    const current = state.current
    const top = scroll.scrollTop - baseOffset(scroll)
    const index = lowerBound(current.offsets, top)
    const block = current.blocks[index]
    const topOfScroller = scroll.getBoundingClientRect().top
    const target = block && [...(elements.current.get(block.id)?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])]
      .find(node => node.getBoundingClientRect().bottom > topOfScroller)
    const messageId = target?.dataset.messageId ?? block?.messageIds[0]
    if (block) reading.current = { id: block.id, offset: top - current.offsets[index], messageId,
      ...(target ? { screenOffset: target.getBoundingClientRect().top - topOfScroller, pageAlignment: true } : {}) }
    return messageId ?? null
  }, [baseOffset])

  const requestHistory = useCallback((direction: 'older' | 'newer'): Promise<boolean> => {
    const scroll = scroller()
    const access = historyAccess.current
    if (!scroll || !access || (direction === 'older' ? !access.hasOlder : !access.hasNewer)) return Promise.resolve(false)
    const anchor = preserveReadingPosition(scroll)
    if (!anchor) return Promise.resolve(false)
    latest.current = false
    return access.loadEdge(direction, anchor, (messages) => {
      const now = preserveReadingPosition(scroll)
      if (!now || !messages.some(message => message.id === now)) return false
      historyAccess.current?.rememberAnchor(now)
      return true
    })
  }, [preserveReadingPosition, scroller])
  useLayoutEffect(() => {
    if (!scrollControlsRef) return
    const controls = { scrollToLatest }
    scrollControlsRef.current = controls
    return () => { if (scrollControlsRef.current === controls) scrollControlsRef.current = null }
  }, [scrollControlsRef, scrollToLatest])

  const precedingLayout = useRef<{ positions: typeof positions; offsets: typeof offsets; base: number } | undefined>(undefined)
  useLayoutEffect(() => {
    if (!visible) pauseScrollEvents.current?.()
  }, [visible])
  // Session entry starts at the latest message; returning to a previously visited
  // session restores its saved scroll anchor, measured heights, and disclosures.
  const unmountMemoryConfig = useRef({ composerScope, memoryEnabled })
  unmountMemoryConfig.current = { composerScope, memoryEnabled }
  useEffect(() => () => {
    const { composerScope: latestScope, memoryEnabled: latestMemoryEnabled } = unmountMemoryConfig.current
    const previousSessionId = identity.current
    if (latestMemoryEnabled && previousSessionId) {
      updateSessionViewMemory(latestScope, previousSessionId, {
        initializedViewport: true,
        followingLatest: latest.current,
        readingAnchor: reading.current,
        scrollTop: observedTop.current,
      })
      visitedSessionsRef.current.add(`${latestScope}\0${previousSessionId}`)
    }
    const storeState = useWorkbenchStore.getState()
    const persistedIds = new Set(storeState.sessions.map(session => session.id))
    for (const entry of visitedSessionsRef.current) {
      const sep = entry.indexOf('\0')
      const entryScope = sep >= 0 ? entry.slice(0, sep) : latestScope
      const sid = sep >= 0 ? entry.slice(sep + 1) : entry
      forgetEphemeralSessionViewOnUnmount(entryScope, sid, persistedIds.has(sid))
    }
    visitedSessionsRef.current.clear()
  }, [])

  useLayoutEffect(() => {
    const scroll = scroller()
    let sessionChanged = false
    if (identity.current !== sessionId) {
      const previousSessionId = identity.current
      if (memoryEnabled && previousSessionId) {
        updateSessionViewMemory(composerScope, previousSessionId, {
          initializedViewport: true,
          followingLatest: latest.current,
          readingAnchor: reading.current,
          scrollTop: observedTop.current,
        })
      }
      if (memoryEnabled && sessionId) visitedSessionsRef.current.add(`${composerScope}\0${sessionId}`)
      sessionChanged = true
      revealEpoch.current += 1
      identity.current = sessionId
      precedingLayout.current = undefined
      smoothScrollToken.current += 1; clearSmoothIdleTimer()
      smoothScroll.current = false; smoothReturnOriginTop.current = null; notified.current = null
      programmedTop.current = null
      if (memoryEntry?.initializedViewport) {
        latest.current = memoryEntry.followingLatest
        reading.current = memoryEntry.readingAnchor
        observedTop.current = memoryEntry.scrollTop
        const totalHeight = offsets[offsets.length - 1]
        liveTop.current = totalHeight !== undefined ? Math.max(0, Math.min(memoryEntry.scrollTop, totalHeight)) : memoryEntry.scrollTop
        // Force capture() to recompute the mounted virtual range for the restored coordinate.
        mountedView.current = { top: -1, height: 0, width: 0, scrollUnderfilled: false }
      } else {
        if (!memoryEntry) measured.current.clear()
        latest.current = !readOnly
        reading.current = null
        observedTop.current = scroll?.scrollTop ?? 0
        if (memoryEntry) {
          memoryEntry.initializedViewport = true
          memoryEntry.followingLatest = !readOnly
          memoryEntry.readingAnchor = null
        }
      }
      setPinned(null); setRequested(null); setSelectionRange(null); setAllSelected(false); setPrepared(undefined)
    }
    if (!scroll || !visible || typeof ResizeObserver === 'undefined') {
      precedingLayout.current = undefined
      if (sessionChanged) report(null)
      return
    }
    const anchor = reading.current
    const before = precedingLayout.current
    if (!latest.current && anchor && !anchor.pageAlignment && before && !smoothScroll.current) {
      const index = positions.get(anchor.id)
      const prior = before.positions.get(anchor.id)
      if (index !== undefined && prior !== undefined && offsets[index] === before.offsets[prior]
        && (anchor.screenOffset === undefined || offsets[index + 1] === before.offsets[prior + 1]) && capturedBaseOffset.current === before.base) {
        precedingLayout.current = { positions, offsets, base: before.base }
        report(scroll)
        return
      }
    }
    const base = baseOffset(scroll)
    precedingLayout.current = { positions, offsets, base }
    if (latest.current && !historyAccess.current?.detached && !smoothScroll.current) position(scroll, scroll.scrollHeight)
    else if (anchor && !smoothScroll.current) {
      const index = (anchor.messageId ? blockByMessageId.get(anchor.messageId) : undefined) ?? positions.get(anchor.id)
      const id = index === undefined ? anchor.id : state.current.blocks[index]?.id ?? anchor.id
      const target = anchor.screenOffset !== undefined && anchor.messageId ? [...(elements.current.get(id)?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(node => node.dataset.messageId === anchor.messageId) : undefined
      if (target && anchor.screenOffset !== undefined) {
        position(scroll, target.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - anchor.screenOffset)
        if (anchor.pageAlignment) updateReadingAnchor(scroll.scrollTop - base)
      }
      else if (index !== undefined) {
        const priorIndex = before?.positions.get(anchor.id)
        // A streaming suffix below the reader does not move this block.
        // Leave native scrolling alone until the anchor actually shifts.
        if (priorIndex === undefined || !before || before.base + before.offsets[priorIndex] !== base + offsets[index]) {
          position(scroll, base + offsets[index] + anchor.offset)
        }
      }
    }
    capture(scroll, false, base)
    if (memoryEntry) {
      memoryEntry.initializedViewport = true
      memoryEntry.followingLatest = latest.current
      memoryEntry.readingAnchor = reading.current
      memoryEntry.scrollTop = scroll.scrollTop
    }
  }, [baseOffset, blockByMessageId, capture, clearSmoothIdleTimer, composerScope, historyWindow?.detached, memoryEnabled, memoryEntry, offsets, position, positions, readOnly, report, scroller, sessionId, updateReadingAnchor, visible])

  useLayoutEffect(() => {
    const scroll = scroller(), element = root.current
    setHasScroller(Boolean(scroll))
    if (!scroll || !element) return
    let frame = 0
    let readingMotionTimer: number | undefined
    const endReadingMotion = () => {
      scroll.removeAttribute('data-hbs-reading-scroll')
      readingMotionTimer = undefined
    }
    let sample: ScrollSample | undefined
    const flushScroll = () => {
      frame = 0
      if (!state.current.visible) { sample = undefined; return }
      const epoch = revealEpoch.current
      const last = sample
      sample = undefined
      if (!last || last.epoch !== epoch) { capture(scroll); return }
      const top = capture(scroll, last.user && !smoothScroll.current)
      const anchor = reading.current
      if (memoryEntry) {
        memoryEntry.initializedViewport = true
        memoryEntry.followingLatest = latest.current
        memoryEntry.readingAnchor = anchor
        memoryEntry.scrollTop = scroll.scrollTop
      }
      if (anchor) historyAccess.current?.rememberAnchor(latest.current && !historyAccess.current?.detached ? null : anchor.messageId ?? anchor.id)
      if (readOnly || !sessionId) return
      const prefetchMargin = edgePrefetchMargin(scroll.clientHeight)
      const nearStart = top < prefetchMargin
      if (!historyAccess.current) {
        if (nearStart) void useWorkbenchStore.getState().loadOlderMessagesForSession(sessionId)
      } else if (last.user && !smoothScroll.current) {
        if (nearStart && !last.movedDown) void requestHistory('older')
        else if (last.movedDown) {
          const bottomGap = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop
          if (bottomGap < prefetchMargin) void requestHistory('newer')
          if (bottomGap < 96 && historyAccess.current.detached && !historyAccess.current.hasNewer
            && preserveReadingPosition(scroll)) scrollToLatest()
        }
      }
    }
    const schedule = () => { if (!frame && state.current.visible) frame = requestAnimationFrame(flushScroll) }
    const onScroll = () => {
      if (!state.current.visible) return
      const top = scroll.scrollTop, before = observedTop.current, epoch = revealEpoch.current
      liveTop.current = top - capturedBaseOffset.current
      if (smoothScroll.current) armSmoothIdleTimer(smoothScrollToken.current)
      const programmed = programmedTop.current !== null && Math.abs(programmedTop.current - top) < 1
      let user = !programmed && !smoothScroll.current && top !== before
      const movedDown = top > before
      if (user) {
        // Classify a tail clamp against geometry at the time of the sample.
        // Layout changes before the next frame cannot change the user's intent.
        if (top < before && latest.current) {
          const maximumTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight)
          if (maximumTop <= NON_SCROLLABLE_EPSILON_PX || (before > maximumTop && Math.abs(top - maximumTop) <= TAIL_CLAMP_TOLERANCE_PX)) user = false
          else latest.current = false
        } else if (movedDown) latest.current = !historyAccess.current?.detached && nearBottom(scroll)
        // A page may commit before the frame. Record the reading position in
        // the last captured layout, without repeating a DOM geometry capture.
        if (user) {
          updateReadingAnchor(top - capturedBaseOffset.current)
          if (readingMotionTimer === undefined) scroll.setAttribute('data-hbs-reading-scroll', '')
          else window.clearTimeout(readingMotionTimer)
          readingMotionTimer = window.setTimeout(endReadingMotion, READING_MOTION_IDLE_MS)
        }
      }
      programmedTop.current = null
      observedTop.current = top
      if (user || sample?.epoch !== epoch) sample = { movedDown, user, epoch }
      schedule()
    }
    const observe = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      if (!state.current.visible) return
      let changed = false
      let deltaAboveAnchor = 0
      const current = state.current
      const anchor = reading.current
      const anchorIndex = anchor
        ? ((anchor.messageId ? current.blockByMessageId.get(anchor.messageId) : undefined)
          ?? current.blocks.findIndex(candidate => candidate.id === anchor.id))
        : -1
      for (const entry of entries) {
        const node = entry.target as HTMLElement
        const id = node.dataset.hbsMessageBlock
        if (id) {
          const height = entry.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height
          const previousHeight = measured.current.get(id)
          if (height > 0 && Math.abs((previousHeight ?? -1) - height) > .5) {
            const blockIdx = anchorIndex > 0 ? current.blocks.findIndex(candidate => candidate.id === id) : -1
            const effectivePrev = previousHeight ?? (blockIdx >= 0 ? current.offsets[blockIdx + 1] - current.offsets[blockIdx] : height)
            measured.current.set(id, height)
            changed = true
            if (blockIdx >= 0 && blockIdx < anchorIndex) {
              deltaAboveAnchor += height - effectivePrev
            }
          }
        }
      }
      if (scroll.clientWidth > 0 && lastWidth.current !== scroll.clientWidth) {
        lastWidth.current = scroll.clientWidth
        // Offscreen height estimates must not carry a different wrapping width.
        const mounted = new Set(elements.current.keys())
        for (const id of measured.current.keys()) if (!mounted.has(id)) measured.current.delete(id)
        changed = true
      }
      if (changed) setVersion(value => value + 1)
      const resizedScroller = entries.some(entry => entry.target === scroll)
      if (latest.current && !historyAccess.current?.detached && !smoothScroll.current) position(scroll, scroll.scrollHeight)
      else if (deltaAboveAnchor !== 0 && anchor && anchor.screenOffset === undefined && anchorIndex >= 0 && !smoothScroll.current) {
        position(scroll, scroll.scrollTop + deltaAboveAnchor)
      }
      // ResizeObserver already reported the row sizes. A growing suffix does
      // not require a second geometry read on the next animation frame.
      if (resizedScroller || readOnly) {
        report(scroll)
        schedule()
      } else if (latest.current || deltaAboveAnchor !== 0) capture(scroll, false, capturedBaseOffset.current)
      else report(scroll)
    })
    observer.current = observe
    observe?.observe(scroll); observe?.observe(element)
    for (const node of elements.current.values()) observe?.observe(node)
    scroll.addEventListener('scroll', onScroll, { passive: true })
    const endSmoothScroll = () => {
      if (!smoothScroll.current) return
      smoothScrollToken.current += 1
      clearSmoothIdleTimer()
      sample = undefined
      smoothScroll.current = false
      smoothReturnOriginTop.current = null
      latest.current = true
      position(scroll, scroll.scrollHeight)
      capture(scroll)
      setVersion(value => value + 1)
    }
    const interruptSmoothScroll = () => {
      if (!smoothScroll.current) return
      smoothScrollToken.current += 1
      clearSmoothIdleTimer()
      sample = undefined
      smoothScroll.current = false
      smoothReturnOriginTop.current = null
      scroll.scrollTo({ top: scroll.scrollTop, behavior: 'auto' })
      latest.current = nearBottom(scroll)
      capture(scroll, true)
      setVersion(value => value + 1)
    }
    const onWheel = (event: WheelEvent) => {
      interruptSmoothScroll()
      if (!state.current.visible || readOnly || !sessionId || event.deltaY >= 0 || smoothScroll.current) return
      const top = scroll.scrollTop - capturedBaseOffset.current
      const prefetchMargin = edgePrefetchMargin(scroll.clientHeight)
      if (scroll.scrollTop > 2 || top >= prefetchMargin) return
      if (!historyAccess.current) {
        void useWorkbenchStore.getState().loadOlderMessagesForSession(sessionId)
      } else if (historyAccess.current.hasOlder) {
        if (historyAccess.current.detached || scroll.scrollHeight > scroll.clientHeight + NON_SCROLLABLE_EPSILON_PX) {
          void requestHistory('older')
        } else {
          void useWorkbenchStore.getState().loadOlderMessagesForSession(sessionId)
        }
      }
    }
    finishSmoothScrollRef.current = endSmoothScroll
    scroll.addEventListener('scrollend', endSmoothScroll)
    scroll.addEventListener('wheel', onWheel, { passive: true })
    scroll.addEventListener('touchstart', interruptSmoothScroll, { passive: true })
    scroll.addEventListener('pointerdown', interruptSmoothScroll, { capture: true, passive: true })
    const interruptSmoothKeyboard = (event: KeyboardEvent) => {
      if (!state.current.visible) return
      if (event.isComposing || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return
      if (event.target instanceof Element && event.target.closest('textarea,input,[contenteditable="true"]')) return
      if (selectionOwner.current || scroll.contains(document.activeElement) || event.target instanceof Node && scroll.contains(event.target)) interruptSmoothScroll()
    }
    document.addEventListener('keydown', interruptSmoothKeyboard)
    const selection = () => {
      if (!state.current.visible) return
      const selected = window.getSelection()
      if (!selected || selected.isCollapsed || selected.rangeCount === 0) { setSelectionRange(null); setAllSelected(false); return }
      const range = selected.getRangeAt(0)
      const blockOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-hbs-message-block]')
      const first = blockOf(range.startContainer), last = blockOf(range.endContainer)
      if (!first || !last || !element.contains(first) || !element.contains(last)) return
      const start = first.dataset.hbsMessageBlock!, end = last.dataset.hbsMessageBlock!
      setSelectionRange(previous => previous?.[0] === start && previous[1] === end ? previous : [start, end])
    }
    const pointer = (event: PointerEvent) => {
      if (!state.current.visible) { selectionOwner.current = false; return }
      selectionOwner.current = event.target instanceof Node && element.contains(event.target)
      const node = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-hbs-message-block]') : null
      if (node && element.contains(node)) setPinned(node.dataset.hbsMessageBlock ?? null)
      else if (event.target instanceof Element && event.target.closest('textarea,input,[contenteditable="true"]')) setPinned(null)
    }
    const focus = (event: FocusEvent) => {
      const node = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-hbs-message-block]') : null
      if (node && element.contains(node)) setPinned(node.dataset.hbsMessageBlock ?? null)
    }
    const selectAll = (event: KeyboardEvent) => {
      if (!state.current.visible) return
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'a' || event.altKey) return
      if (event.target instanceof Element && event.target.closest('textarea,input,[contenteditable="true"]')) return
      const selected = window.getSelection()
      if (!selectionOwner.current && !element.contains(document.activeElement) && !(selected?.anchorNode && element.contains(selected.anchorNode))) return
      event.preventDefault()
      flushSync(() => setAllSelected(true))
      const range = document.createRange(); range.selectNodeContents(element)
      selected?.removeAllRanges(); selected?.addRange(range)
    }
    document.addEventListener('selectionchange', selection)
    document.addEventListener('pointerdown', pointer)
    document.addEventListener('focusin', focus)
    document.addEventListener('keydown', selectAll)
    window.addEventListener('resize', schedule)
    if (state.current.visible) capture(scroll)
    const pause = () => {
      sample = undefined
      selectionOwner.current = false
      smoothScrollToken.current += 1
      clearSmoothIdleTimer()
      smoothScroll.current = false
      smoothReturnOriginTop.current = null
      window.clearTimeout(readingMotionTimer)
      endReadingMotion()
      cancelAnimationFrame(frame)
      frame = 0
    }
    pauseScrollEvents.current = pause
    return () => {
      pause()
      pauseScrollEvents.current = null
      finishSmoothScrollRef.current = null
      observe?.disconnect(); observer.current = null; scroll.removeEventListener('scroll', onScroll); scroll.removeEventListener('scrollend', endSmoothScroll); scroll.removeEventListener('wheel', onWheel); scroll.removeEventListener('touchstart', interruptSmoothScroll); scroll.removeEventListener('pointerdown', interruptSmoothScroll, true); document.removeEventListener('keydown', interruptSmoothKeyboard); document.removeEventListener('selectionchange', selection); document.removeEventListener('pointerdown', pointer); document.removeEventListener('focusin', focus); document.removeEventListener('keydown', selectAll); window.removeEventListener('resize', schedule)
    }
  }, [armSmoothIdleTimer, capture, clearSmoothIdleTimer, memoryEntry, position, preserveReadingPosition, readOnly, report, requestHistory, scrollToLatest, scroller, sessionId, updateReadingAnchor])

  // The first commit must already be bounded, before native geometry is available.
  // Archive/ledger readers can embed this stream without a conversation scroller.
  const virtual = typeof ResizeObserver !== 'undefined' && (!readOnly || virtualizeReadOnly) && hasScroller !== false && !allSelected && !findActive
  const viewportHeight = view.height || 640
  const effectiveOverscan = overscanFor(viewportHeight)
  let start = virtual ? lowerBound(offsets, Math.max(0, liveTop.current - effectiveOverscan)) : 0
  let end = virtual ? Math.min(blocks.length, lowerBound(offsets, liveTop.current + viewportHeight + effectiveOverscan) + 1) : blocks.length
  if (virtual && latest.current && !historyWindow?.detached) {
    const tailStart = lowerBound(offsets, Math.max(0, offsets[offsets.length - 1] - viewportHeight - effectiveOverscan))
    end = blocks.length
    if (smoothScroll.current && smoothReturnOriginTop.current !== null) {
      const originStart = lowerBound(offsets, Math.max(0, smoothReturnOriginTop.current - effectiveOverscan))
      start = Math.min(originStart, tailStart)
    } else {
      start = tailStart
    }
  }
  // The compositor can scroll for more than a second between main frames.
  // Prepare adjacent rows in idle batches, without delaying the first paint or a jump.
  const canPrepare = prepareForScroll && virtual && hasScroller && start < end && !smoothScroll.current
  let nextFirst: string | undefined, nextLast: string | undefined
  if (canPrepare) {
    const runway = 2 * viewportHeight
    const firstLimit = Math.max(start - 8, lowerBound(offsets, offsets[start] - runway))
    const lastLimit = Math.min(end + 8, lowerBound(offsets, offsets[end] + runway) + 1)
    if (prepared?.session === sessionId) {
      const first = positions.get(prepared.first), last = positions.get(prepared.last)
      if (first !== undefined && last !== undefined && first < end && last >= start) {
        start = Math.min(start, Math.max(first, firstLimit))
        end = Math.max(end, Math.min(last + 1, lastLimit))
      }
    }
    if (visible && (start > firstLimit || end < lastLimit)) {
      nextFirst = blocks[Math.max(firstLimit, start - 4)].id
      nextLast = blocks[Math.min(lastLimit, end + 4) - 1].id
    }
  }
  useEffect(() => {
    if (nextFirst === undefined || nextLast === undefined || typeof window.requestIdleCallback !== 'function') return
    const handle = window.requestIdleCallback(() => setPrepared({ session: sessionId, first: nextFirst, last: nextLast }))
    return () => window.cancelIdleCallback(handle)
  }, [nextFirst, nextLast, sessionId])
  if (selectionRange) {
    const first = positions.get(selectionRange[0]), last = positions.get(selectionRange[1])
    if (first !== undefined && last !== undefined) { start = Math.min(start, first, last); end = Math.max(end, first + 1, last + 1) }
  }
  const retained = new Set<number>()
  const pinnedIndex = pinned ? positions.get(pinned) : undefined
  if (pinnedIndex !== undefined) retained.add(pinnedIndex)
  const requestedIndex = requested ? positions.get(requested) : undefined
  if (requestedIndex !== undefined) retained.add(requestedIndex)
  const focused = typeof document !== 'undefined' ? document.activeElement?.closest<HTMLElement>('[data-hbs-message-block]') : null
  if (focused && root.current?.contains(focused)) { const index = positions.get(focused.dataset.hbsMessageBlock!); if (index !== undefined) retained.add(index) }
  for (let index = start; index < end; index++) retained.add(index)
  const indexes = [...retained].sort((left, right) => left - right)
  const indexSignature = allSelected ? 'all' : indexes.join(',')
  useLayoutEffect(() => {
    if (allSelected || elements.current.size > 64) return
    const scroll = scroller()
    if (!scroll || !visible || typeof ResizeObserver === 'undefined') return
    const anchor = reading.current
    const anchorIndex = anchor
      ? ((anchor.messageId ? blockByMessageId.get(anchor.messageId) : undefined) ?? positions.get(anchor.id))
      : undefined
    let changed = false
    let deltaAboveAnchor = 0
    for (const [id, node] of elements.current) {
      if (measured.current.has(id)) continue
      const height = node.getBoundingClientRect().height
      if (height > 0) {
        const idx = positions.get(id)
        const previousHeight = idx !== undefined ? offsets[idx + 1] - offsets[idx] : height
        measured.current.set(id, height)
        if (Math.abs(height - previousHeight) > 0.5) {
          changed = true
          if (idx !== undefined && anchorIndex !== undefined && idx < anchorIndex) {
            deltaAboveAnchor += height - previousHeight
          }
        }
      }
    }
    if (!changed) return
    if (latest.current && !historyAccess.current?.detached && !smoothScroll.current) {
      position(scroll, scroll.scrollHeight)
    } else if (deltaAboveAnchor !== 0 && anchor && anchor.screenOffset === undefined && anchorIndex !== undefined && !smoothScroll.current) {
      position(scroll, scroll.scrollTop + deltaAboveAnchor)
    }
    setVersion(value => value + 1)
  }, [allSelected, blockByMessageId, indexSignature, offsets, position, positions, scroller, visible])
  const mount = useCallback((id: string, element: HTMLDivElement | null) => {
    const previous = elements.current.get(id)
    if (previous === element) return
    if (previous) observer.current?.unobserve(previous)
    if (element) { elements.current.set(id, element); observer.current?.observe(element) }
    else elements.current.delete(id)
  }, [])
  const reveal = useCallback(async (messageId: string): Promise<HTMLElement | null> => {
    const scroll = scroller(), index = state.current.blockByMessageId.get(messageId)
    if (!scroll || index === undefined) return null
    const generation = ++revealEpoch.current, sourceSession = state.current.sessionId
    smoothScrollToken.current += 1
    clearSmoothIdleTimer()
    latest.current = false
    smoothScroll.current = false
    smoothReturnOriginTop.current = null
    const block = state.current.blocks[index]
    setRequested(block.id)
    reading.current = { id: block.id, offset: -20 }
    position(scroll, baseOffset(scroll) + state.current.offsets[index] - 20)
    capture(scroll)
    await nextFrame()
    await nextFrame()
    if (generation !== revealEpoch.current || sourceSession !== state.current.sessionId || !state.current.visible) return null
    const find = () => [...(elements.current.get(block.id)?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(node => node.dataset.messageId === messageId) ?? null
    const target = find()
    if (target) {
      const blockTop = elements.current.get(block.id)?.getBoundingClientRect().top ?? target.getBoundingClientRect().top
      reading.current = { id: block.id, offset: target.getBoundingClientRect().top - blockTop - 20, messageId, screenOffset: 20 }
      position(scroll, target.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 20)
      capture(scroll)
    }
    await nextFrame()
    if (generation === revealEpoch.current) setRequested(null)
    return target
  }, [baseOffset, capture, position, scroller])
  const messageOffset = useCallback((messageId: string) => { const index = state.current.blockByMessageId.get(messageId); return index === undefined ? undefined : state.current.offsets[index] }, [])
  const totalHeight = offsets[blocks.length] ?? 0
  const underfilled = Boolean(visible && !readOnly && view.height > 0 && view.scrollUnderfilled && totalHeight <= view.height + 160)
  return { root, indexes, offsets, mount, reveal, messageOffset, requestHistory, presentation, version, underfilled, windowLongReplies: virtual && selectionRange === null, get top() { return liveTop.current } }
}
