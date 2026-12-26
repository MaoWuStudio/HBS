// SPDX-License-Identifier: MPL-2.0
import {
  getSessionMetadata,
  patchMainSessionMetadataFields,
} from '../persistence/database/app-database'
import {
  cloneFrozenJsonValue,
  snapshotHarnessReasoningOptions,
  type HarnessExternalContext,
  type HarnessReasoningOptions,
  type HarnessToolDefinition,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import {
  getAvailableCapabilityTools,
  resolveInitialActiveTools,
  type HongBaoShuMcpToolName,
} from '../providers/capabilities/capability-policy'
import type { ToolSurfaceRoutingTrace } from '@shared/tools/toolSurfaceRoutingSnapshot'
import type { ContextWindowCapabilityIdentity } from '@shared/providers/modelCapabilities'
import type { ChatDispatchSystemPromptMirrorSnapshot, ChatDispatchSystemPromptParts } from '../harness/prompts/chat-dispatch-system-prompt-inventory'
import type { CommandExecutionDiagnosticSnapshot } from '../tools/runtime-command/diagnostics/command-execution-diagnostic-snapshot'
import {
  PROVIDER_TURN_SETTLEMENT_PROJECTION_SCHEMA_VERSION,
  getProviderTurnToolFactPolicy,
  hasOnlyProviderTurnSettlementProjectionFields,
  hasOnlyProviderTurnSettlementSummaryFields,
  hasRequiredProviderTurnEventFields,
  isProviderTurnEventAuthorityAllowed,
  isProviderTurnEventSourceAllowed,
} from './provider-turn-settlement-contract'
import type { ProviderTurnSettlementProjection } from '@shared/providers/providerTurnSettlementContract'
import { projectProviderTurnSettlementFromEvents } from './provider-turn-settlement'

import type { PromptReadback } from '../harness/prompts/prompt-readback'

const SESSION_CAPABILITY_BROKER_KEY = 'capabilityBrokerState'
const CAPABILITY_BROKER_VERSION = 4

export interface HarnessCoreRequestPrefixSnapshot {
  readonly providerDeclaration?: import('@shared/runtime/runtimeContextLedgerContract').ProviderToolDeclarationSnapshot
  readonly forkSource?: Readonly<{
    inherited?: true
    capabilityPolicyHash?: string
    turnId: string
    agentId: string | null
    roleId?: string
    workspacePath?: string
    systemParts: Readonly<ChatDispatchSystemPromptParts>
  }>
  readonly routeIdentity: Readonly<ContextWindowCapabilityIdentity>
  readonly context: readonly HarnessExternalContext[]
  readonly tools: readonly HarnessToolDefinition[]
  readonly reasoning?: Readonly<HarnessReasoningOptions>
}

export interface CapabilitySessionState {
  version: number
  activeTools: HongBaoShuMcpToolName[]
  availableTools: HongBaoShuMcpToolName[]
  updatedAt: number
}

function buildInitialState(input: {
  allowedTools?: string[]
}): CapabilitySessionState {
  const availableTools = getAvailableCapabilityTools()
  const activeTools = resolveInitialActiveTools({
    allowedTools: input.allowedTools,
  })

  return {
    version: CAPABILITY_BROKER_VERSION,
    activeTools,
    availableTools,
    updatedAt: Date.now(),
  }
}

function normalizeAvailableToolNames(
  availableTools: readonly HongBaoShuMcpToolName[],
  value: unknown,
): HongBaoShuMcpToolName[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value.filter((toolName): toolName is HongBaoShuMcpToolName => (
    typeof toolName === 'string'
    && availableTools.includes(toolName as HongBaoShuMcpToolName)
  )))]
}

type PersistedCapabilitySessionState = Readonly<{
  state: CapabilitySessionState
  needsPersistence: boolean
}>

function parsePersistedState(raw: unknown): PersistedCapabilitySessionState | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const candidate = raw as Partial<CapabilitySessionState>
  if (
    candidate.version !== CAPABILITY_BROKER_VERSION
    || !Array.isArray(candidate.activeTools)
  ) {
    return null
  }
  const availableTools = getAvailableCapabilityTools()

  const activeTools = normalizeAvailableToolNames(availableTools, candidate.activeTools)
  const updatedAt = typeof candidate.updatedAt === 'number'
    && Number.isFinite(candidate.updatedAt)
    && candidate.updatedAt >= 0
    ? candidate.updatedAt
    : Date.now()
  const state = {
    version: CAPABILITY_BROKER_VERSION,
    activeTools,
    availableTools,
    updatedAt,
  }
  return {
    state,
    needsPersistence: !hasSameUnknownToolNames(candidate.activeTools, activeTools)
      || !hasSameUnknownToolNames(candidate.availableTools, availableTools)
      || candidate.updatedAt !== updatedAt,
  }
}

function persistSessionState(sessionId: string, state: CapabilitySessionState) {
  try {
    patchMainSessionMetadataFields(sessionId, {
      set: {
        [SESSION_CAPABILITY_BROKER_KEY]: state,
      },
    })
  } catch {
    // Some provider tests do not initialize the database. Keep broker state in memory in that case.
  }
}

function readPersistedSessionState(sessionId: string) {
  try {
    return parsePersistedState(getSessionMetadata(sessionId)?.[SESSION_CAPABILITY_BROKER_KEY])
  } catch {
    return null
  }
}

function dedupeAvailableTools(
  state: CapabilitySessionState,
  toolNames: unknown,
) {
  return normalizeAvailableToolNames(state.availableTools, toolNames)
}

function hasSameToolNames(
  left: readonly HongBaoShuMcpToolName[],
  right: readonly HongBaoShuMcpToolName[],
) {
  return left.length === right.length
    && left.every((toolName, index) => toolName === right[index])
}

function hasSameUnknownToolNames(
  left: unknown,
  right: readonly HongBaoShuMcpToolName[],
) {
  return Array.isArray(left)
    && left.length === right.length
    && left.every((toolName, index) => toolName === right[index])
}

function hasSameCapabilityConfiguration(
  left: CapabilitySessionState,
  right: CapabilitySessionState,
) {
  return left.version === right.version
    && hasSameToolNames(left.activeTools, right.activeTools)
    && hasSameToolNames(left.availableTools, right.availableTools)
}

class CapabilityBroker {
  private promptReadbacks = new Map<string, PromptReadback>()
  private sessions = new Map<string, CapabilitySessionState>()
  private turnToolSurfaceRoutingTraces = new Map<string, ToolSurfaceRoutingTrace>()
  private harnessCoreRequestPrefixes = new Map<string, HarnessCoreRequestPrefixSnapshot>()
  private turnChatDispatchSystemPromptMirrors = new Map<string, ChatDispatchSystemPromptMirrorSnapshot>()
  private turnChatDispatchSystemPrompts = new Map<string, string>()
  private turnProviderTurnSettlementProjections = new Map<string, ProviderTurnSettlementProjection>()
  private turnCommandExecutionDiagnosticSnapshots = new Map<string, CommandExecutionDiagnosticSnapshot>()

  private normalizeState(state: CapabilitySessionState) {
    const availableTools = getAvailableCapabilityTools()
    const isAvailable = (toolName: string): toolName is HongBaoShuMcpToolName =>
      availableTools.includes(toolName as HongBaoShuMcpToolName)

    const activeTools = state.activeTools.filter(isAvailable)
    if (
      state.version === CAPABILITY_BROKER_VERSION
      && hasSameToolNames(state.availableTools, availableTools)
      && hasSameToolNames(state.activeTools, activeTools)
    ) {
      return state
    }

    const nextState: CapabilitySessionState = {
      ...state,
      version: CAPABILITY_BROKER_VERSION,
      availableTools,
      activeTools,
      updatedAt: Date.now(),
    }
    return nextState
  }

  private setSession(sessionId: string, state: CapabilitySessionState) {
    const normalized = this.normalizeState(state)
    const existing = this.sessions.get(sessionId)
    if (existing && hasSameCapabilityConfiguration(existing, normalized)) {
      return existing
    }
    this.sessions.set(sessionId, normalized)
    persistSessionState(sessionId, normalized)
    return normalized
  }

  private refreshForSeed(state: CapabilitySessionState, seed?: {
    allowedTools?: string[]
  }) {
    const hasExplicitAllowedTools = Array.isArray(seed?.allowedTools)
    if (!hasExplicitAllowedTools) {
      return state
    }

    const availableTools = getAvailableCapabilityTools()
    const isAvailable = (toolName: string): toolName is HongBaoShuMcpToolName =>
      availableTools.includes(toolName as HongBaoShuMcpToolName)
    const seededActiveTools = resolveInitialActiveTools({
      allowedTools: seed?.allowedTools,
    })
    const nextState = {
      ...state,
      version: CAPABILITY_BROKER_VERSION,
      availableTools,
      activeTools: seededActiveTools.filter(isAvailable),
      updatedAt: Date.now(),
    }
    return hasSameCapabilityConfiguration(state, nextState) ? state : nextState
  }

  ensureSession(sessionId: string, seed?: {
    allowedTools?: string[]
  }) {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      return this.setSession(sessionId, this.refreshForSeed(existing, seed))
    }

    const persisted = readPersistedSessionState(sessionId)
    if (persisted) {
      const nextState = this.normalizeState(this.refreshForSeed(persisted.state, seed))
      this.sessions.set(sessionId, nextState)
      if (
        persisted.needsPersistence
        || !hasSameCapabilityConfiguration(persisted.state, nextState)
      ) {
        persistSessionState(sessionId, nextState)
      }
      return nextState
    }

    return this.setSession(sessionId, buildInitialState(seed ?? {}))
  }

  snapshot(sessionId: string) {
    return { ...this.ensureSession(sessionId) }
  }

  recordToolSurfaceRoutingTrace(sessionId: string, trace: ToolSurfaceRoutingTrace | null | undefined) {
    if (!trace) {
      this.turnToolSurfaceRoutingTraces.delete(sessionId)
      return
    }
    this.turnToolSurfaceRoutingTraces.set(sessionId, cloneToolSurfaceRoutingTrace(trace))
  }

  getToolSurfaceRoutingTrace(sessionId: string) {
    const trace = this.turnToolSurfaceRoutingTraces.get(sessionId)
    return trace ? cloneToolSurfaceRoutingTrace(trace) : undefined
  }

  /**
   * Remembers the exact non-message prefix fields from the latest normal Core
   * answer request. This is a rebuildable in-memory projection used only so an
   * out-of-turn compaction request can preserve the same Provider prefix.
   */
  recordHarnessCoreRequestPrefix(
    sessionId: string,
    snapshot: Readonly<HarnessCoreRequestPrefixSnapshot>,
  ) {
    this.harnessCoreRequestPrefixes.set(
      sessionId,
      cloneHarnessCoreRequestPrefixSnapshot(snapshot),
    )
  }

  previousDiscoveryKey(sessionId: string) {
    const key = this.harnessCoreRequestPrefixes.get(sessionId)?.context.find(item => item.id === 'local-discovery')?.metadata?.discoveryKey
    return typeof key === 'string' ? key : undefined
  }

  getHarnessCoreRequestPrefix(sessionId: string) {
    const snapshot = this.harnessCoreRequestPrefixes.get(sessionId)
    return snapshot ? cloneHarnessCoreRequestPrefixSnapshot(snapshot) : undefined
  }

  clearHarnessCoreRequestPrefix(sessionId: string) {
    this.harnessCoreRequestPrefixes.delete(sessionId)
  }

  recordChatDispatchSystemPromptMirror(
    sessionId: string,
    snapshot: ChatDispatchSystemPromptMirrorSnapshot | null | undefined,
  ) {
    if (!snapshot) {
      this.turnChatDispatchSystemPromptMirrors.delete(sessionId)
      return
    }
    this.turnChatDispatchSystemPromptMirrors.set(sessionId, cloneChatDispatchSystemPromptMirrorSnapshot(snapshot))
  }

  recordPromptReadback(sessionId: string, readback?: PromptReadback) {
    if (readback) this.promptReadbacks.set(sessionId, structuredClone(readback))
    else this.promptReadbacks.delete(sessionId)
  }

  getPromptReadbackTokens(sessionId: string) {
    return this.promptReadbacks.get(sessionId)?.effectivePromptSegments.reduce((sum, segment) => sum + segment.estimatedTokens, 0)
  }

  getPromptReadback(sessionId: string) {
    const readback = this.promptReadbacks.get(sessionId)
    return readback && structuredClone(readback)
  }

  getChatDispatchSystemPromptMirror(sessionId: string) {
    const snapshot = this.turnChatDispatchSystemPromptMirrors.get(sessionId)
    return snapshot ? cloneChatDispatchSystemPromptMirrorSnapshot(snapshot) : undefined
  }

  /** Exact in-memory prompt used by the latest turn; never persisted as diagnostics. */
  recordChatDispatchSystemPrompt(sessionId: string, systemPrompt: string | null | undefined) {
    if (typeof systemPrompt !== 'string') {
      this.turnChatDispatchSystemPrompts.delete(sessionId)
      return
    }
    this.turnChatDispatchSystemPrompts.set(sessionId, systemPrompt)
  }

  getChatDispatchSystemPrompt(sessionId: string) {
    return this.turnChatDispatchSystemPrompts.get(sessionId)
  }

  recordProviderTurnSettlementProjection(
    sessionId: string,
    projection: ProviderTurnSettlementProjection | null | undefined,
  ) {
    if (!isProviderTurnSettlementProjectionForCurrentContract(projection)) {
      this.turnProviderTurnSettlementProjections.delete(sessionId)
      return
    }
    this.turnProviderTurnSettlementProjections.set(sessionId, cloneProviderTurnSettlementProjection(projection))
  }

  getProviderTurnSettlementProjection(sessionId: string) {
    const projection = this.turnProviderTurnSettlementProjections.get(sessionId)
    return projection ? cloneProviderTurnSettlementProjection(projection) : undefined
  }

  recordCommandExecutionDiagnosticSnapshot(
    sessionId: string,
    snapshot: CommandExecutionDiagnosticSnapshot | null | undefined,
  ) {
    if (!snapshot) {
      this.turnCommandExecutionDiagnosticSnapshots.delete(sessionId)
      return
    }
    this.turnCommandExecutionDiagnosticSnapshots.set(
      sessionId,
      cloneCommandExecutionDiagnosticSnapshot(snapshot),
    )
  }

  getCommandExecutionDiagnosticSnapshot(sessionId: string) {
    const snapshot = this.turnCommandExecutionDiagnosticSnapshots.get(sessionId)
    return snapshot ? cloneCommandExecutionDiagnosticSnapshot(snapshot) : undefined
  }

  getActiveTools(sessionId: string) {
    return [...this.ensureSession(sessionId).activeTools]
  }

  replaceActiveTools(sessionId: string, toolNames: HongBaoShuMcpToolName[]) {
    const state = this.ensureSession(sessionId)
    const nextActiveTools = dedupeAvailableTools(state, toolNames)
    return this.setSession(sessionId, {
      ...state,
      activeTools: nextActiveTools,
      updatedAt: Date.now(),
    })
  }

  enableTools(sessionId: string, toolNames: string[]) {
    const state = this.ensureSession(sessionId)
    return this.replaceActiveTools(sessionId, [
      ...state.activeTools,
      ...dedupeAvailableTools(state, toolNames),
    ])
  }

  disableTools(sessionId: string, toolNames: string[]) {
    const state = this.ensureSession(sessionId)
    const blocked = new Set(dedupeAvailableTools(state, toolNames))
    return this.replaceActiveTools(sessionId, state.activeTools.filter((toolName) => !blocked.has(toolName)))
  }

  clearSession(sessionId: string) {
    this.sessions.delete(sessionId)
    this.turnToolSurfaceRoutingTraces.delete(sessionId)
    this.clearHarnessCoreRequestPrefix(sessionId)
    this.turnChatDispatchSystemPromptMirrors.delete(sessionId)
    this.turnChatDispatchSystemPrompts.delete(sessionId)
    this.turnProviderTurnSettlementProjections.delete(sessionId)
    this.turnCommandExecutionDiagnosticSnapshots.delete(sessionId)
    this.promptReadbacks.delete(sessionId)
  }

}

function cloneHarnessCoreRequestPrefixSnapshot(
  snapshot: Readonly<HarnessCoreRequestPrefixSnapshot>,
): HarnessCoreRequestPrefixSnapshot {
  const routeIdentity = cloneFrozenJsonValue(
    snapshot.routeIdentity as unknown as JsonValue,
  ) as unknown as Readonly<ContextWindowCapabilityIdentity>
  const context = cloneFrozenJsonValue(
    snapshot.context as unknown as JsonValue,
  ) as unknown as readonly HarnessExternalContext[]
  const tools = cloneFrozenJsonValue(
    snapshot.tools as unknown as JsonValue,
  ) as unknown as readonly HarnessToolDefinition[]
  const reasoning = snapshotHarnessReasoningOptions(snapshot.reasoning)
  return Object.freeze({
    ...(snapshot.providerDeclaration ? { providerDeclaration: structuredClone(snapshot.providerDeclaration) } : {}),
    ...(snapshot.forkSource ? { forkSource: Object.freeze({ ...snapshot.forkSource, systemParts: Object.freeze({ ...snapshot.forkSource.systemParts }) }) } : {}),
    routeIdentity,
    context,
    tools,
    ...(reasoning === undefined ? {} : { reasoning }),
  })
}

function cloneToolSurfaceRoutingTrace(trace: ToolSurfaceRoutingTrace): ToolSurfaceRoutingTrace {
  return {
    ...trace,
    reasonCodes: [...trace.reasonCodes],
    reasons: trace.reasons.map((reason) => ({ ...reason })),
    compiledSurface: {
      ...trace.compiledSurface,
      allowedToolsPreview: [...trace.compiledSurface.allowedToolsPreview],
      executableToolsPreview: [...trace.compiledSurface.executableToolsPreview],
    },
    coherence: {
      ...trace.coherence,
      missingExecutableCapabilityToolsPreview: [...trace.coherence.missingExecutableCapabilityToolsPreview],
    },
  }
}

function cloneChatDispatchSystemPromptMirrorSnapshot(
  snapshot: ChatDispatchSystemPromptMirrorSnapshot,
): ChatDispatchSystemPromptMirrorSnapshot {
  return {
    ...snapshot,
    blocks: snapshot.blocks.map((block) => ({ ...block })),
    ...(snapshot.providerMessageOverlays
      ? {
          providerMessageOverlays: {
            ...snapshot.providerMessageOverlays,
            blocks: snapshot.providerMessageOverlays.blocks.map((block) => ({ ...block })),
          },
        }
      : {}),
    cacheProjection: clonePromptCacheProjection(snapshot.cacheProjection),
    ...(snapshot.promptEnvelopeSnapshot
      ? { promptEnvelopeSnapshot: clonePromptEnvelopeSnapshot(snapshot.promptEnvelopeSnapshot) }
      : {}),
  }
}

function cloneProviderTurnSettlementProjection(
  projection: ProviderTurnSettlementProjection,
): ProviderTurnSettlementProjection {
  return {
    schemaVersion: projection.schemaVersion,
    source: projection.source,
    events: projection.events.map((event) => ({ ...event })),
    settlement: { ...projection.settlement },
  }
}

function cloneCommandExecutionDiagnosticSnapshot(
  snapshot: CommandExecutionDiagnosticSnapshot,
): CommandExecutionDiagnosticSnapshot {
  return {
    schemaVersion: snapshot.schemaVersion,
    envelopeSchemaVersion: snapshot.envelopeSchemaVersion,
    modelVisible: false,
    canCreateRuntimeEvent: false,
    canExpandToolSurface: false,
    envelope: {
      schemaVersion: snapshot.envelope.schemaVersion,
      runnerKind: snapshot.envelope.runnerKind,
      shellMode: snapshot.envelope.shellMode,
      cwdPolicy: snapshot.envelope.cwdPolicy,
      envPolicy: snapshot.envelope.envPolicy,
      sandboxMode: snapshot.envelope.sandboxMode,
      executionDisposition: snapshot.envelope.executionDisposition,
      terminationKind: snapshot.envelope.terminationKind,
      finalStateKnown: snapshot.envelope.finalStateKnown,
    },
    runner: {
      runnerKind: snapshot.runner.runnerKind,
      runnerSource: snapshot.runner.runnerSource,
      shellMode: snapshot.runner.shellMode,
      cwdPolicy: snapshot.runner.cwdPolicy,
      envPolicy: snapshot.runner.envPolicy,
      sandboxMode: snapshot.runner.sandboxMode,
      sandboxCapability: snapshot.runner.sandboxCapability,
      defaultSandboxProfile: snapshot.runner.defaultSandboxProfile,
      canStartProcess: snapshot.runner.canStartProcess,
      modelVisibleTool: snapshot.runner.modelVisibleTool,
    },
    termination: {
      terminationKind: snapshot.termination.terminationKind,
      phase: snapshot.termination.phase,
      processStarted: snapshot.termination.processStarted,
      finalCommandState: snapshot.termination.finalCommandState,
      representsFailure: snapshot.termination.representsFailure,
      sandboxAuthority: snapshot.termination.sandboxAuthority,
    },
  }
}

function isProviderTurnSettlementProjectionForCurrentContract(
  projection: ProviderTurnSettlementProjection | null | undefined,
): projection is ProviderTurnSettlementProjection {
  if (projection?.schemaVersion !== PROVIDER_TURN_SETTLEMENT_PROJECTION_SCHEMA_VERSION
    || projection.source !== 'provider-turn-settlement') {
    return false
  }
  if (!hasOnlyProviderTurnSettlementProjectionFields(projection)) {
    return false
  }
  try {
    for (const event of projection.events) {
      if (!isProviderTurnEventSourceAllowed(event.kind, event.sourceChunkType)) {
        return false
      }
      if (!hasRequiredProviderTurnEventFields(event)) {
        return false
      }
      if (!isProviderTurnEventAuthorityAllowed(event.kind, event.toolFactAuthority)) {
        return false
      }
      const policy = getProviderTurnToolFactPolicy(event.toolFactAuthority)
      if (event.canCreateHbsToolFact !== policy.canCreateHbsToolFact) {
        return false
      }
    }
  } catch {
    return false
  }
  if (!hasOnlyProviderTurnSettlementSummaryFields(projection.settlement)) {
    return false
  }
  const expectedSettlement = projectProviderTurnSettlementFromEvents(projection.events).settlement
  return projection.settlement.finishReason === expectedSettlement.finishReason
    && projection.settlement.continuationState === expectedSettlement.continuationState
    && projection.settlement.hasHbsToolFacts === expectedSettlement.hasHbsToolFacts
    && projection.settlement.hasExternalProviderClaims === expectedSettlement.hasExternalProviderClaims
}

function clonePromptCacheProjection(
  projection: ChatDispatchSystemPromptMirrorSnapshot['cacheProjection'],
): ChatDispatchSystemPromptMirrorSnapshot['cacheProjection'] {
  return {
    blockHashes: projection.blockHashes.map((block) => ({
      ...block,
      sourceSegments: [...block.sourceSegments],
    })),
    expectedStableThrough: projection.expectedStableThrough,
    lastTurnDeltaBlocks: [...projection.lastTurnDeltaBlocks],
  }
}

function clonePromptEnvelopeSnapshot(
  snapshot: NonNullable<ChatDispatchSystemPromptMirrorSnapshot['promptEnvelopeSnapshot']>,
): NonNullable<ChatDispatchSystemPromptMirrorSnapshot['promptEnvelopeSnapshot']> {
  return {
    ...snapshot,
    modelProfile: { ...snapshot.modelProfile },
    resolvedSegments: snapshot.resolvedSegments.map((segment) => ({
      ...segment,
      accessPolicy: { ...segment.accessPolicy },
      resolvedDependencyHashes: { ...segment.resolvedDependencyHashes },
    })),
    plan: {
      systemBlocks: snapshot.plan.systemBlocks.map((block) => ({
        ...block,
        sourceSegments: [...block.sourceSegments],
      })),
      syntheticProtocolMessages: snapshot.plan.syntheticProtocolMessages,
      recentMessages: snapshot.plan.recentMessages,
      hasUserTurnTail: snapshot.plan.hasUserTurnTail,
      hasAssistantPrefill: snapshot.plan.hasAssistantPrefill,
      meta: { ...snapshot.plan.meta },
      cacheProjection: clonePromptCacheProjection(snapshot.plan.cacheProjection),
    },
  }
}

const capabilityBroker = new CapabilityBroker()

export function getCapabilityBroker() {
  return capabilityBroker
}

export { SESSION_CAPABILITY_BROKER_KEY }
