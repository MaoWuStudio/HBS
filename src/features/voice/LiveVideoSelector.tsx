// SPDX-License-Identifier: MPL-2.0
import { matchLiveVideoSource } from '@shared/live/liveIslandState'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import type { LiveVideoSource } from '@shared/contracts/voiceRouting'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { hasLiveVideoTrack } from './liveVideoSession'
import {
  dismissLiveVideoRequest,
  listLiveVideoSourceChoices,
  selectLiveVideoSource,
  type LiveVoiceRuntimeSnapshot,
} from './liveVoiceController'
import { getVoicePersonalPreferences, publishVoicePersonalPreferences } from './voicePersonalPreferences'

interface LiveVideoErrorState {
  readonly message: string
  readonly media?: 'camera' | 'screen'
  readonly retrySource?: LiveVideoSource
}

function isPermissionError(err: unknown): boolean {
  const message = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '')
  return /NotAllowedError|PermissionDeniedError/u.test(message)
}

function describeLiveVideoError(err: unknown, text: (key: string) => string): string {
  const message = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '')
  if (message.includes('live_video_model_unavailable')) {
    return text('当前通话模型或渠道未启用支持实时画面的模型，请在「模型与渠道」中开启支持画面的 Live 模型。')
  }
  if (message.includes('live_video_credentials_unavailable')) {
    return text('当前通道缺少可用于实时画面的凭据或实时端点，请检查渠道密钥配置。')
  }
  if (message.includes('live_video_session_unavailable')) {
    return text('当前语音通话已断开或未就绪，请重新开始通话后再共享画面。')
  }
  if (message.includes('live_source_requires_user_activation')) {
    return text('请直接点击画面共享按钮触发授权。')
  }
  if (isPermissionError(err)) {
    return text('系统或应用未授予摄像头或屏幕采集权限，请检查系统隐私权限后重试。')
  }
  if (/NotFoundError|DevicesNotFoundError/u.test(message)) {
    return text('未找到可用的摄像头或画面源。')
  }
  if (/NotReadableError/u.test(message)) {
    return text('所选摄像头或画面源正被其他应用占用，请关闭占用后重试。')
  }
  if (/live_rtc_failed|live_offer_invalid|live_answer_invalid/u.test(message)) {
    return text('实时视频通道建立失败，请检查网络连接或稍后重试。')
  }
  return text('画面共享失败，请检查设备权限或通话模型。')
}

export function LiveVideoSelector({ snapshot, hidePip, autoOpenNonce, renderControls }: {
  snapshot: LiveVoiceRuntimeSnapshot
  compact?: boolean
  hidePip?: boolean
  autoOpenNonce?: number
  renderControls?: (video: ReactNode, sharedAudio: ReactNode) => ReactNode
}) {
  const text = usePrototypeText()
  const [choices, setChoices] = useState<LiveVideoSource[]>()
  const [pendingConsent, setPendingConsent] = useState<{ source: LiveVideoSource; osDenied: boolean; voice?: boolean } | null>(null)
  const [preview, setPreview] = useState(true)
  const [errorState, setErrorState] = useState<LiveVideoErrorState | null>(null)
  const [busy, setBusy] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const previewVideoRef = useRef<HTMLVideoElement>(null)
  const videoRequest = snapshot.voiceVideoRequest
  const approvedCallIdRef = useRef<string | null>(null)
  const callId = snapshot.videoAvailable === false || snapshot.provider === 'meta_muse'
    || snapshot.status === 'ended' || snapshot.status === 'error' ? null : snapshot.callId
  const currentCall = useRef(callId)
  useLayoutEffect(() => {
    currentCall.current = callId
    setErrorState(null)
    return () => { currentCall.current = null }
  }, [callId])
  const videoStream = hasLiveVideoTrack(snapshot.videoStream) ? snapshot.videoStream : null
  const videoSource = videoStream ? snapshot.videoSource : null
  const dismissRequest = () => { if (callId) dismissLiveVideoRequest(callId, autoOpenNonce) }
  const showPip = Boolean(videoStream && (snapshot.videoFrameState !== 'capturing' || videoSource?.kind === 'camera') && videoSource?.kind !== 'screen'
    && preview && !choices && !pendingConsent && !hidePip)
  useEffect(() => {
    if (!choices && !pendingConsent && !errorState) return
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) {
        dismissRequest()
        setChoices(undefined)
        setPendingConsent(null)
        setErrorState(null)
      }
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [choices, pendingConsent, errorState, callId, autoOpenNonce])
  const fetchChoices = async (): Promise<LiveVideoSource[] | undefined> => {
    if (!callId || !window.workbench?.liveVideoSources) return undefined
    setErrorState(null)
    try {
      const list = await listLiveVideoSourceChoices(callId, text)
      return currentCall.current === callId ? list : undefined
    } catch (err) {
      if (currentCall.current === callId) setErrorState({ message: describeLiveVideoError(err, text) })
      return undefined
    }
  }
  const loadChoices = async () => {
    setPendingConsent(null)
    const next = await fetchChoices()
    if (next) setChoices(next)
  }
  useEffect(() => {
    if (!autoOpenNonce) {
      setBusy(false)
      setPendingConsent(null)
      setChoices(undefined)
      return
    }
    if (!callId || !window.workbench?.liveVideoSources) return
    let cancelled = false
    setBusy(false)
    setChoices(undefined)
    setPendingConsent(null)
    void fetchChoices().then(async list => {
      if (cancelled || !list) return
      const source = videoRequest?.callId === callId && matchLiveVideoSource(videoRequest.request, list)
      if (!source) { setChoices(list); return }
      if (videoRequest?.voiceToken) {
        setBusy(true)
        try {
          await selectLiveVideoSource(source, videoRequest.voiceToken)
          if (!cancelled) dismissRequest()
          return
        } catch {
          // Permission or transient activation required. Keep the call open for a trusted click.
        } finally {
          if (!cancelled) setBusy(false)
        }
      }
      if (!cancelled) setPendingConsent({ source, osDenied: false, voice: true })
    })
    return () => { cancelled = true }
  }, [autoOpenNonce, callId, videoRequest])
  useLayoutEffect(() => {
    const element = previewVideoRef.current
    if (!element || !showPip || !videoStream) return
    if (element.srcObject !== videoStream) {
      element.srcObject = videoStream
    }
  }, [showPip, videoStream])
  if (!callId || !window.workbench?.liveVideoSources) return renderControls?.(null, null) ?? null
  const executeSelectSource = (source: LiveVideoSource | null) => {
    if (currentCall.current !== callId) return
    dismissRequest()
    setChoices(undefined)
    setPendingConsent(null)
    setErrorState(null)
    setPreview(true)
    setBusy(!!source)
    void selectLiveVideoSource(source)
      .catch(err => currentCall.current === callId && setErrorState({
        message: describeLiveVideoError(err, text),
        media: source && isPermissionError(err) ? (source.kind === 'camera' ? 'camera' : 'screen') : undefined,
        retrySource: source ?? undefined,
      }))
      .finally(() => { if (currentCall.current === callId) setBusy(false) })
  }
  const requestSelectSource = async (source: LiveVideoSource | null) => {
    if (!source) {
      executeSelectSource(null)
      return
    }
    const permissionsApi = window.workbench?.voiceMediaPermissions
    if (typeof permissionsApi !== 'function') {
      executeSelectSource(source)
      return
    }
    const policy = getVoicePersonalPreferences().videoSharePolicy
    const needsPrompt = policy === 'always_ask'
      || (policy === 'ask_per_call' && approvedCallIdRef.current !== callId)
    if (!needsPrompt) {
      executeSelectSource(source)
      return
    }
    setChoices(undefined)
    setErrorState(null)
    const status = await permissionsApi({ action: 'status' }).catch(() => null)
    if (currentCall.current !== callId) return
    const mediaKind = source.kind === 'camera' ? 'camera' : 'screen'
    const osDenied = Boolean(status && (status[mediaKind] === 'denied' || status[mediaKind] === 'restricted'))
    setPendingConsent({ source, osDenied })
  }
  const approveConsent = (alwaysAllow: boolean) => {
    if (!pendingConsent) return
    const target = pendingConsent.source
    if (!pendingConsent.voice) approvedCallIdRef.current = callId
    if (alwaysAllow) {
      publishVoicePersonalPreferences({ videoSharePolicy: 'always_allow' })
      void window.workbench?.setModalitySettings?.({ voice: { live: { videoSharePolicy: 'always_allow' } } }).catch(() => {})
    }
    executeSelectSource(target)
  }
  const handlePrimaryClick = async () => {
    if (videoSource) {
      executeSelectSource(null)
      return
    }
    if (pendingConsent) {
      dismissRequest()
      setPendingConsent(null)
      return
    }
    if (choices) {
      setChoices(undefined)
      return
    }
    const next = await fetchChoices()
    if (!next) return
    const primaryScreen = next.find(item => item.kind === 'screen' && item.primary)
      ?? next.find(item => item.kind === 'screen')
    if (primaryScreen) {
      await requestSelectSource(primaryScreen)
      return
    }
    setChoices(next)
  }
  const toggleMenu = async () => {
    setPendingConsent(null)
    if (choices) {
      setChoices(undefined)
      return
    }
    await loadChoices()
  }
  const sourceLabel = (source: LiveVideoSource) => {
    if (source.kind === 'screen') return text('整个桌面')
    if (source.kind === 'camera') return text('摄像头')
    if (source.kind === 'browser') return text('当前受控标签页')
    return text('桌面窗口')
  }
  const openSystemSettings = (media: 'camera' | 'screen') => {
    void window.workbench?.voiceMediaPermissions?.({ action: 'open-system-settings', media }).catch(() => {})
  }
  const canShareAudio = videoSource && videoSource.kind !== 'camera'
  const videoHint = videoSource ? snapshot.videoFrameState === 'capturing' ? text('正在等待首帧')
    : snapshot.videoFrameState === 'sending' ? text('正在发送画面') : text('已获取画面') : ''
  const noTabAudio = videoSource?.kind === 'browser' && !videoStream?.getAudioTracks?.().some(track => track.readyState !== 'ended')
  const audioEnabled = !!canShareAudio && snapshot.shareAudioEnabled
  const audioHint = !canShareAudio ? text('共享屏幕、窗口或标签页后可开启伴音')
    : audioEnabled ? text('关闭画面伴音')
      : noTabAudio ? text('此标签页没有可共享的音轨')
        : videoSource.kind === 'screen' && !snapshot.shareAudioWindowId
          ? `${text('开启画面伴音')} · ${text('系统伴音（排除本应用）')}`
          : text('开启画面伴音')
  const sharedAudio = (
    <button type="button" className="hbs-live-icon-btn hbs-live-share-audio-btn"
      aria-label={text('画面伴音')} aria-pressed={audioEnabled} data-hbs-tooltip={audioHint}
      disabled={!canShareAudio || busy || snapshot.closingByAssistant || (!audioEnabled && noTabAudio)
        || snapshot.status === 'error' || snapshot.status === 'ended' || snapshot.status === 'connecting'}
      onClick={() => void window.workbench.controlLiveIsland({ type: 'toggle-share-audio', callId })}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2" y="3" width="20" height="14" rx="2.5" />
        <path d="M12 17v4M8 21h8M6 10h2l2-4 3 8 2-4h3" />
      </svg>
    </button>
  )
  const video = <div className="hbs-live-video" ref={root} onKeyDown={event => {
    if (event.key === 'Escape') {
      dismissRequest()
      setChoices(undefined)
      setPendingConsent(null)
      setErrorState(null)
    }
  }}>
    <div className="hbs-live-video-split">
      <button type="button" className="hbs-live-icon-btn" aria-label={text('实时画面源')}
        aria-pressed={!!videoSource} disabled={snapshot.closingByAssistant || busy}
        aria-description={videoHint || undefined}
        data-hbs-tooltip={videoSource ? videoHint + ' · ' + text('停止共享画面') : text('共享整个桌面')}
        onClick={() => void handlePrimaryClick()}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <rect x="2" y="5" width="14" height="14" rx="3" /><path d="M16 10l6-4v12l-6-4" />
        </svg>
      </button>
      <button type="button" className="hbs-live-video-chevron" aria-label={text('选择画面源')} aria-expanded={!!choices || !!pendingConsent}
        disabled={snapshot.closingByAssistant || busy} data-hbs-tooltip={text('选择画面源')}
        onClick={() => void toggleMenu()}>
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4.5 6.5L8 10l3.5-3.5" />
        </svg>
      </button>
    </div>
    {!renderControls && canShareAudio && sharedAudio}
    {videoSource && videoSource.kind !== 'screen' && !hidePip && <button type="button"
      className="hbs-live-icon-btn hbs-live-preview-btn" aria-pressed={preview}
      aria-label={text('画面预览')} data-hbs-tooltip={text(preview ? '隐藏画面预览' : '显示画面预览')}
      onClick={() => setPreview(!preview)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <rect x="2" y="4" width="20" height="16" rx="3" /><rect x="11" y="11" width="8" height="6" rx="1" fill="currentColor" />
      </svg>
    </button>}
    {choices && <div className="hbs-live-video-options">
      <button type="button" onClick={() => executeSelectSource(null)}>{text('关闭画面')}</button>
      {videoSource?.kind === 'screen' && callId && (
        <ThemedSelect aria-label={text('画面伴音来源')} value={snapshot.shareAudioWindowId ?? ''} onChange={event => {
          void window.workbench.controlLiveIsland({ type: 'set-share-audio', callId, enabled: snapshot.shareAudioEnabled,
            windowId: event.currentTarget.value || null })
        }}>
          <option value="">{text('系统伴音（排除本应用）')}</option>
          {choices.filter(choice => choice.kind === 'window' && /^window:[0-9]+:/u.test(choice.id)).map(choice =>
            <option key={choice.id} value={'hwnd:0x' + BigInt(choice.id.split(':')[1]!).toString(16)}>{text('仅听')} · {choice.name}</option>)}
        </ThemedSelect>
      )}
      {!choices.some(choice => choice.kind === 'camera') && <span style={{ padding: 8, color: 'var(--text-tertiary)' }}>{text('未检测到摄像头')}</span>}
      {choices.map(source => <button key={source.kind + source.id} type="button" disabled={busy} onClick={() => void requestSelectSource(source)}>
        {sourceLabel(source)} · {source.name}
      </button>)}
    </div>}
    {pendingConsent && <div role="dialog" aria-label={text('实时画面共享授权')} className="hbs-live-video-consent">
      <div className="hbs-live-video-consent__title">{text('允许共享实时画面？')}</div>
      <div className="hbs-live-video-consent__target">{sourceLabel(pendingConsent.source)} · {pendingConsent.source.name}</div>
      <div className="hbs-live-video-consent__note">
        {pendingConsent.osDenied
          ? text('检测到系统隐私权限可能已关闭，可先打开系统设置开启后再允许共享。')
          : pendingConsent.source.kind === 'camera' ? text('仅在当前通话期间传输画面，随时可点击按钮一键停止。')
            : text('默认只共享画面。需要分享声音时，请手动开启「画面伴音」。')}
      </div>
      <div className="hbs-live-video-consent__actions">
        <button type="button" className="hbs-live-video-consent__btn" data-primary="true" disabled={busy} onClick={() => approveConsent(false)}>
          {text('允许本次')}
        </button>
        {!pendingConsent.voice && <button type="button" className="hbs-live-video-consent__btn" disabled={busy} onClick={() => approveConsent(true)}>
          {text('始终允许')}
        </button>}
        {pendingConsent.osDenied && (
          <button type="button" className="hbs-live-video-consent__btn" onClick={() => openSystemSettings(pendingConsent.source.kind === 'camera' ? 'camera' : 'screen')}>
            {text('系统权限设置')}
          </button>
        )}
        <button type="button" className="hbs-live-video-consent__btn" data-subtle="true" onClick={() => { dismissRequest(); setPendingConsent(null) }}>
          {text('取消')}
        </button>
      </div>
    </div>}
    {showPip && <div className="hbs-live-video-pip">
      <video ref={previewVideoRef} muted autoPlay playsInline aria-label={text('画面预览')} />
      <button type="button" aria-label={text('关闭画面')} data-hbs-tooltip={text('关闭画面')} onClick={() => executeSelectSource(null)}>×</button>
    </div>}
    {errorState && <div role="alert" className="hbs-live-video-options hbs-live-video-alert">
      <div className="hbs-live-video-alert__msg">{errorState.message}</div>
      {(errorState.media || errorState.retrySource) && typeof window.workbench?.voiceMediaPermissions === 'function' && (
        <div className="hbs-live-video-consent__actions">
          {errorState.media && (
            <button type="button" className="hbs-live-video-consent__btn" data-primary="true" onClick={() => openSystemSettings(errorState.media!)}>
              {text('打开系统权限设置')}
            </button>
          )}
          {errorState.retrySource && (
            <button type="button" className="hbs-live-video-consent__btn" onClick={() => executeSelectSource(errorState.retrySource!)}>
              {text('重试')}
            </button>
          )}
        </div>
      )}
    </div>}
  </div>
  return renderControls ? renderControls(video, sharedAudio) : video
}
