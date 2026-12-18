// SPDX-License-Identifier: MPL-2.0
import type { ExecutionRoute } from '@shared/providers/executionRoute'

import {
  isIssuedHbsHarnessWorkspaceRuntimeToolBinding,
  type HbsHarnessWorkspaceRuntimeToolBinding,
} from '../../harness/chat/hbs-harness-workspace-runtime-tools'
import type { DispatchChatParams } from './chat-dispatch-support'
import {
  admitChatDispatchContextOwner,
  type ChatDispatchContextOwner,
} from './chat-dispatch-harness-core-owner'
import {
  createChatHarnessCoreToolAdmission,
} from './chat-dispatch-harness-core-tool-binding'
import {
  ChatSessionCoreRouteUnsupportedError,
  type AdmittedChatTranscriptWriterSelection,
} from './chat-dispatch-transcript-writer'

type ContextOwnerAdmissionInput = Parameters<typeof admitChatDispatchContextOwner>[0]
type ToolAdmissionInput = Parameters<typeof createChatHarnessCoreToolAdmission>[0]

type ChatDispatchHarnessCoreAdmissionInput = Readonly<
  Omit<ContextOwnerAdmissionInput, 'params' | 'executionRoute' | 'hasIssuedHarnessCoreToolBinding'>
  & Omit<ToolAdmissionInput, 'params' | 'executionRoute'>
  & {
    params: DispatchChatParams
    executionRoute: ExecutionRoute
    hasUnsupportedAttachments: boolean
    hasRuntimeTurnRecoveryPrompt: boolean
  }
>

type ChatDispatchHarnessCoreAdmission =
  | Readonly<{ status: 'core_route_unsupported' }>
  | Readonly<{
      status: 'selected'
      contextOwner: ChatDispatchContextOwner
      turnId: string | undefined
      toolBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined
      hasIssuedToolBinding: boolean
    }>

export type PreparedChatDispatchHarnessCoreAdmission = Readonly<{
  eligibleForHarnessCore: boolean
  turnId: string | undefined
  toolBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined
  hasIssuedToolBinding: boolean
}>

/**
 * Computes the exact Core eligibility and Host-tool binding without selecting
 * or mutating a transcript owner. Direct-model legacy sessions are rejected
 * before this phase and their historical transcript is never imported.
 */
export function prepareChatDispatchHarnessCoreAdmission(
  input: ChatDispatchHarnessCoreAdmissionInput,
): PreparedChatDispatchHarnessCoreAdmission {
  const { turnId, toolBinding } = createChatHarnessCoreToolAdmission(input)
  const hasIssuedToolBinding = isIssuedHbsHarnessWorkspaceRuntimeToolBinding(toolBinding)
  const eligibleContextOwner = admitChatDispatchContextOwner({
    ...input,
    hasIssuedHarnessCoreToolBinding: hasIssuedToolBinding,
  })
  return Object.freeze({
    eligibleForHarnessCore: eligibleContextOwner === 'harness_core'
      && Boolean(input.params.userMessageId?.trim())
      && Boolean(input.assistantMessageId)
      && (!input.hasUnsupportedAttachments || input.sessionAttachmentsAvailable === true)
      && !input.hasRuntimeTurnRecoveryPrompt,
    turnId,
    toolBinding,
    hasIssuedToolBinding,
  })
}

export function selectPreparedChatDispatchHarnessCoreAdmission(input: Readonly<{
  prepared: PreparedChatDispatchHarnessCoreAdmission
  transcriptWriterSelection: Readonly<AdmittedChatTranscriptWriterSelection>
}>): ChatDispatchHarnessCoreAdmission {
  try {
    const contextOwner = input.transcriptWriterSelection.select(
      input.prepared.eligibleForHarnessCore,
    )
    return Object.freeze({
      status: 'selected',
      contextOwner,
      turnId: input.prepared.turnId,
      toolBinding: input.prepared.toolBinding,
      hasIssuedToolBinding: input.prepared.hasIssuedToolBinding,
    })
  } catch (error) {
    if (error instanceof ChatSessionCoreRouteUnsupportedError) {
      return Object.freeze({ status: 'core_route_unsupported' })
    }
    throw error
  }
}
