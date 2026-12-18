// SPDX-License-Identifier: MPL-2.0
const pending = new Map()
const find = selector => document.querySelector(selector)
const out = find('output')
const t = (zh, en) => document.documentElement.lang.startsWith('en') ? en : zh
let operationId
function ask(type, fields = {}) {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...fields }, '*')
  })
}
window.addEventListener('message', ({ source, data }) => {
  if (source !== parent || !data) return
  if (data.channel === 'hbs:ui-environment') {
    document.documentElement.lang = data.language || 'zh-CN'
    for (const label of document.querySelectorAll('[data-en]')) {
      label.dataset.zh ??= label.textContent
      label.textContent = t(label.dataset.zh, label.dataset.en)
    }
    find('textarea').setAttribute('aria-label', t('对白', 'Dialogue'))
    for (const [name, value] of Object.entries(data.tokens ?? {})) {
      if (name.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(name, value)
    }
  }
  if (data.channel === 'hbs:app-ready' && data.capabilities?.backgroundTasksV1 === 'read-write') void refresh()
  if (data.channel !== 'hbs:app-result') return
  const request = pending.get(data.requestId)
  if (!request) return
  pending.delete(data.requestId)
  if (data.result?.ok) request.resolve(data.result.value)
  else request.reject(new Error(data.result?.error?.message ?? '请求失败'))
})
async function run(id) {
  find('#run').disabled = find('#subtitles').disabled = true
  try {
    const access = await ask('capability:inspect', { id })
    if (!access.available) throw new Error(t('请在能力路由中检查授权', 'Review access in capability routing') + ' · ' + access.reason)
    const speech = id === 'subtitles'
    const files = speech ? await ask('file-leases:pick') : []
    if (speech && !files.length) return
    operationId = crypto.randomUUID()
    out.textContent = t('处理中…', 'Processing…')
    const data = speech ? { timestamps: 'segment', language: 'zh' } : { text: find('textarea').value }
    let state = await ask('capability:run', { id, data, operationId, leaseIds: files.map(file => file.leaseId) })
    find('#stop').disabled = false
    while (state.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 300))
      state = await ask('capability:status', { operationId })
    }
    if (state.status !== 'ready') throw new Error(state.reason ?? state.status)
    out.textContent = speech ? state.value.segments.map(s => s.startMs + '–' + s.endMs + ' ms  ' + s.text).join('\n') :
      state.value.characters.join(' · ')
    await ask('capability:ack', { operationId })
  } catch (error) { out.textContent = error.message }
  finally {
    find('#run').disabled = find('#subtitles').disabled = false
    find('#stop').disabled = true
  }
}
find('#run').onclick = () => run('cast')
find('#subtitles').onclick = () => run('subtitles')
find('#stop').onclick = () => ask('capability:cancel', { operationId })

const taskId = 'speakers'
const objectId = 'dialogue'
const progress = find('#progress')
const submit = find('#submit')
const acknowledge = find('#ack')
const cancel = find('#cancel')
const reload = find('#refresh')
let timer
let busy = false
let current

async function submitDialogue() {
  const text = find('textarea').value.trim()
  if (!text) throw new Error(t('请先填写对白。', 'Enter some dialogue first.'))
  // Reserve the revision before submission so a lost reply cannot run the same text twice.
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  const digest = Array.from(new Uint8Array(hash)).join('.')
  const prior = (await ask('state:get')).state ?? {}
  const revision = prior.digest === digest ? prior.revision : (prior.revision ?? 0) + 1
  if (prior.digest !== digest) await ask('state:set', { state: { ...prior, digest, revision } })
  await ask('background:put', { taskId, source: { objectId, revision, data: { text } } })
  await ask('background:run', { taskId, objectId })
}

async function refresh(action) {
  if (busy) return
  clearTimeout(timer)
  busy = true
  const anchor = document.activeElement
  submit.disabled = reload.disabled = acknowledge.disabled = cancel.disabled = true
  try {
    if (action) await action()
    const access = await ask('background:inspect', { taskId })
    const task = (await ask('background:list')).items.find(item => item.id === taskId)
    current = task?.runs.find(item => item.objectId === objectId)
    const active = ['queued', 'computing', 'submitting', 'waiting', 'delivering'].includes(current?.status)
    submit.disabled = !access.available || !task?.triggers.includes('manual') || active || current?.status === 'ready'
    acknowledge.hidden = current?.status !== 'ready' || !access.available
    cancel.hidden = !active || !task?.authorized
    cancel.disabled = acknowledge.disabled = false
    const message = !task?.authorized ? t('请在任务中心授权手动运行。', 'Allow manual runs in Tasks.')
      : task.paused ? t('任务已暂停。', 'Task paused.')
        : !access.available ? t('请检查后台提供方授权。', 'Review the background provider grant.')
          : !current ? t('等待提交', 'Awaiting input')
            : active ? t('正在处理…', 'Processing…')
              : current.status === 'ready' ? t('待领取', 'Ready to collect')
                : current.status === 'completed' ? t('已领取', 'Collected')
                  : current.status === 'cancelled' ? t('已取消', 'Cancelled')
                    : t('请到任务中心核对。', 'Check the task center.')
    progress.textContent = current ? 'v' + current.sourceRevision + ' · ' + message : message
    find('#result').textContent = current?.result?.characters?.join(' · ') ?? ''
    if (active && access.available) timer = setTimeout(refresh, 600)
  } catch (error) {
    progress.textContent = error.message
    find('#result').textContent = ''
    acknowledge.hidden = cancel.hidden = true
  } finally {
    busy = false
    reload.disabled = false
    if (action && document.activeElement === document.body) {
      const next = anchor?.matches('button:enabled:not([hidden])') ? anchor : reload
      next.focus({ preventScroll: true })
    }
  }
}
submit.onclick = () => refresh(submitDialogue)
reload.onclick = () => refresh()
acknowledge.onclick = () => refresh(() => ask('background:ack', { taskId, deliveryId: current.deliveryId }))
cancel.onclick = () => refresh(() => ask('background:cancel', { taskId, runId: current.id, expectedRevision: current.revision }))
