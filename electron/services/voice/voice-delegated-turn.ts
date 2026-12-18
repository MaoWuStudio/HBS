// SPDX-License-Identifier: MPL-2.0
import { getDb } from '../persistence/database/app-database'
import { readVoiceDelegatedTurnMetadata, VOICE_DELEGATED_TURN_METADATA_KEY } from '@shared/contracts/voiceRouting'

// Queues also survive restart. Bind the hidden origin to the Host-issued input identity,
// independently of the public renderer send payload and its editable display text.
export function registerVoiceDelegation(session: string, id: string, request: string, callId?: string, deliverToChat = false) {
  const db = getDb()
  db.exec(`CREATE TABLE IF NOT EXISTS voice_delegated_inputs (
    session TEXT REFERENCES sessions(id) ON DELETE CASCADE, id TEXT, metadata TEXT NOT NULL, PRIMARY KEY(session,id))`)
  db.prepare('INSERT INTO voice_delegated_inputs VALUES(?,?,?)').run(session,id,JSON.stringify({
    [VOICE_DELEGATED_TURN_METADATA_KEY]: {schemaVersion:1,internal:true,spokenRequest:request,callId,deliverToChat},
  }))
}

export function voiceDelegationForInput(session: string | undefined, id: string | undefined) {
  if (!session || !(id?.startsWith('voice-user-') || id?.startsWith('agent-input:'))) return undefined
  const db=getDb()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='voice_delegated_inputs'").get()) return undefined
  return readVoiceDelegatedTurnMetadata(db.prepare('SELECT metadata FROM voice_delegated_inputs WHERE session=? AND id=?').pluck().get(session,id))
}

export function voiceDelegationContext(delegation:ReturnType<typeof readVoiceDelegatedTurnMetadata>) {
  if (!delegation) return undefined
  return ['<live_call_context>你正在与用户通话。直接执行口头委托，用简短结果供语音端口头答复。',
    delegation.deliverToChat?'用户要求把内容发到聊天窗，本轮文字会送达。':'聊天窗只展示需要交付的附件和工程交接卡。',
    '</live_call_context>'].join('')
}
