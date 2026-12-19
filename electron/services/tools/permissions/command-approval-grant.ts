// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

import { normalizeShellCommandInput } from '@shared/commands/shellCommandContract'
import type { HbsCommandApprovalEvidence } from '@shared/permissions/commandApprovalEvidence'
import { createHbsToolInvocationDigest } from './baseline-tool-execution-grant'
import {
  isIssuedHbsApprovalReviewerDecisionForFacts,
  type HbsApprovalReviewerDecision,
  type HbsApprovalReviewFacts,
} from './approval-reviewer'
import {
  isIssuedHbsCommandApprovalEvidence,
  issueHbsCommandHookApprovalEvidence,
  issueHbsCommandReviewerApprovalEvidence,
  issueHbsCommandUserApprovalEvidence,
} from './command-approval-evidence'
import { activeHbsEnvironmentProfileId } from './environment-permission-snapshot'
import {
  isIssuedHbsTurnPermissionState,
  type HbsTurnPermissionState,
} from './turn-permission-state'

const nativeConfirmationBrand: unique symbol = Symbol('hbs-native-command-approval-confirmation')
const approvalGrantBrand: unique symbol = Symbol('command-approval-grant')
const issuedNativeConfirmations = new WeakSet<object>()
const consumedNativeConfirmations = new WeakSet<object>()
const issuedApprovalGrants = new WeakSet<object>()
const consumedApprovalGrants = new WeakSet<object>()

export interface HbsNativeCommandApprovalConfirmation {
  readonly [nativeConfirmationBrand]: true
  readonly schemaVersion: 1
  readonly kind: 'native_allow_once_confirmation' | 'permission_hook_allow_once_confirmation'
  readonly requestId: string
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly sessionId: string
  readonly turnId: string
  readonly principalId: string
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
  readonly canonicalWorkdir: string
  readonly permissionStateDigest: `sha256:${string}`
  readonly environmentId: string
  readonly environmentProfileDigest: `sha256:${string}`
  readonly approvalEvidence: Readonly<HbsCommandApprovalEvidence>
  readonly confirmedAt: string
  readonly expiresAt: string
  readonly expiresAtUptimeMs: number
}

export interface HbsReviewerCommandApprovalConfirmation {
  readonly [nativeConfirmationBrand]: true
  readonly schemaVersion: 1
  readonly kind: 'model_reviewer_allow_once_confirmation'
  readonly requestId: string
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly sessionId: string
  readonly turnId: string
  readonly principalId: string
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
  readonly canonicalWorkdir: string
  readonly permissionStateDigest: `sha256:${string}`
  readonly environmentId: string
  readonly environmentProfileDigest: `sha256:${string}`
  readonly reviewFactsDigest: `sha256:${string}`
  readonly approvalEvidence: Readonly<HbsCommandApprovalEvidence>
  readonly confirmedAt: string
  readonly expiresAt: string
  readonly expiresAtUptimeMs: number
}

type HbsCommandApprovalConfirmation =
  | HbsNativeCommandApprovalConfirmation
  | HbsReviewerCommandApprovalConfirmation

export interface HbsCommandApprovalGrant {
  readonly [approvalGrantBrand]: true
  readonly schemaVersion: 1
  readonly kind: 'approved_escalation_once'
  readonly requestId: string
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly sessionId: string
  readonly turnId: string
  readonly principalId: string
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
  readonly canonicalWorkdir: string
  readonly permissionStateDigest: `sha256:${string}`
  readonly environmentId: string
  readonly environmentProfileDigest: `sha256:${string}`
  readonly approvalEvidence: Readonly<HbsCommandApprovalEvidence>
  readonly effectiveProfileId: ':danger-full-access'
  readonly issuedAt: string
  readonly expiresAt: string
  readonly expiresAtUptimeMs: number
}

function normalizeIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : undefined
}

function preserveProviderToolCallIdentity(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function hostPathApi(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function normalizeCanonicalWorkdir(value: unknown, platform: NodeJS.Platform = process.platform): string | undefined {
  if (typeof value !== 'string' || !value || value.includes('\0')) return undefined
  const api = hostPathApi(platform)
  if (!api.isAbsolute(value)) return undefined
  return api.normalize(value)
}

function sameHostPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = hostPathApi(platform)
  return platform === 'win32'
    ? api.normalize(left).toLocaleLowerCase() === api.normalize(right).toLocaleLowerCase()
    : api.normalize(left) === api.normalize(right)
}

function isSameOrInsideHostPath(candidate: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  if (sameHostPath(candidate, root, platform)) return true
  const api = hostPathApi(platform)
  const relative = api.relative(api.normalize(root), api.normalize(candidate))
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${api.sep}`)
    && !api.isAbsolute(relative)
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

export function issueHbsNativeCommandApprovalConfirmation(input: Readonly<{
  requestId: unknown
  permissionState: unknown
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  confirmedAt?: Date
  confirmedAtUptimeMs?: number
  expiresAt: Date
  expiresAtUptimeMs: number
  approvalSource?: 'user' | 'hook'
}>): Readonly<HbsNativeCommandApprovalConfirmation> | null {
  if (!isIssuedHbsTurnPermissionState(input.permissionState)) return null
  const requestId = normalizeIdentity(input.requestId)
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const canonicalWorkdir = normalizeCanonicalWorkdir(input.canonicalWorkdir, input.permissionState.platform)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  const confirmedAt = (input.confirmedAt ?? new Date()).toISOString()
  const expiresAt = input.expiresAt.toISOString()
  if (
    !requestId
    || providerToolCallIdentity === undefined
    || !capabilityId
    || !canonicalWorkdir
    || !invocationDigest
    || !validTimestamp(confirmedAt)
    || !validTimestamp(expiresAt)
  ) return null
  const approvalEvidence = input.approvalSource === 'hook'
    ? issueHbsCommandHookApprovalEvidence({ requestId })
    : issueHbsCommandUserApprovalEvidence({ requestId })
  if (!approvalEvidence) return null
  const confirmation: HbsNativeCommandApprovalConfirmation = Object.freeze({
    [nativeConfirmationBrand]: true as const,
    schemaVersion: 1,
    kind: input.approvalSource === 'hook'
      ? 'permission_hook_allow_once_confirmation'
      : 'native_allow_once_confirmation',
    requestId,
    permissionState: input.permissionState,
    sessionId: input.permissionState.sessionId,
    turnId: input.permissionState.turnId,
    principalId: input.permissionState.principalId,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    canonicalWorkdir,
    permissionStateDigest: input.permissionState.stateDigest,
    environmentId: input.permissionState.environmentId,
    environmentProfileDigest: input.permissionState.environmentProfileDigest,
    approvalEvidence,
    confirmedAt,
    expiresAt,
    expiresAtUptimeMs: input.expiresAtUptimeMs,
  })
  issuedNativeConfirmations.add(confirmation)
  return confirmation
}

export function issueHbsReviewerCommandApprovalConfirmation(input: Readonly<{
  requestId: unknown
  permissionState: unknown
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  reviewFacts: unknown
  reviewerDecision: unknown
  confirmedAt?: Date
  confirmedAtUptimeMs?: number
  expiresAt: Date
  expiresAtUptimeMs: number
}>): Readonly<HbsReviewerCommandApprovalConfirmation> | null {
  if (!isIssuedHbsTurnPermissionState(input.permissionState)) return null
  const platform = input.permissionState.platform
  const reviewFacts = input.reviewFacts as Readonly<HbsApprovalReviewFacts>
  const reviewerDecision = input.reviewerDecision as Readonly<HbsApprovalReviewerDecision>
  const requestId = normalizeIdentity(input.requestId)
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const canonicalWorkdir = normalizeCanonicalWorkdir(input.canonicalWorkdir, platform)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  const confirmedAt = (input.confirmedAt ?? new Date()).toISOString()
  const expiresAt = input.expiresAt.toISOString()
  const normalizedRequest = normalizeShellCommandInput(input.args)
  if (
    !requestId
    || providerToolCallIdentity === undefined
    || !capabilityId
    || !canonicalWorkdir
    || !invocationDigest
    || !isIssuedHbsApprovalReviewerDecisionForFacts(reviewerDecision, reviewFacts)
    || reviewerDecision.decision !== 'approve'
    || reviewerDecision.authorizationDisposition !== 'not_explicitly_denied'
    || reviewFacts.requestId !== requestId
    || reviewFacts.sessionId !== input.permissionState.sessionId
    || reviewFacts.turnId !== input.permissionState.turnId
    || reviewFacts.principalId !== input.permissionState.principalId
    || reviewFacts.providerToolCallIdentity !== providerToolCallIdentity
    || reviewFacts.capabilityId !== capabilityId
    || reviewFacts.invocationDigest !== invocationDigest
    || reviewFacts.permissionStateDigest !== input.permissionState.stateDigest
    || reviewFacts.reviewBindingDigest !== input.permissionState.approvalReviewBindingDigest
    || reviewFacts.authorizationContextDigest
      !== input.permissionState.approvalAuthorizationContextDigest
    || reviewFacts.reviewerOwnerDigest !== input.permissionState.approvalReviewerOwnerDigest
    || reviewFacts.requestKind !== 'full_access'
    || reviewFacts.requestedProfileId !== ':danger-full-access'
    || reviewFacts.activeProfileId !== activeHbsEnvironmentProfileId(
      input.permissionState.environment,
      input.permissionState.profileId,
    )
    || normalizedRequest.status !== 'normalized'
    || reviewFacts.command !== normalizedRequest.input.command
    || reviewFacts.justification !== normalizedRequest.input.justification
    || !sameHostPath(reviewFacts.canonicalWorkdir, canonicalWorkdir, platform)
    || reviewFacts.workdirOutsideWorkspace !== !input.permissionState.workspaceRoots.some(
      (root) => isSameOrInsideHostPath(canonicalWorkdir, root, platform),
    )
    || reviewFacts.expiresAt !== expiresAt
    || !validTimestamp(confirmedAt)
    || !validTimestamp(expiresAt)
  ) return null
  const approvalEvidence = issueHbsCommandReviewerApprovalEvidence({
    requestId,
    reviewFacts,
    reviewerDecision,
  })
  if (!approvalEvidence) return null
  const confirmation: HbsReviewerCommandApprovalConfirmation = Object.freeze({
    [nativeConfirmationBrand]: true as const,
    schemaVersion: 1,
    kind: 'model_reviewer_allow_once_confirmation',
    requestId,
    permissionState: input.permissionState,
    sessionId: input.permissionState.sessionId,
    turnId: input.permissionState.turnId,
    principalId: input.permissionState.principalId,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    canonicalWorkdir,
    permissionStateDigest: input.permissionState.stateDigest,
    environmentId: input.permissionState.environmentId,
    environmentProfileDigest: input.permissionState.environmentProfileDigest,
    reviewFactsDigest: reviewFacts.factsDigest,
    approvalEvidence,
    confirmedAt,
    expiresAt,
    expiresAtUptimeMs: input.expiresAtUptimeMs,
  })
  issuedNativeConfirmations.add(confirmation)
  return confirmation
}

export function issueHbsCommandApprovalGrant(input: Readonly<{
  confirmation: unknown
  permissionState: unknown
  requestId: unknown
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  now?: Date
  uptimeNowMs?: number
}>): Readonly<HbsCommandApprovalGrant> | null {
  const confirmation = input.confirmation
  if (
    !confirmation
    || typeof confirmation !== 'object'
    || !issuedNativeConfirmations.has(confirmation)
    || consumedNativeConfirmations.has(confirmation)
    || !isIssuedHbsTurnPermissionState(input.permissionState)
  ) return null
  const candidate = confirmation as HbsCommandApprovalConfirmation
  const requestId = normalizeIdentity(input.requestId)
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const canonicalWorkdir = normalizeCanonicalWorkdir(input.canonicalWorkdir, input.permissionState.platform)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  const now = input.now ?? new Date()
  if (
    !requestId
    || providerToolCallIdentity === undefined
    || !capabilityId
    || !canonicalWorkdir
    || !invocationDigest
    || candidate.permissionState !== input.permissionState
    || candidate.sessionId !== input.permissionState.sessionId
    || candidate.turnId !== input.permissionState.turnId
    || candidate.principalId !== input.permissionState.principalId
    || candidate.permissionStateDigest !== input.permissionState.stateDigest
    || candidate.environmentId !== input.permissionState.environmentId
    || candidate.environmentProfileDigest !== input.permissionState.environmentProfileDigest
    || !isIssuedHbsCommandApprovalEvidence(candidate.approvalEvidence)
    || (
      candidate.kind === 'native_allow_once_confirmation'
      && candidate.approvalEvidence.source !== 'user'
    )
    || (
      candidate.kind === 'model_reviewer_allow_once_confirmation'
      && candidate.approvalEvidence.source !== 'independent_reviewer'
    )
    || (
      candidate.kind === 'permission_hook_allow_once_confirmation'
      && candidate.approvalEvidence.source !== 'permission_request_hook'
    )
    || candidate.requestId !== requestId
    || candidate.providerToolCallIdentity !== providerToolCallIdentity
    || candidate.capabilityId !== capabilityId
    || candidate.invocationDigest !== invocationDigest
    || !sameHostPath(candidate.canonicalWorkdir, canonicalWorkdir, input.permissionState.platform)
  ) return null
  consumedNativeConfirmations.add(confirmation)
  const grant: HbsCommandApprovalGrant = Object.freeze({
    [approvalGrantBrand]: true as const,
    schemaVersion: 1,
    kind: 'approved_escalation_once',
    requestId,
    permissionState: input.permissionState,
    sessionId: input.permissionState.sessionId,
    turnId: input.permissionState.turnId,
    principalId: input.permissionState.principalId,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    canonicalWorkdir,
    permissionStateDigest: input.permissionState.stateDigest,
    environmentId: input.permissionState.environmentId,
    environmentProfileDigest: input.permissionState.environmentProfileDigest,
    approvalEvidence: candidate.approvalEvidence,
    effectiveProfileId: ':danger-full-access',
    issuedAt: now.toISOString(),
    expiresAt: candidate.expiresAt,
    expiresAtUptimeMs: candidate.expiresAtUptimeMs,
  })
  issuedApprovalGrants.add(grant)
  return grant
}

export function consumeHbsCommandApprovalGrant(input: Readonly<{
  grant: unknown
  permissionState: unknown
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  now?: Date
  uptimeNowMs?: number
}>): boolean {
  const grant = input.grant
  if (
    !grant
    || typeof grant !== 'object'
    || !issuedApprovalGrants.has(grant)
    || consumedApprovalGrants.has(grant)
    || !isIssuedHbsTurnPermissionState(input.permissionState)
  ) return false
  const candidate = grant as HbsCommandApprovalGrant
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const canonicalWorkdir = normalizeCanonicalWorkdir(input.canonicalWorkdir, input.permissionState.platform)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  if (
    providerToolCallIdentity === undefined
    || !capabilityId
    || !canonicalWorkdir
    || !invocationDigest
    || candidate.permissionState !== input.permissionState
    || candidate.sessionId !== input.permissionState.sessionId
    || candidate.turnId !== input.permissionState.turnId
    || candidate.principalId !== input.permissionState.principalId
    || candidate.permissionStateDigest !== input.permissionState.stateDigest
    || candidate.environmentId !== input.permissionState.environmentId
    || candidate.environmentProfileDigest !== input.permissionState.environmentProfileDigest
    || candidate.providerToolCallIdentity !== providerToolCallIdentity
    || candidate.capabilityId !== capabilityId
    || candidate.invocationDigest !== invocationDigest
    || !sameHostPath(candidate.canonicalWorkdir, canonicalWorkdir, input.permissionState.platform)
  ) return false
  consumedApprovalGrants.add(grant)
  return true
}

export function isIssuedHbsCommandApprovalGrant(
  value: unknown,
): value is Readonly<HbsCommandApprovalGrant> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedApprovalGrants.has(value as object)
}
