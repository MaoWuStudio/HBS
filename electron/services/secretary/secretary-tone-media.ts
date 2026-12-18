// SPDX-License-Identifier: MPL-2.0
import type {SecretaryToneSlot,SecretaryTone} from '@shared/secretary/secretaryCall'
import {mediaUrl,saveBytes} from './secretary-media'
import {record,type SecretaryStore} from './secretary-store'

export function importSecretaryTone(store:SecretaryStore,slot:SecretaryToneSlot,bytes:Buffer,extension:string) {
  const starts=(value:string,at=0)=>bytes.toString('ascii',at,at+value.length)===value
  const mime=extension==='.wav' && starts('RIFF') && starts('WAVE',8)?'audio/wav':
    extension==='.mp3' && (starts('ID3') || bytes[0]===255 && (bytes[1]! & 224)===224)?'audio/mpeg':
    extension==='.ogg' && starts('OggS')?'audio/ogg':
    extension==='.webm' && bytes.subarray(0,4).equals(Buffer.from('1a45dfa3','hex'))?'audio/webm':undefined
  if(!mime)throw new Error('请选择有效的 MP3、WAV、OGG 或 WebM 音频。')
  store.db.prepare('INSERT OR REPLACE INTO secretary_tones VALUES(?,?,?)').run(slot,saveBytes(store,bytes),mime)
  store.saveProfile({[slot]:'custom'})
}
export function secretaryTone(store:SecretaryStore,slot:SecretaryToneSlot):SecretaryTone {
  const preset=store.profile()[slot] ?? (slot==='ringback'?'classic':'chime')
  const row=store.db.prepare('SELECT file,mime FROM secretary_tones WHERE slot=?').get(slot)
  if (!record(row) || typeof row.file!=='string' || typeof row.mime!=='string')return {preset}
  try{return {preset,...(preset==='custom'?{url:mediaUrl(store,row.file,row.mime)}:{}),hasUpload:true}}catch{return {preset}}
}
