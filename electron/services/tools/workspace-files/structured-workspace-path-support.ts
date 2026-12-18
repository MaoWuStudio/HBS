// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'
import path from 'path'
import {
  isRecord,
  withoutUndefined,
} from './structured-tool-arguments'
import {
  RecoveryPolicyError,
  createRuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import {
  NATIVE_RUNTIME_EXECUTOR_TOOL_NAMES_FOR_PROMPT,
  type StructuredWorkspaceDocumentProjection,
  type StructuredWorkspaceToolName,
  type WorkspaceWriteReadbackStatus,
} from './structured-workspace-file-contracts'

const zhCnDisplayCollator = new Intl.Collator('zh-CN')

export function compareWorkspaceDisplayOrder(left: string, right: string): number {
  return zhCnDisplayCollator.compare(left, right)
}

export function formatWorkspaceRelative(workspaceRoot: string, absolutePath: string) {
  const resolvedRoot = path.resolve(workspaceRoot)
  const resolvedTarget = path.resolve(absolutePath)
  if (!isPathEqualOrInside(resolvedRoot, resolvedTarget)) {
    return resolvedTarget.replace(/\\/g, '/')
  }
  return path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/') || '.'
}

export function formatStructuredReadPath(
  workspaceRoot: string,
  absolutePath: string,
  projectAsAbsolute: boolean,
) {
  return projectAsAbsolute
    ? path.resolve(absolutePath).replace(/\\/g, '/')
    : formatWorkspaceRelative(workspaceRoot, absolutePath)
}

export function workspaceRelativePathForDocumentPolicy(workspaceRoot: string, absolutePath: string) {
  const resolvedRoot = canonicalBoundaryPath(workspaceRoot)
  const resolvedTarget = canonicalBoundaryPath(absolutePath)
  return isPathEqualOrInside(resolvedRoot, resolvedTarget)
    ? path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/') || '.'
    : null
}

export function isAbsolutePathExcludedByDocumentPolicy(
  policy: StructuredWorkspaceDocumentProjection,
  workspaceRoot: string,
  absolutePath: string,
) {
  const workspaceRelativePath = workspaceRelativePathForDocumentPolicy(workspaceRoot, absolutePath)
  return workspaceRelativePath !== null
    && policy.isExcluded(workspaceRelativePath)
}

export function isDisplayPathExcludedByDocumentPolicy(
  policy: StructuredWorkspaceDocumentProjection,
  workspaceRoot: string,
  displayPath: string,
) {
  const absolutePath = path.isAbsolute(displayPath)
    ? displayPath
    : path.resolve(workspaceRoot, displayPath)
  return isAbsolutePathExcludedByDocumentPolicy(policy, workspaceRoot, absolutePath)
}

export function canonicalBoundaryPath(value: string) {
  const absolutePath = path.resolve(value)
  try {
    return fs.realpathSync.native(absolutePath)
  } catch {
    return absolutePath
  }
}

export function isPathEqualOrInside(parentPath: string, candidatePath: string) {
  const relative = path.relative(parentPath, candidatePath)
  return relative === '' || (
    Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

export function createWorkspaceWriteSummary(input: {
  toolName: Extract<StructuredWorkspaceToolName, 'file_write' | 'file_edit'>
  operation: string
  relativePath: string
  created?: boolean
  beforeByteLength?: number
  afterByteLength: number
  verified: boolean | 'metadata'
  readbackStatus?: WorkspaceWriteReadbackStatus
  replaced?: number
  matchCount?: number
  sourceWorkspaceFile?: string
  sourceByteLength?: number
}) {
  const readbackStatus = input.readbackStatus
    ?? (input.verified === true ? 'content_match' : 'metadata_only')
  const byteDelta = typeof input.beforeByteLength === 'number'
    ? input.afterByteLength - input.beforeByteLength
    : undefined
  return withoutUndefined({
    schemaVersion: '2026-06-12.workspace-write-readback.v1',
    toolName: input.toolName,
    operation: input.operation,
    workspaceFile: input.relativePath,
    effect: input.created ? 'created' : 'updated',
    readback: withoutUndefined({
      status: readbackStatus,
      verified: input.verified,
      byteLength: input.afterByteLength,
      contentMatchesExpected: readbackStatus === 'content_match' ? true : undefined,
    }),
    change: withoutUndefined({
      beforeByteLength: input.beforeByteLength,
      afterByteLength: input.afterByteLength,
      byteDelta,
      replaced: input.replaced,
      matchCount: input.matchCount,
    }),
    sourceFile: input.sourceWorkspaceFile
      ? withoutUndefined({
        workspaceFile: input.sourceWorkspaceFile,
        byteLength: input.sourceByteLength,
      })
      : undefined,
  })
}

export function createWorkspaceMoveSummary(input: {
  sourcePath: string
  destinationPath: string
  kind: string
  destinationByteLength?: number
  affectedPathCount?: number
}) {
  return withoutUndefined({
    schemaVersion: '2026-06-13.workspace-move-readback.v1',
    toolName: 'file_move',
    operation: 'file_move',
    sourceFile: input.sourcePath,
    destinationFile: input.destinationPath,
    effect: 'moved',
    kind: input.kind,
    readback: withoutUndefined({
      status: 'moved',
      verified: true,
      sourceExists: false,
      destinationExists: true,
      destinationByteLength: input.destinationByteLength,
    }),
    change: withoutUndefined({
      affectedPathCount: input.affectedPathCount,
    }),
  })
}

export function createWorkspaceRenameSummary(input: {
  sourcePath: string
  destinationPath: string
  kind: string
  destinationByteLength?: number
  affectedPathCount?: number
}) {
  return withoutUndefined({
    schemaVersion: '2026-06-13.workspace-rename-readback.v1',
    toolName: 'file_rename',
    operation: 'file_rename',
    sourceFile: input.sourcePath,
    destinationFile: input.destinationPath,
    effect: 'renamed',
    kind: input.kind,
    readback: withoutUndefined({
      status: 'renamed',
      verified: true,
      sourceExists: false,
      destinationExists: true,
      destinationByteLength: input.destinationByteLength,
    }),
    change: withoutUndefined({
      affectedPathCount: input.affectedPathCount,
    }),
  })
}

export function createWorkspaceDeleteSummary(input: {
  relativePath: string
  kind: string
  byteLength?: number
  recoveryAvailable?: boolean
  affectedPathCount?: number
}) {
  return withoutUndefined({
    schemaVersion: '2026-06-13.workspace-delete-readback.v1',
    toolName: 'file_delete',
    operation: 'file_delete',
    workspaceFile: input.relativePath,
    effect: 'trashed',
    kind: input.kind,
    readback: withoutUndefined({
      status: 'deleted',
      verified: true,
      sourceExists: false,
      byteLength: input.byteLength,
      recoveryAvailable: input.recoveryAvailable,
    }),
    change: withoutUndefined({
      affectedPathCount: input.affectedPathCount,
    }),
  })
}

export function createFileWriteInputRecoveryError(input: {
  code: string
  relativePath?: string
  message: string
  modelInstruction: string
  details?: Record<string, unknown>
  suggestedArgs?: Record<string, unknown>
  suggestions?: string[]
}) {
  const { fileWrite, runCommand } = NATIVE_RUNTIME_EXECUTOR_TOOL_NAMES_FOR_PROMPT
  const policy = createRuntimeRecoveryPolicy({
    code: input.code,
    kind: 'tool_precondition_failed',
    scope: 'filesystem',
    severity: 'warning',
    retryable: true,
    action: 'fix_file_write_args_then_retry',
    title: 'File write needs valid arguments',
    summary: input.message,
    modelInstruction: input.modelInstruction,
    suggestedArgs: input.suggestedArgs,
    suggestions: [
      `Use ${fileWrite} with path and content for new ordinary workspace files.`,
      'Read bounded source ranges first, then provide the complete destination content to the write tool.',
      `Do not use ${runCommand}, PowerShell, cmd, bash, node, or shell redirection as a fallback for ordinary workspace file writes.`,
      ...(input.suggestions ?? []),
    ],
    details: {
      toolName: 'file_write',
      ...(input.relativePath ? { path: input.relativePath } : {}),
      ...input.details,
    },
    ui: {
      tone: 'warning',
      title: 'File write needs valid args',
      nextStep: `Retry ${fileWrite} with path plus full content.`,
    },
  })
  return new RecoveryPolicyError(policy)
}

export function buildAppendChunkSuggestionPath(relativePath: string) {
  const normalizedPath = relativePath.replace(/\\/g, '/')
  const parsed = path.posix.parse(normalizedPath)
  const extension = parsed.ext || '.txt'
  const baseName = parsed.name || parsed.base || 'append'
  return `${parsed.dir ? `${parsed.dir}/` : ''}${baseName}.append-chunk${extension}`
}

export function createFileWriteAppendTargetTooLargeRecoveryError(input: {
  relativePath: string
  operation: string
  targetByteLength: number
  maxReadableBytes?: number
  appendedByteLength: number
}) {
  const { fileWrite, runCommand } = NATIVE_RUNTIME_EXECUTOR_TOOL_NAMES_FOR_PROMPT
  const chunkPath = buildAppendChunkSuggestionPath(input.relativePath)
  const maxReadableSummary = typeof input.maxReadableBytes === 'number'
    ? `${input.maxReadableBytes} bytes`
    : 'the full-read limit'
  const policy = createRuntimeRecoveryPolicy({
    code: 'file_write_append_target_too_large',
    kind: 'tool_precondition_failed',
    scope: 'filesystem',
    severity: 'warning',
    retryable: true,
    action: 'write_new_chunk_file',
    title: 'File is too large for safe append',
    summary: `Cannot append to ${input.relativePath} because the existing file is over ${maxReadableSummary} and cannot be reconstructed safely by file_write append.`,
    modelInstruction: `The runtime cannot safely reconstruct the existing large file without risking truncation. Keep it unchanged and write the next content to ${chunkPath} with ${fileWrite} using path and full content. Do not switch to ${runCommand}, PowerShell, cmd, bash, node, or shell redirection.`,
    suggestedArgs: {
      path: chunkPath,
      content: '<next content chunk>',
    },
    suggestedTools: [
      {
        toolName: 'file_write',
        args: {
          path: chunkPath,
          content: '<next content chunk>',
        },
      },
    ],
    suggestions: [
      `Keep ${input.relativePath} unchanged and write the next content chunk to ${chunkPath}.`,
      `Do not use ${runCommand}, PowerShell, cmd, bash, node, or shell redirection as a fallback for this append.`,
    ],
    details: {
      toolName: 'file_write',
      path: input.relativePath,
      operation: input.operation,
      reason: 'append_target_metadata_only_too_large',
      targetByteLength: input.targetByteLength,
      maxReadableBytes: input.maxReadableBytes,
      appendedByteLength: input.appendedByteLength,
    },
    ui: {
      tone: 'warning',
      title: 'File too large for append',
      nextStep: `Write a new chunk file with ${fileWrite} and leave the large target unchanged.`,
    },
  })
  return new RecoveryPolicyError(policy)
}

export function createWorkspaceTextNoChangeRecoveryError(input: {
  toolName: Extract<StructuredWorkspaceToolName, 'file_write' | 'file_edit'>
  relativePath: string
  operation: string
  message: string
  modelInstruction: string
}) {
  const policy = createRuntimeRecoveryPolicy({
    code: 'no_change',
    kind: 'text_no_change',
    scope: 'filesystem',
    severity: 'info',
    retryable: true,
    action: 'avoid_no_op_write',
    title: 'File write would not change content',
    summary: input.message,
    modelInstruction: input.modelInstruction,
    details: {
      toolName: input.toolName,
      path: input.relativePath,
      operation: input.operation,
    },
    ui: {
      tone: 'info',
      title: 'No file change',
      nextStep: 'Skip the write or provide different content if a change is still needed.',
    },
  })
  return new RecoveryPolicyError(policy)
}

export function collectPathSuggestions(
  workspaceRoot: string,
  requestedRelativePath: string,
  policy: StructuredWorkspaceDocumentProjection,
  maxSuggestions = 3,
) {
  const requestedBase = path.basename(requestedRelativePath).toLocaleLowerCase()
  const requestedDir = path.dirname(requestedRelativePath)
  const parentPath = path.resolve(workspaceRoot, requestedDir === '.' ? '.' : requestedDir)
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(parentPath, { withFileTypes: true })
  } catch {
    return []
  }

  return entries
    .sort((left, right) => compareWorkspaceDisplayOrder(left.name, right.name))
    .filter((entry) => {
      const childPath = path.join(parentPath, entry.name)
      if (isAbsolutePathExcludedByDocumentPolicy(policy, workspaceRoot, childPath)) return false
      const candidate = entry.name.toLocaleLowerCase()
      return candidate.includes(requestedBase) || requestedBase.includes(candidate)
    })
    .slice(0, maxSuggestions)
    .map((entry) => {
      const relativePath = formatWorkspaceRelative(workspaceRoot, path.join(parentPath, entry.name))
      return entry.isDirectory() ? `${relativePath}/` : relativePath
    })
}

export class WorkspacePathNotFoundError extends Error {
  readonly code = 'path_not_found'

  constructor(
    readonly toolName: StructuredWorkspaceToolName,
    readonly relativePath: string,
    readonly suggestions: string[],
  ) {
    const subject = toolName === 'file_read' ? 'File' : 'Path'
    const suggestionText = suggestions.length > 0
      ? `\n\nDid you mean one of these?\n${suggestions.join('\n')}`
      : ''
    super(`${subject} not found: ${relativePath}${suggestionText}`)
    this.name = 'WorkspacePathNotFoundError'
  }
}

export function pathNotFoundError(
  toolName: StructuredWorkspaceToolName,
  relativePath: string,
  workspaceRoot: string,
  policy: StructuredWorkspaceDocumentProjection,
) {
  const suggestions = collectPathSuggestions(workspaceRoot, relativePath, policy)
  return new WorkspacePathNotFoundError(toolName, relativePath, suggestions)
}

export function statWorkspacePath(
  toolName: StructuredWorkspaceToolName,
  workspaceRoot: string,
  relativePath: string,
  absolutePath: string,
  policy: StructuredWorkspaceDocumentProjection,
) {
  try {
    return fs.statSync(absolutePath)
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw pathNotFoundError(toolName, relativePath, workspaceRoot, policy)
    }
    throw error
  }
}

export function sameCanonicalPath(left: string, right: string) {
  return process.platform === 'win32'
    ? left.toLocaleLowerCase() === right.toLocaleLowerCase()
    : left === right
}

export function encodeHostAuthorizedTextFile(
  content: string,
  current?: { encoding: string; encodingSource: string } | null,
): Buffer {
  const encoding = current?.encoding.trim().toLowerCase() ?? 'utf-8'
  if (!encoding || encoding === 'utf-8' || encoding === 'utf8') {
    const encoded = Buffer.from(content, 'utf8')
    return current?.encodingSource === 'bom'
      ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), encoded])
      : encoded
  }
  if (encoding === 'utf-16le' || encoding === 'utf16le') {
    const encoded = Buffer.from(content, 'utf16le')
    return current?.encodingSource === 'bom'
      ? Buffer.concat([Buffer.from([0xff, 0xfe]), encoded])
      : encoded
  }
  throw new Error(`Host-authorized text mutation does not support ${current?.encoding ?? encoding} encoding`)
}
