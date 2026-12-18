// SPDX-License-Identifier: MPL-2.0
export const HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION =
  '2026-08-14.codex-command-approval-evidence.v1' as const

export const HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE =
  'hbs_command_approval_reviewer_approved' as const
export const HBS_COMMAND_USER_APPROVAL_REASON_CODE =
  'hbs_command_approval_user_approved' as const

export const HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY =
  'The independent Reviewer approved this exact command for one execution.' as const
export const HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY =
  'The user approved this exact command for one execution.' as const
export const HBS_COMMAND_HOOK_APPROVAL_REASON_CODE =
  'hbs_command_approval_permission_hook_allowed' as const
export const HBS_COMMAND_HOOK_APPROVAL_SAFE_SUMMARY =
  'A configured PermissionRequest hook allowed this exact command for one execution.' as const

interface HbsCommandApprovalEvidenceBase {
  readonly schemaVersion: typeof HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION
  readonly outcome: 'allow'
  readonly grantScope: 'once'
  readonly requestIdHash: `sha256:${string}`
  readonly decisionDigest: `sha256:${string}`
}

export interface HbsCommandReviewerApprovalEvidence
  extends HbsCommandApprovalEvidenceBase {
  readonly source: 'independent_reviewer'
  readonly authorizationPath: 'reviewer'
  readonly riskLevel: 'low' | 'medium' | 'high' | 'critical'
  readonly userAuthorization: 'unknown' | 'low' | 'medium' | 'high'
  readonly authorizationDisposition: 'not_explicitly_denied'
  readonly attemptCount: number
  readonly reasonCode: typeof HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE
  readonly safeSummary: typeof HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY
}

export interface HbsCommandUserApprovalEvidence
  extends HbsCommandApprovalEvidenceBase {
  readonly source: 'user'
  readonly authorizationPath: 'user'
  readonly reasonCode: typeof HBS_COMMAND_USER_APPROVAL_REASON_CODE
  readonly safeSummary: typeof HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY
}

export interface HbsCommandHookApprovalEvidence extends HbsCommandApprovalEvidenceBase {
  readonly source: 'permission_request_hook'
  readonly authorizationPath: 'hook'
  readonly reasonCode: typeof HBS_COMMAND_HOOK_APPROVAL_REASON_CODE
  readonly safeSummary: typeof HBS_COMMAND_HOOK_APPROVAL_SAFE_SUMMARY
}

export type HbsCommandApprovalEvidence =
  | HbsCommandReviewerApprovalEvidence
  | HbsCommandUserApprovalEvidence
  | HbsCommandHookApprovalEvidence

const BASE_KEYS = [
  'schemaVersion',
  'source',
  'authorizationPath',
  'outcome',
  'grantScope',
  'requestIdHash',
  'decisionDigest',
  'reasonCode',
  'safeSummary',
] as const

const REVIEWER_KEYS = new Set<string>([
  ...BASE_KEYS,
  'riskLevel',
  'userAuthorization',
  'authorizationDisposition',
  'attemptCount',
])
const USER_KEYS = new Set<string>(BASE_KEYS)
const HOOK_KEYS = new Set<string>(BASE_KEYS)
const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/u
const REVIEWER_RISK_LEVELS = new Set(['low', 'medium', 'high', 'critical'])
const REVIEWER_USER_AUTHORIZATION = new Set(['unknown', 'low', 'medium', 'high'])

/**
 * Strictly projects the small, Host-defined approval provenance surface.
 *
 * This contract deliberately has no free-form fields. In particular, raw
 * Reviewer rationale, Provider responses, command text, destinations, URLs,
 * and credentials cannot cross this boundary or survive JSON replay.
 */
export function projectHbsCommandApprovalEvidence(
  value: unknown,
): Readonly<HbsCommandApprovalEvidence> | undefined {
  const record = readPlainDataRecord(value)
  if (!record) return undefined
  const allowedKeys = record.source === 'independent_reviewer'
    ? REVIEWER_KEYS
    : record.source === 'user'
      ? USER_KEYS
      : record.source === 'permission_request_hook'
        ? HOOK_KEYS
      : null
  if (!allowedKeys || Object.keys(record).some((key) => !allowedKeys.has(key))) {
    return undefined
  }
  if (
    record.schemaVersion !== HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION
    || record.outcome !== 'allow'
    || record.grantScope !== 'once'
    || typeof record.requestIdHash !== 'string'
    || !SHA256_DIGEST.test(record.requestIdHash)
    || typeof record.decisionDigest !== 'string'
    || !SHA256_DIGEST.test(record.decisionDigest)
  ) {
    return undefined
  }
  if (record.source === 'user') {
    if (
      record.authorizationPath !== 'user'
      || record.reasonCode !== HBS_COMMAND_USER_APPROVAL_REASON_CODE
      || record.safeSummary !== HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY
    ) return undefined
    return Object.freeze({
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'user',
      authorizationPath: 'user',
      outcome: 'allow',
      grantScope: 'once',
      requestIdHash: record.requestIdHash as `sha256:${string}`,
      decisionDigest: record.decisionDigest as `sha256:${string}`,
      reasonCode: HBS_COMMAND_USER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
    })
  }
  if (record.source === 'permission_request_hook') {
    if (record.authorizationPath !== 'hook'
      || record.reasonCode !== HBS_COMMAND_HOOK_APPROVAL_REASON_CODE
      || record.safeSummary !== HBS_COMMAND_HOOK_APPROVAL_SAFE_SUMMARY) return undefined
    return Object.freeze({
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'permission_request_hook', authorizationPath: 'hook', outcome: 'allow',
      grantScope: 'once', requestIdHash: record.requestIdHash as `sha256:${string}`,
      decisionDigest: record.decisionDigest as `sha256:${string}`,
      reasonCode: HBS_COMMAND_HOOK_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_HOOK_APPROVAL_SAFE_SUMMARY,
    })
  }
  if (
    record.authorizationPath !== 'reviewer'
    || !REVIEWER_RISK_LEVELS.has(record.riskLevel as string)
    || !REVIEWER_USER_AUTHORIZATION.has(record.userAuthorization as string)
    || record.authorizationDisposition !== 'not_explicitly_denied'
    || !Number.isSafeInteger(record.attemptCount)
    || (record.attemptCount as number) < 1
    || (record.attemptCount as number) > 3
    || record.reasonCode !== HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE
    || record.safeSummary !== HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY
  ) {
    return undefined
  }
  return Object.freeze({
    schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
    source: 'independent_reviewer',
    authorizationPath: 'reviewer',
    outcome: 'allow',
    grantScope: 'once',
    riskLevel: record.riskLevel as HbsCommandReviewerApprovalEvidence['riskLevel'],
    userAuthorization:
      record.userAuthorization as HbsCommandReviewerApprovalEvidence['userAuthorization'],
    authorizationDisposition: 'not_explicitly_denied',
    attemptCount: record.attemptCount as number,
    requestIdHash: record.requestIdHash as `sha256:${string}`,
    decisionDigest: record.decisionDigest as `sha256:${string}`,
    reasonCode: HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
    safeSummary: HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
  })
}

export function sameHbsCommandApprovalEvidence(
  left: unknown,
  right: unknown,
): boolean {
  const projectedLeft = projectHbsCommandApprovalEvidence(left)
  const projectedRight = projectHbsCommandApprovalEvidence(right)
  return Boolean(projectedLeft)
    && Boolean(projectedRight)
    && JSON.stringify(projectedLeft) === JSON.stringify(projectedRight)
}

function readPlainDataRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const keys = Reflect.ownKeys(value)
  if (keys.some((key) => typeof key !== 'string')) return null
  const record: Record<string, unknown> = {}
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
    record[key] = descriptor.value
  }
  return record
}
