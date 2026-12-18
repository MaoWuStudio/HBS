// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { McpCredentialSummary, McpCredentialWrite } from '@shared/extensions/mcpCredentials'
import { readOwnerOnlySecretStoreDocument, updateOwnerOnlySecretStoreDocument } from './owner-only-secret-store'

interface McpCredentialRecord extends Record<string, unknown> {
  id: string
  name: string
  value: string
}

function parseCredentialRecord(value: unknown): McpCredentialRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entry = value as Record<string, unknown>
  if (typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' || typeof entry.value !== 'string') {
    return undefined
  }
  return { ...entry, id: entry.id, name: entry.name, value: entry.value }
}

/** Isolate single malformed rows by key while retaining unrecognized rows in storage. */
function partitionRecords(): { valid: McpCredentialRecord[]; quarantined: unknown[] } {
  const raw = readOwnerOnlySecretStoreDocument().mcpCredentials
  if (raw === undefined || raw === null) return { valid: [], quarantined: [] }
  if (!Array.isArray(raw)) throw new Error('mcp_credential_store_invalid')
  const valid: McpCredentialRecord[] = []
  const quarantined: unknown[] = []
  for (const value of raw) {
    const parsed = parseCredentialRecord(value)
    if (parsed) valid.push(parsed)
    else quarantined.push(value)
  }
  return { valid, quarantined }
}

function readRecords(): McpCredentialRecord[] {
  return partitionRecords().valid
}

function summary(entry: McpCredentialRecord): McpCredentialSummary {
  return { id: entry.id, name: entry.name, configured: true }
}

export function listMcpCredentials(): McpCredentialSummary[] {
  return readRecords().map(summary)
}

export function saveMcpCredential(input: unknown): McpCredentialSummary {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('mcp_credential_invalid')
  const candidate = input as Partial<McpCredentialWrite>
  if (typeof candidate.name !== 'string' || !candidate.name.trim() || typeof candidate.value !== 'string' || !candidate.value) {
    throw new Error('mcp_credential_name_and_value_required')
  }
  if (candidate.id !== undefined && (typeof candidate.id !== 'string' || !candidate.id)) throw new Error('mcp_credential_id_invalid')
  const { valid: records, quarantined } = partitionRecords()
  const existing = candidate.id ? records.find((entry) => entry.id === candidate.id) : undefined
  if (candidate.id && !existing) throw new Error('mcp_credential_not_found')
  const entry: McpCredentialRecord = {
    ...existing,
    id: existing?.id ?? `mcp-credential-${randomUUID()}`,
    name: candidate.name.trim(),
    value: candidate.value,
  }
  const retainedQuarantined = quarantined.filter((row) => !(
    row && typeof row === 'object' && !Array.isArray(row) && (row as Record<string, unknown>).id === entry.id
  ))
  replaceRawRecords([...records.filter((item) => item.id !== entry.id), entry, ...retainedQuarantined])
  return summary(entry)
}

function replaceRawRecords(records: unknown[]) {
  updateOwnerOnlySecretStoreDocument((current) => ({ ...current, mcpCredentials: records }))
}

export function readMcpCredentialValue(id: string): string {
  const entry = readRecords().find((record) => record.id === id)
  if (!entry) throw new Error('mcp_credential_not_found')
  return entry.value
}

/** The caller writes the manifest synchronously after committing this batch. */
export function prepareMcpCredentialMigration(values: Array<{ name: string; value: string }>) {
  const additions: McpCredentialRecord[] = values.map((entry) => ({
    ...entry,
    id: `mcp-credential-${randomUUID()}`,
  }))
  let previousRaw: unknown[] | undefined
  return {
    credentials: additions.map(summary),
    commit() {
      if (!additions.length) return
      const { valid, quarantined } = partitionRecords()
      previousRaw = [...valid, ...quarantined]
      replaceRawRecords([...valid, ...additions, ...quarantined])
    },
    rollback() {
      if (previousRaw) replaceRawRecords(previousRaw)
    },
  }
}
