// SPDX-License-Identifier: MPL-2.0
const pending = new Map()
const objectId = 'chapter-1'
const byId = id => document.getElementById(id)
const notice = byId('notice')
const text = byId('chapter')
const names = { summary: ['章节摘要', 'Summary'], keywords: ['章节关键词', 'Keywords'] }
const status = {
  queued: '排队中', submitting: '正在提交', waiting: '等待服务', computing: '正在生成',
  delivering: '正在交付', ready: '待领取', completed: '已完成', failed: '失败',
  blocked: '暂不可用', cancelled: '已取消', stopping: '正在停止', unknown: '待核对',
  unchanged: '无变化', superseded: '已被新版本替代',
}
const active = ['queued', 'submitting', 'waiting', 'computing', 'delivering', 'stopping']
let connected = false, busy = false, tasks = [], state = {}, timer, refreshId = 0
const t = (zh, en) => document.documentElement.lang.startsWith('zh') ? zh : en
function reason(code) {
  switch (code) {
    case 'background_revision_changed': return t('进度已更新，请核对后重试。', 'Progress changed. Review it and try again.')
    case 'background_not_authorized': return t('请在任务中心检查授权。', 'Check access in the task center.')
    case 'background_paused': return t('请先在任务中心恢复任务。', 'Resume this task in the task center first.')
    case 'background_no_source': return t('请先提交章节正文。', 'Submit the chapter text first.')
    case 'budget': return t('已达到用量限额', 'Usage limit reached')
    case 'completion_unknown': return t('请在任务中心核对作业状态', 'Check the job in the task center')
    case 'delivery_failed': return t('请在任务中心重试交付', 'Retry delivery in the task center')
    case 'execution_failed': return t('请在任务中心查看失败记录', 'Review the failure in the task center')
    case 'cancelled': return ''
    default: return code
  }
}

function request(type, fields = {}) {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...fields }, '*')
  })
}

window.addEventListener('message', ({ source, data }) => {
  if (source !== parent || !data) return
  if (data.channel === 'hbs:app-result') {
    const call = pending.get(data.requestId)
    if (!call) return
    pending.delete(data.requestId)
    if (data.result?.ok) call.resolve(data.result.value)
    else call.reject(new Error(reason(data.result?.error?.message) || t('请求失败', 'Request failed')))
  }
  if (data.channel === 'hbs:ui-environment') {
    for (const [key, value] of Object.entries(data.tokens ?? {})) {
      if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value)
    }
    document.documentElement.lang = data.language || 'zh-CN'
    render()
  }
  if (data.channel !== 'hbs:app-ready' || connected) return
  if (data.ui?.version === 1 && data.ui.modules.includes('controls')) {
    const style = document.createElement('link')
    style.rel = 'stylesheet'
    style.href = '/__hbs-ui/v1/controls.css'
    document.head.append(style)
  }
  if (data.capabilities?.backgroundTasksV1 !== 'read-write') {
    notice.textContent = t('当前工作台未提供后台任务。', 'Background tasks are unavailable in this workbench.')
    return
  }
  connected = true
  void refresh()
})

function allowed(task, trigger) {
  return task.authorized && !task.paused && (!trigger || task.triggers.includes(trigger))
}

function render() {
  text.placeholder = t('粘贴本章的新版本', 'Paste the revised chapter')
  byId('refresh').disabled = !connected || busy
  byId('put').disabled = busy || !tasks.some(task => allowed(task)) || !text.value.trim()
  byId('event').disabled = busy || !tasks.some(task => allowed(task, 'event')) || !text.value.trim()
  byId('revision').textContent = state.revision ? t('当前版本 ', 'Revision ') + state.revision : ''
  for (const task of tasks) {
    if (!Object.hasOwn(names, task.id)) continue
    if (!byId(task.id)) {
      const section = document.querySelector('template').content.firstElementChild.cloneNode(true)
      section.id = task.id
      byId('tasks').append(section)
    }
    const field = selector => byId(task.id).querySelector(selector)
    const run = task.runs.find(item => item.objectId === objectId)
    const running = active.includes(run?.status)
    field('h2').textContent = t(...names[task.id])
    field('.status').textContent = !task.authorized ? t('请在任务中心授权', 'Enable in the task center')
      : task.paused ? t('已暂停', 'Paused')
        : run ? ['v' + run.sourceRevision, t(status[run.status], run.status), reason(run.reason)].filter(Boolean).join(' · ')
          : t('尚未运行', 'No runs yet')
    field('progress').hidden = !running
    if (running && run.progress !== undefined) field('progress').value = run.progress
    else field('progress').removeAttribute('value')
    const result = run?.result
    field('.result').textContent = result?.summary ?? (Array.isArray(result?.keywords)
      ? result.keywords.join(' · ') + t('（' + result.characters + ' 字）', ' (' + result.characters + ' characters)') : '')
    field('.run').hidden = !allowed(task, 'manual') || running
    field('.run').disabled = busy || (!text.value.trim() && !state.revision)
    field('.run').onclick = () => perform(async () => {
      if (text.value.trim()) await submit([task], 'put')
      await request('background:run', { taskId: task.id, objectId })
    })
    field('.cancel').hidden = !running || run.status === 'stopping'
    field('.cancel').disabled = busy
    field('.cancel').onclick = () => perform(() => request('background:cancel', {
      taskId: task.id, runId: run.id, expectedRevision: run.revision,
    }))
    field('.ack').hidden = !allowed(task) || run?.status !== 'ready' || !run.deliveryId
    field('.ack').disabled = busy
    field('.ack').onclick = () => perform(() => request('background:ack', {
      taskId: task.id, deliveryId: run.deliveryId,
    }))
  }
  for (const node of document.querySelectorAll('[data-en]')) {
    node.dataset.zh ??= node.textContent
    node.textContent = t(node.dataset.zh, node.dataset.en)
  }
}

function report(error) {
  notice.toggleAttribute('data-error', !!error)
  notice.textContent = error?.message ?? ''
}

async function refresh() {
  clearTimeout(timer)
  const id = ++refreshId
  try {
    const [listing, saved] = await Promise.all([request('background:list'), request('state:get')])
    if (id !== refreshId) return
    tasks = listing.items
    state = saved.state ?? {}
    render()
    if (tasks.some(task => task.runs.some(run => active.includes(run.status)))) {
      timer = setTimeout(refresh, 650)
    }
  } catch (error) { if (id === refreshId) report(error) }
}

async function perform(action) {
  if (busy) return
  const trigger = document.activeElement
  busy = true
  clearTimeout(timer)
  refreshId++
  report()
  render()
  try { await action() }
  catch (error) { report(error) }
  finally {
    busy = false
    await refresh()
    if (document.activeElement === document.body) {
      const next = trigger?.matches('button:enabled:not([hidden])') ? trigger : byId('refresh')
      next.focus({ preventScroll: true })
    }
  }
}

// A retry of the same text must reuse its source revision. Only persist the
// fingerprint here. Chapter content goes directly to the authorized tasks.
async function submit(targets, operation) {
  const value = text.value.trim()
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  const digest = Array.from(new Uint8Array(hash)).join('.')
  const current = (await request('state:get')).state ?? {}
  const revision = current.digest === digest ? current.revision : (current.revision ?? 0) + 1
  // Reserve the revision before a page can close mid-submission. A retry
  // then resolves to the same identity even when the response was lost.
  if (current.digest !== digest) await request('state:set', { state: { ...current, revision, digest } })
  const source = { objectId, revision, data: { text: value } }
  const failures = []
  for (const task of targets) {
    try { await request('background:' + operation, { taskId: task.id, source }) }
    catch (error) { failures.push(t(...names[task.id]) + ' · ' + error.message) }
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

text.addEventListener('input', render)
byId('refresh').onclick = () => { report(); void refresh() }
byId('event').onclick = () => perform(() => submit(tasks.filter(task => allowed(task, 'event')), 'event'))
byId('put').onclick = () => perform(() => submit(tasks.filter(task => allowed(task)), 'put'))
