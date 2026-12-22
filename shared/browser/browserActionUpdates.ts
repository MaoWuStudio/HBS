// SPDX-License-Identifier: MPL-2.0

// Serialized by Playwright. Keep the state on a private JSHandle in the
// document that received the input. Never install globals or wrap page APIs.
export function watchBrowserActionUpdates(scope?: Node) {
  let started = false
  let disposed = false
  let lastChange: number | undefined
  let wake: (() => void) | undefined
  const input = (event: Event) => {
    if (!event.isTrusted) return
    started = true
    // Editing form properties does not necessarily mutate the DOM. It is
    // evidence about the control, never about a separate result region.
    if (!scope && (event.type === 'input' || event.type === 'change')) {
      lastChange = performance.now()
      wake?.()
    }
  }
  const events = ['pointerdown', 'click', 'keydown', 'input', 'change', 'drop']
  const meaningful = (record: MutationRecord) => {
    const element = record.target.nodeType === Node.ELEMENT_NODE ? record.target as Element : record.target.parentElement
    if (!element || element.closest('script,style,[data-hbs-agent-pointer]')) return false
    if (scope && !scope.contains(element)) return false
    if (record.type !== 'childList') return true
    return [...record.addedNodes, ...record.removedNodes].some(node =>
      node.nodeType === Node.TEXT_NODE || node instanceof Element && !node.matches('script,style,[data-hbs-agent-pointer]'))
  }
  const observer = new MutationObserver(records => {
    if (!started || !records.some(meaningful)) return
    lastChange = performance.now()
    wake?.()
  })
  observer.observe(document, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['hidden', 'open', 'aria-hidden', 'aria-expanded', 'aria-checked', 'aria-selected', 'aria-pressed', 'aria-busy'],
  })
  for (const name of events) document.addEventListener(name, input, true)
  return {
    wait({ budget, sinceResponse }: { budget: number; sinceResponse?: number }) {
      if (disposed || budget <= 0) return
      return new Promise<void>(resolve => {
        // Keep the caller's entire observation window when no effect has
        // arrived. A burst of updates restarts the quiet period (e.g. a
        // placeholder followed by debounced results).
        const quietMs = 200
        const start = performance.now()
        const deadline = start + budget
        const response = sinceResponse === undefined ? -Infinity : start - sinceResponse
        let timer: number
        const finish = () => {
          clearTimeout(timer)
          wake = undefined
          resolve()
        }
        const check = () => {
          clearTimeout(timer)
          const now = performance.now()
          if (disposed || now >= deadline) { finish(); return }
          const remaining = lastChange === undefined ? Infinity : Math.max(response, lastChange) + quietMs - now
          if (remaining <= 0 && document.readyState !== 'loading' &&
            (!scope || scope.isConnected) &&
            !document.querySelector('[aria-busy="true"],progress:not([value])')) { finish(); return }
          timer = window.setTimeout(check, Math.min(deadline - now, remaining > 0 ? remaining : Infinity))
        }
        wake = check
        check()
      })
    },
    dispose() {
      disposed = true
      observer.disconnect()
      for (const name of events) document.removeEventListener(name, input, true)
      wake?.()
    },
  }
}
