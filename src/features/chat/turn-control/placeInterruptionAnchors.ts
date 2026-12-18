// SPDX-License-Identifier: MPL-2.0
import type { ActivityTimelineItem } from '../activity/chatRenderParts'
import type { ReplyTimelineEntry } from '../activity/chatReplyTimeline'
import { interruptionEntryKey, type AnchoredInterruption } from './interruptionTimeline'

function calls(item: ActivityTimelineItem) {
  return 'toolCalls' in item ? item.toolCalls : 'toolCall' in item ? [item.toolCall] : []
}

/** Split existing activity runs at arrival boundaries; keep later work after the capsule. */
export function placeInterruptionAnchors(timeline: readonly ReplyTimelineEntry[], requests: readonly AnchoredInterruption[]) {
  const entries: ReplyTimelineEntry[] = []
  const after = new Map<string, string[]>()
  const remaining = new Set(requests.map(request => request.id))
  const append = (entry: ReplyTimelineEntry, ids: string[]) => {
    entries.push(entry)
    if (ids.length) after.set(interruptionEntryKey(entry.messageId, entry.part.key), ids)
    ids.forEach(id => remaining.delete(id))
  }
  for (const entry of timeline) {
    const part = entry.part
    if (part.type === 'activity-timeline') {
      let pending: ActivityTimelineItem[] = []
      let chunk = 0
      for (const item of part.items) {
        const matching = requests.filter(({ id, anchor }) => remaining.has(id) && (anchor.toolCallId
          ? item.key.startsWith(`${anchor.messageId}:`) && calls(item).some(call => call.id === anchor.toolCallId)
          : anchor.itemKey === item.key))
        const pieces: ActivityTimelineItem[] = matching.some(request => request.anchor.toolCallId) && 'toolCalls' in item
          ? item.toolCalls.map(call => ({ type: 'tool-call', key: `${item.key}:${call.id}`, toolCall: call })) : [item]
        for (const piece of pieces) {
          pending.push(piece)
          const ids = matching.filter(request => request.anchor.toolCallId
            ? calls(piece).some(call => call.id === request.anchor.toolCallId) : piece === item).map(request => request.id)
          if (ids.length) {
            append({ ...entry, part: { ...part, key: chunk++ ? `${part.key}:interruption:${ids[0]}` : part.key, items: pending } }, ids)
            pending = []
          }
        }
      }
      if (pending.length) append({ ...entry, part: { ...part, key: chunk ? `${part.key}:after-interruptions` : part.key, items: pending } }, [])
    } else if (part.type === 'text') {
      const matching = requests.filter(({ id, anchor }) => remaining.has(id) && anchor.messageId === entry.messageId && anchor.partKey === part.key && anchor.textLength !== undefined)
        .sort((a, b) => a.anchor.textLength! - b.anchor.textLength!)
      let start = 0, chunk = 0
      for (let index = 0; index < matching.length;) {
        const end = Math.min(part.content.length, matching[index].anchor.textLength!)
        const ids: string[] = []
        while (index < matching.length && Math.min(part.content.length, matching[index].anchor.textLength!) === end) ids.push(matching[index++].id)
        append({ ...entry, part: { ...part, key: chunk++ ? `${part.key}:interruption:${ids[0]}` : part.key, content: part.content.slice(start, end) } }, ids)
        start = end
      }
      if (!matching.length || start < part.content.length) append({ ...entry, part: { ...part, key: matching.length ? `${part.key}:after-interruptions` : part.key, content: part.content.slice(start) } }, [])
    } else append(entry, [])
  }
  for (const { id, anchor } of requests) {
    if (!remaining.has(id)) continue
    if (!anchor.partKey) {
      const index = entries.findIndex(entry => entry.messageId === anchor.messageId)
      const key = `interruption-empty:${id}`
      const entry: ReplyTimelineEntry = { messageId: anchor.messageId ?? '', part: { type: 'text', key, content: '' } }
      entries.splice(index < 0 ? entries.length : index, 0, entry)
      after.set(interruptionEntryKey(entry.messageId, key), [id])
      continue
    }
    let index = -1
    for (let cursor = entries.length - 1; cursor >= 0; cursor--) {
      if (entries[cursor].messageId === anchor.messageId) { index = cursor; break }
    }
    if (index < 0) {
      const key = `interruption-empty:${id}`
      append({ messageId: anchor.messageId ?? '', part: { type: 'text', key, content: '' } }, [id])
    } else {
      const key = interruptionEntryKey(entries[index].messageId, entries[index].part.key)
      after.set(key, [...after.get(key) ?? [], id])
    }
  }
  return { entries, after }
}
