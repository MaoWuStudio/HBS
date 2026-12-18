// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export type MainPathSelectorPurpose = 'external-import-source' | 'local-space-root'

type MainPathSelectorIdentity = Readonly<{
  deviceId: string
  fileId: string
  birthtimeNs: string
  modifiedAtNs: string
  byteLength: string
  kind: 'file' | 'directory'
}>

type MainPathSelectorRecord = Readonly<{
  purpose: MainPathSelectorPurpose
  ownerId: string
  absolutePath: string
  rootPath: string
  name: string
  identity: MainPathSelectorIdentity
  expiresAtMs: number
}>

export type MainPathSelectorToken = Readonly<{
  token: string
  name: string
  kind: MainPathSelectorIdentity['kind']
}>

export type MainPathSelectorLease = Readonly<{
  absolutePath: string
  rootPath: string
  name: string
  kind: MainPathSelectorIdentity['kind']
  isCurrent: () => boolean
  release: () => void
}>

const DEFAULT_TOKEN_TTL_MS = 5 * 60_000
export const MAIN_PATH_SELECTOR_TOKEN_MAX_RECORDS = 256

function normalizeForCompare(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}

function identityFromStats(stats: fs.BigIntStats): MainPathSelectorIdentity {
  const kind = stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : null
  if (!kind || stats.isSymbolicLink()) {
    throw new Error('main_path_selector_unsupported_source')
  }
  return Object.freeze({
    deviceId: stats.dev.toString(),
    fileId: stats.ino.toString(),
    birthtimeNs: stats.birthtimeNs.toString(),
    modifiedAtNs: stats.mtimeNs.toString(),
    byteLength: stats.size.toString(),
    kind,
  })
}

function sameIdentity(left: MainPathSelectorIdentity, right: MainPathSelectorIdentity): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.kind === right.kind
}

function inspectExactPath(
  requestedPath: string,
  purpose: MainPathSelectorPurpose,
): Omit<MainPathSelectorRecord, 'purpose' | 'ownerId' | 'expiresAtMs'> {
  if (!requestedPath.trim() || !path.isAbsolute(requestedPath) || requestedPath.includes('\0')) {
    throw new Error('main_path_selector_path_invalid')
  }
  const lexicalPath = path.resolve(requestedPath)
  const canonicalPath = fs.realpathSync.native(lexicalPath)
  if (normalizeForCompare(lexicalPath) !== normalizeForCompare(canonicalPath)) {
    throw new Error('main_path_selector_reparse_alias')
  }
  const identity = identityFromStats(fs.lstatSync(canonicalPath, { bigint: true }))
  if (purpose === 'local-space-root' && identity.kind !== 'directory') {
    throw new Error('main_path_selector_directory_required')
  }
  const rootPath = identity.kind === 'directory' ? canonicalPath : path.dirname(canonicalPath)
  const rootCanonicalPath = fs.realpathSync.native(rootPath)
  if (normalizeForCompare(rootPath) !== normalizeForCompare(rootCanonicalPath)) {
    throw new Error('main_path_selector_root_reparse_alias')
  }
  return Object.freeze({
    absolutePath: canonicalPath,
    rootPath: rootCanonicalPath,
    name: path.basename(canonicalPath) || canonicalPath,
    identity,
  })
}

export class MainPathSelectorTokenStore {
  private readonly records = new Map<string, MainPathSelectorRecord>()

  constructor(
    private readonly tokenTtlMs = DEFAULT_TOKEN_TTL_MS,
    private readonly maxRecords = MAIN_PATH_SELECTOR_TOKEN_MAX_RECORDS,
  ) {
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) {
      throw new Error('main_path_selector_token_capacity_invalid')
    }
  }

  issue(input: Readonly<{
    purpose: MainPathSelectorPurpose
    ownerId: string
    absolutePath: string
  }>): MainPathSelectorToken {
    this.pruneExpired()
    if (this.records.size >= this.maxRecords) {
      throw new Error('main_path_selector_token_capacity_exceeded')
    }
    const ownerId = input.ownerId.trim()
    if (!ownerId) throw new Error('main_path_selector_owner_invalid')
    const inspected = inspectExactPath(input.absolutePath, input.purpose)
    const token = `main-path:${randomUUID()}`
    this.records.set(token, Object.freeze({
      ...inspected,
      purpose: input.purpose,
      ownerId,
      expiresAtMs: Date.now() + this.tokenTtlMs,
    }))
    return Object.freeze({ token, name: inspected.name, kind: inspected.identity.kind })
  }

  consume(input: Readonly<{
    purpose: MainPathSelectorPurpose
    ownerId: string
    token: string
  }>): MainPathSelectorLease {
    this.pruneExpired()
    const token = input.token.trim()
    const record = this.records.get(token)
    if (
      !record
      || record.purpose !== input.purpose
      || record.ownerId !== input.ownerId.trim()
    ) {
      throw new Error('main_path_selector_token_invalid')
    }
    this.records.delete(token)

    let active = true
    const isCurrent = () => {
      if (!active) return false
      try {
        const inspected = inspectExactPath(record.absolutePath, record.purpose)
        return normalizeForCompare(inspected.absolutePath) === normalizeForCompare(record.absolutePath)
          && normalizeForCompare(inspected.rootPath) === normalizeForCompare(record.rootPath)
          && sameIdentity(inspected.identity, record.identity)
      } catch {
        return false
      }
    }
    if (!isCurrent()) throw new Error('main_path_selector_source_changed')
    return Object.freeze({
      absolutePath: record.absolutePath,
      rootPath: record.rootPath,
      name: record.name,
      kind: record.identity.kind,
      isCurrent,
      release: () => { active = false },
    })
  }

  private pruneExpired(): void {
    const now = Date.now()
    for (const [token, record] of this.records) {
      if (record.expiresAtMs <= now) this.records.delete(token)
    }
  }
}
