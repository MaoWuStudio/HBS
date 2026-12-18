// SPDX-License-Identifier: MPL-2.0
import {
  createHbsTurnPermissionState as createProductionHbsTurnPermissionState,
} from '../turn-permission-state'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../trusted-permission-profile-catalog'
import {
  issueTestHbsSessionSecurityInstanceSnapshot,
  removeTestHbsSessionSecurityInstance,
  resetTestHbsSessionSecurityInstances,
  rotateTestHbsSessionSecurityInstance,
} from './session-security-instance-stub'
import { issueHbsApprovalReviewTurnBindingFromMainSnapshot } from '../approval-review-turn-binding'

type ProductionInput = Parameters<typeof createProductionHbsTurnPermissionState>[0]
type TestInput = Omit<ProductionInput, 'catalogSnapshot' | 'sessionSecurityInstance'> & Readonly<{
  catalogSnapshot?: unknown
  sessionSecurityInstance?: unknown
}>

export function createHbsTurnPermissionState(input: TestInput) {
  const sessionSecurityInstance = Object.prototype.hasOwnProperty.call(
    input,
    'sessionSecurityInstance',
  )
    ? input.sessionSecurityInstance
    : issueTestHbsSessionSecurityInstanceSnapshot(String(input.sessionId))
  const sessionId = String(input.sessionId)
  const turnId = String(input.turnId)
  const approvalReviewBinding = Object.prototype.hasOwnProperty.call(
    input,
    'approvalReviewBinding',
  )
    ? input.approvalReviewBinding
    : issueHbsApprovalReviewTurnBindingFromMainSnapshot({
          sessionId,
          turnId,
          messages: [{
            id: `test-user-${turnId}`,
            sessionId,
            role: 'user',
            content: 'Complete the scoped test task in this workspace.',
            timestamp: 1,
            isComplete: true,
          }],
          source: {
            kind: 'persisted_user_message',
            messageId: `test-user-${turnId}`,
            expectedContent: 'Complete the scoped test task in this workspace.',
          },
          executionRoute: {
            kind: 'direct_model',
            backendType: 'native_agent',
            providerId: 'test-provider',
            modelId: 'test-reviewer-model',
            authOwner: 'host',
          },
          providerConfig: {
            provider: 'test-provider',
            apiKey: 'test-reviewer-credential',
            model: 'test-reviewer-model',
          },
        })
  return createProductionHbsTurnPermissionState({
    ...input,
    catalogSnapshot: Object.prototype.hasOwnProperty.call(input, 'catalogSnapshot')
      ? input.catalogSnapshot
      : DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
    sessionSecurityInstance,
    ...(approvalReviewBinding ? { approvalReviewBinding } : {}),
  })
}

export {
  issueTestHbsSessionSecurityInstanceSnapshot,
  removeTestHbsSessionSecurityInstance,
  resetTestHbsSessionSecurityInstances,
  rotateTestHbsSessionSecurityInstance,
}
