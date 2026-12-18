// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { injectFrames } from './browser-extension-injection'
import type { IpcMainEvent, Session, WebContents, WebFrameMain } from 'electron'
import { object, strings, extensionFile, type ChromeExtensionManifest } from './browser-extension-packages'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'
import { frameInfo } from './browser-extension-navigation'
import { extensionSites } from './browser-extension-permissions'

interface Script { id: string; js: { code?: string; file?: string }[]; matches: string[]; excludeMatches?: string[]; includeGlobs?: string[]; excludeGlobs?: string[]; allFrames?: boolean; runAt?: string; world?: string; worldId?: string }
interface World { csp?: string; messaging?: boolean; worldId?: string }
interface StoredScripts { schemaVersion: 1; scripts: Script[]; worlds: World[] }
export interface UserScriptExtension { id: string; grants?: string[]; directory: string; manifest: ChromeExtensionManifest; enabled: boolean; allowUserScripts: boolean; allowFileAccess: boolean }
const escape = (value: string) => value.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')
function glob(pattern: string, value: string): boolean { return new RegExp(`^${escape(pattern).replace(/\*/gu, '.*')}$`, 'u').test(value) }
export function matchesExtensionPattern(pattern: string, raw: string): boolean {
  let url: URL
  try { url = new URL(raw) } catch { return false }
  if (pattern === '<all_urls>') return ['http:', 'https:', 'file:', 'ftp:'].includes(url.protocol)
  const match = /^(\*|https?|file|ftp):\/\/([^/]*)(\/.*)$/u.exec(pattern)
  if (!match) return false
  const [, scheme, host, pathname] = match
  return (scheme === '*' ? ['http:', 'https:'].includes(url.protocol) : `${scheme}:` === url.protocol)
    && (host === '*' || host.startsWith('*.') && (url.hostname === host.slice(2) || url.hostname.endsWith(host.slice(1))) || host === url.hostname)
    && glob(pathname, `${url.pathname}${url.search}`)
}
function canRun(extension: UserScriptExtension, url: string) {
  return extension.enabled && extension.allowUserScripts && (!url.startsWith('file:') || extension.allowFileAccess)
    && extensionSites(extension.manifest, extension.grants).some(pattern => matchesExtensionPattern(pattern, url))
}
function sources(value: Record<string, unknown>) {
  if (!Array.isArray(value.js) || !value.js.length) throw new Error('Invalid user script sources.')
  return value.js.map(raw => {
    const source = object(raw)
    if (typeof source.code === 'string' && source.file === undefined) return { code: source.code }
    if (typeof source.file === 'string' && source.file && source.code === undefined) return { file: source.file }
    throw new Error('A script source requires code or file.')
  })
}
function validateWorld(value: Record<string, unknown>) {
  if (value.world !== undefined && value.world !== 'USER_SCRIPT' && value.world !== 'MAIN') throw new Error('Invalid user script world.')
  if (value.worldId !== undefined && (typeof value.worldId !== 'string' || value.worldId.startsWith('_') || value.world === 'MAIN')) throw new Error('Invalid user script worldId.')
}
function scriptCode(extension: UserScriptExtension, js: Script['js']) {
  return js.map(source => source.code ?? fs.readFileSync(extensionFile(extension.directory, source.file!), 'utf8')).join('\n;\n')
}
function parseScript(raw: unknown): Script {
  const value = object(raw)
  if (typeof value.id !== 'string' || !value.id || !Array.isArray(value.js) || !value.js.length) throw new Error('Invalid user script.')
  const js = sources(value)
  validateWorld(value)
  if (value.runAt !== undefined && !['document_start', 'document_end', 'document_idle'].includes(String(value.runAt))) throw new Error('Invalid user script runAt.')
  if (value.allFrames !== undefined && typeof value.allFrames !== 'boolean' || value.worldId !== undefined && typeof value.worldId !== 'string') throw new Error('Invalid user script options.')
  return { ...value, id: value.id, js, matches: strings(value.matches), ...Object.fromEntries(['excludeMatches', 'includeGlobs', 'excludeGlobs'].filter(key => value[key] !== undefined).map(key => [key, strings(value[key])])) } as Script
}

/** Chromium-isolated worlds with per-extension CSP and a narrow user-script message bridge. */
export class BrowserExtensionUserScripts {
  private readonly stores = new Map<string, StoredScripts>()
  private readonly contexts = new Map<string, { extensionId: string; worldId?: string; frame: WebFrameMain; url: string; tabId: number; messaging: boolean; pending: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>; ports: Set<string> }>()
  private readonly observedContents = new WeakSet<WebContents>()
  private readonly replies = new Map<string, { tokens: Set<string>; resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  constructor(private readonly session: Session, private readonly directory: string, private readonly extensions: () => UserScriptExtension[],
    private readonly notifyPages: (id: string, packet: unknown) => void) {}
  private read(id: string): StoredScripts {
    const cached = this.stores.get(id); if (cached) return cached
    const document = readConfigDocument(path.join(this.directory, id, 'user-scripts.json'))
    if (document.status === 'absent') return { schemaVersion: 1, scripts: [], worlds: [] }
    if (document.status !== 'valid' || document.parsed.schemaVersion !== 1 || !Array.isArray(document.parsed.scripts) || !Array.isArray(document.parsed.worlds)) throw new Error('已保存的用户脚本无法读取，原数据已保留。')
    const value: StoredScripts = { schemaVersion: 1, scripts: document.parsed.scripts.map(parseScript), worlds: document.parsed.worlds.map(item => object(item) as World) }
    this.stores.set(id, value); return value
  }
  private save(id: string, value: StoredScripts) {
    const filename = path.join(this.directory, id, 'user-scripts.json')
    fs.mkdirSync(path.dirname(filename), { recursive: true })
    writeConfigDocumentAtomically({ configPath: filename, backupPath: `${filename}.bak`, contents: JSON.stringify(value) })
    this.stores.set(id, value)
  }
  request(extension: UserScriptExtension, method: string, input: unknown): unknown {
    if (!extension.enabled || !extension.allowUserScripts) throw new Error('请在扩展详情中开启“允许用户脚本”。')
    const previous = this.read(extension.id), next = structuredClone(previous)
    if (method === 'getScripts') { const ids = input === undefined ? undefined : object(input).ids; return next.scripts.filter(script => ids === undefined || strings(ids).includes(script.id)) }
    if (method === 'getWorldConfigurations') return next.worlds
    if (method === 'register' || method === 'update') {
      if (!Array.isArray(input)) throw new Error('Invalid user scripts.')
      const updates = input.map(raw => {
        const value = object(raw), existing = next.scripts.find(script => script.id === value.id)
        if (method === 'register' ? Boolean(existing) : !existing) throw new Error(`Invalid user script id: ${String(value.id)}`)
        const parsed = parseScript({ ...(method === 'update' ? existing : {}), ...value })
        for (const source of parsed.js) if (source.file) fs.readFileSync(extensionFile(extension.directory, source.file))
        return parsed
      })
      if (new Set(updates.map(script => script.id)).size !== updates.length) throw new Error('Duplicate user script id.')
      next.scripts = next.scripts.filter(script => !updates.some(update => update.id === script.id)).concat(updates)
    } else if (method === 'unregister') {
      const ids = input === undefined ? undefined : object(input).ids
      next.scripts = ids === undefined ? [] : next.scripts.filter(script => !strings(ids).includes(script.id))
    } else if (method === 'configureWorld') {
      const world = object(input)
      validateWorld(world)
      if (world.csp !== undefined && typeof world.csp !== 'string' || world.messaging !== undefined && typeof world.messaging !== 'boolean' || world.worldId !== undefined && typeof world.worldId !== 'string') throw new Error('Invalid user script world.')
      next.worlds = next.worlds.filter(item => item.worldId !== world.worldId).concat(world)
    } else if (method === 'resetWorldConfiguration') next.worlds = next.worlds.filter(item => item.worldId !== input)
    else throw new Error('Unsupported userScripts operation.')
    this.save(extension.id, next); return undefined
  }
  private world(extension: UserScriptExtension, tabId: number, frame: WebFrameMain, world: unknown, worldId: string | undefined) {
    if (world === 'MAIN') return { main: true, extensionId: extension.id }
    const config = this.read(extension.id).worlds.find(item => item.worldId === worldId)
    const existing = [...this.contexts].find(([, context]) => context.extensionId === extension.id
      && context.frame === frame && context.url === frame.url && context.worldId === worldId)
    const token = existing?.[0] ?? randomUUID()
    const messaging = existing?.[1].messaging ?? config?.messaging === true
    if (!existing) this.contexts.set(token, { extensionId: extension.id, frame, url: frame.url, tabId, worldId, messaging, pending: new Map(), ports: new Set() })
    return { token, extensionId: extension.id, messaging, csp: config?.csp ?? "script-src 'self' 'unsafe-inline' 'unsafe-eval'" }
  }
  authorize(event: IpcMainEvent, id: unknown, documentId: unknown) {
    const frame = event.senderFrame
    return Boolean(frame && !frame.detached && !frame.isDestroyed() && frameInfo(frame).documentId === documentId
      && this.extensions().some(ext => ext.id === id && ext.manifest.permissions?.includes('userScripts') && canRun(ext, frame.url)))
  }
  async execute(extension: UserScriptExtension, input: unknown, tabs: Iterable<WebContents>) {
    if (!extension.enabled || !extension.allowUserScripts) throw new Error('请在扩展详情中开启“允许用户脚本”。')
    const options = object(input)
    validateWorld(options)
    const code = scriptCode(extension, sources(options))
    return injectFrames(this.session, tabs, options, (_tab, frame) => canRun(extension, frame.url),
      (tab, frame) => ({ world: this.world(extension, tab.id, frame, options.world, options.worldId as string | undefined), code }))
  }
  prepare(event: IpcMainEvent): unknown[] {
    const frame = event.senderFrame
    if (!frame || event.sender.session !== this.session) return []
    if (!this.observedContents.has(event.sender)) {
      const id = event.sender.id; this.observedContents.add(event.sender)
      // A history API or fragment navigation keeps the same JavaScript
      // worlds. Keep their ports, but check grants against the new URL.
      event.sender.on('did-navigate-in-page', (_event, url, _main, processId, routingId) => {
        for (const [token, context] of this.contexts) {
          const current = context.frame
          if (context.tabId !== id || current.isDestroyed() || current.detached
            || current.processId !== processId || current.routingId !== routingId) continue
          if (!this.extensions().some(ext => ext.id === context.extensionId && canRun(ext, url))) this.release(token)
          else context.url = url
        }
      })
      event.sender.once('destroyed', () => { for (const [token, context] of this.contexts) if (context.tabId === id) this.release(token) })
    }
    const url = frame.url
    for (const [token, context] of this.contexts) if (context.frame === frame || context.frame.isDestroyed()) this.release(token)
    const groups: unknown[] = []
    for (const extension of this.extensions()) {
      if (!canRun(extension, url)) continue
      try {
        const stored = this.read(extension.id)
        const matched = stored.scripts.filter(script => (script.allFrames || frame === event.sender.mainFrame)
          && script.matches.some(pattern => matchesExtensionPattern(pattern, url))
          && !script.excludeMatches?.some(pattern => matchesExtensionPattern(pattern, url))
          && (!script.includeGlobs?.length || script.includeGlobs.some(pattern => glob(pattern, url)))
          && !script.excludeGlobs?.some(pattern => glob(pattern, url)))
        const byWorld = new Map<string, Script[]>()
        for (const script of matched) {
          const key = script.world === 'MAIN' ? 'main' : 'user:' + (script.worldId ?? '')
          const batch = byWorld.get(key) ?? []
          batch.push(script)
          byWorld.set(key, batch)
        }
        for (const batch of byWorld.values()) {
          const { world, worldId } = batch[0]
          const scripts = batch.sort((a, b) => a.id.localeCompare(b.id)).map(script =>
            ({ id: script.id, runAt: script.runAt ?? 'document_idle', code: scriptCode(extension, script.js) }))
          groups.push({ ...this.world(extension, event.sender.id, frame, world, worldId), scripts })
        }
      } catch (error) { console.error('[browser-user-scripts]', extension.id, error) }
    }
    return groups
  }
  /** Deliver only to the sender's own messaging-enabled worlds in the addressed document. */
  async sendToTab(extension: UserScriptExtension, tabId: unknown, message: unknown, options: unknown) {
    const target = object(options ?? {})
    const contexts = [...this.contexts].filter(([, context]) => {
      if (!context.messaging || context.extensionId !== extension.id || context.tabId !== tabId
        || context.frame.isDestroyed() || context.frame.detached || context.frame.url !== context.url || !canRun(extension, context.url)) return false
      const info = frameInfo(context.frame)
      return (target.frameId === undefined || target.frameId === info.frameId)
        && (target.documentId === undefined || target.documentId === info.documentId)
    })
    if (!contexts.length) throw new Error('Could not establish connection. Receiving end does not exist.')
    const request = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      this.replies.set(request, { tokens: new Set(contexts.map(([token]) => token)), resolve, reject })
      for (const [token, context] of contexts) {
        try { context.frame.send(`hbs:user-script:${token}`, { type: 'tabMessage', request, message }) }
        catch { this.finishReply(request, token) }
      }
    })
  }
  private finishReply(request: string, token: string, reply?: Record<string, unknown>) {
    const pending = this.replies.get(request)
    if (!pending?.tokens.delete(token)) return
    if (!reply?.handled && pending.tokens.size) return
    this.replies.delete(request)
    if (!reply) pending.reject(new Error('The message port closed before a response was received.'))
    else if (typeof reply.error === 'string') pending.reject(new Error(reply.error))
    else pending.resolve(reply.value)
  }
  async message(frame: WebFrameMain, token: string, raw: unknown): Promise<unknown> {
    const context = this.contexts.get(token), value = object(raw)
    if (!context || context.frame !== frame || frame.isDestroyed() || context.url !== frame.url || !context.messaging
      || !this.extensions().some(ext => ext.id === context.extensionId && canRun(ext, context.url))) throw new Error('User script context is no longer active.')
    if (value.type === 'tabReply' && typeof value.request === 'string') return this.finishReply(value.request, token, value)
    if (!['message', 'connect', 'disconnect'].includes(String(value.type))) throw new Error('Invalid user script message.')
    if (value.port !== undefined && typeof value.port !== 'string' || value.request !== undefined && typeof value.request !== 'string') throw new Error('Invalid user script message id.')
    if (value.type === 'connect') context.ports.add(String(value.port))
    else if (value.port && !context.ports.has(String(value.port))) throw new Error('User script port is closed.')
    const worker = await this.session.serviceWorkers.startWorkerForScope(`chrome-extension://${context.extensionId}/`)
    if (this.contexts.get(token) !== context || frame.isDestroyed() || context.url !== frame.url) throw new Error('User script context is no longer active.')
    let senderOrigin = 'null'
    if (context.url) {
      try { senderOrigin = new URL(context.url).origin } catch { senderOrigin = 'null' }
    }
    const { frameId, documentId, documentLifecycle } = frameInfo(frame)
    const packet = { ...value, token, sender: { id: context.extensionId, url: context.url, origin: senderOrigin, frameId, documentId, documentLifecycle, tab: { id: context.tabId } } }
    if (value.request) return new Promise((resolve, reject) => {
      context.pending.set(String(value.request), { resolve, reject })
      worker.send('hbs:extension-event:userScript', packet)
      this.notifyPages(context.extensionId, packet)
    })
    worker.send('hbs:extension-event:userScript', packet)
    if (value.type === 'disconnect') context.ports.delete(String(value.port))
    return undefined
  }
  reply(extensionId: string, raw: unknown) {
    const value = object(raw), context = this.contexts.get(String(value.token))
    if (!context || context.extensionId !== extensionId || context.frame.isDestroyed() || context.url !== context.frame.url) return
    if (typeof value.request === 'string') { context.pending.get(value.request)?.resolve(value.value); context.pending.delete(value.request) }
    else if (typeof value.port === 'string' && context.ports.has(value.port)) { context.frame.send(`hbs:user-script:${String(value.token)}`, value); if (value.type === 'disconnect') context.ports.delete(value.port) }
  }
  refreshAccess(id: string) {
    const extension = this.extensions().find(item => item.id === id)
    for (const [token, context] of this.contexts) {
      if (context.extensionId === id && (!extension || !canRun(extension, context.url))) this.release(token)
    }
  }
  revoke(extensionId: string) { for (const [token, context] of this.contexts) if (context.extensionId === extensionId) this.release(token) }
  clear(extensionId: string) { this.revoke(extensionId); this.stores.delete(extensionId) }
  disposeFrame(contentsId: number, frame: WebFrameMain | null, token: unknown) {
    if (typeof token !== 'string') return
    const context = this.contexts.get(token)
    if (context?.tabId === contentsId && (context.frame === frame || !frame && context.frame.isDestroyed())) this.release(token)
  }
  private release(token: string) {
    const context = this.contexts.get(token); if (!context) return
    this.contexts.delete(token)
    for (const request of this.replies.keys()) this.finishReply(request, token)
    for (const pending of context.pending.values()) pending.reject(new Error('The message port closed before a response was received.'))
    for (const port of context.ports) if (!context.frame.isDestroyed()) context.frame.send(`hbs:user-script:${token}`, { type: 'disconnect', port })
    for (const [version, info] of Object.entries(this.session.serviceWorkers.getAllRunning())) if (info.scope === `chrome-extension://${context.extensionId}/`) {
      const worker = this.session.serviceWorkers.getWorkerFromVersionID(Number(version))
      if (worker) for (const port of context.ports) try { worker.send('hbs:extension-event:userScript', { type: 'disconnect', token, port }) } catch { /* The worker is already stopping. */ }
    }
  }
}
