// SPDX-License-Identifier: MPL-2.0
import { getDb, getMessagesByIdsFromDatabase } from '../persistence/database/app-database'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../persistence/database/product-visible-message-count'
import { loadHbsHarnessCoreSnapshotInDatabase, readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase } from '../persistence/database/hbs-harness-storage'
import { DEFAULT_HARNESS_CONFIG, projectModelMessages } from '@hongbaoshu/harness-core'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../persistence/database/harness-session-transcript-owner'
import { requireContextCompactionSessionHistoryState } from '../persistence/database/context-compaction-schema'

// Rebuild the active text projection for another route, without replaying
// provider continuations, media originals, hidden reasoning or executable tools.
export function predictionTranscript(sessionId: string) {
  const db = getDb()
  return db.transaction(() => {
    const owner = resolveHarnessSessionTranscriptOwnerInDatabase(db, sessionId)
    const snapshot = owner === 'core_v1' ? loadHbsHarnessCoreSnapshotInDatabase(db, sessionId) : null
    if (snapshot) return projectModelMessages(snapshot, DEFAULT_HARNESS_CONFIG).map(message => ({
      role: message.role,
      text: message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'),
      ...(message.toolCalls?.length && { calls: message.toolCalls.map(({ name, argumentsJson }) => ({ name, argumentsJson })) }),
    }))
    const ids = db.prepare('SELECT id FROM messages WHERE session_id=? AND ' + PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE
      + " AND role IN ('user','assistant') AND is_complete=1 ORDER BY history_sequence").pluck().all(sessionId)
    return getMessagesByIdsFromDatabase(db, sessionId, ids.filter((id): id is string => typeof id === 'string'), { imageRead: 'text' })
      .map(({ role, content }) => ({ role, text: content }))
  }).deferred()
}

// Select complete visible exchanges by the same sequence index as recent history.
export function readPredictionEvidence(sessionId: string, limit: number) {
  const db = getDb()
  const revision = () => requireContextCompactionSessionHistoryState(db, sessionId).revision
  return db.transaction(() => {
    const initial = revision()
    const rows = db.prepare('SELECT id, role, history_sequence AS sequence FROM messages WHERE session_id = ? AND ' + PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE
      + " AND role IN ('user','assistant') AND is_complete = 1 ORDER BY history_sequence DESC LIMIT ?")
      .all(sessionId, limit) as { id: string; role: string; sequence: number }[]
    // Never open with a dangling answer to an unknown request. Recover its user
    // from the session's sequence index, keeping the original excerpt budget.
    if (rows.length === limit && rows.at(-1)?.role === 'assistant') {
      const goal = db.prepare("SELECT id, role, history_sequence AS sequence FROM messages WHERE session_id = ? AND role = 'user' AND history_sequence < ? ORDER BY history_sequence DESC LIMIT 1")
        .get(sessionId, rows.at(-1)!.sequence) as typeof rows[number] | undefined
      if (goal) rows.splice(rows.length - 1, 1, goal)
    }
    const ordered = new Map(rows.reverse().map(row => [row.id, row.sequence]))
    const messages = getMessagesByIdsFromDatabase(db, sessionId, [...ordered.keys()], { imageRead: 'text' })
      .filter(row => row.content.trim()).sort((a, b) => ordered.get(a.id)! - ordered.get(b.id)!)
    const checkpoint = readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase(db, sessionId).at(-1)?.checkpoint
    return {
      messages, revision: String(initial), current: () => initial === revision(), checkpointId: checkpoint?.id,
      summary: checkpoint?.summary.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'),
    }
  }).deferred()
}

export function compactEvidence(text: string, width: number) {
  if (text.length <= width) return text
  const units = text.split(/(?<=[。！？.!?\n])\s*/u).filter(Boolean)
  const strong = /(?:确定|按.+来|决定|仅|只做|不[要做开允许]|暂不|先不|还需|待确认|未解决|必须|验收|约束|[?？]|do not|must|agreed|decided|pending|only|unresolved)/iu
  const selected = new Set<number>()
  let remaining = width
  const add = (index: number) => {
    if (selected.has(index) || units[index].length > remaining) return
    remaining -= units[index].length
    selected.add(index)
  }
  units.forEach((part, index) => { if (strong.test(part)) add(index) })
  add(0)
  for (let i = units.length - 1; i >= 0; i--) add(i)
  if (!selected.size) {
    const anchor = text.search(strong)
    const start = Math.max(0, Math.min(text.length - width, anchor - Math.floor(width / 2)))
    return (start ? '…' : '') + text.slice(start, start + width) + (start + width < text.length ? '…' : '')
  }
  return [...selected].sort((a, b) => a - b).map(index =>
    (index && !selected.has(index - 1) ? '…' : '') + units[index]).join('') + (selected.has(units.length - 1) ? '' : '…')
}
