// SPDX-License-Identifier: MPL-2.0
const OVERLAY_SELECTOR = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],[role="menu"],[role="listbox"]'

function isModalOverlay(element: HTMLElement): boolean {
  if (element.getAttribute('aria-modal') === 'true') return true
  if (element.tagName === 'DIALOG') {
    try { return element.matches(':modal') || element.hasAttribute('open') } catch { return element.hasAttribute('open') }
  }
  return false
}

export function isOverlayElementVisible(element: HTMLElement): boolean {
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    const style = getComputedStyle(current)
    if (current.hidden || current.inert || current.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

function overlayLevel(element: HTMLElement): number {
  let level = 0
  for (let current: HTMLElement | null = element; current; current = current.parentElement) level = Math.max(level, Number.parseInt(getComputedStyle(current).zIndex, 10) || 0)
  return level
}

/** Non-modal requests yield to any modal; a modal yields only to a layer painted above it. */
export function coveringOverlay(element: HTMLElement, options: { modal?: boolean; includeNested?: boolean } = {}): HTMLElement | undefined {
  const level = overlayLevel(element)
  return [...document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)].filter((other) => {
    if (other === element || other.contains(element) || !isOverlayElementVisible(other)) return false
    if (element.contains(other)) return Boolean(options.includeNested)
    const otherLevel = overlayLevel(other)
    return !options.modal && isModalOverlay(other) || otherLevel > level
      || Boolean(options.modal && element.isConnected && otherLevel === level && element.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING)
  }).sort((left, right) => overlayLevel(right) - overlayLevel(left) || (left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1))[0]
}
