// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { NavigateFunction } from 'react-router-dom'
import type { SecretaryDesktopCall } from '@shared/secretary/secretaryDesktopCall'
import { openSecretary } from '@/features/extensions/extensionWorkbenchViews'
import { hangupGlobalLiveVoiceCall,toggleLiveVoiceMicMute,toggleLiveVoiceSpeakerMute,type LiveVoiceRuntimeSnapshot } from './liveVoiceController'

export function useDesktopSecretaryCall(snapshot:LiveVoiceRuntimeSnapshot,background:boolean,navigate:NavigateFunction) {
  const t=usePrototypeText()
  const caller=snapshot.secretary
  const [id]=useState(()=>snapshot.secretaryAttemptId ?? caller?.invitationId ?? crypto.randomUUID())
  const [failed,setFailed]=useState(false)
  const available=typeof window.workbench?.secretaryIntent==='function' && typeof window.workbench?.onSecretaryEvent==='function'
  const navigation=useRef(navigate)
  navigation.current=navigate
  const latest=useRef(snapshot), pending=useRef<SecretaryDesktopCall | undefined>(undefined), previous=useRef<SecretaryDesktopCall | undefined>(undefined)
  latest.current=snapshot
  useEffect(()=>{
    if(!available || !caller || failed)return
    const config=snapshot.errorReasonCode==='live_voice_no_channel_configured' || snapshot.errorReasonCode==='live_voice_disabled'
    const seconds=snapshot.elapsedSeconds
    const css=getComputedStyle(document.documentElement)
    pending.current={
      surface:css.getPropertyValue('--surface-1').trim(),ink:css.getPropertyValue('--text-primary').trim(),
      accent:css.getPropertyValue('--accent').trim(),english:document.documentElement.lang.toLowerCase().startsWith('en'),
      name:caller.name,avatar:caller.avatar,background,
      status:snapshot.status==='connecting'?t('正在呼叫…'):snapshot.status==='error'?t('通话未接通'):snapshot.status==='speaking'?t('对方正在说话…'):[Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':'),
      phase:snapshot.status==='speaking' && !snapshot.speakerMuted?'output':!snapshot.muted && snapshot.micLevel>.03?'input':snapshot.status,
      level:Math.round(Math.max(snapshot.micLevel,snapshot.outputLevel)*20)/20,
      muted:snapshot.muted,speakerMuted:snapshot.speakerMuted,
      caption:snapshot.entries.map(e=>(e.role==='user'?t('我'):caller.name)+' · '+e.text).join('\n'),
      error:snapshot.status==='error'?(config?t('请先配置并启用实时语音渠道。'):snapshot.errorMessage || t('语音连接失败。'))+(caller.voicemail?'\n'+caller.voicemail.text:''):'',
      settings:snapshot.status==='error',voicemail:!!caller.voicemail && snapshot.status==='error',
    }
  },[snapshot,background,caller,available,failed,t])
  useEffect(()=>{
    if(!available || failed)return
    let alive=true, busy=false
    previous.current=undefined
    const send=async()=>{
      const state=pending.current
      if(!state || busy || state===previous.current)return
      const prior=previous.current
      const patch=Object.fromEntries(Object.entries(state).filter(([k,v])=>prior?.[k as keyof SecretaryDesktopCall]!==v))
      previous.current=state
      if(!Object.keys(patch).length)return
      busy=true
      try {
        const result=await window.workbench.secretaryIntent({action:'desktop-call',id,patch})
        if(alive && !result.ok)setFailed(true)
      } catch { if(alive)setFailed(true) } finally {busy=false}
    }
    void send()
    const timer=setInterval(()=>void send(),100)
    const off=window.workbench.onSecretaryEvent(event=>{
      if(event.type!=='desktop-action'||event.id!==id)return
      switch(event.action){
        case 'mic':toggleLiveVoiceMicMute();break
        case 'speaker':toggleLiveVoiceSpeakerMute();break
        case 'hangup':void hangupGlobalLiveVoiceCall();break
        case 'settings':void hangupGlobalLiveVoiceCall();navigation.current('/settings?section=voice');break
        case 'reply': {
          const {sessionId,secretary}=latest.current
          if(sessionId && secretary?.voicemail)void openSecretary(navigation.current,sessionId,'关于「'+secretary.voicemail.reason+'」，')
          void hangupGlobalLiveVoiceCall()
        }
      }
    })
    return ()=>{alive=false;clearInterval(timer);off();void window.workbench.secretaryIntent({action:'desktop-call',id,patch:null}).catch(()=>{})}
  },[available,failed,id])
  return available && !failed
}
