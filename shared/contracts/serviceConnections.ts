// SPDX-License-Identifier: MPL-2.0
import { parseWebSearchConnectionTestRequest, type WebSearchConnectionTestRequest, type WebSearchProviderId, type WebSearchSettingsDto } from './webSearch'
import type { WebSearchExecutionPreference } from '../tools/toolExecutionPlan'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'
import type { McpAvailability, McpTrustedRuntimeProjection } from './mcpAvailability'
import { isValidHostTimerDelayMs } from '../runtime/hostTimerDelay'

/** Portable connection configuration. Secrets are resolved by the platform Host. */
export type McpRemoteAuthentication =
  | { type: 'none' }
  | { type: 'header'; headerName: string; credentialId?: string; prefix?: string }
  | { type: 'oauth'; clientId?: string; clientMetadataUrl?: string; clientSecretRef?: string; issuer?: string; scopes?: string[]; callbackPort?: number }

export type McpAuthenticationState = 'none' | 'configured' | 'needs_auth' | 'needs_client_configuration' | 'authorizing' | 'authenticated' | 'insufficient_scope' | 'failed' | 'cancelled'
export interface McpAuthenticationSummary {
  serverId: string
  state: McpAuthenticationState
  operationId?: string
  authorizationUrl?: string
  error?: string
  scopes?: string[]
}
export interface ServiceConnectionSummary {
  serverId: string
  name: string
  url: string
  enabled: boolean
  source: string
  authentication: McpAuthenticationSummary
  configuration: McpRemoteAuthentication
  /** Retained unsupported transports are observable, not executable compatibility modes. */
  transport?: 'http' | 'stdio' | 'sse' | 'ws' | 'custom'
  stdio?: { runtimeId?: string; args: string[]; cwd?: string; plainEnv: Record<string, string>; credentialNames: string[] }
  availability?: McpAvailability
  editable?: boolean
  removable?: boolean
  toolTimeoutMs?: number
  toolTimeoutOverrideMs?: number
  installationId?: string
  extensionServerId?: string
  /** A retained configuration alias for the same installed service, not another installation. */
  configurationAliasFor?: string
  tools?: Array<{ key: string; name: string; title?: string; description?: string }>
  toolsCheckedAt?: string
  serverInfo?: { name?: string; version?: string }
  inspectionError?: string
}
export type ServiceCredentialTarget =
  | { kind: 'search'; providerId: Exclude<WebSearchProviderId, 'disabled'> }
  | { kind: 'mcp-header' | 'mcp-client'; serverId: string }
  | { kind: 'mcp-env'; serverId: string; name: string }
export interface ServiceCredentialPrompt {
  requestId: string
  title: string
  destination: string
  instructions?: string
  secretLabel?: string
  placeholder?: string
  submitLabel?: string
  hint?: string
  mode?: 'secret' | 'browser_login'
  guideUrl?: string
  guideLabel?: string
  externalGuideLabel?: string
  secretarySessionId?: string
}
export interface ServiceCredentialReplyInput {
  requestId: string
  value?: string
  cancelled?: boolean
  confirmed?: boolean
  openGuide?: 'builtin' | 'external'
}
export type ServiceConfigurationRequest =
  | { action: 'list' }
  | { action: 'runtimes' }
  | { action: 'search'; providerId: WebSearchProviderId; enabled?: boolean; active?: boolean; maxResults?: number; execution?: WebSearchExecutionPreference }
  | { action: 'mcp'; serverId?: string; name?: string; url?: string; httpHeaders?: { key: string; value: string }[]; enabled?: boolean; authentication?: McpRemoteAuthentication; mount?: boolean }
  | { action: 'stdio'; serverId?: string; name?: string; runtimeId?: string; args?: string[]; cwd?: string; plainEnv?: { key: string; value: string }[]; enabled?: boolean; mount?: boolean }
  | { action: 'mount'; serverId: string; mount: boolean }
  | { action: 'tool_timeout'; serverId: string; toolTimeoutMs: number | null }
  | { action: 'delete'; serverId: string }
  | { action: 'credential'; target: ServiceCredentialTarget; environmentVariable?: string }
  | { action: 'authenticate' | 'logout' | 'inspect'; serverId: string }
  | { action: 'cancel_auth'; serverId: string; operationId: string }
  | ({ action: 'test_search' } & WebSearchConnectionTestRequest)
export interface ServiceConfigurationResult {
  status: 'completed' | 'needs_input' | 'partial' | 'blocked' | 'cancelled' | 'failed' | 'completion_unknown'
  configurationSaved?: boolean
  /** Exact HTTP MCP connection committed by this request, even if a later mount fails. */
  configuredMcpServerId?: string
  message?: string
  parameterError?: { code: 'service_configuration_field_invalid'; action?: string; field: string; allowedFields: readonly string[] }
  search?: WebSearchSettingsDto
  connections?: ServiceConnectionSummary[]
  /** Listing completeness; scan diagnostics redact private paths and secrets. */
  connectionInventory?: {
    complete: boolean
    errors: { scope: 'system' | 'profile' | 'workspace'; reasonCode: string; manifestPath?: string; detail?: string }[]
  }
  authentication?: McpAuthenticationSummary
  runtimes?: McpTrustedRuntimeProjection[]
  availability?: McpAvailability
  /** Public inspection/connection-test result only. */
  verification?: unknown
}

export const SERVICE_CONNECTION_CHANNELS = {
  execute: 'services:configure', changed: 'services:changed', credentialPrompt: 'services:credential-prompt',
  credentialReply: 'services:credential-reply', credentialClosed: 'services:credential-closed',
  credentialReady: 'services:credential-ready',
} as const
export const CONFIGURE_SERVICE_TOOL_NAME = 'configure_service'

export const CONFIGURE_SERVICE_DESCRIPTION = 'Manage web search and MCP connections. Use list first to inspect availability, authentication and session mount state. mcp creates or updates Streamable HTTP/HTTPS connections (including plugin URL/header/enabled overrides); stdio creates or updates local launches using a runtimeId from runtimes, args and cwd (or updates plugin enabled/plainEnv overrides). credential securely stores secrets via Host prompt or an explicitly named environmentVariable (search, mcp-header, mcp-client, or mcp-env, including plugin MCPs); never pass raw secrets in arguments, URLs, httpHeaders or plainEnv. authenticate starts OAuth (supporting automatic 401 discovery, RFC 7591 DCR, CIMD, or clientId); cancel_auth and logout manage local auth state. mount selects/unselects a server for the next turn; tool_timeout sets or resets per-server tool timeout; inspect verifies connectivity and tools; test_search tests a search provider; delete removes local profile/workspace definitions.'

export function serviceConfigurationToolParameters() {
  return { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['list', 'runtimes', 'search', 'mcp', 'stdio', 'mount', 'tool_timeout', 'delete', 'credential', 'authenticate', 'cancel_auth', 'logout', 'inspect', 'test_search'], description: 'Choose one action and omit fields belonging to other actions.' },
    providerId: { type: 'string', enum: ['disabled', 'brave', 'exa', 'tavily', 'serper'], description: 'Required for search; optional for test_search.' },
    enabled: { type: 'boolean', description: 'search, mcp or stdio only.' }, active: { type: 'boolean', description: 'search only: select this search provider.' }, maxResults: { type: 'integer', minimum: 1, description: 'search only.' },
    execution: { type: 'string', enum: ['auto', 'host', 'provider', 'off'], description: 'search only.' },
    serverId: { type: 'string', description: 'Required for mount, tool_timeout, delete, authenticate, cancel_auth, logout and inspect. Supply to edit or omit to create for mcp/stdio.' },
    toolTimeoutMs: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }], description: 'tool_timeout only. Milliseconds or null to reset default.' },
    name: { type: 'string', description: 'mcp or stdio only; required when creating a connection.' }, url: { type: 'string', description: 'mcp only; HTTP or HTTPS endpoint.' },
    httpHeaders: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, value: { type: 'string' } }, additionalProperties: false, required: ['key', 'value'] }, description: 'mcp only. Public HTTP headers; use credential with mcp-header for secrets.' },
    mount: { type: 'boolean', description: 'mcp or stdio optional; required for mount.' }, operationId: { type: 'string', description: 'cancel_auth only.' },
    runtimeId: { type: 'string', description: 'stdio only; choose an ID from runtimes.' },
    args: { type: 'array', items: { type: 'string' }, description: 'stdio only; launch arguments.' }, cwd: { type: 'string', description: 'stdio only; absolute working directory.' },
    plainEnv: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, value: { type: 'string' } }, additionalProperties: false, required: ['key', 'value'] }, description: 'stdio only. Public environment variables; use credential with mcp-env for secrets.' },
    authentication: { type: 'object', description: 'mcp only. Omit for stdio.', additionalProperties: false, required: ['type'], properties: {
      type: { type: 'string', enum: ['none', 'header', 'oauth'] }, headerName: { type: 'string' }, credentialId: { type: 'string' }, prefix: { type: 'string' },
      clientId: { type: 'string' }, clientMetadataUrl: { type: 'string' }, clientSecretRef: { type: 'string' }, issuer: { type: 'string' },
      scopes: { type: 'array', items: { type: 'string' } }, callbackPort: { type: 'integer', minimum: 1, maximum: 65535 },
    } },
    target: { type: 'object', description: 'credential only.', additionalProperties: false, required: ['kind'], properties: {
      kind: { type: 'string', enum: ['search', 'mcp-header', 'mcp-client', 'mcp-env'] }, providerId: { type: 'string', enum: ['brave', 'exa', 'tavily', 'serper'] }, serverId: { type: 'string' }, name: { type: 'string' },
    } }, environmentVariable: { type: 'string', description: 'credential only. Environment variable name to import on the Host.' },
  } } as const
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('service_configuration_invalid')
  return value as Record<string, unknown>
}
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && !/[\0\r\n]/.test(value)

function isSafeFieldName(field: string): boolean {
  return field.length > 0
    && field.length <= 48
    && /^[A-Za-z_$][A-Za-z0-9_$-]*$/u.test(field)
    && !/^(?:sk-|pk-|rk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|eyJ|ak-)/iu.test(field)
}

export class ServiceConfigurationFieldError extends Error {
  readonly details: NonNullable<ServiceConfigurationResult['parameterError']>
  readonly explanation: string
  constructor(field: string, allowedFields: readonly string[], action?: string, container?: string) {
    super('service_configuration_field_invalid')
    // Name ordinary JSON identifiers directly; redact paths or pasted secret-like keys.
    const publicField = isSafeFieldName(field) ? field : undefined
    const location = container ? ` in ${JSON.stringify(container)}` : action ? ` for action ${JSON.stringify(action)}` : ''
    this.explanation = `${this.message}: ${publicField ? `Field ${JSON.stringify(publicField)}` : 'An unrecognized field'} is not allowed${location}. Remove it. Allowed fields: ${allowedFields.join(', ')}.`
    const fieldName = publicField ?? '[unrecognized]'
    this.details = { code: 'service_configuration_field_invalid', ...(action ? { action } : {}), field: container ? `${container}.${fieldName}` : fieldName, allowedFields: [...allowedFields] }
  }
}

function stripNullOptionals(
  value: Record<string, unknown>,
  allowed: readonly string[],
  preserveNull: readonly string[] = [],
): Record<string, unknown> {
  let cloned: Record<string, unknown> | undefined
  for (const key of allowed) {
    if (value[key] === null && !preserveNull.includes(key)) {
      cloned ??= { ...value }
      delete cloned[key]
    }
  }
  return cloned ?? value
}

function keys(value: Record<string, unknown>, allowed: readonly string[], container?: string) {
  const field = Object.keys(value).find(key => !allowed.includes(key))
  if (field !== undefined) throw new ServiceConfigurationFieldError(field, allowed, !container && typeof value.action === 'string' ? value.action : undefined, container)
}
/** Matches the MCP SDK's local-development exception for OAuth endpoints. */
export function isMcpLoopbackHttpUrl(url: Readonly<{ protocol: string; hostname: string }>): boolean {
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname.endsWith('.localhost')
    || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1')
}

/** A CIMD identifier is compared verbatim. URL parsing alone erases dot segments and empty userinfo/fragments. */
export function assertMcpClientMetadataUrl(value: string): void {
  const url = parseRuntimeUrl(value)
  const path = /^https:\/\/[^/?#@]+(\/[^?#]*)(?:\?[^#]*)?$/iu.exec(value)?.[1]
  if (!url || url.protocol !== 'https:' || !path || path === '/' || /[\s\\]/u.test(value)
    || path.split('/').some(segment => /^(?:\.|%2e){1,2}$/iu.test(segment))) {
    throw new Error('mcp_oauth_url_invalid')
  }
}

export function parseMcpRemoteAuthentication(value: unknown): McpRemoteAuthentication {
  const raw = object(value)
  if (raw.type === 'none') {
    keys(raw, ['type'], 'authentication')
    return { type: 'none' }
  }
  if (raw.type === 'header') {
    const allowed = ['type', 'headerName', 'credentialId', 'prefix'] as const
    keys(raw, allowed, 'authentication')
    const row = stripNullOptionals(raw, ['credentialId', 'prefix'])
    if (!text(row.headerName) || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(row.headerName)
      || row.credentialId !== undefined && !text(row.credentialId) || row.prefix !== undefined && (typeof row.prefix !== 'string' || /[\r\n\0]/.test(row.prefix))) throw new Error('mcp_header_configuration_invalid')
    return row as unknown as McpRemoteAuthentication
  }
  if (raw.type !== 'oauth') throw new Error('mcp_authentication_type_invalid')
  const allowed = ['type', 'clientId', 'clientMetadataUrl', 'clientSecretRef', 'issuer', 'scopes', 'callbackPort'] as const
  keys(raw, allowed, 'authentication')
  const row = stripNullOptionals(raw, ['clientId', 'clientMetadataUrl', 'clientSecretRef', 'issuer', 'scopes', 'callbackPort'])
  for (const field of ['clientId', 'clientMetadataUrl', 'clientSecretRef', 'issuer']) if (row[field] !== undefined && !text(row[field])) throw new Error('mcp_oauth_configuration_invalid')
  if (row.clientSecretRef && !row.issuer) throw new Error('mcp_client_secret_issuer_required')
  if (row.scopes !== undefined && (!Array.isArray(row.scopes) || row.scopes.some(scope => !text(scope) || /\s/.test(scope)))) throw new Error('mcp_oauth_scopes_invalid')
  if (row.callbackPort !== undefined && (typeof row.callbackPort !== 'number' || !Number.isInteger(row.callbackPort) || row.callbackPort < 1 || row.callbackPort > 65535)) throw new Error('mcp_oauth_callback_port_invalid')
  if (typeof row.clientMetadataUrl === 'string') assertMcpClientMetadataUrl(row.clientMetadataUrl)
  if (typeof row.issuer === 'string') {
    const url = parseRuntimeUrl(row.issuer)
    if (!url || url.protocol !== 'https:' && !isMcpLoopbackHttpUrl(url)
      || url.username || url.password || url.hash) throw new Error('mcp_oauth_url_invalid')
  }
  return row as unknown as McpRemoteAuthentication
}

const PROTECTED_HTTP_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'cookie',
  'host',
  'mcp-session-id',
  'proxy-authorization',
  'transfer-encoding',
])

export function parseServiceConfigurationRequest(value: unknown): ServiceConfigurationRequest {
  const raw = object(value)
  const action = raw.action
  if (action === 'list' || action === 'runtimes') { keys(raw, ['action']); return { action } }
  if (action === 'stdio') {
    const allowed = ['action', 'serverId', 'name', 'runtimeId', 'args', 'cwd', 'plainEnv', 'enabled', 'mount'] as const
    keys(raw, allowed)
    const row = stripNullOptionals(raw, ['serverId', 'name', 'runtimeId', 'args', 'cwd', 'plainEnv', 'enabled', 'mount'])
    for (const field of ['serverId', 'name', 'runtimeId', 'cwd']) if (row[field] !== undefined && !text(row[field])) throw new Error('mcp_stdio_configuration_invalid')
    if (!row.serverId && (!text(row.name) || !text(row.runtimeId) || !text(row.cwd))) throw new Error('mcp_stdio_configuration_invalid')
    if (row.args !== undefined && (!Array.isArray(row.args) || row.args.some(arg => typeof arg !== 'string' || arg.includes('\0')))) throw new Error('mcp_stdio_arguments_invalid')
    if (row.plainEnv !== undefined) {
      if (!Array.isArray(row.plainEnv)) throw new Error('mcp_plain_environment_invalid')
      const seen = new Set<string>()
      for (const [index, entry] of row.plainEnv.entries()) {
        const item = object(entry); keys(item, ['key', 'value'], `plainEnv[${index}]`)
        if (typeof item.key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.key) || seen.has(item.key) || typeof item.value !== 'string' || item.value.includes('\0')) throw new Error('mcp_plain_environment_invalid')
        seen.add(item.key)
      }
    }
    for (const field of ['enabled', 'mount']) if (row[field] !== undefined && typeof row[field] !== 'boolean') throw new Error('mcp_configuration_invalid')
    return row as unknown as ServiceConfigurationRequest
  }
  if (action === 'tool_timeout') {
    keys(raw, ['action', 'serverId', 'toolTimeoutMs'])
    if (!text(raw.serverId) || raw.toolTimeoutMs !== null && !isValidHostTimerDelayMs(raw.toolTimeoutMs)) throw new Error('mcp_tool_timeout_invalid')
    return raw as unknown as ServiceConfigurationRequest
  }
  if (action === 'mount' || action === 'delete') {
    keys(raw, action === 'mount' ? ['action', 'serverId', 'mount'] : ['action', 'serverId'])
    if (!text(raw.serverId) || action === 'mount' && typeof raw.mount !== 'boolean') throw new Error('service_connection_required')
    return raw as unknown as ServiceConfigurationRequest
  }
  if (action === 'test_search') {
    keys(raw, ['action', 'providerId'])
    const row = stripNullOptionals(raw, ['providerId'])
    return { action, ...parseWebSearchConnectionTestRequest({ providerId: row.providerId }) }
  }
  if (action === 'search') {
    const allowed = ['action', 'providerId', 'enabled', 'active', 'maxResults', 'execution'] as const
    keys(raw, allowed)
    const row = stripNullOptionals(raw, ['enabled', 'active', 'maxResults', 'execution'])
    if (!['disabled', 'brave', 'exa', 'tavily', 'serper'].includes(String(row.providerId))) throw new Error('web_search_provider_invalid')
    if (row.execution !== undefined && !['auto', 'host', 'provider', 'off'].includes(String(row.execution))) throw new Error('web_search_execution_invalid')
    for (const field of ['enabled', 'active']) if (row[field] !== undefined && typeof row[field] !== 'boolean') throw new Error('service_configuration_invalid')
    if (row.maxResults !== undefined && (typeof row.maxResults !== 'number' || !Number.isInteger(row.maxResults) || row.maxResults < 1)) throw new Error('service_configuration_invalid')
    return row as unknown as ServiceConfigurationRequest
  }
  if (action === 'mcp') {
    const allowed = ['action', 'serverId', 'name', 'url', 'httpHeaders', 'enabled', 'authentication', 'mount'] as const
    keys(raw, allowed)
    const row = stripNullOptionals(raw, ['serverId', 'name', 'url', 'httpHeaders', 'enabled', 'authentication', 'mount'])
    if (row.serverId !== undefined && !text(row.serverId) || !row.serverId && (!text(row.name) || !text(row.url))
      || row.name !== undefined && !text(row.name) || row.url !== undefined && !text(row.url)) throw new Error('mcp_configuration_invalid')
    if (typeof row.url === 'string') { const url = parseRuntimeUrl(row.url); if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('mcp_remote_url_invalid') }
    if (row.httpHeaders !== undefined) {
      if (!Array.isArray(row.httpHeaders)) throw new Error('mcp_remote_headers_invalid')
      const seen = new Set<string>()
      for (const [index, entry] of row.httpHeaders.entries()) {
        const item = object(entry); keys(item, ['key', 'value'], `httpHeaders[${index}]`)
        if (!text(item.key) || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(item.key) || typeof item.value !== 'string' || /[\0\r\n]/.test(item.value)) {
          throw new Error('mcp_remote_headers_invalid')
        }
        const lower = item.key.trim().toLowerCase()
        if (PROTECTED_HTTP_HEADERS.has(lower)) throw new Error('mcp_remote_protected_header_unsupported')
        if (seen.has(lower)) throw new Error('mcp_remote_headers_invalid')
        seen.add(lower)
      }
    }
    for (const field of ['enabled', 'mount']) if (row[field] !== undefined && typeof row[field] !== 'boolean') throw new Error('mcp_configuration_invalid')
    if (row.authentication !== undefined) row.authentication = parseMcpRemoteAuthentication(row.authentication)
    return row as unknown as ServiceConfigurationRequest
  }
  if (action === 'credential') {
    keys(raw, ['action', 'target', 'environmentVariable'])
    const row = stripNullOptionals(raw, ['environmentVariable'])
    const targetRaw = object(row.target)
    keys(targetRaw, targetRaw.kind === 'mcp-env' ? ['kind', 'serverId', 'name'] : ['kind', 'providerId', 'serverId'], 'target')
    const target = stripNullOptionals(targetRaw, ['providerId', 'serverId'])
    row.target = target
    if (target.kind === 'search') {
      if (!['brave', 'exa', 'tavily', 'serper'].includes(String(target.providerId)) || target.serverId !== undefined) throw new Error('service_credential_target_invalid')
    } else if (!['mcp-header', 'mcp-client', 'mcp-env'].includes(String(target.kind)) || !text(target.serverId) || target.providerId !== undefined
      || target.kind === 'mcp-env' && (typeof target.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target.name))) throw new Error('service_credential_target_invalid')
    if (row.environmentVariable !== undefined && (typeof row.environmentVariable !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.environmentVariable))) throw new Error('service_environment_name_invalid')
    return row as unknown as ServiceConfigurationRequest
  }
  if (action === 'authenticate' || action === 'logout' || action === 'inspect' || action === 'cancel_auth') {
    keys(raw, action === 'cancel_auth' ? ['action', 'serverId', 'operationId'] : ['action', 'serverId'])
    if (!text(raw.serverId) || action === 'cancel_auth' && !text(raw.operationId)) throw new Error('service_connection_required')
    return raw as unknown as ServiceConfigurationRequest
  }
  throw new Error('service_action_invalid')
}
