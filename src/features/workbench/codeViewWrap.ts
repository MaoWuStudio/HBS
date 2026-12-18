// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
export { codeViewWrapValues } from '@shared/ui/codeViewWrap'

/**
 * 代码正文的「自动换行」是一个全局开关：文件源码、面板内联变更、变更面三处共用同一份状态，
 * 所以它不能挂在某个 model 的 useState 上（两份状态不会同步）。默认关：和编辑器一致，
 * 长行不折、横向滚动，面板宽度一变正文也绝不重排。
 */
const KEY = 'hbs-code-wrap'
const PROSE_KEY = 'hbs-prose-wrap'
const PROSE_TEXT_EXT_RE = /\.(?:txt|text|md|markdown|mdx|rst|adoc)$/iu

const listeners = new Set<() => void>()
const proseListeners = new Set<() => void>()
let wrap: boolean | null = null
let proseWrap: boolean | null = null

function read() {
  if (wrap === null) { try { wrap = window.localStorage.getItem(KEY) === '1' } catch { wrap = false } }
  return wrap
}
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } }

function readProse() {
  if (proseWrap === null) {
    try {
      const stored = window.localStorage.getItem(PROSE_KEY)
      proseWrap = stored === null ? true : stored === '1'
    } catch {
      proseWrap = true
    }
  }
  return proseWrap
}
function subscribeProse(listener: () => void) { proseListeners.add(listener); return () => { proseListeners.delete(listener) } }

export function isProseTextPath(filePath: string) {
  return PROSE_TEXT_EXT_RE.test(filePath.trim())
}

export function setCodeViewWrap(next: boolean) {
  if (read() === next) return
  wrap = next
  try { window.localStorage.setItem(KEY, next ? '1' : '0') } catch { /* 隐私模式下写不进去也不该影响本次会话 */ }
  for (const listener of [...listeners]) listener()
}

export function useCodeViewWrap() {
  return useSyncExternalStore(subscribe, read)
}

export function setProseViewWrap(next: boolean) {
  if (readProse() === next) return
  proseWrap = next
  try { window.localStorage.setItem(PROSE_KEY, next ? '1' : '0') } catch { /* 隐私模式下写不进去也不该影响本次会话 */ }
  for (const listener of [...proseListeners]) listener()
}

export function useProseViewWrap() {
  return useSyncExternalStore(subscribeProse, readProse)
}

export function useFileTextViewWrap(filePath: string): readonly [boolean, (next: boolean) => void] {
  const code = useCodeViewWrap()
  const prose = useProseViewWrap()
  return isProseTextPath(filePath) ? [prose, setProseViewWrap] : [code, setCodeViewWrap]
}
