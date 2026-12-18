// SPDX-License-Identifier: MPL-2.0
import { createRuntimePort } from '@/features/runtime-preview/runtimeRegistry'
import { RuntimeControls } from '@/features/runtime-preview/RuntimeControls'
import { useRuntimeRequests } from '@/features/runtime-preview/runtimeRequests'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Minimize2, Quote } from 'lucide-react'
import {
  GEN_UI_MAX_MODEL_SUMMARY_BYTES,
  GEN_UI_MAX_UI_STATE_BYTES,
  parseGenUiFrameMessage,
  type ChatDeliveredUiArtifact,
  type McpAppInitialToolFeed,
} from '@shared/chat/chatUiArtifactDelivery'
import {
  buildMcpAppJsonRpcError,
  buildMcpAppJsonRpcNotification,
  buildMcpAppJsonRpcResult,
  buildMcpAppsHostCapabilities,
  buildMcpAppsHostContext,
  buildMcpAppsIframeAllow,
  formatMcpAppModelContextSummary,
  MCP_APPS_PROTOCOL_VERSION,
  MCP_JSON_RPC_ERRORS,
  parseMcpAppJsonRpcMessage,
} from '@shared/extensions/mcpApps'
import type { GenUiWorkbenchViewState } from '@/app/workbenchStoreTypes'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { observeExtensionUiEnvironment, readExtensionUiEnvironment } from '@/features/extensions/extensionUiEnvironment'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { useTheme } from '@/theme/ThemeProvider'
import { closeGenUiWorkbenchView, genUiInstanceKey, openGenUiWorkbenchView } from './genUiWorkbenchViews'
import './GenUiInstanceHost.css'

interface OriginLike {
  readonly opaque: boolean
  isSameOrigin(other: OriginLike): boolean
}

interface OriginConstructorLike {
  new (): OriginLike
  from(value: unknown): OriginLike
}

export interface GenUiDraftActionPayload {
  readonly mode: 'attach_quote' | 'fill_prompt'
  readonly summaryText?: string
  readonly promptText?: string
  readonly label?: string
}

interface GenUiSlotRegistration {
  active: boolean
  priority: number
  width: number
  onDraftAction?: (action: GenUiDraftActionPayload) => void
  onRequestClose?: () => void
}

interface GenUiInstanceRecord {
  readonly instanceKey: string
  sessionId: string | null
  messageId?: string
  artifact: ChatDeliveredUiArtifact
  readonly hostElement: HTMLDivElement
  readonly inlineSlots: Map<HTMLDivElement, GenUiSlotRegistration>
  readonly panelSlots: Map<HTMLDivElement, GenUiSlotRegistration>
  inlineHeight: number
  intrinsicMinWidth: number
  inlineScale: number
  inlineScaledHeight: number
  placementMode: 'inline' | 'panel' | 'parked'
  onPlacementModeChange?: (mode: 'inline' | 'panel') => void
  onParked?: () => void
  latestSummary: string
  lastTouchedAt: number
}

const MAX_IDLE_GEN_UI_INSTANCES = 8
const DEFAULT_INLINE_HEIGHT = 276
const DEFAULT_WIDE_INLINE_HEIGHT = 460
const MIN_INLINE_HEIGHT = 120
const MAX_SAFE_INLINE_HEIGHT = 10_000
const MAX_OVERFLOW_STAGE_WIDTH = 1440
const MIN_INLINE_STAGE_SCALE = 0.65

function computeInlineStageLayout(
  record: GenUiInstanceRecord,
  slotWidth: number,
): { stageWidthCss: string; scale: number; scaledHeight: number } {
  const contentHeight = record.inlineHeight
  if (!Number.isFinite(slotWidth) || slotWidth <= 0) {
    return {
      stageWidthCss: '100%',
      scale: 1,
      scaledHeight: contentHeight,
    }
  }
  // Render at 1:1 native sharpness (`transform: none`) whenever content fits its allocated container
  // (up to 1024px in `wide` mode or ~736px in `inline` mode). Downscaling only activates as a safety net
  // if an authored view genuinely overflows its container horizontally.
  const overflowTarget = record.intrinsicMinWidth > slotWidth + 8
    ? Math.min(record.intrinsicMinWidth, MAX_OVERFLOW_STAGE_WIDTH)
    : 0

  if (overflowTarget <= slotWidth) {
    return {
      stageWidthCss: '100%',
      scale: 1,
      scaledHeight: contentHeight,
    }
  }

  const scale = Math.min(1, Math.max(MIN_INLINE_STAGE_SCALE, slotWidth / overflowTarget))
  const effectiveStageWidth = Math.round(slotWidth / scale)
  const scaledHeight = Math.max(
    Math.round(MIN_INLINE_HEIGHT * scale),
    Math.ceil(contentHeight * scale),
  )
  return {
    stageWidthCss: `${effectiveStageWidth}px`,
    scale,
    scaledHeight,
  }
}

const instances = new Map<string, GenUiInstanceRecord>()
const listeners = new Set<() => void>()
let storeRevision = 0
let parkingContainer: HTMLDivElement | null = null

function notifyStoreChanged(): void {
  storeRevision += 1
  for (const listener of listeners) listener()
}

function subscribeStore(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getStoreSnapshot(): number {
  return storeRevision
}

export function moveGenUiDomNodePreservingState(node: HTMLElement, destination: HTMLElement): void {
  if (node.parentNode === destination) return
  if (node.isConnected && destination.isConnected && 'moveBefore' in Element.prototype) {
    ;(destination as Element & { moveBefore: (child: Node, ref: Node | null) => void }).moveBefore(node, null)
  } else {
    destination.insertBefore(node, null)
  }
}

function isSlotInertOrParked(slot: HTMLElement): boolean {
  let current: HTMLElement | null = slot
  while (current) {
    if (
      current.inert
      || current.hasAttribute('inert')
      || current.dataset.workbenchParking === 'true'
      || current.dataset.genUiParking === 'true'
      || current.dataset.closed === 'true'
    ) {
      return true
    }
    current = current.parentElement
  }
  return false
}

function pickPanelSlotEntry(
  slots: ReadonlyMap<HTMLDivElement, GenUiSlotRegistration>,
): { slot: HTMLDivElement; reg: GenUiSlotRegistration } | null {
  let candidate: { slot: HTMLDivElement; reg: GenUiSlotRegistration } | null = null
  let bestPriority = -Infinity
  for (const [slot, reg] of slots) {
    if (!slot.isConnected || !reg.active) continue
    if (reg.priority >= bestPriority) {
      candidate = { slot, reg }
      bestPriority = reg.priority
    }
  }
  return candidate
}

function pickPanelSlot(slots: ReadonlyMap<HTMLDivElement, GenUiSlotRegistration>): HTMLDivElement | null {
  return pickPanelSlotEntry(slots)?.slot ?? null
}

function pickActivePanelSlotRegistration(
  slots: ReadonlyMap<HTMLDivElement, GenUiSlotRegistration>,
): GenUiSlotRegistration | null {
  return pickPanelSlotEntry(slots)?.reg ?? null
}

function pickInlineSlot(slots: ReadonlyMap<HTMLDivElement, GenUiSlotRegistration>): HTMLDivElement | null {
  let candidate: HTMLDivElement | null = null
  let bestPriority = -Infinity
  for (const [slot, reg] of slots) {
    if (!slot.isConnected || !reg.active || isSlotInertOrParked(slot)) continue
    const intrinsicPriority = slot.closest('[data-hbs-msgscroll="session"]') ? 0 : 1
    const effectivePriority = reg.priority * 10 + intrinsicPriority
    if (effectivePriority >= bestPriority) {
      candidate = slot
      bestPriority = effectivePriority
    }
  }
  return candidate
}

function syncInstancePlacement(record: GenUiInstanceRecord): boolean {
  const host = record.hostElement
  const previousParent = host.parentNode
  const previousPlacement = record.placementMode
  const previousScaledHeight = record.inlineScaledHeight
  const previousScale = record.inlineScale

  const panelSlot = pickPanelSlot(record.panelSlots)
  if (panelSlot) {
    host.inert = false
    host.removeAttribute('aria-hidden')
    host.style.width = '100%'
    host.style.height = '100%'
    host.style.transform = ''
    host.style.transformOrigin = ''
    host.style.contentVisibility = 'visible'
    record.placementMode = 'panel'
    moveGenUiDomNodePreservingState(host, panelSlot)
    if (previousPlacement !== 'panel') {
      record.onPlacementModeChange?.('panel')
    }
    return host.parentNode !== previousParent || previousPlacement !== 'panel'
  }
  const inlineSlot = pickInlineSlot(record.inlineSlots)
  if (inlineSlot) {
    const slotReg = record.inlineSlots.get(inlineSlot)
    const measuredWidth =
      slotReg?.width || Math.round(inlineSlot.getBoundingClientRect().width || inlineSlot.clientWidth || 0)
    const stageLayout = computeInlineStageLayout(record, measuredWidth)
    record.inlineScale = stageLayout.scale
    record.inlineScaledHeight = stageLayout.scaledHeight

    host.inert = false
    host.removeAttribute('aria-hidden')
    host.style.width = stageLayout.stageWidthCss
    host.style.height = `${record.inlineHeight}px`
    host.style.transform = stageLayout.scale < 0.999 ? `scale(${stageLayout.scale})` : ''
    host.style.transformOrigin = stageLayout.scale < 0.999 ? 'top left' : ''
    host.style.contentVisibility = 'visible'

    inlineSlot.style.height = `${stageLayout.scaledHeight}px`
    inlineSlot.style.minHeight = `${stageLayout.scaledHeight}px`
    inlineSlot.style.overflow = 'hidden'

    record.placementMode = 'inline'
    moveGenUiDomNodePreservingState(host, inlineSlot)
    if (previousPlacement !== 'inline') {
      record.onPlacementModeChange?.('inline')
    }
    return (
      host.parentNode !== previousParent
      || previousPlacement !== 'inline'
      || previousScaledHeight !== record.inlineScaledHeight
      || Math.abs(previousScale - record.inlineScale) >= 0.001
    )
  }
  if (parkingContainer) {
    host.inert = true
    host.setAttribute('aria-hidden', 'true')
    host.style.contentVisibility = 'hidden'
    record.placementMode = 'parked'
    moveGenUiDomNodePreservingState(host, parkingContainer)
    if (previousPlacement !== 'parked') record.onParked?.()
    return host.parentNode !== previousParent || previousPlacement !== 'parked'
  }
  return false
}

function pruneIdleInstances(): void {
  const openPanelKeys = new Set(
    Object.values(useWorkbenchStore.getState().workbenchPanel.genUiViews ?? {}).map((v) => v.instanceKey),
  )
  const idle = [...instances.values()]
    .filter((rec) => rec.inlineSlots.size === 0 && rec.panelSlots.size === 0 && !openPanelKeys.has(rec.instanceKey))
    .sort((left, right) => left.lastTouchedAt - right.lastTouchedAt)

  let mutated = false
  while (idle.length > MAX_IDLE_GEN_UI_INSTANCES) {
    const victim = idle.shift()!
    victim.hostElement.remove()
    instances.delete(victim.instanceKey)
    mutated = true
  }
  if (mutated) notifyStoreChanged()
}

function ensureGenUiInstance(input: {
  sessionId: string | null
  messageId?: string
  artifact: ChatDeliveredUiArtifact
}): GenUiInstanceRecord {
  const key = genUiInstanceKey(input.sessionId, input.artifact.artifactId, input.artifact.revision)
  const existing = instances.get(key)
  if (existing) {
    existing.sessionId = input.sessionId
    if (input.messageId) existing.messageId = input.messageId
    existing.artifact = input.artifact
    existing.lastTouchedAt = Date.now()
    return existing
  }
  const hostElement = document.createElement('div')
  hostElement.className = 'hbs-gen-ui-host-node'
  hostElement.dataset.genUiInstance = key
  if (parkingContainer) {
    hostElement.inert = true
    hostElement.setAttribute('aria-hidden', 'true')
    parkingContainer.insertBefore(hostElement, null)
  }
  const initialHeight = input.artifact.mcpApp?.heightHint
    ? Math.min(Math.max(input.artifact.mcpApp.heightHint, MIN_INLINE_HEIGHT), MAX_SAFE_INLINE_HEIGHT)
    : input.artifact.preferredLayout === 'wide'
      ? DEFAULT_WIDE_INLINE_HEIGHT
      : DEFAULT_INLINE_HEIGHT
  const created: GenUiInstanceRecord = {
    instanceKey: key,
    sessionId: input.sessionId,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    artifact: input.artifact,
    hostElement,
    inlineSlots: new Map(),
    panelSlots: new Map(),
    inlineHeight: initialHeight,
    intrinsicMinWidth: 0,
    inlineScale: 1,
    inlineScaledHeight: initialHeight,
    placementMode: 'parked',
    latestSummary: input.artifact.summaryText,
    lastTouchedAt: Date.now(),
  }
  instances.set(key, created)
  pruneIdleInstances()
  notifyStoreChanged()
  return created
}

export function clearGenUiInstancesForTests(): void {
  for (const record of instances.values()) {
    record.hostElement.remove()
  }
  instances.clear()
  notifyStoreChanged()
}

function verifySandboxedWidgetOrigin(
  event: MessageEvent,
  expectedWindow: Window | null,
  pinState: { pinned: OriginLike | null; locked: boolean },
  allowPin: boolean,
): boolean {
  if (!expectedWindow || event.source !== expectedWindow) return false
  const verifyHandshakeLock = (): boolean => {
    if (event.origin !== 'null' && event.origin !== '') return false
    if (!pinState.locked) {
      if (!allowPin) return false
      pinState.locked = true
    }
    return true
  }
  const OriginApi = (globalThis as { Origin?: OriginConstructorLike }).Origin
  if (!OriginApi) {
    return verifyHandshakeLock()
  }
  try {
    const senderOrigin = OriginApi.from(event)
    if (!senderOrigin.opaque) return false
    if (!pinState.locked) {
      if (!allowPin) return false
      pinState.pinned = senderOrigin
      pinState.locked = true
      return true
    }
    return Boolean(pinState.pinned && senderOrigin.isSameOrigin(pinState.pinned))
  } catch {
    // Synthetic new MessageEvent('message', { origin: 'null', source }) in unit tests
    // lacks an internal browser opaque origin slot; enforce handshake lock + source match.
    return verifyHandshakeLock()
  }
}

function deliverDraftActionToComposer(input: {
  sessionId: string | null
  messageId?: string
  title: string
  revision: number
  mode: 'attach_quote' | 'fill_prompt'
  summaryText?: string
  promptText?: string
  label?: string
}): void {
  const state = useWorkbenchStore.getState()
  const scope: 'main' | 'side' =
    input.sessionId && state.workbenchPanel.sessionId === input.sessionId && state.currentSessionId !== input.sessionId
      ? 'side'
      : 'main'
  const target = { scope, sessionId: input.sessionId ?? state.currentSessionId }
  const quoteText = input.summaryText || input.promptText || ''
  if (!quoteText) return
  const status = insertComposerReference(
    {
      kind: 'quote',
      quote: {
        sourceRole: 'assistant',
        ...(input.messageId ? { sourceMessageId: input.messageId } : {}),
        sourceLabel: input.label || `${input.title} (v${input.revision})`,
        scope: 'selection',
        text: quoteText,
      },
      ...(input.mode === 'fill_prompt' && input.promptText ? { defaultText: input.promptText } : {}),
    },
    target,
  )
  if (status === 'queued') {
    state.addToast({ type: 'info', message: '参数已带入对应会话草稿，切回该会话后可查看并发送。' })
  }
}

function GenUiSandboxedFrame({ record }: { record: GenUiInstanceRecord }) {
  const uiText = usePrototypeText()
  const { fontScale, resolvedThemePreset } = useTheme()
  const fontScaleRef = useRef(fontScale)
  fontScaleRef.current = fontScale
  const presetRef = useRef(resolvedThemePreset)
  presetRef.current = resolvedThemePreset

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const originPinRef = useRef<{ pinned: OriginLike | null; locked: boolean }>({ pinned: null, locked: false })
  const savedUiStateRef = useRef<Record<string, unknown> | null>(null)
  const initialMcpFeedRef = useRef<McpAppInitialToolFeed | null>(null)
  const mcpInitializedRef = useRef(false)
  const mcpAllowedModesRef = useRef<readonly ('inline' | 'fullscreen')[]>(['inline', 'fullscreen'])
  const pushThemeUpdateRef = useRef<(() => void) | null>(null)
  const [docState, setDocState] = useState<{ status: 'loading' | 'ready' | 'missing'; url?: string }>({
    status: 'loading',
  })

  useEffect(() => {
    let cancelled = false
    originPinRef.current = { pinned: null, locked: false }
    mcpInitializedRef.current = false
    const isMcpApp = record.artifact.bridgeProtocol === 'mcp-apps'
    const load = async () => {
      const openDoc = window.workbench?.genUiOpenDocument
      if (typeof openDoc !== 'function') {
        if (!cancelled) setDocState({ status: 'missing' })
        return
      }
      try {
        const [docRes, stateRes, feedRes] = await Promise.all([
          openDoc({ bundleDigest: record.artifact.bundleDigest, entry: record.artifact.entry }),
          record.sessionId && typeof window.workbench?.genUiReadState === 'function'
            ? window.workbench.genUiReadState({
                sessionId: record.sessionId,
                artifactId: record.artifact.artifactId,
                revision: record.artifact.revision,
              })
            : Promise.resolve(null),
          isMcpApp && record.sessionId && typeof window.workbench?.genUiMcpReadInitialFeed === 'function'
            ? window.workbench.genUiMcpReadInitialFeed({
                sessionId: record.sessionId,
                artifactId: record.artifact.artifactId,
                revision: record.artifact.revision,
              })
            : Promise.resolve(null),
        ])
        if (cancelled) return
        if (stateRes && stateRes.ok) {
          savedUiStateRef.current = stateRes.value.uiState
          if (stateRes.value.modelSummary) {
            record.latestSummary = stateRes.value.modelSummary
            notifyStoreChanged()
          }
        }
        if (feedRes && feedRes.ok) {
          initialMcpFeedRef.current = feedRes.value
        }
        if (!docRes.ok || !docRes.value.bundleAvailable || !docRes.value.url) {
          setDocState({ status: 'missing' })
          return
        }
        setDocState({ status: 'ready', url: docRes.value.url })
      } catch {
        if (!cancelled) setDocState({ status: 'missing' })
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [
    record,
    record.artifact.artifactId,
    record.artifact.bridgeProtocol,
    record.artifact.bundleDigest,
    record.artifact.entry,
    record.artifact.revision,
    record.sessionId,
  ])

  useEffect(() => {
    if (docState.status !== 'ready') return
    const isMcpApp = record.artifact.bridgeProtocol === 'mcp-apps'

    const syncIframeScrolling = (mode: 'inline' | 'panel') => {
      iframeRef.current?.setAttribute('scrolling', mode === 'panel' ? 'auto' : 'no')
    }

    if (isMcpApp) {
      const currentDisplayMode = (): 'inline' | 'fullscreen' =>
        pickPanelSlot(record.panelSlots) !== null ? 'fullscreen' : 'inline'

      const buildHostContext = (includeWidgetState = false) => {
        const env = readExtensionUiEnvironment()
        const width = Math.round(record.hostElement.offsetWidth || record.hostElement.clientWidth || 640)
        return buildMcpAppsHostContext({
          hbsTheme: presetRef.current || env.theme || 'light',
          locale: env.language || 'zh-CN',
          displayMode: currentDisplayMode(),
          availableDisplayModes: mcpAllowedModesRef.current,
          width,
          maxHeight: MAX_SAFE_INLINE_HEIGHT,
          tokens: env.tokens,
          ...(includeWidgetState && savedUiStateRef.current ? { widgetState: savedUiStateRef.current } : {}),
        })
      }

      const postToApp = (payload: Record<string, unknown>) => {
        iframeRef.current?.contentWindow?.postMessage(payload, '*')
      }

      const pushHostContextUpdate = () => {
        if (!mcpInitializedRef.current) return
        postToApp(buildMcpAppJsonRpcNotification('ui/notifications/host-context-changed', buildHostContext(false)))
      }

      const onMcpMessage = (event: MessageEvent) => {
        const expectedWindow = iframeRef.current?.contentWindow ?? null
        if (!expectedWindow || event.source !== expectedWindow) return
        if (event.origin !== 'null' && event.origin !== '') return
        const rawData = event.data
        if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return
        const envelope = rawData as Record<string, unknown>
        if (envelope.jsonrpc !== '2.0' || typeof envelope.method !== 'string') return
        const candidateAllowPin =
          envelope.id !== undefined && envelope.id !== null && envelope.method === 'ui/initialize'
        if (!verifySandboxedWidgetOrigin(event, expectedWindow, originPinRef.current, candidateAllowPin)) {
          return
        }
        let rpc: ReturnType<typeof parseMcpAppJsonRpcMessage>
        try {
          rpc = parseMcpAppJsonRpcMessage(rawData)
        } catch {
          return
        }
        if (!rpc) return

        if (rpc.kind === 'notification') {
          if (rpc.method === 'ui/notifications/initialized') {
            if (!mcpInitializedRef.current) {
              mcpInitializedRef.current = true
              const feed = initialMcpFeedRef.current
              if (feed) {
                postToApp(buildMcpAppJsonRpcNotification('ui/notifications/tool-input', { arguments: feed.arguments }))
                postToApp(buildMcpAppJsonRpcNotification('ui/notifications/tool-result', { ...feed.result }))
              }
            }
            return
          }
          if (rpc.method === 'ui/notifications/size-changed') {
            const rawHeight = rpc.params.height
            if (typeof rawHeight === 'number' && Number.isFinite(rawHeight) && rawHeight > 0) {
              const minFloor = Math.max(MIN_INLINE_HEIGHT, record.artifact.mcpApp?.minFrameHeight ?? MIN_INLINE_HEIGHT)
              const clamped = Math.min(Math.max(Math.round(rawHeight), minFloor), MAX_SAFE_INLINE_HEIGHT)
              if (Math.abs(clamped - record.inlineHeight) >= 2) {
                record.inlineHeight = clamped
                syncInstancePlacement(record)
                notifyStoreChanged()
              }
            }
          }
          return
        }

        if (rpc.kind !== 'request') return

        void (async () => {
          try {
            switch (rpc.method) {
              case 'ui/initialize': {
                const appCaps = rpc.params.appCapabilities
                if (appCaps && typeof appCaps === 'object' && Array.isArray((appCaps as Record<string, unknown>).availableDisplayModes)) {
                  const declared = ((appCaps as Record<string, unknown>).availableDisplayModes as unknown[])
                    .filter((m): m is 'inline' | 'fullscreen' => m === 'inline' || m === 'fullscreen')
                  if (declared.length > 0) mcpAllowedModesRef.current = declared
                }
                postToApp(
                  buildMcpAppJsonRpcResult(rpc.id, {
                    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                    hostInfo: { name: 'HongBaoShu', version: '0.1.0' },
                    hostCapabilities: buildMcpAppsHostCapabilities(),
                    hostContext: buildHostContext(true),
                  }),
                )
                return
              }
              case 'tools/call': {
                if (!record.sessionId || typeof window.workbench?.genUiMcpCallTool !== 'function') {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INTERNAL_ERROR, 'MCP tool bridge unavailable'))
                  return
                }
                const toolName = typeof rpc.params.name === 'string' ? rpc.params.name : ''
                const toolArgs = rpc.params.arguments && typeof rpc.params.arguments === 'object' && !Array.isArray(rpc.params.arguments)
                  ? (rpc.params.arguments as Record<string, unknown>)
                  : undefined
                const res = await window.workbench.genUiMcpCallTool({
                  sessionId: record.sessionId,
                  artifactId: record.artifact.artifactId,
                  revision: record.artifact.revision,
                  name: toolName,
                  ...(toolArgs ? { arguments: toolArgs } : {}),
                })
                if (!res.ok) {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INTERNAL_ERROR, res.error.message))
                  return
                }
                postToApp(buildMcpAppJsonRpcResult(rpc.id, res.value))
                return
              }
              case 'resources/read': {
                if (!record.sessionId || typeof window.workbench?.genUiMcpReadResource !== 'function') {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INTERNAL_ERROR, 'MCP resource bridge unavailable'))
                  return
                }
                const uri = typeof rpc.params.uri === 'string' ? rpc.params.uri : ''
                const res = await window.workbench.genUiMcpReadResource({
                  sessionId: record.sessionId,
                  artifactId: record.artifact.artifactId,
                  revision: record.artifact.revision,
                  uri,
                })
                if (!res.ok) {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INTERNAL_ERROR, res.error.message))
                  return
                }
                postToApp(buildMcpAppJsonRpcResult(rpc.id, res.value))
                return
              }
              case 'resources/list': {
                if (!record.sessionId || typeof window.workbench?.genUiMcpListResources !== 'function') {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INTERNAL_ERROR, 'MCP resource bridge unavailable'))
                  return
                }
                const cursor = typeof rpc.params.cursor === 'string' ? rpc.params.cursor : undefined
                const res = await window.workbench.genUiMcpListResources({
                  sessionId: record.sessionId,
                  artifactId: record.artifact.artifactId,
                  revision: record.artifact.revision,
                  ...(cursor ? { cursor } : {}),
                })
                if (!res.ok) {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INTERNAL_ERROR, res.error.message))
                  return
                }
                postToApp(buildMcpAppJsonRpcResult(rpc.id, res.value))
                return
              }
              case 'ui/update-model-context': {
                const summary = formatMcpAppModelContextSummary(rpc.params, GEN_UI_MAX_MODEL_SUMMARY_BYTES)
                if (record.sessionId && typeof window.workbench?.genUiWriteState === 'function') {
                  const res = await window.workbench.genUiWriteState({
                    sessionId: record.sessionId,
                    artifactId: record.artifact.artifactId,
                    revision: record.artifact.revision,
                    bundleDigest: record.artifact.bundleDigest,
                    title: record.artifact.title,
                    modelSummary: summary || null,
                  })
                  if (!res.ok) {
                    postToApp(
                      buildMcpAppJsonRpcError(
                        rpc.id,
                        MCP_JSON_RPC_ERRORS.INTERNAL_ERROR,
                        res.error?.message || 'Failed to persist model context',
                      ),
                    )
                    return
                  }
                }
                if (summary) {
                  record.latestSummary = summary
                  notifyStoreChanged()
                }
                postToApp(buildMcpAppJsonRpcResult(rpc.id, {}))
                return
              }
              case 'ui/set-widget-state':
              case 'hbs/set-widget-state': {
                const rawState = rpc.params.widgetState
                if (rawState !== null && (typeof rawState !== 'object' || Array.isArray(rawState))) {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INVALID_PARAMS, 'widgetState must be a JSON object or null'))
                  return
                }
                let serialized = ''
                if (rawState) {
                  try {
                    serialized = JSON.stringify(rawState)
                  } catch {
                    postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INVALID_PARAMS, 'widgetState must be JSON-serializable'))
                    return
                  }
                }
                if (serialized && new TextEncoder().encode(serialized).byteLength > GEN_UI_MAX_UI_STATE_BYTES) {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INVALID_PARAMS, 'widgetState exceeds 16 KB'))
                  return
                }
                const nextState = rawState ? (JSON.parse(serialized) as Record<string, unknown>) : null
                if (record.sessionId && typeof window.workbench?.genUiWriteState === 'function') {
                  const res = await window.workbench.genUiWriteState({
                    sessionId: record.sessionId,
                    artifactId: record.artifact.artifactId,
                    revision: record.artifact.revision,
                    bundleDigest: record.artifact.bundleDigest,
                    title: record.artifact.title,
                    uiState: nextState,
                  })
                  if (!res.ok) {
                    postToApp(
                      buildMcpAppJsonRpcError(
                        rpc.id,
                        MCP_JSON_RPC_ERRORS.INTERNAL_ERROR,
                        res.error?.message || 'Failed to persist widget state',
                      ),
                    )
                    return
                  }
                }
                savedUiStateRef.current = nextState
                postToApp(buildMcpAppJsonRpcResult(rpc.id, {}))
                return
              }
              case 'ui/message': {
                const promptText = formatMcpAppModelContextSummary(rpc.params, GEN_UI_MAX_MODEL_SUMMARY_BYTES)
                if (!promptText) {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INVALID_PARAMS, 'Empty message content'))
                  return
                }
                const panelReg = pickActivePanelSlotRegistration(record.panelSlots)
                if (panelReg?.onDraftAction) {
                  panelReg.onDraftAction({
                    mode: 'fill_prompt',
                    summaryText: promptText,
                    promptText,
                  })
                } else {
                  deliverDraftActionToComposer({
                    sessionId: record.sessionId,
                    messageId: record.messageId,
                    title: record.artifact.title,
                    revision: record.artifact.revision,
                    mode: 'fill_prompt',
                    summaryText: promptText,
                    promptText,
                  })
                }
                postToApp(buildMcpAppJsonRpcResult(rpc.id, {}))
                return
              }
              case 'ui/open-link': {
                const url = typeof rpc.params.url === 'string' ? rpc.params.url.trim() : ''
                if (!url || !/^https?:\/\//iu.test(url)) {
                  postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INVALID_PARAMS, 'Only http(s) links are supported'))
                  return
                }
                if (typeof window.workbench?.genUiMcpOpenLink === 'function') {
                  const res = await window.workbench.genUiMcpOpenLink({ url })
                  if (!res.ok) {
                    postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.INVALID_PARAMS, res.error.message))
                    return
                  }
                }
                postToApp(buildMcpAppJsonRpcResult(rpc.id, {}))
                return
              }
              case 'ui/request-display-mode': {
                const requested = rpc.params.mode
                const current = currentDisplayMode()
                if (requested === 'fullscreen' && mcpAllowedModesRef.current.includes('fullscreen')) {
                  openGenUiWorkbenchView(record.artifact, record.sessionId, record.messageId)
                  postToApp(buildMcpAppJsonRpcResult(rpc.id, { mode: 'fullscreen' }))
                  pushHostContextUpdate()
                  return
                }
                if (requested === 'inline' && mcpAllowedModesRef.current.includes('inline')) {
                  const panelReg = pickActivePanelSlotRegistration(record.panelSlots)
                  if (panelReg?.onRequestClose) {
                    panelReg.onRequestClose()
                  } else {
                    closeGenUiWorkbenchView(record.instanceKey)
                  }
                  postToApp(buildMcpAppJsonRpcResult(rpc.id, { mode: 'inline' }))
                  pushHostContextUpdate()
                  return
                }
                postToApp(buildMcpAppJsonRpcResult(rpc.id, { mode: current }))
                return
              }
              default:
                postToApp(buildMcpAppJsonRpcError(rpc.id, MCP_JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not supported: ${rpc.method}`))
            }
          } catch (error) {
            postToApp(
              buildMcpAppJsonRpcError(
                rpc.id,
                MCP_JSON_RPC_ERRORS.INTERNAL_ERROR,
                error instanceof Error ? error.message : 'Internal host error',
              ),
            )
          }
        })()
      }

      syncIframeScrolling(currentDisplayMode() === 'fullscreen' ? 'panel' : 'inline')
      record.onPlacementModeChange = (mode) => {
        syncIframeScrolling(mode)
        pushHostContextUpdate()
      }
      pushThemeUpdateRef.current = pushHostContextUpdate
      window.addEventListener('message', onMcpMessage)
      const releaseTheme = observeExtensionUiEnvironment(() => pushHostContextUpdate())
      pushHostContextUpdate()
      return () => {
        pushThemeUpdateRef.current = null
        record.onPlacementModeChange = undefined
        window.removeEventListener('message', onMcpMessage)
        releaseTheme()
      }
    }

    const runtime = record.sessionId ? createRuntimePort({
      sessionId: record.sessionId, owner: 'gen-ui', key: record.instanceKey, label: record.artifact.title,
      revision: record.artifact.revision, messageId: record.messageId,
    }, value => {
      const frame = iframeRef.current?.contentWindow
      if (!frame) throw new Error('runtime_unavailable')
      frame.postMessage({ channel: 'hbs:runtime-command', value }, '*')
    }, () => !!iframeRef.current?.isConnected && record.placementMode !== 'parked' &&
      !!(pickPanelSlot(record.panelSlots) || pickInlineSlot(record.inlineSlots))) : null

    const currentPlacementMode = (): 'inline' | 'panel' =>
      pickPanelSlot(record.panelSlots) !== null ? 'panel' : 'inline'

    const sendTheme = (channel: 'hbs:gen-ui-init' | 'hbs:gen-ui-theme') => {
      const targetWindow = iframeRef.current?.contentWindow
      if (!targetWindow) return
      const env = readExtensionUiEnvironment()
      targetWindow.postMessage(
        {
          channel,
          themePreset: presetRef.current || env.theme || 'light',
          displayMode: currentPlacementMode(),
          language: env.language,
          fontScale: fontScaleRef.current,
          tokens: env.tokens,
          ...(channel === 'hbs:gen-ui-init' ? { uiState: savedUiStateRef.current } : {}),
        },
        '*',
      )
    }

    const onMessage = (event: MessageEvent) => {
      const expectedWindow = iframeRef.current?.contentWindow ?? null
      if (!expectedWindow || event.source !== expectedWindow) return
      if (event.origin !== 'null' && event.origin !== '') return
      const rawData = event.data
      if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return
      const envelope = rawData as Record<string, unknown>
      if (envelope.channel !== 'hbs:gen-ui' || typeof envelope.type !== 'string') return
      const allowPin = envelope.type === 'ui:ready' || envelope.type === 'ui:resize'
      if (!verifySandboxedWidgetOrigin(event, expectedWindow, originPinRef.current, allowPin)) {
        return
      }
      let parsed: ReturnType<typeof parseGenUiFrameMessage>
      try {
        if (envelope.type === 'runtime-preview:interaction') {
          record.hostElement.toggleAttribute('data-hbs-runtime-awake', envelope.active === true)
          return
        }
        if (envelope.type.startsWith('runtime-preview:')) {
          if (envelope.type === 'runtime-preview:close') record.hostElement.removeAttribute('data-hbs-runtime-awake')
          runtime?.receive(envelope)
          return
        }
        parsed = parseGenUiFrameMessage(rawData)
      } catch {
        return
      }
      if (!parsed) return
      if (parsed.type === 'ui:ready') {
        runtime?.close()
        sendTheme('hbs:gen-ui-init')
        return
      }
      if (parsed.type === 'ui:resize') {
        const inInline = pickPanelSlot(record.panelSlots) === null
        let minWidthUpdated = false
        if (inInline && parsed.width && parsed.width > record.intrinsicMinWidth) {
          record.intrinsicMinWidth = parsed.width
          minWidthUpdated = true
        }
        const clamped = Math.min(Math.max(parsed.height, MIN_INLINE_HEIGHT), MAX_SAFE_INLINE_HEIGHT)
        if (Math.abs(clamped - record.inlineHeight) >= 2 || minWidthUpdated) {
          record.inlineHeight = clamped
          syncInstancePlacement(record)
          notifyStoreChanged()
        }
        return
      }
      if (parsed.type === 'ui:set-state') {
        void (async () => {
          try {
            if (record.sessionId && typeof window.workbench?.genUiWriteState === 'function') {
              const res = await window.workbench.genUiWriteState({
                sessionId: record.sessionId,
                artifactId: record.artifact.artifactId,
                revision: record.artifact.revision,
                bundleDigest: record.artifact.bundleDigest,
                title: record.artifact.title,
                ...(parsed.uiState !== undefined ? { uiState: parsed.uiState } : {}),
                ...(parsed.modelSummary !== undefined ? { modelSummary: parsed.modelSummary } : {}),
              })
              if (!res.ok) return
            }
            if (parsed.uiState !== undefined) {
              savedUiStateRef.current = parsed.uiState
            }
            if (parsed.modelSummary !== undefined && parsed.modelSummary) {
              record.latestSummary = parsed.modelSummary
              notifyStoreChanged()
            }
          } catch {
            // Keep previously committed widget state intact if persistence rejects.
          }
        })()
        return
      }
      if (parsed.type === 'ui:draft-action') {
        if (parsed.summaryText) {
          record.latestSummary = parsed.summaryText
          notifyStoreChanged()
        }
        const panelReg = pickActivePanelSlotRegistration(record.panelSlots)
        if (panelReg?.onDraftAction) {
          panelReg.onDraftAction({
            mode: parsed.mode,
            summaryText: parsed.summaryText || record.latestSummary,
            ...(parsed.promptText ? { promptText: parsed.promptText } : {}),
            ...(parsed.label ? { label: parsed.label } : {}),
          })
        } else {
          deliverDraftActionToComposer({
            sessionId: record.sessionId,
            messageId: record.messageId,
            title: record.artifact.title,
            revision: record.artifact.revision,
            mode: parsed.mode,
            summaryText: parsed.summaryText || record.latestSummary,
            promptText: parsed.promptText,
            label: parsed.label,
          })
        }
      }
    }

    syncIframeScrolling(currentPlacementMode())
    record.onParked = runtime?.refreshAvailability
    record.onPlacementModeChange = (mode) => {
      runtime?.refreshAvailability()
      syncIframeScrolling(mode)
      sendTheme('hbs:gen-ui-theme')
    }
    pushThemeUpdateRef.current = () => sendTheme('hbs:gen-ui-theme')
    window.addEventListener('message', onMessage)
    const releaseTheme = observeExtensionUiEnvironment(() => sendTheme('hbs:gen-ui-theme'))
    sendTheme('hbs:gen-ui-theme')
    return () => {
      pushThemeUpdateRef.current = null
      record.onPlacementModeChange = undefined
      record.onParked = undefined
      window.removeEventListener('message', onMessage)
      runtime?.close()
      record.hostElement.removeAttribute('data-hbs-runtime-awake')
      releaseTheme()
    }
  }, [docState.status, docState.url, record])

  useEffect(() => {
    if (docState.status !== 'ready') return
    pushThemeUpdateRef.current?.()
  }, [docState.status, fontScale, resolvedThemePreset])

  if (docState.status === 'missing') {
    return (
      <div className="hbs-gen-ui-fallback" role="region" aria-label={record.artifact.title}>
        <div>{record.artifact.summaryText}</div>
        <div className="hbs-gen-ui-fallback-note">
          {uiText('交互资源包离线归档不可用，已展示摘要内容。')}
        </div>
      </div>
    )
  }

  if (docState.status === 'loading' || !docState.url) {
    return (
      <div className="hbs-gen-ui-fallback" role="status" aria-live="polite">
        <div className="hbs-gen-ui-fallback-note">{uiText('正在加载交互界面…')}</div>
      </div>
    )
  }

  const iframeAllow = record.artifact.bridgeProtocol === 'mcp-apps'
    ? buildMcpAppsIframeAllow(record.artifact.mcpApp?.permissions)
    : ''

  return (
    <iframe
      ref={iframeRef}
      className="hbs-gen-ui-iframe"
      sandbox="allow-scripts"
      {...(iframeAllow ? { allow: iframeAllow } : {})}
      src={docState.url}
      title={record.artifact.title}
    />
  )
}

/** Mounted once at the Workbench shell root to hold live Gen UI iframe portals across layouts. */
export function GenUiInstanceHost() {
  useRuntimeRequests()
  useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot)
  const parkingRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    parkingContainer = parkingRef.current
    if (parkingContainer) {
      for (const record of instances.values()) {
        syncInstancePlacement(record)
      }
    }
    return () => {
      if (parkingContainer === parkingRef.current) {
        parkingContainer = null
      }
    }
  }, [])

  return (
    <>
      <div ref={parkingRef} inert aria-hidden="true" className="hbs-gen-ui-parking" data-gen-ui-parking="true" />
      {[...instances.values()].map((record) =>
        createPortal(<GenUiSandboxedFrame record={record} />, record.hostElement, record.instanceKey),
      )}
    </>
  )
}

export function GenUiSlot({
  sessionId,
  messageId,
  artifact,
  mode,
  active = true,
  priority = 1,
  onDraftAction,
  onRequestClose,
}: {
  sessionId: string | null
  messageId?: string
  artifact: ChatDeliveredUiArtifact
  mode: 'inline' | 'panel'
  active?: boolean
  priority?: number
  onDraftAction?: (action: GenUiDraftActionPayload) => void
  onRequestClose?: () => void
}) {
  useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot)
  const uiText = usePrototypeText()
  const slotRef = useRef<HTMLDivElement>(null)
  const onDraftActionRef = useRef(onDraftAction)
  onDraftActionRef.current = onDraftAction
  const onRequestCloseRef = useRef(onRequestClose)
  onRequestCloseRef.current = onRequestClose
  const hasDraftAction = typeof onDraftAction === 'function'
  const hasRequestClose = typeof onRequestClose === 'function'
  const record = ensureGenUiInstance({ sessionId, messageId, artifact })

  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot) return
    const readSlotWidth = () => Math.round(slot.getBoundingClientRect().width || slot.clientWidth || 0)
    const registration: GenUiSlotRegistration = {
      active,
      priority,
      width: mode === 'inline' ? readSlotWidth() : 0,
      ...(mode === 'panel' && hasDraftAction ? { onDraftAction: (action) => onDraftActionRef.current?.(action) } : {}),
      ...(mode === 'panel' && hasRequestClose ? { onRequestClose: () => onRequestCloseRef.current?.() } : {}),
    }
    const targetMap = mode === 'panel' ? record.panelSlots : record.inlineSlots
    targetMap.set(slot, registration)
    if (syncInstancePlacement(record)) {
      notifyStoreChanged()
    }
    let ro: ResizeObserver | null = null
    if (mode === 'inline' && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        const nextWidth = readSlotWidth()
        if (nextWidth > 0 && Math.abs(nextWidth - registration.width) >= 1) {
          registration.width = nextWidth
          if (syncInstancePlacement(record)) {
            notifyStoreChanged()
          }
        }
      })
      ro.observe(slot)
    }
    return () => {
      ro?.disconnect()
      targetMap.delete(slot)
      if (syncInstancePlacement(record)) {
        notifyStoreChanged()
      }
    }
  }, [active, hasDraftAction, hasRequestClose, mode, priority, record])

  const displacedInline =
    mode === 'inline'
    && active
    && slotRef.current !== null
    && record.hostElement.parentElement !== slotRef.current
    && pickPanelSlot(record.panelSlots) === null
    && pickInlineSlot(record.inlineSlots) !== null

  return (
    <div
      ref={slotRef}
      data-gen-ui-slot={mode}
      data-gen-ui-key={record.instanceKey}
      style={
        mode === 'panel'
          ? { width: '100%', height: '100%', minHeight: 0, position: 'relative' }
          : displacedInline
            ? { width: '100%', position: 'relative' }
            : {
                width: '100%',
                height: `${record.inlineScaledHeight}px`,
                minHeight: `${record.inlineScaledHeight}px`,
                overflow: 'hidden',
                position: 'relative',
              }
      }
    >
      {displacedInline && (
        <div className="hbs-gen-ui-card-docked-banner">
          <span>{uiText('已在主对话区域展示（保持实时交互状态）')}</span>
        </div>
      )}
    </div>
  )
}

export function useGenUiLatestSummary(
  sessionId: string | null,
  artifact: ChatDeliveredUiArtifact,
): string {
  useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot)
  const key = genUiInstanceKey(sessionId, artifact.artifactId, artifact.revision)
  return instances.get(key)?.latestSummary ?? artifact.summaryText
}

export function GenUiWorkbenchView({ instance }: { instance: GenUiWorkbenchViewState }) {
  const scope = useWorkbenchStore(state => instance.sessionId && state.workbenchPanel.sessionId === instance.sessionId && state.currentSessionId !== instance.sessionId ? 'side' : 'main')
  const uiText = usePrototypeText()
  const panelOpen = useWorkbenchStore((state) => state.workbenchPanel.open)
  const latestSummary = useGenUiLatestSummary(instance.sessionId, instance.artifact)

  return (
    <section className="hbs-gen-ui-workbench-view" aria-label={instance.artifact.title}>
      <header className="hbs-gen-ui-workbench-bar">
        <div className="hbs-gen-ui-workbench-meta">
          <span className="hbs-gen-ui-workbench-title">{instance.artifact.title}</span>
          <span>v{instance.artifact.revision}</span>
        </div>
        <div className="hbs-gen-ui-workbench-actions">
          <button
            type="button"
            className="hbs-gen-ui-bar-btn"
            onClick={() =>
              deliverDraftActionToComposer({
                sessionId: instance.sessionId,
                messageId: instance.messageId,
                title: instance.artifact.title,
                revision: instance.artifact.revision,
                mode: 'attach_quote',
                summaryText: latestSummary,
              })
            }
          >
            <Quote size={12} aria-hidden="true" />
            <span>{uiText('带入草稿')}</span>
          </button>
          <button
            type="button"
            className="hbs-gen-ui-bar-btn"
            onClick={() => closeGenUiWorkbenchView(instance.instanceKey)}
          >
            <Minimize2 size={12} aria-hidden="true" />
            <span>{uiText('收回对话')}</span>
          </button>
        </div>
      </header>
      {panelOpen && <RuntimeControls runtimeKey={instance.instanceKey} scope={scope} />}
      <div className="hbs-gen-ui-workbench-slot">
        <GenUiSlot
          sessionId={instance.sessionId}
          messageId={instance.messageId}
          artifact={instance.artifact}
          mode="panel"
          active={panelOpen}
        />
      </div>
    </section>
  )
}
