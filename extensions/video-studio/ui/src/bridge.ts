// SPDX-License-Identifier: MPL-2.0
import { applyVideoStudioEnvironmentLanguage, t } from './i18n.ts'
import type {
  CreatorDraftProposalInput,
  HbsAssistantExtensionDecision,
  HbsAssistantWorkProposal,
  HbsBrowserEvent,
  HbsBrowserMethods,
  HbsBrowserRequest,
  HbsExtensionAgentEvent,
  HbsMediaPreviewEditImageRequest,
  HbsMediaPreviewEditImageResult,
  HbsMediaPreviewEvent,
  HbsMediaPreviewOpenRequest,
  HbsMediaPreviewOpenResult,
  HbsMediaTimeRangeQuote,
  HbsModalityCapabilitiesSnapshot,
  HbsModalityImageRequest,
  HbsModalityImageResult,
  HbsModalityLiveEvent,
  HbsModalitySttRequest,
  HbsModalitySttResult,
  HbsModalityTtsRequest,
  HbsModalityTtsResult,
  HbsModalityVideoRequest,
  HbsModalityVideoResult,
  HbsPluginDraftReferenceReceipt,
  HbsPluginFileLease,
  HbsPluginGrantedCapabilities,
  HbsPluginMediaReceipt,
  HbsPluginModalityKind,
  HbsPluginWorkbenchAction,
  HbsPluginWorkbenchContext,
  HbsWorkspaceSlotProjectItem,
  HbsWorkspaceSlotsAction,
  HbsWorkspaceSlotsSnapshot,
  ImportFileLeaseToSlotInput,
  PickMediaFilesOptions,
  ResolveSlotAssetUrlInput,
  VideoEngineTool,
  VideoStudioChangedEvent,
  VideoTimeRangeQuote,
  VideoUiEnvironment,
} from './types'

const VIDEO_STUDIO_SLOT_ID = 'video.studio'
const VIDEO_ENGINE_SERVER = 'video-engine'

function getDefaultMediaFilters(): ReadonlyArray<{ readonly name: string; readonly extensions: readonly string[] }> {
  return [
    {
      name: t('视频与音频素材'),
      extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v', 'wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg'],
    },
    {
      name: t('图片素材'),
      extensions: ['png', 'jpg', 'jpeg', 'webp'],
    },
  ]
}

interface PendingCall {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

export interface VideoStudioBridgeHandlers {
  readonly onReady: () => void
  readonly onRouteContext: (queryParams: Record<string, string>, active: boolean) => void
  readonly onChanged: (event: VideoStudioChangedEvent) => void
  readonly onEnvironmentChanged?: (environment: VideoUiEnvironment) => void
  readonly onWorkspaceSlotsChanged?: (snapshot: HbsWorkspaceSlotsSnapshot) => void
  readonly onFileLeasesDropped?: (leases: HbsPluginFileLease[]) => void
  readonly onFileLeaseDropEnd?: () => void
  readonly onMediaPreviewEvent?: (event: HbsMediaPreviewEvent) => void
  readonly onModalityEvent?: (event: HbsModalityLiveEvent) => void
  readonly onBrowserEvent?: (event: HbsBrowserEvent) => void
  readonly onActionProposalDecision?: (decision: HbsAssistantExtensionDecision) => void
  readonly onAgentEvent?: (event: HbsExtensionAgentEvent) => void
  readonly onError: (message: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const raw = record[key]
  return typeof raw === 'string' ? raw : undefined
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readStringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const result: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') result[key] = item
  }
  return result
}

function narrowFileLease(raw: unknown): HbsPluginFileLease | null {
  if (!isRecord(raw)) return null
  const leaseId = readOptionalString(raw, 'leaseId')
  const name = readOptionalString(raw, 'name')
  const size = readFiniteNumber(raw.size)
  const mtimeMs = readFiniteNumber(raw.mtimeMs)
  const mimeType = readOptionalString(raw, 'mimeType')
  const streamUrl = readOptionalString(raw, 'streamUrl')
  if (!leaseId || !name || size === undefined || mtimeMs === undefined || !mimeType || !streamUrl) {
    return null
  }
  return { leaseId, name, size, mtimeMs, mimeType, streamUrl }
}

function narrowFileLeases(raw: unknown): HbsPluginFileLease[] {
  if (!Array.isArray(raw)) return []
  const leases: HbsPluginFileLease[] = []
  for (const item of raw) {
    const lease = narrowFileLease(item)
    if (lease) leases.push(lease)
  }
  return leases
}

function narrowWorkspaceSlotItem(raw: unknown): HbsWorkspaceSlotProjectItem | null {
  if (!isRecord(raw)) return null
  const id = readOptionalString(raw, 'id')
  const name = readOptionalString(raw, 'name')
  const rootCount = readFiniteNumber(raw.rootCount)
  const primaryPathLabel = readOptionalString(raw, 'primaryPathLabel')
  const pathSummary = readOptionalString(raw, 'pathSummary')
  if (
    !id
    || !name
    || rootCount === undefined
    || primaryPathLabel === undefined
    || pathSummary === undefined
    || typeof raw.available !== 'boolean'
    || typeof raw.pinned !== 'boolean'
  ) {
    return null
  }
  return {
    id,
    name,
    rootCount,
    primaryPathLabel,
    pathSummary,
    available: raw.available,
    pinned: raw.pinned,
  }
}

function narrowWorkspaceSlotsSnapshot(raw: unknown): HbsWorkspaceSlotsSnapshot | null {
  if (!isRecord(raw)) return null
  const slotId = readOptionalString(raw, 'slotId')
  if (!slotId || !Array.isArray(raw.items) || typeof raw.panelOpen !== 'boolean') return null
  const activeProjectId = raw.activeProjectId === null
    ? null
    : readOptionalString(raw, 'activeProjectId')
  if (activeProjectId === undefined) return null
  const items: HbsWorkspaceSlotProjectItem[] = []
  for (const entry of raw.items) {
    const item = narrowWorkspaceSlotItem(entry)
    if (item) items.push(item)
  }
  return { slotId, activeProjectId, panelOpen: raw.panelOpen, items }
}

function narrowTimeRange(raw: unknown): HbsMediaTimeRangeQuote | undefined {
  if (!isRecord(raw)) return undefined
  const startSec = readFiniteNumber(raw.startSec)
  if (startSec === undefined || startSec < 0) return undefined
  const endSec = readFiniteNumber(raw.endSec)
  const label = readOptionalString(raw, 'label')
  return {
    startSec,
    ...(endSec !== undefined && endSec >= startSec ? { endSec } : {}),
    ...(label ? { label } : {}),
  }
}

function narrowMediaPreviewEvent(raw: unknown): HbsMediaPreviewEvent | null {
  if (!isRecord(raw)) return null
  const type = readOptionalString(raw, 'type')
  const sessionId = readOptionalString(raw, 'sessionId')
  if (!type || !sessionId) return null
  if (type === 'closed') return { type: 'closed', sessionId }
  const itemId = readOptionalString(raw, 'itemId')
  if (!itemId) return null
  if (type === 'remove') return { type: 'remove', sessionId, itemId }
  if (type === 'quote') {
    const timeRange = narrowTimeRange(raw.timeRange)
    return {
      type: 'quote',
      sessionId,
      itemId,
      ...(timeRange ? { timeRange } : {}),
    }
  }
  if (
    type === 'annotated'
    && typeof raw.mimeType === 'string'
    && typeof raw.base64 === 'string'
    && typeof raw.byteLength === 'number'
    && typeof raw.width === 'number'
    && typeof raw.height === 'number'
    && typeof raw.annotated === 'boolean'
  ) {
    return raw as unknown as HbsMediaPreviewEvent
  }
  return null
}

function narrowCapabilities(raw: unknown): HbsPluginGrantedCapabilities {
  if (!isRecord(raw)) return {}
  return raw as HbsPluginGrantedCapabilities
}

function narrowWorkbenchContext(raw: unknown): HbsPluginWorkbenchContext | null {
  if (!isRecord(raw)) return null
  const sessionId = raw.sessionId === null ? null : readOptionalString(raw, 'sessionId')
  const workspaceId = raw.workspaceId === null ? null : readOptionalString(raw, 'workspaceId')
  const workspacePath = raw.workspacePath === null ? null : readOptionalString(raw, 'workspacePath')
  if (sessionId === undefined || workspaceId === undefined || workspacePath === undefined) return null
  return { sessionId, workspaceId, workspacePath }
}

function formatClock(seconds: number): string {
  const clamped = Math.max(0, seconds)
  const totalMillis = Math.round(clamped * 1000)
  const hours = Math.floor(totalMillis / 3_600_000)
  const minutes = Math.floor((totalMillis % 3_600_000) / 60_000)
  const secs = Math.floor((totalMillis % 60_000) / 1000)
  const tenths = Math.floor((totalMillis % 1000) / 100)
  const mm = String(minutes).padStart(2, '0')
  const ss = String(secs).padStart(2, '0')
  const base = hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`
  return tenths > 0 ? `${base}.${tenths}` : base
}

export function formatTimeRangeQuoteText(quote: VideoTimeRangeQuote): string {
  if (!Number.isFinite(quote.startSec) || quote.startSec < 0) {
    throw new Error(t('时间区间起点无效。'))
  }
  const hasEnd = quote.endSec !== undefined
  if (hasEnd && (!Number.isFinite(quote.endSec) || quote.endSec < quote.startSec)) {
    throw new Error(t('时间区间终点不能早于起点。'))
  }
  const rangeText = hasEnd
    ? `${formatClock(quote.startSec)}–${formatClock(quote.endSec!)}`
    : formatClock(quote.startSec)
  const segments = [quote.assetLabel?.trim(), rangeText, quote.label?.trim()].filter(
    (part): part is string => Boolean(part),
  )
  const header = `[${segments.join(' · ')}]`
  const details = [
    quote.assetPath?.trim() ? t('素材：{{path}}', { path: quote.assetPath.trim() }) : '',
    quote.note?.trim() ?? '',
  ].filter(Boolean)
  return details.length > 0 ? `${header} ${details.join(' · ')}` : header
}

export class VideoStudioBridge {
  private serial = 0
  private readonly pending = new Map<string, PendingCall>()
  private readonly lastRevisionByScope = new Map<string, number>()
  private lastTheme = 'light'
  private lastLanguage = 'zh-CN'
  private lastLanguageMessagesJson = ''
  private lastTokens: Readonly<Record<string, string>> = {}
  private lastTokensJson = ''
  private capabilities: HbsPluginGrantedCapabilities = {}
  private workspaceId: string | undefined
  private workspaceName: string | undefined
  private workbenchContext: HbsPluginWorkbenchContext | null = null
  private readonly handlers: VideoStudioBridgeHandlers
  private readonly onWindowMessage: (event: MessageEvent<unknown>) => void
  ready = false
  active = true

  constructor(handlers: VideoStudioBridgeHandlers) {
    this.handlers = handlers
    this.onWindowMessage = (event: MessageEvent<unknown>) => {
      this.handleMessage(event)
    }
    window.addEventListener('message', this.onWindowMessage)
  }

  destroy(): void {
    window.removeEventListener('message', this.onWindowMessage)
    const error = new Error(t('视频工作坊宿主桥已释放。'))
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }

  getCapabilities(): HbsPluginGrantedCapabilities {
    return this.capabilities
  }

  getEnvironment(): VideoUiEnvironment {
    return {
      theme: this.lastTheme,
      language: this.lastLanguage,
      tokens: this.lastTokens,
    }
  }

  getWorkbenchContext(): Readonly<{
    workspaceId?: string
    workspaceName?: string
    workbenchContext: HbsPluginWorkbenchContext | null
  }> {
    return {
      workspaceId: this.workspaceId,
      workspaceName: this.workspaceName,
      workbenchContext: this.workbenchContext,
    }
  }

  hasPluginService(): boolean {
    return Boolean(this.capabilities.pluginServiceV1)
  }

  hasFileLeases(): boolean {
    return Boolean(this.capabilities.fileLeasesV1)
  }

  hasWorkspaceSlots(): boolean {
    return Boolean(this.capabilities.workspaceSlotsV1)
  }

  hasConversationDrafts(): boolean {
    return Boolean(this.capabilities.conversationDraftsV1)
  }

  hasMediaPreview(): boolean {
    return Boolean(this.capabilities.mediaPreviewV1)
  }

  hasBrowser(): boolean {
    return Boolean(this.capabilities.browserV1)
  }

  hasActionProposals(): boolean {
    return Boolean(this.capabilities.actionProposalsV1)
  }

  hasModality(kind?: HbsPluginModalityKind): boolean {
    const granted = this.capabilities.modalityV1
    if (!Array.isArray(granted) || granted.length === 0) return false
    return kind ? granted.includes(kind) : true
  }

  request<T = unknown>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const requestId = String(++this.serial)
      this.pending.set(requestId, {
        resolve: value => resolve(value as T),
        reject,
      })
      parent.postMessage({ channel: 'hbs:app', type, requestId, ...fields }, '*')
    })
  }

  async callVideoEngine<T = unknown>(
    tool: VideoEngineTool,
    action: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const reply = await this.request<unknown>('plugin-service:call', {
      server: VIDEO_ENGINE_SERVER,
      tool,
      args: { action, ...args },
    })
    if (!isRecord(reply) || !isRecord(reply.structuredContent)) {
      throw new Error(t('视频引擎返回了无效回执。'))
    }
    const envelope = reply.structuredContent
    if (envelope.ok !== true) {
      const errorRecord = isRecord(envelope.error) ? envelope.error : null
      const message = errorRecord ? readOptionalString(errorRecord, 'message') : undefined
      throw new Error(message ?? t('视频引擎请求失败。'))
    }
    return envelope.value as T
  }

  storePluginMedia(input: {
    readonly name: string
    readonly mimeType: string
    readonly base64: string
  }): Promise<HbsPluginMediaReceipt> {
    return this.request<HbsPluginMediaReceipt>('plugin-service:store-media', {
      name: input.name,
      mimeType: input.mimeType,
      base64: input.base64,
    })
  }

  async pickMediaFiles(options: PickMediaFilesOptions = {}): Promise<HbsPluginFileLease[]> {
    const raw = await this.request<unknown>('file-leases:pick', {
      filters: (options.filters ?? getDefaultMediaFilters()).map(filter => ({
        name: filter.name,
        extensions: [...filter.extensions],
      })),
      multiSelections: options.multiSelections ?? true,
    })
    return narrowFileLeases(raw)
  }

  async listFileLeases(): Promise<HbsPluginFileLease[]> {
    const raw = await this.request<unknown>('file-leases:list')
    return narrowFileLeases(raw)
  }

  async revokeFileLease(leaseId: string): Promise<void> {
    await this.request('file-leases:revoke', { leaseId })
  }

  setFileLeaseDropTarget(active: boolean): void {
    parent.postMessage({ type: 'file-leases:drop-target', active }, '*')
  }

  async importFileLeaseToSlot(input: ImportFileLeaseToSlotInput): Promise<void> {
    await this.workspaceSlots({
      type: 'import-file-lease',
      leaseId: input.leaseId,
      id: input.id,
      relativePath: input.relativePath,
      ...(input.rootIndex !== undefined ? { rootIndex: input.rootIndex } : {}),
      slotId: input.slotId ?? VIDEO_STUDIO_SLOT_ID,
      ...(input.createParents !== undefined ? { createParents: input.createParents } : {}),
    })
  }

  async resolveSlotAssetUrl(input: ResolveSlotAssetUrlInput): Promise<string> {
    const raw = await this.workspaceSlots<unknown>({
      type: 'resolve-asset-url',
      id: input.id,
      relativePath: input.relativePath,
      ...(input.rootIndex !== undefined ? { rootIndex: input.rootIndex } : {}),
      slotId: input.slotId ?? VIDEO_STUDIO_SLOT_ID,
    })
    if (typeof raw !== 'string' || !raw) {
      throw new Error(t('宿主未返回有效的槽位资源 URL。'))
    }
    return raw
  }

  workspaceSlots<T = HbsWorkspaceSlotsSnapshot>(action: HbsWorkspaceSlotsAction): Promise<T> {
    const withSlot: HbsWorkspaceSlotsAction = action.slotId
      ? action
      : { ...action, slotId: VIDEO_STUDIO_SLOT_ID }
    return this.request<T>('workspace-slots:request', { action: withSlot })
  }

  getModalityCapabilities(): Promise<HbsModalityCapabilitiesSnapshot> {
    return this.request<HbsModalityCapabilitiesSnapshot>('modality:get-capabilities')
  }

  runTts(req: HbsModalityTtsRequest): Promise<HbsModalityTtsResult> {
    return this.request<HbsModalityTtsResult>('modality:tts-synthesize', { request: req })
  }

  runStt(req: HbsModalitySttRequest): Promise<HbsModalitySttResult> {
    return this.request<HbsModalitySttResult>('modality:stt-transcribe', { request: req })
  }

  runVideoGen(req: HbsModalityVideoRequest): Promise<HbsModalityVideoResult> {
    return this.request<HbsModalityVideoResult>('modality:video-generate', { request: req })
  }

  runImageGen(req: HbsModalityImageRequest): Promise<HbsModalityImageResult> {
    return this.request<HbsModalityImageResult>('modality:image-generate', { request: req })
  }

  async cancelModality(operationId: string): Promise<void> {
    await this.request('modality:cancel', { operationId })
  }

  attachReviewLease(leaseId: string): Promise<HbsPluginDraftReferenceReceipt> {
    return this.request<HbsPluginDraftReferenceReceipt>('conversation-drafts:attach-lease', { destination: 'side', leaseId })
  }

  attachMediaExport(file: { url: string; name: string; byteLength: number; revision: string }): Promise<HbsPluginDraftReferenceReceipt> {
    const { url, name, byteLength, revision } = file
    return this.request<HbsPluginDraftReferenceReceipt>('conversation-drafts:attach-media', {
      destination: 'side', url, name, byteLength, revision,
    })
  }

  insertDraftText(text: string, destination: 'main' | 'side' = 'side'): Promise<HbsPluginDraftReferenceReceipt> {
    return this.request<HbsPluginDraftReferenceReceipt>('conversation-drafts:insert-text', {
      destination,
      text,
    })
  }

  quoteTimeRange(
    quote: VideoTimeRangeQuote,
    destination: 'main' | 'side' = 'side',
  ): Promise<HbsPluginDraftReferenceReceipt> {
    const formatted = formatTimeRangeQuoteText(quote)
    return this.insertDraftText(formatted, destination)
  }

  openMediaPreview(request: HbsMediaPreviewOpenRequest): Promise<HbsMediaPreviewOpenResult> {
    return this.request<HbsMediaPreviewOpenResult>('media-preview:open', { request })
  }

  editMediaImage(request: HbsMediaPreviewEditImageRequest): Promise<HbsMediaPreviewEditImageResult> {
    return this.request<HbsMediaPreviewEditImageResult>('media-preview:edit-image', { request })
  }

  browserRequest<A extends HbsBrowserRequest>(
    action: A,
  ): Promise<HbsBrowserMethods[A['method']]['output']> {
    return this.request<HbsBrowserMethods[A['method']]['output']>('browser:request', {
      request: action,
    })
  }

  proposeCreatorDraft(proposal: CreatorDraftProposalInput): Promise<HbsAssistantWorkProposal> {
    return this.request<HbsAssistantWorkProposal>('action-proposals:create', {
      title: proposal.title,
      summary: proposal.summary,
      actionLabel: proposal.actionLabel,
      payload: proposal.payload,
      ...(proposal.editableDraft ? { editableDraft: proposal.editableDraft } : {}),
      ...(proposal.batchItems ? { batchItems: proposal.batchItems } : {}),
    })
  }

  listActionProposals(): Promise<{ items: HbsAssistantWorkProposal[] }> {
    return this.request<{ items: HbsAssistantWorkProposal[] }>('action-proposals:list')
  }

  listActionProposalDecisions(): Promise<{ decisions: HbsAssistantExtensionDecision[] }> {
    return this.request<{ decisions: HbsAssistantExtensionDecision[] }>('action-proposals:decisions')
  }

  ackActionProposal(proposalId: string): Promise<{ ok: true }> {
    return this.request<{ ok: true }>('action-proposals:ack', { proposalId })
  }

  workbenchAction<T = unknown>(action: HbsPluginWorkbenchAction): Promise<T> {
    return this.request<T>('workbench:action', { action })
  }

  private handleMessage(event: MessageEvent<unknown>): void {
    if (event.source !== parent || !isRecord(event.data)) return
    const message = event.data
    const channel = readOptionalString(message, 'channel')
    if (!channel) return

    if (channel === 'hbs:app-result') {
      const requestId = readOptionalString(message, 'requestId')
      if (!requestId) return
      const entry = this.pending.get(requestId)
      if (!entry) return
      this.pending.delete(requestId)
      const result = isRecord(message.result) ? message.result : null
      if (result?.ok === true) {
        entry.resolve(result.value)
      } else {
        const errorRecord = result && isRecord(result.error) ? result.error : null
        const errorMessage = errorRecord ? readOptionalString(errorRecord, 'message') : undefined
        entry.reject(new Error(errorMessage ?? t('宿主请求失败。')))
      }
      return
    }

    if (channel === 'hbs:ui-environment') {
      const theme = readOptionalString(message, 'theme') ?? 'light'
      const language = readOptionalString(message, 'language') ?? this.lastLanguage
      const languageMessages = isRecord(message.languageMessages) ? readStringMap(message.languageMessages) : null
      const languageMessagesJson = languageMessages ? JSON.stringify(languageMessages) : ''
      const tokens = readStringMap(message.tokens)
      const tokensJson = JSON.stringify(tokens)
      if (
        theme === this.lastTheme
        && language === this.lastLanguage
        && languageMessagesJson === this.lastLanguageMessagesJson
        && tokensJson === this.lastTokensJson
      ) {
        return
      }
      this.lastTheme = theme
      this.lastLanguage = language
      this.lastLanguageMessagesJson = languageMessagesJson
      this.lastTokens = tokens
      this.lastTokensJson = tokensJson
      document.documentElement.dataset.theme = theme
      for (const [key, value] of Object.entries(tokens)) {
        if (key.startsWith('--')) document.documentElement.style.setProperty(key, value)
      }
      applyVideoStudioEnvironmentLanguage(language, languageMessages)
      this.handlers.onEnvironmentChanged?.({ theme, language, tokens })
      return
    }

    if (channel === 'hbs:app-context') {
      const ctx = isRecord(message.context) ? message.context : {}
      this.active = ctx.active !== false
      const queryParams = readStringMap(ctx.queryParams)
      this.handlers.onRouteContext(queryParams, this.active)
      return
    }

    if (channel === 'hbs:app-ready') {
      this.capabilities = narrowCapabilities(message.capabilities)
      this.workspaceId = readOptionalString(message, 'workspaceId')
      this.workspaceName = readOptionalString(message, 'workspaceName')
      this.workbenchContext = narrowWorkbenchContext(message.workbenchContext)
      this.ready = true
      this.handlers.onReady()
      return
    }

    if (channel === 'hbs:file-leases-drop-end') {
      this.handlers.onFileLeaseDropEnd?.()
      return
    }

    if (channel !== 'hbs:workbench-changed') return
    const capability = readOptionalString(message, 'capability')
    const value = message.value

    if (capability === 'workspaceSlotsV1') {
      const snapshot = narrowWorkspaceSlotsSnapshot(value)
      if (snapshot) this.handlers.onWorkspaceSlotsChanged?.(snapshot)
      return
    }

    if (capability === 'fileLeasesV1') {
      if (isRecord(value) && value.type === 'dropped') {
        const leases = narrowFileLeases(value.leases)
        if (leases.length > 0) this.handlers.onFileLeasesDropped?.(leases)
      }
      return
    }

    if (capability === 'pluginServiceV1') {
      if (!isRecord(value) || value.topic !== 'video-studio.changed') return
      const payload = isRecord(value.payload) ? value.payload : {}
      const projectId = readOptionalString(payload, 'projectId')
      const scopeKey = projectId ?? '__global__'
      const revision = readFiniteNumber(value.revision)
      if (revision !== undefined) {
        const previous = this.lastRevisionByScope.get(scopeKey) ?? 0
        if (revision <= previous) return
        this.lastRevisionByScope.set(scopeKey, revision)
      }
      this.handlers.onChanged({
        server: readOptionalString(value, 'server') ?? VIDEO_ENGINE_SERVER,
        topic: 'video-studio.changed',
        ...(revision !== undefined ? { revision } : {}),
        ...(projectId ? { projectId } : {}),
        payload,
      })
      return
    }

    if (capability === 'mediaPreviewV1') {
      const previewEvent = narrowMediaPreviewEvent(value)
      if (previewEvent) this.handlers.onMediaPreviewEvent?.(previewEvent)
      return
    }

    if (capability === 'modalityV1' && isRecord(value) && typeof value.operationId === 'string') {
      this.handlers.onModalityEvent?.(value as unknown as HbsModalityLiveEvent)
      return
    }

    if (capability === 'browserV1' && isRecord(value) && typeof value.type === 'string') {
      this.handlers.onBrowserEvent?.(value as unknown as HbsBrowserEvent)
      return
    }

    if (capability === 'actionProposalsV1' && isRecord(value) && typeof value.proposalId === 'string') {
      this.handlers.onActionProposalDecision?.(value as unknown as HbsAssistantExtensionDecision)
      return
    }

    if (capability === 'agentRuntimeV1' && isRecord(value) && typeof value.type === 'string') {
      this.handlers.onAgentEvent?.(value as unknown as HbsExtensionAgentEvent)
    }
  }
}
