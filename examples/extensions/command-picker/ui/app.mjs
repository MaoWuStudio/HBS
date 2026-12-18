// SPDX-License-Identifier: MPL-2.0
const element = (selector) => document.querySelector(selector)
const draft = element('textarea'),
  project = element('select'),
  status = element('output')
const requests = new Map(),
  drafts = new Map()
let sequence = 0,
  revision = 0,
  key = project.value,
  custom = false
function send(type, data = {}) {
  const requestId = String(++sequence)
  return new Promise((resolve, reject) => {
    requests.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...data }, '*')
  })
}
const target = () => ({ projectId: key, objectId: key, inputTarget: 'reply', revision: String(revision) })
async function refresh() {
  if (!custom) return
  const snapshot = target()
  try {
    const { items } = await send('command-picker:list', { target: snapshot })
    if (snapshot.revision !== String(revision)) return
    element('section').replaceChildren(
      ...items.map((item) => {
        const button = document.createElement('button')
        button.textContent = item.label
        button.dataset.place = item.place
        button.onclick = () => choose(snapshot.revision === String(revision) ? item.candidate : undefined)
        return button
      }),
    )
  } catch (error) {
    status.textContent = error.message
  }
}
async function choose(candidate, layout = false) {
  const snapshot = target()
  const { selectionStart: start, selectionEnd: end } = draft
  try {
    const answer = await send('command-picker:open', { target: snapshot, candidate, layout })
    if (!answer || snapshot.revision !== String(revision) || answer.kind !== 'draft') return
    draft.setRangeText(answer.text, start, end, 'end')
    drafts.set(key, draft.value)
    revision++
    draft.focus()
    status.textContent = '已填入草稿'
  } catch (error) {
    status.textContent = error.message
  } finally {
    await refresh()
  }
}
element('#open').onclick = () => choose()
element('#layout').onclick = () => choose(undefined, true)
draft.oninput = () => {
  revision++
  drafts.set(key, draft.value)
}
project.onchange = () => {
  key = project.value
  revision++
  draft.value = drafts.get(key) ?? ''
  element('section').replaceChildren()
  void send('command-picker:invalidate').then(refresh)
}
window.addEventListener('message', ({ source, data }) => {
  if (source !== parent) return
  if (data?.channel === 'hbs:ui-environment') {
    for (const [name, value] of Object.entries(data.tokens ?? {}))
      document.documentElement.style.setProperty(name, value)
  } else if (data?.channel === 'hbs:app-ready' && data.capabilities?.commandPickerV1) {
    custom = data.capabilities.commandPickerV1 === 'read'
    element('#open').disabled = element('#layout').disabled = false
    void refresh()
  } else if (data?.channel === 'hbs:app-result' && requests.has(data.requestId)) {
    const { resolve, reject } = requests.get(data.requestId)
    requests.delete(data.requestId)
    if (data.result.ok) resolve(data.result.value)
    else reject(new Error(data.result.error.message))
  }
})
