// SPDX-License-Identifier: MPL-2.0

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { CHAT_CONTEXT_RESET_METADATA_KEY, readChatContextReset } from '@shared/chat/chatContextReset'
import {
  buildCapsuleNavigationItems,
  extractCompactionHeadline,
  formatCapsuleTimeRangeLabel,
  formatNavigationClockTime,
  formatNavigationShortClock,
  mergeSessionNavigationTurns,
  summarizePromptText,
  summarizeReplyText,
  type CapsuleNavigationItem,
  type SessionNavigationTurnOutline,
} from '@shared/chat/sessionNavigationOutline'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { normalizeContextCompactionFold } from '@shared/providers/messageMetadata'
import { normalizeProjectMemoryState } from '@shared/workspace/projectMemory'
import { isSupersededReplyMember } from '@/features/chat/activity/chatReplyTimeline'
import { useSessionNavigationOutline } from '@/features/chat/history/sessionNavigationOutlineStore'
import {
  useChatNavigationRailPreferences,
  type ChatNavigationRailStyle,
} from '@/features/content/navigationRailPreferences'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { usePrototypeUi } from '../shell/PrototypeUi'
import {
  MessageNavigationTemplate,
  type MessageNavigationTemplateValues,
} from '../templates/MessageNavigationTemplate'
import type { PrototypeMessageBlock } from './prototypeMessageProjection'
import type { usePrototypeMessageViewport } from './usePrototypeMessageViewport'

export const PrototypeMessageJumpContext = createContext<((id: string) => void) | null>(null)
export const usePrototypeMessageJump = () => useContext(PrototypeMessageJumpContext)

type Rail = {
  outer: number
  maxW: number
  y: number
  ct: number
  act: number
  style: ChatNavigationRailStyle
  ticks: readonly SessionNavigationTurnOutline[]
}

const FISHEYE_TICK_STEP = 9
const FISHEYE_BASE_WIDTH = 9
const FISHEYE_PEAK_WIDTH = 20
const FISHEYE_RADIUS = 4.2
const RAIL_PADDING = 8
const UNWINDOWED_TICK_LIMIT = 120
const WINDOW_OVERSCAN = 10

const fisheyeRailHeight = (rail: Rail) =>
  Math.min(
    rail.ticks.length * FISHEYE_TICK_STEP + RAIL_PADDING * 2,
    Math.max(FISHEYE_TICK_STEP, Math.min(640, rail.ct - 48)),
  )
const fisheyeTickCenter = (index: number) => RAIL_PADDING + (index + 0.5) * FISHEYE_TICK_STEP

function isCompactionOnlyMember(message: ChatMessage): boolean {
  if (message.content.trim() || message.thinking?.trim() || message.toolCalls?.length || message.isComplete === false) {
    return false
  }
  if (message.meta?.turnError || message.meta?.providerIncomplete) return false
  if (normalizeProjectMemoryState(message.meta?.projectMemory)?.status === 'unavailable') return false
  const hasCompactionMeta = Boolean(message.meta?.contextCompactionFold || message.meta?.contextCompactionFolds)
  const segments = message.segments ?? []
  const hasOnlyCompactionSegments = segments.length > 0 && segments.every(segment => segment.type === 'context-compaction')
  return hasCompactionMeta || hasOnlyCompactionSegments
}

function readMessageCompactionBoundary(message: ChatMessage): {
  boundary: boolean
  headline?: string
} {
  let boundary = Boolean(readChatContextReset(message.meta?.[CHAT_CONTEXT_RESET_METADATA_KEY]))
  let headline: string | undefined
  const foldCandidates = [
    message.meta?.contextCompactionFold,
    ...(Array.isArray(message.meta?.contextCompactionFolds) ? message.meta.contextCompactionFolds : []),
    ...(message.segments ?? []).flatMap(seg => seg.type === 'context-compaction' ? [seg.fold] : []),
  ]
  for (const raw of foldCandidates) {
    const fold = normalizeContextCompactionFold(raw)
    if (!fold) continue
    boundary = true
    const extracted = extractCompactionHeadline(fold.summary ?? '')
    if (extracted) headline = extracted
  }
  return { boundary, ...(headline ? { headline } : {}) }
}

function summarizeReplyBlock(
  row: PrototypeMessageBlock & { block: Extract<PrototypeMessageBlock['block'], { kind: 'reply' }> },
  uiText: ReturnType<typeof usePrototypeText>,
): {
  replyMessageId?: string
  replyExcerpt: string
  endTimestamp: number
  compactionBoundaryAfter?: boolean
  compactionHeadline?: string
} | null {
  const members = row.block.members
  let compactionBoundaryAfter = false
  let compactionHeadline: string | undefined
  for (const member of members) {
    const info = readMessageCompactionBoundary(member)
    if (info.boundary) compactionBoundaryAfter = true
    if (info.headline) compactionHeadline = info.headline
  }
  const activeMembers = members.filter((_, index) => !isSupersededReplyMember(members, index))
  if (!activeMembers.length) {
    return compactionBoundaryAfter
      ? {
          replyExcerpt: '',
          endTimestamp: row.last.timestamp,
          compactionBoundaryAfter: true,
          ...(compactionHeadline ? { compactionHeadline } : {}),
        }
      : null
  }
  const hasBodyArtifacts = row.artifacts.length > 0
    || row.deliveries.length > 0
    || (row.uiDeliveries?.length ?? 0) > 0
    || (row.editedFiles?.length ?? 0) > 0
    || row.sources.length > 0
  if (!hasBodyArtifacts && activeMembers.every(isCompactionOnlyMember)) {
    return compactionBoundaryAfter
      ? {
          replyExcerpt: '',
          endTimestamp: row.last.timestamp,
          compactionBoundaryAfter: true,
          ...(compactionHeadline ? { compactionHeadline } : {}),
        }
      : null
  }
  const rawText = activeMembers.find(member => member.content.trim())?.content
    ?? members.find(member => member.content.trim())?.content
    ?? ''
  const editedCount = row.editedFiles?.length ?? 0
  const toolCount = activeMembers.reduce((count, member) => count + (member.toolCalls?.length ?? 0), 0)
  const replyExcerpt = summarizeReplyText(rawText)
    || (editedCount > 0
      ? uiText('已编辑 {{count}} 个文件', { count: editedCount })
      : row.artifacts.length || row.deliveries.length || row.uiDeliveries?.length
        ? uiText('产出物回复')
        : activeMembers.some(member => member.isComplete === false)
          ? uiText('正在回复…')
          : toolCount > 0
            ? uiText('含 {{count}} 次工具调用', { count: toolCount })
            : '')
  return {
    replyMessageId: row.last.id,
    replyExcerpt,
    endTimestamp: row.last.timestamp,
    ...(compactionBoundaryAfter ? { compactionBoundaryAfter: true } : {}),
    ...(compactionHeadline ? { compactionHeadline } : {}),
  }
}

function navigationHead(row: PrototypeMessageBlock, uiText: ReturnType<typeof usePrototypeText>): SessionNavigationTurnOutline | null {
  if (row.block.kind === 'user') {
    const message = row.block.message
    const boundary = readMessageCompactionBoundary(message)
    return {
      id: row.id,
      timestamp: message.timestamp,
      endTimestamp: message.timestamp,
      promptExcerpt: summarizePromptText(message.content, uiText('附件与引用')),
      replyExcerpt: summarizeReplyText(row.summary),
      ...(boundary.boundary ? { compactionBoundaryAfter: true } : {}),
      ...(boundary.headline ? { compactionHeadline: boundary.headline } : {}),
    }
  }
  if (row.block.kind === 'voice-call') {
    const firstMessage = row.block.messages[0]
    const lastMessage = row.block.messages[row.block.messages.length - 1]
    const userPrompt = row.block.turns.find(entry => entry.userMessage?.content.trim())?.userMessage?.content ?? ''
    const replyText = row.block.turns
      .flatMap(entry => entry.assistantMessages)
      .find(member => member.content.trim())?.content ?? ''
    let compactionBoundaryAfter = false
    let compactionHeadline: string | undefined
    for (const member of row.block.messages) {
      const info = readMessageCompactionBoundary(member)
      if (info.boundary) compactionBoundaryAfter = true
      if (info.headline) compactionHeadline = info.headline
    }
    return {
      id: firstMessage?.id ?? row.id,
      timestamp: row.block.callStartedAt,
      endTimestamp: lastMessage?.timestamp ?? row.block.callStartedAt,
      promptExcerpt: summarizePromptText(userPrompt, uiText('实时语音通话')),
      replyExcerpt: summarizeReplyText(replyText || row.summary),
      kind: 'voice',
      ...(compactionBoundaryAfter ? { compactionBoundaryAfter: true } : {}),
      ...(compactionHeadline ? { compactionHeadline } : {}),
    }
  }
  return null
}

function projectBlocksToNavigationTurns(
  blocks: readonly PrototypeMessageBlock[],
  hasMoreHistory: boolean,
  cache: { heads: WeakMap<PrototypeMessageBlock, SessionNavigationTurnOutline>; replies: WeakMap<PrototypeMessageBlock, ReturnType<typeof summarizeReplyBlock>> },
  uiText: ReturnType<typeof usePrototypeText>,
): readonly SessionNavigationTurnOutline[] {
  const result: SessionNavigationTurnOutline[] = []
  for (const row of blocks) {
    if (row.block.kind === 'user' || row.block.kind === 'voice-call') {
      let head = cache.heads.get(row)
      if (!head) {
        head = navigationHead(row, uiText) ?? undefined
        if (head) cache.heads.set(row, head)
      }
      if (head) result.push(head)
      continue
    }
    if (row.block.kind === 'reply') {
      let summary = cache.replies.get(row)
      if (summary === undefined) {
        summary = summarizeReplyBlock(
          row as PrototypeMessageBlock & { block: Extract<PrototypeMessageBlock['block'], { kind: 'reply' }> },
          uiText,
        )
        cache.replies.set(row, summary)
      }
      if (!summary) continue
      const previous = result.at(-1)
      if (previous && previous.kind !== 'voice' && !previous.orphanReply) {
        result[result.length - 1] = {
          ...previous,
          ...(summary.replyMessageId ? { replyMessageId: summary.replyMessageId } : {}),
          replyExcerpt: summary.replyExcerpt || previous.replyExcerpt,
          endTimestamp: Math.max(previous.endTimestamp, summary.endTimestamp),
          ...(previous.compactionBoundaryAfter || summary.compactionBoundaryAfter
            ? { compactionBoundaryAfter: true }
            : {}),
          ...(summary.compactionHeadline ?? previous.compactionHeadline
            ? { compactionHeadline: summary.compactionHeadline ?? previous.compactionHeadline }
            : {}),
        }
      } else if (summary.replyMessageId) {
        result.push({
          id: row.id,
          replyMessageId: summary.replyMessageId,
          timestamp: row.block.members[0]?.timestamp ?? summary.endTimestamp,
          endTimestamp: summary.endTimestamp,
          promptExcerpt: summary.replyExcerpt || uiText('助手回复'),
          replyExcerpt: '',
          ...(hasMoreHistory && result.length === 0 ? { orphanReply: true } : {}),
          ...(summary.compactionBoundaryAfter ? { compactionBoundaryAfter: true } : {}),
          ...(summary.compactionHeadline ? { compactionHeadline: summary.compactionHeadline } : {}),
        })
      }
    }
  }
  return result
}

function findActiveTurnIndex(
  turns: readonly SessionNavigationTurnOutline[],
  viewport: ReturnType<typeof usePrototypeMessageViewport>,
): number {
  if (turns.length === 0) return 0
  const offsetOf = (turn: SessionNavigationTurnOutline): number | undefined =>
    viewport.messageOffset(turn.id)
    ?? (turn.replyMessageId ? viewport.messageOffset(turn.replyMessageId) : undefined)

  let firstLoaded = -1
  for (let i = 0; i < turns.length; i += 1) {
    if (offsetOf(turns[i]!) !== undefined) {
      firstLoaded = i
      break
    }
  }
  if (firstLoaded < 0) return turns.length - 1

  let low = firstLoaded
  let high = turns.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const offset = offsetOf(turns[middle]!)
    if ((offset ?? Infinity) <= viewport.top + 24) low = middle + 1
    else high = middle
  }
  return Math.max(firstLoaded, low - 1)
}

export function usePrototypeMessageNavigation({
  anchor,
  sessionId,
  visible,
  readOnly,
  compact,
  blocks,
  viewport,
  seekMessage,
  hasOlderPage,
}: {
  anchor: RefObject<HTMLSpanElement | null>
  sessionId: string | null
  visible: boolean
  readOnly: boolean
  compact: boolean
  blocks: readonly PrototypeMessageBlock[]
  viewport: ReturnType<typeof usePrototypeMessageViewport>
  seekMessage?: (id: string) => Promise<boolean>
  hasOlderPage?: boolean
}) {
  const uiText = usePrototypeText()
  const currentText = useRef(uiText)
  currentText.current = uiText
  const preferences = useChatNavigationRailPreferences()
  const { notify } = usePrototypeUi()
  const cardDomId = useId()

  const [rail, setRail] = useState<Rail | null>(null)
  const previous = useRef<Rail | null>(null)
  const [railVis, setRailVis] = useState(false)
  const [railIdx, setRailIdx] = useState<number | null>(null)
  const [capsuleSlotIdx, setCapsuleSlotIdx] = useState<number | null>(null)
  const [pinnedCapsuleId, setPinnedCapsuleId] = useState<string | null>(null)
  const [railTop, setRailTop] = useState(0)
  const [cardHeight, setCardHeight] = useState<number | null>(null)

  const box = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const capsuleListRef = useRef<HTMLDivElement>(null)
  const pointerY = useRef<number | null>(null)
  const pointerFrame = useRef(0)
  const focusWithin = useRef(false)
  const cardHovered = useRef(false)
  const scrollPosition = useRef(0)
  const previousLayout = useRef<{
    sessionId: string | null
    style: ChatNavigationRailStyle
    ticks: readonly SessionNavigationTurnOutline[]
    activeId?: string
  } | null>(null)
  const loadingOlder = useRef<string | null>(null)
  const offTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flash = useRef<{ element: HTMLElement; timer: ReturnType<typeof setTimeout> } | null>(null)
  const epoch = useRef(0)

  const history = useWorkbenchStore(state =>
    visible && !readOnly && sessionId ? state.messageHistoryBySession[sessionId] : undefined,
  )
  const persistedTurns = useSessionNavigationOutline({
    sessionId,
    enabled: visible && !readOnly,
    historyRevision: history?.historyRevision,
    hasMoreHistory: history?.hasMore,
  })
  const hasMoreHistory = hasOlderPage ?? history?.hasMore ?? false
  const hasUnaccountedOlderHistory = hasMoreHistory && persistedTurns.length === 0

  const rmo = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const scroller = useCallback(
    () => anchor.current?.closest<HTMLElement>('[data-hbs-msgscroll]') ?? null,
    [anchor],
  )
  const reveal = viewport.reveal

  const cache = useMemo(() => ({ heads: new WeakMap(), replies: new WeakMap() }), [uiText])
  const previousLive = useRef<readonly SessionNavigationTurnOutline[]>([])
  const liveTurns = useMemo(() => {
    const next = projectBlocksToNavigationTurns(blocks, hasMoreHistory, cache, uiText)
    const last = previousLive.current
    // Appended text often leaves the navigation excerpts and all boundaries intact.
    if (next.length === last.length && next.every((turn, index) => {
      const old = last[index]!
      return turn.id === old.id && turn.replyMessageId === old.replyMessageId && turn.kind === old.kind
        && turn.timestamp === old.timestamp && turn.endTimestamp === old.endTimestamp
        && turn.promptExcerpt === old.promptExcerpt && turn.replyExcerpt === old.replyExcerpt
        && turn.compactionBoundaryAfter === old.compactionBoundaryAfter && turn.compactionHeadline === old.compactionHeadline
        && turn.orphanReply === old.orphanReply
    })) return last
    previousLive.current = next
    return next
  }, [blocks, hasMoreHistory, cache, uiText])
  const turns = useMemo(
    () => mergeSessionNavigationTurns({
      persistedTurns,
      liveTurns,
      hasMoreHistory,
    }),
    [hasMoreHistory, liveTurns, persistedTurns],
  )
  const currentTurns = useRef(turns)
  currentTurns.current = turns

  const clearHoverCard = useCallback(() => {
    pointerY.current = null
    cardHovered.current = false
    setRailIdx(null)
    setCapsuleSlotIdx(null)
    setPinnedCapsuleId(null)
  }, [])

  useEffect(() => {
    epoch.current += 1
    clearHoverCard()
    return () => {
      epoch.current += 1
    }
  }, [clearHoverCard, preferences.style, sessionId, visible])

  const jump = useCallback((id: string) => {
    clearHoverCard()
    const generation = ++epoch.current
    void (async () => {
      const root = anchor.current?.parentElement
      const scroll = scroller()
      if (!root) return
      const find = () =>
        [...root.querySelectorAll<HTMLElement>('[data-message-id]')].find(
          element => element.dataset.messageId === id,
        )
      let target = (await reveal(id)) ?? find()
      if (!target && !readOnly && sessionId && generation === epoch.current) {
        if (seekMessage) {
          if (await seekMessage(id)) {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
            if (generation !== epoch.current) return
            target = (await reveal(id)) ?? find()
          }
        } else {
        const initialStateSnapshot = useWorkbenchStore.getState()
        const initialStoreActions = useWorkbenchStore.getInitialState()
        const canBatchLoadThroughTarget =
          initialStateSnapshot.loadOlderMessagesForSession === initialStoreActions.loadOlderMessagesForSession
          && typeof initialStateSnapshot.loadMessagesThroughTargetForSession === 'function'
          && typeof window.workbench?.loadMessagePage === 'function'
        if (canBatchLoadThroughTarget && initialStateSnapshot.messageHistoryBySession[sessionId]?.hasMore) {
          await initialStateSnapshot.loadMessagesThroughTargetForSession(sessionId, id)
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
          if (generation !== epoch.current) return
          target = (await reveal(id)) ?? find()
        }
        while (!target && generation === epoch.current) {
          const state = useWorkbenchStore.getState()
          const currentHistory = state.messageHistoryBySession[sessionId]
          if (!currentHistory?.hasMore || currentHistory.loading) break
          const previousOldest = currentHistory.oldestMessageId
          await state.loadOlderMessagesForSession(sessionId)
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
          if (generation !== epoch.current) return
          target = (await reveal(id)) ?? find()
          if (
            !target
            && useWorkbenchStore.getState().messageHistoryBySession[sessionId]?.oldestMessageId === previousOldest
          ) {
            break
          }
        }
        }
      }
      if (!target || generation !== epoch.current) {
        if (generation === epoch.current) notify(currentText.current('这条消息当前无法定位。'), 'info')
        return
      }
      if (scroll) {
        scroll.scrollTop = Math.max(
          0,
          target.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 20,
        )
      } else {
        target.scrollIntoView({ block: 'center', behavior: rmo ? 'auto' : 'smooth' })
      }
      if (flash.current) {
        clearTimeout(flash.current.timer)
        flash.current.element.removeAttribute('data-hbs-flash')
      }
      target.setAttribute('data-hbs-flash', '1')
      const element = target
      flash.current = {
        element,
        timer: setTimeout(() => {
          element.removeAttribute('data-hbs-flash')
          flash.current = null
        }, 1200),
      }
      scroll?.dispatchEvent(new Event('scroll'))
    })().catch((failure) => {
      if (generation === epoch.current) notify(String(failure), 'error')
    })
  }, [anchor, clearHoverCard, notify, readOnly, reveal, rmo, scroller, seekMessage, sessionId])

  const focus = useWorkbenchStore(state => state.chatMessageFocus)
  const latestFocus = useRef(focus)
  latestFocus.current = focus
  const settledFocus = useRef(focus)
  useEffect(() => {
    settledFocus.current = latestFocus.current
  }, [sessionId, visible])
  useEffect(() => {
    if (settledFocus.current === focus) return
    settledFocus.current = focus
    if (visible && !compact && !readOnly && sessionId === useWorkbenchStore.getState().currentSessionId && focus.messageId) {
      jump(focus.messageId)
    }
  }, [compact, focus, jump, readOnly, sessionId, visible])

  const currentViewport = useRef(viewport)
  currentViewport.current = viewport
  const scheduleMeasurement = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    const scroll = scroller()
    const root = anchor.current?.parentElement
    if (!scroll || !root || !visible || readOnly) {
      previous.current = null
      setRail(null)
      return
    }
    let frame = 0
    let disposed = false
    const off = () => {
      if (!previous.current || offTimer.current) return
      setRailVis(false)
      setRailIdx(null)
      setCapsuleSlotIdx(null)
      offTimer.current = setTimeout(() => {
        offTimer.current = null
        previous.current = null
        if (!disposed) setRail(null)
      }, rmo ? 0 : 160)
    }
    const measure = () => {
      const allTurns = currentTurns.current
      const H = scroll.scrollHeight
      const C = scroll.clientHeight
      const W = scroll.clientWidth
      const widthOkay = preferences.show === 'always' || (previous.current ? W >= 450 : W > 470)
      const heightOkay = H > C + (previous.current ? 20 : Math.min(120, C * 0.22))
      if (
        preferences.show === 'off'
        || !allTurns.length
        || (allTurns.length < 2 && !history?.hasMore)
        || C <= 0
        || !widthOkay
        || !heightOkay
      ) {
        off()
        return
      }
      const bounds = scroll.getBoundingClientRect()
      const first = (root.querySelector<HTMLElement>('[data-hbs-message-block]') ?? root).getBoundingClientRect()
      const room = preferences.side === 'right' ? bounds.right - first.right : first.left - bounds.left
      if (preferences.show !== 'always' && room < 12) {
        off()
        return
      }
      const edge = preferences.style === 'capsules'
        ? Math.max(6, Math.min(14, Math.floor(Math.max(0, room - 20) * 0.45)))
        : Math.max(6, Math.min(12, Math.floor(Math.max(0, room) * 0.25)))
      const act = findActiveTurnIndex(allTurns, currentViewport.current)
      const next: Rail = {
        outer: Math.round(preferences.side === 'right' ? bounds.right - edge : bounds.left + edge),
        maxW: preferences.style === 'capsules'
          ? 20
          : Math.max(22, Math.min(28, Math.round(room - edge))),
        y: bounds.top,
        ct: C,
        act,
        style: preferences.style,
        ticks: allTurns,
      }
      if (offTimer.current) {
        clearTimeout(offTimer.current)
        offTimer.current = null
      }
      const before = previous.current
      if (
        !before
        || before.outer !== next.outer
        || before.maxW !== next.maxW
        || before.y !== next.y
        || before.ct !== next.ct
        || before.act !== next.act
        || before.style !== next.style
        || before.ticks !== allTurns
      ) {
        previous.current = next
        setRail(next)
      }
      setRailVis(true)
    }
    const schedule = () => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0
          if (!disposed) measure()
        })
      }
    }
    scheduleMeasurement.current = schedule
    measure()
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    resize?.observe(scroll)
    let idle: ReturnType<typeof setTimeout> | undefined
    const onScroll = () => {
      const rail = previous.current
      if (rail) {
        const act = findActiveTurnIndex(currentTurns.current, currentViewport.current)
        if (act !== rail.act) { previous.current = { ...rail, act }; setRail(previous.current) }
      }
      if (!('onscrollend' in scroll)) {
        clearTimeout(idle)
        idle = setTimeout(schedule, 100)
      }
    }
    scroll.addEventListener('scrollend', schedule)
    scroll.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      disposed = true
      scheduleMeasurement.current = undefined
      cancelAnimationFrame(frame)
      resize?.disconnect()
      clearTimeout(idle)
      scroll.removeEventListener('scrollend', schedule)
      scroll.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', schedule)
      if (offTimer.current) {
        clearTimeout(offTimer.current)
        offTimer.current = null
      }
    }
  }, [
    anchor,
    history?.hasMore,
    preferences,
    readOnly,
    rmo,
    scroller,
    sessionId,
    visible,
  ])

  useLayoutEffect(() => {
    scheduleMeasurement.current?.()
  }, [turns.length, blocks.length])
  useLayoutEffect(() => {
    if (previous.current && previous.current.ticks !== turns) {
      previous.current = { ...previous.current, ticks: turns, act: findActiveTurnIndex(turns, currentViewport.current) }
      setRail(previous.current)
    }
  }, [turns])

  const capsuleLayout = useMemo(() => {
    if (!rail || rail.style !== 'capsules') return null
    return buildCapsuleNavigationItems({
      turns: rail.ticks,
      activeIndex: rail.act,
      maxRailHeight: Math.max(96, Math.min(520, rail.ct - 56)),
      fallbackClusterTitle: currentText.current('对话片段'),
    })
  }, [rail])
  const capsuleItemsRef = useRef<readonly CapsuleNavigationItem[]>([])
  capsuleItemsRef.current = capsuleLayout?.items ?? []

  useLayoutEffect(() => {
    const element = box.current
    if (!rail || !element) return
    if (rail.style === 'capsules') {
      element.scrollTop = 0
      scrollPosition.current = 0
      setRailTop(0)
      previousLayout.current = {
        sessionId,
        style: rail.style,
        ticks: rail.ticks,
        activeId: rail.ticks[rail.act]?.id,
      }
      return
    }
    const before = previousLayout.current
    const activeId = rail.ticks[rail.act]?.id
    let top = scrollPosition.current
    if (!before || before.sessionId !== sessionId || before.style !== rail.style) {
      top = fisheyeTickCenter(rail.act) - fisheyeRailHeight(rail) / 2
      pointerY.current = null
      focusWithin.current = false
      setRailIdx(null)
    } else {
      const oldIndex = Math.min(
        before.ticks.length - 1,
        Math.max(0, Math.floor((top - RAIL_PADDING) / FISHEYE_TICK_STEP)),
      )
      const newIndex = rail.ticks.findIndex(tick => tick.id === before.ticks[oldIndex]?.id)
      if (newIndex >= 0) top += (newIndex - oldIndex) * FISHEYE_TICK_STEP
      if (activeId !== before.activeId && pointerY.current === null && !focusWithin.current && !cardHovered.current) {
        top = fisheyeTickCenter(rail.act) - fisheyeRailHeight(rail) / 2
      }
    }
    const maximum = Math.max(
      0,
      rail.ticks.length * FISHEYE_TICK_STEP + RAIL_PADDING * 2 - fisheyeRailHeight(rail),
    )
    element.scrollTop = Math.max(0, Math.min(maximum, top))
    scrollPosition.current = element.scrollTop
    setRailTop(element.scrollTop)
    if (focusWithin.current) {
      const focusedId = (document.activeElement as HTMLElement | null)?.dataset.hbsTurnNav
      if (focusedId) setRailIdx(rail.ticks.findIndex(tick => tick.id === focusedId))
    }
    previousLayout.current = { sessionId, style: rail.style, ticks: rail.ticks, activeId }
  }, [rail, sessionId])

  const updatePointer = useCallback(() => {
    const element = box.current
    const y = pointerY.current
    if (!element || y === null || cardHovered.current) return
    if (preferences.style === 'capsules') {
      const items = capsuleItemsRef.current
      if (!items.length) return
      const localY = y - element.getBoundingClientRect().top
      let closestIdx = 0
      let bestDist = Infinity
      for (let i = 0; i < items.length; i += 1) {
        const dist = Math.abs(localY - items[i]!.centerY)
        if (dist < bestDist) {
          bestDist = dist
          closestIdx = i
        }
      }
      setCapsuleSlotIdx(closestIdx)
      return
    }
    const index = (y - element.getBoundingClientRect().top + element.scrollTop - RAIL_PADDING) / FISHEYE_TICK_STEP - 0.5
    setRailIdx(Math.max(0, Math.min(currentTurns.current.length - 1, index)))
  }, [preferences.style])

  const requestOlder = useCallback(() => {
    if (!visible || readOnly || !sessionId || !hasUnaccountedOlderHistory || loadingOlder.current === sessionId) {
      return
    }
    if (seekMessage) { void viewport.requestHistory('older'); return }
    const state = useWorkbenchStore.getState()
    const currentHistory = state.messageHistoryBySession[sessionId]
    if (!currentHistory?.hasMore || currentHistory.loading) return
    loadingOlder.current = sessionId
    void state.loadOlderMessagesForSession(sessionId)
      .then((result) => {
        if (loadingOlder.current === sessionId && result === 'unavailable') {
          notify(currentText.current('暂时无法加载更早的消息，请稍后重试。'), 'info')
        }
      })
      .catch((error) => {
        if (loadingOlder.current === sessionId) notify(String(error), 'error')
      })
      .finally(() => {
        if (loadingOlder.current === sessionId) loadingOlder.current = null
      })
  }, [hasUnaccountedOlderHistory, notify, readOnly, seekMessage, sessionId, viewport.requestHistory, visible])

  useEffect(() => () => {
    loadingOlder.current = null
  }, [sessionId, visible])

  const railMounted = Boolean(rail && visible && !readOnly)
  useEffect(() => {
    const element = box.current
    if (!railMounted || !element || rail?.style !== 'fisheye') return
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return
      event.preventDefault()
      event.stopPropagation()
      const delta = event.deltaY * (
        event.deltaMode === 1
          ? FISHEYE_TICK_STEP
          : event.deltaMode === 2
            ? element.clientHeight
            : 1
      )
      element.scrollTop = Math.max(
        0,
        Math.min(element.scrollHeight - element.clientHeight, element.scrollTop + delta),
      )
      scrollPosition.current = element.scrollTop
      setRailTop(element.scrollTop)
      updatePointer()
      if (delta < 0 && element.scrollTop <= 1) requestOlder()
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [rail?.style, railMounted, requestOlder, updatePointer])

  const scheduleDismiss = useCallback(() => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current)
    hoverTimer.current = setTimeout(() => {
      if (cardHovered.current) return
      if (pinnedCapsuleId) return
      const focusedId = focusWithin.current
        ? (document.activeElement as HTMLElement | null)?.dataset.hbsTurnNav
        : undefined
      if (!focusedId) {
        setRailIdx(null)
        setCapsuleSlotIdx(null)
        return
      }
      if (preferences.style === 'capsules') {
        const idx = capsuleItemsRef.current.findIndex(item => item.id === focusedId)
        setCapsuleSlotIdx(idx >= 0 ? idx : null)
      } else {
        const idx = currentTurns.current.findIndex(turn => turn.id === focusedId)
        setRailIdx(idx >= 0 ? idx : null)
      }
    }, rmo ? 0 : 140)
  }, [pinnedCapsuleId, preferences.style, rmo])

  const leaveRail = useCallback(() => {
    pointerY.current = null
    scheduleDismiss()
  }, [scheduleDismiss])

  useEffect(() => {
    if (!pinnedCapsuleId && railIdx === null && capsuleSlotIdx === null) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearHoverCard()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!pinnedCapsuleId) return
      const target = event.target as Node | null
      if (target && (box.current?.contains(target) || cardRef.current?.contains(target))) return
      setPinnedCapsuleId(null)
      setCapsuleSlotIdx(null)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [capsuleSlotIdx, clearHoverCard, pinnedCapsuleId, railIdx])

  useEffect(
    () => () => {
      cancelAnimationFrame(pointerFrame.current)
      if (hoverTimer.current) clearTimeout(hoverTimer.current)
      if (offTimer.current) clearTimeout(offTimer.current)
      if (flash.current) {
        clearTimeout(flash.current.timer)
        flash.current.element.removeAttribute('data-hbs-flash')
      }
    },
    [],
  )

  const activeCardTarget = useMemo(() => {
    if (!rail || !visible || readOnly) return null
    if (rail.style === 'capsules' && capsuleLayout) {
      const pinnedIdx = pinnedCapsuleId
        ? capsuleLayout.items.findIndex(item => item.id === pinnedCapsuleId)
        : -1
      const idx = pinnedIdx >= 0 ? pinnedIdx : capsuleSlotIdx
      if (idx === null || idx < 0 || idx >= capsuleLayout.items.length) return null
      const item = capsuleLayout.items[idx]!
      const railTopPx = rail.y + Math.max(24, Math.round((rail.ct - capsuleLayout.height) / 2))
      return {
        anchorScreenY: railTopPx + item.centerY,
        item,
      }
    }
    if (rail.style === 'fisheye' && railIdx !== null) {
      const idx = Math.max(0, Math.min(rail.ticks.length - 1, Math.round(railIdx)))
      const turn = rail.ticks[idx]
      if (!turn) return null
      const height = fisheyeRailHeight(rail)
      const railTopPx = rail.y + Math.max(24, Math.round((rail.ct - height) / 2))
      const maximum = Math.max(0, rail.ticks.length * FISHEYE_TICK_STEP + RAIL_PADDING * 2 - height)
      const top = Math.min(railTop, maximum)
      const localY = Math.max(8, Math.min(height - 8, fisheyeTickCenter(idx) - top))
      return {
        anchorScreenY: railTopPx + localY,
        item: {
          kind: 'dot' as const,
          id: turn.id,
          turnIndex: idx,
          turn,
          current: idx === rail.act,
          centerY: localY,
          hitHeight: FISHEYE_TICK_STEP,
          dotSize: FISHEYE_BASE_WIDTH,
        },
      }
    }
    return null
  }, [capsuleLayout, capsuleSlotIdx, pinnedCapsuleId, rail, railIdx, railTop, readOnly, visible])

  const cardOpen = Boolean(activeCardTarget)
  useNativeSurfaceOverlay(
    cardOpen,
    () => Array.from(document.querySelectorAll('[data-hbs-nav-card]')),
  )

  const activeCardIdentity = activeCardTarget?.item.id ?? null
  useLayoutEffect(() => {
    if (!activeCardIdentity || !cardRef.current) {
      setCardHeight(null)
      return
    }
    const measured = cardRef.current.getBoundingClientRect().height
    if (measured > 0) setCardHeight(measured)
    if (capsuleListRef.current) {
      const currentRow = capsuleListRef.current.querySelector<HTMLElement>('[aria-current="step"]')
      currentRow?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [activeCardIdentity])

  if (!rail || !visible || readOnly) return { jump, rail: null }

  const right = preferences.side === 'right'
  const isCapsules = rail.style === 'capsules' && capsuleLayout !== null
  const width = isCapsules ? 20 : Math.max(20, Math.min(26, rail.maxW))
  const height = isCapsules ? capsuleLayout.height : fisheyeRailHeight(rail)
  const railLeftPx = right ? rail.outer - width : rail.outer
  const railTopPx = rail.y + Math.max(24, Math.round((rail.ct - height) / 2))

  const renderFloatingCard = () => {
    if (!activeCardTarget) return null
    const { anchorScreenY, item } = activeCardTarget
    const estimatedCardW = item.kind === 'capsule' ? 332 : 312
    const estimatedCardH = cardHeight ?? (item.kind === 'capsule' ? 240 : 112)
    const viewportW = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280
    const viewportH = typeof window !== 'undefined' ? window.innerHeight || 800 : 800
    const rawLeft = right ? railLeftPx - estimatedCardW - 8 : railLeftPx + width + 8
    const clampedLeft = Math.max(12, Math.min(viewportW - estimatedCardW - 12, Math.round(rawLeft)))
    const clampedTop = Math.max(
      12,
      Math.min(viewportH - estimatedCardH - 12, Math.round(anchorScreenY - estimatedCardH / 2)),
    )

    const cardCommonProps = {
      ref: cardRef,
      id: cardDomId,
      'data-side': preferences.side,
      onMouseEnter: () => {
        cardHovered.current = true
        if (hoverTimer.current) clearTimeout(hoverTimer.current)
      },
      onMouseLeave: () => {
        cardHovered.current = false
        scheduleDismiss()
      },
      style: { left: clampedLeft, top: clampedTop },
    }

    if (item.kind === 'dot') {
      const { turn, turnIndex } = item
      const clockText = formatNavigationClockTime(turn.timestamp)
      return (
        <div
          {...cardCommonProps}
          role="tooltip"
          data-hbs-nav-card="turn"
          className="hbs-nav-hovercard hbs-nav-turn-card"
        >
          <button
            type="button"
            className="hbs-nav-turn-card__prompt"
            data-hbs-nav-jump-prompt={turn.id}
            onClick={() => jump(turn.id)}
          >
            <span className="hbs-nav-turn-card__prompt-text">{turn.promptExcerpt}</span>
          </button>
          {turn.replyExcerpt ? (
            turn.replyMessageId ? (
              <button
                type="button"
                className="hbs-nav-turn-card__reply"
                data-hbs-nav-jump-reply={turn.replyMessageId}
                aria-label={uiText('跳到回复：{{label}}', { label: turn.replyExcerpt })}
                onClick={() => jump(turn.replyMessageId!)}
              >
                <span className="hbs-nav-turn-card__reply-text">{turn.replyExcerpt}</span>
              </button>
            ) : (
              <div className="hbs-nav-turn-card__reply">
                <span className="hbs-nav-turn-card__reply-text">{turn.replyExcerpt}</span>
              </div>
            )
          ) : null}
          <div className="hbs-nav-turn-card__meta">
            <span>{`${turnIndex + 1} / ${rail.ticks.length}`}</span>
            {clockText ? <span>{clockText}</span> : null}
          </div>
        </div>
      )
    }

    const timeRange = formatCapsuleTimeRangeLabel(item.turns)
    const countLabel = uiText('{{count}} 轮', { count: item.turns.length })
    const subtitle = timeRange
      ? `${timeRange} · ${countLabel}`
      : uiText('第 {{start}} – {{end}} 轮 · {{count}} 轮', {
          start: item.startTurnIndex + 1,
          end: item.endTurnIndex + 1,
          count: item.turns.length,
        })

    return (
      <div
        {...cardCommonProps}
        data-hbs-nav-card="capsule"
        role="group"
        aria-label={item.title}
        className="hbs-nav-hovercard hbs-nav-capsule-card"
      >
        <div className="hbs-nav-capsule-card__header">
          <div className="hbs-nav-capsule-card__title">{item.title}</div>
          <div className="hbs-nav-capsule-card__sub">{subtitle}</div>
        </div>
        <div
          ref={capsuleListRef}
          className="hbs-nav-capsule-card__list"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
              return
            }
            const rows = [...(capsuleListRef.current?.querySelectorAll<HTMLButtonElement>('[data-hbs-capsule-turn]') ?? [])]
            if (!rows.length) return
            const currentIdx = rows.indexOf(document.activeElement as HTMLButtonElement)
            const nextIdx = event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? rows.length - 1
                : event.key === 'ArrowDown'
                  ? Math.min(rows.length - 1, currentIdx + 1)
                  : Math.max(0, currentIdx - 1)
            event.preventDefault()
            rows[nextIdx]?.focus()
          }}
        >
          {item.turns.map((turn, offset) => {
            const globalIndex = item.startTurnIndex + offset
            const isCurrent = globalIndex === rail.act
            const shortClock = formatNavigationShortClock(turn.timestamp)
            return (
              <button
                key={turn.id}
                type="button"
                className="hbs-nav-capsule-card__row"
                data-hbs-capsule-turn={turn.id}
                aria-current={isCurrent ? 'step' : undefined}
                onClick={() => jump(turn.id)}
              >
                <span className="hbs-nav-capsule-card__time">
                  {shortClock || `#${globalIndex + 1}`}
                </span>
                <span className="hbs-nav-capsule-card__label">{turn.promptExcerpt}</span>
                {isCurrent ? <span aria-hidden="true" className="hbs-nav-capsule-card__dot" /> : null}
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  if (isCapsules) {
    const items = capsuleLayout.items
    const activeSlot = pinnedCapsuleId
      ? items.findIndex(entry => entry.id === pinnedCapsuleId)
      : (capsuleSlotIdx ?? -1)

    const values: MessageNavigationTemplateValues = {
      sessionId: sessionId ?? undefined,
      railStyle: 'capsules',
      railLeft: railLeftPx,
      railW: width,
      railTop: railTopPx,
      railH: height,
      railVis: railVis ? 1 : 0,
      railFade: `opacity ${rmo ? 0 : 160}ms ease-out`,
      railBoxRef: box,
      railEnter: (event) => {
        if (hoverTimer.current) clearTimeout(hoverTimer.current)
        pointerY.current = (event as React.MouseEvent<HTMLElement>).clientY
        updatePointer()
      },
      railMove: (event) => {
        pointerY.current = event.clientY
        if (!pointerFrame.current) {
          pointerFrame.current = requestAnimationFrame(() => {
            pointerFrame.current = 0
            updatePointer()
          })
        }
      },
      railLeave: leaveRail,
      railFocus: (event) => {
        focusWithin.current = true
        if (hoverTimer.current) clearTimeout(hoverTimer.current)
        const id = event.currentTarget.dataset.hbsTurnNav
        const idx = items.findIndex(item => item.id === id)
        if (idx >= 0) setCapsuleSlotIdx(idx)
      },
      railBlur: (event) => {
        const nextFocus = (event as React.FocusEvent<HTMLElement>).relatedTarget as Node | null
        if (!box.current?.contains(nextFocus) && !cardRef.current?.contains(nextFocus)) {
          focusWithin.current = false
          scheduleDismiss()
        }
      },
      railBoxLeft: 0,
      railBoxRight: 'auto',
      railBoxTop: 0,
      railBoxW: width,
      railBoxH: height,
      railBoxOverflow: 'hidden',
      railBoxBg: 'none',
      railMask: 'none',
      railLoading: history?.loading,
      railBoxTrans: 'none',
      railTickTrans: 'none',
      railBarTrans: rmo
        ? 'none'
        : 'width 120ms cubic-bezier(0.22, 1, 0.36, 1), height 120ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms ease',
      railShowRows: false,
      railTickAlign: 'center',
      railTicks: items.map((item, idx) => {
        const isHovered = idx === activeSlot
        if (item.kind === 'dot') {
          const dotDiameter = isHovered ? 6 : item.dotSize
          return {
            id: item.id,
            navKind: 'dot' as const,
            itemH: item.hitHeight,
            barH: dotDiameter,
            describedBy: isHovered ? cardDomId : undefined,
            current: item.current,
            tickOp: 1,
            tickPe: 'auto',
            tickVis: 'visible',
            tickTab: 0,
            tickAria: false,
            tickTop: item.centerY,
            left: 0,
            w: dotDiameter,
            hitW: width,
            bg: isHovered
              ? 'var(--text-secondary)'
              : item.current
                ? 'color-mix(in srgb, var(--text-secondary) 72%, transparent)'
                : 'color-mix(in srgb, var(--text-faint) 56%, transparent)',
            label: item.turn.promptExcerpt,
            aria: uiText('跳到回合：{{label}}', { label: item.turn.promptExcerpt }),
            enter: () => {
              if (hoverTimer.current) clearTimeout(hoverTimer.current)
              if (!pinnedCapsuleId) setCapsuleSlotIdx(idx)
            },
            click: () => jump(item.turn.id),
            keyDown: (event) => {
              const requested = event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? items.length - 1
                  : event.key === 'ArrowUp'
                    ? idx - 1
                    : event.key === 'ArrowDown'
                      ? idx + 1
                      : null
              if (requested === null) return
              event.preventDefault()
              const clamped = Math.max(0, Math.min(items.length - 1, requested))
              const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>('[data-hbs-turn-nav]') ?? [])]
              buttons[clamped]?.focus({ preventScroll: true })
            },
          }
        }

        const pillW = isHovered ? 5.5 : 4.5
        const isExpanded = isHovered
        return {
          id: item.id,
          navKind: 'capsule' as const,
          capsuleCount: item.turns.length,
          itemH: item.hitHeight,
          barH: item.pillHeight,
          expanded: isExpanded,
          current: item.current,
          tickOp: 1,
          tickPe: 'auto',
          tickVis: 'visible',
          tickTab: 0,
          tickAria: false,
          tickTop: item.centerY,
          left: 0,
          w: pillW,
          hitW: width,
          bg: isHovered
            ? 'var(--text-secondary)'
            : item.current
              ? 'color-mix(in srgb, var(--text-secondary) 72%, transparent)'
              : 'color-mix(in srgb, var(--text-faint) 56%, transparent)',
          label: item.title,
          aria: uiText('展开阶段（{{count}} 轮）：{{label}}', {
            count: item.turns.length,
            label: item.title,
          }),
          enter: () => {
            if (hoverTimer.current) clearTimeout(hoverTimer.current)
            if (!pinnedCapsuleId) setCapsuleSlotIdx(idx)
          },
          click: () => {
            if (pinnedCapsuleId === item.id) {
              setPinnedCapsuleId(null)
            } else {
              setPinnedCapsuleId(item.id)
              setCapsuleSlotIdx(idx)
            }
          },
          keyDown: (event) => {
            if (event.key === 'ArrowRight' && !right && isExpanded) {
              event.preventDefault()
              capsuleListRef.current?.querySelector<HTMLButtonElement>('[data-hbs-capsule-turn]')?.focus()
              return
            }
            if (event.key === 'ArrowLeft' && right && isExpanded) {
              event.preventDefault()
              capsuleListRef.current?.querySelector<HTMLButtonElement>('[data-hbs-capsule-turn]')?.focus()
              return
            }
            const requested = event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : event.key === 'ArrowUp'
                  ? idx - 1
                  : event.key === 'ArrowDown'
                    ? idx + 1
                    : null
            if (requested === null) return
            event.preventDefault()
            const clamped = Math.max(0, Math.min(items.length - 1, requested))
            const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>('[data-hbs-turn-nav]') ?? [])]
            buttons[clamped]?.focus({ preventScroll: true })
          },
        }
      }),
    }

    return {
      jump,
      rail: createPortal(
        <MessageNavigationTemplate values={values} slots={{ Card: renderFloatingCard() }} />,
        document.body,
      ),
    }
  }

  // Fisheye style: uniform resting width on user-turn nodes, cosine fisheye expansion on hover
  const contentHeight = rail.ticks.length * FISHEYE_TICK_STEP + RAIL_PADDING * 2
  const maximum = Math.max(0, contentHeight - height)
  const top = Math.min(railTop, maximum)
  const above = top > 1 || hasUnaccountedOlderHistory
  const below = top < maximum - 1
  const fade = Math.min(32, height / 4)
  const mask = above || below
    ? `linear-gradient(to bottom, ${above ? 'transparent' : '#000'} 0px, #000 ${above ? fade : 0}px, #000 calc(100% - ${below ? fade : 0}px), ${below ? 'transparent' : '#000'} 100%)`
    : 'none'
  const railStart = rail.ticks.length <= UNWINDOWED_TICK_LIMIT
    ? 0
    : Math.max(0, Math.floor(top / FISHEYE_TICK_STEP) - WINDOW_OVERSCAN)
  const railEnd = rail.ticks.length <= UNWINDOWED_TICK_LIMIT
    ? rail.ticks.length
    : Math.min(rail.ticks.length, Math.ceil((top + height) / FISHEYE_TICK_STEP) + WINDOW_OVERSCAN)
  const hoveredRoundIdx = railIdx === null ? -1 : Math.round(railIdx)

  const fisheyeValues: MessageNavigationTemplateValues = {
    sessionId: sessionId ?? undefined,
    railStyle: 'fisheye',
    railLeft: railLeftPx,
    railW: width,
    railTop: railTopPx,
    railH: height,
    railVis: railVis ? 1 : 0,
    railFade: `opacity ${rmo ? 0 : 160}ms ease-out`,
    railBoxRef: box,
    railEnter: (event) => {
      if (hoverTimer.current) clearTimeout(hoverTimer.current)
      pointerY.current = (event as React.MouseEvent<HTMLElement>).clientY
      updatePointer()
    },
    railMove: (event) => {
      pointerY.current = event.clientY
      if (!pointerFrame.current) {
        pointerFrame.current = requestAnimationFrame(() => {
          pointerFrame.current = 0
          updatePointer()
        })
      }
    },
    railLeave: leaveRail,
    railFocus: (event) => {
      focusWithin.current = true
      if (hoverTimer.current) clearTimeout(hoverTimer.current)
      const id = event.currentTarget.dataset.hbsTurnNav
      setRailIdx(rail.ticks.findIndex(tick => tick.id === id))
    },
    railBlur: (event) => {
      const nextFocus = (event as React.FocusEvent<HTMLElement>).relatedTarget as Node | null
      if (!box.current?.contains(nextFocus) && !cardRef.current?.contains(nextFocus)) {
        focusWithin.current = false
        scheduleDismiss()
      }
    },
    railBoxLeft: right ? 'auto' : 0,
    railBoxRight: right ? 0 : 'auto',
    railBoxTop: 0,
    railBoxW: width,
    railBoxH: height,
    railBoxOverflow: maximum > 0 ? 'auto' : 'hidden',
    railBoxBg: 'none',
    railMask: mask,
    railMoreAbove: above,
    railMoreBelow: below,
    railLoading: history?.loading,
    railBoxTrans: 'none',
    railTickTrans: 'none',
    railBarTrans: rmo ? 'none' : 'width 110ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms ease',
    railShowRows: false,
    railTickHeight: FISHEYE_TICK_STEP,
    railBarHeight: 2,
    railTickAlign: right ? 'flex-end' : 'flex-start',
    railContentHeight: contentHeight,
    railScroll: (event) => {
      scrollPosition.current = event.currentTarget.scrollTop
      setRailTop(event.currentTarget.scrollTop)
      updatePointer()
    },
    railTicks: rail.ticks.slice(railStart, railEnd).map((tick, localIndex) => {
      const index = railStart + localIndex
      const distance = railIdx === null ? Infinity : Math.abs(index - railIdx)
      const influence = distance < FISHEYE_RADIUS
        ? (1 + Math.cos((Math.PI * distance) / FISHEYE_RADIUS)) / 2
        : 0
      const w = Math.min(
        width,
        Number((FISHEYE_BASE_WIDTH + (FISHEYE_PEAK_WIDTH - FISHEYE_BASE_WIDTH) * influence).toFixed(2)),
      )
      return {
        id: tick.id,
        navKind: 'tick' as const,
        describedBy: index === hoveredRoundIdx ? cardDomId : undefined,
        keyDown: (event) => {
          const page = Math.max(1, Math.floor(height / FISHEYE_TICK_STEP))
          const requested = event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? rail.ticks.length - 1
              : event.key === 'ArrowUp'
                ? index - 1
                : event.key === 'ArrowDown'
                  ? index + 1
                  : event.key === 'PageUp'
                    ? index - page
                    : event.key === 'PageDown'
                      ? index + page
                      : event.key === 'Tab'
                        ? index + (event.shiftKey ? -1 : 1)
                        : null
          if (
            requested === null
            || (event.key === 'Tab'
              && (requested < 0
                || requested >= rail.ticks.length
                || (requested >= railStart && requested < railEnd)))
          ) {
            return
          }
          event.preventDefault()
          const target = Math.max(0, Math.min(rail.ticks.length - 1, requested))
          const element = box.current
          if (element) {
            element.scrollTop = Math.max(0, Math.min(maximum, fisheyeTickCenter(target) - height / 2))
            scrollPosition.current = element.scrollTop
            setRailTop(element.scrollTop)
          }
          if (requested < 0 || (event.key === 'Home' && index === 0)) requestOlder()
          const findTarget = () =>
            [...(box.current?.querySelectorAll<HTMLButtonElement>('[data-hbs-turn-nav]') ?? [])].find(
              node => node.dataset.hbsTurnNav === rail.ticks[target]!.id,
            )
          const mounted = findTarget()
          if (mounted) mounted.focus({ preventScroll: true })
          else requestAnimationFrame(() => findTarget()?.focus({ preventScroll: true }))
        },
        current: index === rail.act,
        tickOp: 1,
        tickPe: 'auto',
        tickVis: 'visible',
        tickTab: 0,
        tickAria: false,
        tickTop: fisheyeTickCenter(index),
        left: 0,
        w,
        hitW: width,
        bg: distance < 0.6
          ? 'var(--text-secondary)'
          : index === rail.act
            ? 'color-mix(in srgb, var(--text-secondary) 72%, transparent)'
            : distance < 1.8
              ? 'color-mix(in srgb, var(--text-tertiary) 68%, transparent)'
              : 'color-mix(in srgb, var(--text-faint) 56%, transparent)',
        label: tick.promptExcerpt,
        aria: uiText('跳到回合：{{label}}', { label: tick.promptExcerpt }),
        click: () => jump(tick.id),
      }
    }),
  }

  return {
    jump,
    rail: createPortal(
      <MessageNavigationTemplate values={fisheyeValues} slots={{ Card: renderFloatingCard() }} />,
      document.body,
    ),
  }
}
