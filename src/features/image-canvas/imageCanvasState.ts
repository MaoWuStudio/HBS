// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import { collectChatDeliveredArtifacts, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ChatAttachment, ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { insertComposerReference, type ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'
import { extractStreamingToolArguments, isRunningToolCall } from '@/features/chat/message-list/toolCallPresentation'
import { resolveRegisteredWorkspaceSystemPathRequest } from '@/features/workspace/workspaceSystemPathRequest'
import { useWorkbenchStore } from '@/store'

export const CANVAS_SELECTION_ATTACHMENT_PREFIX = 'canvas-sel:'

export function isCanvasSelectionAttachmentId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith(CANVAS_SELECTION_ATTACHMENT_PREFIX))
}

export function toCanvasSelectionAttachmentId(assetKey: string): string {
  return `${CANVAS_SELECTION_ATTACHMENT_PREFIX}${assetKey}`
}

export function buildImageCanvasAssetKey(
  workspacePath: string | undefined,
  artifactPath: string,
  callOrArtifactId: string,
): string {
  const normWs = (workspacePath ?? '').replace(/\\/gu, '/').toLowerCase()
  const normPath = artifactPath.replace(/\\/gu, '/')
  return `${normWs}::${normPath}::${callOrArtifactId}`
}

export type ImageCanvasViewMode = 'board' | 'focus'
export type ImageCanvasBackdropTone = 'auto' | 'checker' | 'light' | 'dark'
export type ImageCanvasPipMode = 'compact' | 'expanded' | 'minimized'

export interface ImageCanvasAsset {
  readonly key: string
  readonly artifact: ChatDeliveredArtifact
  readonly callId?: string | undefined
  readonly messageId: string
  readonly timestamp: number
  readonly title: string
  readonly prompt?: string | undefined
  readonly aspectRatioHint: number
  readonly transparentHint: boolean
  readonly source: ChatAttachmentSource | null
}

export interface ImageCanvasBatch {
  readonly id: string
  readonly timestamp: number
  readonly label: string
  readonly items: readonly ImageCanvasAsset[]
}

export interface SessionImageCanvasCollection {
  readonly batches: readonly ImageCanvasBatch[]
  readonly allAssets: readonly ImageCanvasAsset[]
  readonly runningCalls: readonly ToolCall[]
}

export interface ImageCanvasStoreSnapshot {
  readonly sessionId: string | null
  readonly viewMode: ImageCanvasViewMode
  readonly focusedKey: string | null
  readonly multiSelect: boolean
  readonly selectedKeys: readonly string[]
  readonly backdropTone: ImageCanvasBackdropTone
  readonly pipMode: ImageCanvasPipMode
}

const DEFAULT_SNAPSHOT: ImageCanvasStoreSnapshot = {
  sessionId: null,
  viewMode: 'board',
  focusedKey: null,
  multiSelect: false,
  selectedKeys: [],
  backdropTone: 'auto',
  pipMode: 'compact',
}

let currentSnapshot: ImageCanvasStoreSnapshot = DEFAULT_SNAPSHOT
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) {
    listener()
  }
}

function updateSnapshot(updater: (prev: ImageCanvasStoreSnapshot) => ImageCanvasStoreSnapshot): void {
  const next = updater(currentSnapshot)
  if (next === currentSnapshot) return
  currentSnapshot = next
  emitChange()
}

export function getImageCanvasState(): ImageCanvasStoreSnapshot {
  return currentSnapshot
}

export function useImageCanvasState(): ImageCanvasStoreSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getImageCanvasState,
    getImageCanvasState,
  )
}

export function resetImageCanvasStateForTests(): void {
  currentSnapshot = DEFAULT_SNAPSHOT
  emitChange()
}

export function setImageCanvasViewMode(viewMode: ImageCanvasViewMode): void {
  updateSnapshot((prev) => (prev.viewMode === viewMode ? prev : { ...prev, viewMode }))
}

export function setImageCanvasBackdropTone(backdropTone: ImageCanvasBackdropTone): void {
  updateSnapshot((prev) => (prev.backdropTone === backdropTone ? prev : { ...prev, backdropTone }))
}

export function setImageCanvasPipMode(pipMode: ImageCanvasPipMode): void {
  updateSnapshot((prev) => (prev.pipMode === pipMode ? prev : { ...prev, pipMode }))
}

export function ensureImageCanvasSessionScope(
  sessionId: string | null,
  fallbackFocusedKey: string | null,
): void {
  updateSnapshot((prev) => {
    if (prev.sessionId !== sessionId) {
      return {
        ...prev,
        sessionId,
        focusedKey: fallbackFocusedKey,
        multiSelect: false,
        selectedKeys: fallbackFocusedKey ? [fallbackFocusedKey] : [],
      }
    }
    if (!prev.focusedKey && fallbackFocusedKey) {
      return {
        ...prev,
        focusedKey: fallbackFocusedKey,
      }
    }
    return prev
  })
}

export function selectImageCanvasAsset(
  assetKey: string,
  options?: { readonly toggleInMultiSelect?: boolean; readonly sessionId?: string | null },
): readonly string[] {
  let resultingSelected: readonly string[] = [assetKey]
  updateSnapshot((prev) => {
    const sameSession = options?.sessionId === undefined || prev.sessionId === options.sessionId
    const baseSelected = sameSession ? prev.selectedKeys : []
    const multi = sameSession ? prev.multiSelect : false
    if (multi && options?.toggleInMultiSelect !== false) {
      const exists = baseSelected.includes(assetKey)
      const nextSelected = exists
        ? baseSelected.filter((key) => key !== assetKey)
        : [...baseSelected, assetKey]
      resultingSelected = nextSelected
      const nextFocused = exists
        ? nextSelected[nextSelected.length - 1] ?? prev.focusedKey
        : assetKey
      return {
        ...prev,
        ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        focusedKey: nextFocused,
        selectedKeys: nextSelected,
      }
    }
    resultingSelected = [assetKey]
    return {
      ...prev,
      ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      focusedKey: assetKey,
      selectedKeys: [assetKey],
    }
  })
  return resultingSelected
}

export function setImageCanvasMultiSelect(enabled: boolean): void {
  updateSnapshot((prev) => {
    if (prev.multiSelect === enabled) return prev
    if (!enabled) {
      const keep = prev.focusedKey
        ? [prev.focusedKey]
        : prev.selectedKeys.length > 0
          ? [prev.selectedKeys[prev.selectedKeys.length - 1]!]
          : []
      return {
        ...prev,
        multiSelect: false,
        focusedKey: keep[0] ?? prev.focusedKey,
        selectedKeys: keep,
      }
    }
    const seed = prev.selectedKeys.length > 0
      ? prev.selectedKeys
      : prev.focusedKey
        ? [prev.focusedKey]
        : []
    return {
      ...prev,
      multiSelect: true,
      selectedKeys: seed,
    }
  })
}

export function clearImageCanvasSelection(): void {
  updateSnapshot((prev) =>
    prev.selectedKeys.length === 0 ? prev : { ...prev, selectedKeys: [] },
  )
}

export function openImageCanvasSurface(options?: {
  readonly sessionId?: string | null | undefined
  readonly focusAssetKey?: string | null | undefined
  readonly viewMode?: ImageCanvasViewMode | undefined
  readonly placement?: 'docked' | 'expanded' | undefined
}): void {
  const store = useWorkbenchStore.getState()
  const targetSessionId = options?.sessionId !== undefined ? options.sessionId : store.currentSessionId
  updateSnapshot((prev) => {
    const nextSessionId = targetSessionId ?? null
    const nextFocus = options?.focusAssetKey !== undefined
      ? options.focusAssetKey
      : prev.sessionId === nextSessionId
        ? prev.focusedKey
        : null
    return {
      ...prev,
      sessionId: nextSessionId,
      viewMode: options?.viewMode ?? 'board',
      focusedKey: nextFocus,
      multiSelect: false,
      selectedKeys: nextFocus ? [nextFocus] : [],
    }
  })
  const currentPlacement = store.workbenchPanel.placement
  const targetPlacement = options?.placement ?? (currentPlacement === 'expanded' ? 'expanded' : 'docked')
  store.openWorkbenchSurface('images', { placement: targetPlacement })
}

function clampAspectRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 1
  return Math.min(2.35, Math.max(0.62, ratio))
}

function parseCallGeometry(args: Record<string, unknown>): {
  aspectRatioHint: number
  transparentHint: boolean
} {
  const transparentHint =
    typeof args.background === 'string' && args.background.trim().toLowerCase() === 'transparent'
  const rawAspect = typeof args.aspectRatio === 'string' ? args.aspectRatio.trim() : ''
  const aspectMatch = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/u.exec(rawAspect)
  if (aspectMatch) {
    const w = Number(aspectMatch[1])
    const h = Number(aspectMatch[2])
    if (w > 0 && h > 0) {
      return { aspectRatioHint: clampAspectRatio(w / h), transparentHint }
    }
  }
  const rawSize = typeof args.size === 'string' ? args.size.trim() : ''
  const sizeMatch = /^(\d+)\s*[xX×]\s*(\d+)$/u.exec(rawSize)
  if (sizeMatch) {
    const w = Number(sizeMatch[1])
    const h = Number(sizeMatch[2])
    if (w > 0 && h > 0) {
      return { aspectRatioHint: clampAspectRatio(w / h), transparentHint }
    }
  }
  return { aspectRatioHint: 1, transparentHint }
}

function extractCallArgs(call: ToolCall): Record<string, unknown> {
  if (call.arguments && Object.keys(call.arguments).length > 0) return call.arguments
  return extractStreamingToolArguments(call.argumentsJson) ?? {}
}

function formatBatchTimestamp(timestamp: number, locale = 'zh-CN'): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(timestamp))
  } catch {
    return new Date(timestamp).toLocaleString()
  }
}

export function collectSessionImageBatches(input: {
  readonly messages: readonly ChatMessage[]
  readonly workspaceRoot?: string | undefined
  readonly workspaces: readonly { readonly path: string }[]
  readonly worktrees: Readonly<Record<string, { readonly path: string }>>
  readonly locale?: string | undefined
}): SessionImageCanvasCollection {
  const { messages, workspaceRoot, workspaces, worktrees, locale } = input
  const batches: ImageCanvasBatch[] = []
  const allAssets: ImageCanvasAsset[] = []
  const runningCalls: ToolCall[] = []
  const seenAssetKeys = new Set<string>()
  const seenRunningIds = new Set<string>()

  let currentBatchItems: ImageCanvasAsset[] = []
  let currentBatchId = 'batch-0'
  let currentBatchTimestamp = 0

  const flushBatch = () => {
    if (currentBatchItems.length === 0) return
    batches.push({
      id: currentBatchId,
      timestamp: currentBatchTimestamp,
      label: formatBatchTimestamp(currentBatchTimestamp, locale),
      items: currentBatchItems,
    })
    currentBatchItems = []
  }

  for (const message of messages) {
    if (message.role === 'user') {
      flushBatch()
      currentBatchId = `batch-${message.id}`
      currentBatchTimestamp = message.timestamp || Date.now()
      continue
    }
    if (message.role !== 'assistant') continue
    if (!currentBatchTimestamp && message.timestamp) {
      currentBatchTimestamp = message.timestamp
    }

    for (const call of message.toolCalls ?? []) {
      if (call.name === GENERATE_IMAGE_TOOL_NAME && isRunningToolCall(call) && !seenRunningIds.has(call.id)) {
        seenRunningIds.add(call.id)
        runningCalls.push(call)
      }
      if (call.status !== 'completed') continue
      const delivered = collectChatDeliveredArtifacts([call]).filter((item) => item.kind === 'image')
      if (delivered.length === 0) continue

      const args = extractCallArgs(call)
      const { aspectRatioHint, transparentHint } = parseCallGeometry(args)
      const callTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined
      const callPrompt = typeof args.prompt === 'string' && args.prompt.trim() ? args.prompt.trim() : undefined

      for (const artifact of delivered) {
        const capturedRoot = artifact.workspacePath || workspaceRoot
        const roots = capturedRoot ? [{ path: capturedRoot }] : [...workspaces, ...Object.values(worktrees)]
        const target = resolveRegisteredWorkspaceSystemPathRequest(roots, artifact.path)
        const source: ChatAttachmentSource | null = target
          ? { workspacePath: target.folderPath, relativePath: target.relativePath }
          : null
        const key = buildImageCanvasAssetKey(capturedRoot, artifact.path, call.id || artifact.id)
        if (seenAssetKeys.has(key)) continue
        seenAssetKeys.add(key)

        const asset: ImageCanvasAsset = {
          key,
          artifact,
          callId: call.id,
          messageId: message.id,
          timestamp: message.timestamp || currentBatchTimestamp || Date.now(),
          title: callTitle ?? (artifact.name || '生成的图片'),
          prompt: callPrompt,
          aspectRatioHint,
          transparentHint,
          source,
        }
        currentBatchItems.push(asset)
        allAssets.push(asset)
      }
    }
  }

  flushBatch()

  return {
    batches,
    allAssets,
    runningCalls,
  }
}

function parseInlineDataUrl(dataUrl: string | undefined): { mimeType: string; base64: string } | null {
  if (!dataUrl || !dataUrl.startsWith('data:')) return null
  const comma = dataUrl.indexOf(',')
  if (comma <= 5) return null
  const header = dataUrl.slice(5, comma)
  if (!/;base64$/iu.test(header)) return null
  const mimeType = header.replace(/;base64$/iu, '').trim() || 'image/png'
  const base64 = dataUrl.slice(comma + 1).trim()
  if (!base64) return null
  return { mimeType, base64 }
}

export async function resolveImageCanvasAttachmentPayload(
  asset: ImageCanvasAsset,
  previewUrl?: string | undefined,
): Promise<(ChatAttachment & { readonly canvasSelectionId: string }) | null> {
  const canvasSelectionId = toCanvasSelectionAttachmentId(asset.key)
  if (asset.source && typeof window !== 'undefined' && typeof window.workbench?.captureChatFileAttachment === 'function') {
    try {
      const captured = await window.workbench.captureChatFileAttachment(asset.source, undefined, true)
      if (captured) {
        return {
          ...captured,
          type: 'image',
          canvasSelectionId,
        }
      }
    } catch {
      // Fall back to inline data URL payload when available.
    }
  }
  const inline = parseInlineDataUrl(previewUrl)
  if (!inline) return null
  return {
    type: 'image',
    name: asset.artifact.name || asset.title,
    mimeType: inline.mimeType,
    content: inline.base64,
    ...(asset.source ? { source: asset.source } : {}),
    canvasSelectionId,
  }
}

let syncTicket = 0

export async function syncCanvasAssetsToComposerDraft(input: {
  readonly assets: readonly ImageCanvasAsset[]
  readonly previews: Readonly<Record<string, string>>
  readonly sessionId?: string | null | undefined
  readonly scope?: 'main' | 'side' | undefined
}): Promise<void> {
  const myTicket = ++syncTicket
  const target: ComposerInsertionTarget = {
    scope: input.scope ?? 'main',
    sessionId: input.sessionId ?? null,
  }
  if (input.assets.length === 0) {
    insertComposerReference({ kind: 'canvas-selection', attachments: [] }, target)
    return
  }
  const resolved = await Promise.all(
    input.assets.map((asset) => resolveImageCanvasAttachmentPayload(asset, input.previews[asset.key])),
  )
  if (myTicket !== syncTicket) return
  const valid = resolved.filter(
    (item): item is ChatAttachment & { readonly canvasSelectionId: string } => item !== null,
  )
  insertComposerReference({ kind: 'canvas-selection', attachments: valid }, target)
}
