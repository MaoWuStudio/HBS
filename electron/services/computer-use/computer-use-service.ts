// SPDX-License-Identifier: MPL-2.0
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'
import { desktopLiveAccess, type DesktopLiveAccess } from '../voice/desktop-live-access'
import { voiceDrawingTarget } from '../voice/live-call-intent'
import { voiceDelegationForInput } from '../voice/voice-delegated-turn'
import { getActiveMainSessionInputId } from '../session-operations/main-session-operation-admission'
import { DesktopRecording, invalidRecording, startsWindowRecording } from './desktop-recording'
import { desktopPlatform } from '../host/platform-composition'
import { desktopClickInvocation, desktopTimingKeys } from './desktop-controller-identity'
import { expandDesktopLines, isIntermediateDesktopLineStream } from './desktop-lines'
import { DesktopPointInput } from './desktop-point-input'
import { ComputerUseServiceError, type ExecuteComputerUseToolInput, type ExecuteComputerUseToolOutput } from './desktop-execution'
import { canRetryAfterElevation, desktopDispatchFailure } from './desktop-delivery'
import { browserPage, DesktopScroll, foregroundWindow, validScroll, waitForBrowserPage, waitForDesktop, windowFrameKey, windowKey, type ScrollControl } from './desktop-continuation'
import { stableLiveClicks } from './desktop-live-evidence'
import { createHash } from 'node:crypto'
import { registerMainSessionRuntimeAuthorityRevoker } from '../persistence/session-runtime-authority-lifecycle'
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
  canonicalizeWindowId, checkUniquePoints, ELEMENT_REF_RE, normalizeDesktopArguments, normalizeElementRef,
  parseExpectedWindowFrameKey, prepareDesktopReadWait, prepareSidecarArguments, readRegionQuad,
  resolveInspectVisualSizing, takePostWait, toSidecarOverlayWire,
} from './desktop-arguments'
import { unwrapUntrustedUiTextForHostDisplay } from './desktop-observation-text'
import { DesktopObservationStore } from './desktop-observation-store'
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
  isRecord,
  SNAPSHOT_ID_PATTERN,
} from './computer-use-utils'
import { desktopBackendUnavailableReason, type ComputerUseSidecarPathOptions } from './desktop-backend'
import {
  probeWindowsPersistentElevationStatus,
  provisionWindowsPersistentElevation,
  uninstallWindowsPersistentElevation,
} from './windows-desktop'
import {
  ComputerUseSidecarClient,
  type SidecarImageContentBlock,
  type SidecarTextContentBlock,
  type SidecarToolCallResult,
} from './sidecar-client'
import {
  requiresPngImageSidecar,
  resolveComputerUseVisionBudget,
} from './vision-budget-adapter'

export { canonicalizeWindowId, toSidecarOverlayWire } from './desktop-arguments'
export {
  boundObserveElementsText, type BoundedObserveElementsText, MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
  unwrapUntrustedUiTextForHostDisplay,
} from './desktop-observation-text'

export { ComputerUseServiceError, type ExecuteComputerUseToolInput, type ExecuteComputerUseToolOutput } from './desktop-execution'

interface PauseWaiter {
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

interface VoiceInputReservation {
  geometry?: string
  sessionId: string
  turnId: string
  window?: string
  cancel: () => void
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

export interface ComputerUseServiceOptions {
  readonly live?: DesktopLiveAccess
  readonly sidecarClient?: ComputerUseSidecarClient
  readonly elevatedSidecarClient?: ComputerUseSidecarClient
  readonly pathOptions?: ComputerUseSidecarPathOptions
  readonly windowsFastProtocol?: boolean
}

type DesktopLease =
  | { status: 'idle'; holder: null; releasing?: true }
  | { status: 'running'; holder: DesktopControllerIdentity; finished?: boolean }
  | { status: 'paused'; holder: DesktopControllerIdentity; finished: boolean }

export class ComputerUseService {
  readonly #recording = new DesktopRecording(() => this.#emitStateChanged())
  #scroll?: DesktopScroll
  #waitingForScene = false
  #delivered?: { owner: DesktopControllerIdentity; window: string; snapshot: string; crop?: string; epoch: number; canDiff: boolean; pointInput?: DesktopPointInput }
  readonly #postClicks = new WeakMap<ExecuteComputerUseToolOutput, DesktopPointInput>()
  #voiceInput?: VoiceInputReservation

  /** Reserve an idle queue only. Any competing turn supersedes this voice gesture. */
  reserveVoiceInput(sessionId: string, turnId: string, cancel: () => void) {
    if (this.#voiceInput || this.#holder || this.#reserved || this.#releasing || this.#executionQueues.size) return
    const owner: VoiceInputReservation = { sessionId, turnId, cancel }
    this.#voiceInput = owner
    return {
      bind: (window: Record<string, unknown>, geometry?: string) => {
        owner.window = windowKey(window)
        if (geometry) owner.geometry = geometry
      },
      release: () => { if (this.#voiceInput === owner) this.#voiceInput = undefined },
    }
  }

  controlScroll(sessionId: string, command: ScrollControl) {
    if (!this.#scroll || this.#holder?.sessionId !== sessionId || this.#status !== 'running') return false
    if (!this.#scroll.control(command)) return false
    this.#activeStepTitle = command === 'stop' ? '正在停止滚动' : this.#scroll.title
    this.#emitStateChanged()
    return true
  }
  readonly #unsubscribeRecording = registerMainSessionRuntimeAuthorityRevoker(({ sessionId }) => {
    void this.revokeCamera(sessionId)
    void this.revokeElevation(sessionId)
    void this.stop(sessionId)
  })

  async revokeCamera(sessionId: string): Promise<ComputerUseControlResult> {
    this.#recording.camera.revoke(sessionId)
    await this.#recording.cancelCamera(sessionId)
    return { snapshot: this.getState(), requiresContinuationTurn: false }
  }

  readonly #client: ComputerUseSidecarClient
  readonly #pathOptions: ComputerUseSidecarPathOptions | undefined
  readonly #injectedElevatedClient: ComputerUseSidecarClient | undefined
  readonly #hasInjectedClients: boolean
  readonly #supportsWindowsFastProtocol: boolean
  #elevatedClient: ComputerUseSidecarClient | null = null
  #persistentElevationGranted = false
  #persistentElevationInstalled = false
  #persistentProbePromise: Promise<void> | null = null
  #lastPersistentProbeAt = 0
  readonly #elevatedSessions = new Set<string>()
  #transientElevationDepth = 0
  readonly #observations = new DesktopObservationStore({
    hasMonitor: (root, id) => this.#live.hasMonitor(root, id),
    observedWindow: (id, title) => {
      this.#targetWindowId = id
      if (title) this.#targetWindowTitle = title
    },
  })
  readonly #executionQueues = new Map<string, Promise<void>>()
  #controlEpoch = 1
  #lease: DesktopLease = { status: 'idle', holder: null }
  #reserved: DesktopControllerIdentity | undefined
  readonly #waiting = new Set<{ identity: DesktopControllerIdentity; settle: (error?: unknown) => void }>()
  readonly #plans = new Map<string, {
    target: string
    generation: number
    stopped?: boolean
    steeringGeneration?: number
  }>()
  // A handoff can outlive the tool plan and its whole turn. Null means that
  // no window in this session has been observed since the user resumed.
  readonly #resumedTargets = new Map<string, string | null>()
  #linkedMonitor: string | undefined
  #monitorRoot: string | undefined
  #portalShare: { windowId: string; access: 'view' | 'control' } | undefined
  readonly #live: DesktopLiveAccess
  readonly #detachVisual: () => void
  #lastOverlayVisualState: boolean
  #warmKey = ''
  #warmLease: { client: ComputerUseSidecarClient; id: string; root: string; result: ReturnType<ComputerUseSidecarClient['callTool']> } | undefined
  #monitorClient: ComputerUseSidecarClient | undefined

  #warmDesktop() {
    if (process.platform !== 'win32') return
    const call = this.#live.activeCall
    const source = call && this.#live.latest(call.owner.sessionId, call.callId)
    const id = source?.monitorId ?? source?.windowId
    const key = call && id ? JSON.stringify([call.callId, id]) : ''
    if (key === this.#warmKey) return
    this.#warmKey = key
    const previous = this.#warmLease
    this.#warmLease = undefined
    if (previous) void previous.client.callTool('window_manage', { op: 'unshare' }).catch(() => {})
    if (!call || !id) return
    if (!isComputerUsePluginReady()) { this.#warmKey = ''; return }
    const root = call.owner.rootSessionId
    void this.ensurePersistentElevationSynced().then(async () => {
      if (key !== this.#warmKey || this.#holder || this.#reserved || this.#releasing) return
      const client = this.isElevationGranted(root) ? this.#getOrCreateElevatedClient(this.#persistentElevationGranted) : this.#client
      const options = { showTargetBorder: getComputerUsePluginSettings().showTargetBorder }
      if (!source?.monitorId) {
        await client.callTool('window_manage', { op: 'list_monitors' }, options)
        return
      }
      const result = client.callTool('window_manage', { op: 'share', source: 'monitor', monitor_id: id, control_epoch: this.#controlEpoch }, options)
      this.#warmLease = { client, root, id, result }
      try {
        if ((await result).isError) throw new Error('monitor_share_unavailable')
      } catch (error) {
        if (this.#warmLease?.result === result) this.#warmLease = undefined
        throw error
      }
    }).catch(error => console.debug('[Live] 桌面预热未完成', error))
  }

  #syncVisual() {
    const marks = this.#annotationOwner
    if (marks?.source && this.#live.guideSource(marks.session, marks.target)?.grant !== marks.source.grant) {
      recordDiagnostic({ kind: 'voice_delegation', session: diagnosticKey(marks.session), call: diagnosticKey(marks.source.callId), voiceStage: 'source_changed' })
      void this.clearAnnotations(marks.root)
    }
    this.#warmDesktop()
    if (this.#linkedMonitor && this.#monitorRoot && !this.#live.hasMonitor(this.#monitorRoot, this.#linkedMonitor)) {
      const session = this.#monitorRoot
      this.#linkedMonitor = undefined
      void this.stop(session)
    }
    if (this.#lastOverlayVisualState === this.#live.visualActive) return
    this.#lastOverlayVisualState = this.#live.visualActive
    this.#lastSyncedOverlayKey = null
    if (!this.#holder) return
    const payload = { overlay: this.#overlay(this.#targetWindowId) }
    void this.#client.configureOverlay?.(payload)
    void this.#elevatedClient?.configureOverlay?.(payload)
  }
  #stopRevision = 0
  readonly #listeners = new Set<(snapshot: ComputerUseStatusSnapshot) => void>()
  readonly #pauseWaiters = new Set<PauseWaiter>()
  readonly #userWaitCounts = new Map<string, number>()
  #windowHandoff = false

  #revision = 0
  #preview: { id: string; data: string; windowId: string | null; rendered?: Promise<string | null> } | null = null
  #foregroundClient: ComputerUseSidecarClient | null = null
  #annotationOwner?: {
    root: string; session: string; client: ComputerUseSidecarClient; target: string
    source: ReturnType<typeof desktopLiveAccess.guideSource>
  }
  #guideTimer?: ReturnType<typeof setTimeout>

  recentGuideTarget(session: string) {
    const owner = this.#annotationOwner
    if (owner?.session !== session || owner.root !== session) return
    if (owner.source && this.#live.guideSource(session, owner.target)?.grant !== owner.source.grant) return
    if (!owner.source && owner.target.startsWith('monitor:') && !this.ownsMonitor(session, owner.target)) return
    return owner.target
  }

  #forgetGuides() {
    clearTimeout(this.#guideTimer)
    const source = this.#annotationOwner?.source
    this.#annotationOwner = undefined
    if (source?.key) this.#live.guideDelivery?.({ type: 'guide_patch', callId: source.callId, patch: { key: source.key } })
  }

  // Only a currently shared surface gets feedback. Poll revisions while guides
  // exist so double Esc or a minimized window also invalidates a static video.
  async #refreshGuides(revision?: number) {
    const owner = this.#annotationOwner
    const source = owner?.source
    if (!owner || !source?.key || !owner.client.readGuides || !this.#live.guideDelivery) return
    const patch = await owner.client.readGuides(owner.target, revision).catch(() => undefined)
    if (owner !== this.#annotationOwner || this.#live.guideSource(owner.session, owner.target)?.grant !== source.grant) return
    if (patch?.retired) { this.#forgetGuides(); return }
    if (!patch?.unchanged) {
      this.#live.guideDelivery({ type: 'guide_patch', callId: source.callId,
        patch: { key: source.key, ...(patch?.png && patch.box && { png: patch.png, box: patch.box }) } })
      revision = patch?.revision
    }
    if (patch) this.#guideTimer = setTimeout(() => void this.#refreshGuides(revision), 500)
  }

  // The click-through overlay can outlive its input lease and screenshot grant.
  // Never start a new capture or act on a stale HWND just to dismiss it.
  async clearAnnotations(sessionId: string): Promise<boolean> {
    const owner = this.#annotationOwner
    if (!owner || (owner.root !== sessionId && owner.session !== sessionId)) return true
    try {
      await owner.client.configureOverlay({ clear_annotations: true })
      if (this.#annotationOwner === owner) this.#forgetGuides()
      return true
    } catch {
      return false
    }
  }
  #targetWindowId: string | null = null
  #targetWindowTitle: string | null = null
  #activeToolName: ComputerUseToolName | null = null
  #activeStepTitle: string | null = null
  #waitingForInput = false
  #stepCount = 0
  #lastError: string | null = null
  #lastSyncedOverlayKey: string | null = null
  #inFlightAbortController: AbortController | null = null
  #unsubscribePluginInvalidation: (() => void) | null = null
  #unsubscribeOverlaySettings: (() => void) | null = null

  constructor(options?: ComputerUseServiceOptions) {
    this.#live = options?.live ?? desktopLiveAccess
    this.#lastOverlayVisualState = this.#live.visualActive
    this.#detachVisual = this.#live.subscribe(() => this.#syncVisual())
    this.#pathOptions = options?.pathOptions
    this.#injectedElevatedClient = options?.elevatedSidecarClient
    this.#hasInjectedClients = Boolean(options?.sidecarClient || options?.elevatedSidecarClient)
    this.#supportsWindowsFastProtocol = process.platform === 'win32'
      && (options?.windowsFastProtocol ?? !this.#hasInjectedClients)
    this.#client = options?.sidecarClient ?? new ComputerUseSidecarClient({
      ...options?.pathOptions,
      onDisconnected: () => {
        options?.pathOptions?.onDisconnected?.()
        void this.#recording.cancel()
        this.#forgetSharedDesktop()
        this.#observations.clearSnapshots()
        this.#lastSyncedOverlayKey = null
      },
    })
    this.#unsubscribePluginInvalidation = onComputerUsePluginInvalidated(async () => {
      await this.handlePluginInvalidated()
    })
    this.#unsubscribeOverlaySettings = onComputerUseOverlaySettingsChanged((config) => {
      this.#lastSyncedOverlayKey = null
      if (this.#status !== 'idle') {
        const payload = { overlay: this.#overlay(this.#targetWindowId, config) }
        void this.#client.configureOverlay?.(payload)
        if (this.#elevatedClient?.isAlive()) {
          void this.#elevatedClient.configureOverlay?.(payload)
        }
      }
    })
  }

  isElevationSupported(): boolean {
    return process.platform === 'win32' && isComputerUsePlatformSupported()
  }

  async ensurePersistentElevationSynced(force = false): Promise<void> {
    if (this.#hasInjectedClients || !this.isElevationSupported()) return
    if (this.#persistentProbePromise) {
      await this.#persistentProbePromise
      return
    }
    if (!force && this.#lastPersistentProbeAt > 0) {
      return
    }
    const probe = (async () => {
      const status = await probeWindowsPersistentElevationStatus(this.#pathOptions)
      if (!status.probeFailed) {
        this.#lastPersistentProbeAt = Date.now()
      }
      const installed = status.installed || status.running
      const active = status.running && status.elevated && status.hashMatches
      if (this.#persistentElevationInstalled !== installed || this.#persistentElevationGranted !== active) {
        this.#persistentElevationInstalled = installed
        this.#persistentElevationGranted = active
        this.#emitStateChanged()
      }
    })().catch(() => {}).finally(() => {
      if (this.#persistentProbePromise === probe) {
        this.#persistentProbePromise = null
      }
    })
    this.#persistentProbePromise = probe
    await probe
  }

  #getOrCreateElevatedClient(persistent: boolean): ComputerUseSidecarClient {
    if (!this.#elevatedClient) {
      this.#elevatedClient = this.#injectedElevatedClient ?? new ComputerUseSidecarClient({
        ...this.#pathOptions,
        elevated: true,
        persistentElevation: persistent,
        onDisconnected: () => {
          this.#elevatedSessions.clear()
          this.#lastPersistentProbeAt = 0
          if (!this.#injectedElevatedClient) {
            this.#elevatedClient = null
          }
          this.#lastSyncedOverlayKey = null
          this.#emitStateChanged()
        },
      })
    }
    return this.#elevatedClient
  }

  isElevationGranted(rootSessionId?: string | null): boolean {
    if (!this.isElevationSupported()) return false
    if (this.#persistentElevationGranted) return true
    if (this.#elevatedSessions.has('__workbench__')) return true
    const key = rootSessionId?.trim()
    return Boolean(key && this.#elevatedSessions.has(key))
  }

  async requestElevation(input?: {
    readonly rootSessionId?: string | null
    readonly scope?: 'persistent' | 'session' | 'workbench' | 'once'
    readonly signal?: AbortSignal
  }): Promise<ComputerUseControlResult> {
    if (!this.isElevationSupported()) {
      throw new ComputerUseServiceError(
        'computer_use_platform_unsupported',
        desktopBackendUnavailableReason(),
        false,
        false,
      )
    }
    if (!isComputerUsePluginReady()) {
      throw new ComputerUseServiceError(
        'computer_use_plugin_not_ready',
        'Desktop control plugin is not installed or enabled.',
        false,
        false,
      )
    }

    const scope = input?.scope ?? 'persistent'
    const wantsPersistent = scope === 'persistent'

    // A running temporary client cannot establish a persistent grant by itself.
    if (wantsPersistent && !this.#hasInjectedClients && (!input?.rootSessionId?.trim() || this.#elevatedClient)) {
      try {
        await provisionWindowsPersistentElevation(this.#pathOptions, input?.signal)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('computer_use_uac_cancelled')) {
          throw new ComputerUseServiceError(
            'ERR_UIPI_ELEVATION_CANCELLED',
            '已取消 Windows UAC 管理员权限授权。',
            false,
            false,
          )
        }
        throw new ComputerUseServiceError(
          'ERR_UIPI_ELEVATION_FAILED',
          `无法配置长期管理员权限桌面控制助手：${message}`,
          false,
          false,
        )
      }
      this.#persistentElevationGranted = true
      this.#persistentElevationInstalled = true
      this.#lastPersistentProbeAt = Date.now()
      this.#emitStateChanged()
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }

    const elevatedClient = this.#getOrCreateElevatedClient(wantsPersistent)
    if (!elevatedClient.isAlive()) {
      try {
        await elevatedClient.callTool(
          'window_manage',
          { op: 'list', limit: 1 },
          {
            showTargetBorder: getComputerUsePluginSettings().showTargetBorder,
            signal: input?.signal,
          },
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!this.#injectedElevatedClient) {
          this.#elevatedClient = null
        }
        await elevatedClient.shutdown().catch(() => {})
        if (message.includes('computer_use_uac_cancelled')) {
          throw new ComputerUseServiceError(
            'ERR_UIPI_ELEVATION_CANCELLED',
            '已取消 Windows UAC 管理员权限授权。',
            false,
            false,
          )
        }
        throw new ComputerUseServiceError(
          'ERR_UIPI_ELEVATION_FAILED',
          `无法启动管理员权限桌面控制助手：${message}`,
          false,
          false,
        )
      }
    }

    if (wantsPersistent) {
      this.#persistentElevationGranted = true
      this.#persistentElevationInstalled = true
      this.#lastPersistentProbeAt = Date.now()
    } else if (scope === 'workbench') {
      this.#elevatedSessions.add('__workbench__')
    } else if (scope === 'session') {
      const key = input?.rootSessionId?.trim()
      if (key) this.#elevatedSessions.add(key)
    }
    this.#emitStateChanged()
    return Object.freeze({
      snapshot: this.getState(),
      requiresContinuationTurn: false,
    })
  }

  async revokeElevation(sessionId?: string | null): Promise<ComputerUseControlResult> {
    const key = sessionId?.trim()
    if (key) {
      this.#elevatedSessions.delete(key)
      if (
        !this.#persistentElevationGranted
        && this.#elevatedSessions.size === 0
        && this.#transientElevationDepth === 0
        && this.#elevatedClient
      ) {
        const client = this.#elevatedClient
        if (!this.#injectedElevatedClient) {
          this.#elevatedClient = null
        }
        await client.shutdown().catch(() => {})
      }
      this.#emitStateChanged()
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: false,
      })
    }

    const temporaryOnly = !this.#persistentElevationGranted && !this.#persistentElevationInstalled
      && (this.#elevatedSessions.size > 0 || this.#transientElevationDepth > 0)
    this.#persistentElevationGranted = false
    this.#persistentElevationInstalled = false
    this.#elevatedSessions.clear()
    if (this.#transientElevationDepth === 0 && this.#elevatedClient) {
      const client = this.#elevatedClient
      if (!this.#injectedElevatedClient) {
        this.#elevatedClient = null
      }
      await client.shutdown().catch(() => {})
    }
    if (!temporaryOnly && !this.#hasInjectedClients && process.platform === 'win32') {
      try {
        await uninstallWindowsPersistentElevation(this.#pathOptions)
      } catch (error) {
        this.#lastPersistentProbeAt = 0
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('computer_use_uac_cancelled')) {
          throw new ComputerUseServiceError(
            'ERR_UIPI_ELEVATION_CANCELLED',
            '已取消撤销管理员权限。',
            false,
            false,
          )
        }
        throw new ComputerUseServiceError(
          'ERR_UIPI_ELEVATION_FAILED',
          `撤销长期管理员权限失败：${message}`,
          false,
          false,
        )
      }
    }
    this.#emitStateChanged()
    return Object.freeze({
      snapshot: this.getState(),
      requiresContinuationTurn: false,
    })
  }

  beginUserWait(sessionId: string): void {
    const key = sessionId.trim()
    if (!key) return
    const wasWaiting = this.#isHolderUserWaiting()
    this.#userWaitCounts.set(key, (this.#userWaitCounts.get(key) ?? 0) + 1)
    const nowWaiting = this.#isHolderUserWaiting()
    if (!wasWaiting && nowWaiting && this.#status !== 'idle') {
      this.#foregroundClient = null
      void this.#client.configureOverlay?.({ user_wait: true })
      if (this.#elevatedClient?.isAlive()) {
        void this.#elevatedClient.configureOverlay?.({ user_wait: true })
      }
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
    const idleWaitCleared = this.#status === 'idle' && !this.#holder && this.#userWaitCounts.size === 0
    if ((wasWaiting && !nowWaiting && this.#status === 'running') || idleWaitCleared) {
      if (this.#client.isAlive()) void this.#client.configureOverlay?.({ user_wait: false })
      if (this.#elevatedClient?.isAlive()) {
        void this.#elevatedClient.configureOverlay?.({ user_wait: false })
      }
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
    if (wasWaiting !== waiting) {
      void this.#client.configureOverlay?.({ user_wait: waiting })
      if (this.#elevatedClient?.isAlive()) {
        void this.#elevatedClient.configureOverlay?.({ user_wait: waiting })
      }
    }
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
    const cameras = this.#recording.camera.status
    const supported = isComputerUsePlatformSupported()
    const pluginReady = supported && isComputerUsePluginReady()
    const elevationSupported = this.isElevationSupported()
    const elevationPersistent = Boolean(elevationSupported && this.#persistentElevationGranted)
    const elevationInstalled = Boolean(
      elevationSupported && (this.#persistentElevationInstalled || this.#persistentElevationGranted),
    )
    const elevated = Boolean(
      elevationSupported
      && (this.#persistentElevationGranted || this.#elevatedClient?.isAlive() || this.#elevatedSessions.size > 0),
    )
    if (this.#status === 'idle' || !this.#holder) {
      return { cameras, ...createIdleComputerUseStatusSnapshot({
        supported,
        pluginReady,
        elevated,
        elevationPersistent,
        elevationInstalled,
        elevationSupported,
        revision: this.#revision,
        updatedAt: Date.now(),
      }) }
    }
    return Object.freeze({
      cameras,
      revision: this.#revision,
      supported,
      pluginReady,
      elevated,
      elevationPersistent,
      elevationInstalled,
      elevationSupported,
      status: this.#status,
      sessionId: this.#holder.sessionId,
      rootSessionId: this.#holder.rootSessionId,
      turnId: this.#holder.turnId,
      callId: this.#holder.callId,
      ...(this.#preview && this.#preview.windowId === this.#targetWindowId ? { previewId: this.#preview.id } : {}),
      targetScope: this.#desktop(this.#targetWindowId) ? 'desktop' as const : 'window' as const,
      queuedControllers: [...this.#waiting].map(({ identity: { rootSessionId, label } }) => ({ rootSessionId, label })),
      controllerLabel: this.#holder.label,
      targetWindowId: this.#targetWindowId,
      targetWindowTitle: this.#targetWindowTitle,
      activeToolName: this.#activeToolName,
      activeStepTitle: this.#waitingForInput && this.#status === 'running' ? '等待你用完键鼠' : this.#activeStepTitle,
      ...(this.#waitingForInput && this.#status === 'running' && { waitingForInput: true }),
      ...(this.#scroll && this.#status === 'running' && { scrolling: true }),
      ...(this.#waitingForScene && this.#status === 'running' && { waitingForScene: true }),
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
    if (args.camera !== undefined || args.action === 'record_stop' || args.action === 'record_checkpoint') return undefined
    if (args.action !== undefined && args.action !== 'crop' && args.window_id) return canonicalizeWindowId(args.window_id)
    const budget = resolveComputerUseVisionBudget({provider:apiProvider, model})
    return this.#observations.anchors.getSnapshot(sessionId, typeof args.snapshot_id === 'string' ? args.snapshot_id.trim() : undefined, {
      preferVisual: budget.preferredCoordinateMode === 'sent_image_px', windowId: canonicalizeWindowId(args.window_id) || undefined,
    })?.windowId
  }

  private snapshotWindowId(sessionId: string, snapshotId: unknown) {
    return typeof snapshotId === 'string' ? this.#observations.anchors.getSnapshot(sessionId, snapshotId)?.windowId : undefined
  }

  getCachedWindow(windowId: string | undefined): ComputerUseTargetWindowObservation | null {
    return this.#observations.getCachedWindow(windowId)
  }

  async #lookupSharedWindow(windowId: string, signal?: AbortSignal) {
    if (process.platform !== 'win32' || !isComputerUsePluginReady('window_manage')) return null
    const id = canonicalizeWindowId(windowId)
    if (!id.startsWith('hwnd:')) return null
    const result = await this.#client.callTool('window_manage', { op: 'list', query: id },
      { signal, showTargetBorder: getComputerUsePluginSettings().showTargetBorder })
    const block = result.content.find(item => item.type === 'text')
    if (result.isError || !block) return null
    const data: unknown = JSON.parse(block.text)
    if (!isRecord(data) || !Array.isArray(data.windows)) return null
    const match: unknown = data.windows.find((item: unknown) => isRecord(item) && canonicalizeWindowId(item.window_id) === id)
    return isRecord(match) ? match : null
  }

  async resolveWatchWindow(windowId: string, signal?: AbortSignal) {
    const match = await this.#lookupSharedWindow(windowId, signal)
    return match && this.#observations.recordWindowSummary(match)
  }

  async prepareVoiceWindow(windowId: string) {
    // Keep speculative reads out of the observation and approval caches.
    if (this.#holder || this.#reserved || this.#releasing || this.#executionQueues.size) return
    const win = await this.#lookupSharedWindow(windowId)
    if (win?.foreground && win.pid && win.dpi && Array.isArray(win.bounds_px)
      && !win.hung && !win.minimized && !win.cloaked) return windowFrameKey(win)
  }

  #forgetSharedDesktop(): void {
    this.#linkedMonitor = undefined
    this.#monitorRoot = undefined
    this.#portalShare = undefined
    this.#monitorClient = undefined
    this.#warmLease = undefined
    if (this.#targetWindowId && this.#observations.isSharedDesktop(this.#targetWindowId)) {
      this.#preview = null
      this.#targetWindowId = null
      this.#targetWindowTitle = null
    }
    this.#observations.forgetSharedDesktop()
  }

  resolveTargetElementSummary(
    rootSessionId: string,
    args: Readonly<Record<string, unknown>>,
  ): ComputerUseTargetElementObservation | null {
    return this.#observations.resolveTargetElementSummary(rootSessionId, args)
  }

  #desktop(id?: string | null) {
    return !!id && (id.startsWith('monitor:') || this.#observations.isSharedDesktop(id))
  }

  #overlay(id?: string | null, config = getComputerUseOverlayConfig()) {
    const wire = toSidecarOverlayWire(config)
    return this.#live.visualActive || this.#desktop(id) ? { ...wire, lock_input: false, cursor_only: true } : wire
  }

  ownsMonitor(root: string, id: string) {
    return id.startsWith('monitor:') && (this.#live.hasMonitor(root, id)
      || (this.#monitorRoot === root && this.#observations.isSharedDesktop(id)))
  }

  portalShareAccess(root: string, id: string) {
    // Listing a portal surface never grants access. Only the successful share
    // response binds the native handle to the controller that opened it.
    if (this.#monitorRoot === root && this.#portalShare?.windowId === id && this.#observations.isSharedDesktop(id)) {
      return this.#portalShare.access
    }
    return undefined
  }

  controlEpochFor(root: string) {
    return this.#holder?.rootSessionId === root ? this.#controlEpoch : undefined
  }

  // Fence the remaining native steps but keep the request open for the
  // partial delivery receipt. An explicit stop still aborts immediately.
  yieldToSteering(sessionId: string) {
    const owns = this.#holder?.sessionId === sessionId || this.#holder?.rootSessionId === sessionId
    // A command can be waiting behind a read, another lease or a native
    // operation. Retire its queue generation before inspecting the active tool.
    const pendingRoot = this.#reserved?.sessionId === sessionId ? this.#reserved.rootSessionId : sessionId
    const plan = this.#plans.get(owns ? this.#holder!.rootSessionId : pendingRoot)
    if (plan) plan.steeringGeneration = ++plan.generation
    for (const item of [...this.#waiting]) {
      if (item.identity.sessionId === sessionId || item.identity.rootSessionId === sessionId) {
        item.settle(new ComputerUseServiceError('ERR_ACTION_SUPERSEDED', '指令已更新，未执行排队中的操作。', false, false))
      }
    }
    if (owns) {
      this.#scroll?.control('stop')
      if (this.#waitingForScene) this.#inFlightAbortController?.abort(new Error('USER_INTERRUPTED'))
    }
    if (process.platform !== 'win32' || !owns
      || this.#status !== 'running' || this.#activeToolName !== 'act') return
    this.#advanceControlEpoch('yield')
  }

  interrupt(session: string) {
    const holder = this.#holder
    if (!holder || (holder.rootSessionId !== session && holder.sessionId !== session)) return
    const plan = this.#plans.get(holder.rootSessionId)
    if (plan) plan.generation++
    this.#advanceControlEpoch('interrupt')
  }

  #advanceControlEpoch(reason: 'yield' | 'interrupt' | 'park-scroll') {
    const epoch = ++this.#controlEpoch
    if (reason === 'interrupt') this.#inFlightAbortController?.abort(new Error('USER_INTERRUPTED'))
    const payload = reason === 'yield' ? { yield_before_epoch: epoch } : { control_epoch: epoch }
    void this.#client.configureOverlay?.(payload)
    void this.#elevatedClient?.configureOverlay?.(payload)
  }

  #busy() {
    const label = this.#holder?.label ?? this.#reserved?.label ?? '其他会话'
    return new ComputerUseServiceError('desktop_lease_busy',
      '桌面由「' + label + '」占用。请优先使用内置浏览器或文件命令，或稍后重试。', true, false)
  }

  get #holder() { return this.#lease.holder }
  get #status() { return this.#lease.status }
  get #releasing() { return this.#lease.status === 'idle' && !!this.#lease.releasing }

  // Keep ownership changes synchronous. The reservation spans asynchronous
  // cleanup and can coexist with a paused holder until its request resumes.
  #transitionLease(next: DesktopLease | { status: 'reserve' | 'withdraw'; owner: DesktopControllerIdentity }) {
    if ('owner' in next) {
      if (next.status === 'reserve') this.#reserved = next.owner
      else if (this.#reserved === next.owner) this.#reserved = undefined
      return
    }
    if (next.status === 'running' && this.#reserved === next.holder) this.#reserved = undefined
    if (next.status === 'idle') {
      if (next.releasing) this.#stopRevision++
      this.#windowHandoff = false
      this.#stepCount = 0
      this.#lastError = null
    }
    if (next.status !== 'running') {
      this.#activeToolName = null
      this.#activeStepTitle = null
    }
    this.#lease = next
  }

  #handoff() {
    if (this.#holder || this.#reserved || this.#releasing) return
    const head = this.#waiting.values().next().value
    if (head) {
      this.#transitionLease({ status: 'reserve', owner: head.identity })
      head.settle()
    }
  }

  #waitForLease(identity: DesktopControllerIdentity, signal?: AbortSignal) {
    if (this.#status === 'paused') throw this.#busy()
    return new Promise<void>((resolve, reject) => {
      const abort = () => waiter.settle(signal?.reason ?? new Error('aborted'))
      const waiter = { identity, settle: (error?: unknown) => {
        if (!this.#waiting.delete(waiter)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error !== undefined) reject(error)
        else resolve()
        this.#emitStateChanged()
        this.#handoff()
      } }
      const timer = setTimeout(() => waiter.settle(this.#busy()), 15_000)
      this.#waiting.add(waiter)
      signal?.addEventListener('abort', abort, { once: true })
      this.#emitStateChanged()
      if (signal?.aborted) abort()
    })
  }

  observePointInput(request: Parameters<DesktopPointInput['observe']>[0]) {
    return this.#delivered?.pointInput?.observe(request, this.#live.bindDesktopDecision(request.sessionId, true))
  }

  // Expand before approval. A second call, even from the same model output,
  // cannot silently bind to whatever crop happens to be current at execution.
  bindPointInput(identity: DesktopControllerIdentity, args: Readonly<Record<string, unknown>>) {
    const prior = this.#delivered
    const input = prior?.pointInput
    const stale = () => new ComputerUseServiceError('ERR_STALE_REF',
      '本次单击缺少对应的有效裁图。请核对最新画面并用完整的窗口和定位参数继续。', true, false)
    if (!prior || !input) throw stale()
    const assertObservation = () => {
      if (this.#delivered !== prior || this.#holder !== prior.owner || this.#status !== 'running'
        || this.#controlEpoch !== prior.epoch || this.#resumedTargets.has(identity.rootSessionId) || !input.current()
        || !input.matchesAnchor(this.#observations.anchors, identity.rootSessionId)) throw stale()
    }
    assertObservation()
    const bound = input.take(identity, args)
    if (!bound) throw stale()
    return { args: bound, assertObservation, pointFrameKey: input.frameKey }
  }

  #requiresFreshObservation(root: string, window: string) {
    const resumed = this.#resumedTargets.get(root)
    return resumed !== undefined && (!resumed || resumed !== window)
  }

  // Each continuation is pinned to the preceding native snapshot and the
  // same foreground window, including across approval and queue waits.
  bindLineInput(identity: DesktopControllerIdentity, raw: Readonly<Record<string, unknown>>) {
    const args = process.platform === 'win32' && expandDesktopLines(raw)
    if (!args) throw new ComputerUseServiceError('ERR_INVALID_ARGS',
      'Use lines with window_id and either live_frame or snapshot_id. Use batch for other options.', true, false)
    const intermediate = this.#supportsWindowsFastProtocol
      && isIntermediateDesktopLineStream(identity.sessionId, identity.turnId, desktopClickInvocation(identity)?.callId)
    const expanded = {
      ...args,
      auto_observe: intermediate ? 'none' : 'skeleton',
      ...(intermediate ? { _skip_post_frame: true } : {}),
    }
    if ('live_frame' in args) return { args: expanded }
    const prior = this.#delivered
    const win = this.getCachedWindow(args.window_id)
    const pointFrameKey = win && this.#observations.frameKey(win)
    const stale = () => new ComputerUseServiceError('ERR_STALE_REF',
      '连续动作的窗口或快照已变化。请核对当前画面，不要重复已发送的动作。', false, false)
    if (!prior || !pointFrameKey || prior.window !== args.window_id || prior.snapshot !== args.snapshot_id
      || prior.owner.sessionId !== identity.sessionId || prior.owner.turnId !== identity.turnId
      || prior.owner.executionId !== identity.executionId || prior.owner.rootSessionId !== identity.rootSessionId
      || prior.owner.actor !== identity.actor) throw stale()
    const assertObservation = () => {
      if (prior !== this.#delivered || this.#holder !== prior.owner || this.#controlEpoch !== prior.epoch
        || this.#status !== 'running' || this.#requiresFreshObservation(identity.rootSessionId, prior.window)) throw stale()
    }
    assertObservation()
    return { args: expanded, assertObservation, pointFrameKey }
  }

  // Only a reference from a complete observation actually returned to this turn
  // can omit the window. Bind before approval; never infer from foreground focus.
  bindObservedControl(identity: DesktopControllerIdentity, args: Readonly<Record<string, unknown>>) {
    const prior = this.#delivered
    const ref = typeof args.target_ref === 'string' ? ELEMENT_REF_RE.exec(normalizeElementRef(args.target_ref)) : null
    const stale = () => new ComputerUseServiceError('ERR_STALE_REF', '目标不明确或观察已过期，请重新观察并指定窗口。', true, false)
    if (!prior || !ref || (!prior.canDiff && !ref.groups?.snapshot) || (ref.groups?.snapshot && ref.groups.snapshot !== prior.snapshot)
      || (args.snapshot_id != null && args.snapshot_id !== prior.snapshot)
      || ['target', 'point', 'to_point', 'region', 'annotations', 'batch', 'crop_id'].some(key => args[key] != null)
      || !this.resolveTargetElementSummary(identity.rootSessionId, { target_ref: args.target_ref, snapshot_id: prior.snapshot })) throw stale()
    const assertObservation = () => {
      if (prior !== this.#delivered || prior.owner !== this.#holder || prior.epoch !== this.#controlEpoch
        || this.#status !== 'running' || identity.sessionId !== prior.owner.sessionId || identity.turnId !== prior.owner.turnId
        || identity.executionId !== prior.owner.executionId
        || identity.rootSessionId !== prior.owner.rootSessionId || this.#requiresFreshObservation(identity.rootSessionId, prior.window)) throw stale()
    }
    assertObservation()
    return { args: { ...args, window_id: prior.window, snapshot_id: prior.snapshot }, assertObservation }
  }

  async executeTool(input: ExecuteComputerUseToolInput): Promise<ExecuteComputerUseToolOutput> {
    const toolEnteredAt = performance.now()
    if (input.toolName === 'act' && input.args.window_id == null && input.args.target_ref != null) {
      input = { ...input, ...this.bindObservedControl(input.identity, input.args) }
    }
    // A superseded approval must not cancel a newer controller while queuing.
    input.assertObservation?.()
    const reservation = this.#voiceInput
    if (reservation && input.identity.rootSessionId === reservation.sessionId
      && (input.identity.turnId !== reservation.turnId || input.identity.sessionId !== reservation.sessionId)) {
      reservation.cancel()
    }
    if (input.toolName === 'inspect_visual') {
      if (invalidRecording(input.args)) throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Invalid inspect_visual recording options.', true, false)
      if (process.platform !== 'win32' && startsWindowRecording(input.args)) {
        return { ok: false, errorCode: 'desktop_recording_unavailable', data: { status: 'error', error_code: 'desktop_recording_unavailable' } }
      }
      if (desktopPlatform.kind === 'wayland' && !input.args.camera
        && (input.args.action === undefined || input.args.action === 'crop')
        && (typeof input.args.snapshot_id !== 'string' || !input.args.snapshot_id.trim() || !Array.isArray(input.args.region))) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Wayland crops require a shared snapshot_id and region.', true, false)
      }
    }
    if (!isComputerUsePlatformSupported()) {
      throw new ComputerUseServiceError(
        'computer_use_platform_unsupported',
        desktopBackendUnavailableReason(),
        false,
        false,
      )
    }
    input.signal?.throwIfAborted()

    const normalizedInput: ExecuteComputerUseToolInput = {
      ...input,
      args: normalizeDesktopArguments(input.args),
    }

    const queueKey = normalizedInput.identity.rootSessionId
    const guideSession = normalizedInput.identity.sessionId
    const guideWindow = canonicalizeWindowId(normalizedInput.args.window_id)
    const guide = input.toolName === 'act' && normalizedInput.args.action === 'annotate'
    const requestedSource = guide ? this.#live.guideSource(guideSession, guideWindow) : undefined
    const clearGuides = input.toolName === 'act' && input.args.action === 'clear_annotations' && input.args.batch === undefined
    const target = clearGuides ? '' : canonicalizeWindowId(input.args.window_id) || (input.args.op === 'share'
      ? canonicalizeWindowId(input.args.monitor_id) || 'monitor:primary' : '')
    const plan = this.#plans.get(queueKey) ?? { target: '', generation: 0 }
    this.#plans.set(queueKey, plan)
    if (target && plan.target && target !== plan.target) {
      if (this.#holder?.rootSessionId === queueKey) this.interrupt(queueKey)
      else plan.generation++
    }
    if (target) plan.target = target
    const generation = plan.generation
    const existingTail = this.#executionQueues.get(queueKey)
    let releaseQueue!: () => void
    const currentTail = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    const chainedTail = existingTail ? existingTail.then(() => currentTail) : currentTail
    this.#executionQueues.set(queueKey, chainedTail)

    try {
      if (existingTail) {
        input.listTiming?.enter('desktop_queue_ms')
        await existingTail
        input.listTiming?.enter('desktop_host_ms')
      }
      input.signal?.throwIfAborted()
      if (clearGuides) {
        if (generation !== plan.generation) throw new ComputerUseServiceError('ERR_ACTION_SUPERSEDED', '清除指令已过期。', false, false)
        input.assertCurrent?.()
        if (!await this.clearAnnotations(queueKey)) {
          throw new ComputerUseServiceError('ERR_INTERNAL', '未能清除屏幕标注。', true, false)
        }
        return { ok: true, data: { status: 'ok', action: 'clear_annotations' } }
      }
      if (plan.stopped) throw new ComputerUseServiceError('computer_use_stopped_by_user', '桌面控制已停止。', false, false)
      if (this.#releasing || this.#reserved || (this.#holder && this.#holder.rootSessionId !== queueKey)) {
        input.listTiming?.enter('desktop_lease_ms')
        await this.#waitForLease(input.identity, input.signal)
        input.listTiming?.enter('desktop_host_ms')
      }
      const assertPlanCurrent = () => {
        if (plan.stopped) throw new ComputerUseServiceError('computer_use_stopped_by_user', '桌面控制已停止。', false, false)
        if (generation === plan.generation) return
        if (plan.generation === plan.steeringGeneration) {
          throw new ComputerUseServiceError('ERR_ACTION_SUPERSEDED', '指令已更新，未执行旧步骤。请按新要求重新核对目标。', false, false)
        }
        throw new ComputerUseServiceError('USER_INTERRUPTED', '桌面控制目标已变化，请重新观察。', false, false)
      }
      assertPlanCurrent()
      // Keep the global slot until the new holder is installed, including any
      // asynchronous cleanup of a recording retained by the previous goal.
      this.#transitionLease({ status: 'reserve', owner: input.identity })
      // Only the same turn can use a previously delivered UIA baseline. Unseen
      // samples from local scrolling and waits must not become a diff base.
      input.assertObservation?.()
      if (guide && requestedSource?.grant !== this.#live.guideSource(guideSession, guideWindow)?.grant) {
        throw new ComputerUseServiceError('ERR_STALE_REF', '共享画面已切换，请重新定位。', true, false)
      }
      const prior = this.#delivered
      const read = normalizedInput.args
      if (input.toolName === 'act' && prior && prior.owner.rootSessionId === queueKey && prior.window === target
        && typeof read.snapshot_id === 'string' && prior.snapshot !== read.snapshot_id
        && [read, read.edit, ...Array.isArray(read.batch) ? read.batch : [], ...Array.isArray(read.annotations) ? read.annotations : []]
          .some(step => isRecord(step) && (step.point || step.to_point || step.path || step.region))) {
        const sameTurn = prior.owner === this.#holder && prior.epoch === this.#controlEpoch && this.#status === 'running'
          && prior.owner.sessionId === input.identity.sessionId && prior.owner.turnId === input.identity.turnId
          && prior.owner.actor === input.identity.actor && prior.owner.executionId === input.identity.executionId
          && !this.#resumedTargets.has(queueKey)
        const hint = sameTurn && SNAPSHOT_ID_PATTERN.test(prior.snapshot)
          ? `请按上一步的 snapshot_id=${prior.snapshot}${prior.crop ? '、crop_id=' + prior.crop : ''} 核对进度并重新定位，不要只换 ID 重放旧坐标。`
          : '请重新观察并核对当前进度。'
        throw new ComputerUseServiceError('ERR_STALE_REF', '已有更新画面，本次未发送输入。' + hint, true, false)
      }
      this.#delivered = undefined
      const whole = input.toolName === 'observe' && !read.root_ref && !read.query && !read.surface
        && !read.force_vision && !read.inspect && !read.since_snapshot_id && !read.mode && !read.wait_for
      const incremental = whole && (process.platform === 'win32' || read.wait_ms) && prior?.canDiff && prior.window === target && prior.owner.rootSessionId === queueKey && prior.epoch === this.#controlEpoch
        && prior.owner.sessionId === input.identity.sessionId && prior.owner.turnId === input.identity.turnId
        && prior.owner.executionId === input.identity.executionId
        && this.#holder?.turnId === prior.owner.turnId && this.#status === 'running' && !this.#resumedTargets.has(queueKey)
      const result = await this.#executeToolSerialized(
        incremental ? { ...normalizedInput, args: { ...read, mode: 'diff', since_snapshot_id: prior.snapshot } } : normalizedInput,
        toolEnteredAt, assertPlanCurrent,
      )
      const observation = input.toolName === 'window_manage' ? result.data.initial_observation
        : input.toolName === 'observe' ? result.data : input.toolName === 'act' && !read.scroll_mode
          ? result.data.post_observation : undefined
      if (result.ok && isRecord(observation) && typeof observation.snapshot_id === 'string'
        && generation === plan.generation && this.#holder === input.identity) {
        const window = canonicalizeWindowId(observation.window_id)
        const canDiff = (input.toolName !== 'observe' || whole || read.mode === 'skeleton' && !read.query && !read.root_ref && !read.surface)
          && !read.post_observe_ref && !read.post_wait && !read.post_visual_region && !read._skip_post_frame && !result.imageSidecar && !observation.scope_ref
          && observation.mode_used === 'skeleton' && !observation.truncated && !observation.elements_text_truncated
        const crop = result.data.post_visual
        const cropId = result.imageSidecar && isRecord(crop) && crop.snapshot_id === observation.snapshot_id
          && crop.window_id === window && typeof crop.crop_id === 'string' && /^crop_\d+$/u.test(crop.crop_id) ? crop.crop_id : undefined
        const pointInput = result.imageSidecar ? this.#postClicks.get(result) : undefined
        if (window && (!target || window === target)) this.#delivered = {
          owner: input.identity, window, snapshot: observation.snapshot_id, epoch: this.#controlEpoch, canDiff,
          ...(cropId && { crop: cropId }),
          ...(pointInput && { pointInput }),
        }
      }
      if (result.ok && this.#resumedTargets.has(queueKey) && generation === plan.generation) {
        const initial = result.data.initial_observation
        if (input.toolName === 'observe') {
          this.#resumedTargets.set(queueKey, canonicalizeWindowId(result.data.window_id) || target || null)
        } else if (input.toolName === 'window_manage' && isRecord(initial)) {
          this.#resumedTargets.set(queueKey, canonicalizeWindowId(initial.window_id) || null)
        } else if (input.toolName === 'act') this.#resumedTargets.delete(queueKey)
      }
      return result
    } finally {
      // A resumed waiter can fail validation before installing its own lease.
      // In that case the finished turn has no further finishTurn to release it.
      if (this.#reserved === input.identity && this.#lease.status === 'running' && this.#lease.finished) {
        this.#transitionLease({ status: 'idle', holder: null })
        this.#emitStateChanged()
      }
      this.#transitionLease({ status: 'withdraw', owner: input.identity })
      releaseQueue()
      this.#handoff()
      if (this.#executionQueues.get(queueKey) === chainedTail) {
        this.#executionQueues.delete(queueKey)
        // A stopped child reservation can leave its parent holding the desktop.
        if ((plan.stopped || this.#holder?.rootSessionId !== queueKey) && plan === this.#plans.get(queueKey)) this.#plans.delete(queueKey)
      }
    }
  }

  async #waitForVoiceVerification(
    input: ExecuteComputerUseToolInput, read: ExecuteComputerUseToolOutput,
    windowId: string, pid: number | undefined, signal: AbortSignal,
    dispatch: Parameters<typeof waitForDesktop>[4],
  ): Promise<ExecuteComputerUseToolOutput> {
    const { sessionId } = input.identity
    const call = this.#live.activeCall
    if (!read.ok || !call || call.owner.sessionId !== sessionId || call.status === 'error'
      || input.identity.actor !== 'main-agent' || !windowId.startsWith('hwnd:')
      || read.data.window_id !== windowId || input.args.root_ref || input.args.query) return read
    const page = browserPage(read.data)
    if (!page?.challenge || !page.instruction) return read
    const inputId = getActiveMainSessionInputId(sessionId)
    if (voiceDelegationForInput(sessionId, inputId)?.callId !== call.callId) return read
    const source = this.#live.latest(sessionId, call.callId)
    const shareId = source?.windowId ?? source?.monitorId
    const share = () => shareId && this.#live.guideSource(sessionId, shareId)?.grant
    const grant = share()
    if (source && (!grant || source.sourceKind !== 'screen' && source.windowId !== windowId)) return read

    // Keep this approved read pending while the user has the mouse. Each probe
    // checks the original call, grant, turn and foreground browser before reading.
    read.imageSidecar?.dispose()
    const check = () => {
      signal.throwIfAborted()
      input.assertCurrent?.()
      const active = this.#live.activeCall
      if (this.#holder !== input.identity || this.#status !== 'running' || active?.callId !== call.callId
        || active.status === 'error' || getActiveMainSessionInputId(sessionId) !== inputId
        || grant !== share() || !source && this.#live.latest(sessionId, call.callId)) {
        throw new ComputerUseServiceError('USER_INTERRUPTED', '通话、任务或共享目标已变化，已停止等待验证。', false, false)
      }
    }
    check()
    this.#waitingForScene = true
    this.#activeStepTitle = '等待你完成人机验证'
    this.#setWindowHandoff(true)
    this.#emitStateChanged()
    this.#live.reportExecutionProgress(sessionId, {
      kind: 'phase_narration', priority: 'alert', summary: '请你在原页面完成人机验证，页面恢复后我会自动继续。',
    })
    const wait = () => waitForBrowserPage(page, windowId, pid, dispatch, signal, check, source?.monitorId)
    return input.waitForUser ? input.waitForUser(wait) : wait()
  }

  async #executeToolSerialized(
    input: ExecuteComputerUseToolInput, toolEnteredAt: number, assertPlanCurrent: () => void,
  ): Promise<ExecuteComputerUseToolOutput> {
    input.signal?.throwIfAborted()

    if (this.#status === 'paused') {
      input.listTiming?.enter('desktop_pause_ms')
      await this.#waitWhilePaused(input.waitForUser, input.signal)
      input.listTiming?.enter('desktop_host_ms')
      // Resume wakes the waiter before its host wrapper necessarily settles.
      // A stop or correction in that gap must win before we reclaim the lease.
      input.signal?.throwIfAborted()
      assertPlanCurrent()
      input.assertCurrent?.()
    }
    if (input.toolName === 'act' && this.#requiresFreshObservation(input.identity.rootSessionId, canonicalizeWindowId(input.args.window_id))) {
      throw new ComputerUseServiceError('ERR_STALE_REF', '接管期间桌面可能已变化，请先重新观察要操作的目标。', false, false)
    }

    const budget = resolveComputerUseVisionBudget({
      provider: input.apiProvider,
      model: input.model,
    })
    const overlayState = input.toolName === 'inspect_visual' ? undefined : this.#resolvePendingOverlayWire(input.args.op === 'share' ? 'monitor:primary' : canonicalizeWindowId(input.args.window_id) || this.#targetWindowId)
    const drawing = input.toolName === 'act' && input.args.action === 'annotate'
    const guideTarget = canonicalizeWindowId(input.args.window_id)
    if (drawing && input.args.edit == null && input.identity.actor === 'main-agent') {
      const session = input.identity.sessionId
      const origin = voiceDelegationForInput(session, getActiveMainSessionInputId(session))
      const target = voiceDrawingTarget(origin?.spokenRequest)
      if (target === 'canvas' || (target === 'drawing' && guideTarget.startsWith('monitor:'))) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS',
          '当前绘图请求需要修改画布。屏幕标注不会写入应用。请使用绘图工具和 drag，在画布上绘制并检查结果。', true, false)
      }
    }
    const guideSource = drawing ? this.#live.guideSource(input.identity.sessionId, guideTarget) : undefined
    const liveWindow = input.args.live_frame !== undefined && input.toolName === 'act'
      && process.platform === 'win32' && input.identity.actor === 'main-agent'
      ? this.#live.bindWindowInput(input.identity.sessionId, getActiveMainSessionInputId(input.identity.sessionId),
        guideTarget, input.args.live_frame) : undefined
    const staleWindow = () => {
      recordDiagnostic({ kind: 'voice_delegation', session: diagnosticKey(input.identity.sessionId), voiceStage: 'window_stale' })
      return new ComputerUseServiceError('ERR_STALE_REF', '共享窗口或画面已变化，未发送输入。请重新 observe 并使用最新快照。', true, false)
    }
    if (input.args.live_frame !== undefined) {
      if (!liveWindow) throw staleWindow()
      if (input.args.batch !== undefined) {
        if (!Array.isArray(input.args.batch) || input.args.batch.length === 0) {
          throw new ComputerUseServiceError('ERR_INVALID_ARGS', '`batch` array must not be empty.', true, false)
        }
        if (input.args.batch.some(step => !isRecord(step) || typeof step.action !== 'string' || !step.action.trim())) {
          throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Each `batch` step must specify `action`.', true, false)
        }
      } else if (typeof input.args.action !== 'string' || !input.args.action.trim()) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Provide either `action` or `batch`.', true, false)
      }
      const steps = [input.args, ...Array.isArray(input.args.batch) ? input.args.batch : []]
      if (!steps.some(step => isRecord(step) && step.point != null) ||
        steps.some(step => !isRecord(step) || step.snapshot_id != null || step.crop_id != null || step.target_ref != null
          || step.to_ref != null || step.target != null || step.action === 'annotate' || step.annotations != null
          || step.scroll_mode != null || step !== input.args && step.live_frame !== undefined)) {
        throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'live_frame 仅适用于共享窗口上的归一化点位，不可混用其他定位依据。', true, false)
      }
    }
    const preparedArgs = this.#prepareSidecarArguments(
      input.toolName,
      input.args,
      input.identity.rootSessionId,
      budget,
      overlayState?.wire,
    )
    if (process.platform === 'win32' && input.toolName !== 'inspect_visual') preparedArgs.control_epoch = this.#controlEpoch
    const postWait = input.toolName === 'act' ? takePostWait(preparedArgs) : undefined
    if (input.toolName === 'act') checkUniquePoints(preparedArgs)
    const scrolling = preparedArgs.scroll_mode !== undefined || preparedArgs.scroll_speed !== undefined
    if (scrolling && (input.toolName !== 'act' || !validScroll(preparedArgs))) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Use a single vertical scroll in a foreground window without a batch, modifiers, crops or selectors.', true, false)
    }
    const condition = preparedArgs.wait_for
    delete preparedArgs.wait_for
    if (condition !== undefined && (!(Number(preparedArgs.wait_ms) > 0)
      || !(input.toolName === 'observe' || input.toolName === 'window_manage' && preparedArgs.op === 'list')
      || !(condition === 'stable' && input.toolName === 'observe' || (condition === 'appears' || condition === 'disappears')
        && typeof preparedArgs.query === 'string' && preparedArgs.query.trim())
      || preparedArgs.cursor || preparedArgs.since_snapshot_id || preparedArgs.mode === 'diff')) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'A conditional read needs wait_ms and a matching query for appears/disappears.', true, false)
    }
    const searchWait = condition !== undefined && input.toolName === 'window_manage'
    if (searchWait && preparedArgs.window_id) throw new ComputerUseServiceError('ERR_INVALID_ARGS', 'Wait for a window using query only.', true, false)
    const readWaitMs = prepareDesktopReadWait(searchWait ? 'observe' : input.toolName, preparedArgs)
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

    // Never let a later user turn, child, or unrelated controller inherit a capture.
    if (this.#recording.goal && !this.#recording.belongsTo(input.identity.sessionId, input.goalSignal)) {
      await this.#endRetainedRecording()
      input.signal?.throwIfAborted()
      assertPlanCurrent()
      input.assertCurrent?.()
    }
    const isNewSessionLease = !this.#holder || this.#holder.rootSessionId !== input.identity.rootSessionId
    if (this.#holder?.sessionId !== input.identity.sessionId || this.#holder.turnId !== input.identity.turnId ||
        this.#holder.executionId !== input.identity.executionId) {
      this.#preview = null
      this.#targetWindowId = null
      this.#targetWindowTitle = null
    }
    if (this.#holder?.turnId !== input.identity.turnId || this.#holder?.sessionId !== input.identity.sessionId) {
      this.#foregroundClient = null
    }
    this.#transitionLease({ status: 'running', holder: input.identity })
    if (isNewSessionLease) {
      this.#stepCount = 0
      this.#lastError = null
    }
    this.#stepCount += 1
    this.#activeToolName = input.toolName
    this.#waitingForScene = !!condition || input.toolName === 'observe' && readWaitMs > 0
    this.#activeStepTitle = condition ? '等待画面' : typeof input.args.title === 'string' && input.args.title.trim()
      ? input.args.title.trim()
      : null

    const requestedWindowId = canonicalizeWindowId(input.args.window_id)
    const clickEligible = input.toolName === 'act' && process.platform === 'win32'
      && requestedWindowId.startsWith('hwnd:') && preparedArgs.action === 'click'
      && !preparedArgs.batch && !preparedArgs.modifiers && !preparedArgs.hold_ms
      && !postWait && desktopClickInvocation(input.identity)
    const resolvePointFrameKey = () => {
      if (!clickEligible) return undefined
      const origin = this.getCachedWindow(requestedWindowId)
      return origin && !origin.isHostWorkbench && !origin.elevated
        ? this.#observations.frameKey(origin) : undefined
    }
    let pointFrameKey = resolvePointFrameKey()
    let pointDecision = pointFrameKey ? this.#live.bindDesktopDecision(input.identity.sessionId, true) : undefined
    const handoffId = input.toolName === 'window_manage' && readWaitMs > 0 ? requestedWindowId : undefined
    const observedWindow = input.toolName === 'observe' ? this.getCachedWindow(requestedWindowId) : null
    if (requestedWindowId) {
      this.#targetWindowId = requestedWindowId
      this.#targetWindowTitle = this.getCachedWindow(requestedWindowId)?.title ?? null
    }
    const stepTitle = input.toolName === 'act' || input.toolName === 'window_manage'
      ? this.#activeStepTitle || (typeof preparedArgs.title === 'string' ? preparedArgs.title.trim() : '') : ''
    const reportProgress = this.#live.bindExecutionProgress(input.identity.sessionId)
    const targetTitle = this.#targetWindowTitle
    if (stepTitle) reportProgress?.({
      kind: 'step', toolName: input.toolName, targetTitle, stepTitle,
    })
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
    if (!this.#hasInjectedClients && this.#persistentProbePromise === null && this.isElevationSupported()) {
      input.listTiming?.enter('desktop_elevation_ms')
      await this.ensurePersistentElevationSynced()
      input.listTiming?.enter('desktop_host_ms')
    }
    const useElevatedClient = Boolean(
      this.isElevationGranted(input.identity.rootSessionId) || input.useTransientElevation === true,
    )
    let activeClient = useElevatedClient
      ? this.#getOrCreateElevatedClient(this.#persistentElevationGranted)
      : this.#client
    if (input.useTransientElevation) {
      this.#transientElevationDepth += 1
    }
    try {
      this.#setWindowHandoff(Boolean(handoffId))
      if (readWaitMs > 0 && !condition) {
        input.listTiming?.enter('desktop_wait_ms')
        await delay(readWaitMs, undefined, { signal: callAbort.signal })
        input.listTiming?.enter('desktop_host_ms')
        callAbort.signal.throwIfAborted()
        if (this.#holder !== input.identity) {
          throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control ended before the read.', false, false)
        }
      }
      const settings = getComputerUsePluginSettings()
      delete preparedArgs.allow_protected_host_window
      const rpcWindow = input.toolName === 'inspect_visual'
        ? this.snapshotWindowId(input.identity.rootSessionId, preparedArgs.snapshot_id) ?? preparedArgs.window_id : preparedArgs.window_id
      const approvedLanding = input.toolName === 'act' && requestedWindowId.startsWith('monitor:')
        && input.approvedHostWindowId?.startsWith('hwnd:')
      if (input.approvedHostWindowId && (approvedLanding
        || !input.approvedHostWindowId.startsWith('monitor:') && rpcWindow === input.approvedHostWindowId)) {
        if (input.toolName === 'act' || input.toolName === 'window_manage') {
          const { currentHumanToolApprovalHost } = await import('../tools/permissions/human-tool-approval-host')
          const { currentSettingsApprovalHost } = await import('../config/settings-approval-host')
          const { beginProtectedInput, hasPendingDesktopApproval } = await import('../tools/permissions/protected-input-interlock')
          if (hasPendingDesktopApproval() || currentHumanToolApprovalHost()?.hasPendingUserApproval() || currentSettingsApprovalHost()?.hasPendingUserApproval()) {
            throw new ComputerUseServiceError('ERR_HOST_WINDOW_PROTECTED', '等待人工审批期间禁止操作宿主窗口。', false, false)
          }
          releaseProtectedInput = beginProtectedInput()
        }
        if (approvedLanding) preparedArgs.approved_host_window_id = input.approvedHostWindowId
        else preparedArgs.allow_protected_host_window = true
      }
      if (!liveWindow && !input.pointFrameKey && !(activeClient instanceof ComputerUseSidecarClient)) {
        sidecarRequestDispatched = true
      }
      let imageKey: string | undefined
      let follow: ReturnType<typeof desktopLiveAccess.followWindowAction>
      const dispatch = async (name: ComputerUseToolName, args: Record<string, unknown>, step?: AbortSignal) => {
        const signal = step ? AbortSignal.any([callAbort.signal, step]) : callAbort.signal
        signal.throwIfAborted()
        // A recording owns its native client across tool calls (including timer finalization).
        // Only that recording's terminal operations can outlive the starting call identity.
        const recordingBoundary = name === 'inspect_visual' && (args.action === 'record_stop' || args.action === 'record_checkpoint')
        const ownsCapture = () => this.#recording.belongsTo(input.identity.sessionId, input.goalSignal)
          || this.#status === 'running' && this.#holder?.rootSessionId === input.identity.rootSessionId
          && this.#holder.sessionId === input.identity.sessionId && this.#holder.turnId === input.identity.turnId
          && this.#holder.executionId === input.identity.executionId && this.#holder.actor === input.identity.actor
        if (recordingBoundary && !ownsCapture()) throw new ComputerUseServiceError('USER_INTERRUPTED', '控制权已移交。', false, false)
        const marks = this.#annotationOwner
        if (marks && (marks.root !== input.identity.rootSessionId || marks.session !== input.identity.sessionId
          || (marks.client !== activeClient && name === 'act' && args.action === 'annotate'))) {
          if (!await this.clearAnnotations(marks.root)) {
            throw new ComputerUseServiceError('ERR_INTERNAL', '未能清除上次的屏幕标注。', true, false)
          }
          signal.throwIfAborted()
        }
        const guide = name === 'act' && args.action === 'annotate'
        if (scrolling || condition || postWait || this.#voiceInput || input.pointFrameKey || guide) input.assertCurrent?.()
        if (postWait && (this.#status !== 'running' || this.#holder !== input.identity
          || preparedArgs.control_epoch !== this.#controlEpoch)) {
          throw new ComputerUseServiceError('ERR_ACTION_SUPERSEDED', '控制状态已更新，请先观察当前画面。', false, false)
        }
        if (guide && (args.control_epoch !== undefined && args.control_epoch !== this.#controlEpoch
          || guideSource?.grant !== this.#live.guideSource(input.identity.sessionId, guideTarget)?.grant
          || args.edit && this.#annotationOwner?.target !== guideTarget)) {
          throw new ComputerUseServiceError('ERR_STALE_REF', '标注目标已变化，请重新观察。', false, false)
        }
        const send = () => activeClient.callTool(name, args, {
          showTargetBorder: settings.showTargetBorder,
          signal,
          onRequestDispatched: () => {
            if (!liveWindow && !input.pointFrameKey || name === 'act') sidecarRequestDispatched = true
            input.listTiming?.enter('sidecar_response_ms')
          },
          onInputWait: name === 'act' && process.platform === 'win32' ? waiting => {
            if (callAbort.signal.aborted || this.#holder !== input.identity || args.control_epoch !== this.#controlEpoch) return
            this.#waitingForInput = waiting
            this.#emitStateChanged()
          } : undefined,
        })
        const selectingSource = name === 'window_manage' && args.op === 'share'
        const warm = this.#warmLease
        const reuse = selectingSource && args.monitor_id === warm?.id && warm?.client === activeClient
          && warm.root === input.identity.rootSessionId && this.#live.hasMonitor(warm.root, warm.id)
        const warmed = reuse ? await warm.result.catch(() => undefined) : undefined
        if (reuse && !this.#live.hasMonitor(warm.root, warm.id)) {
          throw new ComputerUseServiceError('ERR_SHARE_ENDED', '共享显示器已切换。', true, false)
        }
        callAbort.signal.throwIfAborted()
        if (name === 'act') {
          input.assertCurrent?.()
          if (liveWindow && (args.control_epoch !== this.#controlEpoch || !liveWindow.consume())) throw staleWindow()
          if ((liveWindow || input.pointFrameKey) && !(activeClient instanceof ComputerUseSidecarClient)) sidecarRequestDispatched = true
          if (input.allowLiveFeedback && !postRegion && !postWait && !scrolling && !guide
            && args.auto_observe !== 'none' && input.identity.actor === 'main-agent'
            && input.identity.sessionId === input.identity.rootSessionId && !this.#voiceInput) {
            follow = this.#live.followWindowAction(input.identity.sessionId,
              getActiveMainSessionInputId(input.identity.sessionId), requestedWindowId)
          }
        }
        const sentAt = performance.now()
        input.listTiming?.enter('sidecar_dispatch_ms')
        const raw = warmed && !warmed.isError && warm === this.#warmLease
          ? warmed : await (selectingSource && input.waitForUser ? input.waitForUser(send) : send())
        input.listTiming?.enter('desktop_host_ms')
        signal.throwIfAborted()
        if (recordingBoundary ? !ownsCapture() : this.#holder !== input.identity) {
          throw new ComputerUseServiceError('USER_INTERRUPTED', '控制权已移交。', false, false)
        }
        if (condition || scrolling || postWait) {
          const frame = raw.content.find(block => block.type === 'image')
          imageKey = frame?.type === 'image' ? createHash('sha256').update(frame.data).digest('hex') : undefined
        }
        if (overlayState?.wire !== undefined && args._overlay) this.#lastSyncedOverlayKey = overlayState.key
        const result = !scrolling && requiresPngImageSidecar({ provider: input.apiProvider, model: input.model })
          ? await transcodeSidecarWebpImagesToPng(raw, callAbort.signal)
          : raw
        const local = scrolling && result.content.some(block => block.type === 'image')
          ? { ...result, content: result.content.filter(block => block.type !== 'image') } : result
        const output = this.#processSidecarResult(name, local, input.identity.rootSessionId, budget, args, handoffId)
        if (output.ok && name === 'act' && args.action === 'annotate') {
          const { rootSessionId: root, sessionId: session } = input.identity
          clearTimeout(this.#guideTimer)
          if (this.#annotationOwner?.source?.grant !== guideSource?.grant) this.#forgetGuides()
          this.#annotationOwner = { root, session, client: activeClient, target: requestedWindowId, source: guideSource }
          if (guideSource && guideSource.grant !== this.#live.guideSource(session, requestedWindowId)?.grant) {
            await this.clearAnnotations(session)
            throw new ComputerUseServiceError('ERR_SHARE_ENDED', '共享来源已切换。', false, false)
          }
          void this.#refreshGuides()
        }
        if (name === 'act') {
          const data = output.data
          const timing = isRecord(data._timings) ? data._timings : {}
          delete data._timings
          const nativeMs = [
            timing.declared_wait_ms,
            timing.pointer_anim_ms,
            timing.input_dwell_ms,
            timing.post_settle_ms,
            timing.capture_readback_ms,
            timing.resize_encode_ms,
          ].reduce<number>((sum, value) => sum + (typeof value === 'number' && Number.isFinite(value) ? value : 0), 0)
          const finishedAt = performance.now()
          recordDiagnostic({ kind: 'desktop_timing', tool: 'act', ...desktopTimingKeys(input.identity),
            desktop_host_ms: Math.max(0, Math.round(sentAt - toolEnteredAt)),
            guide_present_ms: timing.guide_present_ms, declared_wait_ms: timing.declared_wait_ms, pointer_anim_ms: timing.pointer_anim_ms,
            input_dwell_ms: timing.input_dwell_ms, post_settle_ms: timing.post_settle_ms,
            capture_readback_ms: timing.capture_readback_ms, resize_encode_ms: timing.resize_encode_ms,
            host_ipc_and_persist_ms: Math.max(0, Math.round(finishedAt - sentAt - nativeMs)),
            durationMs: Math.max(0, Math.round(finishedAt - toolEnteredAt)) })
        }
        // A provider can activate its target during UIA Invoke without SendInput.
        // Keep the native ownership signal out of model and script results.
        if (selectingSource && output.ok) {
          this.#monitorClient = activeClient
          if (warmed) this.#lastSyncedOverlayKey = null
        }
        const feedback = name === 'act' && isRecord(output.data.feedback) ? output.data.feedback : undefined
        const foregroundPending = feedback?._foreground_pending === true
        if (feedback) delete feedback._foreground_pending
        if (name === 'act' && this.#holder === input.identity && !callAbort.signal.aborted) {
          const { channel_used, steps } = output.data
          const physical = (channel: unknown) => channel === 'send_input' || channel === 'clipboard'
          if (!output.ok || args.keep_foreground !== undefined) {
            this.#foregroundClient = null
          } else if (foregroundPending || physical(channel_used) || (Array.isArray(steps) && steps.some(step => isRecord(step) && physical(step.channel_used)))) {
            this.#foregroundClient = activeClient
          }
        }
        if (output.ok && output.imageSidecar && this.#holder === input.identity && !callAbort.signal.aborted) {
          const image = result.content.find((block): block is SidecarImageContentBlock => block.type === 'image')
          if (image) this.#preview = { id: globalThis.crypto.randomUUID(), data: image.data, windowId: this.#targetWindowId }
        }
        if (condition) input.listTiming?.enter('desktop_wait_ms')
        return output
      }
      if (requestedWindowId.startsWith('monitor:') && input.toolName !== 'window_manage') {
        const root = input.identity.rootSessionId
        if (!this.ownsMonitor(root, requestedWindowId)) {
          throw new ComputerUseServiceError('ERR_SHARE_ENDED', '请先用 window_manage share 授权该显示器。', true, false)
        }
        if (this.#monitorClient !== activeClient || this.#monitorRoot !== root || !this.#observations.isSharedDesktop(requestedWindowId)) {
          const share = await dispatch('window_manage', { op: 'share', source: 'monitor', monitor_id: requestedWindowId, control_epoch: this.#controlEpoch })
          if (!share.ok) return share
        }
      }
      callAbort.signal.throwIfAborted()
      const recording = input.toolName === 'inspect_visual' && (preparedArgs.camera !== undefined
        || typeof preparedArgs.action === 'string' && preparedArgs.action.startsWith('record_'))
      const voice = this.#voiceInput
      const binding = voice?.turnId === input.identity.turnId && voice.sessionId === input.identity.sessionId ? voice.window : undefined
      if (binding && !scrolling && requestedWindowId) {
        const list = await dispatch('window_manage', { op: 'list', query: requestedWindowId })
        const win = list.ok && Array.isArray(list.data.windows)
          && list.data.windows.find(item => isRecord(item) && windowKey(item) === binding)
        if (!isRecord(win) || input.toolName === 'act' && !win.foreground
          || voice?.geometry && windowFrameKey(win) !== voice.geometry) {
          throw new ComputerUseServiceError('ERR_STALE_REF', '操作目标已变化。', false, false)
        }
        if (input.toolName === 'act' && process.platform === 'win32') preparedArgs._foreground_only = true
      }
      if (liveWindow) {
        // Resolve geometry on the approved native client in this queue slot.
        // A call frame isn't a sidecar snapshot, and must never reuse a prior crop.
        if (!liveWindow.valid()) throw staleWindow()
        const started = performance.now()
        const before = this.getCachedWindow(requestedWindowId)
        const nativeFastMeta = this.#supportsWindowsFastProtocol
        const anchor = await dispatch('observe', {
          window_id: requestedWindowId, mode: 'skeleton', control_epoch: this.#controlEpoch,
          ...(nativeFastMeta ? { _metadata_only: true } : {}),
          ...(preparedArgs.allow_protected_host_window === true && { allow_protected_host_window: true }),
        })
        anchor.imageSidecar?.dispose()
        const { snapshot_id, canvas_size_px, window_id } = anchor.data
        // The native observation header has no process identity unless _metadata_only returned window_summary.
        let win: Record<string, unknown> | undefined
        if (nativeFastMeta && isRecord(anchor.data.window_summary) && anchor.data.window_summary.window_id === requestedWindowId) {
          this.#observations.recordWindowSummary(anchor.data.window_summary)
          win = anchor.data.window_summary
        } else {
          const list = await dispatch('window_manage', { op: 'list', query: requestedWindowId })
          win = list.ok && Array.isArray(list.data.windows)
            ? list.data.windows.find(item => isRecord(item) && item.window_id === requestedWindowId) as Record<string, unknown> | undefined
            : undefined
        }
        const current = this.getCachedWindow(requestedWindowId)
        if (!anchor.ok || !liveWindow.valid() || !before || !current
          || !isRecord(win) || win.minimized || win.hung || win.cloaked || !before.pid || before.pid !== win.pid
          || input.approvedFrameKey && input.approvedFrameKey !== windowFrameKey(win)
          || !Array.isArray(win.bounds_px) || JSON.stringify(win.bounds_px) !== JSON.stringify(anchor.data.canvas_rect_px)
          || Number(anchor.data.popups_included) > 0
          || before.className !== current.className || before.exeName !== current.exeName || before.elevated !== current.elevated
          || canonicalizeWindowId(window_id) !== requestedWindowId || typeof snapshot_id !== 'string' || !snapshot_id
          || !Array.isArray(canvas_size_px) || canvas_size_px.length !== 2
          || !canvas_size_px.every(n => Number.isSafeInteger(n) && n > 0)
          || Math.abs(canvas_size_px[0] * liveWindow.height - canvas_size_px[1] * liveWindow.width)
            > canvas_size_px[0] + canvas_size_px[1]) throw staleWindow()
        if (liveWindow.repaint) {
          if (!win.foreground || !input.approvedFrameKey) throw staleWindow()
          const args = this.#prepareSidecarArguments('inspect_visual', { snapshot_id, window_id: requestedWindowId },
            input.identity.rootSessionId, budget)
          const crop = await dispatch('inspect_visual', { ...args, region: [0, 0, 1000, 1000] })
          try {
            const image = crop.imageSidecar
            const data = image?.takeBase64()
            if (!crop.ok || !image || !data || crop.data.window_id !== requestedWindowId || crop.data.snapshot_id !== snapshot_id
              || JSON.stringify(crop.data.crop_box_norm) !== '[0,0,1000,1000]'
              || !await stableLiveClicks(liveWindow.repaint.original, liveWindow.repaint.latest,
                { data, width: image.width, height: image.height }, preparedArgs).catch(() => false)) throw staleWindow()
          } finally { crop.imageSidecar?.dispose() }
          const check = await dispatch('window_manage', { op: 'list', query: requestedWindowId })
          const focused = check.ok && foregroundWindow(check.data)
          if (!focused || windowFrameKey(focused) !== input.approvedFrameKey || !liveWindow.valid()) throw staleWindow()
          liveWindow.repaint.confirm()
          preparedArgs._foreground_only = true
        }
        preparedArgs.snapshot_id = snapshot_id
        if (!pointFrameKey && clickEligible) {
          pointFrameKey = resolvePointFrameKey()
          pointDecision = pointFrameKey ? this.#live.bindDesktopDecision(input.identity.sessionId, true) : undefined
        }
        recordDiagnostic({ kind: 'voice_delegation', session: diagnosticKey(input.identity.sessionId), call: diagnosticKey(liveWindow.callId),
          voiceStage: 'window_ready', durationMs: Math.round(performance.now() - started) })
      }
      if (input.pointFrameKey) {
        const expectedWindow = this.#supportsWindowsFastProtocol
          ? parseExpectedWindowFrameKey(input.pointFrameKey, requestedWindowId)
          : undefined
        if (expectedWindow) {
          if (preparedArgs.control_epoch !== this.#controlEpoch) {
            throw new ComputerUseServiceError('ERR_STALE_REF', '窗口焦点、位置或缩放已变化，请重新观察。', true, false)
          }
          preparedArgs._expected_window = expectedWindow
          preparedArgs._foreground_only = true
        } else {
          // Check in this queue slot. A separate list call through executeTool
          // would replace the model's observation while its approval is pending.
          const list = await dispatch('window_manage', { op: 'list', query: requestedWindowId })
          const win = list.ok && foregroundWindow(list.data)
          if (!win || windowFrameKey(win) !== input.pointFrameKey || preparedArgs.control_epoch !== this.#controlEpoch) {
            throw new ComputerUseServiceError('ERR_STALE_REF', '窗口焦点、位置或缩放已变化，请重新观察。', true, false)
          }
          preparedArgs._foreground_only = true
        }
      }
      const waitForVerification = (read: ExecuteComputerUseToolOutput) =>
        input.toolName === 'observe' && !observedWindow?.elevated && !observedWindow?.isHostWorkbench
          ? this.#waitForVoiceVerification(input, read, requestedWindowId, observedWindow?.pid, callAbort.signal, dispatch)
          : read
      if (typeof condition === 'string' && (input.toolName === 'observe' || input.toolName === 'window_manage')) {
        const result = await waitForDesktop(input.toolName, preparedArgs, condition, readWaitMs, dispatch, callAbort.signal, () => imageKey)
        input.listTiming?.enter('desktop_host_ms')
        return await waitForVerification(result)
      }
      if (scrolling) {
        const job = this.#scroll = new DesktopScroll(preparedArgs)
        this.#activeStepTitle = job.title
        this.#emitStateChanged()
        try {
          const result = await job.run(preparedArgs, dispatch, callAbort.signal, {
            expectedWindow: binding,
            image: () => imageKey,
            epoch: () => process.platform === 'win32' ? this.#controlEpoch : undefined,
            current: () => this.#holder === input.identity && this.#status === 'running' && this.#scroll === job,
            ready: async () => {
              if (this.#status === 'paused') await this.#waitWhilePaused(input.waitForUser, callAbort.signal)
              callAbort.signal.throwIfAborted()
            },
          })
          if (result.errorCode === 'USER_INTERRUPTED') this.interrupt(input.identity.rootSessionId)
          this.#lastError = result.ok ? null : result.errorCode ?? 'ERR_SCROLL_INTERRUPTED'
          return result
        } finally {
          if (this.#scroll === job) this.#scroll = undefined
        }
      }
      if (input.toolName === 'act' && postRegion && this.#supportsWindowsFastProtocol && !recording && !postWait) {
        preparedArgs._post_visual_region = [...postRegion]
        preparedArgs._post_visual_sizing = resolveInspectVisualSizing(budget, false).sizing
        if (input.pointFrameKey) {
          // Continuous point-only visual clicks consume the cropped post_visual image;
          // skip redundant UIA tree walking while keeping post_frame settle and title/popup safety checks.
          preparedArgs.auto_observe = 'none'
        }
      }
      let processed = recording ? await this.#recording.execute(input, preparedArgs, callAbort.signal, dispatch,
          activeClient === this.#client && input.identity.actor === 'main-agent'
            ? () => activeClient.notifyTurnEnded('stop', false) : undefined)
        : await dispatch(input.toolName, preparedArgs)
      if (input.toolName === 'observe') processed = await waitForVerification(processed)
      if (input.toolName === 'act' && activeClient === this.#client && canRetryAfterElevation(processed)) {
        await this.ensurePersistentElevationSynced(true)
        callAbort.signal.throwIfAborted()
        const root = input.identity.rootSessionId
        if (this.isElevationGranted(root) && this.#holder === input.identity && preparedArgs.control_epoch === this.#controlEpoch) {
          activeClient = this.#getOrCreateElevatedClient(this.#persistentElevationGranted)
          if (requestedWindowId.startsWith('monitor:')) {
            if (!this.ownsMonitor(root, requestedWindowId)) return processed
            const share = await dispatch('window_manage', { op: 'share', source: 'monitor', monitor_id: requestedWindowId, control_epoch: this.#controlEpoch })
            if (!share.ok) return share
          }
          callAbort.signal.throwIfAborted()
          if (preparedArgs.control_epoch === this.#controlEpoch) processed = await dispatch('act', { ...preparedArgs, _overlay: this.#overlay(requestedWindowId) })
        }
      }
      if (input.toolName === 'act' && preparedArgs.control_epoch !== undefined
        && preparedArgs.control_epoch !== this.#controlEpoch && !processed.ok
        && processed.errorCode === 'ERR_CANCELLED') {
        const message = '新的指令已到达。请核对已完成步骤和当前画面，按最新要求继续，勿重放可能已送达的操作。'
        return { ...processed, errorCode: 'ERR_ACTION_SUPERSEDED', errorMessage: message,
          data: { ...processed.data, error_code: 'ERR_ACTION_SUPERSEDED', message, retry: 'unsafe', observation_required: true } }
      }
      if (processed.errorCode === 'USER_INTERRUPTED') this.interrupt(input.identity.rootSessionId)
      if (!processed.ok || !stepTitle) {
        const detail = processed.errorMessage ?? processed.data.message
        reportProgress?.({
          kind: 'step', toolName: input.toolName, targetTitle, stepTitle,
          result: typeof detail === 'string' && detail.trim() ? detail : processed.ok ? '成功' : processed.errorCode ?? '失败',
        })
      }
      this.#lastError = processed.ok ? null : (processed.errorCode ?? processed.errorMessage ?? null)
      if (processed.ok && postWait) {
        // The input has already been delivered. An interrupted or inconclusive
        // observation must not turn it into an automatically retryable action.
        this.#waitingForScene = true
        this.#emitStateChanged()
        processed.data.wait_result = 'unconfirmed'
        processed.data.retry = 'unsafe'
        try {
          const args = this.#prepareSidecarArguments('observe', {
            window_id: requestedWindowId, mode: 'skeleton', query: postWait.query,
          }, input.identity.rootSessionId, budget)
          if (preparedArgs.allow_protected_host_window) args.allow_protected_host_window = true
          const read = await waitForDesktop('observe', args, postWait.until, postWait.ms, dispatch, callAbort.signal, () => imageKey)
          if (!read.ok || read.data.window_id !== requestedWindowId || !read.data.snapshot_id) {
            read.imageSidecar?.dispose()
            processed.data.observation_required = true
            return processed
          }
          const { imageSidecar, ...receipt } = processed
          imageSidecar?.dispose()
          processed = { ...receipt, ...(read.imageSidecar && { imageSidecar: read.imageSidecar }),
            data: { ...processed.data, post_observation: read.data, wait_result: read.data.wait_result,
              observation_required: read.data.wait_result !== 'matched' } }
        } catch {
          processed.data.observation_required = true
          return processed
        }
      }
      if (follow && processed.ok && !processed.imageSidecar && !callAbort.signal.aborted
        && this.#holder === input.identity && preparedArgs.control_epoch === this.#controlEpoch) {
        const post = processed.data.post_observation
        const frame = follow()
        if (frame && isRecord(post) && post.window_id === requestedWindowId && post.snapshot_id && !post.has_image) {
          try {
            const image = createProviderImageSidecar(Buffer.from(frame.data, 'base64'))
            if (image.width === frame.width && image.height === frame.height) {
              return { ...processed, imageSidecar: image, data: { ...processed.data,
                live_preview: { captured_at: frame.capturedAt, phase: 'during_action', coordinate_anchor: false,
                  final_state_confirmed: false } } }
            }
            image.dispose()
          } catch { /* An optional preview never invalidates delivered input. */ }
        }
      }
      if (processed.ok && !postRegion && processed.imageSidecar && clickEligible && !callAbort.signal.aborted) {
        const post = processed.data.post_observation
        const preview = this.#preview
        if (pointFrameKey && isRecord(post) && post.has_image === true && typeof post.snapshot_id === 'string'
          && post.snapshot_id && post.window_id === requestedWindowId && post.coordinate_space === 'normalized_1000'
          && preview?.windowId === requestedWindowId && !pointDecision?.()
          && !processed.data.observation_required && !post.scope_ref && !(Number(post.popups_included) > 0)) {
          const snapshotAnchor = this.#observations.anchors.getSnapshot(input.identity.rootSessionId, post.snapshot_id, {
            preferVisual: true,
            windowId: requestedWindowId,
          })
          if (snapshotAnchor?.effectiveCoordinateMode === 'normalized_1000'
            && snapshotAnchor.windowId === requestedWindowId && snapshotAnchor.sentImageSizePx) {
            const pointInput = DesktopPointInput.forSnapshot(
              input.identity,
              snapshotAnchor,
              pointFrameKey,
              createHash('sha256').update(preview.data).digest('hex'),
              () => !pointDecision?.(),
            )
            this.#postClicks.set(processed, pointInput)
            post.next_click = '若下一步仍需在本画面内单击，调用 act 时只传 {"point":[x,y]} 这一个字段。按画面两轴 0..1000 定位。省略 action、title、窗口和截图 ID，宿主已绑定并自动回传新图。'
          }
        }
      }
      if (!processed.ok || !postRegion || callAbort.signal.aborted) return processed

      // Stay in this action's queue slot. A failed crop cannot undo or replay the action.
      const post = processed.data.post_observation
      if (!isRecord(post) || typeof post.snapshot_id !== 'string' || !post.snapshot_id || !post.window_id || post.window_id !== preparedArgs.window_id) {
        processed.data.post_visual = { status: 'error', message: 'No fresh post_observation for this window. Observe before continuing.' }
        return processed
      }
      const bindPostVisualPointInput = (
        output: ExecuteComputerUseToolOutput,
        cropData: Record<string, unknown>,
      ): ExecuteComputerUseToolOutput => {
        const anchor = pointFrameKey && typeof cropData.crop_id === 'string'
          ? this.#observations.anchors.getCrop(input.identity.rootSessionId, cropData.crop_id) : undefined
        const preview = this.#preview
        if (pointFrameKey && anchor?.effectiveCoordinateMode === 'normalized_1000' && anchor.windowId === requestedWindowId
          && anchor.snapshotId === post.snapshot_id && preview?.windowId === requestedWindowId
          && cropData.coordinate_space === 'normalized_1000' && !pointDecision?.()
          && !output.data.observation_required && !post.scope_ref && !(Number(post.popups_included) > 0)) {
          const pointInput = new DesktopPointInput(input.identity, anchor, postRegion, pointFrameKey,
            createHash('sha256').update(preview.data).digest('hex'), () => !pointDecision?.())
          this.#postClicks.set(output, pointInput)
          cropData.next_click = '若下一步仍需在本裁图内单击，调用 act 时只传 {"point":[x,y]} 这一个字段。按裁图两轴 0..1000 定位。省略 action、title、窗口和截图 ID，宿主已绑定并自动回传同一区域的新图。'
        }
        return output
      }
      if (isRecord(processed.data.post_visual) && processed.data.post_visual.status === 'ok' && processed.imageSidecar) {
        return bindPostVisualPointInput(processed, processed.data.post_visual)
      }
      try {
        const cropArgs = this.#prepareSidecarArguments('inspect_visual', { snapshot_id: post.snapshot_id, window_id: requestedWindowId },
          input.identity.rootSessionId, budget)
        if (preparedArgs.allow_protected_host_window) cropArgs.allow_protected_host_window = true
        // post_visual_region is always normalized, even for a pixel-based model.
        cropArgs.region = postRegion
        const crop = await dispatch('inspect_visual', cropArgs)
        processed.data.post_visual = crop.data
        if (!crop.imageSidecar) return processed
        processed.imageSidecar?.dispose()
        const output = { ...processed, imageSidecar: crop.imageSidecar }
        return crop.ok ? bindPostVisualPointInput(output, crop.data) : output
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
        const interrupted = callAbort.signal.reason instanceof Error && callAbort.signal.reason.message === 'USER_INTERRUPTED'
        const reasonCode = currentStatus === 'paused'
          ? 'computer_use_paused_by_user'
          : currentStatus === 'idle'
            ? 'computer_use_stopped_by_user'
            : interrupted ? 'USER_INTERRUPTED' : error instanceof ComputerUseServiceError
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
            ...desktopDispatchFailure(rpc?.completion === 'rejected' ? 'rejected' : 'unknown'),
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
      if (releaseProtectedInput && sidecarRequestDispatched && callAbort.signal.aborted) await activeClient.configureOverlay({})
      releaseProtectedInput?.()
      if (input.useTransientElevation) {
        this.#transientElevationDepth = Math.max(0, this.#transientElevationDepth - 1)
        if (
          !this.#persistentElevationGranted
          && this.#elevatedSessions.size === 0
          && this.#transientElevationDepth === 0
          && this.#elevatedClient
        ) {
          const client = this.#elevatedClient
          if (!this.#injectedElevatedClient) {
            this.#elevatedClient = null
          }
          await client.shutdown().catch(() => {})
        }
      }
      if (input.signal) {
        input.signal.removeEventListener('abort', onCallerAbort)
      }
      if (this.#inFlightAbortController === callAbort) {
        this.#inFlightAbortController = null
      }
      this.#waitingForInput = false
      this.#waitingForScene = false
      this.#activeToolName = null
      this.#activeStepTitle = null
      this.#emitStateChanged()
    }
  }

  async #endRetainedRecording(sessionId?: string | null) {
    if (!this.#recording.goal || sessionId && !this.#recording.belongsTo(sessionId, this.#recording.goal)) return
    const stopped = this.#client.notifyTurnEnded('stop', false)
    await Promise.all([stopped, this.#recording.cancel(sessionId ?? undefined, stopped)])
  }

  async pause(sessionId?: string | null, voiceHold = false): Promise<ComputerUseControlResult> {
    if (this.#status !== 'running' || !this.#holder) {
      await this.#endRetainedRecording(sessionId)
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
    const drain = voiceHold && !this.#scroll && process.platform === 'win32' && this.#activeToolName === 'act'
    if (drain) this.yieldToSteering(this.#holder.rootSessionId)
    else if (this.#scroll) {
      this.#scroll.pause()
      this.#advanceControlEpoch('park-scroll')
    } else this.interrupt(this.#holder.rootSessionId)
    for (const item of [...this.#waiting]) item.settle(this.#busy())
    this.#live.stopDisplayWatch(this.#holder.rootSessionId)
    this.#transitionLease({ status: 'paused', holder: this.#holder, finished: this.#lease.status === 'running' && !!this.#lease.finished })
    this.#waitingForInput = false
    this.#foregroundClient = null
    this.#forgetSharedDesktop()
    if (!this.#scroll && !drain) {
      const inFlight = this.#inFlightAbortController
      this.#inFlightAbortController = null
      inFlight?.abort(new Error('computer_use_paused_by_user'))
    }
    // Send the pause before publishing it. A listener can synchronously
    // resume or stop, and no late overlay acknowledgment may pause its successor.
    const elevated = this.#elevatedClient
    const nativeRelease = Promise.all([
      this.#client.configureOverlay?.({ user_wait: true }),
      elevated?.isAlive() && elevated.configureOverlay?.({ user_wait: true }),
      this.#client.notifyTurnEnded('pause', false),
      elevated?.isAlive() && elevated.notifyTurnEnded('pause', false),
    ])
    const settled = Promise.all([nativeRelease, this.#recording.cancel(undefined, nativeRelease)])
    this.#emitStateChanged()
    await settled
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
    const finished = this.#lease.status === 'paused' && this.#lease.finished
    this.#resumedTargets.set(this.#holder.rootSessionId, null)

    if (finished && !hasParkedCall) {
      this.#transitionLease({ status: 'idle', holder: null })
      void this.#client.configureOverlay?.({ user_wait: false })
      if (this.#elevatedClient?.isAlive()) {
        void this.#elevatedClient.configureOverlay?.({ user_wait: false })
      }
      this.#emitStateChanged()
      return Object.freeze({
        snapshot: this.getState(),
        requiresContinuationTurn: true,
      })
    }

    this.#transitionLease({ status: 'running', holder: this.#holder, finished })
    if (this.#scroll) {
      this.#activeToolName = 'act'
      this.#activeStepTitle = this.#scroll.title
    }
    void this.#client.configureOverlay?.({ user_wait: this.#isHolderUserWaiting() })
    if (this.#elevatedClient?.isAlive()) {
      void this.#elevatedClient.configureOverlay?.({ user_wait: this.#isHolderUserWaiting() })
    }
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
    if (this.#voiceInput && (!sessionId || sessionId === this.#voiceInput.sessionId)) this.#voiceInput.cancel()
    if (sessionId) this.#resumedTargets.delete(sessionId)
    else this.#resumedTargets.clear()
    if (this.#reserved && (!sessionId || [this.#reserved.sessionId, this.#reserved.rootSessionId].includes(sessionId))) {
      const plan = this.#plans.get(this.#reserved.rootSessionId)
      if (plan) plan.stopped = true
    }
    for (const item of [...this.#waiting]) {
      if (sessionId && ![item.identity.sessionId, item.identity.rootSessionId].includes(sessionId)) continue
      const plan = this.#plans.get(item.identity.rootSessionId)
      if (plan) plan.stopped = true
      item.settle(new ComputerUseServiceError('computer_use_stopped_by_user', '桌面等待已取消。', false, false))
    }

    if (this.#status === 'idle' || !this.#holder) {
      await this.#endRetainedRecording(sessionId)
      const marks = this.#annotationOwner
      if (marks) await this.clearAnnotations(sessionId || marks.root)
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

    this.#forgetGuides()
    const stoppedSessionId = this.#holder.sessionId
    const stoppedSessionRoot = this.#holder.rootSessionId
    this.#resumedTargets.delete(stoppedSessionRoot)
    this.#foregroundClient = null
    const plan = this.#plans.get(stoppedSessionRoot)
    if (plan) plan.stopped = true
    this.#live.stopDisplayWatch(stoppedSessionRoot)
    this.interrupt(stoppedSessionRoot)
    this.#transitionLease({ status: 'idle', holder: null, releasing: true })
    this.#forgetSharedDesktop()
    this.#userWaitCounts.delete(stoppedSessionId)
    this.#userWaitCounts.delete(stoppedSessionRoot)
    this.#targetWindowId = null
    this.#targetWindowTitle = null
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

    this.#observations.clearSnapshots(stoppedSessionRoot)
    this.#emitStateChanged()
    try {
      await this.#client.notifyTurnEnded('stop', false)
      if (this.#elevatedClient?.isAlive()) {
        await this.#elevatedClient.notifyTurnEnded('stop', false)
      }
      await this.#recording.cancel()
      this.#recording.camera.revoke(stoppedSessionId)
      if (this.#elevatedSessions.has(stoppedSessionRoot)) {
        await this.revokeElevation(stoppedSessionRoot)
      }
    } finally {
      this.#transitionLease({ status: 'idle', holder: null })
      if (this.#plans.get(stoppedSessionRoot) === plan) this.#plans.delete(stoppedSessionRoot)
      this.#handoff()
    }

    return Object.freeze({
      snapshot: this.getState(),
      requiresContinuationTurn: false,
    })
  }

  async finishTurn(sessionId: string, turnId?: string, completed = true): Promise<void> {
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

    if (this.#scroll) this.interrupt(this.#holder.rootSessionId)
    const endingPlan = this.#plans.get(this.#holder.rootSessionId)
    if (endingPlan) endingPlan.generation++
    this.#plans.delete(this.#holder.rootSessionId)
    const endingHolder = this.#holder
    // Dispatch both cleanups before yielding. Only the sidecar that last used
    // physical input may restore, and never across child turns or a user handoff.
    const owner = completed && turnId !== undefined && this.#status === 'running' && !this.#isHolderUserWaiting()
      ? this.#foregroundClient : null
    this.#foregroundClient = null
    const elevated = this.#elevatedClient
    const keep = completed && this.#status === 'running'
      && this.#recording.belongsTo(endingHolder.sessionId, this.#recording.goal)
    await Promise.all([
      keep ? this.#client.notifyTurnEnded('turn_ended', owner === this.#client, true)
        : this.#client.notifyTurnEnded('turn_ended', owner === this.#client),
      elevated?.isAlive() && elevated.notifyTurnEnded('turn_ended', owner === elevated),
    ])
    if (this.#holder !== endingHolder) return
    if (!keep) await this.#recording.cancel(endingHolder.sessionId)
    if (this.#holder !== endingHolder) return
    this.#forgetSharedDesktop()

    if (this.#status === 'paused') {
      this.#transitionLease({ status: 'paused', holder: endingHolder, finished: true })
      this.#emitStateChanged()
      return
    }

    this.#userWaitCounts.delete(this.#holder.sessionId)
    this.#userWaitCounts.delete(this.#holder.rootSessionId)
    this.#transitionLease({ status: 'idle', holder: null })
    this.#emitStateChanged()
    this.#handoff()
  }

  async handlePluginInvalidated(): Promise<void> {
    this.#forgetGuides()
    this.#recording.camera.revoke()
    this.#lastSyncedOverlayKey = null
    this.#lastPersistentProbeAt = 0
    if (this.#status !== 'idle' || this.#reserved || this.#recording.goal) {
      await this.stop()
    }
    this.#observations.clearSnapshots()
    this.#elevatedSessions.clear()
    if (this.#elevatedClient) {
      const client = this.#elevatedClient
      if (!this.#injectedElevatedClient) this.#elevatedClient = null
      await client.shutdown().catch(() => {})
    }
    await this.#client.shutdown()
    this.#emitStateChanged()
  }

  async shutdown(): Promise<void> {
    this.#warmKey = ''
    this.#forgetGuides()
    this.#detachVisual()
    this.#unsubscribeRecording()
    this.#recording.camera.revoke()
    this.#unsubscribePluginInvalidation?.()
    this.#unsubscribePluginInvalidation = null
    this.#unsubscribeOverlaySettings?.()
    this.#unsubscribeOverlaySettings = null
    this.#userWaitCounts.clear()
    this.#lastSyncedOverlayKey = null
    if (this.#status !== 'idle' || this.#reserved || this.#recording.goal) {
      await this.stop()
    }
    this.#observations.clearSnapshots()
    this.#elevatedSessions.clear()
    if (this.#elevatedClient) {
      const client = this.#elevatedClient
      if (!this.#injectedElevatedClient) this.#elevatedClient = null
      await client.shutdown().catch(() => {})
    }
    await this.#client.shutdown()
  }

  #readCurrentStatus(): ComputerUseLeaseStatus {
    return this.#status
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

  #resolvePendingOverlayWire(id: string | null): {
    readonly wire?: Record<string, unknown>
    readonly key: string
  } {
    const wire = this.#overlay(id)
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
    return prepareSidecarArguments(toolName, args, {
      rootSessionId, budget, overlayWire, anchors: this.#observations.anchors, live: this.#live,
    })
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
    const errorMessage = errorCode === 'ERR_UIPI_ELEVATION_REQUIRED'
      ? '目标以管理员身份运行。请先在桌面控制中授权管理员权限，再观察目标后操作。'
      : errorCode === 'ERR_INPUT_COLLISION'
      ? '检测到用户在落点操作时使用键鼠，本次已让出。请重新 observe 确认结果，避免重复已完成的操作。'
      : errorCode === 'ERR_STALE_REF'
        ? '目标或快照已变化，请重新 observe 获取最新画面和控件引用后继续。'
        : !ok && typeof headerObj.message === 'string' ? headerObj.message : undefined
    if (errorCode === 'ERR_UIPI_ELEVATION_REQUIRED') headerObj.message = errorMessage
    if (errorCode === 'ERR_INPUT_COLLISION' || errorCode === 'ERR_STALE_REF') {
      headerObj.observation_required = true
      headerObj.message = errorMessage
    }

    if ((toolName === 'window_manage' && (preparedArgs.op === 'share' || (ok && preparedArgs.op === 'unshare')))
      || errorCode === 'ERR_SHARE_ENDED') this.#forgetSharedDesktop()

    if (toolName === 'window_manage') {
      if (ok && preparedArgs.op === 'unshare') {
        this.#live.stopDisplayWatch(rootSessionId)
        void this.clearAnnotations(rootSessionId)
      }
      const { handoffTitle, target: targetObs } = this.#observations.recordManagedWindows(headerObj, preparedArgs, ok, handoffId)
      if (handoffTitle !== undefined) this.#targetWindowTitle = handoffTitle
      if (targetObs) {
        if (ok && targetObs.sharedDesktop && preparedArgs.op === 'share') {
          this.#monitorRoot = rootSessionId
          if (targetObs.windowId.startsWith('portal:')) {
            this.#portalShare = { windowId: targetObs.windowId, access: preparedArgs.access === 'control' ? 'control' : 'view' }
          }
          if (this.#live.hasMonitor(rootSessionId, targetObs.windowId)) this.#linkedMonitor = targetObs.windowId
        }
        this.#targetWindowId = targetObs.windowId
        this.#targetWindowTitle = targetObs.title
      }
      if (ok && headerObj.initial_observation !== undefined) {
        const normalizedInitial = this.#observations.recordInline(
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
      const rawElementsText = textBlocks.length > 1
        ? textBlocks.slice(1).map(block => block.text).join('\n')
        : ''
      const data = this.#observations.recordStandalone(headerObj, rootSessionId, budget, {
        rawElementsText, hasImageBlock: !!imageBlock, ok,
      })
      let imageSidecar: ProviderImageSidecar | undefined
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
          imageBlock.data,
        )
      }

      return {
        ok,
        data,
        ...(imageSidecar ? { imageSidecar } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      }
    }

    if (toolName === 'inspect_visual') {
      this.#observations.recordCrop(headerObj, rootSessionId, budget, ok)
      let imageSidecar: ProviderImageSidecar | undefined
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
          imageBlock.data,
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
      let imageSidecar: ProviderImageSidecar | undefined
      if (isRecord(headerObj.feedback) && typeof headerObj.feedback.window_title === 'string') {
        const cleanTitle = unwrapUntrustedUiTextForHostDisplay(headerObj.feedback.window_title)
        if (cleanTitle) {
          this.#targetWindowTitle = cleanTitle
        }
      }
      if (ok && imageBlock) {
        const imageDetail = isRecord(headerObj.post_visual) && headerObj.post_visual.status === 'ok'
          ? resolveInspectVisualSizing(budget, false).detailHint
          : budget.targetSizing.detail_hint
        imageSidecar = createProviderImageSidecar(
          Buffer.from(imageBlock.data, 'base64'),
          imageDetail,
          imageBlock.data,
        )
      }
      if (headerObj.post_observation !== undefined) {
        const normalizedPost = this.#observations.recordInline(
          headerObj.post_observation,
          rootSessionId,
          budget,
        )
        if (normalizedPost) {
          headerObj.post_observation = normalizedPost
        }
      }
      if (ok && isRecord(headerObj.post_visual) && headerObj.post_visual.status === 'ok') {
        this.#observations.recordCrop(headerObj.post_visual, rootSessionId, budget, ok)
      }
      return {
        ok,
        data: headerObj,
        ...(imageSidecar ? { imageSidecar } : {}),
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

/** A provider sample must never initialize desktop control on its own. */
export function observeDesktopPointInput(request: Parameters<DesktopPointInput['observe']>[0]) {
  return sharedComputerUseService?.observePointInput(request)
}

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

export function finishComputerUseTurn(sessionId: string, turnId?: string, completed = true): void {
  if (!sharedComputerUseService) return
  void sharedComputerUseService.finishTurn(sessionId, turnId, completed).catch(() => {})
}

export async function resetComputerUseServiceForTesting(): Promise<void> {
  if (sharedComputerUseService) {
    await sharedComputerUseService.shutdown()
    sharedComputerUseService = undefined
  }
}
