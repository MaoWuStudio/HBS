// SPDX-License-Identifier: MPL-2.0
import { loadConfig } from '../../config/config-store'
import { resolveScopedPermissionDefaults } from '../../config/scoped-permission-defaults'
import { resolveAgentTaskWork } from '../../harness/agents/agent-task-authority'
import { fingerprintChatDispatchAdmission } from './chat-dispatch-admission-fingerprint'
import { getDb, getSessionMetadata, type DbSessionHistoryMutationWithSessionResult } from '../../persistence/database/app-database'
import type { HarnessSessionTranscriptOwner } from '../../persistence/database/harness-session-transcript-owner'
import { revokeMainSessionRuntimeAuthority, type MainSessionRuntimeAuthorityRevocationReason } from '../../persistence/session-runtime-authority-lifecycle'
import type { HbsMainWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { resolveSessionPermissionProfileSelection } from '../../tools/permissions/session-permission-profile-state'
import {
  captureHbsSessionSecurityInstanceSnapshot,
  revalidateHbsSessionSecurityInstanceSnapshot,
  type HbsSessionSecurityInstanceSnapshot,
} from '../../tools/permissions/session-security-instance'
import { resolveMainWorkspaceConfigurationId } from '../../tools/permissions/session-workspace-root-selection'
import { describeHbsTrustedPermissionProfile, type HbsTrustedPermissionProfileCatalogSnapshot } from '../../tools/permissions/trusted-permission-profile-catalog'
import { HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY } from '@shared/permissions/permissionProfiles'
import { normalizeOrchestratorSettings } from '@shared/agents/orchestratorSettings'
import { readTurnOrchestratorStateFromDatabase, resolveActiveOrchestratorTurnConfig } from '../../harness/tool-bindings/orchestrator-tools'
import { getHbsTrustedPermissionProfileCatalogHostState } from '../../tools/permissions/trusted-permission-profile-catalog-host'
import type { createAdmittedChatDispatcher } from './chat-dispatch-execution'
import { resolveHostBoundWorkspaceBinding } from '../../harness/sessions/host-workspace-binding'
import {
  type ChatDispatchAdmissionFailure,
  type DispatchChatParams,
  type RendererUserTurnDispatchClaim,
  createAssistantMessageIdForDispatch,
  readMetadataString,
} from './chat-dispatch-support'
import { createAdmittedChatTurnProjection, type AdmittedChatTurnProjection } from './chat-active-turn-projection'
import type { ChatSessionOperationLease } from '../history/chat-session-operation-admission'
import { CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES, type RendererChatUserTurnAdmission } from './chat-user-turn-admission'

type AdmittedChatDispatcher = ReturnType<typeof createAdmittedChatDispatcher>
type ChatDispatchAdmittedResult = Awaited<ReturnType<AdmittedChatDispatcher>>

export type ChatDispatchResult = ChatDispatchAdmittedResult | ChatDispatchAdmissionFailure
type ChatDispatchAdmissionAck = Readonly<{ ok: true }> | ChatDispatchAdmissionFailure

export type ChatDispatchHandle = Readonly<{
  admission: Promise<ChatDispatchAdmissionAck>
  completion: Promise<ChatDispatchResult>
}>

export type ChatDispatchEntry = {
  params: DispatchChatParams
  userTurnAdmission?: RendererChatUserTurnAdmission
  rendererUserTurnClaim?: RendererUserTurnDispatchClaim
  /** Main-only snapshot captured before this request can become active. */
  permissionSelection: ReturnType<typeof resolveSessionPermissionProfileSelection>
  permissionCatalogSnapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot> | undefined
  permissionWorkspaceBinding?: Readonly<HbsMainWorkspaceBinding>
  permissionSessionSecurityInstance: Readonly<HbsSessionSecurityInstanceSnapshot> | undefined
  requestId?: string
  userMessageId?: string
  continuationMessageId?: string
  fingerprint: string
  generation: number
  promise: Promise<ChatDispatchResult>
  admissionPromise: Promise<ChatDispatchAdmissionAck>
  resolve: (result: ChatDispatchResult) => void
  resolveAdmission: (result: ChatDispatchAdmissionAck) => void
  admissionSettled: boolean
  abortController: AbortController
  turnProjection: AdmittedChatTurnProjection
  stopRequested: boolean
  stopOriginLiveCallId?: string | undefined
  scopedControlStop?: boolean
  stopMutation?: DbSessionHistoryMutationWithSessionResult
  runtimeAuthorityRevoked: boolean
  revoked: boolean
  terminalPersistenceBlocked: boolean
  state: 'queued' | 'active' | 'settled'
  sessionTranscriptOwner: HarnessSessionTranscriptOwner | undefined
  transcriptWriter: 'harness_core' | 'legacy' | undefined
  userDurablyCommitted: boolean
  coreTerminalCommitted: boolean
  coreTerminalHistoryEmitted: boolean
  coreTerminalMutation?: DbSessionHistoryMutationWithSessionResult
  coreTerminalFailureCause?: unknown
  /** Set only after the selected transcript owner confirms the durable terminal. */
  committedTerminalStatus?: 'completed' | 'failed' | 'cancelled'
  sessionOperationLease?: ChatSessionOperationLease
}

export function fingerprintChatDispatch(params: DispatchChatParams) {
  const {
    agentTaskWork,
    userTurnAdmission,
    capturedContextFingerprintProjection,
    capturedContext,
    ...dispatchProjection
  } = params
  return fingerprintChatDispatchAdmission({
    ...dispatchProjection,
    ...(agentTaskWork ? { agentTaskIdentity: { taskId: resolveAgentTaskWork(agentTaskWork, params.sessionId).taskId,
      executionId: resolveAgentTaskWork(agentTaskWork, params.sessionId).executionId } } : {}),
    ...(userTurnAdmission
      ? {
          userTurnAdmission: userTurnAdmission.admissionDigest,
        }
      : {}),
    ...(capturedContextFingerprintProjection
      ? { capturedContext: capturedContextFingerprintProjection }
      : capturedContext
        ? { capturedContext }
        : {}),
  })
}

export function createChatDispatchEntry(
  params: DispatchChatParams,
  generation: number,
  fingerprint: string,
): ChatDispatchEntry {
  let resolve!: (result: ChatDispatchResult) => void
  let resolveAdmission!: (result: ChatDispatchAdmissionAck) => void
  const promise = new Promise<ChatDispatchResult>((resolvePromise) => {
    resolve = resolvePromise
  })
  const admissionPromise = new Promise<ChatDispatchAdmissionAck>((resolvePromise) => {
    resolveAdmission = resolvePromise
  })
  const { userTurnAdmission, rendererUserTurnClaim, ...dispatchParams } = params
  delete dispatchParams.capturedContextFingerprintProjection
  const requestId = readMetadataString(params.requestId)
  const userMessageId = readMetadataString(
    params.userMessageId,
    CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES,
  )
  const continuationMessageId = readMetadataString(params.continuation?.messageId)
  const permissionCatalogHostState = getHbsTrustedPermissionProfileCatalogHostState()
  const permissionCatalogSnapshot = permissionCatalogHostState.status === 'ready'
    ? permissionCatalogHostState.snapshot
    : undefined
  const permissionConfig = loadConfig()
  const permissionSessionSecurityInstance = captureHbsSessionSecurityInstanceSnapshot(
    params.sessionId,
  )
  const sessionMetadataForEntry = getSessionMetadata(params.sessionId)
  const permissionWorkspaceBinding = resolveHostBoundWorkspaceBinding(
    params.sessionId,
    params.cwd,
    sessionMetadataForEntry,
  )
  const permissionDefaults = resolveScopedPermissionDefaults(permissionConfig, resolveMainWorkspaceConfigurationId(permissionWorkspaceBinding))
  const permissionDefaultModeId = permissionDefaults.newSessionPermissionMode
  const permissionDefaultProfileId = permissionDefaults.newSessionPermissionProfileId
  const permissionDefaultApprovalPolicy = permissionDefaults.newSessionApprovalPolicy
  const permissionDefaultApprovalReviewer = permissionDefaults.newSessionApprovalReviewer
  let permissionSelection = resolveSessionPermissionProfileSelection(params.sessionId, {
    ...(permissionCatalogSnapshot ? { catalogSnapshot: permissionCatalogSnapshot } : {}),
    ...(permissionWorkspaceBinding ? { workspaceBinding: permissionWorkspaceBinding } : {}),
    defaultModeId: permissionDefaultModeId,
    defaultProfileId: permissionDefaultProfileId,
    defaultApprovalPolicy: permissionDefaultApprovalPolicy,
    defaultApprovalReviewer: permissionDefaultApprovalReviewer,
  })
  const orchestratorSourceTurnId = params.runtimeTaskContinuation?.fromTurnId
    ?? params.inboxContinuation?.fromTurnId
    ?? params.goalContinuation?.fromTurnId
    ?? params.interruptedContinuation?.fromTurnId
  const inheritedOrchestratorTurnState = !params.orchestratorContinuation && orchestratorSourceTurnId
    ? readTurnOrchestratorStateFromDatabase(getDb(), params.sessionId, orchestratorSourceTurnId)
    : undefined
  const orchestratorEntryConfig = params.backendType === 'native_agent'
    ? resolveActiveOrchestratorTurnConfig({
        sessionMetadata: sessionMetadataForEntry,
        orchestratorSettings: normalizeOrchestratorSettings(permissionConfig.orchestratorSettings),
        ...(params.orchestratorContinuation ? { orchestratorContinuation: params.orchestratorContinuation } : {}),
        ...(inheritedOrchestratorTurnState ? { inheritedTurnState: inheritedOrchestratorTurnState } : {}),
        isDelegatedAgentTask: Boolean(params.agentTaskWork),
        isManualCompaction: false,
      })
    : null
  if (
    orchestratorEntryConfig?.readOnlyEnforced
    && permissionCatalogSnapshot
    && permissionSelection.status === 'ready'
  ) {
    const readOnlyDescriptor = describeHbsTrustedPermissionProfile(
      permissionCatalogSnapshot,
      HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
    )
    if (readOnlyDescriptor) {
      permissionSelection = {
        status: 'ready',
        selection: {
          ...permissionSelection.selection,
          profileId: HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
          profileKind: readOnlyDescriptor.kind,
          profileDigest: readOnlyDescriptor.profileDigest,
          compilerVersion: readOnlyDescriptor.compilerVersion,
          approvalPolicy: 'on-request',
          approvalReviewer: 'user',
          modeId: 'request',
        },
      }
    }
  }
  const permissionSessionSecurityInstanceSnapshot = (
    permissionSessionSecurityInstance.status === 'ready'
    && revalidateHbsSessionSecurityInstanceSnapshot(
      permissionSessionSecurityInstance.snapshot,
      params.sessionId,
    )
  )
    ? permissionSessionSecurityInstance.snapshot
    : undefined
  return {
    params: dispatchParams,
    ...(userTurnAdmission ? { userTurnAdmission } : {}),
    ...(rendererUserTurnClaim ? { rendererUserTurnClaim } : {}),
    permissionSelection,
    permissionCatalogSnapshot,
    ...(permissionWorkspaceBinding ? { permissionWorkspaceBinding } : {}),
    permissionSessionSecurityInstance: permissionSessionSecurityInstanceSnapshot,
    ...(requestId ? { requestId } : {}),
    ...(userMessageId ? { userMessageId } : {}),
    ...(continuationMessageId ? { continuationMessageId } : {}),
    fingerprint,
    generation,
    promise,
    admissionPromise,
    resolve,
    resolveAdmission,
    admissionSettled: false,
    abortController: new AbortController(),
    turnProjection: createAdmittedChatTurnProjection(
      !params.continuation?.messageId
        && (params.emitResponses !== false || Boolean(
          userTurnAdmission || rendererUserTurnClaim || params.samplingRetry || params.interruptedContinuation || params.orchestratorContinuation,
        ))
        ? createAssistantMessageIdForDispatch()
        : undefined,
    ),
    stopRequested: false,
    runtimeAuthorityRevoked: false,
    revoked: false,
    terminalPersistenceBlocked: false,
    state: 'queued',
    sessionTranscriptOwner: undefined,
    transcriptWriter: undefined,
    userDurablyCommitted: false,
    coreTerminalCommitted: false,
    coreTerminalHistoryEmitted: false,
  }
}

export function dispatchEntryMatchesIdentifier(
  entry: ChatDispatchEntry,
  requestId: string | undefined,
  userMessageId: string | undefined,
  continuationMessageId: string | undefined,
) {
  if (requestId && entry.requestId === requestId) return true
  if (userMessageId && entry.userMessageId === userMessageId) return true
  return Boolean(
    !requestId
    && !userMessageId
    && !entry.requestId
    && !entry.userMessageId
    && continuationMessageId
    && entry.continuationMessageId === continuationMessageId,
  )
}

export function resolveChatDispatchAdmission(
  entry: ChatDispatchEntry,
  result: ChatDispatchAdmissionAck,
): void {
  if (entry.admissionSettled) return
  entry.admissionSettled = true
  entry.resolveAdmission(result)
}

export function revokeChatDispatchEntryRuntimeAuthority(
  entry: ChatDispatchEntry,
  reason: MainSessionRuntimeAuthorityRevocationReason,
): void {
  // This turn's aborted signal and disposed bindings retire its tools. A scoped
  // stop must not revoke the session generation shared by queued human work.
  if (entry.scopedControlStop && reason === 'chat_generation_stopped') return
  if (entry.runtimeAuthorityRevoked) return
  entry.runtimeAuthorityRevoked = true
  revokeMainSessionRuntimeAuthority(entry.params.sessionId, reason, entry.stopOriginLiveCallId
    ? { originLiveCallId: entry.stopOriginLiveCallId } : undefined)
}

export function settledChatDispatchHandle(result: ChatDispatchAdmissionFailure): ChatDispatchHandle {
  return {
    admission: Promise.resolve(result),
    completion: Promise.resolve(result),
  }
}

export function entryChatDispatchHandle(entry: ChatDispatchEntry): ChatDispatchHandle {
  return {
    admission: entry.admissionPromise,
    completion: entry.promise,
  }
}
