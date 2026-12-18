// SPDX-License-Identifier: MPL-2.0
import {
  readOwnerOnlySecretStoreDocument,
  updateOwnerOnlySecretStoreDocument,
} from './owner-only-secret-store'

const MAX_WEB_SEARCH_SCOPE_ID_CHARS = 32_767
const MAX_WEB_SEARCH_PROVIDER_ID_CHARS = 64
const MAX_WEB_SEARCH_SECRET_ID_CHARS = 128
const MAX_WEB_SEARCH_SECRET_CHARS = 4_096
const WEB_SEARCH_SECRET_CONTROL_CHAR_RE = /[\0-\x08\x0B\x0C\x0E-\x1F\x7F]/

export interface OwnerWebSearchSecretRecord {
  scopeId: string
  providerId: string
  secretId: string
  apiKey: string
  updatedAtMs: number
}

export type OwnerWebSearchSecretStoreSnapshot = readonly Readonly<
  OwnerWebSearchSecretRecord
>[]

export function loadOwnerWebSearchSecretStore(): OwnerWebSearchSecretStoreSnapshot {
  const store = readWebSearchSecretStore(readOwnerOnlySecretStoreDocument().webSearchSecrets)
  if (!store) throw new Error('web_search_secret_store_unavailable')
  return freezeWebSearchSecretStore([...store.valid.values()])
}

/** Import only missing coordinates, and keep unusable legacy rows in the owner-only document. */
export function migrateOwnerWebSearchSecretStore(input: {
  inline: OwnerWebSearchSecretStoreSnapshot
  invalidInline: readonly unknown[]
  legacyFile?: { digest: string; entries: OwnerWebSearchSecretStoreSnapshot; invalid: readonly unknown[] }
}): OwnerWebSearchSecretStoreSnapshot {
  const current = readOwnerOnlySecretStoreDocument()
  const stored = readWebSearchSecretStore(current.webSearchSecrets)
  const valid = new Map(stored?.valid)
  const consumed = Array.isArray(current.webSearchLegacyFileMigrations) ? current.webSearchLegacyFileMigrations : []
  const file = input.legacyFile && !consumed.includes(input.legacyFile.digest) ? input.legacyFile : undefined
  const recovery = Array.isArray(current.webSearchCredentialRecovery) ? [...current.webSearchCredentialRecovery]
    : current.webSearchCredentialRecovery === undefined ? [] : [current.webSearchCredentialRecovery]
  const previousRecoveryCount = recovery.length
  const seen = new Set(recovery.map(row => JSON.stringify(row)))
  const retain = (row: unknown) => {
    const serialized = JSON.stringify(row)
    if (!seen.has(serialized)) { seen.add(serialized); recovery.push(row) }
  }
  for (const row of [...input.invalidInline, ...file?.invalid ?? []]) retain(row)
  const candidates = new Map([...input.inline, ...file?.entries ?? []].map(entry => [secretCoordinate(entry), entry]))
  for (const [id, entry] of candidates) {
    if (!stored || stored.blocked.has(id)) retain({ kind: 'blocked_legacy_search_key', value: entry })
    else if (!valid.has(id)) valid.set(id, { ...entry })
  }
  const added = valid.size !== (stored?.valid.size ?? 0)
  if (added || file || recovery.length !== previousRecoveryCount) {
    const rows: unknown[] = [...valid].map(([id, entry]) => ({ ...stored?.raw.get(id), ...entry }))
    for (const { index, raw } of stored?.retained ?? []) rows.splice(index, 0, raw)
    updateOwnerOnlySecretStoreDocument(owner => ({
      ...owner,
      ...(added ? { webSearchSecrets: rows } : {}),
      ...(file ? { webSearchLegacyFileMigrations: [...consumed, file.digest] } : {}),
      ...(recovery.length !== previousRecoveryCount ? { webSearchCredentialRecovery: recovery } : {}),
    }))
  }
  if (!stored) throw new Error('web_search_secret_store_unavailable')
  return freezeWebSearchSecretStore([...valid.values()])
}

export function replaceOwnerWebSearchSecretStore(
  secrets: OwnerWebSearchSecretStoreSnapshot,
): OwnerWebSearchSecretStoreSnapshot {
  const next = readWebSearchSecretStore(secrets)
  if (!next || next.retained.length) throw new Error('web_search_secret_record_invalid')
  const normalized = [...next.valid.values()]
  updateOwnerOnlySecretStoreDocument(current => {
    const stored = readWebSearchSecretStore(current.webSearchSecrets)
    if (!stored || [...next.valid.keys()].some(id => stored.blocked.has(id))) throw new Error('web_search_secret_record_unavailable')
    const rows: unknown[] = normalized.map(entry => ({ ...stored.raw.get(secretCoordinate(entry)), ...entry }))
    for (const { index, raw } of stored.retained) rows.splice(index, 0, raw)
    return { ...current, webSearchSecrets: rows }
  })
  return freezeWebSearchSecretStore(normalized)
}

function readWebSearchSecretStore(value: unknown) {
  const rows = value === undefined ? [] : value
  if (!Array.isArray(rows)) return
  const claims = new Map<string, number>()
  const entries = rows.map((raw: unknown, index: number) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { index, raw }
    const candidate = raw as Record<string, unknown>
    try {
      const scopeId = normalizeIdentifier(candidate.scopeId, MAX_WEB_SEARCH_SCOPE_ID_CHARS, 'Web Search secret scope is invalid.')
      const providerId = normalizeIdentifier(candidate.providerId, MAX_WEB_SEARCH_PROVIDER_ID_CHARS, 'Web Search secret provider id is invalid.')
      const secretId = normalizeIdentifier(candidate.secretId, MAX_WEB_SEARCH_SECRET_ID_CHARS, 'Web Search secret id is invalid.')
      const id = secretCoordinate({ scopeId, providerId, secretId })
      claims.set(id, (claims.get(id) ?? 0) + 1)
      const apiKey = typeof candidate.apiKey === 'string' ? candidate.apiKey.trim() : ''
      if (!apiKey || apiKey.length > MAX_WEB_SEARCH_SECRET_CHARS || WEB_SEARCH_SECRET_CONTROL_CHAR_RE.test(apiKey)) return { index, raw, id }
      const updatedAtMs = typeof candidate.updatedAtMs === 'number' && Number.isFinite(candidate.updatedAtMs) && candidate.updatedAtMs >= 0
        ? Math.trunc(candidate.updatedAtMs) : 0
      return { index, raw, id, valid: { scopeId, providerId, secretId, apiKey, updatedAtMs } }
    } catch { return { index, raw } }
  })
  const valid = new Map<string, OwnerWebSearchSecretRecord>(), raw = new Map<string, Record<string, unknown>>(), blocked = new Set<string>()
  const retained: Array<{ index: number; raw: unknown }> = []
  for (const entry of entries) {
    if (entry.id && entry.valid && claims.get(entry.id) === 1) {
      valid.set(entry.id, entry.valid)
      raw.set(entry.id, entry.raw as Record<string, unknown>)
    } else {
      if (entry.id) blocked.add(entry.id)
      retained.push({ index: entry.index, raw: entry.raw })
    }
  }
  return { valid, raw, blocked, retained }
}

function normalizeIdentifier(value: unknown, maxChars: number, reasonCode: string): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (
    !normalized
    || normalized.length > maxChars
    || /[\u0000-\u001f\u007f]/u.test(normalized)
  ) throw new SyntaxError(reasonCode)
  return normalized
}

function secretCoordinate(
  record: Pick<OwnerWebSearchSecretRecord, 'scopeId' | 'providerId' | 'secretId'>,
): string {
  return [record.scopeId, record.providerId, record.secretId].join('\u001f')
}

function freezeWebSearchSecretStore(
  secrets: readonly OwnerWebSearchSecretRecord[],
): OwnerWebSearchSecretStoreSnapshot {
  return Object.freeze(secrets.map((entry) => Object.freeze({ ...entry })))
}
