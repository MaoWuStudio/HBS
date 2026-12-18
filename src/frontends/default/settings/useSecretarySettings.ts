// SPDX-License-Identifier: MPL-2.0
import { playSecretaryTone } from '@/features/voice/secretaryCallTones'
import type { SecretaryToneSlot } from '@shared/secretary/secretaryCall'
import { useEffect, useRef, useState } from 'react'
import { settingsRead, useSettingsRead } from './settingsReads'
import type { SecretarySettingsIntent } from '@shared/extensions/extensionContracts'

const secretaryRead = settingsRead(async host => {
  const result = await host.secretaryIntent({ action: 'settings' })
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}, (host, invalidate) => host.onSecretaryEvent(event => {
  if (event.type === 'settings') invalidate()
}))

export function useSecretarySettings() {
  const [error, setError] = useState<string>()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const { value: data, save: saveSnapshot } = useSettingsRead(secretaryRead, setError)
  const save = async (request: SecretarySettingsIntent['request']) => {
    await saveSnapshot(async host => {
      const result = await host.secretaryIntent({ action: 'settings', request })
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    })
    setError(undefined)
  }
  const playback=useRef<ReturnType<typeof playSecretaryTone> | undefined>(undefined)
  useEffect(()=>()=>playback.current?.(),[])
  const preview=(slot:SecretaryToneSlot)=>{playback.current?.();playback.current=playSecretaryTone(slot,data?.tones?.[slot] ?? {preset:data?.profile[slot] ?? (slot==='ringback'?'classic':'chime')})}
  const upload=(slot:SecretaryToneSlot)=>save({method:'uploadTone',input:{slot}})
  return { data, error, save, anchor, setAnchor, preview, upload }
}
