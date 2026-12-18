const byId = id => document.getElementById(id)
const pending = new Map()
let version = 0, sequence = 0, selected, custom
function send(type, data) {
  return new Promise((resolve, reject) => {
    const requestId = String(++sequence)
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...data }, '*')
  })
}
function query() {
  const roleId = byId('actor').value
  return { scope: { purpose: 'dialogue', objectId: 'harbor', roleId, inputTarget: 'reply',
    sessionKey: 'harbor-' + roleId, stateVersion: String(version) },
  localOnly: byId('local').checked, parameters: ['thinkingTier', 'contextWindow', 'maxOutputTokens'] }
}
let attempt
function show(value) {
  attempt = undefined
  selected = value
  byId('run').disabled = !value?.available
  byId('state').textContent = !value ? '尚未选择模型' : !value.available ? '已保存的目标不可用，请重新选择'
    : (value.persistent ? '已保存 · ' : '本次使用 · ') + value.label + (value.thinkingTier ? ' · ' + value.thinkingTier : '')
}
async function action(fn) {
  const start = version
  try { await fn(() => version === start) }
  catch (error) { if (start === version) byId('state').textContent = error.message }
}
function load(rebind = false) {
  version++
  show(null)
  byId('state').textContent = '正在读取偏好…'
  byId('open').disabled = byId('once').disabled = true
  byId('catalog').replaceChildren()
  return action(async current => {
    await send('model-picker:invalidate', { inputTarget: 'reply' })
    if (!current()) return
    if (rebind) byId('state').textContent = '已导入条件，请在本机重新选择模型'
    else {
      const saved = await send('model-picker:read', { query: query() })
      if (!current()) return
      show(saved)
    }
    byId('open').disabled = byId('once').disabled = false
    if (!custom) return
    const items = await send('model-picker:list', { query: query() })
    if (!current()) return
    for (const item of items) {
      const button = document.createElement('button')
      button.textContent = item.label + ' · ' + item.source
      button.disabled = !item.available
      button.onclick = () => openChooser(true, item.candidate)
      byId('catalog').append(button)
    }
  })
}
function openChooser(persist, candidate) {
  return action(async current => {
    const result = await send('model-picker:open', { query: query(), persist, candidate })
    if (result && current()) show(result)
  })
}
byId('actor').onchange = () => load()
byId('local').onchange = () => load(true)
byId('open').onclick = () => openChooser(true)
byId('once').onclick = () => openChooser(false)
byId('export').onclick = () => {
  byId('preferences').value = JSON.stringify({ role: byId('actor').value, localOnly: byId('local').checked }, null, 2)
}
byId('import').onclick = () => action(async () => {
  const prefs = JSON.parse(byId('preferences').value)
  if (!['guide', 'pilot'].includes(prefs.role) || typeof prefs.localOnly !== 'boolean') throw new Error('请检查偏好格式')
  byId('actor').value = prefs.role
  byId('local').checked = prefs.localOnly
  await load(true)
})
byId('run').onclick = () => action(async current => {
  if (!selected?.available || attempt) return
  const active = attempt = { sessionKey: selected.scope.sessionKey, turnId: undefined, early: new Map() }
  byId('run').disabled = true
  try {
    const result = await send('agent-runtime:run-turn', { request: { ephemeral: true, sessionKey: active.sessionKey,
      modelBinding: { ref: selected.ref, scope: selected.scope }, inputText: '请只回答：就绪。' } })
    if (!current() || active !== attempt) return
    active.turnId = result.turnId
    byId('state').textContent = '请求已提交'
    if (active.early.has(active.turnId)) complete(active.early.get(active.turnId))
    active.early.clear()
  } catch (error) {
    if (current() && active === attempt) {
      attempt = undefined
      byId('run').disabled = !selected?.available
      throw error
    }
  }
})
function complete(event) {
  if (!attempt || event?.sessionKey !== attempt.sessionKey ||
    !['turn_completed', 'turn_failed'].includes(event.type)) return
  if (!attempt.turnId) {
    attempt.early.set(event.turnId, event)
    return
  }
  if (attempt.turnId !== event.turnId) return
  attempt = undefined
  byId('run').disabled = !selected?.available
  byId('state').textContent = event.type === 'turn_completed'
    ? selected.label + ' · ' + (event.text || '请求已完成') : event.error || '请求未完成'
}
window.addEventListener('message', ({ source, data }) => {
  if (source !== parent) return
  if (data?.channel === 'hbs:workbench-changed' && data.capability === 'agentRuntimeV1') {
    complete(data.value)
  } else if (data?.channel === 'hbs:ui-environment') {
    for (const [name, value] of Object.entries(data.tokens ?? {})) document.documentElement.style.setProperty(name, value)
  } else if (data?.channel === 'hbs:app-ready' && data.capabilities?.modelPickerV1) {
    custom = data.capabilities.modelPickerV1 === 'read'
    byId('source').textContent = custom ? '自绘模型选择' : '宿主模型选择'
    void load()
  } else if (data?.channel === 'hbs:app-result' && pending.has(data.requestId)) {
    const { resolve, reject } = pending.get(data.requestId)
    pending.delete(data.requestId)
    if (data.result.ok) resolve(data.result.value)
    else reject(new Error(data.result.error.message))
  }
})
