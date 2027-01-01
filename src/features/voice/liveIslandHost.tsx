// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import { liveIslandScale } from '@shared/live/liveIslandState'
import {
  AlertCircle,
  Camera,
  ChevronDown,
  ChevronUp,
  Eye,
  MessageSquareText,
  Mic,
  MicOff,
  Monitor,
  Pause,
  PhoneOff,
  Play,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react'
import type {
  LiveIslandControlAction,
  LiveIslandPreviewFrame,
  LiveIslandSnapshot,
} from '@shared/live/liveIslandState'
import { I18nProvider } from '@/i18n/I18nProvider'
import { GroundcrawlMark } from '@/features/computer-use/GroundcrawlIcon'
import { LiveDelayHint } from './LiveDelayHint'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './LiveDynamicIsland.css'

const SAFE_AVATAR_DATA_URI_RE = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,/u

function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

type DesktopResult = 'completed' | 'failed'
type DisplayPhase = LiveIslandSnapshot['phase'] | DesktopResult | 'waiting' | 'observing'

function sharesDesktop({ call, desktopControl }: LiveIslandSnapshot) {
  return Boolean(call && desktopControl && (desktopControl.sessionId === call.owner.sessionId
    || (desktopControl.rootSessionId && desktopControl.rootSessionId === call.owner.sessionId)))
}

function hasDesktopSummary({ desktopControl, phase }: LiveIslandSnapshot) {
  return Boolean(desktopControl && (phase === 'working' || phase === 'paused'))
}

function displayPhase(snapshot: LiveIslandSnapshot, result: DesktopResult | null): DisplayPhase {
  const { phase, desktopControl, call } = snapshot
  if (phase === 'working' && !desktopControl?.waitingForInput) {
    if (desktopControl?.scrolling) return 'working'
    if (desktopControl?.waitingForScene) return 'observing'
  }
  if (phase === 'working' && desktopControl?.failed) return 'failed'
  if (result && call?.delegatedTaskStatus === result && (!desktopControl || sharesDesktop(snapshot))
    && (phase === 'working' || phase === 'listening' || phase === 'speaking' || phase === 'thinking')) return result
  if (phase !== 'working' || !desktopControl) return phase
  if (desktopControl.waitingForInput) return 'waiting'
  if (desktopControl.betweenSteps) return 'thinking'
  return desktopControl.observing ? 'observing' : 'working'
}

function resolvePhaseLabel(
  phase: DisplayPhase,
  call: LiveIslandSnapshot['call'],
  t: (key: string) => string,
): string {
  switch (phase) {
    case 'connecting':
      return call?.owner.actorKind === 'secretary' ? t('正在呼叫…') : t('正在连接…')
    case 'listening':
      return t('倾听中')
    case 'standby':
      return t('待机中')
    case 'speaking':
      return t('回应中')
    case 'thinking':
      return t('思考中')
    case 'working':
      return t('操作中')
    case 'observing':
      return t('观察中')
    case 'waiting':
      return t('等待你用完键鼠')
    case 'completed':
      return t('已完成')
    case 'failed':
      return t('操作未完成')
    case 'compacting':
      return t('正在压缩上下文')
    case 'watching':
      return t('盯屏中')
    case 'paused':
      return t('已暂停')
    case 'waiting_approval':
      return t('待批准')
    case 'waiting_question':
      return t('待确认')
    case 'error':
      return t('未接通')
    default:
      return ''
  }
}

function resolvePrimarySessionId(snapshot: LiveIslandSnapshot): string | null {
  if (hasDesktopSummary(snapshot) && !sharesDesktop(snapshot)) return snapshot.desktopControl?.sessionId ?? null
  return snapshot.call?.owner.sessionId
    ?? snapshot.desktopControl?.sessionId
    ?? snapshot.watch?.owner.sessionId
    ?? null
}

function resolveCompactSummary(
  snapshot: LiveIslandSnapshot,
  t: (key: string) => string,
): string {
  const { call, watch, desktopControl } = snapshot
  if (desktopControl && hasDesktopSummary(snapshot)) {
    const scopeLabel = desktopControl.targetScope === 'desktop'
      ? t('全局桌面')
      : (desktopControl.targetWindowTitle?.trim() || desktopControl.controllerLabel || t('桌面窗口'))
    const step = !desktopControl.scrolling && !desktopControl.waitingForScene
      && !desktopControl.waitingForInput && !desktopControl.betweenSteps && desktopControl.activeStepTitle?.trim()
    return step ? `${scopeLabel} · ${step}` : scopeLabel
  }
  if (call) {
    const ownerName = call.secretaryName?.trim() || call.owner.actorLabel?.trim()
    const timer = formatElapsed(call.elapsedSeconds)
    if (call.status === 'connecting') return ownerName || ''
    return ownerName ? `${ownerName} · ${timer}` : timer
  }
  if (watch) {
    return watch.targetTitle?.trim() || watch.owner.actorLabel || ''
  }
  return ''
}

function previewSource(snapshot?: LiveIslandSnapshot | null) {
  if (!snapshot?.hostVisible || !snapshot.expanded || snapshot.phase === 'idle') return
  const { call, watch } = snapshot
  if (call?.videoActive) return JSON.stringify([call.callId, call.videoSourceKind, call.videoTitle])
  if (watch) return 'watch:' + watch.watchId
}

function pollPreview(update: (frame: LiveIslandPreviewFrame | null) => void) {
  let cancelled = false
  let pending = false
  const load = () => {
    if (pending || cancelled) return
    pending = true
    void window.workbench?.getLiveIslandPreview?.()
      .then(frame => { if (!cancelled) update(frame) })
      .catch(() => {})
      .finally(() => { pending = false })
  }
  load()
  const timer = window.setInterval(load, 900)
  return () => {
    cancelled = true
    window.clearInterval(timer)
  }
}

export function LiveDynamicIslandView({
  initialSnapshot,
}: {
  readonly initialSnapshot?: LiveIslandSnapshot | null
}) {
  const t = usePrototypeText()
  const [snapshot, setSnapshot] = useState<LiveIslandSnapshot | null>(initialSnapshot ?? null)
  const [preview, setPreview] = useState<LiveIslandPreviewFrame | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const lastBoundsRef = useRef<string>('')
  const [desktopResult, setDesktopResult] = useState<DesktopResult | null>(null)

  useEffect(() => {
    if (initialSnapshot !== undefined) {
      setSnapshot(initialSnapshot)
    }
  }, [initialSnapshot])

  useEffect(() => {
    const wb = window.workbench
    let source = previewSource(initialSnapshot)
    let stopPreview = source ? pollPreview(setPreview) : undefined
    let desktopCall = initialSnapshot && sharesDesktop(initialSnapshot) ? initialSnapshot.call?.callId : undefined
    let resultCall: string | undefined
    let clearResult: ReturnType<typeof setTimeout> | undefined
    const accept = (next: LiveIslandSnapshot) => {
      // A share can close and reopen with the same title in one React batch.
      const nextSource = previewSource(next)
      if (source !== nextSource) {
        stopPreview?.()
        setPreview(null)
        source = nextSource
        stopPreview = source ? pollPreview(setPreview) : undefined
      }
      const { call } = next
      const status = call?.delegatedTaskStatus
      const terminal = status === 'completed' || status === 'failed'
      if (resultCall && (call?.callId !== resultCall || !terminal)) {
        clearTimeout(clearResult)
        setDesktopResult(null)
        resultCall = undefined
      }
      if (!call || call.callId !== desktopCall || status === 'idle' || status === 'cancelled') desktopCall = undefined
      if (call && sharesDesktop(next)
        && (status === 'working' || status === 'waiting_approval' || status === 'waiting_question')) {
        desktopCall = call.callId
      }
      if (call && desktopCall === call.callId && terminal) {
        desktopCall = undefined
        resultCall = call.callId
        setDesktopResult(status)
        clearResult = setTimeout(() => setDesktopResult(null), 1500)
      }
      setSnapshot(next)
    }
    let pendingInitial = initialSnapshot === undefined
    const off = wb?.onLiveIslandStateChanged?.(next => {
      pendingInitial = false
      accept(next)
    })
    if (pendingInitial) {
      void wb?.getLiveIslandState?.().then(next => { if (pendingInitial) accept(next) }).catch(() => {})
    }
    return () => {
      pendingInitial = false
      off?.()
      stopPreview?.()
      clearTimeout(clearResult)
    }
  }, [initialSnapshot])

  useLayoutEffect(() => {
    const node = stageRef.current
    if (!node || !snapshot || snapshot.phase === 'idle') return
    const report = () => {
      const rect = node.getBoundingClientRect()
      const width = Math.max(120, Math.ceil(rect.width || node.offsetWidth))
      const height = Math.max(44, Math.ceil(rect.height || node.offsetHeight))
      const key = `${width}x${height}`
      if (key === lastBoundsRef.current) return
      lastBoundsRef.current = key
      void window.workbench?.reportLiveIslandBounds?.({ width, height })
    }
    report()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(report)
    observer.observe(node)
    return () => observer.disconnect()
  }, [snapshot?.phase === 'idle', snapshot?.expanded, snapshot?.delayHint, snapshot?.islandArea?.width, snapshot?.islandArea?.height, !!snapshot, !!preview])

  if (!snapshot || snapshot.phase === 'idle') return null

  const { call, watch, desktopControl, expanded, phase, islandArea } = snapshot
  const scale = islandArea ? liveIslandScale(islandArea.width, islandArea.height) : 1.25
  const stageStyle = {
    zoom: scale,
    // Reserve a pixel for fractional zoom rounding, then subtract the pill, gap and insets.
    '--island-drawer-limit': islandArea ? Math.floor((islandArea.height - 1) / scale - 64 - (snapshot.delayHint ? 34 : 0)) + 'px' : undefined,
  } as CSSProperties
  const primarySessionId = resolvePrimarySessionId(snapshot)
  const visiblePhase = displayPhase(snapshot, desktopResult)
  const phaseLabel = visiblePhase === 'working' && desktopControl?.scrolling
    ? t(desktopControl.activeStepTitle || '正在滚动')
    : visiblePhase === 'observing' && desktopControl?.waitingForScene ? t('等待画面') : resolvePhaseLabel(visiblePhase, call, t)
  const summary = resolveCompactSummary(snapshot, t)
  const queuedCount = desktopControl?.queuedControllers?.length ?? 0
  const desktopStep = desktopControl?.status === 'paused' ? t('已暂停')
    : desktopControl?.failed ? t('操作未完成')
      : desktopControl?.waitingForInput ? t('等待你用完键鼠')
        : desktopControl?.betweenSteps ? t('思考中') : desktopControl?.activeStepTitle || t('执行中')
  const separateDesktop = hasDesktopSummary(snapshot) && !sharesDesktop(snapshot)
  const energy = !separateDesktop && call
    ? Math.max(0, Math.min(1, call.status === 'speaking' ? (call.speakerMuted ? 0 : call.outputLevel) : call.muted ? 0 : call.micLevel))
    : 0
  const safeAvatar = !separateDesktop && call?.secretaryAvatar && SAFE_AVATAR_DATA_URI_RE.test(call.secretaryAvatar)
    ? call.secretaryAvatar
    : null
  const hasDrawerContent = Boolean(call || watch || (desktopControl && queuedCount > 0))
  const showGroundcrawl = !safeAvatar && phase !== 'error' && (call || desktopControl)
  const muted = visiblePhase === 'listening' ? call?.muted : visiblePhase === 'speaking' && call?.speakerMuted
  const dispatch = (action: LiveIslandControlAction) => {
    void window.workbench?.controlLiveIsland?.(action)
  }

  return (
    <div ref={stageRef} className="hbs-top-island-stage" data-phase={phase} data-expanded={expanded ? 'true' : 'false'} style={stageStyle}>
      <div className="hbs-top-island-shell">
        <div className="hbs-top-island-pill hbs-island-glass" role="region" aria-label={t('实时状态灵动岛')}>
          {showGroundcrawl ? (
            <GroundcrawlMark phase={visiblePhase} energy={energy} muted={muted}
              voice={visiblePhase === 'working' && sharesDesktop(snapshot)} />
          ) : (
            <span className="hbs-top-island-orb" data-phase={phase}
              style={{ '--energy': energy.toFixed(3) } as CSSProperties} aria-hidden="true">
              {safeAvatar
                ? <img className="hbs-top-island-orb__avatar" src={safeAvatar} alt="" draggable={false} />
                : <span className="hbs-top-island-orb__core" />}
            </span>
          )}

          <button
            type="button"
            className="hbs-top-island-focus"
            data-hbs-tooltip={t('返回会话')}
            aria-label={summary ? `${phaseLabel} · ${summary}` : phaseLabel}
            onClick={() => {
              if (primarySessionId) dispatch({ type: 'focus-owner-session', sessionId: primarySessionId })
            }}
          >
            <span className="hbs-top-island-phase">{phaseLabel}</span>
            {summary && <span className="hbs-top-island-meta">{summary}</span>}
            {call?.videoActive && (
              <span className="hbs-top-island-badge" aria-label={t('实时画面共享中')}>
                {call.videoSourceKind === 'camera' ? <Camera size={11} /> : <Monitor size={11} />}
              </span>
            )}
            {queuedCount > 0 && (
              <span className="hbs-top-island-badge" data-tone="queue">
                +{queuedCount} {t('等待')}
              </span>
            )}
          </button>

          <div className="hbs-top-island-actions">
            {call && (
              <>
                <button
                  type="button"
                  className="hbs-top-island-btn"
                  aria-label={t('麦克风静音')}
                  data-hbs-tooltip={t('麦克风静音')}
                  aria-pressed={call.muted}
                  onClick={() => dispatch({ type: 'toggle-mic', callId: call.callId })}
                >
                  {call.muted ? <MicOff size={13} /> : <Mic size={13} />}
                </button>
                <button
                  type="button"
                  className="hbs-top-island-btn"
                  aria-label={expanded ? t('收起实时面板') : t('展开实时面板')}
                  data-hbs-tooltip={expanded ? t('收起实时面板') : t('展开实时面板')}
                  aria-expanded={expanded}
                  data-active={expanded || call.videoActive ? 'true' : undefined}
                  onClick={() => dispatch({ type: 'set-expanded', expanded: !expanded })}
                >
                  {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
                <button
                  type="button"
                  className="hbs-top-island-btn hbs-top-island-btn--stop"
                  aria-label={t('结束通话')}
                  data-hbs-tooltip={t('结束通话')}
                  onClick={() => dispatch({ type: 'hangup', callId: call.callId })}
                >
                  <PhoneOff size={13} />
                </button>
              </>
            )}

            {!call && desktopControl && desktopControl.sessionId && (
              <>
                <button
                  type="button"
                  className="hbs-top-island-btn"
                  aria-label={desktopControl.status === 'paused' ? t('继续桌面操控') : t('暂停桌面操控')}
                  data-hbs-tooltip={desktopControl.status === 'paused' ? t('继续桌面操控') : t('暂停桌面操控')}
                  onClick={() => dispatch({
                    type: desktopControl.status === 'paused' ? 'resume-desktop' : 'pause-desktop',
                    sessionId: desktopControl.sessionId!,
                  })}
                >
                  {desktopControl.status === 'paused' ? <Play size={12} /> : <Pause size={12} />}
                </button>
                {hasDrawerContent && (
                  <button
                    type="button"
                    className="hbs-top-island-btn"
                    aria-label={expanded ? t('收起实时面板') : t('展开实时面板')}
                    data-hbs-tooltip={expanded ? t('收起实时面板') : t('展开实时面板')}
                    aria-expanded={expanded}
                    onClick={() => dispatch({ type: 'set-expanded', expanded: !expanded })}
                  >
                    {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                )}
                <button
                  type="button"
                  className="hbs-top-island-btn hbs-top-island-btn--stop"
                  aria-label={t('结束操控桌面')}
                  data-hbs-tooltip={t('结束操控桌面')}
                  onClick={() => dispatch({ type: 'stop-desktop', sessionId: desktopControl.sessionId! })}
                >
                  <Square size={11} />
                </button>
              </>
            )}

            {!call && !desktopControl && watch && (
              <>
                <button
                  type="button"
                  className="hbs-top-island-btn"
                  aria-label={expanded ? t('收起实时面板') : t('展开实时面板')}
                  data-hbs-tooltip={expanded ? t('收起实时面板') : t('展开实时面板')}
                  aria-expanded={expanded}
                  onClick={() => dispatch({ type: 'set-expanded', expanded: !expanded })}
                >
                  {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
                <button
                  type="button"
                  className="hbs-top-island-btn hbs-top-island-btn--stop"
                  aria-label={t('停止盯屏')}
                  data-hbs-tooltip={t('停止盯屏')}
                  onClick={() => dispatch({ type: 'stop-watch', watchId: watch.watchId })}
                >
                  <Square size={11} />
                </button>
              </>
            )}
          </div>
        </div>

        {snapshot.delayHint && <LiveDelayHint hint={snapshot.delayHint} />}
        {expanded && (
          <div className="hbs-top-island-drawer hbs-island-glass" role="region" aria-label={t('实时详情面板')}>
            {(call?.videoActive || watch) && (
              <div
                className="hbs-top-island-preview"
                data-kind={preview?.sourceKind ?? call?.videoSourceKind ?? watch?.targetScope}
              >
                {preview ? (
                  <img
                    src={`data:${preview.mimeType};base64,${preview.data}`}
                    alt={t('实时画面预览')}
                    draggable={false}
                  />
                ) : (
                  <span className="hbs-top-island-preview__placeholder">
                    <Eye size={14} />
                    <span>{t('正在同步实时画面…')}</span>
                  </span>
                )}
                <div className="hbs-top-island-preview__bar">
                  <span className="hbs-top-island-preview__title">
                    {preview?.title || call?.videoTitle || watch?.targetTitle || t('实时画面')}
                  </span>
                  {call?.videoActive && (
                    <div className="hbs-top-island-preview__actions">
                      {call.videoSourceKind !== 'camera' && (
                        <button type="button" className="hbs-top-island-btn" aria-pressed={call.shareAudioEnabled}
                          onClick={() => dispatch({ type: 'toggle-share-audio', callId: call.callId })}>
                          {t(call.shareAudioEnabled ? '伴音开' : '伴音关')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="hbs-top-island-btn"
                        onClick={() => dispatch({ type: 'open-video-picker', callId: call.callId })}
                      >
                        {t('切换画面')}
                      </button>
                      <button
                        type="button"
                        className="hbs-top-island-btn hbs-top-island-btn--stop"
                        onClick={() => dispatch({ type: 'stop-video', callId: call.callId })}
                      >
                        {t('关闭画面')}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {call?.status === 'error' && (
              <div className="hbs-top-island-alert" role="alert">
                <p className="hbs-top-island-alert__msg">
                  <AlertCircle size={15} style={{ flex: 'none', marginTop: 1 }} />
                  <span>{call.errorMessage || t('语音连接失败，请检查网络与渠道设置。')}</span>
                </p>
                <div className="hbs-top-island-alert__actions">
                  <button
                    type="button"
                    className="hbs-top-island-btn"
                    data-active="true"
                    onClick={() => dispatch({
                      type: 'open-route',
                      route: call.settingsRoute || '/settings?section=voice',
                      hangupCallId: call.callId,
                    })}
                  >
                    {call.settingsLabel || t('前往语音设置')}
                  </button>
                </div>
              </div>
            )}

            {call && (
              <div className="hbs-top-island-row">
                <div className="hbs-top-island-row__info">
                  <span className="hbs-top-island-row__title">
                    {call.secretaryName || call.owner.actorLabel || t('实时语音通话')}
                  </span>
                  <span className="hbs-top-island-row__sub">
                    {call.videoActive
                      ? `${t('画面共享')} · ${call.videoTitle || call.videoSourceKind || ''}`
                      : `${t('语音通话')} · ${formatElapsed(call.elapsedSeconds)}`}
                  </span>
                </div>
                <div className="hbs-top-island-row__actions">
                  <button
                    type="button" className="hbs-top-island-btn"
                    title={call.textOnly ? t('当前连接仅支持文字回复') : t('标注回复')}
                    aria-label={t('标注回复')} aria-pressed={call.screenReply !== undefined}
                    disabled={call.textOnly || call.status === 'connecting' || call.status === 'error'}
                    onClick={() => dispatch({ type: 'toggle-screen-replies', callId: call.callId })}
                  >
                    <MessageSquareText size={13} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="hbs-top-island-btn"
                    aria-label={t('扬声器静音')}
                    aria-pressed={call.speakerMuted}
                    disabled={call.screenReply !== undefined}
                    onClick={() => dispatch({ type: 'toggle-speaker', callId: call.callId })}
                  >
                    {call.speakerMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                  </button>
                  {!call.videoActive && call.videoAvailable !== false && (
                    <button
                      type="button"
                      className="hbs-top-island-btn"
                      onClick={() => dispatch({ type: 'open-video-picker', callId: call.callId })}
                    >
                      <Monitor size={12} />
                      <span>{t('共享画面')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {watch && (
              <div className="hbs-top-island-row">
                <div className="hbs-top-island-row__info">
                  <span className="hbs-top-island-row__title">
                    {t('盯屏哨兵')} · {watch.targetTitle || watch.owner.actorLabel}
                  </span>
                  <span className="hbs-top-island-row__sub">{watch.conditionSummary}</span>
                </div>
                <div className="hbs-top-island-row__actions">
                  <button
                    type="button"
                    className="hbs-top-island-btn hbs-top-island-btn--stop"
                    onClick={() => dispatch({ type: 'stop-watch', watchId: watch.watchId })}
                  >
                    {t('停止盯屏')}
                  </button>
                </div>
              </div>
            )}

            {desktopControl && desktopControl.sessionId && (
              <div className="hbs-top-island-row">
                <div className="hbs-top-island-row__info">
                  <span className="hbs-top-island-row__title">
                    {desktopControl.targetScope === 'desktop'
                      ? t('全局桌面操控')
                      : (desktopControl.targetWindowTitle || t('桌面窗口操控'))}
                    {desktopControl.controllerLabel ? ` · ${desktopControl.controllerLabel}` : ''}
                  </span>
                  <span className="hbs-top-island-row__sub">
                    {queuedCount > 0
                      ? `${desktopStep} · ${t('等待中')}: ${desktopControl.queuedControllers!.map(q => q.label).join('、')}`
                      : desktopStep}
                  </span>
                </div>
                <div className="hbs-top-island-row__actions">
                  <button
                    type="button"
                    className="hbs-top-island-btn"
                    onClick={() => dispatch({
                      type: desktopControl.status === 'paused' ? 'resume-desktop' : 'pause-desktop',
                      sessionId: desktopControl.sessionId!,
                    })}
                  >
                    {desktopControl.status === 'paused' ? t('继续') : t('暂停')}
                  </button>
                  <button
                    type="button"
                    className="hbs-top-island-btn hbs-top-island-btn--stop"
                    onClick={() => dispatch({ type: 'stop-desktop', sessionId: desktopControl.sessionId! })}
                  >
                    {t('停止')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export function mountLiveIslandHost() {
  const rootEl = document.getElementById('root')!
  for (const node of [document.documentElement, document.body]) {
    node.style.margin = '0'
    node.style.background = 'transparent'
    node.style.overflow = 'hidden'
  }
  createRoot(rootEl).render(
    <I18nProvider>
      <LiveDynamicIslandView />
    </I18nProvider>,
  )
}
