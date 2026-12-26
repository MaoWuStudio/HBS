// SPDX-License-Identifier: MPL-2.0
import type { HarnessToolResolverContext } from '@hongbaoshu/harness-core'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { ProviderConfig } from '../../ai/types'
import { createHbsHarnessCoreUserMetadata, readHbsHarnessCorePresentation } from '../../persistence/database/hbs-harness-core-presentation'
import { buildHbsUserTurnAttachmentManifest } from '../../persistence/database/hbs-user-file-attachments'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import {
  captureHbsApprovalReviewTurnBinding,
  resolveHbsApprovalReviewTurnBinding,
  revokeHbsApprovalReviewMainEvidence,
  type HbsApprovalReviewTurnBinding,
} from '../../tools/permissions/approval-review-turn-binding'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'
import type { AdmittedChatPendingUserTurn } from '../dispatch/chat-dispatch-transcript-lifecycle'
import type { resolveApprovalReviewerProvider } from '../../routing/api-provider-config'
import { recordDefaultChatEnvironment, type createMainChatTurnPermissionState } from './chat-turn-permission-state'

/** Verify the exact committed message and turn before issuing the deferred workspace context. */
export function resolveDurableReviewerAuthority(input: Readonly<{
  context: Readonly<HarnessToolResolverContext>
  sessionId: string
  permissionTurnId: string
  dispatchSignal?: AbortSignal
  runtimeAuthorityGeneration: number
  executionRoute: ExecutionRoute
  apiProviderConfig: Readonly<ProviderConfig> | null
  reviewerRuntime?: ReturnType<typeof resolveApprovalReviewerProvider>
  delegatedWork?: DispatchChatParams['agentTaskWork']
  pendingUser: Readonly<AdmittedChatPendingUserTurn>
  currentUserModelContent: string
  defaultSelection?: Parameters<typeof recordDefaultChatEnvironment>[1]
  resolvePermission(binding: Readonly<HbsApprovalReviewTurnBinding>): ReturnType<typeof createMainChatTurnPermissionState>
  issueWorkspaceExecutionContext(state: Readonly<HbsTurnPermissionState>): ToolExecutionContext
}>) {
  const { context, sessionId, permissionTurnId, dispatchSignal, runtimeAuthorityGeneration,
    executionRoute, apiProviderConfig, reviewerRuntime, pendingUser, currentUserModelContent } = input
  const assertDeferredAuthorityIsCurrent = () => {
    if (context.signal.aborted || dispatchSignal?.aborted) {
      throw new Error('hbs_workspace_runtime_deferred_authority_aborted')
    }
    if (
      runtimeAuthorityGeneration
      !== getMainSessionRuntimeAuthorityGeneration(sessionId)
    ) {
      throw new Error('hbs_workspace_runtime_tool_generation_invalid')
    }
  }
  assertDeferredAuthorityIsCurrent()
  if (executionRoute.kind !== 'direct_model' || !apiProviderConfig) {
    throw new Error('hbs_permission_turn_reviewer_owner_invalid')
  }
  const durableUsers = context.session.messages.filter((message) => (
    message.id === pendingUser.messageId
  ))
  const durableTurns = context.session.turns.filter((turn) => turn.id === context.turnId)
  const durableUser = durableUsers[0]
  const durableTurn = durableTurns[0]
  const presentation = durableUser
    ? readHbsHarnessCorePresentation(durableUser.metadata)
    : undefined
  const durableUserModelContent = durableUser?.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
  // Durable Core appends the retained-file manifest as another text part.
  // Rebuild it from the admitted input, never from the row being verified.
  const expectedUserMetadata = createHbsHarnessCoreUserMetadata({
    userMessageId: pendingUser.messageId,
    displayContent: pendingUser.displayContent,
    attachments: pendingUser.attachments,
  })
  const expectedUserModelContent = currentUserModelContent
    + (buildHbsUserTurnAttachmentManifest(
      pendingUser.messageId,
      expectedUserMetadata,
      (pendingUser.attachments ?? []).filter((attachment) => attachment.type === 'image'),
    ) ?? '')
  if (
    context.sessionId !== sessionId
    || context.session.id !== sessionId
    || durableUsers.length !== 1
    || durableTurns.length !== 1
    || durableUser?.role !== 'user'
    || durableUserModelContent !== expectedUserModelContent
    || !Number.isSafeInteger(durableUser.createdAt)
    || durableUser.createdAt < 0
    || durableTurn?.status !== 'running'
    || durableTurn.inputMessageId !== pendingUser.messageId
    || presentation?.role !== 'user'
    || presentation.userMessageId !== pendingUser.messageId
    || presentation.displayContent !== pendingUser.displayContent
  ) {
    throw new Error('hbs_permission_turn_durable_user_mismatch')
  }

  assertDeferredAuthorityIsCurrent()
  const binding = captureHbsApprovalReviewTurnBinding({
    sessionId,
    turnId: permissionTurnId,
    source: {
      kind: 'persisted_user_message',
      messageId: pendingUser.messageId,
      expectedContent: pendingUser.displayContent,
    },
    executionRoute: reviewerRuntime?.executionRoute ?? executionRoute,
    providerConfig: reviewerRuntime?.providerConfig ?? apiProviderConfig,
    delegatedWork: input.delegatedWork,
  })
  const evidenceBinding = binding
    ? resolveHbsApprovalReviewTurnBinding(binding, {
        sessionId,
        turnId: permissionTurnId,
      })
    : null
  if (
    !binding
    || !evidenceBinding
    || evidenceBinding.reviewBoundarySource.messageId
      !== pendingUser.messageId
    || evidenceBinding.reviewBoundarySource.expectedContent
      !== pendingUser.displayContent
    || evidenceBinding.reviewBoundarySource.expectedTimestamp !== durableUser.createdAt
  ) {
    if (evidenceBinding) revokeHbsApprovalReviewMainEvidence(evidenceBinding)
    throw new Error('hbs_permission_turn_reviewer_binding_invalid')
  }

  let executionContext: ToolExecutionContext | undefined
  try {
    const permissionResolution = input.resolvePermission(binding)
    if (permissionResolution?.status !== 'ready') {
      throw new Error(permissionResolution?.reasonCode ?? 'hbs_permission_turn_profile_snapshot_invalid')
    }
    assertDeferredAuthorityIsCurrent()
    executionContext = input.issueWorkspaceExecutionContext(permissionResolution.state)
    if (input.defaultSelection) {
      assertDeferredAuthorityIsCurrent()
      recordDefaultChatEnvironment(sessionId, input.defaultSelection, permissionResolution.state)
    }
    return { evidenceBinding, permissionState: permissionResolution.state, executionContext }
  } catch (error) {
    try {
      if (executionContext) releaseMainWorkspaceToolExecutionContext(executionContext)
    } finally {
      revokeHbsApprovalReviewMainEvidence(evidenceBinding)
    }
    throw error
  }
}
