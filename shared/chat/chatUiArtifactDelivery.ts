// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from './workbenchMessageProtocol'
import {
  MCP_APPS_RESOURCE_PERMISSIONS,
  type McpAppInitialToolFeed,
  type McpAppsResourcePermission,
} from '../extensions/mcpApps'
import {
  GENERATIVE_UI_POLICIES,
  normalizeGenerativeUiPolicy,
  type GenerativeUiPolicy,
} from '../contracts/modalityRouting'

export {
  GENERATIVE_UI_POLICIES,
  normalizeGenerativeUiPolicy,
  type GenerativeUiPolicy,
  type McpAppInitialToolFeed,
}

export const PUBLISH_UI_TOOL_NAME = 'publish_ui' as const
export const UI_ARTIFACT_DELIVERY_RESULT_TYPE = 'hbs.ui_artifact_delivery' as const
export const GEN_UI_RESOURCE_SCHEME = 'hbs-gen-ui' as const

export const GEN_UI_PREFERRED_LAYOUTS = ['inline', 'wide'] as const
export type GenUiPreferredLayout = (typeof GEN_UI_PREFERRED_LAYOUTS)[number]
export type UiArtifactBridgeProtocol = 'hbs-gen-ui' | 'mcp-apps'

export const GEN_UI_MAX_UI_STATE_BYTES = 16 * 1024
export const GEN_UI_MAX_MODEL_SUMMARY_BYTES = 8 * 1024
export const GEN_UI_MAX_FILE_BYTES = 512 * 1024
export const GEN_UI_MAX_BUNDLE_BYTES = 2 * 1024 * 1024
export const GEN_UI_MAX_FILE_COUNT = 32

export const GEN_UI_CHANNELS = Object.freeze({
  openDocument: 'gen-ui:open-document',
  readState: 'gen-ui:read-state',
  writeState: 'gen-ui:write-state',
  mcpReadInitialFeed: 'gen-ui:mcp-read-initial-feed',
  mcpCallTool: 'gen-ui:mcp-call-tool',
  mcpReadResource: 'gen-ui:mcp-read-resource',
  mcpListResources: 'gen-ui:mcp-list-resources',
  mcpOpenLink: 'gen-ui:mcp-open-link',
} as const)

export const PUBLISH_UI_MODEL_DESCRIPTION = [
  'Present an offline, sandboxed Interactive View / Stage / Canvas / Visualization (交互视图 / 交互画板 / 交互演示台 / 交互可视化 / 智能看板 / 智能面板 / 画布 / UI 原型预览 / 参数模拟器) sealed as a versioned conversation artifact.',
  'Supports single- or multi-file HTML as well as offline-bundled React (.tsx/.jsx + .css with local react, react-dom/client, and lucide-react).',
  'For multi-variant comparisons, wrap direct <section data-variant="方案名"> children inside <div className="hbs-carousel"> so the built-in bottom pill switcher renders automatically instead of hand-coding top variant tabs.',
  'Read skill hbs-generative-ui first (and its references/mockups.md when building operable product UI prototypes). Skip for static tables (use Markdown), fixed diagrams (use Mermaid), persistent sidebar extensions (use manage_plugins), or user repository edits.',
].join(' ')

export interface DeliveredMcpAppMetadata {
  readonly serverId: string
  readonly serverName: string
  readonly toolName: string
  readonly resourceUri: string
  readonly prefersBorder?: boolean
  readonly heightHint?: number
  readonly minFrameHeight?: number
  readonly permissions?: readonly McpAppsResourcePermission[]
}

export interface ChatDeliveredUiArtifact {
  readonly artifactId: string
  readonly revision: number
  readonly bundleDigest: string
  readonly entry: string
  readonly title: string
  readonly summaryText: string
  readonly preferredLayout: GenUiPreferredLayout
  readonly draftSlug?: string
  readonly bridgeProtocol?: UiArtifactBridgeProtocol
  readonly mcpApp?: DeliveredMcpAppMetadata
}

export interface ChatUiArtifactDeliveryResult {
  readonly type: typeof UI_ARTIFACT_DELIVERY_RESULT_TYPE
  readonly schemaVersion: 1
  readonly artifactId: string
  readonly revision: number
  readonly bundleDigest: string
  readonly entry: string
  readonly title: string
  readonly summaryText: string
  readonly preferredLayout: GenUiPreferredLayout
  readonly draftSlug?: string
  readonly draftPath?: string
}

export interface ChatUiDraftPrepareResult {
  readonly status: 'prepared'
  readonly draftSlug: string
  readonly draftPath: string
}

export interface GenUiOpenDocumentRequest {
  readonly bundleDigest: string
  readonly entry: string
}

export interface GenUiOpenDocumentResult {
  readonly bundleAvailable: boolean
  readonly url?: string
  readonly token?: string
}

export interface GenUiStateSnapshot {
  readonly uiState: Record<string, unknown> | null
  readonly modelSummary: string | null
  readonly updatedAt: number | null
}

export interface GenUiReadStateRequest {
  readonly sessionId: string
  readonly artifactId: string
  readonly revision: number
}

export interface GenUiWriteStateRequest {
  readonly sessionId: string
  readonly artifactId: string
  readonly revision: number
  readonly bundleDigest?: string
  readonly title?: string
  readonly uiState?: Record<string, unknown> | null
  readonly modelSummary?: string | null
}

export interface GenUiMcpSessionRef {
  readonly sessionId: string
  readonly artifactId: string
  readonly revision: number
}

export interface GenUiMcpCallToolRequest extends GenUiMcpSessionRef {
  readonly name: string
  readonly arguments?: Record<string, unknown>
}

export interface GenUiMcpReadResourceRequest extends GenUiMcpSessionRef {
  readonly uri: string
}

export interface GenUiMcpListResourcesRequest extends GenUiMcpSessionRef {
  readonly cursor?: string
}

export interface GenUiMcpOpenLinkRequest {
  readonly url: string
}

export type GenUiFrameMessage =
  | { readonly type: 'ui:ready' }
  | { readonly type: 'ui:resize'; readonly height: number; readonly width?: number }
  | {
      readonly type: 'ui:set-state'
      readonly uiState?: Record<string, unknown> | null
      readonly modelSummary?: string | null
    }
  | {
      readonly type: 'ui:draft-action'
      readonly mode: 'attach_quote' | 'fill_prompt'
      readonly summaryText?: string
      readonly promptText?: string
      readonly label?: string
    }

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u
const ARTIFACT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u

export function resolveGenerativeUiPolicy(
  value: unknown,
  fallback: GenerativeUiPolicy = 'auto',
): GenerativeUiPolicy {
  return normalizeGenerativeUiPolicy(value) ?? fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function normalizeGenUiRelativePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/^\.\//u, '')
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\0') || /^[a-zA-Z]:/u.test(trimmed)) {
    return null
  }
  const segments = trimmed.split('/')
  if (segments.length > 8) return null
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment === '__hbs_kit__') {
      return null
    }
  }
  return segments.join('/')
}

export function isValidGenUiEntryPath(raw: unknown): raw is string {
  const normalized = normalizeGenUiRelativePath(raw)
  return Boolean(normalized && /\.(?:html|htm)$/iu.test(normalized))
}

export function isValidGenUiAuthoringEntryPath(raw: unknown): raw is string {
  const normalized = normalizeGenUiRelativePath(raw)
  return Boolean(normalized && /\.(?:html|htm|tsx|jsx)$/iu.test(normalized))
}

export function publishUiToolParameters(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['publish', 'prepare_draft'],
        description: "Default 'publish' compiles and seals HTML or React (.tsx/.jsx + .css) into an immutable conversation card. Use 'prepare_draft' when staging multiple files via file_write/file_edit first.",
      },
      title: {
        type: 'string',
        description: 'Short human-readable card title (required when action is publish).',
      },
      summaryText: {
        type: 'string',
        description: 'Concise plain-text summary of the view purpose and initial key metrics/states (required when action is publish; used as accessible/offline fallback).',
      },
      entry: {
        type: 'string',
        description: "Relative entry path within files/draftDir: 'index.html' or a React component entry such as 'preview.tsx' / 'preview.jsx'.",
      },
      files: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: {
              type: 'string',
              description: "Relative POSIX file path (e.g. 'preview.tsx', 'mockup.css', 'data.ts', 'index.html').",
            },
            content: {
              type: 'string',
              description: 'UTF-8 text content of the file.',
            },
          },
          required: ['path', 'content'],
        },
        description: "List of UTF-8 source files (e.g. [{ path: 'preview.tsx', content: '...' }, { path: 'mockup.css', content: '...' }]) to compile and seal.",
      },
      draftSlug: {
        type: 'string',
        description: 'Optional slug identifying the managed session UI draft directory.',
      },
      preferredLayout: {
        type: 'string',
        enum: GEN_UI_PREFERRED_LAYOUTS,
        description: "'inline' (default) embeds in the reading column; 'wide' expands across the wider chat stage (recommended for desktop UI mockups, side-by-side comparisons, and multi-panel stages).",
      },
      baseArtifactId: {
        type: 'string',
        description: 'Existing artifactId in this session when publishing revision + 1 to update an earlier view while preserving compatible uiState.',
      },
    },
  }
}

function parseDeliveryEnvelope(value: unknown): ChatUiArtifactDeliveryResult | null {
  if (!isRecord(value) || value.type !== UI_ARTIFACT_DELIVERY_RESULT_TYPE || value.schemaVersion !== 1) {
    return null
  }
  const { artifactId, revision, bundleDigest, entry, title, summaryText, preferredLayout, draftSlug, draftPath } = value
  if (
    typeof artifactId !== 'string'
    || !ARTIFACT_ID_RE.test(artifactId)
    || typeof revision !== 'number'
    || !Number.isSafeInteger(revision)
    || revision < 1
    || typeof bundleDigest !== 'string'
    || !SHA256_HEX_RE.test(bundleDigest)
    || typeof title !== 'string'
    || !title.trim()
    || typeof summaryText !== 'string'
    || !summaryText.trim()
  ) {
    return null
  }
  const normalizedEntry = normalizeGenUiRelativePath(entry ?? 'index.html')
  if (!normalizedEntry || !/\.(?:html|htm)$/iu.test(normalizedEntry)) return null
  const normalizedLayout: GenUiPreferredLayout = preferredLayout === 'wide' ? 'wide' : 'inline'
  if (preferredLayout !== undefined && preferredLayout !== 'inline' && preferredLayout !== 'wide') {
    return null
  }
  if (draftSlug !== undefined && typeof draftSlug !== 'string') return null
  if (draftPath !== undefined && typeof draftPath !== 'string') return null
  return {
    type: UI_ARTIFACT_DELIVERY_RESULT_TYPE,
    schemaVersion: 1,
    artifactId,
    revision,
    bundleDigest,
    entry: normalizedEntry,
    title: title.trim(),
    summaryText: summaryText.trim(),
    preferredLayout: normalizedLayout,
    ...(typeof draftSlug === 'string' && draftSlug.trim() ? { draftSlug: draftSlug.trim() } : {}),
    ...(typeof draftPath === 'string' && draftPath.trim() ? { draftPath: draftPath.trim() } : {}),
  }
}

function readSettledUiDelivery(value: Record<string, unknown>): ChatUiArtifactDeliveryResult | null {
  const direct = parseDeliveryEnvelope(value)
  if (direct) return direct
  const output = value.toolName === PUBLISH_UI_TOOL_NAME
    ? value
    : value.ok === true && isRecord(value.data) ? value.data : value
  return output.ok === true && output.toolName === PUBLISH_UI_TOOL_NAME
    ? parseDeliveryEnvelope(output.data)
    : null
}

/** Accepts only known durable/live publish_ui tool-result shapes, never assistant prose. */
export function readChatUiArtifactDeliveryResult(value: unknown): ChatUiArtifactDeliveryResult | null {
  const record = parseRecord(value)
  if (!record) return null
  const direct = readSettledUiDelivery(record)
  if (direct) return direct
  if (record.status !== 'completed' || !Array.isArray(record.content)) return null
  const text = record.content
    .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => (part as { text: string }).text)
    .join('')
  const nested = parseRecord(text)
  return nested ? readSettledUiDelivery(nested) : null
}

function projectMcpAppMetadata(value: unknown): DeliveredMcpAppMetadata | undefined {
  if (!isRecord(value)) return undefined
  const { serverId, serverName, toolName, resourceUri, prefersBorder, heightHint, minFrameHeight, permissions } = value
  if (
    typeof serverId !== 'string'
    || !serverId.trim()
    || typeof serverName !== 'string'
    || !serverName.trim()
    || typeof toolName !== 'string'
    || !toolName.trim()
    || typeof resourceUri !== 'string'
    || !resourceUri.startsWith('ui://')
    || resourceUri.length > 2048
  ) {
    return undefined
  }
  const normalizedPermissions = Array.isArray(permissions)
    ? MCP_APPS_RESOURCE_PERMISSIONS.filter((perm) => permissions.includes(perm))
    : undefined
  return {
    serverId: serverId.trim(),
    serverName: serverName.trim(),
    toolName: toolName.trim(),
    resourceUri: resourceUri.trim(),
    ...(typeof prefersBorder === 'boolean' ? { prefersBorder } : {}),
    ...(typeof heightHint === 'number' && Number.isSafeInteger(heightHint) && heightHint > 0 ? { heightHint } : {}),
    ...(typeof minFrameHeight === 'number' && Number.isSafeInteger(minFrameHeight) && minFrameHeight > 0 ? { minFrameHeight } : {}),
    ...(normalizedPermissions?.length ? { permissions: normalizedPermissions } : {}),
  }
}

export function projectChatDeliveredUiArtifact(value: unknown): ChatDeliveredUiArtifact | undefined {
  if (!isRecord(value)) return undefined
  const {
    artifactId,
    revision,
    bundleDigest,
    entry,
    title,
    summaryText,
    preferredLayout,
    draftSlug,
    bridgeProtocol,
    mcpApp,
  } = value
  if (
    typeof artifactId !== 'string'
    || !ARTIFACT_ID_RE.test(artifactId)
    || typeof revision !== 'number'
    || !Number.isSafeInteger(revision)
    || revision < 1
    || typeof bundleDigest !== 'string'
    || !SHA256_HEX_RE.test(bundleDigest)
    || typeof title !== 'string'
    || !title.trim()
    || typeof summaryText !== 'string'
    || !summaryText.trim()
  ) {
    return undefined
  }
  const normalizedEntry = normalizeGenUiRelativePath(entry ?? 'index.html')
  if (!normalizedEntry || !/\.(?:html|htm)$/iu.test(normalizedEntry)) return undefined
  if (preferredLayout !== undefined && preferredLayout !== 'inline' && preferredLayout !== 'wide') {
    return undefined
  }
  if (bridgeProtocol !== undefined && bridgeProtocol !== 'hbs-gen-ui' && bridgeProtocol !== 'mcp-apps') {
    return undefined
  }
  const normalizedMcpApp = mcpApp === undefined ? undefined : projectMcpAppMetadata(mcpApp)
  if (bridgeProtocol === 'mcp-apps' && !normalizedMcpApp) return undefined
  return {
    artifactId,
    revision,
    bundleDigest,
    entry: normalizedEntry,
    title: title.trim(),
    summaryText: summaryText.trim(),
    preferredLayout: preferredLayout === 'wide' ? 'wide' : 'inline',
    ...(typeof draftSlug === 'string' && draftSlug.trim() ? { draftSlug: draftSlug.trim() } : {}),
    ...(bridgeProtocol ? { bridgeProtocol } : {}),
    ...(normalizedMcpApp ? { mcpApp: normalizedMcpApp } : {}),
  }
}

export function collectChatDeliveredUiArtifacts(
  toolCalls: readonly Pick<ToolCall, 'name' | 'status' | 'result' | 'displayJson'>[],
): ChatDeliveredUiArtifact[] {
  const artifacts: ChatDeliveredUiArtifact[] = []
  const seenKeys = new Set<string>()
  for (const call of toolCalls) {
    if (call.status !== 'completed') continue
    if (call.name === PUBLISH_UI_TOOL_NAME) {
      const delivery = readChatUiArtifactDeliveryResult(call.result)
      if (!delivery) continue
      const key = `${delivery.artifactId}@${delivery.revision}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      artifacts.push({
        artifactId: delivery.artifactId,
        revision: delivery.revision,
        bundleDigest: delivery.bundleDigest,
        entry: delivery.entry,
        title: delivery.title,
        summaryText: delivery.summaryText,
        preferredLayout: delivery.preferredLayout,
        ...(delivery.draftSlug ? { draftSlug: delivery.draftSlug } : {}),
      })
      continue
    }
    if (typeof call.displayJson === 'string' && call.displayJson.includes('"uiArtifact"')) {
      const parsedDisplay = parseRecord(call.displayJson)
      const uiArtifact = parsedDisplay ? projectChatDeliveredUiArtifact(parsedDisplay.uiArtifact) : undefined
      if (!uiArtifact) continue
      const key = `${uiArtifact.artifactId}@${uiArtifact.revision}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      artifacts.push(uiArtifact)
    }
  }
  return artifacts
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

export function parseGenUiFrameMessage(raw: unknown): GenUiFrameMessage | null {
  if (!isRecord(raw) || raw.channel !== 'hbs:gen-ui' || typeof raw.type !== 'string') return null
  switch (raw.type) {
    case 'ui:ready':
      return { type: 'ui:ready' }
    case 'ui:resize': {
      if (typeof raw.height !== 'number' || !Number.isFinite(raw.height) || raw.height <= 0) return null
      const width =
        typeof raw.width === 'number' && Number.isFinite(raw.width) && raw.width > 0
          ? Math.round(Math.min(Math.max(raw.width, 120), 4096))
          : undefined
      return {
        type: 'ui:resize',
        height: Math.round(Math.min(Math.max(raw.height, 96), 12000)),
        ...(width !== undefined ? { width } : {}),
      }
    }
    case 'ui:set-state': {
      let uiState: Record<string, unknown> | null | undefined
      if (raw.uiState === null) {
        uiState = null
      } else if (raw.uiState !== undefined) {
        if (!isRecord(raw.uiState)) return null
        let serialized: string
        try {
          serialized = JSON.stringify(raw.uiState)
        } catch {
          return null
        }
        if (utf8ByteLength(serialized) > GEN_UI_MAX_UI_STATE_BYTES) return null
        uiState = JSON.parse(serialized) as Record<string, unknown>
      }
      let modelSummary: string | null | undefined
      if (raw.modelSummary === null) {
        modelSummary = null
      } else if (raw.modelSummary !== undefined) {
        if (typeof raw.modelSummary !== 'string') return null
        const trimmed = raw.modelSummary.trim()
        if (utf8ByteLength(trimmed) > GEN_UI_MAX_MODEL_SUMMARY_BYTES) return null
        modelSummary = trimmed || null
      }
      return {
        type: 'ui:set-state',
        ...(uiState !== undefined ? { uiState } : {}),
        ...(modelSummary !== undefined ? { modelSummary } : {}),
      }
    }
    case 'ui:draft-action': {
      if (raw.mode !== 'attach_quote' && raw.mode !== 'fill_prompt') return null
      const summaryText = typeof raw.summaryText === 'string' ? raw.summaryText.trim() : undefined
      const promptText = typeof raw.promptText === 'string' ? raw.promptText.trim() : undefined
      const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 120) : undefined
      if (!summaryText && !promptText) return null
      return {
        type: 'ui:draft-action',
        mode: raw.mode,
        ...(summaryText ? { summaryText } : {}),
        ...(promptText ? { promptText } : {}),
        ...(label ? { label } : {}),
      }
    }
    default:
      return null
  }
}
