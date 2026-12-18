// SPDX-License-Identifier: MPL-2.0
const field = name => document.querySelector('[data-' + name + ']')
let tabId

const STATUS_LABELS = {
  online: '已连接鸿宝书',
  connecting: '正在连接…',
  offline: '鸿宝书未运行',
}

const PHASE_LABELS = {
  running: 'AI 正在操作此标签页',
  waiting: '已授权待命（空闲零调试横幅）',
  paused: '已暂停 AI 任务',
  human: '已由你接管控制权',
  ended: '本轮任务已结束',
}

function hostOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname || rawUrl
  } catch {
    return ''
  }
}

function createGlobeSvg() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '15')
  svg.setAttribute('height', '15')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const circle = document.createElementNS(ns, 'circle')
  circle.setAttribute('cx', '12')
  circle.setAttribute('cy', '12')
  circle.setAttribute('r', '10')
  const line = document.createElementNS(ns, 'path')
  line.setAttribute('d', 'M2 12h20 M12 2c-5.5 4.8-5.5 15.2 0 20 5.5-4.8 5.5-15.2 0-20Z')
  svg.append(circle, line)
  return svg
}

function createCloseSvg() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', 'M6 6l12 12 M18 6L6 18')
  svg.append(path)
  return svg
}

function renderActiveTab(state) {
  const iconBox = field('active-icon')
  const titleEl = field('active-title')
  const hostEl = field('active-host')
  const hintEl = field('grant-hint')
  if (iconBox) {
    iconBox.replaceChildren()
    if (state.activeFaviconUrl) {
      const img = document.createElement('img')
      img.src = state.activeFaviconUrl
      img.alt = ''
      iconBox.append(img)
    } else {
      iconBox.append(createGlobeSvg())
    }
  }
  if (titleEl) {
    titleEl.textContent = state.activeTitle || (state.eligible ? hostOf(state.activeUrl) : '受限页面')
  }
  if (hostEl) {
    hostEl.textContent = state.eligible
      ? (hostOf(state.activeUrl) || state.activeUrl || '')
      : '当前为浏览器内部或受限页面，仅支持授权 http/https 网页'
  }
  if (hintEl) {
    hintEl.textContent = !state.eligible
      ? '请切换到普通网页后再开启授权'
      : state.granted
        ? '已允许鸿宝书按需读取或协助操作此标签页'
        : '默认不读取任何未授权标签页'
  }
}

function renderGrantedTabs(state) {
  const listEl = field('granted-list')
  if (!listEl) return
  const rows = Array.isArray(state.grantedTabs) ? state.grantedTabs : []
  listEl.replaceChildren()
  if (!rows.length) {
    const empty = document.createElement('p')
    empty.className = 'hbs-empty'
    empty.textContent = '尚未授权任何标签页'
    listEl.append(empty)
    return
  }
  for (const row of rows) {
    const item = document.createElement('div')
    item.className = 'hbs-granted-row'
    const copy = document.createElement('div')
    copy.className = 'hbs-granted-copy'
    const title = document.createElement('strong')
    title.textContent = row.title || hostOf(row.url) || '已授权标签页'
    const meta = document.createElement('small')
    const parts = [hostOf(row.url), row.managed ? '受管页' : '', PHASE_LABELS[row.phase] || ''].filter(Boolean)
    meta.textContent = parts.join(' · ')
    copy.append(title, meta)
    const revoke = document.createElement('button')
    revoke.type = 'button'
    revoke.className = 'hbs-granted-revoke'
    revoke.title = '撤销此标签页授权'
    revoke.setAttribute('aria-label', '撤销授权 ' + title.textContent)
    revoke.append(createCloseSvg())
    revoke.onclick = () => { void update('grant', false, row.tabId) }
    item.append(copy, revoke)
    listEl.append(item)
  }
}

async function update(action = 'status', value, explicitTabId) {
  const targetTabId = explicitTabId === undefined ? tabId : explicitTabId
  const state = await chrome.runtime.sendMessage({ action, value, tabId: targetTabId })
  tabId = state.tabId
  const statusEl = field('status')
  const mode = state.status || 'offline'
  statusEl.textContent = STATUS_LABELS[mode] || STATUS_LABELS.offline
  statusEl.dataset.tone = mode

  const connectBtn = field('connect')
  const disconnectBtn = field('disconnect')
  if (connectBtn) connectBtn.hidden = mode === 'online'
  if (disconnectBtn) disconnectBtn.hidden = mode === 'offline'

  field('grant').checked = !!state.granted
  field('grant').disabled = !state.eligible
  field('allow-new').checked = !!state.allowNewTabs
  field('count').value = String(state.count || 0)

  const handoffBar = field('handoff-bar')
  const phaseLabel = field('phase-label')
  if (handoffBar) handoffBar.hidden = !state.granted
  if (phaseLabel) phaseLabel.textContent = PHASE_LABELS[state.phase] || PHASE_LABELS.waiting

  for (const key of ['pause', 'takeover']) field(key).disabled = !state.granted
  renderActiveTab(state)
  renderGrantedTabs(state)
}

for (const key of ['connect', 'disconnect', 'pause', 'takeover']) {
  field(key).onclick = () => { void update(key) }
}
field('grant').onchange = event => { void update('grant', event.target.checked) }
field('allow-new').onchange = event => { void update('allow_new', event.target.checked) }
chrome.storage.onChanged.addListener(() => { void update() })
void update()
