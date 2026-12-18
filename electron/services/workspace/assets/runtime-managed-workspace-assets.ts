// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION = '2026-06-15.runtime-managed-workspace-assets.v1' as const

export type RuntimeManagedWorkspaceAssetArea = 'downloads' | 'imports'
export type RuntimeManagedWorkspaceAssetQuarantineStatus = 'quarantined'

export interface RuntimeManagedWorkspaceAssetMetadata {
  schemaVersion: typeof RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION
  assetId: string
  area: RuntimeManagedWorkspaceAssetArea
  workspaceFile: string
  metadataFile: string
  filename: string
  originalFilename?: string
  sourceUrl?: string
  sourceUrlRedacted?: boolean
  sourceId?: string
  producingTool: string
  fetchedAt: string
  contentType?: string
  byteLength?: number
  sha256?: string
  quarantine: {
    status: RuntimeManagedWorkspaceAssetQuarantineStatus
    executable: false
  }
}

export interface RuntimeManagedWorkspaceAssetProjection {
  assetId: string
  area: RuntimeManagedWorkspaceAssetArea
  workspaceFile: string
  filename: string
  originalFilename?: string
  sourceUrl?: string
  sourceUrlRedacted?: boolean
  sourceId?: string
  producingTool: string
  fetchedAt: string
  contentType?: string
  byteLength?: number
  sha256?: string
  quarantineStatus: RuntimeManagedWorkspaceAssetQuarantineStatus
  executable: false
}

export type RuntimeManagedWorkspaceAssetIndexHealth =
  | 'ok'
  | 'missingAsset'
  | 'missingSidecar'
  | 'metadataInvalid'

export type RuntimeManagedWorkspaceAssetIndexReasonCode =
  | 'managed_workspace_asset_index_missing_asset'
  | 'managed_workspace_asset_index_missing_sidecar'
  | 'managed_workspace_asset_index_metadata_invalid'

export interface RuntimeManagedWorkspaceAssetIndexRecordInput {
  metadata?: unknown
  assetExists?: unknown
  sidecarExists?: unknown
  indexedAt?: unknown
}

export interface RuntimeManagedWorkspaceAssetIndexEntry {
  indexHealth: RuntimeManagedWorkspaceAssetIndexHealth
  indexedAt: string
  projection?: RuntimeManagedWorkspaceAssetProjection
  reasonCode?: RuntimeManagedWorkspaceAssetIndexReasonCode
  safeSummary?: string
}

export interface RuntimeManagedWorkspaceAssetIndex {
  schemaVersion: typeof RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION
  status: 'indexed'
  indexedAt: string
  total: number
  entries: RuntimeManagedWorkspaceAssetIndexEntry[]
}

export interface BuildRuntimeManagedWorkspaceAssetIndexInput {
  records?: Iterable<RuntimeManagedWorkspaceAssetIndexRecordInput>
  indexedAt?: unknown
}

export interface RuntimeManagedWorkspaceAssetPlan {
  schemaVersion: typeof RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION
  status: 'planned'
  assetId: string
  area: RuntimeManagedWorkspaceAssetArea
  workspaceFile: string
  metadataFile: string
  metadata: RuntimeManagedWorkspaceAssetMetadata
  projection: RuntimeManagedWorkspaceAssetProjection
}

export type RuntimeManagedWorkspaceAssetReasonCode =
  | 'managed_workspace_asset_area_invalid'
  | 'managed_workspace_asset_producing_tool_required'
  | 'managed_workspace_asset_byte_length_invalid'
  | 'managed_workspace_asset_sha256_invalid'

export type RuntimeManagedWorkspaceAssetPlanDecision =
  | {
      ok: true
      plan: RuntimeManagedWorkspaceAssetPlan
    }
  | {
      ok: false
      reasonCode: RuntimeManagedWorkspaceAssetReasonCode
      safeSummary: string
      nextAllowedActions: string[]
    }

export interface CreateRuntimeManagedWorkspaceAssetPlanInput {
  area?: unknown
  originalFilename?: unknown
  sourceUrl?: unknown
  sourceId?: unknown
  producingTool?: unknown
  fetchedAt?: unknown
  contentType?: unknown
  byteLength?: unknown
  sha256?: unknown
  existingWorkspaceFiles?: Iterable<unknown>
}

export function buildRuntimeManagedWorkspaceAssetIndex(
  input: BuildRuntimeManagedWorkspaceAssetIndexInput = {},
): RuntimeManagedWorkspaceAssetIndex {
  const indexedAt = normalizeDate(input.indexedAt)
  const entries = Array.from(input.records ?? [], (record) =>
    buildRuntimeManagedWorkspaceAssetIndexEntry(record, indexedAt),
  )
  return {
    schemaVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
    status: 'indexed',
    indexedAt,
    total: entries.length,
    entries,
  }
}

const MANAGED_ROOT = '.hongbaoshu'
const MAX_FILENAME_LENGTH = 96
const MAX_TEXT_FIELD_LENGTH = 200
const MAX_PRODUCING_TOOL_LENGTH = 80
const DEFAULT_FILENAMES: Record<RuntimeManagedWorkspaceAssetArea, string> = {
  downloads: 'download',
  imports: 'import',
}
const RESERVED_WINDOWS_NAMES_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const PRIVATE_FILENAME_RE = /^(?:\.env(?:\..*)?|\.npmrc|id_rsa|known_hosts)$/i
const INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f\u007f]/g
const SHA256_RE = /^[a-f0-9]{64}$/i
const SECRET_TEXT_RE = /(?:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|passwd|authorization|cookie|session(?:id)?|private[_-]?key)\b\s*[:=]|secret_[a-z0-9_]+|bearer\s+[a-z0-9._~+/-]+=*|sk-[a-z0-9]{10,}|gh[pousr]_[a-z0-9_]{20,}|akia[0-9a-z]{16}|-----begin [a-z ]*private key-----)/i
const BLOCKED_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|169\.254(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|::1|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:)/i
const PRIVATE_SOURCE_ID_RE = /(?:^|[\s\\/])(?:\.env(?:\.[\w.-]+)?|\.npmrc|\.ssh|\.git|\.hongbaoshu|id_rsa|known_hosts)(?:$|[\s\\/])/i

export function createRuntimeManagedWorkspaceAssetPlan(
  input: CreateRuntimeManagedWorkspaceAssetPlanInput,
): RuntimeManagedWorkspaceAssetPlanDecision {
  const area = normalizeArea(input.area)
  if (!area) {
    return blockPlan(
      'managed_workspace_asset_area_invalid',
      'Managed workspace assets must target the downloads or imports area.',
    )
  }

  const producingTool = boundedPublicText(input.producingTool, MAX_PRODUCING_TOOL_LENGTH)
  if (!producingTool) {
    return blockPlan(
      'managed_workspace_asset_producing_tool_required',
      'Managed workspace assets require a producing tool identifier.',
    )
  }

  const byteLength = normalizeByteLength(input.byteLength)
  if (byteLength === null) {
    return blockPlan(
      'managed_workspace_asset_byte_length_invalid',
      'Managed workspace asset byte length must be a non-negative integer when provided.',
    )
  }

  const sha256 = normalizeSha256(input.sha256)
  if (sha256 === null) {
    return blockPlan(
      'managed_workspace_asset_sha256_invalid',
      'Managed workspace asset SHA-256 must be a 64-character hexadecimal digest when provided.',
    )
  }

  const fetchedAt = normalizeDate(input.fetchedAt)
  const dateSegment = fetchedAt.slice(0, 10)
  const sourceUrl = sanitizeSourceUrl(input.sourceUrl)
  const originalFilename = sanitizeOriginalFilename(input.originalFilename, area)
  const sourceId = sanitizeSourceId(input.sourceId)
  const contentType = sanitizeContentType(input.contentType)
  const filename = deriveManagedFilename({
    area,
    originalFilename,
    sourceUrl: sourceUrl.safeUrl,
    fallbackUrl: typeof input.sourceUrl === 'string' ? input.sourceUrl : undefined,
  })
  const root = `${MANAGED_ROOT}/${area}/${dateSegment}`
  const taken = normalizeExistingWorkspaceFiles(input.existingWorkspaceFiles)
  const workspaceFile = chooseCollisionSafeWorkspaceFile(root, filename, taken)
  const metadataFile = `${workspaceFile}.metadata.json`
  const assetId = `managed-asset:${area}:${dateSegment}:${fnv1a32(workspaceFile)}`
  const metadata: RuntimeManagedWorkspaceAssetMetadata = {
    schemaVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
    assetId,
    area,
    workspaceFile,
    metadataFile,
    filename: workspaceFile.split('/').pop() ?? filename,
    ...(originalFilename ? { originalFilename } : {}),
    ...(sourceUrl.safeUrl ? { sourceUrl: sourceUrl.safeUrl } : {}),
    ...(sourceUrl.redacted ? { sourceUrlRedacted: true } : {}),
    ...(sourceId ? { sourceId } : {}),
    producingTool,
    fetchedAt,
    ...(contentType ? { contentType } : {}),
    ...(byteLength !== undefined ? { byteLength } : {}),
    ...(sha256 ? { sha256 } : {}),
    quarantine: {
      status: 'quarantined',
      executable: false,
    },
  }

  return {
    ok: true,
    plan: {
      schemaVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
      status: 'planned',
      assetId,
      area,
      workspaceFile,
      metadataFile,
      metadata,
      projection: projectRuntimeManagedWorkspaceAsset(metadata),
    },
  }
}

function buildRuntimeManagedWorkspaceAssetIndexEntry(
  record: RuntimeManagedWorkspaceAssetIndexRecordInput,
  fallbackIndexedAt: string,
): RuntimeManagedWorkspaceAssetIndexEntry {
  const indexedAt = normalizeDate(record.indexedAt ?? fallbackIndexedAt)
  const validation = validateRuntimeManagedWorkspaceAssetMetadata(record.metadata)
  if (!validation.ok) {
    return {
      indexHealth: 'metadataInvalid',
      indexedAt,
      reasonCode: 'managed_workspace_asset_index_metadata_invalid',
      safeSummary: 'Managed workspace asset metadata is invalid and was not indexed.',
    }
  }

  const projection = projectRuntimeManagedWorkspaceAsset(validation.metadata)
  if (record.sidecarExists === false) {
    return {
      indexHealth: 'missingSidecar',
      indexedAt,
      projection,
      reasonCode: 'managed_workspace_asset_index_missing_sidecar',
      safeSummary: 'Managed workspace asset sidecar metadata is missing.',
    }
  }
  if (record.assetExists === false) {
    return {
      indexHealth: 'missingAsset',
      indexedAt,
      projection,
      reasonCode: 'managed_workspace_asset_index_missing_asset',
      safeSummary: 'Managed workspace asset file is missing.',
    }
  }

  return {
    indexHealth: 'ok',
    indexedAt,
    projection,
  }
}

export function projectRuntimeManagedWorkspaceAsset(
  metadata: RuntimeManagedWorkspaceAssetMetadata,
): RuntimeManagedWorkspaceAssetProjection {
  return {
    assetId: metadata.assetId,
    area: metadata.area,
    workspaceFile: metadata.workspaceFile,
    filename: metadata.filename,
    ...(metadata.originalFilename ? { originalFilename: metadata.originalFilename } : {}),
    ...(metadata.sourceUrl ? { sourceUrl: metadata.sourceUrl } : {}),
    ...(metadata.sourceUrlRedacted ? { sourceUrlRedacted: true } : {}),
    ...(metadata.sourceId ? { sourceId: metadata.sourceId } : {}),
    producingTool: metadata.producingTool,
    fetchedAt: metadata.fetchedAt,
    ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
    ...(metadata.byteLength !== undefined ? { byteLength: metadata.byteLength } : {}),
    ...(metadata.sha256 ? { sha256: metadata.sha256 } : {}),
    quarantineStatus: metadata.quarantine.status,
    executable: false,
  }
}

function validateRuntimeManagedWorkspaceAssetMetadata(
  value: unknown,
):
  | { ok: true; metadata: RuntimeManagedWorkspaceAssetMetadata }
  | { ok: false } {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION) {
    return { ok: false }
  }

  const area = normalizeArea(value.area)
  const workspaceFile = normalizeManagedWorkspacePath(value.workspaceFile)
  const metadataFile = normalizeManagedWorkspacePath(value.metadataFile)
  if (!area || !workspaceFile || !metadataFile) {
    return { ok: false }
  }
  if (!workspaceFile.startsWith(`${MANAGED_ROOT}/${area}/`) || metadataFile !== `${workspaceFile}.metadata.json`) {
    return { ok: false }
  }

  const pathParts = workspaceFile.split('/')
  const dateSegment = pathParts[2]
  const filename = pathParts[pathParts.length - 1]
  if (
    pathParts.length !== 4 ||
    !dateSegment ||
    !/^\d{4}-\d{2}-\d{2}$/.test(dateSegment) ||
    !filename ||
    value.filename !== filename ||
    sanitizeFilename(filename, DEFAULT_FILENAMES[area]) !== filename
  ) {
    return { ok: false }
  }

  const fetchedAt = typeof value.fetchedAt === 'string' ? normalizeDate(value.fetchedAt) : null
  if (
    !fetchedAt ||
    fetchedAt !== value.fetchedAt ||
    !workspaceFile.startsWith(`${MANAGED_ROOT}/${area}/${fetchedAt.slice(0, 10)}/`)
  ) {
    return { ok: false }
  }

  const expectedAssetId = `managed-asset:${area}:${dateSegment}:${fnv1a32(workspaceFile)}`
  if (value.assetId !== expectedAssetId) {
    return { ok: false }
  }

  const producingTool = boundedPublicText(value.producingTool, MAX_PRODUCING_TOOL_LENGTH)
  if (!producingTool || producingTool !== value.producingTool) {
    return { ok: false }
  }

  const originalFilename =
    value.originalFilename === undefined ? undefined : sanitizeOriginalFilename(value.originalFilename, area)
  if (value.originalFilename !== undefined && originalFilename !== value.originalFilename) {
    return { ok: false }
  }

  const sourceUrl = sanitizeSourceUrl(value.sourceUrl)
  if (value.sourceUrl !== undefined && sourceUrl.safeUrl !== value.sourceUrl) {
    return { ok: false }
  }
  if (value.sourceUrlRedacted !== undefined && value.sourceUrlRedacted !== true) {
    return { ok: false }
  }

  const sourceId = value.sourceId === undefined ? undefined : sanitizeSourceId(value.sourceId)
  if (value.sourceId !== undefined && sourceId !== value.sourceId) {
    return { ok: false }
  }

  const contentType = value.contentType === undefined ? undefined : sanitizeContentType(value.contentType)
  if (value.contentType !== undefined && contentType !== value.contentType) {
    return { ok: false }
  }

  const byteLength = normalizeByteLength(value.byteLength)
  if (byteLength === null || (value.byteLength !== undefined && byteLength !== value.byteLength)) {
    return { ok: false }
  }

  const sha256 = normalizeSha256(value.sha256)
  if (sha256 === null || (value.sha256 !== undefined && sha256 !== value.sha256)) {
    return { ok: false }
  }

  if (
    !isRecord(value.quarantine) ||
    value.quarantine.status !== 'quarantined' ||
    value.quarantine.executable !== false
  ) {
    return { ok: false }
  }

  return {
    ok: true,
    metadata: {
      schemaVersion: RUNTIME_MANAGED_WORKSPACE_ASSET_POLICY_VERSION,
      assetId: expectedAssetId,
      area,
      workspaceFile,
      metadataFile,
      filename,
      ...(originalFilename ? { originalFilename } : {}),
      ...(sourceUrl.safeUrl ? { sourceUrl: sourceUrl.safeUrl } : {}),
      ...(value.sourceUrlRedacted === true || sourceUrl.redacted ? { sourceUrlRedacted: true } : {}),
      ...(sourceId ? { sourceId } : {}),
      producingTool,
      fetchedAt,
      ...(contentType ? { contentType } : {}),
      ...(byteLength !== undefined ? { byteLength } : {}),
      ...(sha256 ? { sha256 } : {}),
      quarantine: {
        status: 'quarantined',
        executable: false,
      },
    },
  }
}

function normalizeManagedWorkspacePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) return undefined
  if (isLikelyAbsolutePath(value) || value.includes('\\')) return undefined
  const normalized = value.replace(/\/+/g, '/').replace(/^\.\//, '')
  if (normalized !== value) return undefined
  const parts = normalized.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return undefined
  if (parts[0] !== MANAGED_ROOT || (parts[1] !== 'downloads' && parts[1] !== 'imports')) return undefined
  return normalized
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeArea(value: unknown): RuntimeManagedWorkspaceAssetArea | null {
  return value === 'downloads' || value === 'imports' ? value : null
}

function normalizeByteLength(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.trunc(value)
}

function normalizeSha256(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !SHA256_RE.test(value.trim())) return null
  return value.trim().toLowerCase()
}

function normalizeDate(value: unknown): string {
  const date = typeof value === 'string' || value instanceof Date ? new Date(value) : new Date()
  if (!Number.isFinite(date.getTime())) {
    return new Date().toISOString()
  }
  return date.toISOString()
}

function sanitizeOriginalFilename(value: unknown, area: RuntimeManagedWorkspaceAssetArea): string | undefined {
  if (typeof value !== 'string') return undefined
  return sanitizeFilename(value, DEFAULT_FILENAMES[area])
}

function deriveManagedFilename(input: {
  area: RuntimeManagedWorkspaceAssetArea
  originalFilename?: string
  sourceUrl?: string
  fallbackUrl?: string
}): string {
  if (input.originalFilename) return input.originalFilename
  const fromSafeUrl = filenameFromUrl(input.sourceUrl)
  if (fromSafeUrl) return sanitizeFilename(fromSafeUrl, DEFAULT_FILENAMES[input.area])
  const fromFallbackUrl = filenameFromUrl(input.fallbackUrl)
  if (fromFallbackUrl) return sanitizeFilename(fromFallbackUrl, DEFAULT_FILENAMES[input.area])
  return `${DEFAULT_FILENAMES[input.area]}.bin`
}

function sanitizeFilename(value: string, fallbackBase: string): string {
  const lastSegment = value.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? ''
  let filename = safeDecode(lastSegment)
    .replace(INVALID_FILENAME_CHARS_RE, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
  if (!filename || PRIVATE_FILENAME_RE.test(filename) || SECRET_TEXT_RE.test(filename) || RESERVED_WINDOWS_NAMES_RE.test(filename)) {
    filename = fallbackBase
  }
  if (filename.length <= MAX_FILENAME_LENGTH) return filename
  const { base, ext } = splitFilename(filename)
  return `${base.slice(0, Math.max(1, MAX_FILENAME_LENGTH - ext.length))}${ext}`
}

function chooseCollisionSafeWorkspaceFile(
  root: string,
  filename: string,
  taken: Set<string>,
): string {
  const { base, ext } = splitFilename(filename)
  for (let index = 1; index < 1000; index += 1) {
    const suffix = index === 1 ? '' : `-${index}`
    const candidate = `${root}/${base}${suffix}${ext}`
    const metadata = `${candidate}.metadata.json`
    if (!taken.has(normalizeWorkspacePath(candidate)) && !taken.has(normalizeWorkspacePath(metadata))) {
      return candidate
    }
  }
  const hash = fnv1a32(`${root}/${filename}`)
  for (let index = 1; index < 1000; index += 1) {
    const suffix = index === 1 ? `-${hash}` : `-${hash}-${index}`
    const candidate = `${root}/${base}${suffix}${ext}`
    const metadata = `${candidate}.metadata.json`
    if (!taken.has(normalizeWorkspacePath(candidate)) && !taken.has(normalizeWorkspacePath(metadata))) {
      return candidate
    }
  }
  throw new Error('Unable to allocate a collision-safe managed workspace asset path')
}

function splitFilename(filename: string): { base: string; ext: string } {
  const dot = filename.lastIndexOf('.')
  if (dot <= 0 || dot === filename.length - 1) {
    return { base: filename || 'asset', ext: '' }
  }
  return {
    base: filename.slice(0, dot) || 'asset',
    ext: filename.slice(dot, dot + 18),
  }
}

function filenameFromUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    return url.pathname.split('/').filter(Boolean).pop()
  } catch {
    return undefined
  }
}

function sanitizeSourceUrl(value: unknown): { safeUrl?: string; redacted?: boolean } {
  if (typeof value !== 'string' || !value.trim()) return {}
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { redacted: true }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { redacted: true }
  }
  if (isBlockedHost(url.hostname)) {
    return { redacted: true }
  }
  if (SECRET_TEXT_RE.test(safeDecode(url.pathname))) {
    return { redacted: true }
  }
  const redacted = Boolean(url.username || url.password || url.search || url.hash || SECRET_TEXT_RE.test(value))
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  return {
    safeUrl: url.toString(),
    ...(redacted ? { redacted: true } : {}),
  }
}

function sanitizeSourceId(value: unknown): string | undefined {
  const text = boundedPublicText(value, MAX_TEXT_FIELD_LENGTH)
  if (!text || PRIVATE_SOURCE_ID_RE.test(text)) {
    return undefined
  }
  return text
}

function sanitizeContentType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const mediaType = value.split(';', 1)[0]?.trim().toLowerCase()
  if (!mediaType || mediaType.length > 120 || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(mediaType)) {
    return undefined
  }
  return mediaType
}

function boundedPublicText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim().replace(/\s+/g, ' ')
  if (!text || SECRET_TEXT_RE.test(text) || isLikelyAbsolutePath(text)) {
    return undefined
  }
  return text.length > maxLength ? text.slice(0, maxLength) : text
}

function isLikelyAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

function normalizeExistingWorkspaceFiles(values: Iterable<unknown> | undefined): Set<string> {
  const output = new Set<string>()
  if (!values) return output
  for (const value of values) {
    if (typeof value === 'string') {
      output.add(normalizeWorkspacePath(value))
    }
  }
  return output
}

function normalizeWorkspacePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').toLowerCase()
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  return BLOCKED_HOST_RE.test(host)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function blockPlan(
  reasonCode: RuntimeManagedWorkspaceAssetReasonCode,
  safeSummary: string,
): RuntimeManagedWorkspaceAssetPlanDecision {
  return {
    ok: false,
    reasonCode,
    safeSummary,
    nextAllowedActions: [
      'Store external files only under the managed workspace downloads/imports area.',
      'Use collision-safe filenames and sidecar metadata.',
      'Keep downloaded or imported binaries quarantined until the user explicitly trusts or moves them.',
    ],
  }
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
