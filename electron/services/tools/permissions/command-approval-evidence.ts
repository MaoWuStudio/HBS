// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
  HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
  HBS_COMMAND_USER_APPROVAL_REASON_CODE,
  HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
  HBS_COMMAND_HOOK_APPROVAL_REASON_CODE,
  HBS_COMMAND_HOOK_APPROVAL_SAFE_SUMMARY,
  projectHbsCommandApprovalEvidence,
  type HbsCommandApprovalEvidence,
  type HbsCommandReviewerApprovalEvidence,
  type HbsCommandUserApprovalEvidence,
  type HbsCommandHookApprovalEvidence,
} from '@shared/permissions/commandApprovalEvidence'
import {
  isIssuedHbsApprovalReviewerDecisionForFacts,
  type HbsApprovalReviewerDecision,
  type HbsApprovalReviewFacts,
} from './approval-reviewer'

const issuedApprovalEvidence = new WeakSet<object>()

export function issueHbsCommandUserApprovalEvidence(input: Readonly<{
  requestId: unknown
}>): Readonly<HbsCommandUserApprovalEvidence> | null {
  const requestId = normalizeRequestId(input.requestId)
  if (!requestId) return null
  const requestIdHash = digest(requestId)
  const evidence = projectHbsCommandApprovalEvidence({
    schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
    source: 'user',
    authorizationPath: 'user',
    outcome: 'allow',
    grantScope: 'once',
    requestIdHash,
    decisionDigest: digest(JSON.stringify({
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'user',
      outcome: 'allow',
      grantScope: 'once',
      requestIdHash,
    })),
    reasonCode: HBS_COMMAND_USER_APPROVAL_REASON_CODE,
    safeSummary: HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
  })
  if (!evidence || evidence.source !== 'user') return null
  issuedApprovalEvidence.add(evidence)
  return evidence
}

export function issueHbsCommandReviewerApprovalEvidence(input: Readonly<{
  requestId: unknown
  reviewFacts: unknown
  reviewerDecision: unknown
}>): Readonly<HbsCommandReviewerApprovalEvidence> | null {
  const requestId = normalizeRequestId(input.requestId)
  const reviewFacts = input.reviewFacts as Readonly<HbsApprovalReviewFacts>
  const reviewerDecision = input.reviewerDecision as Readonly<HbsApprovalReviewerDecision>
  if (
    !requestId
    || !isIssuedHbsApprovalReviewerDecisionForFacts(reviewerDecision, reviewFacts)
    || reviewFacts.requestId !== requestId
    || reviewerDecision.status !== 'completed'
    || reviewerDecision.decision !== 'approve'
    || reviewerDecision.riskLevel === null
    || reviewerDecision.userAuthorization === null
    || reviewerDecision.authorizationDisposition !== 'not_explicitly_denied'
    || !Number.isSafeInteger(reviewerDecision.attemptCount)
    || reviewerDecision.attemptCount < 1
    || reviewerDecision.attemptCount > 3
  ) return null

  const requestIdHash = digest(requestId)
  const safeDecision = {
    schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
    source: 'independent_reviewer' as const,
    outcome: 'allow' as const,
    grantScope: 'once' as const,
    riskLevel: reviewerDecision.riskLevel,
    userAuthorization: reviewerDecision.userAuthorization,
    authorizationDisposition: 'not_explicitly_denied' as const,
    attemptCount: reviewerDecision.attemptCount,
    requestIdHash,
  }
  const evidence = projectHbsCommandApprovalEvidence({
    ...safeDecision,
    authorizationPath: 'reviewer',
    decisionDigest: digest(JSON.stringify({
      ...safeDecision,
      factsDigest: reviewFacts.factsDigest,
    })),
    reasonCode: HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
    safeSummary: HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
  })
  if (!evidence || evidence.source !== 'independent_reviewer') return null
  issuedApprovalEvidence.add(evidence)
  return evidence
}

export function issueHbsCommandHookApprovalEvidence(input: Readonly<{
  requestId: unknown
}>): Readonly<HbsCommandHookApprovalEvidence> | null {
  const requestId = normalizeRequestId(input.requestId)
  if (!requestId) return null
  const requestIdHash = digest(requestId)
  const evidence = projectHbsCommandApprovalEvidence({
    schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
    source: 'permission_request_hook', authorizationPath: 'hook', outcome: 'allow',
    grantScope: 'once', requestIdHash,
    decisionDigest: digest(JSON.stringify({ source: 'permission_request_hook', requestIdHash })),
    reasonCode: HBS_COMMAND_HOOK_APPROVAL_REASON_CODE,
    safeSummary: HBS_COMMAND_HOOK_APPROVAL_SAFE_SUMMARY,
  })
  if (!evidence || evidence.source !== 'permission_request_hook') return null
  issuedApprovalEvidence.add(evidence)
  return evidence
}

export function isIssuedHbsCommandApprovalEvidence(
  value: unknown,
): value is Readonly<HbsCommandApprovalEvidence> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedApprovalEvidence.has(value as object)
    && projectHbsCommandApprovalEvidence(value) !== undefined
}

function normalizeRequestId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : null
}

function digest(value: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
}
