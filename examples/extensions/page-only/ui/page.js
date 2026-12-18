// SPDX-License-Identifier: MPL-2.0
const pending = new Map()
const status = document.getElementById('status')
const button = document.getElementById('increment')
const another = document.getElementById('another')
const count = document.getElementById('count')
let state = {}, initialized = false

// The sandbox has an opaque origin. Check the parent Window and correlate requests.
window.addEventListener('message', async event => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const message = event.data
  if (message.channel === 'hbs:app-result') {
    const call = pending.get(message.requestId)
    if (!call) return
    pending.delete(message.requestId)
    if (message.result?.ok) call.resolve(message.result.value)
    else call.reject(new Error(message.result?.error?.message || '宿主操作不可用'))
  }
  if (message.channel === 'hbs:ui-environment') {
    for (const [key, value] of Object.entries(message.tokens ?? {})) {
      if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value)
    }
    document.documentElement.lang = message.language
  }
  if (message.channel === 'hbs:app-ready' && !initialized) {
    initialized = true
    another.hidden = message.capabilities?.workbenchV1 !== 'self'
    try {
      state = (await request('state:get')).state
      count.value = String(typeof state.count === 'number' ? state.count : 0)
      status.textContent = '已连接'
      button.disabled = false
    } catch (error) { status.textContent = error.message }
  }
})

function request(type, fields = {}) {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...fields }, '*')
  })
}

button.addEventListener('click', async () => {
  button.disabled = true
  try {
    const value = typeof state.count === 'number' ? state.count : 0
    state = (await request('state:set', { state: { ...state, count: value + 1 } })).state
    count.value = String(state.count)
    status.textContent = '已保存'
  } catch (error) { status.textContent = error.message }
  finally { button.disabled = false }
})
another.addEventListener('click', () => { void request('workbench:open-instance').catch(error => { status.textContent = error.message }) })
