// SPDX-License-Identifier: MPL-2.0
import { resolveLiveCallErrorSettingsRoute, useDesktopSecretaryCall } from './useDesktopSecretaryCall'
import { playSecretaryTone } from './secretaryCallTones'
import { openSecretary } from '@/features/extensions/extensionWorkbenchViews'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { Mic, MicOff, Minus, PhoneOff, Volume2, VolumeX } from 'lucide-react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { hangupGlobalLiveVoiceCall, useHostLiveDynamicIsland, selectLiveVideoSource, toggleLiveVoiceMicMute, toggleLiveVoiceSpeakerMute, type LiveVoiceRuntimeSnapshot } from './liveVoiceController'
import { LiveVideoSelector } from './LiveVideoSelector'
import { hasLiveVideoTrack } from './liveVideoSession'
import './SecretaryCallWindow.css'

export function SecretaryCallWindow({ snapshot, background = false, miniBar = false }: {
  snapshot: LiveVoiceRuntimeSnapshot
  background?: boolean
  miniBar?: boolean
}) {
  const t = usePrototypeText(), navigate = useNavigate()
  const [collapsed, setMini] = useState<boolean | null>(null), [subtitles, setSubtitles] = useState(false)
  const [videoRequested, setVideoRequested] = useState(0)
  const [position, setPosition] = useState<{ left: number; top: number }>()
  const ref = useRef<HTMLElement>(null), captions = useRef<HTMLDivElement>(null)
  const mini = collapsed ?? background
  useLayoutEffect(() => setMini(null), [background])
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(null)
  const clamp = (left: number, top: number) => ({
    left: Math.max(4, Math.min(innerWidth - (ref.current?.offsetWidth ?? 52) - 4, left)),
    top: Math.max(4, Math.min(innerHeight - (ref.current?.offsetHeight ?? 52) - 4, top)),
  })
  useLayoutEffect(() => {
    const resize = () => setPosition(prior => prior && clamp(prior.left, prior.top))
    resize()
    window.addEventListener('resize', resize)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(resize)
    if (ref.current) observer?.observe(ref.current)
    return () => { observer?.disconnect(); window.removeEventListener('resize', resize) }
  }, [mini, subtitles, snapshot.status])
  const release = () => { drag.current = null; delete document.documentElement.dataset.callDrag }
  useEffect(() => release, [])
  const begin = (e: PointerEvent<HTMLElement>) => {
    if (drag.current || e.button !== 0 || !mini && (e.target as Element).closest('button,a,audio,video,.secretary-call-captions,.hbs-live-video')) return
    const rect = e.currentTarget.getBoundingClientRect()
    drag.current = {id:e.pointerId, x:e.clientX, y:e.clientY, left:rect.left, top:rect.top, moved:false}
    e.currentTarget.setPointerCapture(e.pointerId)
    document.documentElement.dataset.callDrag = 'true'
  }
  const move = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.x, dy = e.clientY - d.y
    if (!d.moved && Math.hypot(dx, dy) < 4) return
    d.moved = true
    setPosition(clamp(d.left + dx, d.top + dy))
  }
  const caller = snapshot.secretary
  const preview = snapshot.videoSource?.kind !== 'screen' && (snapshot.videoFrameState !== 'capturing' || snapshot.videoSource?.kind === 'camera')
    && hasLiveVideoTrack(snapshot.videoStream) ? snapshot.videoStream : null
  const hostIsland = useHostLiveDynamicIsland()
  useEffect(() => { if (!caller) setVideoRequested(0) }, [caller])
  useEffect(() => {
    if (snapshot.videoPickerRequestNonce && !background) {
      setMini(false)
    }
  }, [snapshot.videoPickerRequestNonce, background])
  const desktop = useDesktopSecretaryCall(snapshot, background, navigate, {
    paused: typeof window.workbench?.getLiveIslandState === 'function' || videoRequested > 0 || Boolean(snapshot.videoSource || snapshot.videoStream),
    onRequestVideo: () => { setMini(false); setVideoRequested(n => n + 1) },
  })
  const suppressInPage = hostIsland || miniBar
  useNativeSurfaceOverlay(!desktop && !suppressInPage, () => [ref.current])
  useEffect(() => { if (captions.current) captions.current.scrollTop = captions.current.scrollHeight }, [snapshot.entries, subtitles])
  const dialPhase=snapshot.status==='connecting'?'dialing':snapshot.status==='error'?'failed':'connected'
  const lastPhase=useRef<string | undefined>(undefined)
  useEffect(()=>{
    if(!caller)return
    const previous=lastPhase.current
    lastPhase.current=dialPhase
    if(dialPhase==='dialing' && !caller.invitationId)return playSecretaryTone('ringback',caller.ringback,true)
    if(dialPhase==='failed'){
      if (['secretary_busy','secretary_declined','secretary_missed'].includes(snapshot.errorReasonCode ?? '')) {
        const stop = playSecretaryTone('busy')
        const timer = setTimeout(()=>void hangupGlobalLiveVoiceCall(),1200)
        return ()=>{clearTimeout(timer);stop()}
      }
      playSecretaryTone('ended')
      return
    }
    if(dialPhase==='connected' && previous!=='connected')playSecretaryTone('connected')
  },[dialPhase,caller,snapshot.errorReasonCode])
  useEffect(()=>()=>{if(lastPhase.current==='connected')playSecretaryTone('ended')},[])
  if (!caller || desktop || suppressInPage) return null
  const duration = String(Math.floor(snapshot.elapsedSeconds / 60)).padStart(2, '0') + ':' + String(snapshot.elapsedSeconds % 60).padStart(2, '0')
  const status = snapshot.status === 'connecting' ? t('正在呼叫…') : snapshot.status === 'error' ? t('通话未接通') : snapshot.status === 'speaking' ? t('对方正在说话…') : duration
  const config = snapshot.errorReasonCode === 'live_voice_no_channel_configured' || snapshot.errorReasonCode === 'live_voice_disabled'
  const portrait = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,/u.test(caller.avatar) ? <img src={caller.avatar} alt="" draggable={false} /> : caller.name.slice(0, 1)
  const phase = snapshot.status === 'error' ? 'error' : snapshot.status === 'speaking' && !snapshot.speakerMuted ? 'output' :
    !snapshot.muted && snapshot.micLevel > 0.03 ? 'input' : snapshot.muted ? 'muted' : snapshot.status
  return <aside ref={ref} className="secretary-call-window" data-mini={mini} data-phase={phase} data-muted={snapshot.muted || snapshot.speakerMuted} role="dialog"
    aria-label={t('语音通话')} style={{ ...position, '--level': phase === 'input' ? snapshot.micLevel : snapshot.outputLevel } as CSSProperties}
    onPointerDown={begin} onPointerMove={move} onPointerCancel={e=>{if(drag.current?.id===e.pointerId)release()}} onLostPointerCapture={e=>{if(drag.current?.id===e.pointerId)release()}}
    onPointerUp={e => {
      const active = drag.current
      if (!active || active.id !== e.pointerId) return
      const tap = !active.moved && Math.hypot(e.clientX - active.x, e.clientY - active.y) < 4
      release()
      if (mini && tap) setMini(false)
    }}>
    {mini ? <button className="secretary-call-orb" aria-label={t('展开通话')} title={caller.name + ' · ' + status}
      onClick={event => { if (event.detail === 0) setMini(false) }}>{portrait}</button> :
      <header><span>{t('语音通话')}</span><button aria-label={t('最小化')} onClick={() => setMini(true)}><Minus /></button></header>}
    {!mini && <><section data-call-stage>
      <div data-video-slot hidden={!preview}>
        {preview && <>
          <video muted autoPlay playsInline aria-label={t('画面预览')} ref={element => { if (element && element.srcObject !== preview) element.srcObject = preview }} />
          <button type="button" className="secretary-call-video-close" aria-label={t('关闭画面')} onClick={() => { void selectLiveVideoSource(null) }}>×</button>
        </>}
      </div>
      <div className="secretary-call-avatar" style={{ boxShadow: '0 0 0 ' + (5 + 20 * Math.max(snapshot.micLevel, snapshot.outputLevel)) + 'px var(--selected)' }}>
        {portrait}
      </div>
      <strong>{caller.name}</strong><small>{status}</small>
      {snapshot.status === 'error' && <div role="alert"><p>{config ? t('请先配置并启用实时语音渠道。') : snapshot.errorMessage || t('语音连接失败，请检查网络与渠道设置。')}</p>
        {caller.voicemail && <><p>{caller.voicemail.text}</p><button onClick={() => { if (snapshot.sessionId) void openSecretary(navigate, snapshot.sessionId, '关于「' + caller.voicemail!.reason + '」，'); void hangupGlobalLiveVoiceCall() }}>{t('回复留言')}</button></>}
        {(snapshot.errorReasonCode === 'live_transcription_unavailable' || snapshot.errorReasonCode === 'live_voice_unsupported_model') && (
          <button onClick={() => { void hangupGlobalLiveVoiceCall(); navigate('/agent?section=models') }}>{t('管理模型与渠道')}</button>
        )}
        <button onClick={() => { const route = resolveLiveCallErrorSettingsRoute(snapshot.errorReasonCode); void hangupGlobalLiveVoiceCall(); navigate(route === '/agent?section=models' ? '/settings?section=voice' : route) }}>{t('前往语音设置')}</button></div>}
    </section>
      {subtitles && <div className="secretary-call-captions" ref={captions} aria-live="polite">{snapshot.entries.map(item => <p key={item.id}><b>{item.role === 'user' ? t('我') : caller.name}</b> {item.text}</p>)}</div>}
      <footer>
        <button aria-label={t('麦克风静音')} aria-pressed={snapshot.muted} onClick={toggleLiveVoiceMicMute}>{snapshot.muted ? <MicOff /> : <Mic />}</button>
        <button aria-label={t('扬声器静音')} aria-pressed={snapshot.speakerMuted} onClick={toggleLiveVoiceSpeakerMute}>{snapshot.speakerMuted ? <VolumeX /> : <Volume2 />}</button>
        <button aria-label={t('实时字幕')} aria-pressed={subtitles} onClick={() => setSubtitles(!subtitles)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><rect x="2" y="4.5" width="20" height="15" rx="4"/><path strokeLinecap="round" d="M10 9a3 3 0 1 0 0 6m7-6a3 3 0 1 0 0 6"/></svg></button>
        <LiveVideoSelector snapshot={snapshot} hidePip autoOpenNonce={snapshot.videoPickerRequestNonce || videoRequested} />
        <button className="hangup" aria-label={t('挂断')} onClick={() => void hangupGlobalLiveVoiceCall()}><PhoneOff /></button>
      </footer></>}
  </aside>
}
