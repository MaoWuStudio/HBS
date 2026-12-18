// SPDX-License-Identifier: MPL-2.0
import { revalidateHbsApprovalReviewTurnBinding, type HbsApprovalReviewerOwnerSnapshot, type ResolvedHbsApprovalReviewTurnBinding } from './approval-review-turn-binding'
import { revalidateHbsTurnPermissionStateFilesystem, type HbsTurnPermissionState } from './turn-permission-state'

/** Main-only identity. This never travels to the model or Renderer. */
export interface ApprovalReviewReuseScope {
  readonly bindingDigest: string
  readonly permissionDigest: string
  readonly workspaceRoot: string
}

export interface ApprovalReviewPreparation {
  readonly sessionId: string
  readonly reviewerOwner: Readonly<HbsApprovalReviewerOwnerSnapshot>
  readonly reuseScope: Readonly<ApprovalReviewReuseScope>
}

let prepare: ((input: ApprovalReviewPreparation) => void) | undefined

export function installApprovalReviewPreparation(handler: (input: ApprovalReviewPreparation) => void): () => void {
  prepare = handler
  return () => { if (prepare === handler) prepare = undefined }
}

/** Local preparation only; failure is retried by the actual review, not chat admission. */
export function prepareApprovalReviewForTurn(
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding> | null | undefined,
  permission: Readonly<HbsTurnPermissionState> | undefined,
): void {
  if (!binding || permission?.reviewer !== 'reviewer' || permission.approvalReviewBindingDigest !== binding.digest) return
  try {
    if (!revalidateHbsApprovalReviewTurnBinding(binding, { sessionId: binding.sessionId, turnId: binding.turnId, digest: binding.digest })
      || !revalidateHbsTurnPermissionStateFilesystem(permission)) return
    prepare?.({ sessionId: binding.sessionId, reviewerOwner: binding.reviewerOwner,
      reuseScope: { bindingDigest: binding.digest, permissionDigest: permission.stateDigest, workspaceRoot: permission.workspaceRoot } })
  } catch {
    // Prewarming cannot prevent the main task or consume a model request.
  }
}
