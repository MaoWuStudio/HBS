// SPDX-License-Identifier: MPL-2.0
import {playSecretaryTone} from './secretaryCallTones'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Phone, PhoneOff } from 'lucide-react'
import type { SecretaryCall } from '@shared/secretary/secretaryCall'
import { openSecretary } from '@/features/extensions/extensionWorkbenchViews'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import { getLiveVoiceRuntimeSnapshot, startGlobalLiveVoiceCall, syncPersistedTurnToStore } from './liveVoiceController'
import { toggleReplySpeech } from './speechPlayback'
import './SecretaryIncomingCall.css'

export function SecretaryIncomingCall() {
  const [invite, setInvite] = useState<SecretaryCall | null>(null)
  const navigate = useNavigate()
  useNativeSurfaceOverlay(Boolean(invite))
  useEffect(() => {
    let stop: (() => void) | undefined
    let active = true, received = false
    const receive = (event: import('@shared/extensions/extensionContracts').SecretaryHostEvent) => {
      if (event.type === 'busy-tone') { playSecretaryTone('busy'); return }
      if (event.type === 'report') { void syncPersistedTurnToStore(event.sessionId).catch(error => console.error('[Secretary] Report refresh:', error)); return }
      if (event.type !== 'call') return
      received = true
      const call = event.call
      stop?.(); stop = undefined
      setInvite(call.state === 'ringing' && !call.desktop ? call : null)
      if (call.state === 'ringing' && call.sound) stop = playSecretaryTone('ringtone',call.ringtone,true)
      if (call.sound && (call.state === 'declined' || call.state === 'missed')) playSecretaryTone('busy')
      if (call.state !== 'connected') return
      void (async () => {
        await openSecretary(navigate, call.sessionId)
        await startGlobalLiveVoiceCall({ sessionId: call.sessionId, openingMessage: call.openingMessage, voice: call.voice, secretary:{name:call.name,avatar:call.avatar,invitationId:call.id,voicemail:{reason:call.reason,text:call.openingMessage}} })
        const live = getLiveVoiceRuntimeSnapshot()
        if (live.status === 'error' && (live.errorReasonCode === 'live_voice_no_channel_configured' || live.errorReasonCode === 'live_voice_disabled')) {
          await toggleReplySpeech({ replyId: call.id, text: call.openingMessage, sessionId: call.sessionId, onError: () => {
            if (window.speechSynthesis) window.speechSynthesis.speak(new SpeechSynthesisUtterance(call.openingMessage))
          } })
        }
      })().catch(error => useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }))
        .finally(() => window.workbench.secretaryIntent({ action: 'release', id: call.id }))
    }
    const release = window.workbench?.onSecretaryEvent?.(receive)
    void window.workbench?.secretaryIntent?.({ action: 'current-call' }).then(result => {
      if (!active || received || !result.ok || !result.value || typeof result.value !== 'object' || !('state' in result.value) || result.value.state !== 'ringing') return
      receive({ type: 'call', call: result.value as SecretaryCall })
    }).catch(error => console.error('[Secretary] Incoming call:', error))
    return () => { active = false; release?.(); stop?.() }
  }, [navigate])
  const english = invite?.language?.startsWith('en')
  if (!invite) return null
  return <aside className="secretary-incoming" role="alertdialog" aria-label={english ? 'Incoming assistant call' : '秘书语音来电'}>
    <div className="secretary-caller-avatar">{/^data:image\/(png|jpeg|webp|svg\+xml);base64,/u.test(invite.avatar) ? <img src={invite.avatar} alt="" /> : invite.name.slice(0,1)}</div>
    <strong>{invite.name}</strong><p>{invite.reason}</p><footer>
      <button onClick={() => void window.workbench.secretaryIntent({ action: 'decline', id: invite.id })}><PhoneOff size={16} />{english ? 'To text' : '转文字'}</button>
      <button onClick={() => void window.workbench.secretaryIntent({ action: 'accept', id: invite.id })}><Phone size={16} />{english ? 'Answer' : '接听'}</button>
    </footer></aside>
}
