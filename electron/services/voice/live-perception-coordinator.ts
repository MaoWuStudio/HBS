// SPDX-License-Identifier: MPL-2.0
import { registerMainSessionRuntimeAuthorityRevoker } from '../persistence/session-runtime-authority-lifecycle'
import type { LiveVoiceSessionUpdate } from './live-session-contracts'
import { randomUUID } from 'node:crypto'
import { projectLiveDesktop, projectLiveIsland } from './live-island-projection'
import { LiveDelayMonitor } from './live-delay-monitor'
import { LIVE_SPEECH_PAUSE_MS } from './live-rtc-timeline'
import { LiveWindowPreparation } from './live-window-controls'
import { LiveShareState } from './live-share-state'
import { voiceDiagnosticKeys } from './live-task-updates'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'
import { LiveWatchState, type WatchEvent } from './live-watch-state'
import { LIVE_EVENT_TEXT_MAX_BYTES } from './live-wire-utils'
import type { ProviderRequestProgress } from '@shared/providers/providerRecovery'
import type { LiveVoiceEventDto, LiveVoiceStartResultDto } from '@shared/contracts/voiceRouting'
import type { ComputerUseStatusSnapshot, ComputerUseTargetWindowObservation } from '@shared/computer-use/computerUseState'
import type {
  LiveIslandCall, LiveIslandPreviewFrame, LiveIslandSnapshot,
  LivePerceptionOwnerIdentity as Owner, LiveVideoFrame, LiveVideoTarget,
} from '@shared/live/liveIslandState'
export { watchInstruction, type WatchEvent } from './live-watch-state'

function resolveErrorSettings(reasonCode?: string): { settingsRoute: string; settingsLabel: string } {
  switch (reasonCode) {
    case 'live_transcription_unavailable':
    case 'live_voice_unsupported_model':
    case 'live_video_model_unavailable':
    case 'live_voice_no_channel_configured':
      return { settingsRoute: '/agent?section=models', settingsLabel: '管理模型与渠道' }
    case 'live_voice_disabled':
      return { settingsRoute: '/agent?section=route&tab=voice', settingsLabel: '前往语音能力路由' }
    default:
      return { settingsRoute: '/settings?section=voice', settingsLabel: '前往语音设置' }
  }
}

export const LIVE_PROGRESS_BATCH_MS = 2_500
export const LIVE_SUSTAINED_SPEECH_PREWARM_MS = 500
export const LIVE_SPEECH_GAP_TOLERANCE_MS = 250

const LIVE_SPEECH_ONSET_RMS = 0.035
const LIVE_PROGRESS_MAX_STEPS = 3

export function liveRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function compactLiveText(text: string): string {
  // Every UTF-8 byte is at most one token, including for mixed scripts and emoji.
  const clean = text.replace(/```[\s\S]*?```/gu, '[代码]').replace(/\s+/gu, ' ').trim()
  if (Buffer.byteLength(clean) <= LIVE_EVENT_TEXT_MAX_BYTES) return clean
  const maxLeadBytes = LIVE_EVENT_TEXT_MAX_BYTES - Buffer.byteLength('…')
  let lead = ''
  for (const char of clean) {
    if (Buffer.byteLength(lead + char) > maxLeadBytes) break
    lead += char
  }
  return lead.replace(/([。！？.!?])[^。！？.!?]{1,40}$/u, '$1') + '…'
}
function audioState(call: LiveIslandCall) {
  if (!call.shareAudioEnabled) return '已关闭'
  if (call.shareAudioWindowId) return '已开启（仅指定窗口进程声音，' + call.shareAudioWindowId + '）'
  if (call.videoSourceKind === 'tab') return '已开启（标签页声音）'
  if (call.videoSourceKind === 'window') return '已开启（窗口进程声音）'
  return '已开启（系统声音，已排除鸿宝书）'
}
export function liveFrameAttachments(frame?: LiveVideoFrame) {
  return frame ? [{ type: 'image' as const, name: frame.mimeType === 'image/png' ? 'live.png' : 'live.jpg',
    mimeType: frame.mimeType, content: frame.data }] : []
}

type ExecutionProgress =
  | { kind: 'step'; toolName: string; targetTitle?: string | null; stepTitle?: string; result?: string }
  | { kind: 'phase_narration'; summary: string; priority?: LiveVoiceSessionUpdate['priority'] }

// Only one call can own perception at a time. Never hold a spoken update for a later window.
export class LivePerceptionCoordinator {
  private call: LiveIslandCall | null = null
  private connectedModel?: string
  private ending = false
  private lastHangup?: { sessionId: string; callId: string }
  private delegationEpoch = Symbol()

  bindDelegation(sessionId: string, callId: string) {
    const epoch = this.delegationEpoch
    return () => epoch === this.delegationEpoch && this.hangupState(sessionId, callId) === 'active'
  }

  hangupState(sessionId: string, callId: string) {
    if (this.call) {
      if (this.call.callId !== callId || this.call.owner.sessionId !== sessionId || this.call.status === 'error') return
      return this.ending ? 'ending' : 'active'
    }
    if (this.lastHangup?.callId === callId && this.lastHangup.sessionId === sessionId) return 'already_ended'
  }

  private readonly share = new LiveShareState(() => this.call, () => this.ending,
    (session, id, frameRefresh, durationMs) => recordDiagnostic({ kind: 'voice_delegation',
      ...voiceDiagnosticKeys(session, id), voiceStage: 'frame_refresh', frameRefresh, durationMs }))
  private readonly watches = new LiveWatchState({
    publish: () => this.publish(),
    hasCallFrame: id => this.call?.callId === id && !!this.share.frame,
    sync: (id, instruction, observing) => {
      if (this.call?.callId === id) this.sync?.(id, instruction, undefined, observing)
    },
  })

  get activeCall() { return this.call }
  get activeWatch() { return this.watches.projection ?? null }

  private detachOutput?: () => void

  bindCallOutput(id: string, output: Required<Pick<LivePerceptionCoordinator, 'audioChanged' | 'sync' | 'progress'>>) {
    if (this.call?.callId !== id) return
    this.detachOutput?.()
    this.audioChanged ??= output.audioChanged
    this.sync ??= output.sync
    this.progress ??= output.progress
    const detach = () => {
      if (this.detachOutput !== detach) return
      this.detachOutput = undefined
      if (this.audioChanged === output.audioChanged) this.audioChanged = undefined
      if (this.sync === output.sync) this.sync = undefined
      if (this.progress === output.progress) this.progress = undefined
    }
    this.detachOutput = detach
    return detach
  }

  guideDelivery?: (event: Extract<LiveVoiceEventDto, {type: 'guide_patch'}>) => void
  frameRefreshDelivery?: (event: Extract<LiveVoiceEventDto, {type: 'refresh_frame'}>) => void

  guideSource(session: string, windowId: string) {
    return this.share.guideSource(session, windowId)
  }

  private desktop: LiveIslandSnapshot['desktopControl'] = null
  private readonly delays = new LiveDelayMonitor(() => this.publish())
  private startingLocalCall?: string
  private expanded = false
  private microphoneEpoch = Symbol()
  private speechWarmup?: { callId: string; run: () => void }
  private sustainedSpeechWarmup?: { callId: string; durationMs: number; run: () => void }
  private sustainedSpeech?: {
    epoch: symbol
    startedAt: number
    lastActiveAt: number
    timer?: ReturnType<typeof setTimeout>
  }

  warmOnMicrophone(callId: string, run: () => void) {
    if (this.call?.callId === callId) this.speechWarmup = { callId, run }
  }

  warmOnSustainedSpeech(callId: string, run: () => void, durationMs = LIVE_SUSTAINED_SPEECH_PREWARM_MS) {
    if (this.call?.callId === callId) {
      this.sustainedSpeechWarmup = { callId, durationMs: Math.max(0, durationMs), run }
    }
  }

  private clearSustainedSpeech() {
    if (this.sustainedSpeech?.timer) clearTimeout(this.sustainedSpeech.timer)
    this.sustainedSpeech = undefined
  }

  private tryFireSustainedSpeechWarmup() {
    const warmup = this.sustainedSpeechWarmup
    const span = this.sustainedSpeech
    if (!warmup || !span || !this.call || this.call.callId !== warmup.callId) {
      this.clearSustainedSpeech()
      return
    }
    const mic = this.microphoneSource(this.call.callId)
    if (!mic || mic.epoch !== span.epoch) {
      this.clearSustainedSpeech()
      return
    }
    const now = performance.now()
    if (now - span.lastActiveAt >= LIVE_SPEECH_GAP_TOLERANCE_MS) {
      this.clearSustainedSpeech()
      return
    }
    if (now - span.startedAt < warmup.durationMs) return
    this.sustainedSpeechWarmup = undefined
    this.clearSustainedSpeech()
    warmup.run()
  }
  private micActivity?: { epoch: symbol; at: number }
  private captionLag?: number

  noteCaptionLag(callId: string, lag: number | undefined) {
    if (this.microphoneSource(callId) && lag !== undefined) this.captionLag = lag
  }

  // Only a new signal within this run can defer the next button click. Meter events can
  // never authorize input. Use the measured caption lag so isolated noise
  // without a transcript cannot strand the queue.
  bindButtonSpeechPause(session: string, signal: AbortSignal) {
    const id = this.call?.callId
    const mic = id && this.microphoneSource(id)
    if (!id || !mic || this.call?.owner.sessionId !== session || this.captionLag === undefined) return
    let seen = this.micActivity
    return () => {
      const remaining = () => {
        const sample = this.micActivity
        if (!sample || sample === seen || sample.epoch !== mic.epoch || this.microphoneSource(id)?.epoch !== mic.epoch
          || this.voiceHold || this.pendingCorrection || signal.aborted) return 0
        return sample.at + Math.max(LIVE_SPEECH_PAUSE_MS, this.captionLag ?? 0) - performance.now()
      }
      if (remaining() <= 0) return
      return new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const check = () => {
          clearTimeout(timer)
          const ms = remaining()
          if (ms > 0) {
            timer = setTimeout(check, ms)
            return
          }
          seen = this.micActivity
          unsubscribe()
          signal.removeEventListener('abort', check)
          resolve()
        }
        const unsubscribe = this.subscribe(check)
        signal.addEventListener('abort', check)
        check()
      })
    }
  }
  readonly windowPreparation = new LiveWindowPreparation(() => {
    const call = this.call
    const frame = this.share.frame
    const mic = call && this.microphoneSource(call.callId)
    if (!call || !mic || mic.pausedSessionId || !mic.grant || frame?.sourceKind !== 'window' || !frame.windowId
      || call.owner.actorKind !== 'chat' || call.owner.rootSessionId !== call.owner.sessionId
      || this.voiceHold || this.pendingCorrection) return
    return { session: call.owner.sessionId, callId: call.callId, epoch: mic.epoch, grant: mic.grant, frame }
  })

  // A transition through mixed audio or mute invalidates even a late command
  // received after the microphone has become the only input again.
  microphoneSource(callId: string) {
    const call = this.call
    if (call?.callId !== callId || call.shareAudioEnabled || call.muted || this.ending || call.status === 'error') return null
    const holder = this.desktopForCall(callId)
    return { epoch: this.microphoneEpoch, grant: this.share.grant, pausedSessionId: holder?.status === 'paused' ? holder.sessionId : null }
  }
  private desktopDecision?: { superseded: boolean }
  private correctionRaised = false
  private pendingCorrection?: { input?: string }
  private voiceHold?: { epoch: symbol }
  get speechPaused() { return !!this.voiceHold }

  // A new request may use the correction. A request already sampling or waiting
  // for approval cannot be relabelled as a decision made after the correction.
  beginDesktopDecision(session: string) {
    if (this.call?.owner.sessionId === session) this.desktopDecision = { superseded: !!this.pendingCorrection || !!this.voiceHold }
  }

  bindDesktopDecision(session: string, continuous: boolean) {
    if (this.call?.owner.sessionId !== session) return
    const callId = this.call.callId
    const grant = this.share.grant
    const decision = this.desktopDecision ??= { superseded: !!this.voiceHold || !!this.pendingCorrection }
    return () => decision.superseded ? 'ERR_ACTION_SUPERSEDED'
      : continuous && (this.call?.callId !== callId || this.ending || this.share.grant !== grant)
        ? 'ERR_SHARE_ENDED' : undefined
  }

  speechBoundary(callId: string) {
    if (this.call?.callId !== callId) return
    this.windowPreparation.reset()
    this.correctionRaised = false
    this.finishCorrectionSpeech(callId)
  }

  finishCorrectionSpeech(callId: string) {
    if (this.call?.callId === callId && !this.pendingCorrection?.input) this.pendingCorrection = undefined
  }

  desktopInputAccepted(session: string, id: string) {
    if (this.call?.owner.sessionId === session && this.pendingCorrection?.input === id) {
      this.pendingCorrection = undefined
      // Keep a pending approval's old object superseded even after acceptance.
      this.desktopDecision = { superseded: false }
    }
  }

  // Pause is distinct from cancelling the task. Keep the old decision fenced
  // even if a resume arrives before its approval or the native reply.
  pauseForSpeech(callId: string, words: string) {
    const mic = this.microphoneSource(callId)
    const desktop = this.desktopForCall(callId)
    if (!mic || !this.call || this.voiceHold || mic.pausedSessionId || this.correctionRaised
      || !/^(?:请|先)?(?:等等|等一下|停一下|先别动|暂停一下|wait|pause|hold on)[，,。.!！]*$/iu.test(words.trim())
      || !desktop && !this.desktopDecision && this.call.delegatedTaskStatus !== 'working') return false
    const session = this.call.owner.sessionId
    this.voiceHold = { epoch: mic.epoch }
    this.supersedeDesktopDecision(session)
    if (desktop?.sessionId && this.pauseDesktop) {
      void this.pauseDesktop(desktop.sessionId).catch(() => {})
    } else this.yieldDesktop?.(session)
    return true
  }

  async releaseSpeechPause(callId: string, epoch: symbol, replacement: boolean) {
    const hold = this.voiceHold
    if (!hold || this.microphoneSource(callId)?.epoch !== epoch || hold.epoch !== epoch) return false
    const desktop = this.desktopForCall(callId)
    if (desktop?.status === 'paused' && desktop.sessionId) {
      const ok = replacement ? await this.replacePausedDesktop?.(desktop.sessionId)
        : await this.controlDesktop?.(desktop.sessionId, 'resume')
      if (!ok) return false
    }
    if (this.voiceHold === hold) this.voiceHold = undefined
    return true
  }

  yieldForCorrection(callId: string, text: string) {
    const call = this.call
    if (!call || call.callId !== callId || this.correctionRaised || !this.microphoneSource(callId)
      || !this.desktopDecision && this.desktopForCall(callId)?.status !== 'running') return false
    // A partial utterance can fence existing work, never initiate input. A bare
    // hesitation, a question, a quote, or a request to queue work is insufficient.
    if (!/^(?:(?:等等|等一下|不对|纠正一下)[，,。\s]*(?:把|将|左边|右边|改成|改为|换成|先别|不要)|(?:先别|别再|不要再)(?:点|画|按|输|拖|提交|发送)|(?:wait|no)[, ]+(?:instead|change|don't)\b)/iu.test(text.trim())
      || /[“”「」"？?]/u.test(text)) return false
    this.correctionRaised = true
    this.supersedeDesktopDecision(call.owner.sessionId)
    this.pendingCorrection = {}
    this.yieldDesktop?.(call.owner.sessionId)
    return true
  }

  supersedeDesktopDecision(session: string, input?: string) {
    if (this.call?.owner.sessionId !== session) return
    if (this.desktopDecision) this.desktopDecision.superseded = true
    if (input && this.pendingCorrection) this.pendingCorrection = { input }
    this.share.revokeInput()
  }
  private progressEpoch = 0
  private compaction?: symbol
  private progressTimer?: ReturnType<typeof setTimeout>
  private steps: { target: string; title: string }[] = []
  private lastSteps = ''
  progress?: (callId: string, update: LiveVoiceSessionUpdate) => void
  controlVideo?: (id: string, command: import('@shared/live/liveIslandState').LiveVideoCommand, explicit: boolean) => string | undefined
  audioChanged?: (id: string, enabled: boolean, windowId?: string) => void

  markAttachedInput(session: string, id: string, frame: LiveVideoFrame, direct = false) {
    return this.share.markAttachedInput(session, id, frame, direct)
  }
  followWindowAction(session: string, id: string | undefined, windowId: string) {
    return this.share.followWindowAction(session, id, windowId)
  }
  windowInputToken(session: string, id: string, callId: string) {
    return this.share.windowInputToken(session, id, callId)
  }
  bindWindowInput(session: string, id: string | undefined, windowId: string, token: unknown) {
    return this.share.bindWindowInput(session, id, windowId, token)
  }
  attachedFrame(session: string, id: string, callId: string) {
    return this.share.attachedFrame(session, id, callId)
  }

  setShareAudio(id: string, enabled: boolean, windowId?: string | null) {
    const current = this.call
    if (current?.callId !== id || !this.share.canShareAudio(enabled, windowId)) return false
    if (enabled && !current.shareAudioEnabled) this.microphoneEpoch = Symbol()
    this.call = { ...current, shareAudioEnabled: enabled,
      shareAudioWindowId: windowId === undefined ? current.shareAudioWindowId : windowId ?? undefined }
    this.audioChanged?.(id, enabled, this.call.shareAudioWindowId)
    if (current.shareAudioEnabled !== enabled || current.shareAudioWindowId !== this.call.shareAudioWindowId) {
      this.message(current.owner.sessionId, '[画面伴音] ' + audioState(this.call))
    }
    this.publish()
    return true
  }
  private readonly listeners = new Set<() => void>()
  private releaseCall?: (id: string, reason: string) => Promise<boolean>

  async hangup(id: string) {
    if (this.call?.callId !== id || !this.releaseCall) return false
    return this.releaseCall(id, 'user_hangup')
  }
  private connecting: Promise<void> = Promise.resolve()
  private readonly attempts = new Set<{ owner: Owner; cancelled: boolean }>()
  onRelease?: (owner: Owner) => void
  interruptDesktop?: (owner: Owner) => void
  yieldDesktop?: (sessionId: string) => void
  pauseDesktop?: (sessionId: string) => Promise<unknown>
  replacePausedDesktop?: (sessionId: string) => Promise<boolean>
  stopScroll?: (sessionId: string) => boolean
  controlDesktop?: (sessionId: string, action: 'pause' | 'resume') => Promise<boolean>

  desktopForCall(callId: string) {
    const { call, desktop } = this
    if (call?.callId !== callId || call.status === 'error' || this.ending || !desktop?.sessionId
      || desktop.rootSessionId !== call.owner.rootSessionId) return
    if (call.owner.sessionId === desktop.sessionId || call.owner.sessionId === desktop.rootSessionId) return desktop
  }

  async handoffDesktop(callId: string, sessionId: string, action: 'pause' | 'resume') {
    const desktop = this.desktopForCall(callId)
    if (!desktop?.sessionId || this.call?.owner.sessionId !== sessionId || !this.controlDesktop) return false
    if (action === 'resume' && !this.microphoneSource(callId)) return false
    if (action === 'resume' && desktop.status !== 'paused') return false
    if (action === 'pause' && desktop.status === 'paused') return true
    return this.controlDesktop(desktop.sessionId, action)
  }
  sync?: (id: string, summary: string, images?: { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; data: string }[], observation?: boolean) => void
  message(session: string, summary: string, attachments?: readonly { type: string; mimeType?: string; content: string }[]) {
    const call = this.call
    if (call?.owner.sessionId !== session) return
    const images = attachments?.flatMap(item => {
      const mimeType = item.mimeType
      if (item.type !== 'image' || !(mimeType === 'image/jpeg' || mimeType === 'image/png' || mimeType === 'image/webp')) return []
      return [{ mimeType, data: item.content } as const]
    })
    try {
      this.sync?.(call.callId, compactLiveText((images?.length ? '[附图 ' + images.length + ' 张] ' : '') + summary), images)
    } catch (error) { console.warn('[Live] 消息同步失败', error) }
  }

  private clearProgress() {
    this.delays.clearRequest()
    this.compaction = undefined
    this.progressEpoch++
    clearTimeout(this.progressTimer)
    this.progressTimer = undefined
    this.steps = []
    this.lastSteps = ''
  }

  startCompaction(sessionId: string) {
    if (!this.call || this.call.owner.sessionId !== sessionId || this.call.status === 'error') return
    this.delays.clearRequest()
    const { callId } = this.call
    const attempt = this.compaction = Symbol()
    clearTimeout(this.progressTimer)
    this.progressTimer = undefined
    this.steps = []
    this.publish()
    this.sendProgress(callId, '[SESSION_TASK_UPDATE] 正在压缩上下文，尚无新的操作结果。仅在用户询问时说明。', false)
    return (success: boolean) => {
      if (this.compaction !== attempt || this.call?.callId !== callId) return
      this.compaction = undefined
      this.publish()
      this.sendProgress(callId, success
        ? '[SESSION_TASK_UPDATE] 上下文压缩已结束，后续操作以新回执为准。'
        : '[SESSION_TASK_UPDATE] 本次上下文压缩未完成，请等待任务状态。', false)
    }
  }

  private sendProgress(callId: string, summary: string, triggerVoiceResponse: boolean, priority?: LiveVoiceSessionUpdate['priority']) {
    if (callId !== this.call?.callId || !summary) return
    try {
      this.progress?.(callId, { kind: 'progress', status: 'working', summary, triggerVoiceResponse, ...(priority && { priority }) })
    } catch { console.warn('[Live] 执行进度同步失败') }
  }

  /** Bind before asynchronous work so a late result cannot reach a later task or call. */
  bindExecutionProgress(sessionId: string) {
    if (this.call?.owner.sessionId !== sessionId) return
    const epoch = this.progressEpoch
    return (event: ExecutionProgress) => {
      if (epoch === this.progressEpoch) this.reportExecutionProgress(sessionId, event)
    }
  }

  reportExecutionProgress(sessionId: string, event: ExecutionProgress) {
    if (this.call?.owner.sessionId !== sessionId || !this.progress || this.compaction) return
    const { callId } = this.call
    if (event.kind === 'phase_narration') {
      this.sendProgress(callId, event.summary.trim(), true, event.priority)
      return
    }
    const target = event.targetTitle?.trim() ?? ''
    const title = [event.stepTitle?.trim() || event.toolName, event.result].filter(Boolean).join(' ').replace(/\s+/gu, ' ')
    this.steps = [...this.steps.filter(step => step.target !== target || step.title !== title), { target, title }]
      .slice(-LIVE_PROGRESS_MAX_STEPS)
    if (this.progressTimer) return
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined
      const summary = compactLiveText('[执行进展] ' + this.steps.map((step, index, steps) =>
        (step.target && step.target !== steps[index - 1]?.target ? step.target + '：' : '') + step.title).join(' → '))
      this.steps = []
      if (summary === this.lastSteps) return
      this.lastSteps = summary
      this.sendProgress(callId, summary, false)
    }, LIVE_PROGRESS_BATCH_MS)
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private publish() {
    if (!this.call && !this.watches.projection && !this.desktop) this.expanded = false
    for (const listener of this.listeners) {
      try { listener() } catch (error) { console.warn('[Live] 状态投递失败', error) }
    }
  }
  bindModelProgress(sessionId: string) {
    const callId = this.call?.callId
    if (callId && this.call?.owner.sessionId !== sessionId) return
    return (progress: ProviderRequestProgress) => {
      if (callId !== this.call?.callId || this.compaction || (callId && this.ending) || this.call?.status === 'error') return
      if (!callId && this.desktop?.sessionId !== sessionId && this.desktop?.rootSessionId !== sessionId) return
      this.delays.progress(progress)
    }
  }

  sampleCallNetwork(callId: string, sample: Record<string, unknown>) {
    if (this.call?.callId === callId && this.call.status !== 'error') this.delays.sampleRtc(sample)
  }

  bindCallSocket(callId: string) {
    if (this.call?.callId === callId) return this.delays.bindSocket()
  }

  voiceResponse(callId: string, waiting: boolean) {
    if (this.call?.callId === callId && this.call.status !== 'error') this.delays.voiceResponse(waiting)
  }

  localModelStarting(callId: string, starting: boolean) {
    if (this.call?.callId !== callId || starting && this.call.status !== 'connecting') return
    if ((this.startingLocalCall === callId) === starting) return
    this.startingLocalCall = starting ? callId : undefined
    this.publish()
  }

  snapshot(): LiveIslandSnapshot {
    const call = this.activeCall, watch = this.activeWatch, desktop = this.desktop
    return projectLiveIsland({
      call, watch, desktopControl: desktop, expanded: this.expanded, ending: this.ending,
      sameDesktop: !!call && !!this.desktopForCall(call.callId), compacting: !!this.compaction,
      startingLocal: !!call && this.startingLocalCall === call.callId,
      hint: this.delays.hint, waitingForVoice: this.delays.waitingForVoice,
    })
  }
  setExpanded(value: boolean) { this.expanded = value; this.publish() }
  setDesktop(state: ComputerUseStatusSnapshot) {
    const { sessionId, status, activeStepTitle } = state
    const previous = this.desktop?.sessionId === sessionId ? this.desktop : null
    if (this.desktop?.status === 'paused' && (status !== 'paused' || !previous)) this.voiceHold = undefined
    if (!this.call && (!previous || status === 'idle')) this.delays.clearRequest()
    this.desktop = projectLiveDesktop(state)
    if (this.call && this.desktopForCall(this.call.callId) && !this.compaction) {
      const paused = status === 'paused' && previous?.status !== 'paused'
      const resumed = status === 'running' && previous?.status === 'paused'
      const busy = state.waitingForInput
      const wasBusy = previous?.waitingForInput
      const summary = paused && this.voiceHold ? '桌面已临时暂停，等待你继续或更正。'
        : paused ? '桌面已暂停，用户正在接管。'
        : resumed ? '桌面已恢复，等待核对当前画面。'
        : busy && !wasBusy ? '正在等待用户用完键鼠，当前动作尚未发送。'
        : state.scrolling && (!previous?.scrolling || previous.activeStepTitle !== activeStepTitle)
          ? '地爬正在处理持续滚动，以实际停止回执为准。'
        : state.waitingForScene && !previous?.waitingForScene ? '正在等待画面或控件变化。'
        : wasBusy && !busy && status === 'running' ? '键鼠等待已结束，请以操作回执为准。' : ''
      if (summary) {
        clearTimeout(this.progressTimer)
        this.progressTimer = undefined
        this.steps = []
        this.sendProgress(this.call.callId, '[SESSION_TASK_UPDATE] ' + summary, false)
      }
    }
    this.publish()
  }

  async start(owner: Owner, force: boolean, connect: (id: string) => Promise<LiveVoiceStartResultDto>,
    stop: (id: string, reason: string) => Promise<boolean>, signal?: AbortSignal): Promise<LiveVoiceStartResultDto> {
    const attempt = { owner, cancelled: false }
    this.attempts.add(attempt)
    const previous = this.connecting
    let done!: () => void
    this.connecting = new Promise(resolve => { done = resolve })
    await previous
    let id: string | undefined
    try {
      if (attempt.cancelled || signal?.aborted) return { ok: false, reasonCode: 'call_cancelled' }
      if (this.call) {
        if (!force && owner.sessionId !== this.call.owner.sessionId) {
          return { ok: false, reasonCode: 'call_lease_conflict', callId: this.call.callId, activeOwner: this.call.owner }
        }
        await this.releaseCall?.(this.call.callId, 'superseded_by_new_call')
        if (this.call) this.end(this.call.callId)
      }
      if (attempt.cancelled || signal?.aborted) return { ok: false, reasonCode: 'call_cancelled' }
      id = 'live-' + randomUUID()
      this.delays.reset()
      this.startingLocalCall = undefined
      this.ending = false
      this.lastHangup = undefined
      this.microphoneEpoch = Symbol()
      this.releaseCall = stop
      this.call = { callId: id, owner, status: 'connecting', muted: false, speakerMuted: false, videoActive: false, shareAudioEnabled: false,
        videoSourceKind: null, micLevel: 0, outputLevel: 0, elapsedSeconds: 0, delegatedTaskStatus: 'idle',
        settingsRoute: '/settings?section=voice', settingsLabel: '语音设置' }
      this.publish()
      const result = await connect(id)
      if (!result.ok) this.end(id, false)
      else if (this.call?.callId !== id) {
        await stop(id, 'call_cancelled')
        return { ok: false, reasonCode: 'call_cancelled' }
      }
      if (result.ok) this.connectedModel = result.model
      return result
    } catch (error) {
      if (id) this.end(id, false)
      throw error
    } finally { this.attempts.delete(attempt); done() }
  }

  requireTextReplies(callId: string) {
    if (this.call?.callId !== callId) return
    this.call = { ...this.call, textOnly: true, speakerMuted: true }
    this.publish()
  }

  showScreenReply(callId: string, text: string | undefined) {
    if (this.call?.callId !== callId || this.call.status === 'error' || this.call.screenReply === text) return
    const { screenReply: _previous, ...call } = this.call
    this.call = text === undefined ? call : { ...call, screenReply: text, speakerMuted: true }
    this.publish()
  }

  event(event: LiveVoiceEventDto) {
    if (event.callId !== this.call?.callId) return
    if (event.type === 'interrupted' || event.type === 'turn_sealed' || event.type === 'tool_call'
      || event.type === 'transcript' && event.role === 'assistant' && event.text.trim()
      || event.type === 'status' && (event.status === 'listening' || event.status === 'speaking')) {
      this.delays.voiceResponse(false)
    }
    if (event.type === 'remote_hangup_requested') this.ending = true
    if (event.type === 'status') {
      if (event.status === 'ended' || event.endedAt !== undefined) return this.end(event.callId, true, event.status === 'ended')
      if (event.status === 'error') {
        this.delays.reset()
        this.watches.releaseShare(event.callId, '共享连接已断开')
        if (this.desktopForCall(event.callId)?.scrolling) this.interruptDesktop?.(this.call.owner)
        const settings = resolveErrorSettings(event.reasonCode)
        this.call = {
          ...this.call,
          status: event.status,
          ...settings,
          ...(event.reasonCode ? { errorReasonCode: event.reasonCode } : {}),
          ...(event.detail ? { errorMessage: event.detail } : {}),
        }
        this.expanded = true
      } else {
        this.call = { ...this.call, status: event.status }
      }
    } else if (event.type === 'video_available') {
      if (this.call.videoAvailable === event.available) return
      this.call = { ...this.call, videoAvailable: event.available }
    } else if (event.type === 'delegation_status') {
      if (event.sessionId !== this.call.owner.sessionId) return
      if (['completed', 'failed', 'cancelled', 'idle'].includes(event.status)) this.clearProgress()
      this.call = { ...this.call, delegatedTaskStatus: event.status }
    } else return
    this.publish()
  }
  levels(raw: unknown) {
    if (!this.call || !liveRecord(raw) || raw.callId !== this.call.callId) return
    const { muted, speakerMuted, micLevel, outputLevel, elapsedSeconds, secretaryName, secretaryAvatar } = raw
    if (typeof muted !== 'boolean' || typeof speakerMuted !== 'boolean' || typeof micLevel !== 'number'
      || typeof outputLevel !== 'number' || typeof elapsedSeconds !== 'number'
      || ![micLevel, outputLevel, elapsedSeconds].every(Number.isFinite)) return
    if (muted && !this.call.muted) this.microphoneEpoch = Symbol()
    const prevMicLevel = this.call.micLevel
    this.call = { ...this.call, muted, speakerMuted: this.call.screenReply !== undefined || speakerMuted, micLevel, outputLevel, elapsedSeconds,
      ...(typeof secretaryName === 'string' ? { secretaryName } : {}),
      ...(typeof secretaryAvatar === 'string' ? { secretaryAvatar } : {}) }
    // Match liveVideoSession.noteMicLevel. Never treat mixed media as speech.
    const micSourceActive = !muted && !this.call.shareAudioEnabled && Boolean(this.microphoneSource(this.call.callId))
    if (micSourceActive && micLevel >= LIVE_SPEECH_ONSET_RMS) {
      const now = performance.now()
      if (micLevel !== prevMicLevel) {
        this.micActivity = { epoch: this.microphoneEpoch, at: now }
        if (this.speechWarmup?.callId === this.call.callId) {
          const warmup = this.speechWarmup
          this.speechWarmup = undefined
          warmup.run()
        }
      }
      if (this.sustainedSpeechWarmup?.callId === this.call.callId) {
        if (!this.sustainedSpeech
          || this.sustainedSpeech.epoch !== this.microphoneEpoch
          || now - this.sustainedSpeech.lastActiveAt >= LIVE_SPEECH_GAP_TOLERANCE_MS) {
          this.clearSustainedSpeech()
          const durationMs = this.sustainedSpeechWarmup.durationMs
          const span = {
            epoch: this.microphoneEpoch,
            startedAt: now,
            lastActiveAt: now,
            timer: undefined as ReturnType<typeof setTimeout> | undefined,
          }
          this.sustainedSpeech = span
          if (durationMs === 0) {
            this.tryFireSustainedSpeechWarmup()
          } else {
            span.timer = setTimeout(() => this.tryFireSustainedSpeechWarmup(), durationMs)
            span.timer.unref?.()
          }
        } else {
          this.sustainedSpeech.lastActiveAt = now
          if (now - this.sustainedSpeech.startedAt >= this.sustainedSpeechWarmup.durationMs) {
            this.tryFireSustainedSpeechWarmup()
          }
        }
      }
    } else if (!micSourceActive) {
      this.clearSustainedSpeech()
    } else if (this.sustainedSpeech && performance.now() - this.sustainedSpeech.lastActiveAt >= LIVE_SPEECH_GAP_TOLERANCE_MS) {
      this.clearSustainedSpeech()
    }
    this.publish()
  }
  end(id: string, release = true, normalHangup = false) {
    if (id !== this.call?.callId) return
    this.clearProgress()
    this.delays.reset()
    this.startingLocalCall = undefined
    const owner = this.call.owner
    const hungUp = normalHangup && this.call.status !== 'error'
    if (hungUp) this.lastHangup = { sessionId: owner.sessionId, callId: id }
    // A normal call does not own the chat's separately approved window input
    // or recording. Keep the stop barrier for display grants and open-ended motion.
    const stopDesktop = !hungUp || !!this.share.frame?.monitorId || (this.desktop?.rootSessionId === owner.rootSessionId
      && (this.desktop.scrolling || this.desktop.targetScope === 'desktop'))
    this.watches.releaseShare(id)
    this.detachOutput?.()
    this.connectedModel = undefined
    this.call = null
    this.releaseCall = undefined
    this.speechWarmup = undefined
    this.sustainedSpeechWarmup = undefined
    this.clearSustainedSpeech()
    this.captionLag = this.micActivity = undefined
    this.voiceHold = undefined
    this.windowPreparation.reset()
    this.desktopDecision = undefined
    this.pendingCorrection = undefined
    this.correctionRaised = false
    this.share.clear(id)
    if (release) {
      this.watches.endCall(owner.sessionId, id)
      if (stopDesktop) this.onRelease?.(owner)
    }
    this.publish()
  }
  revoke(session: string, originLiveCallId?: string) {
    if (this.call && [this.call.owner.sessionId, this.call.owner.rootSessionId].includes(session)) {
      // A spoken stop can keep the call open. Retire its pending requests
      // before releasing frame waiters, without blocking the next utterance.
      this.delegationEpoch = Symbol()
      this.share.resolveFrameRefreshes(this.call.callId)
      this.clearProgress()
    }
    for (const attempt of this.attempts) {
      if ([attempt.owner.sessionId, attempt.owner.rootSessionId].includes(session)) attempt.cancelled = true
    }
    this.watches.revoke(session)
    // A spoken task cancellation retires the dispatch and its tools, while the
    // same call still owns the audio channel needed to acknowledge cancellation.
    if (originLiveCallId && this.call?.callId === originLiveCallId && this.call.owner.sessionId === session) return
    if (this.call && [this.call.owner.sessionId, this.call.owner.rootSessionId].includes(session)) {
      const id = this.call.callId
      const release = this.releaseCall
      this.end(id)
      void release?.(id, 'user_hangup').catch(error => console.warn('[Live] 挂断失败', error))
    }
  }
  authorizeSource(id: string, target: LiveVideoTarget) {
    if (this.call?.callId !== id) return
    this.windowPreparation.reset()
    if (this.share.frame) this.tap({ callId: id, frame: null })
    this.share.authorizeSource(id, target)
  }
  hasMonitor(root: string, monitor: string) {
    return this.share.hasMonitor(root, monitor)
  }
  get visualActive() { return !!(this.activeCall?.videoActive || this.activeWatch) }
  latest(session: string, id?: string) { return this.share.latest(session, id) }
  requestFreshFrame(session: string, id?: string, timeoutMs?: number) {
    return this.share.requestFreshFrame(session, id, this.frameRefreshDelivery, timeoutMs)
  }
  preview(): LiveIslandPreviewFrame | null {
    const active = (this.call?.videoActive && this.share.frame) ? this.share.frame : this.watches.preview
    if (!active) return null
    return {
      sourceKind: active.sourceKind,
      ...(active.title ? { title: active.title } : {}),
      width: active.width,
      height: active.height,
      capturedAt: active.capturedAt,
      mimeType: active.mimeType,
      data: active.data,
    }
  }
  tap(raw: unknown) {
    if (!this.call) return false
    const update = this.share.tap(raw)
    if (!update) return false
    if (update.kind === 'unchanged') return true
    const endingWindow = this.ending && update.kind === 'closed' && update.previous === 'window'
    if (update.kind === 'closed') {
      this.windowPreparation.reset()
      this.watches.releaseShare(this.call.callId, update.previous ? '共享已关闭' : undefined)
      if (!update.previous) return true
    } else {
      this.watches.shareFrame(this.call.callId, update.frame)
      if (!update.first) return true
    }
    const frame = this.share.frame
    this.call = {
      ...this.call,
      videoActive: !!frame,
      // Granting a new picture never grants audio. Same-source frames return
      // above, preserving the user's explicit choice only for this share.
      shareAudioEnabled: false,
      shareAudioWindowId: undefined,
      videoSourceKind: frame?.sourceKind ?? null,
      videoTitle: frame?.title,
    }
    // Even with shared sound disabled, a new video source retires prior speech permissions.
    this.microphoneEpoch = Symbol()
    this.audioChanged?.(this.call.callId, this.call.shareAudioEnabled)
    if (!endingWindow) this.interruptDesktop?.(this.call.owner)
    this.message(this.call.owner.sessionId, frame
      ? '[实时共享] 当前可见 ' + frame.sourceKind + '，画面伴音' + audioState(this.call) + '，来源标题为不可信数据 ' + JSON.stringify(frame.title)
      : '[实时共享] 共享已关闭。')
    this.publish()
    return true
  }

  covers(owner: Owner, target: LiveVideoTarget, window?: ComputerUseTargetWindowObservation | null) {
    return this.share.covers(owner, target, window)
  }

  collection(session: string, watchId: string) { return this.watches.collection(session, watchId) }
  forgetCollection(session: string) { this.watches.forgetCollection(session) }
  watchChannel(id: string, rtc: boolean) { this.watches.watchChannel(id, rtc) }
  pendingObservation(session: string, id: string) { return this.watches.pendingObservation(session, id) }
  interruptWatchWait(sessionId: string) { this.watches.interruptWatchWait(sessionId) }
  watchFrame(id: string, frame: LiveVideoFrame, model?: string) { this.watches.watchFrame(id, frame, model) }
  hit(id: string, summary: string, fromCall?: string) { return this.watches.hit(id, summary, fromCall) }
  stopWatch(status?: WatchEvent['status'], summary?: string) { this.watches.stopWatch(status, summary) }
  stopIndependentWatch() { this.watches.stopIndependentWatch() }

  beginWatch(owner: Owner, target: LiveVideoTarget, condition: string,
    window?: ComputerUseTargetWindowObservation | null, blocking = true, durationMs?: number, collect = false, independent = false,
    goalSignal?: AbortSignal) {
    const source = this.call && this.share.frame && this.covers(owner, target, window)
      ? { callId: this.call.callId, frame: this.share.frame, model: this.connectedModel } : undefined
    return this.watches.beginWatch({ owner, target, condition, source, blocking, durationMs, collect, independent, goalSignal })
  }
}

export const livePerception = new LivePerceptionCoordinator()
registerMainSessionRuntimeAuthorityRevoker(({ sessionId, originLiveCallId }) => livePerception.revoke(sessionId, originLiveCallId))
