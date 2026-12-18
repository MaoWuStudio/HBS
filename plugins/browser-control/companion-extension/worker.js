// SPDX-License-Identifier: MPL-2.0
import { MessageAssembler, splitMessage } from './chunks.mjs'

const host = 'com.hongbaoshu.browser_companion'
let port, assembler, profileId, enabled, allowNewTabs, lastProfile, status = 'offline', lastConnectAt = 0
let tabs = {}
const attached = new Map()
let serial = Promise.resolve()
const ready = Promise.all([chrome.storage.local.get(['profileId', 'enabled', 'allowNewTabs']), chrome.storage.session.get('tabs')]).then(async ([local, session]) => {
  profileId = local.profileId ?? crypto.randomUUID()
  enabled = local.enabled !== false
  allowNewTabs = local.allowNewTabs === true
  tabs = session.tabs ?? {}
  await chrome.storage.local.set({ profileId })
  for (const id of Object.keys(tabs)) {
    const tab = await chrome.tabs.get(Number(id)).catch(() => null)
    if (!tab || !web(tab.url)) delete tabs[id]
  }
  await save()
})
function web(value) {
  try { const url = new URL(value); return !url.username && !url.password && ['http:', 'https:'].includes(url.protocol) } catch { return false }
}
function save() { return chrome.storage.session.set({ tabs, status }) }
function queued(fn) { const next = serial.then(() => ready).then(fn); serial = next.catch(() => {}); return next }
function send(message, expected = port) {
  if (port && port === expected) for (const frame of splitMessage(message)) port.postMessage(frame)
}
async function publish() {
  const entries = []
  for (const key of Object.keys(tabs)) {
    const tab = await chrome.tabs.get(Number(key)).catch(() => null)
    if (!tab || !web(tab.pendingUrl || tab.url)) { delete tabs[key]; await release(Number(key)); continue }
    if (!tabs[key]) continue
    entries.push({ tabId: key, url: tab.pendingUrl || tab.url, title: tab.title || '', faviconUrl: web(tab.favIconUrl) ? tab.favIconUrl : undefined, active: tab.active, windowId: tab.windowId, ...tabs[key] })
  }
  await save()
  const edge = /Edg\//u.test(navigator.userAgent)
  const profile = { kind: 'profile', profileId, browser: edge ? 'edge' : 'chrome', profileName: (edge ? 'Edge' : 'Chrome') + ' · ' + profileId.slice(0, 8), allowNewTabs, tabs: entries }
  const signature = JSON.stringify(profile)
  if (port && status === 'online' && signature !== lastProfile) { send(profile); lastProfile = signature }
}
async function release(id) {
  const lease = attached.get(id)
  attached.delete(id)
  if (lease) await chrome.debugger.detach({ tabId: id }).catch(() => {})
}
async function takeover(id, phase) {
  if (!tabs[id]) return
  tabs[id].phase = phase
  send({ kind: 'tab_detached', tabId: String(id), phase })
  await release(id)
  await publish()
}
async function disconnect() {
  const previous = port
  port = undefined
  assembler?.close()
  previous?.disconnect()
  for (const id of [...attached.keys()]) {
    if (tabs[id]) tabs[id].phase = 'human'
    await release(id)
  }
  status = 'offline'
  await save()
}
function ensureConnected() {
  if (!port && enabled && Date.now() - lastConnectAt > 2000) {
    lastConnectAt = Date.now()
    connect()
  }
}
function connect() {
  if (port || !enabled) return
  const link = chrome.runtime.connectNative(host)
  port = link
  lastProfile = undefined
  status = 'connecting'
  assembler = new MessageAssembler()
  link.onDisconnect.addListener(() => {
    void chrome.runtime.lastError
    if (port === link) void queued(() => { if (port === link) return disconnect() })
  })
  link.onMessage.addListener(frame => {
    if (port !== link) return
    try {
      const message = assembler.accept(frame)
      if (!message) return
      if (message.kind === 'ready') { status = 'online'; void queued(publish); return }
      if (message.kind === 'disconnect') {
        enabled = false
        void queued(async () => { await chrome.storage.local.set({ enabled: false }); await disconnect() })
        return
      }
      if (message.kind === 'host_offline') { void queued(disconnect); return }
      if (message.kind !== 'request' || typeof message.id !== 'string') throw new Error('companion_request_invalid')
      const run = message.action === 'cdp' ? command(message) : queued(() => {
        if (port !== link) throw new Error('companion_disconnected')
        return control(message)
      })
      void run.then(value => send({ kind: 'result', id: message.id, value: value ?? {} }, link),
        error => send({ kind: 'result', id: message.id, error: String(error.message || 'companion_request_failed') }, link))
    } catch { void queued(disconnect) }
  })
}
function authorized(id) {
  if (!Number.isSafeInteger(id) || !Object.hasOwn(tabs, id)) throw new Error('companion_tab_not_authorized')
  return tabs[id]
}
async function control(message) {
  if (message.action === 'create') {
    if (!allowNewTabs || !web(message.url)) throw new Error('companion_new_tab_denied')
    const tab = await chrome.tabs.create({ url: message.url })
    tabs[tab.id] = { managed: true, documentRevision: 0, phase: 'waiting' }
    // The pending destination can precede the first tabs.onUpdated commit.
    await publish()
    return { tabId: String(tab.id) }
  }
  const id = Number(message.tabId)
  const tab = authorized(id)
  if (message.action === 'navigate') {
    if (tab.phase === 'human' || tab.phase === 'paused') throw new Error('browser_user_takeover')
    if (message.navigation === 'open' && web(message.url)) await chrome.tabs.update(id, { url: message.url })
    else if (message.navigation === 'reload') await chrome.tabs.reload(id)
    else if (message.navigation === 'back') await chrome.tabs.goBack(id)
    else if (message.navigation === 'forward') await chrome.tabs.goForward(id)
    else throw new Error('browser_navigation_url_invalid')
    return {}
  }
  if (message.action === 'attach') {
    if (tab.documentRevision !== message.documentRevision) throw new Error('browser_document_changed')
    if (tab.phase === 'human' || tab.phase === 'paused' || !web((await chrome.tabs.get(id)).url)) throw new Error('browser_user_takeover')
    if (!attached.has(id)) {
      const lease = { children: new Set(), leaseId: message.leaseId }
      attached.set(id, lease)
      try { await chrome.debugger.attach({ tabId: id }, '1.3') }
      catch (error) { attached.delete(id); throw error }
      if (attached.get(id) !== lease) throw new Error('browser_user_takeover')
    }
    if (attached.get(id).leaseId !== message.leaseId) throw new Error('browser_tab_busy')
    const { targetInfo } = await chrome.debugger.sendCommand({ tabId: id }, 'Target.getTargetInfo')
    return { targetId: targetInfo.targetId }
  }
  if (message.action === 'release') { if (attached.get(id)?.leaseId === message.leaseId) await release(id); return {} }
  if (message.action === 'resume') { tab.phase = 'waiting'; await publish(); return {} }
  if (['pause','takeover','finish','close'].includes(message.action)) {
    await takeover(id, message.action === 'pause' ? 'paused' : message.action === 'takeover' ? 'human' : 'ended')
    if (message.action === 'close') await chrome.tabs.remove(id)
    return {}
  }
  throw new Error('companion_request_invalid')
}
const pageDomains = new Set(['DOM','CSS','Runtime','Accessibility','Input','Page','Log','Performance'])
const permitted = new Set(['Network.enable','Network.disable','Network.setCacheDisabled','Network.setBypassServiceWorker','Emulation.setFocusEmulationEnabled','Emulation.setEmulatedMedia','Emulation.setEmulatedVisionDeficiency','Target.setAutoAttach'])
async function command({ tabId, method, params, sessionId, leaseId, documentRevision }) {
  const id = Number(tabId), tab = authorized(id), lease = attached.get(id)
  if (!lease || lease.leaseId !== leaseId || tab.phase === 'paused' || tab.phase === 'human') throw new Error('browser_user_takeover')
  if (documentRevision !== tab.documentRevision) throw new Error('browser_document_changed')
  if (sessionId !== undefined && !lease.children.has(sessionId)) throw new Error('browser_cdp_session_out_of_scope')
  if (typeof method !== 'string' || !params || typeof params !== 'object'
    || !pageDomains.has(method.split('.')[0]) && !permitted.has(method)
    || ['Page.close','Page.crash','Page.setDownloadBehavior','DOM.setFileInputFiles'].includes(method)
    || method === 'Page.navigate' && !web(params.url)) throw new Error('browser_cdp_command_denied')
  if (method === 'Target.setAutoAttach') params = { autoAttach: true, flatten: true, waitForDebuggerOnStart: false, filter: [{ type: 'iframe' }, { exclude: true }] }
  return chrome.debugger.sendCommand({ tabId: id, ...(sessionId ? { sessionId } : {}) }, method, params)
}
chrome.debugger.onEvent.addListener((source, method, params) => {
  const lease = attached.get(source.tabId)
  if (!lease || !tabs[source.tabId] || source.sessionId && !lease.children.has(source.sessionId)) return
  if (method === 'Target.attachedToTarget') {
    if (params.targetInfo?.type !== 'iframe') return
    lease.children.add(params.sessionId)
  }
  if (method === 'Target.detachedFromTarget') lease.children.delete(params.sessionId)
  if (method.startsWith('Network.') || method.startsWith('Log.') || method === 'Runtime.consoleAPICalled') return
  send({ kind: 'cdp_event', tabId: String(source.tabId), method, params, sessionId: source.sessionId })
})
chrome.debugger.onDetach.addListener(({ tabId }) => {
  if (!attached.delete(tabId)) return
  if (tabs[tabId]) tabs[tabId].phase = 'human'
  send({ kind: 'tab_detached', phase: 'human', tabId: String(tabId) })
  void queued(publish)
})
chrome.tabs.onRemoved.addListener(id => { void queued(async () => { if (tabs[id]) { delete tabs[id]; await release(id); await publish() } }) })
chrome.tabs.onUpdated.addListener((id, changes) => { void queued(async () => {
  if (!tabs[id]) return
  if (changes.status === 'loading' || changes.url) tabs[id].documentRevision++
  await publish()
}) })
chrome.tabs.onActivated.addListener(() => { void queued(async () => { ensureConnected(); await publish() }) })
chrome.runtime.onInstalled.addListener(({ reason }) => { void queued(async () => {
  if (reason === 'update') { for (const id of Object.keys(tabs)) await release(Number(id)); tabs = {} }
  await publish()
}) })
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL('popup.html') || sender.id !== chrome.runtime.id) return false
  void queued(async () => {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
    const id = active?.id
    const targetId = Number.isSafeInteger(msg.tabId) ? msg.tabId : undefined
    if (msg.action === 'connect') { enabled = true; await chrome.storage.local.set({ enabled }); connect() }
    else if (msg.action === 'disconnect') { enabled = false; allowNewTabs = false; await chrome.storage.local.set({ enabled, allowNewTabs }); await disconnect(); tabs = {} }
    else {
      ensureConnected()
      if (msg.action === 'allow_new' && typeof msg.value === 'boolean') { allowNewTabs = msg.value; await chrome.storage.local.set({ allowNewTabs }) }
      else if (msg.action === 'grant' && typeof msg.value === 'boolean') {
        if (msg.value && id === targetId && web(active?.url)) tabs[id] ??= { managed: false, documentRevision: 0, phase: 'waiting' }
        else if (!msg.value && targetId !== undefined && Object.hasOwn(tabs, targetId)) { delete tabs[targetId]; await release(targetId) }
      } else if ((msg.action === 'pause' || msg.action === 'takeover') && targetId !== undefined && Object.hasOwn(tabs, targetId)) {
        await takeover(targetId, msg.action === 'pause' ? 'paused' : 'human')
      }
    }
    if (msg.action !== 'status') await publish()
    const grantedTabs = []
    for (const key of Object.keys(tabs)) {
      const numericId = Number(key)
      const item = await chrome.tabs.get(numericId).catch(() => null)
      if (!item || !web(item.pendingUrl || item.url)) continue
      grantedTabs.push({
        tabId: numericId,
        title: item.title || '',
        url: item.pendingUrl || item.url || '',
        faviconUrl: web(item.favIconUrl) ? item.favIconUrl : '',
        phase: tabs[key].phase,
        managed: Boolean(tabs[key].managed),
        active: numericId === id,
      })
    }
    return {
      status,
      tabId: id,
      eligible: web(active?.url),
      granted: !!tabs[id],
      phase: tabs[id]?.phase,
      allowNewTabs,
      count: Object.keys(tabs).length,
      activeTitle: active?.title || '',
      activeUrl: active?.url || '',
      activeFaviconUrl: web(active?.favIconUrl) ? active.favIconUrl : '',
      grantedTabs,
    }
  }).then(reply, () => reply({ status: 'offline' }))
  return true
})
void ready.then(connect)
