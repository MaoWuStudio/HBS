// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'

function collapseAdjacentDuplicates(items: readonly string[]): string[] {
  const result: string[] = []
  for (const item of items) {
    if (!item) continue
    if (result[result.length - 1] !== item) {
      result.push(item)
    }
  }
  return result
}

export function useComposerPromptHistory(options: {
  draft: PrototypeComposerDraft
  slashOn: boolean
  menuOpen: boolean
  blocked: boolean
}) {
  const { draft, slashOn, menuOpen, blocked } = options
  const offsetRef = useRef(0)
  const stashedDraftRef = useRef('')
  const lastRecalledTextRef = useRef<string | null>(null)
  const localSubmittedRef = useRef<string[]>([])
  const sessionRef = useRef(draft.sessionId)

  if (sessionRef.current !== draft.sessionId) {
    sessionRef.current = draft.sessionId
    offsetRef.current = 0
    stashedDraftRef.current = ''
    lastRecalledTextRef.current = null
    localSubmittedRef.current = []
  }

  // Exit history navigation whenever the draft changes outside recall.
  useEffect(() => {
    if (offsetRef.current > 0 && lastRecalledTextRef.current !== null && draft.value !== lastRecalledTextRef.current) {
      offsetRef.current = 0
      lastRecalledTextRef.current = null
    }
  }, [draft.value])

  const history = useMemo(() => collapseAdjacentDuplicates(draft.userPrompts), [draft.userPrompts])

  const applyRecalledText = useCallback((text: string) => {
    lastRecalledTextRef.current = text
    draft.setValue(text)
    requestAnimationFrame(() => {
      const textarea = draft.textareaRef.current
      if (textarea) {
        textarea.focus({ preventScroll: true })
        textarea.setSelectionRange(text.length, text.length)
      }
    })
  }, [draft])

  const onKey = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) {
      return false
    }
    if (slashOn || menuOpen || blocked || draft.preview) {
      return false
    }
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) {
      return false
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      return false
    }

    const textarea = draft.textareaRef.current
    const value = draft.value
    const selStart = textarea ? textarea.selectionStart ?? value.length : value.length
    const selEnd = textarea ? textarea.selectionEnd ?? value.length : value.length
    const collapsed = selStart === selEnd
    const atFirstLine = collapsed && !value.slice(0, selStart).includes('\n')
    const atLastLine = collapsed && !value.slice(selEnd).includes('\n')
    const entries = collapseAdjacentDuplicates([...history, ...localSubmittedRef.current])
    const currentOffset = offsetRef.current

    if (event.key === 'ArrowUp') {
      if (entries.length === 0) return false
      if (currentOffset === 0) {
        const canStartRecall = value.length === 0 || (collapsed && selStart === 0)
        if (!canStartRecall) return false
        stashedDraftRef.current = value
        offsetRef.current = 1
        event.preventDefault()
        applyRecalledText(entries[entries.length - 1]!)
        return true
      }

      const untouchedRecall = lastRecalledTextRef.current !== null && value === lastRecalledTextRef.current
      if (!untouchedRecall || (!atFirstLine && !(collapsed && selEnd === value.length))) {
        return false
      }
      event.preventDefault()
      if (currentOffset < entries.length) {
        const nextOffset = currentOffset + 1
        offsetRef.current = nextOffset
        applyRecalledText(entries[entries.length - nextOffset]!)
      }
      return true
    }

    // ArrowDown: only active while browsing history on the last line of the recalled entry.
    if (currentOffset <= 0) {
      return false
    }
    const untouchedRecall = lastRecalledTextRef.current !== null && value === lastRecalledTextRef.current
    if (!untouchedRecall || !atLastLine) {
      return false
    }

    event.preventDefault()
    const nextOffset = currentOffset - 1
    offsetRef.current = nextOffset
    if (nextOffset === 0) {
      const restored = stashedDraftRef.current
      lastRecalledTextRef.current = null
      stashedDraftRef.current = ''
      draft.setValue(restored)
      requestAnimationFrame(() => {
        const node = draft.textareaRef.current
        if (node) {
          node.focus({ preventScroll: true })
          node.setSelectionRange(restored.length, restored.length)
        }
      })
      return true
    }

    applyRecalledText(entries[entries.length - nextOffset]!)
    return true
  }, [applyRecalledText, blocked, draft, history, menuOpen, slashOn])

  const notifyMessageSubmitted = useCallback((info: { sessionId: string; content: string }) => {
    offsetRef.current = 0
    stashedDraftRef.current = ''
    lastRecalledTextRef.current = null
    if (info.content.trim().length > 0) {
      const list = localSubmittedRef.current
      if (list[list.length - 1] !== info.content) {
        list.push(info.content)
      }
    }
  }, [])

  return {
    onKey,
    notifyMessageSubmitted,
  }
}
