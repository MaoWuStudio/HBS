// SPDX-License-Identifier: Apache-2.0
import type { HbsBrowserExtensionsRequest, HbsBrowserExtensionsState } from './browserExtensions.js'
import type { HbsAnnotationAttachmentDraft } from './annotationAttachments.js'
export type * from './browserExtensions.js'
/** Document-bound browser UI contract. Native views and automation authority remain in Host. */
import type { HbsBrowserAutofillSuggestions, HbsBrowserFillReceipt, HbsBrowserLanguagePacksState, HbsBrowserSavedDataReference, HbsBrowserSiteInfo, HbsBrowserTranslationDelta, HbsBrowserTranslationDisplayReceipt, HbsBrowserTranslationEngine, HbsBrowserTranslationRecord, HbsBrowserTranslationSettings, HbsBrowserTranslationState } from './browserUserServices.js'
import type { HbsBrowserCompanionState, HbsBrowserCompanionRequest } from './browserCompanion.js'
export type * from './browserCompanion.js'
export type HbsBrowserPageTarget = { engine: 'companion'; profileId: string; tabId: string } | { engine: 'embedded'; tabId: string } | { engine: 'headless'; sessionId: string; connectionId: string; tabId: string }
export interface HbsBrowserControllerIdentity { sessionId: string; turnId: string; callId: string; rootSessionId?: string; taskId?: string; executionId?: string }
export interface HbsBrowserControlState { phase: 'running' | 'waiting' | 'pausing' | 'paused' | 'human' | 'ended'; owner: HbsBrowserControllerIdentity; revision: number; observationRequired?: boolean }
export interface HbsBrowserPointerState { x: number; y: number; sequence: number; documentRevision: number; action: 'move' | 'click' | 'double_click' }
export interface HbsBrowserPresentationRequest { id: string; sessionId: string; target: HbsBrowserPageTarget; presentation: 'silent' | 'reveal'; follow: boolean; label?: string }
export interface HbsBrowserPresentationReceipt { requestId: string; target: HbsBrowserPageTarget; requestedPresentation: 'silent' | 'reveal'; effectivePresentation: 'silent' | 'reveal'; follow: boolean; reason: 'displayed' | 'registered' | 'deferred_by_user' | 'deferred_background_session' | 'target_unavailable' }
export interface HbsBrowserPageFrame { target: HbsBrowserPageTarget; dataUrl: string; capturedAt: number; width: number; height: number; documentRevision: number; presentation?: HbsBrowserBounds; pointer?: HbsBrowserPointerState }
export type HbsBrowserPageInput = { type: 'click'; x: number; y: number; button?: 'left' | 'middle' | 'right'; clickCount?: 1 | 2 } | { type: 'move'; x: number; y: number } | { type: 'scroll'; deltaX: number; deltaY: number } | { type: 'text'; text: string } | { type: 'key'; key: string } | { type: 'navigate'; url: string } | { type: 'back' | 'forward' | 'reload' }
export interface HbsBrowserBounds { x: number; y: number; width: number; height: number }
export interface HbsBrowserActivity { action: string; status: 'running' | 'completed' | 'pending' | 'unknown' | 'failed'; startedAt: number; completedAt?: number; target?: string; error?: string }
export interface HbsBrowserControlSession { sessionId: string; connectionId?: string; serverId?: string; engine: 'headless'; connected: boolean; control?: HbsBrowserControlState; capabilities?: { live: boolean; input: boolean; handoff: boolean; stablePages?: boolean }; activity: HbsBrowserActivity; tabs: { id: string; title: string; url: string; active: boolean; documentRevision?: number; faviconUrl?: string; privatePage?: boolean }[]; screenshotDataUrl?: string; screenshotAt?: number; screenshotTabId?: string; controlledTabId?: string }
export interface HbsBrowserExternalAuthState {
  provider: 'Google' | 'Apple'
  phase: 'running' | 'synced' | 'no_cookies' | 'error'
  targetHost: string
  importedCookies?: number
  message?: string
  updatedAt: number
}
export interface HbsBrowserTab {
  privatePage?: boolean
  faviconUrl?: string; documentRevision?: number; control?: HbsBrowserControlState; pointer?: HbsBrowserPointerState
  id: string; loading: boolean; zoomFactor: number; sessionId: string | null; workspaceId: string | null; url: string | null; title: string | null
  canGoBack: boolean; canGoForward: boolean; lastError: string | null; updatedAt: number; automation?: HbsBrowserActivity; openerTabId?: string; authReferrerUrl?: string | null
  externalAuth?: HbsBrowserExternalAuthState
}
export interface HbsBrowserState {
  /** Live, host-bound activity references for the bundled assistant. Never persist as authorization. */
  activityPreviews?: HbsBrowserActivityPreview[]
  companion?: HbsBrowserCompanionState
  presentations?: HbsBrowserPresentationRequest[]
  devToolsAvailable?: boolean
  enabled: boolean; tabs: HbsBrowserTab[]; activeTabId: string | null; revision: number; active: boolean; loading: boolean; visible: boolean
  zoomFactor: number; sessionId: string | null; workspaceId: string | null; url: string | null; title: string | null
  canGoBack: boolean; canGoForward: boolean; lastError: string | null; updatedAt: number; controlSessions?: HbsBrowserControlSession[]
}
export interface HbsBrowserActivityPreview {
  id: string
  sessionId: string
  target: HbsBrowserPageTarget
  phase: HbsBrowserControlState['phase']
  title: string
  action?: string
  failure?: string
  documentKey?: string
  canPreview: boolean
  canControl: boolean
}
export type HbsBrowserSearchEngine = 'bing' | 'google' | 'baidu' | 'duckduckgo'
export interface HbsBrowserPreferences {
  searchEngine?: HbsBrowserSearchEngine
  autoFitWidth?: boolean
  retainSession: boolean; openLinksInPanel: boolean; allowedOrigins: string[]; downloadDirectory?: string | null; askBeforeDownload?: boolean
  unavailable?: readonly ('retainSession' | 'openLinksInPanel' | 'allowedOrigins' | 'downloadDirectory' | 'askBeforeDownload' | 'searchEngine' | 'autoFitWidth')[]
}
export interface HbsBrowserDownload {
  id: string; tabId?: string; sessionId?: string | null; path?: string; state: 'in_progress' | 'completed' | 'cancelled' | 'interrupted'
  originalFileName: string; safeFileName: string; mimeType: string | null; fileType: string; sourceUrl: string | null; sourceDomain: string | null
  createdAtMs: number; completedAtMs?: number | null; receivedBytes?: number | null; totalBytes?: number | null; paused?: boolean; canResume?: boolean; error?: string
}
export interface HbsBrowserHistoryEntry { id: string; url: string; title: string; visitedAt: number; sessionId: string | null; workspaceId: string | null }
export type HbsBrowserLibraryRequest =
  | { action: 'list'; includeHistory?: boolean }
  | { action: 'clear-downloads' | 'clear-history' | 'choose-directory' | 'open-directory' }
  | { action: 'remove-history'; id: string }
  | { action: 'download'; id: string; operation: 'pause' | 'resume' | 'cancel' | 'open' | 'show' | 'remove' }
export interface HbsBrowserLibraryState { downloads: HbsBrowserDownload[]; history: HbsBrowserHistoryEntry[]; downloadDirectory: string; issues?: Partial<Record<'downloads' | 'history', string>> }
export interface HbsBrowserDevServer { id: string; name: string; port?: number; terminalId?: string; status?: 'running' | 'exited' }
export interface HbsBrowserSource { readonly kind: 'web'; readonly url: string; readonly title?: string; readonly capturedAt?: number; readonly selector?: string; readonly rect?: Readonly<HbsBrowserBounds> }
export interface HbsBrowserAttachment { readonly type: 'image' | 'file'; readonly name: string; readonly mimeType?: string; readonly content: string; readonly annotationIds?: readonly string[]; readonly storedFile?: { readonly id: string; readonly byteLength: number; readonly sha256: `sha256:${string}` } }
export interface HbsBrowserAnnotationAttachment { id: string; blobId: string; type: 'image' | 'file'; name: string; mimeType?: string; byteLength: number }
export { HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES as HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES } from './annotationAttachments.js'
export type HbsBrowserAnnotationAttachmentTarget = { captureId: string } | { annotationId: string }
export type HbsBrowserAnnotationAttachmentDraft = HbsAnnotationAttachmentDraft
export type HbsBrowserAnnotationAttachmentDraftRequest =
  | { action: 'begin'; tabId: string; target: HbsBrowserAnnotationAttachmentTarget; name: string; mimeType?: string; byteLength: number }
  | { action: 'append'; id: string; offset: number; bytes: ArrayBuffer }
  | { action: 'finish' | 'discard'; id: string }
export interface HbsBrowserReviewElement { tagName: string; role: string; name: string; focusable: boolean }
export interface HbsBrowserCapture {
  id: string; tabId: string; source: HbsBrowserSource; kind: 'element' | 'selection' | 'region' | 'viewport'; text: string
  element?: HbsBrowserReviewElement; screenshot?: HbsBrowserAttachment; pagePreview?: string; pagePreviewSize?: { width: number; height: number }
  previewRect?: HbsBrowserBounds; purpose: 'reference' | 'annotation'
}
export interface HbsBrowserAnnotation {
  id: string; documentPath: string; quote: string; note: string; source: HbsBrowserSource; element?: HbsBrowserReviewElement
  agentMode: 'hint' | 'quote' | 'on-demand'; visibility: 'visible' | 'agent-only'; createdAt: string; updatedAt: string
  attachments?: HbsBrowserAnnotationAttachment[]; replies?: { id: string; note: string; createdAt: string; attachments?: HbsBrowserAnnotationAttachment[] }[]; resolved?: boolean
}
export type HbsBrowserReviewMode = 'browse' | 'inspect' | 'annotate' | 'region'
export interface HbsBrowserReview { tabId: string | null; revision: number; mode: HbsBrowserReviewMode; capture: HbsBrowserCapture | null; annotations: HbsBrowserAnnotation[]; selectedAnnotationId: string | null; error: string | null }
export type HbsBrowserAnnotationMutation =
  | { action: 'create'; captureId: string; note: string; attachments?: HbsBrowserAttachment[]; attachmentDraftIds?: string[] }
  | { action: 'update'; annotationId: string; note: string; attachments?: HbsBrowserAttachment[]; attachmentDraftIds?: string[]; removeAttachmentIds?: string[] }
  | { action: 'reply'; annotationId: string; note: string; attachments?: HbsBrowserAttachment[]; attachmentDraftIds?: string[] }
  | { action: 'resolve'; annotationId: string; resolved: boolean }
  | { action: 'delete'; annotationId: string }
export interface HbsBrowserReferences {
  quotes: { text: string; sourceLabel: string; source: HbsBrowserSource; annotation?: { id: string; note: string } }[]
  attachments: HbsBrowserAttachment[]
  attachmentIssues?: string[]
}
export interface HbsBrowserImportSourceSummary {
  id: string
  browser: 'chrome' | 'edge'
  name: string
  history: boolean
  requiresElevationForAppBound?: boolean
}
type ImportStatus = 'ready' | 'locked' | 'missing' | 'unreadable'
interface ImportCounts { status: ImportStatus; importable: number; appBound: number }
export interface HbsBrowserImportInspectionSummary {
  passwords: ImportCounts
  cookies: ImportCounts
  history: { status: ImportStatus; records: number }
}
export interface HbsBrowserExternalAuthResult {
  status: 'synced' | 'no_cookies' | 'cancelled'
  targetHost: string
  returnUrl: string
  importedCookies: number
  skippedCookies: number
  browser: 'chrome' | 'edge'
}
export interface HbsBrowserMethods {
  companion: { input: HbsBrowserCompanionRequest; output: HbsBrowserCompanionState }
  inspectImportSources: { input: { sourceId?: string }; output: { sources: HbsBrowserImportSourceSummary[]; inspection?: HbsBrowserImportInspectionSummary } }
  activateContextMenuItem: { input: { tabId: string; itemId: string }; output: null }
  extensions: { input: HbsBrowserExtensionsRequest; output: HbsBrowserExtensionsState }
  getSiteInfo: { input: { target: HbsBrowserPageTarget }; output: HbsBrowserSiteInfo }
  getAutofillSuggestions: { input: { target: HbsBrowserPageTarget }; output: HbsBrowserAutofillSuggestions }
  fillAutofill: { input: { target: HbsBrowserPageTarget; documentRevision: number; reference: HbsBrowserSavedDataReference; formId: string; allowRelatedOrigin?: boolean; addressMode?: 'billing' | 'shipping'; addressFormId?: string; billingAddressId?: string; shippingAddressId?: string; sameShipping?: boolean }; output: HbsBrowserFillReceipt }
  offerAutofillSave: { input: { target: HbsBrowserPageTarget; kind: 'account' | 'card' | 'address'; formId?: string }; output: null }
  finishPrivatePage: { input: { target: HbsBrowserPageTarget }; output: null }
  getTranslationRecord: { input: { id: string }; output: HbsBrowserTranslationRecord | null }
  prepareTranslation: { input: { target: HbsBrowserPageTarget; sourceLanguage: string }; output: null }
  applyTranslationDelta: { input: { target: HbsBrowserPageTarget; id: string; documentRevision: number; paragraphIds: string[] }; output: HbsBrowserTranslationDisplayReceipt | null }
  watchTranslation: { input: { target: HbsBrowserPageTarget; id: string; documentRevision: number }; output: boolean }
  getTranslations: { input: Record<string, never>; output: HbsBrowserTranslationState }
  getTranslationOptions: { input: Record<string, never>; output: { providers: { id: string; label: string; model: string }[]; skills: { id: string; name: string }[] } }
  getLanguagePacks: { input: Record<string, never>; output: HbsBrowserLanguagePacksState }
  setTranslationSettings: { input: HbsBrowserTranslationSettings; output: HbsBrowserTranslationSettings }
  translatePage: { input: { target: HbsBrowserPageTarget; language?: string; instructions?: string; previousId?: string; engineOverride?: HbsBrowserTranslationEngine }; output: HbsBrowserTranslationRecord }
  showTranslation: { input: { target: HbsBrowserPageTarget; id: string | null }; output: HbsBrowserTranslationDisplayReceipt | null }
  cancelTranslation: { input: { id: string }; output: null }
  editTranslation: { input: { id: string; paragraphId: string; text: string }; output: null }
  removeTranslation: { input: { id: string }; output: null }
  getState: { input: Record<string, never>; output: HbsBrowserState }
  open: { input: { ownerSessionId?: string | null; tabId?: string; url: string; bounds?: HbsBrowserBounds | null }; output: HbsBrowserState }
  search: { input: { ownerSessionId?: string | null; tabId?: string; query: string; engine?: HbsBrowserSearchEngine; bounds?: HbsBrowserBounds | null }; output: HbsBrowserState }
  createTab: { input: { ownerSessionId?: string | null; url?: string; bounds?: HbsBrowserBounds | null }; output: HbsBrowserState }
  selectTab: { input: { tabId: string }; output: HbsBrowserState }
  close: { input: { tabId?: string }; output: HbsBrowserState }
  back: { input: { tabId?: string }; output: HbsBrowserState }
  forward: { input: { tabId?: string }; output: HbsBrowserState }
  reload: { input: { tabId?: string }; output: HbsBrowserState }
  openExternal: { input: { tabId: string; preferAuthReferrer?: boolean }; output: null }
  externalAuthHandoff: { input: { tabId: string }; output: HbsBrowserExternalAuthResult }
  openDevTools: { input: { tabId?: string; x?: number; y?: number; useContextPoint?: boolean; mode?: 'detach' | 'right' | 'bottom' }; output: null }
  openPageExternal: { input: { target: HbsBrowserPageTarget }; output: null }
  savePageScreenshot: { input: { target: HbsBrowserPageTarget }; output: { path: string } | null }
  setBounds: { input: { bounds: HbsBrowserBounds | null; tabId?: string }; output: HbsBrowserState }
  settlePresentation: { input: { requestId: string; reason: HbsBrowserPresentationReceipt['reason'] }; output: null }
  controlPage: { input: { target: HbsBrowserPageTarget; action: 'pause' | 'takeover' | 'resume' | 'finish' | 'close' }; output: HbsBrowserState }
  getPageFrame: { input: { target: HbsBrowserPageTarget }; output: HbsBrowserPageFrame | null }
  getActivityFrame: { input: { id: string }; output: HbsBrowserPageFrame | null }
  controlActivity: { input: { id: string; action: 'open' | 'pause' | 'takeover' | 'resume' }; output: HbsBrowserState }
  sendPageInput: { input: { target: HbsBrowserPageTarget; documentRevision: number; input: HbsBrowserPageInput }; output: null }
  getPreferences: { input: Record<string, never>; output: HbsBrowserPreferences }
  setPreferences: { input: Partial<Omit<HbsBrowserPreferences, 'downloadDirectory' | 'unavailable'>>; output: HbsBrowserPreferences }
  setViewport: { input: { tabId: string; width?: number; height?: number; mobile?: boolean }; output: null }
  openLocalFile: { input: { tabId?: string }; output: HbsBrowserState | null }
  saveScreenshot: { input: { tabId?: string }; output: { path: string } | null }
  clearBrowsingData: { input: Record<string, never>; output: null }
  library: { input: HbsBrowserLibraryRequest; output: HbsBrowserLibraryState }
  captureSnapshot: { input: { tabId?: string; includeScreenshot?: boolean }; output: { url: string | null; title: string | null; capturedAt: number; text: string; screenshotDataUrl?: string | null } }
  getReview: { input: { tabId?: string }; output: HbsBrowserReview }
  setReviewMode: { input: { tabId: string; mode: HbsBrowserReviewMode }; output: HbsBrowserReview }
  captureReview: { input: { tabId: string; kind: 'selection' | 'viewport' }; output: HbsBrowserReview }
  captureContextMenu: { input: { tabId: string; purpose: 'reference' | 'annotation' }; output: HbsBrowserReview }
  mutateAnnotation: { input: { tabId: string; mutation: HbsBrowserAnnotationMutation }; output: HbsBrowserReview }
  pickAnnotationAttachments: { input: { tabId: string; target: HbsBrowserAnnotationAttachmentTarget }; output: { drafts: HbsBrowserAnnotationAttachmentDraft[]; issues: string[] } }
  annotationAttachmentDraft: { input: HbsBrowserAnnotationAttachmentDraftRequest; output: HbsBrowserAnnotationAttachmentDraft | null }
  readAnnotationAttachment: { input: { tabId: string; annotationId: string; attachmentId: string }; output: HbsBrowserAttachment }
  saveAnnotationAttachment: { input: { tabId: string; annotationId: string; attachmentId: string }; output: { path: string } | null }
  resolveReferences: { input: { tabId: string; captureId?: string; annotationIds?: string[] }; output: HbsBrowserReferences }
  listDevServers: { input: Record<string, never>; output: HbsBrowserDevServer[] }
  startDevServer: { input: { id: string }; output: { terminalId: string } }
  readDevServerOutput: { input: { id: string; offset: number }; output: import('./terminal.js').HbsTerminalOutput }
}
export type HbsBrowserMethod = keyof HbsBrowserMethods
export type HbsBrowserRequest = { [M in HbsBrowserMethod]: { method: M; input: HbsBrowserMethods[M]['input'] } }[HbsBrowserMethod]
export type HbsBrowserEvent =
  | { type: 'state'; value: HbsBrowserState }
  | { type: 'review'; value: HbsBrowserReview }
  | { type: 'development'; value: import('./terminal.js').HbsTerminalState }
  | ({ type: 'translation-delta' } & HbsBrowserTranslationDelta)
  | { type: 'translations' | 'language-packs' | 'saved-data' | 'library' | 'extensions' }
  | { type: 'forms'; tabId: string }
  | { type: 'autofill-anchor'; tabId: string; formId: string; kind: 'account' | 'card' | 'address'; fieldName: string; empty: boolean; isNewPassword?: boolean; explicit?: boolean; rect: HbsBrowserBounds }
  | { type: 'context-menu'; tabId: string; x: number; y: number; selection: boolean; extensionItems?: import('./browserExtensions.js').HbsBrowserExtensionContextMenuItem[] }
export interface HbsBrowserClient {
  request<M extends HbsBrowserMethod>(method: M, input: HbsBrowserMethods[M]['input']): Promise<HbsBrowserMethods[M]['output']>
  subscribe(listener: (event: HbsBrowserEvent) => void): () => void
}
