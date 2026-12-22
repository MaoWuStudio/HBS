// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isGlobResultPathWithinRoot, readSafeGlobResultPath } from '@shared/tools/workspaceGlobResult'
import { DEFAULT_GREP_PAGE_COLUMNS } from '@shared/tools/workspaceGrepResult'
import { globHistoryNeedsReadback } from '@shared/providers/runtimeCapabilityResultTranscript'
import type { WorkspaceSearchProgress } from '@shared/workspace/workspaceSearchProgress'
import fs from 'node:fs'
import { normalizeWorkspaceTextForWrite } from './workspace-text-write-policy'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { shell } from 'electron'
import { RecoveryPolicyError, createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'

import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
  ToolFilesystemOperation,
} from '@shared/tools/toolExecutionContext'
import type { HbsBaselineToolExecutionGrant } from '../permissions/baseline-tool-execution-grant'
import { consumeHbsBaselineToolExecutionGrant } from '../permissions/baseline-tool-execution-grant'
import { evaluateHbsTurnFilesystemPathAccess } from '../permissions/turn-filesystem-access'
import {
  createHbsTurnFilesystemExecutionContext,
  enableHbsTurnFilesystemTraversalWindow,
  flushHbsTurnFilesystemTraversalWindow,
  snapshotHbsContextWorkerReadAuthority,
} from '../permissions/turn-filesystem-context'
import type { HbsWorkerReadAuthoritySnapshot } from '../permissions/turn-filesystem-read-evaluator'
import { currentSettingsApprovalHost } from '../../config/settings-approval-host'
import type { HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { PROTECTED_WORKSPACE_METADATA_NAMES } from '../../sandbox/permission-profile'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { isProjectMemoryStorageRelocated, resolveProjectMemoryStoragePath } from '../../workspace/project-memory-storage'
import {
  isCurrentMainWorkspaceToolExecutionContext,
  issueMainToolReadExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext as hostResolvePathWithinToolExecutionContext,
} from '../../sandbox/execution-context/tool-execution-context'
import { withCheckedHostReadableFile, withCheckedHostReadableFileAsync } from '../../sandbox/filesystem/host-authorized-file-read'
import { deliverArtifact } from './deliver-artifact'
import { parseNotebookFile, readNotebookCells, readNotebookImage } from '../../workspace/files/notebook-file-reader'
import { editNotebookFile } from '../../workspace/files/notebook-file-editor'
import { applyTextPatch, TextPatchMatchError } from './text-patch'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { readSessionAttachmentBytes, readSessionViewImageBytes } from '../../persistence/database/session-file-attachments'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { discardUnpublishedChatStoredFile, retainChatStoredFile } from '../../persistence/chat-stored-file'
import {
  classifyGoogleMultimodalFileMimeType,
  parseGoogleMultimodalSliceInput,
} from '@shared/providers/googleMultimodalFiles'
import {
  captureHostReadablePathIdentity as hostCaptureHostReadablePathIdentity,
  createHostAuthorizedFileMutationError,
  readHostAuthorizedFileMutationError,
  type HostAuthorizedFileMutationError,
} from '../../sandbox/filesystem/host-authorized-file-mutation'
import { createWorkspaceFileContentHash } from '../../sandbox/filesystem/workspace-file-content-hash'
import {
  applyFileEditOperationToContent,
  buildFileEditNearestMatchHint,
  buildFrozenEditDiff,
  createFileEditRecoveryError,
  readFileEditOperations,
} from './file-edit-text'
import {
  compatibleBooleanArg,
  compatibleIntegerArg,
  compatibleStringArg,
  isRecord,
  optionalRawStringArg,
  optionalStringArg,
  strictIntegerArg,
  toPositiveInt,
} from './structured-tool-arguments'
import {
  MAX_STRUCTURED_GLOB_RESULTS,
  MAX_STRUCTURED_LIST_ENTRIES,
  STRUCTURED_FILE_READ_DEFAULT_WINDOW_LINES,
  type StructuredWorkspaceToolName,
} from './structured-workspace-file-contracts'
import {
  compareWorkspaceDisplayOrder,
  createWorkspaceDeleteSummary,
  createWorkspaceMoveSummary,
  createWorkspaceRenameSummary,
  createWorkspaceWriteSummary,
  formatStructuredReadPath,
  isAbsolutePathExcludedByDocumentPolicy,
  isPathEqualOrInside,
} from './structured-workspace-path-support'
import {
  createStructuredTraversalBudget,
  consumeStructuredTraversalEntry,
  previewGlobByDirectory,
  throwIfStructuredTraversalAborted,
} from './structured-workspace-traversal'
import {
  DEFAULT_GLOB_IGNORED_SEGMENTS,
  globExplicitlyTargetsIgnoredPath,
  globPatternToRegExp,
  createGlobDescendantMatcher,
  normalizeGlobPath,
  shouldSkipDefaultGlobPath,
} from './workspace-glob-pattern'
import {
  GitignoreRuleStack,
  collectExplicitGitignoreTargets,
  shouldSkipGitignoreCandidate,
} from './workspace-gitignore'
import { createRipgrepBufferPrefilter } from './workspace-grep-prefilter'
import * as searchProcessModule from './structured-workspace-search'
import {
  decodeRipgrepJsonText,
  parseStructuredRipgrepFileOutput,
  parseStructuredRipgrepJsonOutput,
  runBoundedStructuredSearchProcess,
} from './structured-workspace-search'
import { parseWorkspaceReadRanges, readWorkspaceLineWindows } from './workspace-line-windows'
import { writeStructuredSearchSnapshot } from './structured-search-snapshot'
import { StructuredSearchInputs } from './workspace-grep-temporary-files'
import {
  createStructuredSearchInputDirectory,
  retireStructuredSearchInputDirectory,
} from './structured-search-input-directory'
import { runWorkspaceTraversalInWorkerPool } from './workspace-traversal-worker-pool'
import { workspaceGlobMatch, type WorkspaceGlobRow } from './workspace-glob-snapshots'
import type { WorkspaceGrepRow } from './workspace-grep-snapshots'
import { DEFAULT_GREP_AUTO_PAGE_SIZE } from './workspace-grep-content'
import * as grepContentBatchModule from './workspace-grep-content-batch'
import { beginManualWorkspaceListAccess, beginWorkspaceSearchAccess, searchObjectKey, revalidateWorkspaceToolFilesystem, type SearchDirectory, type SearchEntry } from './workspace-search-snapshots'
import { resolveRuntimeExecutable } from '../runtime-command/runtime-executable-resolver'
import { approveBuiltinToolIfRequired } from '../permissions/builtin-tool-approval'
import {
  isSessionExternalPathApproved,
  isTargetWithinTurnReadBaseline,
  resolveExternalApprovalDirectory,
} from '../permissions/session-out-of-bounds-grants'
import {
  consumeManualWorkbenchWorkspaceCapabilityGrant,
  type ManualWorkbenchWorkspaceCapabilityGrant,
} from './manual-workbench-workspace-capability-grant'
import {
  decodeWorkspaceText,
  encodeWorkspaceText,
  readWorkspaceTextCharacterWindow,
  type WorkspaceDecodedText,
} from '../../workspace/files/workspace-text-codec'
import { MediaToolingService } from '../../workspace/media/media-tooling'
import { tryIssueManagedGeneratedImageReadLease } from '../image-generation/managed-generated-images-authority'
import type { RuntimePromptImageDetail } from '@shared/runtime/context/runtimePromptImage'
import { readImageSharpMetadata, transformImageWithSharp } from '../../providers/assets/sharp-runtime'

const PDF_MAGIC_HEADER = Buffer.from('%PDF-', 'ascii')
const PNG_MAGIC_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const OLE2_MAGIC_HEADER = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

function isWorkspacePdf(absolutePath: string, header: Buffer): boolean {
  return path.extname(absolutePath).toLowerCase() === '.pdf' || header.subarray(0, PDF_MAGIC_HEADER.length).equals(PDF_MAGIC_HEADER)
}

function detectBinaryWorkspaceReadRejection(absolutePath: string, header: Buffer): string | null {
  const ext = path.extname(absolutePath).toLowerCase()
  const isPng = header.length >= 8 && header.subarray(0, 8).equals(PNG_MAGIC_HEADER)
  const isJpeg = header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
  const isGif = header.length >= 6 && (header.subarray(0, 6).equals(Buffer.from('GIF87a')) || header.subarray(0, 6).equals(Buffer.from('GIF89a')))
  const isWebp = header.length >= 12 && header.subarray(0, 4).equals(Buffer.from('RIFF')) && header.subarray(8, 12).equals(Buffer.from('WEBP'))
  const isBmp = ext === '.bmp' && header.length >= 2 && header[0] === 0x42 && header[1] === 0x4d
  const isIco = ext === '.ico' && header.length >= 4 && header[0] === 0x00 && header[1] === 0x00 && header[2] === 0x01 && header[3] === 0x00
  const isTiff = (ext === '.tif' || ext === '.tiff') && header.length >= 4 && (
    (header[0] === 0x49 && header[1] === 0x49 && header[2] === 0x2a && header[3] === 0x00)
    || (header[0] === 0x4d && header[1] === 0x4d && header[2] === 0x00 && header[3] === 0x2a)
  )
  if (isPng || isJpeg || isGif || isWebp || isBmp || isIco || isTiff) {
    return 'Binary image files cannot be read as text with read. Use view_image to inspect workspace images.'
  }
  const isZipHeader = header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b
    && ((header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x05 && header[3] === 0x06))
  const isOle2Header = header.length >= 8 && header.subarray(0, 8).equals(OLE2_MAGIC_HEADER)
  const officeSkill = isZipHeader
    ? (/^\.(?:docx|docm|dotx|dotm)$/u.test(ext) ? 'word'
      : /^\.(?:xlsx|xlsm|xltx|xltm)$/u.test(ext) ? 'excel'
        : /^\.(?:pptx|pptm|potx|potm|ppsx|ppsm)$/u.test(ext) ? 'powerpoint' : null)
    : isOle2Header
      ? (/^\.(?:doc|dot)$/u.test(ext) ? 'word'
        : /^\.(?:xls|xlt)$/u.test(ext) ? 'excel'
          : /^\.(?:ppt|pot|pps)$/u.test(ext) ? 'powerpoint' : null)
      : null
  if (officeSkill) {
    return `Binary Office document (${ext}) cannot be read directly as plain text with read. Call skills_read for the "${officeSkill}" skill and inspect or process the document through its Python workflow.`
  }
  return null
}
const DEFAULT_PDF_PAGE_WINDOW_LIMIT = 20
const DEFAULT_PDF_CHAR_WINDOW_LENGTH = 8_000

const STRUCTURED_WORKSPACE_TOOL_NAMES = new Set<StructuredWorkspaceToolName>([
  'deliver_artifact',
  'file_read',
  'media_read',
  'extract_keyframes',
  'view_image',
  'list_files',
  'glob_files',
  'search_files',
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
  'file_rename',
])

const MUTATING_TOOL_NAMES = new Set<StructuredWorkspaceToolName>([
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
  'file_rename',
])

const OPEN_DOCUMENT_PROJECTION = Object.freeze({ isExcluded: () => false })
const PROTECTED_WORKSPACE_NAMES = new Set<string>(PROTECTED_WORKSPACE_METADATA_NAMES)
// Batch size controls temporary disk use and first-result latency, never search coverage.
const STRUCTURED_SEARCH_BATCH_BYTES = 16 * 1024 * 1024
const CONTENT_FINGERPRINT_READ_BUFFER_BYTES = 64 * 1024

type MainOwnedWorkspacePathIdentity = Readonly<{
  deviceId: string
  fileId: string
  birthtimeNs: string
  modifiedAtNs: string
  byteLength: string
  linkCount: string
  mode?: string
  kind: 'file' | 'directory'
}>

type SkippedTraversalEntry = Readonly<{ path: string; reasonCode: string }>

export interface MainOwnedWorkspaceImageSidecar {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  readonly byteLength: number
  readonly width: number
  readonly height: number
  readonly preferredDetail?: RuntimePromptImageDetail
  takeBase64(): string | null
  dispose(): void
  toJSON(): never
}

/**
 * Narrow execution port supplied by the Harness composition. Keeping this
 * contract local lets the tools owner consume Sandbox primitives without
 * depending back on the workspace owner that implements the port.
 */
export interface MainOwnedWorkspaceFilesystemAuthority {
  resolvePathWithinToolExecutionContext(
    context: ToolExecutionContext,
    requestedPath: unknown,
    mode?: ToolFilesystemOperation,
  ): ResolvedToolExecutionPath
  captureHostAuthorizedPathIdentity(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    allowedKinds?: readonly MainOwnedWorkspacePathIdentity['kind'][]
  }): MainOwnedWorkspacePathIdentity
  captureHostReadablePathIdentity(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    allowedKinds?: readonly MainOwnedWorkspacePathIdentity['kind'][]
  }): MainOwnedWorkspacePathIdentity
  writeHostAuthorizedFileAsync(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: MainOwnedWorkspacePathIdentity | null
    content: string | Buffer
    onTargetStart?: () => void
  }): Promise<{
    created: boolean
    byteLength: number
    committedIdentity: MainOwnedWorkspacePathIdentity
  }>
  trashHostAuthorizedPath(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: MainOwnedWorkspacePathIdentity
    trash: (absolutePath: string) => Promise<void>
  }): Promise<void>
  renameHostAuthorizedPath(input: {
    context: ToolExecutionContext
    source: ResolvedToolExecutionPath
    destination: ResolvedToolExecutionPath
    expectedSourceIdentity: MainOwnedWorkspacePathIdentity
  }): MainOwnedWorkspacePathIdentity
}

export interface MainOwnedWorkspaceCapabilityExecutionOptions {
  readonly onSearchProgress?: (progress: WorkspaceSearchProgress) => void
  readonly waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
  readonly onFileMutationTargetStart?: () => void
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly baselineGrant: Readonly<HbsBaselineToolExecutionGrant>
  readonly providerToolCallIdentity: string
  readonly filesystemAuthority: MainOwnedWorkspaceFilesystemAuthority
  readonly authorizeImageRead?: (name: string, bytes: Buffer, reread: () => Promise<Buffer>) => Promise<void>
  readonly providerImageMaxBytes?: number
  readonly createProviderImageSidecar?: (
    buffer: Buffer,
    preferredDetail?: RuntimePromptImageDetail,
  ) => MainOwnedWorkspaceImageSidecar | Promise<MainOwnedWorkspaceImageSidecar>
  readonly signal?: AbortSignal
  readonly onProviderMediaReady?: (sidecar: MainOwnedWorkspaceImageSidecar) => void
  readonly onFileMutationEffectCommitted?: MainOwnedWorkspaceFileMutationEffectCommittedCallback
}

export interface MainOwnedManualWorkspaceCapabilityExecutionOptions {
  readonly onSearchProgress?: (progress: WorkspaceSearchProgress) => void
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly manualGrant: Readonly<ManualWorkbenchWorkspaceCapabilityGrant>
  readonly filesystemAuthority: MainOwnedWorkspaceFilesystemAuthority
  readonly authorizeImageRead?: (name: string, bytes: Buffer, reread: () => Promise<Buffer>) => Promise<void>
  readonly providerImageMaxBytes?: number
  readonly createProviderImageSidecar?: (
    buffer: Buffer,
    preferredDetail?: RuntimePromptImageDetail,
  ) => MainOwnedWorkspaceImageSidecar | Promise<MainOwnedWorkspaceImageSidecar>
  readonly signal?: AbortSignal
  readonly onProviderMediaReady?: (sidecar: MainOwnedWorkspaceImageSidecar) => void
}

export interface MainOwnedWorkspaceCapabilityExecutionResult {
  readonly ok: boolean
  readonly toolName: StructuredWorkspaceToolName
  readonly data: unknown
}

export type MainOwnedWorkspaceFileMutationFailure = HostAuthorizedFileMutationError

export interface MainOwnedWorkspaceFileMutationEffectEvidence {
  readonly contentDigest: string
  readonly evidenceCode: 'host_authorized_file_replace_committed'
  readonly capability: 'file_write' | 'file_edit'
  readonly created: boolean
  readonly byteLength: number
}

export type MainOwnedWorkspaceFileMutationEffectCommittedCallback = (
  evidence: Readonly<MainOwnedWorkspaceFileMutationEffectEvidence>,
) => void | Promise<void>

export function readMainOwnedWorkspaceFileMutationFailure(
  error: unknown,
): MainOwnedWorkspaceFileMutationFailure | null {
  return readHostAuthorizedFileMutationError(error)
}

function sameHostPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

function isCanonicalCapability(request: RuntimeCapabilityExecutionRequest): boolean {
  const name = request.capability.name as StructuredWorkspaceToolName
  if (!STRUCTURED_WORKSPACE_TOOL_NAMES.has(name)) return false
  const canonical = createBuiltinCapability(name)
  const capability = request.capability
  return capability.id === canonical.id
    && capability.kind === 'builtin.tool'
    && capability.actionKind === canonical.actionKind
    && capability.sourceRef.kind === 'builtin'
    && capability.sourceRef.id === 'profile-tools'
    && capability.sourceRef.source === 'builtin'
    && capability.enabled === true
    && capability.mounted === true
    && capability.trust === 'builtin'
    && capability.audit.executable === true
    && capability.audit.state === 'ready'
}

function requireAuthority(input: Readonly<{
  request: RuntimeCapabilityExecutionRequest
  options: MainOwnedWorkspaceCapabilityExecutionOptions
}>): void {
  const { request, options } = input
  const context = options.executionContext
  const state = options.permissionState
  if (!revalidateWorkspaceToolFilesystem(state)) {
    throw new Error('hbs_permission_turn_workspace_identity_changed')
  }
  if (!isCurrentMainWorkspaceToolExecutionContext(context)) {
    throw new Error('workspace_authority_not_main_issued')
  }
  if (!isCanonicalCapability(request)) {
    throw new Error('structured_workspace_capability_not_canonical')
  }
  if (
    !context.sessionId
    || context.sessionId !== state.sessionId
    || request.sessionId !== state.sessionId
    || context.workspaceId !== state.workspaceId
    || !context.workspaceRoot
    || !request.workspacePath
    || !sameHostPath(context.workspaceRoot, state.workspaceRoot)
    || !sameHostPath(request.workspacePath, state.workspaceRoot)
  ) {
    throw new Error('hbs_permission_turn_context_mismatch')
  }
  const name = request.capability.name as StructuredWorkspaceToolName
  if (MUTATING_TOOL_NAMES.has(name) && name !== 'file_write' && name !== 'file_edit' && state.sandboxMode === 'read-only') {
    throw new Error('workspace_authority_read_only')
  }
  if (!consumeHbsBaselineToolExecutionGrant({
    grant: options.baselineGrant,
    permissionState: state,
    providerToolCallIdentity: options.providerToolCallIdentity,
    capabilityId: request.capability.id,
    args: request.args ?? {},
  })) {
    throw new Error('hbs_baseline_grant_invalid_or_replayed')
  }
}

function requireManualWorkbenchAuthority(input: Readonly<{
  request: RuntimeCapabilityExecutionRequest
  options: MainOwnedManualWorkspaceCapabilityExecutionOptions
}>): void {
  const { request, options } = input
  const context = options.executionContext
  if (!isCurrentMainWorkspaceToolExecutionContext(context)) {
    throw new Error('workspace_authority_not_main_issued')
  }
  if (!isCanonicalCapability(request)) {
    throw new Error('structured_workspace_capability_not_canonical')
  }
  if (
    !context.sessionId
    || request.sessionId !== context.sessionId
    || !context.workspaceRoot
    || !request.workspacePath
    || !sameHostPath(request.workspacePath, context.workspaceRoot)
  ) {
    throw new Error('manual_workbench_context_mismatch')
  }
  if (!consumeManualWorkbenchWorkspaceCapabilityGrant({
    grant: options.manualGrant,
    executionContext: context,
    capabilityId: request.capability.id,
    args: request.args ?? {},
  })) {
    throw new Error('manual_workbench_grant_invalid_or_replayed')
  }
}

function assertNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('structured_workspace_tool_aborted')
  error.name = 'AbortError'
  throw error
}

function assertUserWriteTarget(relativePath: string, protectMetadata = true): void {
  const normalized = relativePath.replace(/\\/gu, '/').replace(/^\.\//u, '')
  const firstSegment = normalized.split('/')[0]?.toLocaleLowerCase()
  const projectMemory = !isProjectMemoryStorageRelocated() && (process.platform === 'win32'
    ? normalized.toLocaleLowerCase() === PROJECT_MEMORY_RELATIVE_PATH.toLocaleLowerCase()
    : normalized === PROJECT_MEMORY_RELATIVE_PATH)
  if (!firstSegment || firstSegment === '.' || protectMetadata && PROTECTED_WORKSPACE_NAMES.has(firstSegment) && !projectMemory) {
    throw new Error('structured_workspace_protected_path')
  }
}

function requirePath(args: Readonly<Record<string, unknown>>, toolName: string): string {
  const value = optionalRawStringArg(args as Record<string, unknown>, ['path'])
  if (!value) throw new Error(`${toolName} requires args.path`)
  return value
}

function readTextBuffer(buffer: Buffer): WorkspaceDecodedText {
  const decoded = decodeWorkspaceText(buffer)
  if (!decoded) throw new Error('structured_workspace_text_decoding_failed')
  return decoded
}

function encodeText(content: string, current?: ReturnType<typeof readTextBuffer>): Buffer {
  const encoded = encodeWorkspaceText(content, current?.encoding ?? 'utf-8', current?.encodingSource ?? 'empty')
  if (!encoded) throw new Error('structured_workspace_text_encoding_not_lossless')
  return encoded
}

function samePathIdentity(
  left: MainOwnedWorkspacePathIdentity,
  right: MainOwnedWorkspacePathIdentity,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.kind === right.kind
}

function assertSamePathIdentity(
  expected: MainOwnedWorkspacePathIdentity,
  actual: MainOwnedWorkspacePathIdentity,
  absolutePath: string,
): void {
  if (!samePathIdentity(expected, actual)) {
    throw new Error(`structured_workspace_path_identity_changed: ${absolutePath}`)
  }
}

function captureReadableIdentity(
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  target: ResolvedToolExecutionPath,
  allowedKinds: readonly MainOwnedWorkspacePathIdentity['kind'][],
): MainOwnedWorkspacePathIdentity {
  return authority.captureHostReadablePathIdentity({ context, target, allowedKinds })
}

async function readStableDirectoryEntries(
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  target: ResolvedToolExecutionPath,
  expectedIdentity?: MainOwnedWorkspacePathIdentity,
  skipped?: SkippedTraversalEntry[],
): Promise<fs.Dirent[] | null> {
  const before = captureReadableIdentity(context, authority, target, ['directory'])
  if (expectedIdentity) assertSamePathIdentity(expectedIdentity, before, target.absolutePath)
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(target.absolutePath, { withFileTypes: true })
  } catch (error) {
    if (!skipped || !skipUnreadableTraversalEntry(error, context, authority, target, before, target.absolutePath, skipped)) throw error
    return null
  }
  const names = entries
    .filter(({ name }) => name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\'))
    .sort((left, right) => compareWorkspaceDisplayOrder(left.name, right.name))
  const after = captureReadableIdentity(context, authority, target, ['directory'])
  assertSamePathIdentity(before, after, target.absolutePath)
  return names
}

/** Only an enumerated child can be skipped. A retired authority or changed
 * observed object still fails the entire observation, even during recovery. */
function skipUnreadableTraversalEntry(
  error: unknown,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  observedTarget: ResolvedToolExecutionPath,
  observedIdentity: MainOwnedWorkspacePathIdentity,
  lexicalPath: string,
  skipped: SkippedTraversalEntry[],
): boolean {
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? error.code : undefined
  const reasonCode = code === 'EACCES' || code === 'EPERM' ? code
    : ['workspace_path_reparse_escape', 'workspace_path_unresolved_reparse',
        'hbs_permission_profile_read_denied', 'hbs_permission_profile_no_matching_path_rule'].includes(error.message)
      ? error.message : undefined
  if (!reasonCode) return false
  flushHbsTurnFilesystemTraversalWindow(context)
  assertSamePathIdentity(observedIdentity,
    captureReadableIdentity(context, authority, observedTarget, [observedIdentity.kind]), observedTarget.absolutePath)
  skipped.push({ path: formatStructuredReadPath(context.workspaceRoot as string, lexicalPath, false), reasonCode })
  return true
}

function readPinnedBytes(descriptor: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    fs.readFile(descriptor, (error, data) => {
      if (error) reject(error)
      else resolve(data)
    })
  })
}
const readSnapshotChunk = promisify(fs.read)
const hostPumpSetTimeout = globalThis.setTimeout

const TRAVERSAL_EVENT_LOOP_SLICE_MS = 8
let sharedTraversalYieldDeadlineAt = 0
let sharedTraversalMacrotaskYield: Promise<void> | null = null

function yieldTraversalToHostPump(): Promise<void> {
  if (!sharedTraversalMacrotaskYield) {
    sharedTraversalMacrotaskYield = new Promise<void>((resolve) => {
      hostPumpSetTimeout(() => {
        sharedTraversalMacrotaskYield = null
        sharedTraversalYieldDeadlineAt = performance.now() + TRAVERSAL_EVENT_LOOP_SLICE_MS
        resolve()
      }, 1)
    })
  }
  return sharedTraversalMacrotaskYield
}

/** Yield CPU-bound path checks via a shared timer macrotask so concurrent traversals return control to Chromium's UI pump. */
function traversalCheckpoint(signal?: AbortSignal): () => Promise<void> | undefined {
  if (performance.now() >= sharedTraversalYieldDeadlineAt) {
    sharedTraversalYieldDeadlineAt = performance.now() + TRAVERSAL_EVENT_LOOP_SLICE_MS
  }
  return () => {
    throwIfStructuredTraversalAborted(signal)
    if (performance.now() < sharedTraversalYieldDeadlineAt) return undefined
    return yieldTraversalToHostPump().then(() => {
      throwIfStructuredTraversalAborted(signal)
    })
  }
}

function resolveReadableChild(
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  parent: ResolvedToolExecutionPath,
  parentIdentity: MainOwnedWorkspacePathIdentity,
  entry: fs.Dirent | string,
  skipped: SkippedTraversalEntry[],
): Readonly<{ target: ResolvedToolExecutionPath; identity: MainOwnedWorkspacePathIdentity }> | null {
  const lexicalPath = path.join(parent.absolutePath, typeof entry === 'string' ? entry : entry.name)
  try {
    // The directory entry is already visible; never resolve a known link's target.
    if (typeof entry !== 'string' && entry.isSymbolicLink()) throw new Error('workspace_path_reparse_escape')
    const target = authority.resolvePathWithinToolExecutionContext(context, lexicalPath, 'read')
    const identity = captureReadableIdentity(context, authority, target, ['file', 'directory'])
    return Object.freeze({ target, identity })
  } catch (error) {
    if (skipUnreadableTraversalEntry(error, context, authority, parent, parentIdentity, lexicalPath, skipped)) return null
    throw error
  }
}

function readCheckedGitignoreContent(
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  gitignoreAbsolutePath: string,
  signal?: AbortSignal,
): string | null {
  throwIfStructuredTraversalAborted(signal)
  try {
    const stat = fs.lstatSync(gitignoreAbsolutePath, { throwIfNoEntry: false })
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > 512 * 1024) {
      return null
    }
    const resolved = authority.resolvePathWithinToolExecutionContext(context, gitignoreAbsolutePath, 'read')
    return withCheckedHostReadableFile({
      context,
      target: resolved,
      read: ({ descriptor, stats }) => {
        if (!stats.isFile() || stats.size <= 0 || stats.size > 512 * 1024) return null
        return decodeWorkspaceText(fs.readFileSync(descriptor))?.content ?? null
      },
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    return null
  }
}

function loadAncestorGitignoreStack(
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  ceilingPath: string,
  searchRootAbsolutePath: string,
  signal?: AbortSignal,
): GitignoreRuleStack {
  let stack = new GitignoreRuleStack()
  const resolvedCeiling = path.resolve(ceilingPath)
  const resolvedSearchRoot = path.resolve(searchRootAbsolutePath)
  if (!isPathEqualOrInside(resolvedCeiling, resolvedSearchRoot) || sameHostPath(resolvedCeiling, resolvedSearchRoot)) {
    return stack
  }
  const relativeSegments = normalizeGlobPath(path.relative(resolvedCeiling, resolvedSearchRoot))
    .split('/')
    .filter(Boolean)
  let current = resolvedCeiling
  for (let index = 0; index < relativeSegments.length; index += 1) {
    const content = readCheckedGitignoreContent(context, authority, path.join(current, '.gitignore'), signal)
    if (content) stack = stack.extend(current, content)
    if (index + 1 < relativeSegments.length) {
      current = path.join(current, relativeSegments[index]!)
    }
  }
  return stack
}

function extendGitignoreStackFromEntries(
  stack: GitignoreRuleStack,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  directoryAbsolutePath: string,
  entries: ReadonlyArray<fs.Dirent | string>,
  signal?: AbortSignal,
): GitignoreRuleStack {
  const gitignoreEntry = entries.find((entry) => {
    const name = typeof entry === 'string' ? entry : entry.name
    if (name.toLocaleLowerCase() !== '.gitignore') return false
    return typeof entry === 'string' || entry.isFile()
  })
  if (!gitignoreEntry) return stack
  const entryName = typeof gitignoreEntry === 'string' ? gitignoreEntry : gitignoreEntry.name
  const content = readCheckedGitignoreContent(
    context,
    authority,
    path.join(directoryAbsolutePath, entryName),
    signal,
  )
  return content ? stack.extend(directoryAbsolutePath, content) : stack
}

function assertReadSourceVersion(expected: string | undefined, actual: string): void {
  if (!expected || expected === actual) return
  throw new RecoveryPolicyError(createRuntimeRecoveryPolicy({
    code: 'workspace_file_source_version_changed', kind: 'workspace_file_observation_required', scope: 'filesystem', severity: 'warning', retryable: true,
    action: 'choose_current_file_or_retained_result', title: 'The file version changed', summary: 'The current file differs from the requested source version.',
    modelInstruction: 'Do not combine this file with fragments of the previous version. A version-bound read cannot retrieve an older file. Inspect the retained disclosed result if available; omit source_version only when intentionally observing the current file. Unretained historical text is unavailable.',
    details: { expectedVersion: expected, currentVersion: actual },
  }))
}

/** Capture a checked descriptor before any later edit can replace the source.
 * Track selection and provider projection share the session-attachment reader. */
async function executeMediaRead(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  signal?: AbortSignal,
  toolName: 'media_read' | 'extract_keyframes' = 'media_read',
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const target = authority.resolvePathWithinToolExecutionContext(context, requirePath(request.args ?? {}, toolName), 'read')
  let unpublished: Awaited<ReturnType<typeof retainChatStoredFile>> | undefined
  try {
    return await withCheckedHostReadableFileAsync({
      context, target,
      read: async ({ descriptor, stats, resolvedPath }) => {
        if (!stats.isFile() || stats.size <= 0) throw new Error(`${toolName}_source_empty`)
        unpublished = await retainChatStoredFile(descriptor, stats.size, signal)
        return {
          ok: true, toolName,
          data: {
            path: resolvedPath.displayPath, name: path.basename(resolvedPath.displayPath),
            sourceVersion: unpublished.sha256, byteLength: unpublished.byteLength,
            hbsMultimodalStoredFile: unpublished,
          },
        }
      },
    })
  } catch (error) {
    if (unpublished) await discardUnpublishedChatStoredFile(unpublished)
    throw error
  }
}

async function executeRead(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  signal?: AbortSignal,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const args = request.args ?? {}
  const requestedPath = requirePath(args, 'file_read')
  const requestedFormat = args.format
  if (
    args.cursor != null
    || args.entry != null
    || args.notebook_image != null
    || (requestedFormat != null && requestedFormat !== 'pdf_text' && requestedFormat !== 'media')
  ) {
    throw new Error('Attachment format/start/cursor/length/entry require a session attachment address.')
  }
  if (requestedFormat !== 'media' && (args.detail != null || args.slice != null)) {
    throw new TypeError('detail and slice require format="media".')
  }
  const target = authority.resolvePathWithinToolExecutionContext(context, requestedPath, 'read')
  const start = compatibleIntegerArg(args as Record<string, unknown>, {
    canonicalKey: 'start', legacyKeys: [], minimum: 0,
  })
  const charLength = compatibleIntegerArg(args as Record<string, unknown>, {
    canonicalKey: 'length', legacyKeys: [], minimum: 1,
  })
  const hasCharWindow = start !== null || charLength !== null
  const offset = compatibleIntegerArg(args as Record<string, unknown>, {
    canonicalKey: 'offset', legacyKeys: [], minimum: 1,
  })
  const limit = compatibleIntegerArg(args as Record<string, unknown>, {
    canonicalKey: 'limit', legacyKeys: [], minimum: 1,
  })
  const includeFingerprint = compatibleBooleanArg(
    args as Record<string, unknown>,
    'includeFingerprint',
    [],
  )
  const allowMissing = compatibleBooleanArg(
    args as Record<string, unknown>,
    'allowMissing',
    [],
  )
  const columnOffset = compatibleIntegerArg(args as Record<string, unknown>, { canonicalKey: 'column_offset', legacyKeys: [], minimum: 1 })
  const columnLimit = compatibleIntegerArg(args as Record<string, unknown>, { canonicalKey: 'column_limit', legacyKeys: [], minimum: 1 })
  const hasColumns = columnOffset !== null || columnLimit !== null
  if (hasColumns && limit !== null && limit !== 1) throw new Error('Column reads require limit: 1; columns count Unicode code points.')
  const expectedVersion = optionalStringArg(args as Record<string, unknown>, ['source_version'])
  const ranges = args.ranges == null ? undefined : parseWorkspaceReadRanges(args.ranges)
  if (ranges && (offset !== null || limit !== null || hasColumns)) throw new TypeError('Use ranges or a single line/column window')
  if (hasCharWindow && (ranges !== undefined || offset !== null || limit !== null || hasColumns)) {
    throw new TypeError('PDF reads accept either 1-based page offset/limit or 0-based character start/length, not both.')
  }
  if (requestedFormat === 'pdf_text' && (ranges !== undefined || hasColumns)) {
    throw new TypeError('PDF text reads support full reads, 1-based page offset/limit, or 0-based character start/length; line ranges and column windows do not apply.')
  }
  if (requestedFormat === 'media' && (hasCharWindow || ranges !== undefined || offset !== null || limit !== null || hasColumns)) {
    throw new TypeError('format="media" uses slice (pages, spreadsheet, audio, or video) rather than line or character windows.')
  }
  const mediaDetail = (() => {
    if (requestedFormat !== 'media' || args.detail == null) return undefined
    if (args.detail !== 'auto' && args.detail !== 'low' && args.detail !== 'high' && args.detail !== 'original') {
      throw new TypeError('detail must be "auto", "low", "high", or "original".')
    }
    return args.detail
  })()
  const hasWindow = ranges !== undefined || offset !== null || limit !== null || hasColumns
  try {
    const result = await withCheckedHostReadableFileAsync({
      context,
      target,
      read: async ({ descriptor, stats, resolvedPath }) => {
        throwIfStructuredTraversalAborted(signal)
        if (!stats.isFile()) throw new Error('file_read_target_not_file')
        const header = Buffer.alloc(16)
        const headerBytes = stats.size > 0
          ? fs.readSync(descriptor, header, 0, Math.min(header.length, stats.size), 0)
          : 0
        const pdfTarget = isWorkspacePdf(resolvedPath.absolutePath, header.subarray(0, headerBytes))
        if (requestedFormat === 'media') {
          const classified = classifyGoogleMultimodalFileMimeType(
            pdfTarget ? 'application/pdf' : undefined,
            resolvedPath.displayPath,
          )
          if (!classified) {
            throw new Error(
              `File "${resolvedPath.displayPath}" is not a supported native multimodal document, spreadsheet, audio, or video format.`,
            )
          }
          if (stats.size <= 0) {
            throw new Error(`File "${resolvedPath.displayPath}" is empty and cannot be passed as native media.`)
          }
          if (
            (classified.category === 'paginated_document' || classified.category === 'spreadsheet' || classified.category === 'csv_document')
            && stats.size > 50 * 1024 * 1024
          ) {
            throw new Error(
              `Document "${resolvedPath.displayPath}" is ${stats.size} bytes, exceeding the 50 MB native document limit.`,
            )
          }
          const normalizedSlice = parseGoogleMultimodalSliceInput(args.slice, classified.category)
          const storedFile = await retainChatStoredFile(descriptor, stats.size, signal)
          try {
            assertReadSourceVersion(expectedVersion, storedFile.sha256)
          } catch (error) {
            await discardUnpublishedChatStoredFile(storedFile).catch(() => undefined)
            throw error
          }
          return Object.freeze({
            ok: true,
            toolName: 'file_read' as const,
            data: {
              path: resolvedPath.displayPath,
              name: path.basename(resolvedPath.displayPath),
              format: 'media' as const,
              fileAvailable: true as const,
              mediaType: classified.mimeType,
              category: classified.category,
              byteLength: stats.size,
              sourceVersion: storedFile.sha256,
              mtimeMs: stats.mtimeMs,
              ...(includeFingerprint ? { contentFingerprint: storedFile.sha256 } : {}),
              ...(mediaDetail ? { detail: mediaDetail } : {}),
              ...(normalizedSlice ? { slice: normalizedSlice } : {}),
              hbsMultimodalStoredFile: storedFile,
            },
          })
        }
        if (requestedFormat === 'pdf_text' || pdfTarget) {
          if (ranges !== undefined || hasColumns) {
            throw new TypeError('PDF text reads support full reads, 1-based page offset/limit, or 0-based character start/length; line ranges and column windows do not apply.')
          }
          const stagingDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hbs-workspace-pdf-'))
          try {
            const stagedPdfPath = path.join(stagingDir, 'source.pdf')
            const hash = createHash('sha256')
            const out = await fs.promises.open(stagedPdfPath, 'wx', 0o600)
            try {
              const chunk = Buffer.allocUnsafe(CONTENT_FINGERPRINT_READ_BUFFER_BYTES)
              let position = 0
              for (;;) {
                throwIfStructuredTraversalAborted(signal)
                const bytesRead = await new Promise<number>((resolve, reject) => {
                  fs.read(descriptor, chunk, 0, chunk.length, position, (err, count) => err ? reject(err) : resolve(count))
                })
                if (bytesRead === 0) break
                const slice = chunk.subarray(0, bytesRead)
                hash.update(slice)
                await out.write(slice)
                position += bytesRead
              }
            } finally {
              await out.close()
            }
            const sourceVersion = `sha256:${hash.digest('hex')}`
            assertReadSourceVersion(expectedVersion, sourceVersion)
            const pagesDir = path.join(stagingDir, 'pages')
            await fs.promises.mkdir(pagesDir, { mode: 0o700 })
            const effectiveSignal = signal ?? new AbortController().signal
            const projection = await new MediaToolingService().readChatAttachmentDocument({
              absolutePath: stagedPdfPath,
              format: 'pdf_text',
              offset: 0,
              length: Number.MAX_SAFE_INTEGER,
              pdfOutputDirectory: pagesDir,
              pdfStartPage: 0,
              signal: effectiveSignal,
            })
            throwIfStructuredTraversalAborted(signal)
            if (!isRecord(projection) || typeof projection.pageCount !== 'number' || !Array.isArray(projection.pages) || typeof projection.guidance !== 'string') {
              throw new Error('Invalid workspace PDF text projection.')
            }
            const pageCount = projection.pageCount
            const pagesWithoutText: number[] = []
            for (const rawPage of projection.pages) {
              if (!isRecord(rawPage) || typeof rawPage.number !== 'number' || typeof rawPage.withoutText !== 'boolean') {
                throw new Error('Invalid workspace PDF page metadata.')
              }
              if (rawPage.withoutText) pagesWithoutText.push(rawPage.number)
            }
            const textLayer = {
              scannedPages: projection.pages.length,
              complete: projection.pages.length === pageCount,
              pagesWithoutText,
            }
            const contentFingerprint = includeFingerprint ? sourceVersion : undefined
            if (offset !== null || limit !== null) {
              const startPage = offset ?? 1
              const pageLimit = limit ?? DEFAULT_PDF_PAGE_WINDOW_LIMIT
              const endPage = startPage <= pageCount ? Math.min(pageCount, startPage + pageLimit - 1) : pageCount
              const selectedPages: string[] = []
              for (let pageNumber = startPage; pageNumber <= endPage; pageNumber += 1) {
                throwIfStructuredTraversalAborted(signal)
                selectedPages.push(await fs.promises.readFile(path.join(pagesDir, `page-${pageNumber}.txt`), 'utf8'))
              }
              const hasMore = endPage < pageCount
              return Object.freeze({
                ok: true,
                toolName: 'file_read' as const,
                data: {
                  path: resolvedPath.displayPath,
                  format: 'pdf_text',
                  content: selectedPages.join(''),
                  windowed: true,
                  hostReadMode: 'window',
                  pageCount,
                  startPage,
                  endPage,
                  hasMore,
                  truncated: hasMore,
                  nextOffset: hasMore ? endPage + 1 : null,
                  nextRead: hasMore ? { path: requestedPath, format: 'pdf_text', offset: endPage + 1, limit: pageLimit, source_version: sourceVersion } : null,
                  textLayerOnly: true,
                  textLayer,
                  guidance: projection.guidance,
                  sourceVersion,
                  sizeBytes: stats.size,
                  mtimeMs: stats.mtimeMs,
                  ...(contentFingerprint ? { contentFingerprint } : {}),
                },
              })
            }
            const allPages: string[] = []
            for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
              throwIfStructuredTraversalAborted(signal)
              allPages.push(await fs.promises.readFile(path.join(pagesDir, `page-${pageNumber}.txt`), 'utf8'))
            }
            if (hasCharWindow) {
              const charStart = start ?? 0
              const requestedChars = charLength ?? DEFAULT_PDF_CHAR_WINDOW_LENGTH
              const window = readWorkspaceTextCharacterWindow(allPages, charStart, requestedChars)
              const hasMore = window.nextOffset !== null
              return Object.freeze({
                ok: true,
                toolName: 'file_read' as const,
                data: {
                  path: resolvedPath.displayPath,
                  format: 'pdf_text',
                  content: window.content,
                  windowed: true,
                  hostReadMode: 'window',
                  start: charStart,
                  offsetUnit: 'characters',
                  nextOffset: window.nextOffset,
                  hasMore,
                  truncated: hasMore,
                  nextRead: hasMore ? { path: requestedPath, format: 'pdf_text', start: window.nextOffset, length: requestedChars, source_version: sourceVersion } : null,
                  pageCount,
                  textLayerOnly: true,
                  textLayer,
                  guidance: projection.guidance,
                  sourceVersion,
                  sizeBytes: stats.size,
                  mtimeMs: stats.mtimeMs,
                  ...(contentFingerprint ? { contentFingerprint } : {}),
                },
              })
            }
            return Object.freeze({
              ok: true,
              toolName: 'file_read' as const,
              data: {
                path: resolvedPath.displayPath,
                format: 'pdf_text',
                content: allPages.join(''),
                hostReadMode: 'full',
                pageCount,
                hasMore: false,
                truncated: false,
                nextOffset: null,
                nextRead: null,
                textLayerOnly: true,
                textLayer,
                guidance: projection.guidance,
                sourceVersion,
                sizeBytes: stats.size,
                mtimeMs: stats.mtimeMs,
                ...(contentFingerprint ? { contentFingerprint } : {}),
              },
            })
          } finally {
            await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
          }
        }
        const binaryRejection = detectBinaryWorkspaceReadRejection(
          resolvedPath.absolutePath,
          header.subarray(0, headerBytes),
        )
        if (binaryRejection) {
          throw new Error(binaryRejection)
        }
        if (hasCharWindow) {
          throw new Error('Attachment format/start/cursor/length/entry require a session attachment address.')
        }
        if (hasWindow) {
          const selected = ranges ?? [{ offset: offset ?? 1, limit: hasColumns ? 1 : limit ?? STRUCTURED_FILE_READ_DEFAULT_WINDOW_LINES }]
          const columns = hasColumns ? { offset: columnOffset ?? 1, ...(columnLimit === null ? {} : { limit: columnLimit }) } : undefined
          const read = await readWorkspaceLineWindows(descriptor, selected, columns, signal)
          assertReadSourceVersion(expectedVersion, read.sourceVersion)
          const windows = read.windows.map((window, index) => {
            const range = selected[index]!
            const next = window.nextColumn ? { offset: range.offset, limit: 1, column_offset: window.nextColumn,
              ...(columnLimit === null ? {} : { column_limit: columnLimit }) }
              : window.nextStartLine ? { offset: window.nextStartLine, limit: range.limit } : undefined
            const { lines, ...coordinates } = window
            return { ...coordinates, ...(ranges ? range : { lines }),
              ...(next ? { nextRead: { path: requestedPath, ...next, source_version: read.sourceVersion } } : {}) }
          })
          return Object.freeze({ ok: true, toolName: 'file_read' as const, data: {
            path: resolvedPath.displayPath, windowed: true, hostReadMode: read.readMode, totalLines: read.totalLines,
            sourceVersion: read.sourceVersion, sizeBytes: stats.size, mtimeMs: stats.mtimeMs,
            ...(ranges ? { ranges: windows } : windows[0]),
            ...(includeFingerprint ? { contentFingerprint: read.sourceVersion } : {}),
          } })
        }
        const chunks: Buffer[] = []
        let byteLength = 0
        const chunkCapacity = stats.size > 0 && stats.size < CONTENT_FINGERPRINT_READ_BUFFER_BYTES
          ? stats.size
          : CONTENT_FINGERPRINT_READ_BUFFER_BYTES
        for (;;) {
          throwIfStructuredTraversalAborted(signal)
          const chunk = Buffer.allocUnsafe(chunkCapacity)
          const bytesRead = await new Promise<number>((resolve, reject) => {
            fs.read(descriptor, chunk, 0, chunk.length, byteLength, (err, count) => err ? reject(err) : resolve(count))
          })
          throwIfStructuredTraversalAborted(signal)
          if (bytesRead === 0) break
          chunks.push(chunk.subarray(0, bytesRead))
          byteLength += bytesRead
        }
        const bytes = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, byteLength)
        const text = readTextBuffer(bytes)
        const sourceVersion = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
        assertReadSourceVersion(expectedVersion, sourceVersion)
        const contentFingerprint = includeFingerprint ? sourceVersion : undefined
        return Object.freeze({
          ok: true,
          toolName: 'file_read' as const,
          data: {
            path: resolvedPath.displayPath,
            content: text.content,
            hostReadMode: 'full',
            sourceVersion,
            totalLines: text.content ? text.content.split('\n').length - (text.content.endsWith('\n') ? 1 : 0) : 0,
            sizeBytes: stats.size,
            mtimeMs: stats.mtimeMs,
            truncated: false,
            ...(contentFingerprint ? { contentFingerprint } : {}),
          },
        })
      },
    })
    // Publish only after the descriptor, path and permissions passed their final checks.
    throwIfStructuredTraversalAborted(signal)
    return result
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (allowMissing && (code === 'ENOENT' || code === 'ENOTDIR')) {
      return Object.freeze({
        ok: true,
        toolName: 'file_read' as const,
        data: {
          path: target.displayPath,
          missing: true,
        },
      })
    }
    throw error
  }
}

async function executeNotebookRead(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  options: MainOwnedWorkspaceCapabilityExecutionOptions | MainOwnedManualWorkspaceCapabilityExecutionOptions,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const args = request.args ?? {}
  if (Object.keys(args).some(key => args[key] != null && !['path', 'format', 'start', 'length', 'notebook_image', 'source_version'].includes(key))) {
    throw new Error('Notebook reads use start/length for cells or notebook_image for one image; line/attachment pagination does not apply.')
  }
  if (args.notebook_image != null && (args.start != null || args.length != null)) throw new Error('Notebook image reads do not use start or length.')
  const requestedPath = requirePath(args, 'file_read')
  const target = options.filesystemAuthority.resolvePathWithinToolExecutionContext(context, requestedPath, 'read')
  const pending: { image: MainOwnedWorkspaceImageSidecar | null } = { image: null }
  try {
    const data = await withCheckedHostReadableFileAsync({ context, target, read: async ({ descriptor, stats, resolvedPath }) => {
      assertNotAborted(options.signal)
      const bytes = await readPinnedBytes(descriptor)
      const sourceVersion = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
      assertReadSourceVersion(optionalStringArg(args as Record<string, unknown>, ['source_version']), sourceVersion)
      const document = parseNotebookFile(bytes)
      const metadata = { path: resolvedPath.displayPath, sourceVersion, sizeBytes: stats.size, mtimeMs: stats.mtimeMs, hostReadMode: 'partial' }
      if (args.notebook_image == null) {
        return { ...metadata, ...readNotebookCells(document, args, { path: requestedPath, source_version: sourceVersion }) }
      }
      if (!options.createProviderImageSidecar || !options.onProviderMediaReady || !options.providerImageMaxBytes) throw new Error('provider_image_sidecar_sink_unavailable')
      const image = readNotebookImage(document, args.notebook_image)
      if (image.bytes.length > options.providerImageMaxBytes) throw new Error('provider_image_size_invalid')
      await options.authorizeImageRead?.(requestedPath, image.bytes, () => withCheckedHostReadableFileAsync({
        context, target, read: async current => readNotebookImage(parseNotebookFile(await readPinnedBytes(current.descriptor)), args.notebook_image).bytes,
      }))
      pending.image = await options.createProviderImageSidecar(image.bytes)
      if (pending.image.mediaType !== image.mimeType) throw new Error('Notebook image MIME type does not match its encoded bytes.')
      return { ...metadata, format: 'notebook', imageAvailable: true, mediaType: pending.image.mediaType, width: pending.image.width, height: pending.image.height }
    } })
    assertNotAborted(options.signal)
    if (pending.image) { options.onProviderMediaReady!(pending.image); pending.image = null }
    return { ok: true, toolName: 'file_read', data }
  } finally { pending.image?.dispose() }
}

interface ParsedViewImageCropInput {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly unit: 'normalized' | 'px'
}

function parseViewImageDetailArg(args: Readonly<Record<string, unknown>>): RuntimePromptImageDetail | undefined {
  const raw = args.detail
  if (raw === undefined) return undefined
  if (raw === 'auto' || raw === 'low' || raw === 'high' || raw === 'original') {
    return raw
  }
  throw new Error('view_image.detail must be one of "auto", "low", "high", or "original".')
}

function parseViewImageCropArg(args: Readonly<Record<string, unknown>>): ParsedViewImageCropInput | null {
  const raw = args.crop
  if (raw === undefined) return null
  if (!isRecord(raw)) {
    throw new Error('view_image.crop must be an object with { x, y, width, height, unit }.')
  }
  const { x, y, width, height, unit } = raw
  if (
    typeof x !== 'number'
    || !Number.isFinite(x)
    || x < 0
    || typeof y !== 'number'
    || !Number.isFinite(y)
    || y < 0
    || typeof width !== 'number'
    || !Number.isFinite(width)
    || width <= 0
    || typeof height !== 'number'
    || !Number.isFinite(height)
    || height <= 0
  ) {
    throw new Error('view_image.crop coordinates must have x >= 0, y >= 0, width > 0, and height > 0.')
  }
  if (unit !== 'normalized' && unit !== 'px') {
    throw new Error('view_image.crop.unit must be "normalized" (0..1000) or "px".')
  }
  if (unit === 'normalized' && (x >= 1000 || y >= 1000)) {
    throw new Error('view_image.crop normalized x and y must be within 0..999.')
  }
  return { x, y, width, height, unit }
}

async function executeViewImage(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  options: MainOwnedWorkspaceCapabilityExecutionOptions | MainOwnedManualWorkspaceCapabilityExecutionOptions,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const sink = options.onProviderMediaReady
  const createSidecar = options.createProviderImageSidecar
  const maxBytes = options.providerImageMaxBytes
  if (!sink || !createSidecar || !maxBytes) {
    throw new Error('provider_image_sidecar_sink_unavailable')
  }
  const authority = options.filesystemAuthority
  const rawArgs = isRecord(request.args) ? request.args : {}
  const requestedPath = requirePath(rawArgs, 'view_image')
  const requestedDetail = parseViewImageDetailArg(rawArgs)
  const requestedCrop = parseViewImageCropArg(rawArgs)
  const pendingSidecar: { current: MainOwnedWorkspaceImageSidecar | null } = { current: null }
  const processViewImageBytes = async (rawBytes: Buffer, displayPath: string) => {
    assertNotAborted(options.signal)
    if (rawBytes.byteLength <= 0 || rawBytes.byteLength > maxBytes) {
      rawBytes.fill(0)
      throw new Error('provider_image_size_invalid')
    }
    if (!requestedCrop) {
      pendingSidecar.current = requestedDetail !== undefined
        ? await createSidecar(rawBytes, requestedDetail)
        : await createSidecar(rawBytes)
      return {
        path: displayPath,
        mediaType: pendingSidecar.current.mediaType,
        byteLength: pendingSidecar.current.byteLength,
        width: pendingSidecar.current.width,
        height: pendingSidecar.current.height,
        ...(requestedDetail ? { detail: requestedDetail } : {}),
        imageAvailable: true as const,
      }
    }

    const effectiveSignal = options.signal ?? new AbortController().signal
    const sharpMeta = await readImageSharpMetadata(rawBytes, effectiveSignal)
    const rotated = sharpMeta.orientation !== undefined && sharpMeta.orientation >= 5 && sharpMeta.orientation <= 8
    const rawWidth = sharpMeta.width ?? 0
    const rawHeight = sharpMeta.height ?? 0
    const sourceWidth = rotated ? rawHeight : rawWidth
    const sourceHeight = rotated ? rawWidth : rawHeight
    if (!(sourceWidth > 0 && sourceHeight > 0)) {
      rawBytes.fill(0)
      throw new Error('provider_image_dimensions_invalid')
    }
    if (requestedCrop.unit === 'px' && (requestedCrop.x >= sourceWidth || requestedCrop.y >= sourceHeight)) {
      rawBytes.fill(0)
      throw new Error('view_image_crop_out_of_bounds')
    }
    const left = requestedCrop.unit === 'normalized'
      ? Math.min(sourceWidth - 1, Math.max(0, Math.floor((requestedCrop.x / 1000) * sourceWidth)))
      : Math.min(sourceWidth - 1, Math.max(0, Math.floor(requestedCrop.x)))
    const top = requestedCrop.unit === 'normalized'
      ? Math.min(sourceHeight - 1, Math.max(0, Math.floor((requestedCrop.y / 1000) * sourceHeight)))
      : Math.min(sourceHeight - 1, Math.max(0, Math.floor(requestedCrop.y)))
    const width = requestedCrop.unit === 'normalized'
      ? Math.max(1, Math.min(sourceWidth - left, Math.round((requestedCrop.width / 1000) * sourceWidth)))
      : Math.max(1, Math.min(sourceWidth - left, Math.round(requestedCrop.width)))
    const height = requestedCrop.unit === 'normalized'
      ? Math.max(1, Math.min(sourceHeight - top, Math.round((requestedCrop.height / 1000) * sourceHeight)))
      : Math.max(1, Math.min(sourceHeight - top, Math.round(requestedCrop.height)))

    let croppedBytes: Buffer
    try {
      croppedBytes = await transformImageWithSharp(
        {
          buffer: rawBytes,
          autoOrient: true,
          extract: { left, top, width, height },
          format: { kind: 'png', compressionLevel: 6 },
        },
        effectiveSignal,
      )
    } finally {
      rawBytes.fill(0)
    }
    const effectiveDetail: RuntimePromptImageDetail = requestedDetail === 'low' ? 'low' : 'original'
    pendingSidecar.current = await createSidecar(croppedBytes, effectiveDetail)
    return {
      path: displayPath,
      mediaType: pendingSidecar.current.mediaType,
      byteLength: pendingSidecar.current.byteLength,
      width: pendingSidecar.current.width,
      height: pendingSidecar.current.height,
      sourceWidth,
      sourceHeight,
      crop: { x: left, y: top, width, height, unit: 'px' as const },
      detail: effectiveDetail,
      imageAvailable: true as const,
    }
  }

  if (isChatAttachmentReadAddress(requestedPath)) {
    const sessionId = context.sessionId ?? request.sessionId
    if (!sessionId) throw new Error('view_image_session_attachment_unavailable')
    try {
      const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
      const bytes = await readSessionViewImageBytes(sessionId, requestedPath)
      assertNotAborted(options.signal)
      if (getMainSessionRuntimeAuthorityGeneration(sessionId) !== generation) {
        throw new Error('Attachment session authority has been revoked.')
      }
      await options.authorizeImageRead?.(requestedPath, Buffer.from(bytes),
        async () => Buffer.from(await readSessionViewImageBytes(sessionId, requestedPath)))
      const metadata = await processViewImageBytes(Buffer.from(bytes), requestedPath)
      assertNotAborted(options.signal)
      if (getMainSessionRuntimeAuthorityGeneration(sessionId) !== generation) {
        throw new Error('Attachment session authority has been revoked.')
      }
      if (!pendingSidecar.current) throw new Error('provider_image_sidecar_unavailable')
      sink(pendingSidecar.current)
      pendingSidecar.current = null
      return Object.freeze({ ok: true, toolName: 'view_image', data: metadata })
    } finally {
      pendingSidecar.current?.dispose()
    }
  }

  let activeContext = context
  let managedLease: ReturnType<typeof tryIssueManagedGeneratedImageReadLease> = null
  let target: ResolvedToolExecutionPath
  try {
    target = authority.resolvePathWithinToolExecutionContext(
      context,
      requestedPath,
      'read',
    )
    if (!fs.existsSync(target.absolutePath)) {
      const fallback = tryIssueManagedGeneratedImageReadLease({
        requestedPath,
        sessionId: context.sessionId,
      })
      if (fallback) {
        managedLease = fallback
        activeContext = fallback.context
        target = fallback.target
      }
    }
  } catch (resolveError) {
    const fallback = tryIssueManagedGeneratedImageReadLease({
      requestedPath,
      sessionId: context.sessionId,
    })
    if (!fallback) {
      throw resolveError
    }
    managedLease = fallback
    activeContext = fallback.context
    target = fallback.target
  }
  try {
    const metadata = await withCheckedHostReadableFileAsync({
      context: activeContext,
      target,
      read: async ({ descriptor, stats, resolvedPath }) => {
        assertNotAborted(options.signal)
        if (!stats.isFile() || stats.size <= 0 || stats.size > maxBytes) {
          throw new Error('provider_image_size_invalid')
        }
        const rawBytes = await readPinnedBytes(descriptor)
        await options.authorizeImageRead?.(requestedPath, rawBytes, () => withCheckedHostReadableFileAsync({
          context: activeContext, target, read: current => readPinnedBytes(current.descriptor),
        }))
        return await processViewImageBytes(rawBytes, resolvedPath.displayPath)
      },
    })
    assertNotAborted(options.signal)
    if (!pendingSidecar.current) throw new Error('provider_image_sidecar_unavailable')
    sink(pendingSidecar.current)
    pendingSidecar.current = null
    return Object.freeze({ ok: true, toolName: 'view_image', data: metadata })
  } finally {
    pendingSidecar.current?.dispose()
    managedLease?.release()
  }
}

function isMockedFunction(fn: unknown): boolean {
  return typeof fn === 'function' && ('mock' in fn || '_isMockFunction' in fn)
}

function resolveWorkerReadAuthorityIfEligible(
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
): HbsWorkerReadAuthoritySnapshot | null {
  if (
    authority.resolvePathWithinToolExecutionContext !== hostResolvePathWithinToolExecutionContext
    || authority.captureHostReadablePathIdentity !== hostCaptureHostReadablePathIdentity
    || isMockedFunction(fs.openSync)
    || isMockedFunction(fs.lstatSync)
    || isMockedFunction(fs.promises.readdir)
    || isMockedFunction(searchProcessModule.runBoundedStructuredSearchProcess)
    || isMockedFunction(grepContentBatchModule.captureGrepContentBatch)
  ) {
    return null
  }
  return snapshotHbsContextWorkerReadAuthority(context)
}

async function executeListOrGlob(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  signal?: AbortSignal,
  access?: ReturnType<typeof beginWorkspaceSearchAccess>,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const checkpoint = traversalCheckpoint(signal)
  await checkpoint()
  const args = request.args ?? {}
  const toolName = request.capability.name === 'list_files' ? 'list_files' : 'glob_files'
  if (args.cursor != null) {
    if (!access) throw new Error(`${toolName === 'list_files' ? 'list' : 'glob'}_snapshot_unavailable`)
    return { ok: true, toolName, data: await access.page(args, context, authority, checkpoint) }
  }
  const requestedPath = optionalRawStringArg(args as Record<string, unknown>, ['path']) || '.'
  const target = authority.resolvePathWithinToolExecutionContext(
    context,
    requestedPath,
    'read',
  )
  const targetIdentity = captureReadableIdentity(context, authority, target, ['directory'])
  const skipped: SkippedTraversalEntry[] = []
  const workerAuthority = resolveWorkerReadAuthorityIfEligible(context, authority)
  if (request.capability.name === 'list_files') {
    if (!access) throw new Error('list_snapshot_unavailable')
    const maxEntries = toPositiveInt(
      (args as Record<string, unknown>).maxEntries,
      MAX_STRUCTURED_LIST_ENTRIES,
      MAX_STRUCTURED_LIST_ENTRIES,
    )
    const recursive = (args as Record<string, unknown>).recursive === true
    if (workerAuthority) {
      const workerResult = await runWorkspaceTraversalInWorkerPool(
        {
          kind: 'list',
          authority: workerAuthority,
          target,
          targetIdentity,
          recursive,
        },
        { signal },
      )
      if (workerResult.kind !== 'list') throw new Error('workspace_traversal_worker_result_mismatch')
      throwIfStructuredTraversalAborted(signal)
      assertSamePathIdentity(
        targetIdentity,
        captureReadableIdentity(context, authority, target, ['directory']),
        target.absolutePath,
      )
      return Object.freeze({
        ok: true,
        toolName: 'list_files',
        data: await access.firstListPage({
          tool: 'list',
          rows: workerResult.rows,
          path: target.displayPath,
          requestedPath,
          recursive,
          visitedEntries: workerResult.visitedEntries,
          skipped: workerResult.skipped,
        }, maxEntries, context, authority, checkpoint),
      })
    }
    const rows: SearchEntry[] = []
    const explicitListIgnoredTarget = globExplicitlyTargetsIgnoredPath(target.relativePath, '')
    let visitedEntries = 0
    const walk = async (
      directoryTarget: ResolvedToolExecutionPath,
      directoryIdentity: MainOwnedWorkspacePathIdentity,
      parent?: SearchDirectory,
    ): Promise<void> => {
      const enterPause = checkpoint()
      if (enterPause) await enterPause
      const names = await readStableDirectoryEntries(
        context,
        authority,
        directoryTarget,
        directoryIdentity,
        parent ? skipped : undefined,
      )
      if (!names) return
      const directory: SearchDirectory = { path: directoryTarget.absolutePath, key: searchObjectKey(directoryIdentity), parent }
      for (const entry of names) {
        const name = typeof entry === 'string' ? entry : entry.name
        const entryPause = checkpoint()
        if (entryPause) await entryPause
        visitedEntries += 1
        if (!explicitListIgnoredTarget && DEFAULT_GLOB_IGNORED_SEGMENTS.has(name.toLocaleLowerCase())) continue
        const child = resolveReadableChild(context, authority, directoryTarget, directoryIdentity, entry, skipped)
        if (!child) continue
        if (isAbsolutePathExcludedByDocumentPolicy(
          OPEN_DOCUMENT_PROJECTION,
          context.workspaceRoot as string,
          child.target.absolutePath,
        )) continue
        const displayPath = formatStructuredReadPath(
          context.workspaceRoot as string,
          child.target.absolutePath,
          false,
        )
        rows.push({ path: displayPath, kind: child.identity.kind, key: searchObjectKey(child.identity), parent: directory })
        if (recursive && child.identity.kind === 'directory') {
          await walk(child.target, child.identity, directory)
        }
      }
      assertSamePathIdentity(
        directoryIdentity,
        captureReadableIdentity(context, authority, directoryTarget, ['directory']),
        directoryTarget.absolutePath,
      )
    }
    const disableListTraversalWindow = enableHbsTurnFilesystemTraversalWindow(context, TRAVERSAL_EVENT_LOOP_SLICE_MS)
    try {
      await walk(target, targetIdentity)
    } finally {
      disableListTraversalWindow()
    }
    assertSamePathIdentity(
      targetIdentity,
      captureReadableIdentity(context, authority, target, ['directory']),
      target.absolutePath,
    )
    throwIfStructuredTraversalAborted(signal)
    return Object.freeze({
      ok: true,
      toolName: 'list_files',
      data: await access.firstListPage({ tool: 'list', rows, path: target.displayPath, requestedPath,
        recursive, visitedEntries, skipped }, maxEntries, context, authority, checkpoint),
    })
  }
  const pattern = compatibleStringArg(args as Record<string, unknown>, 'pattern', [])
  if (!pattern) throw new Error('glob_files requires args.pattern')
  const maxResults = Math.min(
    compatibleIntegerArg(args as Record<string, unknown>, {
      canonicalKey: 'max_results', legacyKeys: [], minimum: 1,
      maximum: MAX_STRUCTURED_GLOB_RESULTS,
    }) ?? 200,
    MAX_STRUCTURED_GLOB_RESULTS,
  )
  if (args.preview != null && args.preview !== 'recent' && args.preview !== 'by_directory') throw new TypeError('glob preview must be recent or by_directory')
  const byDirectory = args.preview === 'by_directory'
  if (workerAuthority) {
    const workerResult = await runWorkspaceTraversalInWorkerPool(
      {
        kind: 'glob',
        authority: workerAuthority,
        target,
        targetIdentity,
        args: { ...(args as Record<string, unknown>) },
      },
      { signal },
    )
    if (workerResult.kind !== 'glob') throw new Error('workspace_traversal_worker_result_mismatch')
    throwIfStructuredTraversalAborted(signal)
    assertSamePathIdentity(
      targetIdentity,
      captureReadableIdentity(context, authority, target, ['directory']),
      target.absolutePath,
    )
    access?.assertCurrent()
    const { sorted, preview, skipped: workerSkipped, visitedEntries, budgetExhausted } = workerResult
    const scan = {
      matchCount: sorted.length,
      scanLimited: budgetExhausted,
      skippedCount: workerSkipped.length,
      visitedEntries,
    }
    const safeRoot = readSafeGlobResultPath(target.displayPath)
    const needsSnapshot = access && safeRoot && (sorted.length > maxResults || globHistoryNeedsReadback(sorted))
    const retained = needsSnapshot
      ? sorted.filter((row) => {
          const name = readSafeGlobResultPath(row.path)
          return name && isGlobResultPathWithinRoot(safeRoot, name)
        })
      : undefined
    const fullList = retained?.length && access
      ? access.retainGlob({ tool: 'glob', ...scan, rows: retained, requestedPath, path: target.displayPath, pattern }, maxResults)
      : undefined
    const disclosureLimited = retained !== undefined && retained.length !== sorted.length
    const result = {
      ...(preview ? { preview: 'by_directory', observedTopLevelCount: preview.observedTopLevelCount, shownTopLevelCount: preview.shownTopLevelCount } : {}),
      ...scan,
      ...(access ? { scanComplete: !budgetExhausted && workerSkipped.length === 0 } : {}),
      ...(fullList ? { fullList } : retained?.length ? { fullListUnavailable: true } : {}),
      ...(disclosureLimited ? { retainedMatchCount: retained.length } : {}),
      truncated: budgetExhausted || sorted.length > maxResults || workerSkipped.length > 0 || disclosureLimited,
      complete: !budgetExhausted && sorted.length <= maxResults && workerSkipped.length === 0 && !disclosureLimited,
      ...(workerSkipped.length ? { skipped: workerSkipped } : {}),
      matches: (preview?.matches ?? sorted.slice(0, maxResults)).map(workspaceGlobMatch),
    }
    return Object.freeze({
      ok: true,
      toolName: 'glob_files',
      data: { pattern, path: target.displayPath, ...result },
    })
  }
  const matcher = globPatternToRegExp(pattern)
  const mayMatchDescendant = createGlobDescendantMatcher(pattern)
  const explicitIgnoredTarget = globExplicitlyTargetsIgnoredPath(target.relativePath, pattern)
  const gitignoreCeiling = target.insideWorkspace && context.workspaceRoot
    ? path.resolve(context.workspaceRoot)
    : target.absolutePath
  const explicitGitignoreTargets = collectExplicitGitignoreTargets(gitignoreCeiling, target.absolutePath, pattern)
  const initialGitignore = loadAncestorGitignoreStack(context, authority, gitignoreCeiling, target.absolutePath, signal)
  const budget = createStructuredTraversalBudget(signal, compatibleIntegerArg(args as Record<string, unknown>, { canonicalKey: 'timeout_ms', legacyKeys: [], minimum: 1 }) ?? undefined)
  const found: WorkspaceGlobRow[] = []
  const walk = async (
    directoryTarget: ResolvedToolExecutionPath,
    directoryIdentity: MainOwnedWorkspacePathIdentity,
    depth: number,
    parentGitignore: GitignoreRuleStack,
    parent?: SearchDirectory,
  ): Promise<void> => {
    const enterPause = checkpoint()
    if (enterPause) await enterPause
    if (budget.exhausted) return
    throwIfStructuredTraversalAborted(signal)
    const names = await readStableDirectoryEntries(
      context,
      authority,
      directoryTarget,
      directoryIdentity,
      depth > 0 ? skipped : undefined,
    )
    if (!names) return
    const gitignore = extendGitignoreStackFromEntries(
      parentGitignore,
      context,
      authority,
      directoryTarget.absolutePath,
      names,
      signal,
    )
    const directory: SearchDirectory = { path: directoryTarget.absolutePath, key: searchObjectKey(directoryIdentity), parent }
    const directories: Array<{ target: ResolvedToolExecutionPath; identity: MainOwnedWorkspacePathIdentity }> = []
    for (const entry of names) {
      const name = typeof entry === 'string' ? entry : entry.name
      const entryPause = checkpoint()
      if (entryPause) await entryPause
      if (!consumeStructuredTraversalEntry(budget, depth)) break
      const candidatePath = path.join(directoryTarget.absolutePath, name)
      const candidateRelative = normalizeGlobPath(formatStructuredReadPath(context.workspaceRoot as string, candidatePath, false))
      if (shouldSkipDefaultGlobPath(candidateRelative, explicitIgnoredTarget)) continue
      const entryKind = typeof entry !== 'string'
        ? (entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : null)
        : null
      if (entryKind && !explicitIgnoredTarget && shouldSkipGitignoreCandidate({
        stack: gitignore,
        ceilingPath: gitignoreCeiling,
        candidateAbsolutePath: candidatePath,
        candidateKind: entryKind,
        explicitTargets: explicitGitignoreTargets,
      })) continue
      if (typeof entry !== 'string' && !entry.isSymbolicLink()) {
        const candidateRelativeToSearchRoot = normalizeGlobPath(path.relative(target.absolutePath, candidatePath))
        if (entry.isFile() && !matcher.test(candidateRelativeToSearchRoot) && !matcher.test(candidateRelative)) continue
        if (entry.isDirectory()
          && !matcher.test(candidateRelativeToSearchRoot) && !matcher.test(candidateRelative)
          && !mayMatchDescendant(candidateRelativeToSearchRoot) && !mayMatchDescendant(candidateRelative)) continue
      }
      const child = resolveReadableChild(context, authority, directoryTarget, directoryIdentity, entry, skipped)
      if (!child) continue
      const relativePath = formatStructuredReadPath(
        context.workspaceRoot as string,
        child.target.absolutePath,
        false,
      )
      if (isAbsolutePathExcludedByDocumentPolicy(
        OPEN_DOCUMENT_PROJECTION,
        context.workspaceRoot as string,
        child.target.absolutePath,
      ) || shouldSkipDefaultGlobPath(relativePath, explicitIgnoredTarget)
        || (!entryKind && !explicitIgnoredTarget && shouldSkipGitignoreCandidate({
          stack: gitignore,
          ceilingPath: gitignoreCeiling,
          candidateAbsolutePath: child.target.absolutePath,
          candidateKind: child.identity.kind,
          explicitTargets: explicitGitignoreTargets,
        }))) {
        continue
      }
      const relativeToSearchRoot = normalizeGlobPath(path.relative(
        target.absolutePath,
        child.target.absolutePath,
      ))
      const workspaceRelative = normalizeGlobPath(relativePath)
      const mtimeMs = Number(BigInt(child.identity.modifiedAtNs) / 1_000_000n)
      if (matcher.test(relativeToSearchRoot) || matcher.test(workspaceRelative)) {
        found.push({
          topLevel: byDirectory ? relativeToSearchRoot.split('/', 1)[0]! : '',
          path: workspaceRelative,
          basename: name,
          kind: child.identity.kind,
          ...(child.identity.kind === 'file'
            ? { sizeBytes: Number(child.identity.byteLength) }
            : {}),
          mtimeMs,
          parent: directory,
          key: searchObjectKey(child.identity),
        })
      }
      if (child.identity.kind === 'directory' && (mayMatchDescendant(relativeToSearchRoot) || mayMatchDescendant(workspaceRelative))) {
        directories.push(child)
      }
      if (budget.exhausted) break
    }
    // Complete this directory before a descendant can consume the scan budget.
    for (const child of directories) {
      if (budget.exhausted) break
      await walk(child.target, child.identity, depth + 1, gitignore, directory)
    }
    assertSamePathIdentity(
      directoryIdentity,
      captureReadableIdentity(context, authority, directoryTarget, ['directory']),
      directoryTarget.absolutePath,
    )
  }
  const disableGlobTraversalWindow = enableHbsTurnFilesystemTraversalWindow(context, TRAVERSAL_EVENT_LOOP_SLICE_MS)
  try {
    await walk(target, targetIdentity, 0, initialGitignore)
  } finally {
    disableGlobTraversalWindow()
  }
  assertSamePathIdentity(
    targetIdentity,
    captureReadableIdentity(context, authority, target, ['directory']),
    target.absolutePath,
  )
  throwIfStructuredTraversalAborted(signal)
  const sorted = found.sort((left, right) => (
    right.mtimeMs - left.mtimeMs || compareWorkspaceDisplayOrder(left.path, right.path)
  ))
  const preview = byDirectory ? previewGlobByDirectory(sorted, maxResults) : undefined
  access?.assertCurrent()
  const scan = { matchCount: sorted.length, scanLimited: budget.exhausted, skippedCount: skipped.length, visitedEntries: budget.visitedEntries }
  const safeRoot = readSafeGlobResultPath(target.displayPath)
  // History can crop a window the live tool delivered in full.
  const needsSnapshot = access && safeRoot && (sorted.length > maxResults || globHistoryNeedsReadback(sorted))
  const retained = needsSnapshot ? sorted.filter(row => {
    const name = readSafeGlobResultPath(row.path)
    return name && isGlobResultPathWithinRoot(safeRoot, name)
  }) : undefined
  const fullList = retained?.length && access
    ? access.retainGlob({ tool: 'glob', ...scan, rows: retained, requestedPath, path: target.displayPath, pattern }, maxResults) : undefined
  const disclosureLimited = retained !== undefined && retained.length !== sorted.length
  const result = {
    ...(preview ? { preview: 'by_directory', observedTopLevelCount: preview.observedTopLevelCount, shownTopLevelCount: preview.shownTopLevelCount } : {}),
    ...scan,
    ...(access ? { scanComplete: !budget.exhausted && skipped.length === 0 } : {}),
    ...(fullList ? { fullList } : retained?.length ? { fullListUnavailable: true } : {}),
    ...(disclosureLimited ? { retainedMatchCount: retained.length } : {}),
    truncated: budget.exhausted || sorted.length > maxResults || skipped.length > 0 || disclosureLimited,
    complete: !budget.exhausted && sorted.length <= maxResults && skipped.length === 0 && !disclosureLimited,
    ...(skipped.length ? { skipped } : {}),
    matches: (preview?.matches ?? sorted.slice(0, maxResults)).map(workspaceGlobMatch),
  }
  return Object.freeze({
    ok: true,
    toolName: 'glob_files',
    data: { pattern, path: target.displayPath, ...result },
  })
}

async function executeSearch(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  signal?: AbortSignal,
  onProgress?: (progress: WorkspaceSearchProgress) => void,
  access?: ReturnType<typeof beginWorkspaceSearchAccess>,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const startedAt = performance.now()
  let lastProgressAt = -Infinity, scannedFiles = 0, readBytes = 0
  const scanTimeout = new Error('search_files caller deadline reached')
  const checkpoint = traversalCheckpoint(signal)
  await checkpoint()
  const args = request.args ?? {}
  if (args.cursor != null) {
    if (!access) throw new Error('grep_snapshot_unavailable')
    return { ok: true, toolName: 'search_files', data: await access.page(args, context, authority, checkpoint) }
  }
  const pattern = compatibleStringArg(args as Record<string, unknown>, 'pattern', [])
  if (!pattern) throw new Error('search_files requires args.pattern')
  if (args.output_mode != null && args.output_mode !== 'content' && args.output_mode !== 'files_with_matches' && args.output_mode !== 'count') {
    throw new TypeError('search_files output_mode must be content, files_with_matches or count')
  }
  const counting = args.output_mode === 'count'
  if (args.count_unit != null && (!counting || args.count_unit !== 'lines' && args.count_unit !== 'matches')) {
    throw new TypeError('count_unit requires output_mode count and must be lines or matches')
  }
  const countUnit: 'lines' | 'matches' = args.count_unit === 'matches' ? 'matches' : 'lines'
  const multiline = compatibleBooleanArg(args as Record<string, unknown>, 'multiline', []) === true
  const filenamesOnly = args.output_mode === 'files_with_matches'
  const pageSize = strictIntegerArg(args, 'page_size', 1)
  if (pageSize !== null && !access) throw new Error('grep_snapshot_unavailable')
  const explicitContentPaging = pageSize !== null && !counting && !filenamesOnly
  const columnLimit = strictIntegerArg(args, 'column_limit', 1)
  if (columnLimit !== null && !explicitContentPaging) throw new Error('grep column_limit requires a content snapshot page')
  const captureContent = Boolean(access) && !counting && !filenamesOnly
  const retainSearchSources = pageSize !== null || captureContent
  const target = authority.resolvePathWithinToolExecutionContext(
    context,
    optionalRawStringArg(args as Record<string, unknown>, ['path']) || '.',
    'read',
  )
  const targetIdentity = captureReadableIdentity(context, authority, target, ['file', 'directory'])
  const searchRootAbsolutePath = targetIdentity.kind === 'file' ? path.dirname(target.absolutePath) : target.absolutePath
  const maxResults = compatibleIntegerArg(args as Record<string, unknown>, {
    canonicalKey: 'max_results', legacyKeys: [], minimum: 1,
  }) ?? (pageSize === null ? 100 : Infinity)
  const contextLines = compatibleIntegerArg(args as Record<string, unknown>, {
    canonicalKey: 'context_lines', legacyKeys: [], minimum: 0,
  }) ?? 0
  const workerAuthority = resolveWorkerReadAuthorityIfEligible(context, authority)
  if (workerAuthority) {
    const snapshotRoot = await createStructuredSearchInputDirectory()
    const content = captureContent ? access!.createGrepContent() : undefined
    const discardUnpublishedContent = () => content?.dispose()
    if (content) signal?.addEventListener('abort', discardUnpublishedContent, { once: true })
    try {
      const workerResult = await runWorkspaceTraversalInWorkerPool(
        {
          kind: 'search',
          authority: workerAuthority,
          target,
          targetIdentity,
          args: { ...(args as Record<string, unknown>) },
          snapshotRoot,
          hasSearchAccess: Boolean(access),
          reportProgressEvents: Boolean(onProgress),
        },
        { signal, onProgress },
      )
      if (workerResult.kind !== 'search') throw new Error('workspace_traversal_worker_result_mismatch')
      throwIfStructuredTraversalAborted(signal)
      assertSamePathIdentity(
        targetIdentity,
        captureReadableIdentity(context, authority, target, [targetIdentity.kind]),
        target.absolutePath,
      )
      access?.assertCurrent()
      if (content) {
        for (const item of workerResult.contentItems ?? []) {
          throwIfStructuredTraversalAborted(signal)
          if (item.kind === 'binary') {
            content.rows.push(item)
          } else {
            const body = Buffer.isBuffer(item.body)
              ? item.body
              : Buffer.from(item.body.buffer, item.body.byteOffset, item.body.byteLength)
            await content.append({ ...item, body })
          }
        }
        await content.seal()
      }
      await retireStructuredSearchInputDirectory(snapshotRoot)
      throwIfStructuredTraversalAborted(signal)
      const autoPageSize = pageSize === null && content?.shouldAutoPage(args.max_results !== undefined)
        ? DEFAULT_GREP_AUTO_PAGE_SIZE
        : null
      const effectivePageSize = pageSize ?? autoPageSize
      if (effectivePageSize !== null && access) {
        const capture = content
          ? { outputMode: 'content' as const, content, columnLimit: columnLimit ?? DEFAULT_GREP_PAGE_COLUMNS }
          : { outputMode: counting ? 'count' as const : 'files_with_matches' as const, rows: workerResult.retainedRows ?? [], countUnit }
        signal?.removeEventListener('abort', discardUnpublishedContent)
        const data = await access.firstGrepPage({
          ...capture,
          tool: 'grep',
          root: { path: target.absolutePath, key: searchObjectKey(targetIdentity), kind: targetIdentity.kind },
          path: target.displayPath,
          pattern,
          multiline,
          pageSize: effectivePageSize,
          skippedCount: workerResult.skipped.length,
          truncationReason: workerResult.truncationReason,
        }, context, authority, checkpoint)
        return { ok: true, toolName: 'search_files', data }
      }
      const workerMatches = [...workerResult.matches]
      let workerBinaryMatchCount = workerResult.binaryMatchCount
      if (content) {
        const inline = await content.materializeInlineMatches(signal)
        workerMatches.push(...inline.matches)
        workerBinaryMatchCount += inline.binaryMatchCount
        await discardUnpublishedContent()
      }
      return Object.freeze({
        ok: true,
        toolName: 'search_files',
        data: {
          pattern,
          path: target.displayPath,
          ...(multiline ? { multiline: true } : {}),
          ...(counting
            ? { outputMode: 'count', countUnit, counts: workerResult.counts, fileCount: workerResult.matchCount }
            : filenamesOnly
              ? { outputMode: 'files_with_matches', matches: workerMatches, fileCount: workerResult.matchCount }
              : { matches: workerMatches, matchCount: workerResult.matchCount }),
          binaryMatchCount: workerBinaryMatchCount,
          truncated: Boolean(workerResult.truncationReason),
          complete: !workerResult.truncationReason,
          skippedCount: workerResult.skipped.length,
          ...(workerResult.skipped.length ? { skipped: workerResult.skipped } : {}),
          ...(workerResult.truncationReason ? { truncationReason: workerResult.truncationReason } : {}),
        },
      })
    } catch (error) {
      await discardUnpublishedContent()
      await retireStructuredSearchInputDirectory(snapshotRoot).catch(() => undefined)
      throw error
    } finally {
      if (content) signal?.removeEventListener('abort', discardUnpublishedContent)
    }
  }
  const requestedGlob = optionalStringArg(args as Record<string, unknown>, ['glob'])
  const glob = requestedGlob && !normalizeGlobPath(requestedGlob).includes('/') ? `**/${requestedGlob}` : requestedGlob
  const globMatcher = glob ? globPatternToRegExp(glob) : null
  const mayMatchDescendant = glob ? createGlobDescendantMatcher(glob) : null
  const explicitIgnoredTarget = globExplicitlyTargetsIgnoredPath(target.relativePath, glob ?? '')
  const gitignoreCeiling = target.insideWorkspace && context.workspaceRoot
    ? path.resolve(context.workspaceRoot)
    : searchRootAbsolutePath
  const explicitGitignoreTargets = collectExplicitGitignoreTargets(
    gitignoreCeiling,
    target.absolutePath,
    requestedGlob ?? undefined,
  )
  const initialGitignore = targetIdentity.kind === 'directory'
    ? loadAncestorGitignoreStack(context, authority, gitignoreCeiling, searchRootAbsolutePath, signal)
    : new GitignoreRuleStack()
  const budget = createStructuredTraversalBudget(signal, compatibleIntegerArg(args as Record<string, unknown>, { canonicalKey: 'timeout_ms', legacyKeys: [], minimum: 1 }) ?? undefined)
  const snapshotRoot = await createStructuredSearchInputDirectory()
  const inputs = new StructuredSearchInputs(snapshotRoot)
  const privateRoot = process.platform === 'win32' ? path.dirname(snapshotRoot) : snapshotRoot
  // CreateProcessW needs room for the trailing separator and NUL in its
  // MAX_PATH current directory. Keep every file argument relative even for
  // a long profile path. Only explicitly admitted inputs are passed to rg.
  let rgCwd = snapshotRoot
  if (process.platform === 'win32') {
    while (rgCwd.length > 258 && path.dirname(rgCwd) !== rgCwd) rgCwd = path.dirname(rgCwd)
  }
  const inputPrefix = path.relative(rgCwd, snapshotRoot)
  const snapshotPaths: string[] = []
  let snapshotIndex = 0
  const snapshotMap = new Map<string, Readonly<{ absolutePath: string; binary: boolean; source?: WorkspaceGrepRow }>>()
  const normalizeSnapshotPath = (value: string) => {
    const resolved = path.resolve(rgCwd, value)
    return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
  }
  let snapshotBytes = 0, snapshotArgChars = 0
  let resolvedRipgrepExecutablePath: string | undefined
  const caseInsensitive = Boolean(compatibleBooleanArg(args as Record<string, unknown>, 'case_insensitive', []))
  const mayContainMatch = createRipgrepBufferPrefilter(pattern, caseInsensitive) ?? undefined
  const outputFlags = counting && !multiline ? [countUnit === 'lines' ? '--count' : '--count-matches', '--with-filename', '--null']
    : filenamesOnly ? ['--files-with-matches', '--null'] : ['--json']
  const baseArgv = ['--no-config', ...outputFlags, '--binary', '--color', 'never', '--sort', 'path']
  if (multiline) baseArgv.push('--multiline', '--multiline-dotall')
  if (caseInsensitive) baseArgv.push('--ignore-case')
  if (!filenamesOnly && !counting && contextLines > 0) baseArgv.push('--context', String(contextLines))
  const matches: string[] = []
  const skipped: SkippedTraversalEntry[] = []
  const counts: ReturnType<typeof parseStructuredRipgrepFileOutput>['counts'] = []
  const retainedRows: WorkspaceGrepRow[] | undefined = pageSize !== null && !explicitContentPaging ? [] : undefined
  const content = captureContent ? access!.createGrepContent() : undefined
  const safeRowRoot = retainSearchSources && !filenamesOnly ? readSafeGlobResultPath(target.displayPath) : undefined
  const canProjectPath = (displayPath: string) => Boolean(safeRowRoot && readSafeGlobResultPath(displayPath) && isGlobResultPathWithinRoot(safeRowRoot, displayPath))
  let disclosureLimited = false
  let matchCount = 0, binaryMatchCount = 0
  let searched = false
  let truncationReason: string | undefined
  const reportProgress = (phase: WorkspaceSearchProgress['phase'], force = false) => {
    const now = performance.now()
    if (!onProgress || signal?.aborted || !force && now - lastProgressAt < 200) return
    lastProgressAt = now
    onProgress({ kind: 'file_search', phase, visitedEntries: budget.visitedEntries, scannedFiles,
      readBytes, matchCount, elapsedMs: Math.max(0, Math.round(now - startedAt)) })
  }
  const searchBatch = async () => {
    if (truncationReason || searched && snapshotPaths.length === 0) return
    throwIfStructuredTraversalAborted(signal)
    reportProgress('searching', true)
    if (!resolvedRipgrepExecutablePath) {
      const executable = resolveRuntimeExecutable({ names: process.platform === 'win32' ? ['rg.exe', 'rg'] : ['rg'] })
      if (executable.status !== 'resolved') throw new Error(executable.reasonCode)
      resolvedRipgrepExecutablePath = executable.executablePath
    }
    // With no admitted files, validate the regex against empty stdin. A
    // partial input awaiting cleanup must never become an implicit rg target.
    const argv = [...baseArgv, '--', pattern, ...snapshotPaths.length ? snapshotPaths : ['-']]
    const remaining = Math.max(0, maxResults - matchCount)
    const contentBatch = content && grepContentBatchModule.captureGrepContentBatch(content, remaining, contextLines,
      name => snapshotMap.get(normalizeSnapshotPath(name))?.source, source => canProjectPath(source.displayPath))
    // rg --count counts matches in multiline mode. Its JSON file summary keeps
    // physical matched lines distinct, including multiple matches sharing a line.
    const multilineCounts: string[] = []
    const consumeCount = counting && multiline ? (record: string) => {
      const event: unknown = JSON.parse(record)
      if (!isRecord(event) || event.type !== 'end') return false
      if (!isRecord(event.data) || !isRecord(event.data.stats)) throw new Error('Invalid ripgrep file summary')
      const name = decodeRipgrepJsonText(event.data.path)
      const count = event.data.stats[countUnit === 'lines' ? 'matched_lines' : 'matches']
      if (!name || !Number.isSafeInteger(count) || Number(count) < 0) throw new Error('Invalid ripgrep multiline count')
      if (Number(count) > 0) multilineCounts.push(`${name}\0${String(count)}\n`)
      return multilineCounts.length > remaining
    } : undefined
    const result = await runBoundedStructuredSearchProcess({ executablePath: resolvedRipgrepExecutablePath, argv, cwd: rgCwd,
      maxResults: Math.max(1, maxResults - matchCount), countMode: counting ? 'lines' : filenamesOnly ? 'nul-paths' : 'rg-json-matches', signal,
      consumeRecord: consumeCount ?? contentBatch?.consumeRecord,
      ...(Number.isFinite(budget.deadlineAt) ? { timeoutMs: Math.max(0, budget.deadlineAt - Date.now()) } : {}) })
    if (contentBatch) {
      if (result.output) {
        for (const record of result.output.split(/\r?\n/u)) {
          if (record.trim()) await contentBatch.consumeRecord(record)
        }
      }
      matchCount += contentBatch.matchCount
      if (contentBatch.disclosureLimited) disclosureLimited = true
    } else {
      const parseInput = { output: consumeCount ? multilineCounts.join('') : result.output, workspaceRoot: context.workspaceRoot as string, observedRoot: rgCwd,
        maxResults: Math.max(1, maxResults - matchCount), projectAsAbsolute: false, policy: OPEN_DOCUMENT_PROJECTION,
        resolveObservedPath: (observedAbsolutePath: string) => snapshotMap.get(normalizeSnapshotPath(observedAbsolutePath)) ?? null }
      const parsed = filenamesOnly || counting ? parseStructuredRipgrepFileOutput(parseInput, counting,
        retainedRows && remaining > 0 ? (observed, displayPath, count) => {
          // The count projection discloses only paths it can represent under its observed root.
          if (safeRowRoot && !canProjectPath(displayPath)) {
            disclosureLimited = true
            return
          }
          retainedRows.push({ ...observed.source!, ...(counting && !observed.binary ? { count } : {}) })
        } : undefined) : await parseStructuredRipgrepJsonOutput(parseInput)
      const count = 'fileCount' in parsed ? parsed.fileCount : parsed.matchCount
      if (remaining === 0 && count > 0) truncationReason = 'result-limit'
      else {
        if (!retainedRows) {
          if (counting && 'counts' in parsed) counts.push(...parsed.counts)
          else matches.push(...parsed.matches)
        }
        matchCount += count
        binaryMatchCount += parsed.binaryMatchCount
      }
    }
    searched = true
    if (result.limited) truncationReason = result.truncationReason === 'timeout' ? 'scan_timeout' : result.truncationReason ?? 'result-limit'
    reportProgress('scanning', true)
    await inputs.clear()
    snapshotPaths.length = 0; snapshotMap.clear(); snapshotBytes = 0; snapshotArgChars = 0
  }
  const scan = async () => {
    const walk = async (
      searchTarget: ResolvedToolExecutionPath,
      searchIdentity: MainOwnedWorkspacePathIdentity,
      depth: number,
      parentGitignore: GitignoreRuleStack,
      parent?: SearchDirectory,
    ): Promise<void> => {
      const enterPause = checkpoint()
      if (enterPause) await enterPause
      if (budget.exhausted || truncationReason) return
      if (isPathEqualOrInside(privateRoot, searchTarget.absolutePath)) return
      // A directly selected file uses the same checked snapshot path without
      // enumerating its parent or applying directory traversal exclusions.
      const names = searchIdentity.kind === 'file'
        ? [path.basename(searchTarget.absolutePath)]
        : await readStableDirectoryEntries(context, authority, searchTarget, searchIdentity, depth > 0 ? skipped : undefined)
      if (!names) return
      const gitignore = searchIdentity.kind === 'directory'
        ? extendGitignoreStackFromEntries(parentGitignore, context, authority, searchTarget.absolutePath, names, signal)
        : parentGitignore
      const directory: SearchDirectory | undefined = retainSearchSources && searchIdentity.kind === 'directory'
        ? { path: searchTarget.absolutePath, key: searchObjectKey(searchIdentity), parent } : undefined
      for (const entry of names) {
        const name = typeof entry === 'string' ? entry : entry.name
        const entryPause = checkpoint()
        if (entryPause) await entryPause
        if (!consumeStructuredTraversalEntry(budget, depth)) break
        reportProgress('scanning')
        const candidatePath = searchIdentity.kind === 'file' ? searchTarget.absolutePath : path.join(searchTarget.absolutePath, name)
        if (isPathEqualOrInside(privateRoot, candidatePath)) continue
        const candidateRelative = normalizeGlobPath(formatStructuredReadPath(context.workspaceRoot as string, candidatePath, false))
        if (searchIdentity.kind === 'directory' && shouldSkipDefaultGlobPath(candidateRelative, explicitIgnoredTarget)) continue
        const entryKind = searchIdentity.kind === 'directory' && typeof entry !== 'string'
          ? (entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : null)
          : null
        if (entryKind && !explicitIgnoredTarget && shouldSkipGitignoreCandidate({
          stack: gitignore,
          ceilingPath: gitignoreCeiling,
          candidateAbsolutePath: candidatePath,
          candidateKind: entryKind,
          explicitTargets: explicitGitignoreTargets,
        })) continue
        if (searchIdentity.kind === 'directory' && typeof entry !== 'string' && !entry.isSymbolicLink()) {
          const candidateRelativeToSearchRoot = normalizeGlobPath(path.relative(searchRootAbsolutePath, candidatePath))
          if (entry.isFile() && globMatcher && !globMatcher.test(candidateRelativeToSearchRoot) && !globMatcher.test(candidateRelative)) continue
          if (entry.isDirectory() && mayMatchDescendant && !mayMatchDescendant(candidateRelativeToSearchRoot) && !mayMatchDescendant(candidateRelative)) continue
        }
        const child = searchIdentity.kind === 'file'
          ? { target: searchTarget, identity: searchIdentity }
          : resolveReadableChild(context, authority, searchTarget, searchIdentity, entry, skipped)
        if (!child) continue
        const workspaceRelative = normalizeGlobPath(formatStructuredReadPath(
          context.workspaceRoot as string,
          child.target.absolutePath,
          false,
        ))
        if (isAbsolutePathExcludedByDocumentPolicy(
          OPEN_DOCUMENT_PROJECTION,
          context.workspaceRoot as string,
          child.target.absolutePath,
        ) || (searchIdentity.kind === 'directory' && shouldSkipDefaultGlobPath(workspaceRelative, explicitIgnoredTarget))
          || (searchIdentity.kind === 'directory' && !entryKind && !explicitIgnoredTarget && shouldSkipGitignoreCandidate({
            stack: gitignore,
            ceilingPath: gitignoreCeiling,
            candidateAbsolutePath: child.target.absolutePath,
            candidateKind: child.identity.kind,
            explicitTargets: explicitGitignoreTargets,
          }))) {
          continue
        }
        const relativeToSearchRoot = normalizeGlobPath(path.relative(
          searchRootAbsolutePath,
          child.target.absolutePath,
        ))
        if (child.identity.kind === 'directory') {
          if (mayMatchDescendant && !mayMatchDescendant(relativeToSearchRoot) && !mayMatchDescendant(workspaceRelative)) {
            assertSamePathIdentity(
              child.identity,
              captureReadableIdentity(context, authority, child.target, ['directory']),
              child.target.absolutePath,
            )
            continue
          }
          await walk(child.target, child.identity, depth + 1, gitignore, directory)
          if (budget.exhausted || truncationReason) break
          continue
        }
        if (globMatcher && !globMatcher.test(relativeToSearchRoot) && !globMatcher.test(workspaceRelative)) {
          assertSamePathIdentity(
            child.identity,
            captureReadableIdentity(context, authority, child.target, ['file']),
            child.target.absolutePath,
          )
          continue
        }
        const byteLength = Number(child.identity.byteLength)
        if (!Number.isSafeInteger(byteLength)) throw new Error('structured_search_file_size_unrepresentable')
        const candidateName = `file-${(snapshotIndex++).toString().padStart(6, '0')}`
        let capturedName: string | null = candidateName
        let binary = false
        const preReadPause = checkpoint()
        if (preReadPause) await preReadPause
        try {
          await withCheckedHostReadableFileAsync({
            context,
            target: child.target,
            expectedIdentity: child.identity,
            read: async ({ descriptor }) => {
              const captured = await writeStructuredSearchSnapshot({
                descriptor,
                inputs,
                name: candidateName,
                signal,
                mayContainMatch,
                onRead: bytes => {
                  readBytes += bytes; reportProgress('scanning')
                  if (Date.now() >= budget.deadlineAt) throw scanTimeout
                },
              })
              capturedName = captured.name
              binary = captured.binary
            },
          })
        } catch (error) {
          // Source revalidation can also fail after the writer handed back a
          // complete input. A skipped source does not count toward the batch.
          if (capturedName && capturedName !== candidateName) {
            await inputs.discard(capturedName).catch(() => undefined)
          }
          await inputs.discard(candidateName).catch(() => undefined)
          if (error === scanTimeout) { budget.exhausted = true; truncationReason = 'scan_timeout'; break }
          // Only failure to read this source can be partial. Private snapshot
          // writes and process failures are infrastructure failures, not skips.
          if (searchIdentity.kind !== 'file' && error instanceof Error && 'path' in error
            && typeof error.path === 'string' && sameHostPath(error.path, child.target.absolutePath)
            && skipUnreadableTraversalEntry(error, context, authority, child.target, child.identity, child.target.absolutePath, skipped)) continue
          throw error
        }
        const postReadPause = checkpoint()
        if (postReadPause) await postReadPause
        scannedFiles++
        if (capturedName === null) continue
        const relativeInput = path.join(inputPrefix, capturedName)
        snapshotPaths.push(relativeInput)
        snapshotBytes += byteLength
        snapshotArgChars += relativeInput.length + 3
        snapshotMap.set(normalizeSnapshotPath(relativeInput), Object.freeze({
          absolutePath: child.target.absolutePath,
          binary,
          ...(retainSearchSources ? { source: { path: child.target.absolutePath, kind: 'file', binary, key: searchObjectKey(child.identity),
            parent: directory, displayPath: formatStructuredReadPath(context.workspaceRoot as string, child.target.absolutePath,
              captureContent && !target.insideWorkspace) } as const } : {}),
        }))
        // Keep the Windows command line bounded by batching, without dropping files.
        if (snapshotBytes >= STRUCTURED_SEARCH_BATCH_BYTES || snapshotPaths.length >= 512 || snapshotArgChars >= 16_000) await searchBatch()
        if (truncationReason) break
      }
      assertSamePathIdentity(
        searchIdentity,
        captureReadableIdentity(context, authority, searchTarget, [searchIdentity.kind]),
        searchTarget.absolutePath,
      )
    }
    const disableSearchTraversalWindow = enableHbsTurnFilesystemTraversalWindow(context, TRAVERSAL_EVENT_LOOP_SLICE_MS)
    try {
      await walk(target, targetIdentity, 0, initialGitignore)
    } finally {
      disableSearchTraversalWindow()
    }
    assertSamePathIdentity(
      targetIdentity,
      captureReadableIdentity(context, authority, target, [targetIdentity.kind]),
      target.absolutePath,
    )
    throwIfStructuredTraversalAborted(signal)

    // Validate even an empty search with the same ripgrep regex dialect.
    await searchBatch()
    if (budget.exhausted) truncationReason ??= 'scan_timeout'
  }
  const discardUnpublishedContent = () => content?.dispose()
  const finishInputs = async () => {
    try { reportProgress('cleanup', true) }
    finally { await inputs.close() }
  }
  if (content) signal?.addEventListener('abort', discardUnpublishedContent, { once: true })
  try {
    try {
      reportProgress('scanning', true)
      await scan()
      await content?.seal()
    } catch (error) {
      // A failed capture cannot publish. Release its quota and key before waiting on input cleanup.
      void discardUnpublishedContent()
      await finishInputs().catch(() => undefined)
      throw error
    }
    await finishInputs()
    truncationReason ??= skipped.length ? 'skipped_entries' : disclosureLimited ? 'disclosure_limited' : undefined
    const autoPageSize = pageSize === null && content?.shouldAutoPage(args.max_results !== undefined)
      ? DEFAULT_GREP_AUTO_PAGE_SIZE
      : null
    const effectivePageSize = pageSize ?? autoPageSize
    if (effectivePageSize !== null && access) {
      const capture = content
        ? { outputMode: 'content' as const, content, columnLimit: columnLimit ?? DEFAULT_GREP_PAGE_COLUMNS }
        : { outputMode: counting ? 'count' as const : 'files_with_matches' as const, rows: retainedRows!, countUnit }
      // firstGrepPage owns cancellation and disposal from here through publication.
      signal?.removeEventListener('abort', discardUnpublishedContent)
      const data = await access.firstGrepPage({ ...capture, tool: 'grep',
        root: { path: target.absolutePath, key: searchObjectKey(targetIdentity), kind: targetIdentity.kind },
        path: target.displayPath, pattern, multiline, pageSize: effectivePageSize, skippedCount: skipped.length, truncationReason,
      }, context, authority, checkpoint)
      return { ok: true, toolName: 'search_files', data }
    }
    if (content) {
      const inline = await content.materializeInlineMatches(signal)
      matches.push(...inline.matches)
      binaryMatchCount += inline.binaryMatchCount
      await discardUnpublishedContent()
    }
  } catch (error) {
    await discardUnpublishedContent()
    throw error
  } finally {
    if (content) signal?.removeEventListener('abort', discardUnpublishedContent)
  }
  return Object.freeze({
    ok: true, toolName: 'search_files',
    data: {
      pattern, path: target.displayPath, ...(multiline ? { multiline: true } : {}),
      ...(counting ? { outputMode: 'count', countUnit, counts, fileCount: matchCount }
        : filenamesOnly ? { outputMode: 'files_with_matches', matches, fileCount: matchCount } : { matches, matchCount }),
      binaryMatchCount, truncated: Boolean(truncationReason), complete: !truncationReason, skippedCount: skipped.length,
      ...(skipped.length ? { skipped } : {}), ...(truncationReason ? { truncationReason } : {}),
    },
  })
}

function validateFileWriteOrEditArguments(
  toolName: 'file_write' | 'file_edit',
  args: Readonly<Record<string, unknown>>,
): void {
  requirePath(args, toolName)
  const attachmentSource = args.source_attachment ?? undefined
  if (attachmentSource !== undefined && (toolName !== 'file_write' || typeof attachmentSource !== 'string' || args.content != null)) {
    throw new Error('保存附件工作副本时，只能使用 path 和 source_attachment，不能同时提供 content。')
  }
  if (toolName === 'file_write') {
    if (attachmentSource === undefined && optionalRawStringArg(args as Record<string, unknown>, ['content']) === undefined) {
      throw new Error('请提供 content 文本或 source_attachment 附件地址。')
    }
    return
  }
  const alternatives = ['edits', 'patch', 'notebook'].filter(key => args[key] != null)
  if (alternatives.length !== 1 || Object.keys(args).some(key => args[key] != null && !['path', ...alternatives].includes(key))) {
    throw new Error('file_edit requires exactly one of edits, patch or notebook')
  }
  if (args.patch != null && typeof args.patch !== 'string') {
    throw new Error('file_edit patch must be a string')
  }
  if (args.edits != null) {
    readFileEditOperations(args as Record<string, unknown>)
  }
}

async function executeWriteOrEdit(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  onFileMutationEffectCommitted?: MainOwnedWorkspaceFileMutationEffectCommittedCallback,
  signal?: AbortSignal,
  onFileMutationTargetStart?: () => void,
  protectMetadata = true,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const args = request.args ?? {}
  const toolName = request.capability.name as 'file_write' | 'file_edit'
  validateFileWriteOrEditArguments(toolName, args)
  const attachmentSource = args.source_attachment ?? undefined
  const target = authority.resolvePathWithinToolExecutionContext(
    context,
    requirePath(args, toolName),
    'write',
  )
  assertUserWriteTarget(target.relativePath, protectMetadata)
  let currentBytes: Buffer | undefined
  let currentText: ReturnType<typeof readTextBuffer> | undefined
  let expectedIdentity = null
  try {
    expectedIdentity = authority.captureHostAuthorizedPathIdentity({
      context,
      target,
      allowedKinds: ['file'],
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
  if (expectedIdentity) {
    if (args.create_only === true) throw new Error('file_write_destination_exists')
    const current = await withCheckedHostReadableFileAsync({
      context,
      target,
      expectedIdentity,
      read: async ({ descriptor }) => {
        const chunks: Buffer[] = []
        let byteLength = 0
        for (;;) {
          assertNotAborted(signal)
          const chunk = Buffer.allocUnsafe(CONTENT_FINGERPRINT_READ_BUFFER_BYTES)
          const bytesRead = await new Promise<number>((resolve, reject) => {
            fs.read(descriptor, chunk, 0, chunk.length, byteLength, (error, count) => error ? reject(error) : resolve(count))
          })
          assertNotAborted(signal)
          const retained = chunk.subarray(0, bytesRead)
          if (toolName === 'file_edit' && byteLength === 0 && isWorkspacePdf(target.absolutePath, retained)) {
            throw new Error('Cannot edit a PDF as plain text. Use a PDF editor to change this document.')
          }
          if (bytesRead === 0) break
          chunks.push(retained)
          byteLength += bytesRead
        }
        return Buffer.concat(chunks, byteLength)
      },
    })
    currentBytes = current
    if (attachmentSource === undefined) {
      currentText = readTextBuffer(currentBytes)
      if (!encodeText(currentText.content, currentText).equals(currentBytes)) {
        throw new Error('structured_workspace_text_encoding_not_lossless')
      }
    }
  }
  let nextContent: string | undefined
  let attachmentBytes: Buffer | undefined
  let editMetadata: Record<string, unknown> = {}
  if (typeof attachmentSource === 'string') {
    const generation = getMainSessionRuntimeAuthorityGeneration(context.sessionId)
    const original = await readSessionAttachmentBytes(context.sessionId!, attachmentSource)
    attachmentBytes = original.bytes
    assertNotAborted(signal)
    if (getMainSessionRuntimeAuthorityGeneration(context.sessionId) !== generation) throw new Error('Attachment session authority has been revoked.')
    editMetadata = { sourceAttachment: attachmentSource, originalPreserved: true, contentDigest: createWorkspaceFileContentHash(attachmentBytes) }
  } else if (toolName === 'file_write') {
    const content = optionalRawStringArg(args as Record<string, unknown>, ['content'])
    if (content === undefined) throw new Error('请提供 content 文本或 source_attachment 附件地址。')
    nextContent = content
  } else {
    if (!currentText) throw new Error('file_edit_target_missing')
    const alternatives = ['edits', 'patch', 'notebook'].filter(key => args[key] != null)
    if (alternatives.length !== 1 || Object.keys(args).some(key => args[key] != null && !['path', ...alternatives].includes(key))) throw new Error('file_edit requires exactly one of edits, patch or notebook')
    if (args.patch != null || args.notebook != null) {
      if (args.patch != null && typeof args.patch !== 'string') throw new Error('file_edit patch must be a string')
      if (typeof args.patch === 'string') {
        try {
          nextContent = applyTextPatch(currentText.content, args.patch)
        } catch (error) {
          if (error instanceof TextPatchMatchError) {
            const nearestMatch = error.details.targetText
              ? buildFileEditNearestMatchHint({
                  content: currentText.content,
                  oldText: error.details.targetText,
                  path: target.relativePath,
                })
              : null
            const hunkLabel = `hunk ${error.details.hunkIndex + 1}`
            const isAmbiguous = error.details.reason === 'hunk_ambiguous'
            throw createFileEditRecoveryError({
              code: isAmbiguous ? 'multiple_matches' : 'match_not_found',
              kind: isAmbiguous ? 'text_multiple_matches' : 'text_match_not_found',
              relativePath: target.relativePath,
              message: `${error.message} in ${target.relativePath}.`,
              modelInstruction: isAmbiguous
                ? `Do not retry unchanged. Include more surrounding context lines in ${hunkLabel} for ${target.relativePath} so the hunk identifies a unique location.`
                : nearestMatch
                  ? `Patch ${hunkLabel} did not match current lines in ${target.relativePath} (nearest window: lines ${nearestMatch.hint.startLine}-${nearestMatch.hint.endLine}). Read that line window and retry with exact current context lines. No edit was committed.`
                  : `${error.message} in ${target.relativePath}. Read the file to verify current lines and retry with updated context. No edit was committed.`,
              details: {
                editFormat: 'patch',
                hunkIndex: error.details.hunkIndex,
                matchCount: error.details.matchCount,
                ...(nearestMatch ? { nearestMatchHint: nearestMatch.hint } : {}),
              },
              ...(nearestMatch ? { suggestedTools: [nearestMatch.suggestedTool] } : {}),
            })
          }
          throw error
        }
      } else {
        nextContent = editNotebookFile(currentText.content, args.notebook)
      }
      editMetadata = { editFormat: args.patch != null ? 'patch' : 'notebook' }
    } else {
    const operations = readFileEditOperations(args as Record<string, unknown>)
    nextContent = currentText.content
    let matchCount = 0
    let replaced = 0
    const edits = []
    for (const operation of operations) {
      const applied = applyFileEditOperationToContent({
        content: nextContent,
        originalContent: currentText.content,
        operation,
        editCount: operations.length,
        relativePath: target.relativePath,
      })
      nextContent = applied.content
      matchCount += applied.matchCount
      replaced += applied.replaced
      edits.push({ index: operation.index, matchCount: applied.matchCount, replaced: applied.replaced })
    }
    editMetadata = { editCount: operations.length, matchCount, replaced, edits }
    }
  }
  if (nextContent !== undefined) nextContent = normalizeWorkspaceTextForWrite(nextContent)
  const encoded = attachmentBytes ?? encodeText(nextContent!, currentText)
  if (currentBytes?.equals(encoded)) throw new Error('no_change')
  const beforeByteLength = currentBytes?.byteLength
  assertNotAborted(signal)
  const result = await authority.writeHostAuthorizedFileAsync({
    context,
    target,
    expectedIdentity,
    content: encoded,
    onTargetStart: onFileMutationTargetStart,
  })
  try {
    if (onFileMutationEffectCommitted) {
      const contentDigest = createWorkspaceFileContentHash(encoded)
      await onFileMutationEffectCommitted(Object.freeze({
        contentDigest,
        evidenceCode: 'host_authorized_file_replace_committed',
        capability: toolName,
        created: result.created,
        byteLength: result.byteLength,
      }))
    }
    // A stop after commit must not erase the outcome. Verify only the exact
    // object just written, even if the turn can no longer authorize new work.
    const completionContext = issueMainToolReadExecutionContext(context, candidate => {
      if (!sameHostPath(candidate, target.absolutePath)) throw new Error('workspace_write_completion_target_mismatch')
    })
    const verified = await (async () => {
      try {
        return await withCheckedHostReadableFileAsync({
          context: completionContext, target, expectedIdentity: result.committedIdentity,
          read: async ({ descriptor, stats }) => ({ bytes: await readPinnedBytes(descriptor), stats }),
        })
      } finally { releaseMainWorkspaceToolExecutionContext(completionContext) }
    })()
    if (!verified.bytes.equals(encoded)) {
      throw new Error('structured_workspace_write_verification_failed')
    }
    return Object.freeze({
      ok: true,
      toolName,
      data: {
        path: target.relativePath,
        created: result.created,
        byteLength: result.byteLength,
        verified: true,
        ...editMetadata,
        writeSummary: createWorkspaceWriteSummary({
          toolName,
          operation: toolName,
          relativePath: target.relativePath,
          created: result.created,
          beforeByteLength,
          afterByteLength: result.byteLength,
          verified: true,
          ...(typeof editMetadata.replaced === 'number'
            ? { replaced: editMetadata.replaced, matchCount: editMetadata.matchCount as number }
            : {}),
        }),
        ...(nextContent !== undefined && (currentText || result.created) ? { frozenDiff: buildFrozenEditDiff(currentText?.content ?? '', nextContent) } : {}),
      },
    })
  } catch (error) {
    throw createHostAuthorizedFileMutationError({
      effectState: 'effect_may_have_occurred',
      evidenceCode: 'host_authorized_file_replace_committed',
      cause: error,
      fallbackReasonCode: 'structured_workspace_write_post_commit_observation_failed',
    })
  }
}

function renameDestination(
  toolName: 'file_move' | 'file_rename',
  args: Readonly<Record<string, unknown>>,
  sourcePath: string,
): string {
  if (toolName === 'file_move') {
    const destination = compatibleStringArg(
      args as Record<string, unknown>,
      'destination_path',
      ['destinationPath'],
    )
    if (!destination) throw new Error('file_move_destination_path_required')
    return destination
  }
  const newName = optionalStringArg(args as Record<string, unknown>, ['newName'])
  if (
    !newName
    || newName === '.'
    || newName === '..'
    || newName.includes('/')
    || newName.includes('\\')
  ) throw new Error('file_rename requires a safe args.newName')
  return path.join(path.dirname(sourcePath), newName)
}

async function executeMoveRenameOrDelete(
  request: RuntimeCapabilityExecutionRequest,
  context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority,
  allowDirectoryRelocation: boolean,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  const args = request.args ?? {}
  const toolName = request.capability.name as 'file_move' | 'file_rename' | 'file_delete'
  const source = authority.resolvePathWithinToolExecutionContext(
    context,
    requirePath(args, toolName),
    'write',
  )
  assertUserWriteTarget(source.relativePath)
  const identity = authority.captureHostAuthorizedPathIdentity({
    context,
    target: source,
    allowedKinds: toolName === 'file_delete' ? ['file'] : ['file', 'directory'],
  })
  if (toolName === 'file_delete') {
    await authority.trashHostAuthorizedPath({
      context,
      target: source,
      expectedIdentity: identity,
      trash: (absolutePath) => shell.trashItem(absolutePath),
    })
    return Object.freeze({
      ok: true,
      toolName,
      data: {
        path: source.relativePath,
        deleted: true,
        recoverable: true,
        deleteSummary: createWorkspaceDeleteSummary({
          relativePath: source.relativePath,
          kind: 'file',
          byteLength: Number(identity.byteLength),
          recoveryAvailable: true,
        }),
      },
    })
  }
  if (identity.kind === 'directory' && !allowDirectoryRelocation) {
    throw new Error('hbs_permission_profile_directory_relocation_unavailable')
  }
  const destination = authority.resolvePathWithinToolExecutionContext(
    context,
    renameDestination(toolName, args, source.relativePath),
    'write',
  )
  assertUserWriteTarget(destination.relativePath)
  if (sameHostPath(source.absolutePath, destination.absolutePath)) throw new Error('file_move_no_change')
  try {
    captureReadableIdentity(context, authority, destination, ['file', 'directory'])
    throw new Error('file_move_destination_exists')
  } catch (error) {
    if ((error as Error).message === 'file_move_destination_exists') throw error
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
  const committedIdentity = authority.renameHostAuthorizedPath({
    context,
    source,
    destination,
    expectedSourceIdentity: identity,
  })
  const destinationIdentity = captureReadableIdentity(
    context,
    authority,
    destination,
    [committedIdentity.kind],
  )
  assertSamePathIdentity(committedIdentity, destinationIdentity, destination.absolutePath)
  const summaryInput = {
    sourcePath: source.relativePath,
    destinationPath: destination.relativePath,
    kind: identity.kind === 'directory' ? 'folder' : 'file',
    ...(destinationIdentity.kind === 'file'
      ? { destinationByteLength: Number(destinationIdentity.byteLength) }
      : {}),
  }
  return Object.freeze({
    ok: true,
    toolName,
    data: {
      sourcePath: source.relativePath,
      destinationPath: destination.relativePath,
      moved: true,
      kind: summaryInput.kind,
      ...(toolName === 'file_rename'
        ? { renameSummary: createWorkspaceRenameSummary(summaryInput) }
        : { moveSummary: createWorkspaceMoveSummary(summaryInput) }),
    },
  })
}

async function executeAuthorizedWorkspaceCapability(
  request: RuntimeCapabilityExecutionRequest,
  options: MainOwnedWorkspaceCapabilityExecutionOptions | MainOwnedManualWorkspaceCapabilityExecutionOptions,
  access?: ReturnType<typeof beginWorkspaceSearchAccess>,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  assertNotAborted(options.signal)
  const context = options.executionContext
  const authority = options.filesystemAuthority
  switch (request.capability.name) {
    case 'deliver_artifact': {
      const args = request.args ?? {}
      try {
        return { ok: true, toolName: 'deliver_artifact', data: deliverArtifact({ args, context, authority, signal: options.signal }) }
      } catch (error) {
        if (typeof args.path !== 'string' || !isCurrentMainWorkspaceToolExecutionContext(context)) throw error
        const lease = tryIssueManagedGeneratedImageReadLease({ requestedPath: args.path, sessionId: context.sessionId })
          ?? tryIssueManagedGeneratedImageReadLease({ requestedPath: args.path, sessionId: context.sessionId, mediaDirectory: 'generated-videos' })
          ?? tryIssueManagedGeneratedImageReadLease({ requestedPath: args.path, sessionId: context.sessionId, mediaDirectory: 'generated-3d' })
        if (!lease) throw error
        try {
          const data = deliverArtifact({ args, context: lease.context, authority, signal: options.signal })
          return { ok: true, toolName: 'deliver_artifact', data }
        } finally { lease.release() }
      }
    }
    case 'media_read':
      return executeMediaRead(request, context, authority, options.signal, 'media_read')
    case 'extract_keyframes':
      return executeMediaRead(request, context, authority, options.signal, 'extract_keyframes')
    case 'file_read':
      return request.args?.format === 'notebook' || request.args?.notebook_image != null
        ? await executeNotebookRead(request, context, options)
        : await executeRead(request, context, authority, options.signal)
    case 'view_image':
      return await executeViewImage(request, context, options)
    case 'list_files':
    case 'glob_files':
      return await executeListOrGlob(request, context, authority, options.signal, access)
    case 'search_files':
      return await executeSearch(request, context, authority, options.signal, options.onSearchProgress, access)
    case 'file_write':
    case 'file_edit':
      return await executeWriteOrEdit(
        request,
        context,
        authority,
        'onFileMutationEffectCommitted' in options
          ? options.onFileMutationEffectCommitted
          : undefined,
        options.signal,
        'onFileMutationTargetStart' in options ? options.onFileMutationTargetStart : undefined,
        !('permissionState' in options),
      )
    case 'file_move':
    case 'file_rename':
    case 'file_delete':
      return await executeMoveRenameOrDelete(
        request,
        context,
        authority,
        !('permissionState' in options)
          || options.permissionState.permissionProfile.type === 'disabled',
      )
    default:
      throw new Error('structured_workspace_capability_unavailable')
  }
}

export async function executeMainOwnedWorkspaceCapability(
  request: RuntimeCapabilityExecutionRequest,
  options: MainOwnedWorkspaceCapabilityExecutionOptions,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  requireAuthority({ request, options })
  const search = request.capability.name === 'list_files'
    ? 'list'
    : request.capability.name === 'glob_files'
      ? 'glob'
      : request.capability.name === 'search_files'
        ? 'grep'
        : undefined
  const access = search ? beginWorkspaceSearchAccess(options.permissionState, search, request.args?.cursor, options.signal) : undefined
  const signal = access?.signal ?? options.signal
  let context = createHbsTurnFilesystemExecutionContext({ source: options.executionContext,
    permissionState: options.permissionState, write: MUTATING_TOOL_NAMES.has(request.capability.name as StructuredWorkspaceToolName), signal })
  try {
    let pathApproved = false
    const tool = request.capability.name
    if (tool === 'file_write' || tool === 'file_edit') {
      validateFileWriteOrEditArguments(tool, request.args ?? {})
      const target = options.filesystemAuthority.resolvePathWithinToolExecutionContext(context, requirePath(request.args ?? {}, tool), 'read')
      const decision = evaluateHbsTurnFilesystemPathAccess({ permissionState: options.permissionState, operation: 'write', canonicalPath: target.absolutePath })
      if (decision.decision === 'deny') {
        if ((options.permissionState.approvalPolicy !== 'on-request' && options.permissionState.approvalPolicy !== 'untrusted')
          || options.permissionState.grantPolicy !== 'baseline-and-on-request'
          || options.permissionState.granularApprovalPolicy?.granular.sandbox_approval === false) throw new Error(decision.reasonCode)
        const sessionWriteApproved = !target.insideWorkspace && isSessionExternalPathApproved({
          sessionId: options.permissionState.sessionId,
          canonicalPath: target.absolutePath,
          operation: 'write',
          platform: options.permissionState.platform,
        })
        if (!sessionWriteApproved) {
          const approval = currentSettingsApprovalHost()
          if (!approval) throw new Error(decision.reasonCode)
          const result = await approval.requestBuiltinTool({
            ...options,
            tool,
            capabilityId: request.capability.id,
            arguments: { ...request.args, path: target.absolutePath },
            ...(!target.insideWorkspace
              ? { sessionRemember: { kind: 'directory', directoryPath: path.dirname(target.absolutePath), access: 'write' } }
              : {}),
            model: request.model,
          })
          if (!result.approved) throw new Error(`builtin_tool_approval_${result.status}`)
        }
        releaseMainWorkspaceToolExecutionContext(context)
        context = createHbsTurnFilesystemExecutionContext({ source: options.executionContext, permissionState: options.permissionState,
          write: true, approvedWriteTargets: [target.absolutePath], signal: options.signal })
        pathApproved = true
      } else if (sameHostPath(
        target.absolutePath,
        resolveProjectMemoryStoragePath(options.permissionState.workspaceRoot)
          ?? path.join(options.permissionState.workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH),
      )) {
        // The exact memory file is already writable. Its first creation also
        // needs missing parents, scoped to this invocation; existing metadata
        // directories and unrelated files do not gain a write grant. Keep the
        // ordinary tool approval below even though this path check allowed it.
        releaseMainWorkspaceToolExecutionContext(context)
        context = createHbsTurnFilesystemExecutionContext({ source: options.executionContext, permissionState: options.permissionState,
          write: true, approvedWriteTargets: [target.absolutePath], signal: options.signal })
      }
    } else if (
      tool === 'file_read'
      || tool === 'media_read'
      || tool === 'extract_keyframes'
      || tool === 'view_image'
      || tool === 'list_files'
      || tool === 'glob_files'
      || tool === 'search_files'
    ) {
      const rawArgs = (request.args ?? {}) as Record<string, unknown>
      const isSnapshotContinuation = (tool === 'list_files' || tool === 'glob_files' || tool === 'search_files')
        && rawArgs.cursor != null
      if (!isSnapshotContinuation) {
        if (tool === 'search_files' && !compatibleStringArg(rawArgs, 'pattern', [])) {
          throw new Error('search_files requires args.pattern')
        }
        const requestedPath = tool === 'file_read' || tool === 'media_read' || tool === 'extract_keyframes' || tool === 'view_image'
          ? requirePath(rawArgs, tool)
          : (optionalRawStringArg(rawArgs, ['path']) || '.')
        const isAttachmentRead = tool === 'view_image' && isChatAttachmentReadAddress(requestedPath)
        if (!isAttachmentRead) {
          let target: ResolvedToolExecutionPath | null = null
          let isManagedGeneratedImage = false
          if (tool === 'view_image') {
            try {
              const candidate = options.filesystemAuthority.resolvePathWithinToolExecutionContext(context, requestedPath, 'read')
              if (!fs.existsSync(candidate.absolutePath)) {
                const fallback = tryIssueManagedGeneratedImageReadLease({ requestedPath, sessionId: context.sessionId })
                if (fallback) {
                  fallback.release()
                  isManagedGeneratedImage = true
                } else {
                  target = candidate
                }
              } else {
                target = candidate
              }
            } catch (resolveError) {
              const fallback = tryIssueManagedGeneratedImageReadLease({ requestedPath, sessionId: context.sessionId })
              if (!fallback) throw resolveError
              fallback.release()
              isManagedGeneratedImage = true
            }
          } else {
            target = options.filesystemAuthority.resolvePathWithinToolExecutionContext(context, requestedPath, 'read')
          }
          if (!isManagedGeneratedImage && target && !isTargetWithinTurnReadBaseline(options.permissionState, target.absolutePath)) {
            if (
              (options.permissionState.approvalPolicy !== 'on-request' && options.permissionState.approvalPolicy !== 'untrusted')
              || options.permissionState.grantPolicy !== 'baseline-and-on-request'
              || options.permissionState.granularApprovalPolicy?.granular.sandbox_approval === false
            ) {
              throw new Error('hbs_permission_outside_workspace_read_denied')
            }
            const approval = currentSettingsApprovalHost()
            if (approval) {
              const directoryPath = resolveExternalApprovalDirectory(
                target.absolutePath,
                tool === 'list_files' || tool === 'glob_files'
                  ? 'directory'
                  : tool === 'search_files'
                    ? 'auto'
                    : 'file',
              )
              const result = await approval.requestBuiltinTool({
                ...options,
                tool,
                capabilityId: request.capability.id,
                arguments: { ...rawArgs, path: target.absolutePath },
                sessionRemember: { kind: 'directory', directoryPath, access: 'read' },
                model: request.model,
              })
              if (!result.approved) throw new Error(`builtin_tool_approval_${result.status}`)
              pathApproved = true
            }
          }
        }
      }
    }
    if (!pathApproved) await approveBuiltinToolIfRequired(request, { ...options, signal })
    assertNotAborted(signal)
    return await executeAuthorizedWorkspaceCapability(request, {
      ...options,
      executionContext: context,
      signal,
    }, access)
  } catch (error) {
    if (access?.signal.aborted) access.assertCurrent()
    throw error
  } finally {
    releaseMainWorkspaceToolExecutionContext(context)
  }
}

/**
 * Separate user-click authority for the manual workbench. This route cannot be
 * used by Provider execution and never manufactures a Codex turn or baseline
 * grant.
 */
export async function executeMainOwnedManualWorkspaceCapability(
  request: RuntimeCapabilityExecutionRequest,
  options: MainOwnedManualWorkspaceCapabilityExecutionOptions,
): Promise<MainOwnedWorkspaceCapabilityExecutionResult> {
  requireManualWorkbenchAuthority({ request, options })
  if (request.capability.name === 'list_files') {
    const access = beginManualWorkspaceListAccess(options.executionContext, request.args?.cursor, options.signal)
    return await executeAuthorizedWorkspaceCapability(request, { ...options, signal: access.signal }, access)
  }
  return await executeAuthorizedWorkspaceCapability(request, options)
}
