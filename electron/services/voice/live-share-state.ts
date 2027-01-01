// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { ComputerUseTargetWindowObservation } from '@shared/computer-use/computerUseState'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import type { LiveIslandCall, LivePerceptionOwnerIdentity, LiveVideoFrame, LiveVideoTarget } from '@shared/live/liveIslandState'
import { isLiveRecord } from './live-wire-utils'
import type { DiagnosticEvent } from '../harness/runtime-events/diagnostic-events'

const LIVE_FRAME_REFRESH_TIMEOUT_MS = 150
const LIVE_FRAME_TOKEN_CHARS = 12
type FrameRefresh = NonNullable<DiagnosticEvent['frameRefresh']>

type AttachedFrame = Pick<LiveVideoFrame, 'width' | 'height' | 'mimeType' | 'windowId' | 'monitorId'>
type FrameUpdate =
  | { kind: 'unchanged' }
  | { kind: 'closed'; previous?: LiveVideoTarget['sourceKind'] }
  | { kind: 'frame'; frame: LiveVideoFrame; first: boolean }

export function targetId(target: LiveVideoTarget) {
  return target.windowId ?? target.monitorId ?? target.tabId
}

/** Owns one share's source, frames and input references. The call and its
 * lifetime stay with the coordinator, including while an approval is pending. */
export class LiveShareState {
  private source?: LiveVideoTarget
  private currentFrame?: LiveVideoFrame
  private guideKey?: string
  private tabAudio = false
  private readonly pendingFrameRefreshes = new Map<string, { callId: string; resolve: (outcome: FrameRefresh) => void }>()
  private readonly attachedInputs = new Map<string, AttachedFrame>()
  private actionInput?: AttachedFrame
  private windowInput?: { id: string; token: string; frame: LiveVideoFrame; repainted?: symbol }

  constructor(
    private readonly call: () => Pick<LiveIslandCall, 'callId' | 'owner'> | null,
    private readonly ending: () => boolean,
    private readonly reportRefresh?: (session: string, callId: string, outcome: FrameRefresh, durationMs: number) => void,
  ) {}

  get frame() { return this.currentFrame }
  get grant() { return this.source }

  authorizeSource(id: string, target: LiveVideoTarget) {
    // A second grant for the same window is a new authority.
    if (this.call()?.callId === id) this.source = { ...target }
  }

  latest(session: string, id?: string) {
    const call = this.call()
    return call?.owner.sessionId === session && (!id || id === call.callId) ? this.frame : undefined
  }

  hasMonitor(root: string, monitor: string) {
    return this.call()?.owner.rootSessionId === root && this.grant?.monitorId === monitor && this.frame?.monitorId === monitor
  }

  canShareAudio(enabled: boolean, windowId?: string | null) {
    const frame = this.frame
    return !!frame && frame.sourceKind !== 'camera' && (!enabled || frame.sourceKind !== 'tab' || this.tabAudio)
      && (!windowId || frame.sourceKind === 'screen')
  }

  covers(owner: LivePerceptionOwnerIdentity, target: LiveVideoTarget, window?: ComputerUseTargetWindowObservation | null) {
    const frame = this.frame
    if (this.call()?.owner.rootSessionId !== owner.rootSessionId || !frame) return false
    if (frame.sourceKind === target.sourceKind) return targetId(frame) === targetId(target)
    return frame.sourceKind === 'screen' && !!frame.monitorId && target.sourceKind === 'window'
      && !!window && window.windowId === target.windowId && !window.isHostWorkbench && window.pid !== process.pid
      && window.visibleMonitorId === frame.monitorId
  }

  guideSource(session: string, windowId: string) {
    const call = this.call()
    const frame = this.latest(session)
    if (!call || !this.grant || !frame || !windowId
      || (frame.sourceKind !== 'window' && frame.sourceKind !== 'screen')
      || targetId(frame) !== windowId) return
    return { grant: this.grant, callId: call.callId, key: this.guideKey, width: frame.width, height: frame.height }
  }

  async requestFreshFrame(
    session: string, id: string | undefined,
    deliver: ((event: Extract<LiveVoiceEventDto, { type: 'refresh_frame' }>) => void) | undefined,
    timeoutMs = LIVE_FRAME_REFRESH_TIMEOUT_MS,
  ): Promise<LiveVideoFrame | undefined> {
    const current = this.latest(session, id)
    const call = this.call()
    if (!current || !call || this.ending() || !deliver) return current
    const callId = call.callId
    const grant = this.grant
    const requestId = randomUUID()
    const start = performance.now()
    const outcome = await new Promise<FrameRefresh>(resolve => {
      const finish = (result: FrameRefresh) => {
        if (!this.pendingFrameRefreshes.delete(requestId)) return
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      this.pendingFrameRefreshes.set(requestId, { callId, resolve: finish })
      try { deliver({ type: 'refresh_frame', callId, requestId }) }
      catch { finish('delivery_failed') }
    })
    const frame = this.grant === grant ? this.latest(session, callId) : undefined
    this.reportRefresh?.(session, callId, frame ? outcome : 'cancelled', Math.round(performance.now() - start))
    return frame
  }

  resolveFrameRefreshes(callId: string) {
    for (const pending of this.pendingFrameRefreshes.values()) {
      if (pending.callId === callId) pending.resolve('cancelled')
    }
  }

  private acknowledge(callId: string, requestId: unknown, outcome: 'updated' | 'unchanged') {
    if (typeof requestId !== 'string') return
    const pending = this.pendingFrameRefreshes.get(requestId)
    if (pending?.callId === callId) pending.resolve(outcome)
  }

  tap(raw: unknown): FrameUpdate | undefined {
    const call = this.call()
    if (!call || !isLiveRecord(raw) || raw.callId !== call.callId) return
    if (raw.unchanged === true) {
      this.acknowledge(call.callId, raw.refreshId, 'unchanged')
      return { kind: 'unchanged' }
    }
    const f = raw.frame
    const previous = this.frame
    if (f === null) {
      this.clear(call.callId)
      return { kind: 'closed', previous: previous?.sourceKind }
    }
    const source = this.grant
    if (!source || !isLiveRecord(f) || f.sourceKind !== source.sourceKind || typeof f.data !== 'string'
      || typeof f.width !== 'number' || typeof f.height !== 'number' || typeof f.capturedAt !== 'number'
      || ![f.width, f.height, f.capturedAt].every(x => Number.isSafeInteger(x) && x > 0)
      || (f.mimeType !== 'image/jpeg' && f.mimeType !== 'image/png')
      || !f.data.startsWith(f.mimeType === 'image/png' ? 'iVBORw0KGgo' : '/9j/')) return
    const same = previous && targetId(previous) === targetId(source) && previous.sourceKind === source.sourceKind
    if (same && this.guideKey && raw.guideKey !== this.guideKey) return
    if (same && previous.capturedAt > f.capturedAt) return
    if (!same) {
      this.guideKey = typeof raw.guideKey === 'string' ? raw.guideKey : undefined
      this.tabAudio = source.sourceKind === 'tab' && raw.tabAudioAvailable === true
    }
    if (this.windowInput) {
      if (!same || previous.width !== f.width || previous.height !== f.height || previous.mimeType !== f.mimeType) {
        this.windowInput = undefined
      } else if (previous.data !== f.data) {
        this.windowInput.repainted = Symbol()
      }
    }
    this.currentFrame = { ...source, width: f.width, height: f.height, capturedAt: f.capturedAt, data: f.data, mimeType: f.mimeType }
    this.acknowledge(call.callId, raw.refreshId, 'updated')
    return { kind: 'frame', frame: this.currentFrame, first: !same }
  }

  markAttachedInput(session: string, id: string, frame: LiveVideoFrame, direct = false) {
    if (this.latest(session) !== frame) return
    const { width, height, mimeType, windowId, monitorId } = frame
    const attached = { width, height, mimeType, ...(monitorId && { monitorId }), ...(windowId && { windowId }) }
    this.attachedInputs.set(id, attached)
    this.actionInput = direct && frame.sourceKind === 'window' ? attached : undefined
    this.windowInput = this.actionInput && windowId && this.grant && !this.ending()
      ? { id, token: randomUUID().slice(0, LIVE_FRAME_TOKEN_CHARS), frame } : undefined
    return () => {
      // A rejected admission may settle after the same input ID has been reused.
      if (this.attachedInputs.get(id) !== attached) return
      this.attachedInputs.delete(id)
      if (this.actionInput === attached) this.revokeInput()
    }
  }

  // Only frames which arrived during this authorized action can supplement its
  // receipt. There is no capture request, wait, or new coordinate authority.
  followWindowAction(session: string, id: string | undefined, windowId: string) {
    const original = this.latest(session)
    const grant = this.grant
    const attached = id && this.attachedInputs.get(id)
    if (!attached || attached !== this.actionInput || attached.windowId !== windowId || !grant
      || original?.sourceKind !== 'window' || original.windowId !== windowId || this.ending()) return
    const started = Date.now()
    return () => {
      const frame = this.latest(session)
      if (this.grant !== grant || this.ending() || attached !== this.actionInput || frame?.sourceKind !== 'window'
        || frame.windowId !== windowId || frame.width !== original.width || frame.height !== original.height
        || frame.capturedAt <= started || frame.capturedAt <= original.capturedAt || frame.data === original.data) return
      return frame
    }
  }

  windowInputToken(session: string, id: string, callId: string) {
    if (this.windowInput?.id === id && !this.ending() && this.latest(session, callId)?.sourceKind === 'window') return this.windowInput.token
  }

  bindWindowInput(session: string, id: string | undefined, windowId: string, token: unknown) {
    const origin = this.windowInput
    const source = this.guideSource(session, windowId)
    if (!source || !origin || origin.id !== id || origin.token !== token || this.ending()) return
    const latest = this.frame, revision = origin.repainted
    const valid = () => revision === origin.repainted && !this.ending() && this.windowInput === origin && this.grant === source.grant && this.call()?.callId === source.callId
      && latest?.data === this.frame?.data
    let verified = !origin.repainted
    return { ...source, valid, repaint: origin.repainted && latest ? {
      original: origin.frame, latest, confirm: () => { verified = valid() },
    } : undefined, consume: () => {
      if (!valid() || !verified) return false
      this.windowInput = undefined
      return true
    } }
  }

  attachedFrame(session: string, id: string, callId: string) {
    const attached = this.attachedInputs.get(id)
    const current = this.latest(session, callId)
    if (current && attached && current.width === attached.width && current.height === attached.height) return attached
  }

  revokeInput() {
    this.actionInput = undefined
    this.windowInput = undefined
  }

  clear(callId: string) {
    this.resolveFrameRefreshes(callId)
    this.attachedInputs.clear()
    this.revokeInput()
    this.currentFrame = this.source = this.guideKey = undefined
    this.tabAudio = false
  }
}
