// SPDX-License-Identifier: MPL-2.0
import type { ToolExecutionActor } from '../tools/toolExecutionContext'
import type { SessionWorkContext, WorkArtifactRef } from './workContext'

export type WorkspaceFileDetectedKind =
  | 'text'
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'binary'

export type WorkspaceFileOpenKind =
  | 'text'
  | 'markdown'
  | 'html'
  | 'json'
  | 'yaml'
  | 'xml'
  | 'csv'
  | 'svg'
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'binary'
  | 'unknown'
  | 'custom'
  | 'office'

export interface FileEditorPreferences {
  associations: Record<string, WorkspaceFileOpenKind>
  resourceOverrides: Record<string, WorkspaceFileOpenKind>
}

export type FileExplorerExpandedPathsMap = Record<string, string[]>
export type FileExplorerPinnedPathsMap = Record<string, string[]>

export interface WorkspaceFileOperationContext {
  sessionId?: string | null
  workspaceId?: string | null
  workspaceRoot?: string | null
  workContext?: SessionWorkContext | null
  actor?: ToolExecutionActor
  source?: 'files-view' | 'documents-view' | 'diff-view' | 'plan' | 'runtime' | 'chat' | 'system'
  operationGroupId?: string | null
  toolCallId?: string | null
}

export interface WorkspaceFileNode {
  name: string
  path: string
  isFolder: boolean
  children?: WorkspaceFileNode[]
}

export interface WorkspaceDirectoryListing {
  relativePath: string
  nodes: WorkspaceFileNode[]
}

/** Incremental listing for complete workspace traversal without a tree depth or node cap. */
export interface WorkspaceDirectoryPage {
  nodes: WorkspaceFileNode[]
  nextCursor: string | null
  unreadablePaths?: string[]
}

export type WorkspacePathMutationKind = 'file' | 'folder'

export type WorkspacePathMutationOperation =
  | 'create-file'
  | 'create-folder'
  | 'rename'
  | 'delete'
  | 'move'
  | 'copy'
  | 'restore'
  | 'redo'

export type WorkspacePathCollisionStrategy = 'error' | 'dedupe' | 'replace'

export interface WorkspacePathMutationOptions {
  collisionStrategy?: WorkspacePathCollisionStrategy
  context?: WorkspaceFileOperationContext | null
}

export interface WorkspacePathMutationAffectedEntry {
  path: string
  absolutePath: string
  kind: WorkspacePathMutationKind
  previousPath?: string | null
  previousAbsolutePath?: string | null
}

export interface WorkspacePathMutationResult {
  path: string
  absolutePath: string
  kind: WorkspacePathMutationKind
  operation: WorkspacePathMutationOperation
  previousPath?: string | null
  previousAbsolutePath?: string | null
  permanent?: boolean
  affectedPaths?: WorkspacePathMutationAffectedEntry[]
  recoveryId?: string | null
  diagnostics?: WorkspaceMutationDiagnostic[]
}

export interface WorkspaceMutationDiagnostic {
  kind: 'file-recovery' | 'resource-index'
  message: string
}

export type WorkspacePathOperationJobOperation = 'copy' | 'move' | 'delete' | 'import'

export type WorkspacePathOperationJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface WorkspacePathOperationJobFailure {
  path: string
  targetPath?: string | null
  message: string
}

export interface WorkspacePathOperationJob {
  id: string
  workspacePath: string
  operation: WorkspacePathOperationJobOperation
  sourcePath: string
  sourceAbsolutePath: string
  targetParentPath?: string | null
  targetPath?: string | null
  targetAbsolutePath?: string | null
  nextName?: string | null
  kind: WorkspacePathMutationKind
  permanent?: boolean
  collisionStrategy?: WorkspacePathCollisionStrategy
  status: WorkspacePathOperationJobStatus
  canCancel: boolean
  cancelRequested: boolean
  total: number
  completed: number
  failed: number
  progress: number | null
  currentPath?: string | null
  message?: string | null
  error?: string | null
  result?: WorkspacePathMutationResult | null
  failures: WorkspacePathOperationJobFailure[]
  createdAt: string
  updatedAt: string
  completedAt?: string | null
}

export interface WorkspacePathOperationJobStartParams {
  operation: Exclude<WorkspacePathOperationJobOperation, 'import'>
  folderPath: string
  relativePath: string
  targetParentPath?: string
  nextName?: string
  permanent?: boolean
  collisionStrategy?: WorkspacePathCollisionStrategy
  context?: WorkspaceFileOperationContext | null
}

export interface WorkspaceExternalImportJobStartParams {
  folderPath: string
  /** Opaque, one-shot source selector issued by Main. */
  sourceToken: string
  targetParentPath?: string
  nextName?: string
  collisionStrategy?: WorkspacePathCollisionStrategy
  context?: WorkspaceFileOperationContext | null
}

export interface WorkspaceExternalImportSourceToken {
  token: string
  name: string
  kind: WorkspacePathMutationKind
}

export type WorkspaceFileRecoveryOperation = 'delete' | 'write' | 'command' | 'create' | 'move' | 'rename'
export type WorkspaceFileRecoveryState = 'exists' | 'missing' | 'unavailable'

export interface WorkspaceFileRecoveryRecord {
  id: string
  workspacePath: string
  path: string
  absolutePath: string
  kind: WorkspacePathMutationKind
  operation: WorkspaceFileRecoveryOperation
  createdAt: string
  actor?: ToolExecutionActor | null
  source?: WorkspaceFileOperationContext['source'] | null
  sessionId?: string | null
  workspaceId?: string | null
  operationGroupId?: string | null
  toolCallId?: string | null
  beforeState?: WorkspaceFileRecoveryState | null
  afterState?: WorkspaceFileRecoveryState | null
  snapshotRelativePath?: string | null
  snapshotAbsolutePath?: string | null
  snapshotAvailable: boolean
  afterSnapshotRelativePath?: string | null
  afterSnapshotAbsolutePath?: string | null
  afterSnapshotAvailable?: boolean | null
  sourcePath?: string | null
  sourceAbsolutePath?: string | null
  destinationPath?: string | null
  destinationAbsolutePath?: string | null
  unavailableReason?: string | null
  afterUnavailableReason?: string | null
  byteLength?: number | null
  fileCount?: number | null
  restoredAt?: string | null
  redoneAt?: string | null
}

export type WorkspaceFileRecoveryGroupKey = 'operationGroupId' | 'toolCallId'

export interface WorkspaceFileRecoverySkippedItem {
  id: string
  path: string
  reason: string
}

export interface WorkspaceFileRecoveryGroupRestoreResult {
  groupKey: WorkspaceFileRecoveryGroupKey
  groupId: string
  restoredAt: string
  restored: WorkspacePathMutationResult[]
  skipped: WorkspaceFileRecoverySkippedItem[]
}

export interface WorkspaceFileRecoveryListResult {
  items: WorkspaceFileRecoveryRecord[]
}

export interface WorkspaceFileRecoveryClearResult {
  deleted: number
  failures?: { id: string; message: string }[]
}

export type WorkspaceRecentWorkEntryKind =
  | 'file-operation'
  | 'file-recovery-snapshot'
  | 'file-recovery-restore'
  | 'file-recovery-redo'
  | 'file-recovery-clear'

export interface WorkspaceRecentWorkEntry {
  id: string
  workspacePath: string
  kind: WorkspaceRecentWorkEntryKind
  createdAt: string
  actor?: WorkspaceFileOperationContext['actor'] | null
  source?: WorkspaceFileOperationContext['source'] | null
  sessionId?: string | null
  workspaceId?: string | null
  operationGroupId?: string | null
  toolCallId?: string | null
  operation?: WorkspacePathMutationOperation | WorkspaceFileRecoveryOperation | 'clear-file-recovery'
  path?: string | null
  absolutePath?: string | null
  entryKind?: WorkspacePathMutationKind | null
  previousPath?: string | null
  previousAbsolutePath?: string | null
  permanent?: boolean
  recoveryId?: string | null
  recoveryAvailable?: boolean
  affectedPaths?: WorkspacePathMutationAffectedEntry[]
  byteLength?: number | null
  fileCount?: number | null
  itemCount?: number | null
  summary?: string | null
}

export interface WorkspaceRecentWorkListOptions {
  kind?: WorkspaceRecentWorkEntryKind | WorkspaceRecentWorkEntryKind[] | null
  operation?: WorkspacePathMutationOperation | WorkspaceFileRecoveryOperation | 'clear-file-recovery' | Array<WorkspacePathMutationOperation | WorkspaceFileRecoveryOperation | 'clear-file-recovery'> | null
  actor?: ToolExecutionActor | ToolExecutionActor[] | null
  source?: NonNullable<WorkspaceFileOperationContext['source']> | Array<NonNullable<WorkspaceFileOperationContext['source']>> | null
  sessionId?: string | null
  workspaceId?: string | null
  operationGroupId?: string | null
  toolCallId?: string | null
  path?: string | null
  includeDescendants?: boolean
  limit?: number | null
}

export interface WorkspaceRecentWorkListResult {
  items: WorkspaceRecentWorkEntry[]
  total: number
  limit?: number | null
}

export type WorkspaceFileChangeEventType = 'rename' | 'change' | 'unknown'

export interface WorkspaceFileChangeEvent {
  workspacePath: string
  path: string | null
  parentPath: string
  eventType: WorkspaceFileChangeEventType
  kind: WorkspacePathMutationKind | 'unknown'
  exists: boolean
  timestamp: number
}

export interface WorkspaceFileChangeBatch {
  /** Correlates an owned listener lease; it is not an authorization token. */
  watchId?: string
  workspacePath: string
  events: WorkspaceFileChangeEvent[]
  createdAt: string
}

export interface FileOpenPreferenceResolution {
  preferredOpenKind: WorkspaceFileOpenKind | null
  source: 'resource_override' | 'association' | 'default'
  selector?: string
  resourceKey?: string
}

export interface WorkspaceZipArchiveEntry {
  readonly path: string
  readonly byteLength: number
  readonly directory: boolean
}

export interface WorkspaceZipArchivePreview {
  readonly entries: readonly WorkspaceZipArchiveEntry[]
  readonly totalEntries: number
  readonly truncated: boolean
}

export interface WorkspaceFileContent {
  path: string
  absolutePath: string
  lastModifiedAt?: number
  kind: WorkspaceFileDetectedKind
  mimeType: string
  extension: string
  content: string
  byteLength: number
  encoding: string
  encodingConfidence: 'certain' | 'high' | 'medium'
  encodingSource: 'empty' | 'bom' | 'utf8' | 'utf16-heuristic' | 'gb18030'
  isText: boolean
  isPreviewable: boolean
  previewUrl?: string
  previewContentBase64?: string
  zipArchive?: WorkspaceZipArchivePreview
  readMode?: 'full' | 'metadata'
  fallbackReason?: 'too-large' | 'binary' | 'decode-failed' | 'unsupported'
  maxReadableBytes?: number
  maxInlinePreviewBytes?: number
  recoveryId?: string | null
  diagnostics?: WorkspaceMutationDiagnostic[]
}

export interface WorkspaceTextFileWindow {
  path: string
  absolutePath: string
  content: string
  byteLength: number
  windowByteLength: number
  extension: string
  mimeType: string
  encoding: string
  encodingConfidence: WorkspaceFileContent['encodingConfidence']
  encodingSource: WorkspaceFileContent['encodingSource']
  startLine: number
  endLine: number
  requestedStartLine: number
  maxLines: number
  totalLines: number
  hasPrevious: boolean
  hasNext: boolean
}

export interface WorkspaceTextSearchMatch {
  lineNumber: number
  preview: string
  matchStart: number
  matchEnd: number
}

export interface WorkspaceTextSearchResult {
  path: string
  absolutePath: string
  query: string
  byteLength: number
  extension: string
  mimeType: string
  encoding: string
  encodingConfidence: WorkspaceFileContent['encodingConfidence']
  encodingSource: WorkspaceFileContent['encodingSource']
  matches: WorkspaceTextSearchMatch[]
  maxMatches: number
  limited: boolean
  totalLinesScanned: number
}

export interface WorkspaceFileResource extends WorkspaceFileContent {
  openKind: WorkspaceFileOpenKind
}

export interface WorkspaceMediaTranscodePlan {
  label: string
  extension: string
  description: string
  videoCodec?: string | null
  audioCodec?: string | null
}

export interface WorkspaceMediaStreamDiagnostics {
  codecName?: string | null
  codecLabel?: string | null
  codecLongName?: string | null
  profile?: string | null
  bitRate?: number | null
  frameRate?: number | null
  width?: number | null
  height?: number | null
  sampleRate?: number | null
  channels?: number | null
  channelLayout?: string | null
}

export interface WorkspaceMediaDiagnostics {
  source: 'ffprobe' | 'runtime'
  ffprobeAvailable: boolean
  ffmpegAvailable: boolean
  containerName?: string | null
  containerDetail?: string | null
  durationSeconds?: number | null
  bitRate?: number | null
  video?: WorkspaceMediaStreamDiagnostics | null
  audio?: WorkspaceMediaStreamDiagnostics | null
  transcodePlan?: WorkspaceMediaTranscodePlan | null
  error?: string | null
}

export interface WorkspaceMediaTranscodeResult {
  ok: boolean
  message?: string
  formatLabel?: string
  outputRelativePath?: string
  outputAbsolutePath?: string
}

export type WorkspaceTextExtractionKind = 'transcript' | 'ocr'
export type WorkspaceTextExtractionProfile = 'basic' | 'advanced' | 'timed'

export type WorkspaceTextExtractionProducer =
  | 'whisper'
  | 'tesseract'
  | 'ocrmypdf'
  | 'paddleocr'
  | 'runtime'

export interface WorkspaceTextExtractionResult {
  ok: boolean
  kind: WorkspaceTextExtractionKind
  sourcePath: string
  producer: WorkspaceTextExtractionProducer | null
  toolAvailable: boolean
  profile?: WorkspaceTextExtractionProfile
  outputRelativePath?: string
  outputAbsolutePath?: string
  structuredOutputRelativePath?: string
  structuredOutputAbsolutePath?: string
  searchablePdfRelativePath?: string
  searchablePdfAbsolutePath?: string
  subtitleRelativePath?: string
  subtitleAbsolutePath?: string
  text?: string
  excerpt?: string
  charCount?: number
  segmentCount?: number
  message?: string
}

export type WorkspaceKeyframeMode = 'scene' | 'interval'

export interface WorkspaceKeyframeFrame {
  index: number
  timestampSeconds: number
  relativePath: string
  absolutePath: string
  width?: number | null
  height?: number | null
}

export interface WorkspaceKeyframeExtractionResult {
  ok: boolean
  sourcePath: string
  producer: 'ffmpeg' | 'runtime' | null
  toolAvailable: boolean
  mode: WorkspaceKeyframeMode
  outputRelativePath?: string
  outputAbsolutePath?: string
  frameCount?: number
  frameRelativePaths?: string[]
  frameAbsolutePaths?: string[]
  frames?: WorkspaceKeyframeFrame[]
  message?: string
}

export interface WorkspaceDocumentStructureResult {
  ok: boolean
  sourcePath: string
  producer: 'docling' | 'pypdf' | 'python-pptx' | 'runtime' | null
  toolAvailable: boolean
  outputRelativePath?: string
  outputAbsolutePath?: string
  structuredOutputRelativePath?: string
  structuredOutputAbsolutePath?: string
  sectionCount?: number
  pageCount?: number
  slideCount?: number
  excerpt?: string
  message?: string
}

export type WorkspaceBatchOperation =
  | 'ensure-media-compatible'
  | 'extract-keyframes'
  | 'transcribe-media'
  | 'extract-ocr'
  | 'convert-doc-structure'

export interface WorkspaceBatchProcessItemResult {
  sourcePath: string
  operation: WorkspaceBatchOperation
  ok: boolean
  skipped?: boolean
  message?: string
  outputRelativePath?: string
  secondaryOutputRelativePath?: string
}

export interface WorkspaceBatchProcessResult {
  ok: boolean
  operation: WorkspaceBatchOperation
  total: number
  succeeded: number
  failed: number
  skipped: number
  items: WorkspaceBatchProcessItemResult[]
}

export type WorkspaceMediaCompatibilityAction =
  | 'keep-original'
  | 'create-compatible-copy'
  | 'open-in-system'

export interface WorkspaceMediaCompatibilityResult {
  ok: boolean
  sourcePath: string
  supportLevel: 'native' | 'caution' | 'system'
  formatLabel: string
  recommendedAction: WorkspaceMediaCompatibilityAction
  shouldCreateCompatibleCopy: boolean
  actionTaken: 'none' | 'created-compatible-copy'
  reason: string
  transcodePlan?: WorkspaceMediaTranscodePlan | null
  diagnostics?: WorkspaceMediaDiagnostics | null
  compatibleCopy?: WorkspaceMediaTranscodeResult | null
}

export type FileViewerId =
  | 'text'
  | 'large-text'
  | 'structured'
  | 'table'
  | 'html'
  | 'svg'
  | 'image'
  | 'pdf'
  | 'media'
  | 'binary'
  | 'fallback'
  | 'custom'
  | 'office'

export interface FileViewerCapabilities {
  supportsInlineView: boolean
  supportsExternalOpen: boolean
  supportsLineFocus: boolean
  supportsPreviewMode: boolean
  editable: boolean
}

export interface FileOpenStrategy {
  openerId: string
  kind: WorkspaceFileOpenKind
  viewerId: FileViewerId
  capabilities: FileViewerCapabilities
  fallbackViewerId: 'binary' | 'fallback'
  reason: string
}

export interface FileOpenerDefinition {
  id: string
  priority: number
  canOpen: (file: WorkspaceFileContent) => boolean
  resolve: (file: WorkspaceFileContent) => FileOpenStrategy
}
