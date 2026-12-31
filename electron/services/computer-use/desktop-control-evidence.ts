// SPDX-License-Identifier: MPL-2.0
import { parseCompactObserveElements, type ComputerUseStructuredElement } from './computer-use-program-data'

type Args = Record<string, unknown>
const unsafeFlag = (e: ComputerUseStructuredElement) => e.flags?.some(f => /^(?:ocr|popup|disabled|secure)$/iu.test(f))

function visibleElements(data: Args, windowId: string) {
  if (data.window_id !== windowId || typeof data.snapshot_id !== 'string' || !data.snapshot_id
    || data.truncated || data.elements_text_truncated || data.next_cursor || data.scope_ref || data.mode_used === 'diff'
    || Number(data.popups_included) > 0 || typeof data.elements_text !== 'string' || data.elements_text.includes('[line_truncated')) return
  const elements = parseCompactObserveElements(data.elements_text)
  if (elements.some(e => e.added_or_changed || !e.ref.startsWith('@' + data.snapshot_id + ':'))) return
  return elements
}

export function namedButtonRefs(data: Args, windowId: string) {
  const elements = visibleElements(data, windowId)
  const refs = new Map<string, string | null>()
  for (const el of elements ?? []) {
    if (el.role !== 'button') continue
    const name = el.name.trim().normalize('NFC')
    const [x, y, right, bottom] = el.bbox
    if (refs.has(name) || unsafeFlag(el) || x < 0 || y < 0 || right > 1000 || bottom > 1000 || x >= right || y >= bottom) {
      refs.set(name, null)
    } else refs.set(name, el.ref)
  }
  return refs
}
