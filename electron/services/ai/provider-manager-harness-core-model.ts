// SPDX-License-Identifier: MPL-2.0
import {
  resolveHarnessCoreMigrationScope,
  type DirectModelExecutionRoute,
  type ExecutionRoute,
} from '@shared/providers/executionRoute'
import type { ProviderToolCallReferenceProtocol } from '@shared/providers/providerToolCallReferenceContract'
import { inheritProviderImageRequestPreparation } from '../providers/assets/provider-image-request-budget'
import type {
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
} from '@hongbaoshu/harness-core'

import type {
  AIProvider,
  ChatChunk,
  ChatParams,
  DirectModelChatParams,
} from './types'
import { providerManagerBoundaryError } from './provider-manager-route-boundary'

const BOUNDARY_REJECTED: ChatChunk = Object.freeze({
  type: 'error',
  code: 'harness_core_model_boundary_rejected',
  content: 'Harness Core model sampling requires an exact direct-model route with an explicitly empty executable surface.',
})

const PROVIDER_UNSUPPORTED: ChatChunk = Object.freeze({
  type: 'error',
  code: 'harness_core_model_provider_unsupported',
  content: 'The selected Provider does not expose a Host-owned model sampling primitive.',
})

const RAW_MODEL_BOUNDARY_REJECTED: HarnessModelEvent = Object.freeze({
  type: 'error',
  code: 'harness_core_model_boundary_rejected',
  message: 'The raw Harness model request does not match its pinned session and model owner.',
  retryable: false,
})

const RAW_MODEL_LEASE_RELEASED: HarnessModelEvent = Object.freeze({
  type: 'error',
  code: 'harness_core_model_lease_released',
  message: 'The Harness Core model owner lease was already released.',
  retryable: false,
})

function hasExplicitEmptyToolSurface(params: Readonly<ChatParams>): boolean {
  return Array.isArray(params.allowedTools)
    && params.allowedTools.length === 0
    && Array.isArray(params.capabilityEntries)
    && params.capabilityEntries.length === 0
    && Array.isArray(params.mcpServerAssets)
    && params.mcpServerAssets.length === 0
    && params.requiresStructuredTools !== true
    && params.messages.every((message) => (
      (message.toolCalls?.length ?? 0) === 0
      && !(message.segments ?? []).some((segment) => segment.type === 'tool')
    ))
}

function hasNoExecutableHostFields(params: Readonly<ChatParams>): boolean {
  return params.cwd === undefined
    && params.hostWorkspacePath === undefined
    && params.hostWorkspaceBinding === undefined
    && params.hostRuntimeCapabilityExecutor === undefined
    && params.hostExecutionContext === undefined
    && params.hostTurnPermissionState === undefined
    && params.hostNativeToolExecutionContext === undefined
    && params.hostShellCommandTransportProfile === undefined
    && params.clarificationRequestHandler === undefined
    && params.hostProviderNativeToolPolicy === undefined
    && params.hostDirectApiMutationPolicy === undefined
    && params.hostDirectApiUserTurnBoundary === undefined
    && params.hostDirectToolLoopGuidanceMirrored === undefined
    && params.hostDirectToolRequestBoundaryId === undefined
    && params.hostToolResultFixedContextReserveTokens === undefined
    && params.hostPromptCacheKeySessionId === undefined
    && params.hostOpenAIResponsesProviderTranscript === undefined
    && params.toolSurfaceRoutingTrace === undefined
    && params.structuredToolsRequestClass === undefined
}

function isExplicitManagerBoundary(params: Readonly<DirectModelChatParams>): boolean {
  return params.hostExecutionRoute?.kind === 'direct_model'
    && params.externalAgentConfig === undefined
    && typeof params.sessionId === 'string'
    && Boolean(params.sessionId.trim())
    && params.sessionId === params.sessionId.trim()
    && params.messages.length > 0
    && hasExplicitEmptyToolSurface(params)
    && hasNoExecutableHostFields(params)
}

interface HarnessCoreModelLeaseBoundary {
  readonly sessionId: string
  readonly executionRoute: DirectModelExecutionRoute
  readonly modelIdentity?: string
}

export interface HarnessCoreSessionModelLeaseInput {
  readonly sessionId: string
  readonly executionRoute: DirectModelExecutionRoute
  readonly model?: string
}

function normalizeRequiredIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized
    && value === normalized
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : undefined
}

function normalizeOptionalModelIdentity(value: unknown): string | undefined | null {
  if (value === undefined || value === '') return undefined
  return normalizeRequiredIdentity(value) ?? null
}

function snapshotDirectModelRoute(value: unknown): DirectModelExecutionRoute | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const route = value as Partial<DirectModelExecutionRoute>
  if (
    route.kind !== 'direct_model'
    || route.backendType !== 'native_agent'
    || route.authOwner !== 'host'
  ) return null
  const providerId = normalizeRequiredIdentity(route.providerId)
  const modelId = normalizeOptionalModelIdentity(route.modelId)
  if (!providerId || providerId !== providerId.toLowerCase() || modelId === null) return null
  return Object.freeze({
    kind: 'direct_model',
    backendType: 'native_agent',
    providerId,
    ...(modelId === undefined ? {} : { modelId }),
    authOwner: 'host',
  })
}

function hasExactDirectModelRoute(
  left: DirectModelExecutionRoute,
  right: DirectModelExecutionRoute,
): boolean {
  return left.kind === right.kind
    && left.backendType === right.backendType
    && left.providerId === right.providerId
    && left.modelId === right.modelId
    && left.authOwner === right.authOwner
}

function captureSessionLeaseBoundary(
  input: Readonly<HarnessCoreSessionModelLeaseInput>,
  configuredRoute: ExecutionRoute,
): HarnessCoreModelLeaseBoundary | null {
  const sessionId = normalizeRequiredIdentity(input.sessionId)
  const requestedRoute = snapshotDirectModelRoute(input.executionRoute)
  const ownerRoute = snapshotDirectModelRoute(configuredRoute)
  const explicitModelIdentity = normalizeOptionalModelIdentity(input.model)
  if (
    !sessionId
    || !requestedRoute
    || !ownerRoute
    || !hasExactDirectModelRoute(requestedRoute, ownerRoute)
    || explicitModelIdentity === null
    || (explicitModelIdentity !== undefined
      && ownerRoute.modelId !== undefined
      && explicitModelIdentity !== ownerRoute.modelId)
  ) return null
  const modelIdentity = explicitModelIdentity ?? ownerRoute.modelId
  return Object.freeze({
    sessionId,
    executionRoute: ownerRoute,
    ...(modelIdentity === undefined ? {} : { modelIdentity }),
  })
}

export type HarnessCoreModelAdmission =
  | Readonly<{
      ok: true
      boundary: Readonly<HarnessCoreModelLeaseBoundary>
      owner: Readonly<{
        provider: AIProvider
        executionRoute: DirectModelExecutionRoute
        harnessModel: HarnessModel
      }>
    }>
  | Readonly<{ ok: false; error: ChatChunk }>

function admitCapturedHarnessCoreModelOwner(
  boundary: Readonly<HarnessCoreModelLeaseBoundary>,
  provider: AIProvider | undefined,
): HarnessCoreModelAdmission {
  const harnessModel = provider?.harnessModel
  if (
    !provider
    || provider.contextHistoryOwnership !== 'host_full'
    || typeof harnessModel?.stream !== 'function'
  ) {
    return { ok: false, error: PROVIDER_UNSUPPORTED }
  }
  return {
    ok: true,
    boundary,
    owner: Object.freeze({
      provider,
      executionRoute: boundary.executionRoute,
      harnessModel,
    }),
  }
}

export interface HarnessCoreModelDispatchLease {
  /** Exact non-secret identity of the retained Provider owner. */
  readonly ownerIdentity?: string
  /** Provider protocol used only to scope Host-side tool-call presentation identity. */
  readonly toolCallReferenceProtocol?: ProviderToolCallReferenceProtocol
  /** Raw model protocol pinned to this exact Provider/session lease. */
  readonly model?: HarnessModel
  /** Admission failure captured before any Core session mutation. */
  readonly error?: ChatChunk
  release(): void
}

function matchesRawModelBoundary(
  request: Readonly<HarnessModelRequest>,
  expected: Readonly<HarnessCoreModelLeaseBoundary>,
): boolean {
  const sessionId = normalizeRequiredIdentity(request.sessionId)
  const modelIdentity = normalizeOptionalModelIdentity(request.modelId)
  return sessionId === expected.sessionId
    && modelIdentity !== null
    && (modelIdentity === undefined || modelIdentity === expected.modelIdentity)
}

function pinRawModelRequest(
  request: Readonly<HarnessModelRequest>,
  expected: Readonly<HarnessCoreModelLeaseBoundary>,
): HarnessModelRequest {
  const modelIdentity = normalizeOptionalModelIdentity(request.modelId)
  return modelIdentity === undefined && expected.modelIdentity !== undefined
    ? Object.freeze({ ...request, modelId: expected.modelIdentity })
    : request
}

const sampledTurnsByRawModel = new WeakMap<HarnessModel, Map<string, Set<string>>>()

function sampledTurnSetForRawModel(model: HarnessModel, sessionId: string): Set<string> {
  let bySession = sampledTurnsByRawModel.get(model)
  if (!bySession) {
    bySession = new Map()
    sampledTurnsByRawModel.set(model, bySession)
  }
  let turns = bySession.get(sessionId)
  if (!turns) {
    turns = new Set()
    bySession.set(sessionId, turns)
  }
  return turns
}

function bindRawHarnessModelLease(input: Readonly<{
  model: HarnessModel
  boundary: Readonly<HarnessCoreModelLeaseBoundary>
  isReleased: () => boolean
  ownerIdentity?: string
}>): HarnessModel {
  const releaseRawTurn = input.model.releaseTurn?.bind(input.model)
  const sampledTurns = releaseRawTurn ? sampledTurnSetForRawModel(input.model, input.boundary.sessionId) : undefined
  return Object.freeze({
    ...(input.model.capabilities === undefined
      ? {} : { capabilities: input.model.capabilities }),
    ...(releaseRawTurn && sampledTurns ? {
      releaseTurn(sessionId: string, turnId: string) {
        // The provider dispatch lease can end before the owning Core turn, and a
        // later same-owner lease in the turn can fail before entering `stream`.
        if (sessionId === input.boundary.sessionId && sampledTurns.delete(turnId)) {
          if (sampledTurns.size === 0) sampledTurnsByRawModel.get(input.model)?.delete(sessionId)
          releaseRawTurn(sessionId, turnId)
        }
      },
    } : {}),
    async *stream(request: HarnessModelRequest) {
      if (input.isReleased()) {
        yield RAW_MODEL_LEASE_RELEASED
        return
      }
      if (!matchesRawModelBoundary(request, input.boundary)) {
        yield RAW_MODEL_BOUNDARY_REJECTED
        return
      }
      const pinned = pinRawModelRequest(request, input.boundary)
      sampledTurns?.add(pinned.turnId)
      const unbind = inheritProviderImageRequestPreparation(request, pinned)
      try {
        for await (const event of input.model.stream(pinned)) {
          yield event.type === 'provider_continuation' && input.ownerIdentity
            ? { ...event, continuation: { ...event.continuation, data: { ...event.continuation.data, hbsProviderOwnerIdentity: input.ownerIdentity } } }
            : event
        }
      } finally { unbind() }
    },
  })
}

export function createHarnessCoreModelDispatchLease(input: Readonly<{
  admission: HarnessCoreModelAdmission
  retainProvider: (provider: AIProvider) => void
  releaseProvider: (provider: AIProvider) => void
  ownerIdentity?: string
  toolCallReferenceProtocol?: ProviderToolCallReferenceProtocol
}>): HarnessCoreModelDispatchLease {
  if (!input.admission.ok) {
    const admissionError = input.admission.error
    return Object.freeze({
      error: admissionError,
      release: () => undefined,
    })
  }
  const { boundary, owner } = input.admission
  const ownerIdentity = normalizeRequiredIdentity(input.ownerIdentity)
  const leaseBoundary = Object.freeze({
    sessionId: boundary.sessionId,
    executionRoute: Object.freeze({ ...boundary.executionRoute }),
    ...(boundary.modelIdentity === undefined
      ? {} : { modelIdentity: boundary.modelIdentity }),
  })
  input.retainProvider(owner.provider)
  let released = false
  const model = bindRawHarnessModelLease({
    model: owner.harnessModel,
    boundary: leaseBoundary,
    isReleased: () => released,
    ...(ownerIdentity === undefined ? {} : { ownerIdentity }),
  })
  return Object.freeze({
    ...(ownerIdentity === undefined ? {} : { ownerIdentity }),
    ...(input.toolCallReferenceProtocol === undefined
      ? {} : { toolCallReferenceProtocol: input.toolCallReferenceProtocol }),
    model,
    release: () => {
      if (released) return
      released = true
      input.releaseProvider(owner.provider)
    },
  })
}

export function admitHarnessCoreModelDispatch(input: Readonly<{
  params: DirectModelChatParams
  providers: ReadonlyMap<string, AIProvider>
  executionRoutes: ReadonlyMap<string, ExecutionRoute>
}>): HarnessCoreModelAdmission {
  if (!isExplicitManagerBoundary(input.params)) {
    return { ok: false, error: BOUNDARY_REJECTED }
  }
  const sessionId = input.params.sessionId!.trim()
  const provider = input.providers.get(sessionId)
  const configuredRoute = input.executionRoutes.get(sessionId)
  if (configuredRoute?.kind !== 'direct_model') {
    return { ok: false, error: providerManagerBoundaryError('provider_execution_route_mismatch') }
  }
  if (resolveHarnessCoreMigrationScope(configuredRoute) !== 'core_required') {
    return { ok: false, error: PROVIDER_UNSUPPORTED }
  }
  const boundary = captureSessionLeaseBoundary({
    sessionId,
    executionRoute: input.params.hostExecutionRoute!,
    ...(input.params.model === undefined ? {} : { model: input.params.model }),
  }, configuredRoute)
  if (!boundary) {
    return { ok: false, error: providerManagerBoundaryError('provider_execution_route_mismatch') }
  }
  return admitCapturedHarnessCoreModelOwner(boundary, provider)
}

export function admitHarnessCoreSessionModelLease(input: Readonly<{
  request: Readonly<HarnessCoreSessionModelLeaseInput>
  providers: ReadonlyMap<string, AIProvider>
  executionRoutes: ReadonlyMap<string, ExecutionRoute>
}>): HarnessCoreModelAdmission {
  const sessionId = normalizeRequiredIdentity(input.request.sessionId)
  if (!sessionId) {
    return { ok: false, error: providerManagerBoundaryError('provider_execution_route_mismatch') }
  }
  const provider = input.providers.get(sessionId)
  const configuredRoute = input.executionRoutes.get(sessionId)
  if (configuredRoute?.kind !== 'direct_model') {
    return { ok: false, error: providerManagerBoundaryError('provider_execution_route_mismatch') }
  }
  if (resolveHarnessCoreMigrationScope(configuredRoute) !== 'core_required') {
    return { ok: false, error: PROVIDER_UNSUPPORTED }
  }
  const boundary = captureSessionLeaseBoundary(input.request, configuredRoute)
  if (!boundary) {
    return { ok: false, error: providerManagerBoundaryError('provider_execution_route_mismatch') }
  }
  return admitCapturedHarnessCoreModelOwner(boundary, provider)
}
