// SPDX-License-Identifier: MPL-2.0
import { isBrowserWorkbenchSearchEngine } from '@shared/browser/browserWorkbench'
import type { HbsBrowserEvent, HbsBrowserExternalAuthResult, HbsBrowserReferences, HbsBrowserState } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserWorkbenchBounds, BrowserWorkbenchState } from '@shared/browser/browserWorkbench'
import type { BrowserAnnotationMutation, BrowserReviewCapture, BrowserReviewElement } from '@shared/browser/browserReview'
import type { BrowserUserPreferencesPatch } from '@shared/browser/browserUserActions'
import type { ExtensionWorkbenchDomain, ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'
import { browserCompanion } from './companion/companion-service'
import { getBrowserDevelopmentPort } from './browser-development-port'
import { BrowserWorkbenchService } from './browser-workbench-service'
import { ExtensionOperationError } from '../extensions/extension-manifest'
import { nativeImage } from 'electron'
import { readBrowserPageTarget, readBrowserPresentationReason } from '@shared/browser/browserPresentation'
import { controlBrowserPage, readBrowserActivityFrame, readBrowserPageFrame, readBrowserPageInput, sendBrowserPageInput } from './browser-page-control'
import { browserActivityPreviews } from './browser-activity-previews'
import { browserActivityFrame } from '@shared/browser/browserActivityFrame'
import type { BrowserUserServices } from './browser-user-services'
import { AnnotationDraftAttachments } from '../persistence/annotation-draft-attachments'
import { verifyChatStoredFile } from '../persistence/chat-stored-file'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES, RUNTIME_PROMPT_IMAGE_MEDIA_TYPES } from '@shared/runtime/context/runtimePromptImage'

import { getSessionById, isSessionTrashedMetadata } from '../persistence/database/app-database'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'

interface BrowserPluginActions {
  userServices?: () => BrowserUserServices
  offerAutofillSave?: (target: import('@hongbaoshu/frontend-api/plugin').HbsBrowserPageTarget, kind: 'account' | 'card' | 'address', formId?: string) => Promise<void>
  translationOptions?: () => Promise<unknown>
  languagePacks?: () => Promise<import('@hongbaoshu/frontend-api/plugin').HbsBrowserLanguagePacksState>
  subscribeLanguagePacks?: (listener: () => void) => () => void
  openExternalLink(url: string): Promise<void>
  externalAuthHandoff?: (input: { currentUrl: string | null; authReferrerUrl: string | null; relatedHosts?: readonly string[] }, signal?: AbortSignal) => Promise<HbsBrowserExternalAuthResult>
  selectLocalFile(): Promise<string | null>
  saveScreenshot(bytes: Buffer, assertCurrent: () => void): Promise<{ path: string } | null>
  pickAnnotationFiles?(): Promise<string[]>
  chooseAnnotationDestination?(name: string): Promise<string | null>
  parseAnnotationMutation(value: unknown): BrowserAnnotationMutation
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_request_invalid')
  return value as Record<string, unknown>
}
function text(value: unknown): string { if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('browser_request_invalid'); return value }
function dimension(value: unknown): number | undefined { if (value === undefined) return undefined; if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error('browser_viewport_size_invalid'); return value }
function bounds(value: unknown): BrowserWorkbenchBounds | null {
  if (value === null) return null
  const rectangle = record(value)
  for (const name of ['x', 'y', 'width', 'height']) if (typeof rectangle[name] !== 'number' || !Number.isFinite(rectangle[name])) throw new Error('browser_bounds_invalid')
  if (Number(rectangle.width) < 0 || Number(rectangle.height) < 0) throw new Error('browser_bounds_invalid')
  return { x: Number(rectangle.x), y: Number(rectangle.y), width: Number(rectangle.width), height: Number(rectangle.height) }
}
function check(scope: ExtensionWorkbenchScope) { scope.signal.throwIfAborted(); scope.assertCurrent() }
function referenceText(capture: { text: string; element?: BrowserReviewElement }) {
  const element = capture.element
  return element ? `${capture.text}\n\n元素：${element.tagName}；Role：${element.role || '—'}；Name：${element.name || '—'}；可聚焦：${element.focusable ? '是' : '否'}` : capture.text
}

/** Browser domain access uses the Host-bound session/workspace, never package-supplied identities. */
export function createBrowserPluginPort(browser: BrowserWorkbenchService, actions: BrowserPluginActions): ExtensionWorkbenchDomain {
  const draftAttachments = new AnnotationDraftAttachments()
  // The manager materializes a fresh scope per request; its AbortSignal is the
  // stable identity of the installed document, not the wrapper object's address.
  let viewportOwner: AbortSignal | null = null
  const viewportListeners = new WeakSet<AbortSignal>()
  const inspectionOwners = new Map<string, AbortSignal>()
  const inspectionListeners = new WeakSet<AbortSignal>()
  const trustedSurface = (scope: ExtensionWorkbenchScope) => Boolean(scope.bundledBrowser || scope.bundledSecretary)
  const own = (scope: ExtensionWorkbenchScope, tab: BrowserWorkbenchState['tabs'][number]) => scope.resourceScope === 'workbench' || tab.sessionId === scope.sessionId && tab.workspaceId === scope.workspaceId
  const project = (scope: ExtensionWorkbenchScope, state = browser.getState()): BrowserWorkbenchState & Pick<HbsBrowserState, 'activityPreviews'> => {
    const tabs = state.tabs.filter(tab => own(scope, tab)).map(tab => trustedSurface(scope) ? { ...tab, url: browser.addressBarUrl(tab.id) } : tab)
    const tab = tabs.find(item => item.id === state.activeTabId) ?? (scope.resourceScope === 'workbench' ? undefined : tabs[0])
    return { ...state, companion: scope.resourceScope === 'workbench' ? state.companion : undefined, tabs, activeTabId: tab?.id ?? null, active: Boolean(tab?.url), visible: Boolean(tab && tab.id === state.activeTabId && state.visible),
      ...(scope.bundledSecretary && scope.resourceScope === 'workbench' && { activityPreviews: browserActivityPreviews(state) }),
      loading: tab?.loading ?? false, zoomFactor: tab?.zoomFactor ?? 1, sessionId: scope.sessionId, workspaceId: scope.workspaceId,
      url: tab?.url ?? null, title: tab?.title ?? null, canGoBack: tab?.canGoBack ?? false, canGoForward: tab?.canGoForward ?? false,
      lastError: tab?.lastError ?? null, controlSessions: scope.resourceScope === 'workbench' ? state.controlSessions : state.controlSessions?.filter(session => session.sessionId === scope.sessionId),
      presentations: state.presentations?.filter(request => scope.resourceScope === 'workbench' || (request.target.engine === 'embedded'
        ? tabs.some(tab => request.target.engine === 'embedded' && tab.id === request.target.tabId) : request.target.engine === 'headless' && request.target.sessionId === scope.sessionId)) }
  }
  const selected = (scope: ExtensionWorkbenchScope, value: unknown, required = true) => {
    check(scope)
    const state = project(scope)
    const id = value === undefined ? state.activeTabId : text(value)
    const tab = state.tabs.find(item => item.id === id)
    if (!tab && (required || value !== undefined)) throw new Error('browser_tab_not_owned')
    return tab
  }
  const pageTarget = (scope: ExtensionWorkbenchScope, value: unknown) => {
    const target = readBrowserPageTarget(value)
    if (target.engine === 'embedded') selected(scope, target.tabId)
    else if (target.engine === 'companion') {
      if (scope.resourceScope !== 'workbench' || !browser.hasPage(target)) throw new Error('browser_page_not_owned')
    } else if (!project(scope).controlSessions?.some(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId && session.tabs.some(tab => tab.id === target.tabId))) throw new Error('browser_page_not_owned')
    return target
  }
  const releaseViewport = (scope: ExtensionWorkbenchScope) => {
    if (viewportOwner !== scope.signal) return
    viewportOwner = null
    browser.setBounds(null)
  }
  const setViewportBounds = (scope: ExtensionWorkbenchScope, value: unknown, tabId?: unknown, focus = false) => {
    const rectangle = bounds(value)
    if (!rectangle) { releaseViewport(scope); return }
    const tab = selected(scope, tabId, false)
    viewportOwner = scope.signal
    if (!viewportListeners.has(scope.signal)) { viewportListeners.add(scope.signal); scope.signal.addEventListener('abort', () => releaseViewport(scope), { once: true }) }
    if (!tab) { browser.setBounds(null); return }
    if (browser.getState().activeTabId !== tab.id) browser.selectTab(tab.id)
    browser.setBounds(rectangle, focus ? { focus: true } : undefined)
  }
  const claimInspection = (scope: ExtensionWorkbenchScope, tabId: string) => {
    inspectionOwners.set(tabId, scope.signal)
    if (inspectionListeners.has(scope.signal)) return
    inspectionListeners.add(scope.signal)
    scope.signal.addEventListener('abort', () => {
      for (const [id, signal] of inspectionOwners) if (signal === scope.signal) {
        inspectionOwners.delete(id)
        void browser.setReviewMode(id, 'browse').catch(() => {})
      }
    }, { once: true })
  }
  const attachmentTarget = (scope: ExtensionWorkbenchScope, tabId: string, value: unknown) => {
    const target = record(value)
    if (Object.keys(target).length !== 1) throw new Error('browser_annotation_attachment_target_invalid')
    return browser.annotationAttachmentTarget(tabId, 'captureId' in target ? { captureId: text(target.captureId) } : { annotationId: text(target.annotationId) }, () => { check(scope); selected(scope, tabId) })
  }
  const readReferences = async (scope: ExtensionWorkbenchScope, input: Record<string, unknown>): Promise<HbsBrowserReferences> => {
    const tab = selected(scope, input.tabId)!
    const review = browser.getReview(tab.id)
    const result: HbsBrowserReferences = { quotes: [], attachments: [] }
    if (input.captureId !== undefined) {
      if (input.annotationIds !== undefined || review.capture?.id !== text(input.captureId)) throw new Error('browser_reference_changed')
      const capture: BrowserReviewCapture = review.capture
      result.quotes.push({ text: referenceText(capture), sourceLabel: capture.source.title || capture.source.url, source: capture.source })
      if (capture.screenshot) result.attachments.push(capture.screenshot)
      return result
    }
    if (!Array.isArray(input.annotationIds) || !input.annotationIds.every(id => typeof id === 'string')) throw new Error('browser_reference_invalid')
    for (const id of [...new Set(input.annotationIds)]) {
      const annotation = review.annotations.find(item => item.id === id)
      if (!annotation) throw new Error('browser_reference_changed')
      const target = attachmentTarget(scope, tab.id, { annotationId: id })
      result.quotes.push({ text: referenceText({ text: annotation.quote, element: annotation.element }), sourceLabel: annotation.source.title || annotation.source.url,
        source: annotation.source, annotation: { id, note: [annotation.note, ...(annotation.replies ?? []).map(reply => reply.note)].filter(Boolean).join('\n\n') } })
      const unique = new Map<string, HbsBrowserReferences['attachments'][number]>()
      for (const item of [...(annotation.attachments ?? []), ...(annotation.replies ?? []).flatMap(reply => reply.attachments ?? [])]) {
        try {
          const original = browser.getAnnotationAttachment(id, item.id)
          const inlineImage = original.type === 'image' && original.byteLength <= RUNTIME_PROMPT_IMAGE_MAX_BYTES
            && (RUNTIME_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]).includes(original.mimeType ?? '')
          if (original.storedFile && !inlineImage) {
            verifyChatStoredFile(original.storedFile)
            unique.set(`file:${original.blobId}`, { type: 'file', name: original.name, mimeType: original.mimeType, content: '', storedFile: original.storedFile, annotationIds: [id] })
          } else {
            const attachment = await browser.readAnnotationAttachment(id, item.id, { retainOriginal: !inlineImage, signal: scope.signal })
            unique.set(`${attachment.type}:${original.blobId}`, { ...attachment, annotationIds: [id] })
          }
        } catch (error) {
          ;(result.attachmentIssues ??= []).push(`${item.name}：${error instanceof Error ? error.message : String(error)}`)
        }
        target.assertCurrent()
      }
      result.attachments.push(...unique.values())
    }
    return result
  }
  return {
    async request(scope, request) {
      try {
      check(scope)
      const envelope = record(request), input = record(envelope.input ?? {}), method = envelope.method
      if (Object.keys(input).some(name => name === 'sessionId' || name === 'workspaceId' || name === 'workspacePath')) throw new Error('browser_request_invalid')
      const owner = input.ownerSessionId
      if (owner !== undefined) {
        if (scope.access !== 'read-write' || scope.resourceScope !== 'workbench' || !['open', 'search', 'createTab'].includes(String(method))) throw new Error('browser_permission_denied')
        if (owner !== null) {
          const session = getSessionById(text(owner))
          if (!session || session.metadata?.archivedAt || isSessionTrashedMetadata(session.metadata)
            || scope.bundledSecretary && !scope.bundledBrowser && !hasSecretaryProfile(session.metadata)) throw new Error('browser_permission_denied')
        }
      }
      const binding = owner === undefined ? { sessionId: scope.sessionId, workspaceId: scope.workspaceId }
        : { sessionId: owner === null ? null : text(owner), workspaceId: null }
      const readMethods = ['inspectImportSources', 'getState', 'getPreferences', 'captureSnapshot', 'getPageFrame', 'getActivityFrame', 'getReview', 'readAnnotationAttachment', 'resolveReferences', 'listDevServers', 'readDevServerOutput', 'getSiteInfo', 'getAutofillSuggestions', 'getTranslations', 'getTranslationRecord', 'getTranslationOptions', 'getLanguagePacks']
      if (scope.access !== 'read-write' && !readMethods.includes(String(method)) && !(method === 'companion' && input.action === 'status') && !(method === 'library' && input.action === 'list')) throw new Error('browser_permission_denied')
      let result: unknown
      switch (method) {
        case 'companion': {
          if (scope.resourceScope !== 'workbench' || !browser.getState().enabled || input.extraExtensionIds !== undefined && !trustedSurface(scope)) throw new Error('browser_permission_denied')
          return browserCompanion().request(input, () => check(scope))
        }
        case 'inspectImportSources': return (await import('./browser-import-summary')).inspectBrowserImportSources(input)
        case 'extensions': {
          if (scope.resourceScope !== 'workbench') throw new Error('browser_permission_denied')
          return browser.extensionsRequest(input, () => check(scope))
        }
        case 'getSiteInfo': return actions.userServices!().siteInfo(pageTarget(scope, input.target))
        case 'getAutofillSuggestions': return actions.userServices!().suggestions(pageTarget(scope, input.target))
        case 'fillAutofill': {
          if (input.sameShipping !== undefined && typeof input.sameShipping !== 'boolean') throw new Error('browser_saved_data_reference_invalid')
          if (!Number.isSafeInteger(input.documentRevision) || Number(input.documentRevision) < 0) throw new Error('browser_document_changed')
          const reference = record(input.reference)
          if (!['account', 'card', 'address'].includes(String(reference.kind)) || input.addressMode !== undefined && input.addressMode !== 'billing' && input.addressMode !== 'shipping') throw new Error('browser_saved_data_reference_invalid')
          return actions.userServices!().fill(pageTarget(scope, input.target), { documentRevision: Number(input.documentRevision), formId: text(input.formId), reference: { kind: reference.kind as 'account' | 'card' | 'address', id: text(reference.id) }, ...(input.allowRelatedOrigin === undefined ? {} : { allowRelatedOrigin: input.allowRelatedOrigin === true }), ...(input.addressMode ? { addressMode: input.addressMode as 'billing' | 'shipping' } : {}), ...(input.addressFormId === undefined ? {} : { addressFormId: text(input.addressFormId) }), ...(input.billingAddressId === undefined ? {} : { billingAddressId: typeof input.billingAddressId === 'string' ? input.billingAddressId : text(input.billingAddressId) }), ...(input.shippingAddressId === undefined ? {} : { shippingAddressId: typeof input.shippingAddressId === 'string' ? input.shippingAddressId : text(input.shippingAddressId) }), ...(input.sameShipping === undefined ? {} : { sameShipping: input.sameShipping === true }) }, () => check(scope))
        }
        case 'offerAutofillSave': {
          if (!actions.offerAutofillSave) throw new Error('browser_method_unsupported')
          if (!['account', 'card', 'address'].includes(String(input.kind))) throw new Error('browser_saved_data_reference_invalid')
          await actions.offerAutofillSave(pageTarget(scope, input.target), input.kind as 'account' | 'card' | 'address', input.formId === undefined ? undefined : text(input.formId))
          return null
        }
        case 'finishPrivatePage': await actions.userServices!().finish(pageTarget(scope, input.target)); return null
        case 'getTranslations': return actions.userServices!().translations.state()
        case 'getTranslationRecord':
          if (typeof input.id !== 'string') throw new Error('browser_translation_request_invalid')
          return actions.userServices!().translations.getRecord(input.id)
        case 'watchTranslation':
        case 'applyTranslationDelta': {
          if (typeof input.id !== 'string' || typeof input.documentRevision !== 'number') throw new Error('browser_translation_request_invalid')
          const target = pageTarget(scope, input.target), authorize = () => check(scope)
          if (method === 'watchTranslation') return actions.userServices!().watchTranslation(target, input.id, input.documentRevision, authorize)
          if (!Array.isArray(input.paragraphIds) || !input.paragraphIds.every(id => typeof id === 'string')) throw new Error('browser_translation_request_invalid')
          return actions.userServices!().applyDelta(target, input.id, input.documentRevision, input.paragraphIds, authorize)
        }
        case 'getTranslationOptions': return actions.translationOptions!()
        case 'getLanguagePacks': if (!actions.languagePacks) throw new Error('browser_method_unsupported'); return actions.languagePacks()
        case 'setTranslationSettings': return actions.userServices!().translations.settings(input)
        case 'prepareTranslation':
          if (typeof input.sourceLanguage !== 'string') throw new Error('browser_translation_request_invalid')
          await actions.userServices!().prepareTranslation(pageTarget(scope, input.target), input.sourceLanguage)
          return null
        case 'translatePage': {
          for (const name of ['language', 'instructions', 'previousId']) if (input[name] !== undefined && typeof input[name] !== 'string') throw new Error('browser_translation_request_invalid')
          if (input.engineOverride !== undefined && input.engineOverride !== 'local-nmt' && input.engineOverride !== 'ai-model') throw new Error('browser_translation_request_invalid')
          return actions.userServices!().translate(pageTarget(scope, input.target), { ...(input.language === undefined ? {} : { language: String(input.language) }), ...(input.instructions === undefined ? {} : { instructions: String(input.instructions) }), ...(input.previousId === undefined ? {} : { previousId: String(input.previousId) }), ...(input.engineOverride === undefined ? {} : { engineOverride: input.engineOverride }) })
        }
        case 'showTranslation': if (input.id !== null && typeof input.id !== 'string') throw new Error('browser_translation_request_invalid'); return await actions.userServices!().show(pageTarget(scope, input.target), input.id as string | null, () => check(scope))
        case 'cancelTranslation': await actions.userServices!().translations.cancel(text(input.id)); return null
        case 'removeTranslation': await actions.userServices!().translations.remove(text(input.id)); return null
        case 'editTranslation': if (typeof input.text !== 'string') throw new Error('browser_translation_request_invalid'); await actions.userServices!().translations.edit(text(input.id), text(input.paragraphId), input.text); return null
        case 'getState': return project(scope)
        case 'getActivityFrame':
        case 'controlActivity': {
          if (!scope.bundledSecretary || scope.resourceScope !== 'workbench') throw new Error('browser_permission_denied')
          const id = text(input.id)
          const state = browser.getState()
          const item = browserActivityPreviews(state).find(candidate => candidate.id === id)
          if (!item) throw new Error('browser_controller_changed')
          const authorize = () => {
            check(scope)
            const owner = getSessionById(item.sessionId)
            if (!owner || !hasSecretaryProfile(owner.metadata) || owner.metadata?.archivedAt || isSessionTrashedMetadata(owner.metadata))
              throw new Error('browser_permission_denied')
          }
          authorize()
          const target = pageTarget(scope,item.target)
          if (method === 'getActivityFrame') {
            const frame = item.canPreview && browserActivityFrame(state,target)
            if (!frame) return null
            // During navigation or startup Chromium may have no composited frame yet.
            // The card must stay usable even if this one read produced no pixels.
            const image = await readBrowserActivityFrame(browser,target,frame.key).catch(() => null)
            authorize()
            return image
          }
          const action = input.action
          if (action === 'open') {
            if (target.engine === 'embedded') browser.selectTab(target.tabId)
            return project(scope)
          }
          if (!item.canControl || action !== 'pause' && action !== 'takeover' && action !== 'resume' ||
            (action==='resume') !== (item.phase==='paused' || item.phase==='human')) throw new Error('browser_page_control_invalid')
          return project(scope, await controlBrowserPage(browser,target,action,authorize,scope.signal))
        }
        case 'controlPage': {
          const target = pageTarget(scope, input.target)
          if (input.action !== 'pause' && input.action !== 'takeover' && input.action !== 'resume' && input.action !== 'finish' && input.action !== 'close') throw new Error('browser_page_control_invalid')
          return project(scope, await controlBrowserPage(browser, target, input.action, () => check(scope), scope.signal))
        }
        case 'getPageFrame': {
          const target = pageTarget(scope, input.target)
          const frame = target.engine !== 'embedded' ? await readBrowserPageFrame(target, () => check(scope), scope.signal)
            : trustedSurface(scope) ? await browser.capturePageFrame(target.tabId) : await browser.capturePublicPageFrame(target.tabId)
          check(scope); return frame
        }
        case 'openPageExternal': {
          const target = pageTarget(scope, input.target)
          const url = target.engine === 'embedded' ? selected(scope, target.tabId)!.url : target.engine === 'companion' ? browserCompanion().tab(target)?.url : project(scope).controlSessions?.find(session => session.sessionId === target.sessionId && session.connectionId === target.connectionId)?.tabs.find(tab => tab.id === target.tabId)?.url
          if (!url) throw new Error('browser_original_page_closed')
          await actions.openExternalLink(browser.validateUserLink(url)); return null
        }
        case 'savePageScreenshot': {
          const target = pageTarget(scope, input.target)
          const frame = await readBrowserPageFrame(target, () => check(scope), scope.signal)
          if (!frame) throw new Error('browser_page_frame_unavailable')
          const image = nativeImage.createFromDataURL(frame.dataUrl)
          if (image.isEmpty()) throw new Error('browser_page_frame_invalid')
          return actions.saveScreenshot(image.toPNG(), () => check(scope))
        }
        case 'sendPageInput': {
          if (!browser.getState().enabled) throw new Error('browser_module_disabled')
          if (!Number.isSafeInteger(input.documentRevision) || Number(input.documentRevision) < 0) throw new Error('browser_input_invalid')
          await sendBrowserPageInput(browser, pageTarget(scope, input.target), Number(input.documentRevision), readBrowserPageInput(input.input), () => check(scope), scope.signal)
          return null
        }
        case 'settlePresentation': {
          const id = text(input.requestId)
          const pending = browser.getState().presentations?.find(request => request.id === id)
          if (!pending) return null
          if (pending.target.engine === 'companion' && scope.resourceScope !== 'workbench' || pending.target.engine === 'embedded' && !project(scope).tabs.some(tab => tab.id === pending.target.tabId)
            || pending.target.engine === 'headless' && scope.resourceScope !== 'workbench' && pending.target.sessionId !== scope.sessionId) throw new Error('browser_page_not_owned')
          browser.settlePresentation(id, readBrowserPresentationReason(input.reason)); return null
        }
        case 'open': case 'search': {
          const engine = method === 'search' ? input.engine : undefined
          if (engine !== undefined && !isBrowserWorkbenchSearchEngine(engine)) throw new Error('browser_request_invalid')
          let tab = selected(scope, input.tabId, false)
          if (owner !== undefined && tab?.sessionId !== owner) {
            if (input.tabId !== undefined) throw new Error('browser_tab_not_owned')
            tab = browser.getState().tabs.filter(item => item.sessionId === owner).sort((a, b) => b.updatedAt - a.updatedAt)[0]
          }
          if (!tab) {
            const created = await browser.createTab(binding)
            tab = selected(scope, created.activeTabId)!
            if (owner !== undefined && tab.sessionId !== owner) throw new Error('browser_tab_not_owned')
          }
          if (input.bounds !== undefined) setViewportBounds(scope, input.bounds, tab.id)
          const target = { tabId: tab.id, ...binding }
          result = method === 'open' ? await browser.open({ ...target, url: text(input.url) }, scope.signal) : await browser.search({ ...target, query: text(input.query), engine }, scope.signal)
          break
        }
        case 'createTab': {
          const created = await browser.createTab(binding); check(scope)
          if (input.bounds !== undefined) setViewportBounds(scope, input.bounds, created.activeTabId)
          if (input.url !== undefined) await browser.open({ tabId: created.activeTabId!, ...binding, url: text(input.url) }, scope.signal)
          result = browser.getState(); break
        }
        case 'selectTab': result = browser.selectTab(selected(scope, input.tabId)!.id); break
        case 'close': result = browser.closeTab(selected(scope, input.tabId)!.id); break
        case 'back': case 'forward': case 'reload': result = browser.navigate(method, selected(scope, input.tabId)!.id); break
        case 'openExternal': {
          if (Object.keys(input).some(name => name !== 'tabId' && name !== 'preferAuthReferrer')) throw new Error('browser_request_invalid')
          if (input.preferAuthReferrer !== undefined && typeof input.preferAuthReferrer !== 'boolean') throw new Error('browser_request_invalid')
          const tab = selected(scope, text(input.tabId))!
          const targetUrl = input.preferAuthReferrer === true && tab.authReferrerUrl ? tab.authReferrerUrl : tab.url
          if (!targetUrl) throw new Error('browser_url_invalid')
          await actions.openExternalLink(targetUrl)
          result = null; break
        }
        case 'externalAuthHandoff': {
          if (!trustedSurface(scope)) throw new Error('browser_permission_denied')
          if (Object.keys(input).some(name => name !== 'tabId')) throw new Error('browser_request_invalid')
          const tab = selected(scope, text(input.tabId))!
          const handoff = await browser.runExternalAuthHandoff(tab.id, {
            runner: actions.externalAuthHandoff,
            signal: scope.signal,
          })
          check(scope)
          return handoff
        }
        case 'openDevTools': {
          if (Object.keys(input).some(name => !['tabId', 'x', 'y', 'useContextPoint', 'mode'].includes(name))) throw new Error('browser_request_invalid')
          const tab = selected(scope, input.tabId)!
          let x: number | undefined
          let y: number | undefined
          if (input.x !== undefined || input.y !== undefined) {
            if (typeof input.x !== 'number' || !Number.isFinite(input.x) || typeof input.y !== 'number' || !Number.isFinite(input.y)) {
              throw new Error('browser_request_invalid')
            }
            x = input.x
            y = input.y
          }
          if (input.useContextPoint !== undefined && typeof input.useContextPoint !== 'boolean') throw new Error('browser_request_invalid')
          if (input.mode !== undefined && input.mode !== 'detach' && input.mode !== 'right' && input.mode !== 'bottom') throw new Error('browser_request_invalid')
          result = await browser.openDevTools({
            tabId: tab.id,
            ...(x !== undefined && y !== undefined ? { x, y } : {}),
            ...(input.useContextPoint !== undefined ? { useContextPoint: input.useContextPoint } : {}),
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
          })
          break
        }
        case 'setBounds': {
          if (input.focus !== undefined && typeof input.focus !== 'boolean') throw new Error('browser_bounds_invalid')
          setViewportBounds(scope, input.bounds, input.tabId, input.focus === true)
          result = browser.getState()
          break
        }
        case 'captureSnapshot': if (input.includeScreenshot !== undefined && typeof input.includeScreenshot !== 'boolean') throw new Error('browser_request_invalid'); result = await browser.captureSnapshot({ tabId: selected(scope, input.tabId)!.id, includeScreenshot: input.includeScreenshot === true }); break
        case 'getPreferences': return browser.getUserPreferences()
        case 'library': return browser.libraryRequest(input, scope.resourceScope === 'workbench' ? undefined : { sessionId: scope.sessionId, workspaceId: scope.workspaceId }, () => check(scope))
        case 'setPreferences': {
          if (Object.keys(input).some(name => !['retainSession', 'openLinksInPanel', 'allowedOrigins', 'searchEngine', 'autoFitWidth', 'askBeforeDownload'].includes(name))) throw new Error('browser_preferences_request_invalid')
          for (const name of ['retainSession', 'openLinksInPanel', 'autoFitWidth', 'askBeforeDownload']) if (input[name] !== undefined && typeof input[name] !== 'boolean') throw new Error('browser_preferences_request_invalid')
          if (input.searchEngine !== undefined && !isBrowserWorkbenchSearchEngine(input.searchEngine)) throw new Error('browser_preferences_request_invalid')
          if (input.allowedOrigins !== undefined && (!Array.isArray(input.allowedOrigins) || !input.allowedOrigins.every(item => typeof item === 'string'))) throw new Error('browser_preferences_request_invalid')
          return browser.setUserPreferences(input as BrowserUserPreferencesPatch)
        }
        case 'setViewport': if (input.mobile !== undefined && typeof input.mobile !== 'boolean') throw new Error('browser_viewport_mobile_invalid'); browser.setViewportPreset({ tabId: selected(scope, input.tabId)!.id, width: dimension(input.width), height: dimension(input.height), ...(input.mobile === undefined ? {} : { mobile: Boolean(input.mobile) }) }); result = null; break
        case 'openLocalFile': {
          let tab = selected(scope, input.tabId, false)
          const file = await actions.selectLocalFile(); check(scope)
          if (!file) return null
          if (!tab) { await browser.createTab({ sessionId: scope.sessionId, workspaceId: scope.workspaceId }); check(scope); tab = selected(scope, undefined)! }
          selected(scope, tab.id); result = await browser.openUserLocalFile(file, tab.id, scope.signal); break
        }
        case 'saveScreenshot': { const tab = selected(scope, input.tabId)!; const bytes = await browser.captureUserScreenshot(tab.id, () => { check(scope); selected(scope, tab.id) }); check(scope); result = await actions.saveScreenshot(bytes, () => { check(scope); selected(scope, tab.id) }); break }
        case 'clearBrowsingData': await browser.clearBrowsingData(); result = null; break
        case 'getReview': return browser.getReview(selected(scope, input.tabId)!.id)
        case 'setReviewMode': {
          if (!['browse', 'inspect', 'annotate', 'region'].includes(String(input.mode))) throw new Error('browser_review_mode_invalid')
          const tab = selected(scope, input.tabId)!
          claimInspection(scope, tab.id)
          result = await browser.setReviewMode(tab.id, input.mode as 'browse' | 'inspect' | 'annotate' | 'region', () => { check(scope); selected(scope, tab.id); if (inspectionOwners.get(tab.id) !== scope.signal) throw new Error('browser_inspector_owner_changed') })
          break
        }
        case 'captureReview': {
          if (input.kind !== 'selection' && input.kind !== 'viewport') throw new Error('browser_capture_kind_invalid')
          const tab = selected(scope, input.tabId)!
          claimInspection(scope, tab.id)
          result = await browser.captureReview(tab.id, input.kind, () => { check(scope); selected(scope, tab.id); if (inspectionOwners.get(tab.id) !== scope.signal) throw new Error('browser_inspector_owner_changed') })
          break
        }
        case 'captureContextMenu': {
          if (input.purpose !== 'reference' && input.purpose !== 'annotation') throw new Error('browser_capture_kind_invalid')
          const tab = selected(scope, input.tabId)!
          return browser.captureContextMenu(tab.id, input.purpose, () => { check(scope); selected(scope, tab.id) })
        }
        case 'activateContextMenuItem': browser.activateContextMenuItem(selected(scope, input.tabId)!.id, text(input.itemId)); return null
        case 'pickAnnotationAttachments': {
          if (!actions.pickAnnotationFiles) throw new Error('browser_annotation_attachment_picker_unavailable')
          const tab = selected(scope, input.tabId)!
          const target = attachmentTarget(scope, tab.id, input.target)
          const filenames = await actions.pickAnnotationFiles()
          target.assertCurrent()
          return draftAttachments.pick(scope.signal, target, filenames)
        }
        case 'annotationAttachmentDraft': {
          if (input.action === 'begin') return draftAttachments.begin(scope.signal, attachmentTarget(scope, selected(scope, input.tabId)!.id, input.target), input.name, input.mimeType, input.byteLength)
          const id = text(input.id)
          if (input.action === 'append') draftAttachments.append(scope.signal, id, input.offset, input.bytes)
          else if (input.action === 'finish') return draftAttachments.finish(scope.signal, id)
          else if (input.action === 'discard') draftAttachments.discard(scope.signal, id)
          else throw new Error('browser_annotation_attachment_draft_invalid')
          return null
        }
        case 'mutateAnnotation': {
          const tab = selected(scope, input.tabId)!, mutation = actions.parseAnnotationMutation(input.mutation)
          const ids = 'attachmentDraftIds' in mutation ? mutation.attachmentDraftIds ?? [] : []
          const retained = ids.length ? draftAttachments.prepare(scope.signal, attachmentTarget(scope, tab.id,
            mutation.action === 'create' ? { captureId: mutation.captureId } : { annotationId: mutation.annotationId }), ids) : []
          result = browser.mutateAnnotation(tab.id, mutation, retained, () => draftAttachments.committed(scope.signal, ids))
          break
        }
        case 'readAnnotationAttachment': case 'saveAnnotationAttachment': {
          const tab = selected(scope, input.tabId)!, annotationId = text(input.annotationId), attachmentId = text(input.attachmentId)
          const target = attachmentTarget(scope, tab.id, { annotationId })
          const attachment = browser.getAnnotationAttachment(annotationId, attachmentId)
          if (method === 'saveAnnotationAttachment') {
            if (!actions.chooseAnnotationDestination) throw new Error('browser_attachment_save_unavailable')
            const filename = await actions.chooseAnnotationDestination(attachment.name)
            target.assertCurrent()
            if (filename === null) return null
            return browser.saveAnnotationAttachment(annotationId, attachmentId, filename, target.assertCurrent, scope.signal)
          }
          const read = await browser.readAnnotationAttachment(annotationId, attachmentId)
          target.assertCurrent()
          return read
        }
        case 'resolveReferences': return readReferences(scope, input)
        case 'listDevServers': result = await getBrowserDevelopmentPort().list(scope); break
        case 'startDevServer': result = await getBrowserDevelopmentPort().start(scope, text(input.id)); break
        case 'readDevServerOutput': if (typeof input.offset !== 'number' || !Number.isSafeInteger(input.offset) || input.offset < 0) throw new Error('terminal_output_offset_invalid'); result = await getBrowserDevelopmentPort().readOutput(scope, text(input.id), input.offset); break
        default: throw new Error('browser_method_unsupported')
      }
      check(scope)
      return result && typeof result === 'object' && 'tabs' in result ? project(scope, result as BrowserWorkbenchState) : result
      } catch (error) {
        if (error instanceof ExtensionOperationError) throw error
        // The domain owns these user operations. Preserve their useful reason
        // without forwarding a native stack, RPC envelope or execution handle.
        throw new ExtensionOperationError('unavailable', error instanceof Error ? error.message : '浏览器操作未完成。')
      }
    },
    subscribe(scope, listener) {
      let active = true
      const stops: Array<() => void> = []
      const dispose = () => { active = false; for (const stop of stops.splice(0)) stop(); releaseViewport(scope); scope.signal.removeEventListener('abort', dispose) }
      const publish = (event: HbsBrowserEvent) => { if (active) { try { check(scope); listener(event) } catch { dispose() } } }
      check(scope)
      stops.push(browser.subscribeState(state => publish({ type: 'state', value: project(scope, state) })), browser.subscribeReview(review => {
        if (review.tabId && browser.getState().tabs.some(tab => tab.id === review.tabId && own(scope, tab))) publish({ type: 'review', value: review })
      }))
      if (actions.userServices) {
        const services = actions.userServices()
        stops.push(services.translations.subscribe(delta => publish(delta ? { type: 'translation-delta', ...delta } : { type: 'translations' })), services.data.subscribe(() => publish({ type: 'saved-data' })))
      }
      if (actions.subscribeLanguagePacks) {
        stops.push(actions.subscribeLanguagePacks(() => publish({ type: 'language-packs' })))
      }
      stops.push(browser.subscribeContextMenu(event => { if (project(scope).tabs.some(tab => tab.id === event.tabId)) publish({ type: 'context-menu', ...event }) }))
      stops.push(browser.subscribeFormUi(event => { if (project(scope).tabs.some(tab => tab.id === event.tabId)) publish(event) }))
      stops.push(browser.subscribeLibrary(() => publish({ type: 'library' })))
      stops.push(browser.subscribeExtensions(() => publish({ type: 'extensions' })))
      try { stops.push(getBrowserDevelopmentPort().subscribe(scope, value => publish({ type: 'development', value }))) } catch { /* Workspace registration can follow Browser registration. Reads report its actual availability. */ }
      scope.signal.addEventListener('abort', dispose, { once: true })
      publish({ type: 'state', value: project(scope) })
      return dispose
    },
  }
}
