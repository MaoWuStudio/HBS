// SPDX-License-Identifier: MPL-2.0
import type { RuntimeWebSearchKnownProviderId } from './runtime-web-search-provider-config'
import {
  loadOwnerWebSearchSecretStore,
  replaceOwnerWebSearchSecretStore,
  type OwnerWebSearchSecretRecord,
  type OwnerWebSearchSecretStoreSnapshot,
} from '../../persistence/web-search-secret-store'

export const RUNTIME_WEB_SEARCH_SECRET_STORE_VERSION = '2026-06-15.runtime-web-search-secret-store.v1' as const

export interface RuntimeWebSearchSecretScope {
  sessionId?: string | null
  workspacePath?: string | null
}

export interface RuntimeWebSearchParsedSecretRef {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_SECRET_STORE_VERSION
  providerId: Exclude<RuntimeWebSearchKnownProviderId, 'disabled'>
  secretId: string
  secretRef: string
}

export type RuntimeWebSearchSecretLookupReasonCode =
  | 'web_search_secret_ref_required'
  | 'web_search_secret_ref_blocked'
  | 'web_search_secret_ref_mismatch'
  | 'web_search_secret_scope_required'
  | 'web_search_secret_not_found'
  | 'web_search_secret_store_unavailable'
  | 'web_search_secret_value_blocked'

export type RuntimeWebSearchSecretLookupDecision =
  | {
      status: 'resolved'
      providerId: RuntimeWebSearchParsedSecretRef['providerId']
      apiKey: string
    }
  | {
      status: 'blocked'
      reasonCode: RuntimeWebSearchSecretLookupReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

export type RuntimeWebSearchSecretResolver = (input: {
  providerId: RuntimeWebSearchKnownProviderId
  apiKeyRef?: string
}) => RuntimeWebSearchSecretLookupDecision | Promise<RuntimeWebSearchSecretLookupDecision>

export type RuntimeWebSearchSecretStoreResult =
  | {
      ok: true
      providerId: RuntimeWebSearchParsedSecretRef['providerId']
      hasSecret: true
    }
  | RuntimeWebSearchSecretFailure

type RuntimeWebSearchSecretFailure = {
  ok: false
  reasonCode: RuntimeWebSearchSecretLookupReasonCode
  safeSummary: string
  nextAllowedActions: string[]
}

export type RuntimeWebSearchSecretDeleteResult =
  | {
      ok: true
      providerId: RuntimeWebSearchParsedSecretRef['providerId']
      removed: boolean
    }
  | RuntimeWebSearchSecretFailure

interface StoredRuntimeWebSearchSecret {
  sessionId?: string
  workspacePath?: string
  providerId: RuntimeWebSearchParsedSecretRef['providerId']
  secretId: string
  apiKey: string
  updatedAtMs: number
}

const SECRET_REF_RE = /^secret:web-search:([a-z0-9][a-z0-9-]{1,31}):([a-z0-9][a-z0-9_.:-]{3,95})$/i
const RAW_SECRET_ID_RE = /(?:sk-[a-z0-9]{10,}|gh[pousr]_[a-z0-9_]{20,}|akia[0-9a-z]{16}|secret_[a-z0-9_]+)/i
const SECRET_VALUE_CONTROL_CHAR_RE = /[\0-\x08\x0B\x0C\x0E-\x1F\x7F]/
const SECRET_VALUE_MIN_LENGTH = 8
const SECRET_VALUE_MAX_LENGTH = 4096
const RUNTIME_WEB_SEARCH_SECRET_SCOPE_PREFIX = 'runtime:'
const SECRET_PROVIDER_IDS = new Set<RuntimeWebSearchParsedSecretRef['providerId']>([
  'deepseek',
  'brave',
  'tavily',
  'exa',
  'serper',
  'bing',
  'mock',
])

const webSearchSecretStore = new Map<string, StoredRuntimeWebSearchSecret>()

export function parseRuntimeWebSearchSecretRef(
  value: unknown,
  expectedProviderId?: RuntimeWebSearchKnownProviderId,
): RuntimeWebSearchParsedSecretRef | null {
  if (typeof value !== 'string') {
    return null
  }
  const secretRef = value.trim()
  const match = SECRET_REF_RE.exec(secretRef)
  if (!match) {
    return null
  }
  const providerId = match[1].toLowerCase() as RuntimeWebSearchParsedSecretRef['providerId']
  const secretId = match[2]
  if (!SECRET_PROVIDER_IDS.has(providerId)) {
    return null
  }
  if (RAW_SECRET_ID_RE.test(secretId)) {
    return null
  }
  if (expectedProviderId && providerId !== expectedProviderId) {
    return null
  }
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_SECRET_STORE_VERSION,
    providerId,
    secretId,
    secretRef: `secret:web-search:${providerId}:${secretId}`,
  }
}

export function storeRuntimeWebSearchSecretForScope(input: RuntimeWebSearchSecretScope & {
  apiKeyRef: unknown
  apiKey: unknown
}): RuntimeWebSearchSecretStoreResult {
  const scope = normalizeScope(input)
  if (!scopeHasAnchor(scope)) {
    return secretStoreFailure(
      'web_search_secret_scope_required',
      'Web search secrets require a sessionId or workspacePath scope.',
    )
  }
  const parsedRef = parseRuntimeWebSearchSecretRef(input.apiKeyRef)
  if (!parsedRef) {
    return secretStoreFailure(
      'web_search_secret_ref_blocked',
      'Web search secret refs must use the provider-scoped secret:web-search:<provider>:<id> shape.',
    )
  }
  const apiKey = normalizeApiKey(input.apiKey)
  if (!apiKey) {
    return secretStoreFailure(
      'web_search_secret_value_blocked',
      'Web search secret values must be host-provided bounded strings.',
    )
  }
  const stored: StoredRuntimeWebSearchSecret = {
    ...scope,
    providerId: parsedRef.providerId,
    secretId: parsedRef.secretId,
    apiKey,
    updatedAtMs: Date.now(),
  }
  try {
    const current = loadOwnerWebSearchSecretStore()
    const next = current.filter((entry) => !samePersistedSecretCoordinate(entry, {
      scopeId: persistedRuntimeScopeId(scope),
      providerId: parsedRef.providerId,
      secretId: parsedRef.secretId,
    }))
    next.push(toPersistedSecret(stored))
    const persisted = replaceOwnerWebSearchSecretStore(next)
    hydrateSecretCache(persisted)
  } catch {
    return secretStoreFailure(
      'web_search_secret_store_unavailable',
      'The host-owned Web Search secret store is unavailable.',
    )
  }
  return {
    ok: true,
    providerId: parsedRef.providerId,
    hasSecret: true,
  }
}

export function normalizeRuntimeWebSearchSecretValue(value: unknown): string | null {
  return normalizeApiKey(value)
}

export function lookupRuntimeWebSearchSecretForScope(input: RuntimeWebSearchSecretScope & {
  providerId: RuntimeWebSearchKnownProviderId
  apiKeyRef?: string
}): RuntimeWebSearchSecretLookupDecision {
  const parsedRef = parseSecretRefForLookup(input.apiKeyRef, input.providerId)
  if (parsedRef.status === 'blocked') {
    return parsedRef
  }
  const scope = normalizeScope(input)
  if (!scopeHasAnchor(scope)) {
    return secretLookupFailure(
      'web_search_secret_scope_required',
      'Web search secret lookup requires a sessionId or workspacePath scope.',
    )
  }
  try {
    hydrateSecretCache(loadOwnerWebSearchSecretStore())
  } catch {
    return secretLookupFailure(
      'web_search_secret_store_unavailable',
      'The host-owned Web Search secret store is unavailable.',
    )
  }
  const matched = [...webSearchSecretStore.values()]
    .filter((entry) => secretMatchesScope(entry, scope)
      && entry.providerId === parsedRef.ref.providerId
      && entry.secretId === parsedRef.ref.secretId)
    .sort((left, right) => secretSpecificity(right) - secretSpecificity(left) || right.updatedAtMs - left.updatedAtMs)
    .at(0)
  if (!matched) {
    return secretLookupFailure(
      'web_search_secret_not_found',
      'The configured Web Search API key is not available in the host secret store.',
    )
  }
  return {
    status: 'resolved',
    providerId: matched.providerId,
    apiKey: matched.apiKey,
  }
}

export function deleteRuntimeWebSearchSecretForScope(input: RuntimeWebSearchSecretScope & {
  apiKeyRef: unknown
}): RuntimeWebSearchSecretDeleteResult {
  const scope = normalizeScope(input)
  if (!scopeHasAnchor(scope)) {
    return secretStoreFailure(
      'web_search_secret_scope_required',
      'Web search secret deletion requires a sessionId or workspacePath scope.',
    )
  }
  const parsedRef = parseRuntimeWebSearchSecretRef(input.apiKeyRef)
  if (!parsedRef) {
    return secretStoreFailure(
      'web_search_secret_ref_blocked',
      'Web search secret refs must use the provider-scoped secret:web-search:<provider>:<id> shape.',
    )
  }
  try {
    const current = loadOwnerWebSearchSecretStore()
    const coordinate = {
      scopeId: persistedRuntimeScopeId(scope),
      providerId: parsedRef.providerId,
      secretId: parsedRef.secretId,
    }
    const next = current.filter((entry) => !samePersistedSecretCoordinate(entry, coordinate))
    const removed = next.length !== current.length
    const persisted = removed ? replaceOwnerWebSearchSecretStore(next) : current
    hydrateSecretCache(persisted)
    return { ok: true, providerId: parsedRef.providerId, removed }
  } catch {
    return secretStoreFailure(
      'web_search_secret_store_unavailable',
      'The host-owned Web Search secret store is unavailable.',
    )
  }
}

export function resetRuntimeWebSearchSecretsForTests(): void {
  webSearchSecretStore.clear()
}

function parseSecretRefForLookup(
  apiKeyRef: string | undefined,
  providerId: RuntimeWebSearchKnownProviderId,
): { status: 'allowed'; ref: RuntimeWebSearchParsedSecretRef } | Extract<RuntimeWebSearchSecretLookupDecision, { status: 'blocked' }> {
  if (!apiKeyRef) {
    return secretLookupFailure(
      'web_search_secret_ref_required',
      'Enabled Web Search providers must resolve a host-owned apiKeyRef before execution.',
    )
  }
  const parsedWithoutProvider = parseRuntimeWebSearchSecretRef(apiKeyRef)
  if (!parsedWithoutProvider) {
    return secretLookupFailure(
      'web_search_secret_ref_blocked',
      'Web search secret refs must use the provider-scoped secret:web-search:<provider>:<id> shape.',
    )
  }
  const parsed = parseRuntimeWebSearchSecretRef(apiKeyRef, providerId)
  if (!parsed) {
    return secretLookupFailure(
      'web_search_secret_ref_mismatch',
      'Web Search secret refs must be scoped to the selected provider.',
    )
  }
  return {
    status: 'allowed',
    ref: parsed,
  }
}

function normalizeApiKey(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const apiKey = value.trim()
  if (
    apiKey.length < SECRET_VALUE_MIN_LENGTH
    || apiKey.length > SECRET_VALUE_MAX_LENGTH
    || SECRET_VALUE_CONTROL_CHAR_RE.test(apiKey)
  ) {
    return null
  }
  return apiKey
}

function normalizeScopeString(value: string | null | undefined) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeWorkspacePath(value: string | null | undefined) {
  const normalized = normalizeScopeString(value)
  if (!normalized) return undefined
  return normalized.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
}

function normalizeScope(input: RuntimeWebSearchSecretScope) {
  return {
    sessionId: normalizeScopeString(input.sessionId),
    workspacePath: normalizeWorkspacePath(input.workspacePath),
  }
}

function scopeHasAnchor(scope: ReturnType<typeof normalizeScope>) {
  return Boolean(scope.sessionId || scope.workspacePath)
}

function secretStoreKey(
  scope: { sessionId?: string; workspacePath?: string },
  providerId: RuntimeWebSearchParsedSecretRef['providerId'],
  secretId: string,
) {
  return [scope.sessionId ?? '', scope.workspacePath ?? '', providerId, secretId].join('\u001f')
}

function secretMatchesScope(
  entry: StoredRuntimeWebSearchSecret,
  scope: ReturnType<typeof normalizeScope>,
) {
  if (!scopeHasAnchor(scope)) return false
  if (entry.sessionId && entry.sessionId !== scope.sessionId) return false
  if (entry.workspacePath && entry.workspacePath !== scope.workspacePath) return false
  return true
}

function secretSpecificity(entry: StoredRuntimeWebSearchSecret) {
  return (entry.sessionId ? 1 : 0) + (entry.workspacePath ? 1 : 0)
}

function persistedRuntimeScopeId(scope: {
  sessionId?: string
  workspacePath?: string
}): string {
  return `${RUNTIME_WEB_SEARCH_SECRET_SCOPE_PREFIX}${encodeURIComponent(scope.sessionId ?? '')}:${encodeURIComponent(scope.workspacePath ?? '')}`
}

function parsePersistedRuntimeScopeId(
  scopeId: string,
): ReturnType<typeof normalizeScope> | null {
  if (!scopeId.startsWith(RUNTIME_WEB_SEARCH_SECRET_SCOPE_PREFIX)) return null
  const encoded = scopeId.slice(RUNTIME_WEB_SEARCH_SECRET_SCOPE_PREFIX.length)
  const separatorIndex = encoded.indexOf(':')
  if (separatorIndex < 0) return null
  try {
    const scope = normalizeScope({
      sessionId: decodeURIComponent(encoded.slice(0, separatorIndex)),
      workspacePath: decodeURIComponent(encoded.slice(separatorIndex + 1)),
    })
    if (!scopeHasAnchor(scope) || persistedRuntimeScopeId(scope) !== scopeId) return null
    return scope
  } catch {
    return null
  }
}

function toPersistedSecret(entry: StoredRuntimeWebSearchSecret): OwnerWebSearchSecretRecord {
  return {
    scopeId: persistedRuntimeScopeId(entry),
    providerId: entry.providerId,
    secretId: entry.secretId,
    apiKey: entry.apiKey,
    updatedAtMs: entry.updatedAtMs,
  }
}

function fromPersistedSecret(
  entry: Readonly<OwnerWebSearchSecretRecord>,
): StoredRuntimeWebSearchSecret | null {
  const scope = parsePersistedRuntimeScopeId(entry.scopeId)
  const parsedRef = parseRuntimeWebSearchSecretRef(
    `secret:web-search:${entry.providerId}:${entry.secretId}`,
    entry.providerId as RuntimeWebSearchKnownProviderId,
  )
  const apiKey = normalizeApiKey(entry.apiKey)
  if (!scope || !parsedRef || !apiKey) return null
  return {
    ...scope,
    providerId: parsedRef.providerId,
    secretId: parsedRef.secretId,
    apiKey,
    updatedAtMs: entry.updatedAtMs,
  }
}

function hydrateSecretCache(secrets: OwnerWebSearchSecretStoreSnapshot): void {
  webSearchSecretStore.clear()
  for (const persisted of secrets) {
    const entry = fromPersistedSecret(persisted)
    if (!entry) continue
    webSearchSecretStore.set(
      secretStoreKey(entry, entry.providerId, entry.secretId),
      entry,
    )
  }
}

function samePersistedSecretCoordinate(
  entry: Readonly<OwnerWebSearchSecretRecord>,
  coordinate: Pick<OwnerWebSearchSecretRecord, 'scopeId' | 'providerId' | 'secretId'>,
): boolean {
  return entry.scopeId === coordinate.scopeId
    && entry.providerId === coordinate.providerId
    && entry.secretId === coordinate.secretId
}

function secretStoreFailure(
  reasonCode: RuntimeWebSearchSecretLookupReasonCode,
  safeSummary: string,
): RuntimeWebSearchSecretFailure {
  return {
    ok: false,
    reasonCode,
    safeSummary,
    nextAllowedActions: defaultNextAllowedActions(),
  }
}

function secretLookupFailure(
  reasonCode: RuntimeWebSearchSecretLookupReasonCode,
  safeSummary: string,
): Extract<RuntimeWebSearchSecretLookupDecision, { status: 'blocked' }> {
  return {
    status: 'blocked',
    reasonCode,
    safeSummary,
    nextAllowedActions: defaultNextAllowedActions(),
  }
}

function defaultNextAllowedActions() {
  return [
    'Keep Web Search secrets in host-owned secret storage.',
    'Reference API keys with provider-scoped secret:web-search:<provider>:<id> refs only.',
    'Do not expose raw API keys, key refs, headers, cookies, or secret-store paths to the model.',
  ]
}
