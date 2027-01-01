// SPDX-License-Identifier: MPL-2.0
import { nativeImage, webContents } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import type { ComputerUseTargetWindowObservation } from '@shared/computer-use/computerUseState'
import type { LiveVideoFrame, LiveVideoTarget, LiveWatchPacket } from '@shared/live/liveIslandState'
import { encodeLiveJpeg } from '@shared/live/liveFrameScheduler'
import { LIVE_WATCH_FPS, type LiveVideoProfile } from '@shared/providers/capabilities/liveVideo'
import { liveVideoProfile } from '@shared/providers/capabilities/realtimeVoice'
import { getComputerUseService } from '../computer-use/computer-use-service'
import { ensureComputerUsePlugin, isComputerUsePluginReady, onComputerUsePluginInvalidated } from '../computer-use/computer-use-plugin'
import { ComputerUseSidecarClient } from '../computer-use/sidecar-client'
import { getSessionMetadata } from '../persistence/database/app-database'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { isAppShutdownCommitted } from '../config/app-shutdown-activity'
import { loadConfig } from '../config/config-store'
import { sessionModelScope } from '../providers/catalog/agent-model-routes'
import { isLocalModalityEndpoint } from '../tools/modality-provider-credentials'
import { connectElectronVoiceWebSocket } from './runtime-voice-service'
import { LiveVoiceSessionManager, resamplePcm16MonoBase64 } from './live-voice-session-service'
import { watchSampleRate } from './live-share-audio'
import { deliverWatchEvent, liveOwner } from './live-session-context-bridge'
import { livePerception, liveRecord } from './live-perception-coordinator'
import { watchInstruction, type WatchClipCapture, type WatchEvent } from './live-watch-state'

type Audio = 'none' | 'process' | 'system_exclude_hbs'
interface Result { ok: boolean; data: Record<string, unknown>; frame?: LiveVideoFrame; error?: string }
const LIVE_WATCH_RTC_TIMEOUT_MS = 12_000
const LIVE_WATCH_JPEG_QUALITY = 94
type Deliver = (packet: LiveWatchPacket) => void
let transport: { deliver: Deliver; connection: symbol } | undefined
let rtc: { id: string; media: LiveVoiceSessionManager; watchId: string; ready: () => void; deliver: Deliver } | undefined
const closing = new Set<Promise<void>>()

function stopRendererWatch(watchId: string) {
  if (livePerception.activeWatch?.watchId === watchId) livePerception.stopWatch('stopped', '观察所用的页面已关闭。')
}

/** A replacement document has no peer for the previous document's frame stream. */
export function invalidateLiveWatchRenderer(): void {
  if (transport) transport.connection = Symbol()
  if (rtc) stopRendererWatch(rtc.watchId)
}

export async function shutdownLiveWatches(): Promise<void> {
  livePerception.stopIndependentWatch()
  await Promise.all(closing)
}

export function installWatchTransport(deliver: Deliver) {
  if (transport) invalidateLiveWatchRenderer()
  const binding = { deliver, connection: Symbol() }
  transport = binding
  return () => {
    if (transport !== binding) return
    invalidateLiveWatchRenderer()
    transport = undefined
  }
}

export async function watchMedia(raw: unknown) {
  const active = rtc
  if (!active || !liveRecord(raw) || raw.callId !== active.id || livePerception.activeWatch?.watchId !== active.watchId) {
    throw new Error('watch_media_invalid')
  }
  const callId = active.id
  if (raw.type === 'offer' && typeof raw.sdp === 'string' && raw.sdp) {
    const answer = await active.media.handleMedia({ callId, type: 'offer', sdp: raw.sdp })
    if (rtc !== active) throw new Error('watch_media_invalid')
    return answer
  }
  if (raw.type === 'failed') {
    livePerception.stopWatch('failed', '实时视频连接失败')
    return {}
  }
  if (raw.type !== 'rtc' || !liveRecord(raw.event) || typeof raw.event.type !== 'string') throw new Error('watch_media_invalid')
  const event = raw.event
  if (event.type === 'error' || event.type === 'session.ended' || event.type === 'session.closed') {
    // Session close can carry the last cumulative usage statement. An old
    // peer must never retire the next watch, even if handling the receipt yields.
    try {
      if (event.type !== 'error') await active.media.handleMedia({ type: 'rtc', callId, event })
    } finally {
      if (rtc === active) {
        const code = liveRecord(event.error) ? event.error.code : undefined
        const detail = typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? ' / ' + code : ''
        livePerception.stopWatch('failed', '实时观察通道已断开（' + event.type + detail + '）')
      }
    }
    return {}
  }
  const response = await active.media.handleMedia({ type: 'rtc', callId, event })
  if (rtc !== active) throw new Error('watch_media_invalid')
  if (event.type === 'session.started') active.ready()
  return response
}

function connectWatchPeer(id: string, watchId: string, media: LiveVoiceSessionManager, signal: AbortSignal, deliver: Deliver) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (rtc === peer) livePerception.stopWatch('failed', '实时观察通道建连超时')
    }, LIVE_WATCH_RTC_TIMEOUT_MS)
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    const peer = { id, watchId, media, ready: done, deliver }
    rtc = peer
    try { deliver({ type: 'open', id }) } catch (error) {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      reject(error)
    }
  })
}

function readTarget(args: Record<string, unknown>): LiveVideoTarget {
  const { window_id: windowId, monitor_id: monitorId, tab_id: tabId } = args
  if ([windowId, monitorId, tabId].filter(x => x != null).length === 1) {
    if (typeof windowId === 'string') {
      if (process.platform === 'win32') {
        if (/^hwnd:0x[\da-f]+$/iu.test(windowId)) return { sourceKind: 'window', windowId: windowId.toLowerCase() }
      } else {
        const trimmed = windowId.trim()
        if (trimmed && !/[\r\n]/u.test(windowId) && !/[\s\p{Cc}]/u.test(trimmed)) {
          return { sourceKind: 'window', windowId: trimmed }
        }
      }
    }
    if (typeof monitorId === 'string' && monitorId.startsWith('monitor:')) return { sourceKind: 'screen', monitorId }
    if (typeof tabId === 'string' && tabId.trim()) return { sourceKind: 'tab', tabId }
  }
  throw new Error('live_watch_target_invalid')
}

async function captureTab(session: string, id: string, signal: AbortSignal) {
  const { getBrowserWorkbenchHost } = await import('../browser/browser-workbench-service')
  const host = getBrowserWorkbenchHost()
  const tab = host.liveVideoTab(session, id)
  if (tab) {
    const contents = webContents.fromFrame(tab.frame)
    if (!contents) throw new Error('live_watch_target_closed')
    const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true })
    if (host.liveVideoTab(session, id)?.frame !== tab.frame) throw new Error('live_watch_target_closed')
    return image
  }
  const { browserCompanion } = await import('../browser/companion/companion-service')
  const companion = browserCompanion()
  const target = companion.watchTarget(session, id)
  if (!target) throw new Error('live_watch_target_closed')
  const check = () => {
    signal.throwIfAborted()
    if (companion.watchTarget(session, id)?.profileId !== target.profileId) throw new Error('live_watch_target_closed')
  }
  const frame = await companion.activityFrame(target) ?? await companion.frame(target, check, signal)
  check()
  return nativeImage.createFromDataURL(frame.dataUrl)
}

async function capture(session: string, target: LiveVideoTarget, audio: Audio,
  sidecar: ComputerUseSidecarClient, signal: AbortSignal) {
  let image = target.tabId ? await captureTab(session, target.tabId, signal) : undefined
  let pcm: string | undefined
  let sampleRate = 16000
  if (!image || audio !== 'none') {
    const result = await sidecar.callTool('watch_sample', {
      window_id: target.windowId, monitor_id: target.monitorId, audio,
    }, { signal, showTargetBorder: false })
    const text = result.content.find(block => block.type === 'text')
    const data: unknown = text && JSON.parse(text.text)
    if (!liveRecord(data)) throw new Error('live_watch_capture_invalid')
    if (result.isError || data.status !== 'ok') throw new Error(String(data.error_code ?? 'live_watch_capture_failed'))
    if (typeof data.audio === 'string') { pcm = data.audio; sampleRate = watchSampleRate(data.sample_rate) }
    const pixels = result.content.find(block => block.type === 'image')
    if (pixels) image = nativeImage.createFromBuffer(Buffer.from(pixels.data, 'base64'))
  }
  if (!image || image.isEmpty()) throw new Error('live_watch_target_closed')
  const frame: LiveVideoFrame = { ...target, ...image.getSize(), capturedAt: Date.now(), mimeType: 'image/jpeg',
    data: image.toJPEG(LIVE_WATCH_JPEG_QUALITY).toString('base64') }
  return { frame, pcm, sampleRate }
}

// Keep the original for evidence and local inspection. Only resize the provider copy.
function watchJpeg(frame: LiveVideoFrame, profile: LiveVideoProfile) {
  const target = profile.jpeg?.retry?.base64Target
  if (frame.mimeType === 'image/jpeg' && Math.max(frame.width, frame.height) <= profile.longEdge
    && (target === undefined || frame.data.length <= target)) return frame.data
  const image = nativeImage.createFromBuffer(Buffer.from(frame.data, 'base64'))
  const size = image.getSize()
  if (image.isEmpty()) throw new Error('live_watch_capture_invalid')
  return encodeLiveJpeg(profile, size.width, size.height, (quality, width, height) => {
    const output = width === size.width && height === size.height ? image : image.resize({ width, height })
    return output.toJPEG(Math.round(quality * 100)).toString('base64')
  })
}

async function monitor(id: string, session: string, target: LiveVideoTarget, condition: string, audio: Audio, signal: AbortSignal,
  connection: symbol | undefined, sample?: WatchClipCapture, sourceCallId?: string) {
  const sidecar = new ComputerUseSidecarClient()
  const manager = new LiveVoiceSessionManager()
  let opening: ReturnType<LiveVoiceSessionManager['startSession']> | undefined
  const close = () => {
    if (rtc?.watchId === id) {
      const peer = rtc
      rtc = undefined
      try { peer.deliver({ id: peer.id, type: 'close' }) } catch { /* Workbench already closed. */ }
    }
    // shutdownAll aborts dialing. A transport that resolves concurrently is
    // flushed by startSession itself, so include that work in the host drain.
    const cleanup = Promise.allSettled([manager.shutdownAll(), sidecar.shutdown(), opening]).then(([voice, capture]) => {
      if (voice.status === 'rejected') console.warn('[LiveWatch] 关闭观察连接失败')
      if (capture.status === 'rejected') console.warn('[LiveWatch] 关闭观察采集失败')
    })
    closing.add(cleanup)
    void cleanup.then(() => closing.delete(cleanup))
  }
  signal.addEventListener('abort', close, { once: true })
  try {
    const config = loadConfig()
    const policy = sessionModelScope(config, getSessionMetadata(session) ?? {}).preference('live')
    if (policy.mode === 'off') throw new Error('live_voice_disabled')
    if (target.monitorId && !sourceCallId) {
      const share = await sidecar.callTool('window_manage', { op: 'share', source: 'monitor', monitor_id: target.monitorId }, { signal, showTargetBorder: false })
      signal.throwIfAborted()
      if (share.isError) throw new Error('ERR_SHARE_ENDED')
    }
    if (isAppShutdownCommitted()) throw new Error('host_shutting_down')
    opening = manager.startSession({ sessionId: session }, {
      configSnapshot: config,
      watch: { id, localOnly: policy.localOnly, instruction: watchInstruction(id, condition), hit: (key, summary) => livePerception.hit(key, summary) },
      connectWebSocket: (url, headers, observer) => {
        signal.throwIfAborted()
        if (policy.localOnly && !isLocalModalityEndpoint(String(url).replace(/^ws/u, 'http'))) throw new Error('local_only')
        return connectElectronVoiceWebSocket(url, headers, observer)
      },
      onEvent: event => {
        if (!signal.aborted && sample && audio !== 'none' && event.type === 'transcript' && event.role === 'user') {
          sample.recordTranscript(event.text, event.final, event.itemId)
        }
        if (!signal.aborted && event.type === 'status' && (event.endedAt !== undefined || event.status === 'error')) {
          livePerception.stopWatch('failed', event.detail ?? '实时连接已关闭')
        }
      },
    })
    const started = await opening
    opening = undefined
    if (signal.aborted) return
    if (isAppShutdownCommitted()) throw new Error('host_shutting_down')
    if (!started.ok || !started.callId) throw new Error(started.reasonCode ?? 'live_watch_unavailable')
    const callId = started.callId
    const profile = liveVideoProfile(started.provider ?? '', started.model ?? '')
    const interval = 1000 / Math.min(LIVE_WATCH_FPS, profile.maxFps)
    if (started.provider === 'openai') {
      // Only after routing do we know whether the old page was needed.
      if (connection !== transport?.connection) return stopRendererWatch(id)
      if (policy.localOnly || !transport) throw new Error(policy.localOnly ? 'local_only' : 'watch_media_unavailable')
      await connectWatchPeer(callId, id, manager, signal, transport.deliver)
      if (signal.aborted) return
    }
    livePerception.watchChannel(id, started.provider === 'openai')
    let lastFrame: LiveVideoFrame | undefined
    while (!signal.aborted) {
      const shared = sourceCallId && livePerception.latest(session, sourceCallId)
      if (sourceCallId && (!shared || shared.sourceKind !== target.sourceKind || shared.windowId !== target.windowId
        || shared.monitorId !== target.monitorId || shared.tabId !== target.tabId)) throw new Error('live_watch_source_changed')
      if (shared && shared.capturedAt === lastFrame?.capturedAt) {
        await delay(interval, undefined, { signal })
        continue
      }
      const { frame, pcm, sampleRate } = shared ? { frame: shared, pcm: undefined, sampleRate: 16000 }
        : await capture(session, target, audio, sidecar, signal)
      signal.throwIfAborted()
      lastFrame = frame
      livePerception.watchFrame(id, frame, started.model)
      sample?.recordFrame(!!pcm)
      if (started.provider === 'openai') {
        if (rtc?.watchId !== id) throw new Error('watch_media_unavailable')
        rtc.deliver({ id: callId, type: 'frame', data: frame.data, ...(pcm ? { pcm, sampleRate } : {}) })
      } else {
        const data = watchJpeg(frame, profile)
        const reply = await manager.handleMedia({ callId, type: 'frame', data })
        signal.throwIfAborted()
        if (reply.frameRetryMs !== undefined) lastFrame = undefined
        if (pcm) manager.sendAudioChunk({ callId, pcmBase64: resamplePcm16MonoBase64(pcm, sampleRate, 16000), sampleRate: 16000 })
      }
      await delay(interval, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) {
      const detail = error instanceof Error ? error.message : String(error)
      livePerception.stopWatch(['ERR_WINDOW_NOT_FOUND', 'ERR_SHARE_ENDED', 'live_watch_target_closed'].includes(detail) ? 'closed' : 'failed', detail)
    }
  } finally { signal.removeEventListener('abort', close) }
}

// Compute ages when the caller actually consumes a result, including
// delayed reads after a Goal continuation. Receipt time is not capture time.
function observationTiming(reportedAt: number | undefined, frame: LiveVideoFrame | undefined) {
  const readAt = Date.now()
  return {
    readAt,
    ...(reportedAt !== undefined && { reportAgeMs: Math.max(0, readAt - reportedAt) }),
    ...(frame && { frameAgeMs: Math.max(0, readAt - frame.capturedAt) }),
  }
}

function watchReceipt(watch_id: string, result: WatchEvent, includeFrame: boolean, startedAt: number, sample?: WatchClipCapture): Result {
  const { frame, ...event } = result
  const evidence = sample?.take(event.status)
  return {
    ok: event.status !== 'failed',
    data: { watch_id, ...event, ...evidence, startedAt, ...observationTiming(event.reportedAt, frame), reported: event.reportedAt !== undefined,
      ...(event.status === 'observed' && event.reportedAt === undefined && { reasonCode: 'live_watch_no_report' }),
      ...(frame && { capturedAt: frame.capturedAt, source: frame.sourceKind, width: frame.width, height: frame.height,
        frameIncluded: includeFrame }) },
    ...(event.status === 'failed' && { error: event.summary }), ...(includeFrame && frame && { frame }),
  }
}

async function readObservation(session: string, id: string, wait: boolean, includeFrame: boolean, after: number, signal?: AbortSignal): Promise<Result> {
  const entry = livePerception.collection(session, id)
  if (!entry) throw new Error('live_watch_result_unavailable')
  let event = entry.event
  if (!event && !wait) {
    const active = livePerception.pendingObservation(session, id)
    if (!active) throw new Error('live_watch_result_unavailable')
    const { frame, reports, reportTimes, ...info } = active
    return { ok: true, data: { watch_id: id, status: 'watching', ...info, report_count: reports.length,
      reports: reports.slice(after), reportTimes: reportTimes.slice(after), ...observationTiming(info.reportedAt, frame), reported: reports.length > 0,
      ...(reports.length && after >= reports.length ? { reportStatus: 'no_new_reports' } : {}),
      ...(!reports.length && { reportStatus: info.rejectedReports ? 'rejected'
        : info.reportChannel === 'client_delegation' ? 'client_delegation_has_no_summary' : 'awaiting_report' }),
      ...(frame && { capturedAt: frame.capturedAt, frameIncluded: includeFrame }) },
      ...(frame && includeFrame && { frame }) }
  }
  if (!event) {
    // Cancelling a reader does not grant it ownership of the underlying watch.
    let rejectWait!: (reason: unknown) => void
    const interrupted = new Promise<never>((_, reject) => { rejectWait = reject })
    const cancel = () => rejectWait(signal?.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    try { event = await Promise.race([entry.result, interrupted]) }
    finally { signal?.removeEventListener('abort', cancel) }
  }
  signal?.throwIfAborted()
  if (livePerception.collection(session, id) !== entry) throw new Error('live_watch_result_unavailable')
  const result = watchReceipt(id, event, includeFrame, entry.projection.startedAt, entry.capture)
  if (event.reports) {
    if (event.reports.length && after >= event.reports.length) result.data.reportStatus = 'no_new_reports'
    result.data.report_count = event.reports.length
    result.data.reports = event.reports.slice(after)
    result.data.reportTimes = event.reportTimes?.slice(after) ?? []
  }
  return result
}

export async function executeLiveWatch(session: string, raw: unknown, signal: AbortSignal | undefined,
  approve: (window: ComputerUseTargetWindowObservation | null, audio: Audio) => Promise<void>, goalSignal?: AbortSignal): Promise<Result> {
  signal?.throwIfAborted()
  if (!liveRecord(raw)) throw new Error('live_watch_invalid')
  if (raw.include_frame !== undefined && typeof raw.include_frame !== 'boolean'
    || raw.wait !== undefined && typeof raw.wait !== 'boolean'
    || raw.delivery !== undefined && (raw.action !== 'start' || raw.delivery !== 'collect' && raw.delivery !== 'notify' || raw.wait === true)) {
    throw new Error('live_watch_invalid')
  }
  if (raw.observer !== undefined && (raw.action !== 'start' || raw.observer !== 'routed' && raw.observer !== 'auto')
    || raw.after_report !== undefined && (raw.action !== 'read' || typeof raw.after_report !== 'number'
      || !Number.isSafeInteger(raw.after_report) || raw.after_report < 0)) throw new Error('live_watch_invalid')
  if (raw.action === 'read') {
    if (typeof raw.watch_id !== 'string' || !raw.watch_id) throw new Error('live_watch_result_unavailable')
    return readObservation(session, raw.watch_id, raw.wait === true, raw.include_frame === true, Number(raw.after_report ?? 0), signal)
  }
  if (raw.action === 'status' || raw.action === 'stop') {
    const watch = livePerception.activeWatch
    const own = watch?.owner.sessionId === session
    if (raw.action === 'stop') {
      if (raw.watch_id !== undefined && (typeof raw.watch_id !== 'string'
        || (!livePerception.collection(session, raw.watch_id) && (!own || raw.watch_id !== watch.watchId)))) {
        throw new Error('live_watch_result_unavailable')
      }
      if (own) livePerception.stopWatch()
      else livePerception.forgetCollection(session)
    }
    return { ok: true, data: own && raw.action === 'status' ? { status: 'watching', watch_id: watch.watchId, ...watch } : { status: 'idle' } }
  }
  if (raw.action !== 'start' || typeof raw.condition !== 'string' || !raw.condition.trim()
    || raw.wait != null && typeof raw.wait !== 'boolean') throw new Error('live_watch_invalid')
  const clip = raw.mode === 'observe_clip'
  if (raw.mode !== undefined && !clip && raw.mode !== 'watch_condition') throw new Error('live_watch_mode_invalid')
  const seconds = raw.duration_seconds
  const collect = raw.delivery === 'collect'
  const background = raw.wait === false || raw.delivery !== undefined
  if (collect && raw.include_frame === true) throw new Error('live_watch_frame_on_read')
  if (clip && background && !collect) throw new Error('live_watch_clip_requires_wait')
  if (clip ? (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0
    || !Number.isSafeInteger(seconds * 1000)) : seconds !== undefined) throw new Error('live_watch_duration_invalid')
  const durationMs = clip && typeof seconds === 'number' ? seconds * 1000 : undefined
  const condition = clip ? '限时观察期间，发现与以下目标相关的内容时报告视听摘要，仅引用实际听到或看到的信息。' + raw.condition : raw.condition
  const target = readTarget(raw)
  if (isAppShutdownCommitted()) throw new Error('host_shutting_down')
  const connection = transport?.connection
  const audio = raw.audio ?? 'none'
  if ((audio !== 'none' && audio !== 'process' && audio !== 'system_exclude_hbs') || audio === 'process' && !target.windowId) throw new Error('live_watch_audio_invalid')
  const owner = liveOwner(session)
  const generation = getMainSessionRuntimeAuthorityGeneration(session)
  const rootGeneration = getMainSessionRuntimeAuthorityGeneration(owner.rootSessionId)
  const currentAuthority = () => generation === getMainSessionRuntimeAuthorityGeneration(session)
    && rootGeneration === getMainSessionRuntimeAuthorityGeneration(owner.rootSessionId)
  const service = getComputerUseService()
  let cached = service.getCachedWindow(target.monitorId ?? target.windowId)
  const current = livePerception.activeWatch
  if (current) return { ok: false, data: { reasonCode: 'live_watch_lease_busy', activeOwner: current.owner },
    error: 'live_watch_lease_busy，请改用 observe 或稍后重试。' }
  if (target.monitorId && !service.ownsMonitor(owner.rootSessionId, target.monitorId)) throw new Error('live_watch_monitor_not_shared')
  const call = livePerception.activeCall
  if (target.windowId && call?.owner.rootSessionId === owner.rootSessionId && call.videoSourceKind === 'screen'
    && !cached?.visibleMonitorId && !cached?.isHostWorkbench) {
    cached = await service.resolveWatchWindow(target.windowId, signal)
    signal?.throwIfAborted()
  }
  const needsCapture = !livePerception.covers(owner, target, cached)
  const needsDesktopPlugin = (needsCapture && target.sourceKind !== 'tab') || audio !== 'none'
  if (needsDesktopPlugin) {
    if (process.platform !== 'win32' || !await ensureComputerUsePlugin('observe')) throw new Error('live_watch_desktop_unavailable')
  }
  await approve(target.monitorId && audio !== 'system_exclude_hbs' ? null : cached, audio)
  signal?.throwIfAborted()
  if (isAppShutdownCommitted()) throw new Error('host_shutting_down')
  if (!currentAuthority()) throw new Error('live_watch_revoked')
  if (needsDesktopPlugin && !isComputerUsePluginReady('observe')) throw new Error('live_watch_desktop_unavailable')
  if (target.monitorId && !service.ownsMonitor(owner.rootSessionId, target.monitorId)) throw new Error('live_watch_monitor_not_shared')
  if (needsCapture === livePerception.covers(owner, target, cached)
    || (!needsCapture && livePerception.activeCall?.callId !== call?.callId)) throw new Error('live_watch_source_changed')
  if (!needsCapture && audio !== 'none' && !livePerception.activeCall?.shareAudioEnabled) {
    return { ok: false, data: { reasonCode: 'live_share_audio_disabled' }, error: '请先在通话中打开画面伴音。' }
  }
  // Never expand a window request to a whole monitor or transfer call audio
  // to another channel. Sharing continues to own and revoke the source.
  const routed = raw.observer === 'routed'
  if (routed && !needsCapture) {
    const source = call && livePerception.latest(session, call.callId)
    if (!source || audio !== 'none' || source.sourceKind !== target.sourceKind
      || target.windowId !== source.windowId || target.tabId !== source.tabId || target.monitorId !== source.monitorId) {
      throw new Error('live_watch_exact_silent_share_required')
    }
  }
  goalSignal?.throwIfAborted()
  const lease = livePerception.beginWatch(owner, { ...target, ...(cached?.title ? { title: cached.title } : {}) }, condition, cached, !background, durationMs, collect, routed, background ? goalSignal : undefined)
  if (!lease.ok) return { ok: false, data: { ...lease }, error: 'live_watch_lease_busy，请改用 observe 或稍后重试。' }
  const { watchId, reusedCallId } = lease.projection
  if (needsDesktopPlugin && !reusedCallId && !lease.signal.aborted) {
    // The observer has a separate sidecar. Losing the desktop plugin must
    // release this lease without cancelling shared calls or silent tab capture.
    const detach = onComputerUsePluginInvalidated(() => {
      if (livePerception.activeWatch?.watchId === watchId) livePerception.stopWatch('stopped', '桌面控制插件已失效，观察已停止。')
    })
    lease.signal.addEventListener('abort', detach, { once: true })
  }
  if (lease.routed && !lease.signal.aborted) void monitor(watchId, session, target, condition, audio, lease.signal, connection, lease.capture, reusedCallId)
  const includeFrame = raw.include_frame === true || (raw.include_frame === undefined && raw.delivery === undefined)
  if (background) {
    if (!collect) void lease.result.then(event => {
      if (event.status !== 'triggered' || goalSignal?.aborted || !currentAuthority()) return
      deliverWatchEvent(session, event, includeFrame)
    }).catch(error => console.warn('[LiveWatch] 事件投递失败', error))
    const channel = collect && livePerception.pendingObservation(session, watchId)?.reportChannel
    return { ok: true, data: { watch_id: watchId, status: 'watching', observer: lease.routed ? 'routed' : 'call',
      ...(channel && { reportChannel: channel }) } }
  }
  const stop = () => { if (livePerception.activeWatch?.watchId === watchId) livePerception.stopWatch() }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    return watchReceipt(watchId, await lease.result, includeFrame, lease.projection.startedAt, lease.capture)
  } finally { signal?.removeEventListener('abort', stop) }
}
