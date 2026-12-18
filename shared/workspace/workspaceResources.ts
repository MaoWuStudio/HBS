// SPDX-License-Identifier: MPL-2.0
export type SourceResourceKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'document'
  | 'presentation'
  | 'archive'
  | 'binary'
  | 'unknown'

export type SourceResourceOrigin =
  | 'workspace'
  | 'plan-import'
  | 'chat-import'
  | 'browser-capture'
  | 'external-import'
  | 'generated'

export type SourceOfTruth =
  | 'workspace-file'
  | 'project-asset'

export interface SourceResourceRecord {
  resourceId: string
  workspaceId?: string | null
  projectPath?: string | null
  relativePath: string
  absolutePath: string
  kind: SourceResourceKind
  mimeType: string
  extension?: string | null
  byteLength: number
  contentHash?: string | null
  origin: SourceResourceOrigin
  sourceOfTruth: SourceOfTruth
  createdAt: string
  updatedAt: string
  lastSeenAt?: string | null
  deletedAt?: string | null
  metadata?: Record<string, unknown> | null
}

export type DerivedArtifactKind =
  | 'media-diagnostics'
  | 'compatible-copy'
  | 'poster-image'
  | 'thumbnail-image'
  | 'keyframe-set'
  | 'audio-extract'
  | 'transcript'
  | 'ocr-text'
  | 'searchable-pdf'
  | 'doc-structure'
  | 'subtitle'

export type DerivedArtifactFormat =
  | 'json'
  | 'txt'
  | 'md'
  | 'vtt'
  | 'png'
  | 'jpg'
  | 'mp3'
  | 'mp4'
  | 'pdf'
  | 'other'

export type DerivedArtifactProducer =
  | 'runtime'
  | 'ffprobe'
  | 'ffmpeg'
  | 'whisper'
  | 'ocrmypdf'
  | 'paddleocr'
  | 'tesseract'
  | 'docling'
  | 'pypdf'
  | 'python-pptx'
  | 'manual'

export type DerivedArtifactStatus =
  | 'ready'
  | 'stale'
  | 'failed'
  | 'missing'

export interface DerivedArtifactRecord {
  artifactId: string
  resourceId: string
  kind: DerivedArtifactKind
  format: DerivedArtifactFormat
  relativePath?: string | null
  absolutePath?: string | null
  byteLength?: number | null
  contentHash?: string | null
  producer: DerivedArtifactProducer
  producerVersion?: string | null
  status: DerivedArtifactStatus
  summary?: string | null
  metadata?: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
}

export type ExtractionJobKind =
  | 'probe-media'
  | 'create-compatible-copy'
  | 'extract-poster'
  | 'extract-thumbnail'
  | 'extract-keyframes'
  | 'extract-audio'
  | 'transcribe-media'
  | 'extract-ocr'
  | 'make-searchable-pdf'
  | 'convert-doc-structure'

export type ExtractionJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type ExtractionRequestedBy =
  | 'files-view'
  | 'plan-editor'
  | 'chat'
  | 'agent'
  | 'automation'
  | 'system'

export interface ExtractionJobRecord {
  jobId: string
  resourceId: string
  jobKind: ExtractionJobKind
  status: ExtractionJobStatus
  requestedBy: ExtractionRequestedBy
  requestContext?: string | null
  toolchain?: string | null
  inputSnapshot?: Record<string, unknown> | null
  outputArtifactIds?: string[] | null
  progress?: number | null
  message?: string | null
  errorCode?: string | null
  errorMessage?: string | null
  createdAt: string
  startedAt?: string | null
  finishedAt?: string | null
  updatedAt: string
}

export type ResourceUsageOwnerType =
  | 'plan'
  | 'plan-block'
  | 'session'
  | 'note'

export type ResourceUsageKind =
  | 'embed'
  | 'attachment'
  | 'evidence'
  | 'reference'
  | 'derived-input'

export interface ResourceUsageRecord {
  usageId: string
  resourceId: string
  ownerType: ResourceUsageOwnerType
  ownerId: string
  usageKind: ResourceUsageKind
  blockId?: string | null
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown> | null
}

export interface ResourceUsageSnapshot extends ResourceUsageRecord {
  ownerTitle?: string | null
  blockSummary?: string | null
}

export interface ListSourceResourcesInput {
  workspaceId?: string | null
  projectPath?: string | null
  kind?: SourceResourceKind
  origin?: SourceResourceOrigin
  sourceOfTruth?: SourceOfTruth
  includeDeleted?: boolean
}

export interface ListDerivedArtifactsInput {
  resourceId?: string
  kind?: DerivedArtifactKind
  status?: DerivedArtifactStatus
  producer?: DerivedArtifactProducer
}

export interface ListExtractionJobsInput {
  resourceId?: string
  jobKind?: ExtractionJobKind
  status?: ExtractionJobStatus
  requestedBy?: ExtractionRequestedBy
  limit?: number
}

export interface ListResourceUsagesInput {
  resourceId?: string
  ownerType?: ResourceUsageOwnerType
  ownerId?: string
  usageKind?: ResourceUsageKind
}

export interface WorkspaceResourceIndexSnapshot {
  resource: SourceResourceRecord
  derivedArtifacts: DerivedArtifactRecord[]
  extractionJobs: ExtractionJobRecord[]
  usages: ResourceUsageSnapshot[]
}
