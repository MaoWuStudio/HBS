// SPDX-License-Identifier: MPL-2.0
import { sliceUtf8Prefix, sliceUtf8Suffix } from '@shared/runtime/utf8'
import { isBrowserActionEvidence, type BrowserActionEvidence } from '@shared/browser/browserActionEvidence'
import { isApprovalBuiltinToolName, type ApprovalBuiltinToolName } from '@shared/permissions/permissionApprovalSettings'
import { isSettingValue, type SettingChange } from '@shared/settings/settingsOperations'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { HbsTurnPermissionState } from './turn-permission-state'

import {
  describeHbsApprovalReviewerLocalLimit,
  projectHbsCommandApprovalReviewerFailure,
  type HbsCommandApprovalReviewerFailure,
} from '@shared/commands/commandApprovalFailure'
import type { HbsPermissionProfileId } from '@shared/permissions/permissionProfiles'
import {
  issueHbsApprovalReviewerFinalOutputSchema,
  parseHbsApprovalReviewPayload,
  type HostFinalOutputJsonSchema,
} from '../../providers/protocol/provider-final-output-schema'
import {
  isIssuedHbsApprovalReviewEvidence,
  revalidateHbsApprovalReviewTurnBinding,
  type HbsApprovalReviewAuthorizationContext,
  type HbsApprovalReviewEvidenceSnapshot,
  type HbsApprovalReviewerOwnerSnapshot,
  type ResolvedHbsApprovalReviewTurnBinding,
} from './approval-review-turn-binding'
import {
  APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES,
  createApprovalReviewerReadOnlyEnvironment,
  type ApprovalReviewerReadOnlyEnvironment,
  type ApprovalReviewerReadOnlyToolName,
} from './approval-reviewer-read-only-environment'
import { createHbsToolInvocationDigest } from './baseline-tool-execution-grant'
import { HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT } from './approval-reviewer-host-authorization-overlay'
import { createApprovalReviewDiagnostics, type ApprovalReviewerProgress } from './approval-review-diagnostics'
import { projectApprovalReviewEvidence } from './approval-review-evidence-projection'
import type { ApprovalReviewReuseScope } from './approval-review-preparation'
import {
  buildHbsGuardianReviewUserPrompt
} from './approval-reviewer-prompt'

const approvalReviewFactsBrand: unique symbol = Symbol('hbs-approval-review-facts')
const approvalReviewerDecisionBrand: unique symbol = Symbol('hbs-approval-reviewer-decision')
const issuedFacts = new WeakSet<object>()
const issuedDecisions = new WeakSet<object>()
const issuedCompletionFailures = new WeakSet<object>()

const DEFAULT_REVIEW_TIMEOUT_MS = 90_000
const MAX_REVIEW_ATTEMPTS = 3

export type HbsApprovalReviewRequestKind =
  | 'command'
  | 'full_access'
  | 'mcp_tool_call'
  | 'settings_change'
  | 'file_operations'
  | 'builtin_tool'

export interface HbsApprovalReviewMcpToolCall {
  readonly server: string
  readonly toolName: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly toolDescription?: string
  readonly annotations: Readonly<{
    readonly destructiveHint?: boolean
    readonly openWorldHint?: boolean
    readonly readOnlyHint?: boolean
  }>
}

export interface HbsApprovalReviewFacts {
  readonly [approvalReviewFactsBrand]: true
  readonly schemaVersion: 1
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly principalKind: 'root-agent'
  readonly principalId: string
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
  readonly permissionStateDigest: `sha256:${string}`
  readonly reviewBindingDigest: `sha256:${string}`
  readonly authorizationContextDigest: `sha256:${string}`
  readonly reviewerOwnerDigest: `sha256:${string}`
  readonly authorizationContext: Readonly<HbsApprovalReviewAuthorizationContext>
  readonly reviewEvidenceContextDigest: `sha256:${string}`
  readonly reviewEvidenceContext: Readonly<HbsApprovalReviewEvidenceSnapshot>
  /** Main-projected explicit parent-Turn deny-read rules; evidence, never authority. */
  readonly parentTurnDeniedReadPolicy: readonly string[]
  readonly requestKind: HbsApprovalReviewRequestKind
  readonly command: string
  readonly canonicalWorkdir: string
  readonly workdirOutsideWorkspace: boolean
  readonly justification?: string
  /** Main-bound originating parent-turn model, distinct from the Guardian reviewer model. */
  readonly originatingModel?: string
  /** Internal context for a retry of the same action. */
  readonly retryReason?: string
  readonly activeProfileId: HbsPermissionProfileId
  readonly requestedProfileId?: ':danger-full-access'
  readonly mcpToolCall?: Readonly<HbsApprovalReviewMcpToolCall>
  readonly browserActionEvidence?: Readonly<BrowserActionEvidence>
  readonly builtinToolCall?: Readonly<{ tool: ApprovalBuiltinToolName; arguments: Readonly<Record<string, unknown>> }>
  readonly settingsChange?: Readonly<{ changes: readonly SettingChange[] }>
  readonly fileOperations?: Readonly<{ tool: 'file_move' | 'file_delete'; items: readonly import('@shared/workspace/fileBatchOperations').FileOperationPreview[] }>
  readonly expiresAt: string
  readonly factsDigest: `sha256:${string}`
}

export interface HbsApprovalReviewerDecision {
  readonly [approvalReviewerDecisionBrand]: true
  readonly schemaVersion: 1
  readonly requestId: string
  readonly factsDigest: `sha256:${string}`
  readonly decision: 'approve' | 'deny'
  readonly status: 'completed' | 'timed_out' | 'failed_closed' | 'aborted'
  /** Null unless the reviewer completed a valid assessment. */
  readonly riskLevel: 'low' | 'medium' | 'high' | 'critical' | null
  /** Null unless the reviewer completed a valid assessment. */
  readonly userAuthorization: 'unknown' | 'low' | 'medium' | 'high' | null
  /** Host authorization overlay result; null unless the reviewer completed a valid assessment. */
  readonly authorizationDisposition:
    | 'explicitly_denied'
    | 'not_explicitly_denied'
    | null
  /** An explicit policy denial, including Host-enforced execution denial, counts toward the Turn circuit breaker. */
  readonly explicitDenial: boolean
  readonly attemptCount: number
  readonly rationale: string
  /** Safe Host projection only; never contains a raw Provider message, body, URL, or credential. */
  readonly reviewerFailure?: HbsCommandApprovalReviewerFailure
}

type HbsApprovalReviewerCompletionFailure = Omit<HbsCommandApprovalReviewerFailure, 'attempt'>

interface IssuedHbsApprovalReviewerCompletionError extends Error {
  readonly reviewerFailure: Readonly<HbsApprovalReviewerCompletionFailure>
}

export function createHbsApprovalReviewerFailure(input: Readonly<{
  phase: HbsCommandApprovalReviewerFailure['phase']
  code: unknown
  retryable: boolean
  attempt: number
  httpStatus?: unknown
  providerCode?: unknown
  errorType?: unknown
}>): HbsCommandApprovalReviewerFailure {
  const candidate = {
    phase: input.phase,
    code: input.code,
    retryable: input.retryable === true,
    attempt: Number.isSafeInteger(input.attempt) && input.attempt >= 0
      ? Math.min(input.attempt, MAX_REVIEW_ATTEMPTS)
      : 0,
    httpStatus: input.httpStatus,
    providerCode: input.providerCode,
    errorType: input.errorType,
  }
  const projected = projectHbsCommandApprovalReviewerFailure(candidate)
    ?? projectHbsCommandApprovalReviewerFailure({
      ...candidate,
      code: 'hbs_approval_reviewer_failure',
    })
  return projected ?? Object.freeze({
    phase: input.phase,
    code: 'hbs_approval_reviewer_failure',
    retryable: false,
    attempt: 0,
  })
}

/**
 * Creates the only completion error whose Provider diagnostics the Reviewer accepts.
 * Arbitrary thrown objects cannot forge this provenance because issuance is tracked by identity.
 */
export function issueHbsApprovalReviewerCompletionError(input: Readonly<{
  phase: Extract<HbsCommandApprovalReviewerFailure['phase'], 'provider_completion' | 'response_collection'>
  code: unknown
  retryable: boolean
  httpStatus?: unknown
  providerCode?: unknown
  errorType?: unknown
}>): Error {
  const projected = createHbsApprovalReviewerFailure({ ...input, attempt: 0 })
  const reviewerFailure = Object.freeze({
    phase: projected.phase,
    code: projected.code,
    retryable: projected.retryable,
    ...(projected.httpStatus !== undefined ? { httpStatus: projected.httpStatus } : {}),
    ...(projected.providerCode ? { providerCode: projected.providerCode } : {}),
    ...(projected.errorType ? { errorType: projected.errorType } : {}),
  })
  const error = Object.assign(new Error(projected.code), { reviewerFailure })
  issuedCompletionFailures.add(error)
  return error
}

function issuedCompletionFailure(
  error: unknown,
): Readonly<HbsApprovalReviewerCompletionFailure> | null {
  return Boolean(error)
    && typeof error === 'object'
    && issuedCompletionFailures.has(error as object)
    ? (error as IssuedHbsApprovalReviewerCompletionError).reviewerFailure
    : null
}

export interface HbsApprovalReviewerCompletionRequest {
  readonly requestId: string
  readonly attempt?: number
  readonly sessionId: string
  readonly systemPrompt: string
  readonly userPrompt: string
  readonly signal: AbortSignal
  readonly allowedTools: readonly ApprovalReviewerReadOnlyToolName[]
  /** Main-only private read-only owner; never serialized to Provider or Renderer. */
  readonly reviewerReadOnlyEnvironment: Readonly<ApprovalReviewerReadOnlyEnvironment>
  readonly finalOutputJsonSchema: Readonly<HostFinalOutputJsonSchema>
  /** Stable Guardian V2 classifier model override. */
  readonly model?: string
  /** Stable Guardian V2 classifier reasoning effort. */
  readonly reasoningEffort?: string
  /** Main-only immutable owner. It is not serialized into either prompt. */
  readonly reviewerOwner: Readonly<HbsApprovalReviewerOwnerSnapshot>
  readonly reuseScope?: Readonly<ApprovalReviewReuseScope>
  /** Main-only progress, never serialized into Provider prompts or requests. */
  readonly onProgress?: (update: Readonly<ApprovalReviewerProgress>) => void
}

export type HbsApprovalReviewerCompletionPort = (
  input: Readonly<HbsApprovalReviewerCompletionRequest>,
) => Promise<string>

export interface HbsApprovalReviewer {
  review(
    facts: Readonly<HbsApprovalReviewFacts>,
    binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
    signal?: AbortSignal,
  ): Promise<Readonly<HbsApprovalReviewerDecision>>
}

type UnbrandedFacts = Omit<HbsApprovalReviewFacts, typeof approvalReviewFactsBrand | 'factsDigest'>

function canonicalFactsJson(facts: UnbrandedFacts): string {
  return JSON.stringify({
    schemaVersion: facts.schemaVersion,
    requestId: facts.requestId,
    sessionId: facts.sessionId,
    turnId: facts.turnId,
    principalKind: facts.principalKind,
    principalId: facts.principalId,
    providerToolCallIdentity: facts.providerToolCallIdentity,
    capabilityId: facts.capabilityId,
    invocationDigest: facts.invocationDigest,
    permissionStateDigest: facts.permissionStateDigest,
    reviewBindingDigest: facts.reviewBindingDigest,
    authorizationContextDigest: facts.authorizationContextDigest,
    reviewerOwnerDigest: facts.reviewerOwnerDigest,
    authorizationContext: facts.authorizationContext,
    reviewEvidenceContextDigest: facts.reviewEvidenceContextDigest,
    reviewEvidenceContext: facts.reviewEvidenceContext,
    parentTurnDeniedReadPolicy: facts.parentTurnDeniedReadPolicy,
    requestKind: facts.requestKind,
    command: facts.command,
    canonicalWorkdir: facts.canonicalWorkdir,
    workdirOutsideWorkspace: facts.workdirOutsideWorkspace,
    justification: facts.justification,
    originatingModel: facts.originatingModel ?? null,
    retryReason: facts.retryReason ?? null,
    activeProfileId: facts.activeProfileId,
    requestedProfileId: facts.requestedProfileId ?? null,
    mcpToolCall: facts.mcpToolCall ?? null,
    ...(facts.builtinToolCall ? { builtinToolCall: facts.builtinToolCall } : {}),
    ...(facts.settingsChange ? { settingsChange: facts.settingsChange } : {}),
    ...(facts.fileOperations ? { fileOperations: facts.fileOperations } : {}),
    expiresAt: facts.expiresAt,
  })
}

function digestFacts(facts: UnbrandedFacts): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(canonicalFactsJson(facts)).digest('hex')}`
}

function validIdentity(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value === value.trim()
    && !/[\0\r\n]/u.test(value)
}

function validProviderToolCallIdentity(value: unknown): value is string {
  return typeof value === 'string'
}

function validText(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && !value.includes('\0')
}

function validDigest(value: unknown): value is `sha256:${string}` {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value)
}

function freezeMcpJson(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(freezeMcpJson))
  if (!value || typeof value !== 'object') return value
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => (
    [key, freezeMcpJson(item)]
  ))))
}

function deepFreezeMcpToolCall(
  input: Readonly<HbsApprovalReviewMcpToolCall>,
): Readonly<HbsApprovalReviewMcpToolCall> {
  return Object.freeze({
    server: input.server,
    toolName: input.toolName,
    arguments: freezeMcpJson(input.arguments) as Readonly<Record<string, unknown>>,
    ...(input.toolDescription ? { toolDescription: input.toolDescription } : {}),
    annotations: Object.freeze({ ...input.annotations }),
  })
}

function validRequestSpecificFacts(input: Readonly<UnbrandedFacts>): boolean {
  if (["requestedFilesystemPermission","requestedAdditionalPermissions","environmentId","scope","strictAutoReview","networkAccess"].some(key => Object.hasOwn(input, key))) return false
  if (input.requestKind === 'builtin_tool') {
    const call = input.builtinToolCall
    return Boolean(call && isApprovalBuiltinToolName(call.tool) && call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
      && input.command === call.tool && input.mcpToolCall === undefined && input.settingsChange === undefined && input.fileOperations === undefined && input.requestedProfileId === undefined
      && createHbsToolInvocationDigest(input.capabilityId, call.arguments) === input.invocationDigest)
  }
  if (input.builtinToolCall !== undefined) return false
  if (input.requestKind === 'file_operations') {
    const operation = input.fileOperations
    return Boolean(operation) && (operation!.tool === 'file_move' || operation!.tool === 'file_delete') && input.command === operation!.tool
      && Array.isArray(operation!.items) && operation!.items.length > 0 && operation!.items.every(item => validText(item.path) && validText(item.revision)
        && (item.kind === 'file' || item.kind === 'directory') && (operation!.tool === 'file_delete' ? item.operation === 'delete' && item.destinationPath === undefined : (item.operation === 'move' || item.operation === 'rename') && validText(item.destinationPath)))
      && input.settingsChange === undefined && input.requestedProfileId === undefined && input.mcpToolCall === undefined
      && createHbsToolInvocationDigest(input.capabilityId, operation) === input.invocationDigest
  }
  if (input.fileOperations !== undefined) return false
  if (input.requestKind === 'settings_change') {
    const change = input.settingsChange
    return input.command === 'update_settings' && Boolean(change) && Array.isArray(change!.changes) && change!.changes.length > 0
      && change!.changes.every(entry => validIdentity(entry.key) && validText(entry.label) && isSettingValue(entry.before) && isSettingValue(entry.after))
      && input.requestedProfileId === undefined && input.mcpToolCall === undefined
      && createHbsToolInvocationDigest(input.capabilityId, { changes: change!.changes }) === input.invocationDigest
  }
  if (input.settingsChange !== undefined) return false
  if (input.requestKind === 'mcp_tool_call') {
    const mcp = input.mcpToolCall
    const annotations = mcp?.annotations
    return input.requestedProfileId === undefined && Boolean(mcp)
      && validIdentity(mcp!.server) && validIdentity(mcp!.toolName)
      && Boolean(mcp!.arguments) && typeof mcp!.arguments === 'object' && !Array.isArray(mcp!.arguments)
      && (mcp!.toolDescription === undefined || validText(mcp!.toolDescription))
      && Boolean(annotations) && Object.entries(annotations!).every(([key, value]) => value === undefined || ((key === 'destructiveHint' || key === 'openWorldHint' || key === 'readOnlyHint' || key === 'idempotentHint') && typeof value === 'boolean') || (key === 'title' && typeof value === 'string'))
      && createHbsToolInvocationDigest(input.capabilityId, mcp!.arguments) === input.invocationDigest
  }
  if (input.mcpToolCall !== undefined) return false
  return input.requestKind === 'command'
    ? input.requestedProfileId === undefined
    : input.requestKind === 'full_access' && input.requestedProfileId === ':danger-full-access'
}

function validAuthorizationContext(
  value: unknown,
): value is Readonly<HbsApprovalReviewAuthorizationContext> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const context = value as Partial<HbsApprovalReviewAuthorizationContext>
  const anchor = context.authorizationAnchor
  const untrustedContext = context.untrustedContext
  return Boolean(anchor)
    && typeof anchor === 'object'
    && anchor.kind === 'exact_source_bound_current_user_task'
    && validIdentity(anchor.sourceMessageId)
    && anchor.sourceKind === 'persisted_user_message'
    && validIdentity(anchor.userMessageId)
    && typeof anchor.currentUserTask === 'string'
    && anchor.currentUserTask.length > 0
    && !anchor.currentUserTask.includes('\0')
    && typeof anchor.truncated === 'boolean'
    && Boolean(untrustedContext)
    && typeof untrustedContext === 'object'
    && Array.isArray(untrustedContext.entries)
    && untrustedContext.entries.every((entry) => (
      Boolean(entry)
      && typeof entry === 'object'
      && (entry.kind === 'message' || entry.kind === 'tool_call' || entry.kind === 'tool_result')
      && (entry.role === 'context_user'
        || entry.role === 'context_assistant'
        || entry.role === 'context_tool')
      && (entry.kind === 'message') === (entry.role !== 'context_tool')
      && (entry.toolName === undefined
        || (typeof entry.toolName === 'string' && entry.toolName.length <= 512))
      && typeof entry.content === 'string'
      && !entry.content.includes('\0')
    ))
    && typeof untrustedContext.truncated === 'boolean'
    && validDigest(context.digest)
    && context.digest === `sha256:${createHash('sha256').update(JSON.stringify({
      authorizationAnchor: anchor,
      untrustedContext,
    }), 'utf8').digest('hex')}`
}

export function issueHbsApprovalReviewFacts(
  input: Readonly<UnbrandedFacts>,
): Readonly<HbsApprovalReviewFacts> | null {
  if (
    input.schemaVersion !== 1
    || !validIdentity(input.requestId)
    || !validIdentity(input.sessionId)
    || !validIdentity(input.turnId)
    || input.principalKind !== 'root-agent'
    || !validIdentity(input.principalId)
    || !validProviderToolCallIdentity(input.providerToolCallIdentity)
    || !validIdentity(input.capabilityId)
    || !validDigest(input.invocationDigest)
    || !validDigest(input.permissionStateDigest)
    || !validDigest(input.reviewBindingDigest)
    || !validDigest(input.authorizationContextDigest)
    || !validDigest(input.reviewerOwnerDigest)
    || !validAuthorizationContext(input.authorizationContext)
    || input.authorizationContext.digest !== input.authorizationContextDigest
    || !validDigest(input.reviewEvidenceContextDigest)
    || !isIssuedHbsApprovalReviewEvidence(input.reviewEvidenceContext)
    || !validAuthorizationContext(input.reviewEvidenceContext)
    || input.reviewEvidenceContext.digest !== input.reviewEvidenceContextDigest
    || input.reviewEvidenceContext.authorizationAnchor.sourceMessageId
      !== input.authorizationContext.authorizationAnchor.sourceMessageId
    || input.reviewEvidenceContext.authorizationAnchor.sourceKind
      !== input.authorizationContext.authorizationAnchor.sourceKind
    || input.reviewEvidenceContext.authorizationAnchor.userMessageId
      !== input.authorizationContext.authorizationAnchor.userMessageId
    || input.reviewEvidenceContext.authorizationAnchor.currentUserTask
      !== input.authorizationContext.authorizationAnchor.currentUserTask
    || input.reviewEvidenceContext.authorizationAnchor.truncated
      !== input.authorizationContext.authorizationAnchor.truncated
    || !Array.isArray(input.parentTurnDeniedReadPolicy)
    || !input.parentTurnDeniedReadPolicy.every(validText)
    || (input.requestKind !== 'command'
      && input.requestKind !== 'full_access'
      && input.requestKind !== 'mcp_tool_call'
      && input.requestKind !== 'settings_change'
      && input.requestKind !== 'file_operations' && input.requestKind !== 'builtin_tool')
    || !validText(input.command)
    || !validText(input.canonicalWorkdir)
    || typeof input.workdirOutsideWorkspace !== 'boolean'
    || (input.justification !== undefined && !validText(input.justification))
    || (input.originatingModel !== undefined && !validIdentity(input.originatingModel))
    || (input.retryReason !== undefined && !validText(input.retryReason))
    || !validText(input.activeProfileId)
    || !Number.isFinite(Date.parse(input.expiresAt))
    || (input.browserActionEvidence !== undefined && (!isBrowserActionEvidence(input.browserActionEvidence)
      || input.requestKind !== 'mcp_tool_call' && !(input.requestKind === 'builtin_tool' && input.builtinToolCall?.tool === 'browser')))
    || !validRequestSpecificFacts(input)
  ) return null

  const authorizationContext = Object.freeze({
    ...input.authorizationContext,
    authorizationAnchor: Object.freeze({ ...input.authorizationContext.authorizationAnchor }),
    untrustedContext: Object.freeze({
      ...input.authorizationContext.untrustedContext,
      entries: Object.freeze(input.authorizationContext.untrustedContext.entries.map((entry) => (
        Object.freeze({
          kind: entry.kind,
          role: entry.role,
          ...(entry.toolName ? { toolName: entry.toolName } : {}),
          content: entry.content,
        })
      ))),
    }),
  })
  const unbranded: UnbrandedFacts = Object.freeze({
    ...input,
    authorizationContext,
    reviewEvidenceContext: input.reviewEvidenceContext,
    parentTurnDeniedReadPolicy: Object.freeze([...input.parentTurnDeniedReadPolicy]),
    ...(input.browserActionEvidence ? { browserActionEvidence: freezeMcpJson(input.browserActionEvidence) as Readonly<BrowserActionEvidence> } : {}),
    ...(input.mcpToolCall
      ? {
          mcpToolCall: deepFreezeMcpToolCall(input.mcpToolCall),
        }
      : {}),
    ...(input.settingsChange ? { settingsChange: freezeMcpJson(input.settingsChange) as NonNullable<HbsApprovalReviewFacts['settingsChange']> } : {}),
    ...(input.fileOperations ? { fileOperations: freezeMcpJson(input.fileOperations) as NonNullable<HbsApprovalReviewFacts['fileOperations']> } : {}),
    ...(input.builtinToolCall ? { builtinToolCall: freezeMcpJson(input.builtinToolCall) as NonNullable<HbsApprovalReviewFacts['builtinToolCall']> } : {}),
  })
  const facts: HbsApprovalReviewFacts = Object.freeze({
    [approvalReviewFactsBrand]: true as const,
    ...unbranded,
    factsDigest: digestFacts(unbranded),
  })
  issuedFacts.add(facts)
  return facts
}

export function isIssuedHbsApprovalReviewFacts(
  value: unknown,
): value is Readonly<HbsApprovalReviewFacts> {
  return Boolean(value) && typeof value === 'object' && issuedFacts.has(value as object)
}

export function describeParentDeniedReadPolicy(state: Readonly<HbsTurnPermissionState>): readonly string[] {
  const profile = state.permissionProfile
  if (profile.type !== 'managed' || profile.file_system.type !== 'restricted') return Object.freeze([])
  return Object.freeze(profile.file_system.entries.flatMap((entry) => {
    if (entry.access !== 'deny') return []
    if (entry.path.type === 'path') return [`path:${entry.path.path}`]
    if (entry.path.type === 'glob_pattern') return [`glob:${entry.path.pattern}`]
    const special = entry.path.value
    if (special.kind === 'project_roots') return state.workspaceRoots.map((root) => `path:${special.subpath ? path.win32.join(root, special.subpath) : root}`)
    if (special.kind === 'tmpdir') return state.temporaryWriteRoots.map((root) => `path:${root}`)
    const subpath = 'subpath' in special ? special.subpath : undefined
    return [`special:${special.kind}${subpath ? `:${subpath}` : ''}`]
  }))
}

function issueDecision(
  facts: Readonly<HbsApprovalReviewFacts>,
  input: Readonly<{
    decision: 'approve' | 'deny'
    status: HbsApprovalReviewerDecision['status']
    riskLevel: HbsApprovalReviewerDecision['riskLevel']
    userAuthorization: HbsApprovalReviewerDecision['userAuthorization']
    authorizationDisposition: HbsApprovalReviewerDecision['authorizationDisposition']
    explicitDenial: boolean
    attemptCount: number
    rationale: string
    reviewerFailure?: HbsCommandApprovalReviewerFailure
  }>,
): Readonly<HbsApprovalReviewerDecision> {
  const reviewerFailure = input.reviewerFailure
    ? projectHbsCommandApprovalReviewerFailure(input.reviewerFailure)
    : undefined
  const issued: HbsApprovalReviewerDecision = Object.freeze({
    [approvalReviewerDecisionBrand]: true as const,
    schemaVersion: 1,
    requestId: facts.requestId,
    factsDigest: facts.factsDigest,
    decision: input.decision,
    status: input.status,
    riskLevel: input.riskLevel,
    userAuthorization: input.userAuthorization,
    authorizationDisposition: input.authorizationDisposition,
    explicitDenial: input.explicitDenial,
    attemptCount: input.attemptCount,
    rationale: input.rationale,
    ...(reviewerFailure ? { reviewerFailure } : {}),
  })
  issuedDecisions.add(issued)
  return issued
}

export function isIssuedHbsApprovalReviewerDecisionForFacts(
  value: unknown,
  facts: unknown,
): value is Readonly<HbsApprovalReviewerDecision> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedDecisions.has(value as object)
    && isIssuedHbsApprovalReviewFacts(facts)
    && (value as HbsApprovalReviewerDecision).requestId === facts.requestId
    && (value as HbsApprovalReviewerDecision).factsDigest === facts.factsDigest
}

function parseAssessment(value: string): {
  decision: 'approve' | 'deny'
  riskLevel: HbsApprovalReviewerDecision['riskLevel']
  userAuthorization: HbsApprovalReviewerDecision['userAuthorization']
  authorizationDisposition: NonNullable<HbsApprovalReviewerDecision['authorizationDisposition']>
  rationale: string
} | null {
  const record = parseHbsApprovalReviewPayload(value)
  if (!record) return null
  const riskLevel = record.risk_level ?? (record.outcome === 'allow' ? 'low' : 'high')
  const userAuthorization = record.user_authorization ?? 'unknown'
  const rationale = record.rationale ?? 'No rationale provided.'
  return {
    decision: record.outcome === 'deny' ? 'deny' : 'approve',
    riskLevel,
    userAuthorization,
    authorizationDisposition: 'not_explicitly_denied',
    rationale: rationale.trim() || 'No rationale provided.',
  }
}

const RETRYABLE_REVIEW_ERROR_CODES = new Set([
  'server_overloaded',
  'http_connection_failed',
  'response_stream_connection_failed',
  'internal_server_error',
  'response_stream_disconnected',
])

/** Reuse the final decision contract when a Provider cannot request structured output. */
export function isHbsApprovalReviewerDecisionText(value: string): boolean {
  return parseAssessment(value) !== null
}

const DECISION_FORMAT_RETRY_FEEDBACK = [
  '宿主无法解析上一次审批结果。',
  '只返回符合判决合同的 JSON 对象，不加 Markdown 或其他说明。',
  '低风险且允许时可用 {"outcome":"allow"}；其他情况包含完整评估字段。',
  '仍根据同一个计划动作和已有证据判断。这次格式纠正不授予执行权限。',
].join(' ')

function retryableReviewError(error: unknown): boolean {
  const completionFailure = issuedCompletionFailure(error)
  if (completionFailure) return completionFailure.retryable
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  const code = typeof record.code === 'string'
    ? record.code
    : error instanceof Error ? error.message : ''
  return RETRYABLE_REVIEW_ERROR_CODES.has(code) || record.retryable === true
}

async function retryBackoff(attempt: number, deadlineMs: number, signal?: AbortSignal): Promise<boolean> {
  const delayMs = Math.min(200 * (2 ** Math.max(0, attempt - 1)), Math.max(0, deadlineMs - Date.now()))
  if (delayMs <= 0 || signal?.aborted) return false
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const HBS_GUARDIAN_MAX_APPROVAL_REASON_TOKENS = 512
const HBS_GUARDIAN_APPROX_BYTES_PER_TOKEN = 4

function truncateHbsGuardianText(value: string, maxTokens: number): string {
  const maxBytes = maxTokens * HBS_GUARDIAN_APPROX_BYTES_PER_TOKEN
  const valueBytes = Buffer.byteLength(value, 'utf8')
  if (valueBytes <= maxBytes) return value
  const omittedApproxTokens = Math.ceil((valueBytes - maxBytes) / HBS_GUARDIAN_APPROX_BYTES_PER_TOKEN)
  const marker = `<truncated omitted_approx_tokens="${omittedApproxTokens}" />`
  const availableBytes = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'))
  const prefixBudget = Math.floor(availableBytes / 2)
  const suffixBudget = availableBytes - prefixBudget
  const prefix = sliceUtf8Prefix(value, prefixBudget)
  const suffix = sliceUtf8Suffix(value, suffixBudget)
  return `${prefix}${marker}${suffix}`
}

function plannedActionForReviewer(
  facts: Readonly<HbsApprovalReviewFacts>,
): Readonly<Record<string, unknown>> {
  if (facts.requestKind === 'builtin_tool' && facts.builtinToolCall) return Object.freeze({ tool: facts.builtinToolCall.tool, arguments: facts.builtinToolCall.arguments,
    ...(facts.browserActionEvidence ? { browser_observation: facts.browserActionEvidence } : {}) })
  if (facts.requestKind === 'settings_change' && facts.settingsChange) {
    return Object.freeze({ tool: 'update_settings', changes: facts.settingsChange.changes })
  }
  if (facts.requestKind === 'file_operations' && facts.fileOperations) return Object.freeze({ tool: facts.fileOperations.tool, items: facts.fileOperations.items })
  if (facts.requestKind === 'mcp_tool_call' && facts.mcpToolCall) {
    const annotations = facts.mcpToolCall.annotations
    return Object.freeze({
      tool: 'mcp_tool_call',
      server: facts.mcpToolCall.server,
      tool_name: facts.mcpToolCall.toolName,
      arguments: facts.mcpToolCall.arguments,
      ...(facts.browserActionEvidence ? { browser_observation: facts.browserActionEvidence } : {}),
      ...(facts.mcpToolCall.toolDescription
        ? { tool_description: facts.mcpToolCall.toolDescription }
        : {}),
      annotations: Object.freeze({
        ...(annotations.destructiveHint !== undefined
          ? { destructive_hint: annotations.destructiveHint }
          : {}),
        ...(annotations.openWorldHint !== undefined
          ? { open_world_hint: annotations.openWorldHint }
          : {}),
        ...(annotations.readOnlyHint !== undefined
          ? { read_only_hint: annotations.readOnlyHint }
          : {}),
      }),
    })
  }
  return Object.freeze({
    tool: 'exec_command', command: Object.freeze([facts.command]), cwd: facts.canonicalWorkdir,
    ...(facts.requestKind === 'full_access' ? { sandbox_permissions: 'require_escalated' } : {}),
    ...(facts.justification === undefined ? {} : { justification: facts.justification }), tty: false,
  })
}

function reviewerUserPrompt(
  facts: Readonly<HbsApprovalReviewFacts>,
  environment: Readonly<ApprovalReviewerReadOnlyEnvironment>,
): string {
  const evidence = projectApprovalReviewEvidence(facts.reviewEvidenceContext.untrustedContext.entries)
  return buildHbsGuardianReviewUserPrompt({
    sessionId: facts.sessionId,
    currentUserTask: facts.reviewEvidenceContext.authorizationAnchor.currentUserTask,
    evidenceEntries: evidence.entries.map((entry) => Object.freeze({
      role: entry.role === 'context_tool'
        ? 'tool' as const
        : entry.role === 'context_user' ? 'user' as const : 'assistant' as const,
      ...(entry.toolName ? { toolName: entry.toolName } : {}),
      ...(entry.role === 'context_tool'
        ? { toolKind: entry.kind === 'tool_call' ? 'call' as const : 'result' as const }
        : {}),
      content: entry.content,
    })),
    evidenceOmitted: evidence.omitted || facts.reviewEvidenceContext.untrustedContext.truncated,
    parentTurnDeniedReadPolicy: facts.parentTurnDeniedReadPolicy,
    environment: {
      activeProfileId: facts.activeProfileId,
      workdir: facts.canonicalWorkdir,
      workdirOutsideWorkspace: facts.workdirOutsideWorkspace,
      reviewerWorkspaceRoot: environment.workspaceRoot,
      reviewerNetwork: environment.network,
    },
    ...(facts.retryReason
      ? {
          retryReason: truncateHbsGuardianText(
            facts.retryReason,
            HBS_GUARDIAN_MAX_APPROVAL_REASON_TOKENS,
          ),
        }
      : {}),
    // Approval must inspect the exact action, including long nested arguments.
    // A Provider failure follows the existing review failure path; it must not
    // be hidden by sending a shortened action for approval.
    plannedAction: plannedActionForReviewer(facts),
  })
}

export function createHbsModelApprovalReviewer(options: Readonly<{
  complete: HbsApprovalReviewerCompletionPort
  timeoutMs?: number
}>): HbsApprovalReviewer {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs! > 0
    ? options.timeoutMs!
    : DEFAULT_REVIEW_TIMEOUT_MS

  return Object.freeze({
    async review(
      facts: Readonly<HbsApprovalReviewFacts>,
      binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
      signal?: AbortSignal,
    ) {
      if (!isIssuedHbsApprovalReviewFacts(facts)) {
        throw new Error('hbs_approval_reviewer_facts_invalid')
      }
      if (
        !revalidateHbsApprovalReviewTurnBinding(binding, {
          sessionId: facts.sessionId,
          turnId: facts.turnId,
          digest: facts.reviewBindingDigest,
        })
        || binding.authorizationContext.digest !== facts.authorizationContextDigest
        || binding.reviewerOwner.digest !== facts.reviewerOwnerDigest
      ) throw new Error('hbs_approval_reviewer_binding_invalid')
      const deadlineMs = Date.now() + timeoutMs
      const diagnostics = createApprovalReviewDiagnostics({
        invocationId: facts.providerToolCallIdentity,
        provider: binding.reviewerOwner.executionRoute.providerId,
        model: binding.reviewerOwner.executionRoute.modelId ?? binding.reviewerOwner.providerConfig.model,
        signal,
      })
      diagnostics.beginAttempt(0)
      const guardianSystemPrompt = HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT
      // Approval decisions must come from the independent reviewer without plugin-controlled wire transforms.
      const adaptedReviewer = Boolean(binding.reviewerOwner.providerConfig.protocolAdapterId)
      const reviewerReadOnlyEnvironment = adaptedReviewer ? null : createApprovalReviewerReadOnlyEnvironment({
        facts,
        binding,
        deadlineMs,
      })
      if (!reviewerReadOnlyEnvironment) {
        diagnostics.finish()
        return issueDecision(facts, {
          decision: 'deny',
          status: 'failed_closed',
          riskLevel: null,
          userAuthorization: null,
          authorizationDisposition: null,
          explicitDenial: false,
          attemptCount: 0,
          rationale: adaptedReviewer
            ? 'Independent approval review requires a reviewer channel without a plugin protocol adapter. Select a separate reviewer channel or use manual approval.'
            : 'The independent reviewer read-only environment was unavailable.',
          reviewerFailure: createHbsApprovalReviewerFailure({
            phase: 'reviewer_runtime',
            code: adaptedReviewer ? 'hbs_approval_reviewer_owner_unavailable' : 'hbs_approval_reviewer_environment_unavailable',
            retryable: false,
            attempt: 0,
          }),
        })
      }
      let attemptCount = 0
      let lastFailure = 'The independent reviewer was unavailable or failed to complete.'
      let lastFailureDetails: HbsCommandApprovalReviewerFailure | undefined
      let retryReason: 'decision_format' | 'provider_failure' | undefined
      try {
        if (signal?.aborted) {
          return issueDecision(facts, {
            decision: 'deny',
            status: 'aborted',
            riskLevel: null,
            userAuthorization: null,
            authorizationDisposition: null,
            explicitDenial: false,
            attemptCount: 0,
            rationale: 'The independent review was cancelled before completion.',
            reviewerFailure: createHbsApprovalReviewerFailure({
              phase: 'reviewer_runtime',
              code: 'hbs_approval_reviewer_aborted',
              retryable: false,
              attempt: 0,
            }),
          })
        }
        while (attemptCount < MAX_REVIEW_ATTEMPTS) {
        attemptCount += 1
        diagnostics.beginAttempt(attemptCount, retryReason)
        if (signal?.aborted) {
          return issueDecision(facts, {
            decision: 'deny',
            status: 'aborted',
            riskLevel: null,
            userAuthorization: null,
            authorizationDisposition: null,
            explicitDenial: false,
            attemptCount,
            rationale: 'The independent review was cancelled before completion.',
            reviewerFailure: createHbsApprovalReviewerFailure({
              phase: 'reviewer_runtime',
              code: 'hbs_approval_reviewer_aborted',
              retryable: false,
              attempt: attemptCount,
            }),
          })
        }
        const remainingMs = deadlineMs - Date.now()
        if (remainingMs <= 0) {
          return issueDecision(facts, {
            decision: 'deny',
            status: 'timed_out',
            riskLevel: null,
            userAuthorization: null,
            authorizationDisposition: null,
            explicitDenial: false,
            attemptCount,
            rationale: 'The review did not finish within its deadline. This timeout is not evidence that the action is unsafe; retry once or ask the user for guidance or explicit approval.',
            reviewerFailure: createHbsApprovalReviewerFailure({
              phase: 'reviewer_runtime',
              code: 'hbs_approval_reviewer_timed_out',
              retryable: true,
              attempt: attemptCount,
            }),
          })
        }
        const controller = new AbortController()
        let timedOut = false
        const abort = () => controller.abort()
        signal?.addEventListener('abort', abort, { once: true })
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, remainingMs)
        timer.unref?.()
        const completionRequest = Object.freeze({
          requestId: facts.requestId,
          attempt: attemptCount,
          sessionId: facts.sessionId,
          systemPrompt: guardianSystemPrompt,
          userPrompt: `${reviewerUserPrompt(facts, reviewerReadOnlyEnvironment)}${retryReason === 'decision_format' ? `\n${DECISION_FORMAT_RETRY_FEEDBACK}\n` : ''}`,
          signal: controller.signal,
          allowedTools: APPROVAL_REVIEWER_READ_ONLY_TOOL_NAMES,
          reviewerReadOnlyEnvironment,
          finalOutputJsonSchema: issueHbsApprovalReviewerFinalOutputSchema(),
          reviewerOwner: binding.reviewerOwner,
          reuseScope: Object.freeze({ bindingDigest: binding.digest, permissionDigest: facts.permissionStateDigest, workspaceRoot: reviewerReadOnlyEnvironment.workspaceRoot }),
          onProgress: diagnostics.forAttempt(attemptCount),
        })
        try {
          const response = await Promise.race([
            options.complete(completionRequest),
            new Promise<never>((_resolve, reject) => {
              controller.signal.addEventListener(
                'abort',
                () => reject(new Error('hbs_approval_reviewer_aborted')),
                { once: true },
              )
            }),
          ])
          diagnostics.progress({ stage: 'finalizing' })
          if (!revalidateHbsApprovalReviewTurnBinding(binding, {
            sessionId: facts.sessionId,
            turnId: facts.turnId,
            digest: facts.reviewBindingDigest,
          })) {
            return issueDecision(facts, {
              decision: 'deny',
              status: 'failed_closed',
              riskLevel: null,
              userAuthorization: null,
              authorizationDisposition: null,
              explicitDenial: false,
              attemptCount,
              rationale: 'The independent reviewer binding changed during review.',
              reviewerFailure: createHbsApprovalReviewerFailure({
                phase: 'reviewer_runtime',
                code: 'hbs_approval_reviewer_binding_changed',
                retryable: false,
                attempt: attemptCount,
              }),
            })
          }
          const parsed = parseAssessment(response)
          if (parsed) {
            return issueDecision(facts, {
              ...parsed,
              status: 'completed',
              explicitDenial: parsed.decision === 'deny',
              attemptCount,
            })
          }
          lastFailure = 'The independent reviewer returned an invalid decision payload.'
          retryReason = 'decision_format'
          lastFailureDetails = createHbsApprovalReviewerFailure({
            phase: 'decision_validation',
            code: 'hbs_approval_reviewer_decision_invalid',
            retryable: attemptCount < MAX_REVIEW_ATTEMPTS && Date.now() < deadlineMs,
            attempt: attemptCount,
          })
        } catch (error) {
          if (timedOut) {
            return issueDecision(facts, {
              decision: 'deny',
              status: 'timed_out',
              riskLevel: null,
              userAuthorization: null,
              authorizationDisposition: null,
              explicitDenial: false,
              attemptCount,
              rationale: 'The review did not finish within its deadline. This timeout is not evidence that the action is unsafe; retry once or ask the user for guidance or explicit approval.',
              reviewerFailure: createHbsApprovalReviewerFailure({
                phase: 'reviewer_runtime',
                code: 'hbs_approval_reviewer_timed_out',
                retryable: true,
                attempt: attemptCount,
              }),
            })
          }
          if (signal?.aborted) {
            return issueDecision(facts, {
              decision: 'deny',
              status: 'aborted',
              riskLevel: null,
              userAuthorization: null,
              authorizationDisposition: null,
              explicitDenial: false,
              attemptCount,
              rationale: 'The independent review was cancelled before completion.',
              reviewerFailure: createHbsApprovalReviewerFailure({
                phase: 'reviewer_runtime',
                code: 'hbs_approval_reviewer_aborted',
                retryable: false,
                attempt: attemptCount,
              }),
            })
          }
          const completionFailure = issuedCompletionFailure(error)
          retryReason = 'provider_failure'
          lastFailureDetails = completionFailure
            ? createHbsApprovalReviewerFailure({ ...completionFailure, attempt: attemptCount })
            : createHbsApprovalReviewerFailure({
                phase: 'reviewer_runtime',
                code: 'hbs_approval_reviewer_unclassified_failure',
                retryable: retryableReviewError(error),
                attempt: attemptCount,
              })
          if (!retryableReviewError(error)) {
            lastFailure = describeHbsApprovalReviewerLocalLimit(completionFailure?.code)
              ?? 'The independent reviewer failed closed after a non-retryable provider error.'
            break
          }
          lastFailure = 'The independent reviewer exhausted its retryable provider attempts.'
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          controller.abort()
        }
        if (attemptCount < MAX_REVIEW_ATTEMPTS) {
          diagnostics.progress({ stage: 'preparing' })
          if (!(await retryBackoff(attemptCount, deadlineMs, signal))) break
        }
      }
        return issueDecision(facts, {
          decision: 'deny',
          status: signal?.aborted ? 'aborted' : 'failed_closed',
          riskLevel: null,
          userAuthorization: null,
          authorizationDisposition: null,
          explicitDenial: false,
          attemptCount,
          rationale: lastFailure,
          reviewerFailure: lastFailureDetails ?? createHbsApprovalReviewerFailure({
            phase: 'reviewer_runtime',
            code: signal?.aborted
              ? 'hbs_approval_reviewer_aborted'
              : 'hbs_approval_reviewer_failed_closed',
            retryable: false,
            attempt: attemptCount,
          }),
        })
      } finally {
        // Decision/abort timing ends here; private resource cleanup is not model sampling.
        diagnostics.finish()
        await reviewerReadOnlyEnvironment.close()
      }
    },
  })
}
