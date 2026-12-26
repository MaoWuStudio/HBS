// SPDX-License-Identifier: MPL-2.0
import { isBrowserWorkbenchSearchEngine } from '@shared/browser/browserWorkbench'
import { dialog, shell, type BrowserWindow } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BrowserUserPreferencesPatch } from '@shared/browser/browserUserActions'
import type { BrowserWorkbenchService } from '../../services/browser/browser-workbench-service'
import { getMainTranslator } from '../../i18n/main-locale'

function record(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_user_request_invalid')
  return value as Record<string, unknown>
}
function tabId(value: unknown): string | undefined { if (value === undefined || value === null) return undefined; if (typeof value !== 'string' || !value) throw new Error('browser_tab_id_invalid'); return value }
function dimension(value: unknown): number | undefined { if (value === undefined || value === null) return undefined; if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error('browser_viewport_size_invalid'); return Number(value) }

export function openBrowserExternalLink(value: string): Promise<void> {
  const url = new URL(value)
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) throw new Error('browser_url_invalid')
  return shell.openExternal(url.href)
}

/** Native pickers hold file authority; Renderer supplies only tab selectors and preferences. */
export function registerBrowserUserActionHandlers(host: {
  register(channel: string, handler: (payload: unknown) => unknown): void
  browser: BrowserWorkbenchService
  verifyIdentity: () => Promise<void>
  windowGetter: () => BrowserWindow | null
}) {
  const { register, browser } = host
  const window = () => { const current = host.windowGetter(); if (!current || current.isDestroyed()) throw new Error('browser_owner_closed'); return current }
  register('browser-workbench:get-preferences', () => browser.getUserPreferences())
  register('browser-workbench:set-preferences', async (payload) => {
    const input = record(payload)
    if (Object.keys(input).some((key) => input[key] !== undefined && !['retainSession', 'openLinksInPanel', 'allowedOrigins', 'searchEngine', 'autoFitWidth', 'askBeforeDownload', 'requireOsAuthForAutofill'].includes(key))) throw new Error('browser_preferences_request_invalid')
    for (const key of ['retainSession', 'openLinksInPanel', 'autoFitWidth', 'askBeforeDownload', 'requireOsAuthForAutofill']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error('browser_preferences_request_invalid')
    if (input.searchEngine !== undefined && !isBrowserWorkbenchSearchEngine(input.searchEngine)) throw new Error('browser_preferences_request_invalid')
    if (input.allowedOrigins !== undefined && (!Array.isArray(input.allowedOrigins) || !input.allowedOrigins.every((value) => typeof value === 'string'))) throw new Error('browser_preferences_request_invalid')
    if (input.requireOsAuthForAutofill === false && browser.getUserPreferences().requireOsAuthForAutofill) await host.verifyIdentity()
    return browser.setUserPreferences(input as BrowserUserPreferencesPatch)
  })
  register('browser-workbench:set-viewport', (payload) => {
    const input = record(payload)
    if (input.mobile != null && typeof input.mobile !== 'boolean') throw new Error('browser_viewport_mobile_invalid')
    const selectedTab = tabId(input.tabId)
    if (!selectedTab) throw new Error('browser_tab_id_invalid')
    return browser.setViewportPreset({ tabId: selectedTab, width: dimension(input.width), height: dimension(input.height), ...(input.mobile == null ? {} : { mobile: Boolean(input.mobile) }) })
  })
  register('browser-workbench:open-local-file', async (payload) => {
    const selectedTab = tabId(record(payload).tabId)
    const t = getMainTranslator()
    const selected = await dialog.showOpenDialog(window(), { title: t('electronUi.dialogOpenLocalFile'), properties: ['openFile'], filters: [{ name: t('electronUi.filterWebAndDocs'), extensions: ['html', 'htm', 'pdf', 'svg', 'txt', 'png', 'jpg', 'jpeg', 'gif', 'webp'] }, { name: t('electronUi.filterAllFiles'), extensions: ['*'] }] })
    if (selected.canceled || !selected.filePaths[0]) return null
    return browser.openUserLocalFile(selected.filePaths[0], selectedTab)
  })
  register('browser-workbench:save-screenshot', async (payload) => {
    const selectedTab = tabId(record(payload).tabId)
    const bytes = await browser.captureUserScreenshot(selectedTab)
    const t = getMainTranslator()
    const selected = await dialog.showSaveDialog(window(), { title: t('electronUi.dialogSaveScreenshot'), defaultPath: `${t('electronUi.screenshotFilePrefix')}-${new Date().toISOString().replace(/[:.]/gu, '-')}.png`, filters: [{ name: t('electronUi.filterPngImages'), extensions: ['png'] }] })
    if (selected.canceled || !selected.filePath) return null
    await fs.writeFile(selected.filePath, bytes)
    return { path: selected.filePath }
  })
  register('browser-workbench:save-link', async (payload) => {
    const input = record(payload)
    if (typeof input.url !== 'string' || Object.keys(input).some((key) => input[key] !== undefined && key !== 'url')) throw new Error('browser_user_request_invalid')
    const url = browser.validateUserLink(input.url)
    let name: string
    try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') } catch { name = '' }
    name = path.basename(name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')).replace(/[. ]+$/u, '')
    if (!name || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name)) name = 'download'
    const selected = await dialog.showSaveDialog(window(), { defaultPath: name, properties: ['showOverwriteConfirmation', 'createDirectory'] })
    if (selected.canceled || !selected.filePath) return null
    window()
    return browser.saveUserLink(url, selected.filePath)
  })
  register('browser-workbench:clear-browsing-data', () => browser.clearBrowsingData())
  register('browser-workbench:library', payload => browser.libraryRequest(payload))
  register('browser-workbench:open-external-link', (payload) => {
    const input = record(payload)
    if (typeof input.url !== 'string') throw new Error('browser_url_invalid')
    return openBrowserExternalLink(input.url)
  })
  return async () => {
    if (!browser.retainsUserSession()) await browser.finishUserSession()
  }
}
