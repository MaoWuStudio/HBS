// SPDX-License-Identifier: MPL-2.0
import type { HbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import type { ShellCommandInput } from '@shared/commands/shellCommandContract'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { HbsCommandApprovalGrant } from './command-approval-grant'
import type { HbsExecPolicyApprovalReceipt, HbsExecPolicyEvaluation } from './exec-policy'
import type { HbsTurnPermissionState } from './turn-permission-state'

interface HbsCommandApprovalRequestCommon {
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly environmentId: string
  readonly environmentProfileDigest: `sha256:${string}`
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly args: Readonly<Record<string, unknown>>
  readonly command: Readonly<ShellCommandInput>
  readonly canonicalWorkdir: string
  readonly workdirInsideWorkspace: boolean
  readonly execPolicyEvaluation?: Readonly<HbsExecPolicyEvaluation>
  readonly model?: string
  readonly signal?: AbortSignal
}

export type HbsCommandApprovalRequestInput =
  | Readonly<HbsCommandApprovalRequestCommon & {
      readonly requestKind: 'full_access'
    }>
  | Readonly<HbsCommandApprovalRequestCommon & {
      readonly requestKind: 'exec_policy'
      readonly execPolicyEvaluation: Readonly<HbsExecPolicyEvaluation>
    }>

export type HbsCommandApprovalResolution =
  | Readonly<{
      status: 'approved'
      grant: Readonly<HbsCommandApprovalGrant>
    }>
  | Readonly<{
      status: 'approved'
      execPolicyReceipt: Readonly<HbsExecPolicyApprovalReceipt>
      grant?: never
    }>
  | Readonly<{
      status: 'denied' | 'unavailable'
      reasonCode: string
      message: string
      reviewerFailure?: HbsCommandApprovalReviewerFailure
    }>

export type HbsCommandApprovalRequester = (
  input: Readonly<HbsCommandApprovalRequestInput>,
) => Promise<HbsCommandApprovalResolution>
