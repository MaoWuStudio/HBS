// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../host/platform-composition'
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'node:crypto'
import { isTransientWorkspacePath } from '@shared/workspace/workspacePathGuards'
import type {
  PlanApplyPatchActor,
  PlanApplyPatchAppliedOperation,
  PlanApplyPatchOperation,
  PlanApplyPatchResult,
} from '@shared/plans/planApplyPatch'
import { ensurePlanDocumentBlockIdentities } from '@shared/plans/planDocumentBlockIdentity'
import {
  type PlanMountSnapshot,
} from '@shared/plans/planMountSnapshot'
import type { SourceResourceKind } from '@shared/workspace/workspaceResources'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  inspectPlanProjectFile,
  isMissingPlanProjectPathError,
  listPlanProjectDirectory,
  readPlanProjectFile,
  removePlanProjectPath,
  withPlanProjectFilesystemAuthority,
  writePlanProjectFile,
} from './plan-project-filesystem'
import { readCurrentPlanProjectAuthority } from './plan-mutation-authority-port'
import { loadPlanProjectPath } from '../../config/config-store'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { getSessionMetadata } from '../../persistence/database/app-database'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import type {
  PlanStepDto,
} from '@shared/plans/planProtocol'
import type {
  PlanDocumentDto,
  PlanDocumentResourceUsageDto,
  PlanMediaKind,
  PlanMetadataDto,
  PlanRevisionDto,
  PlanRevisionMetadataDto,
  PlanRevisionOperationDto,
  PlanSummaryDto,
  PlanUpdatePayload,
} from '@shared/chat/workbenchProtocol'
import type { VerificationRef, WorkArtifactRef } from '@shared/workspace/workContext'

export type StoredPlanRecord = {
  metadata: PlanMetadataDto
  steps: PlanStepDto[]
  context?: string
  successCriteria?: string[]
  document?: PlanDocumentDto
  resourceUsageProjection?: { version: 1; override?: PlanDocumentResourceUsageDto[] }
}

export type StoredPlanIndexEntry = {
  metadata: PlanMetadataDto
  totalSteps: number
  completedSteps: number
  contextSnippet?: string
}

type StoredPlanBucket = {
  activePlanId: string | null
  plans: Record<string, StoredPlanIndexEntry>
}

export type StoredPlanTrashEntry = {
  itemId: string
  kind: 'plan'
  planId: string
  deletedAt: string
  originalScope: 'global' | 'session'
  originalSessionId?: string
  originalActivePlanId?: string | null
  entry: StoredPlanIndexEntry
}

type StoredTrashState = {
  plans: Record<string, StoredPlanTrashEntry>
}

export type StoredPlanIndexState = {
  version: number
  global: StoredPlanBucket
  sessions: Record<string, StoredPlanBucket>
  trash: StoredTrashState
}

type LegacyStoredPlanBucket = {
  activePlanId: string | null
  plans: Record<string, StoredPlanRecord>
}

type LegacyStoredPlanState = {
  version?: number
  global: LegacyStoredPlanBucket
  sessions: Record<string, LegacyStoredPlanBucket>
}

export type LocatedPlan = {
  scope: 'global' | 'session'
  sessionId?: string
  bucket: StoredPlanBucket
  entry: StoredPlanIndexEntry
}

type PlanStoreLocation = {
  rootDir: string
  indexPath: string
  legacyPath: string
}

export type PlanProjectMutationAuthority = {
  projectPath?: string | null
  sessionId?: string
  executionContext?: ToolExecutionContext
}

type PlanDocumentScanCacheEntry = {
  fingerprint: string
  checkedAt: number
  files: string[]
  parsedFingerprint?: string
}

export const PLAN_STORE_VERSION = 2
const PLAN_DOCUMENT_FORMAT = 'blocknote'
const PLAN_DOCUMENT_SCAN_CACHE_TTL_MS = 1500
const MAX_PLAN_DOCUMENT_SCAN_CACHE_ENTRIES = 64
const planDocumentScanCache = new BoundedLruMap<string, PlanDocumentScanCacheEntry>(
  MAX_PLAN_DOCUMENT_SCAN_CACHE_ENTRIES,
)

export function nowIso() {
  return new Date().toISOString()
}

export function toSourceResourceKind(kind: PlanMediaKind): SourceResourceKind {
  switch (kind) {
    case 'image':
      return 'image'
    case 'video':
      return 'video'
    case 'audio':
      return 'audio'
    case 'file':
      return 'binary'
    default:
      return 'unknown'
  }
}

export function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function createBucket(): StoredPlanBucket {
  return {
    activePlanId: null,
    plans: {},
  }
}

function createTrashState(): StoredTrashState {
  return {
    plans: {},
  }
}

function createIndexState(): StoredPlanIndexState {
  return {
    version: PLAN_STORE_VERSION,
    global: createBucket(),
    sessions: {},
    trash: createTrashState(),
  }
}

export function trimSnippet(value: string | null | undefined, max = 160) {
  const normalized = (value ?? '').replace(/\s+/g, ' ').trim()
  if (!normalized) {
    return undefined
  }
  return normalized.length > max ? `${normalized.slice(0, max - 1)}...` : normalized
}

export function normalizePlanTitle(value: unknown) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized
}

export function resolvePlanTitle(value: unknown, fallback: string) {
  return normalizePlanTitle(value) || fallback
}

export function normalizePlanContext(value: unknown) {
  if (value === undefined) {
    return undefined
  }
  const normalized = typeof value === 'string' ? value.trim() : String(value ?? '').trim()
  return normalized || null
}

export function normalizePlanSuccessCriteria(value: unknown) {
  if (value === undefined) {
    return undefined
  }
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\r\n]+/)
      : []
  const normalized = list
    .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
    .filter(Boolean)
  return normalized.length > 0 ? normalized : null
}

function createEmptyPlanDocument(updatedAt = nowIso()): PlanDocumentDto {
  return {
    format: PLAN_DOCUMENT_FORMAT,
    blocks: [{ type: 'paragraph', content: '' }],
    updatedAt,
  }
}

function createSeedPlanDocument(input: {
  context?: string
  successCriteria?: string[]
  updatedAt?: string
}) {
  const blocks: unknown[] = []

  const context = typeof input.context === 'string' ? input.context.trim() : ''
  if (context) {
    for (const paragraph of context.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean)) {
      blocks.push({ type: 'paragraph', content: paragraph })
    }
  }

  if (Array.isArray(input.successCriteria) && input.successCriteria.length > 0) {
    blocks.push({
      type: 'heading',
      props: { level: 2 },
      content: 'Success Criteria',
    })
    for (const item of input.successCriteria) {
      blocks.push({ type: 'bulletListItem', content: item })
    }
  }

  return {
    format: PLAN_DOCUMENT_FORMAT,
    blocks: blocks.length > 0 ? blocks : createEmptyPlanDocument(input.updatedAt).blocks,
    ...(context ? { markdown: context } : {}),
    updatedAt: input.updatedAt ?? nowIso(),
  } satisfies PlanDocumentDto
}

export function normalizePlanDocument(
  value: unknown,
  updatedAtFallback = nowIso(),
  seed?: { context?: string; successCriteria?: string[] },
  planId?: string,
) {
  if (!value || typeof value !== 'object') {
    return normalizePlanDocument(createSeedPlanDocument({
      context: seed?.context,
      successCriteria: seed?.successCriteria,
      updatedAt: updatedAtFallback,
    }), updatedAtFallback, undefined, planId)
  }

  const candidate = value as Partial<PlanDocumentDto>
  const blocks = Array.isArray(candidate.blocks) && candidate.blocks.length > 0
    ? candidate.blocks
    : createSeedPlanDocument({
        context: seed?.context,
        successCriteria: seed?.successCriteria,
        updatedAt: updatedAtFallback,
      }).blocks
  const markdown = typeof candidate.markdown === 'string' ? candidate.markdown.trim() : ''
  const updatedAt = typeof candidate.updatedAt === 'string' && candidate.updatedAt.trim()
    ? candidate.updatedAt
    : updatedAtFallback

  const withIdentities = ensurePlanDocumentBlockIdentities({
    planId,
    blocks,
    idPrefix: 'plan-block',
  })

  return {
    format: PLAN_DOCUMENT_FORMAT,
    blocks: withIdentities.blocks,
    ...(markdown ? { markdown } : {}),
    updatedAt,
  } satisfies PlanDocumentDto
}

function completedStepCount(steps: PlanStepDto[]) {
  return steps.filter((step) => step.status === 'completed').length
}

export function createIndexEntry(record: StoredPlanRecord): StoredPlanIndexEntry {
  return {
    metadata: record.metadata,
    totalSteps: record.steps.length,
    completedSteps: completedStepCount(record.steps),
    ...(trimSnippet(record.context ?? record.document?.markdown)
      ? { contextSnippet: trimSnippet(record.context ?? record.document?.markdown) }
      : {}),
  }
}

export function toSummary(entry: StoredPlanIndexEntry, options?: { recordAvailable?: boolean }): PlanSummaryDto {
  return {
    id: entry.metadata.id,
    title: entry.metadata.title,
    scope: entry.metadata.scope,
    status: entry.metadata.status,
    ...(options?.recordAvailable === false ? { recordAvailable: false } : {}),
    totalSteps: entry.totalSteps,
    completedSteps: entry.completedSteps,
    updatedAt: entry.metadata.updatedAt,
    ...(entry.contextSnippet ? { contextSnippet: entry.contextSnippet } : {}),
    source: entry.metadata.source,
    ...(entry.metadata.sessionId ? { sessionId: entry.metadata.sessionId } : {}),
    ...(entry.metadata.projectPath ? { projectPath: entry.metadata.projectPath } : {}),
  }
}

export function toUpdate(record: StoredPlanRecord): PlanUpdatePayload {
  return {
    metadata: record.metadata,
    steps: record.steps,
    ...(record.context ? { context: record.context } : {}),
    ...(record.successCriteria ? { successCriteria: record.successCriteria } : {}),
    ...(record.document ? { document: record.document } : {}),
  }
}

export function toRecordFromUpdate(update: PlanUpdatePayload, fallback: StoredPlanRecord): StoredPlanRecord {
  const projection = fallback.resourceUsageProjection
  return {
    metadata: update.metadata ?? fallback.metadata,
    steps: update.steps,
    ...(update.context !== undefined ? { context: update.context } : {}),
    ...(update.successCriteria !== undefined ? { successCriteria: update.successCriteria } : {}),
    ...(update.document !== undefined ? { document: update.document } : {}),
    ...(projection ? { resourceUsageProjection: projection.version === 1 && update.document !== undefined
      && JSON.stringify(update.document.blocks) !== JSON.stringify(fallback.document?.blocks) ? { version: 1 } : projection } : {}),
  }
}

function baseConfigDir() {
  return path.join(resolveAppStorageBaseDir(), '.config')
}

export function resolveIndexStoreLocation(): PlanStoreLocation {
  const envPlanStorePath = process.env.HBS_PLAN_STORE_FILE?.trim()
  if (envPlanStorePath) {
    const ext = path.extname(envPlanStorePath).toLowerCase()
    if (ext === '.json') {
      const rootDir = path.join(path.dirname(envPlanStorePath), path.basename(envPlanStorePath, ext))
      fs.mkdirSync(path.dirname(envPlanStorePath), { recursive: true })
      return {
        rootDir,
        indexPath: envPlanStorePath,
        legacyPath: envPlanStorePath,
      }
    }

    const rootDir = envPlanStorePath
    const indexPath = path.join(rootDir, 'index.json')
    fs.mkdirSync(rootDir, { recursive: true })
    return {
      rootDir,
      indexPath,
      legacyPath: indexPath,
    }
  }

  const configDir = baseConfigDir()
  const rootDir = path.join(configDir, 'plans')
  fs.mkdirSync(rootDir, { recursive: true })
  return {
    rootDir,
    indexPath: path.join(rootDir, 'index.json'),
    legacyPath: path.join(configDir, 'plans.json'),
  }
}

export function resolvePlanStorePath() {
  return resolveIndexStoreLocation().indexPath
}

export function sanitizePlanFileName(planId: string) {
  return planId.replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function sanitizeImportedFileName(fileName: string) {
  const trimmed = fileName.trim()
  if (!trimmed) {
    return 'attachment'
  }

  const normalized = trimmed.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ')
  return normalized || 'attachment'
}

function inferExtensionFromMimeType(mimeType: string | undefined) {
  switch ((mimeType ?? '').toLowerCase()) {
    case 'image/jpeg':
      return '.jpg'
    case 'image/png':
      return '.png'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    case 'image/svg+xml':
      return '.svg'
    case 'video/mp4':
      return '.mp4'
    case 'video/webm':
      return '.webm'
    case 'video/quicktime':
      return '.mov'
    case 'audio/mpeg':
      return '.mp3'
    case 'audio/wav':
      return '.wav'
    case 'audio/ogg':
      return '.ogg'
    case 'application/pdf':
      return '.pdf'
    default:
      return ''
  }
}

function extractPlanBlockText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }

  if (Array.isArray(value)) {
    return value.map((item) => extractPlanBlockText(item)).join(' ').trim()
  }

  if (!value || typeof value !== 'object') {
    return ''
  }

  const candidate = value as Record<string, unknown>
  if (typeof candidate.text === 'string') {
    return candidate.text
  }

  if ('content' in candidate) {
    return extractPlanBlockText(candidate.content)
  }

  return ''
}

export function findPlanDocumentBlockById(blocks: unknown[], blockId: string): Record<string, unknown> | null {
  for (const block of blocks) {
    if (!block || typeof block !== 'object') {
      continue
    }

    const candidate = block as Record<string, unknown>
    if (candidate.id === blockId) {
      return candidate
    }

    if (Array.isArray(candidate.children)) {
      const nested = findPlanDocumentBlockById(candidate.children, blockId)
      if (nested) {
        return nested
      }
    }
  }

  return null
}

export function summarizePlanDocumentBlock(block: Record<string, unknown> | null): string | null {
  if (!block) {
    return null
  }

  const textContent = trimSnippet(extractPlanBlockText(block.content), 72)
  if (textContent) {
    return textContent
  }

  const props = block.props && typeof block.props === 'object'
    ? block.props as Record<string, unknown>
    : null
  const namedLabel = trimSnippet(
    typeof props?.name === 'string'
      ? props.name
      : typeof props?.caption === 'string'
        ? props.caption
        : '',
    72,
  )
  if (namedLabel) {
    return namedLabel
  }

  const blockType = typeof block.type === 'string' ? block.type.trim() : ''
  return blockType ? humanizeLabel(blockType) : null
}

function humanizeLabel(value: string) {
  return value.replace(/[-_]+/g, ' ').trim()
}

export function ensureFileNameHasExtension(fileName: string, mimeType?: string) {
  if (path.extname(fileName)) {
    return fileName
  }

  const inferredExtension = inferExtensionFromMimeType(mimeType)
  return inferredExtension ? `${fileName}${inferredExtension}` : fileName
}

export function inferPlanMediaKind(fileName: string, mimeType?: string): PlanMediaKind {
  const normalizedMimeType = (mimeType ?? '').toLowerCase()
  const extension = path.extname(fileName).toLowerCase()

  if (normalizedMimeType.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'].includes(extension)) {
    return 'image'
  }
  if (normalizedMimeType.startsWith('video/') || ['.mp4', '.webm', '.mov', '.avi', '.mkv'].includes(extension)) {
    return 'video'
  }
  if (normalizedMimeType.startsWith('audio/') || ['.mp3', '.wav', '.ogg', '.m4a', '.flac'].includes(extension)) {
    return 'audio'
  }
  return 'file'
}

export function inferMimeTypeFromFileName(fileName: string, fallbackKind?: PlanMediaKind) {
  const extension = path.extname(fileName).toLowerCase()
  switch (extension) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.png':
      return 'image/png'
    case '.gif':
      return 'image/gif'
    case '.webp':
      return 'image/webp'
    case '.svg':
      return 'image/svg+xml'
    case '.bmp':
      return 'image/bmp'
    case '.mp4':
      return 'video/mp4'
    case '.webm':
      return 'video/webm'
    case '.mov':
      return 'video/quicktime'
    case '.avi':
      return 'video/x-msvideo'
    case '.mkv':
      return 'video/x-matroska'
    case '.mp3':
      return 'audio/mpeg'
    case '.wav':
      return 'audio/wav'
    case '.ogg':
      return 'audio/ogg'
    case '.m4a':
      return 'audio/mp4'
    case '.flac':
      return 'audio/flac'
    case '.pdf':
      return 'application/pdf'
    case '.txt':
      return 'text/plain'
    default:
      switch (fallbackKind) {
        case 'image':
          return 'image/*'
        case 'video':
          return 'video/*'
        case 'audio':
          return 'audio/*'
        default:
          return 'application/octet-stream'
      }
  }
}

export function normalizePlanDocumentResourceUsages(value: unknown): PlanDocumentResourceUsageDto[] {
  if (!Array.isArray(value)) {
    return []
  }

  const usages: PlanDocumentResourceUsageDto[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      continue
    }

    const candidate = item as Partial<PlanDocumentResourceUsageDto>
    const blockId = typeof candidate.blockId === 'string' ? candidate.blockId.trim() : ''
    const relativePath = typeof candidate.relativePath === 'string'
      ? candidate.relativePath.trim().replace(/^[/\\]+/g, '').replace(/\\/g, '/')
      : ''
    const kind = candidate.kind
    const usageKind = candidate.usageKind === 'attachment' || candidate.usageKind === 'reference'
      ? candidate.usageKind
      : 'embed'

    if (!blockId || !relativePath || !kind || !['image', 'video', 'audio', 'file'].includes(kind)) {
      continue
    }

    usages.push({
      blockId,
      kind,
      relativePath,
      usageKind,
      ...(typeof candidate.resourceId === 'string' && candidate.resourceId.trim()
        ? { resourceId: candidate.resourceId.trim() }
        : {}),
    })
  }

  return usages
}

export function resolvePlanDocumentResourceAbsolutePath(projectPath: string, relativePath: string) {
  const resolvedRoot = path.resolve(projectPath)
  const absolutePath = path.resolve(resolvedRoot, relativePath)
  const normalizedRoot = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  if (absolutePath !== resolvedRoot && !absolutePath.startsWith(normalizedRoot)) {
    throw new Error('非法 plan 文档资源路径')
  }
  return absolutePath
}

export function isPlanAssetRelativePath(relativePath: string) {
  return relativePath.replace(/\\/g, '/').startsWith('.hongbaoshu/assets/plan/')
}

export function normalizeProjectPath(value: unknown) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized || null
}

export function normalizeProjectPathComparisonKey(value: unknown) {
  const normalized = normalizeProjectPath(value)
  if (!normalized) {
    return null
  }

  return workspacePlatform.absoluteKey(normalized)
}

export function normalizePersistentProjectPath(value: unknown) {
  const normalized = normalizeProjectPath(value)
  return normalized && !isTransientWorkspacePath(normalized) ? normalized : null
}

export function resolveConfiguredPlanProjectPath() {
  return normalizePersistentProjectPath(loadPlanProjectPath())
}

function resolveProjectStoreRoot(projectPath: string | null) {
  const envPlanStorePath = process.env.HBS_PLAN_STORE_FILE?.trim()
  if (envPlanStorePath) {
    const ext = path.extname(envPlanStorePath).toLowerCase()
    return ext === '.json'
      ? path.join(path.dirname(envPlanStorePath), path.basename(envPlanStorePath, ext))
      : envPlanStorePath
  }

  if (!projectPath) {
    return resolveIndexStoreLocation().rootDir
  }

  return path.join(projectPath, '.hongbaoshu', 'plans')
}

export function resolveProjectStoreDirs(projectPath: string | null) {
  const rootDir = resolveProjectStoreRoot(projectPath)
  const documentsDir = path.join(rootDir, 'documents')
  const historyDir = path.join(rootDir, 'history')
  return {
    rootDir,
    documentsDir,
    historyDir,
  }
}

export function resolvePlanAssetDir(planId: string, projectPath: string) {
  return path.join(projectPath, '.hongbaoshu', 'assets', 'plan', sanitizePlanFileName(planId))
}

export function resolvePlanDocumentPath(planId: string, projectPath?: string | null) {
  return path.join(
    resolveProjectStoreDirs(normalizeProjectPath(projectPath)).documentsDir,
    `${sanitizePlanFileName(planId)}.json`,
  )
}

export function resolvePlanHistoryPath(planId: string, projectPath?: string | null) {
  return path.join(
    resolveProjectStoreDirs(normalizeProjectPath(projectPath)).historyDir,
    `${sanitizePlanFileName(planId)}.json`,
  )
}

function resolveLegacyPlanDocumentPath(planId: string) {
  return path.join(resolveProjectStoreDirs(null).documentsDir, `${sanitizePlanFileName(planId)}.json`)
}

function resolveLegacyPlanHistoryPath(planId: string) {
  return path.join(resolveProjectStoreDirs(null).historyDir, `${sanitizePlanFileName(planId)}.json`)
}

function resolvePlanDocumentReadPath(planId: string, projectPath?: string | null) {
  return path.join(
    resolveProjectStoreRoot(normalizeProjectPath(projectPath)),
    'documents',
    `${sanitizePlanFileName(planId)}.json`,
  )
}

function resolvePlanHistoryReadPath(planId: string, projectPath?: string | null) {
  return path.join(
    resolveProjectStoreRoot(normalizeProjectPath(projectPath)),
    'history',
    `${sanitizePlanFileName(planId)}.json`,
  )
}

function resolvePlanReadCandidates(planId: string, projectPath?: string | null) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  // Candidate discovery is read-only. Never mkdir a persisted projectPath just
  // because session metadata mentions it; the drive may be offline and a read
  // must still fall back to the app-owned legacy record.
  const projectDocumentPath = normalizedProjectPath && canReadPlanProjectStorage(normalizedProjectPath)
    ? resolvePlanDocumentReadPath(planId, normalizedProjectPath)
    : null
  const legacyDocumentPath = resolvePlanDocumentReadPath(planId, null)
  return [
    projectDocumentPath,
    legacyDocumentPath,
  ].filter((candidate, index, list): candidate is string => Boolean(candidate) && list.indexOf(candidate) === index)
}

function resolvePlanHistoryCandidates(planId: string, projectPath?: string | null) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  const projectHistoryPath = normalizedProjectPath && canReadPlanProjectStorage(normalizedProjectPath)
    ? resolvePlanHistoryReadPath(planId, normalizedProjectPath)
    : null
  const legacyHistoryPath = resolvePlanHistoryReadPath(planId, null)
  return [
    projectHistoryPath,
    legacyHistoryPath,
  ].filter((candidate, index, list): candidate is string => Boolean(candidate) && list.indexOf(candidate) === index)
}

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

function parseJson(raw: string | null | undefined) {
  if (!raw) {
    return null
  }
  try {
    return JSON.parse(stripUtf8Bom(raw)) as unknown
  } catch {
    return null
  }
}

const corruptPlanIndexStates = new WeakSet<StoredPlanIndexState>()
const backedUpCorruptIndexSignatures = new Map<string, string>()
let suppressCorruptIndexAutoWriteDepth = 0

function markPlanIndexCorrupted(index: StoredPlanIndexState): StoredPlanIndexState {
  corruptPlanIndexStates.add(index)
  Object.defineProperty(index, 'corrupted', {
    value: true,
    enumerable: false,
    configurable: true,
  })
  return index
}

function preserveCorruptPlanIndexBackup(indexPath: string): string | null {
  try {
    const resolvedIndex = path.resolve(indexPath)
    const stat = fs.lstatSync(resolvedIndex)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return null
    }
    const rawBytes = fs.readFileSync(resolvedIndex)
    const signature = `${stat.size}:${stat.mtimeMs}:${rawBytes.subarray(0, 64).toString('hex')}`
    if (backedUpCorruptIndexSignatures.get(resolvedIndex) === signature) {
      return null
    }
    const timestamp = Date.now()
    const baseCandidate = `${resolvedIndex}.corrupt.${timestamp}.json`
    const backupPath = fs.existsSync(baseCandidate)
      ? `${resolvedIndex}.corrupt.${timestamp}-${randomUUID().slice(0, 8)}.json`
      : baseCandidate
    const tempPath = path.join(
      path.dirname(resolvedIndex),
      `.${path.basename(backupPath)}.${process.pid}-${randomUUID()}.tmp`,
    )
    try {
      fs.writeFileSync(tempPath, rawBytes)
      fs.renameSync(tempPath, backupPath)
    } catch (error) {
      fs.rmSync(tempPath, { force: true })
      throw error
    }
    backedUpCorruptIndexSignatures.set(resolvedIndex, signature)
    console.warn(`[PlanStore] 索引文件损坏或版本无法识别，已备份至: ${backupPath}`)
    return backupPath
  } catch (error) {
    console.warn('[PlanStore] 备份损坏索引文件失败:', error)
    return null
  }
}

function isRecognizedPlanIndexObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false
  }
  const candidate = raw as Record<string, unknown>
  if (candidate.version === PLAN_STORE_VERSION) {
    return true
  }
  if (
    (candidate.version === 1 || candidate.version === undefined)
    && (
      (candidate.global !== null && typeof candidate.global === 'object' && !Array.isArray(candidate.global))
      || (candidate.sessions !== null && typeof candidate.sessions === 'object' && !Array.isArray(candidate.sessions))
    )
  ) {
    return true
  }
  return false
}

function looksLikeLegacyState(raw: unknown): raw is LegacyStoredPlanState {
  if (!raw || typeof raw !== 'object') {
    return false
  }
  const candidate = raw as Record<string, unknown>
  const buckets = [
    candidate.global,
    ...Object.values(candidate.sessions && typeof candidate.sessions === 'object'
      ? candidate.sessions as Record<string, unknown>
      : {}),
  ]

  return buckets.some((bucket) => {
    if (!bucket || typeof bucket !== 'object') {
      return false
    }
    const plans = (bucket as { plans?: unknown }).plans
    if (!plans || typeof plans !== 'object') {
      return false
    }
    return Object.values(plans as Record<string, unknown>).some((entry) =>
      Boolean(entry && typeof entry === 'object' && Array.isArray((entry as { steps?: unknown }).steps)),
    )
  })
}

function parseLegacyBucket(raw: unknown): LegacyStoredPlanBucket {
  if (!raw || typeof raw !== 'object') {
    return {
      activePlanId: null,
      plans: {},
    }
  }

  const record = raw as Partial<LegacyStoredPlanBucket>
  const plans = record.plans && typeof record.plans === 'object'
    ? Object.fromEntries(
        Object.entries(record.plans).filter(([, value]) =>
          Boolean(value && typeof value === 'object' && Array.isArray((value as StoredPlanRecord).steps)),
        ),
      ) as Record<string, StoredPlanRecord>
    : {}

  return {
    activePlanId: typeof record.activePlanId === 'string' ? record.activePlanId : null,
    plans,
  }
}

function parseIndexBucket(raw: unknown): StoredPlanBucket {
  if (!raw || typeof raw !== 'object') {
    return createBucket()
  }

  const record = raw as Partial<StoredPlanBucket>
  const plans = record.plans && typeof record.plans === 'object'
    ? Object.fromEntries(
        Object.entries(record.plans).filter(([, value]) =>
          Boolean(
            value
            && typeof value === 'object'
            && typeof (value as StoredPlanIndexEntry).totalSteps === 'number'
            && typeof (value as StoredPlanIndexEntry).completedSteps === 'number'
            && (value as StoredPlanIndexEntry).metadata
            && typeof (value as StoredPlanIndexEntry).metadata === 'object',
          ),
        ),
      ) as Record<string, StoredPlanIndexEntry>
    : {}

  return {
    activePlanId: typeof record.activePlanId === 'string' ? record.activePlanId : null,
    plans,
  }
}

function isPlanIndexEntry(value: unknown): value is StoredPlanIndexEntry {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as StoredPlanIndexEntry).totalSteps === 'number'
    && typeof (value as StoredPlanIndexEntry).completedSteps === 'number'
    && (value as StoredPlanIndexEntry).metadata
    && typeof (value as StoredPlanIndexEntry).metadata === 'object',
  )
}

function parseTrashState(raw: unknown): StoredTrashState {
  if (!raw || typeof raw !== 'object') {
    return createTrashState()
  }

  const record = raw as Partial<StoredTrashState>
  const plans = record.plans && typeof record.plans === 'object'
    ? Object.fromEntries(
        Object.entries(record.plans).flatMap(([planId, value]) => {
          if (!value || typeof value !== 'object') {
            return []
          }
          const candidate = value as Partial<StoredPlanTrashEntry>
          if (
            candidate.kind !== 'plan'
            || typeof candidate.planId !== 'string'
            || typeof candidate.itemId !== 'string'
            || typeof candidate.deletedAt !== 'string'
            || !isPlanIndexEntry(candidate.entry)
          ) {
            return []
          }
          const originalScope = candidate.originalScope === 'session' ? 'session' : 'global'
          return [[planId, {
            itemId: candidate.itemId,
            kind: 'plan' as const,
            planId: candidate.planId,
            deletedAt: candidate.deletedAt,
            originalScope,
            ...(typeof candidate.originalSessionId === 'string' ? { originalSessionId: candidate.originalSessionId } : {}),
            ...(typeof candidate.originalActivePlanId === 'string' || candidate.originalActivePlanId === null
              ? { originalActivePlanId: candidate.originalActivePlanId }
              : {}),
            entry: candidate.entry,
          }]]
        }),
      ) as Record<string, StoredPlanTrashEntry>
    : {}

  return {
    plans,
  }
}

function parseIndexState(raw: unknown): StoredPlanIndexState {
  if (!raw || typeof raw !== 'object') {
    return createIndexState()
  }

  const candidate = raw as Partial<StoredPlanIndexState>
  return {
    version: PLAN_STORE_VERSION,
    global: parseIndexBucket(candidate.global),
    sessions: candidate.sessions && typeof candidate.sessions === 'object'
      ? Object.fromEntries(
          Object.entries(candidate.sessions).map(([sessionId, value]) => [sessionId, parseIndexBucket(value)]),
        )
      : {},
    trash: parseTrashState(candidate.trash),
  }
}

function isPathWithin(rootPath: string, targetPath: string) {
  const relative = path.relative(rootPath, targetPath)
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative))
}

function usesProjectManagedPlanStorage(projectPath: string | null | undefined) {
  return Boolean(normalizeProjectPath(projectPath) && !process.env.HBS_PLAN_STORE_FILE?.trim())
}

function canReadPlanProjectStorage(projectPath: string): boolean {
  if (!usesProjectManagedPlanStorage(projectPath)) return true
  try {
    return withPlanProjectFilesystemAuthority({ projectPath }, 'read', () => true)
  } catch {
    return false
  }
}

export function assertPlanProjectMutationAuthorityAvailable(
  projectPath: string | null | undefined,
  sessionId?: string,
) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  if (!usesProjectManagedPlanStorage(normalizedProjectPath)) return
  withPlanProjectFilesystemAuthority({
    projectPath: normalizedProjectPath!,
    ...(sessionId ? { sessionId } : {}),
  }, 'write', () => undefined)
}

function writePlanFile(
  targetPath: string,
  content: string | Buffer,
  authority?: PlanProjectMutationAuthority,
) {
  const projectPath = normalizeProjectPath(authority?.projectPath)
  if (!usesProjectManagedPlanStorage(projectPath)) {
    const resolvedTarget = path.resolve(targetPath)
    const dir = path.dirname(resolvedTarget)
    fs.mkdirSync(dir, { recursive: true })
    const tempPath = path.join(
      dir,
      `.${path.basename(resolvedTarget)}.${process.pid}-${Date.now()}-${randomUUID()}.tmp`,
    )
    try {
      fs.writeFileSync(tempPath, content)
      fs.renameSync(tempPath, resolvedTarget)
    } catch (error) {
      fs.rmSync(tempPath, { force: true })
      throw error
    }
    return { absolutePath: resolvedTarget, byteLength: Buffer.byteLength(content) }
  }

  return writePlanProjectFile(
    { ...authority!, projectPath: projectPath! },
    targetPath,
    content,
  )
}

function writeJsonFile(
  targetPath: string,
  value: unknown,
  authority?: PlanProjectMutationAuthority,
) {
  writePlanFile(targetPath, JSON.stringify(value, null, 2), authority)
}

export function writeIndex(index: StoredPlanIndexState) {
  if (suppressCorruptIndexAutoWriteDepth > 0 && corruptPlanIndexStates.has(index)) {
    return
  }
  const indexPath = resolveIndexStoreLocation().indexPath
  if (fs.existsSync(indexPath)) {
    try {
      const existingParsed = parseJson(fs.readFileSync(indexPath, 'utf8'))
      if (!looksLikeLegacyState(existingParsed) && !isRecognizedPlanIndexObject(existingParsed)) {
        preserveCorruptPlanIndexBackup(indexPath)
      }
    } catch {
      preserveCorruptPlanIndexBackup(indexPath)
    }
  }
  writeJsonFile(indexPath, index)
  corruptPlanIndexStates.delete(index)
}

export function writePlanRecordFile(
  record: StoredPlanRecord,
  options?: { preferLegacy?: boolean; executionContext?: ToolExecutionContext },
) {
  const targetPath = options?.preferLegacy
    ? resolveLegacyPlanDocumentPath(record.metadata.id)
    : resolvePlanDocumentPath(record.metadata.id, record.metadata.projectPath)
  writeJsonFile(targetPath, record, options?.preferLegacy
    ? undefined
    : {
        projectPath: record.metadata.projectPath,
        ...(record.metadata.sessionId ? { sessionId: record.metadata.sessionId } : {}),
        ...(options?.executionContext ? { executionContext: options.executionContext } : {}),
      })
}

function readPlanFile(
  targetPath: string,
  projectPath?: string | null,
) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  const isProjectTarget = usesProjectManagedPlanStorage(normalizedProjectPath)
    && isPathWithin(path.resolve(normalizedProjectPath!), path.resolve(targetPath))
  if (!isProjectTarget) {
    try {
      const stats = fs.statSync(targetPath)
      if (!stats.isFile()) return null
      return {
        content: fs.readFileSync(targetPath),
        byteLength: stats.size,
        modifiedAtMs: stats.mtimeMs,
      }
    } catch (error) {
      if (isMissingPlanProjectPathError(error)) return null
      throw error
    }
  }

  return readPlanProjectFile({ projectPath: normalizedProjectPath! }, targetPath)
}

export function inspectPlanFile(
  targetPath: string,
  projectPath?: string | null,
) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  const isProjectTarget = usesProjectManagedPlanStorage(normalizedProjectPath)
    && isPathWithin(path.resolve(normalizedProjectPath!), path.resolve(targetPath))
  if (!isProjectTarget) {
    try {
      const stats = fs.statSync(targetPath)
      return stats.isFile()
        ? { byteLength: stats.size, modifiedAtMs: stats.mtimeMs }
        : null
    } catch (error) {
      if (isMissingPlanProjectPathError(error)) return null
      throw error
    }
  }

  return inspectPlanProjectFile({ projectPath: normalizedProjectPath! }, targetPath)
}

export function resolveSessionProjectPath(sessionId: string | undefined) {
  if (!sessionId) {
    return null
  }
  const metadata = getSessionMetadata(sessionId)
  return (
    normalizePersistentProjectPath(metadata?.preferredProjectPath)
    ?? normalizePersistentProjectPath(metadata?.preferredWorkspacePath)
    ?? normalizePersistentProjectPath(metadata?.projectPath)
    ?? normalizePersistentProjectPath(metadata?.workspacePath)
    ?? resolveMetadataWorkContextPath(metadata)
  )
}

function isPlanRevision(item: unknown, planId: string): item is PlanRevisionDto {
  return Boolean(
    item
    && typeof item === 'object'
    && typeof (item as PlanRevisionDto).id === 'string'
    && (item as PlanRevisionDto).planId === planId
    && typeof (item as PlanRevisionDto).action === 'string'
    && typeof (item as PlanRevisionDto).recordedAt === 'string'
    && typeof (item as PlanRevisionDto).actor === 'string'
    && typeof (item as PlanRevisionDto).snapshot === 'object'
  )
}

function planHistorySegmentsPath(legacyPath: string) {
  return `${legacyPath}.revisions`
}

function listPlanHistorySegments(legacyPath: string, projectPath?: string | null): string[] {
  const directory = planHistorySegmentsPath(legacyPath)
  const normalizedProject = normalizeProjectPath(projectPath)
  try {
    const entries = normalizedProject && usesProjectManagedPlanStorage(normalizedProject) && isPathWithin(normalizedProject, directory)
      ? listPlanProjectDirectory({ projectPath: normalizedProject }, directory).filter(entry => entry.kind === 'file').map(entry => entry.name)
      : fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name)
    return entries.filter(name => /^\d{24}-[\da-f-]{36}\.json$/u.test(name)).map(name => path.join(directory, name))
  } catch (error) {
    if (isMissingPlanProjectPathError(error)) return []
    throw error
  }
}

export function* iteratePlanHistoryRevisions(planId: string, projectPath?: string | null): Generator<PlanRevisionDto> {
  const candidates = resolvePlanHistoryCandidates(planId, projectPath)
  const segments = candidates.flatMap(candidate => listPlanHistorySegments(candidate, projectPath))
    .sort((left, right) => path.basename(right).localeCompare(path.basename(left)))
  const seen = new Set<string>()
  for (const segment of segments) {
    const file = readPlanFile(segment, projectPath)
    const item = parseJson(file?.content.toString('utf8'))
    if (!isPlanRevision(item, planId) || seen.has(item.id)) continue
    seen.add(item.id)
    yield item
  }
  // The prior format is a JSON array. Leave it intact and serve its retained
  // entries after the new individually committed revisions.
  for (const candidate of candidates) {
    const file = readPlanFile(candidate, projectPath)
    if (!file) continue
    const legacy = parseJson(file.content.toString('utf8'))
    if (!Array.isArray(legacy)) continue
    for (const item of legacy) {
      if (!isPlanRevision(item, planId) || seen.has(item.id)) continue
      seen.add(item.id)
      yield item
    }
  }
}

let lastRevisionOrder = 0n

export function appendPlanRevision(
  planId: string,
  projectPath: string | null | undefined,
  entry: Omit<PlanRevisionDto, 'id' | 'planId' | 'recordedAt'>,
  executionContext?: ToolExecutionContext,
) {
  const clockOrder = BigInt(Date.now()) * 1_000_000n
  lastRevisionOrder = clockOrder > lastRevisionOrder ? clockOrder : lastRevisionOrder + 1n
  const fileName = `${lastRevisionOrder.toString().padStart(24, '0')}-${randomUUID()}.json`
  writeJsonFile(path.join(planHistorySegmentsPath(resolvePlanHistoryPath(planId, projectPath)), fileName), {
    id: uid('plan-revision'),
    planId,
    recordedAt: nowIso(),
    ...entry,
  }, {
    projectPath,
    ...(entry.snapshot.metadata?.sessionId ? { sessionId: entry.snapshot.metadata.sessionId } : {}),
    ...(executionContext ? { executionContext } : {}),
  })
}

function operationMetadata(operation: PlanApplyPatchOperation): PlanRevisionOperationDto {
  return omitEmpty({
    id: typeof operation.id === 'string' ? operation.id : undefined,
    type: operation.type,
    stepId: 'stepId' in operation ? operation.stepId : undefined,
    blockId: 'blockId' in operation ? operation.blockId : undefined,
    summary: 'summary' in operation && typeof operation.summary === 'string'
      ? operation.summary
      : 'content' in operation && typeof operation.content === 'string'
        ? operation.content
        : 'title' in operation && typeof operation.title === 'string'
          ? operation.title
          : 'label' in operation && typeof operation.label === 'string'
            ? operation.label
            : undefined,
  }) as PlanRevisionOperationDto
}

function appliedOperationMetadata(operation: PlanApplyPatchAppliedOperation): PlanRevisionOperationDto {
  return omitEmpty({
    id: operation.id,
    type: operation.type,
    action: operation.action,
    stepId: operation.stepId,
    blockId: operation.blockId,
    summary: operation.summary,
  }) as PlanRevisionOperationDto
}

export function createScopedPatchRevisionMetadata(input: {
  snapshot?: PlanMountSnapshot | null
  operations: readonly PlanApplyPatchOperation[]
  result: Extract<PlanApplyPatchResult, { ok: false }> | { ok: true; appliedOperations: readonly PlanApplyPatchAppliedOperation[] }
  actor?: PlanApplyPatchActor
  authorId?: string
  authorName?: string
  authorRole?: string
  nextRevisionId?: string
  sessionId?: string
  agentId?: string
  agentName?: string
  rootStepId?: string
  rootBlockId?: string
  scopeKind?: string
  baseRevisionId?: string
}): PlanRevisionMetadataDto {
  const failure = input.result.ok ? null : input.result
  const guard = failure
    ? failure.code === 'guard_rejected' && failure.guard
      ? failure.guard
      : { code: failure.code, message: failure.message }
    : undefined
  return omitEmpty({
    kind: 'plan.writeback',
    result: failure ? 'rejected' : 'applied',
    mountId: input.snapshot?.mountId,
    sessionId: input.snapshot?.sessionId ?? input.sessionId,
    agentId: input.agentId,
    agentName: input.agentName,
    scopeKind: input.snapshot?.scopeKind ?? input.scopeKind,
    rootStepId: input.snapshot?.rootStepId ?? input.rootStepId,
    rootBlockId: input.snapshot?.rootBlockId ?? input.rootBlockId,
    baseRevisionId: input.snapshot?.revisionId ?? input.baseRevisionId,
    nextRevisionId: input.nextRevisionId,
    authorId: input.authorId,
    authorName: input.authorName,
    authorRole: input.authorRole,
    operationIndex: failure?.operationIndex,
    operationType: failure?.operationType,
    guard,
    requestedOperations: input.operations.map(operationMetadata),
    appliedOperations: input.result.ok ? input.result.appliedOperations.map(appliedOperationMetadata) : undefined,
  }) as PlanRevisionMetadataDto
}

export function readPlanRecordFile(
  planId: string,
  projectPath?: string | null,
  options?: { allowProjectBindingMigration?: boolean },
): StoredPlanRecord | null {
  const file = resolvePlanReadCandidates(planId, projectPath)
    .map((candidate) => readPlanFile(candidate, projectPath))
    .find((candidate) => candidate !== null)
  if (!file) {
    return null
  }
  const parsed = parseJson(file.content.toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as StoredPlanRecord).steps)) {
    return null
  }
  const record = parsed as StoredPlanRecord
  if (!options?.allowProjectBindingMigration) {
    const expectedProjectPath = normalizePersistentProjectPath(projectPath)
    const recordProjectPath = normalizePersistentProjectPath(record.metadata.projectPath)
    if (
      normalizeProjectPathComparisonKey(expectedProjectPath)
        !== normalizeProjectPathComparisonKey(recordProjectPath)
    ) {
      throw new Error('plan_project_record_binding_mismatch')
    }
  }
  return {
    ...record,
    document: normalizePlanDocument(record.document, record.metadata.updatedAt, {
      context: record.context,
      successCriteria: record.successCriteria,
    }, record.metadata.id),
  }
}

function removeAuthorizedPlanMutationTarget(
  targetPath: string,
  authority?: PlanProjectMutationAuthority,
  options?: { recursive?: boolean },
) {
  const projectPath = normalizeProjectPath(authority?.projectPath)
  if (!usesProjectManagedPlanStorage(projectPath)) {
    fs.rmSync(targetPath, { recursive: options?.recursive === true, force: true })
    return
  }
  removePlanProjectPath({
    authority: { ...authority!, projectPath: projectPath! },
    targetPath,
    recursive: options?.recursive,
  })
}

export function removePlanRecordFile(
  planId: string,
  projectPath?: string | null,
  sessionId?: string,
) {
  const projectTarget = normalizeProjectPath(projectPath)
    ? path.resolve(resolvePlanDocumentReadPath(planId, projectPath))
    : null
  for (const filePath of resolvePlanReadCandidates(planId, projectPath)) {
    removeAuthorizedPlanMutationTarget(filePath, projectTarget
      && normalizeProjectPathComparisonKey(projectTarget)
        === normalizeProjectPathComparisonKey(filePath)
      ? { projectPath, ...(sessionId ? { sessionId } : {}) }
      : undefined)
  }
}

export function removePlanHistoryFile(
  planId: string,
  projectPath?: string | null,
  sessionId?: string,
) {
  const projectTarget = normalizeProjectPath(projectPath)
    ? path.resolve(resolvePlanHistoryReadPath(planId, projectPath))
    : null
  for (const filePath of resolvePlanHistoryCandidates(planId, projectPath)) {
    const authority = projectTarget
      && normalizeProjectPathComparisonKey(projectTarget)
        === normalizeProjectPathComparisonKey(filePath)
      ? { projectPath, ...(sessionId ? { sessionId } : {}) }
      : undefined
    removeAuthorizedPlanMutationTarget(filePath, authority)
    removeAuthorizedPlanMutationTarget(planHistorySegmentsPath(filePath), authority, { recursive: true })
  }
}

export function removePlanAssetDirectory(
  planId: string,
  projectPath?: string | null,
  sessionId?: string,
) {
  const normalizedProjectPath = normalizeProjectPath(projectPath)
  if (!normalizedProjectPath) {
    return
  }

  const assetDir = path.join(
    normalizedProjectPath,
    '.hongbaoshu',
    'assets',
    'plan',
    sanitizePlanFileName(planId),
  )
  removeAuthorizedPlanMutationTarget(
    assetDir,
    { projectPath: normalizedProjectPath, ...(sessionId ? { sessionId } : {}) },
    { recursive: true },
  )
}

export function getSessionBucket(index: StoredPlanIndexState, sessionId: string) {
  if (!index.sessions[sessionId]) {
    index.sessions[sessionId] = createBucket()
  }
  return index.sessions[sessionId]
}

function normalizePlanMetadataString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizePlanVerificationEvidencePath(value: unknown) {
  const text = normalizePlanMetadataString(value)
  if (!text) return null
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
    || text.startsWith('/')
    || text.startsWith('//')
    || text.startsWith('\\\\')
    || text.startsWith('./')
    || text.startsWith('.\\')
    || text.startsWith('../')
    || text.startsWith('..\\')
  ) {
    return null
  }
  const normalized = text.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (
    normalized.includes(':')
    || normalized.startsWith('.hongbaoshu/')
    || normalized === '.hongbaoshu'
    || normalized.includes('runtime-command-log')
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return null
  }
  return normalized
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function omitEmpty<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => {
      if (entry === undefined || entry === null || entry === '') return false
      if (Array.isArray(entry) && entry.length === 0) return false
      return true
    }),
  ) as Partial<T>
}

export function normalizeStringList(value: unknown): string[] | undefined {
  const rawItems = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\r\n,]+/)
      : []
  const normalized = rawItems
    .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
    .filter(Boolean)
  return normalized.length ? [...new Set(normalized)] : undefined
}

function normalizeArtifactRelation(value: unknown): WorkArtifactRef['relation'] | undefined {
  return value === 'targets'
    || value === 'affects'
    || value === 'documents'
    || value === 'implements'
    || value === 'prototypes'
    || value === 'verifies'
    ? value
    : undefined
}

export function normalizeWorkArtifactRefs(
  value: unknown,
  options: { safeVerificationEvidencePaths?: boolean } = {},
): WorkArtifactRef[] | undefined {
  const rawItems = Array.isArray(value) ? value : []
  const seen = new Set<string>()
  const refs: WorkArtifactRef[] = []
  for (const item of rawItems) {
    if (!isRecord(item)) continue
    const kind = normalizePlanMetadataString(item.kind) as WorkArtifactRef['kind'] | null
    if (!kind) continue
    const ref = normalizePlanMetadataString(item.ref)
    const id = normalizePlanMetadataString(item.id)
    const pathValue = options.safeVerificationEvidencePaths
      ? normalizePlanVerificationEvidencePath(item.path)
      : normalizePlanMetadataString(item.path)
    const blockId = normalizePlanMetadataString(item.blockId)
    const normalized: WorkArtifactRef = omitEmpty({
      kind,
      ref: ref ?? undefined,
      id: id ?? undefined,
      path: pathValue ?? undefined,
      workspaceId: normalizePlanMetadataString(item.workspaceId) ?? undefined,
      projectId: normalizePlanMetadataString(item.projectId) ?? undefined,
      label: normalizePlanMetadataString(item.label) ?? undefined,
      parentRef: normalizePlanMetadataString(item.parentRef) ?? undefined,
      runId: normalizePlanMetadataString(item.runId) ?? undefined,
      blockId: blockId ?? undefined,
      blockIds: normalizeStringList(item.blockIds),
      source: normalizePlanMetadataString(item.source) ?? undefined,
      relation: normalizeArtifactRelation(item.relation),
    }) as WorkArtifactRef
    if (!normalized.ref && !normalized.id && !normalized.path && !normalized.blockId) continue
    const key = normalized.ref ?? [normalized.kind, normalized.id, normalized.path, normalized.blockId].filter(Boolean).join(':')
    if (!key || seen.has(key)) continue
    seen.add(key)
    refs.push(normalized)
  }
  return refs.length ? refs : undefined
}

export function normalizeVerificationRefs(value: unknown): VerificationRef[] | undefined {
  const rawItems = Array.isArray(value) ? value : []
  const seen = new Set<string>()
  const refs: VerificationRef[] = []
  for (const item of rawItems) {
    if (!isRecord(item)) continue
    const id = normalizePlanMetadataString(item.id)
    const kind = normalizePlanMetadataString(item.kind)
    if (!id || !kind) continue
    if (!['test', 'build', 'preview', 'review', 'manual-check'].includes(kind)) continue
    const normalized: VerificationRef = omitEmpty({
      id,
      kind: kind as VerificationRef['kind'],
      label: normalizePlanMetadataString(item.label) ?? undefined,
      command: normalizePlanMetadataString(item.command) ?? undefined,
      path: normalizePlanVerificationEvidencePath(item.path) ?? undefined,
      status: item.status === 'planned'
        || item.status === 'passed'
        || item.status === 'failed'
        || item.status === 'skipped'
        ? item.status
        : undefined,
      sourceRefs: normalizeWorkArtifactRefs(item.sourceRefs, { safeVerificationEvidencePaths: true }),
    }) as VerificationRef
    if (seen.has(normalized.id)) continue
    seen.add(normalized.id)
    refs.push(normalized)
  }
  return refs.length ? refs : undefined
}

function resolveMetadataWorkContextPath(metadata: Record<string, unknown> | null | undefined) {
  const workContext = isRecord(metadata?.workContext) ? metadata.workContext : null
  const workspaceBinding = isRecord(workContext?.workspaceBinding) ? workContext.workspaceBinding : null
  const projectRef = isRecord(workContext?.projectRef) ? workContext.projectRef : null
  return normalizePersistentProjectPath(workspaceBinding?.rootPath)
    ?? normalizePersistentProjectPath(projectRef?.rootPath)
}

export function resolveExecutionContextProjectPath(executionContext?: ToolExecutionContext | null) {
  return normalizePersistentProjectPath(executionContext?.workspaceRoot)
    ?? normalizePersistentProjectPath(executionContext?.workContext?.workspaceBinding?.rootPath)
    ?? normalizePersistentProjectPath(executionContext?.workContext?.projectRef?.rootPath)
    ?? normalizePersistentProjectPath(executionContext?.projectRef?.rootPath)
}

export function buildPlanExecutionMetadata(
  executionContext: ToolExecutionContext | null | undefined,
  fallback: {
    scope: PlanMetadataDto['scope']
    sessionId?: string
  },
): Partial<PlanMetadataDto> {
  const persistence = executionContext?.persistence
    ?? (fallback.scope === 'session' ? 'session' : 'workspace')
  const ownerRef = executionContext?.ownerRef
    ?? (fallback.sessionId ? { parentSessionId: fallback.sessionId } : undefined)
  const projectRef = executionContext?.projectRef
    && !isTransientWorkspacePath(executionContext.projectRef.rootPath)
    ? executionContext.projectRef
    : undefined
  const workContextRoot =
    executionContext?.workContext?.workspaceBinding?.rootPath
    ?? executionContext?.workContext?.projectRef?.rootPath
  const workContext = executionContext?.workContext
    && !isTransientWorkspacePath(workContextRoot)
    ? executionContext.workContext
    : undefined

  return {
    ...(projectRef ? { projectRef } : {}),
    ...(executionContext?.runPosture ? { runPosture: executionContext.runPosture } : {}),
    ...(workContext ? { workContext } : {}),
    persistence,
    ...(ownerRef ? { ownerRef } : {}),
  }
}

export function resolvePlanExecutionContext(input: {
  executionContext?: ToolExecutionContext | null
  sessionId?: string
  projectPath?: string | null
  scope: PlanMetadataDto['scope']
}) {
  if (input.executionContext) {
    return input.executionContext
  }
  const scoped = readCurrentPlanProjectAuthority()
  return scoped && input.projectPath
    && normalizeProjectPathComparisonKey(scoped.projectPath)
      === normalizeProjectPathComparisonKey(input.projectPath)
    ? scoped.context
    : undefined
}

function normalizePlanStatus(value: unknown): PlanMetadataDto['status'] {
  return value === 'draft'
    || value === 'pending_approval'
    || value === 'active'
    || value === 'paused'
    || value === 'completed'
    || value === 'archived'
    ? value
    : 'active'
}

function normalizePlanSource(value: unknown): PlanMetadataDto['source'] {
  return value === 'ai_generated' || value === 'user_created' || value === 'template'
    ? value
    : 'user_created'
}

function normalizeScannedPlanRecord(raw: unknown, fallbackPlanId: string, projectPath: string): StoredPlanRecord | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as Partial<StoredPlanRecord>).steps)) {
    return null
  }

  const candidate = raw as Partial<StoredPlanRecord>
  const metadata = candidate.metadata && typeof candidate.metadata === 'object'
    ? candidate.metadata as Partial<PlanMetadataDto>
    : {}
  const planId = normalizePlanMetadataString(metadata.id) ?? normalizePlanMetadataString(fallbackPlanId)
  if (!planId) {
    return null
  }

  const timestamp = nowIso()
  const createdAt = normalizePlanMetadataString(metadata.createdAt) ?? timestamp
  const updatedAt = normalizePlanMetadataString(metadata.updatedAt) ?? createdAt
  const sessionId = normalizePlanMetadataString(metadata.sessionId)
  const scope: PlanMetadataDto['scope'] = metadata.scope === 'session' && sessionId ? 'session' : 'global'
  const successCriteria = normalizePlanSuccessCriteria(candidate.successCriteria) ?? undefined
  const context = normalizePlanContext(candidate.context)

  return {
    metadata: {
      id: planId,
      title: normalizePlanTitle(metadata.title),
      createdAt,
      updatedAt,
      scope,
      status: normalizePlanStatus(metadata.status),
      source: normalizePlanSource(metadata.source),
      ...(scope === 'session' && sessionId ? { sessionId } : {}),
      projectPath,
      ...(normalizeWorkArtifactRefs(metadata.targetRefs) ? { targetRefs: normalizeWorkArtifactRefs(metadata.targetRefs) } : {}),
      ...(normalizeWorkArtifactRefs(metadata.contextRefs) ? { contextRefs: normalizeWorkArtifactRefs(metadata.contextRefs) } : {}),
      ...(normalizeVerificationRefs(metadata.verificationRefs) ? { verificationRefs: normalizeVerificationRefs(metadata.verificationRefs) } : {}),
    },
    steps: candidate.steps as PlanStepDto[],
    ...(context ? { context } : {}),
    ...(successCriteria ? { successCriteria } : {}),
    document: normalizePlanDocument(candidate.document, updatedAt, {
      ...(context ? { context } : {}),
      successCriteria,
    }, planId),
  }
}

function sameIndexEntry(left: StoredPlanIndexEntry | undefined, right: StoredPlanIndexEntry) {
  return Boolean(left) && JSON.stringify(left) === JSON.stringify(right)
}

function readPlanDocumentScanState(
  documentsDir: string,
  projectPath: string,
): PlanDocumentScanCacheEntry | null {
  const cacheKey = path.resolve(documentsDir)
  const cached = planDocumentScanCache.get(cacheKey)
  const now = Date.now()
  if (cached && now - cached.checkedAt < PLAN_DOCUMENT_SCAN_CACHE_TTL_MS) {
    return cached
  }

  let latestMtime = 0
  let totalSize = 0
  const files: string[] = []
  try {
    for (const entry of listPlanProjectDirectory({ projectPath }, documentsDir)) {
      if (entry.kind !== 'file' || path.extname(entry.name).toLowerCase() !== '.json') continue
      files.push(entry.name)
      latestMtime = Math.max(latestMtime, Math.trunc(entry.modifiedAtMs))
      totalSize += entry.byteLength
    }
  } catch (error) {
    if (!isMissingPlanProjectPathError(error)) throw error
    planDocumentScanCache.delete(cacheKey)
    return null
  }

  const next: PlanDocumentScanCacheEntry = {
    fingerprint: [
      files.sort((left, right) => left.localeCompare(right)).join('\u0000'),
      latestMtime,
      totalSize,
    ].join(':'),
    checkedAt: now,
    files,
    parsedFingerprint: cached?.parsedFingerprint,
  }
  planDocumentScanCache.set(cacheKey, next)
  return next
}

function scanProjectPlanDocuments(index: StoredPlanIndexState, projectPath: string | null | undefined) {
  const normalizedProjectPath = normalizePersistentProjectPath(projectPath)
  if (!normalizedProjectPath || !canReadPlanProjectStorage(normalizedProjectPath)) {
    return index
  }

  const documentsDir = path.join(normalizedProjectPath, '.hongbaoshu', 'plans', 'documents')
  const scanState = readPlanDocumentScanState(documentsDir, normalizedProjectPath)
  if (!scanState) {
    return index
  }

  const cacheKey = path.resolve(documentsDir)
  if (scanState.parsedFingerprint === scanState.fingerprint) {
    return index
  }

  let changed = false
  for (const fileName of scanState.files) {
    const fallbackPlanId = path.basename(fileName, '.json')
    const filePath = path.join(documentsDir, fileName)
    const file = readPlanFile(filePath, normalizedProjectPath)
    const parsed = parseJson(file?.content.toString('utf8'))
    const record = normalizeScannedPlanRecord(parsed, fallbackPlanId, normalizedProjectPath)
    if (!record) {
      continue
    }

    const planId = record.metadata.id
    if (index.trash.plans[planId]) {
      continue
    }

    const nextEntry = createIndexEntry(record)
    const existing = findPlan(index, planId)
    if (existing) {
      if (!sameIndexEntry(existing.entry, nextEntry)) {
        existing.bucket.plans[planId] = nextEntry
        changed = true
      }
      continue
    }

    const bucket = record.metadata.scope === 'session' && record.metadata.sessionId
      ? getSessionBucket(index, record.metadata.sessionId)
      : index.global
    bucket.plans[planId] = nextEntry
    if (!bucket.activePlanId && record.metadata.status === 'active') {
      bucket.activePlanId = planId
    }
    changed = true
  }

  const isCorrupt = corruptPlanIndexStates.has(index)
  if (changed && !isCorrupt) {
    writeIndex(index)
  }

  if (!isCorrupt) {
    const latestScanState = planDocumentScanCache.get(cacheKey)
    planDocumentScanCache.set(cacheKey, {
      ...(latestScanState ?? scanState),
      parsedFingerprint: scanState.fingerprint,
    })
  }

  return index
}

function migrateLegacyState(raw: LegacyStoredPlanState) {
  const index = createIndexState()

  const applyLegacyBucket = (targetBucket: StoredPlanBucket, sourceBucket: LegacyStoredPlanBucket) => {
    for (const [planId, record] of Object.entries(sourceBucket.plans)) {
      // The monolithic source is app-owned legacy state. Keep its first split
      // migration app-owned as well; do not turn persisted projectPath text
      // into authority to mutate a user project during startup.
      writePlanRecordFile(record, { preferLegacy: true })
      targetBucket.plans[planId] = createIndexEntry(record)
    }
    if (sourceBucket.activePlanId && targetBucket.plans[sourceBucket.activePlanId]) {
      targetBucket.activePlanId = sourceBucket.activePlanId
    }
  }

  applyLegacyBucket(index.global, parseLegacyBucket(raw.global))
  for (const [sessionId, bucket] of Object.entries(raw.sessions ?? {})) {
    applyLegacyBucket(getSessionBucket(index, sessionId), parseLegacyBucket(bucket))
  }

  writeIndex(index)
  return index
}

function backfillLegacyProjectPaths(index: StoredPlanIndexState) {
  let indexChanged = false

  const syncBucket = (bucket: StoredPlanBucket) => {
    for (const [planId, entry] of Object.entries(bucket.plans)) {
      const record = readPlanRecordFile(planId, entry.metadata.projectPath, {
        allowProjectBindingMigration: true,
      })
      if (!record) {
        continue
      }

      const recordProjectPath = normalizePersistentProjectPath(record.metadata.projectPath)
      const entryProjectPath = normalizePersistentProjectPath(entry.metadata.projectPath)
      if (
        recordProjectPath
        && entryProjectPath
        && normalizeProjectPathComparisonKey(recordProjectPath)
          !== normalizeProjectPathComparisonKey(entryProjectPath)
      ) {
        // The app-owned index is the Plan's authority binding. Project JSON is
        // user-mutable content and may not redirect that binding to a second
        // registered workspace during legacy backfill.
        continue
      }
      const inferredProjectPath =
        entryProjectPath
        ?? recordProjectPath
        ?? resolveSessionProjectPath(record.metadata.sessionId ?? entry.metadata.sessionId)

      let recordChanged = false

      if (inferredProjectPath && recordProjectPath !== inferredProjectPath) {
        record.metadata.projectPath = inferredProjectPath
        recordChanged = true
      }

      if (inferredProjectPath && entryProjectPath !== inferredProjectPath) {
        entry.metadata.projectPath = inferredProjectPath
        indexChanged = true
      }

      if (!inferredProjectPath && record.metadata.projectPath) {
        delete record.metadata.projectPath
        recordChanged = true
      }

      if (!inferredProjectPath && entry.metadata.projectPath) {
        delete entry.metadata.projectPath
        indexChanged = true
      }

      if (recordChanged) {
        writePlanRecordFile(record, { preferLegacy: true })
      }
    }
  }

  syncBucket(index.global)
  for (const bucket of Object.values(index.sessions)) {
    syncBucket(bucket)
  }

  if (indexChanged && !corruptPlanIndexStates.has(index)) {
    writeIndex(index)
  }

  return index
}

function finalizeLoadedIndex(index: StoredPlanIndexState): StoredPlanIndexState {
  suppressCorruptIndexAutoWriteDepth += 1
  try {
    return pruneMissingEphemeralPlanEntries(
      scanProjectPlanDocuments(backfillLegacyProjectPaths(index), resolveConfiguredPlanProjectPath()),
    )
  } finally {
    suppressCorruptIndexAutoWriteDepth -= 1
  }
}

export function readIndex(): StoredPlanIndexState {
  const location = resolveIndexStoreLocation()
  if (fs.existsSync(location.indexPath)) {
    let parsed: unknown = null
    let readFailed = false
    try {
      parsed = parseJson(fs.readFileSync(location.indexPath, 'utf8'))
    } catch {
      readFailed = true
    }
    if (!readFailed && looksLikeLegacyState(parsed) && (parsed.version === undefined || parsed.version === 1)) {
      return finalizeLoadedIndex(migrateLegacyState(parsed))
    }
    if (!readFailed && isRecognizedPlanIndexObject(parsed)) {
      return finalizeLoadedIndex(parseIndexState(parsed))
    }
    preserveCorruptPlanIndexBackup(location.indexPath)
    const fallbackIndex = markPlanIndexCorrupted(createIndexState())
    return finalizeLoadedIndex(fallbackIndex)
  }

  if (location.legacyPath !== location.indexPath && fs.existsSync(location.legacyPath)) {
    const parsed = parseJson(fs.readFileSync(location.legacyPath, 'utf8'))
    if (looksLikeLegacyState(parsed)) {
      return finalizeLoadedIndex(migrateLegacyState(parsed))
    }
  }

  return finalizeLoadedIndex(createIndexState())
}

export function readIndexForProjectPath(projectPath?: string | null) {
  const index = readIndex()
  const normalizedProjectPath = normalizePersistentProjectPath(projectPath)
  if (!normalizedProjectPath) {
    return index
  }
  suppressCorruptIndexAutoWriteDepth += 1
  try {
    return scanProjectPlanDocuments(index, normalizedProjectPath)
  } finally {
    suppressCorruptIndexAutoWriteDepth -= 1
  }
}

export function collectLocatedPlans(index: StoredPlanIndexState, scope?: 'global' | 'session' | null, sessionId?: string) {
  const plans: LocatedPlan[] = []

  if (scope !== 'session') {
    for (const entry of Object.values(index.global.plans)) {
      plans.push({
        scope: 'global',
        bucket: index.global,
        entry,
      })
    }
  }

  if (scope !== 'global') {
    const sessionIds = sessionId ? [sessionId] : Object.keys(index.sessions)
    for (const currentSessionId of sessionIds) {
      const bucket = getSessionBucket(index, currentSessionId)
      for (const entry of Object.values(bucket.plans)) {
        plans.push({
          scope: 'session',
          sessionId: currentSessionId,
          bucket,
          entry,
        })
      }
    }
  }

  plans.sort((left, right) => right.entry.metadata.updatedAt.localeCompare(left.entry.metadata.updatedAt))
  return plans
}

export function isTransientLocatedPlan(plan: LocatedPlan) {
  return isTransientWorkspacePath(plan.entry.metadata.projectPath)
}

function isEphemeralTempPlanProjectPath(projectPath: string | null | undefined) {
  const normalized = normalizeProjectPath(projectPath)
  if (!normalized) {
    return false
  }
  if (isTransientWorkspacePath(normalized)) {
    return true
  }

  const baseName = path.basename(path.resolve(normalized)).toLowerCase()
  return baseName.startsWith('hongbaoshu-plan-')
}

export function hasPlanRecordFile(planId: string, projectPath?: string | null) {
  return resolvePlanReadCandidates(planId, projectPath)
    .some((candidate) => inspectPlanFile(candidate, projectPath) !== null)
}

function pruneMissingEphemeralPlanEntries(index: StoredPlanIndexState) {
  let changed = false

  // Older path-store tests could write fixture project paths into the real
  // index. Once their temp documents are gone, these indexed-only rows should
  // not keep resurfacing in the Plan workspace.
  const pruneBucket = (bucket: StoredPlanBucket) => {
    for (const [planId, entry] of Object.entries(bucket.plans)) {
      if (
        isEphemeralTempPlanProjectPath(entry.metadata.projectPath)
        && !hasPlanRecordFile(planId, entry.metadata.projectPath)
      ) {
        delete bucket.plans[planId]
        if (bucket.activePlanId === planId) {
          bucket.activePlanId = null
        }
        changed = true
      }
    }
  }

  pruneBucket(index.global)
  for (const [sessionId, bucket] of Object.entries(index.sessions)) {
    pruneBucket(bucket)
    if (Object.keys(bucket.plans).length === 0 && !bucket.activePlanId) {
      delete index.sessions[sessionId]
      changed = true
    }
  }

  for (const [planId, entry] of Object.entries(index.trash.plans)) {
    if (
      isEphemeralTempPlanProjectPath(entry.entry.metadata.projectPath)
      && !hasPlanRecordFile(planId, entry.entry.metadata.projectPath)
    ) {
      delete index.trash.plans[planId]
      changed = true
    }
  }

  if (changed) {
    writeIndex(index)
  }

  return index
}

export function findPlan(index: StoredPlanIndexState, planId: string): LocatedPlan | null {
  if (index.global.plans[planId]) {
    return {
      scope: 'global',
      bucket: index.global,
      entry: index.global.plans[planId],
    }
  }

  for (const [sessionId, bucket] of Object.entries(index.sessions)) {
    if (!bucket.plans[planId]) {
      continue
    }
    return {
      scope: 'session',
      sessionId,
      bucket,
      entry: bucket.plans[planId],
    }
  }

  return null
}
