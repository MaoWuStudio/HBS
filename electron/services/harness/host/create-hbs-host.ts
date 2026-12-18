// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, createMainOwnedWorkspaceSidecarAuthorityHost } from '../../workspace/files/workspace-filesystem-authority-composition'
import { createMainOwnedPlanMutationAuthorityPort } from '../../workspace/plans/plan-mutation-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { installWorkspaceSidecarAuthorityHost } from '../../workspace/sidecars/workspace-sidecar-authority-port'
import { installPlanMutationAuthorityPort } from '../../workspace/plans/plan-mutation-authority-port'
import { createDirectApiHostToolRuntimeHost } from '../runtime-control/direct-api-host-tool-runtime-host'
import { installDirectApiHostToolRuntimePort } from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { installRuntimeLocaleGuardHostPorts } from '../runtime-control/runtime-locale-guard'
import { getRuntimeEventLedgerStore } from '../runtime-events/runtime-event-ledger-store'
import {
  initializeRuntimeDurableExecutionControlPlane,
  shutdownRuntimeDurableExecutionControlPlane,
} from '../runtime-control/runtime-durable-execution-control-plane'
import { clearSharedRuntimeServices } from '../runtime-control/runtime-host'
import {
  configureProviderNeutralCommandTaskHistoryRoot,
  shutdownProviderNeutralCommandServices,
} from '../../tools/runtime-command/provider-neutral-command-executor'
import { createRuntimeCommandFactStore } from '../../tools/runtime-command/runtime-command-fact-store'
import { createRuntimeCommandOutboxProjector } from '../../tools/runtime-command/runtime-command-outbox-projector'
import {
  initializeRuntimeCommandFactSpine,
  shutdownRuntimeCommandFactSpine,
} from '../../tools/runtime-command/runtime-command-fact-coordinator'
import { shutdownRuntimeTaskNotifications } from '../../tools/runtime-command/runtime-task-notification-queue'
import { loadConfig, updateConfig } from '../../config/config-store'
import { initDatabase, getDb, getSessionMetadata, patchMainSessionMetadataFields, closeDatabase } from '../../persistence/database/app-database'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { beginMainStartupHistoryRecovery, completeMainStartupHistoryRecovery, failMainStartupHistoryRecovery } from '../../persistence/startup-history-recovery-lifecycle'
import { recoverInterruptedMessagesAfterHostRestart } from '../../persistence/database/app-database'
import { recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart } from '../../persistence/database/hbs-harness-core-startup-recovery'
import { loadHbsHarnessCoreSnapshotInDatabase } from '../../persistence/database/hbs-harness-storage'
import { installHbsTrustedPermissionProfileCatalog } from '../../tools/permissions/trusted-permission-profile-catalog-host'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../../tools/permissions/trusted-permission-profile-catalog'
import { initializeChatRuntime, quiesceChatHandlers } from '../../chat/dispatch/chat-runtime'
import { createHeadlessChatTurns } from './headless-chat-turns'
import { ProviderResponseRecordingService, installProviderResponseRecordingService } from '../../providers/diagnostics/provider-response-recording'
import { GEMINI_RESPONSE_RECORDING_METADATA_KEY } from '@shared/providers/providerResponseRecording'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { hasRequiredControlPlugin } from '../../host/control-tool-availability'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { resolveHostBoundWorkspaceBinding } from '../../chat/dispatch/chat-dispatch-support'
import { installWorkspaceTextWritePolicy } from '../../tools/workspace-files/workspace-text-write-policy'
import { registerHostPrivateMutationRoot } from '../../sandbox/filesystem/host-authorized-file-mutation'
import { installProjectMemoryStorageRoot } from '../../workspace/project-memory'
import { currentAppResourceService } from '../../app-resources/app-resource-service'
import { installHostAppResourceService } from '../../app-resources/host-app-resources'
import { currentScheduledTaskService } from '../schedules/scheduled-task-service'

import type { HeadlessRunConfig, HeadlessThinkingLevel } from '../../../headless/run-config'
import { SESSION_ORCHESTRATOR_METADATA_KEY } from '@shared/agents/orchestratorSettings'

export interface HbsHostOptions extends HeadlessRunConfig {
  installHostTools: () => void
  workdir: string
  provider: string
  model: string
  thinkingLevel: HeadlessThinkingLevel
  logsDirectory: string
}

/** A second composition root for the same native HBS services, without a Renderer. */
export async function createHbsHost(options: HbsHostOptions) {
  const releaseTextPolicy = installWorkspaceTextWritePolicy('lf')
  const releasePrivateUserDataRoot = registerHostPrivateMutationRoot(app.getPath('userData'))
  const releaseMemoryStorage = installProjectMemoryStorageRoot(path.join(app.getPath('userData'), 'project-memory'))
  const sessionId = `hbs-headless-${randomUUID()}`
  const provider = options.provider === 'vertex' ? 'google-vertex' : options.provider
  const vertexLocation = options.vertexLocation ?? 'global'
  const workspace = {
    id: 'hbs-headless-workspace',
    name: path.basename(options.workdir) || 'Headless workspace',
    path: options.workdir,
    branch: '',
    sessionId,
  }
  const currentConfig = loadConfig()
  const configuredProvider = currentConfig.providers[provider]
  if (!configuredProvider) throw new Error('headless_provider_not_configured')
  const explicitVertex = provider === 'google-vertex' && options.vertexProject
  const vertexBaseUrl = explicitVertex
    ? googleVertexBaseUrl(options.vertexProject!, vertexLocation)
    : undefined
  const baseUrl = options.baseUrl ?? vertexBaseUrl ?? configuredProvider.baseUrl
  const resolvedCredentialId = options.credentialId
    ?? configuredProvider?.activeApiKeyId
    ?? configuredProvider?.apiKeys?.find(key => key.enabled !== false && Boolean(key.apiKey))?.id
  if ((options.credentialId || provider === 'openai' || provider === 'google-vertex') && (!resolvedCredentialId || !configuredProvider.apiKeys?.some(key => key.id === resolvedCredentialId && key.apiKey))) {
    throw new Error('headless_selected_credential_missing')
  }
  const headlessAgentProfiles = normalizeAgentProfiles(currentConfig.agentProfiles).map(profile => ({
    ...profile,
    tools: { ...profile.tools, deliver_artifact: false, ...options.tools },
  }))
  updateConfig({ providers: { [provider]: { ...configuredProvider, baseUrl, defaultModel: options.model,
    ...(resolvedCredentialId ? { activeApiKeyId: resolvedCredentialId, keyRotationMode: 'manual' as const } : {}) } },
    agentProfiles: headlessAgentProfiles,
    ...(options.orchestrator ? { orchestratorSettings: { version: 1, orchestratorModel: options.orchestrator.orchestratorModel,
      executorModel: options.orchestrator.executorModel } } : {}),
    workspaces: [workspace], newSessionPermissionProfileId: options.permissionProfileId ?? ':danger-full-access',
    newSessionApprovalPolicy: options.approvalPolicy ?? 'never', newSessionApprovalReviewer: options.approvalReviewer ?? 'user',
  })
  const workspaceHost = { loadWorkspaces: () => loadConfig().workspaces ?? [] }
  const releaseWorkspaceFilesystem = installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort(workspaceHost))
  const releaseWorkspaceSidecar = installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(workspaceHost))
  const releasePlanMutation = installPlanMutationAuthorityPort(createMainOwnedPlanMutationAuthorityPort(workspaceHost))
  installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
  installRuntimeLocaleGuardHostPorts()
  installHbsTrustedPermissionProfileCatalog({ status: 'ready', snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT })
  configureProviderNeutralCommandTaskHistoryRoot(path.join(app.getPath('userData'), 'runtime', 'provider-neutral-command'))
  beginMainStartupHistoryRecovery()
  try {
    initDatabase()
    recoverInterruptedMessagesAfterHostRestart()
    await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
    completeMainStartupHistoryRecovery()
  } catch (error) { failMainStartupHistoryRecovery(); throw error }
  const ledger = getRuntimeEventLedgerStore()
  await initializeRuntimeDurableExecutionControlPlane({ ledger })
  const store = createRuntimeCommandFactStore(getDb())
  const commandStartup = initializeRuntimeCommandFactSpine({ store, projector: createRuntimeCommandOutboxProjector({ store, ledger }) })
  if (commandStartup.status !== 'ready') throw new Error(commandStartup.reasonCode)
  initializeChatRuntime()
  currentScheduledTaskService()?.shutdown()
  const { service: appResources, release: releaseAppResources } = installHostAppResourceService({ verifyManualGuides: true })
  options.installHostTools()
  createMainOwnedSession({ title: 'Headless session', provisional: false,
    initialMetadata: { preferredWorkspaceId: workspace.id, preferredWorkspacePath: options.workdir, preferredBackendType: 'native_agent',
      preferredApiProvider: provider, preferredModel: options.model, preferredThinkingTier: options.thinkingLevel === 'medium' ? 'mid' : options.thinkingLevel,
      webSearchExecution: 'auto', ...(options.orchestrator ? { [SESSION_ORCHESTRATOR_METADATA_KEY]: {
        version: 1, enabled: options.orchestrator.enabled, orchestratorModel: options.orchestrator.orchestratorModel ? { ...options.orchestrator.orchestratorModel } : null,
      } } : {}) } }, { randomUuid: () => sessionId })
  let workspaceAuthoritiesReleased = false
  const releaseWorkspaceAuthorities = () => {
    if (workspaceAuthoritiesReleased) return
    workspaceAuthoritiesReleased = true
    releasePlanMutation()
    releaseWorkspaceSidecar()
    releaseWorkspaceFilesystem()
  }
  const cleanupPartialStartup = async () => {
    try { await quiesceChatHandlers() } catch { /* ignore */ }
    try { await shutdownProviderNeutralCommandServices() } catch { /* ignore */ }
    shutdownRuntimeDurableExecutionControlPlane()
    shutdownRuntimeTaskNotifications()
    shutdownRuntimeCommandFactSpine()
    releaseWorkspaceAuthorities()
    releaseAppResources()
    releaseMemoryStorage()
    releasePrivateUserDataRoot()
    releaseTextPolicy()
    await closeDatabase()
    clearSharedRuntimeServices()
  }
  if (resolveHostBoundWorkspaceBinding(sessionId, undefined, getSessionMetadata(sessionId))?.canonicalPath !== options.workdir) {
    await cleanupPartialStartup()
    throw new Error('headless_workspace_binding_mismatch')
  }
  if (currentAppResourceService() !== appResources) {
    await cleanupPartialStartup()
    throw new Error('headless_app_resources_missing')
  }
  const manualProbe = await appResources.execute(
    'file_read',
    { path: 'hongbaoshu://help/tool-guides/commands.md', limit: 1 },
    { sessionId, workspacePath: options.workdir, assertCurrent: () => {}, authorizeOtherWorkspaces: async () => false },
  )
  if (manualProbe.action !== 'read' || !manualProbe.content?.startsWith('1\t# ')) {
    await cleanupPartialStartup()
    throw new Error('headless_manual_probe_failed')
  }
  const recording = new ProviderResponseRecordingService({ directory: () => path.join(options.logsDirectory, 'provider-responses'),
    readSession: id => getSessionMetadata(id) ?? {},
    writePreference: (id, preference) => { patchMainSessionMetadataFields(id, { set: { [GEMINI_RESPONSE_RECORDING_METADATA_KEY]: preference } }) },
    openDirectory: async () => { throw new Error('desktop_ui_unavailable') },
  })
  const releaseRecording = installProviderResponseRecordingService(recording)
  if (provider === 'google-vertex') await recording.set({ sessionId, enabled: true })
  let recordingDisposed = false
  const disposeRecording = async () => {
    if (recordingDisposed) return
    recordingDisposed = true
    await recording.dispose()
    releaseRecording()
  }
  let stopPromise: Promise<void> | undefined
  const stop = () => {
    stopPromise ??= (async () => {
      await quiesceChatHandlers()
      shutdownRuntimeTaskNotifications()
      await disposeRecording()
      releaseWorkspaceAuthorities()
    })()
    return stopPromise
  }
  let closePromise: Promise<void> | undefined
  const close = () => {
    closePromise ??= (async () => {
      try {
        await stop()
      } finally {
        await shutdownProviderNeutralCommandServices()
        shutdownRuntimeDurableExecutionControlPlane()
        shutdownRuntimeTaskNotifications()
        shutdownRuntimeCommandFactSpine()
        releaseWorkspaceAuthorities()
        releaseAppResources()
        releaseMemoryStorage()
        releasePrivateUserDataRoot()
        releaseTextPolicy()
        await closeDatabase()
        clearSharedRuntimeServices()
      }
    })()
    return closePromise
  }
  return {
    sessionId,
    ...createHeadlessChatTurns({
      sessionId,
      apiProvider: provider,
      model: options.model,
      thinkingTier: options.thinkingLevel === 'medium' ? 'mid' : options.thinkingLevel,
    }),
    snapshot: () => getDb().transaction(() => loadHbsHarnessCoreSnapshotInDatabase(getDb(), sessionId))(),
    capabilitySnapshot: () => {
      const configured = getCapabilityBroker().snapshot(sessionId)
      return {
        ...configured,
        activeTools: configured.activeTools.filter(hasRequiredControlPlugin),
        availableTools: configured.availableTools.filter(hasRequiredControlPlugin),
      }
    },
    stop,
    close,
  }
}
