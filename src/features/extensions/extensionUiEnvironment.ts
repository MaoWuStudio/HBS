// SPDX-License-Identifier: MPL-2.0
interface UiEnvironment {
  readonly tokens: Readonly<Record<string, string>>
  readonly theme: string
  readonly language: string
}

let snapshot: UiEnvironment | undefined
let dirty = false
let observer: MutationObserver | undefined
let frame: number | undefined
const listeners = new Set<() => void>()

function measure(): UiEnvironment {
  const root = document.documentElement, style = getComputedStyle(document.body)
  const names = new Set(['--surface-1', '--surface-2', '--text-primary', '--text-secondary', '--text-tertiary', '--border-subtle', '--selected', '--accent', '--danger', '--font-ui', '--font-family', '--font-mono', '--hbs-code-font-size', '--hbs-content-font-size', '--hbs-ui-font-size'])
  for (let index = 0; index < style.length; index += 1) if (style.item(index).startsWith('--')) names.add(style.item(index))
  return {
    tokens: Object.fromEntries([...names].map(name => [name, style.getPropertyValue(name)]).filter(([, value]) => value.trim())),
    theme: root.dataset.hbsTheme ?? root.dataset.themePreset ?? root.dataset.theme ?? 'light',
    language: root.lang || 'zh-CN',
  }
}

/** Frame load replay can precede the pending observer frame; give that new
 * document current values without consuming notifications for other frames. */
export function readExtensionUiEnvironment(popover = false): UiEnvironment {
  const environment = snapshot && !dirty ? snapshot : measure()
  if (!popover) return environment
  // Preserve public theme tokens, including typography and package-defined colors, without publishing resource locations.
  const resourceLocation = /url\s*\(|(?:^|[\s"'(])(?:[a-z][a-z\d+.-]*:\/\/|[a-z]:[\\/]|\\\\|\/(?![\s\d])|~\/|\.\.?[\\/])/iu
  const tokens = Object.fromEntries(Object.entries(environment.tokens).filter(([, value]) => !resourceLocation.test(value)))
  return { ...environment, tokens }
}

/** All installed frames observe the same Host UI environment. Parked frames
 * retain their state, while unrelated body attributes no longer refresh them. */
export function observeExtensionUiEnvironment(listener: () => void): () => void {
  listeners.add(listener)
  if (!observer) {
    snapshot = measure()
    observer = new MutationObserver(() => {
      dirty = true
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        const next = measure(), previous = snapshot
        dirty = false
        if (previous && next.theme === previous.theme && next.language === previous.language
          && Object.keys(next.tokens).length === Object.keys(previous.tokens).length
          && Object.entries(next.tokens).every(([name, value]) => previous.tokens[name] === value)) return
        snapshot = next
        for (const notify of listeners) notify()
      })
    })
    observer.observe(document.documentElement, { attributes: true })
    observer.observe(document.body, { attributes: true })
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size) return
    observer?.disconnect(); observer = undefined
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined; snapshot = undefined; dirty = false
  }
}
