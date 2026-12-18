// SPDX-License-Identifier: MPL-2.0
import { isBrowserWorkbenchSearchEngine } from '@shared/browser/browserWorkbench'
import path from 'node:path'
import { browserPlatform } from '../host/platform-composition'
import type { BrowserUserPreferences, BrowserUserPreferencesPatch } from '@shared/browser/browserUserActions'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'

interface StoredPreferences extends BrowserUserPreferences { schemaVersion: 1; localFiles: string[]; [key: string]: unknown }
// Existing browser partitions already retain login state. Absence of this new
// preferences document must never clear those users' cookies during migration.
const defaults = (): StoredPreferences => ({ schemaVersion: 1, retainSession: true, openLinksInPanel: true, allowedOrigins: [], localFiles: [] })
function normalizeBrowserAllowedOrigin(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('browser_allowed_origin_invalid')
  const url = new URL(value.trim())
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || (url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) throw new Error('请输入完整站点来源，例如 https://example.com，不包含路径或凭据。')
  return url.origin
}
function normalizeBrowserAllowedOrigins(values: unknown): string[] {
  if (!Array.isArray(values)) throw new Error('browser_allowed_origins_invalid')
  return [...new Set(values.map(normalizeBrowserAllowedOrigin))]
}
function observeWebsitePolicy(value: unknown): { origins: string[]; restricted: boolean; unavailable: boolean; unreadable: unknown[] } {
  if (!Array.isArray(value)) return { origins: [], restricted: true, unavailable: true, unreadable: value === undefined ? [] : [value] }
  const origins = new Set<string>(), unreadable: unknown[] = []
  for (const row of value) {
    try { origins.add(normalizeBrowserAllowedOrigin(row)) } catch { unreadable.push(row) }
  }
  return { origins: [...origins], restricted: value.length > 0, unavailable: unreadable.length > 0, unreadable }
}
export class BrowserUserPreferencesStore {
  constructor(private readonly filename = path.join(resolveAppStorageBaseDir(), 'browser-preferences.json'),
    private readonly resolveLocale: () => string = () => Intl.DateTimeFormat().resolvedOptions().locale) {}
  private read(): Readonly<Record<string, unknown>> {
    const document = readConfigDocument(this.filename)
    if (document.status === 'absent') return defaults()
    if (document.status !== 'valid') throw new Error('browser_preferences_unreadable')
    const value = document.parsed
    if (value.schemaVersion !== 1) throw new Error('browser_preferences_version_unsupported')
    return value
  }
  websitePolicy(): Pick<ReturnType<typeof observeWebsitePolicy>, 'origins' | 'restricted'> {
    try {
      const { origins, restricted } = observeWebsitePolicy(this.read().allowedOrigins)
      return { origins, restricted }
    }
    catch { return { origins: [], restricted: true } }
  }
  retainSession(): boolean {
    try { return this.read().retainSession !== false } catch { return true }
  }
  downloads(): Pick<BrowserUserPreferences, 'downloadDirectory' | 'askBeforeDownload'> { return downloadPreferences(this.read()) }
  get(): BrowserUserPreferences {
    return projectPreferences(this.read(), this.resolveLocale)
  }
  private write(value: Readonly<Record<string, unknown>>): void { writeConfigDocumentAtomically({ configPath: this.filename, backupPath: `${this.filename}.bak`, contents: `${JSON.stringify(value, null, 2)}\n` }) }
  set(input: BrowserUserPreferencesPatch): BrowserUserPreferences {
    const previous = this.read()
    const next = { ...previous }
    for (const key of ['retainSession', 'openLinksInPanel', 'askBeforeDownload', 'requireOsAuthForAutofill', 'autoFitWidth'] as const) {
      if (input[key] === undefined) continue
      if (typeof input[key] !== 'boolean') throw new Error('browser_preferences_invalid')
      next[key] = input[key]
    }
    if (input.searchEngine !== undefined) {
      if (!isBrowserWorkbenchSearchEngine(input.searchEngine)) throw new Error('browser_preferences_invalid')
      next.searchEngine = input.searchEngine
    }
    if (input.downloadDirectory !== undefined) {
      if (!validDownloadDirectory(input.downloadDirectory)) throw new Error('browser_preferences_invalid')
      next.downloadDirectory = input.downloadDirectory
    }
    if (input.allowedOrigins !== undefined) {
      next.allowedOrigins = normalizeBrowserAllowedOrigins(input.allowedOrigins)
      // An explicit new policy replaces the active list. Retain rejected raw
      // rows separately so saving the repair does not grant or erase them.
      const { unreadable } = observeWebsitePolicy(previous.allowedOrigins)
      if (unreadable.length) {
        const saved = previous.unreadableAllowedOrigins
        next.unreadableAllowedOrigins = [...(Array.isArray(saved) ? saved : saved === undefined ? [] : [saved]), ...unreadable]
      }
    }
    this.write(next)
    return projectPreferences(next, this.resolveLocale)
  }
  grantLocalFile(filename: string): void {
    if (!path.isAbsolute(filename) || filename.includes('\0')) throw new Error('browser_preferences_invalid')
    const value = this.read()
    const files = Array.isArray(value.localFiles) ? value.localFiles
      : value.localFiles === undefined ? [] : [{ unreadable: value.localFiles }]
    if (!files.includes(filename)) this.write({ ...value, localFiles: [...files, filename] })
  }
  hasLocalFile(filename: string): boolean {
    const key = browserPlatform.localFileKey(filename)
    return localFiles(this.read().localFiles).some(entry => browserPlatform.localFileKey(entry) === key)
  }
}

function projectPreferences(value: Readonly<Record<string, unknown>>, resolveLocale: () => string): BrowserUserPreferences {
  const policy = observeWebsitePolicy(value.allowedOrigins)
  const unavailable: NonNullable<BrowserUserPreferences['unavailable']>[number][] = []
  for (const key of ['retainSession', 'openLinksInPanel'] as const) if (typeof value[key] !== 'boolean') unavailable.push(key)
  if (value.searchEngine !== undefined && !isBrowserWorkbenchSearchEngine(value.searchEngine)) unavailable.push('searchEngine')
  if (value.autoFitWidth !== undefined && typeof value.autoFitWidth !== 'boolean') unavailable.push('autoFitWidth')
  if (policy.unavailable) unavailable.push('allowedOrigins')
  if (!validDownloadDirectory(value.downloadDirectory)) unavailable.push('downloadDirectory')
  if (value.askBeforeDownload !== undefined && typeof value.askBeforeDownload !== 'boolean') unavailable.push('askBeforeDownload')
  return {
    searchEngine: isBrowserWorkbenchSearchEngine(value.searchEngine) ? value.searchEngine : /^zh/i.test(resolveLocale()) ? 'bing' : 'google',
    autoFitWidth: value.autoFitWidth === true,
    retainSession: value.retainSession !== false, openLinksInPanel: value.openLinksInPanel !== false,
    requireOsAuthForAutofill: typeof value.requireOsAuthForAutofill === 'boolean' ? value.requireOsAuthForAutofill : browserPlatform.defaultOsAuthForAutofill,
    allowedOrigins: policy.origins, ...downloadPreferences(value),
    ...(unavailable.length ? { unavailable } : {}),
  }
}

function localFiles(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && path.isAbsolute(entry) && !entry.includes('\0')) : []
}

function validDownloadDirectory(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0')
}

function downloadPreferences(value: Readonly<Record<string, unknown>>): Pick<BrowserUserPreferences, 'downloadDirectory' | 'askBeforeDownload'> {
  const { downloadDirectory, askBeforeDownload } = value
  // Keep unreadable settings in storage, and ask before writing to a default location.
  if (!validDownloadDirectory(downloadDirectory)) return { askBeforeDownload: true }
  return { ...(downloadDirectory === undefined ? {} : { downloadDirectory }),
    ...(askBeforeDownload === undefined ? {} : { askBeforeDownload: typeof askBeforeDownload === 'boolean' ? askBeforeDownload : true }) }
}
