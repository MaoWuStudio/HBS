// SPDX-License-Identifier: MPL-2.0
import { browserCompanion } from '../../services/browser/companion/companion-service'
import { readBrowserActivityFrame, readBrowserPageFrame } from '../../services/browser/browser-page-control'
import { parseBrowserActionRequest } from '../../services/browser/browser-action-request'
import { readBrowserPageTarget, readBrowserPresentationReason } from '@shared/browser/browserPresentation'
import { controlBrowserPage } from '../../services/browser/browser-page-control'
import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import { writeFile } from 'node:fs/promises'
import type { BrowserAnnotationMutation, BrowserReviewMode } from '@shared/browser/browserReview'
import { readInlineAnnotationAttachment } from '../../services/persistence/annotation-draft-attachments'
import { isBrowserWorkbenchSearchEngine } from '@shared/browser/browserWorkbench'
import type { BrowserWorkbenchBounds, BrowserWorkbenchCreateTabRequest, BrowserWorkbenchOpenRequest, BrowserWorkbenchSearchEngine } from '@shared/browser/browserWorkbench'
import { BrowserWorkbenchService, installBrowserWorkbenchHost } from '../../services/browser/browser-workbench-service'
import { isWorkbenchDeviceEnabled, subscribeBuiltinModuleChanges } from '../../services/extensions/builtin-module-manager'
import { installExtensionWorkbenchDomain } from '../../services/extensions/extension-workbench-domain'
import { createBrowserPluginPort } from '../../services/browser/browser-plugin-port'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { openBrowserExternalLink, registerBrowserUserActionHandlers } from './browser-user-actions-handler'
import { BrowserUserDataStore } from '../../services/browser/browser-user-data-store'
import { BrowserTranslationService } from '../../services/browser/browser-translation-service'
import { getMainTranslator } from '../../i18n/main-locale'
import { BrowserUserServices } from '../../services/browser/browser-user-services'
import { BrowserLanguagePackStore, resolveBundledBergamotDirectory } from '../../services/browser/local-nmt/browser-language-pack-store'
import { BergamotEngineHost, createLocalBergamotTranslationModel } from '../../services/browser/local-nmt/bergamot-translation-model'
import { browserUserPageRequest } from '../../services/browser/browser-page-control'
import { browserTranslationOptions, createBrowserTranslationModel } from './browser-translation-model'
import path from 'node:path'
import { BrowserDataImporter } from '../../services/browser/browser-data-importer'
import { browserPlatform, hostEnvironment } from '../../services/host/platform-composition'
import { BrowserOsAuth } from '../../services/browser/browser-os-auth'
import { BrowserExternalAuthHandoffService, type ExternalAuthHandoffRunnerInput } from '../../services/browser/browser-external-auth-handoff'
import type { BrowserUserDataResponse } from '@shared/browser/browserUserData'
import type { HbsBrowserSiteInfo } from '@hongbaoshu/frontend-api/plugin'
import { BrowserAccountWorkflow, installBrowserAccountWorkflow } from '../../services/browser/browser-account-workflow'
import { listBrowserControlActivities, onBrowserControlActivitiesChanged } from '../../services/browser/browser-control-activity'
import { notifySecretarySitesChanged } from '../../services/secretary/secretary-runtime'
import type { BrowserPrivateFormCapture } from '@shared/browser/browserAccountWorkflow'
import { browserCatalog } from '../../services/browser/browser-extension-catalog'

function record(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_request_invalid')
  return value as Record<string, unknown>
}
function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('browser_request_invalid')
  return value
}
function identifier(value: unknown): string | null | undefined { return value === null ? null : optionalString(value) }
function requiredString(value: unknown): string {
  const result = optionalString(value)
  if (!result) throw new Error('browser_request_invalid')
  return result
}
function optionalNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('browser_request_invalid')
  return value
}
function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error('browser_request_invalid')
  return value
}
function bounds(value: unknown): BrowserWorkbenchBounds | null | undefined {
  if (value === undefined || value === null) return value
  const input = record(value)
  return { x: optionalNumber(input.x) ?? 0, y: optionalNumber(input.y) ?? 0, width: optionalNumber(input.width) ?? 0, height: optionalNumber(input.height) ?? 0 }
}
function createTabInput(value: unknown): BrowserWorkbenchCreateTabRequest {
  const input = record(value)
  return { url: optionalString(input.url), sessionId: identifier(input.sessionId), workspaceId: identifier(input.workspaceId), bounds: bounds(input.bounds) }
}
function openInput(value: unknown): BrowserWorkbenchOpenRequest {
  const input = record(value)
  return { ...createTabInput(input), url: requiredString(input.url), tabId: optionalString(input.tabId), annotationId: optionalString(input.annotationId) }
}
function reviewMode(value: unknown): BrowserReviewMode {
  if (value === 'browse' || value === 'inspect' || value === 'annotate' || value === 'region') return value
  throw new Error('browser_review_mode_invalid')
}
function annotationMutation(value: unknown): BrowserAnnotationMutation {
  const input = record(value)
  const action = input.action
  const annotationId = action === 'create' ? '' : requiredString(input.annotationId)
  if (action === 'delete') return { action, annotationId }
  if (action === 'resolve') {
    if (typeof input.resolved !== 'boolean') throw new Error('browser_request_invalid')
    return { action, annotationId, resolved: input.resolved }
  }
  if (action !== 'create' && action !== 'update' && action !== 'reply') throw new Error('browser_annotation_action_invalid')
  if (typeof input.note !== 'string') throw new Error('browser_request_invalid')
  if (input.attachments !== undefined && !Array.isArray(input.attachments)) throw new Error('browser_annotation_attachment_invalid')
  const attachments = (input.attachments as unknown[] | undefined ?? []).map(readInlineAnnotationAttachment)
  if (input.attachmentDraftIds !== undefined && (!Array.isArray(input.attachmentDraftIds) || !input.attachmentDraftIds.every(id => typeof id === 'string' && /^[\da-f-]{36}$/u.test(id)))) throw new Error('browser_annotation_attachment_draft_invalid')
  const retained = Array.isArray(input.attachmentDraftIds) ? { attachmentDraftIds: input.attachmentDraftIds as string[] } : {}
  if (action === 'create') return { action, captureId: requiredString(input.captureId), note: input.note, attachments, ...retained }
  if (action === 'reply') return { action, annotationId, note: input.note, attachments, ...retained }
  if (input.removeAttachmentIds !== undefined && (!Array.isArray(input.removeAttachmentIds) || !input.removeAttachmentIds.every((id) => typeof id === 'string'))) throw new Error('browser_request_invalid')
  return { action, annotationId, note: input.note, attachments, ...retained, ...(Array.isArray(input.removeAttachmentIds) ? { removeAttachmentIds: input.removeAttachmentIds as string[] } : {}) }
}
function searchEngine(value: unknown): BrowserWorkbenchSearchEngine | undefined { return isBrowserWorkbenchSearchEngine(value) ? value : undefined }
/** IPC adapts untrusted values; the Browser service owns every tab and native view. */
export function registerBrowserWorkbenchHandlers(windowGetter: () => BrowserWindow | null, hostPinnedAppLocation: HostPinnedAppLocation, resolveLocale?: () => string) {
  const externalAuthHandoff = new BrowserExternalAuthHandoffService()
  let browser!: BrowserWorkbenchService
  const runExternalAuth = (
    { currentUrl, authReferrerUrl, relatedHosts }: ExternalAuthHandoffRunnerInput,
    signal?: AbortSignal,
  ) => externalAuthHandoff.run({
    currentUrl,
    authReferrerUrl,
    relatedHosts,
    validateUrl: url => browser.validateUserLink(url),
    importCookies: cookies => browser.importCookies(cookies),
    importLocalStorage: origins => browser.stageExternalAuthLocalStorage(origins),
    signal,
  })
  browser = new BrowserWorkbenchService(windowGetter, {
    resolveLocale,
    isEnabled: () => isWorkbenchDeviceEnabled('browser'),
    subscribeEnabled: subscribeBuiltinModuleChanges,
    externalAuthHandoff: runExternalAuth,
  })
  installBrowserWorkbenchHost(browser)
  let auth: BrowserOsAuth | undefined
  const osAuth = () => auth ??= new BrowserOsAuth(window)
  const verifyIdentity = async () => { if (browser.getUserPreferences().requireOsAuthForAutofill) await osAuth().verify() }
  let ownedPackStore: BrowserLanguagePackStore | undefined
  let ownedBergamotHost: BergamotEngineHost | undefined
  let stopLanguagePackEvents: (() => void) | undefined
  const getPackStore = () => {
    if (!ownedPackStore) {
      ownedPackStore = new BrowserLanguagePackStore({
        bundledDir: resolveBundledBergamotDirectory({
          isPackaged: app?.isPackaged,
          resourcesPath: process.resourcesPath,
          appPath: app?.getAppPath?.(),
        }),
      })
      stopLanguagePackEvents ??= ownedPackStore.subscribe(() => {
        void ownedPackStore?.getSnapshot().then((snapshot) => {
          const owner = windowGetter()
          if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) {
            owner.webContents.send('browser-workbench:language-packs-changed', snapshot)
          }
        }).catch(() => {})
      })
    }
    return ownedPackStore
  }
  const getBergamotHost = () => ownedBergamotHost ??= new BergamotEngineHost({
    packStore: getPackStore(),
    sidecarPath: path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'build'), 'bergamot-sidecar', 'win32-' + process.arch, 'hbs-bergamot-sidecar.exe'),
  })
  let ownedServices: BrowserUserServices | undefined
  const userServices = () => ownedServices ??= new BrowserUserServices(
    new BrowserUserDataStore(),
    new BrowserTranslationService(undefined, () => app.getPreferredSystemLanguages?.()[0] || app.getLocale()),
    {
    page: target => {
      if (target.engine === 'companion') throw new Error('browser_private_service_unavailable')
      const state = browser.getState()
      const embeddedTab = target.engine === 'embedded' ? state.tabs.find(tab => tab.id === target.tabId) : undefined
      const page = target.engine === 'embedded' ? embeddedTab : state.controlSessions?.find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId && session.connected)?.tabs.find(tab => tab.id === target.tabId)
      if (!page?.url) throw new Error('browser_original_page_closed')
      return { url: page.url, title: page.title ?? '', documentRevision: page.documentRevision ?? 0, sessionId: target.engine === 'embedded' ? embeddedTab?.sessionId : target.sessionId }
    },
    verifyIdentity,
    childFormOrigin: target => target.engine === 'embedded' ? browser.childFormOrigin(target.tabId) : undefined,
    content: (target, command, revision, assertAuthorized) => target.engine === 'embedded' ? browser.userPageContent(target.tabId, command, revision, assertAuthorized) : browserUserPageRequest(target, 'content', () => { assertAuthorized?.(); if (!browser.getState().enabled) throw new Error('browser_module_disabled') }, command, revision),
    siteInfo: async target => target.engine === 'embedded' ? browser.siteInfo(target.tabId) : await browserUserPageRequest(target, 'siteInfo', () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') }) as HbsBrowserSiteInfo,
    protect: async target => { if (target.engine === 'embedded') await browser.protectAutofillPage(target.tabId); else await controlBrowserPage(browser, target, 'takeover', () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') }) },
    finish: async target => {
      if (target.engine === 'companion') { if (!browser.hasPage(target)) throw new Error('browser_original_page_closed'); return }
      if (target.engine === 'embedded') await browser.finishPrivatePage(target.tabId); else await browserUserPageRequest(target, 'finishPrivate', () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') }) },
  }, createBrowserTranslationModel, (snapshot, targetLanguage) => createLocalBergamotTranslationModel({
    snapshot,
    targetLanguage,
    packStore: getPackStore(),
    engineHost: getBergamotHost(),
  }))
  let ownedAccounts: BrowserAccountWorkflow | undefined
  let stopAccountEvents: (() => void) | undefined
  const notifyAccountWorkflowChanged = () => {
    const owner = windowGetter()
    if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send('browser-workbench:account-workflow-changed')
  }
  const accounts = () => {
    if (!ownedAccounts) {
      ownedAccounts = new BrowserAccountWorkflow(userServices(), {
        page: target => {
          if (target.engine === 'companion') throw new Error('browser_private_service_unavailable')
          const state = browser.getState(), page = target.engine === 'embedded' ? state.tabs.find(tab => tab.id === target.tabId) : state.controlSessions?.find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId && session.connected)?.tabs.find(tab => tab.id === target.tabId)
          if (!page?.url) throw new Error('browser_original_page_closed')
          const controller = target.engine === 'embedded' ? state.tabs.find(tab => tab.id === target.tabId)?.control : state.controlSessions?.find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId)?.control
          return { url: page.url, title: page.title ?? '', documentRevision: page.documentRevision ?? 0, sessionId: controller?.owner.rootSessionId ?? (target.engine === 'embedded' ? state.tabs.find(tab => tab.id === target.tabId)?.sessionId : target.sessionId) }
        },
        hasPage: target => browser.getState().enabled && browser.hasPage(target),
        createPrivate: async target => {
          if (target.engine === 'embedded') return browser.createPrivateLoginTab(target)
          const value = record(await browserUserPageRequest(target, 'createPrivateLogin', () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') }))
          return { ...target, tabId: requiredString(value.tabId) }
        },
        handback: async (target, caller) => {
          if (target.engine === 'companion') throw new Error('browser_private_service_unavailable')
          if (target.engine === 'headless') { await controlBrowserPage(browser, target, 'resume', () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') }); return }
          browser.beginControl(target.tabId, caller, true); browser.completeControl(target.tabId, caller.callId)
        },
      })
      stopAccountEvents ??= ownedAccounts.subscribe(notifyAccountWorkflowChanged)
    }
    return ownedAccounts
  }
  installBrowserAccountWorkflow(accounts)
  const stopPrivate = browser.subscribePrivateForms(({ target, capture }) => { void accounts().offer(target, capture).catch(() => {}) })
  const stopPrivateTransitions = browser.subscribePrivateFormTransitions(() => { if (ownedAccounts) void ownedAccounts.reconcileOffers() })
  let privatePoll: ReturnType<typeof setInterval> | undefined, polling = false
  const pollPrivate = async () => {
    if (polling || !browser.getState().enabled) return
    polling = true
    try { for (const session of listBrowserControlActivities()) if (session.connected && session.connectionId && session.capabilities?.stablePages) for (const tab of session.tabs) {
      const target = { engine: 'headless' as const, sessionId: session.sessionId, connectionId: session.connectionId, tabId: tab.id }
      try { const value = await browserUserPageRequest(target, 'privateOffer', () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') }); if (value && typeof value === 'object' && !Array.isArray(value)) { const input = value as Record<string, unknown>; if ((input.kind === 'account' || input.kind === 'card' || input.kind === 'address') && typeof input.origin === 'string' && typeof input.title === 'string' && input.values && typeof input.values === 'object' && !Array.isArray(input.values) && Object.values(input.values).every(value => typeof value === 'string')) await accounts().offer(target, input as unknown as BrowserPrivateFormCapture) } } catch { /* Private transport failures never print captured values. */ }
    } } finally { polling = false }
  }
  const synchronizePrivatePoll = () => {
    const connected = listBrowserControlActivities().some(session => session.connected && session.capabilities?.stablePages)
    if (connected && !privatePoll) { privatePoll = setInterval(() => { void pollPrivate() }, 1000); privatePoll.unref() }
    else if (!connected && privatePoll) { clearInterval(privatePoll); privatePoll = undefined }
    if (ownedAccounts) { ownedAccounts.state(); notifyAccountWorkflowChanged() }
  }
  const stopPrivatePoll = onBrowserControlActivitiesChanged(synchronizePrivatePoll)
  const stopAccountLifecycle = browser.subscribeState(() => { if (ownedAccounts) { ownedAccounts.state(); void ownedAccounts.reconcileOffers() } })
  synchronizePrivatePoll()
  const connectAccountEvents = () => { accounts() }
  const window = () => { const value = windowGetter(); if (!value || value.isDestroyed()) throw new Error('browser_owner_closed'); return value }
  const uninstallDomain = installExtensionWorkbenchDomain('browserV1', createBrowserPluginPort(browser, {
    userServices,
    offerAutofillSave: (target, kind, formId) => accounts().offerFromPage(target, kind, formId),
    translationOptions: browserTranslationOptions,
    languagePacks: () => getPackStore().getSnapshot(),
    subscribeLanguagePacks: listener => getPackStore().subscribe(listener),
    openExternalLink: openBrowserExternalLink,
    externalAuthHandoff: runExternalAuth,
    parseAnnotationMutation: annotationMutation,
    selectLocalFile: async () => {
      const t = getMainTranslator()
      const selected = await dialog.showOpenDialog(window(), { title: t('electronUi.dialogOpenLocalFile'), properties: ['openFile'], filters: [{ name: t('electronUi.filterWebAndDocs'), extensions: ['html', 'htm', 'pdf', 'svg', 'txt', 'png', 'jpg', 'jpeg', 'gif', 'webp'] }, { name: t('electronUi.filterAllFiles'), extensions: ['*'] }] })
      return selected.canceled || !selected.filePaths[0] ? null : selected.filePaths[0]
    },
    saveScreenshot: async (bytes, assertCurrent) => {
      const t = getMainTranslator()
      const selected = await dialog.showSaveDialog(window(), { title: t('electronUi.dialogSaveScreenshot'), defaultPath: `${t('electronUi.screenshotFilePrefix')}-${new Date().toISOString().replace(/[:.]/gu, '-')}.png`, filters: [{ name: t('electronUi.filterPngImages'), extensions: ['png'] }] })
      assertCurrent()
      if (selected.canceled || !selected.filePath) return null
      await writeFile(selected.filePath, bytes)
      return { path: selected.filePath }
    },
    pickAnnotationFiles: async () => {
      const selected = await dialog.showOpenDialog(window(), { title: getMainTranslator()('electronUi.dialogPickAnnotationAttachment'), properties: ['openFile', 'multiSelections'] })
      return selected.canceled ? [] : selected.filePaths
    },
    chooseAnnotationDestination: async (name) => {
      const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/[. ]+$/u, '')
      const selected = await dialog.showSaveDialog(window(), { title: getMainTranslator()('electronUi.dialogSaveAnnotationAttachment'), defaultPath: safe || 'attachment', properties: ['showOverwriteConfirmation', 'createDirectory'] })
      return selected.canceled ? null : selected.filePath ?? null
    },
  }))
  const register = (channel: string, handler: (payload: unknown) => unknown) => ipcMain.handle(channel, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return handler(payload)
  })
  const sendExtensionsChanged = () => {
    const owner = windowGetter()
    if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send('browser-workbench:extensions-changed')
  }
  const stopExtensions = browser.subscribeExtensions(sendExtensionsChanged)
  let stopCatalog: (() => void) | undefined
  register('browser-workbench:extension-count', () => browser.installedExtensionCount())
  register('browser-workbench:extension-catalog', async payload => {
    const catalog = browserCatalog()
    if (!stopCatalog) {
      stopCatalog = catalog.subscribe(sendExtensionsChanged)
      catalog.startAutomaticChecks()
    }
    return (payload === true ? await catalog.refresh({ force: true }) : catalog.getSnapshot()).entries
  })
  register('browser-workbench:extensions', payload => {
    const input = record(payload)
    if (!['list', 'pick', 'discover', 'install', 'install-catalog', 'check-updates', 'configure', 'remove', 'options', 'reload'].includes(String(input.action))) throw new Error('浏览器扩展管理操作无效。')
    const owner = window()
    return browser.extensionsRequest(input, () => {
      if (owner !== window() || !browser.getState().enabled) throw new Error('browser_module_disabled')
    }, 'host')
  })
  register('browser-workbench:get-state', () => browser.getState())
  register('browser-workbench:account-workflow', async payload => {
    const input = record(payload); connectAccountEvents(); const owner = accounts()
    if (input.method === 'state') { await owner.reconcileOffers(); return owner.state() }
    const id = requiredString(input.id)
    if (input.method === 'approve') { if (typeof input.submit !== 'boolean') throw new Error('browser_request_invalid'); await owner.approve(id, requiredString(input.accountId), input.submit) }
    else if (input.method === 'cancel') owner.cancel(id)
    else if (input.method === 'finish') await owner.finish(id)
    else if (input.method === 'readOffer') return owner.readOffer(id)
    else if (input.method === 'dismissOffer') owner.dismissOffer(id)
    else throw new Error('browser_account_workflow_method_invalid')
    return owner.state()
  })
  register('browser-workbench:user-data', async payload => {
    const input = record(payload), services = userServices()
    let savedId: string | undefined
    const kind = () => { if (input.kind !== 'account' && input.kind !== 'card' && input.kind !== 'address') throw new Error('browser_saved_data_kind_invalid'); return input.kind }
    if (input.method === 'list') return services.data.list()
    if (input.method === 'listImportSources' || input.method === 'inspectImportSource' || input.method === 'importBrowserData') {
      const importer = new BrowserDataImporter(browserPlatform.importRoot(process.env),
        path.join(app.getPath('userData'), 'import-temp'), services.data, rows => browser.mergeHistory(rows), async () => {
          const choice = await dialog.showOpenDialog(window(), { properties: ['openFile'], filters: [{ name: 'CSV', extensions: ['csv'] }] })
          return choice.canceled ? undefined : choice.filePaths[0]
        }, cookies => browser.importCookies(cookies))
      if (input.method === 'listImportSources') return { sources: await importer.listImportSources() }
      if (input.method === 'inspectImportSource') return { inspection: await importer.inspectImportSource(requiredString(input.sourceId)) }
      const imported = await importer.importBrowserData(input)
      if (imported) {
        services.data.notifyImportComplete()
        notifySecretarySitesChanged()
      }
      return { imported }
    }
    if (input.method === 'osAuthStatus') return { osAuthConfigured: await osAuth().configured(), windows: hostEnvironment.platform === 'win32' }
    if (input.method === 'verifyIdentity') { await verifyIdentity(); return services.data.list() }
    if (input.method === 'read') {
      const type = kind(), id = requiredString(input.id)
      if (type !== 'address') await verifyIdentity()
      return services.data.readEntry(type, id)
    }
    if (input.method === 'saveAccount') savedId = await services.data.saveAccount(input.input)
    else if (input.method === 'saveCard') savedId = await services.data.saveCard(input.input)
    else if (input.method === 'saveAddress') savedId = await services.data.saveAddress(input.input)
    else if (input.method === 'remove') await services.data.remove(kind(), requiredString(input.id))
    else if (input.method === 'setDefaultPolicy') await services.data.setDefaultPolicy(input.policy)
    else if (input.method === 'setAccountPolicy') await services.data.setAccountPolicy(requiredString(input.id), input.policy)
    else if (input.method === 'recognize') return await services.recognize(readBrowserPageTarget(input.target), kind()) as BrowserUserDataResponse
    else throw new Error('browser_saved_data_method_invalid')
    return { ...await services.data.list(), ...(savedId ? { savedId } : {}) }
  })
  register('browser-workbench:translations', async payload => {
    const input = record(payload), service = userServices().translations
    if (input.method === 'state') return service.state()
    if (input.method === 'getRecord') return service.getRecord(requiredString(input.id))
    if (input.method === 'options') return browserTranslationOptions()
    if (input.method === 'languagePacks') return getPackStore().getSnapshot()
    if (input.method === 'installLanguagePack') {
      if (input.direction !== 'inbound' && input.direction !== 'bidirectional') throw new Error('browser_language_pack_direction_invalid')
      return getPackStore().installPack(requiredString(input.code), input.direction)
    }
    if (input.method === 'cancelLanguagePack') return getPackStore().cancelInstall(requiredString(input.code))
    if (input.method === 'removeLanguagePack') return getPackStore().removePack(requiredString(input.code))
    if (input.method === 'setLanguagePackMirror') return getPackStore().updateMirrorPreferences({ mirror: requiredString(input.mirror), ...(input.customMirrorUrl === undefined ? {} : { customMirrorUrl: optionalString(input.customMirrorUrl) }) })
    if (input.method === 'importLanguagePack') {
      const selected = await dialog.showOpenDialog(window(), {
        title: '导入本地离线语言包',
        properties: ['openFile'],
        filters: [{ name: 'Bergamot 语言包压缩包 (.zip)', extensions: ['zip'] }],
      })
      if (selected.canceled || !selected.filePaths[0]) return null
      return getPackStore().importPackArchiveFromPath(selected.filePaths[0])
    }
    if (input.method === 'settings') { await service.settings(input.settings); return service.state() }
    if (input.method === 'clearFailed') { await service.clearFailed(); return service.state() }
    if (input.method === 'cancel') await service.cancel(requiredString(input.id))
    else if (input.method === 'remove') await service.remove(requiredString(input.id))
    else if (input.method === 'edit' && typeof input.text === 'string') await service.edit(requiredString(input.id), requiredString(input.paragraphId), input.text)
    else throw new Error('browser_translation_request_invalid')
    return service.state()
  })
  register('browser-workbench:get-review', (payload) => browser.getReview(optionalString(record(payload).tabId)))
  register('browser-workbench:set-review-mode', (payload) => { const input = record(payload); return browser.setReviewMode(requiredString(input.tabId), reviewMode(input.mode)) })
  register('browser-workbench:capture-review', (payload) => {
    const input = record(payload)
    if (input.kind !== 'selection' && input.kind !== 'viewport') throw new Error('browser_capture_kind_invalid')
    return browser.captureReview(requiredString(input.tabId), input.kind)
  })
  const registerUserAction = (channel: string, handler: (payload: unknown) => unknown) => {
    if (channel === 'browser-workbench:open-external-link') {
      register(channel, (payload) => {
        const input = record(payload)
        if (input.preferAuthReferrer !== undefined && typeof input.preferAuthReferrer !== 'boolean') {
          throw new Error('browser_request_invalid')
        }
        if (typeof input.tabId === 'string' && input.tabId) {
          const tab = browser.getState().tabs.find(item => item.id === input.tabId)
          if (input.preferAuthReferrer === true && tab?.authReferrerUrl) {
            return openBrowserExternalLink(tab.authReferrerUrl)
          }
          if (typeof input.url === 'string') return openBrowserExternalLink(input.url)
          const tabUrl = tab ? browser.addressBarUrl(tab.id) : null
          if (!tabUrl) throw new Error('browser_url_invalid')
          return openBrowserExternalLink(tabUrl)
        }
        return handler(payload)
      })
      return
    }
    register(channel, handler)
  }
  const finishUserSession = registerBrowserUserActionHandlers({ register: registerUserAction, browser, windowGetter, verifyIdentity: () => osAuth().verify({ fresh: true }) })
  const stopLibrary = browser.subscribeLibrary(() => { const owner = windowGetter(); if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send('browser-workbench:library-changed') })
  register('browser-workbench:mutate-annotation', (payload) => { const input = record(payload); return browser.mutateAnnotation(requiredString(input.tabId), annotationMutation(input.mutation)) })
  register('browser-workbench:read-annotation-attachment', (payload) => { const input = record(payload); return browser.readAnnotationAttachment(requiredString(input.annotationId), requiredString(input.attachmentId)) })
  register('browser-workbench:create-tab', (payload) => browser.createTab(createTabInput(payload)))
  register('browser-workbench:select-tab', (payload) => browser.selectTab(requiredString(record(payload).tabId)))
  register('browser-workbench:presentation-result', (payload) => { const input = record(payload); browser.settlePresentation(requiredString(input.requestId), readBrowserPresentationReason(input.reason)) })
  const assertBrowserEnabled = () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') }
  register('browser-workbench:companion', payload => browserCompanion().request(payload, assertBrowserEnabled))
  register('browser-workbench:page-frame', async payload => {
    assertBrowserEnabled()
    const input = record(payload)
    const target = readBrowserPageTarget(input.target)
    if (input.activityKey !== undefined) return readBrowserActivityFrame(browser, target, requiredString(input.activityKey))
    return target.engine === 'embedded' ? browser.capturePageFrame(target.tabId) : readBrowserPageFrame(target, assertBrowserEnabled)
  })
  register('browser-workbench:control-page', (payload) => {
    const input = record(payload)
    if (input.action !== 'pause' && input.action !== 'takeover' && input.action !== 'resume' && input.action !== 'finish' && input.action !== 'close') throw new Error('browser_page_control_invalid')
    return controlBrowserPage(browser, readBrowserPageTarget(input.target), input.action, () => { if (!browser.getState().enabled) throw new Error('browser_module_disabled') })
  })
  register('browser-workbench:open', (payload) => browser.open(openInput(payload)))
  register('browser-workbench:search', (payload) => {
    const input = record(payload)
    return browser.search({ query: requiredString(input.query), engine: searchEngine(input.engine), tabId: optionalString(input.tabId), sessionId: identifier(input.sessionId), workspaceId: identifier(input.workspaceId), bounds: bounds(input.bounds) })
  })
  register('browser-workbench:set-bounds', (payload) => browser.setBounds(bounds(record(payload).bounds)))
  register('browser-workbench:set-zoom-factor', (payload) => { const input = record(payload); return browser.setZoomFactor(optionalNumber(input.zoomFactor), optionalString(input.tabId)) })
  register('browser-workbench:go-back', (payload) => browser.navigate('back', optionalString(record(payload).tabId)))
  register('browser-workbench:go-forward', (payload) => browser.navigate('forward', optionalString(record(payload).tabId)))
  register('browser-workbench:reload', (payload) => browser.navigate('reload', optionalString(record(payload).tabId)))
  register('browser-workbench:close', (payload) => browser.closeTab(optionalString(record(payload).tabId)))
  register('browser-workbench:open-devtools', (payload) => {
    const input = record(payload)
    const mode = input.mode
    if (mode !== undefined && mode !== 'detach' && mode !== 'right' && mode !== 'bottom') {
      throw new Error('browser_request_invalid')
    }
    const x = optionalNumber(input.x)
    const y = optionalNumber(input.y)
    if ((x !== undefined) !== (y !== undefined)) {
      throw new Error('browser_request_invalid')
    }
    return browser.openDevTools({
      tabId: optionalString(input.tabId),
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      useContextPoint: optionalBoolean(input.useContextPoint),
      mode,
    })
  })
  register('browser-workbench:capture-snapshot', (payload) => {
    const input = record(payload)
    return browser.captureSnapshot({ tabId: optionalString(input.tabId), includeScreenshot: optionalBoolean(input.includeScreenshot), storeScreenshot: optionalBoolean(input.storeScreenshot), returnScreenshotDataUrl: optionalBoolean(input.returnScreenshotDataUrl) })
  })
  register('browser-workbench:observe', (payload) => { const input = record(payload); return browser.observePage({ tabId: optionalString(input.tabId), maxElements: optionalNumber(input.maxElements), includeHidden: optionalBoolean(input.includeHidden) }) })
  register('browser-workbench:perform-action', (payload: unknown) => {
    const request = parseBrowserActionRequest(payload)
    // A renderer UI action has no conversation grant for publishing session recordings.
    if (request.action.startsWith('record_')) throw new Error('browser_recording_requires_session_tool')
    return browser.performAction(request)
  })
  register('browser-workbench:stop-automation', (payload) => browser.stopAutomation(requiredString(record(payload).tabId)))
  register('browser-workbench:list-downloads', (payload) => browser.listDownloads(optionalString(record(payload).tabId)))
  register('browser-workbench:control-download', (payload) => {
    const input = record(payload)
    if (input.action !== 'cancel' && input.action !== 'pause' && input.action !== 'resume') throw new Error('browser_download_action_invalid')
    return browser.controlDownload(requiredString(input.id), input.action)
  })
  register('browser-workbench:download', (payload) => { const input = record(payload); return browser.downloadUrl(requiredString(input.tabId), requiredString(input.url)) })
  return async () => {
    try { await finishUserSession() } finally {
      auth?.close()
      stopPrivate()
      stopPrivateTransitions()
      stopPrivatePoll()
      stopAccountLifecycle()
      stopAccountEvents?.()
      stopLanguagePackEvents?.()
      if (privatePoll) clearInterval(privatePoll)
      ownedAccounts?.close()
      uninstallDomain()
      ownedBergamotHost?.stop()
      ownedPackStore?.stop()
      await ownedServices?.translations.stop()
      stopExtensions()
      if (stopCatalog) { stopCatalog(); browserCatalog().stopAutomaticChecks() }
      stopLibrary()
    }
  }
}
