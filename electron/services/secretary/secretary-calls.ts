// SPDX-License-Identifier: MPL-2.0
import { STORED_CALL_ID_SQL, readSecretaryTranscript, secretaryMediaChanged } from './secretary-im'
import { randomUUID } from 'node:crypto'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import type { LiveVoiceEventDto, LiveVoiceRecordingSpanDto, LiveVoiceStartResultDto } from '@shared/contracts/voiceRouting'
import { getSessionMetadata } from '../persistence/database/app-database'
import { resolveStoredMessageContent } from '../persistence/database/session-text-storage'
import { getDefaultLiveVoiceRecordingStore } from '../voice/live-voice-recording-store'
import { liveVoiceSessionManager } from '../voice/live-voice-session-service'
import { livePerception } from '../voice/live-perception-coordinator'
import { readStoredLiveVoiceTurnMetadata } from '@shared/contracts/voiceRouting'
import { contactActor, secretaryStore } from './secretary-runtime'
import { putRich } from './secretary-media'
import { record } from './secretary-store'

type Outcome = 'completed' | 'cancelled' | 'declined' | 'busy' | 'missed' | 'failed'
type Transcript = { role: 'user' | 'assistant'; text: string; turnIndex?: number; timestamp?: number }
interface Attempt {
  session: string; id: string; incoming: boolean; startedAt: number; reason: string; abort: AbortController
  endedBy?: 'user' | 'assistant' | 'system'; liveId?: string; connectedAt?: number; ended?: boolean; turns: Map<number, Transcript[]>
}
const attempts = new Map<string, Attempt>()
type Line = { reason: 'user_call' | 'manual_busy' | 'agent_call'; owner: string; peer?: string; until?: number }
const lines = new Map<string, Line>()
function roleLine(session: string) {
  const actor = contactActor(session), line = lines.get(actor)
  if (line?.until !== undefined && line.until <= Date.now()) { lines.delete(actor); return }
  return line
}
export function secretaryLineBusy(session: string, except?: string) {
  const line = roleLine(session)
  return !!line && line.owner !== except
}
export function occupySecretaryLine(session: string, line: Line) {
  if (secretaryLineBusy(session,line.owner)) return false
  lines.set(contactActor(session),line)
  return true
}
export function releaseSecretaryLine(session: string, owner: string) {
  if (roleLine(session)?.owner === owner) lines.delete(contactActor(session))
}
export function setSecretaryBusy(session: string, ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('请输入有效的忙线时长。')
  const until = Date.now() + ms
  if (!occupySecretaryLine(session,{reason:'manual_busy',owner:'manual',until})) throw new Error('当前线路正在通话。')
  return { busyUntil:until }
}
function conversationRecord(call:Attempt) {
  const transcript=readSecretaryTranscript([...call.turns].sort(([a],[b])=>a-b).flatMap(([turnIndex,entries])=>entries.map(entry=>({...entry,turnIndex}))))
  const first=transcript.find(entry=>entry.role==='user')
  const last=[...transcript].reverse().find(entry=>entry.role==='assistant')
  const summary=[first,last].flatMap(entry=>entry?[entry.text.split(/(?<=[。！？.!?])\s*/u)[0]!.slice(0,100)]:[]).join(' ')
  return {transcript,summary}
}
function finish(call: Attempt, outcome: Outcome, reason = call.reason, endedAt=Date.now()) {
  if (call.ended) return
  call.ended = true
  if (attempts.get(call.id) === call) attempts.delete(call.id)
  releaseSecretaryLine(call.session,call.id)
  if (outcome === 'busy') secretaryStore().queueAttention(contactActor(call.session),call.id,'call_while_busy',{
    peer:'user',direction:call.incoming?'incoming':'outgoing', reason:roleLine(call.session)?.reason ?? 'user_call'
  },call.session)
  const conversation=conversationRecord(call)
  const summary=conversation.summary || call.reason.split('\n')[0] || (outcome==='completed'?'本次通话没有语音转写。':'')
  const payload={
    startedAt: call.startedAt, connectedAt: call.connectedAt, endedAt, durationMs: call.connectedAt ? Math.max(0,endedAt - call.connectedAt) : 0, outcome, reason,
    direction:call.incoming?'incoming':'outgoing', endedBy:call.endedBy ?? (outcome==='cancelled'?'user':'system'),
    liveId: call.liveId, transcript:conversation.transcript,summary,
  }
  putRich(secretaryStore(), call.session, call.id, call.incoming ? 'assistant' : 'user', 'call',payload,endedAt)
}
export function recordSecretaryInvitation(session: string, id: string, outcome: Outcome, reason: string, startedAt=Date.now()) {
  finish({ session, id, incoming: true, startedAt, endedBy:outcome==='declined'?'user':'system', reason, abort: new AbortController(), turns: new Map() }, outcome)
}
export class SecretaryLineOccupiedError extends Error { constructor(){super('对方忙线中。')} }
export function voiceLineBusy() {
  // Plugins use their own session managers but share foreground call ownership.
  return !!livePerception.activeCall || liveVoiceSessionManager.hasActiveCall()
}
export function canOpenSecretaryCall(session: string) {
  const own = [...attempts.values()].some(call => call.session === session)
  const pendingUserCall = [...lines.values()].some(line=>line.reason==='user_call')
  if (own || (!pendingUserCall && !voiceLineBusy() && !attempts.size)) return true
  finish({ session, id: randomUUID(), incoming: false, startedAt: Date.now(), reason: '已有通话', abort: new AbortController(), turns: new Map() }, 'busy')
  return false
}
export function failSecretaryCall(liveId: string, reason: string) {
  const call = [...attempts.values()].find(item => item.liveId === liveId)
  if (call) finish(call, 'failed', reason)
}
export function cancelSecretaryAttempt(id: string) {
  const call = attempts.get(id)
  if (!call || call.connectedAt) return false
  call.abort.abort()
  finish(call, 'cancelled')
  return true
}
export async function hangupSecretarySession(session: string) {
  const active = [...attempts.values()].find(call => call.session === session)
  if (!active) return false
  active.endedBy='assistant'
  if (!active.liveId) return cancelSecretaryAttempt(active.id)
  // The current tool owns the chat execution lease. Transcript persistence acquires it after this turn returns.
  void liveVoiceSessionManager.stopSession(active.liveId,'assistant_hangup').catch(error=>finish(active,'failed',String(error)))
  return true
}
export async function withSecretaryCall(payload: unknown, busy: () => boolean,
  start: (observe: (event: LiveVoiceEventDto) => void, signal?: AbortSignal) => Promise<LiveVoiceStartResultDto>,
  stop: (id: string) => Promise<boolean>): Promise<LiveVoiceStartResultDto> {
  if (!record(payload) || payload.mode === 'dictation' || typeof payload.sessionId !== 'string' || !hasSecretaryProfile(getSessionMetadata(payload.sessionId))) return start(() => { })
  const session = payload.sessionId, incoming = typeof payload.openingMessage === 'string'
  const id = typeof payload.secretaryAttemptId === 'string' ? payload.secretaryAttemptId : randomUUID()
  if (attempts.has(id)) return { ok: false, error: '这通电话正在连接。' }
  const occupied = secretaryLineBusy(session,id) || busy() || [...attempts.values()].some(attempt => !attempt.ended)
  if (!occupied) occupySecretaryLine(session,{reason:'user_call',owner:id,peer:'user'})
  const call: Attempt = { session, id, incoming, startedAt: Date.now(), reason: incoming ? String(payload.openingMessage) : '', abort: new AbortController(), turns: new Map() }
  attempts.set(id, call)
  try {
    if (occupied) {
      call.endedBy = 'assistant'
      finish(call, 'busy')
      return { ok: false, error: '对方忙线中', reasonCode: 'secretary_busy' }
    }
    const early: LiveVoiceEventDto[] = []
    const partial = new Map<Transcript['role'], string>()
    function observe(event: LiveVoiceEventDto) {
      if (event.type === 'audio_out' || event.type === 'tool_call') return
      if (!call.liveId) { early.push(event); return }
      if (call.liveId !== event.callId) return
      if (event.type === 'transcript' && event.text) partial.set(event.role, event.text)
      if (event.type === 'turn_sealed' || event.type === 'turn_persisted') {
        const turnIndex = event.turnIndex ?? call.turns.size
        const previous = call.turns.get(turnIndex)
        const entries: Transcript[] = []
        for (const [role,text] of [['user',event.userText],['assistant',event.assistantText]] as const) {
          if (text) entries.push({role,text,timestamp:previous?.find(line=>line.role===role)?.timestamp ?? Date.now()})
        }
        call.turns.set(turnIndex, entries)
        partial.clear()
        if (call.ended) {
          secretaryStore().db.prepare("UPDATE secretary_rich SET payload=json_patch(payload,json(?)) WHERE session=? AND id=? AND kind='call'").run(JSON.stringify(conversationRecord(call)),session,id)
          secretaryMediaChanged(session)
        }
      }
      if (event.type === 'status' && (event.status === 'ended' || event.status === 'error')) {
        if (partial.size) call.turns.set(call.turns.size, [...partial].map(([role, text]) => ({ role, text })))
        call.endedBy ??= event.detail==='assistant_hangup'?'assistant':event.status==='ended' && (!event.detail || event.detail==='user_hangup')?'user':'system'
        finish(call, event.status === 'error' ? 'failed' : 'completed', event.detail, event.endedAt)
      }
    }
    const result = await start(observe, call.abort.signal)
    if (call.abort.signal.aborted && result.callId) await stop(result.callId)
    else if (result.ok) {
      call.connectedAt = Date.now()
      call.liveId = result.callId
      early.forEach(observe)
    } else finish(call, 'failed', result.error)
    return result
  } catch (error) {
    finish(call, call.abort.signal.aborted ? 'cancelled' : 'failed', String(error))
    return { ok: false, error: call.abort.signal.aborted ? '已取消呼叫。' : String(error) }
  }
}
type LineText = ReturnType<typeof readSecretaryTranscript>[number]
type RecordingLine = LineText & {startMs?: number; endMs?: number; spanIndex?: number}
type SpeechKey = {role:LineText['role']; turnIndex?:number; text?:string|undefined}

// Claim exact matches first. Resumption can reuse a turn number, and legacy lines
// can lack one, so neither an array offset nor a turn number alone identifies speech.
function pairLines(lines: readonly LineText[], candidates: readonly SpeechKey[], source: 'recording' | 'transcript') {
  const matches = new Map<number,number>()
  const claimed = new Set<number>()
  const exact = (row:SpeechKey) => row.turnIndex!==undefined && row.text ? JSON.stringify([row.role,row.turnIndex,row.text]) : undefined
  const byText = (row:SpeechKey) => row.text ? JSON.stringify([row.role,row.text]) : undefined
  const byTurn = (row:SpeechKey) => row.turnIndex!==undefined ? JSON.stringify([row.role,row.turnIndex]) : undefined
  const legacyText = (row:SpeechKey) => row.turnIndex===undefined ? byText(row) : undefined
  type KeyOf = (row:SpeechKey) => string | undefined
  function match(lineKey:KeyOf, candidateKey:KeyOf) {
    const buckets = new Map<string,number[]>()
    for (let i=candidates.length-1;i>=0;i--) {
      if (claimed.has(i)) continue
      const key = candidateKey(candidates[i]!)
      if (key===undefined) continue
      const bucket = buckets.get(key) ?? []
      bucket.push(i)
      buckets.set(key,bucket)
    }
    lines.forEach((line,index)=>{
      if (matches.has(index)) return
      const key = lineKey(line)
      const candidate = key===undefined ? undefined : buckets.get(key)?.pop()
      if (candidate!==undefined) { matches.set(index,candidate); claimed.add(candidate) }
    })
  }
  match(exact,exact)
  if (source==='recording') {
    match(byText,byText)
    match(byTurn,row=>row.text ? undefined : byTurn(row))
  } else {
    // Two indexed turns may legitimately contain the exact same words.
    match(byText,legacyText)
    match(legacyText,byText)
  }
  return {matches,claimed}
}
function callTimeline(stored:LineText[], sealed:LineText[], spans:readonly LiveVoiceRecordingSpanDto[]) {
  const saved = pairLines(stored,sealed,'transcript')
  const lines: RecordingLine[] = stored.map((line,index)=>{
    const observed = sealed[saved.matches.get(index) ?? -1]
    return {...observed,...line,timestamp:observed?.timestamp ?? line.timestamp}
  })
  lines.push(...sealed.filter((_,index)=>!saved.claimed.has(index)))
  const {matches,claimed} = pairLines(lines,spans,'recording')
  const timing = (index:number) => ({spanIndex:index,startMs:spans[index]!.startMs,endMs:spans[index]!.endMs})
  for (const [line,span] of matches) Object.assign(lines[line]!,timing(span))
  spans.forEach((span,i)=>{
    if (!claimed.has(i)) lines.push(...readSecretaryTranscript([span]).map(line=>({...line,...timing(i)})))
  })
  lines.sort((a,b)=>{
    if (a.turnIndex!==b.turnIndex) return (a.turnIndex ?? Infinity)-(b.turnIndex ?? Infinity)
    if (a.turnIndex!==undefined && a.role!==b.role) return a.role==='user' ? -1 : 1
    return (a.timestamp ?? 0)-(b.timestamp ?? 0)
  })
  // Anchor missing clips before the next recorded turn in fallback order.
  // Sort the two streams separately: comparing mixed pairs by different keys
  // would be non-transitive when commit order disagrees with the audio clock.
  const recorded = lines.filter(line=>line.startMs!==undefined).sort((a,b)=>a.startMs!-b.startMs!)
  const positions = new Map(recorded.map((line,index)=>[line,index]))
  const gaps = new Map<number,RecordingLine[]>()
  let next = recorded.length
  for (let i=lines.length-1;i>=0;i--) {
    const line = lines[i]!
    const position = positions.get(line)
    if (position!==undefined) {
      next = Math.min(next,position)
    } else {
      const gap = gaps.get(next) ?? []
      gap.push(line)
      gaps.set(next,gap)
    }
  }
  return [...recorded.flatMap((line,i)=>[...(gaps.get(i) ?? []).reverse(),line]),...(gaps.get(recorded.length) ?? []).reverse()]
}

export async function secretaryCallDetails(session: string, id: string, includeRecording = true) {
  const store=secretaryStore()
  const row=store.db.prepare("SELECT payload FROM secretary_rich WHERE session=? AND id=? AND kind='call'").pluck().get(session,id)
  const data:unknown=typeof row==='string' ? JSON.parse(row) : null
  const liveId=record(data) && typeof data.liveId==='string'?data.liveId:id
  const stored=store.db.prepare(`SELECT id,role,content AS text, timestamp, metadata FROM messages WHERE session_id=? AND (${STORED_CALL_ID_SQL})=? AND role IN ('assistant','user') ORDER BY history_sequence`).all(session,liveId) as Array<{ id: string; role: string; text: string; timestamp: number; metadata: string | null }>
  if (!record(data) && !stored.length) throw new Error('找不到通话记录。')
  const transcript=readSecretaryTranscript(record(data) && data.transcript)
  const recordings = getDefaultLiveVoiceRecordingStore()
  const [audio, info] = await Promise.all([includeRecording ? recordings.preview(session,liveId) : null, recordings.load({sessionId:session,callId:liveId,includeAudio:false})])
  const canonical=readSecretaryTranscript(stored.flatMap(row => record(row) ? [{
    ...row,
    text: resolveStoredMessageContent(store.db, [session, row.id], row.text, row.metadata),
    turnIndex:readStoredLiveVoiceTurnMetadata(row.metadata)?.turnIndex,
  }] : []))
  return {transcript:callTimeline(canonical,transcript,info.spans ?? []),audio,
    startedAt:record(data) && typeof data.connectedAt==='number' ? data.connectedAt : record(data) && typeof data.startedAt==='number' ? data.startedAt : undefined,
    durationMs:info.durationMs ?? (record(data) && typeof data.durationMs==='number' ? data.durationMs : 0),
    recordingScope:info.recordingScope,spans:info.spans ?? []}
}
