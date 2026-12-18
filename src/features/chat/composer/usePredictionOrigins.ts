// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo } from 'react'
import type { PredictionOrigin } from '@shared/agents/instructionPrediction'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'

/** In-memory ranges only. No intermediate draft or keystroke sequence crosses IPC. */
export function createPredictionOrigins() {
  let value = ''
  let ranges: PredictionOrigin[] = []
  function replace(start: number, end: number, text: string, source: PredictionOrigin['source']) {
    const next: PredictionOrigin[] = []
    const push = (from: number, to: number, kind: PredictionOrigin['source']) => {
      if (to <= from) return
      const last = next.at(-1)
      if (last?.source === kind) next[next.length - 1] = { ...last, end: to }
      else next.push({ source: kind, start: from, end: to })
    }
    const delta = text.length - (end - start)
    for (const r of ranges) push(r.start, Math.min(r.end, start), r.source)
    push(start, start + text.length, source)
    for (const r of ranges) push(Math.max(r.start, end) + delta, r.end + delta, r.source)
    ranges = next
    value = value.slice(0, start) + text + value.slice(end)
  }
  function update(next: string, source: PredictionOrigin['source'] = 'unknown', caret?: number) {
    if (value === next) return
    let start = 0, oldEnd = value.length, end = next.length
    while (end > (caret ?? next.length) && oldEnd && value[oldEnd - 1] === next[end - 1]) { end--; oldEnd-- }
    while (start < Math.min(oldEnd, end) && value[start] === next[start]) start++
    while (oldEnd > start && end > start && value[oldEnd - 1] === next[end - 1]) { end--; oldEnd-- }
    replace(start, oldEnd, next.slice(start, end), source)
  }
  return {
    update,
    insert(base: string, start: number, end: number, text: string, source: 'voice' | 'prediction' = 'prediction') {
      update(base)
      replace(start, end, text, source)
    },
    take(message: string) {
      update(message)
      const result = ranges
      value = ''
      ranges = []
      return result
    },
  }
}

export function usePredictionOrigins(draft: PrototypeComposerDraft) {
  const { sessionId, textareaRef, visible, preview } = draft
  const origins = useMemo(() => createPredictionOrigins(), [sessionId])
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    origins.update(el.value)
    let pasted = false
    const paste = () => { pasted = true; queueMicrotask(() => { pasted = false }) }
    const before = () => origins.update(el.value)
    const input = (event: Event) => {
      const type = (event as InputEvent).inputType ?? ''
      const source = pasted || /Paste|Drop/u.test(type) ? 'paste'
        : /^(insert(Text|LineBreak|CompositionText|Paragraph)|delete)/u.test(type) ? 'typed' : 'unknown'
      origins.update(el.value, source, el.selectionEnd)
    }
    el.addEventListener('paste', paste)
    el.addEventListener('beforeinput', before)
    el.addEventListener('input', input)
    return () => {
      el.removeEventListener('paste', paste)
      el.removeEventListener('beforeinput', before)
      el.removeEventListener('input', input)
    }
  }, [origins, textareaRef, visible, preview])
  return origins
}
