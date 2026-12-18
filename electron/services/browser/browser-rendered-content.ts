// SPDX-License-Identifier: MPL-2.0
import type { Locator } from 'playwright-core'
import type { BrowserWorkbenchActionFeedbackTarget, BrowserWorkbenchRenderedContent } from '@shared/browser/browserWorkbench'
import { extractRuntimeWebFetchContent } from '../tools/web-fetch/runtime-web-fetch-content'
import { createWebObservation } from '@shared/tools/webObservation'

/** Runs in the selected document. Only a detached copy is changed. In particular,
 * hidden responsive variants and stale authored form values are not source truth. */
function captureRenderedHtml(root: Element): { html: string; url: string; baseUrl: string; pendingVisualTransitions: number } {
  const document = root.ownerDocument, view = document.defaultView!
  let pendingVisualTransitions = 0
  // A background Chromium view can leave a compositor fade-in pending. Its
  // accessible text already exists; preserve that evidence without claiming it
  // is painted, waiting for a frame indefinitely, or advancing page animations.
  const pendingFadeIn = (element: Element) => element.getAnimations().some(animation => {
    const effect = animation.effect
    if (!(effect instanceof KeyframeEffect) || effect.target !== element
      || animation.playState !== 'running' || animation.playbackRate <= 0
      || ('pseudoElement' in effect && effect.pseudoElement)) return false
    const timing = effect.getComputedTiming(), last = effect.getKeyframes().at(-1)
    return timing.direction === 'normal' && Number.isFinite(timing.endTime)
      && last?.computedOffset === 1 && last.opacity !== undefined && Number(last.opacity) > 0
  })
  // An inert document has no page custom-element registry. Cloning live custom
  // elements into the page's own document could run their constructors.
  const inert = document.implementation.createHTMLDocument('')
  const container = inert.createElement('main')
  for (let ancestor = root.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = view.getComputedStyle(ancestor)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
      || style.opacity === '0' && !pendingFadeIn(ancestor)) return { html: '', url: document.URL, baseUrl: document.baseURI, pendingVisualTransitions: 0 }
    if (style.opacity === '0') pendingVisualTransitions++
  }
  const pending: { source: Node; parent: Node }[] = [{ source: root, parent: container }]
  while (pending.length) {
    const { source, parent } = pending.pop()!
    if (source.nodeType === 3) { parent.appendChild(inert.createTextNode(source.textContent ?? '')); continue }
    if (source.nodeType !== 1) continue
    const element = source as Element, tag = element.localName
    if (['script', 'style', 'noscript', 'template', 'head', 'textarea'].includes(tag)) continue
    const style = view.getComputedStyle(element)
    if (!['title', 'desc', 'defs'].includes(tag)) {
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue
      if (style.opacity === '0') {
        if (!pendingFadeIn(element)) continue
        pendingVisualTransitions++
      }
    }
    const copy = inert.createElementNS(element.namespaceURI, tag)
    // The parser consumes labels, structure and geometry, never executable markup
    // or form values. No raw HTML is returned to the model.
    for (const attr of Array.from(element.attributes)) {
      if (!/^on/i.test(attr.name) && !['value', 'srcdoc', 'is'].includes(attr.name)) copy.setAttribute(attr.name, attr.value)
    }
    if (tag === 'input') {
      if ((element as HTMLInputElement).checked) copy.setAttribute('checked', '')
      else copy.removeAttribute('checked')
    }
    if (tag === 'option') {
      if ((element as HTMLOptionElement).selected) copy.setAttribute('selected', '')
      else copy.removeAttribute('selected')
    }
    if (element.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      let layout = `;display:${style.display};visibility:${style.visibility}`
      if (/flex|grid/.test(style.display)) layout += `;flex-direction:${style.flexDirection};justify-content:${style.justifyContent}`
      if (style.order !== '0') layout += `;order:${style.order}`
      if (style.gridColumnStart !== 'auto' || style.gridColumnEnd !== 'auto') layout += `;grid-column:${style.gridColumn}`
      const parentStyle = element.parentElement && view.getComputedStyle(element.parentElement)
      if (parentStyle && /flex|grid/.test(parentStyle.display)) {
        const width = parseFloat(style.width), parentWidth = parseFloat(parentStyle.width)
        if (Number.isFinite(width) && parentWidth > 0) layout += `;width:${width / parentWidth * 100}%`
      }
      copy.setAttribute('style', (copy.getAttribute('style') ?? '') + layout)
    } else if (element.namespaceURI === 'http://www.w3.org/2000/svg') {
      // Retain authored transforms/clip paths (including unsupported ones), while
      // resolving CSS paint that otherwise vanishes outside the live document.
      const paint = (value: string) => /^rgba\(.*,[\s]*0\)$/.test(value) ? 'transparent' : value
      let computed = `;fill:${paint(style.fill)};stroke:${paint(style.stroke)};stroke-width:${parseFloat(style.strokeWidth)};opacity:${style.opacity};fill-opacity:${style.fillOpacity};stroke-opacity:${style.strokeOpacity}`
      for (const name of ['transform', 'mask', 'clip-path', 'filter']) {
        const value = style.getPropertyValue(name)
        if (value && value !== 'none') computed += `;${name}:${value}`
      }
      copy.setAttribute('style', (copy.getAttribute('style') ?? '') + computed)
    }
    parent.appendChild(copy)
    // Preserve open shadow DOM without duplicating slotted light-DOM content.
    const nested = tag === 'slot' ? (element as HTMLSlotElement).assignedNodes({ flatten: true }) : []
    const children = nested.length ? nested : Array.from((element.shadowRoot ?? element).childNodes)
    if (element.hasAttribute('contenteditable')) continue
    for (let index = children.length - 1; index >= 0; index--) pending.push({ source: children[index], parent: copy })
  }
  return { html: container.outerHTML, url: document.URL, baseUrl: document.baseURI, pendingVisualTransitions }
}

export async function readBrowserRenderedContent(locator: Locator, options: { timeout: number }): Promise<BrowserWorkbenchRenderedContent> {
  const captured = await locator.evaluate(captureRenderedHtml, undefined, options)
  const observation = createWebObservation({ source: 'rendered_dom', representation: 'rendered_text', url: captured.url, capturedAt: new Date().toISOString() })
  const content = extractRuntimeWebFetchContent({ body: captured.html, url: captured.baseUrl, contentType: 'text/html' })
  return { format: 'markdown', text: content.text, unlabeledGraphics: content.unlabeledGraphics ?? 0,
    layoutDependent: content.layoutDependent === true, observation, pendingVisualTransitions: captured.pendingVisualTransitions }
}

/** Target facts and CSS appearance are observations, not inferred selected state.
 * Input values and editable content are deliberately absent. */
export function observeBrowserFeedbackTarget(element: Element): BrowserWorkbenchActionFeedbackTarget {
  const style = element.ownerDocument.defaultView!.getComputedStyle(element)
  const states: Record<string, string> = {}
  for (const name of ['aria-expanded', 'aria-pressed', 'aria-selected', 'aria-checked', 'aria-disabled', 'aria-current']) {
    const value = element.getAttribute(name)
    if (value !== null) states[name] = value
  }
  if ('checked' in element && typeof element.checked === 'boolean') states.checked = String(element.checked)
  if ('disabled' in element && typeof element.disabled === 'boolean') states.disabled = String(element.disabled)
  if (element.localName === 'select') states.selectedIndex = String((element as HTMLSelectElement).selectedIndex)
  return { tagName: element.localName, role: element.getAttribute('role'),
    text: element.getAttribute('aria-label') || (['input', 'textarea', 'select'].includes(element.localName)
      || (element as HTMLElement).isContentEditable || element.querySelector('input,textarea,[contenteditable]') ? '' : (element.textContent ?? '').trim()),
    states, appearance: { color: style.color, backgroundColor: style.backgroundColor, fontWeight: style.fontWeight },
    connected: element.isConnected }
}
