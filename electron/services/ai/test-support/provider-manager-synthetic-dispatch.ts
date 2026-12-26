// SPDX-License-Identifier: MPL-2.0
import type { AIProvider, ChatParams, ChatChunk, ProviderConfig } from '../types'
import { createProviderManagerBoundaryErrorStream } from '../provider-manager-route-boundary'
import type {
  MainHostDurableExecutionObserverResolver,
} from '../../harness/runtime-control/main-host-runtime-capability-execution-transaction'
import { createOpenAIResponsesProviderTranscriptIdentity } from '../../providers/openai-responses-provider-transcript'
import {
  getOpenAIResponsesProviderTranscriptStore,
} from '../../providers/openai-responses-provider-transcript/openai-responses-provider-transcript-store'
import { authorizeDirectApiMutationPolicy } from '../../providers/direct-api/direct-api-user-turn-boundary'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import {
  filterProviderVisibleCapabilityEntries,
  filterProviderVisibleToolNames,
} from '@shared/providers/providerToolExposurePolicy'
import { providerVisionCapabilityAllowsImageAttempt } from '@shared/providers/providerVisionCapability'
import {
  createProviderVisionProjectionIdentity,
  resolveProviderPromptImageSupport,
} from '../../providers/capabilities/provider-vision-capability'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { XAI_DEFAULT_BASE_URL, XAI_DEFAULT_MODEL } from '@shared/providers/providerDefaults'
import {
  isContextCompactionProviderNativeToolPolicy,
} from '../../providers/protocol/provider-native-tool-policy'
import { isIssuedHbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { releaseProviderNeutralCommandTurn } from '../../tools/runtime-command/provider-neutral-command-executor'
import type { ProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import {
  sameHostWorkspacePath,
} from '../provider-manager-routing'
import {
  createProviderManagerHostRuntimeCapabilityExecutor,
} from './provider-manager-host-runtime-capability-executor'
import { getCapabilityBroker } from '../capability-broker'
import { compileRuntimeToolSurface } from '@shared/tools/runtimeToolSurfaceCompiler'

import type { ProviderManager } from '../provider-manager'
import { ExternalAgentDispatch } from '../provider-manager-external-dispatch'
import type { ProviderDispatchCloser } from '../provider-manager-routing'

function currentDirectApiUserContent(params: Readonly<ChatParams>): string | undefined {
  if (typeof params.rawUserContent === 'string') return params.rawUserContent
  for (let index = params.messages.length - 1; index >= 0; index -= 1) {
    const message = params.messages[index]
    if (message?.role === 'user' && typeof message.content === 'string') return message.content
  }
  return undefined
}

function resolveProviderAllowedToolsForSession(params: ChatParams): string[] | undefined {
  if (Array.isArray(params.allowedTools)) {
    if (params.sessionId) {
      getCapabilityBroker().ensureSession(params.sessionId, {
        allowedTools: params.allowedTools,
      })
    }
    return filterProviderVisibleToolNames([...new Set(params.allowedTools.flatMap(name => typeof name === 'string' && name.trim() ? [name.trim()] : []))])
  }

  if (!params.sessionId) {
    return compileRuntimeToolSurface({
      requestedAllowedToolsSource: 'profile-default',
      capabilityEntries: params.capabilityEntries,
      source: 'provider-manager-sessionless-default-surface',
    }).allowedTools
  }

  const brokerState = getCapabilityBroker().ensureSession(params.sessionId)
  return compileRuntimeToolSurface({
    requestedAllowedTools: brokerState.activeTools,
    requestedAllowedToolsSource: 'session-stale',
    capabilityEntries: params.capabilityEntries,
    source: 'provider-manager-default-surface',
  }).allowedTools
}

type ProviderTranscriptProjectionBinding<TIdentity, TTranscript> = Readonly<{
  identity: TIdentity
  load(): TTranscript | null
  commit(transcript: TTranscript): void | Promise<void>
}>

function createReadOnlyContextCompactionTranscriptBinding<TIdentity, TTranscript>(
  binding: ProviderTranscriptProjectionBinding<TIdentity, TTranscript>,
): ProviderTranscriptProjectionBinding<TIdentity, TTranscript> {
  return Object.freeze({
    identity: binding.identity,
    load: () => binding.load(),
    commit: (_transcript: TTranscript) => {
      throw new Error('Context compaction transcript projection is read-only.')
    },
  })
}

function bindProviderTranscriptToRuntimeAuthority<
  TIdentity extends Readonly<{ sessionId: string }>,
  TTranscript,
>(
  binding: ProviderTranscriptProjectionBinding<TIdentity, TTranscript>,
): ProviderTranscriptProjectionBinding<TIdentity, TTranscript> {
  const expectedGeneration = getMainSessionRuntimeAuthorityGeneration(binding.identity.sessionId)
  const assertCurrent = () => {
    if (
      getMainSessionRuntimeAuthorityGeneration(binding.identity.sessionId)
      !== expectedGeneration
    ) {
      throw new Error('Provider transcript authority was revoked by a session history mutation.')
    }
  }
  return Object.freeze({
    identity: binding.identity,
    load: () => {
      assertCurrent()
      return binding.load()
    },
    commit: (transcript: TTranscript) => {
      assertCurrent()
      return binding.commit(transcript)
    },
  })
}


type DispatchOwner = ConstructorParameters<typeof ExternalAgentDispatch>[0]
type FixtureConfig = Pick<ProviderConfig, 'provider' | 'baseUrl' | 'model' | 'visionCapabilityOverride' | 'visionMediaTypesOverride'> & {
  credentialKeyId: string
}

interface SyntheticManager {
  activeProvider?: AIProvider
  sessionProviders: Map<string, AIProvider>
  nativeExecutionProviders: WeakSet<AIProvider>
  directApiProviderConfigs: WeakMap<AIProvider, FixtureConfig>
  reserveExternalProvider: DispatchOwner['reserveProvider']
  registerDispatchCloser(closer: ProviderDispatchCloser): void
  unregisterDispatchCloser(closer: ProviderDispatchCloser): void
  replacePersistentClaudeProvider: DispatchOwner['replacePersistentProvider']
}

/** Only fixtures simulate a direct provider receiving a Host executor. */
class SyntheticProviderDispatch extends ExternalAgentDispatch {
  run(params: ChatParams, nativeExecution: boolean, directApiProviderConfig: FixtureConfig | undefined,
    resolveDurableExecutionObserver?: MainHostDurableExecutionObserverResolver): AsyncGenerator<ChatChunk> {
    const dispatchSessionId = params.sessionId?.trim() ? params.sessionId : undefined
    const dispatchProviderId = directApiProviderConfig?.provider
    const directApiMutationAuthorization = nativeExecution
      ? authorizeDirectApiMutationPolicy(
          params.hostDirectApiUserTurnBoundary,
          {
            sessionId: dispatchSessionId ?? '',
            currentUserContent: currentDirectApiUserContent(params),
          },
        )
      : undefined
    const stableDirectApiRequestBoundaryId = directApiMutationAuthorization
      ?.boundary?.requestBoundaryId
    const providerDispatchModel = params.model ?? directApiProviderConfig?.model
    const providerVisionOverrideApplies = Boolean(
      !directApiProviderConfig?.model
      || providerDispatchModel === directApiProviderConfig.model,
    )
    const providerImageSupport = directApiProviderConfig
      ? resolveProviderPromptImageSupport({
          enabled: true,
          provider: directApiProviderConfig.provider,
          model: providerDispatchModel,
          endpoint: directApiProviderConfig.baseUrl,
          capabilityOverride: providerVisionOverrideApplies
            ? directApiProviderConfig.visionCapabilityOverride
            : undefined,
          mediaTypesOverride: providerVisionOverrideApplies
            ? directApiProviderConfig.visionMediaTypesOverride
            : undefined,
        })
      : {
          capability: params.hostProviderVisionCapability ?? 'unsupported',
          ...(params.hostProviderImageMediaTypes !== undefined
            ? { mediaTypes: [...params.hostProviderImageMediaTypes] }
            : {}),
        }
    const providerViewImageAllowed = Boolean(
      directApiProviderConfig
      && providerVisionCapabilityAllowsImageAttempt(providerImageSupport.capability)
      && (providerImageSupport.mediaTypes?.length ?? 0) > 0,
    )
    const registeredTurnPermissionState = params.hostTurnPermissionState
    const resolvedDispatchAllowedTools = resolveProviderAllowedToolsForSession({ ...params, sessionId: dispatchSessionId })
    const dispatchAllowedTools = filterProviderVisibleToolNames(
      resolvedDispatchAllowedTools ?? [],
    )
    const visionFilteredDispatchAllowedTools = dispatchAllowedTools?.filter((toolName) => (
      toolName !== 'view_image' || providerViewImageAllowed
    ))
    const allowedToolIdentities = new Set(visionFilteredDispatchAllowedTools ?? [])
    const dispatchProviderCapabilityCandidates = Array.isArray(params.capabilityEntries)
      ? filterProviderVisibleCapabilityEntries(params.capabilityEntries).filter((entry) => (
          allowedToolIdentities.has(entry.name) || allowedToolIdentities.has(entry.id)
        ))
      : []
    const frozenProviderCapabilityEntries = this.runtimeExecutionReceipts.snapshot(
      dispatchProviderCapabilityCandidates,
    ) as readonly RuntimeCapabilityEntry[] | null
    const frozenCapabilityEntries = frozenProviderCapabilityEntries
      ? Object.freeze(frozenProviderCapabilityEntries.filter((entry) => (
          entry.enabled
          && entry.mounted
          && entry.audit?.executable === true
        )))
      : null
    const frozenAllowedTools = this.runtimeExecutionReceipts.snapshot(
      visionFilteredDispatchAllowedTools ?? [],
    ) as readonly string[] | null
    const candidateMcpServerAssets = params.mcpServerAssets
    const frozenMcpServerAssets = candidateMcpServerAssets === undefined
      ? null
      : this.runtimeExecutionReceipts.snapshot(candidateMcpServerAssets)
    const registeredHostExecutionContext = params.hostExecutionContext
    const registeredHostExecutionContextIsCurrent = registeredHostExecutionContext === undefined
      || isCurrentMainWorkspaceToolExecutionContext(registeredHostExecutionContext)
    const snapshotFailureReasonCodes = [
      !frozenProviderCapabilityEntries ? 'provider_capability_entries_non_canonical' : null,
      !frozenAllowedTools ? 'allowed_tools_non_canonical' : null,
      candidateMcpServerAssets !== undefined && !frozenMcpServerAssets
        ? 'mcp_server_assets_non_canonical'
        : null,
      !registeredHostExecutionContextIsCurrent
        ? 'host_execution_context_not_main_issued'
        : null,
    ].filter((reasonCode): reasonCode is string => Boolean(reasonCode))
    if (snapshotFailureReasonCodes.length > 0) {
      // Never log capability identities, arguments, workspace paths, or session
      // identifiers here. Counts and stable reason codes are sufficient to
      // distinguish a fail-closed snapshot rejection from an empty tool surface.
      console.warn('[ProviderManager] Provider dispatch snapshot rejected', {
        reasonCodes: snapshotFailureReasonCodes,
        providerCapabilityCandidateCount: dispatchProviderCapabilityCandidates.length,
        allowedToolCount: visionFilteredDispatchAllowedTools?.length ?? 0,
        mcpServerAssetCount: params.mcpServerAssets?.length ?? 0,
      })
      return createProviderManagerBoundaryErrorStream('provider_dispatch_snapshot_rejected')
    }
    const dispatchSnapshotReady = Boolean(
      dispatchSessionId
      && frozenProviderCapabilityEntries
      && frozenCapabilityEntries
      && frozenAllowedTools
      && (candidateMcpServerAssets === undefined || frozenMcpServerAssets)
      && registeredHostExecutionContextIsCurrent,
    )
    const contextCompactionParentSessionId =
      isContextCompactionProviderNativeToolPolicy(params.hostProviderNativeToolPolicy)
        ? params.hostPromptCacheKeySessionId?.trim() || undefined
        : undefined
    const transcriptProjectionSessionId = contextCompactionParentSessionId ?? dispatchSessionId
    const providerVisionProjectionIdentity = createProviderVisionProjectionIdentity(
      providerImageSupport,
    )
    const openAIResponsesProviderIdentity = transcriptProjectionSessionId
      && dispatchProviderId === 'xai'
      && directApiProviderConfig
      ? createOpenAIResponsesProviderTranscriptIdentity({
          sessionId: transcriptProjectionSessionId,
          provider: dispatchProviderId,
          endpoint: directApiProviderConfig.baseUrl || XAI_DEFAULT_BASE_URL,
          credentialKeyId: directApiProviderConfig.credentialKeyId,
          model: params.model || directApiProviderConfig.model || XAI_DEFAULT_MODEL,
          profile: `xai-openai-responses@1|${providerVisionProjectionIdentity}`,
        })
      : undefined
    const openAIResponsesProviderTranscriptBindingCandidate = openAIResponsesProviderIdentity
      ? getOpenAIResponsesProviderTranscriptStore().binding(openAIResponsesProviderIdentity)
      : undefined
    const openAIResponsesProviderTranscriptAuthorityBinding = openAIResponsesProviderTranscriptBindingCandidate
      ? bindProviderTranscriptToRuntimeAuthority(openAIResponsesProviderTranscriptBindingCandidate)
      : undefined
    const openAIResponsesProviderTranscriptBinding = openAIResponsesProviderTranscriptAuthorityBinding
      && contextCompactionParentSessionId
      ? createReadOnlyContextCompactionTranscriptBinding(openAIResponsesProviderTranscriptAuthorityBinding)
      : openAIResponsesProviderTranscriptAuthorityBinding
    // Retain the exact Main-issued object only in this Host closure. Cloning or
    // serializing it would intentionally strip its WeakMap authority brand.
    const dispatchExecutionContext = dispatchSnapshotReady
      && dispatchSessionId
      && registeredHostExecutionContext
      ? registeredHostExecutionContext
      : undefined
    const dispatchWorkspacePath = dispatchExecutionContext?.workspaceRoot
    const dispatchTurnPermissionState = registeredTurnPermissionState
      && isIssuedHbsTurnPermissionState(registeredTurnPermissionState)
      && dispatchSessionId === registeredTurnPermissionState.sessionId
      && dispatchWorkspacePath
      && sameHostWorkspacePath(
        dispatchWorkspacePath,
        registeredTurnPermissionState.workspaceRoot,
      )
      ? registeredTurnPermissionState
      : undefined
    const { dispatchId, controller: dispatchController } = this
    const dispatchSignal = params.signal
    const dispatchState = { open: true }
    const providerMediaSidecars = new Set<ProviderImageSidecar>()
    const disposeProviderMediaSidecars = () => {
      for (const sidecar of providerMediaSidecars) sidecar.dispose()
      providerMediaSidecars.clear()
    }
    const hostRuntimeCapabilityExecutor = (
      dispatchSnapshotReady
      && nativeExecution
      && dispatchExecutionContext
      && dispatchTurnPermissionState
    ) ? createProviderManagerHostRuntimeCapabilityExecutor({
        dispatchId,
        dispatchSessionId,
        dispatchState,
        dispatchSignal,
        executionSignal: dispatchController.signal,
        frozenCapabilityEntries,
        dispatchTurnPermissionState,
        dispatchExecutionContext,
        dispatchWorkspacePath,
        ...(params.model || directApiProviderConfig?.model
          ? { model: params.model || directApiProviderConfig?.model }
          : {}),
        ...(params.reasoningConfig?.codexReasoningLevel || params.reasoningConfig?.tier
          ? {
              reasoningEffort: params.reasoningConfig.codexReasoningLevel
                || params.reasoningConfig.tier,
            }
          : {}),
        runtimeExecutionReceipts: this.runtimeExecutionReceipts,
        providerMediaSidecars,
        ...(resolveDurableExecutionObserver ? { resolveDurableExecutionObserver } : {}),
      })
      : undefined

    const {
      hostRuntimeCapabilityExecutor: _untrustedHostExecutor,
      hostOpenAIResponsesProviderTranscript: _untrustedOpenAIResponsesProviderTranscript,
      hostDirectApiUserTurnBoundary: _untrustedDirectApiUserTurnBoundary,
      hostDirectToolRequestBoundaryId: _untrustedDirectToolRequestBoundaryId,
      hostDirectApiMutationPolicy: _untrustedDirectApiMutationPolicy,
      hostExecutionContext: _hostExecutionContext,
      hostTurnPermissionState: _hostTurnPermissionState,
      hostNativeToolExecutionContext: _untrustedHostNativeToolExecutionContext,
      hostWorkspaceBinding: _untrustedHostWorkspaceBinding,
      ...providerBaseParams
    } = params
    const effectiveParams: ChatParams = {
      ...providerBaseParams,
      sessionId: dispatchSessionId,
      cwd: dispatchWorkspacePath,
      mcpServerAssets: frozenMcpServerAssets
        ? [...frozenMcpServerAssets as NonNullable<ChatParams['mcpServerAssets']>]
        : undefined,
      allowedTools: frozenAllowedTools ? [...frozenAllowedTools] : [],
      capabilityEntries: frozenProviderCapabilityEntries
        ? [...frozenProviderCapabilityEntries]
        : [],
      ...(directApiProviderConfig
        ? {
            hostProviderVisionCapability: providerImageSupport.capability,
            hostProviderImageMediaTypes: providerImageSupport.mediaTypes === undefined
              ? undefined
              : [...providerImageSupport.mediaTypes],
          }
        : {}),
      ...(hostRuntimeCapabilityExecutor ? { hostRuntimeCapabilityExecutor } : {}),
      ...(openAIResponsesProviderTranscriptBinding
        ? { hostOpenAIResponsesProviderTranscript: openAIResponsesProviderTranscriptBinding }
        : {}),
      ...(directApiMutationAuthorization
        ? { hostDirectApiMutationPolicy: directApiMutationAuthorization.mutationPolicy }
        : {}),
      ...(stableDirectApiRequestBoundaryId
        ? {
            // Only an opaque token reissued from the same persisted Main
            // message can reproduce this boundary after restart.
            hostDirectToolRequestBoundaryId: stableDirectApiRequestBoundaryId,
          }
        : {}),
    }
    return this.start(effectiveParams, {
      seal: () => { dispatchState.open = false },
      cancel: disposeProviderMediaSidecars,
      close: () => {
        releaseProviderNeutralCommandTurn(dispatchTurnPermissionState)
        disposeProviderMediaSidecars()
      },
    })
  }
}

export function dispatchSyntheticProviderForTest(
  manager: ProviderManager,
  params: ChatParams,
  observer?: MainHostDurableExecutionObserverResolver,
): AsyncGenerator<ChatChunk> {
  const state = manager as unknown as SyntheticManager
  const provider = (params.sessionId && state.sessionProviders.get(params.sessionId)) || state.activeProvider
  if (!provider) throw new Error('missing synthetic provider')
  return new SyntheticProviderDispatch({
    provider,
    reserveProvider: (owner, id) => state.reserveExternalProvider(owner, id),
    registerDispatch: closer => {
      state.registerDispatchCloser(closer)
      return () => state.unregisterDispatchCloser(closer)
    },
    replacePersistentProvider: (owner, input) => state.replacePersistentClaudeProvider(owner, input),
  }).run(params, state.nativeExecutionProviders.has(provider), state.directApiProviderConfigs.get(provider), observer)
}
