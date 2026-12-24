// SPDX-License-Identifier: MPL-2.0
import { isDiscoveredHbsMcpCapability } from '../../harness/chat/hbs-harness-mcp-tools'

import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { MediaReadRoute } from '@shared/tools/mediaRead'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import type { RuntimeToolSurfaceCompilerResult } from '@shared/tools/runtimeToolSurfaceCompiler'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  isRuntimePromptImageMediaType,
  type RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'
import type { HarnessToolResolverContext } from '@hongbaoshu/harness-core'

import {
  createDeferredHbsHarnessWorkspaceRuntimeToolBinding,
  createHbsHarnessWorkspaceRuntimeToolBinding,
  createHbsHarnessSessionReadToolBinding,
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
  type CreateHbsHarnessWorkspaceRuntimeToolBindingInput,
  type HbsHarnessWorkspaceRuntimeToolBinding,
} from '../../harness/chat/hbs-harness-workspace-runtime-tools'
import {
  resolveMainHostDurableExecutionObserver,
} from '../../harness/runtime-control/runtime-durable-execution-control-plane'
import {
  recordRuntimeCapabilityExecution,
} from '../../harness/runtime-events/runtime-capability-execution-recorder'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import type {
  HbsCommandApprovalRequester,
} from '../../tools/permissions/command-approval-request'
import type { ClarificationRequestHandler } from '../../ai/types'
import type { DispatchChatParams } from './chat-dispatch-support'
import { createHbsHarnessCoreTurnId } from './chat-dispatch-transcript-lifecycle'
import {
  DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL,
  supportsGoogleNativeFileSlicing,
} from '../../providers/google-generate-content/endpoint'

const WORKSPACE_RUNTIME_TOOL_NAMES = new Set<string>(HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES)

type WorkspaceToolAuthority = Pick<CreateHbsHarnessWorkspaceRuntimeToolBindingInput, 'permissionState' | 'executionContext'>
type DeferredWorkspaceToolAuthority = WorkspaceToolAuthority & { rollback(): void }

export type ChatHarnessCoreDeferredToolAuthorityResolver = (
  context: Readonly<HarnessToolResolverContext>,
) => DeferredWorkspaceToolAuthority | Promise<DeferredWorkspaceToolAuthority>

/**
 * Projects an automatically assembled HBS tool surface onto the subset whose
 * Host adapter is complete. Only unsupported names are removed: mismatches or
 * duplicates among supported names remain visible to the exact-surface guard
 * below and therefore still fail closed.
 */
export function projectChatHarnessCoreWorkspaceToolSurface(input: Readonly<{
  providerAllowedTools: readonly string[]
  compiledSurface: Readonly<RuntimeToolSurfaceCompilerResult>
  toolBindingAuthorityAvailable: boolean
}>): Readonly<{
  providerAllowedTools: string[]
  compiledSurface: RuntimeToolSurfaceCompilerResult
}> {
  const mcpNames = new Set(input.compiledSurface.capabilityEntries
    .filter(isDiscoveredHbsMcpCapability).map(entry => entry.name))
  const isAdmittedHostTool = (name: string) => (
    input.toolBindingAuthorityAvailable && (WORKSPACE_RUNTIME_TOOL_NAMES.has(name) || mcpNames.has(name))
  )
  return Object.freeze({
    providerAllowedTools: input.providerAllowedTools.filter(isAdmittedHostTool),
    compiledSurface: {
      ...input.compiledSurface,
      allowedTools: input.compiledSurface.allowedTools.filter(isAdmittedHostTool),
      visibleToolNames: input.compiledSurface.visibleToolNames.filter(isAdmittedHostTool),
      executableToolNames: input.compiledSurface.executableToolNames.filter(isAdmittedHostTool),
      capabilityEntries: input.compiledSurface.capabilityEntries.filter((entry) => (
        isAdmittedHostTool(entry.name)
      )),
    },
  })
}

function isExactHostToolSurface(input: Readonly<{
  providerAllowedTools: readonly string[]
  compiledSurface: Readonly<RuntimeToolSurfaceCompilerResult>
  mcpServerAssets?: readonly McpServerAsset[]
  pendingMcp?: CreateHbsHarnessWorkspaceRuntimeToolBindingInput['pendingMcp']
}>): boolean {
  const nameLists = [
    input.providerAllowedTools,
    input.compiledSurface.allowedTools,
    input.compiledSurface.visibleToolNames,
    input.compiledSurface.executableToolNames,
    input.compiledSurface.capabilityEntries.map((entry) => entry.name),
  ]
  const providerNames = input.providerAllowedTools
  if (
    input.compiledSurface.toolsSourceEnabled !== true
    || (providerNames.length === 0 && !input.pendingMcp?.servers.length)
    || (input.mcpServerAssets?.length ?? 0) !== 0
    // All name lists must match the capability entries below. Verify each
    // entry's identity once, including the Host discovery proof for MCP tools.
    || !input.compiledSurface.capabilityEntries.every(entry =>
      WORKSPACE_RUNTIME_TOOL_NAMES.has(entry.name) && isStaticProfileBuiltinCapability(entry)
      || isDiscoveredHbsMcpCapability(entry))
  ) return false
  const providerSet = new Set(providerNames)
  return nameLists.every((names) => (
    new Set(names).size === names.length
    && names.length === providerSet.size
    && names.every((name) => providerSet.has(name))
  ))
}

function hasProviderImageMediaTypesForViewImage(input: Readonly<{
  providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  compiledSurface: Readonly<RuntimeToolSurfaceCompilerResult>
}>): boolean {
  if (!input.compiledSurface.executableToolNames.includes('view_image') && !input.compiledSurface.executableToolNames.includes('extract_keyframes')) return true
  return Array.isArray(input.providerImageMediaTypes)
    && input.providerImageMediaTypes.length > 0
    && input.providerImageMediaTypes.every(isRuntimePromptImageMediaType)
}

function hasUniqueCanonicalBuiltinNames(names: readonly string[]): boolean {
  const seen = new Set<string>()
  for (const name of names) {
    if (
      typeof name !== 'string'
      || name !== name.trim()
      || seen.has(name)
      || getCanonicalToolRegistryEntry(name)?.logicalName !== name
    ) return false
    seen.add(name)
  }
  return true
}

function isStaticProfileBuiltinCapability(
  entry: RuntimeToolSurfaceCompilerResult['capabilityEntries'][number],
): boolean {
  if (typeof entry?.name !== 'string') return false
  if (getCanonicalToolRegistryEntry(entry.name)?.logicalName !== entry.name) return false
  const builtin = createBuiltinCapability(entry.name)
  return entry.kind === builtin.kind
    && entry.id === builtin.id
    && entry.sourceRef?.kind === builtin.sourceRef.kind
    && entry.sourceRef?.id === builtin.sourceRef.id
}

function isSafelyProjectableStaticBuiltinSurface(input: Readonly<{
  providerAllowedTools: readonly string[]
  compiledSurface: Readonly<RuntimeToolSurfaceCompilerResult>
  mcpServerAssets?: readonly McpServerAsset[]
}>): boolean {
  if ((input.mcpServerAssets?.length ?? 0) !== 0) return false
  const nameLists = [
    input.providerAllowedTools,
    input.compiledSurface.allowedTools,
    input.compiledSurface.visibleToolNames,
    input.compiledSurface.executableToolNames,
  ]
  const mcpNames = new Set(input.compiledSurface.capabilityEntries.filter(isDiscoveredHbsMcpCapability).map(entry => entry.name))
  if (nameLists.some((names) => new Set(names).size !== names.length
    || !hasUniqueCanonicalBuiltinNames(names.filter(name => !mcpNames.has(name))))) return false

  const capabilityNames = input.compiledSurface.capabilityEntries.map((entry) => entry.name)
  const capabilityIds = input.compiledSurface.capabilityEntries.map((entry) => entry.id)
  return new Set(capabilityNames).size === capabilityNames.length
    && new Set(capabilityIds).size === capabilityIds.length
    && input.compiledSurface.capabilityEntries.every(entry => isStaticProfileBuiltinCapability(entry) || isDiscoveredHbsMcpCapability(entry))
}

/**
 * Deferred reviewer admission accepts an automatically assembled static
 * surface only when every identity is canonical or has a Main MCP discovery
 * binding. MCP source snapshots are checked again when the deferred binding is
 * issued after the durable Turn start. Forged and preset capabilities fail closed.
 */
export function isDeferredChatHarnessCoreToolSurfaceEligible(input: Readonly<{
  providerAllowedTools: readonly string[]
  compiledSurface: Readonly<RuntimeToolSurfaceCompilerResult>
  mcpServerAssets?: readonly McpServerAsset[]
  pendingMcp?: CreateHbsHarnessWorkspaceRuntimeToolBindingInput['pendingMcp']
}>): boolean {
  if (!isSafelyProjectableStaticBuiltinSurface(input)) return false
  const projected = projectChatHarnessCoreWorkspaceToolSurface({
    providerAllowedTools: input.providerAllowedTools,
    compiledSurface: input.compiledSurface,
    toolBindingAuthorityAvailable: true,
  })
  return isExactHostToolSurface({
    providerAllowedTools: projected.providerAllowedTools,
    compiledSurface: projected.compiledSurface,
    pendingMcp: input.pendingMcp,
  })
}

type WorkspaceToolBindingInput = Readonly<{
  sessionId: string
  turnId?: string
  hasCanonicalUserTurnIdentity: boolean
  executionRouteKind: 'direct_model' | 'external_agent'
  hasRawHarnessCoreToolModel: boolean
  runtimeAuthorityGeneration: number
  workspacePath?: string
  providerAllowedTools: readonly string[]
  providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  providerMultimodalFileSupport?: boolean
  providerMediaReadRoute?: MediaReadRoute
  youtubeDisabled?: boolean
  providerMediaReadDisabled?: boolean
  compiledSurface: Readonly<RuntimeToolSurfaceCompilerResult>
  mcpServerAssets?: readonly McpServerAsset[]
  pendingMcp?: CreateHbsHarnessWorkspaceRuntimeToolBindingInput['pendingMcp']
  dispatchSignal?: AbortSignal
  clarificationRequestHandler?: ClarificationRequestHandler
  requestCommandApproval?: HbsCommandApprovalRequester
  model?: string
  apiProvider?: string
  reasoningEffort?: string
}>

// Capture the admitted tool surface before resolving any deferred authority.
function prepareWorkspaceToolBinding(
  input: WorkspaceToolBindingInput,
): Omit<CreateHbsHarnessWorkspaceRuntimeToolBindingInput, keyof WorkspaceToolAuthority> | undefined {
  if (
    !input.turnId
    || !input.hasCanonicalUserTurnIdentity
    || input.executionRouteKind !== 'direct_model'
    || !input.hasRawHarnessCoreToolModel
    || !input.workspacePath
    || !isExactHostToolSurface(input)
    || !hasProviderImageMediaTypesForViewImage(input)
  ) return undefined

  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
    workspacePath: input.workspacePath,
    capabilityEntries: input.compiledSurface.capabilityEntries,
    executableToolNames: input.compiledSurface.executableToolNames,
    pendingMcp: input.pendingMcp,
    ...(input.providerImageMediaTypes
      ? { providerImageMediaTypes: input.providerImageMediaTypes }
      : {}),
    providerMediaReadRoute: input.providerMediaReadRoute,
    youtubeDisabled: input.youtubeDisabled,
    providerMediaReadDisabled: input.providerMediaReadDisabled,
    ...(input.providerMultimodalFileSupport !== undefined
      ? { providerMultimodalFileSupport: input.providerMultimodalFileSupport }
      : {}),
    ...(input.requestCommandApproval
      ? { requestCommandApproval: input.requestCommandApproval }
      : {}),
    resolveDurableExecutionObserver: resolveMainHostDurableExecutionObserver,
    recordRuntimeCapabilityExecution: ({ request, result }) => (
      // Keep the same durable execution ledger for immediate and deferred tools.
      recordRuntimeCapabilityExecution({
        source: 'chat-provider-runtime-capability-chunk',
        request,
        result,
      })
    ),
    ...(input.clarificationRequestHandler
      ? { clarificationRequestHandler: input.clarificationRequestHandler }
      : {}),
    ...(input.dispatchSignal ? { dispatchSignal: input.dispatchSignal } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.apiProvider && { apiProvider: input.apiProvider }),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
  }
}

export function tryCreateChatHarnessCoreWorkspaceToolBinding(
  input: WorkspaceToolBindingInput & Partial<WorkspaceToolAuthority>,
): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined {
  const { permissionState, executionContext } = input
  if (!permissionState || !executionContext) return undefined
  const prepared = prepareWorkspaceToolBinding(input)
  if (!prepared) return undefined
  return createHbsHarnessWorkspaceRuntimeToolBinding({ ...prepared, permissionState, executionContext })
}

/** Resolve the concrete Host authority only after the durable turn-start write. */
export function tryCreateDeferredChatHarnessCoreWorkspaceToolBinding(
  input: WorkspaceToolBindingInput & { readonly resolveAuthority: ChatHarnessCoreDeferredToolAuthorityResolver },
): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined {
  if (typeof input.resolveAuthority !== 'function') return undefined
  const prepared = prepareWorkspaceToolBinding(input)
  if (!prepared) return undefined
  return createDeferredHbsHarnessWorkspaceRuntimeToolBinding({
    sessionId: prepared.sessionId,
    turnId: prepared.turnId,
    resolveBinding: async context => {
      const { permissionState, executionContext, rollback } = await input.resolveAuthority(context)
      try {
        return createHbsHarnessWorkspaceRuntimeToolBinding({ ...prepared, permissionState, executionContext })
      } catch (error) {
        rollback()
        throw error
      }
    },
  })
}

export function createChatHarnessCoreToolAdmission(input: Readonly<{
  providerSessionPdfSupport?: boolean
  sessionAttachmentsAvailable?: boolean
  /** Captured before session-only read exposure; attachment availability never issues filesystem authority. */
  workspaceFileReadAvailable?: boolean
  workspaceMediaReadAvailable?: boolean
  workspaceExtractKeyframesAvailable?: boolean
  providerMediaReadRoute?: MediaReadRoute
  youtubeDisabled?: boolean
  providerMediaReadDisabled?: boolean
  params: Pick<DispatchChatParams, 'sessionId' | 'userMessageId' | 'model' | 'reasoningConfig'>
  assistantMessageId: string | undefined
  executionRoute: Pick<ExecutionRoute, 'kind'> & { readonly modelId?: string; readonly providerId?: string }
  providerName?: string
  hasRawHarnessCoreToolModel: boolean
  runtimeAuthorityGeneration: number
  permissionState: Readonly<HbsTurnPermissionState> | undefined
  executionContext: Readonly<ToolExecutionContext> | undefined
  workspacePath: string | undefined
  providerAllowedTools: readonly string[]
  providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  compiledSurface: Readonly<RuntimeToolSurfaceCompilerResult>
  mcpServerAssets: readonly McpServerAsset[] | undefined
  pendingMcp?: CreateHbsHarnessWorkspaceRuntimeToolBindingInput['pendingMcp']
  dispatchSignal: AbortSignal | undefined
  clarificationRequestHandler: ClarificationRequestHandler | undefined
  /** Admitted Main authority for Core tools; it is not read from ProviderManager. */
  requestCommandApproval: HbsCommandApprovalRequester
  resolveDeferredAuthority?: ChatHarnessCoreDeferredToolAuthorityResolver
}>): Readonly<{
  turnId: string | undefined
  toolBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined
}> {
  const turnId = input.assistantMessageId
    ? createHbsHarnessCoreTurnId(input.assistantMessageId)
    : undefined
  const effectiveModel = input.params.model ?? input.executionRoute.modelId ?? DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL
  const providerMultimodalFileSupport = input.providerName === 'google-generate-content'
    && supportsGoogleNativeFileSlicing(effectiveModel)
  const sessionFileReadEnabled = input.providerAllowedTools.includes('file_read')
  const sessionMediaReadEnabled = Boolean(input.providerMediaReadRoute && !input.providerMediaReadDisabled
    && input.providerAllowedTools.includes('media_read'))
  const sessionExtractKeyframesEnabled = Boolean(input.providerImageMediaTypes?.length
    && input.providerAllowedTools.includes('extract_keyframes'))
  const hasSessionRead = (sessionMediaReadEnabled
    || (sessionExtractKeyframesEnabled && input.workspaceExtractKeyframesAvailable === false)
    || (input.sessionAttachmentsAvailable === true && sessionFileReadEnabled)) && isExactHostToolSurface(input)
  const withoutSessionOnlyRead = (name: string) => (name !== 'file_read' || input.workspaceFileReadAvailable !== false)
    && (name !== 'media_read' || input.workspaceMediaReadAvailable !== false)
    && (name !== 'extract_keyframes' || input.workspaceExtractKeyframesAvailable !== false)
  const workspaceSurface = hasSessionRead ? {
    ...input.compiledSurface,
    allowedTools: input.compiledSurface.allowedTools.filter(withoutSessionOnlyRead),
    visibleToolNames: input.compiledSurface.visibleToolNames.filter(withoutSessionOnlyRead),
    executableToolNames: input.compiledSurface.executableToolNames.filter(withoutSessionOnlyRead),
    capabilityEntries: input.compiledSurface.capabilityEntries.filter((entry) => withoutSessionOnlyRead(entry.name)),
  } : input.compiledSurface
  const commonBindingInput = {
    sessionId: input.params.sessionId,
    ...(turnId ? { turnId } : {}),
    hasCanonicalUserTurnIdentity: Boolean(input.params.userMessageId?.trim()),
    executionRouteKind: input.executionRoute.kind,
    hasRawHarnessCoreToolModel: input.hasRawHarnessCoreToolModel,
    runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
    ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
    providerAllowedTools: hasSessionRead ? input.providerAllowedTools.filter(withoutSessionOnlyRead) : input.providerAllowedTools,
    ...(input.providerImageMediaTypes
      ? { providerImageMediaTypes: input.providerImageMediaTypes }
      : {}),
    providerMultimodalFileSupport,
    providerMediaReadRoute: input.providerMediaReadRoute,
    youtubeDisabled: input.youtubeDisabled,
    providerMediaReadDisabled: input.providerMediaReadDisabled,
    compiledSurface: workspaceSurface,
    pendingMcp: input.pendingMcp,
    ...(input.mcpServerAssets ? { mcpServerAssets: input.mcpServerAssets } : {}),
    ...(input.dispatchSignal ? { dispatchSignal: input.dispatchSignal } : {}),
    ...(input.clarificationRequestHandler
      ? { clarificationRequestHandler: input.clarificationRequestHandler }
      : {}),
    requestCommandApproval: input.requestCommandApproval,
    ...(input.executionRoute.providerId && { apiProvider: input.executionRoute.providerId }),
    ...(input.params.model ? { model: input.params.model } : {}),
    ...(input.params.reasoningConfig?.claudeEffort
      ? { reasoningEffort: input.params.reasoningConfig.claudeEffort }
      : {}),
  }
  let toolBinding = input.permissionState && input.executionContext
    ? tryCreateChatHarnessCoreWorkspaceToolBinding({
        ...commonBindingInput,
        permissionState: input.permissionState,
        executionContext: input.executionContext,
      })
    : input.resolveDeferredAuthority
      ? tryCreateDeferredChatHarnessCoreWorkspaceToolBinding({
          ...commonBindingInput,
          resolveAuthority: input.resolveDeferredAuthority,
        })
      : undefined
  if (hasSessionRead && turnId && input.params.userMessageId?.trim()
    && input.executionRoute.kind === 'direct_model' && input.hasRawHarnessCoreToolModel
    && (workspaceSurface.executableToolNames.length === 0 || toolBinding)) {
    toolBinding = createHbsHarnessSessionReadToolBinding({
      sessionId: input.params.sessionId, turnId, runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
      ...(input.providerImageMediaTypes ? { providerImageMediaTypes: input.providerImageMediaTypes } : {}),
      providerMultimodalFileSupport: input.providerSessionPdfSupport ? 'pdf' : providerMultimodalFileSupport,
      apiProvider: input.executionRoute.providerId,
      model: effectiveModel,
      sessionFileReadEnabled, sessionMediaReadEnabled, sessionExtractKeyframesEnabled,
      providerMediaReadRoute: input.providerMediaReadRoute,
      youtubeDisabled: input.youtubeDisabled,
      providerMediaReadDisabled: input.providerMediaReadDisabled,
      ...(toolBinding ? { workspaceBinding: toolBinding } : {}),
      ...(input.dispatchSignal ? { dispatchSignal: input.dispatchSignal } : {}),
    })
  }
  return Object.freeze({ turnId, toolBinding })
}
