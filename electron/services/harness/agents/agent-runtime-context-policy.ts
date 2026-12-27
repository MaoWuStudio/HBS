// SPDX-License-Identifier: MPL-2.0
import { disabledMediaReadRoutes } from '@shared/tools/mediaRead'
import { DEFAULT_COMPACTION_INSTRUCTION } from '@hongbaoshu/harness-core'
import type { HbsSessionCompactionProfile } from '@hongbaoshu/frontend-api/plugin'
import { resolveAgentProfileFromIdentity } from '@shared/agents/agentAssetAssembly'
import { extractAgentIdentity, isLocalToolSessionMetadata } from '@shared/agents/agentRuntimeAssembly'
import { normalizeAgentProfiles, resolveDefaultAgentProfile } from '@shared/agents/agentProfiles'
import { resolveGenerativeUiPolicy } from '@shared/chat/chatUiArtifactDelivery'
import { scopedGenerationConfig } from '../../persistence/session-generation'
import { resolveSpeechToTextExecutionPreference } from '@shared/contracts/voiceRouting'
import { voiceRouteExecution } from '@shared/contracts/sessionVoiceRoutes'
import {
  normalizeRuntimeContextPolicy,
  RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY,
  type RuntimeCompactionPrompt,
  type RuntimeContextPolicy,
} from '@shared/runtime/runtimeContextPolicy'
import type { AppConfig } from '../../config/config-store'
import { conversationRouting, conversationScopeKeys, secretaryScopeKeys } from '../../providers/auxiliary-models'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { createSessionExecutionRoute, readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import type { ModelTuningRoute } from '@shared/prompts/modelTuning'

function resolveSessionProfile(config: Readonly<AppConfig>, metadata: Readonly<Record<string, unknown>>) {
  const profiles = normalizeAgentProfiles(config.agentProfiles)
  const identity = extractAgentIdentity(metadata.agentConfig)
  return (identity ? resolveAgentProfileFromIdentity(profiles, identity) : null) ?? resolveDefaultAgentProfile(profiles)
}

/** The live assembly and its durable tool-prefix fingerprint share these declaration gates. */
export function resolveSessionToolSurfacePolicy(
  config: Readonly<AppConfig>,
  metadata: Readonly<Record<string, unknown>>,
  profile = isLocalToolSessionMetadata(metadata) ? null : resolveSessionProfile(config, metadata),
) {
  const disabledMediaRoutes = disabledMediaReadRoutes(profile?.tools)
  const generation = scopedGenerationConfig(config, metadata)
  return {
    ...(disabledMediaRoutes.length ? { disabledMediaRoutes } : {}),
    generativeUiPolicy: resolveGenerativeUiPolicy(metadata.generativeUiPolicy ?? profile?.generativeUiPolicy),
    generateAudio: generation.audioGenerationSettings?.execution !== 'off',
    generateModel3d: generation.model3dGenerationSettings?.execution !== 'off',
    generateVideo: generation.videoGenerationSettings?.execution !== 'off',
    generateImage: generation.imageGenerationSettings?.execution !== 'off',
    transcribeMedia: resolveSpeechToTextExecutionPreference(voiceRouteExecution(metadata, 'stt') ?? metadata.speechToTextExecution ?? profile?.speechToTextExecution,
      resolveSpeechToTextExecutionPreference(config.voiceSettings?.speechToText?.execution, 'auto')) !== 'off',
  }
}

/** Resolve from the current Host profiles, never the session's old assembly snapshot. */
export function resolveSessionRuntimeContextPolicy(
  config: Readonly<AppConfig>,
  metadata: Readonly<Record<string, unknown>>,
): RuntimeContextPolicy {
  const hostPolicy = normalizeRuntimeContextPolicy(config.runtimeContextPolicy)
  if (isLocalToolSessionMetadata(metadata)) return hostPolicy
  const profile = resolveSessionProfile(config, metadata)
  const profilePolicy = profile?.runtimeContextPolicy
  const override = metadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]
  const sessionPolicy = override && typeof override === 'object' && !Array.isArray(override)
    ? override as Record<string, unknown> : {}
  return normalizeRuntimeContextPolicy({
    ...hostPolicy,
    ...profilePolicy,
    ...sessionPolicy,
    compaction: [hostPolicy.compaction, profilePolicy?.compaction, sessionPolicy.compaction].some(Boolean)
      ? { ...hostPolicy.compaction, ...profilePolicy?.compaction,
        ...(typeof sessionPolicy.compaction === 'object' && sessionPolicy.compaction !== null ? sessionPolicy.compaction : {}) } : undefined,
    sources: Array.isArray(sessionPolicy.sources)
      ? sessionPolicy.sources : profilePolicy?.sources ?? hostPolicy.sources,
  })
}

/** Only Host-owned selections choose the module whose body can supply this instruction. */
export function resolveSessionCompaction(config: Readonly<AppConfig>, metadata: Readonly<Record<string, unknown>>,
  plugin?: HbsSessionCompactionProfile, module?: { id: string; name: string; inlineContent?: string }, inheritUserPreset?: 'full' | 'sampling-only' | 'none',
  context?: { sessionId?: string | undefined; workspacePath?: string | null | undefined; route?: ModelTuningRoute }) {
  const runtimeContextPolicy = resolveSessionRuntimeContextPolicy(config, metadata)
  const profile = isLocalToolSessionMetadata(metadata) ? null : resolveSessionProfile(config, metadata)
  const session = normalizeRuntimeContextPolicy(metadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY]).compaction
  const inherit = !inheritUserPreset || inheritUserPreset === 'full'
  const preset = inherit ? profile?.runtimeContextPolicy?.compaction : undefined
  if (!inherit) {
    const host = normalizeRuntimeContextPolicy(config.runtimeContextPolicy).compaction
    if (host || session) runtimeContextPolicy.compaction = { ...host, ...session, enabled: session?.enabled ?? host?.enabled ?? true }
    else delete runtimeContextPolicy.compaction
  }
  const current = runtimeContextPolicy.compaction
  const secretary = hasSecretaryProfile(metadata) && metadata.secretaryBackground !== true
  const mode = secretary ? 'host_summary' : session?.mode ?? plugin?.mode ?? current?.mode ?? 'host_summary'
  const keepRecentTurns = secretary ? undefined : session?.keepRecentTurns ?? plugin?.keepRecentTurns ?? current?.keepRecentTurns
  const builtin = DEFAULT_COMPACTION_INSTRUCTION
  const custom = preset?.summaryPrompt?.trim() && preset.summaryPrompt.trim() !== builtin.trim() ? preset.summaryPrompt : undefined
  const prompt: RuntimeCompactionPrompt = { mode, ...(keepRecentTurns && { keepRecentTurns }), source: 'builtin', title: '宿主压缩指令', instruction: builtin }
  if (session?.summaryPrompt?.trim()) Object.assign(prompt, { source: 'session', title: '会话压缩指令', instruction: session.summaryPrompt })
  else if (custom) Object.assign(prompt, { source: 'profile', title: profile?.name ?? '人格压缩指令', instruction: custom })
  else if (module?.inlineContent?.trim()) Object.assign(prompt, { source: 'plugin-scene', title: module.name, promptModuleId: module.id, instruction: module.inlineContent })
  else if (current?.summaryPrompt?.trim() && current.summaryPrompt.trim() !== builtin.trim()) {
    Object.assign(prompt, { source: 'profile', title: '默认压缩指令', instruction: current.summaryPrompt })
  }
  if (secretary || plugin || current || prompt.source !== 'builtin') runtimeContextPolicy.compaction = {
    ...current, enabled: current?.enabled !== false, ...(secretary || plugin?.mode || current?.mode ? { mode } : {}), ...(keepRecentTurns && { keepRecentTurns }), summaryPrompt: prompt.instruction,
  }
  // Only an explicit opt-in replaces the effective summary model. The session
  // and preset values remain intact for switching back to the original mode.
  if (mode !== 'host_summary') return { runtimeContextPolicy, compactionPrompt: prompt }
  const sessionId = context?.sessionId
  const keys = secretary && sessionId ? secretaryScopeKeys(sessionId, metadata)
    : conversationScopeKeys(sessionId, metadata.workspaceContext === 'disabled' ? null
      : projectSessionIndexNavigationFields(metadata).workspacePath ?? context?.workspacePath)
  const selection = conversationRouting(config, 'compaction', keys)
  // An existing explicit per-session summary remains a local override until
  // the user changes or clears it through the shared selector.
  const legacy = sessionId && selection.source !== 'session:' + sessionId && !session?.summaryModel?.auxiliary
    ? session?.summaryModel : undefined
  if (legacy && !selection.localOnly) return { runtimeContextPolicy, compactionPrompt: prompt }
  if (selection.mode === 'session' && runtimeContextPolicy.compaction) delete runtimeContextPolicy.compaction.summaryModel
  if (selection.plan || selection.localOnly) {
    const sessionRoute = legacy ? createSessionExecutionRoute(legacy)
      : selection.mode === 'session' ? (context?.route && createSessionExecutionRoute(context.route)) ?? readPreferredSessionExecutionRoute(metadata) : undefined
    const target = sessionRoute?.apiProvider ? { provider: sessionRoute.apiProvider, modelId: sessionRoute.model } : selection.plan?.targets[0]
    runtimeContextPolicy.compaction = {
      ...runtimeContextPolicy.compaction, enabled: current?.enabled !== false,
      // A broken group remains explicit. Only a summary request should fail, never the answer lease.
      summaryModel: { backendType: 'native_agent', apiProvider: target?.provider, model: target?.modelId ?? '未配置辅助模型',
        auxiliary: true, localOnly: selection.localOnly, ...(keys.length && { auxiliaryScopes: keys }),
        ...(sessionRoute?.apiProvider && { localSession: true }) },
    }
  }
  return { runtimeContextPolicy, compactionPrompt: prompt }
}
