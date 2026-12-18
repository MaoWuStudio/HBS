// SPDX-License-Identifier: MPL-2.0
import type { HbsAgentMemoryResult } from '@hongbaoshu/frontend-api/plugin'
import { memoryFingerprint, type MemoryLibrary } from './memory-library'
import { DreamStore } from './dream-store'
import { commitDream, dreamInput } from './dream-learning'

const object = (v:unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function text(v:unknown) {
  if (typeof v !== 'string' || !v.trim()) throw new Error('Invalid Dream evidence.')
  return v.trim()
}

/** Bring-your-own inference. This API neither spends tokens nor opens other sessions. */
export function appDreamRequest(library: MemoryLibrary,subject: string,raw: unknown, roleScoped:boolean): HbsAgentMemoryResult {
  if (!object(raw)) throw new Error('Invalid Dream request.')
  const store = new DreamStore(library)
  const session = 'app-evidence:' + subject
  return library.db.transaction((): HbsAgentMemoryResult => {
    const prepare = raw.action === 'dream_prepare'
    if (prepare) {
      if (!Array.isArray(raw.evidence)) throw new Error('Invalid Dream evidence.')
      for (const row of raw.evidence as unknown[]) {
        if (!object(row) || typeof row.at !== 'number' || !Number.isFinite(new Date(row.at).getTime())) throw new Error('Invalid Dream event.')
        const id = text(row.id), turn = memoryFingerprint([id,text(row.revision)])
        const input = text(row.text)
        const prior = library.db.prepare('SELECT input FROM dream_evidence WHERE subject=? AND sessionId=? AND turnId=?').pluck().get(subject,session,turn)
        if (prior !== undefined && prior !== input) throw new Error('Dream evidence changed without a new revision.')
        store.record(subject,session,turn,id,input,'',row.at)
      }
    } else if (raw.action !== 'dream_commit') throw new Error('Invalid Dream request.')
    const batch = store.pending(subject,false)
    if (!batch.turns.length) {
      if (prepare) return { pending:false }
      throw new Error('Dream snapshot expired.')
    }
    const job = store.freeze(batch,'plugin')
    job.policy = { ...job.policy,preferences:false,modules:false,skills:false }
    const snapshot = memoryFingerprint([subject,job.epoch,job.cursor,job.turns,job.entries])
    if (prepare) return { pending:true,snapshot,prompt:dreamInput(job,raw.instructions === undefined
      ? '根据本应用的材料提炼可复用的事实，合并重复内容。' : text(raw.instructions),roleScoped) }
    if (raw.snapshot !== snapshot) throw new Error('Dream snapshot changed.')
    commitDream(store,job,raw.result,false)
    return { committed:true,changes:job.receipt.changes.length,skipped:job.receipt.skipped }
  })()
}
