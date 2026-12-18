// SPDX-License-Identifier: MPL-2.0
import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { frameOffsetScript } from './browser-frame-offset'
import { BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT, BROWSER_PAGE_CONTENT_SCRIPT } from '@shared/browser/browserPageContent'

// This preload belongs only to the browser partition. No application preload or
// general IPC primitive is exposed to extensions or to page/user-script worlds.
function initializePreload() {
const context = globalThis as typeof globalThis & { __hbsBrowserExtensionPreload?: boolean }
if (process.type !== 'service-worker') { if (context.__hbsBrowserExtensionPreload) return; context.__hbsBrowserExtensionPreload = true }
const extensionContext = process.type === 'service-worker' || location.protocol === 'chrome-extension:'
if (extensionContext) {
  const identity = process.contextIsolated ? contextBridge.executeInMainWorld({ func: readExtensionIdentity }) : readExtensionIdentity()
  if (!identity?.id) return
  // The empty management document is written by HBS at install time. Bind
  // native functions before page code can run. Request metadata and reply
  // ports stay in the isolated preload, outside third-party script globals.
  if (process.type !== 'service-worker' && location.pathname === '/hbs-extension-management.html') {
    const receive = (match: (input: unknown) => Promise<unknown>) => {
      ipcRenderer.once('hbs:extension-match-rules', event => {
        const port = event.ports[0]
        if (!port) return
        port.onmessage = async ({ data: [requestId, input] }) => {
          try { port.postMessage([requestId, await match(input)]) }
          catch { port.postMessage([requestId, null]) }
        }
      })
    }
    if (process.contextIsolated) contextBridge.executeInMainWorld({ func: bindRuleMatcher, args: [receive] })
    else bindRuleMatcher(receive)
  }
  const listeners = new Map<string, { callbacks: Set<(...args: unknown[]) => void>; receive: (event: Electron.IpcRendererEvent, ...args: unknown[]) => void }>()
  const invoke = async (method: string, ...args: unknown[]) => {
    const response = await ipcRenderer.invoke('hbs:browser-extension-api', { __hbsEnvelope: true, id: identity.id }, method, ...args) as { ok?: boolean; value?: unknown; error?: string } | undefined
    if (response && typeof response === 'object' && typeof response.ok === 'boolean') {
      if (!response.ok) throw new Error(response.error ?? '扩展操作失败。')
      return response.value
    }
    return response
  }
  let lastInstallToken: string | undefined
  const bridge = {
    isWorker: process.type === 'service-worker',
    invoke: (method: string, args: unknown[]) => invoke(method, ...args),
    listen: (name: string, callback: (...args: unknown[]) => void) => {
      const channel = `hbs:extension-event:${name}`
      let entry = listeners.get(name)
      if (!entry) {
        const callbacks = new Set<(...args: unknown[]) => void>()
        const deliver = (...args: unknown[]) => {
          if (!callbacks.size) return
          let installToken: string | undefined
          if (name === 'runtime.onInstalled' || name === 'runtime.onStartup') {
            const [packet] = args
            if (!packet || typeof packet !== 'object' || !('token' in packet) || typeof packet.token !== 'string' || !('details' in packet)) return
            installToken = packet.token
            if (installToken === lastInstallToken) { void invoke('events.installedReceived', installToken).catch(console.error); return }
            lastInstallToken = installToken
            args = name === 'runtime.onStartup' ? [] : [packet.details]
          }
          for (const listener of [...callbacks]) { try { listener(...args) } catch (error) { console.error(error) } }
          if (installToken) void invoke('events.installedReceived', installToken).catch(console.error)
        }
        const receive = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => deliver(...args)
        entry = { callbacks, receive }
        listeners.set(name, entry)
        ipcRenderer.on(channel, receive)
        // The isolated user-script message transport addresses a worker directly.
        if (name !== 'userScript' && !name.startsWith('nativePort:')) void invoke('events.listen', name).then(packet => {
          if ((name === 'runtime.onInstalled' || name === 'runtime.onStartup') && packet) deliver(packet)
        }).catch(console.error)
      }
      entry.callbacks.add(callback)
      return () => {
        if (!entry.callbacks.delete(callback) || entry.callbacks.size) return
        listeners.delete(name)
        ipcRenderer.off(channel, entry.receive)
        if (name !== 'userScript' && !name.startsWith('nativePort:')) void invoke('events.unlisten', name).catch(console.error)
      }
    },
  }
  if (process.contextIsolated) contextBridge.executeInMainWorld({ func: installExtensionApi, args: [bridge] })
  else installExtensionApi(bridge)
} else {
  // did-navigate-in-page omits the navigation kind. Chromium's trusted
  // navigate event distinguishes pushState('#x') from location.hash = 'x'.
  const navigation = (window as Window & { navigation?: EventTarget }).navigation
  navigation?.addEventListener('navigate', event => {
    if (!event.isTrusted || !('hashChange' in event) || typeof event.hashChange !== 'boolean' || !('destination' in event)) return
    const destination = event.destination
    if (!destination || typeof destination !== 'object' || !('url' in destination) || typeof destination.url !== 'string') return
    if (location.href !== destination.url && location.href.split('#')[0] === destination.url.split('#')[0]) {
      ipcRenderer.sendSync('hbs:browser-fragment-navigation', destination.url, event.hashChange)
    }
  })
  if (!process.isMainFrame) ipcRenderer.on('hbs:browser-frame-offset', async (event, input: unknown) => {
    const port = event.ports[0]
    if (!port) return
    try {
      if (!input || typeof input !== 'object' || !('url' in input) || typeof input.url !== 'string' || !('origin' in input) || typeof input.origin !== 'string') throw new Error()
      const value: unknown = await webFrame.executeJavaScriptInIsolatedWorld(741, [{ code: frameOffsetScript(input.url, input.origin) }])
      port.postMessage({ value })
    } catch { port.postMessage({ error: true }) } finally { port.close() }
  })
  if (process.isMainFrame) ipcRenderer.on('hbs:browser-main-isolated', async (event, input: unknown) => {
    const port = event.ports[0]
    if (!port) return
    try {
      if (!input || typeof input !== 'object' || !('code' in input) || typeof input.code !== 'string') throw new Error('browser_request_invalid')
      const userGesture = 'userGesture' in input && input.userGesture === true
      if (document.readyState === 'loading') {
        await new Promise<void>(resolve => document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }))
      }
      const value: unknown = await webFrame.executeJavaScriptInIsolatedWorld(741, [{ code: input.code }], userGesture)
      port.postMessage({ ok: true, value })
    } catch (error) {
      port.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
    } finally {
      port.close()
    }
  })
  if (location.protocol === 'https:' || process.isMainFrame && location.protocol === 'http:') {
    contextBridge.exposeInIsolatedWorld(746, '__hbsPrivateFormObservation', (payload: unknown) => {
      if (typeof payload === 'string' && (process.isMainFrame || innerWidth > 1 && innerHeight > 1)) ipcRenderer.send('hbs:browser-private-form', payload)
    })
    if (!process.isMainFrame) ipcRenderer.on('hbs:browser-frame-form', async (event, raw: unknown) => {
      const port = event.ports[0]
      if (!port) return
      try {
        if (!raw || typeof raw !== 'object' || !('origin' in raw) || raw.origin !== location.origin || !('command' in raw)) throw new Error()
        const command = raw.command
        if (!command || typeof command !== 'object' || !('action' in command) || !['forms', 'readForm', 'privacy', 'fill'].includes(String(command.action))) throw new Error()
        const result: unknown = await webFrame.executeJavaScriptInIsolatedWorld(746, [{ code: `location.origin === ${JSON.stringify(raw.origin)} ? ${BROWSER_PAGE_CONTENT_SCRIPT}(${JSON.stringify(command)}) : undefined` }])
        port.postMessage({ value: result })
      } catch { port.postMessage({ error: true }) } finally { port.close() }
    })
    const install = () => { void webFrame.executeJavaScriptInIsolatedWorld(746, [{ code: BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT }]).catch(() => {}) }
    const observe = () => {
      if (process.isMainFrame || innerWidth > 1 && innerHeight > 1) { install(); return }
      const onResize = () => {
        if (innerWidth <= 1 || innerHeight <= 1) return
        window.removeEventListener('resize', onResize)
        document.removeEventListener('focusin', onResize, true)
        install()
      }
      window.addEventListener('resize', onResize)
      document.addEventListener('focusin', onResize, true)
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe, { once: true }); else observe()
  }
  const worlds = new Map<string, number>()
  const ensureWorld = (world: UserScriptWorld) => {
    const existing = worlds.get(world.token)
    if (existing !== undefined) return existing
    const worldId = 10000 + worlds.size
    worlds.set(world.token, worldId)
    if (world.content) {
      webFrame.setIsolatedWorldInfo(worldId, { name: 'Extension content script', securityOrigin: 'chrome-extension://' + world.extensionId, csp: "script-src 'self'; object-src 'self'" })
      const origin = 'chrome-extension://' + world.extensionId + '/'
      const code = `(() => {
        const runtime = { id: ${JSON.stringify(world.extensionId)}, getURL: path => new URL(path, ${JSON.stringify(origin)}).href }
        globalThis.chrome = { runtime }
        globalThis.browser = globalThis.chrome
      })()`
      void webFrame.executeJavaScriptInIsolatedWorld(worldId, [{ code }]).catch(error => console.error('Content script initialization failed:', error))
      return worldId
    }
    const callbacks = new Set<(message: unknown) => void>()
    const channel = `hbs:user-script:${world.token}`
    addEventListener('unload', () => ipcRenderer.send('hbs:browser-user-script-dispose', world.token), { once: true })
    ipcRenderer.on(channel, (_event, message: unknown) => { for (const callback of callbacks) callback(message) })
    webFrame.setIsolatedWorldInfo(worldId, { name: `Browser extension ${world.extensionId}`, securityOrigin: `chrome-extension://${world.extensionId}`, csp: world.csp })
    const userBridge = {
      id: world.extensionId,
      send: (message: unknown) => ipcRenderer.invoke('hbs:browser-user-script-message', world.token, message),
      listen: (callback: (message: unknown) => void) => { callbacks.add(callback) },
    }
    let claimed = false
    contextBridge.exposeInIsolatedWorld(worldId, '__hbsClaimUserScriptBridge', () => { if (claimed) throw new Error('User script world is already initialized.'); claimed = true; return userBridge })
    const bootstrap = `(${installUserScriptWorld.toString()})(${JSON.stringify({ ...world, scripts: [] })});`
    void webFrame.executeJavaScriptInIsolatedWorld(worldId, [{ code: bootstrap }]).catch(error => console.error('User script initialization failed:', error))
    return worldId
  }
  // MAIN shares the site's environment and never receives the privileged
  // bootstrap or any reference to the isolated world's message bridge.
  const run = (world: UserScriptWorld, code: string) => world.main
    ? webFrame.executeJavaScript(code)
    : webFrame.executeJavaScriptInIsolatedWorld(ensureWorld(world), [{ code }])
  const styles = new Map<string, string[]>()
  ipcRenderer.on('hbs:browser-inject', async (event, input: { world: UserScriptWorld; code: string; documentId: string; immediate: boolean; css?: string; origin?: 'author' | 'user' }) => {
    const port = event.ports[0]
    if (!port) return
    try {
      if (!input.immediate && document.readyState === 'loading') {
        await new Promise<void>(resolve => document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }))
      }
      if (!ipcRenderer.sendSync('hbs:browser-injection-authorize', input.world.extensionId, input.documentId, input.world.content ? input.world.token : undefined)) throw new Error('Cannot access the requested document.')
      if (input.css) {
        const key = JSON.stringify([input.world.token, input.origin, input.code])
        if (input.css === 'insertCSS') {
          const ids = styles.get(key) ?? []
          ids.push(webFrame.insertCSS(input.code, { cssOrigin: input.origin }))
          styles.set(key, ids)
        } else {
          for (const id of styles.get(key) ?? []) webFrame.removeInsertedCSS(id)
          styles.delete(key)
        }
        port.postMessage({})
        return
      }
      port.postMessage({ result: await run(input.world, input.code) })
    } catch (error) { port.postMessage({ error: error instanceof Error ? error.message : String(error) }) }
    finally { port.close() }
  })
  const scripts = ipcRenderer.sendSync('hbs:browser-user-scripts') as UserScriptWorld[]
  for (const world of scripts) {
    const execute = (batch: UserScriptWorld['scripts']) => {
      for (const script of batch) void run(world, script.code).catch(error => console.error('User script failed:', error))
    }
    execute(world.scripts.filter(script => script.runAt === 'document_start'))
    const later = () => { execute(world.scripts.filter(script => script.runAt === 'document_end')); setTimeout(() => execute(world.scripts.filter(script => script.runAt === 'document_idle')), 0) }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', later, { once: true }); else later()
  }
}

}
initializePreload()

interface UserScriptWorld { content?: boolean; main?: boolean; token: string; extensionId: string; csp: string; messaging: boolean; scripts: { id: string; code: string; runAt: string; world?: string }[] }
function readExtensionIdentity() {
  const global = globalThis as typeof globalThis & { chrome?: { runtime?: { id?: string; getManifest?: () => unknown } } }
  const runtime = global.chrome?.runtime
  return runtime?.id && typeof runtime.getManifest === 'function' ? { id: runtime.id } : null
}

function bindRuleMatcher(receive: (match: (input: unknown) => Promise<unknown>) => void) {
  const api = (globalThis as any).chrome?.declarativeNetRequest
  if (!api?.testMatchOutcome) { receive(async () => null); return }
  const match = api.testMatchOutcome.bind(api), enabled = api.getEnabledRulesets.bind(api)
  const session = api.getSessionRules.bind(api), dynamic = api.getDynamicRules.bind(api)
  const resources = (globalThis as any).chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? []
  const configure = api.updateEnabledRulesets.bind(api), disabled = api.getDisabledRuleIds.bind(api)
  receive(async input => {
    if (input === 'install' || input === 'refresh') {
      // Electron may leave all static rulesets inactive on a fresh unpacked
      // install. Only apply manifest defaults on install/update, never on reload.
      if (resources.length && input === 'install') {
        const ids = (enabled: boolean) => resources.filter((set: any) => set.enabled === enabled).map((set: any) => set.id)
        await configure({ enableRulesetIds: ids(true), disableRulesetIds: ids(false) })
      } else if (resources.length) {
        // This read queues behind Chromium's asynchronous static ruleset load.
        await disabled({ rulesetId: resources[0].id })
      }
      const [sets, temporary, persistent] = await Promise.all([enabled(), session(), dynamic()])
      const conditions = [...temporary, ...persistent].map(rule => rule.condition)
        .filter(condition => condition.responseHeaders || condition.excludedResponseHeaders)
      const scopes = temporary.filter((rule: any) => rule.action.type === 'modifyHeaders' && (rule.condition.tabIds || rule.condition.excludedTabIds))
        .map((rule: any) => ({ tabIds: rule.condition.tabIds, excludedTabIds: rule.condition.excludedTabIds }))
      return [sets, conditions, scopes]
    }
    const { matchedRules } = await match(input)
    // One native read per matched ruleset, even when several headers change.
    await Promise.all([['_session', session], ['_dynamic', dynamic]].map(async ([set, read]) => {
      const entries = matchedRules.filter((entry: any) => entry.rulesetId === set)
      if (!entries.length) return
      const rules = await read({ ruleIds: entries.map((entry: any) => entry.ruleId) })
      const byId = new Map(rules.map((rule: any) => [rule.id, rule]))
      for (const entry of entries) entry.rule = byId.get(entry.ruleId)
    }))
    return matchedRules
  })
}

// Dynamic Chrome API objects are supplied by Chromium in both frames and workers.
function installExtensionApi(bridge: any) {
  const global = globalThis as any
  const chrome = global.chrome, id = chrome?.runtime?.id
  if (!id || typeof chrome.runtime.getManifest !== 'function') return
  const manifest = chrome.runtime.getManifest()
  const nativeRuntime = chrome.runtime
  const declares = (name: string) => manifest.permissions?.includes(name) || manifest.optional_permissions?.includes(name)
  const navigationFilter = (filters: any) => {
    if (!Array.isArray(filters?.url)) throw new Error('Invalid webNavigation filter.')
    const rules = filters.url.map((filter: any) => Object.entries(filter).map(([key, value]) => {
      if (key === 'schemes' && Array.isArray(value)) return (url: URL) => value.includes(url.protocol.slice(0, -1))
      if (key === 'ports' && Array.isArray(value)) return (url: URL) => {
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : -1))
        return value.some(item => Array.isArray(item) ? port >= item[0] && port <= item[1] : item === port)
      }
      if (typeof value !== 'string') throw new Error('Invalid webNavigation filter: ' + key)
      if (key === 'urlMatches' || key === 'originAndPathMatches') {
        const matcher = new RegExp(value)
        return (url: URL) => matcher.test(key === 'urlMatches' ? url.href : url.href.split('?')[0])
      }
      const match = /^(host|path|query|url)(Contains|Equals|Prefix|Suffix)$/u.exec(key)
      if (!match) throw new Error('Invalid webNavigation filter: ' + key)
      const [, field, op] = match
      return (url: URL) => {
        const part = field === 'host' ? url.hostname : field === 'path' ? url.pathname : field === 'query' ? url.search.slice(1) : url.href
        if (op === 'Contains') return (field === 'host' ? '.' + part : part).includes(value)
        return op === 'Prefix' ? part.startsWith(value) : op === 'Suffix' ? part.endsWith(value) : part === value
      }
    }))
    return (details: any) => {
      if (!URL.canParse(details.url)) return false
      const url = new URL(details.url)
      url.hash = ''
      return rules.some((rule: ((url: URL) => boolean)[]) => rule.every(test => test(url)))
    }
  }
  const event = (name: string) => {
    const listeners = new Map<any, () => void>()
    return {
      addListener(listener: any, filters?: any) {
        if (listeners.has(listener)) return
        const accepts = filters !== undefined && name.startsWith('webNavigation.') && name !== 'webNavigation.onTabReplaced' ? navigationFilter(filters) : undefined
        listeners.set(listener, bridge.listen(name, accepts ? (details: any) => { if (accepts(details)) listener(details) } : listener))
      },
      removeListener(listener: any) { listeners.get(listener)?.(); listeners.delete(listener) },
      hasListener(listener: any) { return listeners.has(listener) }, hasListeners() { return listeners.size > 0 },
    }
  }
  const complete = (promise: Promise<any>, callback?: any) => {
    if (!callback) return promise
    void promise.then((result: any) => callback(result), (error: Error) => {
      const previous = Object.getOwnPropertyDescriptor(nativeRuntime, 'lastError')
      try { Object.defineProperty(nativeRuntime, 'lastError', { configurable: true, value: { message: error.message } }); callback() }
      finally { if (previous) Object.defineProperty(nativeRuntime, 'lastError', previous); else delete nativeRuntime.lastError }
    })
  }
  const call = (method: string) => (...values: any[]) => {
    const callback = typeof values.at(-1) === 'function' ? values.pop() : undefined
    return complete(bridge.invoke(method, values), callback)
  }
  // Chromium redefines lazy namespace properties in already running worlds
  // whenever another extension loads. Keep the Host bindings and their event
  // listeners in place. The namespace and its methods remain writable.
  const bind = (name: string, api: any) => {
    Object.defineProperty(chrome, name, { configurable: false, enumerable: true, writable: true, value: api })
  }
  const extend = (name: string, methods: string[], events: string[], prefix = name) => {
    const api = { ...(chrome[name] ?? {}) }
    for (const method of methods) api[method] = call(`${prefix}.${method}`)
    for (const name of events) api[name] = event(`${prefix}.${name}`)
    bind(name, api)
    return api
  }
  nativeRuntime.onInstalled = event('runtime.onInstalled')
  nativeRuntime.onStartup = event('runtime.onStartup')
  const extensionApi = chrome.extension ??= {}
  // Only the current extension document is synchronously reachable. Never
  // hand out a window belonging to another tab or the internal matcher.
  if (!bridge.isWorker && location.pathname !== '/hbs-extension-management.html') {
    extensionApi.getViews ??= (filter?: { type?: string; windowId?: number; tabId?: number }) => {
      if (filter?.windowId !== undefined || filter?.tabId !== undefined) return []
      const popup = manifest.action?.default_popup
      const type = popup && new URL(popup, location.origin).pathname === location.pathname ? 'popup' : 'tab'
      return !filter?.type || filter.type === type ? [window] : []
    }
  }
  // The embedded browser has a single persistent, non-incognito partition.
  extensionApi.isAllowedIncognitoAccess ??= (callback?: (value: boolean) => void) => complete(Promise.resolve(false), callback)
  extensionApi.isAllowedFileSchemeAccess ??= call('extension.isAllowedFileSchemeAccess')
  const tabs = extend('tabs', ['get', 'getCurrent', 'create', 'query', 'update', 'remove', 'group', 'ungroup', 'move', 'duplicate', 'captureVisibleTab', 'goBack', 'goForward', 'getZoom', 'setZoom', 'getZoomSettings', 'setZoomSettings'], ['onCreated', 'onRemoved', 'onUpdated', 'onActivated', 'onHighlighted', 'onMoved', 'onZoomChange'])
  tabs.TAB_ID_NONE ??= -1
  tabs.SPLIT_VIEW_ID_NONE ??= -1
  tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND ??= 2
  if (manifest.permissions?.includes('userScripts')) {
    const send = tabs.sendMessage
    tabs.sendMessage = (tabId: number, message: any, options?: any, callback?: any) => {
      if (typeof options === 'function') { callback = options; options = undefined }
      // Native receivers keep precedence. Never replay a message when a
      // receiver has processed it but closed the channel without a reply.
      const result = new Promise((resolve, reject) => {
        send(tabId, message, options ?? {}, (value: any) => {
          const error = nativeRuntime.lastError?.message
          if (!error) resolve(value)
          else if (error.includes('Receiving end does not exist')) resolve(bridge.invoke('userScript.sendToTab', [tabId, message, options]))
          else reject(new Error(error))
        })
      })
      return complete(result, callback)
    }
  }
  const windows = extend('windows', ['get', 'getCurrent', 'getLastFocused', 'getAll', 'create', 'update', 'remove'], ['onCreated', 'onRemoved', 'onFocusChanged', 'onBoundsChanged'])
  windows.WINDOW_ID_NONE ??= -1
  windows.WINDOW_ID_CURRENT ??= -2
  extend('commands', ['getAll'], ['onCommand'])
  if (manifest.permissions?.includes('debugger')) extend('debugger', ['attach', 'detach', 'sendCommand', 'getTargets'], ['onEvent', 'onDetach'])
  if (declares('tabGroups')) {
    const groups = extend('tabGroups', ['get', 'query', 'update', 'move'], ['onCreated', 'onUpdated', 'onMoved', 'onRemoved'])
    groups.Color = Object.fromEntries(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'].map(color => [color.toUpperCase(), color]))
    groups.TAB_GROUP_ID_NONE = -1
  }
  const action = extend('action', ['getTitle', 'setTitle', 'getPopup', 'setPopup', 'getBadgeText', 'setBadgeText', 'getBadgeBackgroundColor', 'setBadgeBackgroundColor', 'getBadgeTextColor', 'setBadgeTextColor', 'enable', 'disable', 'isEnabled', 'openPopup', 'getUserSettings'], ['onClicked', 'onUserSettingsChanged'])
  action.setIcon = (details: any, callback?: () => void) => {
    const next = { ...details }
    if (next.imageData) {
      const pixels = (image: ImageData) => ({ width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) })
      next.imageData = next.imageData.data ? pixels(next.imageData) : Object.fromEntries(Object.entries(next.imageData).map(([size, image]) => [size, pixels(image as ImageData)]))
    }
    return complete(bridge.invoke('action.setIcon', [next]), callback)
  }
  for (const operation of ['setBadgeBackgroundColor', 'setBadgeTextColor']) action[operation] = (details: any, callback?: () => void) => {
    const result = Promise.resolve().then(() => {
      if (typeof details?.color !== 'string' || details.color.startsWith('#')) return bridge.invoke(`action.${operation}`, [details])
      const canvas = new OffscreenCanvas(1, 1)
      const context = canvas.getContext('2d')!
      context.fillStyle = '#000'
      context.fillStyle = details.color
      const first = context.fillStyle
      context.fillStyle = '#fff'
      context.fillStyle = details.color
      if (first !== context.fillStyle) throw new Error('Invalid badge background color.')
      context.fillRect(0, 0, 1, 1)
      return bridge.invoke(`action.${operation}`, [{ ...details, color: [...context.getImageData(0, 0, 1, 1).data] }])
    })
    return complete(result, callback)
  }
  if (declares('contextMenus')) {
    const menus = extend('contextMenus', ['update', 'remove', 'removeAll'], ['onClicked'])
    const callbacks = new Map<string | number, (...args: any[]) => void>()
    const clicked = (info: any, tab: any) => callbacks.get(info.menuItemId)?.(info, tab)
    const sync = () => { if (callbacks.size) menus.onClicked.addListener(clicked); else menus.onClicked.removeListener(clicked) }
    menus.create = (details: any, callback?: () => void) => {
      const { onclick, ...item } = details
      item.id ??= crypto.getRandomValues(new Uint32Array(1))[0]
      const result = bridge.invoke('contextMenus.create', [item]).then(() => {
        if (typeof onclick === 'function') { callbacks.set(item.id, onclick); sync() }
      })
      if (callback) complete(result, callback); else void result.catch(console.error)
      return item.id
    }
    menus.update = (itemId: string | number, details: any, callback?: () => void) => {
      const { onclick, ...item } = details
      return complete(bridge.invoke('contextMenus.update', [itemId, item]).then(() => {
        if ('onclick' in details) { if (typeof onclick === 'function') callbacks.set(itemId, onclick); else callbacks.delete(itemId); sync() }
      }), callback)
    }
    menus.remove = (itemId: string | number, callback?: () => void) => complete(bridge.invoke('contextMenus.remove', [itemId]).then(() => { callbacks.delete(itemId); sync() }), callback)
    menus.removeAll = (callback?: () => void) => complete(bridge.invoke('contextMenus.removeAll', []).then(() => { callbacks.clear(); sync() }), callback)
  }
  if (declares('webRequest')) {
    const events = ['onBeforeRequest', 'onBeforeSendHeaders', 'onSendHeaders', 'onHeadersReceived', 'onBeforeRedirect', 'onResponseStarted', 'onCompleted', 'onErrorOccurred']
    const web = extend('webRequest', [], events)
    for (const name of events) {
      const api = web[name], add = api.addListener, remove = api.removeListener
      const registered = new Map<any, any>()
      api.addListener = (listener: any, filter: any, extra: string[] = []) => {
        if (registered.has(listener)) return
        if (!Array.isArray(filter?.urls)) throw new Error('Invalid webRequest filter.')
        const patterns = filter.urls.map((pattern: string) => {
          if (pattern === '<all_urls>') return () => true
          const parts = /^(\*|https?|wss?|ftp|file|chrome-extension):\/\/([^/]*)(\/.*)$/u.exec(pattern)
          if (!parts) throw new Error('Invalid webRequest URL pattern.')
          const [, scheme, host, path] = parts
          const glob = new RegExp('^' + path.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*') + '$', 'u')
          return (url: URL) => (scheme === '*' ? ['http:', 'https:'].includes(url.protocol) : scheme + ':' === url.protocol)
            && (host === '*' || host === url.hostname || host.startsWith('*.') && (host.slice(2) === url.hostname || url.hostname.endsWith(host.slice(1))))
            && glob.test(url.pathname + url.search)
        })
        const wrapped = (details: any) => {
          if (filter.types && !filter.types.includes(details.type) || filter.tabId !== undefined && filter.tabId !== details.tabId
            || filter.windowId !== undefined && filter.windowId !== details.windowId || !patterns.some((matches: any) => matches(new URL(details.url)))) return
          const info = { ...details }
          for (const key of ['requestHeaders', 'responseHeaders', 'requestBody']) {
            if (!extra.includes(key)) delete info[key]
            else if (Array.isArray(info[key]) && !extra.includes('extraHeaders')) {
              info[key] = info[key].filter((header: any) => !/^(?:cookie|set-cookie|origin|referer|accept-encoding|accept-language)$/iu.test(header.name))
            }
          }
          listener(info)
        }
        registered.set(listener, wrapped)
        add(wrapped)
      }
      api.hasListener = (listener: any) => registered.has(listener)
      api.removeListener = (listener: any) => { remove(registered.get(listener)); registered.delete(listener) }
    }
  }
  if (declares('search')) {
    const search = extend('search', ['query'], [])
    search.Disposition = { CURRENT_TAB: 'CURRENT_TAB', NEW_TAB: 'NEW_TAB', NEW_WINDOW: 'NEW_WINDOW' }
  }
  if (declares('sessions')) {
    const sessions = extend('sessions', ['getDevices', 'getRecentlyClosed', 'restore'], ['onChanged'])
    sessions.MAX_SESSION_RESULTS = 25
  }
  if (declares('history')) {
    const history = extend('history', ['addUrl', 'deleteAll', 'deleteRange', 'deleteUrl', 'getVisits', 'search'], ['onVisited', 'onVisitRemoved'])
    history.TransitionType = Object.fromEntries(['link', 'typed', 'auto_bookmark', 'auto_subframe', 'manual_subframe', 'generated', 'auto_toplevel', 'form_submit', 'reload', 'keyword', 'keyword_generated'].map(value => [value.toUpperCase(), value]))
  }
  if (declares('topSites')) extend('topSites', ['get'], [])
  if (declares('bookmarks')) {
    const bookmarks = extend('bookmarks', ['create', 'get', 'getChildren', 'getRecent', 'getSubTree', 'getTree', 'move', 'remove', 'removeTree', 'search', 'update'],
      ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered', 'onImportBegan', 'onImportEnded'])
    bookmarks.FolderType = { BOOKMARKS_BAR: 'bookmarks-bar', OTHER: 'other', MOBILE: 'mobile', MANAGED: 'managed' }
  }
  if (declares('notifications')) extend('notifications', ['create', 'update', 'clear', 'getAll', 'getPermissionLevel'], ['onClicked', 'onButtonClicked', 'onClosed'])
  if (declares('cookies')) extend('cookies', ['get', 'getAll', 'set', 'remove', 'getAllCookieStores'], ['onChanged'])
  if (declares('webNavigation')) extend('webNavigation', ['getFrame', 'getAllFrames'], ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onErrorOccurred', 'onCreatedNavigationTarget', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated', 'onTabReplaced'])
  extend('permissions', ['contains', 'getAll', 'request', 'remove'], ['onAdded', 'onRemoved'])
  if (manifest.permissions?.includes('sidePanel')) {
    extend('sidePanel', ['getOptions', 'setOptions', 'getPanelBehavior', 'setPanelBehavior', 'open', 'close', 'getLayout'], ['onOpened', 'onClosed'])
    const getContexts = nativeRuntime.getContexts?.bind(nativeRuntime)
    nativeRuntime.getContexts = (filter: any = {}, callback?: any) => {
      const result = Promise.all([getContexts ? getContexts({}) : [], call('runtime.sidePanelContexts')()]).then(([native, panels]) => {
        const contexts = [...native.filter((entry: any) => !panels.some((panel: any) => panel.documentUrl === entry.documentUrl)), ...panels]
        return contexts.filter((entry: any) => Object.entries({ contextTypes: 'contextType', contextIds: 'contextId', documentIds: 'documentId', documentOrigins: 'documentOrigin', documentUrls: 'documentUrl', frameIds: 'frameId', tabIds: 'tabId', windowIds: 'windowId' }).every(([plural, single]) => !filter[plural] || filter[plural].includes(entry[single])) && (filter.incognito === undefined || filter.incognito === entry.incognito))
      })
      return complete(result, callback)
    }
    nativeRuntime.ContextType = { ...nativeRuntime.ContextType, SIDE_PANEL: 'SIDE_PANEL' }
  }
  if (declares('downloads')) {
    const downloads = extend('downloads', ['download', 'getFileIcon', 'pause', 'resume', 'cancel', 'open', 'show', 'showDefaultFolder'], ['onCreated', 'onChanged', 'onErased'])
    // Keep extension-supplied regular expressions in the caller's JS world,
    // outside the main process. Search and erase select the same snapshot.
    const select = async (query: any) => {
      if (!query || typeof query !== 'object' || Array.isArray(query)) throw new Error('Invalid download query.')
      const { limit = 1000, orderBy = [], query: terms = [], ...criteria } = query
      if (!Number.isSafeInteger(limit) || limit < 0 || ![orderBy, terms].every(list => Array.isArray(list) && list.every(value => typeof value === 'string'))) throw new Error('Invalid download query.')
      const fields = ['id', 'bytesReceived', 'canResume', 'danger', 'endTime', 'error', 'exists', 'fileSize', 'filename', 'finalUrl', 'mime', 'paused', 'startTime', 'state', 'totalBytes', 'url']
      const keys = orderBy.map((key: string) => {
        const field = key.replace(/^-/, '')
        if (!fields.includes(field)) throw new Error('Invalid download sort key.')
        return { field, sign: key.startsWith('-') ? -1 : 1 }
      })
      const tests = Object.entries(criteria).map(([key, value]) => {
        if (['filenameRegex', 'urlRegex', 'finalUrlRegex'].includes(key) && typeof value === 'string') {
          const matcher = new RegExp(value)
          return (item: any) => matcher.test(item[key.slice(0, -5)])
        }
        if (/^(started|ended)(After|Before)$/u.test(key) && typeof value === 'string') {
          const field = key.startsWith('started') ? 'startTime' : 'endTime', time = Date.parse(value)
          if (!Number.isFinite(time)) throw new Error('Invalid download date.')
          return (item: any) => key.endsWith('After') ? Date.parse(item[field]) > time : Date.parse(item[field]) < time
        }
        if (key === 'totalBytesGreater' && typeof value === 'number') return (item: any) => item.totalBytes > value
        if (key === 'totalBytesLess' && typeof value === 'number') return (item: any) => item.totalBytes < value
        if (!fields.includes(key) || value === undefined) throw new Error('Invalid download filter: ' + key)
        return (item: any) => item[key] === value
      })
      const found = (await bridge.invoke('downloads.search', [])).filter((item: any) => {
        const haystack = [item.filename, item.url, item.finalUrl].join('\n').toLowerCase()
        return tests.every(test => test(item)) && terms.every((term: string) => term.startsWith('-')
          ? !haystack.includes(term.slice(1).toLowerCase()) : haystack.includes(term.toLowerCase()))
      })
      if (keys.length) found.sort((a: any, b: any) => {
        for (const { field, sign } of keys) {
          const left = a[field] ?? '', right = b[field] ?? ''
          if (left !== right) return left < right ? -sign : sign
        }
        return 0
      })
      return limit ? found.slice(0, limit) : found
    }
    downloads.search = (query: any, callback?: any) => complete(select(query), callback)
    downloads.erase = (query: any, callback?: any) => complete(select(query).then(items => bridge.invoke('downloads.erase', [items.map((item: any) => item.id)])), callback)
  }
  nativeRuntime.openOptionsPage = call('runtime.openOptionsPage')
  nativeRuntime.reload = () => { void bridge.invoke('runtime.reload', []).catch(console.error) }
  if (chrome.scripting && (declares('activeTab') || manifest.optional_host_permissions?.length)) {
    const native = chrome.scripting, scripting = { ...native }
    for (const method of ['executeScript', 'insertCSS', 'removeCSS']) {
      scripting[method] = (details: any, callback?: any) => {
        const pending = native[method](details).catch((error: Error) => {
          // Only a pre-execution host permission failure is eligible. Never
          // replay a script after an exception or a partial injection.
          if (!/^Cannot access contents of (?:the page|url ".*")\. Extension manifest must request permission to access (?:the respective|this) host\.$/u.test(error.message)) throw error
          const payload = { ...details }
          if (payload.func !== undefined) payload.func = Function.prototype.toString.call(payload.func)
          return bridge.invoke('scripting.' + method, [payload])
        })
        return complete(pending, callback)
      }
    }
    bind('scripting', scripting)
  }
  if (chrome.declarativeNetRequest?.getSessionRules) {
    const original = chrome.declarativeNetRequest, dnr = { ...original }
    bind('declarativeNetRequest', dnr)
    // Keep native rule contents and validation intact, including allowAllRequests.
    for (const name of ['updateSessionRules', 'updateDynamicRules', 'updateEnabledRulesets']) {
      const update = original[name].bind(original)
      dnr[name] = (options: unknown, callback?: () => void) =>
        complete(update(options).then(() => call('dnr.refresh')()), callback)
    }
  }
  // Electron stores sync locally in this partition. Keep native access
  // control, managed storage, quotas and content-script visibility. Only a
  // pre-existing HBS store that could not migrate needs the old data bridge.
  if (chrome.storage?.sync && declares('storage') && (bridge.isWorker || location.pathname !== '/hbs-extension-management.html')) {
    const sync = chrome.storage.sync
    const legacy = bridge.invoke('storage.sync.legacy', []).catch(() => false)
    for (const name of ['get', 'getKeys', 'set', 'remove', 'clear', 'getBytesInUse']) {
      const original = sync[name].bind(sync)
      sync[name] = (...args: any[]) => {
        const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
        if (name === 'getBytesInUse' && Array.isArray(args[0])) args[0] = [...new Set(args[0])]
        return complete(legacy.then((old: boolean) => old ? bridge.invoke('storage.sync.' + name, args) : original(...args)), callback)
      }
    }
    const changes = event('storage.onChanged')
    for (const area of [chrome.storage, sync]) {
      const native = area.onChanged
      const listeners = new Map<any, any>()
      area.onChanged = {
        addListener(listener: any) {
          if (listeners.has(listener)) return
          const wrapped = (delta: any, name: string) => area === sync ? listener(delta) : listener(delta, name)
          listeners.set(listener, wrapped)
          native.addListener(listener)
          void legacy.then((old: boolean) => { if (old && listeners.get(listener) === wrapped) changes.addListener(wrapped) })
        },
        removeListener(listener: any) {
          native.removeListener(listener)
          changes.removeListener(listeners.get(listener))
          listeners.delete(listener)
        },
        hasListener(listener: any) { return native.hasListener(listener) },
        hasListeners() { return native.hasListeners() },
      }
    }
  }
  if (manifest.permissions?.includes('userScripts')) extend('userScripts', ['execute', 'register', 'unregister', 'update', 'getScripts', 'configureWorld', 'getWorldConfigurations', 'resetWorldConfiguration'], [])
  const userMessages = new Set<any>(), userConnections = new Set<any>(), ports = new Map<string, any>()
  const localEvent = (listeners: Set<any>) => ({
    addListener: (listener: any) => { listeners.add(listener) },
    removeListener: (listener: any) => { listeners.delete(listener) },
    hasListener: (listener: any) => listeners.has(listener),
    hasListeners: () => listeners.size > 0,
  })
  if (declares('nativeMessaging')) {
    nativeRuntime.sendNativeMessage = call('runtime.sendNativeMessage')
    nativeRuntime.connectNative = (application: string) => {
      const token = crypto.randomUUID()
      const messages = new Set<any>(), disconnects = new Set<any>()
      let closed = false
      const finish = (error?: Error, notify = true) => {
        if (closed) return
        closed = true
        stop()
        if (!notify) return
        const fire = () => { for (const listener of disconnects) listener(port) }
        if (error) complete(Promise.reject(error), fire)
        else fire()
      }
      const stop = bridge.listen('nativePort:' + token, (packet: any) => {
        if (packet.closed) finish(packet.error ? new Error(packet.error) : undefined)
        else if (!closed) for (const listener of messages) listener(packet.message, port)
      })
      const ready = bridge.invoke('runtime.connectNative', [application, token])
      void ready.catch(finish)
      const port = {
        name: '', onMessage: localEvent(messages), onDisconnect: localEvent(disconnects),
        postMessage(message: any) {
          if (closed) throw new Error('Attempting to use a disconnected port object')
          const copy = JSON.parse(JSON.stringify(message))
          void ready.then(() => bridge.invoke('runtime.postNativeMessage', [token, copy])).catch(finish)
        },
        disconnect() {
          if (closed) return
          finish(undefined, false)
          void ready.then(() => bridge.invoke('runtime.disconnectNative', [token])).catch(() => {})
        },
      }
      return port
    }
  }
  nativeRuntime.onUserScriptMessage = localEvent(userMessages)
  nativeRuntime.onUserScriptConnect = localEvent(userConnections)
  const receiveUserScript = async (packet: any) => {
    if (packet.type === 'connect') {
      const messages = new Set<any>(), disconnects = new Set<any>()
      const port = { name: packet.name, sender: packet.sender, onMessage: localEvent(messages), onDisconnect: localEvent(disconnects), postMessage: (message: any) => call('userScript.reply')({ token: packet.token, port: packet.port, type: 'message', message }), disconnect: () => call('userScript.reply')({ token: packet.token, port: packet.port, type: 'disconnect' }), messages, disconnects }
      ports.set(packet.port, port); for (const listener of userConnections) listener(port)
    } else if (packet.port) {
      const port = ports.get(packet.port); if (!port) return
      for (const listener of packet.type === 'disconnect' ? port.disconnects : port.messages) listener(packet.message, port)
      if (packet.type === 'disconnect') ports.delete(packet.port)
    } else {
      let answered = false
      const respond = (value: any) => { if (answered) return; answered = true; void call('userScript.reply')({ token: packet.token, request: packet.request, value }) }
      let pending = false
      for (const listener of userMessages) { const result = listener(packet.message, packet.sender, respond); if (result === true) pending = true; else if (result?.then) { pending = true; void result.then(respond) } }
      if (bridge.isWorker && !answered && !pending) respond(undefined)
    }
  }
  if (bridge.isWorker) bridge.listen('userScript', receiveUserScript)
  else if (manifest.permissions?.includes('userScripts')) bridge.listen('runtime.onUserScriptMessage', receiveUserScript)
  if (!global.browser) global.browser = chrome
  else if (global.browser !== chrome) for (const key of ['runtime', 'tabs', 'windows', 'commands', 'action', 'bookmarks', 'history', 'topSites', 'sessions', 'search', 'contextMenus', 'notifications', 'cookies', 'webNavigation', 'webRequest', 'debugger', 'tabGroups', 'permissions', 'downloads', 'sidePanel', 'storage', 'scripting', 'userScripts', 'declarativeNetRequest']) if (chrome[key]) Object.defineProperty(global.browser, key, { configurable: true, enumerable: true, writable: true, value: chrome[key] })
}

function installUserScriptWorld(world: UserScriptWorld) {
  const global = globalThis as any, bridge = global.__hbsClaimUserScriptBridge()
  // A worker multiplexes ports from many frames. getRandomValues is also
  // available to user scripts on HTTP pages where randomUUID is absent.
  const nextId = () => crypto.getRandomValues(new Uint32Array(4)).join('-')
  const ports = new Map<string, any>()
  const event = () => { const listeners = new Set<any>(); return { addListener: (listener: any) => listeners.add(listener), removeListener: (listener: any) => listeners.delete(listener), hasListener: (listener: any) => listeners.has(listener), emit: (...args: any[]) => { for (const listener of listeners) listener(...args) } } }
  const messages = new Set<any>()
  const runtime: any = { id: world.extensionId, onMessage: {
    addListener: (listener: any) => { messages.add(listener) }, removeListener: (listener: any) => { messages.delete(listener) },
    hasListener: (listener: any) => messages.has(listener), hasListeners: () => messages.size > 0,
  }, getURL: (filename: string) => `chrome-extension://${world.extensionId}/${filename.replace(/^\//u, '')}` }
  if (world.messaging) {
    runtime.sendMessage = (message: any, callback?: any) => { const result = bridge.send({ type: 'message', request: nextId(), message }); if (!callback) return result; void result.then(callback, (error: Error) => { runtime.lastError = { message: error.message }; callback(); delete runtime.lastError }) }
    runtime.connect = (options: any = {}) => {
      const id = nextId(), ready = bridge.send({ type: 'connect', port: id, name: options.name ?? '' })
      const port = { name: options.name ?? '', onMessage: event(), onDisconnect: event(), postMessage: (message: any) => { void ready.then(() => bridge.send({ type: 'message', port: id, message })) }, disconnect: () => { void ready.then(() => bridge.send({ type: 'disconnect', port: id })); ports.delete(id) } }
      ports.set(id, port); return port
    }
    bridge.listen((message: any) => {
      if (message.type === 'tabMessage') {
        let sent = false, pending = false
        const reply = (value: any, handled = true, error?: string) => {
          if (sent) return
          sent = true
          void bridge.send({ type: 'tabReply', request: message.request, handled, value, error }).catch(() => {})
        }
        const respond = (value: any) => reply(value)
        const fail = (error: unknown) => reply(undefined, true, String(error))
        for (const listener of messages) {
          try {
            const result = listener(message.message, { id: world.extensionId }, respond)
            if (result === true) pending = true
            else if (result?.then) { pending = true; void result.then(respond, fail) }
          } catch (error) { fail(error) }
        }
        if (!pending) reply(undefined, false)
        return
      }
      const port = ports.get(message.port)
      if (!port) return
      if (message.type === 'disconnect') { port.onDisconnect.emit(port); ports.delete(message.port) }
      else port.onMessage.emit(message.message, port)
    })
  }
  global.chrome = { runtime, extension: { inIncognitoContext: false } }; global.browser = global.chrome
}
