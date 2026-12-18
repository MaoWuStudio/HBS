// SPDX-License-Identifier: MPL-2.0
(() => {
  const pending = new Map()
  const element = (id) => document.getElementById(id)
  let snapshot = null
  let editing = false
  let saving = false
  const format = (tokens) => tokens === null ? '未知' : Number(tokens).toLocaleString()
  const status = (text, error = false) => { element('status').textContent = text; element('status').dataset.error = String(error) }
  const request = (type, change = {}) => new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID()
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...change }, '*')
  })
  const render = (next) => {
    snapshot = next
    element('scope').textContent = next.scope === 'draft' ? '绑定到新对话草稿' : `绑定会话：${next.sessionTitle || '会话'}`
    element('capacity').textContent = format(next.modelCapacityTokens)
    element('effective').textContent = format(next.effectiveInputBudgetTokens)
    element('model').textContent = next.modelId || '模型容量尚未确定'
    element('automatic').checked = next.inputBudgetTokens === null
    element('budget').disabled = next.inputBudgetTokens === null
    element('budget').value = next.inputBudgetTokens === null ? '' : String(next.inputBudgetTokens)
    editing = false
  }
  const refresh = async () => {
    try { render(await request('context-policy:get')); status('') }
    catch (error) { status(error.message, true) }
  }
  window.addEventListener('message', (event) => {
    if (event.source !== parent || !event.data || typeof event.data !== 'object') return
    const message = event.data
    if (message.channel === 'hbs:app-ready') {
      document.querySelector('button[type="submit"]').disabled = message.capabilities?.contextPolicyV1 !== 'read-write'
      void refresh(); return
    }
    if (message.channel === 'hbs:context-policy-changed') {
      if (!editing && !saving) void refresh()
      return
    }
    if (message.channel !== 'hbs:app-result') return
    const waiter = pending.get(message.requestId)
    if (!waiter) return
    pending.delete(message.requestId)
    if (message.result?.ok) waiter.resolve(message.result.value)
    else waiter.reject(new Error(message.result?.error?.code === 'conflict' ? '设置或模型已变化，请刷新后再应用。' : message.result?.error?.message || '请求暂不可用。'))
  })
  element('automatic').addEventListener('change', () => { editing = true; element('budget').disabled = element('automatic').checked })
  element('budget').addEventListener('input', () => { editing = true })
  element('refresh').addEventListener('click', () => { void refresh() })
  element('policy-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!snapshot || saving) return
    const inputBudgetTokens = element('automatic').checked ? null : Number(element('budget').value)
    if (inputBudgetTokens !== null && (!Number.isSafeInteger(inputBudgetTokens) || inputBudgetTokens <= 0)) { status('请输入正整数预算，或选择跟随模型容量。', true); return }
    saving = true
    try {
      render(await request('context-policy:update', { expectedRevision: snapshot.revision, inputBudgetTokens }))
      status('已保存，将从下一轮开始采用。')
    } catch (error) { status(error.message, true) }
    finally { saving = false }
  })
})()
