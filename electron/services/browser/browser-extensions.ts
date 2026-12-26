// SPDX-License-Identifier: MPL-2.0
import { app, dialog, WebContentsView, type Session, type BrowserWindow, type WebContents, type DownloadItem } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BrowserExtensionEntry, BrowserExtensionCandidate, BrowserExtensionsState } from '@shared/browser/browserExtensions'
import type { BrowserWorkbenchDownloadEntry } from '@shared/browser/browserWorkbench'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'
import { chromeExtensionId, copyChromeExtension, extensionPresentation, newExtensionKey, object, parseChromeManifest, readChromeManifest, strings, unpackChromeArchive, withChromeExtensionStaging, type ChromeExtensionManifest } from './browser-extension-packages'
import type { ExtensionHistoryStore } from './browser-extension-history'
import { BrowserExtensionCompatibility } from './browser-extension-compatibility'
import type { BrowserDebugger } from './browser-debugger'
import { browserCatalog, downloadRelease, latestRelease } from './browser-extension-catalog'
import { declaredOptional, extensionSites, needsNewPermissions } from './browser-extension-permissions'
import { EXTENSION_REMOTE_UPDATE_DEFAULT_CONCURRENCY } from '../extensions/extension-remote-update-scheduler'
import { MARKETPLACE_CATALOG_DEFAULT_STARTUP_DELAY_MS, MARKETPLACE_CATALOG_DEFAULT_TTL_MS } from '../extensions/marketplace-catalog-service'
import { getMainTranslator } from '../../i18n/main-locale'

interface Source { sourceId: string; source: string; repository?: string; releaseId?: string }
interface Installation extends Source { id: string; key: string; name: string; version: string; icon?: string; installed: boolean; enabled: boolean; pinned: boolean; allowFileAccess: boolean; allowUserScripts: boolean; manifest: ChromeExtensionManifest; grants: string[] }
interface Candidate { id: string; sourcePath: string; archiveDigest?: string; sourceId: string; source: string; manifest: ChromeExtensionManifest; name: string; icon?: string }
interface ExtensionBrowserHost {
  session: Session; preload: string
  window: () => BrowserWindow | null; activeTab: () => WebContents | null
  createTab: (details: { url?: string; active?: boolean }) => Promise<WebContents>
  navigateTab: (contents: WebContents, url: string) => Promise<void>
  selectTab: (contents: WebContents) => void; closeTab: (contents: WebContents) => void
  captureVisibleTab?: (contents: WebContents) => Promise<string>
  reorderTabs?: (ordered: WebContents[]) => void
  getTabZoom?: (contents: WebContents) => number
  setTabZoom?: (contents: WebContents, factor: number) => void
  allowedUrl: (url: string) => boolean
  download: (item: DownloadItem, filename?: string, ask?: boolean) => BrowserWorkbenchDownloadEntry
  downloads: () => BrowserWorkbenchDownloadEntry[]
  downloadAction: (id: string, operation: 'pause' | 'resume' | 'cancel' | 'open' | 'show' | 'remove') => Promise<unknown>
  openDownloadDirectory: () => Promise<unknown>; changed: () => void
  privateObservation: (contents: WebContents, payload: unknown, frame: Electron.WebFrameMain) => void
  searchUrl?: (query: string) => string
  history?: ExtensionHistoryStore
  publicTab?: (contents: WebContents) => boolean
  debuggerFor: (contents: WebContents) => BrowserDebugger
  prepareSession: (protectedOrigins: string[]) => Promise<void>
}
function readInstallations(root: string, preserved: unknown[]): Installation[] {
  const document = readConfigDocument(path.join(root, 'extensions.json'))
  if (document.status === 'valid') {
    if (document.parsed.schemaVersion !== 1 || !Array.isArray(document.parsed.extensions)) throw new Error('浏览器扩展记录版本无法识别，原数据已保留。')
    return document.parsed.extensions.flatMap(raw => {
      try {
        const value = object(raw)
        if (typeof value.id !== 'string' || !/^[a-p]{32}$/u.test(value.id) || typeof value.key !== 'string' || chromeExtensionId(value.key) !== value.id
          || ['installed', 'enabled', 'pinned', 'allowFileAccess', 'allowUserScripts'].some(key => typeof value[key] !== 'boolean')
          || ['name', 'version', 'sourceId', 'source'].some(key => typeof value[key] !== 'string')) throw new Error('浏览器扩展记录无效，原数据已保留。')
        parseChromeManifest(value.manifest); strings(value.grants); return [value as unknown as Installation]
      } catch (error) {
        console.warn('[browser-extensions] Preserving unreadable extension installation entry:', error)
        preserved.push(raw)
        return []
      }
    })
  } else if (document.status !== 'absent') throw new Error('浏览器扩展记录无法读取，原数据已保留。')
  return []
}

export function installedBrowserExtensionCount() {
  return readInstallations(path.join(app.getPath('userData'), 'browser-extensions'), []).filter(record => record.installed).length
}

function importedId(source: Source) {
  return /^(?:Chrome|Edge)\/(?:Default|Profile \d+)\/([a-p]{32})$/u.exec(source.sourceId)?.[1]
}

function catalogId(source: Source) {
  if (source.sourceId.startsWith('catalog:')) return source.sourceId.slice(8)
  const id = importedId(source)
  return id ? browserCatalog().getEntries().find(entry => entry.knownExtensionIds?.includes(id))?.id : undefined
}

function newerVersion(next: string, current: string) {
  const a = next.split('.').map(Number), b = current.split('.').map(Number)
  if (![...a, ...b].every(Number.isSafeInteger)) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff) return diff > 0
  }
  return false
}

export class BrowserExtensions {
  readonly ready: Promise<void>
  runtime!: BrowserExtensionCompatibility
  private readonly root = path.join(app.getPath('userData'), 'browser-extensions')
  private records: Installation[] = []
  private readonly preservedUnreadableRecords: unknown[] = []
  private readonly batches = { host: new Map<string, Candidate>(), browser: new Map<string, Candidate>() }
  private readonly updateErrors = new Map<string, string>()
  private updateTimer?: ReturnType<typeof setTimeout>
  private abort = new AbortController()
  private updateFlight?: Promise<void>
  get installedCount() { return this.records.filter(record => record.installed).length }

  private scheduleUpdates(delay: number) {
    clearTimeout(this.updateTimer)
    if (this.suspended) return
    const { signal } = this.abort
    this.updateTimer = setTimeout(() => {
      void this.checkUpdates().catch(error => {
        if (!signal.aborted) console.warn('[browser-extensions] Update check failed:', error)
      }).finally(() => {
        if (!signal.aborted) this.scheduleUpdates(MARKETPLACE_CATALOG_DEFAULT_TTL_MS)
      })
    }, delay)
    this.updateTimer.unref()
  }

  private enqueue<T>(action: () => Promise<T>) {
    const task = this.serial.then(action, action)
    this.serial = task.catch(() => {})
    return task
  }

  private checkUpdates() {
    if (this.updateFlight) return this.updateFlight
    const { signal } = this.abort
    this.updateFlight = this.updateAll(signal).finally(() => {
      if (this.abort.signal === signal) this.updateFlight = undefined
    })
    return this.updateFlight
  }

  private async updateAll(signal: AbortSignal) {
    const installed = this.records.filter(item => item.installed && (item.sourceId.startsWith('catalog:') || /^(Chrome|Edge)\//u.test(item.sourceId)))
    if (!installed.length) return
    const imported = new Map<string, Candidate>()
    const check = async (item: Installation) => {
      signal.throwIfAborted()
      const current = () => {
        signal.throwIfAborted()
        const record = this.require(item.id)
        if (record.sourceId !== item.sourceId || record.version !== item.version || record.repository !== item.repository) throw new Error('扩展安装记录已变化。')
      }
      try {
        this.updateErrors.delete(item.id)
        if (item.sourceId.startsWith('catalog:')) {
          await this.installCatalog(item.sourceId.slice(8), current, item)
        } else {
          const candidate = [...imported.values()].find(value => value.sourceId === item.sourceId)
          if (candidate && newerVersion(candidate.manifest.version, item.version)) {
            await this.enqueue(() => this.install(candidate, current, item))
          }
        }
      } catch (error) {
        if (!signal.aborted && this.records.some(value => value.id === item.id && value.installed)) {
          this.updateErrors.set(item.id, error instanceof Error ? error.message : String(error))
        }
      }
    }
    // Keep local imports independent of a slow or offline marketplace.
    // Check upstream releases concurrently, but serialize actual replacements.
    const remote = installed.filter(item => item.sourceId.startsWith('catalog:'))
    const local = installed.filter(item => !item.sourceId.startsWith('catalog:'))
    const checkCatalog = async () => {
      if (!remote.length) return
      await browserCatalog().refresh()
      const queue = remote.values()
      const worker = async () => { for (const item of queue) await check(item) }
      await Promise.all(Array.from({ length: Math.min(EXTENSION_REMOTE_UPDATE_DEFAULT_CONCURRENCY, remote.length) }, worker))
    }
    const checkImported = async () => {
      if (!local.length) return
      await this.discover(imported)
      for (const item of local) await check(item)
    }
    await Promise.all([checkCatalog(), checkImported()])
    if (!signal.aborted) this.host.changed()
  }

  private async installCatalog(id: unknown, assertCurrent: () => void, previous?: Installation) {
    const entry = browserCatalog().getEntries().find(value => value.id === id)
    if (!entry) throw new Error('未找到精选扩展。')
    const sourceId = 'catalog:' + entry.id
    const signal = this.abort.signal
    if (previous && previous.repository !== entry.source.repository) throw new Error('扩展发布来源已变化，请重新确认安装。')
    const release = await latestRelease(entry, signal)
    if (previous && release.id === previous.releaseId) return
    await withChromeExtensionStaging(this.root, async staging => {
      const { directory } = await downloadRelease(release, staging, signal)
      const manifest = await readChromeManifest(directory)
      if (previous && !newerVersion(manifest.version, previous.version)) return
      await this.enqueue(async () => {
        assertCurrent()
        signal.throwIfAborted()
        if (!previous && this.records.some(item => item.installed && (item.sourceId === sourceId || entry.knownExtensionIds?.includes(importedId(item) ?? item.id)))) return
        await this.installPrepared({ sourceId, source: '官方开源精选', repository: entry.source.repository, releaseId: release.id }, directory, assertCurrent, previous)
      })
    })
  }

  private readonly errors = new Map<string, string>()
  private serial: Promise<unknown> = Promise.resolve()
  private readonly loaded = new Map<string, { registrationView?: WebContentsView }>()
  private suspended = false
  constructor(private readonly host: ExtensionBrowserHost) {
    this.records = readInstallations(this.root, this.preservedUnreadableRecords)
    this.ready = this.initialize()
  }
  private async initialize() {
    await this.host.prepareSession(this.records.map(item => `chrome-extension://${item.id}`))
    const host = this.host
    this.runtime = new BrowserExtensionCompatibility({ ...host, directory: path.join(this.root, 'data'),
      reload: id => this.request({ action: 'reload', id }).then(() => {}),
      setOptionalPermissions: (id, permissions, remove) => { const record = this.require(id); if (this.suspended || !record.enabled || !this.host.session.extensions.getExtension(id)) throw new Error('扩展已停用。'); this.save(this.records.map(item => item.id === id ? { ...item, grants: remove ? item.grants.filter(permission => !permissions.includes(permission)) : [...new Set([...item.grants, ...permissions])] } : item)) },
      extensions: () => this.records.filter(item => item.installed).map(item => ({ ...item, enabled: item.enabled && !this.suspended && this.loaded.has(item.id), directory: this.directory(item.id), permissions: [...(item.manifest.permissions ?? []), ...item.grants] })) })
    await this.restore(true)
    this.scheduleUpdates(MARKETPLACE_CATALOG_DEFAULT_STARTUP_DELAY_MS)
  }
  protectedOrigins() { return this.records.map(item => `chrome-extension://${item.id}`) }
  private directory(id: string) { return path.join(this.root, 'packages', id) }
  private save(next = this.records) {
    const filename = path.join(this.root, 'extensions.json')
    writeConfigDocumentAtomically({ configPath: filename, backupPath: `${filename}.bak`, contents: JSON.stringify({ schemaVersion: 1, extensions: [...next, ...this.preservedUnreadableRecords] }) })
    this.records = next; this.host.changed()
  }
  private require(id: unknown) { const record = this.records.find(item => item.id === id && item.installed); if (!record) throw new Error('扩展不存在。'); return record }
  private async load(record: Installation, installed?: { reason: 'install' | 'update'; previousVersion?: string } | null) {
    this.errors.delete(record.id)
    const attempt: { registrationView?: WebContentsView } = {}
    this.loaded.set(record.id, attempt)
    try {
      const loaded = await this.host.session.extensions.loadExtension(this.directory(record.id), { allowFileAccess: record.allowFileAccess })
      if (loaded.id !== record.id) { this.host.session.extensions.removeExtension(loaded.id); throw new Error('扩展身份与安装记录不一致。') }
      if (this.loaded.get(record.id) !== attempt) {
        if (!this.loaded.has(record.id)) this.host.session.extensions.removeExtension(record.id)
        return
      }
      if (this.suspended) { this.unload(record.id); return }
      const background = record.manifest.background && typeof record.manifest.background === 'object' ? object(record.manifest.background) : null
      const legacy = path.join(this.root, 'data', record.id, 'sync-storage.json')
      const stored = record.manifest.permissions?.includes('storage') ? readConfigDocument(legacy) : undefined
      const filtersRequests = record.manifest.permissions?.some(value => value === 'declarativeNetRequest' || value === 'declarativeNetRequestWithHostAccess')
      if (filtersRequests || typeof background?.service_worker === 'string' || stored?.status === 'valid') {
        const view = attempt.registrationView = new WebContentsView({ webPreferences: { session: this.host.session, sandbox: true, nodeIntegration: false, contextIsolation: true } })
        const contents = view.webContents
        try {
          await contents.loadURL(`chrome-extension://${record.id}/hbs-extension-management.html`)
          if (stored?.status === 'valid' && stored.parsed.schemaVersion === 1) {
            try {
              const encoded = JSON.stringify(JSON.stringify(object(stored.parsed.values)))
              await contents.executeJavaScript(`(async () => {
                const previous = JSON.parse(${encoded})
                const existing = await chrome.storage.sync.get(null)
                await chrome.storage.sync.set(Object.fromEntries(Object.entries(previous).filter(([key]) => !Object.hasOwn(existing, key))))
              })()`)
              await fs.rename(legacy, legacy + '.migrated-' + randomUUID())
            } catch (error) {
              // Keep older oversized stores accessible without deleting or truncating data.
              console.warn('[browser-extensions] Retaining legacy storage:', record.id, error)
            }
          }
          if (typeof background?.service_worker === 'string') await contents.executeJavaScript(`navigator.serviceWorker.getRegistration('./').then(registration=>registration || navigator.serviceWorker.register(${JSON.stringify(background.service_worker)}, {scope:'./',type:${JSON.stringify(background.type === 'module' ? 'module' : 'classic')}})).then(()=>null)`)
          if (filtersRequests && this.loaded.get(record.id) === attempt) await this.runtime.network.register(record.id, contents, !!installed)
        } finally {
          if (!filtersRequests || this.loaded.get(record.id) !== attempt) {
            delete attempt.registrationView
            if (!contents.isDestroyed()) contents.close()
          }
        }
      }
      if (this.loaded.get(record.id) === attempt && installed !== undefined) this.runtime.extensionLoaded(record.id, installed)
    } catch (error) {
      if (this.loaded.get(record.id) !== attempt) return
      this.unload(record.id)
      const message = error instanceof Error ? error.message : String(error)
      if (/unsupported manifest version|manifest[_ ]version[^\n]*(?:not supported|unsupported|no longer supported)|requires (?:a newer version of )?(?:Google )?(?:Chrome|Chromium) version|requires a newer version of (?:Google )?(?:Chrome|Chromium)/iu.test(message)) {
        const incompatible = new Error('此扩展与当前浏览器不兼容', { cause: error })
        this.errors.set(record.id, incompatible.message)
        throw incompatible
      }
      this.errors.set(record.id, message)
      throw error
    }
    finally { this.host.changed() }
  }
  async restore(startup = false) { for (const record of this.records) if (!this.suspended && record.installed && record.enabled) try { await this.load(record, startup ? null : undefined) } catch { /* A failed package remains visible with its actual error. */ } }
  private unload(id: string) {
    const registration = this.loaded.get(id)?.registrationView?.webContents
    this.loaded.delete(id)
    this.runtime?.revoke(id)
    if (registration && !registration.isDestroyed()) registration.close()
    this.host.session.extensions.removeExtension(id)
  }
  suspend() { this.suspended = true; clearTimeout(this.updateTimer); this.abort.abort(); this.updateFlight = undefined; for (const record of this.records) if (record.installed) this.unload(record.id) }
  async resume() { if (!this.suspended) return; this.suspended = false; this.abort = new AbortController(); await this.ready; await this.restore(); this.scheduleUpdates(MARKETPLACE_CATALOG_DEFAULT_STARTUP_DELAY_MS) }
  private clearingData?: { url: string; webContentsId: number }
  permitsUrl(raw: string, webContentsId?: number) {
    if (this.suspended || !raw.startsWith('chrome-extension://')) return false
    if (this.clearingData?.url === raw && this.clearingData.webContentsId === webContentsId) return true
    try {
      const url = new URL(raw)
      return !url.username && !url.password && !url.port && this.records.some(item => item.installed && item.enabled && item.id === url.hostname && this.loaded.has(item.id))
    } catch { return false }
  }
  permitsFileOrigin(origin?: string) {
    return !this.suspended && !!origin && this.records.some(item => item.installed && item.enabled && item.allowFileAccess
      && this.loaded.has(item.id) && origin === `chrome-extension://${item.id}`)
  }
  state(batch?: Map<string, Candidate>): BrowserExtensionsState {
    const actions = this.runtime?.actionState() ?? [], tab = this.host.activeTab()
    const extensions: BrowserExtensionEntry[] = this.records.filter(item => item.installed).map(item => {
      const action = actions.find(action => action.id === item.id), tabAction = tab && action?.tabs[tab.id]
      const badge = tabAction?.text ?? action?.text, badgeColor = tabAction?.color ?? action?.color, actionTitle = tabAction?.title ?? action?.title
      const actionEnabled = tabAction?.enabled ?? action?.enabled, badgeTextColor = tabAction?.textColor ?? action?.textColor
      return { id: item.id, name: item.name, version: item.version, actionEnabled, badgeTextColor, icon: tabAction?.icon ?? action?.icon ?? item.icon, actionTitle, badgeColor, enabled: item.enabled, pinned: item.pinned, allowFileAccess: item.allowFileAccess, allowUserScripts: item.allowUserScripts, requestsUserScripts: item.manifest.permissions?.includes('userScripts') === true, options: Boolean(item.manifest.options_page || item.manifest.options_ui?.page), source: item.source, catalogId: catalogId(item), updateError: this.updateErrors.get(item.id), permissions: [...(item.manifest.permissions ?? []), ...item.grants].filter(value => !value.includes('://') && value !== '<all_urls>'), sites: extensionSites(item.manifest, item.grants), error: this.errors.get(item.id), badge }
    })
    const candidates: BrowserExtensionCandidate[] = [...(batch?.values() ?? [])].map(item => {
      const id = item.manifest.key ? chromeExtensionId(item.manifest.key) : undefined
      const match = catalogId(item)
      const installed = this.records.some(record => record.installed && (record.id === id || record.sourceId === item.sourceId
        || Boolean(match && catalogId(record) === match)))
      return { id: item.id, name: item.name, version: item.manifest.version, source: item.source, icon: item.icon, installed }
    })
    return { extensions, sidePanel: this.runtime?.sidePanels.state(), ...(batch ? { candidates } : {}) }
  }
  async request(raw: unknown, assertCurrent = () => {}, surface: 'host' | 'browser' = 'browser'): Promise<BrowserExtensionsState> {
    await this.ready; assertCurrent()
    const input = object(raw)
    const candidates = this.batches[surface]
    if (input.action === 'install-catalog') { await this.installCatalog(input.catalogId, assertCurrent); return this.state() }
    if (input.action === 'check-updates') { await this.checkUpdates(); return this.state() }
    if (input.action === 'list') return this.state()
    if (input.action === 'close-popup') { this.runtime.closePopup(); return this.state() }
    if (input.action === 'side-panel-bounds') { this.runtime.sidePanels.setBounds(input.id, input.bounds); return this.state() }
    if (input.action === 'side-panel-frame') { const sidePanelFrame = await this.runtime.sidePanels.capture(input.id); assertCurrent(); return { ...this.state(), sidePanelFrame } }
    if (input.action === 'close-side-panel') { this.runtime.sidePanels.closeCurrent(); return this.state() }
    const action = async () => {
      assertCurrent()
      switch (input.action) {
        case 'discover': await this.discover(candidates); return this.state(candidates)
        case 'pick': await this.pick(input.kind, assertCurrent, candidates); return this.state(candidates)
        case 'install': {
          const results: NonNullable<BrowserExtensionsState['results']> = []
          for (const id of new Set(strings(input.candidateIds))) {
            assertCurrent()
            const candidate = candidates.get(id)
            try {
              if (!candidate) throw new Error('导入列表已变化，请重新选择扩展。')
              const installed = await this.install(candidate, assertCurrent)
              results.push({ id, name: candidate.name, status: installed ? 'installed' : 'cancelled' })
            } catch (error) {
              assertCurrent()
              results.push({ id, name: candidate?.name ?? '', status: 'failed', error: error instanceof Error ? error.message : String(error) })
            }
          }
          if (surface === 'browser') {
            const errors = results.filter(item => item.error).map(item => [item.name, item.error].filter(Boolean).join(' · '))
            if (errors.length) throw new Error(errors.join('\n'))
          }
          return { ...this.state(), results }
        }
        case 'configure': {
          const record = this.require(input.id), changes: Partial<Installation> = {}
          for (const key of ['enabled', 'pinned', 'allowFileAccess', 'allowUserScripts'] as const) if (input[key] !== undefined) { if (typeof input[key] !== 'boolean') throw new Error('扩展设置无效。'); changes[key] = input[key] }
          if (changes.allowUserScripts && !record.manifest.permissions?.includes('userScripts')) throw new Error('此扩展没有声明用户脚本权限。')
          const next = { ...record, ...changes }, reload = next.enabled !== record.enabled || next.allowFileAccess !== record.allowFileAccess || next.allowUserScripts !== record.allowUserScripts
          if (reload) { this.unload(record.id) }
          this.save(this.records.map(item => item.id === record.id ? next : item))
          if (reload && next.enabled) await this.load(next)
          if (next.enabled && record.pinned !== next.pinned) this.runtime.pinChanged(next.id, next.pinned)
          return this.state()
        }
        case 'reload': { const record = this.require(input.id); if (!record.enabled) throw new Error('请先启用扩展。'); this.unload(record.id); await this.load(record); return this.state() }
        case 'remove': { if (typeof input.clearData !== 'boolean') throw new Error('请选择是否清除扩展数据。'); await this.remove(this.require(input.id), input.clearData); return this.state() }
        case 'options': {
          const record = this.require(input.id), page = record.manifest.options_page ?? record.manifest.options_ui?.page
          if (!record.enabled || typeof page !== 'string' || !page) throw new Error('扩展选项不可用。')
          let optionsUrl: URL | null = null
          try { optionsUrl = new URL(page, `chrome-extension://${record.id}/`) } catch { optionsUrl = null }
          if (!optionsUrl || optionsUrl.protocol !== 'chrome-extension:' || optionsUrl.hostname !== record.id) throw new Error('扩展选项不可用。')
          await this.host.createTab({ url: optionsUrl.href })
          return this.state()
        }
        case 'activate': {
          const record = this.require(input.id), anchor = object(input.anchor)
          if (!record.enabled || ['x', 'y', 'width', 'height'].some(key => typeof anchor[key] !== 'number' || !Number.isFinite(anchor[key])) || Number(anchor.width) <= 0 || Number(anchor.height) <= 0) throw new Error('扩展按钮位置无效。')
          await this.runtime.activate(record.id, anchor as unknown as Electron.Rectangle); return this.state()
        }
        default: throw new Error('浏览器扩展操作无效。')
      }
    }
    return this.enqueue(action)
  }
  private async candidate(candidates: Map<string, Candidate>, directory: string, sourceId: string, source: string, sourcePath = directory, archiveDigest?: string) {
    const manifest = await readChromeManifest(directory), presentation = await extensionPresentation(directory, manifest)
    const id = randomUUID()
    const candidate = { id, sourcePath, archiveDigest, sourceId, source, manifest, ...presentation }; candidates.set(id, candidate)
    return candidate
  }
  private async discover(candidates: Map<string, Candidate>) {
    candidates.clear()
    const local = process.env.LOCALAPPDATA
    if (!local) return
    for (const [name, relative] of [['Chrome', 'Google/Chrome/User Data'], ['Edge', 'Microsoft/Edge/User Data']]) {
      const root = path.join(local, relative)
      let profiles: import('node:fs').Dirent[]
      try { profiles = await fs.readdir(root, { withFileTypes: true }) } catch { continue }
      for (const profile of profiles.filter(item => item.isDirectory() && (item.name === 'Default' || /^Profile \d+$/u.test(item.name)))) {
        const extensionRoot = path.join(root, profile.name, 'Extensions')
        let ids: string[]; try { ids = await fs.readdir(extensionRoot) } catch { continue }
        for (const id of ids.filter(id => /^[a-p]{32}$/u.test(id))) {
          const directory = path.join(extensionRoot, id)
          let versions: string[]
          try { versions = await fs.readdir(directory) } catch { continue }
          versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
          for (const version of versions) {
            try { await this.candidate(candidates, path.join(directory, version), `${name}/${profile.name}/${id}`, `${name} · ${profile.name}`); break }
            catch { /* Ignore browser components/themes and incomplete old versions. */ }
          }
        }
      }
    }
  }
  private async pick(kind: unknown, assertCurrent: () => void, candidates: Map<string, Candidate>) {
    candidates.clear()
    if (kind !== 'folder' && kind !== 'archive') throw new Error('安装来源无效。')
    const t = getMainTranslator()
    const result = await dialog.showOpenDialog(this.host.window()!, { title: kind === 'folder' ? t('electronUi.dialogSelectExtensionFolder') : t('electronUi.dialogSelectExtensionArchive'), properties: [kind === 'folder' ? 'openDirectory' : 'openFile'], ...(kind === 'archive' ? { filters: [{ name: 'ZIP / CRX', extensions: ['zip', 'crx'] }] } : {}) })
    assertCurrent(); if (result.canceled || !result.filePaths[0]) return
    const filename = await fs.realpath(result.filePaths[0])
    if (kind === 'folder') await this.candidate(candidates, filename, `local:${filename}`, '本地文件')
    else await withChromeExtensionStaging(this.root, async staging => {
      const { directory, digest } = await unpackChromeArchive(filename, staging, { preview: true })
      assertCurrent()
      await this.candidate(candidates, directory, `local:${filename}`, '本地文件', filename, digest)
    })
  }
  private async install(candidate: Candidate, assertCurrent: () => void, previous?: Installation) {
    return withChromeExtensionStaging(this.root, async staging => {
      let directory = staging
      if (candidate.archiveDigest) {
        directory = (await unpackChromeArchive(candidate.sourcePath, staging, { expectedDigest: candidate.archiveDigest })).directory
      } else await copyChromeExtension(candidate.sourcePath, staging)
      assertCurrent()
      return this.installPrepared(candidate, directory, assertCurrent, previous)
    })
  }
  private async installPrepared(candidate: Source, staging: string, assertCurrent: () => void, automatic?: Installation) {
    assertCurrent()
    const manifest = await readChromeManifest(staging), presentation = await extensionPresentation(staging, manifest)
    const previousSource = this.records.find(item => item.sourceId === candidate.sourceId)
    const key = manifest.key ?? previousSource?.key ?? await newExtensionKey(), id = chromeExtensionId(key)
    const previous = this.records.find(item => item.id === id)
    if (automatic && (automatic.id !== id || automatic.sourceId !== previous?.sourceId || !newerVersion(manifest.version, automatic.version))) throw new Error('更新包身份或版本不符。')
    if (candidate.repository && previousSource && previousSource.id !== id) throw new Error('精选扩展签名已变化。')
    const sites = extensionSites(manifest)
    const userScripts = manifest.permissions?.includes('userScripts') === true
    const silent = automatic && !needsNewPermissions(automatic.manifest, manifest)
    const confirmation = silent ? { response: 0, checkboxChecked: previous?.allowUserScripts } : await dialog.showMessageBox(this.host.window()!, { type: 'question', title: previous?.installed ? '更新扩展' : '安装扩展', message: `${presentation.name} ${manifest.version}`, detail: [candidate.repository ?? candidate.source, sites.length ? `可访问：${sites.includes('<all_urls>') ? '所有网站' : sites.join('、')}` : '', `权限：${(manifest.permissions ?? []).filter(value => !value.includes('://')).join('、') || '无额外权限'}`].filter(Boolean).join('\n\n'), buttons: [previous?.installed ? '更新' : '安装', '取消'], defaultId: 0, cancelId: 1, ...(userScripts ? { checkboxLabel: '允许运行用户脚本', checkboxChecked: previous?.allowUserScripts ?? false } : {}) })
    assertCurrent()
    if (confirmation.response !== 0) return false
    const next: Installation = { id, key, ...presentation, version: manifest.version, manifest, sourceId: candidate.sourceId, source: candidate.source, repository: candidate.repository, releaseId: candidate.releaseId, installed: true, enabled: previous?.enabled ?? true, pinned: previous?.pinned ?? false, allowFileAccess: previous?.allowFileAccess ?? false, allowUserScripts: userScripts && confirmation.checkboxChecked === true, grants: previous?.grants.filter(value => declaredOptional(manifest, value)) ?? [] }
    await fs.writeFile(path.join(staging, 'manifest.json'), JSON.stringify({ ...manifest, key }))
    await fs.writeFile(path.join(staging, 'hbs-extension-management.html'), '<!doctype html><meta charset="utf-8"><title>Extension data</title>')
    const destination = this.directory(id), backup = path.join(this.root, 'staging', randomUUID())
    await fs.mkdir(path.dirname(destination), { recursive: true })
    this.unload(id)
    let backedUp = false
    try { await fs.rename(destination, backup); backedUp = true } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (previous?.installed && previous.enabled) await this.load(previous)
        throw error
      }
    }
    try {
      await fs.rename(staging, destination)
      const original = this.records
      // DNR precedence follows installation order, including after an update.
      this.records = previous?.installed ? original.map(item => item.id === id ? next : item) : original.filter(item => item.id !== id).concat(next)
      try { if (next.enabled) await this.load(next, { reason: previous?.installed ? 'update' : 'install', previousVersion: previous?.installed ? previous.version : undefined }); this.save() } catch (error) { this.records = original; throw error }
    } catch (error) {
      this.unload(id)
      await fs.rm(destination, { recursive: true, force: true })
      if (backedUp) await fs.rename(backup, destination)
      if (previous?.installed && previous.enabled) try { await this.load(previous) } catch { /* Both actual errors remain visible. */ }
      this.host.changed()
      throw error
    }
    this.host.changed()
    // At this point both the installation and its record have committed.
    // A backup cleanup error must not roll back the working extension.
    if (backedUp) await fs.rm(backup, { recursive: true, force: true })
    return true
  }
  private async remove(record: Installation, clearData: boolean) {
    if (clearData) {
      // A disabled extension still owns its storage. Authorize only the
      // Host's empty cleanup document, without starting its normal runtime.
      const url = `chrome-extension://${record.id}/hbs-extension-management.html`
      const view = new WebContentsView({ webPreferences: { session: this.host.session, sandbox: true, contextIsolation: true, nodeIntegration: false } })
      let temporaryId: string | undefined
      try {
        if (!this.host.session.extensions.getExtension(record.id)) {
          temporaryId = (await this.host.session.extensions.loadExtension(this.directory(record.id))).id
          if (temporaryId !== record.id) throw new Error('扩展身份与安装记录不一致。')
        }
        this.clearingData = { url, webContentsId: view.webContents.id }
        await view.webContents.loadURL(url)
        await view.webContents.executeJavaScript('Promise.all([chrome.storage?.local?.clear(), chrome.storage?.sync?.clear(), chrome.storage?.session?.clear()]).then(() => undefined)')
      } finally {
        this.clearingData = undefined
        view.webContents.close()
        if (temporaryId) this.host.session.extensions.removeExtension(temporaryId)
      }
      await this.host.session.clearStorageData({ origin: `chrome-extension://${record.id}` })
      this.runtime.scripts.clear(record.id)
      await fs.rm(path.join(this.root, 'data', record.id), { recursive: true, force: true })
    }
    this.unload(record.id)
    this.save(this.records.map(item => item.id === record.id ? { ...item, installed: false, ...(clearData ? { enabled: true, pinned: false, allowFileAccess: false, allowUserScripts: false, grants: [] } : {}) } : item))
    this.runtime.forgetInstallation(record.id)
    await fs.rm(this.directory(record.id), { recursive: true, force: true })
  }
  async resetWebsiteData(clear: () => Promise<void>) {
    this.runtime.closePopup()
    await clear()
    for (const record of this.records) if (record.installed && record.enabled) { this.unload(record.id); try { await this.load(record) } catch { /* Display the actual reload error in the manager. */ } }
  }
}
