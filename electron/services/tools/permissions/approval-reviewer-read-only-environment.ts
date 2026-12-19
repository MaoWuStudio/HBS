// SPDX-License-Identifier: MPL-2.0
import { readOnlyIssuer } from './read-only-issuance'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { readSessionAttachmentBytes } from '../../persistence/database/session-file-attachments'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { normalizeExecCommandInput } from '@shared/commands/unifiedExecToolContract'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  isRuntimeCommandAuthorizationDeadlineCurrent,
  readRuntimeCommandSystemUptimeMs,
} from '../runtime-command/runtime-command-authorization-deadline'
import {
  executeRuntimeCommandUnifiedWriteStdin,
  projectRuntimeCommandUnifiedExecInitialPage,
  releaseRuntimeCommandUnifiedExecSession,
} from '../runtime-command/runtime-command-unified-exec-session'
import { registerProviderNeutralCommandPrivateTaskScope } from '../runtime-command/provider-neutral-command-task-scope'
import { revalidateHbsApprovalReviewEvidence, revalidateHbsApprovalReviewTurnBinding, type ResolvedHbsApprovalReviewTurnBinding } from './approval-review-turn-binding'
import type { HbsApprovalReviewFacts } from './approval-reviewer'
import {
  deriveHbsReviewerReadOnlyTurnPermissionState,
  isHbsReviewerReadOnlyPathDenied,
  isIssuedHbsReviewerReadOnlyTurnPermissionState,
  isIssuedHbsTurnPermissionState,
  revalidateHbsTurnPermissionStateFilesystem,
  type HbsTurnPermissionState,
} from './turn-permission-state'

export const APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES = Object.freeze([
  'exec_command',
  'control_command',
  'view_image',
  'read_review_evidence',
] as const)

export type ApprovalReviewerReadOnlyToolName =
  typeof APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES[number]

type ReviewerCommands = Readonly<
  Pick<typeof import('../runtime-command/provider-neutral-command-executor'),
    'executeProviderNeutralCommand' | 'resolveProviderNeutralCommandTaskControl' | 'resolveProviderNeutralCommandUnifiedExecControl'>
  & Pick<typeof import('./authorized-command-plan'), 'issueHbsReviewerReadOnlyAuthorizedCommandPlan'>
>

const issuedEnvironments = readOnlyIssuer()
const boundFacts = new WeakMap<object, Readonly<{
  commands: ReviewerCommands
  parentPermissionState: Readonly<HbsTurnPermissionState>
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>
}>>()


export interface ApprovalReviewerReadOnlyEnvironmentResult {
  readonly status: 'completed' | 'unavailable'
  readonly reasonCode?: string
  readonly message?: string
  readonly providerData?: unknown
}

export interface ApprovalReviewerReadOnlyEnvironmentExecution {
  readonly result: Readonly<ApprovalReviewerReadOnlyEnvironmentResult>
  /** Descriptor-pinned bytes; the AI owner performs Provider-specific sidecar projection. */
  readonly imageBytes?: Buffer
}

export interface ApprovalReviewerReadOnlyEnvironment {
  readonly owner: 'main-approval-reviewer'
  readonly sessionId: string
  readonly parentTurnId: string
  readonly workspaceRoot: string
  readonly deadlineAt: string
  readonly network: 'parent-restricted-or-offline'
  execute(input: Readonly<{
    toolName: ApprovalReviewerReadOnlyToolName
    callId: string
    args: Readonly<Record<string, unknown>>
    signal?: AbortSignal
  }>): Promise<Readonly<ApprovalReviewerReadOnlyEnvironmentExecution>>
  close(): Promise<void>
}

function unavailable(reasonCode: string, message = reasonCode): ApprovalReviewerReadOnlyEnvironmentExecution {
  return Object.freeze({
    result: Object.freeze({ status: 'unavailable', reasonCode, message }),
  })
}

function boundedString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string' || value.includes('\0')) return null
  const normalized = value.trim()
  return normalized && normalized.length <= maxChars ? normalized : null
}

function hostPathApi(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function sameOrInside(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = hostPathApi(platform)
  const normalizedRoot = api.normalize(root)
  const normalizedCandidate = api.normalize(candidate)
  if (platform === 'win32'
    ? normalizedRoot.toLowerCase() === normalizedCandidate.toLowerCase()
    : normalizedRoot === normalizedCandidate) return true
  const relative = api.relative(normalizedRoot, normalizedCandidate)
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${api.sep}`)
    && !api.isAbsolute(relative)
}

function stableFileIdentity(stats: fs.BigIntStats) {
  return Object.freeze({
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    birthtimeNs: stats.birthtimeNs.toString(),
    mtimeNs: stats.mtimeNs.toString(),
    size: stats.size.toString(),
    nlink: stats.nlink.toString(),
  })
}

function sameFileIdentity(left: ReturnType<typeof stableFileIdentity>, right: ReturnType<typeof stableFileIdentity>) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function readReviewerImage(
  permissionState: Readonly<HbsTurnPermissionState>,
  requestedPath: unknown,
): Readonly<{ relativePath: string; bytes: Buffer }> {
  const requested = boundedString(requestedPath, 32_768)
  if (!requested) throw new Error('approval_reviewer_view_image_path_invalid')
  const api = hostPathApi(permissionState.platform)
  const canonicalRoot = fs.realpathSync.native(permissionState.workspaceRoot)
  const absolute = api.isAbsolute(requested)
    ? api.normalize(requested)
    : api.resolve(canonicalRoot, requested)
  if (isHbsReviewerReadOnlyPathDenied(permissionState, api.normalize(absolute))) {
    throw new Error('approval_reviewer_view_image_parent_read_denied')
  }
  const canonicalPath = fs.realpathSync.native(absolute)
  if (isHbsReviewerReadOnlyPathDenied(permissionState, canonicalPath)) {
    throw new Error('approval_reviewer_view_image_parent_read_denied')
  }
  const pathIdentity = fs.lstatSync(canonicalPath, { bigint: true })
  if (!pathIdentity.isFile() || pathIdentity.isSymbolicLink() || pathIdentity.nlink < 1n) {
    throw new Error('approval_reviewer_view_image_not_regular_file')
  }
  const descriptor = fs.openSync(canonicalPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const descriptorIdentity = fs.fstatSync(descriptor, { bigint: true })
    if (!sameFileIdentity(stableFileIdentity(pathIdentity), stableFileIdentity(descriptorIdentity))) {
      throw new Error('approval_reviewer_view_image_identity_changed')
    }
    if (descriptorIdentity.size <= 0n) {
      throw new Error('approval_reviewer_view_image_size_invalid')
    }
    const bytes = fs.readFileSync(descriptor)
    const committedDescriptor = fs.fstatSync(descriptor, { bigint: true })
    const committedPath = fs.lstatSync(canonicalPath, { bigint: true })
    if (
      !sameFileIdentity(stableFileIdentity(descriptorIdentity), stableFileIdentity(committedDescriptor))
      || !sameFileIdentity(stableFileIdentity(descriptorIdentity), stableFileIdentity(committedPath))
      || (permissionState.platform === 'win32'
        ? fs.realpathSync.native(canonicalPath).toLowerCase() !== canonicalPath.toLowerCase()
        : fs.realpathSync.native(canonicalPath) !== canonicalPath)
    ) throw new Error('approval_reviewer_view_image_identity_changed')
    return Object.freeze({
      relativePath: sameOrInside(canonicalRoot, canonicalPath, permissionState.platform)
        ? api.relative(canonicalRoot, canonicalPath) || '.'
        : canonicalPath,
      bytes,
    })
  } finally {
    fs.closeSync(descriptor)
  }
}

export function bindReviewerEnvironment(
  facts: Readonly<HbsApprovalReviewFacts>,
  parentPermissionState: unknown,
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  commands: ReviewerCommands,
): boolean {
  if (
    !isIssuedHbsTurnPermissionState(parentPermissionState)
    || parentPermissionState.reviewer !== 'reviewer'
    || parentPermissionState.sessionId !== facts.sessionId
    || parentPermissionState.turnId !== facts.turnId
    || parentPermissionState.stateDigest !== facts.permissionStateDigest
    || parentPermissionState.approvalReviewBindingDigest !== facts.reviewBindingDigest
    || binding.digest !== facts.reviewBindingDigest
    || binding.reviewerOwner.digest !== facts.reviewerOwnerDigest
    || !revalidateHbsTurnPermissionStateFilesystem(parentPermissionState)
    || !Number.isFinite(Date.parse(facts.expiresAt))
    || Date.parse(facts.expiresAt) <= Date.now()
  ) return false
  boundFacts.set(facts, Object.freeze({ parentPermissionState, binding, commands }))
  return true
}

export function createApprovalReviewerReadOnlyEnvironment(input: Readonly<{
  facts: Readonly<HbsApprovalReviewFacts>
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>
  deadlineMs: number
}>): Readonly<ApprovalReviewerReadOnlyEnvironment> | null {
  const bound = boundFacts.get(input.facts)
  boundFacts.delete(input.facts)
  if (
    !bound
    || bound.binding !== input.binding
    || bound.binding.digest !== input.facts.reviewBindingDigest
    || !Number.isSafeInteger(input.deadlineMs)
  ) return null
  const expiresAtMs = Math.min(input.deadlineMs, Date.parse(input.facts.expiresAt))
  const remainingMs = expiresAtMs - Date.now()
  if (remainingMs <= 0) return null
  const reviewerTurnId = `review:${input.facts.requestId}:${randomUUID()}`
  const derived = deriveHbsReviewerReadOnlyTurnPermissionState({
    parentPermissionState: bound.parentPermissionState,
    reviewBinding: bound.binding,
    reviewerTurnId,
  })
  if (derived.status !== 'ready' || !isIssuedHbsReviewerReadOnlyTurnPermissionState(derived.state)) {
    return null
  }
  const permissionState = derived.state
  const executionContext: ToolExecutionContext = Object.freeze({
    contextId: `approval-reviewer:${input.facts.requestId}:${randomUUID()}`,
    sessionId: permissionState.sessionId,
    actor: 'system',
    workspaceId: permissionState.workspaceId,
    workspaceRoot: permissionState.workspaceRoot,
    runPosture: 'normal-task',
    persistence: 'runtime',
    source: 'explicit',
  })
  const releaseTaskScope = registerProviderNeutralCommandPrivateTaskScope(executionContext)
  const expiresAtUptimeMs = readRuntimeCommandSystemUptimeMs() + remainingMs
  const taskIds = new Set<string>()
  const unifiedSessionIds = new Set<number>()
  let closed = false
  let callSequence = 0
  const deadlineCurrent = () => !closed && isRuntimeCommandAuthorizationDeadlineCurrent({
    wallClockExpiresAtMs: expiresAtMs,
    uptimeExpiresAtMs: expiresAtUptimeMs,
    wallClockNowMs: Date.now(),
    uptimeNowMs: readRuntimeCommandSystemUptimeMs(),
  })

  const environment: ApprovalReviewerReadOnlyEnvironment = Object.freeze({
    owner: 'main-approval-reviewer' as const,
    sessionId: permissionState.sessionId,
    parentTurnId: bound.parentPermissionState.turnId,
    workspaceRoot: permissionState.workspaceRoot,
    deadlineAt: new Date(expiresAtMs).toISOString(),
    network: 'parent-restricted-or-offline' as const,
    async execute(request: Readonly<{
      toolName: ApprovalReviewerReadOnlyToolName
      callId: string
      args: Readonly<Record<string, unknown>>
      signal?: AbortSignal
    }>) {
      if (
        !issuedEnvironments.current(environment, request.signal, deadlineCurrent)
        || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
        || !revalidateHbsTurnPermissionStateFilesystem(bound.parentPermissionState)
      ) {
        return unavailable('approval_reviewer_environment_closed')
      }
      if (!APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES.includes(request.toolName)) {
        return unavailable('approval_reviewer_tool_not_allowed')
      }
      if (request.toolName === 'read_review_evidence') {
        const entries = input.facts.reviewEvidenceContext.untrustedContext.entries
        const { index, offset = 0, length } = request.args
        if (index === undefined) return Object.freeze({ result: Object.freeze({ status: 'completed', providerData: entries.map((entry, index) => ({ index, kind: entry.kind, role: entry.role, toolName: entry.toolName, characters: entry.content.length })) }) })
        if (!Number.isSafeInteger(index) || Number(index) < 0 || !entries[Number(index)]
          || !Number.isSafeInteger(offset) || Number(offset) < 0
          || (length !== undefined && (!Number.isSafeInteger(length) || Number(length) < 1))) return unavailable('approval_reviewer_evidence_range_invalid')
        const entry = entries[Number(index)]
        const end = length === undefined ? entry.content.length : Number(offset) + Number(length)
        return Object.freeze({ result: Object.freeze({ status: 'completed', providerData: {
          index, kind: entry.kind, role: entry.role, toolName: entry.toolName,
          content: entry.content.slice(Number(offset), end), totalCharacters: entry.content.length,
          ...(end < entry.content.length ? { nextOffset: end } : {}),
        } }) })
      }
      if (request.toolName === 'view_image') {
        try {
          const requested = request.args.path
          let image: Readonly<{ relativePath: string; bytes: Buffer }>
          if (isChatAttachmentReadAddress(requested)) {
            const binding = bound.binding
            const row = binding.reviewBoundarySource.boundUserContextRows.find(user => user.images?.some(ref => ref.path === requested))
            const ref = row?.images?.find(candidate => candidate.path === requested)
            if (!ref || !row || !revalidateHbsApprovalReviewTurnBinding(binding, binding)) {
              return unavailable('approval_reviewer_attachment_outside_bound_messages')
            }
            const attachment = await readSessionAttachmentBytes(binding.sessionId, requested)
            if (attachment.messageId !== row.messageId || createHash('sha256').update(attachment.bytes).digest('hex') !== ref.sha256
              || !deadlineCurrent() || request.signal?.aborted || !revalidateHbsApprovalReviewTurnBinding(binding, binding)
              || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
              || !revalidateHbsApprovalReviewEvidence(binding, input.facts.reviewEvidenceContext)) return unavailable('approval_reviewer_attachment_changed')
            image = { relativePath: ref.path, bytes: attachment.bytes }
          } else {
            image = readReviewerImage(permissionState, requested)
          }
          return Object.freeze({
            result: Object.freeze({
              status: 'completed',
              providerData: Object.freeze({
                path: image.relativePath,
                byteLength: image.bytes.byteLength,
                imageAvailable: true,
              }),
            }),
            imageBytes: image.bytes,
          })
        } catch (error) {
          return unavailable(
            error instanceof Error ? error.message : 'approval_reviewer_view_image_failed',
          )
        }
      }
      if (request.toolName === 'control_command') {
        try {
          const output = await executeRuntimeCommandUnifiedWriteStdin({
            args: request.args,
            executionContext,
            allowedSessionIds: unifiedSessionIds,
            resolveControl: bound.commands.resolveProviderNeutralCommandUnifiedExecControl,
          })
          return Object.freeze({
            result: Object.freeze({
              status: 'completed',
              providerData: output,
            }),
          })
        } catch {
          return unavailable('approval_reviewer_write_stdin_failed')
        }
      }

      const normalizedExec = normalizeExecCommandInput(request.args)
      if (
        normalizedExec.status !== 'normalized'
        || normalizedExec.input.sandbox_permissions !== undefined
        || normalizedExec.input.justification !== undefined
        || (normalizedExec.input.unified_exec?.environmentId !== undefined
          && normalizedExec.input.unified_exec.environmentId !== permissionState.environmentId)
      ) return unavailable('approval_reviewer_exec_command_invalid')
      const requestedWorkdir = normalizedExec.input.workdir === undefined
        ? permissionState.environment.cwd
        : boundedString(normalizedExec.input.workdir, 32_768)
      if (!requestedWorkdir) return unavailable('approval_reviewer_exec_command_invalid')
      let canonicalWorkdir: string
      try {
        const api = hostPathApi(permissionState.platform)
        canonicalWorkdir = fs.realpathSync.native(api.isAbsolute(requestedWorkdir)
          ? requestedWorkdir
          : api.resolve(permissionState.environment.cwd, requestedWorkdir))
      } catch {
        return unavailable('approval_reviewer_exec_command_workdir_invalid')
      }
      callSequence += 1
      const commandArgs = Object.freeze({
        ...normalizedExec.input,
        workdir: canonicalWorkdir,
        run_in_background: true,
        timeout: Math.max(1, Math.ceil((expiresAtMs - Date.now()) / 1_000)),
      })
      const plan = bound.commands.issueHbsReviewerReadOnlyAuthorizedCommandPlan({
        permissionState,
        providerToolCallIdentity: JSON.stringify([input.facts.requestId, request.callId, callSequence]),
        capabilityId: 'approval-reviewer.exec-command',
        args: commandArgs,
        canonicalWorkdir,
        authorizationExpiresAt: new Date(expiresAtMs).toISOString(),
        authorizationExpiresAtUptimeMs: expiresAtUptimeMs,
      })
      if (!plan) return unavailable('approval_reviewer_exec_command_plan_unavailable')
      const result = await bound.commands.executeProviderNeutralCommand({
        executionContext,
        authorizationPlan: plan,
        ...(request.signal ? { signal: request.signal } : {}),
      })
      const taskId = 'taskId' in result.data && typeof result.data.taskId === 'string' ? result.data.taskId : undefined
      if (taskId) taskIds.add(taskId)
      const page = projectRuntimeCommandUnifiedExecInitialPage(executionContext, result.data, normalizedExec.input.unified_exec?.maxOutputTokens)
      if (page.session_id) unifiedSessionIds.add(page.session_id)
      return Object.freeze({
        result: Object.freeze({
          status: 'completed',
          providerData: Object.freeze({ ...result, data: Object.freeze({ ...result.data, ...page }),
            ...(page.session_id ? { session_id: page.session_id } : {}) }),
        }),
      })
    },
    async close() {
      if (closed) return
      closed = true
      await Promise.allSettled([...taskIds].map(async (taskId) => {
        const control = bound.commands.resolveProviderNeutralCommandTaskControl(executionContext, taskId)
        if (control) await control.cancel()
      }))
      taskIds.clear()
      for (const sessionId of unifiedSessionIds) {
        releaseRuntimeCommandUnifiedExecSession(sessionId)
      }
      unifiedSessionIds.clear()
      releaseTaskScope()
    },
  })
  issuedEnvironments.issue(environment)
  return environment
}

export function isIssuedApprovalReviewerReadOnlyEnvironment(
  value: unknown,
): value is Readonly<ApprovalReviewerReadOnlyEnvironment> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedEnvironments.current(value as object)
}
