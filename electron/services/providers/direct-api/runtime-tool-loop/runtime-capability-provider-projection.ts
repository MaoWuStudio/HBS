// SPDX-License-Identifier: MPL-2.0
import { readSafeGlobResultPath, isGlobResultPathWithinRoot } from '@shared/tools/workspaceGlobResult'
import { readGrepContentRow } from '@shared/tools/workspaceGrepResult'
import { BRAVE_WEB_SEARCH_LAST_PAGE } from '@shared/tools/webSearchLimits'
import type { RuntimeHarnessToolResult } from '@shared/runtime/runtimeHarnessToolResult'
import {
  projectToolResultForModel,
  type ToolResultTaxonomyStatus,
} from '@shared/runtime/tool-results/toolResultTaxonomy'
import { DEFAULT_UNSAFE_TOOL_RESULT_PROJECTION_KEYS } from '@shared/tools/toolResultProjectionSafety'
import { resolveCanonicalToolWireName } from '@shared/tools/canonicalToolRegistry'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { projectWebSearchImageFields } from '@shared/runtime/readback/webSearchImage'
import { sanitizeRuntimeCommandTerminalText } from '@shared/commands/runtimeCommandTerminalText'
import { projectWindowsCommandSandboxSetupDiagnostics } from '@shared/commands/windowsCommandSandboxDiagnostics'
import {
  classifyHbsCommandApprovalFailure,
  projectHbsCommandApprovalReviewerFailure,
} from '@shared/commands/commandApprovalFailure'
import { projectHbsCommandApprovalEvidence } from '@shared/permissions/commandApprovalEvidence'
import {
  requireDirectApiHostToolRuntimePort,
  type DirectApiRuntimeCommandOutputPreviewInput,
  type DirectApiRuntimeCommandOutputPreviewProjection,
} from './direct-api-host-tool-runtime-port'

function projectRuntimeCommandOutputPreview(
  input: DirectApiRuntimeCommandOutputPreviewInput,
): DirectApiRuntimeCommandOutputPreviewProjection {
  return requireDirectApiHostToolRuntimePort().projectRuntimeCommandOutputPreview(input)
}

function projectRuntimeHarnessToolResult(result: RuntimeHarnessToolResult) {
  return requireDirectApiHostToolRuntimePort().projectRuntimeHarnessToolResult(result)
}

const RUNTIME_CAPABILITY_MODEL_UNSAFE_DATA_KEYS = new Set<string>([
  ...DEFAULT_UNSAFE_TOOL_RESULT_PROJECTION_KEYS,
  // editDiff 是纯展示投影（聊天展开渲染用），可能携带敏感配置原文；
  // 模型已通过工具入参知道自己改了什么，不需要也不允许经此路径回读文件内容。
  'editDiff',
  'evidence',
  'summary',
  'userVisibleSummary',
])
const MODEL_TOOL_IDENTITY_SCALAR_KEYS = new Set(['toolName', 'capabilityName'])
const MODEL_TOOL_IDENTITY_COLLECTION_KEYS = new Set(['allowedTools', 'toolNames', 'suggestedTools'])

export function projectCanonicalToolIdentitiesForModel<T>(value: T): T {
  return projectCanonicalToolIdentityValue(value) as T
}

function projectCanonicalToolIdentityValue(
  value: unknown,
  contextKey?: string,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') {
    return contextKey && (
      MODEL_TOOL_IDENTITY_SCALAR_KEYS.has(contextKey)
      || MODEL_TOOL_IDENTITY_COLLECTION_KEYS.has(contextKey)
    )
      ? resolveCanonicalToolWireName(value)
      : value
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  if (seen.has(value)) {
    return '[Circular]'
  }
  seen.add(value)
  if (Array.isArray(value)) {
    const projected = value.map((item) => projectCanonicalToolIdentityValue(item, contextKey, seen))
    seen.delete(value)
    return projected
  }
  const projected: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    projected[key] = projectCanonicalToolIdentityValue(child, key, seen)
  }
  seen.delete(value)
  return projected
}

export function projectRuntimeHarnessToolResultForModel(result: RuntimeHarnessToolResult) {
  const { error, idempotencyKey, ...safeResult } = projectRuntimeHarnessToolResult(result)
  void error
  // Equality identifies the same request arguments, not an execution or a
  // cacheable result: command inputs can refer to changing files and state.
  return { ...safeResult, ...(idempotencyKey ? { requestFingerprint: idempotencyKey } : {}) }
}

export function nativeSyntheticToolResultForModel(input: {
  status: ToolResultTaxonomyStatus
  toolName?: string
  sourceStatus?: string
  reasonCode: string
  safeSummary?: string
  guidance?: string
  nextAllowedActions?: string[]
  toolResult?: ReturnType<typeof projectRuntimeHarnessToolResultForModel>
  retryable?: boolean
  userActionRequired?: boolean
}) {
  return {
    ...projectToolResultForModel({
      kind: 'synthetic',
      status: input.status,
      source: 'direct-api-native',
      toolName: input.toolName,
      sourceStatus: input.sourceStatus,
      reasonCode: input.reasonCode,
      safeSummary: input.safeSummary,
      nextAllowedActions: input.nextAllowedActions,
      retryable: input.retryable,
      userActionRequired: input.userActionRequired,
    }),
    ...(input.guidance ? { guidance: input.guidance } : {}),
    ...(input.toolResult ? { toolResult: input.toolResult } : {}),
  }
}

const PACKAGE_MANAGER_INTROSPECTION_TEMPLATE_IDS = [
  'node_version',
  'npm_version',
  'pnpm_version',
  'yarn_version',
  'bun_version',
  'deno_version',
] as const
const PACKAGE_MANAGER_INTROSPECTION_FAMILIES = [
  'node',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'deno',
] as const
const PACKAGE_MANAGER_INTROSPECTION_STATUSES = [
  'blocked',
  'completed',
  'failed',
  'timeout',
  'unavailable',
] as const
const PACKAGE_MANAGER_INTROSPECTION_AVAILABILITY_STATES = [
  'available',
  'unavailable',
] as const
const PACKAGE_MANAGER_INTROSPECTION_DURATION_BUCKETS = [
  'under_1s',
  'under_5s',
  'under_30s',
  'over_30s',
] as const
const PACKAGE_MANAGER_INTROSPECTION_TIMEOUT_BUCKETS = [
  'under_1s',
  'under_5s',
  'under_30s',
  'over_30s',
] as const
const SAFE_PACKAGE_MANAGER_VERSION_RE = /^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]{1,80})?$/
const UNSAFE_PACKAGE_MANAGER_TEXT_RE =
  /(AKIA[0-9A-Z]{12,}|SECRET[_A-Z0-9-]*|bearer\s+[a-z0-9._-]+|password|sk-[a-z0-9_-]{8,}|token|https?:\/\/|\0|\.env|\.npmrc|\.pnpmrc|\.yarnrc)/i
const PACKAGE_MANAGER_INTROSPECTION_EXPLANATION_KEYS = [
  'status',
  'reasonCode',
  'issueKey',
  'severity',
  'title',
  'shortLine',
  'message',
  'safeSummary',
  'canRetry',
  'needsUserDecision',
  'needsWait',
] as const

export function compactRuntimeCapabilityOutputForModel(output: unknown): unknown {
  if (!isRecord(output)) {
    return output
  }

  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return output
  }

  const compactedData: Record<string, unknown> = { ...data }
  if (output.toolName === 'file_edit' || output.toolName === 'file_write') {
    // The original output still owns the user-visible diff. The model already
    // supplied the replacement text and needs the commit receipt here.
    delete compactedData.frozenDiff
  }
  if (output.toolName === 'file_read') {
    delete compactedData.lines
    if (Array.isArray(data.ranges)) {
      compactedData.ranges = data.ranges.flatMap(range => {
        if (!isRecord(range) || typeof range.content !== 'string') return []
        const projectedRange: Record<string, unknown> = { ...range }
        delete projectedRange.lines
        return [projectedRange]
      })
    }
  }
  // Tool owners already apply any requested window, cursor, or scan budget.
  // Retain that exact disclosed payload without a hidden second crop.

  return {
    ...output,
    data: compactedData,
  }
}

export function compactCandidateBackedRuntimeOutputForModel(output: unknown): unknown {
  if (!isRecord(output)) {
    return {
      redactedForDestructiveActionCandidate: true,
    }
  }

  const data = isRecord(output.data) ? output.data : null
  const safeData: Record<string, unknown> = {}
  if (data) {
    for (const key of [
      'status',
      'created',
      'byteLength',
      'verified',
      'replaced',
      'matchCount',
      'backgrounded',
      'exitCode',
      'signal',
      'durationMs',
      'outputBytes',
      'outputLines',
      'moved',
      'renamed',
      'deleted',
      'sourceExists',
      'destinationExists',
      'recoverable',
      'recoveryAvailable',
    ]) {
      const value = data[key]
      if (
        typeof value === 'string'
        || typeof value === 'number'
        || typeof value === 'boolean'
        || value === null
      ) {
        safeData[key] = value
      }
    }
    const kind = readStringEnum(data.kind, ['file', 'folder', 'directory'] as const)
    if (kind) {
      safeData.kind = kind
    }
    if (isRecord(data.moveSummary)) {
      const moveSummary: Record<string, unknown> = {}
      const sourceFile = readSafeWorkspaceRelativePath(data.moveSummary.sourceFile ?? data.moveSummary.sourcePath)
      const destinationFile = readSafeWorkspaceRelativePath(data.moveSummary.destinationFile ?? data.moveSummary.destinationPath)
      const moveKind = readStringEnum(data.moveSummary.kind, ['file', 'folder', 'directory'] as const)
      const effect = readStringEnum(data.moveSummary.effect, ['moved'] as const)
      if (sourceFile) moveSummary.sourceFile = sourceFile
      if (destinationFile) moveSummary.destinationFile = destinationFile
      if (effect) moveSummary.effect = effect
      if (moveKind) moveSummary.kind = moveKind
      if (isRecord(data.moveSummary.readback)) {
        const readback: Record<string, unknown> = {}
        const status = readStringEnum(data.moveSummary.readback.status, ['moved'] as const)
        if (status) readback.status = status
        for (const key of ['verified', 'sourceExists', 'destinationExists']) {
          const value = data.moveSummary.readback[key]
          if (typeof value === 'boolean') {
            readback[key] = value
          }
        }
        const destinationByteLength = readFiniteNumber(data.moveSummary.readback.destinationByteLength)
        if (destinationByteLength !== undefined) {
          readback.destinationByteLength = destinationByteLength
        }
        if (Object.keys(readback).length) {
          moveSummary.readback = readback
        }
      }
      if (isRecord(data.moveSummary.change)) {
        const affectedPathCount = readFiniteNumber(data.moveSummary.change.affectedPathCount)
        if (affectedPathCount !== undefined) {
          moveSummary.change = { affectedPathCount }
        }
      }
      if (Object.keys(moveSummary).length) {
        safeData.moveSummary = moveSummary
      }
    }
    if (isRecord(data.renameSummary)) {
      const renameSummary: Record<string, unknown> = {}
      const sourceFile = readSafeWorkspaceRelativePath(data.renameSummary.sourceFile ?? data.renameSummary.sourcePath)
      const destinationFile = readSafeWorkspaceRelativePath(data.renameSummary.destinationFile ?? data.renameSummary.destinationPath)
      const renameKind = readStringEnum(data.renameSummary.kind, ['file'] as const)
      const effect = readStringEnum(data.renameSummary.effect, ['renamed'] as const)
      if (sourceFile) renameSummary.sourceFile = sourceFile
      if (destinationFile) renameSummary.destinationFile = destinationFile
      if (effect) renameSummary.effect = effect
      if (renameKind) renameSummary.kind = renameKind
      if (isRecord(data.renameSummary.readback)) {
        const readback: Record<string, unknown> = {}
        const status = readStringEnum(data.renameSummary.readback.status, ['renamed'] as const)
        if (status) readback.status = status
        for (const key of ['verified', 'sourceExists', 'destinationExists']) {
          const value = data.renameSummary.readback[key]
          if (typeof value === 'boolean') {
            readback[key] = value
          }
        }
        const destinationByteLength = readFiniteNumber(data.renameSummary.readback.destinationByteLength)
        if (destinationByteLength !== undefined) {
          readback.destinationByteLength = destinationByteLength
        }
        if (Object.keys(readback).length) {
          renameSummary.readback = readback
        }
      }
      if (isRecord(data.renameSummary.change)) {
        const affectedPathCount = readFiniteNumber(data.renameSummary.change.affectedPathCount)
        if (affectedPathCount !== undefined) {
          renameSummary.change = { affectedPathCount }
        }
      }
      if (Object.keys(renameSummary).length) {
        safeData.renameSummary = renameSummary
      }
    }
    if (isRecord(data.deleteSummary)) {
      const deleteSummary: Record<string, unknown> = {}
      const workspaceFile = readSafeWorkspaceRelativePath(data.deleteSummary.workspaceFile)
      const deleteKind = readStringEnum(data.deleteSummary.kind, ['file'] as const)
      const effect = readStringEnum(data.deleteSummary.effect, ['trashed'] as const)
      if (workspaceFile) deleteSummary.workspaceFile = workspaceFile
      if (effect) deleteSummary.effect = effect
      if (deleteKind) deleteSummary.kind = deleteKind
      if (isRecord(data.deleteSummary.readback)) {
        const readback: Record<string, unknown> = {}
        const status = readStringEnum(data.deleteSummary.readback.status, ['deleted'] as const)
        if (status) readback.status = status
        for (const key of ['verified', 'sourceExists', 'recoveryAvailable']) {
          const value = data.deleteSummary.readback[key]
          if (typeof value === 'boolean') {
            readback[key] = value
          }
        }
        const byteLength = readFiniteNumber(data.deleteSummary.readback.byteLength)
        if (byteLength !== undefined) {
          readback.byteLength = byteLength
        }
        if (Object.keys(readback).length) {
          deleteSummary.readback = readback
        }
      }
      if (isRecord(data.deleteSummary.change)) {
        const affectedPathCount = readFiniteNumber(data.deleteSummary.change.affectedPathCount)
        if (affectedPathCount !== undefined) {
          deleteSummary.change = { affectedPathCount }
        }
      }
      if (Object.keys(deleteSummary).length) {
        safeData.deleteSummary = deleteSummary
      }
    }
  }

  return {
    redactedForDestructiveActionCandidate: true,
    ...(typeof output.ok === 'boolean' ? { ok: output.ok } : {}),
    ...(typeof output.toolName === 'string' ? { toolName: output.toolName } : {}),
    ...(Object.keys(safeData).length ? { data: safeData } : {}),
  }
}

export function safeRuntimePackageManagerIntrospectionCapabilityDataForModel(output: unknown) {
  // Persisted v0 projection decoder only. This does not grant current tool authority.
  if (!isRecord(output) || output.toolName !== 'package_manager_introspection') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return undefined
  }
  const safeData: Record<string, unknown> = {}
  const status = readStringEnum(data.status, PACKAGE_MANAGER_INTROSPECTION_STATUSES)
  if (status) safeData.status = status
  const reasonCode = readSafePackageManagerIntrospectionText(data.reasonCode, 96)
  if (reasonCode && /^[a-z0-9_:-]{1,96}$/i.test(reasonCode)) safeData.reasonCode = reasonCode
  const safeSummary = readSafePackageManagerIntrospectionText(data.safeSummary, 400)
  if (safeSummary) safeData.safeSummary = safeSummary
  const packageManager = readStringEnum(data.packageManager, PACKAGE_MANAGER_INTROSPECTION_FAMILIES)
  if (packageManager) safeData.packageManager = packageManager
  const templateId = readStringEnum(data.templateId, PACKAGE_MANAGER_INTROSPECTION_TEMPLATE_IDS)
  if (templateId) safeData.templateId = templateId
  const availabilityState = readStringEnum(data.availabilityState, PACKAGE_MANAGER_INTROSPECTION_AVAILABILITY_STATES)
  if (availabilityState) safeData.availabilityState = availabilityState
  const version = readSafePackageManagerVersion(data.version)
  if (version) safeData.version = version
  const versionBucket = readSafePackageManagerIntrospectionText(data.versionBucket, 64)
  if (versionBucket && /^major_\d{1,6}$/.test(versionBucket)) safeData.versionBucket = versionBucket
  const durationBucket = readStringEnum(data.durationBucket, PACKAGE_MANAGER_INTROSPECTION_DURATION_BUCKETS)
  if (durationBucket) safeData.durationBucket = durationBucket
  const timeoutBucket = readStringEnum(data.timeoutBucket, PACKAGE_MANAGER_INTROSPECTION_TIMEOUT_BUCKETS)
  if (timeoutBucket) safeData.timeoutBucket = timeoutBucket
  const evidenceRef = readSafePackageManagerEvidenceRef(data.evidenceRef)
  if (evidenceRef) safeData.evidenceRef = evidenceRef
  if (Array.isArray(data.nextAllowedActions)) {
    const actions = data.nextAllowedActions
      .map((item) => typeof item === 'string' && /^[a-z0-9_:-]{1,96}$/i.test(item) ? item : null)
      .filter((item): item is string => Boolean(item))
      .slice(0, 6)
    if (actions.length) safeData.nextAllowedActions = actions
  }
  const explanation = safeRuntimePackageManagerIntrospectionExplanationForModel(data.explanation)
  if (explanation) safeData.explanation = explanation
  return Object.keys(safeData).length ? safeData : undefined
}

export function safeRuntimeWorkspaceCommandCapabilityDataForModel(output: unknown) {
  if (!isRecord(output) || output.toolName !== 'run_workspace_command') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return undefined
  }
  const safeData: Record<string, unknown> = {}
  const status = readStringEnum(data.status, ['completed', 'blocked', 'failed', 'timeout', 'unavailable'] as const)
  if (status) {
    safeData.status = status
  }
  const registrationRef = readSafeWorkspaceCommandRegistrationRef(data.registrationRef)
  if (registrationRef) {
    safeData.registrationRef = registrationRef
  }
  const exitCode = readFiniteNumber(data.exitCode)
  if (exitCode !== undefined) {
    safeData.exitCode = exitCode
  }
  const durationMs = readFiniteNumber(data.durationMs)
  if (durationMs !== undefined) {
    safeData.durationMs = durationMs
  }
  const reasonCode = typeof data.reasonCode === 'string' && /^[a-z0-9_:-]{1,96}$/i.test(data.reasonCode)
    ? data.reasonCode
    : undefined
  if (reasonCode) {
    safeData.reasonCode = reasonCode
  }
  Object.assign(safeData, projectDedicatedRuntimeCommandOutputForModel(data, false))
  return Object.keys(safeData).length ? safeData : undefined
}

export function safeRuntimeCommandCapabilityDataForModel(output: unknown) {
  if (!isRecord(output) || output.toolName !== 'run_command') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return undefined
  }
  const unifiedExecData = stableUnifiedExecDataForModel(data)
  if (unifiedExecData) return unifiedExecData
  const safeData: Record<string, unknown> = {}
  const status = readStringEnum(data.status, [
    'completed',
    'failed',
    'backgrounded',
    'timed_out',
    'blocked',
    'unavailable',
    'orphaned_unconfirmed',
  ] as const)
  if (status) {
    safeData.status = status
  }
  const taskIdCandidate = typeof data.taskId === 'string'
    ? data.taskId
    : typeof data.commandId === 'string' ? data.commandId : undefined
  const taskId = taskIdCandidate && /^[a-z0-9_.:-]{1,160}$/i.test(taskIdCandidate)
    ? taskIdCandidate
    : undefined
  if (taskId && status === 'backgrounded') {
    // Expose one canonical opaque handle only while the command needs future
    // coordination. Terminal results keep the existing minimal projection;
    // every control call is still rebound to the current session/workspace by
    // Main.
    safeData.taskId = taskId
  }
  if (Number.isSafeInteger(data.session_id) && Number(data.session_id) > 0) {
    safeData.session_id = Number(data.session_id)
  }
  if (typeof data.chunk_id === 'string' && /^[a-z0-9-]{1,96}$/i.test(data.chunk_id)) {
    safeData.chunk_id = data.chunk_id
  }
  const wallTimeSeconds = readFiniteNumber(data.wall_time_seconds)
  if (wallTimeSeconds !== undefined && wallTimeSeconds >= 0) safeData.wall_time_seconds = wallTimeSeconds
  const stableExitCode = readFiniteNumber(data.exit_code)
  if (stableExitCode !== undefined) safeData.exit_code = stableExitCode
  if (data.exit_code === null) safeData.exit_code = null
  const reason = typeof data.reason === 'string' && /^[a-z0-9_:-]{1,96}$/i.test(data.reason)
    ? data.reason
    : undefined
  if (reason) {
    safeData.reason = reason
  }
  const reasonCode = typeof data.reasonCode === 'string' && /^[a-z0-9_:-]{1,96}$/i.test(data.reasonCode)
    ? data.reasonCode
    : undefined
  if (reasonCode) {
    safeData.reasonCode = reasonCode
  }
  const approvalEvidence = projectHbsCommandApprovalEvidence(data.approvalEvidence)
  if (approvalEvidence) {
    safeData.approvalEvidence = approvalEvidence
  }
  if (classifyHbsCommandApprovalFailure(reasonCode) === 'reviewer_unavailable') {
    // Older persisted results classified a Reviewer transport failure as
    // `blocked`. Preserve the fail-closed fact while correcting the semantic
    // projection: no user or Reviewer policy denial occurred.
    safeData.status = 'unavailable'
    const reviewerFailure = projectHbsCommandApprovalReviewerFailure(data.reviewerFailure)
    if (reviewerFailure) safeData.reviewerFailure = reviewerFailure
  }
  const targetProcessSpawnState = readStringEnum(data.targetProcessSpawnState, [
    'not_started',
    'started',
    'unknown',
  ] as const)
  const targetProcessFinalStateKnown = typeof data.targetProcessFinalStateKnown === 'boolean'
    ? data.targetProcessFinalStateKnown
    : undefined
  if (
    targetProcessFinalStateKnown !== undefined
    && (
      (targetProcessSpawnState === 'not_started' && targetProcessFinalStateKnown)
      || (targetProcessSpawnState === 'unknown' && !targetProcessFinalStateKnown)
      || targetProcessSpawnState === 'started'
    )
  ) {
    safeData.targetProcessSpawnState = targetProcessSpawnState
    safeData.targetProcessFinalStateKnown = targetProcessFinalStateKnown
  }
  if (status === 'unavailable') {
    const setupDiagnostics = projectWindowsCommandSandboxSetupDiagnostics(data)
    if (setupDiagnostics?.windowsErrorCode !== undefined) {
      safeData.windowsErrorCode = setupDiagnostics.windowsErrorCode
    }
    if (setupDiagnostics?.setupIssueCodes !== undefined) {
      safeData.setupIssueCodes = setupDiagnostics.setupIssueCodes
    }
  }
  if (status === 'unavailable' || status === 'orphaned_unconfirmed' || status === 'blocked') {
    projectSafeRuntimeCommandLaunchDiagnosticsForModel(data, safeData)
  }
  const exitCode = readFiniteNumber(data.exitCode)
  if (exitCode !== undefined) {
    safeData.exitCode = exitCode
  }
  const duration = readFiniteNumber(data.duration) ?? readFiniteNumber(data.durationMs)
  if (duration !== undefined) {
    safeData.duration = duration
  }
  const producedOutputBytes = readFiniteNumber(data.producedOutputBytes)
  if (producedOutputBytes !== undefined && producedOutputBytes >= 0) {
    safeData.producedOutputBytes = producedOutputBytes
  }
  if (data.timeout === true) {
    safeData.timeout = true
  }
  if (typeof data.truncated === 'boolean') {
    safeData.truncated = data.truncated
  }
  const maxOutputPreviewBytes = readFiniteNumber(data.maxOutputPreviewBytes)
  const stdoutCandidate = readRuntimeCommandPreviewCandidate(data.stdoutPreview)
  const stderrCandidate = readRuntimeCommandPreviewCandidate(data.stderrPreview)
  const explicitOutputTailCandidate = readRuntimeCommandPreviewCandidate(data.outputTailPreview)
  const providerOutputCandidate = readRuntimeCommandPreviewCandidate(data.output)
  const outputTailCandidate = explicitOutputTailCandidate?.text
    ? explicitOutputTailCandidate
    : providerOutputCandidate ?? explicitOutputTailCandidate
  const stdoutPreviewTruncated = data.stdoutPreviewTruncated === true
  const stderrPreviewTruncated = data.stderrPreviewTruncated === true
  const hasScopedOutputMetadata = typeof data.stdoutPreviewTruncated === 'boolean'
    || typeof data.stderrPreviewTruncated === 'boolean'
    || typeof data.localEvidenceTruncated === 'boolean'
  const redactedStdout = stdoutCandidate !== undefined
    ? redactHostPathsFromPreview(stdoutCandidate.text)
    : undefined
  const redactedStderr = stderrCandidate !== undefined
    ? redactHostPathsFromPreview(stderrCandidate.text)
    : undefined
  const redactedOutputTail = outputTailCandidate !== undefined
    ? redactHostPathsFromPreview(outputTailCandidate.text)
    : undefined
  const stdoutSourceTruncated = stdoutPreviewTruncated || stdoutCandidate?.truncated === true
  const stderrSourceTruncated = stderrPreviewTruncated || stderrCandidate?.truncated === true
  const outputTailSourceTruncated = data.outputTailPreviewTruncated === true || outputTailCandidate?.truncated === true
  const preview = maxOutputPreviewBytes !== undefined
    ? projectRuntimeCommandOutputPreview({
        maxOutputPreviewBytes,
        ...(redactedStdout !== undefined ? { stdout: redactedStdout } : {}),
        ...(redactedStderr !== undefined ? { stderr: redactedStderr } : {}),
        ...(redactedOutputTail !== undefined ? { outputTail: redactedOutputTail } : {}),
        stdoutSourceTruncated,
        stderrSourceTruncated,
        outputTailSourceTruncated,
      })
    : {
        maxOutputPreviewBytes: undefined,
        outputPreviewBytes: new TextEncoder().encode([
          redactedStdout,
          redactedStderr,
          redactedOutputTail,
        ].filter((value): value is string => value !== undefined).join('')).byteLength,
        outputPreviewTruncated: stdoutSourceTruncated || stderrSourceTruncated || outputTailSourceTruncated,
        ...(redactedStdout !== undefined ? { stdoutPreview: redactedStdout } : {}),
        ...(redactedStderr !== undefined ? { stderrPreview: redactedStderr } : {}),
        ...(redactedOutputTail !== undefined ? { outputTailPreview: redactedOutputTail } : {}),
        outputTailPreviewTruncated: outputTailSourceTruncated,
      }
  // Preserve the Host's explicit stream shape even when one channel is
  // empty. Omitting an observed empty stream makes the model/UI unable to
  // distinguish "no output" from "field was not projected".
  if (stdoutCandidate !== undefined) safeData.stdoutPreview = preview.stdoutPreview ?? ''
  if (stderrCandidate !== undefined) safeData.stderrPreview = preview.stderrPreview ?? ''
  if (preview.outputTailPreview !== undefined) safeData.outputTailPreview = preview.outputTailPreview
  if (providerOutputCandidate !== undefined) safeData.output = preview.outputTailPreview ?? ''
  const previewTruncated = data.previewTruncated === true || preview.outputPreviewTruncated
  const localEvidenceTruncated = data.localEvidenceTruncated === true
    || data.truncationScope === 'local_evidence'
    || data.truncationScope === 'both'
  const hasPreviewMetadata = maxOutputPreviewBytes !== undefined
    || typeof data.previewTruncated === 'boolean'
    || typeof data.localEvidenceTruncated === 'boolean'
    || typeof data.truncationScope === 'string'
    || typeof data.stdoutPreviewTruncated === 'boolean'
    || typeof data.stderrPreviewTruncated === 'boolean'
    || data.outputTailPreviewTruncated === true
  if (hasPreviewMetadata) {
    if (preview.maxOutputPreviewBytes !== undefined) {
      safeData.maxOutputPreviewBytes = preview.maxOutputPreviewBytes
    }
    safeData.previewBytes = preview.outputPreviewBytes
    safeData.previewTruncated = previewTruncated
    safeData.localEvidenceTruncated = localEvidenceTruncated
    if (typeof data.stdoutPreviewTruncated === 'boolean') {
      safeData.stdoutPreviewTruncated = stdoutPreviewTruncated
    }
    if (typeof data.stderrPreviewTruncated === 'boolean') {
      safeData.stderrPreviewTruncated = stderrPreviewTruncated
    }
    if (preview.outputTailPreviewTruncated) safeData.outputTailPreviewTruncated = true
    if (hasScopedOutputMetadata) {
      safeData.outputTruncated = stdoutPreviewTruncated
        || stderrPreviewTruncated
        || localEvidenceTruncated
    } else if (data.outputTruncated === true) {
      safeData.outputTruncated = true
    }
    if (previewTruncated || localEvidenceTruncated) {
      safeData.truncationScope = previewTruncated && localEvidenceTruncated
        ? 'both'
        : previewTruncated
          ? 'provider_preview'
          : 'local_evidence'
    }
  }
  const outputDeliveryUnconfirmed = reasonCode === 'runtime_command_output_delivery_unconfirmed'
  if (!outputDeliveryUnconfirmed) {
    const logPath = readSafeRuntimeCommandLogPath(data.logPath)
    if (logPath) {
      safeData.logPath = logPath
    }
    const evidenceRef = readSafeRuntimeCommandEvidenceRef(data.evidenceRef)
    if (evidenceRef) {
      safeData.evidenceRef = evidenceRef
    }
  }
  return Object.keys(safeData).length ? safeData : undefined
}

export function safeRuntimeTaskOutputCapabilityDataForModel(output: unknown) {
  if (!isRecord(output) || output.toolName !== 'task_output') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) return undefined

  const unifiedExecData = stableUnifiedExecDataForModel(data)
  if (unifiedExecData) return unifiedExecData

  const retrievalStatus = readStringEnum(data.retrieval_status, [
    'success',
    'timeout',
    'not_ready',
    'not_found',
    'invalid_input',
  ] as const)
  if (!retrievalStatus) return undefined

  const safeData: Record<string, unknown> = { retrieval_status: retrievalStatus }
  const reasonCode = typeof data.reasonCode === 'string'
    && /^[a-z][a-z0-9_.-]{2,127}$/.test(data.reasonCode)
    ? data.reasonCode
    : undefined
  if (reasonCode) safeData.reasonCode = reasonCode

  if (data.task === null) {
    safeData.task = null
    if (retrievalStatus === 'not_found') {
      safeData.message = 'No background command task was found for this session.'
    } else if (retrievalStatus === 'invalid_input') {
      safeData.message = 'Task output input was invalid.'
    }
    return safeData
  }
  if (!isRecord(data.task)) return safeData

  const task = data.task
  const taskId = typeof task.task_id === 'string'
    && /^[a-z0-9_.:-]{1,160}$/i.test(task.task_id)
    ? task.task_id
    : undefined
  const status = readStringEnum(task.status, [
    'running',
    'completed',
    'failed',
    'stopped',
  ] as const)
  if (!taskId || task.task_type !== 'local_bash' || !status) return safeData
  const description = typeof task.description === 'string'
    && task.description.length > 0
    && [...task.description].length <= 200
    && !/[\0\r\n]/.test(task.description)
    && task.description === task.description.trim().replace(/\s+/gu, ' ')
    ? task.description
    : 'Background shell command'

  const safeTask: Record<string, unknown> = {
    task_id: taskId,
    task_type: 'local_bash',
    description,
    status,
  }
  if (typeof task.output === 'string') {
    safeTask.output = redactHostPathsFromPreview(task.output)
    safeTask.truncated = task.truncated === true
  }
  const exitCode = readFiniteNumber(task.exitCode)
  if (exitCode !== undefined) safeTask.exitCode = exitCode
  if (task.exitCode === null) safeTask.exitCode = null
  const taskReasonCode = typeof task.reasonCode === 'string'
    && /^[a-z][a-z0-9_.-]{2,127}$/.test(task.reasonCode)
    ? task.reasonCode
    : undefined
  if (taskReasonCode) safeTask.reasonCode = taskReasonCode
  const sourceStatus = readStringEnum(task.sourceStatus, [
    'running',
    'backgrounded',
    'completed',
    'killed',
    'orphaned_unconfirmed',
    'lost',
  ] as const)
  if (sourceStatus) safeTask.sourceStatus = sourceStatus
  const outputBytes = readFiniteNumber(task.outputBytes)
  if (outputBytes !== undefined && outputBytes >= 0) safeTask.outputBytes = outputBytes
  const producedOutputBytes = readFiniteNumber(task.producedOutputBytes)
  if (producedOutputBytes !== undefined && producedOutputBytes >= 0) {
    safeTask.producedOutputBytes = producedOutputBytes
  }
  for (const key of ['offset', 'nextOffset', 'totalBytes', 'retainedBytes'] as const) {
    const value = task[key]
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      safeTask[key] = value
    }
  }
  if (typeof task.hasMore === 'boolean') {
    safeTask.hasMore = task.hasMore
  }
  safeData.task = safeTask
  return safeData
}

function stableUnifiedExecDataForModel(
  data: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (typeof data.chunk_id !== 'string' || !/^[a-z0-9-]{1,96}$/i.test(data.chunk_id)) {
    return undefined
  }
  const wallTimeSeconds = readFiniteNumber(data.wall_time_seconds)
  const stableData: Record<string, unknown> = {
    chunk_id: data.chunk_id,
    wall_time_seconds: wallTimeSeconds !== undefined && wallTimeSeconds >= 0
      ? wallTimeSeconds
      : 0,
    output: typeof data.output === 'string' ? data.output : '',
  }
  if (Number.isSafeInteger(data.session_id) && Number(data.session_id) > 0) {
    stableData.session_id = Number(data.session_id)
  }
  if (Number.isSafeInteger(data.exit_code)) stableData.exit_code = Number(data.exit_code)
  if (Number.isSafeInteger(data.original_token_count) && Number(data.original_token_count) >= 0) {
    stableData.original_token_count = Number(data.original_token_count)
  }
  for (const key of ['start_offset', 'next_offset', 'output_bytes', 'omitted_bytes', 'tail_start_offset']) {
    if (Number.isSafeInteger(data[key]) && Number(data[key]) >= 0) stableData[key] = Number(data[key])
  }
  for (const key of ['truncated', 'local_evidence_truncated', 'process_complete', 'output_complete', 'has_more_output']) {
    if (typeof data[key] === 'boolean') stableData[key] = data[key]
  }
  const processState = readStringEnum(data.process_state, ['running', 'exited', 'not_started', 'unknown'] as const)
  if (processState) stableData.process_state = processState
  if (typeof data.resource_ref === 'string' && /^service:[a-z0-9-]+$/iu.test(data.resource_ref)) {
    stableData.resource_ref = data.resource_ref
  }
  if (typeof data.status === 'string') stableData.status = data.status
  if (
    data.status === 'unavailable'
    || data.status === 'orphaned_unconfirmed'
    || data.status === 'blocked'
  ) {
    const reasonCode = typeof data.reasonCode === 'string' && /^[a-z0-9_.:-]{1,128}$/i.test(data.reasonCode)
      ? data.reasonCode
      : undefined
    if (reasonCode) {
      stableData.reasonCode = reasonCode
    }
    if (classifyHbsCommandApprovalFailure(reasonCode) === 'reviewer_unavailable') {
      stableData.status = 'unavailable'
      const reviewerFailure = projectHbsCommandApprovalReviewerFailure(data.reviewerFailure)
      if (reviewerFailure) stableData.reviewerFailure = reviewerFailure
    }
    const approvalEvidence = projectHbsCommandApprovalEvidence(data.approvalEvidence)
    if (approvalEvidence) {
      stableData.approvalEvidence = approvalEvidence
    }
    const targetProcessSpawnState = readStringEnum(data.targetProcessSpawnState, [
      'not_started',
      'started',
      'unknown',
    ] as const)
    const targetProcessFinalStateKnown = typeof data.targetProcessFinalStateKnown === 'boolean'
      ? data.targetProcessFinalStateKnown
      : undefined
    if (
      targetProcessFinalStateKnown !== undefined
      && (
        (targetProcessSpawnState === 'not_started' && targetProcessFinalStateKnown)
        || (targetProcessSpawnState === 'unknown' && !targetProcessFinalStateKnown)
        || targetProcessSpawnState === 'started'
      )
    ) {
      stableData.targetProcessSpawnState = targetProcessSpawnState
      stableData.targetProcessFinalStateKnown = targetProcessFinalStateKnown
    }
    if (stableData.status === 'unavailable') {
      const setupDiagnostics = projectWindowsCommandSandboxSetupDiagnostics(data)
      if (setupDiagnostics?.windowsErrorCode !== undefined) {
        stableData.windowsErrorCode = setupDiagnostics.windowsErrorCode
      }
      if (setupDiagnostics?.setupIssueCodes !== undefined) {
        stableData.setupIssueCodes = setupDiagnostics.setupIssueCodes
      }
    }
    projectSafeRuntimeCommandLaunchDiagnosticsForModel(data, stableData)
  }
  if (['confirmed', 'already_finished', 'unconfirmed'].includes(String(data.termination))) stableData.termination = data.termination
  if (isRecord(data.read_output) && Number.isSafeInteger(data.read_output.session_id) && Number.isSafeInteger(data.read_output.output_offset) && Number.isSafeInteger(data.read_output.output_limit)) {
    const read = data.read_output
    stableData.read_output = { session_id: read.session_id, output_offset: read.output_offset, output_limit: read.output_limit,
      ...(Number.isSafeInteger(read.max_output_tokens) && Number(read.max_output_tokens) > 0 ? { max_output_tokens: read.max_output_tokens } : {}) }
  }
  if (data.exit_code === null) stableData.exit_code = null
  if (data.status === 'completed' && Number.isSafeInteger(data.exit_code) && typeof data.output === 'string') {
    const recovery = gitCommandRecoveryForModel(data.output)
    if (recovery) stableData.git_recovery = recovery
  }
  return stableData
}

function projectSafeRuntimeCommandLaunchDiagnosticsForModel(
  data: Readonly<Record<string, unknown>>,
  target: Record<string, unknown>,
) {
  const launchStage = readStringEnum(data.launchStage, [
    'pre_dispatch',
    'worker_boot',
    'ipc_start_dispatched',
    'target_spawn',
  ] as const)
  if (launchStage) {
    target.launchStage = launchStage
  }
  if (typeof data.workerExitCode === 'number' && Number.isSafeInteger(data.workerExitCode)) {
    target.workerExitCode = data.workerExitCode
  }
  if (typeof data.workerSignal === 'string' && /^[A-Z0-9_+-]{1,32}$/i.test(data.workerSignal)) {
    target.workerSignal = data.workerSignal
  }
  if (typeof data.osErrorCode === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(data.osErrorCode)) {
    target.osErrorCode = data.osErrorCode
  }
  if (typeof data.message === 'string' && data.message.trim().length > 0) {
    target.message = redactHostPathsFromPreview(data.message.trim().slice(0, 1_024))
  }
}

/** Advisory only: command text is evidence, never a permission grant or an automatic retry. */
function gitCommandRecoveryForModel(output: string): { kind: string; instruction: string } | undefined {
  const ownership = /fatal: detected dubious ownership in repository/iu.test(output)
  const metadata = /(?:error|fatal):[^\r\n]*(?:\.git[\\/]|(?:cannot lock|update_ref failed)[^\r\n]*ref)[^\r\n]*(?:Permission denied|Access is denied)/iu.test(output)
    || /error: unable to write upstream branch configuration/iu.test(output)
  if (!ownership && !metadata) return undefined
  return {
    kind: metadata ? 'git_metadata_write_failed' : 'git_ownership_check_failed',
    instruction: [
      metadata ? 'Git reports a local metadata write failure. Changing safe.directory does not grant filesystem write access.'
        : 'Git reports an ownership trust failure. Use the selected repository workdir; a local remote may run as a separate Git receiving process.',
      'When this task requires a command outside the active Sandbox and approvals are allowed, request that exact command with sandbox_permissions="require_escalated" and a justification. The Host applies the configured reviewer. If approvals are disabled, explain the restriction and continue independent work.',
      'Keep any necessary process-scoped trust limited to the exact repository. Do not use safe.directory=* or change global trust or ACLs as a workaround.',
      'Before repeating a push, inspect the remote branch. Remote writes may have succeeded despite a local tracking error or exit_code 0; repair only the unfinished local tracking when confirmed. Do not replay partial or unknown effects automatically.',
    ].join(' '),
  }
}

export function safeRuntimeReadOnlyCommandCapabilityDataForModel(output: unknown) {
  if (!isRecord(output) || output.toolName !== 'run_read_only_command') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return undefined
  }
  const safeData: Record<string, unknown> = {}
  const status = readStringEnum(data.status, ['completed', 'blocked', 'failed', 'timeout', 'timed_out', 'unavailable'] as const)
  if (status) {
    safeData.status = status
  }
  const reasonCode = typeof data.reasonCode === 'string' && /^[a-z0-9_:-]{1,96}$/i.test(data.reasonCode)
    ? data.reasonCode
    : undefined
  if (reasonCode) {
    safeData.reasonCode = reasonCode
  }
  const exitCode = readFiniteNumber(data.exitCode)
  if (exitCode !== undefined) {
    safeData.exitCode = exitCode
  }
  const duration = readFiniteNumber(data.duration) ?? readFiniteNumber(data.durationMs)
  if (duration !== undefined) {
    safeData.duration = duration
  }
  Object.assign(safeData, projectDedicatedRuntimeCommandOutputForModel(data))
  for (const key of ['outputLines'] as const) {
    const value = readFiniteNumber(data[key])
    if (value !== undefined) {
      safeData[key] = value
    }
  }
  if (typeof data.truncated === 'boolean') {
    safeData.truncated = data.truncated
  }
  return Object.keys(safeData).length ? safeData : undefined
}

export function sanitizeRuntimeQualityGateHandoffForModel(value: unknown) {
  if (!isRecord(value)) {
    return undefined
  }
  const status = readStringEnum(value.status, ['none', 'pending', 'running', 'passed', 'failed', 'blocked'] as const)
  const nextChecks = Array.isArray(value.nextChecks)
    ? value.nextChecks.map((item) => {
        if (!isRecord(item)) {
          return null
        }
        const kind = readStringEnum(item.kind, ['diff_check', 'typecheck', 'test', 'lint', 'build', 'manual'] as const)
        if (!kind) {
          return null
        }
        const templateId = readStringEnum(item.templateId, ['verify_git_diff_check', 'verify_typecheck', 'verify_focused_test', 'verify_lint', 'verify_build'] as const)
        const templateStatus = readStringEnum(item.templateStatus, ['available', 'deferred', 'manual'] as const)
        return {
          ...(readSafeQualityGateCheckRef(item.checkRef) ? { checkRef: readSafeQualityGateCheckRef(item.checkRef) } : {}),
          kind,
          title: safeQualityGateTitleForKind(kind),
          ...(readStringEnum(item.status, ['planned', 'running', 'passed', 'failed', 'blocked', 'skipped'] as const) ? { status: readStringEnum(item.status, ['planned', 'running', 'passed', 'failed', 'blocked', 'skipped'] as const) } : {}),
          ...(typeof item.required === 'boolean' ? { required: item.required } : {}),
          ...(templateId ? { templateId } : {}),
          ...(templateStatus ? { templateStatus } : {}),
        }
      }).filter((item): item is NonNullable<typeof item> => Boolean(item)).slice(0, 6)
    : []
  const nextTemplateId = nextChecks.find((check) => check.templateStatus === 'available')?.templateId
  return {
    schemaVersion: '2026-06-12.runtime-quality-gate-handoff.v1',
    ...(status ? { status } : {}),
    ...(readFiniteNumber(value.total) !== undefined ? { total: readFiniteNumber(value.total) } : {}),
    ...(readFiniteNumber(value.required) !== undefined ? { required: readFiniteNumber(value.required) } : {}),
    ...(readFiniteNumber(value.passed) !== undefined ? { passed: readFiniteNumber(value.passed) } : {}),
    ...(readFiniteNumber(value.failed) !== undefined ? { failed: readFiniteNumber(value.failed) } : {}),
    ...(readFiniteNumber(value.blocked) !== undefined ? { blocked: readFiniteNumber(value.blocked) } : {}),
    ...(readFiniteNumber(value.running) !== undefined ? { running: readFiniteNumber(value.running) } : {}),
    ...(readFiniteNumber(value.pending) !== undefined ? { pending: readFiniteNumber(value.pending) } : {}),
    ...(typeof value.pendingRequired === 'boolean' ? { pendingRequired: value.pendingRequired } : {}),
    nextChecks,
    ...(safeQualityGateInstruction(status, nextTemplateId) ? { modelInstruction: safeQualityGateInstruction(status, nextTemplateId) } : {}),
  }
}

export function safeRuntimeVerificationCapabilityDataForModel(output: unknown) {
  if (!isRecord(output) || output.toolName !== 'run_verification_command') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return undefined
  }
  const safeData: Record<string, unknown> = {}
  const status = readStringEnum(data.status, ['completed', 'blocked', 'failed', 'timeout', 'unavailable'] as const)
  const templateId = readStringEnum(data.templateId, ['verify_git_diff_check', 'verify_typecheck', 'verify_focused_test', 'verify_lint', 'verify_build'] as const)
  if (status) {
    safeData.status = status
  }
  if (templateId) {
    safeData.templateId = templateId
  }
  if (isRecord(data.facts)) {
    const facts: Record<string, unknown> = {}
    const factTemplateId = readStringEnum(data.facts.templateId, ['verify_git_diff_check', 'verify_typecheck', 'verify_focused_test', 'verify_lint'] as const)
    if (factTemplateId) {
      facts.templateId = factTemplateId
    }
    for (const key of ['exitCode', 'typeScriptErrorCount', 'vitestPassedCount', 'vitestFailedCount', 'vitestSkippedCount', 'diffCheckIssueCount', 'diffCheckUntrackedPathCount', 'lintErrorCount', 'lintWarningCount', 'lintFileCount']) {
      const value = readFiniteNumber(data.facts[key])
      if (value !== undefined) {
        facts[key] = value
      }
    }
    if (Array.isArray(data.facts.diffCheckUntrackedPathsPreview)) {
      const paths = data.facts.diffCheckUntrackedPathsPreview
        .map((item) => readSafeWorkspaceRelativePath(item))
        .filter((item): item is string => Boolean(item))
        .slice(0, 8)
      if (paths.length) {
        facts.diffCheckUntrackedPathsPreview = paths
      }
    }
    if (Object.keys(facts).length) {
      safeData.facts = facts
    }
  }
  if (isRecord(data.qualityGate)) {
    safeData.qualityGate = sanitizeRuntimeQualityGateHandoffForModel(data.qualityGate)
  }
  Object.assign(safeData, projectDedicatedRuntimeCommandOutputForModel(data, false))
  return Object.keys(safeData).length ? safeData : undefined
}

function projectDedicatedRuntimeCommandOutputForModel(
  data: Record<string, unknown>,
  includePreviewText = true,
) {
  const maxOutputPreviewBytes = readFiniteNumber(data.maxOutputPreviewBytes)
  const stdoutCandidate = readRuntimeCommandPreviewCandidate(data.stdoutPreview)
  const stderrCandidate = readRuntimeCommandPreviewCandidate(data.stderrPreview)
  const stdoutPreviewTruncated = data.stdoutPreviewTruncated === true
    || (typeof data.stdoutPreviewTruncated !== 'boolean' && data.stdoutTruncated === true)
  const stderrPreviewTruncated = data.stderrPreviewTruncated === true
    || (typeof data.stderrPreviewTruncated !== 'boolean' && data.stderrTruncated === true)
  const hasScopedOutputMetadata = typeof data.stdoutPreviewTruncated === 'boolean'
    || typeof data.stderrPreviewTruncated === 'boolean'
    || typeof data.localEvidenceTruncated === 'boolean'
  const redactedStdout = stdoutCandidate !== undefined
    ? redactHostPathsFromPreview(stdoutCandidate.text)
    : undefined
  const redactedStderr = stderrCandidate !== undefined
    ? redactHostPathsFromPreview(stderrCandidate.text)
    : undefined
  const stdoutSourceTruncated = stdoutPreviewTruncated
    || stdoutCandidate?.truncated === true
  const stderrSourceTruncated = stderrPreviewTruncated
    || stderrCandidate?.truncated === true
  const preview = maxOutputPreviewBytes !== undefined
    ? projectRuntimeCommandOutputPreview({
        maxOutputPreviewBytes,
        ...(redactedStdout !== undefined ? { stdout: redactedStdout } : {}),
        ...(redactedStderr !== undefined ? { stderr: redactedStderr } : {}),
        stdoutSourceTruncated,
        stderrSourceTruncated,
      })
    : {
        maxOutputPreviewBytes: undefined,
        outputPreviewBytes: new TextEncoder().encode([
          redactedStdout,
          redactedStderr,
        ].filter((value): value is string => value !== undefined).join('')).byteLength,
        outputPreviewTruncated: stdoutSourceTruncated || stderrSourceTruncated,
        ...(redactedStdout !== undefined ? { stdoutPreview: redactedStdout } : {}),
        ...(redactedStderr !== undefined ? { stderrPreview: redactedStderr } : {}),
      }
  const previewTruncated = data.previewTruncated === true || preview.outputPreviewTruncated
  const hasLocalEvidenceMetadata = typeof data.localEvidenceTruncated === 'boolean'
  const localEvidenceTruncated = data.localEvidenceTruncated === true
  const hasPreviewMetadata = maxOutputPreviewBytes !== undefined
    || typeof data.previewTruncated === 'boolean'
    || hasLocalEvidenceMetadata
    || typeof data.truncationScope === 'string'
    || typeof data.stdoutPreviewTruncated === 'boolean'
    || typeof data.stderrPreviewTruncated === 'boolean'
    || typeof data.stdoutTruncated === 'boolean'
    || typeof data.stderrTruncated === 'boolean'
  const safeData: Record<string, unknown> = {}
  if (includePreviewText && stdoutCandidate !== undefined) safeData.stdoutPreview = preview.stdoutPreview ?? ''
  if (includePreviewText && stderrCandidate !== undefined) safeData.stderrPreview = preview.stderrPreview ?? ''
  const outputBytes = readFiniteNumber(data.outputBytes)
  if (outputBytes !== undefined) safeData.outputBytes = outputBytes
  const producedOutputBytes = readFiniteNumber(data.producedOutputBytes)
  if (producedOutputBytes !== undefined && producedOutputBytes >= 0) {
    safeData.producedOutputBytes = producedOutputBytes
  }
  if (hasPreviewMetadata) {
    if (preview.maxOutputPreviewBytes !== undefined) {
      safeData.maxOutputPreviewBytes = preview.maxOutputPreviewBytes
    }
    safeData.previewBytes = preview.outputPreviewBytes
    safeData.previewTruncated = previewTruncated
    if (hasLocalEvidenceMetadata) safeData.localEvidenceTruncated = localEvidenceTruncated
    if (typeof data.stdoutPreviewTruncated === 'boolean') {
      safeData.stdoutPreviewTruncated = stdoutPreviewTruncated
    }
    if (typeof data.stderrPreviewTruncated === 'boolean') {
      safeData.stderrPreviewTruncated = stderrPreviewTruncated
    }
    if (hasScopedOutputMetadata) {
      safeData.outputTruncated = stdoutPreviewTruncated
        || stderrPreviewTruncated
        || localEvidenceTruncated
    } else if (data.outputTruncated === true) {
      safeData.outputTruncated = true
    }
    if (previewTruncated || localEvidenceTruncated) {
      safeData.truncationScope = previewTruncated && localEvidenceTruncated
        ? 'both'
        : previewTruncated
          ? 'provider_preview'
          : 'local_evidence'
    }
  } else if (data.outputTruncated === true) {
    // Replay-only legacy results did not distinguish preview from evidence.
    safeData.outputTruncated = true
  }
  return safeData
}

function safeQualityGateTitleForKind(kind: string) {
  switch (kind) {
    case 'diff_check':
      return 'Check diff whitespace'
    case 'typecheck':
      return 'Typecheck workspace'
    case 'test':
      return 'Run focused tests'
    case 'lint':
      return 'Lint workspace'
    case 'build':
      return 'Build workspace'
    case 'manual':
      return 'Manual verification'
    default:
      return undefined
  }
}

function safeQualityGateInstruction(status: string | undefined, nextTemplateId: string | undefined) {
  switch (status) {
    case 'passed':
      return 'Required QualityGate checks are passed; it is safe to report verified status for the changed files.'
    case 'failed':
      return 'A required QualityGate check has failed. Do not claim fully verified status; report the verification failure.'
    case 'blocked':
      return 'A required QualityGate check is blocked. Do not claim fully verified status; report the blocked verification state.'
    case 'running':
      return 'A required QualityGate check is still running. Do not claim fully verified status until it completes.'
    case 'pending':
      return nextTemplateId
        ? `A write completed, but required QualityGate checks are still pending. Run ${nextTemplateId} or report verification as unverified.`
        : 'A write completed, but required QualityGate checks are still pending. Report verification as unverified unless an appropriate check is completed.'
    case 'none':
      return 'No QualityGate checks are currently required for this write.'
    default:
      return undefined
  }
}

function readSafeQualityGateCheckRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^quality_(?:diff_check|typecheck|test|build|lint|manual)_[a-z0-9]+$/.test(value)
    ? value
    : undefined
}

export function safeRuntimeCapabilityDataForModel(value: unknown): unknown {
  return projectCanonicalToolIdentitiesForModel(
    stripUnsafeRuntimeCapabilityModelFields(value),
  )
}

/** Only the Main filesystem owner supplies this envelope. Its authorized file
 * paths and recovery coordinates are business data, not incidental Host paths. */
export function projectWorkspaceFileOutputForModel(output: unknown): unknown {
  const compacted = compactRuntimeCapabilityOutputForModel(output)
  if (!isRecord(compacted) || !isRecord(compacted.data)) return undefined
  const data: Record<string, unknown> = {}
  for (const key of [
    'path', 'content', 'sizeBytes', 'mtimeMs', 'truncated', 'windowed', 'hostReadMode', 'startLine', 'endLine', 'totalLines', 'hasMore', 'nextStartLine',
    'sourceVersion', 'contentFingerprint', 'columnWindow', 'startColumn', 'endColumn', 'totalColumns', 'nextColumn', 'nextRead', 'omittedReads',
    'contentTruncated', 'originalContentLength', 'lineTruncated', 'contentProjection', 'missing', 'ranges',
    'format', 'pageCount', 'startPage', 'endPage', 'nextOffset', 'textLayerOnly', 'textLayer',
    'nbformat', 'nbformatMinor', 'totalCells', 'start', 'offsetUnit', 'cells', 'numberPrecision', 'guidance', 'imageAvailable', 'mediaType', 'width', 'height',
    'created', 'byteLength', 'verified', 'editFormat', 'editCount', 'matchCount', 'replaced', 'edits', 'writeSummary',
    'fromPath', 'toPath', 'moved', 'deleted', 'trashed',
    'sourceAttachment', 'originalPreserved', 'contentDigest', 'status', 'reasonCode', 'message', 'details', 'targetStarted', 'effectState', 'effectEvidenceCode',
    'causeCode', 'errno', 'syscall',
  ]) if (compacted.data[key] !== undefined) data[key] = compacted.data[key]
  if (data.format === 'notebook') return { ok: compacted.ok, toolName: typeof compacted.toolName === 'string' ? resolveCanonicalToolWireName(compacted.toolName) : compacted.toolName, data }
  return projectCanonicalToolIdentitiesForModel({ ok: compacted.ok, toolName: compacted.toolName, data })
}

function stripUnsafeRuntimeCapabilityModelFields(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== 'object') {
    return value
  }
  if (seen.has(value)) {
    return '[Circular]'
  }
  seen.add(value)
  if (Array.isArray(value)) {
    const items = value.map((item) => stripUnsafeRuntimeCapabilityModelFields(item, seen))
    seen.delete(value)
    return items
  }
  const record = value as Record<string, unknown>
  const safeRecord: Record<string, unknown> = {}
  for (const [key, entryValue] of Object.entries(record)) {
    if (RUNTIME_CAPABILITY_MODEL_UNSAFE_DATA_KEYS.has(key)) {
      continue
    }
    safeRecord[key] = stripUnsafeRuntimeCapabilityModelFields(entryValue, seen)
  }
  seen.delete(value)
  return safeRecord
}

export function safeRuntimeTraversalCapabilityDataForModel(output: unknown): unknown {
  const compacted = compactRuntimeCapabilityOutputForModel(output)
  const safeOutput = safeRuntimeCapabilityDataForModel(compacted)
  if (!isRecord(compacted) || !isRecord(compacted.data) || !isRecord(safeOutput)) {
    return safeOutput
  }

  const sourceData = compacted.data
  const safeData = isRecord(safeOutput.data) ? { ...safeOutput.data } : {}
  const rootPath = readSafeGlobResultPath(sourceData.path)
  if (rootPath) {
    safeData.path = rootPath
  }

  const isGlob = compacted.toolName === 'glob_files' || compacted.toolName === resolveCanonicalToolWireName('glob_files')
  if (isGlob) delete safeData.historyNextGlob
  const isSearch = compacted.toolName === 'search_files' || compacted.toolName === resolveCanonicalToolWireName('search_files')
  if (isSearch && sourceData.outputMode === 'content' && Array.isArray(sourceData.rows)) {
    safeData.rows = sourceData.rows.flatMap(value => {
      const row = readGrepContentRow(value)
      const path = row && readSafeGlobResultPath(row.path)
      return row && rootPath && path && isGlobResultPathWithinRoot(rootPath, path) ? [{ ...row, path }] : []
    })
  }
  const pathField = isGlob ? 'matches' : isSearch && sourceData.outputMode === 'count' ? 'counts' : undefined
  const records = pathField && sourceData[pathField]
  if (rootPath && pathField && Array.isArray(records)) {
    const generic = safeData[pathField]
    const genericMatches = Array.isArray(generic) ? generic : []
    safeData[pathField] = records.flatMap((match, index) => {
      if (!isRecord(match)) return []
      const matchPath = readSafeGlobResultPath(match.path)
      if (!matchPath || !isGlobResultPathWithinRoot(rootPath, matchPath)) return []
      const genericMatch = isRecord(genericMatches[index]) ? genericMatches[index] : {}
      return [{
        ...genericMatch,
        path: matchPath,
      }]
    })
  }

  // A skipped item's lexical name came from the authorized directory listing.
  // Keep that name, never an exception's potentially unapproved resolved target.
  if (rootPath && Array.isArray(sourceData.skipped)) {
    safeData.skipped = sourceData.skipped.flatMap((entry) => {
      if (!isRecord(entry)) return []
      const entryPath = readSafeGlobResultPath(entry.path)
      if (!entryPath || !isGlobResultPathWithinRoot(rootPath, entryPath)
        || typeof entry.reasonCode !== 'string' || !/^[A-Za-z0-9_:-]+$/.test(entry.reasonCode)) return []
      return [{ path: entryPath, reasonCode: entry.reasonCode }]
    })
  }

  return projectCanonicalToolIdentitiesForModel({
    ...safeOutput,
    data: safeData,
  })
}


const WINDOWS_DRIVE_HOST_PATH_RE = /[A-Za-z]:[\\/]/
const UNC_BACKSLASH_HOST_PATH_RE = /\\\\[^\\/\s"'`<>|]+\\[^\\/\s"'`<>|]+/
const UNC_FORWARD_HOST_PATH_RE = /\/\/[^/\s"'`<>|]+\/[^/\s"'`<>|]+/
const UNIX_ABSOLUTE_HOST_PATH_RE = /(^|[^\w.-])\/(?!\/)(?:[^/\s"'`<>|]+\/)+[^/\s"'`<>|]+/

function previewLineContainsHostPath(value: string) {
  return WINDOWS_DRIVE_HOST_PATH_RE.test(value)
    || UNC_BACKSLASH_HOST_PATH_RE.test(value)
    || UNC_FORWARD_HOST_PATH_RE.test(value)
    || UNIX_ABSOLUTE_HOST_PATH_RE.test(value)
}

/** Span-scoped forms of the detectors above, used to rewrite the match only. */
const WINDOWS_DRIVE_HOST_PATH_SPAN_RE = /[A-Za-z]:[\\/][^\s"'`<>|]*/g
const UNC_BACKSLASH_HOST_PATH_SPAN_RE = /\\\\[^\\/\s"'`<>|]+\\[^\s"'`<>|]*/g
const UNC_FORWARD_HOST_PATH_SPAN_RE = /\/\/[^/\s"'`<>|]+\/[^\s"'`<>|]*/g
const UNIX_ABSOLUTE_HOST_PATH_SPAN_RE = /(^|[^\w.-])(\/(?!\/)(?:[^/\s"'`<>|]+\/)+[^/\s"'`<>|]+)/g

/**
 * Removes host paths from a command preview without removing the diagnosis.
 *
 * This used to replace the entire line whenever it looked path-like, which
 * deleted the one sentence the model needed: a failed delete reached it as
 * `[host path redacted]` with no indication that the target did not exist, so
 * the model had to guess at its own command's outcome. The path was already
 * known to it — the model supplied it in the tool arguments — while the
 * explanation was not.
 *
 * Redact the matched path spans instead. The surrounding text, which is the
 * actual result, survives. The reference agents do not redact command output at
 * all; this keeps the host-path boundary while restoring the diagnosis.
 */
function redactHostPathsFromPreview(value: string) {
  return sanitizeRuntimeCommandTerminalText(value)
    .split(/(\r\n|\n|\r)/)
    .map((line) => {
      if (line === '\r\n' || line === '\n' || line === '\r') return line
      if (!previewLineContainsHostPath(line)) return line
      return line
        .replace(UNC_BACKSLASH_HOST_PATH_SPAN_RE, '[host path]')
        .replace(UNC_FORWARD_HOST_PATH_SPAN_RE, '[host path]')
        .replace(WINDOWS_DRIVE_HOST_PATH_SPAN_RE, '[host path]')
        .replace(UNIX_ABSOLUTE_HOST_PATH_SPAN_RE, '$1[host path]')
    })
    .join('')
}

function readRuntimeCommandPreviewCandidate(value: unknown): { text: string; truncated: boolean } | undefined {
  if (typeof value !== 'string') return undefined
  const text = /[\uD800-\uDBFF]$/.test(value) ? value.slice(0, -1) : value
  return { text, truncated: false }
}

function readSafeWorkspaceCommandRegistrationRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^workspace-command-registration:[a-f0-9]{8,64}$/i.test(value)
    ? value
    : undefined
}

function readSafeWorkspaceRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.length > 512) {
    return undefined
  }
  if (
    normalized.startsWith('/')
    || /^[A-Za-z]:\//.test(normalized)
    || normalized.split('/').some((segment) => segment === '..')
    || /[\r\n;&|`$<>]/.test(normalized)
    || /(?:^|\s)--[A-Za-z0-9_-]+/.test(normalized)
    || /^(?:npm|npx|git|curl|powershell|pwsh|cmd|node)\s/i.test(normalized)
  ) {
    return undefined
  }
  return normalized
}

function readSafeRuntimeCommandLogPath(value: unknown): string | undefined {
  const normalized = readSafeWorkspaceRelativePath(value)
  if (!normalized) {
    return undefined
  }
  return /^\.hongbaoshu\/runtime\/background-tasks\/[a-z0-9_.:-]{1,160}\.log$/i.test(normalized)
    ? normalized
    : undefined
}

function readSafeRuntimeCommandEvidenceRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^runtime-command-log:[a-z0-9_.:-]{1,160}$/i.test(value)
    ? value
    : undefined
}

function safeRuntimePackageManagerIntrospectionExplanationForModel(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const explanation: Record<string, unknown> = {}
  for (const key of PACKAGE_MANAGER_INTROSPECTION_EXPLANATION_KEYS) {
    const item = value[key]
    if (typeof item === 'boolean') {
      explanation[key] = item
      continue
    }
    if (typeof item === 'string') {
      const safe = key === 'reasonCode'
        ? (/^[a-z0-9_:-]{1,96}$/i.test(item) ? item : undefined)
        : readSafePackageManagerIntrospectionText(item, 800)
      if (safe !== undefined) {
        explanation[key] = safe
      }
    }
  }
  if (Array.isArray(value.nextAllowedActions)) {
    const actions = value.nextAllowedActions
      .map((item) => typeof item === 'string' && /^[a-z0-9_:-]{1,96}$/i.test(item) ? item : null)
      .filter((item): item is string => Boolean(item))
      .slice(0, 6)
    if (actions.length) {
      explanation.nextAllowedActions = actions
    }
  }
  return Object.keys(explanation).length ? explanation : undefined
}

function readSafePackageManagerIntrospectionText(value: unknown, max = 400): string | undefined {
  const text = readBoundedPreview(value)
  if (!text || text.length > max || UNSAFE_PACKAGE_MANAGER_TEXT_RE.test(text)) {
    return undefined
  }
  return text
}

function readSafePackageManagerVersion(value: unknown): string | undefined {
  const text = readSafePackageManagerIntrospectionText(value, 96)
  return text && SAFE_PACKAGE_MANAGER_VERSION_RE.test(text) ? text : undefined
}

function readSafePackageManagerEvidenceRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^runtime-package-manager-introspection-sha256:[a-f0-9]{16,64}$/i.test(value)
    ? value
    : undefined
}

export function safeRuntimeWebFetchCapabilityDataForModel(output: unknown) {
  if (!isRecord(output) || output.toolName !== 'web_fetch') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return undefined
  }
  const safeData: Record<string, unknown> = {}
  const status = readStringEnum(data.status, ['completed', 'blocked', 'failed', 'timeout'] as const)
  if (status) {
    safeData.status = status
  }
  for (const key of ['url', 'finalUrl'] as const) {
    const value = safeRuntimeWebFetchUrlForModel(data[key])
    if (value !== undefined) {
      safeData[key] = value
    }
  }
  for (const key of ['sourceId', 'title', 'contentType', 'fetchedAt', 'reasonCode']) {
    const value = readBoundedPreview(data[key])
    if (value !== undefined) {
      safeData[key] = value
    }
  }
  if (isRecord(data.observation)) {
    const source = readStringEnum(data.observation.source, ['http_response', 'rendered_dom'] as const)
    const representation = readStringEnum(data.observation.representation, ['extracted_html', 'response_body', 'rendered_text'] as const)
    const url = safeRuntimeWebFetchUrlForModel(data.observation.url)
    const capturedAt = readBoundedPreview(data.observation.capturedAt)
    const localTime = readBoundedPreview(data.observation.localTime)
    const timeZone = readBoundedPreview(data.observation.timeZone)
    if (source && representation && url && capturedAt && localTime && timeZone) {
      safeData.observation = { source, representation, url, capturedAt, localTime, timeZone }
    }
  }
  const statusCode = readFiniteNumber(data.statusCode)
  if (statusCode !== undefined) {
    safeData.statusCode = statusCode
  }
  const bytes = readFiniteNumber(data.bytes)
  if (bytes !== undefined) {
    safeData.bytes = bytes
  }
  // The web owner already produced the requested window. A second generic
  // preview cut would lose data and make its continuation/truncation facts lie.
  if (typeof data.excerpt === 'string') safeData.excerpt = data.excerpt
  for (const key of ['message', 'sourceVersion'] as const) {
    const value = readBoundedPreview(data[key])
    if (value !== undefined) safeData[key] = value
  }
  const format = readStringEnum(data.format, ['markdown', 'text', 'source'] as const)
  if (format) safeData.format = format
  for (const key of ['sourceTruncated', 'hasMore'] as const) {
    if (typeof data[key] === 'boolean') safeData[key] = data[key]
  }
  if (isRecord(data.contentRange)) {
    const { start, end, total } = data.contentRange
    if ([start, end, total].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      && Number(start) <= Number(end) && Number(end) <= Number(total)) {
      safeData.contentRange = { start, end, total }
    }
  }
  for (const key of ['nextFetch', 'sourceFetch'] as const) {
    const next = data[key]
    if (!isRecord(next)) continue
    const url = safeRuntimeWebFetchUrlForModel(next.url)
    if (url && typeof next.cursor === 'string' && /^web-fetch:[a-f0-9-]{36}$/.test(next.cursor)
      && typeof next.maxChars === 'number' && Number.isSafeInteger(next.maxChars) && next.maxChars > 0) {
      safeData[key] = { url, cursor: next.cursor, maxChars: next.maxChars }
    }
  }
  if (typeof data.truncated === 'boolean') {
    safeData.truncated = data.truncated
  }
  if (typeof data.retryable === 'boolean') safeData.retryable = data.retryable
  const authentication = readStringEnum(data.authentication, ['github_cli', 'anonymous'] as const)
  if (authentication) safeData.authentication = authentication
  if (typeof data.retryAfterSeconds === 'number' && Number.isFinite(data.retryAfterSeconds) && data.retryAfterSeconds >= 0) {
    safeData.retryAfterSeconds = data.retryAfterSeconds
  }
  if (isRecord(data.rateLimit)) {
    const rateLimit: Record<string, unknown> = {}
    for (const key of ['limit', 'remaining'] as const) {
      const value = data.rateLimit[key]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) rateLimit[key] = value
    }
    if (typeof data.rateLimit.resetAt === 'string' && Number.isFinite(Date.parse(data.rateLimit.resetAt))) rateLimit.resetAt = data.rateLimit.resetAt
    if (Object.keys(rateLimit).length) safeData.rateLimit = rateLimit
  }
  if (isRecord(data.browserRecovery)) {
    const reason = readStringEnum(data.browserRecovery.reason, ['empty_html', 'unlabeled_graphics', 'client_redirect', 'layout_dependent', 'dynamic_content'] as const)
    const url = safeRuntimeWebFetchUrlForModel(data.browserRecovery.url)
    const clientRedirectUrl = safeRuntimeWebFetchUrlForModel(data.browserRecovery.clientRedirectUrl)
    const signals = Array.isArray(data.browserRecovery.signals) ? data.browserRecovery.signals
      .map(value => readStringEnum(value, ['scripted_controls', 'empty_scripted_regions', 'collapsed_controls', 'loading_shell'] as const))
      .filter((value): value is NonNullable<typeof value> => value !== undefined) : []
    if (reason && url) safeData.browserRecovery = { reason, url, ...(clientRedirectUrl ? { clientRedirectUrl } : {}),
      ...(signals.length ? { signals: [...new Set(signals)] } : {}) }
  }
  const diagnostics = isRecord(data.diagnostics) ? data.diagnostics : null
  const proxyDiscoveryStatus = readStringEnum(
    diagnostics?.proxyDiscoveryStatus,
    ['proxy', 'direct', 'unknown', 'failed', 'not_run'] as const,
  )
  if (proxyDiscoveryStatus) {
    safeData.diagnostics = { proxyDiscoveryStatus }
  }
  return Object.keys(safeData).length ? safeData : undefined
}

export function safeRuntimeWebSearchCapabilityDataForModel(output: unknown) {
  if (!isRecord(output) || output.toolName !== 'web_search') {
    return undefined
  }
  const data = isRecord(output.data) ? output.data : null
  if (!data) {
    return undefined
  }
  const safeData: Record<string, unknown> = {}
  const status = readStringEnum(data.status, ['completed', 'blocked', 'disabled', 'failed'] as const)
  if (status) {
    safeData.status = status
  }
  const statusCode = readFiniteNumber(data.statusCode)
  if (status === 'failed' && statusCode !== undefined && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
    safeData.statusCode = statusCode
  }
  const reasonCode = readBoundedPreview(data.reasonCode)
  if (reasonCode && /^[a-z0-9_:-]{1,96}$/i.test(reasonCode)) {
    safeData.reasonCode = reasonCode
  }
  const safeSummary = readBoundedPreview(data.safeSummary)
  if (safeSummary !== undefined) {
    safeData.safeSummary = safeSummary
  }
  const provider = safeRuntimeWebSearchProviderForModel(data.provider)
  if (provider) {
    safeData.provider = provider
  }
  const resultCount = readFiniteNumber(data.resultCount)
  if (resultCount !== undefined) {
    safeData.resultCount = resultCount
  }
  for (const key of ['requestedMaxResults', 'effectiveMaxResults'] as const) {
    const count = readFiniteNumber(data[key])
    if (count !== undefined && Number.isSafeInteger(count) && count > 0) safeData[key] = count
  }
  const nextPage = readFiniteNumber(data.nextPage)
  if (provider?.providerId === 'brave' && nextPage !== undefined && Number.isInteger(nextPage) && nextPage >= 1 && nextPage <= BRAVE_WEB_SEARCH_LAST_PAGE) {
    safeData.nextPage = nextPage
  }
  if (Array.isArray(data.results)) {
    const results = data.results
      .map(value => safeRuntimeWebSearchResultForModel(value, provider?.providerId === 'deepseek'))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    safeData.results = results
  }
  return Object.keys(safeData).length ? safeData : undefined
}

function safeRuntimeWebSearchProviderForModel(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const safeProvider: Record<string, unknown> = {}
  for (const key of ['providerId', 'displayName', 'providerStatus', 'configStatus'] as const) {
    const text = readBoundedPreview(value[key])
    if (text !== undefined) {
      safeProvider[key] = text
    }
  }
  const maxResults = readFiniteNumber(value.maxResults)
  if (maxResults !== undefined) {
    safeProvider.maxResults = maxResults
  }
  return Object.keys(safeProvider).length ? safeProvider : undefined
}

function safeRuntimeWebSearchResultForModel(value: unknown, includeImages: boolean): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const url = safeRuntimeWebFetchUrlForModel(value.url)
  if (!url) {
    return undefined
  }
  const safeResult: Record<string, unknown> = { url }
  if (includeImages) Object.assign(safeResult, projectWebSearchImageFields(value))
  for (const key of ['sourceId', 'title', 'snippet', 'publishedAt'] as const) {
    const text = typeof value[key] === 'string' ? value[key] : undefined
    if (text !== undefined) {
      safeResult[key] = text
    }
  }
  const providerRank = readFiniteNumber(value.providerRank)
  if (providerRank !== undefined) {
    safeResult.providerRank = providerRank
  }
  return safeResult
}

function safeRuntimeWebFetchUrlForModel(value: unknown): string | undefined {
  return projectWebSourceUrl(value)
}

function readStringEnum<const T extends readonly string[]>(value: unknown, allowed: T): T[number] | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T[number] : undefined
}

function readBoundedPreview(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  return value.length > 4000 ? `${value.slice(0, 4000)}…` : value
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
