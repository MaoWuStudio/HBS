// SPDX-License-Identifier: MPL-2.0
// The parent owns the iframe element, including its resolved src and CSS box.
export function frameOffsetScript(url: string, origin: string): string {
  return `(() => {
    const frames = Array.from(document.querySelectorAll('iframe')).filter(frame => {
      const rect = frame.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && getComputedStyle(frame).visibility === 'visible'
    })
    const frame = frames.find(item => item.src === ${JSON.stringify(url)})
      ?? frames.find(item => { try { return new URL(item.src).origin === ${JSON.stringify(origin)} } catch { return false } })
      ?? (frames.length === 1 ? frames[0] : undefined)
    if (!frame) return null
    const rect = frame.getBoundingClientRect(), style = getComputedStyle(frame)
    return { x: rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
             y: rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) }
  })()`
}
