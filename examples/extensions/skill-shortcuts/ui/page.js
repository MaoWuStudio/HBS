// SPDX-License-Identifier: MPL-2.0
const enabled = document.querySelector('#enabled')
const draft = document.querySelector('#draft')
const send = document.querySelector('#send')
const result = document.querySelector('#result')
const calls = new Map()
let active = false
const checked = () => enabled.getAttribute('aria-checked') === 'true'
let pendingSession
let ready = false

function request(type, fields = {}) {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    calls.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...fields }, '*')
  })
}

async function slot() {
  const entries = await request('agent-runtime:list-shortcuts', { slotId: 'shop-shortcuts.composer' })
  return entries.find(item => item.id === 'check')
}

function refresh() {
  send.disabled = !active || enabled.disabled || !checked() || !draft.value.trim() || Boolean(pendingSession)
}

async function load() {
  try {
    const { state } = await request('state:get')
    active = Boolean(await slot())
    enabled.setAttribute('aria-checked', String(active && state?.review !== false))
    enabled.disabled = !active
    if (!active) result.textContent = '商品校对入口当前不可用'
    refresh()
  } catch (error) { result.textContent = error.message }
}

enabled.onclick = async () => {
  const review = !checked()
  enabled.disabled = true
  send.disabled = true
  try {
    const { state } = await request('state:get')
    await request('state:set', { state: { ...state, review } })
    enabled.setAttribute('aria-checked', String(review))
  } catch (error) {
    result.textContent = error.message
  } finally { enabled.disabled = false; refresh() }
}
draft.oninput = refresh
send.onclick = async () => {
  const inputText = draft.value.trim()
  if (send.disabled || !inputText) return
  pendingSession = crypto.randomUUID()
  result.textContent = '正在校对…'
  refresh()
  try {
    const selected = await slot()
    if (!selected || !checked()) throw new Error('请重新检查商品校对设置')
    await request('agent-runtime:run-turn', { request: {
      sessionKey: pendingSession, inputText, title: selected.name,
      envelopeMode: 'bare', skills: [selected.id], mcpServers: [],
    } })
  } catch (error) {
    result.textContent = error.message
    pendingSession = undefined
    refresh()
  }
}

window.addEventListener('message', ({ source, data }) => {
  if (source !== parent) return
  if (data?.channel === 'hbs:ui-environment') {
    for (const [name, value] of Object.entries(data.tokens ?? {})) {
      if (name.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(name, value)
    }
  } else if (data?.channel === 'hbs:app-ready' && !ready && data.capabilities?.agentRuntimeV1) {
    ready = true
    void load()
  } else if (data?.channel === 'hbs:app-result' && calls.has(data.requestId)) {
    const call = calls.get(data.requestId)
    calls.delete(data.requestId)
    if (data.result.ok) call.resolve(data.result.value)
    else call.reject(new Error(data.result.error.message))
  } else if (data?.channel === 'hbs:workbench-changed' && data.capability === 'agentRuntimeV1' &&
    pendingSession && data.value?.sessionKey === pendingSession && ['turn_completed', 'turn_failed'].includes(data.value.type)) {
    result.textContent = data.value.error ?? data.value.text ?? ''
    pendingSession = undefined
    refresh()
  }
})
