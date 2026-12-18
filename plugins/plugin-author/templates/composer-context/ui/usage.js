// SPDX-License-Identifier: MPL-2.0
const usage = document.getElementById('usage')
window.addEventListener('message', event => {
  if (event.source !== parent) return
  if (event.data?.channel === 'hbs:ui-environment') {
    for (const key of ['--surface-1', '--text-primary', '--font-ui']) {
      const value = event.data.tokens?.[key]
      if (typeof value === 'string') document.documentElement.style.setProperty(key, value)
    }
    return
  }
  if (event.data?.channel !== 'hbs:app-context') return
  const { surface, telemetry } = event.data.context ?? {}
  if (surface === 'popover' && telemetry?.binding === 'session.context-usage') {
    usage.textContent = typeof telemetry.value === 'string' ? telemetry.value : '—'
  }
})
