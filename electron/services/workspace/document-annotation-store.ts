// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../host/platform-composition'
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import path from 'path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'util'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  createDefaultDocumentAnnotationsManifest,
  DOCUMENT_ANNOTATIONS_PATH,
  getDocumentAnnotationKey,
  parseDocumentAnnotationsManifest,
  serializeDocumentAnnotationsManifest,
  upsertDocumentAnnotation,
  type DocumentAnnotationRecord,
  type DocumentAnnotationsManifest,
} from '@shared/documents/documentAnnotations'
import {
  ensureWorkspaceSidecarDirectorySync,
  resolveWorkspaceSidecarMutationPath,
  resolveWorkspaceSidecarReadPath,
  revalidateWorkspaceSidecarMutationPath,
  type WorkspaceSidecarReadPath,
} from './sidecars/workspace-sidecar-authority'
import {
  readBoundedWorkspaceSidecarJsonSync,
  type BoundedWorkspaceSidecarReadReason,
} from './sidecars/bounded-workspace-sidecar-json'

interface AnnotationPointer { id: string; documentPath: string; bodyHash: string }
interface AnnotationIndex { version: 2; annotations: unknown[] }
type StoredManifest = DocumentAnnotationsManifest | AnnotationIndex
const RECORDS_DIRECTORY = '.hongbaoshu/document-annotation-records'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const recordPath = (hash: string) => `${RECORDS_DIRECTORY}/${hash}.json`

/** Only failures proven to precede publication carry this classification. */
export class DocumentAnnotationPreflightError extends Error {
  readonly existingUnsupported?: boolean
  constructor(message: string, options?: ErrorOptions & { existingUnsupported?: boolean }) {
    super(message, options)
    if (options?.existingUnsupported) this.existingUnsupported = true
  }
}

type DocumentAnnotationSidecarReadReason =
  | BoundedWorkspaceSidecarReadReason
  | 'document_annotations_payload_invalid'

const DOCUMENT_ANNOTATIONS_BACKUP_PATH = `${DOCUMENT_ANNOTATIONS_PATH}.backup`
const DOCUMENT_ANNOTATIONS_TEMP_PATH = `${DOCUMENT_ANNOTATIONS_PATH}.temp`

export interface DocumentAnnotationStoreFileOperations {
  closeSync: typeof closeSync
  existsSync: typeof existsSync
  fsyncSync: typeof fsyncSync
  openSync: typeof openSync
  renameSync: typeof renameSync
  unlinkSync: typeof unlinkSync
  writeFileSync: typeof writeFileSync
}

const defaultFileOperations: DocumentAnnotationStoreFileOperations = {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
}

function auditDocumentAnnotationSidecarRead(reasonCode: DocumentAnnotationSidecarReadReason): void {
  console.warn('[DocumentAnnotationStore] sidecar read rejected', Object.freeze({
    schemaVersion: 1,
    type: 'document_annotations_sidecar_read_rejected',
    reasonCode,
  }))
}

function normalizeWorkspacePath(value: string): string {
  const normalized = value.trim()
  if (!normalized) {
    throw new Error('workspacePath is required')
  }
  return path.resolve(normalized)
}

export function getDocumentAnnotationsPath(workspacePath: string): string {
  const workspaceRoot = normalizeWorkspacePath(workspacePath)
  const absolutePath = path.resolve(workspaceRoot, DOCUMENT_ANNOTATIONS_PATH)
  if (!workspacePlatform.contains(workspaceRoot, absolutePath)) {
    throw new Error('Document annotations manifest path must stay inside workspace')
  }
  return absolutePath
}

function readAuthorizedJson(authorized: WorkspaceSidecarReadPath): unknown {
  const result = readBoundedWorkspaceSidecarJsonSync(authorized, null)
  if (!result.ok) {
    auditDocumentAnnotationSidecarRead(result.reasonCode)
    throw new Error(result.reasonCode)
  }
  return result.value
}

function parseManifest(value: unknown, allowUnknownKeys = true): DocumentAnnotationsManifest {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || (value as Record<string, unknown>).version !== 1
    || !Array.isArray((value as Record<string, unknown>).annotations)
  ) {
    auditDocumentAnnotationSidecarRead('document_annotations_payload_invalid')
    throw new Error('document_annotations_payload_invalid')
  }
  const rawAnnotations = (value as Record<string, unknown>).annotations as unknown[]
  const manifest = parseDocumentAnnotationsManifest(JSON.stringify(value))
  const canonical = JSON.parse(serializeDocumentAnnotationsManifest(manifest)) as unknown
  if (
    manifest.annotations.length !== rawAnnotations.length
    || !retainsAnnotationSource(value, canonical, [], allowUnknownKeys)
  ) {
    auditDocumentAnnotationSidecarRead('document_annotations_payload_invalid')
    throw new Error('document_annotations_payload_invalid')
  }
  return manifest
}

const KNOWN_MANIFEST_KEYS = new Set(['version', 'annotations'])
const KNOWN_ANNOTATION_KEYS = new Set([
  'id',
  'documentPath',
  'documentTitle',
  'sourceLabel',
  'quote',
  'sourceAnchor',
  'note',
  'agentMode',
  'visibility',
  'createdAt',
  'updatedAt',
  'targetRefs',
  'selection',
  'attachments',
  'replies',
  'resolved',
])
const KNOWN_TARGET_REF_KEYS = new Set([
  'kind',
  'ref',
  'id',
  'path',
  'workspaceId',
  'projectId',
  'label',
  'parentRef',
  'runId',
  'blockId',
  'blockIds',
  'source',
  'relation',
])

// Keep the established legacy defaults/normalization for known fields while
// tolerating forward-compatible extension keys on read (never silently dropping
// unknown fields when validating or replacing persisted manifests on write).
function retainsAnnotationSource(source: unknown, parsed: unknown, keys: string[] = [], allowUnknownKeys = true): boolean {
  const field = keys.at(-1)
  if (Array.isArray(source)) {
    if (keys.length === 3 && field === 'targetRefs') {
      return source.length === 0 && parsed === undefined
        || Array.isArray(parsed) && source.every(item => parsed.some(candidate => retainsAnnotationSource(item, candidate, [...keys, 'item'], allowUnknownKeys)))
    }
    const values = keys.length === 5 && keys[2] === 'targetRefs' && field === 'blockIds'
      ? source.filter(item => typeof item !== 'string' || item.trim()) : source
    return values.length === 0 && parsed === undefined
      || Array.isArray(parsed) && values.length === parsed.length && values.every((item, i) => retainsAnnotationSource(item, parsed[i], [...keys, String(i)], allowUnknownKeys))
  }
  if (source && typeof source === 'object') {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return Object.entries(source).every(([key, value]) => {
      if (Object.hasOwn(parsed, key)) return retainsAnnotationSource(value, (parsed as Record<string, unknown>)[key], [...keys, key], allowUnknownKeys)
      if (allowUnknownKeys) {
        if (keys.length === 0 && !KNOWN_MANIFEST_KEYS.has(key)) return true
        if (keys.length === 2 && keys[0] === 'annotations' && !KNOWN_ANNOTATION_KEYS.has(key)) return true
        if (keys.length === 4 && keys[2] === 'targetRefs' && !KNOWN_TARGET_REF_KEYS.has(key)) return true
      }
      const optionalString = keys.length === 2 && (key === 'documentTitle' || key === 'sourceLabel')
        || keys.length === 4 && keys[2] === 'targetRefs' && ['ref', 'id', 'path', 'workspaceId', 'projectId', 'label', 'parentRef', 'runId', 'blockId', 'source', 'relation'].includes(key)
      return optionalString && typeof value === 'string' && !value.trim()
        || keys.length === 2 && key === 'targetRefs' && Array.isArray(value) && value.length === 0
    })
  }
  return source === parsed || typeof source === 'string' && typeof parsed === 'string' && source.trim() === parsed
}

function validateProposedManifest(value: unknown): DocumentAnnotationsManifest {
  try {
    // Validate before writing records or promoting the index, not at readback.
    return parseManifest(value, false)
  } catch (cause) {
    throw new DocumentAnnotationPreflightError('document_annotations_payload_invalid', { cause })
  }
}

function parseStoredManifest(value: unknown, allowUnknownKeys = true): StoredManifest {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'version' in value && value.version === 2) {
    const input = value as Record<string, unknown>
    if (Array.isArray(input.annotations) && (allowUnknownKeys || Object.keys(input).length === 2)) return value as AnnotationIndex
    throw new Error('document_annotations_payload_invalid')
  }
  return parseManifest(value, allowUnknownKeys)
}

function readManifestAtPath(
  workspacePath: string,
  relativePath: string,
  context?: ToolExecutionContext | null,
  allowUnknownKeys = true,
): StoredManifest | null {
  const authorized = resolveWorkspaceSidecarReadPath({
    workspacePath,
    relativePath,
    context,
  })
  if (!authorized.identity.exists) return null
  if (!authorized.identity.isFile) {
    throw new Error('workspace_sidecar_not_regular_file')
  }
  return parseStoredManifest(readAuthorizedJson(authorized), allowUnknownKeys)
}

type AnnotationPathSelector = (documentPath: string) => boolean

function annotationPointerPath(value: unknown): string | undefined {
  return value && typeof value === 'object' && 'documentPath' in value && typeof value.documentPath === 'string' ? value.documentPath : undefined
}

function readAnnotationPointer(value: unknown): AnnotationPointer {
  if (value && typeof value === 'object' && !Array.isArray(value)
    && 'id' in value && typeof value.id === 'string' && annotationPointerPath(value) !== undefined
    && 'bodyHash' in value && typeof value.bodyHash === 'string' && /^[a-f0-9]{64}$/u.test(value.bodyHash)) return value as AnnotationPointer
  throw new Error('document_annotations_payload_invalid')
}

function hydrateManifest(workspacePath: string, stored: StoredManifest, context?: ToolExecutionContext | null, select?: AnnotationPathSelector): DocumentAnnotationsManifest {
  if (stored.version === 1) return { version: 1, annotations: stored.annotations.filter(item => !select || select(item.documentPath)) }
  const annotations = stored.annotations.filter(item => {
    const documentPath = annotationPointerPath(item)
    return !select || documentPath !== undefined && select(documentPath)
  }).flatMap(raw => {
    try {
      const pointer = readAnnotationPointer(raw)
      const authorized = resolveWorkspaceSidecarReadPath({ workspacePath, relativePath: recordPath(pointer.bodyHash), context })
      const value = readAuthorizedJson(authorized)
      if (digest(value) !== pointer.bodyHash) throw new Error('document_annotations_record_changed')
      const body = parseManifest(value)
      if (body.annotations.length !== 1 || body.annotations[0].id !== pointer.id || body.annotations[0].documentPath !== pointer.documentPath) {
        throw new Error('document_annotations_payload_invalid')
      }
      return [body.annotations[0]]
    } catch (error) {
      console.warn('[DocumentAnnotationStore] skipping unreadable or corrupted annotation shard:', error)
      return []
    }
  })
  return { version: 1, annotations }
}

function writeRecords(workspacePath: string, manifest: DocumentAnnotationsManifest, context: ToolExecutionContext, fileOperations: DocumentAnnotationStoreFileOperations): AnnotationIndex {
  ensureWorkspaceSidecarDirectorySync({ workspacePath, relativePath: RECORDS_DIRECTORY, context })
  return { version: 2, annotations: manifest.annotations.map(annotation => {
    const body: DocumentAnnotationsManifest = { version: 1, annotations: [annotation] }
    const bodyHash = digest(body)
    const relativePath = recordPath(bodyHash)
    const existing = resolveWorkspaceSidecarReadPath({ workspacePath, relativePath, context })
    if (existing.identity.exists) {
      if (!isDeepStrictEqual(readAuthorizedJson(existing), body)) throw new Error('document_annotations_record_changed')
    } else {
      const temporaryPath = `${RECORDS_DIRECTORY}/${bodyHash}.${randomUUID()}.temp`
      const target = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: temporaryPath, context })
      revalidateWorkspaceSidecarMutationPath(target)
      const descriptor = fileOperations.openSync(target.resolved.absolutePath, 'wx')
      try {
        try {
          fileOperations.writeFileSync(descriptor, serializeDocumentAnnotationsManifest(body), 'utf8')
          fileOperations.fsyncSync(descriptor)
        } finally { fileOperations.closeSync(descriptor) }
        renameAuthorizedFile(workspacePath, temporaryPath, relativePath, context, fileOperations)
      } finally {
        removeAuthorizedFile(workspacePath, temporaryPath, context, fileOperations)
      }
    }
    return { id: annotation.id, documentPath: annotation.documentPath, bodyHash }
  }) }
}

function removeAuthorizedFile(
  workspacePath: string,
  relativePath: string,
  context: ToolExecutionContext,
  fileOperations: DocumentAnnotationStoreFileOperations,
): void {
  const authorized = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath, context })
  if (!authorized.identity.exists) return
  if (!authorized.identity.isFile) throw new Error('workspace_sidecar_not_regular_file')
  revalidateWorkspaceSidecarMutationPath(authorized)
  fileOperations.unlinkSync(authorized.resolved.absolutePath)
}

function renameAuthorizedFile(
  workspacePath: string,
  fromRelativePath: string,
  toRelativePath: string,
  context: ToolExecutionContext,
  fileOperations: DocumentAnnotationStoreFileOperations,
): void {
  const source = resolveWorkspaceSidecarMutationPath({
    workspacePath,
    relativePath: fromRelativePath,
    context,
  })
  const target = resolveWorkspaceSidecarMutationPath({
    workspacePath,
    relativePath: toRelativePath,
    context,
  })
  if (!source.identity.exists || !source.identity.isFile) {
    throw new Error('workspace_sidecar_not_regular_file')
  }
  if (target.identity.exists) throw new Error('document_annotations_atomic_target_exists')
  revalidateWorkspaceSidecarMutationPath(source)
  revalidateWorkspaceSidecarMutationPath(target)
  fileOperations.renameSync(source.resolved.absolutePath, target.resolved.absolutePath)
}

function recoverInterruptedManifestWrite(
  workspacePath: string,
  context: ToolExecutionContext,
  fileOperations: DocumentAnnotationStoreFileOperations,
  select?: AnnotationPathSelector,
): void {
  const backup = readManifestAtPath(workspacePath, DOCUMENT_ANNOTATIONS_BACKUP_PATH, context)
  const targetExists = fileOperations.existsSync(getDocumentAnnotationsPath(workspacePath))
  if (backup) {
    hydrateManifest(workspacePath, backup, context, select)
    if (targetExists) {
      try {
        const current = readManifestAtPath(workspacePath, DOCUMENT_ANNOTATIONS_PATH, context)
        if (current) hydrateManifest(workspacePath, current, context, select)
        removeAuthorizedFile(
          workspacePath,
          DOCUMENT_ANNOTATIONS_BACKUP_PATH,
          context,
          fileOperations,
        )
      } catch (error) {
        if (
          !(error instanceof Error)
          || ![
            'workspace_sidecar_json_invalid',
            'workspace_sidecar_utf8_invalid',
          ].includes(error.message)
        ) {
          throw error
        }
        removeAuthorizedFile(workspacePath, DOCUMENT_ANNOTATIONS_PATH, context, fileOperations)
        renameAuthorizedFile(
          workspacePath,
          DOCUMENT_ANNOTATIONS_BACKUP_PATH,
          DOCUMENT_ANNOTATIONS_PATH,
          context,
          fileOperations,
        )
      }
    } else {
      renameAuthorizedFile(
        workspacePath,
        DOCUMENT_ANNOTATIONS_BACKUP_PATH,
        DOCUMENT_ANNOTATIONS_PATH,
        context,
        fileOperations,
      )
    }
  }
  removeAuthorizedFile(workspacePath, DOCUMENT_ANNOTATIONS_TEMP_PATH, context, fileOperations)
}

function persistManifestAtomically(
  workspacePath: string,
  manifest: AnnotationIndex,
  context: ToolExecutionContext,
  fileOperations: DocumentAnnotationStoreFileOperations,
  expectedRevision: string,
): void {
  const serialized = `${JSON.stringify(manifest)}\n`
  const target = resolveWorkspaceSidecarMutationPath({
    workspacePath,
    relativePath: DOCUMENT_ANNOTATIONS_PATH,
    context,
  })
  const temporary = resolveWorkspaceSidecarMutationPath({
    workspacePath,
    relativePath: DOCUMENT_ANNOTATIONS_TEMP_PATH,
    context,
  })
  if (temporary.identity.exists) throw new Error('document_annotations_atomic_temp_exists')
  revalidateWorkspaceSidecarMutationPath(temporary)
  fileOperations.writeFileSync(temporary.resolved.absolutePath, serialized, { encoding: 'utf8', flag: 'wx' })
  const descriptor = fileOperations.openSync(temporary.resolved.absolutePath, 'r+')
  try {
    fileOperations.fsyncSync(descriptor)
  } finally {
    fileOperations.closeSync(descriptor)
  }

  let backupCreated = false
  let targetInstalled = false
  try {
    const current = readManifestAtPath(workspacePath, DOCUMENT_ANNOTATIONS_PATH, context)
      ?? createDefaultDocumentAnnotationsManifest()
    if (digest(current) !== expectedRevision) throw new DocumentAnnotationPreflightError('document_annotations_changed')
    if (target.identity.exists) {
      renameAuthorizedFile(
        workspacePath,
        DOCUMENT_ANNOTATIONS_PATH,
        DOCUMENT_ANNOTATIONS_BACKUP_PATH,
        context,
        fileOperations,
      )
      backupCreated = true
    }
    renameAuthorizedFile(
      workspacePath,
      DOCUMENT_ANNOTATIONS_TEMP_PATH,
      DOCUMENT_ANNOTATIONS_PATH,
      context,
      fileOperations,
    )
    targetInstalled = true
    if (digest(readManifestAtPath(workspacePath, DOCUMENT_ANNOTATIONS_PATH, context)) !== digest(manifest)) {
      throw new Error('document_annotations_atomic_readback_changed')
    }
    if (backupCreated) {
      try {
        removeAuthorizedFile(
          workspacePath,
          DOCUMENT_ANNOTATIONS_BACKUP_PATH,
          context,
          fileOperations,
        )
      } catch {
        // The new manifest is already durable and validated. Keeping the old
        // backup is safe; the next mutation will clean it after readback.
      }
    }
  } catch (error) {
    try {
      if (targetInstalled) {
        removeAuthorizedFile(workspacePath, DOCUMENT_ANNOTATIONS_PATH, context, fileOperations)
      }
      if (backupCreated) {
        renameAuthorizedFile(
          workspacePath,
          DOCUMENT_ANNOTATIONS_BACKUP_PATH,
          DOCUMENT_ANNOTATIONS_PATH,
          context,
          fileOperations,
        )
      }
      removeAuthorizedFile(workspacePath, DOCUMENT_ANNOTATIONS_TEMP_PATH, context, fileOperations)
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'document_annotations_atomic_rollback_failed')
    }
    throw error
  }
}

export function createDocumentAnnotationStore(
  fileOperations: DocumentAnnotationStoreFileOperations = defaultFileOperations,
) {
  function load(
    workspacePath: string,
    context?: ToolExecutionContext | null,
    documentPath?: string,
  ): DocumentAnnotationsManifest {
    return hydrateManifest(workspacePath, loadStored(workspacePath, context), context,
      documentPath === undefined ? undefined : candidate => candidate === documentPath)
  }

  function loadStored(workspacePath: string, context?: ToolExecutionContext | null, allowUnknownKeys = true): StoredManifest {
    const current = readManifestAtPath(workspacePath, DOCUMENT_ANNOTATIONS_PATH, context, allowUnknownKeys)
    if (current) return current
    // A backup without a target means the process stopped between the two atomic
    // renames. Reads recover the durable old state even before a writer repairs it.
    return readManifestAtPath(workspacePath, DOCUMENT_ANNOTATIONS_BACKUP_PATH, context, allowUnknownKeys)
      ?? createDefaultDocumentAnnotationsManifest()
  }

  function loadStoredStrictForMutation(workspacePath: string, context?: ToolExecutionContext | null): StoredManifest {
    try {
      return loadStored(workspacePath, context, false)
    } catch (cause) {
      if (cause instanceof Error && cause.message === 'document_annotations_payload_invalid') {
        throw new DocumentAnnotationPreflightError('document_annotations_payload_invalid', { cause, existingUnsupported: true })
      }
      throw cause
    }
  }

  function save(
    workspacePath: string,
    value: unknown,
    context?: ToolExecutionContext | null,
    expectedRevision?: string,
  ): DocumentAnnotationsManifest {
    const manifest = validateProposedManifest(value)
    if (expectedRevision !== undefined && digest(loadStoredStrictForMutation(workspacePath, context)) !== expectedRevision) {
      throw new DocumentAnnotationPreflightError('document_annotations_changed')
    }
    const root = ensureWorkspaceSidecarDirectorySync({
      workspacePath,
      relativePath: '.hongbaoshu',
      context,
    })
    recoverInterruptedManifestWrite(workspacePath, root.context, fileOperations)
    // Always read and strictly validate the committed state before replacement.
    const previous = loadStoredStrictForMutation(workspacePath, root.context)
    hydrateManifest(workspacePath, previous, root.context)
    const index = writeRecords(workspacePath, manifest, root.context, fileOperations)
    persistManifestAtomically(workspacePath, index, root.context, fileOperations, digest(previous))
    return manifest
  }

  function readSnapshot(workspacePath: string, context?: ToolExecutionContext | null) {
    const stored = loadStored(workspacePath, context)
    return { manifest: hydrateManifest(workspacePath, stored, context), revision: digest(stored) }
  }

  function replaceDocument(workspacePath: string, documentPath: string, annotations: DocumentAnnotationRecord[], context: ToolExecutionContext): void {
    const manifest = validateProposedManifest({ version: 1, annotations })
    if (annotations.some(item => item.documentPath !== documentPath)) throw new DocumentAnnotationPreflightError('document_annotations_path_mismatch')
    const root = ensureWorkspaceSidecarDirectorySync({ workspacePath, relativePath: '.hongbaoshu', context })
    const select = (candidate: string) => candidate === documentPath
    recoverInterruptedManifestWrite(workspacePath, root.context, fileOperations, select)
    const previous = loadStoredStrictForMutation(workspacePath, root.context)
    hydrateManifest(workspacePath, previous, root.context, select)
    const index = previous.version === 2 ? previous : writeRecords(workspacePath, previous, root.context, fileOperations)
    const updated = writeRecords(workspacePath, manifest, root.context, fileOperations)
    persistManifestAtomically(workspacePath, {
      version: 2, annotations: [...index.annotations.filter(item => annotationPointerPath(item) !== documentPath), ...updated.annotations],
    }, root.context, fileOperations, digest(previous))
  }

  function prepareRemap(workspacePath: string, sourcePath: string, context: ToolExecutionContext) {
    const select = (candidate: string) => candidate === sourcePath || candidate.startsWith(`${sourcePath}/`)
    const previous = loadStoredStrictForMutation(workspacePath, context)
    const { annotations } = hydrateManifest(workspacePath, previous, context, select)
    if (!annotations.length) return undefined

    return (remap: (annotation: DocumentAnnotationRecord) => DocumentAnnotationRecord) => {
      const updated = validateProposedManifest({ version: 1, annotations: annotations.map(remap) })
      const root = ensureWorkspaceSidecarDirectorySync({ workspacePath, relativePath: '.hongbaoshu', context })
      recoverInterruptedManifestWrite(workspacePath, root.context, fileOperations, select)
      const revision = digest(previous)
      if (digest(loadStoredStrictForMutation(workspacePath, root.context)) !== revision) throw new DocumentAnnotationPreflightError('document_annotations_changed')
      const index = previous.version === 2 ? previous : writeRecords(workspacePath, previous, root.context, fileOperations)
      const replacements = writeRecords(workspacePath, updated, root.context, fileOperations).annotations
      let offset = 0
      persistManifestAtomically(workspacePath, {
        version: 2, annotations: index.annotations.map(item => {
          const documentPath = annotationPointerPath(item)
          return documentPath !== undefined && select(documentPath) ? replacements[offset++] : item
        }),
      }, root.context, fileOperations, revision)
    }
  }

  function upsert(
    workspacePath: string,
    annotation: DocumentAnnotationRecord,
    context?: ToolExecutionContext | null,
  ): {
    annotation: DocumentAnnotationRecord
    manifest: DocumentAnnotationsManifest
    manifestPath: string
    relativePath: string
  } {
    const root = ensureWorkspaceSidecarDirectorySync({
      workspacePath,
      relativePath: '.hongbaoshu',
      context,
    })
    recoverInterruptedManifestWrite(workspacePath, root.context, fileOperations)
    const existing = load(workspacePath, root.context)
    const manifest = upsertDocumentAnnotation(existing, annotation)
    save(workspacePath, manifest, root.context)
    const annotationKey = getDocumentAnnotationKey(annotation)
    const stored = manifest.annotations.find((item) => item.id === annotation.id)
      ?? manifest.annotations.find((item) => getDocumentAnnotationKey(item) === annotationKey)
      ?? annotation
    return {
      annotation: stored,
      manifest,
      manifestPath: getDocumentAnnotationsPath(workspacePath),
      relativePath: DOCUMENT_ANNOTATIONS_PATH,
    }
  }

  return { load, save, upsert, readSnapshot, replaceDocument, prepareRemap }
}

const documentAnnotationStore = createDocumentAnnotationStore()

export function loadDocumentAnnotationsManifest(
  workspacePath: string,
  context?: ToolExecutionContext | null,
  documentPath?: string,
): DocumentAnnotationsManifest {
  return documentAnnotationStore.load(workspacePath, context, documentPath)
}

export const readDocumentAnnotationsSnapshot = documentAnnotationStore.readSnapshot
export const replaceDocumentAnnotations = documentAnnotationStore.replaceDocument
export const prepareDocumentAnnotationRemap = documentAnnotationStore.prepareRemap

export function saveDocumentAnnotationsManifest(
  workspacePath: string,
  manifest: unknown,
  context?: ToolExecutionContext | null,
  expectedRevision?: string,
): DocumentAnnotationsManifest {
  return documentAnnotationStore.save(workspacePath, manifest, context, expectedRevision)
}

export function upsertDocumentAnnotationInWorkspace(
  workspacePath: string,
  annotation: DocumentAnnotationRecord,
  context?: ToolExecutionContext | null,
) {
  return documentAnnotationStore.upsert(workspacePath, annotation, context)
}
