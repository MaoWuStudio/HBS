// SPDX-License-Identifier: MPL-2.0
import { getWorkObjectRefKey } from '../workspace/workObjectRefs'
import type { WorkArtifactRef } from '../workspace/workContext'
import { readChatAttachmentSource, type ChatAttachmentSource } from '../chat/chatAttachmentSource'

export const DOCUMENT_ANNOTATIONS_PATH = '.hongbaoshu/document-annotations.json'

export type DocumentAnnotationAgentMode = 'hint' | 'quote' | 'on-demand'
export type DocumentAnnotationVisibility = 'visible' | 'agent-only'

export interface DocumentAnnotationSelection {
  startLine: number
  endLine: number
}
export interface DocumentAnnotationAttachment {
  id: string
  blobId: string
  type: 'image' | 'file'
  name: string
  mimeType?: string
  byteLength: number
  source?: ChatAttachmentSource
}
export interface DocumentAnnotationReply {
  id: string
  note: string
  createdAt: string
  attachments?: DocumentAnnotationAttachment[]
}

export interface DocumentAnnotationRecord {
  id: string
  documentPath: string
  documentTitle?: string
  sourceLabel?: string
  quote: string
  /** Source snapshot used for exact disambiguation; never infer a repeated quote's location. */
  sourceAnchor?: { from: number; to: number; sourceHash: string }
  note: string
  agentMode: DocumentAnnotationAgentMode
  visibility: DocumentAnnotationVisibility
  createdAt: string
  updatedAt: string
  targetRefs?: WorkArtifactRef[]
  selection?: DocumentAnnotationSelection
  attachments?: DocumentAnnotationAttachment[]
  replies?: DocumentAnnotationReply[]
  resolved?: boolean
}
export interface DocumentAnnotationsManifest {
  version: 1
  annotations: DocumentAnnotationRecord[]
}

export interface CreateDocumentAnnotationInput {
  documentPath: string
  documentTitle?: string
  sourceLabel?: string
  quote: string
  note?: string
  agentMode?: DocumentAnnotationAgentMode
  visibility?: DocumentAnnotationVisibility
  targetRefs?: WorkArtifactRef[]
  selection?: DocumentAnnotationSelection
  attachments?: DocumentAnnotationAttachment[]
}

export function createDefaultDocumentAnnotationsManifest(): DocumentAnnotationsManifest {
  return {
    version: 1,
    annotations: [],
  }
}

export function normalizeDocumentAnnotationPath(path: string) {
  return path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

export function normalizeDocumentAnnotationQuote(quote: string) {
  return quote.replace(/\s+/g, ' ').trim()
}

export function getDocumentAnnotationKey(input: Pick<DocumentAnnotationRecord, 'documentPath' | 'quote'>) {
  return `${normalizeDocumentAnnotationPath(input.documentPath)}::${normalizeDocumentAnnotationQuote(input.quote).toLowerCase()}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function readAgentMode(value: unknown): DocumentAnnotationAgentMode {
  return value === 'quote' || value === 'on-demand' ? value : 'hint'
}

function readVisibility(value: unknown): DocumentAnnotationVisibility {
  return value === 'agent-only' ? 'agent-only' : 'visible'
}

function normalizeSelection(value: unknown): DocumentAnnotationSelection | undefined {
  if (!isRecord(value) || !Number.isSafeInteger(value.startLine) || !Number.isSafeInteger(value.endLine)
    || Number(value.startLine) < 1 || Number(value.endLine) < Number(value.startLine)) return undefined
  return { startLine: Number(value.startLine), endLine: Number(value.endLine) }
}

function normalizeAttachments(value: unknown): DocumentAnnotationAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((item): DocumentAnnotationAttachment[] => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id
      || typeof item.blobId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.blobId)
      || (item.type !== 'image' && item.type !== 'file') || typeof item.name !== 'string'
      || !Number.isSafeInteger(item.byteLength) || Number(item.byteLength) < 0
      || item.mimeType !== undefined && typeof item.mimeType !== 'string') return []
    const source = item.source === undefined ? undefined : readChatAttachmentSource(item.source)
    if (source === null) return []
    return [{ id: item.id, blobId: item.blobId, type: item.type, name: item.name, byteLength: Number(item.byteLength),
      ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}), ...(source ? { source } : {}) }]
  })
}

function normalizeReplies(value: unknown): DocumentAnnotationReply[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((item): DocumentAnnotationReply[] => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id || typeof item.note !== 'string' || typeof item.createdAt !== 'string') return []
    const attachments = normalizeAttachments(item.attachments)
    return [{ id: item.id, note: item.note, createdAt: item.createdAt, ...(attachments ? { attachments } : {}) }]
  })
}

function normalizeTargetRef(value: unknown): WorkArtifactRef | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || !value.kind.trim()) {
    return null
  }

  const ref: WorkArtifactRef = {
    kind: value.kind.trim() as WorkArtifactRef['kind'],
    ...(readString(value.ref) ? { ref: readString(value.ref) } : {}),
    ...(readString(value.id) ? { id: readString(value.id) } : {}),
    ...(readString(value.path) ? { path: readString(value.path) } : {}),
    ...(readString(value.workspaceId) ? { workspaceId: readString(value.workspaceId) } : {}),
    ...(readString(value.projectId) ? { projectId: readString(value.projectId) } : {}),
    ...(readString(value.label) ? { label: readString(value.label) } : {}),
    ...(readString(value.parentRef) ? { parentRef: readString(value.parentRef) } : {}),
    ...(readString(value.runId) ? { runId: readString(value.runId) } : {}),
    ...(readString(value.blockId) ? { blockId: readString(value.blockId) } : {}),
    ...(Array.isArray(value.blockIds)
      ? { blockIds: value.blockIds.map(readString).filter(Boolean) }
      : {}),
    ...(readString(value.source) ? { source: readString(value.source) } : {}),
    ...(readString(value.relation) ? { relation: readString(value.relation) as WorkArtifactRef['relation'] } : {}),
  }

  return getWorkObjectRefKey(ref) ? ref : null
}

function normalizeTargetRefs(value: unknown): WorkArtifactRef[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const seen = new Set<string>()
  const refs: WorkArtifactRef[] = []
  for (const item of value) {
    const ref = normalizeTargetRef(item)
    const key = getWorkObjectRefKey(ref)
    if (!ref || !key || seen.has(key)) {
      continue
    }
    seen.add(key)
    refs.push(ref)
  }
  return refs.length ? refs : undefined
}

function normalizeAnnotationRecord(value: unknown): DocumentAnnotationRecord | null {
  if (!isRecord(value)) {
    return null
  }

  const id = readString(value.id)
  const documentPath = readString(value.documentPath)
  const quote = typeof value.quote === 'string' ? value.quote : null
  if (!id || !documentPath || quote === null) {
    return null
  }

  const createdAt = readString(value.createdAt) || new Date(0).toISOString()
  const updatedAt = readString(value.updatedAt) || createdAt
  const documentTitle = readString(value.documentTitle)

  const targetRefs = normalizeTargetRefs(value.targetRefs)
  const selection = normalizeSelection(value.selection)
  const attachments = normalizeAttachments(value.attachments)
  const replies = normalizeReplies(value.replies)

  return {
    id,
    documentPath,
    ...(documentTitle ? { documentTitle } : {}),
    ...(typeof value.sourceLabel === 'string' ? { sourceLabel: value.sourceLabel } : {}),
    quote,
    note: typeof value.note === 'string' ? value.note : '',
    ...(isRecord(value.sourceAnchor) && Number.isSafeInteger(value.sourceAnchor.from) && Number.isSafeInteger(value.sourceAnchor.to)
      && typeof value.sourceAnchor.from === 'number' && value.sourceAnchor.from >= 0 && typeof value.sourceAnchor.to === 'number'
      && value.sourceAnchor.to >= value.sourceAnchor.from && typeof value.sourceAnchor.sourceHash === 'string'
      ? { sourceAnchor: { from: value.sourceAnchor.from, to: value.sourceAnchor.to, sourceHash: value.sourceAnchor.sourceHash } } : {}),
    agentMode: readAgentMode(value.agentMode),
    visibility: readVisibility(value.visibility),
    createdAt,
    updatedAt,
    ...(targetRefs?.length ? { targetRefs } : {}),
    ...(selection ? { selection } : {}),
    ...(attachments ? { attachments } : {}),
    ...(replies ? { replies } : {}),
    ...(typeof value.resolved === 'boolean' ? { resolved: value.resolved } : {}),
  }
}

export function parseDocumentAnnotationsManifest(raw: string): DocumentAnnotationsManifest {
  if (!raw.trim()) {
    return createDefaultDocumentAnnotationsManifest()
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || !Array.isArray(parsed.annotations)) {
      return createDefaultDocumentAnnotationsManifest()
    }

    return {
      version: 1,
      annotations: parsed.annotations
        .map(normalizeAnnotationRecord)
        .filter((item): item is DocumentAnnotationRecord => Boolean(item)),
    }
  } catch {
    return createDefaultDocumentAnnotationsManifest()
  }
}

export function serializeDocumentAnnotationsManifest(manifest: DocumentAnnotationsManifest) {
  return `${JSON.stringify({
    version: 1,
    annotations: manifest.annotations,
  }, null, 2)}\n`
}

function createAnnotationId(now: Date, quote: string) {
  const timePart = now.getTime().toString(36)
  const randomPart = Math.random().toString(36).slice(2, 10)
  return ['ann', timePart, randomPart].filter(Boolean).join('-')
}

export function createDocumentAnnotationRecord(
  input: CreateDocumentAnnotationInput,
  now = new Date(),
): DocumentAnnotationRecord {
  const quote = input.quote
  const note = input.note ?? ''
  const documentTitle = input.documentTitle?.trim()
  const targetRefs = normalizeTargetRefs(input.targetRefs)
  const timestamp = now.toISOString()

  return {
    id: createAnnotationId(now, quote),
    documentPath: normalizeDocumentAnnotationPath(input.documentPath),
    ...(documentTitle ? { documentTitle } : {}),
    ...(input.sourceLabel !== undefined ? { sourceLabel: input.sourceLabel } : {}),
    quote,
    note,
    agentMode: input.agentMode ?? 'hint',
    visibility: input.visibility ?? 'visible',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...(targetRefs?.length ? { targetRefs } : {}),
    ...(input.selection ? { selection: { ...input.selection } } : {}),
    ...(input.attachments ? { attachments: input.attachments } : {}),
  }
}

export function upsertDocumentAnnotation(
  manifest: DocumentAnnotationsManifest,
  annotation: DocumentAnnotationRecord,
): DocumentAnnotationsManifest {
  const annotationKey = getDocumentAnnotationKey(annotation)
  let matched = false
  const annotations = manifest.annotations.map((item) => {
    if (getDocumentAnnotationKey(item) !== annotationKey) {
      return item
    }

    matched = true
    const targetRefs = annotation.targetRefs?.length ? annotation.targetRefs : item.targetRefs
    const { targetRefs: _targetRefs, ...baseItem } = item
    return {
      ...baseItem,
      documentTitle: annotation.documentTitle,
      note: annotation.note,
      agentMode: annotation.agentMode,
      visibility: annotation.visibility,
      updatedAt: annotation.updatedAt,
      ...(targetRefs?.length ? { targetRefs } : {}),
    }
  })

  if (!matched) {
    annotations.push(annotation)
  }

  return {
    version: 1,
    annotations,
  }
}

export function appendDocumentAnnotation(
  manifest: DocumentAnnotationsManifest,
  annotation: DocumentAnnotationRecord,
): DocumentAnnotationsManifest {
  return {
    version: 1,
    annotations: [
      ...manifest.annotations,
      annotation,
    ],
  }
}

export function updateDocumentAnnotation(
  manifest: DocumentAnnotationsManifest,
  id: string,
  updates: Partial<Pick<DocumentAnnotationRecord, 'note' | 'agentMode' | 'visibility' | 'documentTitle'>>,
  now = new Date(),
): DocumentAnnotationsManifest {
  return {
    version: 1,
    annotations: manifest.annotations.map((item) => {
      if (item.id !== id) {
        return item
      }

      const nextDocumentTitle = 'documentTitle' in updates
        ? updates.documentTitle?.trim()
        : item.documentTitle
      const { documentTitle: _documentTitle, ...base } = item

      return {
        ...base,
        ...(nextDocumentTitle ? { documentTitle: nextDocumentTitle } : {}),
        note: 'note' in updates ? (updates.note ?? '') : item.note,
        agentMode: updates.agentMode ?? item.agentMode,
        visibility: updates.visibility ?? item.visibility,
        updatedAt: now.toISOString(),
      }
    }),
  }
}

export function deleteDocumentAnnotation(
  manifest: DocumentAnnotationsManifest,
  id: string,
): DocumentAnnotationsManifest {
  return {
    version: 1,
    annotations: manifest.annotations.filter((item) => item.id !== id),
  }
}

export function getDocumentAnnotationsForPath(
  manifest: DocumentAnnotationsManifest,
  documentPath: string,
) {
  const normalizedPath = normalizeDocumentAnnotationPath(documentPath)
  return manifest.annotations.filter((item) => normalizeDocumentAnnotationPath(item.documentPath) === normalizedPath)
}

export function hasDocumentAnnotationForQuote(
  manifest: DocumentAnnotationsManifest,
  documentPath: string,
  quote: string,
) {
  const key = `${normalizeDocumentAnnotationPath(documentPath)}::${normalizeDocumentAnnotationQuote(quote).toLowerCase()}`
  return manifest.annotations.some((item) => getDocumentAnnotationKey(item) === key)
}

export function getDocumentAnnotationBlockIds(annotation: DocumentAnnotationRecord): string[] {
  return [...new Set(
    (annotation.targetRefs ?? [])
      .filter((ref) => ref.kind === 'document-selection' || ref.kind === 'document-node')
      .flatMap((ref) => [
        ...(ref.blockIds ?? []),
        ...(ref.blockId ? [ref.blockId] : []),
      ])
      .map((blockId) => blockId.trim())
      .filter(Boolean),
  )]
}

export function getFirstDocumentAnnotationBlockId(annotation: DocumentAnnotationRecord): string | null {
  return getDocumentAnnotationBlockIds(annotation)[0] ?? null
}
