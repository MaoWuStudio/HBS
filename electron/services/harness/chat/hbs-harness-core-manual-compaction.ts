// SPDX-License-Identifier: MPL-2.0
import { withFoldedBrowserObservations } from '../../browser/browser-observation-projection'
import { withSessionPromptCache } from '../../chat/providers/session-prompt-cache'
import { withCompactionSource, type VerifiedHandoff } from './compaction-source'
import { resolveHostEffectiveRegexPacks } from '../../config/regex-rules-settings'
import { readRegexRulesSettings, resolveEffectiveRegexPacks } from '@shared/regex'
import { RegexRuleBlockedError, SessionRegexRuntime, regexSceneIds, isRemoteModelEndpoint } from '../regex/session-regex-runtime'
import {
  createHarnessCore,
  createModelHarnessCompactor,
  HarnessContextWindowError,
  HarnessSessionBusyError,
  HarnessSessionNotFoundError,
  HarnessStorageWriteError,
  type HarnessCore,
  type HarnessContextCheckpoint,
  type HarnessInputTokenEstimator,
  type HarnessMessage,
  type HarnessModel,
  type HarnessToolDefinition,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import type {
  ContextCompactionCommandInput,
  ContextCompactionCommandResult,
} from '@shared/chat/contextCompactionCommand'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import {
  resolveExecutionRoute,
  resolveHarnessCoreMigrationScope,
  type DirectModelExecutionRoute,
} from '@shared/providers/executionRoute'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE } from '@shared/runtime/context/runtimePromptImage'
import type { RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'

import { resolveApiProviderConfig } from '../../chat/providers/api-provider-config'
import { ProviderManager } from '../../ai/provider-manager'
import type { ProviderConfig } from '../../ai/types'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { resolveEndpointScopedContextWindowOverrides } from '../../config/endpoint-scoped-context-window-overrides'
import { resolveMainDispatchContextWindowCapability } from '../../providers/capabilities/main-context-capability-resolution'
import {
  getDb,
  getSessionMetadata,
} from '../../persistence/database/app-database'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { resolveSessionCacheAffinityId } from '../agents/agent-task-session'
import { hydrateSessionExecutionRoute } from './chat-route-and-provider-state'
import {
  createHbsHarnessCorePlanningInputTokenEstimator,
  resolveHbsHarnessCoreInputTokenEstimator,
} from './provider-manager-harness-model-adapter'
import {
  findHarnessCoreContextCompactionAssistantAnchor,
  readHarnessCoreContextCompactionSummary,
} from './context-compaction-projection'
import { createRequestPrefixAssemblyReader, rebuildHbsHarnessCoreRequestPrefix, resolveCompactionPrefixRoute } from './hbs-harness-core-request-prefix'
import { capabilityPolicyHash, readHbsHarnessCoreToolPrefix, readForkDeclarationPrefix, type HbsHarnessCoreToolPrefixReadObservation } from './hbs-harness-core-tool-prefix'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { withHbsCompactionDiagnostics } from './hbs-harness-core-compaction-diagnostics'
import { resolveSessionCompaction, resolveSessionToolSurfacePolicy } from '../agents/agent-runtime-context-policy'
import { createHbsHarnessCoreCompactionModel, resolveHbsCompactionModelOverride, withHbsCompactionReasoning, HbsHarnessCoreCompactionModelError, type HbsHarnessCoreCompactionModel } from './hbs-harness-core-compaction-model'
import { normalizeReasoningTier } from '@shared/runtime/reasoningRuntime'

import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'
import { contextWindowCapabilityIdentityEquals } from '@shared/providers/modelCapabilities'
import type { ProjectMemoryState } from '@shared/workspace/projectMemory'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { isSessionPrefixExternalContext } from '../../providers/protocol/external-context-placement'
import { ORCHESTRATOR_RULES_ID } from './hbs-harness-orchestrator-context'
import { restoreSampledAgentTaskContext } from './agent-task-result-context'
import { withProjectMemoryCompactionMetadata } from './project-memory-context'
import { resolveHostBoundWorkspaceBinding } from '../../chat/dispatch/chat-dispatch-support'
import { randomUUID } from 'node:crypto'
import { meterModel } from '../../persistence/agent-usage-observer'
import { chatUsageContext } from '../../chat/dispatch/chat-usage-context'
import { observeAgentHookModel } from '../hooks/agent-hook-turn'
import { runAgentLifecycleHooks } from '../hooks/agent-hook-runtime'

type ManualCompactionProviderManagerPort = Pick<
  ProviderManager,
  | 'configureForExecutionRoute'
  | 'getSessionContextHistoryOwnership'
  | 'getSessionProviderName'
  | 'acquireHarnessCoreSessionModelLease'
  | 'destroyAll'
>

interface ManualCompactionRuntimePort {
  compactSession: HarnessCore['compactSession']
}

export interface HbsHarnessCoreManualCompactionDependencies {
  readonly usageContext?: typeof chatUsageContext
  readonly resolveRegexPacks?: typeof resolveHostEffectiveRegexPacks
  readonly resolveWorkspaceBinding?: typeof resolveHostBoundWorkspaceBinding
  readonly loadConfig: () => AppConfig
  readonly getSessionMetadata: typeof getSessionMetadata
  readonly resolveApiProviderConfig: typeof resolveApiProviderConfig
  readonly resolveProviderRouteBaseUrl: typeof resolveProviderRouteBaseUrl
  readonly resolveEndpointScopedContextWindowOverrides:
    typeof resolveEndpointScopedContextWindowOverrides
  readonly resolveMainDispatchContextWindowCapability:
    typeof resolveMainDispatchContextWindowCapability
  readonly resolveInputTokenEstimator: (
    providerName: string | undefined,
  ) => Readonly<HarnessInputTokenEstimator> | undefined
  readonly createPlanningInputTokenEstimator:
    typeof createHbsHarnessCorePlanningInputTokenEstimator
  readonly getPersistedToolPrefix?: (...args: Parameters<typeof readHbsHarnessCoreToolPrefix>) => ReturnType<typeof readHbsHarnessCoreToolPrefix> | Awaited<ReturnType<typeof readHbsHarnessCoreToolPrefix>>
  readonly rebuildHarnessCoreRequestPrefix: (...args: Parameters<typeof rebuildHbsHarnessCoreRequestPrefix>) => ReturnType<typeof rebuildHbsHarnessCoreRequestPrefix> | Awaited<ReturnType<typeof rebuildHbsHarnessCoreRequestPrefix>>
  readonly createProviderManager: () => ManualCompactionProviderManagerPort
  readonly createRuntime: (input: Readonly<{
    model: HarnessModel
    summaryModel?: HarnessModel
    compactionPolicy?: RuntimeContextCompactionPolicy
    inputTokenEstimator: Readonly<HarnessInputTokenEstimator>
    planningInputTokenEstimator: Readonly<HarnessInputTokenEstimator>
    projectMemory?: ProjectMemoryState
    handoff?: VerifiedHandoff
  }>) => ManualCompactionRuntimePort
}

function commandResult(
  status: ContextCompactionCommandResult['status'],
  reason: string,
  tokenStats: Readonly<{
    sourceTokens?: number
    replacementTokens?: number
  }> = {},
  checkpoint?: Readonly<HarnessContextCheckpoint>,
  messages: readonly Pick<HarnessMessage, 'id' | 'role'>[] = [],
): ContextCompactionCommandResult {
  const sourceTokens = Math.max(0, Math.floor(tokenStats.sourceTokens ?? 0))
  const replacementTokens = Math.max(0, Math.floor(tokenStats.replacementTokens ?? 0))
  const anchorMessageId = checkpoint
    ? findHarnessCoreContextCompactionAssistantAnchor(checkpoint, messages)
    : undefined
  let summary: string | undefined
  if (checkpoint) {
    try {
      summary = readHarnessCoreContextCompactionSummary(checkpoint)
    } catch (error) {
      console.warn(
        '[ContextCompaction] Persisted checkpoint summary could not be projected:',
        error,
      )
    }
  }
  return {
    status,
    sourceTokens,
    replacementTokens,
    savedTokens: Math.max(0, sourceTokens - replacementTokens),
    ...(checkpoint ? {
      checkpointId: checkpoint.id,
      sourceMessageCount: checkpoint.sourceMessageCount,
      ...(checkpoint.sourceProjection === undefined ? {} : { sourceProjection: checkpoint.sourceProjection }),
    } : {}),
    ...(summary ? { summary } : {}),
    ...(anchorMessageId ? { anchorMessageId } : {}),
    reason,
  }
}

function readMetadataString(
  metadata: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = metadata[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function resolveSessionRoute(
  sessionId: string,
  metadata: Record<string, unknown>,
) {
  interface ManualRouteParams {
    sessionId: string
    content: string
    modelLabel?: string
    providerLabel?: string
    emitResponses: false
    backendType?: string
    apiProvider?: string
    model?: string
  }
  const params = hydrateSessionExecutionRoute<ManualRouteParams>({
    sessionId,
    content: '',
    modelLabel: readMetadataString(metadata, 'lastExecutionModelLabel')
      ?? readMetadataString(metadata, 'preferredModelLabel'),
    providerLabel: readMetadataString(metadata, 'lastExecutionProviderLabel')
      ?? readMetadataString(metadata, 'preferredProviderLabel'),
    emitResponses: false,
  }, metadata)
  return { params, executionRoute: resolveExecutionRoute(params) }
}

function effectiveModel(
  executionRoute: DirectModelExecutionRoute,
  providerConfig: ProviderConfig,
): string | undefined {
  return executionRoute.modelId ?? providerConfig.model
}

function mapCoreFailure(error: unknown): ContextCompactionCommandResult {
  if (error instanceof RegexRuleBlockedError) return commandResult('failed', error.message)
  if (error instanceof HbsHarnessCoreCompactionModelError) {
    return commandResult('failed', error.code)
  }
  if (error instanceof HarnessSessionNotFoundError) {
    return commandResult('failed', 'harness_core_session_not_found')
  }
  if (error instanceof HarnessSessionBusyError) {
    return commandResult('failed', 'harness_core_session_busy')
  }
  if (error instanceof HarnessStorageWriteError) {
    return commandResult('failed', 'checkpoint_persistence_failed')
  }
  if (error instanceof HarnessContextWindowError) {
    if (
      error.code === 'context_compaction_ineffective'
      || error.code === 'context_compaction_insufficient'
    ) {
      return commandResult('not_viable', 'replacement_history_non_viable')
    }
    if (error.code === 'context_compaction_unavailable') {
      return commandResult('not_viable', 'harness_core_compaction_unavailable')
    }
    return commandResult('not_viable', error.code)
  }
  return commandResult('failed', 'harness_core_manual_compaction_failed')
}

function leaseFailureReason(
  error: ReturnType<ManualCompactionProviderManagerPort[
    'acquireHarnessCoreSessionModelLease'
  ]>['error'],
): string {
  return error?.type === 'error' && error.code?.trim()
    ? error.code.trim()
    : 'harness_core_raw_model_unavailable'
}

export function createHbsHarnessCoreManualCompaction(
  dependencies: Readonly<HbsHarnessCoreManualCompactionDependencies>,
): (input: Readonly<ContextCompactionCommandInput>, handoff?: VerifiedHandoff) => Promise<ContextCompactionCommandResult> {
  return async (input, handoff) => {
    // Core currently exposes an exact mutating compaction operation. A preview
    // must not approximate it through HBS's retired history projection.
    if (input.mode === 'preview') {
      return commandResult('not_viable', 'harness_core_preview_unavailable')
    }

    let metadata: Record<string, unknown>
    try {
      metadata = dependencies.getSessionMetadata(input.sessionId) ?? {}
    } catch {
      return commandResult('failed', 'session_metadata_unavailable')
    }
    if (Object.prototype.hasOwnProperty.call(
      metadata,
      SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
    )) {
      return commandResult('not_viable', 'selection_ai_persisted_run_reserved')
    }
    const { params, executionRoute: baseRoute } = resolveSessionRoute(input.sessionId, metadata)
    if (!baseRoute) {
      return commandResult('not_viable', 'execution_route_unavailable')
    }
    if (
      resolveHarnessCoreMigrationScope(baseRoute) !== 'core_required'
      || baseRoute.kind !== 'direct_model'
    ) {
      return commandResult('not_viable', 'harness_core_route_not_required')
    }

    let route: ReturnType<typeof resolveCompactionPrefixRoute>
    let appConfig: AppConfig
    let providerConfig: ProviderConfig | null
    try {
      appConfig = dependencies.loadConfig()
      route = resolveCompactionPrefixRoute(input.sessionId, metadata, baseRoute, appConfig)
      const { executionRoute } = route
      providerConfig = dependencies.resolveApiProviderConfig(
        executionRoute.providerId,
        executionRoute.modelId ?? params.model,
        withSessionPromptCache(appConfig, executionRoute.providerId, executionRoute.modelId ?? params.model, metadata),
        resolveSessionCacheAffinityId(input.sessionId),
      )
    } catch {
      return commandResult('failed', 'provider_configuration_failed')
    }
    if (!providerConfig) return commandResult('failed', 'provider_not_configured')
    const { executionRoute, orchestrator } = route

    let manager: ManualCompactionProviderManagerPort | undefined
    let summaryModelBinding: HbsHarnessCoreCompactionModel | undefined
    let lease: ReturnType<
      ManualCompactionProviderManagerPort['acquireHarnessCoreSessionModelLease']
    > | undefined
    try {
      manager = dependencies.createProviderManager()
      try {
        manager.configureForExecutionRoute(executionRoute, {
          providerConfig,
          sessionId: input.sessionId,
          persistedState: null,
        })
      } catch {
        return commandResult('failed', 'provider_configuration_failed')
      }

      const providerName = manager.getSessionProviderName(input.sessionId)
      if (!providerName) {
        return commandResult('not_viable', 'harness_core_provider_unavailable')
      }
      if (manager.getSessionContextHistoryOwnership(input.sessionId) !== 'host_full') {
        return commandResult('not_viable', 'provider_owned_history_not_supported')
      }
      const inputTokenEstimator = dependencies.resolveInputTokenEstimator(providerName)
      if (!inputTokenEstimator) {
        return commandResult('not_viable', 'harness_core_token_estimator_unavailable')
      }
      const model = effectiveModel(executionRoute, providerConfig)
      const planningInputTokenEstimator = dependencies.createPlanningInputTokenEstimator({
        provider: providerConfig.provider,
        model,
      })

      const canonicalBaseUrl = dependencies.resolveProviderRouteBaseUrl(
        executionRoute.providerId,
        providerConfig.baseUrl ?? appConfig.providers[executionRoute.providerId]?.baseUrl,
      )
      const contextWindowCapability = dependencies.resolveMainDispatchContextWindowCapability({
        protocolConfig: appConfig.providers[executionRoute.providerId],
        executionRoute,
        modelId: model,
        canonicalBaseUrl,
        endpointScopedOverrides: dependencies.resolveEndpointScopedContextWindowOverrides(
          appConfig.providers[executionRoute.providerId],
          canonicalBaseUrl,
        ),
      })
      const inputCapacityTokens = contextWindowCapability.status === 'known'
        ? contextWindowCapability.tokens
        : undefined
      if (inputCapacityTokens !== undefined && (
        !Number.isSafeInteger(inputCapacityTokens)
        || inputCapacityTokens <= 0
      )) {
        return commandResult('not_viable', 'context_window_invalid')
      }
      lease = manager.acquireHarnessCoreSessionModelLease({
        sessionId: input.sessionId,
        executionRoute,
        ...(model === undefined
          ? {}
          : { model }),
      })
      if (!lease.model) {
        return commandResult('not_viable', leaseFailureReason(lease.error))
      }

      const readAssembly = createRequestPrefixAssemblyReader(input.sessionId, metadata, { backendType: executionRoute.backendType, apiProvider: executionRoute.providerId, model })
      const hasScene = String(metadata.sessionProfile).startsWith('secretary-') || metadata.sessionProfile === 'extension-agent' || metadata.workspaceSlot !== undefined || metadata.extensionAssistantApp !== undefined || metadata.preferredWorkspaceCollectionId !== undefined
      const sceneAssembly = hasScene ? await readAssembly() : undefined
      const hookCwd = dependencies.resolveWorkspaceBinding?.(input.sessionId, undefined, metadata)?.canonicalPath
      const regex = new SessionRegexRuntime(input.sessionId, { workspacePath: hookCwd, sceneIds: regexSceneIds(sceneAssembly?.scene, metadata.sessionProfile === 'secretary'),
        modelId: model, apiProvider: executionRoute.providerId, backendType: executionRoute.backendType,
        isRemoteProvider: isRemoteModelEndpoint({ provider: executionRoute.providerId, baseUrl: canonicalBaseUrl ?? undefined }) },
        dependencies.resolveRegexPacks?.() ?? resolveEffectiveRegexPacks(readRegexRulesSettings(appConfig.regexRules)))
      const compactionPolicy = sceneAssembly?.runtimeContextPolicy?.compaction
        ?? resolveSessionCompaction(appConfig, metadata, undefined, undefined, undefined,
          { sessionId: input.sessionId, workspacePath: hookCwd }).runtimeContextPolicy.compaction
      const summaryOverride = resolveHbsCompactionModelOverride(compactionPolicy?.summaryModel, { ...executionRoute, modelId: model })
      if (summaryOverride) {
        summaryModelBinding = createHbsHarnessCoreCompactionModel({
          sessionId: input.sessionId,
          summaryModel: summaryOverride, regex,
        }, dependencies)
      }
      let prefixObservation: JsonObject = { source: 'rebuilt', status: 'missing', reason: 'not_recorded' }
      const summaryBase = withFoldedBrowserObservations(summaryModelBinding?.model ?? regex.model(lease.model))
      const permittedSummary = resolveSessionToolSurfacePolicy(appConfig, metadata).disabledMediaRoutes?.includes('google')
        ? (await import('../../providers/google-generate-content/file-media')).withoutGoogleMediaRead(summaryBase)
        : summaryBase
      const measuredSummary = meterModel(permittedSummary, dependencies.usageContext?.({
        sessionId: input.sessionId, metadata, workspacePath: hookCwd,
        turnId: handoff ? 'handoff:' + handoff.operationId : randomUUID(), manualCompaction: true, scene: sceneAssembly?.scene,
      }), { kind: 'summary', provider: summaryOverride?.apiProvider ?? executionRoute.providerId, model: summaryOverride?.model ?? model,
        sampled: summaryModelBinding?.sampled })
      const summaryModel = withHbsCompactionReasoning(withHbsCompactionDiagnostics(measuredSummary, {
        prefix: () => prefixObservation,
        ...(compactionPolicy?.summaryModel?.model ? { modelId: compactionPolicy.summaryModel.model } : {}),
      }), compactionPolicy, {
        backendType: executionRoute.backendType, apiProvider: executionRoute.providerId, model,
        thinkingTier: orchestrator?.thinkingTier ?? normalizeReasoningTier(metadata.preferredThinkingTier, 'off'),
      }, appConfig.modelTuning)
      try {
        let persistedTools: readonly HarnessToolDefinition[] | undefined
        let prefixRead: HbsHarnessCoreToolPrefixReadObservation = {
          status: 'missing', reason: dependencies.getPersistedToolPrefix ? 'not_recorded' : 'reader_unavailable',
        }
        try {
          persistedTools = await dependencies.getPersistedToolPrefix?.({
            sessionId: input.sessionId, routeIdentity: contextWindowCapability.identity,
            metadata, appConfig, readAssembly, orchestratorPhase: orchestrator?.phase ?? null, observe: observation => { prefixRead = observation },
          })
          if (persistedTools !== undefined) prefixRead = { ...prefixRead, status: 'reused', reason: 'validated' }
        } catch {
          // Cache reads cannot prevent compaction with the current tool projection.
          prefixRead = { status: 'failed', reason: 'reader_failed' }
        }
        prefixObservation = { source: persistedTools === undefined ? 'rebuilt' : 'persisted', ...prefixRead }
        const routeIdentity = contextWindowCapability.identity
        const currentRequestPrefix = await dependencies.rebuildHarnessCoreRequestPrefix({
          ...(prefixRead.status === 'missing' && routeIdentity && metadata[AGENT_TASK_METADATA_KEY] ? {
            readForkTools: async source => (await readForkDeclarationPrefix({
              ...source, routeIdentity, capabilityPolicyHash: capabilityPolicyHash(await readAssembly()),
            }))?.tools,
          } : {}),
          sessionId: input.sessionId, metadata, executionRoute, orchestrator, readAssembly, ...(model === undefined ? {} : { model }),
          ...(persistedTools === undefined ? {} : { includeTools: false }),
        })
        const inMemoryPrefix = persistedTools !== undefined && contextWindowCapability.identity
          ? getCapabilityBroker().getHarnessCoreRequestPrefix(input.sessionId)
          : undefined
        const effectiveContext = inMemoryPrefix
          && contextWindowCapability.identity
          && contextWindowCapabilityIdentityEquals(inMemoryPrefix.routeIdentity, contextWindowCapability.identity)
          ? [
              ...currentRequestPrefix.context.filter(isSessionPrefixExternalContext),
              ...inMemoryPrefix.context.filter(entry => (isSessionPrefixExternalContext(entry) || entry.metadata?.placement === 'fork_prefix')
                && entry.id !== 'project-memory' && entry.id !== 'workspace-agents-instructions' && entry.id !== ORCHESTRATOR_RULES_ID
                && !entry.id?.startsWith('plugin-role:') && !entry.id?.startsWith('agent-identity:')
                && !currentRequestPrefix.context.some(current => current.id === entry.id)),
              ...restoreSampledAgentTaskContext(currentRequestPrefix.context.filter(entry => !isSessionPrefixExternalContext(entry)), inMemoryPrefix.context),
            ]
          : currentRequestPrefix.context
        const hookSummaryModel = observeAgentHookModel(summaryModel, hookCwd, 'manual')
        const runtime = dependencies.createRuntime({
          model: lease.model,
          ...(summaryModelBinding || hookSummaryModel !== lease.model ? { summaryModel: hookSummaryModel } : {}),
          ...(compactionPolicy === undefined ? {} : { compactionPolicy }),
          inputTokenEstimator,
          planningInputTokenEstimator,
          ...(currentRequestPrefix.projectMemory ? { projectMemory: currentRequestPrefix.projectMemory } : {}),
          ...(handoff && { handoff }),
        })
        const compacted = await runtime.compactSession({
          ...(handoff && { signal: handoff.signal }),
          ...(input.focusInstruction ? { focusInstruction: input.focusInstruction } : {}),
          sessionId: input.sessionId,
          cacheIdentity: resolveSessionCacheAffinityId(input.sessionId),
          ...(inputCapacityTokens === undefined ? {} : { inputCapacityTokens }),
          context: effectiveContext,
          tools: persistedTools ?? currentRequestPrefix.tools,
          ...(currentRequestPrefix.reasoning === undefined
            ? {} : { reasoning: currentRequestPrefix.reasoning }),
        }, ...(handoff ? [handoff.beforeCommit] as const : []))
        if (compacted.status === 'unchanged' || !compacted.checkpoint) {
          return commandResult('not_viable', 'insufficient_compressible_history')
        }
        void runAgentLifecycleHooks({ event: 'PostCompact', cwd: hookCwd,
          sessionId: input.sessionId, invocationId: compacted.checkpoint.id, payload: { trigger: 'manual', model } })
          .catch(error => console.warn('[Hooks] Post-compaction notification failed:', error))
        return commandResult('compacted', 'harness_core_checkpoint_persisted', {
          sourceTokens: compacted.checkpoint.estimatedTokensBefore,
          replacementTokens: compacted.checkpoint.estimatedTokensAfter,
        }, compacted.checkpoint, compacted.session.messages)
      } catch (error) {
        return mapCoreFailure(error)
      }
    } catch (error) {
      return mapCoreFailure(error)
    } finally {
      try {
        summaryModelBinding?.release()
      } catch {
        // Continue releasing the answer route used to validate and plan this operation.
      }
      try {
        lease?.release()
      } catch {
        // A released sampling owner has no remaining authority. Cleanup must
        // still continue to the isolated manager even if a Provider hook fails.
      }
      try {
        manager?.destroyAll()
      } catch {
        // The compactSession result already reflects the durable Core CAS.
      }
    }
  }
}

export const compactHbsHarnessCoreSession = createHbsHarnessCoreManualCompaction({
  usageContext: chatUsageContext,
  resolveRegexPacks: resolveHostEffectiveRegexPacks,
  resolveWorkspaceBinding: resolveHostBoundWorkspaceBinding,
  loadConfig,
  getSessionMetadata,
  resolveApiProviderConfig,
  resolveProviderRouteBaseUrl,
  resolveEndpointScopedContextWindowOverrides,
  resolveMainDispatchContextWindowCapability,
  resolveInputTokenEstimator: resolveHbsHarnessCoreInputTokenEstimator,
  createPlanningInputTokenEstimator: createHbsHarnessCorePlanningInputTokenEstimator,
  getPersistedToolPrefix: readHbsHarnessCoreToolPrefix,
  rebuildHarnessCoreRequestPrefix: rebuildHbsHarnessCoreRequestPrefix,
  createProviderManager: () => new ProviderManager(),
  createRuntime: ({ model, summaryModel, compactionPolicy, inputTokenEstimator, planningInputTokenEstimator, projectMemory, handoff }) => createHarnessCore({
    model,
    storage: createHbsHarnessStorage({
      resolveDatabase: handoff ? () => { handoff.assertCurrent(); return getDb() } : getDb,
      runtimeAuthority: handoff?.authority,
      saveOperationOwner: 'manual_context_compaction',
    }),
    tools: Object.freeze([]),
    compactor: withProjectMemoryCompactionMetadata(withCompactionSource(createModelHarnessCompactor(summaryModel ?? model, {
      ...(compactionPolicy?.summaryPrompt === undefined ? {} : { instruction: compactionPolicy.summaryPrompt }),
    }), compactionPolicy, handoff), projectMemory),
    inputTokenEstimator,
    planningInputTokenEstimator,
    config: {
      toolLoop: { preserveToolResultTextFor: [CLARIFICATION_TOOL_NAME], maxToolResultImageSourceBytes: null },
      context: {
        imageTokenEstimate: RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
      },
      retry: { maxAttempts: 1 },
    },
  }),
})
