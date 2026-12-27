// SPDX-License-Identifier: MPL-2.0
import { utf8ByteLength } from '../utf8'
import { projectSerializedPayloadForRenderer } from '../rendererStructuredPayloadProjection'
import { projectSourceFavicon } from './webSources'
import { projectHbsApprovalReview, type HbsApprovalReviewDisplay } from '../../permissions/approvalReview'
import { projectWindowsCommandSandboxSetupDiagnostics, type WindowsCommandSandboxSetupDiagnostics } from '../../commands/windowsCommandSandboxDiagnostics'
import { readBrowserPageTarget, type BrowserPageTarget } from '../../browser/browserPresentation'
import type { WorkspaceTextDiff, WorkspaceTextDiffLine } from '../../workspace/workspaceTextDiff'
import { PROJECT_MEMORY_RELATIVE_PATH } from '../../workspace/projectMemory'
import { readWorkspaceSearchProgress, type WorkspaceSearchProgress } from '../../workspace/workspaceSearchProgress'
import {
  readImageGenerationToolProgress,
  readVideoGenerationToolProgress,
  type VideoGenerationToolProgress,
  readToolCallProgress,
  stripImageGenerationPreviewDataUrl,
  type ImageGenerationToolProgress,
  type ToolCallProgress,
} from '../../tools/toolCallProgress'
import { projectChatDeliveredUiArtifact, type ChatDeliveredUiArtifact } from '../../chat/chatUiArtifactDelivery'

/**
 * 工具调用的「只给界面看」的附带数据。
 *
 * Core transcript 是权威记录：content 供模型使用，Host 展示数据存入旁置 metadata。
 * 实时事件和历史读取共用本文件的展示投影，不把整份 Core metadata 交给界面，
 * 也不为同一次工具调用再建设一条 runtime capability 展示链。
 * 这沿用 Codex 实时跟踪与历史重放共享 reducer 的原则；事件流不排斥持久化。
 */

/**
 * harness core 的工具结果本来就有 metadata（与 content 并排、不进模型载荷、且会持久化），
 * 展示数据就搭这条现成通道，键名加前缀避免和别的用途撞。
 */
export const TOOL_CALL_DISPLAY_METADATA_KEY = 'hbsToolCallDisplay'

/** 一次工具调用最多带这么多张图标，挡住畸形载荷把消息库撑大。 */
export const TOOL_CALL_DISPLAY_MAX_ICONS = 24
/** 序列化后的上限。一张 32px PNG 约一两 KB，正常一次搜索远到不了。 */
export const TOOL_CALL_DISPLAY_MAX_BYTES = 64 * 1024

export interface ToolCallDisplayData {
  readonly searchProgress?: WorkspaceSearchProgress
  readonly videoGenerationProgress?: VideoGenerationToolProgress
  readonly model3dRecoveryPending?: true
  readonly imageGenerationProgress?: Omit<ImageGenerationToolProgress, 'previewDataUrl'>
  readonly codexMcpProgress?: Extract<ToolCallProgress, { kind: 'codex_mcp' }>
  /** Issued separately by the Host filesystem owner, never taken from tool content. */
  readonly projectMemory?: { readonly workspacePath: string; readonly relativePath: typeof PROJECT_MEMORY_RELATIVE_PATH; readonly operation: 'read' | 'create' | 'update' | 'delete'; readonly sourceVersion?: string }
  readonly fileChange?: { readonly path: string; readonly frozenDiff: WorkspaceTextDiff | { tooLarge: true } }
  readonly mcp?: { readonly serverId: string; readonly serverName: string; readonly toolName: string }
  readonly browser?: { readonly action: string; readonly pages: readonly BrowserPageTarget[] }
  readonly commandIsolationFailure?: WindowsCommandSandboxSetupDiagnostics
  readonly approvalReview?: HbsApprovalReviewDisplay
  readonly settlement?: 'indeterminate' | 'approval_denied' | 'cancelled' | 'cancelled_before_execution' | 'not_started'
  /** Host-sealed MCP App (`io.modelcontextprotocol/ui`) UI card artifact delivered alongside tool execution. */
  readonly uiArtifact?: ChatDeliveredUiArtifact
  /** 来源 id → 内嵌图片。来源 id 在模型那份结果里也有，两边靠它对齐。 */
  readonly sourceIcons?: Readonly<Record<string, string>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function projectMemoryDisplay(value: unknown): ToolCallDisplayData['projectMemory'] {
  if (!isRecord(value) || typeof value.workspacePath !== 'string' || !value.workspacePath.trim()
    || value.relativePath !== PROJECT_MEMORY_RELATIVE_PATH
    || !['read', 'create', 'update', 'delete'].includes(String(value.operation))
    || value.sourceVersion !== undefined && typeof value.sourceVersion !== 'string') return undefined
  return { workspacePath: value.workspacePath, relativePath: PROJECT_MEMORY_RELATIVE_PATH,
    operation: value.operation as NonNullable<ToolCallDisplayData['projectMemory']>['operation'],
    ...(typeof value.sourceVersion === 'string' ? { sourceVersion: value.sourceVersion } : {}) }
}

function fileChangeDisplay(value: unknown): ToolCallDisplayData['fileChange'] {
  if (!isRecord(value) || typeof value.path !== 'string' || !isRecord(value.frozenDiff)) return undefined
  const diff = value.frozenDiff
  if (diff.tooLarge === true) return { path: value.path, frozenDiff: { tooLarge: true } }
  if (!Array.isArray(diff.lines) || !Number.isSafeInteger(diff.additions) || Number(diff.additions) < 0
    || !Number.isSafeInteger(diff.deletions) || Number(diff.deletions) < 0 || typeof diff.truncated !== 'boolean') return undefined
  const lines: WorkspaceTextDiffLine[] = []
  for (const row of diff.lines) {
    if (!isRecord(row) || typeof row.id !== 'string' || !['context', 'add', 'remove'].includes(String(row.type)) || typeof row.content !== 'string') return undefined
    lines.push({ id: row.id, type: row.type as WorkspaceTextDiffLine['type'], content: row.content,
      ...(Number.isSafeInteger(row.oldLineNumber) && Number(row.oldLineNumber) > 0 ? { oldLineNumber: Number(row.oldLineNumber) } : {}),
      ...(Number.isSafeInteger(row.newLineNumber) && Number(row.newLineNumber) > 0 ? { newLineNumber: Number(row.newLineNumber) } : {}) })
  }
  return {
    path: value.path,
    frozenDiff: {
      lines,
      additions: Number(diff.additions),
      deletions: Number(diff.deletions),
      truncated: diff.truncated,
      ...(typeof diff.countsExact === 'boolean' ? { countsExact: diff.countsExact } : {}),
    },
  }
}

function mcpDisplay(value: unknown): ToolCallDisplayData['mcp'] {
  if (!isRecord(value)) return undefined
  const field = (input: unknown) => typeof input === 'string' && input.length <= 512
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(input) ? input.trim() : ''
  const serverId = field(value.serverId), serverName = field(value.serverName), toolName = field(value.toolName)
  return serverId && serverName && toolName ? { serverId, serverName, toolName } : undefined
}

function browserDisplay(value: unknown): ToolCallDisplayData['browser'] {
  if (!isRecord(value) || typeof value.action !== 'string' || !Array.isArray(value.pages)) return undefined
  const pages = value.pages.flatMap(page => { try { return [readBrowserPageTarget(page)] } catch { return [] } })
  return pages.length ? { action: value.action, pages } : undefined
}

/** 来源 id 是 Host 生成的，形状固定；别的一律不收，免得当成任意键名往里塞。 */
function isSourceId(value: unknown): value is string {
  return typeof value === 'string' && /^web-(?:search-)?source:[A-Za-z0-9_-]{1,64}$/.test(value)
}

function collectIcons(entries: Iterable<readonly [unknown, unknown]>): Record<string, string> {
  const icons: Record<string, string> = {}
  for (const [id, favicon] of entries) {
    if (Object.keys(icons).length >= TOOL_CALL_DISPLAY_MAX_ICONS) break
    if (!isSourceId(id)) continue
    // 只认已经取好字节的内嵌图片；http 地址进不了这里，渲染进程不该拿着地址去请求。
    const icon = projectSourceFavicon(favicon)
    if (icon) icons[id] = icon
  }
  return icons
}

/**
 * 从 Host 的原始工具输出里挑出展示数据。原始输出是模型投影之前那一份，
 * 图标就在里面；模型那份已经被白名单洗掉了，来不及在下游补。
 */
export function buildToolCallDisplayJson(output: unknown, hostPresentation?: Pick<ToolCallDisplayData, 'projectMemory' | 'mcp'>): string | undefined {
  const mcp = mcpDisplay(hostPresentation?.mcp)
  if (!isRecord(output) || !isRecord(output.data)) return mcp ? JSON.stringify({ mcp }) : undefined
  const data = output.data
  const toolName = typeof output.toolName === 'string' ? output.toolName : undefined
  const projectMemory = projectMemoryDisplay(hostPresentation?.projectMemory)
  const fileChange = toolName === 'file_edit' || toolName === 'file_write' ? fileChangeDisplay(data) : undefined
  const metadata = isRecord(data.result) && isRecord(data.result._meta) && isRecord(data.result._meta['hbs.browser']) ? data.result._meta['hbs.browser'] : undefined
  const tabId = typeof data.tabId === 'string' ? data.tabId : isRecord(data.tab) ? data.tab.id : undefined
  const browser = browserDisplay(toolName === 'present_browser' ? { action: toolName, pages: [data.target] }
    : toolName === 'browser' && typeof tabId === 'string' ? { action: typeof data.action === 'string' ? data.action : 'browser', pages: [{ engine: 'embedded', tabId }] }
      : metadata ? { action: toolName, pages: [{ engine: 'headless', sessionId: metadata.sessionId, connectionId: metadata.connectionId, tabId: metadata.controlledTabId ?? metadata.activeTabId }] } : undefined)
  const commandIsolationFailure = toolName === 'run_command' && data.targetProcessSpawnState === 'not_started' ? projectWindowsCommandSandboxSetupDiagnostics(data) : undefined
  const uiArtifact = projectChatDeliveredUiArtifact(data.mcpUiArtifact)
  let icons: Record<string, string> = {}
  if (toolName === 'web_search' && Array.isArray(data.results)) {
    icons = collectIcons(data.results.flatMap((row) => (
      isRecord(row) ? [[row.sourceId, row.favicon] as const] : []
    )))
  } else if (toolName === 'web_fetch') {
    icons = collectIcons([[data.sourceId, data.favicon] as const])
  }
  if (!mcp && !Object.keys(icons).length && !commandIsolationFailure?.setupIssueCodes?.length && !browser && !fileChange && !projectMemory && !uiArtifact) return undefined
  const serialized = JSON.stringify({ ...(mcp ? { mcp } : {}), ...(projectMemory ? { projectMemory } : {}), ...(fileChange ? { fileChange } : {}), ...(browser ? { browser } : {}), ...(uiArtifact ? { uiArtifact } : {}), ...(Object.keys(icons).length ? { sourceIcons: icons } : {}), ...(commandIsolationFailure?.setupIssueCodes?.length ? { commandIsolationFailure } : {}) })
  // A frozen file diff already has its owner-defined bounds. Moving it from
  // model text to UI metadata must not impose the icons' smaller byte budget.
  return fileChange || utf8ByteLength(serialized) <= TOOL_CALL_DISPLAY_MAX_BYTES ? serialized : undefined
}

interface CachedToolCallDisplayEntry {
  readonly raw: unknown
  readonly serialized: string | undefined
  readonly data: ToolCallDisplayData | undefined
  readonly icons: ReadonlyMap<string, string>
}

const EMPTY_SOURCE_ICONS: ReadonlyMap<string, string> = new Map()
const MAX_STRING_DISPLAY_CACHE = 512
const metadataDisplayCache = new WeakMap<object, CachedToolCallDisplayEntry>()
const objectDisplayCache = new WeakMap<object, CachedToolCallDisplayEntry>()
const stringDisplayCache = new Map<string, CachedToolCallDisplayEntry>()

function deepFreeze<T>(target: T): T {
  if (!target || typeof target !== 'object' || Object.isFrozen(target)) return target
  Object.freeze(target)
  if (Array.isArray(target)) {
    for (const item of target) deepFreeze(item)
  } else {
    for (const val of Object.values(target as Record<string, unknown>)) deepFreeze(val)
  }
  return target
}

function createReadonlyStringMap(entries: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
  const keys = Object.keys(entries)
  if (keys.length === 0) return EMPTY_SOURCE_ICONS
  const backing = new Map<string, string>(Object.entries(entries))
  const view: ReadonlyMap<string, string> = {
    get size() { return backing.size },
    get: (key) => backing.get(key),
    has: (key) => backing.has(key),
    forEach: (callbackfn, thisArg) => backing.forEach((v, k) => callbackfn.call(thisArg, v, k, view)),
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    [Symbol.iterator]: () => backing[Symbol.iterator](),
  }
  return Object.freeze(view)
}

function computeDisplayEntryFromParsed(parsed: unknown, byteCheckSource?: string): CachedToolCallDisplayEntry {
  if (!isRecord(parsed)) {
    return Object.freeze({ raw: parsed, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
  }
  const fileChange = fileChangeDisplay(parsed.fileChange)
  const projectMemory = projectMemoryDisplay(parsed.projectMemory)
  if (!fileChange && byteCheckSource !== undefined && utf8ByteLength(byteCheckSource) > TOOL_CALL_DISPLAY_MAX_BYTES) {
    return Object.freeze({ raw: byteCheckSource, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
  }
  const icons = isRecord(parsed.sourceIcons) ? collectIcons(Object.entries(parsed.sourceIcons)) : {}
  const mcp = mcpDisplay(parsed.mcp)
  const browser = browserDisplay(parsed.browser)
  const uiArtifact = projectChatDeliveredUiArtifact(parsed.uiArtifact)
  const approvalReview = projectHbsApprovalReview(parsed.approvalReview)
  const searchProgress = readWorkspaceSearchProgress(parsed.searchProgress)
  const videoGenerationProgress = readVideoGenerationToolProgress(parsed.videoGenerationProgress)
  const rawImageProgress = readImageGenerationToolProgress(parsed.imageGenerationProgress)
  const imageGenerationProgress = rawImageProgress ? stripImageGenerationPreviewDataUrl(rawImageProgress) : undefined
  const codexMcpProgress = readToolCallProgress(parsed.codexMcpProgress)
  const diagnostics = projectWindowsCommandSandboxSetupDiagnostics(parsed.commandIsolationFailure)
  const commandIsolationFailure = diagnostics?.setupIssueCodes?.length ? diagnostics : undefined
  const settlement = parsed.settlement
  const display: ToolCallDisplayData = {
    ...(mcp ? { mcp } : {}),
    ...(searchProgress ? { searchProgress } : {}),
    ...(videoGenerationProgress ? { videoGenerationProgress } : {}),
    ...(parsed.model3dRecoveryPending === true && { model3dRecoveryPending: true }),
    ...(imageGenerationProgress ? { imageGenerationProgress } : {}),
    ...(codexMcpProgress?.kind === 'codex_mcp' ? { codexMcpProgress } : {}),
    ...(projectMemory ? { projectMemory } : {}),
    ...(fileChange ? { fileChange } : {}),
    ...(browser ? { browser } : {}),
    ...(uiArtifact ? { uiArtifact } : {}),
    ...(Object.keys(icons).length ? { sourceIcons: icons } : {}),
    ...(approvalReview ? { approvalReview } : {}),
    ...(settlement === 'indeterminate' || settlement === 'approval_denied' || settlement === 'cancelled'
      || settlement === 'cancelled_before_execution' || settlement === 'not_started' ? { settlement } : {}),
    ...(commandIsolationFailure ? { commandIsolationFailure } : {}),
  }
  if (!Object.keys(display).length) {
    return Object.freeze({ raw: byteCheckSource ?? parsed, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
  }
  const serialized = JSON.stringify(display)
  if (!fileChange && byteCheckSource === undefined && utf8ByteLength(serialized) > TOOL_CALL_DISPLAY_MAX_BYTES) {
    return Object.freeze({ raw: parsed, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
  }
  return Object.freeze({
    raw: byteCheckSource ?? parsed,
    serialized,
    data: deepFreeze(display),
    icons: createReadonlyStringMap(icons),
  })
}

function resolveCachedToolCallDisplay(value: unknown): CachedToolCallDisplayEntry {
  if (typeof value === 'string') {
    if (!value) {
      return Object.freeze({ raw: value, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
    }
    const cached = stringDisplayCache.get(value)
    if (cached) {
      stringDisplayCache.delete(value)
      stringDisplayCache.set(value, cached)
      return cached
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      const empty = Object.freeze({ raw: value, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
      if (stringDisplayCache.size >= MAX_STRING_DISPLAY_CACHE) {
        const oldest = stringDisplayCache.keys().next().value
        if (oldest !== undefined) stringDisplayCache.delete(oldest)
      }
      stringDisplayCache.set(value, empty)
      return empty
    }
    const computed = computeDisplayEntryFromParsed(parsed, value)
    if (stringDisplayCache.size >= MAX_STRING_DISPLAY_CACHE) {
      const oldest = stringDisplayCache.keys().next().value
      if (oldest !== undefined) stringDisplayCache.delete(oldest)
    }
    stringDisplayCache.set(value, computed)
    return computed
  }
  if (isRecord(value)) {
    const cached = objectDisplayCache.get(value)
    if (cached) return cached
    const computed = computeDisplayEntryFromParsed(value)
    objectDisplayCache.set(value, computed)
    return computed
  }
  return Object.freeze({ raw: value, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
}

/**
 * 展示边界投影。实时桥接和历史读取使用同一形状；权威历史由 Core 单独持有。
 */
export function projectToolCallDisplayJson(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) {
    return undefined
  }
  return resolveCachedToolCallDisplay(value).serialized
}

export function readToolCallDisplayData(value: unknown): ToolCallDisplayData | undefined {
  return resolveCachedToolCallDisplay(value).data
}

export function readToolCallMcpDisplay(value: unknown): ToolCallDisplayData['mcp'] {
  return resolveCachedToolCallDisplay(value).data?.mcp
}

export function mergeToolCallDisplayJson(previous: unknown, next: unknown): string | undefined {
  const before = resolveCachedToolCallDisplay(previous)
  const after = resolveCachedToolCallDisplay(next)
  if (!after.data) return before.serialized
  if (!before.data || before.serialized === after.serialized) return after.serialized
  return computeDisplayEntryFromParsed({ ...before.data, ...after.data }).serialized ?? after.serialized
}

export function readToolCallDisplayProgress(value: unknown): ToolCallProgress | undefined {
  const display = resolveCachedToolCallDisplay(value).data
  if (!display) return undefined
  return display.codexMcpProgress ?? display.videoGenerationProgress ?? display.imageGenerationProgress ?? display.searchProgress
}

export function withToolCallProgress(value: unknown, progress: ToolCallProgress): string {
  const display = resolveCachedToolCallDisplay(value).data
  return JSON.stringify({
    ...(display ?? {}),
    ...(progress.kind === 'codex_mcp'
      ? { codexMcpProgress: progress }
      : progress.kind === 'image_generation'
        ? { imageGenerationProgress: stripImageGenerationPreviewDataUrl(progress) }
        : progress.kind === 'audio_generation' || progress.kind === 'video_generation' || progress.kind === 'model3d_generation'
          ? { videoGenerationProgress: progress }
          : { searchProgress: progress }),
  })
}

export function readToolCallProjectMemory(value: unknown): ToolCallDisplayData['projectMemory'] {
  return resolveCachedToolCallDisplay(value).data?.projectMemory
}

export function readToolCallFileChange(value: unknown): ToolCallDisplayData['fileChange'] {
  return resolveCachedToolCallDisplay(value).data?.fileChange
}

/** 从 harness 工具结果的 metadata 里取展示载荷。 */
export function readToolCallDisplayJsonFromMetadata(metadata: unknown): string | undefined {
  if (!isRecord(metadata)) return undefined
  const raw = metadata[TOOL_CALL_DISPLAY_METADATA_KEY]
  const cached = metadataDisplayCache.get(metadata)
  if (cached && Object.is(cached.raw, raw)) {
    return cached.serialized
  }
  const entry = typeof raw === 'string' && raw
    ? resolveCachedToolCallDisplay(raw)
    : Object.freeze({ raw, serialized: undefined, data: undefined, icons: EMPTY_SOURCE_ICONS })
  const bound = Object.is(entry.raw, raw)
    ? entry
    : Object.freeze({ ...entry, raw })
  metadataDisplayCache.set(metadata, bound)
  return bound.serialized
}

/** One Renderer projection for live Core results and persisted tool-message replay. */
export function projectCoreToolResultForDisplay(input: Readonly<{
  status: string
  content: readonly Readonly<{ type: string; text?: string }>[]
  metadata?: unknown
}>): Readonly<{ result: string; success: boolean; displayJson?: string }> {
  const text = input.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('')
  const previous = readToolCallDisplayJsonFromMetadata(input.metadata)
  const metadata = isRecord(input.metadata) ? input.metadata : undefined
  const reason = metadata?.reasonCode ?? metadata?.code
  const notStarted = metadata?.targetStarted === false
  const settlement = input.status === 'indeterminate' ? 'indeterminate'
    : input.status === 'completed' ? undefined
    : reason === 'builtin_tool_approval_denied' || reason === 'builtin_tool_approval_rejected'
      || reason === 'hbs_command_approval_denied' || reason === 'hbs_mcp_tool_approval_denied' ? 'approval_denied'
    : input.status === 'cancelled' ? notStarted ? 'cancelled_before_execution' : 'cancelled'
    : notStarted ? 'not_started' : undefined
  const recovery = input.status === 'failed' && reason === 'model3d_recovery_pending'
  const displayJson = settlement || recovery
    ? mergeToolCallDisplayJson(previous, { settlement, ...(recovery && { model3dRecoveryPending: true }) })
    : previous
  return {
    result: projectSerializedPayloadForRenderer(text || `Tool result: ${input.status}`),
    success: input.status === 'completed',
    ...(displayJson === undefined ? {} : { displayJson }),
  }
}

/** 消费端：拿来源 id 换图标。读不出来就是空表，界面回落首字母。 */
export function readToolCallSourceIcons(value: unknown): ReadonlyMap<string, string> {
  return resolveCachedToolCallDisplay(value).icons
}

export function readToolCallBrowserDisplay(value: unknown): ToolCallDisplayData['browser'] {
  return resolveCachedToolCallDisplay(value).data?.browser
}

export function readToolCallApprovalReview(value: unknown): HbsApprovalReviewDisplay | undefined {
  return resolveCachedToolCallDisplay(value).data?.approvalReview
}

export function readToolCallCommandIsolationFailure(value: unknown): WindowsCommandSandboxSetupDiagnostics | undefined {
  return resolveCachedToolCallDisplay(value).data?.commandIsolationFailure
}
