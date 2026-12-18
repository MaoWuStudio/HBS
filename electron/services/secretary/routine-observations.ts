// SPDX-License-Identifier: MPL-2.0
import type { HbsAssistantRoutineRun } from '@hongbaoshu/frontend-api/plugin'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../persistence/database/harness-session-transcript-owner'
import { withVerifiedCoreSnapshot } from '../persistence/database/hbs-harness-storage'
import { record, type SecretaryStore } from './secretary-store'

type Observation = NonNullable<HbsAssistantRoutineRun['observations']>[number]

/** Store just the evidence reference, never a second copy of tool output. */
export function routineObservations(store:SecretaryStore,session:string) {
  const { db } = store
  const rows = db.prepare('SELECT callId,tool,repo,reason FROM secretary_source_observations WHERE session=?').all(session) as Observation[]
  if (resolveHarnessSessionTranscriptOwnerInDatabase(db,session)!=='core_v1') return rows
  const byCall = new Map(rows.map(row => [row.callId,row]))
  const pending = new Map<string,Observation[]>()
  withVerifiedCoreSnapshot(db,session,snapshot => {
    for (const message of snapshot?.messages ?? []) {
      const result = message.toolResult
      if (!result) continue
      const tool = resolveBuiltinToolLogicalName(result.toolName)
      const item:Observation = byCall.get(result.callId) ?? {callId:result.callId,tool}
      byCall.set(result.callId,item)
      if (result.isError || result.status!=='completed') { item.reason ??= '工具未完成核查'; continue }
      if (tool!=='web_fetch') continue
      for (const part of message.content) {
        if (part.type!=='text') continue
        let data:unknown
        try { data=JSON.parse(part.text) } catch { continue }
        if (!record(data)) continue
        if (data.ok===false) item.reason='网页读取失败'
        else if (data.sourceTruncated===true) item.reason='原始响应被截断'
        else {
          const key=JSON.stringify([data.url,data.sourceVersion,data.format])
          if (data.truncated===true || data.hasMore===true) {
            item.reason='响应被截断，仍有未读内容'
            if (data.url && data.sourceVersion) pending.set(key,[...pending.get(key) ?? [],item])
          } else if (data.truncated===false && data.url && data.sourceVersion) {
            for (const earlier of pending.get(key) ?? []) earlier.reason=null
            pending.delete(key)
          }
        }
      }
    }
  })
  return [...byCall.values()]
}
