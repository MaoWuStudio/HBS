// SPDX-License-Identifier: MPL-2.0
// The MPL identifier covers HBS contributions. The metadata readers and permission
// mapping correspond in part to ZCode's Apache-2.0 MCP Apps implementation.
// HBS normalizes origins and freezes the resulting policy objects. See
// third_party/zcode/SOURCE.md for the comparison, license and notice.

import { utf8ByteLength } from '../runtime/utf8'

export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui' as const
export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26' as const
export const MCP_APPS_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app' as const
export const MCP_APPS_LEGACY_RESOURCE_URI_META_KEY = 'ui/resourceUri' as const
export const MCP_APPS_UI_RESOURCE_SCHEME = 'ui://' as const
export const MCP_APPS_RESOURCE_URI_MAX_CHARS = 2048
export const MCP_APPS_HTML_MAX_BYTES = 16 * 1024 * 1024
export const MCP_APPS_HTML_MIME_TYPES = [MCP_APPS_RESOURCE_MIME_TYPE, 'text/html'] as const

export type McpAppsDisplayMode = 'inline' | 'fullscreen' | 'pip'
export type McpAppsToolVisibility = 'model' | 'app'
export const MCP_APPS_DEFAULT_TOOL_VISIBILITY: readonly McpAppsToolVisibility[] = ['model', 'app']

export const MCP_APPS_RESOURCE_PERMISSIONS = [
  'camera',
  'microphone',
  'geolocation',
  'clipboardWrite',
] as const
export type McpAppsResourcePermission = (typeof MCP_APPS_RESOURCE_PERMISSIONS)[number]

const MCP_APPS_IFRAME_ALLOW_TOKENS: Readonly<Record<McpAppsResourcePermission, string>> = Object.freeze({
  camera: 'camera',
  microphone: 'microphone',
  geolocation: 'geolocation',
  clipboardWrite: 'clipboard-write',
})

export type McpAppsClientCapability = { mimeTypes: string[] }

export function buildMcpAppsClientCapabilities(): {
  extensions: { [extensionId: string]: McpAppsClientCapability }
} {
  return {
    extensions: {
      [MCP_APPS_EXTENSION_ID]: {
        mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
      },
    },
  }
}

export interface McpToolUiCsp {
  readonly connectDomains?: readonly string[]
  readonly resourceDomains?: readonly string[]
  readonly frameDomains?: readonly string[]
  readonly baseUriDomains?: readonly string[]
}

export interface McpToolUiDescriptor {
  readonly resourceUri: string
  readonly visibility: readonly McpAppsToolVisibility[]
  readonly preferredDisplayMode?: McpAppsDisplayMode
  readonly csp?: McpToolUiCsp
  readonly prefersBorder?: boolean
}

export interface McpAppResourceMeta {
  readonly csp?: McpToolUiCsp
  readonly permissions?: readonly McpAppsResourcePermission[]
  readonly prefersBorder?: boolean
  readonly heightHint?: number
  readonly minFrameHeight?: number
}

export interface McpAppInitialToolFeed {
  readonly toolName: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly result: {
    readonly content: readonly Readonly<Record<string, unknown>>[]
    readonly structuredContent?: unknown
    readonly isError?: boolean
    readonly _meta?: Readonly<Record<string, unknown>>
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readResourceUri(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith(MCP_APPS_UI_RESOURCE_SCHEME)) return null
  if (trimmed.length <= MCP_APPS_UI_RESOURCE_SCHEME.length || trimmed.length > MCP_APPS_RESOURCE_URI_MAX_CHARS) {
    return null
  }
  if (/[\0\r\n]/u.test(trimmed)) return null
  return trimmed
}

function readVisibility(value: unknown): McpAppsToolVisibility[] {
  if (!Array.isArray(value)) return [...MCP_APPS_DEFAULT_TOOL_VISIBILITY]
  // If visibility is explicitly declared as an array, keep valid targets; an explicit empty or non-model array hides from model.
  const filtered = value.filter((entry): entry is McpAppsToolVisibility => entry === 'model' || entry === 'app')
  if (value.length === 0) return []
  return filtered.length > 0 ? [...new Set(filtered)] : []
}

export function readMcpToolVisibility(meta: unknown): McpAppsToolVisibility[] {
  const ui = asRecord(asRecord(meta)?.ui)
  if (!ui || ui.visibility === undefined) return [...MCP_APPS_DEFAULT_TOOL_VISIBILITY]
  return readVisibility(ui.visibility)
}

/**
 * Tools without `_meta.ui.visibility` remain visible to both model and app.
 * Tools declaring `visibility` (such as `["app"]`) are excluded from the model tool table unless `"model"` is present.
 */
export function isMcpToolModelVisible(meta: unknown): boolean {
  return readMcpToolVisibility(meta).includes('model')
}

export function isMcpToolAppCallable(meta: unknown): boolean {
  return readMcpToolVisibility(meta).includes('app')
}

const MCP_APP_CSP_FORBIDDEN_CHARS_RE = /[\s;,'"*\\\u0000-\u001f\u007f]/u
const MCP_APP_CSP_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu

export function normalizeMcpAppCspOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || MCP_APP_CSP_FORBIDDEN_CHARS_RE.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  const loopback = parsed.hostname === '127.0.0.1' && (parsed.protocol === 'http:' || parsed.protocol === 'ws:')
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:' && !loopback) {
    return null
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null
  if (parsed.port && !/^\d{1,5}$/.test(parsed.port)) return null
  if (!loopback && !MCP_APP_CSP_HOSTNAME_RE.test(parsed.hostname)) {
    return null
  }
  const origin = `${parsed.protocol}//${parsed.host}`
  if (MCP_APP_CSP_FORBIDDEN_CHARS_RE.test(origin)) return null
  return origin
}

function readOriginList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const normalized = value.map(normalizeMcpAppCspOrigin).filter((origin): origin is string => origin !== null)
  return normalized.length > 0 ? [...new Set(normalized)] : undefined
}

function readCsp(
  modern: Record<string, unknown> | null,
  legacy: Record<string, unknown> | null,
): McpToolUiCsp | undefined {
  const pick = (camel: string, snake: string) =>
    readOriginList(modern?.[camel])
    ?? readOriginList(legacy?.[camel])
    ?? readOriginList(legacy?.[snake])
  const connectDomains = pick('connectDomains', 'connect_domains')
  const resourceDomains = pick('resourceDomains', 'resource_domains')
  const frameDomains = pick('frameDomains', 'frame_domains')
  const baseUriDomains = pick('baseUriDomains', 'base_uri_domains')
  if (!connectDomains && !resourceDomains && !frameDomains && !baseUriDomains) {
    return undefined
  }
  return Object.freeze({
    ...(connectDomains ? { connectDomains: Object.freeze(connectDomains) } : {}),
    ...(resourceDomains ? { resourceDomains: Object.freeze(resourceDomains) } : {}),
    ...(frameDomains ? { frameDomains: Object.freeze(frameDomains) } : {}),
    ...(baseUriDomains ? { baseUriDomains: Object.freeze(baseUriDomains) } : {}),
  })
}

export function mergeMcpAppCsp(
  resourceCsp: McpToolUiCsp | undefined,
  toolCsp: McpToolUiCsp | undefined,
): McpToolUiCsp | undefined {
  // Per MCP Apps specification, resource-level CSP takes precedence when declared; tool-level CSP serves as fallback.
  if (resourceCsp) return resourceCsp
  return toolCsp
}

function readDisplayMode(value: unknown): McpAppsDisplayMode | undefined {
  return value === 'inline' || value === 'fullscreen' || value === 'pip' ? value : undefined
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined
}

export function normalizeMcpAppResourcePermissions(value: unknown): McpAppsResourcePermission[] {
  if (Array.isArray(value)) {
    const allowed = value.filter((item): item is McpAppsResourcePermission => (
      MCP_APPS_RESOURCE_PERMISSIONS.includes(item as McpAppsResourcePermission)
    ))
    return MCP_APPS_RESOURCE_PERMISSIONS.filter((perm) => allowed.includes(perm))
  }
  const record = asRecord(value)
  if (!record) return []
  return MCP_APPS_RESOURCE_PERMISSIONS.filter((perm) => record[perm] === true || asRecord(record[perm]) !== null)
}

export function buildMcpAppsIframeAllow(
  permissions: readonly McpAppsResourcePermission[] | undefined,
): string {
  if (!permissions?.length) return ''
  return MCP_APPS_RESOURCE_PERMISSIONS
    .filter((key) => permissions.includes(key))
    .map((key) => MCP_APPS_IFRAME_ALLOW_TOKENS[key])
    .join('; ')
}

export function normalizeMcpToolUiMeta(meta: unknown): McpToolUiDescriptor | null {
  const root = asRecord(meta)
  if (!root) return null
  const ui = asRecord(root.ui)
  const resourceUri =
    readResourceUri(ui?.resourceUri)
    ?? readResourceUri(root[MCP_APPS_LEGACY_RESOURCE_URI_META_KEY])
    ?? readResourceUri(root['openai/outputTemplate'])
  if (!resourceUri) return null

  const visibility = readMcpToolVisibility(meta)
  const preferredDisplayMode =
    readDisplayMode(ui?.preferredDisplayMode)
    ?? readDisplayMode(asRecord(root['openai/ui'])?.preferredModelDisplayMode)
  const csp = readCsp(asRecord(ui?.csp), asRecord(root['openai/widgetCSP']))
  const prefersBorder = typeof ui?.prefersBorder === 'boolean'
    ? ui.prefersBorder
    : typeof root['openai/widgetPrefersBorder'] === 'boolean'
      ? root['openai/widgetPrefersBorder']
      : undefined

  return Object.freeze({
    resourceUri,
    visibility: Object.freeze(visibility),
    ...(preferredDisplayMode ? { preferredDisplayMode } : {}),
    ...(csp ? { csp } : {}),
    ...(prefersBorder !== undefined ? { prefersBorder } : {}),
  })
}

export function normalizeMcpAppResourceMeta(meta: unknown): McpAppResourceMeta | null {
  const root = asRecord(meta)
  if (!root) return null
  const ui = asRecord(root.ui)
  const csp = readCsp(asRecord(ui?.csp), asRecord(root['openai/widgetCSP']))
  const permissions = normalizeMcpAppResourcePermissions(ui?.permissions)
  const prefersBorder = typeof ui?.prefersBorder === 'boolean'
    ? ui.prefersBorder
    : typeof root['openai/widgetPrefersBorder'] === 'boolean'
      ? root['openai/widgetPrefersBorder']
      : undefined
  const heightHint = readPositiveInt(ui?.heightHint ?? root['openai/widgetHeightHint'])
  const minFrameHeight = readPositiveInt(ui?.minFrameHeight ?? root['openai/widgetMinFrameHeight'])

  if (!csp && !permissions.length && prefersBorder === undefined && heightHint === undefined && minFrameHeight === undefined) {
    return null
  }
  return Object.freeze({
    ...(csp ? { csp } : {}),
    ...(permissions.length ? { permissions: Object.freeze(permissions) } : {}),
    ...(prefersBorder !== undefined ? { prefersBorder } : {}),
    ...(heightHint !== undefined ? { heightHint } : {}),
    ...(minFrameHeight !== undefined ? { minFrameHeight } : {}),
  })
}

export function isAllowedMcpAppHtmlMimeType(mimeType: unknown): boolean {
  if (mimeType === undefined || mimeType === null || mimeType === '') return true
  if (typeof mimeType !== 'string') return false
  const normalized = mimeType.trim().toLowerCase()
  if (normalized === MCP_APPS_RESOURCE_MIME_TYPE) return true
  const bare = normalized.split(';')[0]?.trim()
  return bare === 'text/html'
}

export type McpAppJsonRpcId = string | number

export type ParsedMcpAppJsonRpcMessage =
  | {
      readonly kind: 'request'
      readonly id: McpAppJsonRpcId
      readonly method: string
      readonly params: Record<string, unknown>
    }
  | {
      readonly kind: 'notification'
      readonly method: string
      readonly params: Record<string, unknown>
    }
  | {
      readonly kind: 'response'
      readonly id: McpAppJsonRpcId
      readonly result?: unknown
      readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
    }

export const MCP_JSON_RPC_ERRORS = Object.freeze({
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const)

export function parseMcpAppJsonRpcMessage(raw: unknown): ParsedMcpAppJsonRpcMessage | null {
  const msg = asRecord(raw)
  if (!msg || msg.jsonrpc !== '2.0') return null
  const hasId = typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isFinite(msg.id))
  if (typeof msg.method === 'string' && msg.method.trim()) {
    const params = asRecord(msg.params) ?? {}
    if (hasId) {
      return {
        kind: 'request',
        id: msg.id as McpAppJsonRpcId,
        method: msg.method,
        params,
      }
    }
    return {
      kind: 'notification',
      method: msg.method,
      params,
    }
  }
  if (hasId && ('result' in msg || 'error' in msg)) {
    const err = asRecord(msg.error)
    return {
      kind: 'response',
      id: msg.id as McpAppJsonRpcId,
      ...('result' in msg ? { result: msg.result } : {}),
      ...(err && typeof err.code === 'number' && typeof err.message === 'string'
        ? { error: { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) } }
        : {}),
    }
  }
  return null
}

export function buildMcpAppJsonRpcResult(id: McpAppJsonRpcId, result: unknown): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    result,
  }
}

export function buildMcpAppJsonRpcError(
  id: McpAppJsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  }
}

export function buildMcpAppJsonRpcNotification(
  method: string,
  params: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    method,
    params,
  }
}

export function buildMcpAppsHostCapabilities(): Record<string, unknown> {
  return {
    openLinks: {},
    serverTools: {},
    serverResources: {},
    logging: {},
    message: { text: {} },
    updateModelContext: { text: {}, structuredContent: {} },
    experimental: {
      'hbs/widgetState': {},
    },
  }
}

export function buildMcpAppsStyleVariables(tokens: Readonly<Record<string, string>>): Record<string, string> {
  const vars: Record<string, string> = {}
  const mapPairs: ReadonlyArray<readonly [string, string]> = [
    ['--color-background-primary', '--surface-1'],
    ['--color-background-secondary', '--surface-2'],
    ['--color-background-tertiary', '--app-bg'],
    ['--color-text-primary', '--text-primary'],
    ['--color-text-secondary', '--text-secondary'],
    ['--color-text-tertiary', '--text-tertiary'],
    ['--color-border-primary', '--border-strong'],
    ['--color-border-secondary', '--border-subtle'],
    ['--color-accent-primary', '--accent'],
    ['--font-sans', '--font-ui'],
    ['--font-mono', '--font-mono'],
  ]
  for (const [mcpVar, hbsVar] of mapPairs) {
    const value = tokens[hbsVar]
    if (typeof value === 'string' && value.trim()) {
      vars[mcpVar] = value.trim()
    }
  }
  for (const [key, value] of Object.entries(tokens)) {
    if (key.startsWith('--') && typeof value === 'string' && value.trim()) {
      vars[key] = value.trim()
    }
  }
  return vars
}

export function buildMcpAppsHostContext(input: {
  hbsTheme: string
  locale: string
  displayMode: 'inline' | 'fullscreen'
  availableDisplayModes?: readonly ('inline' | 'fullscreen')[]
  width: number
  maxHeight: number
  tokens: Readonly<Record<string, string>>
  widgetState?: Record<string, unknown> | null
}): Record<string, unknown> {
  const colorScheme: 'light' | 'dark' = input.hbsTheme === 'dark' ? 'dark' : 'light'
  const timeZone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  })()
  return {
    theme: colorScheme,
    hbsTheme: input.hbsTheme,
    locale: input.locale || 'zh-CN',
    displayMode: input.displayMode,
    availableDisplayModes: [...(input.availableDisplayModes ?? ['inline', 'fullscreen'])],
    containerDimensions: {
      width: Math.max(0, Math.round(input.width)),
      maxHeight: Math.max(120, Math.round(input.maxHeight)),
    },
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    platform: 'desktop',
    userAgent: 'HongBaoShu',
    timeZone,
    deviceCapabilities: { hover: true, touch: false },
    styles: {
      variables: buildMcpAppsStyleVariables(input.tokens),
    },
    ...(input.widgetState ? { 'hbs/widgetState': input.widgetState } : {}),
  }
}

export function formatMcpAppModelContextSummary(
  params: Readonly<Record<string, unknown>>,
  maxBytes = 8 * 1024,
): string {
  const parts: string[] = []
  if (Array.isArray(params.content)) {
    for (const block of params.content) {
      const record = asRecord(block)
      if (!record) continue
      if (record.type === 'text' && typeof record.text === 'string' && record.text.trim()) {
        parts.push(record.text.trim())
      }
    }
  }
  if (params.structuredContent !== undefined) {
    try {
      const json = JSON.stringify(params.structuredContent)
      if (json && json !== 'undefined') {
        parts.push(parts.length > 0 ? `structuredContent: ${json}` : json)
      }
    } catch {
      // Ignore non-serializable structuredContent
    }
  }
  const combined = parts.join('\n').trim()
  if (!combined) return ''
  if (utf8ByteLength(combined) <= maxBytes) return combined
  // Trim cleanly by code points within maxBytes without splitting surrogate pairs
  let acc = ''
  let used = 0
  const suffix = '…'
  const suffixBytes = utf8ByteLength(suffix)
  for (const ch of combined) {
    const bytes = utf8ByteLength(ch)
    if (used + bytes + suffixBytes > maxBytes) break
    acc += ch
    used += bytes
  }
  return `${acc}${suffix}`
}
