// SPDX-License-Identifier: MPL-2.0
const pending = new Map()
const statusEl = document.getElementById('status')
const formEl = document.getElementById('note-form')
const inputEl = document.getElementById('note-input')
const saveBtn = document.getElementById('save-btn')
const clearBtn = document.getElementById('clear-btn')
let state = {}
let initialized = false

function readSettings() {
  try {
    const raw = document.getElementById('hbs-extension-settings')?.textContent
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function request(type, fields = {}) {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...fields }, '*')
  })
}

window.addEventListener('message', async (event) => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const message = event.data
  if (message.channel === 'hbs:app-result') {
    const entry = pending.get(message.requestId)
    if (!entry) return
    pending.delete(message.requestId)
    if (message.result?.ok) entry.resolve(message.result.value)
    else entry.reject(new Error(message.result?.error?.message || '宿主操作失败'))
  }
  if (message.channel === 'hbs:ui-environment') {
    for (const [key, value] of Object.entries(message.tokens ?? {})) {
      if (key.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(key, value)
      }
    }
    if (message.language) document.documentElement.lang = message.language
  }
  if (message.channel === 'hbs:app-ready' && !initialized) {
    initialized = true
    const settings = readSettings()
    inputEl.placeholder = typeof settings.placeholder === 'string' ? settings.placeholder : '记录灵感或待办…'
    try {
      const loaded = await request('state:get')
      state = loaded?.state && typeof loaded.state === 'object' ? loaded.state : {}
      inputEl.value = typeof state.note === 'string' ? state.note : ''
      inputEl.disabled = false
      saveBtn.disabled = false
      clearBtn.disabled = false
      statusEl.textContent = '已就绪'
    } catch (error) {
      statusEl.textContent = error.message
    }
  }
})

async function persistNote(note) {
  saveBtn.disabled = true
  clearBtn.disabled = true
  try {
    const saved = await request('state:set', { state: { ...state, note } })
    state = saved?.state ?? { ...state, note }
    statusEl.textContent = '已保存'
  } catch (error) {
    statusEl.textContent = error.message
  } finally {
    saveBtn.disabled = false
    clearBtn.disabled = false
  }
}

formEl.addEventListener('submit', (event) => {
  event.preventDefault()
  void persistNote(inputEl.value)
})

clearBtn.addEventListener('click', () => {
  inputEl.value = ''
  void persistNote('')
})
