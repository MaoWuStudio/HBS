// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'

/** Local confirmation shared by persistent copy controls. Clipboard failures stay with the caller. */
export function useCopyFeedback(source: string) {
  const [copiedSource, setCopiedSource] = useState<string | null>(null)
  const latestSource = useRef(source)
  latestSource.current = source
  const live = useRef(false)
  const attempt = useRef(0)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      attempt.current += 1
      window.clearTimeout(timer.current)
    }
  }, [])
  useEffect(() => {
    attempt.current += 1
    window.clearTimeout(timer.current)
    setCopiedSource(null)
  }, [source])
  const copy = useCallback(async (write: () => Promise<unknown>) => {
    const currentAttempt = ++attempt.current
    window.clearTimeout(timer.current)
    setCopiedSource(null)
    try { await write() }
    catch (failure) {
      if (live.current && currentAttempt === attempt.current && latestSource.current === source) throw failure
      return false
    }
    if (!live.current || currentAttempt !== attempt.current || latestSource.current !== source) return false
    setCopiedSource(source)
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      setCopiedSource(null)
    }, 2000)
    return true
  }, [source])
  return { copied: copiedSource === source, copy }
}
