// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { hasComposerDropPayload } from './composerDropPayload'

type DropHandler = (dataTransfer: DataTransfer, options?: { annotateImage?: boolean }) => boolean

export function useConversationColumnDrop(enabled: boolean) {
  const [dragActive, setDragActive] = useState(false)
  const [dragAnnotate, setDragAnnotate] = useState(false)
  const dropHandlerRef = useRef<DropHandler | null>(null)

  const clearDrag = useCallback(() => {
    setDragActive(false)
    setDragAnnotate(false)
  }, [])

  const registerDropHandler = useCallback((handler: DropHandler | null) => {
    dropHandlerRef.current = handler
    if (!handler) {
      setDragActive(false)
      setDragAnnotate(false)
    }
  }, [])

  useEffect(() => {
    if (!enabled) {
      clearDrag()
    }
  }, [clearDrag, enabled])

  useGlobalDragReset(dragActive, clearDrag)

  const onDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!enabled || !dropHandlerRef.current) return
    const overTextInput = event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement
    if (!hasComposerDropPayload(event.dataTransfer, { allowUriList: !overTextInput })) {
      if (overTextInput) {
        clearDrag()
      }
      return
    }
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    setDragActive(true)
    setDragAnnotate(Boolean(event.shiftKey))
  }, [clearDrag, enabled])

  const onDragEnter = useCallback((event: DragEvent<HTMLElement>) => {
    onDragOver(event)
  }, [onDragOver])

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
      clearDrag()
    }
  }, [clearDrag])

  const onDrop = useCallback((event: DragEvent<HTMLElement>) => {
    clearDrag()
    if (!enabled || event.defaultPrevented) return
    if (dropHandlerRef.current?.(event.dataTransfer, { annotateImage: Boolean(event.shiftKey) })) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, [clearDrag, enabled])

  return {
    dragActive,
    dragAnnotate,
    clearDrag,
    registerDropHandler,
    columnDragProps: {
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
    },
  }
}
