// SPDX-License-Identifier: MPL-2.0
const note = document.getElementById('note')
const save = document.getElementById('save')
const status = document.getElementById('status')
const settings = JSON.parse(document.getElementById('hbs-extension-settings')?.textContent || '{}')
document.getElementById('greeting').textContent = typeof settings.greeting === 'string' ? settings.greeting : '留下一点想法'

let requestSequence = 0
const pending = new Map()
let state = {}
let initialized = false

window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return
  if (event.data?.channel === 'hbs:app-ready' && !initialized) {
    initialized = true
    loadState()
    return
  }
  if (event.data?.channel !== 'hbs:app-result') return
  const request = pending.get(event.data.requestId)
  if (!request) return
  pending.delete(event.data.requestId)
  const result = event.data.result
  if (result?.ok) request.resolve(result.value)
  else request.reject(new Error(result?.error?.message || '便笺操作未完成'))
})

function request(type, nextState) {
  const requestId = `notebook-${++requestSequence}`
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    window.parent.postMessage({ channel: 'hbs:app', requestId, type, ...(nextState ? { state: nextState } : {}) }, '*')
  })
}

note.addEventListener('input', () => { status.textContent = '有尚未保存的内容' })
save.addEventListener('click', async () => {
  save.disabled = true
  status.textContent = '正在保存…'
  try {
    const result = await request('state:set', { ...state, note: note.value })
    state = result.state
    status.textContent = '已保存'
  } catch (error) {
    status.textContent = error.message
  } finally {
    save.disabled = false
  }
})

function loadState() {
  request('state:get').then((result) => {
    state = result.state
    note.value = typeof state.note === 'string' ? state.note : ''
    note.disabled = false
    save.disabled = false
    status.textContent = result.updatedAt ? '已读取上次保存的便笺' : '还没有保存的便笺'
  }).catch((error) => { status.textContent = error.message })
}
