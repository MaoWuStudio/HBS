// SPDX-License-Identifier: MPL-2.0
export interface BrowserWorkbenchBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserWorkbenchState {
  companion?: import('@hongbaoshu/frontend-api/plugin').HbsBrowserCompanionState
  presentations?: import('./browserPresentation').BrowserPresentationRequest[]
  controlSessions?: import('./browserControlActivity').BrowserControlSessionActivity[]
  enabled: boolean
  devToolsAvailable?: boolean
  tabs: BrowserWorkbenchTabState[]
  activeTabId: string | null
  /** Monotonic Host revision, including background-tab updates. */
  revision: number
  active: boolean
  loading: boolean
  visible: boolean
  zoomFactor: number
  sessionId: string | null
  workspaceId: string | null
  url: string | null
  title: string | null
  canGoBack: boolean
  canGoForward: boolean
  lastError: string | null
  updatedAt: number
}

export interface BrowserWorkbenchExternalAuthState {
  provider: 'Google' | 'Apple'
  phase: 'running' | 'synced' | 'no_cookies' | 'error'
  targetHost: string
  importedCookies?: number
  message?: string
  updatedAt: number
}

export interface BrowserWorkbenchTabState {
  privatePage?: boolean
  faviconUrl?: string
  documentRevision?: number
  control?: import('./browserPresentation').BrowserControlState
  pointer?: import('./browserPresentation').BrowserPointerState
  automation?: import('./browserControlPlugin').BrowserControlActivity
  openerTabId?: string
  authReferrerUrl?: string | null
  externalAuth?: BrowserWorkbenchExternalAuthState
  id: string
  loading: boolean
  zoomFactor: number
  sessionId: string | null
  workspaceId: string | null
  url: string | null
  title: string | null
  canGoBack: boolean
  canGoForward: boolean
  lastError: string | null
  updatedAt: number
}

export interface BrowserWorkbenchTabRequest {
  tabId: string
}

export interface BrowserWorkbenchOpenDevToolsRequest {
  tabId?: string
  x?: number
  y?: number
  useContextPoint?: boolean
  mode?: 'detach' | 'right' | 'bottom'
}

export interface BrowserWorkbenchCreateTabRequest {
  url?: string
  sessionId?: string | null
  workspaceId?: string | null
  bounds?: BrowserWorkbenchBounds | null
}

export interface BrowserWorkbenchOpenRequest {
  tabId?: string
  annotationId?: string
  url: string
  sessionId?: string | null
  workspaceId?: string | null
  bounds?: BrowserWorkbenchBounds | null
}

export type BrowserWorkbenchSearchEngine = 'bing' | 'google' | 'baidu' | 'duckduckgo'
export function isBrowserWorkbenchSearchEngine(value: unknown): value is BrowserWorkbenchSearchEngine {
  return value === 'bing' || value === 'google' || value === 'baidu' || value === 'duckduckgo'
}

export interface BrowserWorkbenchSearchRequest {
  tabId?: string
  query: string
  engine?: BrowserWorkbenchSearchEngine
  sessionId?: string | null
  workspaceId?: string | null
  bounds?: BrowserWorkbenchBounds | null
}

export interface BrowserWorkbenchBoundsRequest {
  bounds: BrowserWorkbenchBounds | null
}

export interface BrowserWorkbenchZoomRequest {
  tabId?: string
  zoomFactor: number
}

export interface BrowserWorkbenchSnapshotRequest {
  tabId?: string
  includeScreenshot?: boolean
  storeScreenshot?: boolean
  returnScreenshotDataUrl?: boolean
}

export interface BrowserWorkbenchScreenshotArtifact {
  ref: string
  relativePath: string
  mimeType: 'image/png'
  byteLength: number
  contentHash: string
  createdAtMs: number
  sourceUrl: string | null
}

export interface BrowserWorkbenchSnapshot {
  url: string | null
  title: string | null
  capturedAt: number
  text: string
  screenshotDataUrl?: string | null
  screenshotRef?: string | null
  screenshotArtifact?: BrowserWorkbenchScreenshotArtifact | null
}

export interface BrowserWorkbenchObserveRequest {
  tabId?: string
  maxElements?: number
  includeHidden?: boolean
}

export interface BrowserWorkbenchElementRect {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserWorkbenchObserveViewport {
  width: number
  height: number
}

export interface BrowserWorkbenchObserveElement {
  id: string
  index: number
  role: string
  tagName: string
  name: string
  text: string
  href: string | null
  inputType: string | null
  disabled: boolean
  checked?: boolean
  selected?: boolean
  visible: boolean
  valueState: 'empty' | 'filled_redacted'
  rect: BrowserWorkbenchElementRect | null
  riskFlags: string[]
  stableKey: string
}

export interface BrowserWorkbenchRedactionFinding {
  kind: string
  count: number
  key?: string
}

export interface BrowserWorkbenchRedactionReport {
  status: 'none' | 'redacted' | 'failed'
  findings: BrowserWorkbenchRedactionFinding[]
}

export interface BrowserWorkbenchObserveResult {
  url: string | null
  title: string | null
  capturedAt: number
  viewport: BrowserWorkbenchObserveViewport
  scroll: {
    x: number
    y: number
  }
  elements: BrowserWorkbenchObserveElement[]
  redaction: BrowserWorkbenchRedactionReport
}

export type BrowserWorkbenchPrimitiveAction =
  | 'upload'
  | 'handle_dialog'
  | 'snapshot'
  | 'screenshot'
  | 'record_start'
  | 'record_checkpoint'
  | 'record_stop'
  | 'record_clip'
  | 'double_click'
  | 'wait'
  | 'scroll'
  | 'find_text'
  | 'focus'
  | 'hover'
  | 'click'
  | 'type'
  | 'clear'
  | 'select'
  | 'checkbox'
  | 'send_keys'
  | 'dropdown_options'

export interface BrowserWorkbenchActionTarget {
  index: number
  stableKey?: string | null
  role?: string | null
  tagName?: string | null
  name?: string | null
  text?: string | null
  href?: string | null
  inputType?: string | null
  riskFlags?: string[]
}

export interface BrowserWorkbenchScrollOptions {
  mode?: 'by' | 'to'
  x?: number
  y?: number
}

export interface BrowserRecordingOptions {
  durationMs?: number
  maxDurationMs?: number
  quality?: 'low' | 'medium' | 'high'
  audio?: 'none' | 'tab'
  muteOutput?: boolean
}

export type BrowserRecordingResult = { status: 'recording'; maxDurationMs: number } | {
  status: 'completed'
  attachmentId: string
  attachmentUri: string
  name: string
  mimeType: string
  byteLength: number
  sha256: string
  durationMs: number
  width: number
  height: number
  fps: number
  hasAudio: boolean
  audioCapture: 'captured' | 'silent_stripped' | 'disabled' | 'unavailable'
  recordingActive?: boolean
  segmentIndex?: number
  autoFinalized?: boolean
}

export interface BrowserWorkbenchActionRequest extends BrowserRecordingOptions {
  /** Automation never resolves the UI's active tab implicitly. */
  tabId?: string
  locator?: BrowserWorkbenchLocator
  postSnapshot?: BrowserWorkbenchLocator
  timeoutMs?: number
  /** Bytes already supplied by the user or admitted by the Host filesystem boundary. */
  files?: BrowserWorkbenchUploadFile[]
  accept?: boolean
  promptText?: string
  action: BrowserWorkbenchPrimitiveAction
  target?: BrowserWorkbenchActionTarget | null
  text?: string
  value?: string
  keys?: string
  checked?: boolean
  replace?: boolean
  scroll?: BrowserWorkbenchScrollOptions
  waitMs?: number
}

export interface BrowserWorkbenchUploadFile {
  name: string
  mimeType: string
  content: string
}

export interface BrowserWorkbenchInteraction {
  dialog?: { type: string; message: string; defaultValue: string }
  fileChooser?: { multiple: boolean }
}

export type BrowserWorkbenchLocator = (
  | { role: string; name?: string; exact?: boolean }
  | { label: string; exact?: boolean }
  | { text: string; exact?: boolean }
  | { selector: string }
) & { frames?: string[] }

export interface BrowserWorkbenchDropdownOption {
  index: number
  text: string
  value: string
  selected: boolean
  disabled: boolean
}

export interface BrowserWorkbenchRenderedContent {
  /** Finite fade-ins whose text is included before their visual transition settles. */
  pendingVisualTransitions: number
  format: 'markdown'
  text: string
  unlabeledGraphics: number
  layoutDependent: boolean
  observation: import('../tools/webObservation').WebObservation
}

export interface BrowserWorkbenchActionFeedbackTarget {
  tagName: string
  role: string | null
  text: string
  states: Record<string, string>
  appearance: { color: string; backgroundColor: string; fontWeight: string }
  connected: boolean
}

export interface BrowserWorkbenchActionResult {
  recording?: BrowserRecordingResult
  tabId?: string
  documentRevision?: number
  /** An interrupted action may already have affected the page and must not be replayed. */
  outcome?: 'completed' | 'not-started' | 'unknown' | 'pending'
  interaction?: BrowserWorkbenchInteraction
  uploadedFiles?: { name: string; mimeType: string; byteLength: number }[]
  snapshot?: string
  /** Readable semantics from the same rendered document; snapshot remains the locator surface. */
  content?: BrowserWorkbenchRenderedContent
  /** Optional same-document observation, independent of the completed action. */
  postSnapshot?: { snapshot: string; content: BrowserWorkbenchRenderedContent } | { reasonCode: string }
  /** A PDF viewer is present in the current document. */
  documentType?: 'pdf'
  /** A completed input is not proof of the user's intended effect. No action is replayed. */
  feedback?: {
    before: { url: string; target: BrowserWorkbenchActionFeedbackTarget | null }
    after?: { url: string; target: BrowserWorkbenchActionFeedbackTarget | null }
    status: 'observed' | 'unavailable'
    targetChanged?: boolean
    pageTextChanged?: boolean
    reason?: 'interaction_pending' | 'observation_failed'
  }
  screenshotDataUrl?: string
  ok: boolean
  action: BrowserWorkbenchPrimitiveAction
  executed: boolean
  reasonCode?: string
  currentUrl: string | null
  target?: BrowserWorkbenchActionTarget | null
  error?: string | null
  /** Read-only suggestions, never an authorization to act on a different match. */
  locatorDiagnostics?: {
    matchedBy?: 'role' | 'label' | 'text'
    candidateCount: number
    candidates: string[]
    truncated: boolean
  }
  waitMs?: number
  foundText?: boolean
  options?: BrowserWorkbenchDropdownOption[]
  scroll?: {
    x: number
    y: number
    before?: { x: number; y: number }
    max?: { x: number; y: number }
    moved?: boolean
    target?: { kind: 'document' | 'element'; tagName: string; id?: string }
  }
}

export interface BrowserWorkbenchDownloadEntry {
  tabId?: string
  path?: string
  canResume?: boolean
  paused?: boolean
  error?: string
  id: string
  state: 'in_progress' | 'completed' | 'cancelled' | 'interrupted'
  createdAtMs: number
  completedAtMs?: number | null
  sessionId?: string | null
  originalFileName: string
  safeFileName: string
  mimeType: string | null
  fileType: string
  sourceUrl: string | null
  sourceDomain: string | null
  receivedBytes?: number | null
  totalBytes?: number | null
}

export interface BrowserWorkbenchDownloadListRequest {
  tabId?: string
  limit?: number
}

export interface BrowserWorkbenchDownloadListResult {
  downloads: BrowserWorkbenchDownloadEntry[]
  updatedAt: number
}
