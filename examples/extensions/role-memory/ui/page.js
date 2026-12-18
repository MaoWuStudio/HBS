// SPDX-License-Identifier: MPL-2.0
// This demo makes no model calls. Only the plugin knows which event a character experienced.
const $ = id => document.getElementById(id)
const controls = document.querySelector('fieldset')
const pending = new Map()
let active
function request(method, request) {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, {resolve, reject})
    parent.postMessage({channel:'hbs:app', type:'agent-runtime:' + method, requestId, request}, '*')
  })
}
window.addEventListener('message', ({source, data}) => {
  if (source !== parent || !data) return
  if (data.channel === 'hbs:app-ready') {
    controls.disabled = !data.capabilities?.agentRuntimeV1
    $('status').textContent = controls.disabled ? '未授权会话能力' : '选择版本，首次使用请建立存档。'
  }
  if (data.channel !== 'hbs:app-result') return
  const call = pending.get(data.requestId)
  pending.delete(data.requestId)
  if (data.result.ok) call?.resolve(data.result.value)
  else call?.reject(new Error(data.result.error?.message ?? '操作失败'))
})
const timeline = () => ({instanceId:active.instanceId, timelineId:active.timelineId, revision:active.revision})
const scope = subjectId => ({...timeline(), subjectId})
const subjects = version => [
  {subjectId:'guard', cardVersion:version, roleInstructions:version === 'first' ? '你在山门值夜，只描述自己看到的行踪。' : '你负责巡山，按行进顺序记录见闻。'},
  {subjectId:'abbot', cardVersion:version, roleInstructions:'你负责保管藏书，只陈述已核对的情况。'},
]
async function render() {
  const subjectId = $('actor').value
  const report = await request('context', {sessionKey:'chapter', scope:scope(subjectId)})
  $('version').textContent = '角色卡 ' + report.preview.cardVersion + ' · 时间线 ' + active.revision
  $('card').textContent = active.subjects.find(s => s.subjectId === subjectId).roleInstructions
  $('notes').textContent = report.preview.memory.text || '尚无见闻'
  $('preview').textContent = JSON.stringify(report.preview,null,2)
  $('restore').disabled = !active.checkpoints.length
  $('play').hidden = false
}
function bind(id, task, event = 'click') {
  $(id).addEventListener(event, async () => {
    controls.disabled = true
    $('status').textContent = ''
    try { await task(); if (active) await render() }
    catch (error) { $('status').textContent = error.message; $('play').hidden = true; active = undefined }
    finally { controls.disabled = false }
  })
}
bind('book', () => { active = undefined; $('play').hidden = true }, 'change')
bind('actor', () => {}, 'change')
for (const action of ['create','inspect']) bind(action === 'create' ? 'create' : 'open', async () => {
  const instanceId = $('book').value
  active = await request('instance',{action,instanceId,...(action === 'create' && {subjects:subjects(instanceId)})})
  $('actor').replaceChildren(...active.subjects.map(s => new Option(s.subjectId === 'guard' ? '守卫' : '掌门',s.subjectId)))
})
const save = (subjectId,id,text) => request('memory',{action:'save', scope:scope(subjectId),entry:{id,topic:'见闻',text}})
bind('see', () => {
  const actor = $('actor').value
  return save(actor,'private', actor === 'guard' ? '夜里有人从东门离开。' : '藏书楼少了一卷书。')
})
bind('hear', () => save($('actor').value,'notice','告示写着明天辰时封山。'))
bind('checkpoint', async () => {
  active = await request('instance',{action:'checkpoint',...timeline()})
  $('status').textContent = '已保存两个角色的进度。'
})
bind('restore', async () => {
  active = await request('instance',{action:'restore',...timeline(),checkpointId:active.checkpoints.at(-1)})
  $('status').textContent = '已读回最近保存的进度。'
})
