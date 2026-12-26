// SPDX-License-Identifier: MPL-2.0
import type { AppConfig } from '../../config/config-store'
import { isMainSessionExecutionDirectory, resolveMainSessionExecutionDirectory } from '../../tools/permissions/session-execution-directory'
import { isExternalAgentBackend } from '@shared/providers/executionRoute'
import { issueExternalAgentMainWorkspaceBinding } from '../../providers/cli/external-agent-workspace-binding'
import { readTurnOrchestratorStateFromDatabase, resolveConfiguredOrchestratorTurn } from '../../harness/tool-bindings/orchestrator-tools'
import { getDb, type getSessionMetadata } from '../../persistence/database/app-database'
import { revalidateMainHbsWorkspaceBinding, type HbsMainWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import type { DispatchChatParams } from './chat-dispatch-support'
import { createChatWorkspaceAssetAuthorityIssuer } from './chat-workspace-execution-context'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'

/** Resolve model overrides and the Main-issued workspace before inventory and prompt assembly. */
export function prepareChatDispatchSessionRoute(input: Readonly<{
  params: DispatchChatParams
  appConfig: AppConfig
  sessionMetadata: ReturnType<typeof getSessionMetadata>
  isolated: boolean
  secretary: boolean
  admittedPermissionWorkspaceBinding?: Readonly<HbsMainWorkspaceBinding>
}>) {
  const { appConfig, sessionMetadata, isolated, secretary, admittedPermissionWorkspaceBinding } = input
  let { params } = input
  const orchestratorContinuationSourceTurnId = params.runtimeTaskContinuation?.fromTurnId
    ?? params.inboxContinuation?.fromTurnId
    ?? params.goalContinuation?.fromTurnId
    ?? params.interruptedContinuation?.fromTurnId
  const inheritedOrchestratorTurnState = !params.orchestratorContinuation && orchestratorContinuationSourceTurnId
    ? readTurnOrchestratorStateFromDatabase(getDb(), params.sessionId, orchestratorContinuationSourceTurnId)
    : undefined
  const orchestratorTurnConfig = !isolated && params.backendType === 'native_agent'
    ? resolveConfiguredOrchestratorTurn(appConfig, {
        sessionMetadata,
        fallbackProvider: params.apiProvider,
        fallbackModel: params.model,
        fallbackThinkingTier: params.thinkingTier,
        fallbackSpeedTier: params.speedTier,
        ...(params.orchestratorContinuation ? { orchestratorContinuation: params.orchestratorContinuation } : {}),
        ...(inheritedOrchestratorTurnState ? { inheritedTurnState: inheritedOrchestratorTurnState } : {}),
        isDelegatedAgentTask: Boolean(params.agentTaskWork),
        isManualCompaction: false,
      })
    : null
  if (orchestratorTurnConfig) {
    const switchedModel = orchestratorTurnConfig.provider !== params.apiProvider
      || orchestratorTurnConfig.model !== params.model
    params = {
      ...params,
      ...(orchestratorTurnConfig.provider ? { apiProvider: orchestratorTurnConfig.provider } : {}),
      ...(orchestratorTurnConfig.model ? { model: orchestratorTurnConfig.model } : {}),
      ...(switchedModel
        ? {
            modelLabel: orchestratorTurnConfig.model,
            providerLabel: orchestratorTurnConfig.provider
              ? (appConfig.providers[orchestratorTurnConfig.provider]?.displayName ?? orchestratorTurnConfig.provider)
              : undefined,
          }
        : {}),
      ...(orchestratorTurnConfig.thinkingTier ? { thinkingTier: orchestratorTurnConfig.thinkingTier } : {}),
    }
  }
  const orchestratorReadOnlyPlanning = orchestratorTurnConfig?.readOnlyEnforced === true
  const hostWorkspaceBinding = admittedPermissionWorkspaceBinding ?? (secretary ? resolveMainSessionExecutionDirectory(params.sessionId) : undefined)
  const hostWorkspaceBindingIsIssuedForSession = revalidateMainHbsWorkspaceBinding(hostWorkspaceBinding)
    && hostWorkspaceBinding.sessionId === params.sessionId
  const externalAgentWorkspaceBinding = hostWorkspaceBindingIsIssuedForSession
    ? issueExternalAgentMainWorkspaceBinding(hostWorkspaceBinding)
    : undefined
  const hostBoundWorkspacePath = externalAgentWorkspaceBinding?.canonicalPath
  const projectWorkspacePath = isMainSessionExecutionDirectory(hostWorkspaceBinding) ? undefined : hostBoundWorkspacePath
  // A renderer cwd is neither a process working directory nor persistence
  // authority. From this point onward every local consumer sees only the
  // canonical Host-bound workspace, or no cwd at all.
  params = {
    ...params,
    cwd: undefined,
  }
  const externalAgentWorkspacePath = isExternalAgentBackend(params.backendType)
    ? hostBoundWorkspacePath
    : undefined
  if (isExternalAgentBackend(params.backendType) && !externalAgentWorkspacePath) {
    return { status: 'workspace_required' as const, params }
  }
  if (externalAgentWorkspacePath) {
    params = { ...params, cwd: externalAgentWorkspacePath }
  }
  const workspaceAssetAuthorityIssuer = hostWorkspaceBinding
    ? createChatWorkspaceAssetAuthorityIssuer({ binding: hostWorkspaceBinding, sessionId: params.sessionId })
    : undefined
  const promptRoute = {
    backendType: params.backendType ?? null, apiProvider: params.apiProvider ?? null,
    model: params.model || (params.backendType === 'native_agent'
      ? resolveApiProviderConfig(params.apiProvider, undefined, appConfig)?.model : undefined),
  }
  return {
    status: 'ready' as const,
    params, orchestratorTurnConfig, orchestratorReadOnlyPlanning, orchestratorContinuationSourceTurnId,
    hostWorkspaceBinding, hostWorkspaceBindingIsIssuedForSession, hostBoundWorkspacePath,
    externalAgentWorkspaceBinding, externalAgentWorkspacePath,
    projectWorkspacePath, workspaceAssetAuthorityIssuer, promptRoute,
  }
}
