// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { isJsonObject } from '@hongbaoshu/harness-core'
import type { HbsExtensionAgentContextReport, HbsExtensionAgentContext, HbsMemorySelection } from '@hongbaoshu/frontend-api/plugin'
import type { PrepareActivity } from '../harness/sessions/conversation-activity'
import { memoryFingerprint } from '../harness/memory/memory-library'
import { getDb } from '../persistence/database/app-database'
import { isExtensionRecord } from './extension-manifest'

type Sample = HbsExtensionAgentContextReport['requests'][number]

export function extensionHistory(value:unknown): NonNullable<HbsExtensionAgentContext['history']> {
  if (value === undefined || value === 'append') return 'append'
  if (value === 'restart' || value === 'new-chapter') return value
  throw new Error('Invalid history selection.')
}

/** Retain indexes only. Neither the system text nor another plugin's data crosses the bridge. */
export function extensionActivity(turnId:string, history:HbsExtensionAgentContext['history'], assertCurrent:()=>void,
  memory?:HbsMemorySelection, epoch?:number):PrepareActivity {
  return input => {
    assertCurrent()
    const { session, continuing } = input
    const last = session?.turns.at(-1)
    const stamp = last && session?.messages.find(m => m.id === last.inputMessageId)?.metadata?.hbsActivity
    // A reply or summary can echo a removed fact even when the next memory budget is zero.
    const retired = epoch !== undefined && !!last && (!isJsonObject(stamp) || stamp.epoch !== epoch)
    if (retired && continuing) throw new Error('Subject memory access changed.')
    const restart = !continuing && (history === 'restart' || retired)
    const activityId = !restart && isJsonObject(stamp) && typeof stamp.id === 'string' ? stamp.id : randomUUID()
    return {
      assertCurrent,
      ...(!continuing && { metadata:{ hbsActivity:{ id:activityId,reason:retired ? 'memory' : history ?? 'append',
        ...(epoch !== undefined && {epoch}) } } }),
      ...(restart && { boundary:{ mode:'restart',expectedRevision:session?.revision ?? null } }),
      observe(request,purpose) {
        const db = getDb()
        db.exec(`CREATE TABLE IF NOT EXISTS extension_context_requests(
          session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          request TEXT NOT NULL, document TEXT NOT NULL,PRIMARY KEY(session,request))`)
        const requestId = request.requestId ?? randomUUID()
        const sample:Sample = {
          turnId,requestId,activityId,purpose,at:Date.now(),
          history:restart ? 'restart' : !continuing && history === 'new-chapter' ? 'new-chapter' : 'append',
          ...(retired && {restartReason:'memory'}),
          messages:request.messages.length,stablePrefix:request.cacheHint.stablePrefixMessageCount,
          model:request.modelId, systemVersion:memoryFingerprint([request.systemPrompt]),
          tools:request.tools.map(tool => tool.name),toolVersion:memoryFingerprint(request.tools),
          contextIds:request.context.flatMap(item => item.id?.startsWith('plugin-context:') ? [item.id] : []),
          ...(memory?.text && request.context.some(item => item.id?.startsWith('plugin-memory:') && item.content.some(part =>
            part.type === 'text' && part.text === memory.text)) && { memory:memory.selected }),
          status:'pending',
        }
        const document = () => JSON.stringify({...sample,epoch})
        db.prepare('INSERT INTO extension_context_requests VALUES(?,?,?)').run(request.sessionId,requestId,document())
        const update = () => db.prepare('UPDATE extension_context_requests SET document=? WHERE session=? AND request=?')
          .run(document(),request.sessionId,requestId)
        const observed: ReturnType<ReturnType<PrepareActivity>['observe']> = (usage,final) => {
          sample.usage = {inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,cachedInputTokens:usage.cachedInputTokens,final}
          update()
        }
        observed.finish = status => { sample.status = status; update() }
        return observed
      },
    }
  }
}

// A persisted document may have additional fields. Reconstruct the public
// projection explicitly, including nested usage and memory references.
function readSample(row:Record<string,unknown>):Sample | undefined {
  const {turnId,requestId,activityId,at,purpose,history,messages,stablePrefix,systemVersion,
    toolVersion,tools,contextIds,model,status,usage} = row
  const names = (value:unknown):value is string[] => Array.isArray(value) && value.every(name=>typeof name==='string')
  if (typeof turnId !== 'string' || typeof requestId !== 'string' || typeof activityId !== 'string'
    || typeof at !== 'number' || typeof messages !== 'number' || typeof stablePrefix !== 'number'
    || typeof systemVersion !== 'string' || typeof toolVersion !== 'string' || !names(tools) || !names(contextIds)
    || purpose !== 'answer' && purpose !== 'compaction'
    || history !== 'append' && history !== 'restart' && history !== 'new-chapter'
    || status !== 'pending' && status !== 'completed' && status !== 'interrupted' && status !== 'failed') return
  const sample:Sample = {turnId,requestId,activityId,at,purpose,history,messages,stablePrefix,systemVersion,
    toolVersion,tools,contextIds,status}
  if (typeof model === 'string') sample.model=model
  if (row.restartReason === 'memory') sample.restartReason='memory'
  if (Array.isArray(row.memory)) sample.memory=row.memory.flatMap((entry:unknown)=>
    isExtensionRecord(entry) && typeof entry.key==='string' && typeof entry.version==='number'
      ? [{key:entry.key,version:entry.version}] : [])
  if (isExtensionRecord(usage)) {
    const {inputTokens,outputTokens,cachedInputTokens,final} = usage
    sample.usage={
      ...(typeof inputTokens==='number' && {inputTokens}),
      ...(typeof outputTokens==='number' && {outputTokens}),
      ...(typeof cachedInputTokens==='number' && {cachedInputTokens}),
      ...(typeof final==='boolean' && {final}),
    }
  }
  return sample
}

export function extensionRequestIndex(sessionId:string | undefined) {
  const db = getDb()
  const requests:Sample[] = []
  let lastEpoch: number | undefined
  if (sessionId && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='extension_context_requests'").get()) {
    for (const text of db.prepare('SELECT document FROM extension_context_requests WHERE session=? ORDER BY rowid').pluck().iterate(sessionId)) {
      if (typeof text !== 'string') continue
      try {
        const row: unknown = JSON.parse(text)
        if (!isExtensionRecord(row)) continue
        const sample=readSample(row)
        if (!sample) continue
        requests.push(sample)
        lastEpoch=typeof row.epoch==='number' ? row.epoch : undefined
      } catch { /* Other samples remain readable. */ }
    }
  }
  return {requests,lastEpoch}
}
