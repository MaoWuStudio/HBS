// SPDX-License-Identifier: MPL-2.0
import { hasImageSteps } from '../../tools/image-generation/image-recovery'
import { inspectPublicCapability } from '../../extensions/public-capabilities'
import { scopedGenerationConfig, sessionVideoArguments } from '../../persistence/session-generation'
import { sessionModalityChannel } from '@shared/runtime/sessionExecutionRoute'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { resolveSpeechToTextExecutionPreference } from '@shared/contracts/voiceRouting'
import { inheritSessionSpeechToTextExecution } from '../../persistence/session-modality-preferences'
import { voiceDestination } from '../../extensions/background-modality-routing'
import { providerVisionCapabilityAllowsImageAttempt } from '@shared/providers/providerVisionCapability'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { isSessionToolSelected, mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import type { RuntimeToolSurfaceCompilerResult } from '@shared/tools/runtimeToolSurfaceCompiler'
import type { ProviderConfig } from '../../ai/types'
import { resolveProviderPromptImageSupport } from '../../providers/capabilities/provider-vision-capability'
import { loadRuntimeWebSearchProviderSettingsFromConfig, lookupRuntimeWebSearchSecretFromConfig, type AppConfig } from '../../config/config-store'
import type { HbsToolPrefixDisclosure } from '../../harness/prompts/harness-tool-prefix'
import {
  createHbsHarnessCorePlanningInputTokenEstimator,
  resolveHbsHarnessCoreImageTokenUpperBound,
} from '../../harness/model-adapters/harness-model-adapter'
import { resolveImageRoute } from '../../tools/image-generation/runtime-image-generation-service'
import { resolveAudioRoute } from '../../tools/audio-generation/audio-routing'
import { resolveModel3dRoute } from '../../tools/model3d-generation/model3d-routing'
import { resolveVideoRoute } from '../../tools/video-generation/runtime-video-generation-service'
import { listProviderNeutralCommandTasks } from '../../tools/runtime-command/provider-neutral-command-executor'
import { listRuntimeCommandTasks } from '../../tools/runtime-command/runtime-command-task-registry'
import { isRuntimeWebSearchProviderEnabled, listRuntimeWebSearchProviderSettingsForScope } from '../../tools/web-search/runtime-web-search-provider-settings'
import { createRuntimeWebSearchProviderRegistry, resolveRuntimeWebSearchProvider } from '../../tools/web-search/runtime-web-search-provider'

/** Inspect the selected route once before compiling this turn's tool surface. */
export function resolveChatTurnCapabilities(input: Readonly<{
  sessionId: string
  sessionMetadata?: Readonly<Record<string, unknown>> | null
  model?: string
  direct: boolean
  canManageLibrary?: boolean
  providerName?: string
  apiProviderConfig: Readonly<ProviderConfig> | null
  appConfig: AppConfig
  workspacePath?: string
  capabilityEntries: readonly RuntimeCapabilityEntry[]
  toolSurfacePolicy: HbsToolPrefixDisclosure['toolSurfacePolicy']
  toolPreferences?: Readonly<Record<string, boolean>>
}>) {
  const { sessionId, providerName, apiProviderConfig, appConfig, workspacePath, toolSurfacePolicy } = input
  const provider = apiProviderConfig?.provider
  const model = input.model ?? apiProviderConfig?.model
  const endpoint = apiProviderConfig?.baseUrl
  const backgroundTaskAvailable = !!workspacePath && (
    listProviderNeutralCommandTasks({
      sessionId,
      workspacePath,
      limit: 50,
    }).some((task) => task.status === 'backgrounded')
    || listRuntimeCommandTasks({
      sessionId,
      workspacePath,
      limit: 50,
    }).some((task) => (
      task.backgrounded === true
      && (task.status === 'backgrounded' || task.status === 'blocked')
    ))
  )
  const { capability: providerVisionCapability, mediaTypes: providerImageMediaTypes } = resolveProviderPromptImageSupport({
    enabled: input.direct, provider, model, endpoint,
    capabilityOverride: apiProviderConfig?.visionCapabilityOverride,
    mediaTypesOverride: apiProviderConfig?.visionMediaTypesOverride,
  })
  const providerImageTokenUpperBound = resolveHbsHarnessCoreImageTokenUpperBound({ providerName, provider, model, endpoint })
  const planningInputTokenEstimator = createHbsHarnessCorePlanningInputTokenEstimator({ provider, model, sessionId })
  const runtimeWebSearchSettings = listRuntimeWebSearchProviderSettingsForScope({
    sessionId,
    workspacePath,
  }).at(0) ?? loadRuntimeWebSearchProviderSettingsFromConfig()
  let webSearchAvailable = isRuntimeWebSearchProviderEnabled(runtimeWebSearchSettings)
  if (webSearchAvailable && provider === 'deepseek' && input.sessionMetadata?.webSearchExecution === 'auto') {
    // Enabled settings may retain a reference to a removed key. Check only the
    // user's active service, using the same credential rules as the executor.
    const providerId = runtimeWebSearchSettings.activeProviderId
    const selected = runtimeWebSearchSettings.providerConfigs.find(config => config.providerId === providerId)
    webSearchAvailable = !!selected
      && resolveRuntimeWebSearchProvider(createRuntimeWebSearchProviderRegistry(), providerId).status === 'available'
      && lookupRuntimeWebSearchSecretFromConfig({ providerId, apiKeyRef: selected.apiKeyRef }).status === 'resolved'
  }
  const providerViewImageAllowed = (
    providerVisionCapabilityAllowsImageAttempt(providerVisionCapability)
    && (providerImageMediaTypes?.length ?? 0) > 0
  )
  const toolsEnabled = apiProviderConfig?.modelCapabilityOverrides?.tools !== 'unsupported'
  const profiles = appConfig.agentProfiles ?? []
  const profile = resolveSessionAgentProfile(input.sessionMetadata, profiles)
  const channel = sessionModalityChannel(input.sessionMetadata, provider, profile?.apiProvider)
  const generation = scopedGenerationConfig(appConfig, input.sessionMetadata, profile)
  // Keep already permitted tools callable when a channel can be installed during this turn.
  // The executor re-reads routes and enforces the live channel and transfer policy at invocation.
  const dynamic = Boolean(workspacePath && input.direct && input.canManageLibrary)
  const imageGenerationAvailable = toolsEnabled && Boolean(workspacePath) && toolSurfacePolicy.generateImage
    && (!resolveImageRoute(generation, false, channel).reason || !resolveImageRoute(generation, true, channel).reason)
  const speech = resolveSpeechToTextExecutionPreference(
    inheritSessionSpeechToTextExecution(input.sessionMetadata, profiles, appConfig.voiceSettings?.speechToText?.execution), 'auto')
  const binding = toolsEnabled && workspacePath && toolSurfacePolicy.transcribeMedia && speech === 'auto'
    ? inspectPublicCapability({ installationId: '@chat', appId: '@chat', taskId: 'transcribe_media',
      publicCapability: 'speech.transcribe', localOnly: false, mediaTypes: [] }) : undefined
  const transcribeMediaAvailable = toolsEnabled && Boolean(workspacePath) && toolSurfacePolicy.transcribeMedia
    && (binding && binding.reason !== 'unbound' ? binding.available : !voiceDestination({ ...appConfig, voiceSettings: { ...appConfig.voiceSettings, speechToText: {
      ...appConfig.voiceSettings?.speechToText, execution: speech,
    } } }, 'stt', undefined, channel).reason)
  const capabilityEntries = input.capabilityEntries.filter((entry) => toolsEnabled
    && (entry.name !== 'generate_audio' || Boolean(workspacePath) && toolSurfacePolicy.generateAudio && (dynamic || !resolveAudioRoute(generation).reason))
    && (entry.name !== 'generate_3d' || Boolean(workspacePath) && toolSurfacePolicy.generateModel3d && (dynamic || !resolveModel3dRoute(generation).reason))
    && (entry.name !== 'generate_video' || Boolean(workspacePath) && toolSurfacePolicy.generateVideo && (dynamic || !resolveVideoRoute(generation, sessionVideoArguments(generation, channel)).reason))
    && (entry.name !== 'view_image' || providerViewImageAllowed)
    && (entry.name !== 'extract_keyframes' || providerViewImageAllowed)
    && (entry.name !== 'generate_image' || imageGenerationAvailable || dynamic && toolSurfacePolicy.generateImage || Boolean(workspacePath) && hasImageSteps(sessionId))
    && (entry.name !== 'transcribe_media' || transcribeMediaAvailable)
    && (entry.kind !== 'mcp.tool' || isSessionToolSelected(mcpToolPreferenceKey(entry.sourceRef.id, entry.name), input.toolPreferences)))
  return {
    backgroundTaskAvailable, webSearchAvailable, imageGenerationAvailable, capabilityEntries,
    providerVisionCapability, providerImageMediaTypes, providerImageTokenUpperBound, planningInputTokenEstimator,
  }
}

/** Filter each list in its own order. Visibility never implies permission to execute. */
export function filterCompiledTools(
  surface: RuntimeToolSurfaceCompilerResult,
  keep: (name: string) => boolean,
  selected?: Partial<Pick<RuntimeToolSurfaceCompilerResult, 'allowedTools' | 'capabilityEntries'>>,
): RuntimeToolSurfaceCompilerResult {
  return {
    ...surface,
    allowedTools: selected?.allowedTools ?? surface.allowedTools.filter(keep),
    visibleToolNames: surface.visibleToolNames.filter(keep),
    executableToolNames: surface.executableToolNames.filter(keep),
    capabilityEntries: selected?.capabilityEntries ?? surface.capabilityEntries.filter(entry => keep(entry.name)),
  }
}
