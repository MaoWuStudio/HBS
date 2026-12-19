// SPDX-License-Identifier: MPL-2.0
import { setTimeout as delay } from 'node:timers/promises'
import {
  type ComputerUseControlResult,
  type ComputerUseLeaseStatus,
  type ComputerUseStatusSnapshot,
  type ComputerUseTargetElementObservation,
  type ComputerUseTargetWindowObservation,
  createIdleComputerUseStatusSnapshot,
  type DesktopControllerIdentity,
} from '@shared/computer-use/computerUseState'
import type { ComputerUseToolName } from '@shared/computer-use/computerUseTools'
import {
  hexColorToRgbTuple,
  type ResolvedControlOverlayConfig,
} from '@shared/computer-use/controlOverlayTheme'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { McpOperationError } from '../tools/mcp/mcp-diagnostics'
import type { RuntimePromptImageDetail } from '@shared/runtime/context/runtimePromptImage'
import {
  createProviderImageSidecar,
  type ProviderImageSidecar,
} from '../providers/assets/provider-image-sidecar'
import {
  getComputerUseOverlayConfig,
  getComputerUsePluginSettings,
  isComputerUsePlatformSupported,
  isComputerUsePluginReady,
  onComputerUseOverlaySettingsChanged,
  onComputerUsePluginInvalidated,
} from './computer-use-plugin'
import {
  type ComputerUseStructuredElement,
  parseCompactObserveElements,
} from './computer-use-program-data'
import { desktopBackendUnavailableReason, type ComputerUseSidecarPathOptions } from './desktop-backend'
import {
  ComputerUseSidecarClient,
  type SidecarImageContentBlock,
  type SidecarTextContentBlock,
  type SidecarToolCallResult,
} from './sidecar-client'
import {
  ComputerUseCoordinateAnchorStore,
  type ComputerUseVisionBudget,
  createCropCoordinateAnchor,
  createSnapshotCoordinateAnchor,
  requiresPngImageSidecar,
  resolveComputerUseVisionBudget,
  rewriteObservationBodyCoordinatesForModel,
  type SidecarTargetSizing,
  toSidecarNormalizedPoint,
  toSidecarNormalizedRegion,
} from './vision-budget-adapter'

const MAX_CACHED_WINDOWS = 256
const MAX_DESKTOP_READ_WAIT_MS = 5_000
const MAX_CACHED_ELEMENT_SNAPSHOTS = 128
const MAX_TRACKED_ROOT_SESSIONS = 64
export const MAX_OBSERVE_ELEMENTS_TEXT_BYTES = 64 * 1024
const MAX_SINGLE_OBSERVE_LINE_BYTES = 4 * 1024
const OUTER_UNTRUSTED_OPEN = '<untrusted_ui_content>\n'
const OUTER_UNTRUSTED_CLOSE = '\n</untrusted_ui_content>'
const UNTRUSTED_TAG_RE = /^<untrusted_ui_content>([\s\S]*)<\/untrusted_ui_content>$/u
const PRIORITY_OBSERVE_LINE_RE = /\{[^}]*\b(?:focused|popup|folded=\+\d+)/u
const ELEMENT_REF_RE = /^@(?:(?<snapshot>[^\s:]+):)?(?<seq>\d+)$/u

export function canonicalizeWindowId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const body = trimmed.replace(/^hwnd:/iu, '').trim()
  if (/^0x[0-9a-f]+$/iu.test(body)) {
    try {
      const parsed = BigInt(body)
      if (parsed > 0n) {
        return `hwnd:0x${parsed.toString(16)}`
      }
    } catch {
      // Fall through to lowercase string normalization.
    }
  } else if (/^[0-9]+$/u.test(body)) {
    try {
      const parsed = BigInt(body)
      if (parsed > 0n) {
        return `hwnd:0x${parsed.toString(16)}`
      }
    } catch {
      // Fall through to lowercase string normalization.
    }
  }
  return trimmed.toLowerCase()
}

export class ComputerUseServiceError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
    readonly retryable = false,
    readonly targetStarted?: boolean,
  ) {
    super(message)
    this.name = 'ComputerUseServiceError'
  }
}

export interface ExecuteComputerUseToolInput {
  readonly approvedHostWindowId?: string
  readonly toolName: ComputerUseToolName
  readonly args: Readonly<Record<string, unknown>>
  readonly identity: DesktopControllerIdentity
  readonly apiProvider?: string
  readonly model?: string
  readonly signal?: AbortSignal
  readonly waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
}

export interface ExecuteComputerUseToolOutput {
  readonly ok: boolean
  readonly data: Record<string, unknown>
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly imageSidecar?: ProviderImageSidecar
}

interface PauseWaiter {
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeElementRef(ref: string): string {
  const trimmed = ref.trim()
  return /^snap_[0-9a-f]+:\d+$/u.test(trimmed) ? `@${trimmed}` : trimmed
}

function normalizeDesktopArguments(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'allow_protected_host_window' || key === '_overlay' || key === '_target_sizing') continue
    if (value === null || value === undefined) {
      continue
    }
    if (key === 'batch' && Array.isArray(value)) {
      normalized[key] = value.map(item => (isRecord(item) ? normalizeDesktopArguments(item) : item))
      continue
    }
    normalized[key] = typeof value === 'string' && (key === 'target_ref' || key === 'to_ref' || key === 'root_ref')
      ? normalizeElementRef(value)
      : value
  }
  return normalized
}

// Only passive reads use the host timer. Native act.wait_ms still waits for a target.
function prepareDesktopReadWait(tool: ComputerUseToolName, args: Record<string, unknown>): number {
  if ((tool !== 'observe' && tool !== 'window_manage') || args.wait_ms === undefined) return 0
  const ms = args.wait_ms
  delete args.wait_ms
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > MAX_DESKTOP_READ_WAIT_MS) {
    throw new ComputerUseServiceError('ERR_INVALID_ARGS', `Read wait_ms must be an integer from 0 to ${MAX_DESKTOP_READ_WAIT_MS}.`, true, false)
  }
  if (tool === 'window_manage') {
    const id = canonicalizeWindowId(args.window_id)
    const filtered = args.query !== undefined || args.cursor !== undefined || args.limit !== undefined
    if (args.op !== 'list' || (ms > 0 && (!id || filtered))) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Use wait_ms with list and a single window_id, without list filters or pagination.', true, false)
    }
    if (ms > 0) args.query = id
  }
  return ms
}

async function transcodeSidecarWebpImagesToPng(
  result: SidecarToolCallResult,
  signal: AbortSignal,
): Promise<SidecarToolCallResult> {
  if (!result.content.some(block => block.type === 'image' && block.mimeType.toLowerCase() === 'image/webp')) {
    return result
  }
  const { transformImageWithSharp } = await import('../providers/assets/sharp-runtime')
  const nextContent = []
  let changed = false
  for (const block of result.content) {
    signal.throwIfAborted()
    if (block.type !== 'image' || block.mimeType.toLowerCase() !== 'image/webp') {
      nextContent.push(block)
      continue
    }
    try {
      const webpBytes = Buffer.from(block.data, 'base64')
      const pngBytes = await transformImageWithSharp(
        {
          buffer: webpBytes,
          format: { kind: 'png', compressionLevel: 6 },
        },
        signal,
      )
      nextContent.push({
        ...block,
        mimeType: 'image/png',
        data: pngBytes.toString('base64'),
      })
      pngBytes.fill(0)
      changed = true
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && error.name === 'AbortError') throw error
      nextContent.push(block)
    }
  }
  return changed ? { ...result, content: nextContent } : result
}

export function unwrapUntrustedUiTextForHostDisplay(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  const match = UNTRUSTED_TAG_RE.exec(trimmed)
  const inner = match ? match[1]! : trimmed
  return inner
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .trim()
}

export interface BoundedObserveElementsText {
  readonly text: string
  readonly truncated: boolean
  readonly originalBytes: number
  readonly retainedBytes: number
  readonly omittedLineCount: number
  readonly warning?: string
}

function sliceUtf8PrefixByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return ''
  let low = 0
  let high = Math.min(text.length, maxBytes)
  if (high === text.length && Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    let safeMid = mid
    if (safeMid > 0 && safeMid < text.length) {
      const prevCode = text.charCodeAt(safeMid - 1)
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        safeMid -= 1
      }
    }
    if (safeMid <= low) {
      const firstCode = text.charCodeAt(low)
      const step = firstCode >= 0xd800 && firstCode <= 0xdbff ? 2 : 1
      if (
        low + step <= text.length
        && Buffer.byteLength(text.slice(0, low + step), 'utf8') <= maxBytes
      ) {
        low += step
      }
      break
    }
    if (Buffer.byteLength(text.slice(0, safeMid), 'utf8') <= maxBytes) {
      low = safeMid
    } else {
      high = safeMid - 1
    }
  }
  return text.slice(0, low)
}

function clampSingleObserveLine(
  line: string,
  maxLineBytes: number,
): { readonly line: string; readonly clamped: boolean } {
  if (line.length * 3 <= maxLineBytes) {
    return { line, clamped: false }
  }
  const lineBytes = Buffer.byteLength(line, 'utf8')
  if (lineBytes <= maxLineBytes) {
    return { line, clamped: false }
  }

  const marker = ` …[line_truncated total_bytes=${lineBytes}]`
  const closeTag = '</untrusted_ui_content>'
  const prefixBudget = Math.max(
    48,
    maxLineBytes - Buffer.byteLength(marker, 'utf8') - Buffer.byteLength(closeTag, 'utf8'),
  )
  let prefix = sliceUtf8PrefixByCodePoints(line, prefixBudget)
  const lastLt = prefix.lastIndexOf('<')
  const lastGt = prefix.lastIndexOf('>')
  if (lastLt > lastGt) {
    prefix = prefix.slice(0, lastLt)
  }
  const openCount = prefix.split('<untrusted_ui_content>').length - 1
  const closeCount = prefix.split(closeTag).length - 1
  const suffix = openCount > closeCount ? `${marker}${closeTag}` : marker
  return {
    line: `${prefix}${suffix}`,
    clamped: true,
  }
}

function isPriorityObserveLine(line: string): boolean {
  return line.startsWith('#') || PRIORITY_OBSERVE_LINE_RE.test(line)
}

export function boundObserveElementsText(
  elementsText: string,
  maxBytes = MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
  originalBytesOverride?: number,
): BoundedObserveElementsText {
  const currentBytes = Buffer.byteLength(elementsText, 'utf8')
  const originalBytes = originalBytesOverride ?? currentBytes
  if (!elementsText || (currentBytes <= maxBytes && originalBytes <= maxBytes)) {
    return {
      text: elementsText,
      truncated: false,
      originalBytes,
      retainedBytes: currentBytes,
      omittedLineCount: 0,
    }
  }

  const isOuterBlockWrapped = (
    elementsText.startsWith(OUTER_UNTRUSTED_OPEN)
    && elementsText.endsWith(OUTER_UNTRUSTED_CLOSE)
    && elementsText.indexOf('<untrusted_ui_content>', OUTER_UNTRUSTED_OPEN.length) === -1
    && !elementsText.slice(OUTER_UNTRUSTED_OPEN.length, elementsText.length - OUTER_UNTRUSTED_CLOSE.length).includes('</untrusted_ui_content>')
  )
  const sourceBody = isOuterBlockWrapped
    ? elementsText.slice(OUTER_UNTRUSTED_OPEN.length, elementsText.length - OUTER_UNTRUSTED_CLOSE.length)
    : elementsText
  const wrapperBytes = isOuterBlockWrapped
    ? Buffer.byteLength(OUTER_UNTRUSTED_OPEN, 'utf8') + Buffer.byteLength(OUTER_UNTRUSTED_CLOSE, 'utf8')
    : 0
  const footerReserveBytes = 280 + wrapperBytes
  const bodyBudgetBytes = Math.max(0, maxBytes - footerReserveBytes)
  const maxSingleLineBytes = Math.max(
    128,
    Math.min(MAX_SINGLE_OBSERVE_LINE_BYTES, Math.floor(Math.max(256, bodyBudgetBytes) * 0.6)),
  )
  const rawLines = sourceBody.split('\n')
  const selected = new Map<number, string>()
  let usedBodyBytes = 0
  let clampedAnyLine = false

  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index]!
    if (!isPriorityObserveLine(rawLine)) continue
    const { line, clamped } = clampSingleObserveLine(rawLine, maxSingleLineBytes)
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const sepBytes = selected.size > 0 ? 1 : 0
    if (usedBodyBytes + sepBytes + lineBytes <= bodyBudgetBytes) {
      selected.set(index, line)
      usedBodyBytes += sepBytes + lineBytes
      if (clamped) clampedAnyLine = true
    }
  }

  for (let index = 0; index < rawLines.length; index += 1) {
    if (selected.has(index)) continue
    const rawLine = rawLines[index]!
    const { line, clamped } = clampSingleObserveLine(rawLine, maxSingleLineBytes)
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const sepBytes = selected.size > 0 ? 1 : 0
    if (usedBodyBytes + sepBytes + lineBytes <= bodyBudgetBytes) {
      selected.set(index, line)
      usedBodyBytes += sepBytes + lineBytes
      if (clamped) clampedAnyLine = true
    } else {
      break
    }
  }

  const retainedLines: string[] = []
  for (let index = 0; index < rawLines.length; index += 1) {
    const kept = selected.get(index)
    if (kept !== undefined) {
      retainedLines.push(kept)
    }
  }

  const omittedLineCount = rawLines.length - retainedLines.length
  const footer = `# [elements_text_truncated: omitted ${omittedLineCount} of ${rawLines.length} lines (original_bytes=${originalBytes}); pass root_ref="@<snapshot_id>:<seq>" with mode="full" or inspect_visual]`
  const retainedBody = retainedLines.join('\n')
  const wrappedBody = isOuterBlockWrapped
    ? `${OUTER_UNTRUSTED_OPEN}${retainedBody}${OUTER_UNTRUSTED_CLOSE}`
    : retainedBody
  const assembled = retainedLines.length > 0
    ? `${wrappedBody}\n${footer}`
    : sliceUtf8PrefixByCodePoints(footer, maxBytes)
  const retainedBytes = Buffer.byteLength(assembled, 'utf8')
  const warning = `Host safety fuse bounded elements_text from ${originalBytes} bytes to ${retainedBytes} bytes (omitted ${omittedLineCount} lines${clampedAnyLine ? ', clamped oversized line values' : ''}). Pass root_ref with mode="full" or use inspect_visual for dense subtrees.`

  return {
    text: assembled,
    truncated: true,
    originalBytes,
    retainedBytes,
    omittedLineCount,
    warning,
  }
}

function readCoordinatePair(value: unknown, label: string): readonly [number, number] {
  if (
    !Array.isArray(value)
    || value.length !== 2
    || typeof value[0] !== 'number'
    || typeof value[1] !== 'number'
    || !Number.isFinite(value[0])
    || !Number.isFinite(value[1])
  ) {
    throw new ComputerUseServiceError(
      'ERR_INVALID_ARGS',
      `${label} must be a 2-number [x, y] coordinate array.`,
      true,
    )
  }
  return [value[0], value[1]] as const
}

function readRegionQuad(value: unknown): readonly [number, number, number, number] {
  if (
    !Array.isArray(value)
    || value.length !== 4
    || value.some(item => typeof item !== 'number' || !Number.isFinite(item))
  ) {
    throw new ComputerUseServiceError(
      'ERR_INVALID_ARGS',
      'region must be a 4-number [x1, y1, x2, y2] coordinate array.',
      true,
    )
  }
  return [
    value[0] as number,
    value[1] as number,
    value[2] as number,
    value[3] as number,
  ] as const
}

function resolveEffectiveObserveSizing(
  budget: Readonly<ComputerUseVisionBudget>,
  requestedResolution: unknown,
): Readonly<SidecarTargetSizing> {
  const baseSizing = budget.targetSizing
  const preserveAutoDetail = baseSizing.detail_hint === 'auto'
  const capAtBaseEdge = budget.preferredCoordinateMode === 'sent_image_px'

  if (requestedResolution === 'low') {
    return Object.freeze({
      max_long_edge: Math.min(baseSizing.max_long_edge, 560),
      ...(baseSizing.grid_multiple ? { grid_multiple: baseSizing.grid_multiple } : {}),
      detail_hint: preserveAutoDetail ? ('auto' as const) : ('low' as const),
    })
  }
  if (requestedResolution === 'ultra_high') {
    return Object.freeze({
      max_long_edge: capAtBaseEdge
        ? baseSizing.max_long_edge
        : Math.max(baseSizing.max_long_edge, 2_560),
      ...(baseSizing.grid_multiple ? { grid_multiple: baseSizing.grid_multiple } : {}),
      detail_hint: preserveAutoDetail ? ('auto' as const) : ('original' as const),
    })
  }
  if (requestedResolution === 'medium') {
    return Object.freeze({
      max_long_edge: Math.min(baseSizing.max_long_edge, 1_024),
      ...(baseSizing.grid_multiple ? { grid_multiple: baseSizing.grid_multiple } : {}),
      detail_hint: preserveAutoDetail
        ? ('auto' as const)
        : (baseSizing.detail_hint === 'original' ? ('high' as const) : baseSizing.detail_hint),
    })
  }
  return baseSizing
}

export function toSidecarOverlayWire(
  config: ResolvedControlOverlayConfig,
): Record<string, unknown> {
  return {
    enabled: config.enabled,
    lock_input: config.lockInput,
    shield_style: config.shieldStyle,
    primary_rgb: [...hexColorToRgbTuple(config.theme.primaryColor)],
    active_rgb: [...hexColorToRgbTuple(config.theme.activeColor)],
    glow_radius_px: config.theme.glowRadiusPx,
    breathing_period_ms: config.theme.breathingPeriodMs,
    shimmer_period_ms: config.theme.shimmerPeriodMs,
    shimmer_intensity: config.theme.shimmerIntensity,
    veil_rgb: [...hexColorToRgbTuple(config.theme.veilColor)],
    veil_opacity: config.theme.veilOpacity,
    cursor_rgb: [...hexColorToRgbTuple(config.theme.cursorColor)],
  }
}

export class ComputerUseService {
  readonly #client: ComputerUseSidecarClient
  readonly #anchorStore = new ComputerUseCoordinateAnchorStore()
  readonly #windowsById = new BoundedLruMap<string, ComputerUseTargetWindowObservation>(MAX_CACHED_WINDOWS)
  readonly #elementsBySnapshotKey = new BoundedLruMap<string, readonly ComputerUseStructuredElement[]>(MAX_CACHED_ELEMENT_SNAPSHOTS)
  readonly #latestSnapshotByRootSession = new BoundedLruMap<string, string>(MAX_TRACKED_ROOT_SESSIONS)
  readonly #executionQueues = new Map<string, Promise<void>>()
  #stopRevision = 0
  readonly #listeners = new Set<(snapshot: ComputerUseStatusSnapshot) => void>()
  readonly #pauseWaiters = new Set<PauseWaiter>()
  readonly #userWaitCounts = new Map<string, number>()
  #windowHandoff = false

  #revision = 0
  #status: ComputerUseLeaseStatus = 'idle'
  #preview: { id: string; data: string; windowId: string | null; rendered?: Promise<string | null> } | null = null
  #holder: DesktopControllerIdentity | null = null
  #turnFinishedWhilePaused = false
  #targetWindowId: string | null = null
  #targetWindowTitle: string | null = null
  #activeToolName: ComputerUseToolName | null = null
  #activeStepTitle: string | null = null
  #stepCount = 0
  #lastError: string | null = null
  #lastSyncedOverlayKey: string | null = null
  #inFlightAbortController: AbortController | null = null
  #unsubscribePluginInvalidation: (() => void) | null = null
  #unsubscribeOverlaySettings: (() => void) | null = null

  constructor(options?: {
    readonly sidecarClient?: ComputerUseSidecarClient
    readonly pathOptions?: ComputerUseSidecarPathOptions
  }) {
    this.#client = options?.sidecarClient ?? new ComputerUseSidecarClient({
      ...options?.pathOptions,
      onDisconnected: () => {
        options?.pathOptions?.onDisconnected?.()
        this.#forgetSharedDesktop()
        this.#anchorStore.clearAll()
        this.#elementsBySnapshotKey.clear()
        this.#latestSnapshotByRootSession.clear()
        this.#lastSyncedOverlayKey = null
      },
    })
    this.#unsubscribePluginInvalidation = onComputerUsePluginInvalidated(async () => {
      await this.handlePluginInvalidated()
    })
    this.#unsubscribeOverlaySettings = onComputerUseOverlaySettingsChanged((config) => {
      this.#lastSyncedOverlayKey = null
      if (this.#status !== 'idle') {
        void this.#client.configureOverlay?.({
          overlay: toSidecarOverlayWire(config),
        })
      }
    })
  }

  beginUserWait(sessionId: string): void {
    const key = sessionId.trim()
    if (!key) return
    const wasWaiting = this.#isHolderUserWaiting()
    this.#userWaitCounts.set(key, (this.#userWaitCounts.get(key) ?? 0) + 1)
    const nowWaiting = this.#isHolderUserWaiting()
    if (!wasWaiting && nowWaiting && this.#status !== 'idle') {
      void this.#client.configureOverlay?.({ user_wait: true })
    }
  }

  endUserWait(sessionId: string): void {
    const key = sessionId.trim()
    if (!key) return
    const current = this.#userWaitCounts.get(key) ?? 0
    if (current <= 0) return
    const wasWaiting = this.#isHolderUserWaiting()
    if (current === 1) {
      this.#userWaitCounts.delete(key)
    } else {
      this.#userWaitCounts.set(key, current - 1)
    }
    const nowWaiting = this.#isHolderUserWaiting()
    if (wasWaiting && !nowWaiting && this.#status === 'running') {
      void this.#client.configureOverlay?.({ user_wait: false })
    }
  }

  #isHolderUserWaiting(): boolean {
    if (!this.#holder) return false
    return this.#windowHandoff
      || (this.#userWaitCounts.get(this.#holder.sessionId) ?? 0) > 0
      || (this.#userWaitCounts.get(this.#holder.rootSessionId) ?? 0) > 0
  }

  // Keep input available between checks, including while the model reads the result.
  #setWindowHandoff(active: boolean): void {
    if (this.#windowHandoff === active) return
    const wasWaiting = this.#isHolderUserWaiting()
    this.#windowHandoff = active
    const waiting = this.#isHolderUserWaiting()
    if (wasWaiting !== waiting) void this.#client.configureOverlay?.({ user_wait: waiting })
  }

  get stopRevision(): number {
    return this.#stopRevision
  }

  async readPreview(id: unknown): Promise<string | null> {
    const preview = this.#preview
    if (!preview || typeof id !== 'string' || this.getState().previewId !== id) return null
    preview.rendered ??= (async () => {
      const { transformImageWithSharp } = await import('../providers/assets/sharp-runtime')
      const bytes = await transformImageWithSharp({
        buffer: Buffer.from(preview.data, 'base64'),
        resize: { width: 800, height: 480, fit: 'inside', withoutEnlargement: true },
        format: { kind: 'webp', lossless: false, quality: 76 },
      }, new AbortController().signal)
      return 'data:image/webp;base64,' + bytes.toString('base64')
    })().catch(() => null)
    const url = await preview.rendered
    return this.#preview === preview && this.getState().previewId === id ? url : null
  }

  getState(): ComputerUseStatusSnapshot {
    const supported = isComputerUsePlatformSupported()
    const pluginReady = supported && isComputerUsePluginReady()
    if (this.#status === 'idle' || !this.#holder) {
      return createIdleComputerUseStatusSnapshot({
        supported,
        pluginReady,
        revision: this.#revision,
        updatedAt: Date.now(),
      })
    }
    return Object.freeze({
      revision: this.#revision,
      supported,
      pluginReady,
      status: this.#status,
      sessionId: this.#holder.sessionId,
      rootSessionId: this.#holder.rootSessionId,
      turnId: this.#holder.turnId,
      callId: this.#holder.callId,
      ...(this.#preview && this.#preview.windowId === this.#targetWindowId ? { previewId: this.#preview.id } : {}),
      controllerLabel: this.#holder.label,
      targetWindowId: this.#targetWindowId,
      targetWindowTitle: this.#targetWindowTitle,
      activeToolName: this.#activeToolName,
      activeStepTitle: this.#activeStepTitle,
      stepCount: this.#stepCount,
      updatedAt: Date.now(),
      lastError: this.#lastError,
    })
  }

  subscribeState(listener: (snapshot: ComputerUseStatusSnapshot) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  inspectWindowForApproval(sessionId: string, args: Readonly<Record<string, unknown>>, apiProvider?:string, model?:string) {
    const budget = resolveComputerUseVisionBudget({provider:apiProvider, model})
    return this.#anchorStore.getSnapshot(sessionId, typeof args.snapshot_id === 'string' ? args.snapshot_id.trim() : undefined, {
      preferVisual: budget.preferredCoordinateMode === 'sent_image_px', windowId: canonicalizeWindowId(args.window_id) || undefined,
    })?.windowId
  }

  private snapshotWindowId(sessionId: string, snapshotId: unknown) {
    return typeof snapshotId === 'string' ? this.#anchorStore.getSnapshot(sessionId, snapshotId)?.windowId : undefined
  }

  getCachedWindow(windowId: string | undefined): ComputerUseTargetWindowObservation | null {
    const canonical = canonicalizeWindowId(windowId)
    if (!canonical) return null
    return this.#windowsById.get(canonical) ?? null
  }

  #forgetSharedDesktop(): void {
    if (this.#targetWindowId && this.#windowsById.get(this.#targetWindowId)?.sharedDesktop) {
      this.#preview = null
      this.#targetWindowId = null
      this.#targetWindowTitle = null
    }
    this.#windowsById.deleteMatching(window => window.sharedDesktop === true)
  }

  resolveTargetElementSummary(
    rootSessionId: string,
    args: Readonly<Record<string, unknown>>,
  ): ComputerUseTargetElementObservation | null {
    const rootKey = rootSessionId.trim()
    if (!rootKey) return null

    let candidateRef: string | undefined
    if (typeof args.target_ref === 'string' && args.target_ref.trim()) {
      candidateRef = args.target_ref.trim()
    } else if (Array.isArray(args.batch)) {
      for (const item of args.batch) {
        if (isRecord(item) && typeof item.target_ref === 'string' && item.target_ref.trim()) {
          candidateRef = item.target_ref.trim()
          break
        }
      }
    }
    if (!candidateRef) return null

    const parsedRef = ELEMENT_REF_RE.exec(normalizeElementRef(candidateRef))
    if (!parsedRef) return null
    const seq = Number.parseInt(parsedRef.groups?.seq ?? '', 10)
    if (!Number.isFinite(seq)) return null

    const explicitSnap = typeof args.snapshot_id === 'string' && args.snapshot_id.trim()
      ? args.snapshot_id.trim()
      : undefined
    const snapshotId = parsedRef.groups?.snapshot
      ?? explicitSnap
      ?? this.#latestSnapshotByRootSession.get(rootKey)
    if (!snapshotId) return null

    const elements = this.#elementsBySnapshotKey.get(`${rootKey}:${snapshotId}`)
    if (!elements || elements.length === 0) return null
    const matched = elements.find(item => item.seq === seq)
    if (!matched) return null

    return Object.freeze({
      ref: matched.ref,
      role: matched.role,
      name: matched.name,
      ...(matched.automation_id ? { automationId: matched.automation_id } : {}),
      ...(matched.value ? { value: matched.value } : {}),
    })
  }

  async executeTool(input: ExecuteComputerUseToolInput): Promise<ExecuteComputerUseToolOutput> {
    if (!isComputerUsePlatformSupported()) {
      throw new ComputerUseServiceError(
        'computer_use_platform_unsupported',
        desktopBackendUnavailableReason(),
        false,
        false,
      )
    }
    input.signal?.throwIfAborted()

    if (
      this.#status !== 'idle'
      && this.#holder
      && this.#holder.rootSessionId !== input.identity.rootSessionId
    ) {
      throw new ComputerUseServiceError(
        'desktop_lease_busy',
        `Desktop control is currently held by another session (${this.#holder.label}). Wait for it to finish or stop it from the title bar first.`,
        true,
        false,
      )
    }

    const normalizedInput: ExecuteComputerUseToolInput = {
      ...input,
      args: normalizeDesktopArguments(input.args),
    }

    const queueKey = normalizedInput.identity.rootSessionId
    const stopRevision = this.#stopRevision
    const existingTail = this.#executionQueues.get(queueKey)
    let releaseQueue!: () => void
    const currentTail = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    const chainedTail = existingTail ? existingTail.then(() => currentTail) : currentTail
    this.#executionQueues.set(queueKey, chainedTail)

    try {
      if (existingTail) {
        await existingTail
        if (stopRevision !== this.#stopRevision) {
          throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control was stopped by the user.', false, false)
        }
      }
      return await this.#executeToolSerialized(normalizedInput)
    } finally {
      releaseQueue()
      if (this.#executionQueues.get(queueKey) === chainedTail) {
        this.#executionQueues.delete(queueKey)
      }
    }
  }

  async #executeToolSerialized(input: ExecuteComputerUseToolInput): Promise<ExecuteComputerUseToolOutput> {
    input.signal?.throwIfAborted()

    if (
      this.#status !== 'idle'
      && this.#holder
      && this.#holder.rootSessionId !== input.identity.rootSessionId
    ) {
      throw new ComputerUseServiceError(
        'desktop_lease_busy',
        `Desktop control is currently held by another session (${this.#holder.label}). Wait for it to finish or stop it from the title bar first.`,
        true,
        false,
      )
    }

    if (this.#status === 'paused') {
      await this.#waitWhilePaused(input.waitForUser, input.signal)
    }
    input.signal?.throwIfAborted()

    const budget = resolveComputerUseVisionBudget({
      provider: input.apiProvider,
      model: input.model,
    })
    const overlayState = input.toolName === 'inspect_visual' ? undefined : this.#resolvePendingOverlayWire()
    const preparedArgs = this.#prepareSidecarArguments(
      input.toolName,
      input.args,
      input.identity.rootSessionId,
      budget,
      overlayState?.wire,
    )
    const readWaitMs = prepareDesktopReadWait(input.toolName, preparedArgs)
    const postRegion = input.toolName === 'act' && preparedArgs.post_visual_region !== undefined
      ? readRegionQuad(preparedArgs.post_visual_region)
      : undefined
    if (postRegion) {
      delete preparedArgs.post_visual_region
      const [left, top, right, bottom] = postRegion
      if (left < 0 || top < 0 || right > 1000 || bottom > 1000 || right <= left || bottom <= top) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'post_visual_region requires a non-empty window rectangle in normalized_1000.', true, false)
      }
    }

    const isNewSessionLease = !this.#holder || this.#holder.rootSessionId !== input.identity.rootSessionId
    if (this.#holder?.sessionId !== input.identity.sessionId || this.#holder.turnId !== input.identity.turnId ||
        this.#holder.executionId !== input.identity.executionId) {
      this.#preview = null
      this.#targetWindowId = null
      this.#targetWindowTitle = null
    }
    this.#holder = input.identity
    this.#status = 'running'
    this.#turnFinishedWhilePaused = false
    if (isNewSessionLease) {
      this.#stepCount = 0
      this.#lastError = null
    }
    this.#stepCount += 1
    this.#activeToolName = input.toolName
    this.#activeStepTitle = typeof input.args.title === 'string' && input.args.title.trim()
      ? input.args.title.trim()
      : null

    const requestedWindowId = canonicalizeWindowId(input.args.window_id)
    const handoffId = input.toolName === 'window_manage' && readWaitMs > 0 ? requestedWindowId : undefined
    if (requestedWindowId) {
      this.#targetWindowId = requestedWindowId
      this.#targetWindowTitle = this.#windowsById.get(requestedWindowId)?.title ?? null
    }
    this.#emitStateChanged()

    const callAbort = new AbortController()
    const onCallerAbort = () => callAbort.abort(input.signal?.reason)
    if (input.signal) {
      if (input.signal.aborted) callAbort.abort(input.signal.reason)
      else input.signal.addEventListener('abort', onCallerAbort, { once: true })
    }
    this.#inFlightAbortController = callAbort

    let releaseProtectedInput: (() => void) | undefined
    let sidecarRequestDispatched = false
    try {
      this.#setWindowHandoff(Boolean(handoffId))
      if (readWaitMs > 0) {
        await delay(readWaitMs, undefined, { signal: callAbort.signal })
        callAbort.signal.throwIfAborted()
        if (this.#holder !== input.identity) {
          throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control ended before the read.', false, false)
        }
      }
      const settings = getComputerUsePluginSettings()
      delete preparedArgs.allow_protected_host_window
      const rpcWindow = input.toolName === 'inspect_visual'
        ? this.snapshotWindowId(input.identity.rootSessionId, preparedArgs.snapshot_id) : preparedArgs.window_id
      if (input.approvedHostWindowId && rpcWindow === input.approvedHostWindowId) {
        if (input.toolName === 'act' || input.toolName === 'window_manage') {
          const { currentHumanToolApprovalHost } = await import('../tools/permissions/human-tool-approval-host')
          const { currentSettingsApprovalHost } = await import('../config/settings-approval-host')
          const { beginProtectedInput, hasPendingDesktopApproval } = await import('../tools/permissions/protected-input-interlock')
          if (hasPendingDesktopApproval() || currentHumanToolApprovalHost()?.hasPendingUserApproval() || currentSettingsApprovalHost()?.hasPendingUserApproval()) {
            throw new ComputerUseServiceError('ERR_HOST_WINDOW_PROTECTED', '等待人工审批期间禁止操作宿主窗口。', false, false)
          }
          releaseProtectedInput = beginProtectedInput()
        }
        preparedArgs.allow_protected_host_window = true
      }
      if (!(this.#client instanceof ComputerUseSidecarClient)) {
        sidecarRequestDispatched = true
      }
      const dispatch = async (name: ComputerUseToolName, args: Record<string, unknown>) => {
        const send = () => this.#client.callTool(name, args, {
          showTargetBorder: settings.showTargetBorder,
          signal: callAbort.signal,
          onRequestDispatched: () => { sidecarRequestDispatched = true },
        })
        const selectingSource = name === 'window_manage' && args.op === 'share'
        const raw = await (selectingSource && input.waitForUser ? input.waitForUser(send) : send())
        if (overlayState?.wire !== undefined && args._overlay) this.#lastSyncedOverlayKey = overlayState.key
        const result = requiresPngImageSidecar({ provider: input.apiProvider, model: input.model })
          ? await transcodeSidecarWebpImagesToPng(raw, callAbort.signal)
          : raw
        const output = this.#processSidecarResult(name, result, input.identity.rootSessionId, budget, args, handoffId)
        if (output.ok && output.imageSidecar && this.#holder === input.identity && !callAbort.signal.aborted) {
          const image = result.content.find((block): block is SidecarImageContentBlock => block.type === 'image')
          if (image) this.#preview = { id: globalThis.crypto.randomUUID(), data: image.data, windowId: this.#targetWindowId }
        }
        return output
      }
      const processed = await dispatch(input.toolName, preparedArgs)
      this.#lastError = processed.ok ? null : (processed.errorCode ?? processed.errorMessage ?? null)
      if (!processed.ok || !postRegion || callAbort.signal.aborted) return processed

      // Stay in this action's queue slot. A failed crop cannot undo or replay the action.
      const post = processed.data.post_observation
      if (!isRecord(post) || typeof post.snapshot_id !== 'string' || !post.snapshot_id || !post.window_id || post.window_id !== preparedArgs.window_id) {
        processed.data.post_visual = { status: 'error', message: 'No fresh post_observation for this window. Observe before continuing.' }
        return processed
      }
      try {
        const cropArgs = this.#prepareSidecarArguments('inspect_visual', {
          snapshot_id: post.snapshot_id, window_id: post.window_id, region: postRegion,
        }, input.identity.rootSessionId, budget)
        if (preparedArgs.allow_protected_host_window) cropArgs.allow_protected_host_window = true
        const crop = await dispatch('inspect_visual', cropArgs)
        processed.data.post_visual = crop.data
        return { ...processed, imageSidecar: crop.imageSidecar }
      } catch (error) {
        processed.data.post_visual = { status: 'error', message: error instanceof Error ? error.message : String(error) }
        return processed
      }
    } catch (error) {
      const currentStatus = this.#readCurrentStatus()
      if (sidecarRequestDispatched) {
        if (input.signal?.aborted) {
          this.#lastError = 'computer_use_cancelled_in_flight'
          throw new ComputerUseServiceError(
            'computer_use_cancelled_in_flight',
            'Desktop tool call was cancelled after dispatch to sidecar; side-effect completion is unknown.',
            false,
            undefined,
          )
        }
        const rawErrorMessage = error instanceof Error ? error.message : String(error)
        const rpc = currentStatus === 'running' && error instanceof McpOperationError ? error.diagnostic : undefined
        const rejected = rpc?.completion === 'rejected'
        const reasonCode = currentStatus === 'paused'
          ? 'computer_use_paused_by_user'
          : currentStatus === 'idle'
            ? 'computer_use_stopped_by_user'
            : error instanceof ComputerUseServiceError
              ? error.reasonCode
              : rpc ? 'computer_use_sidecar_protocol_error' : 'computer_use_sidecar_disconnected'
        const message = currentStatus === 'paused'
          ? 'The user paused desktop control while the desktop tool call was already in flight. Wait until the user resumes and call observe before replaying any action.'
          : currentStatus === 'idle'
            ? 'The user stopped desktop control while the desktop tool call was already in flight. Do not replay desktop actions unless requested.'
            : rawErrorMessage || 'Desktop sidecar disconnected before reporting completion; side-effect state is unknown.'
        this.#lastError = reasonCode
        return {
          ok: false,
          errorCode: reasonCode,
          errorMessage: message,
          data: {
            status: 'error',
            reasonCode,
            error_code: reasonCode,
            message,
            ...(rpc?.protocolCode !== undefined && { protocolCode: rpc.protocolCode }),
            delivery: rejected ? 'not_delivered' : 'delivered_unverified',
            sideEffectUnknown: !rejected,
            retryable: false,
          },
        }
      }
      if (currentStatus === 'paused' && !input.signal?.aborted) {
        throw new ComputerUseServiceError(
          'computer_use_paused_by_user',
          'The user paused desktop control from the title bar. Wait until the user resumes before continuing.',
          false,
          false,
        )
      }
      if (currentStatus === 'idle' && !input.signal?.aborted) {
        throw new ComputerUseServiceError(
          'computer_use_stopped_by_user',
          'The user stopped desktop control from the title bar. Do not replay desktop actions unless requested.',
          false,
          false,
        )
      }
      throw error
    } finally {
      // Cancellation can retire the JS request before the serial native worker stops.
      if (releaseProtectedInput && sidecarRequestDispatched && callAbort.signal.aborted) await this.#client.configureOverlay({})
      releaseProtectedInput?.()
      if (input.signal) {
        input.signal.removeEventListener('abort', onCallerAbort)
      }
      if (this.#inFlightAbortController === callAbort) {
        this.#inFlightAbortController = null
      }
      this.#activeToolName = null
      this.#activeStepTitle = null
      this.#emitStateChanged()
    }
  }

  async pause(sessionId?: string | null): Promise<ComputerUseControlResult> {
    if (this.#status !== 'running' || !this.#holder) {
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }
    if (
      sessionId
      && this.#holder.sessionId !== sessionId
      && this.#holder.rootSessionId !== sessionId
    ) {
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }
    this.#status = 'paused'
    this.#forgetSharedDesktop()
    this.#activeToolName = null
    this.#activeStepTitle = null
    const inFlight = this.#inFlightAbortController
    this.#inFlightAbortController = null
    inFlight?.abort(new Error('computer_use_paused_by_user'))
    this.#emitStateChanged()
    await this.#client.configureOverlay?.({ user_wait: true })
    if (!inFlight) {
      await this.#client.notifyTurnEnded('pause', false)
    }
    return Object.freeze({
      snapshot: this.getState(),
      requiresContinuationTurn: false,
    })
  }

  async resume(sessionId?: string | null): Promise<ComputerUseControlResult> {
    if (this.#status !== 'paused' || !this.#holder) {
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }
    if (
      sessionId
      && this.#holder.sessionId !== sessionId
      && this.#holder.rootSessionId !== sessionId
    ) {
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }

    const hasParkedCall = this.#pauseWaiters.size > 0
    const requiresContinuationTurn = this.#turnFinishedWhilePaused && !hasParkedCall

    if (requiresContinuationTurn) {
      this.#windowHandoff = false
      this.#status = 'idle'
      this.#holder = null
      this.#turnFinishedWhilePaused = false
      this.#stepCount = 0
      this.#lastError = null
      void this.#client.configureOverlay?.({ user_wait: false })
      this.#emitStateChanged()
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: true,
      })
    }

    this.#status = 'running'
    this.#turnFinishedWhilePaused = false
    void this.#client.configureOverlay?.({ user_wait: this.#isHolderUserWaiting() })
    const waiters = [...this.#pauseWaiters]
    this.#pauseWaiters.clear()
    for (const waiter of waiters) {
      waiter.resolve()
    }
    this.#emitStateChanged()
    return Object.freeze({
      snapshot: this.getState(),
      requiresContinuationTurn: false,
    })
  }

  async stop(sessionId?: string | null): Promise<ComputerUseControlResult> {
    if (this.#status === 'idle' || !this.#holder) {
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }
    if (
      sessionId
      && this.#holder.sessionId !== sessionId
      && this.#holder.rootSessionId !== sessionId
    ) {
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }

    const stoppedSessionId = this.#holder.sessionId
    const stoppedSessionRoot = this.#holder.rootSessionId
    this.#stopRevision += 1
    this.#forgetSharedDesktop()
    this.#userWaitCounts.delete(stoppedSessionId)
    this.#userWaitCounts.delete(stoppedSessionRoot)
    this.#windowHandoff = false
    this.#status = 'idle'
    this.#holder = null
    this.#turnFinishedWhilePaused = false
    this.#targetWindowId = null
    this.#targetWindowTitle = null
    this.#activeToolName = null
    this.#activeStepTitle = null
    this.#stepCount = 0
    this.#lastError = null
    this.#lastSyncedOverlayKey = null

    const inFlight = this.#inFlightAbortController
    this.#inFlightAbortController = null
    inFlight?.abort(new Error('computer_use_stopped_by_user'))

    const waiters = [...this.#pauseWaiters]
    this.#pauseWaiters.clear()
    for (const waiter of waiters) {
      waiter.reject(
        new ComputerUseServiceError(
          'computer_use_stopped_by_user',
          'Desktop control was stopped by the user.',
          false,
        ),
      )
    }

    this.#anchorStore.clearSession(stoppedSessionRoot)
    this.#latestSnapshotByRootSession.delete(stoppedSessionRoot)
    this.#elementsBySnapshotKey.deleteMatching((_value, key) => key.startsWith(`${stoppedSessionRoot}:`))
    this.#emitStateChanged()
    await this.#client.notifyTurnEnded('stop', false)

    return Object.freeze({
      snapshot: this.getState(),
      requiresContinuationTurn: false,
    })
  }

  async finishTurn(sessionId: string, turnId?: string): Promise<void> {
    if (!this.#holder) return
    if (turnId !== undefined) {
      // Specific turn completion must only release the lease held by that exact (sessionId, turnId),
      // never an active child turn running under the same rootSessionId.
      if (this.#holder.sessionId !== sessionId || this.#holder.turnId !== turnId) {
        return
      }
    } else if (this.#holder.sessionId !== sessionId && this.#holder.rootSessionId !== sessionId) {
      return
    }

    const endingHolder = this.#holder
    await this.#client.notifyTurnEnded('turn_ended', false)
    if (this.#holder !== endingHolder) return
    this.#forgetSharedDesktop()

    if (this.#status === 'paused') {
      this.#turnFinishedWhilePaused = true
      this.#activeToolName = null
      this.#activeStepTitle = null
      this.#emitStateChanged()
      return
    }

    this.#userWaitCounts.delete(this.#holder.sessionId)
    this.#userWaitCounts.delete(this.#holder.rootSessionId)
    this.#windowHandoff = false
    this.#status = 'idle'
    this.#holder = null
    this.#turnFinishedWhilePaused = false
    this.#activeToolName = null
    this.#activeStepTitle = null
    this.#stepCount = 0
    this.#lastError = null
    this.#emitStateChanged()
  }

  async handlePluginInvalidated(): Promise<void> {
    this.#lastSyncedOverlayKey = null
    if (this.#status !== 'idle') {
      await this.stop()
    }
    this.#anchorStore.clearAll()
    this.#elementsBySnapshotKey.clear()
    this.#latestSnapshotByRootSession.clear()
    await this.#client.shutdown()
    this.#emitStateChanged()
  }

  async shutdown(): Promise<void> {
    this.#unsubscribePluginInvalidation?.()
    this.#unsubscribePluginInvalidation = null
    this.#unsubscribeOverlaySettings?.()
    this.#unsubscribeOverlaySettings = null
    this.#userWaitCounts.clear()
    this.#lastSyncedOverlayKey = null
    if (this.#status !== 'idle') {
      await this.stop()
    }
    this.#anchorStore.clearAll()
    this.#elementsBySnapshotKey.clear()
    this.#latestSnapshotByRootSession.clear()
    await this.#client.shutdown()
  }

  #readCurrentStatus(): ComputerUseLeaseStatus {
    return this.#status
  }

  #cacheSnapshotElements(
    rootSessionId: string,
    snapshotId: string,
    elementsText: unknown,
  ): void {
    if (!rootSessionId || !snapshotId || typeof elementsText !== 'string' || !elementsText.trim()) {
      return
    }
    const lineBoundedText = elementsText.length * 3 <= MAX_SINGLE_OBSERVE_LINE_BYTES
      ? elementsText
      : elementsText
          .split('\n')
          .map(rawLine => clampSingleObserveLine(rawLine, MAX_SINGLE_OBSERVE_LINE_BYTES).line)
          .join('\n')
    const parsed = parseCompactObserveElements(lineBoundedText)
    if (parsed.length === 0) return
    const existing = this.#elementsBySnapshotKey.get(`${rootSessionId}:${snapshotId}`)
    if (existing && existing.length > 0) {
      const byRef = new Map<string, ComputerUseStructuredElement>()
      for (const item of existing) byRef.set(item.ref, item)
      for (const item of parsed) byRef.set(item.ref, item)
      this.#elementsBySnapshotKey.set(`${rootSessionId}:${snapshotId}`, Object.freeze([...byRef.values()]))
    } else {
      this.#elementsBySnapshotKey.set(`${rootSessionId}:${snapshotId}`, parsed)
    }
    this.#latestSnapshotByRootSession.set(rootSessionId, snapshotId)
  }

  #upsertObservedWindowIdentity(
    windowId: string,
    rawTitle: unknown,
    rawHeader: Readonly<Record<string, unknown>>,
  ): void {
    const canonical = canonicalizeWindowId(windowId)
    if (!canonical) return
    this.#targetWindowId = canonical
    const cleanTitle = unwrapUntrustedUiTextForHostDisplay(rawTitle)
    const existing = this.#windowsById.get(canonical)
    const title = cleanTitle || existing?.title || ''
    if (title) {
      this.#targetWindowTitle = title
    }
    const exeName = typeof rawHeader.exe_name === 'string' && rawHeader.exe_name.trim()
      ? rawHeader.exe_name.trim()
      : (existing?.exeName ?? null)
    const className = typeof rawHeader.class_name === 'string' && rawHeader.class_name.trim()
      ? rawHeader.class_name.trim()
      : (existing?.className ?? null)
    const elevated = typeof rawHeader.elevated === 'boolean'
      ? rawHeader.elevated
      : (existing?.elevated ?? false)

    if (title || exeName || className || elevated) {
      this.#windowsById.set(canonical, Object.freeze({
        windowId: canonical,
        isHostWorkbench: rawHeader.is_host_workbench === true || rawHeader.pid === process.pid || existing?.isHostWorkbench,
        ...(rawHeader.shared_desktop === true || existing?.sharedDesktop ? { sharedDesktop: true } : {}),
        title,
        exeName,
        className,
        elevated,
      }))
    }
  }

  async #waitWhilePaused(
    waitForUser: (<T>(wait: () => Promise<T>) => Promise<T>) | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const createPausePromise = () => new Promise<void>((resolve, reject) => {
      if (this.#status !== 'paused') {
        resolve()
        return
      }
      const waiter: PauseWaiter = {
        resolve: () => {
          cleanupAbort?.()
          resolve()
        },
        reject: (error) => {
          cleanupAbort?.()
          reject(error)
        },
      }
      let cleanupAbort: (() => void) | undefined
      if (signal) {
        const onAbort = () => {
          this.#pauseWaiters.delete(waiter)
          reject(new Error('computer_use_cancelled_while_paused'))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
      }
      this.#pauseWaiters.add(waiter)
    })

    const waitKey = this.#holder?.rootSessionId
    if (waitKey) this.beginUserWait(waitKey)
    try {
      if (waitForUser) {
        await waitForUser(createPausePromise)
      } else {
        await createPausePromise()
      }
    } finally {
      if (waitKey) this.endUserWait(waitKey)
    }
  }

  #resolvePendingOverlayWire(): {
    readonly wire?: Record<string, unknown>
    readonly key: string
  } {
    const wire = toSidecarOverlayWire(getComputerUseOverlayConfig())
    const key = JSON.stringify(wire)
    const clientAlive = typeof this.#client.isAlive === 'function'
      ? this.#client.isAlive()
      : true
    if (!clientAlive || this.#lastSyncedOverlayKey !== key) {
      return { wire, key }
    }
    return { key }
  }

  #prepareSidecarArguments(
    toolName: ComputerUseToolName,
    args: Readonly<Record<string, unknown>>,
    rootSessionId: string,
    budget: ReturnType<typeof resolveComputerUseVisionBudget>,
    overlayWire?: Record<string, unknown>,
  ): Record<string, unknown> {
    const normalizedWindowArg = canonicalizeWindowId(args.window_id)

    if (toolName === 'observe') {
      const sizing = resolveEffectiveObserveSizing(budget, args.resolution)
      return {
        ...args,
        ...(normalizedWindowArg ? { window_id: normalizedWindowArg } : {}),
        _target_sizing: sizing,
        ...(overlayWire ? { _overlay: overlayWire } : {}),
      }
    }

    if (toolName === 'inspect_visual') {
      const snapshotId = typeof args.snapshot_id === 'string' && args.snapshot_id.trim()
        ? args.snapshot_id.trim()
        : undefined
      const windowId = normalizedWindowArg || undefined
      const preferVisual = budget.preferredCoordinateMode === 'sent_image_px'
      const snapshotAnchor = this.#anchorStore.getSnapshot(rootSessionId, snapshotId, {
        preferVisual,
        windowId,
      })
      let normalizedRegion: readonly [number, number, number, number] | undefined
      if (args.region !== undefined) {
        const rawQuad = readRegionQuad(args.region)
        if (!snapshotAnchor && preferVisual) {
          throw new ComputerUseServiceError(
            'ERR_INVALID_ARGS',
            snapshotId
              ? `Unknown or expired snapshot_id "${snapshotId}"; call observe with a screenshot first.`
              : 'Pixel-coordinate region requires an active screenshot anchor; call observe first.',
            true,
          )
        }
        try {
          normalizedRegion = snapshotAnchor
            ? toSidecarNormalizedRegion(rawQuad, snapshotAnchor)
            : rawQuad
        } catch (error) {
          throw new ComputerUseServiceError(
            'ERR_INVALID_ARGS',
            error instanceof Error ? error.message : String(error),
            true,
          )
        }
      }
      const detailHint: RuntimePromptImageDetail = budget.targetSizing.detail_hint === 'auto'
        ? 'auto'
        : (budget.targetSizing.detail_hint === 'low' ? 'high' : budget.targetSizing.detail_hint)
      const inspectMaxLongEdge = budget.preferredCoordinateMode === 'sent_image_px'
        ? budget.targetSizing.max_long_edge
        : Math.max(budget.targetSizing.max_long_edge, 1_600)
      return {
        ...args,
        ...(windowId ? { window_id: windowId } : {}),
        ...(!snapshotId && snapshotAnchor ? { snapshot_id: snapshotAnchor.snapshotId } : {}),
        ...(normalizedRegion ? { region: [...normalizedRegion] } : {}),
        _target_sizing: {
          max_long_edge: inspectMaxLongEdge,
          ...(budget.targetSizing.grid_multiple ? { grid_multiple: budget.targetSizing.grid_multiple } : {}),
          detail_hint: detailHint,
        },
      }
    }

    if (toolName === 'act') {
      const snapshotId = typeof args.snapshot_id === 'string' && args.snapshot_id.trim()
        ? args.snapshot_id.trim()
        : undefined
      const windowId = normalizedWindowArg || undefined
      const topCropId = typeof args.crop_id === 'string' && args.crop_id.trim()
        ? args.crop_id.trim()
        : undefined
      const preferVisual = budget.preferredCoordinateMode === 'sent_image_px'
      let resolvedAnchorSnapshotId: string | undefined
      const convertPoint = (
        rawPoint: unknown,
        label: string,
        stepCropId?: string,
      ): number[] => {
        const pair = readCoordinatePair(rawPoint, label)
        const effectiveCropId = stepCropId ?? topCropId
        const anchor = effectiveCropId
          ? this.#anchorStore.getCrop(rootSessionId, effectiveCropId)
          : this.#anchorStore.getSnapshot(rootSessionId, snapshotId, {
              preferVisual,
              windowId,
            })
        if (!anchor) {
          if (effectiveCropId) {
            throw new ComputerUseServiceError(
              'ERR_INVALID_ARGS',
              `Unknown or expired crop_id "${effectiveCropId}"; call inspect_visual or observe first.`,
              true,
            )
          }
          if (preferVisual) {
            throw new ComputerUseServiceError(
              'ERR_INVALID_ARGS',
              snapshotId
                ? `Unknown or expired snapshot_id "${snapshotId}"; call observe with a screenshot first.`
                : 'Pixel-coordinate action requires an active screenshot anchor; call observe first.',
              true,
            )
          }
          return [pair[0], pair[1]]
        }
        resolvedAnchorSnapshotId ??= anchor.snapshotId
        try {
          const converted = toSidecarNormalizedPoint(pair, anchor)
          return [converted[0], converted[1]]
        } catch (error) {
          throw new ComputerUseServiceError(
            'ERR_INVALID_ARGS',
            error instanceof Error ? error.message : String(error),
            true,
          )
        }
      }

      const nextArgs: Record<string, unknown> = {
        ...args,
        ...(windowId ? { window_id: windowId } : {}),
        ...(overlayWire ? { _overlay: overlayWire } : {}),
      }
      if (args.point !== undefined) {
        nextArgs.point = convertPoint(args.point, 'point', topCropId)
      }
      if (args.to_point !== undefined) {
        nextArgs.to_point = convertPoint(args.to_point, 'to_point', topCropId)
      }
      if (Array.isArray(args.batch)) {
        nextArgs.batch = args.batch.map((rawStep, index) => {
          if (!isRecord(rawStep)) return rawStep
          const stepCopy: Record<string, unknown> = { ...rawStep }
          const stepCropId = typeof rawStep.crop_id === 'string' && rawStep.crop_id.trim()
            ? rawStep.crop_id.trim()
            : topCropId
          if (stepCropId && rawStep.crop_id === undefined) {
            stepCopy.crop_id = stepCropId
          }
          if (rawStep.point !== undefined) {
            stepCopy.point = convertPoint(rawStep.point, `batch[${index}].point`, stepCropId)
          }
          if (rawStep.to_point !== undefined) {
            stepCopy.to_point = convertPoint(rawStep.to_point, `batch[${index}].to_point`, stepCropId)
          }
          return stepCopy
        })
      }
      if (!snapshotId && resolvedAnchorSnapshotId) {
        nextArgs.snapshot_id = resolvedAnchorSnapshotId
      }
      return nextArgs
    }

    if (toolName === 'window_manage') {
      return {
        ...args,
        ...(normalizedWindowArg ? { window_id: normalizedWindowArg } : {}),
        ...(overlayWire ? { _overlay: overlayWire } : {}),
      }
    }

    return { ...args }
  }

  #normalizeInlineObservation(
    rawObs: unknown,
    rootSessionId: string,
    budget: ReturnType<typeof resolveComputerUseVisionBudget>,
  ): Record<string, unknown> | undefined {
    if (!isRecord(rawObs)) return undefined
    const obsCopy: Record<string, unknown> = { ...rawObs }
    const snapshotId = typeof obsCopy.snapshot_id === 'string' ? obsCopy.snapshot_id.trim() : ''
    const windowId = canonicalizeWindowId(obsCopy.window_id)
    if (windowId) {
      obsCopy.window_id = windowId
      this.#upsertObservedWindowIdentity(windowId, obsCopy.window_title, obsCopy)
    }

    if (snapshotId && windowId) {
      const anchor = createSnapshotCoordinateAnchor({
        snapshotId,
        windowId,
        hasImage: false,
        preferredCoordinateMode: budget.preferredCoordinateMode,
      })
      this.#anchorStore.recordSnapshot(rootSessionId, anchor)
    }

    if (typeof obsCopy.elements_text === 'string' && obsCopy.elements_text.length > 0) {
      const rawElementsText = obsCopy.elements_text
      if (snapshotId) {
        this.#cacheSnapshotElements(rootSessionId, snapshotId, rawElementsText)
      }
      const rawBytes = Buffer.byteLength(rawElementsText, 'utf8')
      if (rawBytes > MAX_OBSERVE_ELEMENTS_TEXT_BYTES) {
        const bounded = boundObserveElementsText(
          rawElementsText,
          MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
          rawBytes,
        )
        obsCopy.elements_text = bounded.text
        obsCopy.truncated = true
        obsCopy.elements_text_truncated = true
        obsCopy.elements_text_original_bytes = rawBytes
        obsCopy.elements_text_retained_bytes = bounded.retainedBytes
        obsCopy.elements_text_omitted_lines = bounded.omittedLineCount
        obsCopy.continuation_hint = snapshotId
          ? `Pass root_ref="@${snapshotId}:<seq>" with mode="full" to inspect omitted subtrees, or call inspect_visual on the target region.`
          : 'Pass root_ref="@<snapshot_id>:<seq>" with mode="full" to inspect omitted subtrees, or call inspect_visual on the target region.'
        if (bounded.warning) {
          const existingWarnings = Array.isArray(obsCopy.warnings)
            ? obsCopy.warnings.filter((item): item is string => typeof item === 'string')
            : []
          obsCopy.warnings = [...existingWarnings, bounded.warning]
        }
      }
    }

    return obsCopy
  }

  #recordWindowSummary(rawWindow: unknown): ComputerUseTargetWindowObservation | null {
    if (!isRecord(rawWindow) || typeof rawWindow.window_id !== 'string') return null
    const windowId = canonicalizeWindowId(rawWindow.window_id)
    if (!windowId) return null
    const observation: ComputerUseTargetWindowObservation = Object.freeze({
      windowId,
      title: unwrapUntrustedUiTextForHostDisplay(rawWindow.title),
      exeName: typeof rawWindow.exe_name === 'string' && rawWindow.exe_name.trim()
        ? rawWindow.exe_name.trim()
        : null,
      className: typeof rawWindow.class_name === 'string' && rawWindow.class_name.trim()
        ? rawWindow.class_name.trim()
        : null,
      ...(typeof rawWindow.pid === 'number' ? { pid: rawWindow.pid } : {}),
      isHostWorkbench: rawWindow.is_host_workbench === true || rawWindow.pid === process.pid,
      ...(rawWindow.shared_desktop === true ? { sharedDesktop: true } : {}),
      elevated: rawWindow.elevated === true,
    })
    this.#windowsById.set(windowId, observation)
    return observation
  }

  #processSidecarResult(
    toolName: ComputerUseToolName,
    result: SidecarToolCallResult,
    rootSessionId: string,
    budget: ReturnType<typeof resolveComputerUseVisionBudget>,
    preparedArgs: Record<string, unknown>,
    handoffId?: string,
  ): ExecuteComputerUseToolOutput {
    const textBlocks = result.content.filter(
      (block): block is SidecarTextContentBlock => block.type === 'text',
    )
    const imageBlock = result.content.find(
      (block): block is SidecarImageContentBlock => block.type === 'image',
    )

    let headerObj: Record<string, unknown> = {}
    if (textBlocks[0]) {
      try {
        const parsed: unknown = JSON.parse(textBlocks[0].text)
        if (isRecord(parsed)) {
          headerObj = { ...parsed }
        } else {
          headerObj = { text: textBlocks[0].text }
        }
      } catch {
        headerObj = { text: textBlocks[0].text }
      }
    }

    const ok = !result.isError && headerObj.status !== 'error'
    const errorCode = !ok && typeof headerObj.error_code === 'string'
      ? headerObj.error_code
      : undefined
    const errorMessage = !ok && typeof headerObj.message === 'string'
      ? headerObj.message
      : undefined

    if ((toolName === 'window_manage' && (preparedArgs.op === 'share' || (ok && preparedArgs.op === 'unshare')))
      || errorCode === 'ERR_SHARE_ENDED') this.#forgetSharedDesktop()

    if (toolName === 'window_manage') {
      if (ok && preparedArgs.op === 'close') {
        const closedId = canonicalizeWindowId(preparedArgs.window ?? preparedArgs.window_id)
        if (closedId) this.#windowsById.delete(closedId)
      }
      if (Array.isArray(headerObj.windows)) {
        let windows: unknown[] = headerObj.windows
        if (handoffId && ok) {
          // Native list filters are substring matches. Narrow before caching or reporting.
          const match = windows.find(item => isRecord(item) && canonicalizeWindowId(item.window_id) === handoffId)
          const title = isRecord(match) ? unwrapUntrustedUiTextForHostDisplay(match.title) : ''
          const previousTitle = this.#windowsById.get(handoffId)?.title
          windows = match ? [match] : []
          headerObj.windows = windows
          headerObj.total_count = windows.length
          delete headerObj.next_cursor
          headerObj.title_changed = previousTitle && title ? previousTitle !== title : null
          this.#targetWindowTitle = title || null
        }
        const observedIds = new Set<string>()
        for (const item of windows) {
          const observation = this.#recordWindowSummary(item)
          if (observation) observedIds.add(observation.windowId)
          if (observation?.isHostWorkbench && isRecord(item)) item.isHostWorkbench = true
        }
        if (ok && preparedArgs.op === 'list') {
          const queriedId = typeof preparedArgs.query === 'string' ? canonicalizeWindowId(preparedArgs.query) : null
          if (queriedId && !observedIds.has(queriedId)) {
            this.#windowsById.delete(queriedId)
          } else if (!preparedArgs.query && !preparedArgs.cursor && !headerObj.next_cursor) {
            this.#windowsById.deleteMatching(window => !window.sharedDesktop && !observedIds.has(window.windowId))
          }
        }
      }
      const targetObs = this.#recordWindowSummary(headerObj.target_window)
      if (targetObs) {
        this.#targetWindowId = targetObs.windowId
        this.#targetWindowTitle = targetObs.title
      }
      if (ok && headerObj.initial_observation !== undefined) {
        const normalizedInitial = this.#normalizeInlineObservation(
          headerObj.initial_observation,
          rootSessionId,
          budget,
        )
        if (normalizedInitial) {
          headerObj.initial_observation = normalizedInitial
        }
      }
      return {
        ok,
        data: headerObj,
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      }
    }

    if (toolName === 'observe') {
      const snapshotId = typeof headerObj.snapshot_id === 'string' ? headerObj.snapshot_id : ''
      const windowId = canonicalizeWindowId(headerObj.window_id)
      if (windowId) {
        headerObj.window_id = windowId
        this.#upsertObservedWindowIdentity(windowId, headerObj.window_title, headerObj)
      }

      const rawElementsText = textBlocks.length > 1
        ? textBlocks.slice(1).map(block => block.text).join('\n')
        : ''
      if (ok && snapshotId && rawElementsText) {
        this.#cacheSnapshotElements(rootSessionId, snapshotId, rawElementsText)
      }
      let elementsText = rawElementsText
      const rawElementsBytes = elementsText ? Buffer.byteLength(elementsText, 'utf8') : 0
      let boundedElements: BoundedObserveElementsText | undefined
      if (rawElementsBytes > MAX_OBSERVE_ELEMENTS_TEXT_BYTES) {
        boundedElements = boundObserveElementsText(
          elementsText,
          MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
          rawElementsBytes,
        )
        elementsText = boundedElements.text
      }

      let imageSidecar: ProviderImageSidecar | undefined
      if (ok && snapshotId && windowId) {
        const sentDimensions = (
          Array.isArray(headerObj.sent_image_size_px)
          && headerObj.sent_image_size_px.length === 2
          && typeof headerObj.sent_image_size_px[0] === 'number'
          && typeof headerObj.sent_image_size_px[1] === 'number'
        )
          ? [headerObj.sent_image_size_px[0], headerObj.sent_image_size_px[1]] as const
          : undefined

        const hasImage = headerObj.has_image === true && Boolean(imageBlock)
        const anchor = createSnapshotCoordinateAnchor({
          snapshotId,
          windowId,
          hasImage,
          sentImageSizePx: sentDimensions,
          preferredCoordinateMode: budget.preferredCoordinateMode,
        })
        this.#anchorStore.recordSnapshot(rootSessionId, anchor)

        if (anchor.effectiveCoordinateMode === 'sent_image_px' && anchor.sentImageSizePx) {
          headerObj.coordinate_space = `sent_image_px (${anchor.sentImageSizePx[0]}x${anchor.sentImageSizePx[1]})`
          elementsText = rewriteObservationBodyCoordinatesForModel(elementsText, anchor)
        }
      }

      if (elementsText) {
        const postRewriteBounded = boundObserveElementsText(
          elementsText,
          MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
          rawElementsBytes,
        )
        const effectiveBounded = postRewriteBounded.truncated ? postRewriteBounded : boundedElements
        if (effectiveBounded?.truncated) {
          elementsText = postRewriteBounded.truncated ? postRewriteBounded.text : elementsText
          headerObj.truncated = true
          headerObj.elements_text_truncated = true
          headerObj.elements_text_original_bytes = rawElementsBytes
          headerObj.elements_text_retained_bytes = postRewriteBounded.retainedBytes
          headerObj.elements_text_omitted_lines = Math.max(
            boundedElements?.omittedLineCount ?? 0,
            postRewriteBounded.omittedLineCount,
          )
          headerObj.continuation_hint = snapshotId
            ? `Pass root_ref="@${snapshotId}:<seq>" with mode="full" to inspect omitted subtrees, or call inspect_visual on the target region.`
            : 'Pass root_ref="@<snapshot_id>:<seq>" with mode="full" to inspect omitted subtrees, or call inspect_visual on the target region.'
          const warningText = boundedElements?.warning ?? postRewriteBounded.warning
          if (warningText) {
            const existingWarnings = Array.isArray(headerObj.warnings)
              ? headerObj.warnings.filter((item): item is string => typeof item === 'string')
              : []
            headerObj.warnings = [...existingWarnings, warningText]
          }
        }
      }

      if (ok && imageBlock) {
        const sizing = isRecord(preparedArgs._target_sizing) ? preparedArgs._target_sizing : undefined
        const detailHint: RuntimePromptImageDetail = (
          sizing?.detail_hint === 'low'
          || sizing?.detail_hint === 'high'
          || sizing?.detail_hint === 'original'
          || sizing?.detail_hint === 'auto'
        )
          ? sizing.detail_hint
          : budget.targetSizing.detail_hint
        imageSidecar = createProviderImageSidecar(
          Buffer.from(imageBlock.data, 'base64'),
          detailHint,
        )
      }

      return {
        ok,
        data: {
          ...headerObj,
          ...(elementsText ? { elements_text: elementsText } : {}),
        },
        ...(imageSidecar ? { imageSidecar } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      }
    }

    if (toolName === 'inspect_visual') {
      const cropId = typeof headerObj.crop_id === 'string' ? headerObj.crop_id : ''
      const snapshotId = typeof headerObj.snapshot_id === 'string' ? headerObj.snapshot_id : ''
      const windowId = canonicalizeWindowId(headerObj.window_id)
      if (windowId) {
        headerObj.window_id = windowId
      }

      let imageSidecar: ProviderImageSidecar | undefined
      if (
        ok
        && cropId
        && snapshotId
        && windowId
        && Array.isArray(headerObj.crop_box_norm)
        && headerObj.crop_box_norm.length === 4
        && Array.isArray(headerObj.crop_image_size_px)
        && headerObj.crop_image_size_px.length === 2
      ) {
        const cropAnchor = createCropCoordinateAnchor({
          cropId,
          snapshotId,
          windowId,
          cropBoxNorm1000: [
            Number(headerObj.crop_box_norm[0]),
            Number(headerObj.crop_box_norm[1]),
            Number(headerObj.crop_box_norm[2]),
            Number(headerObj.crop_box_norm[3]),
          ],
          cropImageSizePx: [
            Number(headerObj.crop_image_size_px[0]),
            Number(headerObj.crop_image_size_px[1]),
          ],
          preferredCoordinateMode: budget.preferredCoordinateMode,
        })
        this.#anchorStore.recordCrop(rootSessionId, cropAnchor)
        if (cropAnchor.effectiveCoordinateMode === 'sent_image_px') {
          headerObj.coordinate_space = `sent_image_px (${cropAnchor.cropImageSizePx[0]}x${cropAnchor.cropImageSizePx[1]})`
        }
      }

      if (ok && imageBlock) {
        const sizing = isRecord(preparedArgs._target_sizing) ? preparedArgs._target_sizing : undefined
        const detailHint: RuntimePromptImageDetail = (
          sizing?.detail_hint === 'low'
          || sizing?.detail_hint === 'high'
          || sizing?.detail_hint === 'original'
          || sizing?.detail_hint === 'auto'
        )
          ? sizing.detail_hint
          : budget.targetSizing.detail_hint
        imageSidecar = createProviderImageSidecar(
          Buffer.from(imageBlock.data, 'base64'),
          detailHint,
        )
      }

      return {
        ok,
        data: headerObj,
        ...(imageSidecar ? { imageSidecar } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      }
    }

    if (toolName === 'act') {
      if (isRecord(headerObj.feedback) && typeof headerObj.feedback.window_title === 'string') {
        const cleanTitle = unwrapUntrustedUiTextForHostDisplay(headerObj.feedback.window_title)
        if (cleanTitle) {
          this.#targetWindowTitle = cleanTitle
        }
      }
      if (headerObj.post_observation !== undefined) {
        const normalizedPost = this.#normalizeInlineObservation(
          headerObj.post_observation,
          rootSessionId,
          budget,
        )
        if (normalizedPost) {
          headerObj.post_observation = normalizedPost
        }
      }
      return {
        ok,
        data: headerObj,
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      }
    }

    return {
      ok,
      data: headerObj,
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    }
  }

  #emitStateChanged(): void {
    if (!this.#holder || this.#status === 'idle' || this.#preview?.windowId !== this.#targetWindowId) this.#preview = null
    this.#revision += 1
    const snapshot = this.getState()
    for (const listener of this.#listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        console.warn('[ComputerUseService] State listener failed:', error)
      }
    }
  }
}

let sharedComputerUseService: ComputerUseService | undefined

export function getComputerUseService(): ComputerUseService {
  sharedComputerUseService ??= new ComputerUseService()
  return sharedComputerUseService
}

export function installComputerUseService(service: ComputerUseService): ComputerUseService {
  sharedComputerUseService = service
  return service
}

export function notifyComputerUseUserWait(sessionId: string, waiting: boolean): void {
  if (!sharedComputerUseService) return
  if (waiting) {
    sharedComputerUseService.beginUserWait(sessionId)
  } else {
    sharedComputerUseService.endUserWait(sessionId)
  }
}

export function finishComputerUseTurn(sessionId: string, turnId?: string): void {
  if (!sharedComputerUseService) return
  void sharedComputerUseService.finishTurn(sessionId, turnId).catch(() => {})
}

export async function resetComputerUseServiceForTesting(): Promise<void> {
  if (sharedComputerUseService) {
    await sharedComputerUseService.shutdown()
    sharedComputerUseService = undefined
  }
}
