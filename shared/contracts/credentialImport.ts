// SPDX-License-Identifier: MPL-2.0
import { readBrowserPageTarget, type BrowserPageTarget } from '../browser/browserPresentation'

/** References only. Secret bytes never belong in a model tool argument or receipt. */
export type CredentialImportSource =
  | { kind: 'file'; path: string }
  | { kind: 'browser_download'; downloadId: string }
  | { kind: 'browser_field'; target: BrowserPageTarget; fieldId: string; url: string; documentRevision: number }

export interface CredentialFieldInventory {
  target: BrowserPageTarget
  url: string
  documentRevision: number
  fields: { fieldId: string; label: string; populated: boolean }[]
}

export const browserCredentialTargetSchema = { anyOf: [
  { type: 'object', properties: { engine: { enum: ['companion'], type: 'string' }, profileId: { type: 'string' }, tabId: { type: 'string' } }, required: ['engine', 'profileId', 'tabId'], additionalProperties: false },
  { type: 'object', properties: { engine: { enum: ['embedded'], type: 'string' }, tabId: { type: 'string' } }, required: ['engine', 'tabId'], additionalProperties: false },
  { type: 'object', properties: { engine: { enum: ['headless'], type: 'string' }, sessionId: { type: 'string' }, connectionId: { type: 'string' }, tabId: { type: 'string' } }, required: ['engine', 'sessionId', 'connectionId', 'tabId'], additionalProperties: false },
] } as const

export const credentialImportSourceSchema = { anyOf: [
  { type: 'object', properties: { kind: { enum: ['file'], type: 'string' }, path: { type: 'string' } }, required: ['kind', 'path'], additionalProperties: false },
  { type: 'object', properties: { kind: { enum: ['browser_download'], type: 'string' }, downloadId: { type: 'string' } }, required: ['kind', 'downloadId'], additionalProperties: false },
  { type: 'object', properties: { kind: { enum: ['browser_field'], type: 'string' }, target: browserCredentialTargetSchema, fieldId: { type: 'string' }, url: { type: 'string' }, documentRevision: { type: 'integer', minimum: 0 } }, required: ['kind', 'target', 'fieldId', 'url', 'documentRevision'], additionalProperties: false },
] } as const

export function readCredentialBrowserTarget(value: unknown): BrowserPageTarget {
  const target = readBrowserPageTarget(value)
  const fields = target.engine === 'companion' ? ['engine', 'tabId', 'profileId'] : target.engine === 'embedded' ? ['engine', 'tabId'] : ['engine', 'sessionId', 'connectionId', 'tabId']
  if (Object.keys(value as object).some(key => !fields.includes(key))) throw new Error('credential_source_invalid')
  return target
}

export function readCredentialImportSource(value: unknown): CredentialImportSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('credential_source_invalid')
  const row = value as Record<string, unknown>
  const text = (key: string) => {
    const entry = row[key]
    if (typeof entry !== 'string' || !entry.trim() || /[\0\r\n]/.test(entry)) throw new Error('credential_source_invalid')
    return entry
  }
  const fields = row.kind === 'file' ? ['kind', 'path'] : row.kind === 'browser_download' ? ['kind', 'downloadId']
    : row.kind === 'browser_field' ? ['kind', 'target', 'fieldId', 'url', 'documentRevision'] : []
  if (!fields.length || Object.keys(row).some(key => !fields.includes(key))) throw new Error('credential_source_invalid')
  if (row.kind === 'file') return { kind: 'file', path: text('path') }
  if (row.kind === 'browser_download') return { kind: 'browser_download', downloadId: text('downloadId') }
  if (!/^https?:\/\//i.test(text('url')) || !Number.isSafeInteger(row.documentRevision) || Number(row.documentRevision) < 0) throw new Error('credential_source_invalid')
  return { kind: 'browser_field', target: readCredentialBrowserTarget(row.target), fieldId: text('fieldId'), url: text('url'), documentRevision: Number(row.documentRevision) }
}
