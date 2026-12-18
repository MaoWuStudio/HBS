// SPDX-License-Identifier: MPL-2.0
/** Cooperate with Host navigation bindings without forwarding arbitrary keyboard input. */
let bindings: Array<{ command: string; binding: string }> = []
window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const message = event.data
  if (event.source !== parent || !message || typeof message !== 'object' || !('channel' in message) || message.channel !== 'hbs:ui-environment' || !('shortcuts' in message) || !Array.isArray(message.shortcuts)) return
  bindings = message.shortcuts.filter((value: unknown): value is { command: string; binding: string } => Boolean(value && typeof value === 'object'
    && 'command' in value && typeof value.command === 'string' && 'binding' in value && typeof value.binding === 'string'))
})
document.addEventListener('keydown', event => {
  if (event.repeat || event.defaultPrevented || event.isComposing) return
  if (!event.ctrlKey && !event.metaKey && !event.altKey && event.target instanceof Element && event.target.closest('input,textarea,[contenteditable="true"]')) return
  const selected = bindings.find(({ binding }) => {
    const parts = binding.toLowerCase().split('+').map(part => part.trim()), key = parts.pop()
    return Boolean(key) && (event.ctrlKey || event.metaKey) === (parts.includes('ctrl') || parts.includes('control'))
      && event.shiftKey === parts.includes('shift') && event.altKey === parts.includes('alt')
      && (event.key === '+' ? 'plus' : event.key.toLowerCase()) === key
  })
  if (!selected) return
  event.preventDefault()
  // Opaque plugin frames can have Web Crypto without the secure-context randomUUID method.
  const requestId = 'shortcut-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), word => word.toString(16).padStart(8, '0')).join('')
  parent.postMessage({ channel: 'hbs:app', requestId, type: 'workbench:shortcut', command: selected.command }, '*')
})
