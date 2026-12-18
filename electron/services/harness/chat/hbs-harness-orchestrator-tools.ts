// SPDX-License-Identifier: MPL-2.0
import {
  assertObjectJsonSchema,
  type HarnessExternalContext,
  type HarnessMessage,
  type HarnessSessionSnapshot,
  type HarnessSteeringBoundary,
  type HarnessToolDefinition,
  type HarnessToolResolver,
  type JsonObject,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import {
  normalizeOrchestratorSettings,
  readSessionOrchestratorConfig,
  resolveDefaultOrchestratorModelSlot,
  type OrchestratorModelCandidate,
  type OrchestratorModelSlot,
  type OrchestratorPhase,
  type OrchestratorSettings,
} from '@shared/agents/orchestratorSettings'
import {
  createExitPlanModeParameters,
  createRequestOrchestratorReviewParameters,
  EXIT_PLAN_MODE_DESCRIPTION,
  EXIT_PLAN_MODE_TOOL_NAME,
  isOrchestratorReviewReason,
  parseExitPlanModeArgs,
  parseRequestOrchestratorReviewArgs,
  REQUEST_ORCHESTRATOR_REVIEW_DESCRIPTION,
  REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
  type OrchestratorReviewReason,
} from '@shared/chat/chatOrchestratorTools'
import type { ModelSpeedTier } from '@shared/providers/openaiServiceTier'
import { rankedAutomaticModels, readModelDirectory } from '../../providers/catalog/model-directory'
import type { AppConfig } from '../../config/config-store'
import type { ReasoningTier } from '@shared/runtime/reasoningRuntime'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome } from './hbs-harness-tool-resolver'

export const ORCHESTRATOR_CONSECUTIVE_FAILURE_REVIEW_THRESHOLD = 2
export const ORCHESTRATOR_PERIODIC_REVIEW_ROUND_THRESHOLD = 6

export interface ChatOrchestratorContinuation {
  readonly fromTurnId?: string
  readonly phase: 'executing' | 'review'
  readonly plan?: string
  readonly reviewReport?: string
  readonly reviewReason?: OrchestratorReviewReason
  readonly approvalSourceMessageId?: string
  readonly handoffDepth: number
}

export interface PersistedOrchestratorTurnState {
  readonly phase: OrchestratorPhase
  readonly handoffDepth?: number
  readonly plan?: string
  readonly reviewReport?: string
  readonly reviewReason?: OrchestratorReviewReason
}

export interface ActiveOrchestratorTurnConfig {
  readonly phase: OrchestratorPhase
  readonly provider?: string
  readonly model?: string
  readonly thinkingTier?: ReasoningTier
  readonly speedTier?: ModelSpeedTier
  readonly modelSlotSource: 'session_override' | 'global_settings' | 'session_fallback'
  /** Both phase slots resolve to the same Provider and model. */
  readonly sharedModelRoute?: true
  readonly readOnlyEnforced: boolean
  readonly activeToolName: typeof EXIT_PLAN_MODE_TOOL_NAME | typeof REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME
  readonly handoffDepth: number
  readonly plan?: string
  readonly reviewReport?: string
  readonly reviewReason?: OrchestratorReviewReason
}

export interface ResolveActiveOrchestratorTurnConfigInput {
  readonly sessionMetadata: Record<string, unknown> | null | undefined
  readonly orchestratorSettings: Readonly<OrchestratorSettings> | null | undefined
  readonly defaultCandidates?: readonly OrchestratorModelCandidate[]
  readonly fallbackProvider?: string
  readonly fallbackModel?: string
  readonly fallbackThinkingTier?: ReasoningTier
  readonly fallbackSpeedTier?: ModelSpeedTier
  readonly orchestratorContinuation?: Readonly<ChatOrchestratorContinuation>
  readonly inheritedTurnState?: Readonly<PersistedOrchestratorTurnState>
  readonly inheritedPhase?: OrchestratorPhase
  readonly isDelegatedAgentTask?: boolean
  readonly isManualCompaction?: boolean
}

export const ORCHESTRATOR_READ_ONLY_FILE_TOOLS: ReadonlySet<string> = new Set([
  'file_write', 'file_edit', 'edit_notebook', 'file_move', 'file_delete', 'generate_image',
])

export const ORCHESTRATOR_READ_ONLY_BLOCKED_SESSION_TOOLS: ReadonlySet<string> = new Set([
  'spawn_agent', 'start_workflow', 'schedule',
])

export function resolveConfiguredOrchestratorTurn(
  appConfig: Readonly<AppConfig>,
  input: Omit<ResolveActiveOrchestratorTurnConfigInput, 'orchestratorSettings' | 'defaultCandidates'>,
): ActiveOrchestratorTurnConfig | null {
  if (!readSessionOrchestratorConfig(input.sessionMetadata)?.enabled || input.isDelegatedAgentTask) return null
  const defaultCandidates = rankedAutomaticModels(appConfig, readModelDirectory(appConfig))
    .filter(item => item.capabilities.includes('chat'))
    .map(({ provider, model }) => ({ provider, model }))
  return resolveActiveOrchestratorTurnConfig({ ...input, defaultCandidates,
    orchestratorSettings: normalizeOrchestratorSettings(appConfig.orchestratorSettings) })
}

function resolveSlotRoute(
  slot: Readonly<OrchestratorModelSlot> | null | undefined,
  fallbackProvider: string | undefined,
  fallbackModel: string | undefined,
  fallbackThinkingTier: ReasoningTier | undefined,
  fallbackSpeedTier: ModelSpeedTier | undefined,
  source: 'session_override' | 'global_settings',
  inheritedGlobalSpeedTier?: ModelSpeedTier,
): Pick<ActiveOrchestratorTurnConfig, 'provider' | 'model' | 'thinkingTier' | 'speedTier' | 'modelSlotSource'> {
  if (slot) {
    const speedTier = slot.speedTier ?? inheritedGlobalSpeedTier
    return {
      provider: slot.provider,
      model: slot.model,
      thinkingTier: slot.thinkingTier && slot.thinkingTier !== 'default'
        ? slot.thinkingTier
        : 'mid',
      ...(speedTier !== undefined ? { speedTier } : {}),
      modelSlotSource: source,
    }
  }
  return {
    ...(fallbackProvider ? { provider: fallbackProvider } : {}),
    ...(fallbackModel ? { model: fallbackModel } : {}),
    ...(fallbackThinkingTier ? { thinkingTier: fallbackThinkingTier } : {}),
    ...(fallbackSpeedTier !== undefined ? { speedTier: fallbackSpeedTier } : {}),
    modelSlotSource: 'session_fallback',
  }
}

export function resolveActiveOrchestratorTurnConfig(
  input: Readonly<ResolveActiveOrchestratorTurnConfigInput>,
): ActiveOrchestratorTurnConfig | null {
  if (input.isDelegatedAgentTask || input.isManualCompaction) return null
  const sessionConfig = readSessionOrchestratorConfig(input.sessionMetadata)
  if (!sessionConfig?.enabled) return null

  const phase: OrchestratorPhase = input.orchestratorContinuation?.phase
    ?? input.inheritedTurnState?.phase
    ?? input.inheritedPhase
    ?? 'planning'
  const isPlanningPhase = phase === 'planning' || phase === 'review'
  const handoffDepth = input.orchestratorContinuation?.handoffDepth
    ?? input.inheritedTurnState?.handoffDepth
    ?? 0
  const plan = input.orchestratorContinuation?.plan
    ?? (phase !== 'planning' ? input.inheritedTurnState?.plan : undefined)
  const reviewReport = input.orchestratorContinuation?.reviewReport
    ?? (phase === 'review' ? input.inheritedTurnState?.reviewReport : undefined)
  const reviewReason = input.orchestratorContinuation?.reviewReason
    ?? (phase === 'review' ? input.inheritedTurnState?.reviewReason : undefined)
  const candidates = input.defaultCandidates ?? []

  const fallback = { provider: input.fallbackProvider, model: input.fallbackModel }
  const defaultSlot = (role: 'orchestrator' | 'executor') => candidates.length
    ? resolveDefaultOrchestratorModelSlot(role, candidates, fallback) : null
  const globalPlanner = input.orchestratorSettings?.orchestratorModel
  const sessionPlanner = sessionConfig.orchestratorModel
  const planner = sessionPlanner ?? globalPlanner ?? defaultSlot('orchestrator')
  const executor = input.orchestratorSettings?.executorModel ?? defaultSlot('executor')
  const inheritPlannerSpeed = isPlanningPhase && sessionPlanner && globalPlanner
    && globalPlanner.provider === sessionPlanner.provider && globalPlanner.model === sessionPlanner.model
  const route = resolveSlotRoute(isPlanningPhase ? planner : executor, input.fallbackProvider, input.fallbackModel,
    input.fallbackThinkingTier, input.fallbackSpeedTier, isPlanningPhase && sessionPlanner ? 'session_override' : 'global_settings',
    inheritPlannerSpeed ? globalPlanner.speedTier : undefined)
  const other = isPlanningPhase ? executor : planner
  const sharedModelRoute = route.provider && route.model && route.provider === (other?.provider ?? fallback.provider)
    && route.model === (other?.model ?? fallback.model)

  return Object.freeze({
    phase,
    ...route,
    ...(sharedModelRoute ? { sharedModelRoute: true as const } : {}),
    readOnlyEnforced: isPlanningPhase,
    activeToolName: isPlanningPhase
      ? EXIT_PLAN_MODE_TOOL_NAME
      : REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
    handoffDepth,
    ...(plan !== undefined ? { plan } : {}),
    ...(reviewReport !== undefined ? { reviewReport } : {}),
    ...(reviewReason !== undefined ? { reviewReason } : {}),
  })
}

export function readOrchestratorPhaseFromAssistantMetadata(
  metadata: unknown,
): OrchestratorPhase | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const record = metadata as Record<string, unknown>
  const direct = record.orchestratorPhase
  if (direct === 'planning' || direct === 'executing' || direct === 'review') {
    return direct
  }
  const readStats = (candidate: unknown): OrchestratorPhase | undefined => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined
    const stats = (candidate as Record<string, unknown>).providerStats
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return undefined
    const statsRecord = stats as Record<string, unknown>
    if (statsRecord.source !== 'hbs-orchestrator') return undefined
    const phase = statsRecord.phase
    return phase === 'planning' || phase === 'executing' || phase === 'review'
      ? phase
      : undefined
  }
  // The Host phase survives later provider telemetry updates and steering resets.
  const coreMessage = record.harnessCoreMessageV1
  const coreMetadata = coreMessage && typeof coreMessage === 'object' && !Array.isArray(coreMessage)
    ? (coreMessage as Record<string, unknown>).metadata : undefined
  const core = coreMetadata && typeof coreMetadata === 'object' && !Array.isArray(coreMetadata)
    ? coreMetadata as Record<string, unknown> : undefined
  const durablePhase = core?.orchestratorPhase
  if (durablePhase === 'planning' || durablePhase === 'executing' || durablePhase === 'review') return durablePhase
  const topLevel = readStats(record)
  if (topLevel) return topLevel
  const providerMeta = record.providerMessageMetadata
  const fromProviderMeta = readStats(providerMeta)
  if (fromProviderMeta) return fromProviderMeta
  const hbsMeta = core?.hbsProviderMessageMetadataV1
  if (hbsMeta && typeof hbsMeta === 'object' && !Array.isArray(hbsMeta)) {
    return readStats((hbsMeta as Record<string, unknown>).metadata)
  }
  return undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readOrchestratorPhase(value: unknown): OrchestratorPhase | undefined {
  return value === 'planning' || value === 'executing' || value === 'review'
    ? value
    : undefined
}

function readPersistedOrchestratorStateFromCheckpoint(
  rawCheckpointJson: unknown,
): PersistedOrchestratorTurnState | undefined {
  if (typeof rawCheckpointJson !== 'string' || !rawCheckpointJson.trim()) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(rawCheckpointJson)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.context)) return undefined
  for (let index = parsed.context.length - 1; index >= 0; index -= 1) {
    const entry = parsed.context[index]
    if (!isPlainRecord(entry)) continue
    const metadata = isPlainRecord(entry.metadata) ? entry.metadata : undefined
    const isOrchestratorEntry = metadata?.source === 'hbs-orchestrator'
      || entry.id === 'orchestrator-protocol'
      || entry.id === 'orchestrator-execution-plan'
      || entry.id === 'orchestrator-review'
    if (!isOrchestratorEntry) continue
    const phase = readOrchestratorPhase(metadata?.phase) ?? (
      entry.id === 'orchestrator-protocol' ? 'planning'
        : entry.id === 'orchestrator-execution-plan' ? 'executing'
          : entry.id === 'orchestrator-review' ? 'review'
            : undefined
    )
    if (!phase) continue
    const handoffDepth = typeof metadata?.handoffDepth === 'number'
      && Number.isSafeInteger(metadata.handoffDepth)
      && metadata.handoffDepth >= 0
      ? metadata.handoffDepth
      : undefined
    const plan = typeof metadata?.plan === 'string' && metadata.plan.trim() ? metadata.plan : undefined
    const reviewReport = typeof metadata?.reviewReport === 'string' && metadata.reviewReport.trim()
      ? metadata.reviewReport
      : undefined
    const reviewReason = isOrchestratorReviewReason(metadata?.reviewReason)
      ? metadata.reviewReason
      : undefined
    return Object.freeze({
      phase,
      ...(handoffDepth !== undefined ? { handoffDepth } : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(reviewReport !== undefined ? { reviewReport } : {}),
      ...(reviewReason !== undefined ? { reviewReason } : {}),
    })
  }
  return undefined
}

export function readTurnOrchestratorStateFromDatabase(
  database: {
    prepare(sql: string): { get(...params: unknown[]): unknown }
  },
  sessionId: string,
  turnId: string | undefined,
): PersistedOrchestratorTurnState | undefined {
  try {
    // Manual compaction follows the last sampled turn. A continuation pins its specific owner.
    let turnRow: { assistantMessageId?: unknown; samplingCheckpointJson?: unknown } | undefined
    try {
      turnRow = (turnId === undefined
        ? database.prepare(`SELECT assistant_message_id AS assistantMessageId, sampling_checkpoint_json AS samplingCheckpointJson FROM hbs_harness_core_turns
            WHERE session_id = ? AND sampling_checkpoint_json IS NOT NULL ORDER BY turn_ordinal DESC LIMIT 1`).get(sessionId)
        : database.prepare(`SELECT assistant_message_id AS assistantMessageId, sampling_checkpoint_json AS samplingCheckpointJson FROM hbs_harness_core_turns
            WHERE session_id = ? AND turn_id = ?`).get(sessionId, turnId)) as { assistantMessageId?: unknown; samplingCheckpointJson?: unknown } | undefined
    } catch {
      turnRow = (turnId === undefined
        ? database.prepare(`SELECT assistant_message_id AS assistantMessageId FROM hbs_harness_core_turns
            WHERE session_id = ? AND sampling_checkpoint_json IS NOT NULL ORDER BY turn_ordinal DESC LIMIT 1`).get(sessionId)
        : database.prepare(`SELECT assistant_message_id AS assistantMessageId FROM hbs_harness_core_turns
            WHERE session_id = ? AND turn_id = ?`).get(sessionId, turnId)) as { assistantMessageId?: unknown } | undefined
    }
    const checkpointState = readPersistedOrchestratorStateFromCheckpoint(turnRow?.samplingCheckpointJson)
    const assistantMessageId = typeof turnRow?.assistantMessageId === 'string'
      ? turnRow.assistantMessageId.trim()
      : ''
    let phaseFromAssistant: OrchestratorPhase | undefined
    if (assistantMessageId) {
      const msgRow = database.prepare(
        'SELECT metadata FROM messages WHERE session_id = ? AND id = ? LIMIT 1',
      ).get(sessionId, assistantMessageId) as { metadata?: unknown } | undefined
      if (typeof msgRow?.metadata === 'string' && msgRow.metadata.trim()) {
        phaseFromAssistant = readOrchestratorPhaseFromAssistantMetadata(JSON.parse(msgRow.metadata))
      }
    }
    const phase = phaseFromAssistant ?? checkpointState?.phase
    if (!phase) return undefined
    const samePhaseCheckpoint = checkpointState?.phase === phase ? checkpointState : undefined
    return Object.freeze({
      phase,
      ...(samePhaseCheckpoint?.handoffDepth !== undefined ? { handoffDepth: samePhaseCheckpoint.handoffDepth } : {}),
      ...(samePhaseCheckpoint?.plan !== undefined ? { plan: samePhaseCheckpoint.plan } : {}),
      ...(samePhaseCheckpoint?.reviewReport !== undefined ? { reviewReport: samePhaseCheckpoint.reviewReport } : {}),
      ...(samePhaseCheckpoint?.reviewReason !== undefined ? { reviewReason: samePhaseCheckpoint.reviewReason } : {}),
    })
  } catch {
    return undefined
  }
}

export function readTurnOrchestratorPhaseFromDatabase(
  database: {
    prepare(sql: string): { get(...params: unknown[]): unknown }
  },
  sessionId: string,
  turnId: string | undefined,
): OrchestratorPhase | undefined {
  return readTurnOrchestratorStateFromDatabase(database, sessionId, turnId)?.phase
}

export function projectHbsHarnessOrchestratorToolDefinitions(
  phase: OrchestratorPhase | undefined,
): readonly HarnessToolDefinition[] {
  if (!phase) return []
  if (phase === 'planning' || phase === 'review') {
    const schema = createExitPlanModeParameters()
    assertObjectJsonSchema(schema)
    return [{
      name: EXIT_PLAN_MODE_TOOL_NAME,
      description: EXIT_PLAN_MODE_DESCRIPTION,
      inputSchema: schema,
    }]
  }
  const schema = createRequestOrchestratorReviewParameters()
  assertObjectJsonSchema(schema)
  return [{
    name: REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
    description: REQUEST_ORCHESTRATOR_REVIEW_DESCRIPTION,
    inputSchema: schema,
  }]
}

export interface HbsHarnessOrchestratorToolOptions {
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly phase: OrchestratorPhase
  readonly signal?: AbortSignal
  readonly onPlanSubmitted?: (plan: string) => void
  readonly onReviewRequested?: (report: string, reason?: OrchestratorReviewReason) => void
}

export function createHbsHarnessOrchestratorToolResolver(
  input: Readonly<HbsHarnessOrchestratorToolOptions>,
): HarnessToolResolver {
  const exitEntry = getCanonicalToolRegistryEntry(EXIT_PLAN_MODE_TOOL_NAME)!
  const reviewEntry = getCanonicalToolRegistryEntry(REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME)!
  const exitSchema = createExitPlanModeParameters()
  const reviewSchema = createRequestOrchestratorReviewParameters()
  assertObjectJsonSchema(exitSchema)
  assertObjectJsonSchema(reviewSchema)

  const registrations = input.phase === 'executing'
    ? [{
        capabilityId: reviewEntry.capabilityId,
        definition: {
          name: reviewEntry.wireName,
          description: REQUEST_ORCHESTRATOR_REVIEW_DESCRIPTION,
          inputSchema: reviewSchema,
        },
        concurrency: 'serial' as const,
      }]
    : [{
        capabilityId: exitEntry.capabilityId,
        definition: {
          name: exitEntry.wireName,
          description: EXIT_PLAN_MODE_DESCRIPTION,
          inputSchema: exitSchema,
        },
        concurrency: 'serial' as const,
      }]

  return createHbsHarnessToolResolver({
    sessionId: input.sessionId,
    turnId: input.turnId,
    registrations,
    executionPort: {
      execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
        try {
          if (
            request.signal.aborted
            || input.signal?.aborted
            || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration
          ) {
            throw new Error('chat_orchestrator_authority_revoked')
          }

          if (request.capabilityId === exitEntry.capabilityId) {
            const parsed = parseExitPlanModeArgs(request.arguments)
            if (!parsed) throw new Error('exit_plan_mode_plan_required')
            input.onPlanSubmitted?.(parsed.plan)
            const payload = {
              handedOff: true,
              nextPhase: 'executing',
              instruction: '计划已记录，本轮结束后将自动交由执行模型执行。请立即结束当前规划回合，无需重复输出完整计划或继续调用工具。',
            }
            return {
              status: 'completed',
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              programData: payload as JsonValue,
            }
          }

          const parsed = parseRequestOrchestratorReviewArgs(request.arguments)
          if (!parsed) throw new Error('request_orchestrator_review_report_required')
          input.onReviewRequested?.(parsed.report, parsed.reason)
          const payload = {
            handedOff: true,
            nextPhase: 'review',
            ...(parsed.reason ? { reason: parsed.reason } : {}),
            instruction: '审查请求已记录，本轮结束后将自动交回规划模型审查。请立即结束当前执行回合，勿再调用其他工具。',
          }
          return {
            status: 'completed',
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            programData: payload as JsonValue,
          }
        } catch (error) {
          return {
            status: request.signal.aborted || input.signal?.aborted ? 'cancelled' : 'failed',
            retryable: false,
            reasonCode: 'chat_orchestrator_handoff_rejected',
            content: [{
              type: 'text',
              text: error instanceof Error ? error.message : 'Orchestrator handoff failed.',
            }],
          }
        }
      },
    },
  })
}

const COMMAND_RESULT_TOOL_NAMES = new Set([
  'exec_command', 'run_command', 'control_command', 'write_stdin',
])

const BENIGN_SEARCH_COMMAND_PATTERN = /^\s*(?:git\s+grep|rg|grep)\b/u

function isDelegatedAgentSteeringMetadata(metadata: unknown): boolean {
  return isPlainRecord(metadata) && isPlainRecord(metadata.delegatedAgentMessage)
}

function readFiniteExitCode(record: Record<string, unknown>): number | undefined {
  const candidates = [
    record.exit_code,
    record.exitCode,
    ...(isPlainRecord(record.data) ? [record.data.exit_code, record.data.exitCode] : []),
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate)) {
      return candidate
    }
  }
  return undefined
}

function extractCommandExitCode(message: Readonly<HarnessMessage>): number | undefined {
  if (isPlainRecord(message.metadata?.hbsProgramData)) {
    const code = readFiniteExitCode(message.metadata.hbsProgramData)
    if (code !== undefined) return code
  }
  for (const part of message.content) {
    if (part.type !== 'text' || !part.text.trim()) continue
    try {
      const parsed: unknown = JSON.parse(part.text)
      if (isPlainRecord(parsed)) {
        const code = readFiniteExitCode(parsed)
        if (code !== undefined) return code
      }
    } catch {
      // Non-JSON text output is ignored here.
    }
  }
  return undefined
}

function isBenignSearchCommand(args: unknown): boolean {
  if (!isPlainRecord(args)) return false
  const cmd = typeof args.cmd === 'string'
    ? args.cmd
    : typeof args.command === 'string'
      ? args.command
      : ''
  return cmd.length > 0 && BENIGN_SEARCH_COMMAND_PATTERN.test(cmd)
}

function inspectOrchestratorTurnProgress(
  session: Readonly<HarnessSessionSnapshot>,
  turnId: string,
): Readonly<{
  humanSteeringIds: readonly string[]
  executedToolRounds: number
  consecutiveFailureRounds: number
}> {
  const turn = session.turns.find((candidate) => candidate.id === turnId)
  if (!turn) {
    return { humanSteeringIds: [], executedToolRounds: 0, consecutiveFailureRounds: 0 }
  }
  const messagesById = new Map(session.messages.map((message) => [message.id, message] as const))
  const humanSteeringIds: string[] = []
  for (const id of turn.steeringMessageIds ?? []) {
    const message = messagesById.get(id)
    if (message?.role === 'user' && !isDelegatedAgentSteeringMetadata(message.metadata)) {
      humanSteeringIds.push(id)
    }
  }

  const outputIdSet = new Set(turn.outputMessageIds)
  const turnMessages = session.messages.filter(
    (message) => outputIdSet.has(message.id) && message.modelVisibility !== 'history_only',
  )
  const toolResultsByCallId = new Map<string, HarnessMessage>()
  for (const message of turnMessages) {
    if (message.role === 'tool' && message.toolResult?.callId) {
      toolResultsByCallId.set(message.toolResult.callId, message)
    }
  }

  let executedToolRounds = 0
  let consecutiveFailureRounds = 0
  for (const message of turnMessages) {
    if (message.role !== 'assistant' || !message.toolCalls || message.toolCalls.length === 0) continue
    const nonOrchestratorCalls = message.toolCalls.filter(
      (call) => call.name !== EXIT_PLAN_MODE_TOOL_NAME && call.name !== REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
    )
    if (nonOrchestratorCalls.length === 0) continue
    const settledCalls = nonOrchestratorCalls
      .map((call) => ({ call, result: toolResultsByCallId.get(call.id) }))
      .filter((entry): entry is { call: typeof nonOrchestratorCalls[number]; result: HarnessMessage } => entry.result !== undefined)
    if (settledCalls.length === 0) continue

    executedToolRounds += 1
    let roundFailed = false
    for (const { call, result } of settledCalls) {
      if (result.toolResult?.status !== 'completed') {
        roundFailed = true
        break
      }
      if (COMMAND_RESULT_TOOL_NAMES.has(call.name)) {
        const exitCode = extractCommandExitCode(result)
        if (exitCode !== undefined && exitCode !== 0 && !(exitCode === 1 && isBenignSearchCommand(call.arguments))) {
          roundFailed = true
          break
        }
      }
    }
    consecutiveFailureRounds = roundFailed ? consecutiveFailureRounds + 1 : 0
  }

  return { humanSteeringIds, executedToolRounds, consecutiveFailureRounds }
}

function buildStepContext(
  id: string,
  label: string,
  text: string,
  boundary: Readonly<HarnessSteeringBoundary>,
): HarnessExternalContext {
  return {
    id,
    label,
    metadata: { source: 'hbs-orchestrator-step', placement: 'model_step', sourceMessageCount: boundary.session.messages.length,
      ...(boundary.session.messages.length ? { anchorMessageId: boundary.session.messages.at(-1)!.id } : {}) },
    content: [{ type: 'text', text }],
  }
}

export interface OrchestratorExecutionMonitor {
  recordPlanSubmitted(plan: string): void
  recordReviewRequested(report: string, reason?: OrchestratorReviewReason): void
  isHandoffCommitted(): boolean
  beforeModelRequest(boundary: Readonly<HarnessSteeringBoundary>): readonly HarnessExternalContext[]
  resolveTurnHandoff(input: Readonly<{
    turnId: string
    completed: boolean
    aborted: boolean
    assistantResponseText: string
  }>): ChatOrchestratorContinuation | undefined
}

export function createOrchestratorExecutionMonitor(
  config: Readonly<ActiveOrchestratorTurnConfig>,
): OrchestratorExecutionMonitor {
  let submittedPlan: string | undefined
  let submittedReview: { readonly report: string; readonly reason?: OrchestratorReviewReason } | undefined
  const observedHumanSteeringIds = new Set<string>()
  let handledSteeringCount = 0
  let lastFailurePromptRound = 0
  let lastPeriodicPromptRound = 0
  let periodicReviewDue = false
  let latestExecutedToolRounds = 0

  return {
    recordPlanSubmitted(plan: string): void {
      submittedPlan = plan
    },
    recordReviewRequested(report: string, reason?: OrchestratorReviewReason): void {
      submittedReview = reason !== undefined ? { report, reason } : { report }
    },
    isHandoffCommitted(): boolean {
      return submittedPlan !== undefined || submittedReview !== undefined
    },
    beforeModelRequest(boundary: Readonly<HarnessSteeringBoundary>): readonly HarnessExternalContext[] {
      const progress = inspectOrchestratorTurnProgress(boundary.session, boundary.turnId)
      for (const id of progress.humanSteeringIds) {
        observedHumanSteeringIds.add(id)
      }
      latestExecutedToolRounds = progress.executedToolRounds

      if (config.phase === 'planning' || config.phase === 'review') {
        if (observedHumanSteeringIds.size > handledSteeringCount) {
          handledSteeringCount = observedHumanSteeringIds.size
          submittedPlan = undefined
          return [buildStepContext(
            'orchestrator-steering-replan',
            '双模协作中途消息重规划提示',
            '[plan review] 执行前收到用户最新补充消息，此前已提交的执行计划（如有）已作废。请结合用户最新消息重新判断：若仍需执行变更操作，请重新调用 `exit_plan_mode({ plan })` 提交更新后的完整执行计划；若无需变更，请直接回复用户并结束回合。',
            boundary,
          )]
        }
        return []
      }

      // Executing phase
      if (submittedReview !== undefined) {
        if (observedHumanSteeringIds.size > 0 && submittedReview.reason !== 'user_steering') {
          submittedReview = { report: submittedReview.report, reason: 'user_steering' }
        }
        return []
      }

      if (observedHumanSteeringIds.size > handledSteeringCount) {
        handledSteeringCount = observedHumanSteeringIds.size
        return [buildStepContext(
          'orchestrator-steering-handback',
          '执行阶段用户中途消息交回提示',
          '[plan review due] 用户在执行过程中发来了新的补充/变更消息。请停止继续按旧计划施工或擅自修改方案，立即调用 `request_orchestrator_review({ report, reason: "user_steering" })` 汇报目前已完成改动、已跑验证、当前工作区状态与未完成项，并立即结束本轮，由规划模型结合用户新消息统一核验并重规划。',
          boundary,
        )]
      }

      if (
        progress.consecutiveFailureRounds >= ORCHESTRATOR_CONSECUTIVE_FAILURE_REVIEW_THRESHOLD
        && progress.executedToolRounds > lastFailurePromptRound
      ) {
        lastFailurePromptRound = progress.executedToolRounds
        return [buildStepContext(
          'orchestrator-failure-handback',
          '执行阶段连续失败交回提醒',
          `[plan review due] 最近连续 ${progress.consecutiveFailureRounds} 轮工具/验证执行出现失败或非零退出码。请勿继续盲目猜测或尝试计划外的绕行改动；除非你已定位到显而易见的单行笔误，否则请立即调用 \`request_orchestrator_review({ report, reason: "verification_failed" })\` 汇总报错输出、已做改动与当前阻塞点，并结束本轮交回规划模型重新诊断与调整计划。`,
          boundary,
        )]
      }

      if (progress.executedToolRounds - lastPeriodicPromptRound >= ORCHESTRATOR_PERIODIC_REVIEW_ROUND_THRESHOLD) {
        lastPeriodicPromptRound = progress.executedToolRounds
        periodicReviewDue = true
        return [buildStepContext(
          'orchestrator-periodic-review',
          '长任务阶段性进度与收尾核验提醒',
          '[plan review due] 当前较长执行回合已完成多轮工具操作，到达阶段性核验节点：若计划内改动与验证已全部完成，请直接调用 `request_orchestrator_review({ report, reason: "completion_review" })` 汇总修改文件与验证结果并简短结束本轮（不要重复写完整的最终用户总结，由规划模型对照计划核验后统一收尾）；若仍有剩余步骤，请在当前干净边界（避免留下半改完的文件）调用 `request_orchestrator_review({ report, reason: "progress_review" })` 汇报进度与剩余待办并结束本轮，由规划模型确认后继续推进。',
          boundary,
        )]
      }

      return []
    },
    resolveTurnHandoff(input): ChatOrchestratorContinuation | undefined {
      if (!input.completed || input.aborted) return undefined
      if (config.phase === 'planning' || config.phase === 'review') {
        if (!submittedPlan) return undefined
        return {
          fromTurnId: input.turnId,
          phase: 'executing',
          plan: submittedPlan,
          handoffDepth: config.handoffDepth + 1,
        }
      }

      if (submittedReview) {
        const effectiveReason = observedHumanSteeringIds.size > 0
          ? 'user_steering'
          : submittedReview.reason
        return {
          fromTurnId: input.turnId,
          phase: 'review',
          ...(config.plan !== undefined ? { plan: config.plan } : {}),
          reviewReport: submittedReview.report,
          ...(effectiveReason !== undefined ? { reviewReason: effectiveReason } : {}),
          handoffDepth: config.handoffDepth + 1,
        }
      }

      if (observedHumanSteeringIds.size > 0) {
        return {
          fromTurnId: input.turnId,
          phase: 'review',
          ...(config.plan !== undefined ? { plan: config.plan } : {}),
          reviewReport: input.assistantResponseText.trim()
            || '执行阶段收到用户中途补充消息，自动交回规划模型结合最新用户消息审查并重规划。',
          reviewReason: 'user_steering',
          handoffDepth: config.handoffDepth + 1,
        }
      }

      if (periodicReviewDue) {
        return {
          fromTurnId: input.turnId,
          phase: 'review',
          ...(config.plan !== undefined ? { plan: config.plan } : {}),
          reviewReport: input.assistantResponseText.trim()
            || `执行模型已完成 ${latestExecutedToolRounds} 轮工具操作，自动交回规划模型对照计划核验进度与收尾条件。`,
          reviewReason: 'progress_review',
          handoffDepth: config.handoffDepth + 1,
        }
      }

      return undefined
    },
  }
}
