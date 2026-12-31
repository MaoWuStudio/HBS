// SPDX-License-Identifier: MPL-2.0
import { DeferredProjectionLease } from './deferredTranscript.js'
import { createModelCacheHint, serializeCanonicalJson } from './cache.js'
import { HARNESS_NESTED_TOOL_METADATA_KEY, readHarnessNestedToolSource } from './nestedTools.js'
import {
  createModelMessageTimeline,
  estimateModelContextTokens,
  projectModelMessages,
  retainReusedInputText,
  resolveProjectedTurnStartMessageIndex,
} from './context.js'
import {
  planHarnessContextCompaction,
  resolveHarnessAnswerInputCapacityTokens,
  type HarnessContextCompactionMode,
} from './contextCompaction.js'
import { resolveHarnessConfig, type HarnessCoreConfig } from './defaultConfig.js'
import { snapshotHarnessFinalOutput } from './finalOutput.js'
import { createInMemoryHarnessStorage, HarnessStorageConflictError } from './inMemoryStorage.js'
import { createModelHarnessCompactor } from './modelCompactor.js'
import { decodeIncompleteOutcome, projectModelProviderActivity } from './providerActivity.js'
import {
  createTimedTools,
  streamHarnessModel,
  type ModelRequestWithoutSignal,
} from './runtimeBoundaries.js'
import type { CreateHarnessCoreOptions, HarnessCore, HarnessToolResolver } from './runtimeApi.js'
import {
  HarnessModelProtocolError,
  HarnessModelResponseError,
  HarnessSessionBusyError,
  HarnessSessionImportConflictError,
  HarnessSessionNotFoundError,
  HarnessStorageImportUnsupportedError,
  HarnessStorageWriteError,
  HarnessTurnInterruptedError,
} from './runtimeErrors.js'
import {
  createLinkedAbortController,
  DEFAULT_HARNESS_RUNTIME_SERVICES,
  HarnessAbortError,
  runWithTimeout,
  throwIfAborted,
} from './runtimeServices.js'
import {
  appendVerifiedToolSettlement,
  createHarnessSamplingCheckpointForSnapshot,
  decodeHarnessDeferredSessionSnapshot,
  decodeHarnessProviderContinuation,
  decodeHarnessSessionSnapshotBoundary,
  decodeHarnessSessionSnapshotList,
  decodeHarnessSessionSnapshotRevision,
} from './sessionCodec.js'
import { HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION } from './sessionSchema.js'
import {
  buildInterruptedModelMessages,
  cloneContent,
  cloneMetadata,
  errorCode,
  errorMessage,
  interruptedToolResult,
  isCancellation,
  isRetryableModelError,
  normalizeModelFailure,
  normalizeModelMetadata,
  normalizeSessionImportInput,
  normalizeToolCall,
  normalizeToolResult,
  normalizeSessionCompactionInput,
  normalizeContext,
  normalizeTurnInput,
  normalizeUsage,
  replaceTurn,
  requireIdentifier,
  toolDefinitions,
} from './runtimeValues.js'
import { PendingTools, type PendingToolEvent } from './pendingTools.js'
import { createHarnessToolLoop, type CreateHarnessToolLoopOptions } from './toolLoop.js'
import { snapshotHarnessInputTokenEstimator } from './tokenEstimator.js'
import { estimateCalibratedInput, type MeasuredInput } from './turnInputCalibration.js'
import type {
  HarnessAssistantPart,
  HarnessCompactor,
  HarnessContextCheckpoint,
  HarnessEvent,
  HarnessExternalContext,
  HarnessFinalOutput,
  HarnessInputTokenEstimator,
  HarnessMessage,
  HarnessToolResult,
  HarnessModel,
  HarnessModelEvent,
  HarnessModelMessage,
  HarnessProviderActivity,
  HarnessIncompleteOutcome,
  HarnessProviderContinuation,
  HarnessRuntimeServices,
  HarnessSessionCompactionInput,
  HarnessSessionCompactionResult,
  HarnessSessionImportInput,
  HarnessSessionSnapshot,
  HarnessStorage,
  HarnessTool,
  HarnessToolCall,
  HarnessToolDefinition,
  HarnessTurnInput,
  HarnessSteeringInput,
  HarnessTurnSnapshot,
  JsonObject,
  JsonValue,
} from './types.js'

export type {
  CreateHarnessCoreOptions,
  HarnessCore,
  HarnessToolResolver,
  HarnessToolResolverContext,
} from './runtimeApi.js'
export {
  HarnessContextWindowError,
  HarnessModelProtocolError,
  HarnessSessionBusyError,
  HarnessSessionImportConflictError,
  HarnessSessionNotFoundError,
  HarnessStorageImportUnsupportedError,
  HarnessStorageWriteError,
  HarnessTurnInterruptedError,
} from './runtimeErrors.js'

const TRUNCATED_TOOL_CALL_RECOVERY_INSTRUCTION =
  'Your previous response hit the single-request output token limit (max_tokens) while generating tool-call arguments, so none of those tool calls were executed. Continue from the current state by splitting the work into smaller incremental steps (for example, modify or write one file or a smaller section per step rather than batching large multi-file tool payloads in a single response).'

const TRUNCATED_TEXT_RECOVERY_INSTRUCTION =
  'Previous response hit max_tokens. Continue directly from the exact cutoff point without repeating prior text.'
const RECITATION_RECOVERY_INSTRUCTION =
  'Previous response stream was interrupted by provider recitation check (RECITATION); any unfinished tool calls in that step were not executed. Continue the current task from where it stopped without verbatim long quotes.'
const CONTENT_FILTER_RECOVERY_INSTRUCTION =
  'Previous response stream was interrupted by provider output filter (content_filter); any unfinished tool calls in that step were not executed. Continue the current task from where it stopped.'
const REPEATED_CONTENT_FILTER_INSTRUCTION =
  'Provider output filter (content_filter) interrupted this step again; any unfinished tool calls in this step were not executed. Adjust or skip the specific blocked segment if needed and continue the remaining task.'

const EXHAUSTED_REASONING_RECOVERY_INSTRUCTION =
  'Your previous response exhausted the single-request output token limit (max_tokens) during internal reasoning before emitting a tool call or visible answer. Do not repeat broad exploratory reasoning from scratch; immediately issue the next concrete tool call (or provide a concise answer if no tool call is needed).'

const MALFORMED_TOOL_CALL_RECOVERY_INSTRUCTION =
  'Your previous response stopped because a generated tool call was malformed (MALFORMED_FUNCTION_CALL), so no tool calls from that step were executed. Any visible text already emitted above has been retained—do not repeat it. Re-issue the intended tool call now with valid JSON arguments strictly matching the tool schema (if batching multiple large tool payloads, issue one tool call per step).'

// Publish the first text immediately after its save. Group subsequent text
// fragments so crash recovery does not rewrite the running turn per token.
const ASSISTANT_RECOVERY_CHECKPOINT_MS = 250

interface ModelTurnResult {
  readonly presentedSettlementRevision: number
  readonly steeringInputs?: readonly HarnessSteeringInput[]
  readonly text: string
  readonly reasoning: string
  readonly assistantParts: readonly HarnessAssistantPart[]
  readonly providerActivities: readonly HarnessProviderActivity[]
  readonly hadUnfinishedToolDraft?: boolean
  readonly nextAction?: Extract<HarnessModelEvent, { type: 'done' }>['nextAction']
  readonly outcome?: Readonly<HarnessIncompleteOutcome>
  readonly providerContinuation?: Readonly<HarnessProviderContinuation>
  readonly modelMetadata: readonly JsonObject[]
  readonly toolCalls: readonly HarnessToolCall[]
  readonly finalOutput?: Readonly<HarnessFinalOutput>
  readonly finishReason?: string
}

type BufferedModelProjection =
  | Readonly<{ type: 'text_delta'; delta: string }>
  | Readonly<{ type: 'reasoning_delta'; delta: string }>
  | Readonly<{ type: 'model_metadata'; metadata: JsonObject }>
  | Readonly<{ type: 'provider_activity'; activity: Readonly<HarnessProviderActivity> }>

interface CompactionOutcome {
  readonly session: HarnessSessionSnapshot
  readonly checkpoint?: HarnessContextCheckpoint
}

interface TurnIdentity {
  readonly turnId: string
  readonly inputMessageId: string
  readonly assistantMessageId?: string
}

function projectTurnContext(
  input: Readonly<HarnessTurnInput>, context: readonly HarnessExternalContext[],
  messages: readonly HarnessModelMessage[], session: HarnessSessionSnapshot,
  timeline?: ReturnType<typeof createModelMessageTimeline>,
): readonly HarnessExternalContext[] {
  const project = input.lifecycle?.projectContext
  if (!project) return context
  const projected = project({ context, messages, messageTimeline: timeline ?? createModelMessageTimeline(session) })
  return projected === context ? context : normalizeContext(projected)
}

function reserveIdentity(
  requested: string | undefined,
  kind: 'message' | 'turn',
  label: string,
  occupied: Set<string>,
  services: Pick<HarnessRuntimeServices, 'createId'>,
): string {
  const id = requireIdentifier(requested ?? services.createId(kind), label)
  if (occupied.has(id)) {
    throw new TypeError(`${label} ${JSON.stringify(id)} is already in use.`)
  }
  occupied.add(id)
  return id
}

function reserveTurnIdentity(
  input: Readonly<HarnessTurnInput>,
  existing: HarnessSessionSnapshot | null,
  services: Pick<HarnessRuntimeServices, 'createId'>,
): TurnIdentity {
  const messageIds = new Set(existing?.messages.map((message) => message.id) ?? [])
  for (const turn of existing?.turns ?? []) {
    messageIds.add(turn.inputMessageId)
    for (const outputMessageId of turn.outputMessageIds) {
      messageIds.add(outputMessageId)
    }
    if (turn.assistantMessageId !== undefined) messageIds.add(turn.assistantMessageId)
  }
  const turnIds = new Set(existing?.turns.map((turn) => turn.id) ?? [])
  const inputMessageId = input.retryOf !== undefined
    ? existing!.turns.find((turn) => turn.samplingCheckpoint?.requestId === input.retryOf)!.inputMessageId
    : input.continueFromTurnId !== undefined
      ? existing!.turns.at(-1)!.inputMessageId
    : input.reuseInputMessage === true
      ? requireIdentifier(input.inputMessageId!, 'inputMessageId')
    : reserveIdentity(
        input.inputMessageId,
        'message',
        'inputMessageId',
        messageIds,
        services,
      )
  if (input.reuseInputMessage === true) messageIds.add(inputMessageId)
  const assistantMessageId = input.assistantMessageId === undefined
    && input.assistantMetadata === undefined
    && input.resolveTerminalAssistantMetadata === undefined
    ? undefined
    : reserveIdentity(
        input.assistantMessageId,
        'message',
        'assistantMessageId',
        messageIds,
        services,
      )
  const turnId = reserveIdentity(
    input.turnId,
    'turn',
    'turnId',
    turnIds,
    services,
  )
  return Object.freeze({
    turnId,
    inputMessageId,
    ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
  })
}

function requireReusableInputMessage(
  input: Readonly<HarnessTurnInput>,
  existing: HarnessSessionSnapshot | null,
  inputMessageId: string,
): HarnessMessage {
  const tail = existing?.messages.at(-1)
  if (!existing || !tail || tail.id !== inputMessageId || tail.role !== 'user') {
    throw new TypeError(
      'reuseInputMessage requires inputMessageId to identify the existing user transcript tail.',
    )
  }
  if (existing.turns.some((turn) => turn.inputMessageId === inputMessageId || turn.steeringMessageIds?.includes(inputMessageId))) {
    throw new TypeError('reuseInputMessage cannot reuse a user already owned by a turn.')
  }
  if (
    serializeCanonicalJson(tail.content as unknown as JsonValue)
      !== serializeCanonicalJson(input.message as unknown as JsonValue)
  ) {
    throw new TypeError('reuseInputMessage content must exactly match the existing user tail.')
  }
  return tail
}

function formatAssistantOutput(
  parts: readonly HarnessAssistantPart[],
  rawModelText: string,
  formatAssistantText: ((text: string) => string) | undefined,
): { readonly text: string; readonly parts: readonly HarnessAssistantPart[] } {
  if (!formatAssistantText || !rawModelText) {
    return { text: rawModelText, parts }
  }
  const textPartCount = parts.reduce((count, part) => count + (part.type === 'text' ? 1 : 0), 0)
  if (textPartCount <= 1) {
    const formatted = formatAssistantText(rawModelText)
    if (formatted === rawModelText) return { text: rawModelText, parts }
    const nextParts = formatted.length > 0
      ? parts.map((part) => (part.type === 'text' ? Object.freeze({ type: 'text' as const, text: formatted }) : part))
      : parts.filter((part) => part.type !== 'text')
    return { text: formatted, parts: Object.freeze(nextParts) }
  }
  let changed = false
  const nextParts: HarnessAssistantPart[] = []
  const textSegments: string[] = []
  for (const part of parts) {
    if (part.type !== 'text') {
      nextParts.push(part)
      continue
    }
    const nextText = formatAssistantText(part.text)
    if (nextText !== part.text) changed = true
    textSegments.push(nextText)
    if (nextText.length > 0) {
      nextParts.push(nextText === part.text ? part : Object.freeze({ type: 'text' as const, text: nextText }))
    } else {
      changed = true
    }
  }
  if (!changed) return { text: rawModelText, parts }
  return { text: textSegments.join(''), parts: Object.freeze(nextParts) }
}

function appendModelMetadataObservation(
  observations: JsonObject[],
  observation: JsonObject,
  config: Readonly<HarnessCoreConfig['transcript']>,
  serializedCharacters: number,
): number {
  if (config.maxModelMetadataEvents !== null && observations.length >= config.maxModelMetadataEvents) {
    throw new HarnessModelProtocolError(
      'model_metadata_limit_exceeded',
      `Model metadata exceeded ${config.maxModelMetadataEvents} observations.`,
    )
  }
  const nextCharacters = config.maxModelMetadataCharacters === null
    ? serializedCharacters
    : serializedCharacters + (observations.length === 0 ? 0 : 1) + serializeCanonicalJson(observation).length
  if (config.maxModelMetadataCharacters !== null && nextCharacters > config.maxModelMetadataCharacters) {
    throw new HarnessModelProtocolError(
      'model_metadata_limit_exceeded',
      `Model metadata exceeded ${config.maxModelMetadataCharacters} durable characters.`,
    )
  }
  observations.push(observation)
  return nextCharacters
}

function mergeAssistantMetadata(
  metadata: JsonObject | undefined,
  incomplete: boolean,
): JsonObject | undefined {
  if (!incomplete) return metadata
  return Object.freeze({
    ...(metadata ?? {}),
    incomplete: true,
  })
}

function decodeLoadedSession(
  sessionId: string,
  value: HarnessSessionSnapshot,
): HarnessSessionSnapshot {
  const snapshot = decodeHarnessSessionSnapshotBoundary(value)
  if (snapshot.id !== sessionId) {
    throw new TypeError(
      `Harness storage returned session ${JSON.stringify(snapshot.id)} for ${JSON.stringify(sessionId)}.`,
    )
  }
  return snapshot
}

export class HarnessCoreRuntime implements HarnessCore {
  readonly runtimeId: string
  readonly config: Readonly<HarnessCoreConfig>
  readonly storage: HarnessStorage
  readonly inputTokenEstimator: Readonly<HarnessInputTokenEstimator>
  readonly planningInputTokenEstimator: Readonly<HarnessInputTokenEstimator>

  private readonly model: HarnessModel
  private readonly supportsFinalOutputJsonSchema: boolean
  private readonly compactor: HarnessCompactor | null
  private readonly staticTools: readonly HarnessTool[]
  private readonly resolveTools: HarnessToolResolver | undefined
  private readonly services: Readonly<HarnessRuntimeServices>
  private readonly activeTurns = new Map<string, AbortController>()
  // Recently committed tool results can be published as owned values while they are
  // still resident. A terminal notification must never fetch a cold transcript body.
  private readonly residentToolResults = new WeakMap<HarnessMessage, WeakRef<HarnessMessage>>()
  private readonly sessionAdmissions = new Set<string>()

  constructor(options: Readonly<CreateHarnessCoreOptions>) {
    if (!options?.model || typeof options.model.stream !== 'function') {
      throw new TypeError('Harness Core requires a model with a stream function.')
    }
    if (options.tools !== undefined && options.resolveTools !== undefined) {
      throw new TypeError('Configure either tools or resolveTools, not both.')
    }
    this.model = options.model
    this.supportsFinalOutputJsonSchema = options.model.capabilities
      ?.finalOutputJsonSchema === true
    this.storage = options.storage ?? createInMemoryHarnessStorage()
    this.staticTools = Object.freeze([...(options.tools ?? [])])
    this.resolveTools = options.resolveTools
    this.config = resolveHarnessConfig(options.config)
    this.inputTokenEstimator = snapshotHarnessInputTokenEstimator(
      options.inputTokenEstimator,
    )
    this.planningInputTokenEstimator = options.planningInputTokenEstimator === undefined
      ? this.inputTokenEstimator
      : snapshotHarnessInputTokenEstimator(options.planningInputTokenEstimator)
    this.compactor = options.compactor === undefined
      ? createModelHarnessCompactor(options.model, {
          modelTimeoutMs: this.config.timeout.modelMs,
          streamCleanupMs: this.config.timeout.streamCleanupMs,
        })
      : options.compactor
    this.services = Object.freeze({
      ...DEFAULT_HARNESS_RUNTIME_SERVICES,
      ...options.runtimeServices,
    })
    if (typeof this.services.now !== 'function'
        || typeof this.services.createId !== 'function'
        || typeof this.services.sleep !== 'function') {
      throw new TypeError('runtimeServices must provide callable now, createId, and sleep functions.')
    }
    this.runtimeId = requireIdentifier(
      options.runtimeId ?? this.services.createId('runtime'),
      'runtimeId',
    )
  }

  runTurn(input: Readonly<HarnessTurnInput>): AsyncIterable<HarnessEvent> {
    return this.executeTurn(input)
  }

  async compactSession(
    untrustedInput: Readonly<HarnessSessionCompactionInput>,
    beforeCommit?: Parameters<HarnessCore['compactSession']>[1],
  ): Promise<HarnessSessionCompactionResult> {
    const input = normalizeSessionCompactionInput(untrustedInput)
    if (beforeCommit !== undefined && typeof beforeCommit !== 'function') {
      throw new TypeError('beforeCommit must be callable.')
    }
    if (this.sessionAdmissions.has(input.sessionId)) {
      throw new HarnessSessionBusyError(input.sessionId)
    }
    this.sessionAdmissions.add(input.sessionId)
    let linked: ReturnType<typeof createLinkedAbortController> | undefined
    try {
      linked = createLinkedAbortController([input.signal])
      const signal = linked.controller.signal
      throwIfAborted(signal)
      const session = await this.loadSessionForTurn(input.sessionId)
      throwIfAborted(signal)
      if (!session) throw new HarnessSessionNotFoundError(input.sessionId)
      if (session.turns.some((turn) => turn.status === 'running')) {
        throw new HarnessSessionBusyError(input.sessionId)
      }
      const definitions = input.tools ?? toolDefinitions(createTimedTools(
        this.staticTools,
        signal,
        this.config,
      ))
      const planned = await planHarnessContextCompaction({
        session,
        settings: input,
        mode: 'manual',
        context: input.context,
        definitions,
        compactor: this.compactor,
        config: this.config,
        inputTokenEstimator: this.inputTokenEstimator,
        planningInputTokenEstimator: this.planningInputTokenEstimator,
        signal,
        createId: () => this.services.createId('compaction'),
        now: this.services.now,
      })
      throwIfAborted(signal)
      if (!planned.checkpoint) {
        return Object.freeze({ status: 'unchanged', session })
      }
      const checkpoint = planned.checkpoint
      if (beforeCommit) {
        const decision = await beforeCommit(checkpoint, session)
        throwIfAborted(signal)
        if (decision === 'retain') return Object.freeze({ status: 'unchanged', session })
        if (decision !== 'commit') throw new TypeError('Invalid checkpoint commit decision.')
      }
      const next = await this.saveRevision(session, {
        contextCheckpoints: Object.freeze([...session.contextCheckpoints, checkpoint]),
      })
      return Object.freeze({
        status: 'compacted',
        session: next,
        checkpoint,
      })
    } finally {
      linked?.dispose()
      this.sessionAdmissions.delete(input.sessionId)
    }
  }

  async importSession(
    untrustedInput: Readonly<HarnessSessionImportInput>,
  ): Promise<HarnessSessionSnapshot> {
    const input = normalizeSessionImportInput(untrustedInput)
    const { snapshot } = input
    if (snapshot.revision !== 0) {
      throw new TypeError('Imported Harness session snapshot revision must be zero.')
    }
    if (snapshot.turns.some((turn) => turn.status === 'running')) {
      throw new TypeError('Imported Harness session snapshot cannot contain a running turn.')
    }
    if (this.sessionAdmissions.has(snapshot.id)) {
      throw new HarnessSessionBusyError(snapshot.id)
    }
    this.sessionAdmissions.add(snapshot.id)
    let linked: ReturnType<typeof createLinkedAbortController> | undefined
    try {
      linked = createLinkedAbortController([input.signal])
      const signal = linked.controller.signal
      throwIfAborted(signal)
      if (typeof this.storage.importSession !== 'function') {
        throw new HarnessStorageImportUnsupportedError(
          snapshot.id,
          input.expectedSource.kind,
        )
      }
      try {
        await this.storage.importSession(Object.freeze({
          snapshot,
          expectedSource: input.expectedSource,
          signal,
        }))
      } catch (error) {
        if (
          error instanceof HarnessSessionImportConflictError
          || error instanceof HarnessStorageImportUnsupportedError
        ) throw error
        if (isCancellation(error, signal)) throw new HarnessAbortError()
        throw error instanceof HarnessStorageWriteError
          ? error
          : new HarnessStorageWriteError(error)
      }
      return snapshot
    } finally {
      linked?.dispose()
      this.sessionAdmissions.delete(snapshot.id)
    }
  }

  async getSession(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    const id = requireIdentifier(sessionId, 'sessionId')
    const snapshot = await this.storage.load(id)
    return snapshot === null ? null : decodeLoadedSession(id, snapshot)
  }

  async listSessions(): Promise<readonly HarnessSessionSnapshot[]> {
    return decodeHarnessSessionSnapshotList(await this.storage.list())
  }

  async deleteSession(sessionId: string): Promise<void> {
    const id = requireIdentifier(sessionId, 'sessionId')
    if (this.sessionAdmissions.has(id)) throw new HarnessSessionBusyError(id)
    this.sessionAdmissions.add(id)
    try {
      const session = await this.getSession(id)
      if (!session) return
      if (session.turns.some((turn) => turn.status === 'running')) {
        throw new HarnessSessionBusyError(id)
      }
      try {
        await this.storage.delete(id, session.revision)
      } catch (error) {
        throw error instanceof HarnessStorageWriteError
          ? error
          : new HarnessStorageWriteError(error)
      }
    } finally {
      this.sessionAdmissions.delete(id)
    }
  }

  async recoverSession(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    const id = requireIdentifier(sessionId, 'sessionId')
    if (this.sessionAdmissions.has(id)) throw new HarnessSessionBusyError(id)
    this.sessionAdmissions.add(id)
    try {
      const session = await this.getSession(id)
      return session ? this.recoverInterruptedSession(session, true) : null
    } finally {
      this.sessionAdmissions.delete(id)
    }
  }

  cancelTurn(sessionId: string): boolean {
    const active = this.activeTurns.get(sessionId)
    if (!active) return false
    active.abort(new HarnessAbortError())
    return true
  }

  private async loadSessionForTurn(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    const snapshot = await (this.storage.loadForTurn?.(sessionId) ?? this.storage.load(sessionId))
    return snapshot === null ? null : decodeLoadedSession(sessionId, snapshot)
  }

  private async saveRevision(
    session: HarnessSessionSnapshot,
    patch: Partial<HarnessSessionSnapshot>,
    preparePublication?: (snapshot: HarnessSessionSnapshot) => HarnessSessionSnapshot,
  ): Promise<HarnessSessionSnapshot> {
    const next = decodeHarnessSessionSnapshotRevision({
      ...session,
      ...patch,
      revision: session.revision + 1,
      updatedAt: this.services.now(),
    }, session)
    // Resolve a public projection before committing so a failed exact read
    // cannot turn an already persisted terminal status into another write.
    const published = preparePublication?.(next)
    const committed = this.persistRevision(next, session.revision)
    if (!published || published === next) return committed
    await committed
    return published
  }

  private async persistRevision(
    next: HarnessSessionSnapshot,
    expectedRevision: number,
  ): Promise<HarnessSessionSnapshot> {
    try {
      await this.storage.save(next, expectedRevision)
    } catch (error) {
      throw error instanceof HarnessStorageWriteError
        ? error
        : new HarnessStorageWriteError(error)
    }
    return next
  }

  private async recoverInterruptedSession(
    session: HarnessSessionSnapshot,
    force = false,
    externallyReservedMessageIds: ReadonlySet<string> = new Set(),
  ): Promise<HarnessSessionSnapshot> {
    const runningTurns = session.turns.filter((turn) => turn.status === 'running')
    if (runningTurns.length === 0) return session
    if (!force && runningTurns.some((turn) => turn.runtimeId !== this.runtimeId)) {
      throw new HarnessSessionBusyError(session.id)
    }

    const next = planHarnessInterruptedSessionRecovery(session, this.services, externallyReservedMessageIds)
    return this.persistRevision(next, session.revision)
  }

  private async startTurn(
    input: Readonly<HarnessTurnInput>,
  ): Promise<Readonly<{
    session: HarnessSessionSnapshot
    turn: HarnessTurnSnapshot
    inputMessage: HarnessMessage
    assistantMessageId?: string
  }>> {
    if (this.config.transcript.maxAssistantMetadataCharacters !== null
        && input.assistantMetadata !== undefined
        && serializeCanonicalJson(input.assistantMetadata).length
          > this.config.transcript.maxAssistantMetadataCharacters) {
      throw new RangeError(
        `assistantMetadata exceeds ${this.config.transcript.maxAssistantMetadataCharacters} durable characters.`,
      )
    }
    const now = this.services.now()
    let existing = await this.loadSessionForTurn(input.sessionId)
    if (input.historyBoundary && input.historyBoundary.expectedRevision !== (existing?.revision ?? null)) {
      throw new HarnessStorageConflictError(input.sessionId)
    }
    const retrySource = input.retryOf === undefined ? undefined : existing?.turns.at(-1)
    if (input.retryOf !== undefined && (
      !retrySource || retrySource.samplingCheckpoint?.requestId !== input.retryOf
      || !(
        (retrySource.status === 'completed' && retrySource.outcome?.retryable === true)
        || (retrySource.status === 'failed' && retrySource.error?.retryable === true)
      )
      || existing?.messages.at(-1)?.id !== (retrySource.outputMessageIds.at(-1) ?? retrySource.inputMessageId)
    )) {
      throw new TypeError('retryOf must identify the current retryable failed sampling.')
    }
    const retryMessage = retrySource === undefined ? undefined
      : existing!.messages.find((message) => message.id === retrySource.inputMessageId)!
    const continuationSource = input.continueFromTurnId === undefined ? undefined : existing?.turns.at(-1)
    if (input.continueFromTurnId !== undefined && (
      !continuationSource || continuationSource.id !== input.continueFromTurnId
      || continuationSource.status === 'running'
      || (!input.allowInterruptedContinuation && (continuationSource.status !== 'completed' || continuationSource.outcome !== undefined))
      || existing?.messages.at(-1)?.id !== continuationSource.outputMessageIds.at(-1)
      || (input.inputMessageId !== undefined && input.inputMessageId !== continuationSource.inputMessageId)
    )) {
      throw new TypeError('continueFromTurnId must identify the latest successfully completed turn.')
    }
    const continuationMessage = continuationSource === undefined ? undefined
      : existing!.messages.find((message) => message.id === continuationSource.inputMessageId)
    if (continuationSource !== undefined && (
      !continuationMessage || continuationMessage.role !== 'user'
      || serializeCanonicalJson(continuationMessage.content as unknown as JsonValue)
        !== serializeCanonicalJson(input.message as unknown as JsonValue)
    )) {
      throw new TypeError('A runtime continuation must preserve the original user input.')
    }
    if (retryMessage !== undefined && serializeCanonicalJson(retryMessage.content as unknown as JsonValue)
        !== serializeCanonicalJson(input.message as unknown as JsonValue)) {
      throw new TypeError('A sampling retry must preserve the original user input.')
    }
    const identity = reserveTurnIdentity(input, existing, this.services)
    if (existing) {
      existing = await this.recoverInterruptedSession(
        existing,
        false,
        new Set([
          identity.inputMessageId,
          ...(identity.assistantMessageId === undefined
            ? [] : [identity.assistantMessageId]),
        ]),
      )
    }
    const inputMessage = retryMessage ?? continuationMessage ?? (input.reuseInputMessage === true
      ? requireReusableInputMessage(input, existing, identity.inputMessageId)
      : Object.freeze({
          id: identity.inputMessageId,
          role: 'user' as const,
          content: cloneContent(input.message, 'message'),
          createdAt: now,
          ...(() => {
            const metadata = cloneMetadata(input.metadata, 'metadata')
            return metadata === undefined ? {} : { metadata }
          })(),
        }))
    const modelId = input.modelId ?? existing?.modelId
    const turn = Object.freeze({
      id: identity.turnId,
      status: 'running' as const,
      startedAt: now,
      inputMessageId: inputMessage.id,
      ...(identity.assistantMessageId === undefined
        ? {} : { assistantMessageId: identity.assistantMessageId }),
      ...(input.assistantMetadata === undefined
        ? {} : { assistantMetadata: input.assistantMetadata }),
      outputMessageIds: Object.freeze([]) as readonly string[],
      ...(input.retryOf === undefined ? {} : { retryOf: input.retryOf }),
      ...(input.continueFromTurnId === undefined ? {} : { continuationOf: input.continueFromTurnId }),
      runtimeId: this.runtimeId,
      ...(modelId === undefined ? {} : { modelId }),
    })
    const systemPrompt = input.systemPrompt ?? existing?.systemPrompt
    const systemPromptCachePrefixLength = input.systemPrompt === undefined
      ? existing?.systemPromptCachePrefixLength : input.systemPromptCachePrefixLength
    const appendsUserMessage = input.reuseInputMessage !== true && retrySource === undefined && continuationSource === undefined
    let contextCheckpoints = existing?.contextCheckpoints ?? Object.freeze([])
    if (input.historyBoundary?.mode === 'restart' && existing?.messages.length) {
      contextCheckpoints = Object.freeze([...contextCheckpoints, {
        id: this.services.createId('compaction'), createdAt: now, sourceMessageCount: existing.messages.length,
        sourceMessageIds: existing.messages.map(message => message.id), summary: [],
        estimatedTokensBefore: 0, estimatedTokensAfter: 0, metadata: { historyBoundary: identity.turnId },
      }])
    }
    const nextMetadata = input.reuseInputMessage && input.reusedInputText
      ? retainReusedInputText(existing?.metadata, inputMessage.id, input.reusedInputText)
      : existing?.metadata
    const proposed = {
      schemaVersion: HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
      id: input.sessionId,
      revision: existing === null ? 0 : existing.revision + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(modelId === undefined ? {} : { modelId }),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      ...(systemPromptCachePrefixLength === undefined ? {} : { systemPromptCachePrefixLength }),
      messages: appendsUserMessage ? Object.freeze([...(existing?.messages ?? []), inputMessage]) : existing!.messages,
      turns: Object.freeze([...(existing?.turns ?? []), turn]),
      contextCheckpoints,
      ...(nextMetadata === undefined ? {} : { metadata: nextMetadata }),
    } satisfies HarnessSessionSnapshot
    const snapshot = existing
      ? decodeHarnessSessionSnapshotRevision(proposed, existing)
      : decodeHarnessSessionSnapshotBoundary(proposed)
    try {
      await this.storage.save(snapshot, existing?.revision ?? null)
    } catch (error) {
      throw error instanceof HarnessStorageWriteError
        ? error
        : new HarnessStorageWriteError(error)
    }
    return Object.freeze({
      session: snapshot,
      turn,
      inputMessage,
      ...(identity.assistantMessageId === undefined
        ? {} : { assistantMessageId: identity.assistantMessageId }),
    })
  }

  private async appendTurnMessages(
    session: HarnessSessionSnapshot,
    turnId: string,
    messages: readonly HarnessMessage[],
    pendingAssistant?: HarnessMessage,
    completeForPublication?: (snapshot: HarnessSessionSnapshot) => HarnessSessionSnapshot,
  ): Promise<HarnessSessionSnapshot> {
    if (!pendingAssistant && !completeForPublication && messages.length === 1
        && (messages[0]!.role === 'tool' || readHarnessNestedToolSource(messages[0]!))) {
      const next = appendVerifiedToolSettlement(session, turnId, messages[0]!, () => this.services.now())
      if (next) return this.persistRevision(next, session.revision)
    }
    const ids = messages.filter((message) => message.role !== 'user').map((message) => message.id)
    const steeringIds = messages.filter((message) => message.role === 'user').map((message) => message.id)
    return this.saveRevision(session, {
      messages: Object.freeze([...session.messages, ...messages]),
      turns: replaceTurn(session.turns, turnId, (turn) => {
        const { pendingAssistant: _pendingAssistant, ...settledTurn } = turn
        return Object.freeze({
          ...settledTurn,
          ...(completeForPublication ? { status: 'completed' as const, completedAt: this.services.now() } : {}),
          ...(pendingAssistant ? { pendingAssistant } : {}),
          outputMessageIds: Object.freeze([...turn.outputMessageIds, ...ids]),
          ...(steeringIds.length ? {
            steeringMessageIds: Object.freeze([...(turn.steeringMessageIds ?? []), ...steeringIds]),
          } : {}),
        })
      }),
    }, completeForPublication)
  }

  private async terminalizeTurn(
    session: HarnessSessionSnapshot,
    turnId: string,
    status: 'completed' | 'failed' | 'cancelled',
    error?: Readonly<{ code?: string; message: string; retryable?: boolean }>,
    outcome?: Readonly<HarnessIncompleteOutcome>,
    preparePublication?: (snapshot: HarnessSessionSnapshot) => HarnessSessionSnapshot,
  ): Promise<HarnessSessionSnapshot> {
    return this.saveRevision(session, {
      turns: replaceTurn(session.turns, turnId, (turn) => Object.freeze({
        ...turn,
        status,
        completedAt: this.services.now(),
        ...(error === undefined ? {} : { error: Object.freeze(error) }),
        ...(outcome === undefined ? {} : { outcome }),
      })),
    }, preparePublication)
  }

  private async appendInterruptedModelOutput(
    session: HarnessSessionSnapshot,
    turnId: string,
    output: Readonly<{
      id: string
      text: string
      reasoning: string
      assistantParts: readonly HarnessAssistantPart[]
      providerActivities?: readonly HarnessProviderActivity[]
      outcome?: Readonly<HarnessIncompleteOutcome>
      modelVisibility?: 'history_only'
      providerContinuation?: Readonly<HarnessProviderContinuation>
      finalOutput?: Readonly<HarnessFinalOutput>
      calls: readonly HarnessToolCall[]
      modelMetadata: readonly JsonObject[]
    }>,
    assistantMetadata: JsonObject | undefined,
    createMessageId: () => string,
  ): Promise<HarnessSessionSnapshot> {
    const metadata = mergeAssistantMetadata(assistantMetadata, true)
    const messages = buildInterruptedModelMessages({
      ...output,
      ...(metadata === undefined ? {} : { metadata }),
    }, {
      now: this.services.now,
      createMessageId,
    })
    return this.appendTurnMessages(session, turnId, messages)
  }

  private async compactIfNeeded(
    session: HarnessSessionSnapshot,
    input: Readonly<HarnessTurnInput>,
    context: readonly HarnessExternalContext[],
    definitions: readonly HarnessToolDefinition[],
    signal: AbortSignal,
    mode: HarnessContextCompactionMode = 'automatic',
    automaticTriggerEstimate?: number,
    projectionLease?: DeferredProjectionLease,
    measuredInput?: MeasuredInput,
  ): Promise<CompactionOutcome> {
    const automatic = mode === 'automatic'
    if (automatic && input.automaticTokenCompaction === false) return { session }
    const project = () => projectModelMessages(session, this.config)
    const projected = projectionLease?.project(session, project) ?? project()
    context = projectTurnContext(input, context, projected, session)
    automaticTriggerEstimate ??= estimateCalibratedInput(
      measuredInput, session, projected, context, definitions, this.config, this.planningInputTokenEstimator,
    )
    // Only the pressure check uses the calibrated size. A compaction must
    // compare its before and after projections with the same local estimator.
    const estimatedBefore = automatic && automaticTriggerEstimate === undefined
      ? estimateModelContextTokens(projected, context, session.systemPrompt, definitions,
          this.config, this.planningInputTokenEstimator, input.finalOutput)
      : undefined
    let planned
    try {
      planned = await planHarnessContextCompaction({
        session,
        settings: input,
        mode,
        ...(estimatedBefore === undefined ? {} : { estimatedBefore }),
        ...(automaticTriggerEstimate === undefined ? {} : { automaticTriggerEstimate }),
        context,
        definitions,
        compactor: this.compactor,
        config: this.config,
        inputTokenEstimator: this.inputTokenEstimator,
        planningInputTokenEstimator: this.planningInputTokenEstimator,
        signal,
        createId: () => this.services.createId('compaction'),
        now: this.services.now,
      })
    } catch (error) {
      if (!automatic || isCancellation(error, signal)) throw error
      return Object.freeze({ session })
    }
    const checkpoint = planned.checkpoint
    if (!checkpoint) return Object.freeze({ session })
    const next = await this.saveRevision(session, {
      contextCheckpoints: Object.freeze([...session.contextCheckpoints, checkpoint]),
    })
    return Object.freeze({ session: next, checkpoint })
  }

  private async *executeTurn(
    untrustedInput: Readonly<HarnessTurnInput>,
  ): AsyncGenerator<HarnessEvent> {
    const input = normalizeTurnInput(untrustedInput)
    if (input.finalOutput !== undefined && !this.supportsFinalOutputJsonSchema) {
      throw new HarnessModelProtocolError(
        'final_output_json_schema_unsupported',
        'The selected model did not declare final-output JSON-schema support.',
      )
    }
    if (this.sessionAdmissions.has(input.sessionId)) {
      throw new HarnessSessionBusyError(input.sessionId)
    }
    let context = input.context

    const internalController = new AbortController()
    this.sessionAdmissions.add(input.sessionId)
    this.activeTurns.set(input.sessionId, internalController)
    const linked = createLinkedAbortController([input.signal, internalController.signal])
    const signal = linked.controller.signal
    const projectedHistory = new DeferredProjectionLease()
    let admissionReleased = false
    const releaseAdmission = () => {
      if (admissionReleased) return
      admissionReleased = true
      projectedHistory.clear()
      unsubscribeSteering?.()
      linked.dispose()
      this.activeTurns.delete(input.sessionId)
      this.sessionAdmissions.delete(input.sessionId)
      if (turn) this.model.releaseTurn?.(input.sessionId, turn.id)
    }
    const pendingTools = new PendingTools()
    let commands: ReturnType<ReturnType<typeof createHarnessToolLoop>['openCommandStream']>
    let unsubscribeSteering: (() => void) | undefined
    let sequence = 0
    let session: HarnessSessionSnapshot | undefined
    let turn: HarnessTurnSnapshot | undefined
    let terminal = false
    let catchThrew = false
    let storageWriteFailed = false
    // A first filtered prefix is durable on the running turn. Its final visibility
    // is decided by the next sample before either message enters append-only history.
    let retainedFilterPrefix: HarnessMessage | undefined
    let uncommittedText = ''
    let uncommittedReasoning = ''
    let uncommittedAssistantParts: HarnessAssistantPart[] = []
    let uncommittedProviderActivities: readonly HarnessProviderActivity[] = Object.freeze([])
    let uncommittedProviderContinuation: Readonly<HarnessProviderContinuation> | undefined
    let uncommittedFinalOutput: Readonly<HarnessFinalOutput> | undefined
    let uncommittedModelMetadata: readonly JsonObject[] = Object.freeze([])
    let uncommittedToolCalls: readonly HarnessToolCall[] = Object.freeze([])
    let samplingUncommitted = false
    let providerOverflowRecoveryUsed = false
    let contentFilterRecoveriesUsed = 0
    let truncatedToolCallRecoveriesUsed = 0
    let sampledWithPendingPrefix = false
    let failedSampling: Readonly<{ error: unknown; attemptProjectionEmitted: boolean }> | undefined
    let requiresNoToolAssistantOutcome = this.resolveTools === undefined
      && this.staticTools.length === 0
    let terminalAssistantMessageId: string | undefined
    let terminalAssistantMessageIdUsed = false
    const occupiedTurnMessageIds = new Set<string>()
    const projectTerminalSession = (snapshot: HarnessSessionSnapshot): HarnessSessionSnapshot => {
      let messages: HarnessMessage[] | undefined
      snapshot.messages.forEach((message, index) => {
        const resident = this.residentToolResults.get(message)?.deref()
        if (!resident) return
        messages ??= [...snapshot.messages]
        messages[index] = resident
      })
      return messages ? decodeHarnessDeferredSessionSnapshot({ ...snapshot, messages }, snapshot) : snapshot
    }
    const allocateGeneratedMessageId = (): string => reserveIdentity(
      undefined,
      'message',
      'messageId',
      occupiedTurnMessageIds,
      this.services,
    )
    const reserveAssistantMessageId = (terminalOutcome: boolean): Readonly<{
      id: string
      commit: () => void
    }> => {
      if (terminalOutcome
          && terminalAssistantMessageId !== undefined
          && !terminalAssistantMessageIdUsed) {
        const reserved = terminalAssistantMessageId
        return Object.freeze({
          id: reserved,
          commit: () => { terminalAssistantMessageIdUsed = true },
        })
      }
      return Object.freeze({
        id: allocateGeneratedMessageId(),
        commit: () => {},
      })
    }
    const base = () => ({
      sequence: ++sequence,
      sessionId: input.sessionId,
      turnId: turn!.id,
      timestamp: this.services.now(),
    })
    const persist = async <T>(write: () => Promise<T>): Promise<T> => {
      try {
        return await write()
      } catch (error) {
        if (error instanceof HarnessStorageWriteError) storageWriteFailed = true
        throw error
      }
    }
    const pendingInputReceipts: { inputMessage: HarnessMessage; claimed: boolean }[] = []
    let settlementRevision = 0
    const appendDuringSampling = (messages: readonly HarnessMessage[]) => this.appendTurnMessages(
      session!, turn!.id, messages, session!.turns.at(-1)?.pendingAssistant ?? retainedFilterPrefix,
    )
    const uncommittedSteering = new Map<string, HarnessSteeringInput>()
    const queueInputReceipts = (messages: readonly HarnessMessage[]) => {
      for (const inputMessage of messages) {
        const claimed = uncommittedSteering.delete(inputMessage.id)
        pendingInputReceipts.push({ inputMessage, claimed })
      }
    }
    // Rejected or deliberately unsent inputs belong at the next ordinary
    // boundary, after any outstanding tool batch.
    const boundarySteering = new Map<string, HarnessSteeringInput>()
    const receiveSteering = async (provided?: readonly HarnessSteeringInput[]): Promise<readonly HarnessMessage[]> => {
      if (!provided && !input.receiveSteering) return []
      if (!provided) throwIfAborted(signal)
      const received = provided ?? await input.receiveSteering!({
        sessionId: input.sessionId, turnId: turn!.id, session: session!, signal,
      })
      pendingTools.inputPresented()
      if (!provided) throwIfAborted(signal)
      if (!Array.isArray(received)) throw new TypeError('receiveSteering must return an array.')
      let entries = received
      if (!provided && boundarySteering.size) {
        entries = [...boundarySteering.values(), ...received.filter(entry => !boundarySteering.has(entry.id))]
        boundarySteering.clear()
      }
      const messages: HarnessMessage[] = []
      for (const entry of entries) {
        const id = requireIdentifier(entry.id, 'steering.id')
        const normalized = normalizeTurnInput({
          sessionId: input.sessionId, message: entry.message,
          ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }),
          ...(entry.context === undefined ? {} : { context: entry.context }),
        })
        const existing = session!.messages.find((message) => message.id === id)
        if (existing && session!.turns.find((candidate) => candidate.id === turn!.id)?.steeringMessageIds?.includes(id)
            && serializeCanonicalJson(existing.content as unknown as JsonValue) === serializeCanonicalJson(normalized.message as unknown as JsonValue)
            && serializeCanonicalJson(existing.metadata ?? {}) === serializeCanonicalJson(normalized.metadata ?? {})) continue
        if (occupiedTurnMessageIds.has(id)) throw new TypeError('steering.id is already occupied.')
        occupiedTurnMessageIds.add(id)
        messages.push(Object.freeze({
          id, role: 'user', content: normalized.message, createdAt: this.services.now(),
          ...(normalized.metadata === undefined ? {} : { metadata: normalized.metadata }),
        }))
        context = Object.freeze([...context, ...normalized.context])
      }
      return Object.freeze(messages)
    }
    const retainNativeInputs = async (): Promise<readonly HarnessMessage[]> => {
      if (!uncommittedSteering.size) return []
      const messages = await receiveSteering([...uncommittedSteering.values()])
      session = await persist(() => appendDuringSampling(messages))
      uncommittedSteering.clear()
      return messages
    }
    const commitToolEvent = async (event: PendingToolEvent): Promise<HarnessEvent> => {
      if (event.type === 'tool_progress') return Object.freeze({ ...base(), ...event })
      if (event.type === 'tools_waiting') { pendingTools.acknowledge(event); return Object.freeze({ ...base(), ...event }) }
      if (event.type === 'assistant_message') {
        if (typeof event.text !== 'string' || !event.text.trim()) throw new TypeError('An async message must contain text.')
        const message: HarnessMessage = Object.freeze({
          id: allocateGeneratedMessageId(), role: 'assistant', content: [{ type: 'text' as const, text: event.text }],
          createdAt: this.services.now(), delivery: 'async', modelVisibility: 'history_only',
        })
        try { session = await persist(() => appendDuringSampling([message])) }
        catch (error) { internalController.abort(error); pendingTools.acknowledge(event, error); pendingTools.abandon(error); throw error }
        pendingTools.acknowledge(event)
        return Object.freeze({ ...base(), type: 'assistant_message', message })
      }
      const nested = event.parentCallId === undefined ? undefined : { parentCallId: event.parentCallId, modelTurn: event.modelTurn }
      const result = event.type === 'tool_result'
        ? (Object.isFrozen(event.result) ? event.result : normalizeToolResult(event.result))
        : undefined
      const message: HarnessMessage = {
        id: allocateGeneratedMessageId(), createdAt: this.services.now(),
        role: result ? 'tool' : 'assistant', content: result?.content ?? [],
        ...(nested ? { modelVisibility: 'history_only' as const } : {}),
        ...(result ? { toolResult: { callId: event.call.id, toolName: event.call.name, status: result.status, isError: result.status !== 'completed' } } : { toolCalls: [event.call] }),
        metadata: { ...result?.metadata, ...(nested ? { [HARNESS_NESTED_TOOL_METADATA_KEY]: nested } : {}),
          ...(event.type === 'tool_result' ? { handlerStarted: event.executed, ...(!event.executed ? { executed: false, targetStarted: false } : {}) } : {}),
          ...(result?.retryable === undefined ? {} : { retryable: result.retryable }) },
      }
      try { session = await persist(() => appendDuringSampling([message])) }
      catch (error) { internalController.abort(error); pendingTools.acknowledge(event, error); pendingTools.abandon(error); throw error }
      if (event.type === 'tool_result' && event.executed && nested === undefined && result?.status === 'completed') {
        // The event still carries the original result. A storage optimization
        // after commit must never turn its success into another execution.
        try {
          const compacted = this.storage.deferPersistedToolResult?.(session, message.id)
          if (compacted && compacted !== session) {
            this.residentToolResults.set(compacted.messages.at(-1)!, new WeakRef(session.messages.at(-1)!))
            session = compacted
          }
        }
        catch { /* Keep the committed snapshot when the optimization declines. */ }
      }
      pendingTools.acknowledge(event)
      if (event.type === 'tool_result' && event.parentCallId === undefined) {
        settlementRevision++
        truncatedToolCallRecoveriesUsed = 0
        contentFilterRecoveriesUsed = 0
        providerOverflowRecoveryUsed = false
      }
      return Object.freeze({ ...base(), type: event.type, call: event.call,
        ...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
        ...(result ? { result } : {}), modelTurn: event.modelTurn }) as HarnessEvent
    }
    const drainPendingTools = async (): Promise<HarnessEvent[]> => {
      const events: HarnessEvent[] = []
      while (pendingTools.running || pendingTools.hasReady) {
        const event = pendingTools.shift()
        if (event) events.push(await commitToolEvent(event))
        // Cleanup must wait for actual settlement, including process-exit I/O.
        // An already-aborted turn signal would create a microtask spin here.
        else await pendingTools.wait()
      }
      return events
    }
    let terminalAssistantMetadataResolved = false
    let terminalAssistantMetadata = input.assistantMetadata
    let terminalAssistantMetadataFailure: Readonly<{
      error: unknown
      diagnostic: Readonly<{ code: string; message: string }>
    }> | undefined
    const resolveTerminalAssistantMetadata = (): JsonObject | undefined => {
      if (terminalAssistantMetadataResolved) return terminalAssistantMetadata
      // Resolve once, retaining the validated baseline until the overlay is
      // ready. A metadata failure must not consume an identity or prevent an
      // already interrupted turn from saving its visible output.
      terminalAssistantMetadataResolved = true
      try {
        const overlay = cloneMetadata(
          input.resolveTerminalAssistantMetadata?.(),
          'resolveTerminalAssistantMetadata result',
        )
        if (overlay === undefined) return terminalAssistantMetadata
        const merged = cloneMetadata({
          ...(terminalAssistantMetadata ?? {}),
          ...overlay,
        }, 'terminal assistant metadata')
        if (this.config.transcript.maxAssistantMetadataCharacters !== null
            && serializeCanonicalJson(merged!).length
            > this.config.transcript.maxAssistantMetadataCharacters) {
          throw new RangeError(
            `terminal assistant metadata exceeds ${this.config.transcript.maxAssistantMetadataCharacters} durable characters.`,
          )
        }
        terminalAssistantMetadata = merged
        return terminalAssistantMetadata
      } catch (error) {
        terminalAssistantMetadataFailure = Object.freeze({
          error,
          diagnostic: Object.freeze({
            code: 'terminal_assistant_metadata_failed',
            message: errorMessage(error),
          }),
        })
        throw error
      }
    }
    const persistInterruptedOutputIfNeeded = async (outcome?: Readonly<HarnessIncompleteOutcome>, beforeSteering = false): Promise<void> => {
      if (retainedFilterPrefix) {
        const prefix = retainedFilterPrefix
        const pending = session!.turns.at(-1)?.pendingAssistant
        // Keep newly observed remote activity durable while settling the prefix.
        const remainder = pending && pending.id !== prefix.id ? { ...pending,
          content: uncommittedText ? [{ type: 'text' as const, text: uncommittedText }] : [],
          reasoning: uncommittedReasoning,
          assistantParts: pending.assistantParts?.slice(prefix.assistantParts?.length ?? 0) ?? [],
          providerActivities: uncommittedProviderActivities,
        } : undefined
        session = await persist(() => this.appendTurnMessages(session!, turn!.id, [prefix], remainder))
        retainedFilterPrefix = undefined
      }
      const observedActivities = new Map<string, HarnessProviderActivity>()
      const outputIds = new Set(session?.turns.find((candidate) => candidate.id === turn?.id)?.outputMessageIds)
      for (const message of session?.messages ?? []) {
        if (outputIds.has(message.id)) {
          for (const activity of message.providerActivities ?? []) observedActivities.set(activity.id, activity)
        }
      }
      for (const activity of uncommittedProviderActivities) observedActivities.set(activity.id, activity)
      const uncommittedIds = new Set(uncommittedProviderActivities.map((activity) => activity.id))
      const activities = [...observedActivities.values()].filter((activity) => (
        uncommittedIds.has(activity.id) || activity.status === 'running' || activity.status === 'waiting_for_continuation'
      )).map((activity) => (
        activity.status === 'running' || activity.status === 'waiting_for_continuation'
          ? Object.freeze({ ...activity, status: signal.aborted ? 'cancelled' as const : 'incomplete' as const })
          : activity
      ))
      const observedCallIds = new Set(uncommittedToolCalls.map(call => call.id))
      const parts = uncommittedAssistantParts.filter((part) => part.type !== 'tool_call' || observedCallIds.has(part.callId))
      const activityParts = new Set(parts.flatMap(part => part.type === 'provider_activity' ? [part.activityId] : []))
      for (const activity of activities) {
        if (!activityParts.has(activity.id)) {
          parts.push(Object.freeze({ type: 'provider_activity' as const, activityId: activity.id }))
          activityParts.add(activity.id)
        }
      }
      const hasUncommittedOutput = Boolean(
        uncommittedText
        || uncommittedReasoning
        || uncommittedModelMetadata.length > 0
        || activities.length > 0
        || uncommittedToolCalls.length > 0
        || uncommittedProviderContinuation !== undefined
        || uncommittedFinalOutput !== undefined,
      )
      const requiresBoundTerminalAssistant = terminalAssistantMessageId !== undefined
        && !terminalAssistantMessageIdUsed
      if (
        !hasUncommittedOutput
        && (beforeSteering || (!outcome && !requiresNoToolAssistantOutcome && !requiresBoundTerminalAssistant))
      ) return
      const terminalOutcome = !beforeSteering && uncommittedToolCalls.length === 0
      const visibility = outcome || beforeSteering ? { modelVisibility: 'history_only' as const } : {}
      let assistantMetadata: JsonObject | undefined
      if (terminalOutcome) {
        try {
          assistantMetadata = resolveTerminalAssistantMetadata()
        } catch {
          assistantMetadata = terminalAssistantMetadata
        }
      }
      const reservedId = reserveAssistantMessageId(terminalOutcome)
      try {
        session = await persist(() => this.appendInterruptedModelOutput(
          session!,
          turn!.id,
          {
            id: reservedId.id,
            text: uncommittedText,
            reasoning: uncommittedReasoning,
            assistantParts: parts,
            providerActivities: activities,
            ...(uncommittedFinalOutput === undefined ? {} : { finalOutput: uncommittedFinalOutput }),
            ...visibility,
            ...(outcome === undefined ? {} : { outcome }),
            ...(uncommittedProviderContinuation === undefined ? {} : {
              providerContinuation: uncommittedProviderContinuation,
            }),
            calls: Object.freeze([...uncommittedToolCalls]),
            modelMetadata: Object.freeze([...uncommittedModelMetadata]),
          },
          assistantMetadata,
          allocateGeneratedMessageId,
        ))
        reservedId.commit()
      } catch (appendError) {
        if (appendError instanceof HarnessStorageWriteError) throw appendError
        const fallbackParts: HarnessAssistantPart[] = [
          ...(uncommittedReasoning
            ? [Object.freeze({ type: 'reasoning' as const, text: uncommittedReasoning })]
            : []),
          ...(uncommittedText
            ? [Object.freeze({ type: 'text' as const, text: uncommittedText })]
            : []),
        ]
        const needsFallbackAssistant = Boolean(
          uncommittedText
          || uncommittedReasoning
          || uncommittedFinalOutput !== undefined
          || outcome !== undefined
          || requiresNoToolAssistantOutcome
          || (terminalAssistantMessageId !== undefined && !terminalAssistantMessageIdUsed),
        )
        if (needsFallbackAssistant) {
          const fallbackReservedId = terminalOutcome || beforeSteering
            ? reservedId
            : reserveAssistantMessageId(true)
          session = await persist(() => this.appendInterruptedModelOutput(
            session!,
            turn!.id,
            {
              id: fallbackReservedId.id,
              text: uncommittedText,
              reasoning: uncommittedReasoning,
              assistantParts: fallbackParts,
              ...(uncommittedFinalOutput === undefined ? {} : { finalOutput: uncommittedFinalOutput }),
              ...visibility,
              ...(outcome === undefined ? {} : { outcome }),
              calls: Object.freeze([]),
              modelMetadata: Object.freeze([]),
            },
            beforeSteering ? undefined : input.assistantMetadata,
            allocateGeneratedMessageId,
          ))
          fallbackReservedId.commit()
        }
      }
      uncommittedText = ''
      uncommittedReasoning = ''
      uncommittedAssistantParts = []
      uncommittedProviderActivities = Object.freeze([])
      uncommittedProviderContinuation = undefined
      uncommittedFinalOutput = undefined
      uncommittedModelMetadata = Object.freeze([])
      uncommittedToolCalls = Object.freeze([])
      if (!beforeSteering && !terminalOutcome
          && terminalAssistantMessageId !== undefined
          && !terminalAssistantMessageIdUsed) {
        // The incomplete tool batch and its unexecuted results are now durable.
        // With no pending calls, one more pass writes the reserved terminal row.
        await persistInterruptedOutputIfNeeded(outcome)
      }
    }
    const finalizeAbandonedTurn = async (): Promise<void> => {
      internalController.abort(new HarnessAbortError())
      if (storageWriteFailed) return
      await drainPendingTools()
      await persistInterruptedOutputIfNeeded()
      await retainNativeInputs()
      session = await persist(() => this.terminalizeTurn(
        session!,
        turn!.id,
        'cancelled',
        terminalAssistantMetadataFailure?.diagnostic,
      ))
      terminal = true
      // An abandoned iterator cannot publish another event. Report the metadata
      // failure through return() only after its cancelled outcome is durable.
      if (terminalAssistantMetadataFailure) throw terminalAssistantMetadataFailure.error
    }

    try {
      throwIfAborted(signal)
      const started = await persist(() => this.startTurn(input))
      session = started.session
      turn = started.turn
      const hasPriorConversation = session.messages.some((message) => (
        message.id !== started.inputMessage.id && message.role !== 'system'
      ))
      let lastSampledCheckpointId: string | undefined
      for (let turnIndex = session.turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
        const checkpoint = session.turns[turnIndex]?.samplingCheckpoint
        if (checkpoint !== undefined) {
          lastSampledCheckpointId = checkpoint.contextCheckpointIds.at(-1)
          break
        }
      }
      unsubscribeSteering = input.subscribeSteering?.(input.sessionId, pendingTools.steer)
      if (input.retryOf !== undefined) {
        context = session.turns.find((candidate) => candidate.samplingCheckpoint?.requestId === input.retryOf)
          ?.samplingCheckpoint?.context ?? context
      }
      terminalAssistantMessageId = started.assistantMessageId
      for (const message of session.messages) occupiedTurnMessageIds.add(message.id)
      for (const sessionTurn of session.turns) {
        occupiedTurnMessageIds.add(sessionTurn.inputMessageId)
        for (const outputMessageId of sessionTurn.outputMessageIds) {
          occupiedTurnMessageIds.add(outputMessageId)
        }
        if (sessionTurn.assistantMessageId !== undefined) {
          occupiedTurnMessageIds.add(sessionTurn.assistantMessageId)
        }
      }
      yield Object.freeze({
        ...base(),
        type: 'turn_started' as const,
        inputMessage: started.inputMessage,
      })

      const startupContext = normalizeContext(await input.lifecycle?.beforeTurn?.({ sessionId: session.id, turnId: turn.id, session, signal }))
      throwIfAborted(signal)
      if (startupContext.length) context = Object.freeze([...context, ...startupContext])

      const resolvedTools = input.finalOutput !== undefined && input.finalOutput.toolMode !== 'available'
        ? Object.freeze([]) as readonly HarnessTool[]
        : this.resolveTools
          ? await runWithTimeout(
            'Tool resolution',
            this.config.timeout.toolMs,
            signal,
            (resolutionSignal) => Promise.resolve(this.resolveTools!({
              sessionId: session!.id,
              turnId: turn!.id,
              session: session!,
              signal: resolutionSignal,
            })),
            )
          : this.staticTools
      if (!Array.isArray(resolvedTools)) {
        throw new TypeError('resolveTools must return an array of tools.')
      }
      // Handles are turn-local. Earlier turns may reuse the same name.
      if (turn.outputMessageIds.length) {
        const outputs = new Set(turn.outputMessageIds)
        pendingTools.retainHistory(session.messages.filter(message => outputs.has(message.id)))
      }
      const tools = createTimedTools(resolvedTools, signal, this.config)
      const namedOverlap = new Set(tools.filter(tool => tool.asyncSampling === 'named').map(tool => tool.name))
      let definitions = input.forkToolDeclarations ?? toolDefinitions(tools)
      const resolveAvailableTools = async (): Promise<HarnessTool[]> => {
        const availableTools: HarnessTool[] = []
        for (const tool of tools) {
          const available = tool.isAvailable ? await tool.isAvailable({ sessionId: session!.id, turnId: turn!.id, session: session!, signal }) : true
          throwIfAborted(signal)
          if (typeof available !== 'boolean') throw new TypeError(`Tool ${JSON.stringify(tool.name)} availability must be boolean.`)
          if (available) availableTools.push(tool)
        }
        return availableTools
      }
      // The Host estimates this turn's available surface, not every registered
      // lifecycle tool. Capture that baseline before steering can change it.
      const initialToolDefinitions = input.initialInputTokenEstimate === undefined ? undefined
        : serializeCanonicalJson((input.forkToolDeclarations ?? toolDefinitions(await resolveAvailableTools())) as unknown as JsonValue)
      requiresNoToolAssistantOutcome = definitions.length === 0
      let nestedObserver: CreateHarnessToolLoopOptions['nestedObserver']
      const requestedCompactions: HarnessContextCheckpoint[] = []
      let measuredInput: MeasuredInput | undefined
      const toolLoop = createHarnessToolLoop({
        contextWindow: {
          read: () => {
            throwIfAborted(signal)
            if (admissionReleased || terminal) throw new Error('context_turn_closed')
            const capacity = resolveHarnessAnswerInputCapacityTokens(input, this.config)
            const messages = projectModelMessages(session!, this.config)
            const projectedContext = projectTurnContext(input, context, messages, session!)
            const estimated = estimateCalibratedInput(
              measuredInput, session!, messages, projectedContext, definitions, this.config, this.planningInputTokenEstimator,
            ) ?? estimateModelContextTokens(messages, projectedContext, session!.systemPrompt, definitions,
              this.config, this.planningInputTokenEstimator, input.finalOutput)
            return { input_capacity_tokens: capacity, estimated_input_tokens: estimated, estimated_remaining_tokens: Math.max(0, capacity - estimated),
              auto_compact_trigger_tokens: this.compactor && input.automaticTokenCompaction !== false
                ? input.autoCompactTriggerTokens ?? Math.max(1, Math.floor(capacity * this.config.context.compactAtRatio)) : null,
              estimate: true, capacity_source: input.inputCapacityTokens !== undefined || input.contextWindowTokens !== undefined ? 'turn_configuration' : 'configured_default',
              compaction_available: this.compactor !== null, checkpoint_count: session!.contextCheckpoints.length }
          },
          compact: async () => {
            throwIfAborted(signal)
            if (admissionReleased || terminal) throw new Error('context_turn_closed')
            if (!this.compactor) throw new Error('context_compaction_unavailable')
            const outcome = await persist(() => this.compactIfNeeded(session!, input, context, definitions, signal, 'manual'))
            session = outcome.session
            if (outcome.checkpoint) requestedCompactions.push(outcome.checkpoint)
            return { status: outcome.checkpoint ? 'compacted' : 'unchanged', history_preserved: true,
              ...(outcome.checkpoint ? { checkpoint_id: outcome.checkpoint.id } : {}) }
          },
        },
        onProgress: (callId, progress, modelTurn, parentCallId) => {
          if (!signal.aborted) pendingTools.reportProgress({ type: 'tool_progress', callId, progress, modelTurn, ...(parentCallId === undefined ? {} : { parentCallId }) })
        },
        emitMessage: text => signal.aborted ? Promise.reject(new HarnessAbortError()) : typeof text === 'string' && text.trim()
          ? pendingTools.push({ type: 'assistant_message', text })
          : Promise.reject(new TypeError('An async message must contain text.')),
        waitForTools: (handles, options) => pendingTools.waitForTools(handles, signal, options),
        sessionId: session.id,
        turnId: turn.id,
        tools,
        limits: this.config.toolLoop,
        signal,
        nestedObserver: {
          started: (...args) => nestedObserver?.started(...args),
          settled: (...args) => nestedObserver?.settled(...args),
        },
        readToolResult: callId => {
          const messages = session!.messages
          for (let index = messages.length - 1; index >= 0; index -= 1) {
            const candidate = messages[index]!
            if (candidate.toolResult?.callId === callId) {
              return {
                toolName: candidate.toolResult.toolName,
                status: candidate.toolResult.status,
                content: candidate.content,
                ...(candidate.metadata ? { metadata: candidate.metadata } : {}),
              }
            }
          }
          return undefined
        },
      })
      nestedObserver = {
        started: (call, parentCallId, modelTurn) => pendingTools.push({ type: 'tool_call', call, parentCallId, modelTurn }),
        settled: (settlement, parentCallId, modelTurn) => pendingTools.push({ type: 'tool_result', ...settlement, parentCallId, modelTurn }),
      }
      let initialInputTokenEstimate = input.historyBoundary?.mode === 'restart' || startupContext.length
        ? undefined
        : input.initialInputTokenEstimate
      const continuationActivities = new Map<string, HarnessProviderActivity>()
      const pendingSteering = new Set<string>()
      let steeringBoundaryOpen = true
      let stopHookActive = false
      let pendingRecoveryInstruction = input.continueFromTurnId && input.allowInterruptedContinuation
        ? 'The previous turn was interrupted. Continue the current task from where it stopped.' : undefined

      while (true) {
        throwIfAborted(signal)
        let pendingEvent: PendingToolEvent | undefined
        while ((pendingEvent = pendingTools.shift())) yield await commitToolEvent(pendingEvent)
        for (const checkpoint of requestedCompactions.splice(0)) yield Object.freeze({ ...base(), type: 'context_compacted' as const, checkpoint })
        const collectSteering = async () => {
          const steering = await receiveSteering()
          if (!steering.length) return false
          stopHookActive = false
          session = await persist(() => appendDuringSampling(steering))
          queueInputReceipts(steering)
          return true
        }
        if (steeringBoundaryOpen) await collectSteering()
        let availableTools = await resolveAvailableTools()
        // The provider can see a fork's parent declarations. Its execution lease below is always child-owned.
        definitions = input.forkToolDeclarations ?? toolDefinitions(availableTools)
        requiresNoToolAssistantOutcome = definitions.length === 0
        // A real visible-surface change invalidates the one-shot estimate,
        // including equal-sized tool replacements. Stable inactive tools do not.
        if (initialInputTokenEstimate !== undefined
            && serializeCanonicalJson(definitions as unknown as JsonValue) !== initialToolDefinitions) initialInputTokenEstimate = undefined
        const automaticTriggerEstimate = initialInputTokenEstimate
        initialInputTokenEstimate = undefined
        // A live provider must acknowledge the same prefix on the next sample.
        // Defer automatic changes until its continuation and steering settle.
        const compaction: CompactionOutcome = !steeringBoundaryOpen || pendingSteering.size > 0
          ? { session: session! }
          : await persist(() => this.compactIfNeeded(
            session!, input, context, definitions, signal, 'automatic', automaticTriggerEstimate, projectedHistory, measuredInput,
          ))
        session = compaction.session
        if (compaction.checkpoint) {
          yield Object.freeze({
            ...base(),
            type: 'context_compacted' as const,
            checkpoint: compaction.checkpoint,
          })
        }

        // Only reconsider an empty, ordinary continuation. Never consume a steer
        // for an opener, a retry, or a successor already owned by the provider.
        const nextModelTurn = toolLoop.snapshot().modelTurns + 1
        const requestIdFor = (attempt: number) => `${turn!.id}:request:${nextModelTurn}:${attempt}`
        const checkLateInput = nextModelTurn > 1 && input.receiveSteering && steeringBoundaryOpen
          && !pendingSteering.size && !pendingInputReceipts.length && !pendingRecoveryInstruction
          && !retainedFilterPrefix && (this.config.toolLoop.maxModelTurns === null || nextModelTurn <= this.config.toolLoop.maxModelTurns)
        const prepareExtensions = async (requestId: string) => {
          const extra = await input.lifecycle?.beforeModelRequest?.({ sessionId: session!.id, turnId: turn!.id, session: session!, signal, requestId })
          throwIfAborted(signal)
          if (extra?.length) context = Object.freeze([...context, ...normalizeContext(extra)])
        }
        if (checkLateInput) {
          await prepareExtensions(requestIdFor(1))
          if (await collectSteering()) {
            // Rebuild the tool surface and budget with the new input before
            // taking the lease. Do not repeat hooks or compact twice.
            availableTools = await resolveAvailableTools()
            definitions = input.forkToolDeclarations ?? toolDefinitions(availableTools)
            requiresNoToolAssistantOutcome = definitions.length === 0
            if (!compaction.checkpoint) {
              const updated = await persist(() => this.compactIfNeeded(
                session!, input, context, definitions, signal, 'automatic', undefined, projectedHistory, measuredInput,
              ))
              session = updated.session
              if (updated.checkpoint) yield Object.freeze({ ...base(), type: 'context_compacted' as const, checkpoint: updated.checkpoint })
            }
          }
        }
        const recoveryInstruction = pendingRecoveryInstruction
        let requestSession = session
        const prepareModelRequest = (): ModelRequestWithoutSignal => {
          requestSession = session!
          const samplingSession = retainedFilterPrefix ? { ...requestSession, messages: [...requestSession.messages, retainedFilterPrefix] } : requestSession
          const messages = projectedHistory.project(samplingSession, () => projectModelMessages(samplingSession, this.config))
          const currentTurn = session!.turns.find((candidate) => candidate.id === turn!.id) ?? turn!
          const messageTimeline = createModelMessageTimeline(samplingSession)
          const turnStartMessageIndex = resolveProjectedTurnStartMessageIndex(samplingSession, currentTurn, messageTimeline)
          const cacheHint = createModelCacheHint({
            cacheIdentity: input.cacheIdentity ?? session!.id,
            ...(session!.systemPrompt === undefined
              ? {} : { systemPrompt: session!.systemPrompt }),
            messages,
            tools: definitions,
          })
          return {
            sessionId: session!.id,
            turnId: turn!.id,
            ...(session!.modelId === undefined ? {} : { modelId: session!.modelId }),
            ...(session!.systemPrompt === undefined
              ? {} : { systemPrompt: session!.systemPrompt }),
            ...(session!.systemPromptCachePrefixLength === undefined
              ? {} : { systemPromptCachePrefixLength: session!.systemPromptCachePrefixLength }),
            messages,
            turnStartMessageIndex,
            ...(input.lifecycle ? { messageTimeline } : {}),
            context: projectTurnContext(input, context, messages, samplingSession, messageTimeline),
            ...(recoveryInstruction === undefined ? {} : { trailingUserInstruction: recoveryInstruction }),
            tools: definitions,
            ...(input.receiveSteering && input.subscribeSteering ? { steering: {
              subscribe: listener => input.subscribeSteering!(input.sessionId, listener),
              receive: async () => {
                const inputs = await input.receiveSteering!({ sessionId: input.sessionId, turnId: turn!.id, session: session!, signal })
                return inputs.filter(entry => !boundarySteering.has(entry.id))
              },
            } } : {}),
            // Answer sampling only: compaction builds its own request from `definitions`.
            ...(input.hostedTools === undefined ? {} : { hostedTools: input.hostedTools }),
            cacheHint,
            ...(input.speedTier === undefined ? {} : { speedTier: input.speedTier }),
            ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
            ...(input.finalOutput === undefined ? {} : { finalOutput: input.finalOutput }),
            ...(input.maxOutputTokens === undefined
              ? {} : { maxOutputTokens: input.maxOutputTokens }),
          }
        }
        const lease = toolLoop.beginModelTurn(availableTools.map((tool) => tool.name))

        let modelResult: ModelTurnResult | undefined
        let modelAttempt = 0
        let retryAttempt = 1
        let unreachableStartedAt: number | undefined
        let unreachableRetries = 0
        modelRequestLoop: while (this.config.retry.maxAttempts === null || retryAttempt <= this.config.retry.maxAttempts) {
          const presentedSettlementRevision = settlementRevision
          pendingTools.snapshotPendingCalls()
          modelAttempt += 1
          let text = ''
          let reasoning = ''
          const assistantParts: HarnessAssistantPart[] = []
          const toolPartIds = new Set<string>()
          const providerActivities = new Map<string, HarnessProviderActivity>()
          const priorContinuationActivities = new Map(continuationActivities)
          const activityIdentities = new Map<string, Pick<HarnessProviderActivity, 'id' | 'requestId'>>()
          const steeringInputs = new Map<string, HarnessSteeringInput>()
          // An attempt can claim only the exact prompt that was sampled. Live
          // steering, hidden sampling and recovery prompts can change that prefix.
          let canMeasureInput = steeringBoundaryOpen && pendingSteering.size === 0
            && !retainedFilterPrefix && !recoveryInstruction
          let requestInputTokens: number | undefined
          let nextAction: ModelTurnResult['nextAction']
          let discardUnfinishedToolDrafts = false
          let incompleteOutcome: Readonly<HarnessIncompleteOutcome> | undefined
          const requestId = requestIdFor(modelAttempt)
          if (!checkLateInput || modelAttempt > 1) await prepareExtensions(requestId)
          const finalContext = input.lifecycle?.finalizeModelRequest?.({ sessionId: session.id, turnId: turn.id, session, signal, requestId })
          if (finalContext?.length) context = Object.freeze([...context, ...normalizeContext(finalContext)])
          const request: ModelRequestWithoutSignal = { ...prepareModelRequest(), requestId }
          session = await persist(() => this.saveRevision(session!, {
            turns: replaceTurn(session!.turns, turn!.id, (current) => Object.freeze({
              ...current,
              samplingCheckpoint: createHarnessSamplingCheckpointForSnapshot({
                requestId,
                contextCheckpointIds: Object.freeze(session!.contextCheckpoints.map((checkpoint) => checkpoint.id)),
                modelTurn: lease.modelTurn,
                attempt: modelAttempt,
                ...(context.length ? { context } : {}),
                ...(input.retryOf === undefined ? {} : { retryOf: input.retryOf }),
              }, session!),
            })),
          }))
          for (const { inputMessage } of pendingInputReceipts.splice(0)) {
            yield Object.freeze({ ...base(), type: 'input_accepted' as const, inputMessage, session })
          }
          let providerContinuation: Readonly<HarnessProviderContinuation> | undefined
          const appendPublicPart = (part: HarnessAssistantPart): void => {
            if (part.type === 'tool_call') {
              if (toolPartIds.has(part.callId)) return
              toolPartIds.add(part.callId)
            }
            const previous = assistantParts.at(-1)
            if ((part.type === 'text' || part.type === 'reasoning') && previous?.type === part.type) {
              assistantParts[assistantParts.length - 1] = Object.freeze({
                type: part.type, text: previous.text + part.text,
              })
            } else {
              assistantParts.push(Object.freeze(part))
            }
          }
          const modelMetadata: JsonObject[] = []
          let modelMetadataCharacters = 2 // JSON array brackets for an explicit serialized budget.
          let finalOutput: Readonly<HarnessFinalOutput> | undefined
          let finishReason: string | undefined
          let completed = false
          let attemptProjectionEmitted = false
          let attemptSideEffectObserved = false
          let modelResponseError: HarnessModelResponseError | undefined
          const calls: HarnessToolCall[] = []
          const callIds = new Set<string>()
          const buffered: BufferedModelProjection[] = []
          const atomic = input.finalOutput !== undefined
          let pendingAssistantId: string | undefined
          let pendingText = ''
          let nextTextCheckpointAt = 0
          const persistPendingAssistant = async (): Promise<void> => {
            pendingAssistantId ??= allocateGeneratedMessageId()
            const prefixText = retainedFilterPrefix?.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('') ?? ''
            const pendingReasoning = (retainedFilterPrefix?.reasoning ?? '') + reasoning
            const observations = new Map((retainedFilterPrefix?.providerActivities ?? []).map(activity => [activity.id, activity]))
            for (const activity of providerActivities.values()) observations.set(activity.id, activity)
            const pendingAssistant: HarnessMessage = Object.freeze({
              id: pendingAssistantId, role: 'assistant',
              content: Object.freeze(prefixText || text ? [Object.freeze({ type: 'text' as const, text: prefixText + text })] : []),
              createdAt: this.services.now(),
              ...(pendingReasoning ? { reasoning: pendingReasoning } : {}),
              assistantParts: Object.freeze([...(retainedFilterPrefix?.assistantParts ?? []), ...assistantParts.filter((part) => part.type !== 'tool_call' || callIds.has(part.callId))]),
              ...(observations.size ? { providerActivities: Object.freeze([...observations.values()]) } : {}),
              ...(!observations.size && !providerContinuation ? { metadata: { streamingTextCheckpoint: true } } : {}),
              ...(providerContinuation === undefined ? {} : { providerContinuation }),
              ...(calls.length ? { toolCalls: Object.freeze([...calls]) } : {}),
              ...(modelMetadata.length ? { modelMetadata: Object.freeze([...modelMetadata]) } : {}),
            })
            session = await persist(() => this.saveRevision(session!, {
              turns: replaceTurn(session!.turns, turn!.id, (current) => Object.freeze({ ...current, pendingAssistant })),
            }))
          }
          const checkpointText = async () => {
            await persistPendingAssistant()
            throwIfAborted(signal)
            const delta = pendingText
            pendingText = ''
            nextTextCheckpointAt = Date.now() + ASSISTANT_RECOVERY_CHECKPOINT_MS
            attemptProjectionEmitted = true
            return Object.freeze({ ...base(), type: 'text_delta' as const, delta })
          }
          const bufferProjection = (projection: BufferedModelProjection): void => {
            const previous = buffered.at(-1)
            if ((projection.type === 'text_delta' || projection.type === 'reasoning_delta')
                && previous?.type === projection.type) {
              buffered[buffered.length - 1] = Object.freeze({
                type: projection.type, delta: previous.delta + projection.delta,
              })
            } else {
              buffered.push(projection)
            }
          }
          uncommittedText = ''
          uncommittedReasoning = ''
          uncommittedAssistantParts = atomic ? [] : assistantParts
          uncommittedProviderActivities = Object.freeze([])
          uncommittedProviderContinuation = undefined
          uncommittedModelMetadata = Object.freeze([])
          uncommittedToolCalls = Object.freeze([])
          const checkpointId = session.contextCheckpoints.at(-1)?.id
          const afterCompaction = checkpointId !== undefined && checkpointId !== lastSampledCheckpointId
          lastSampledCheckpointId = checkpointId
          yield Object.freeze({
            ...base(),
            type: 'model_started' as const,
            requestId,
            attempt: modelAttempt,
            modelTurn: lease.modelTurn,
            requestKind: modelAttempt > 1 || (input.retryOf !== undefined && lease.modelTurn === 1) ? 'retry' as const
              : lease.modelTurn > 1 || input.continueFromTurnId !== undefined ? 'continuation' as const
                : hasPriorConversation ? 'turn_start' as const : 'session_start' as const,
            afterCompaction,
          })
          sampledWithPendingPrefix = Boolean(retainedFilterPrefix)
          samplingUncommitted = true
          failedSampling = undefined
          let allowCommands = !atomic && modelAttempt === 1 && !input.retryOf && !input.continueFromTurnId
            && !pendingTools.pendingIds.length && !pendingSteering.size && !retainedFilterPrefix
            && !recoveryInstruction && !input.forkToolDeclarations
          try {
            for await (const incoming of pendingTools.during(
              sampleSignal => streamHarnessModel(this.model, request, sampleSignal, this.config),
              signal,
              () => pendingText ? nextTextCheckpointAt : undefined,
            )) {
              if (pendingText && (incoming.kind !== 'model' || incoming.event.type !== 'text_delta')) {
                yield await checkpointText()
              }
              if (incoming.kind === 'checkpoint') continue
              if (incoming.kind === 'tool') { yield await commitToolEvent(incoming.event); continue }
              const event = incoming.event
              if (completed) {
                throw new HarnessModelProtocolError(
                  'model_event_after_done',
                  'The model emitted an event after its done event.',
                )
              }
              if (event.type === 'steering' || event.type === 'provider_activity'
                || (commands && ((event.type === 'tool_call_delta' && (event.callId !== commands.callId
                    || (event.name && event.name !== commands.name)))
                  || (event.type === 'tool_call' && (event.call.id !== commands.callId || event.call.name !== commands.name || event.call.async))))) {
                allowCommands = false
                if (commands?.started) throw new HarnessModelProtocolError('stream_interrupted', 'An independent command stream was interrupted.')
                await commands?.cancel()
                commands = undefined
              }
              if (event.type === 'steering') {
                if (event.status === 'boundary') {
                  // The adapter claimed this batch without submitting it. Preserve
                  // it even if the sample or a blocking tool is interrupted.
                  for (const entry of event.inputs) {
                    boundarySteering.set(entry.id, entry)
                    uncommittedSteering.set(entry.id, entry)
                  }
                  continue
                }
                canMeasureInput = false
                if (event.status === 'deferred') {
                  // End the live acknowledgement wait, keeping the original input and
                  // its Host claim until durable input_accepted, even on interruption.
                  for (const entry of event.inputs) pendingSteering.delete(entry.id)
                  continue
                }
                for (const entry of event.inputs) {
                  if (event.status === 'accepted') pendingSteering.add(entry.id)
                  else pendingSteering.delete(entry.id)
                  if (event.status === 'accepted') { steeringInputs.set(entry.id, entry); uncommittedSteering.set(entry.id, entry); pendingTools.steer() }
                  if (event.status === 'failed') {
                    steeringInputs.delete(entry.id)
                    uncommittedSteering.delete(entry.id)
                    boundarySteering.set(entry.id, entry)
                  }
                }
                if (event.status === 'accepted') attemptSideEffectObserved = true
                yield Object.freeze({ ...base(), type: 'steering' as const, inputIds: event.inputs.map(entry => entry.id), status: event.status, ...(event.message ? { message: event.message } : {}) })
              } else if (event.type === 'text_delta') {
                if (typeof event.delta !== 'string') {
                  throw new HarnessModelProtocolError(
                    'invalid_text_delta',
                    'The model emitted a non-string text delta.',
                  )
                }
                if (this.config.transcript.maxAssistantTextCharacters !== null && text.length + event.delta.length
                    > this.config.transcript.maxAssistantTextCharacters) {
                  throw new HarnessModelProtocolError(
                    'assistant_text_limit_exceeded',
                    `Assistant text exceeded ${this.config.transcript.maxAssistantTextCharacters} durable characters.`,
                  )
                }
                text += event.delta
                appendPublicPart({ type: 'text', text: event.delta })
                const projection = Object.freeze({
                  type: 'text_delta' as const,
                  delta: event.delta,
                })
                if (atomic) {
                  bufferProjection(projection)
                } else if (event.delta) {
                  uncommittedText = text
                  pendingText += event.delta
                  if (Date.now() >= nextTextCheckpointAt) yield await checkpointText()
                }
              } else if (event.type === 'reasoning_delta') {
                if (typeof event.delta !== 'string') {
                  throw new HarnessModelProtocolError(
                    'invalid_reasoning_delta',
                    'The model emitted a non-string reasoning delta.',
                  )
                }
                if (this.config.transcript.maxAssistantReasoningCharacters !== null && reasoning.length + event.delta.length
                    > this.config.transcript.maxAssistantReasoningCharacters) {
                  throw new HarnessModelProtocolError(
                    'assistant_reasoning_limit_exceeded',
                    `Assistant reasoning exceeded ${this.config.transcript.maxAssistantReasoningCharacters} durable characters.`,
                  )
                }
                reasoning += event.delta
                appendPublicPart({ type: 'reasoning', text: event.delta })
                const projection = Object.freeze({
                  type: 'reasoning_delta' as const,
                  delta: event.delta,
                })
                if (atomic) {
                  bufferProjection(projection)
                } else {
                  uncommittedReasoning = reasoning
                  attemptProjectionEmitted = true
                  yield Object.freeze({ ...base(), ...projection })
                }
              } else if (event.type === 'provider_activity') {
                const observed = projectModelProviderActivity(event.activity)
                if (event.replaySafe !== undefined && typeof event.replaySafe !== 'boolean') {
                  throw new HarnessModelProtocolError('invalid_provider_activity', 'Provider activity replay safety must be boolean.')
                }
                if (event.replaySafe !== true) attemptSideEffectObserved = true
                const nativeKey = JSON.stringify([observed.provider, observed.protocol, observed.nativeId ?? observed.id])
                const prior = activityIdentities.get(nativeKey) ?? continuationActivities.get(nativeKey)
                const activity = Object.freeze({
                  ...observed,
                  id: prior?.id ?? `${requestId}:${observed.id}`,
                  requestId: prior?.requestId ?? requestId,
                })
                activityIdentities.set(nativeKey, activity)
                if (!providerActivities.has(activity.id)) {
                  appendPublicPart({ type: 'provider_activity', activityId: activity.id })
                }
                providerActivities.set(activity.id, activity)
                if (activity.status === 'waiting_for_continuation') continuationActivities.set(nativeKey, activity)
                else if (activity.status !== 'running') continuationActivities.delete(nativeKey)
                if (atomic) {
                  buffered.push(Object.freeze({ type: 'provider_activity' as const, activity }))
                } else {
                  uncommittedProviderActivities = Object.freeze([...providerActivities.values()])
                  await persistPendingAssistant()
                  if (event.replaySafe !== true) attemptProjectionEmitted = true
                  yield Object.freeze({ ...base(), type: 'provider_activity' as const, activity })
                }
              } else if (event.type === 'provider_continuation') {
                attemptSideEffectObserved = true
                try {
                  providerContinuation = decodeHarnessProviderContinuation(event.continuation)
                } catch (error) {
                  throw new HarnessModelProtocolError('invalid_provider_continuation', errorMessage(error))
                }
                if (!atomic) uncommittedProviderContinuation = providerContinuation
                if (!atomic && providerActivities.size > 0) await persistPendingAssistant()
              } else if (event.type === 'tool_call_delta') {
                const deltaName = typeof event.name === 'string' && event.name.trim() ? event.name : undefined
                if (atomic && (input.finalOutput?.toolMode !== 'available' || finalOutput !== undefined) || typeof event.callId !== 'string' || !event.callId.trim()
                    || (event.name !== undefined && typeof event.name !== 'string')
                    || typeof event.argumentsDelta !== 'string') {
                  throw new HarnessModelProtocolError('invalid_tool_call_delta', 'The model emitted invalid tool-call progress.')
                }
                if (callIds.has(event.callId)) {
                  if (event.argumentsDelta.length > 0) {
                    throw new HarnessModelProtocolError('invalid_tool_call_delta', 'The model emitted invalid tool-call progress.')
                  }
                  continue
                }
                if (allowCommands && !calls.length && !toolPartIds.size && deltaName) {
                  commands = toolLoop.openCommandStream(lease, deltaName, event.callId)
                }
                commands?.append(event.argumentsDelta)
                if (commands?.started) attemptSideEffectObserved = true
                appendPublicPart({ type: 'tool_call', callId: event.callId })
                attemptProjectionEmitted = true
                yield Object.freeze({
                  ...base(), type: 'tool_call_delta' as const, callId: event.callId,
                  ...(deltaName === undefined ? {} : { name: deltaName }),
                  argumentsDelta: event.argumentsDelta,
                })
              } else if (event.type === 'tool_call') {
                if (atomic && (input.finalOutput?.toolMode !== 'available' || finalOutput !== undefined)) {
                  throw new HarnessModelProtocolError(
                    'final_output_tool_call_conflict',
                    'A structured final output cannot be combined with tool calls.',
                  )
                }
                const call = normalizeToolCall(event.call)
                if (callIds.has(call.id)) {
                  throw new HarnessModelProtocolError(
                    'duplicate_tool_call_id',
                    `The model repeated tool-call ID ${JSON.stringify(call.id)}.`,
                  )
                }
                callIds.add(call.id)
                calls.push(call)
                appendPublicPart({ type: 'tool_call', callId: call.id })
                uncommittedToolCalls = calls
                attemptProjectionEmitted = true
                yield Object.freeze({
                  ...base(),
                  type: 'tool_call' as const,
                  call,
                })
              } else if (event.type === 'usage') {
                const usage = normalizeUsage(event.usage)
                requestInputTokens = event.final === true
                  ? usage.requestInputTokens ?? (usage.inputTokensScope === 'billing' ? undefined : usage.inputTokens)
                  : undefined
                // Billing evidence survives invalid structured output and cancellation.
                // It does not commit or authorize any assistant/tool output.
                yield Object.freeze({
                  ...base(),
                  type: 'usage' as const,
                  requestId,
                  usage,
                  ...(event.final === undefined ? {} : { final: event.final }),
                })
              } else if (event.type === 'metadata') {
                if (event.replaySafe !== undefined && typeof event.replaySafe !== 'boolean') {
                  throw new HarnessModelProtocolError('invalid_model_metadata', 'Metadata replay safety must be boolean.')
                }
                const metadata = normalizeModelMetadata(event.metadata)
                modelMetadataCharacters = appendModelMetadataObservation(
                  modelMetadata,
                  metadata,
                  this.config.transcript,
                  modelMetadataCharacters,
                )
                const projection = Object.freeze({
                  type: 'model_metadata' as const,
                  metadata,
                })
                if (atomic) {
                  buffered.push(projection)
                } else {
                  uncommittedModelMetadata = modelMetadata
                  if (providerActivities.size > 0) await persistPendingAssistant()
                  if (event.replaySafe !== true) attemptProjectionEmitted = true
                  yield Object.freeze({ ...base(), ...projection })
                }
              } else if (event.type === 'final_output') {
                if (input.finalOutput === undefined) {
                  throw new HarnessModelProtocolError(
                    'unexpected_final_output',
                    'The model emitted a final output without a requested contract.',
                  )
                }
                if (finalOutput !== undefined) {
                  throw new HarnessModelProtocolError(
                    'duplicate_final_output',
                    'The model emitted more than one final output.',
                  )
                }
                if (calls.length > 0) {
                  throw new HarnessModelProtocolError(
                    'final_output_tool_call_conflict',
                    'A structured final output cannot be combined with tool calls.',
                  )
                }
                try {
                  finalOutput = snapshotHarnessFinalOutput(input.finalOutput, event.value)
                } catch {
                  throw new HarnessModelResponseError(
                    'invalid_final_output',
                    'Model final output did not match the requested contract.',
                    true,
                    Object.freeze({ contractName: input.finalOutput.name }),
                  )
                }
              } else if (event.type === 'error') {
                if (typeof event.message !== 'string'
                    || event.code !== undefined && typeof event.code !== 'string'
                    || event.retryable !== undefined
                      && typeof event.retryable !== 'boolean'
                    || event.retryAfterMs !== undefined && typeof event.retryAfterMs !== 'number') {
                  throw new HarnessModelProtocolError(
                    'invalid_model_error',
                    'The model emitted an invalid error event.',
                  )
                }
                const retryAfterMs = event.retryAfterMs !== undefined && Number.isFinite(event.retryAfterMs)
                  ? Math.max(0, event.retryAfterMs)
                  : undefined
                const failure = normalizeModelFailure(event.failure)
                modelResponseError = new HarnessModelResponseError(
                  event.code ?? 'model_error',
                  event.message,
                  event.retryable === true,
                  undefined,
                  failure,
                  retryAfterMs,
                )
                break
              } else if (event.type === 'done') {
                if (event.finishReason !== undefined
                    && typeof event.finishReason !== 'string') {
                  throw new HarnessModelProtocolError(
                    'invalid_finish_reason',
                    'The model emitted a non-string finish reason.',
                  )
                }
                if (event.finishReason !== undefined
                    && this.config.transcript.maxFinishReasonCharacters !== null
                    && event.finishReason.length
                      > this.config.transcript.maxFinishReasonCharacters) {
                  throw new HarnessModelProtocolError(
                    'finish_reason_limit_exceeded',
                    `Model finish reason exceeded ${this.config.transcript.maxFinishReasonCharacters} durable characters.`,
                  )
                }
                completed = true
                finishReason = event.finishReason
                if (event.nextAction !== undefined
                    && !['complete', 'host_tools', 'provider_continuation', 'incomplete'].includes(event.nextAction)) {
                  throw new HarnessModelProtocolError('invalid_model_next_action', 'The model emitted an invalid next action.')
                }
                nextAction = event.nextAction
                discardUnfinishedToolDrafts = event.discardUnfinishedToolDrafts === true && nextAction === 'provider_continuation'
                incompleteOutcome = event.outcome === undefined ? undefined : decodeIncompleteOutcome(event.outcome)
                if (nextAction === 'incomplete' && incompleteOutcome === undefined) {
                  incompleteOutcome = Object.freeze({ status: 'incomplete', reason: 'provider_activity_incomplete', retryable: true })
                }
              } else {
                throw new HarnessModelProtocolError(
                  'unknown_model_event',
                  'The model emitted an unknown event.',
                )
              }
            }
            if (modelResponseError) throw modelResponseError
            if (!completed) {
              throw new HarnessModelProtocolError(
                'model_stream_incomplete',
                'The model stream ended without a done event.',
              )
            }
            const hadUnfinishedToolDraft = toolPartIds.size !== callIds.size
            if (hadUnfinishedToolDraft) {
              if (!discardUnfinishedToolDrafts && (nextAction !== 'incomplete' || incompleteOutcome === undefined)) {
                throw new HarnessModelProtocolError('tool_call_incomplete', 'The model completed with unfinished tool-call arguments.')
              }
              // Only confirmed calls belong in the transcript after an interruption or truncation.
              let kept = 0
              for (const part of assistantParts) {
                if (part.type !== 'tool_call' || callIds.has(part.callId)) assistantParts[kept++] = part
              }
              assistantParts.length = kept
            }
            if (atomic) {
              if (calls.length > 0 && input.finalOutput?.toolMode !== 'available') {
                throw new HarnessModelProtocolError(
                  'final_output_tool_call_conflict',
                  'A structured final output cannot be combined with tool calls.',
                )
              }
              if (
                finalOutput === undefined
                && calls.length === 0
                && nextAction !== 'provider_continuation'
                && !(input.finalOutput?.toolMode === 'available' && incompleteOutcome)
              ) {
                throw new HarnessModelResponseError(
                  'final_output_missing',
                  'The model completed without the requested structured final output.',
                  true,
                  Object.freeze({ contractName: input.finalOutput.name }),
                )
              }
              uncommittedProviderContinuation = providerContinuation
              for (const projection of buffered) {
                throwIfAborted(signal)
                if (projection.type === 'text_delta') {
                  uncommittedText += projection.delta
                  uncommittedAssistantParts.push(Object.freeze({ type: 'text' as const, text: projection.delta }))
                  attemptProjectionEmitted = true
                } else if (projection.type === 'reasoning_delta') {
                  uncommittedReasoning += projection.delta
                  uncommittedAssistantParts.push(Object.freeze({ type: 'reasoning' as const, text: projection.delta }))
                  attemptProjectionEmitted = true
                } else if (projection.type === 'model_metadata') {
                  uncommittedModelMetadata = Object.freeze([
                    ...uncommittedModelMetadata,
                    projection.metadata,
                  ])
                  attemptProjectionEmitted = true
                } else if (projection.type === 'provider_activity') {
                  const byId = new Map(uncommittedProviderActivities.map((activity) => [activity.id, activity]))
                  byId.set(projection.activity.id, projection.activity)
                  uncommittedProviderActivities = Object.freeze([...byId.values()])
                  if (!uncommittedAssistantParts.some((part) => part.type === 'provider_activity' && part.activityId === projection.activity.id)) {
                    uncommittedAssistantParts.push(Object.freeze({ type: 'provider_activity' as const, activityId: projection.activity.id }))
                  }
                  attemptProjectionEmitted = true
                } else {
                  attemptProjectionEmitted = true
                }
                yield Object.freeze({ ...base(), ...projection })
              }
              throwIfAborted(signal)
            }
            if (commands?.started) {
              if (calls.length !== 1 || hadUnfinishedToolDraft || incompleteOutcome || discardUnfinishedToolDrafts
                || nextAction === 'incomplete' || finishReason !== 'tool_calls' || steeringInputs.size) {
                throw new HarnessModelProtocolError('stream_interrupted', 'Missing a complete tool response after independent actions.')
              }
              await commands.finish(calls[0]!)
            } else await commands?.cancel()
            commands = undefined
            modelResult = Object.freeze({
              presentedSettlementRevision,
              steeringInputs: [...steeringInputs.values()],
              text,
              reasoning,
              assistantParts: Object.freeze([...assistantParts]),
              providerActivities: Object.freeze([...providerActivities.values()].map((activity) => (
                incompleteOutcome !== undefined && (activity.status === 'running' || activity.status === 'waiting_for_continuation')
                  ? Object.freeze({ ...activity, status: 'incomplete' as const }) : activity
              ))),
              ...(hadUnfinishedToolDraft ? { hadUnfinishedToolDraft: true } : {}),
              ...(nextAction === undefined ? {} : { nextAction }),
              ...(incompleteOutcome === undefined ? {} : { outcome: incompleteOutcome }),
              ...(providerContinuation === undefined ? {} : { providerContinuation }),
              modelMetadata: Object.freeze([...modelMetadata]),
              toolCalls: Object.freeze(calls),
              ...(finalOutput === undefined ? {} : { finalOutput }),
              ...(finishReason === undefined ? {} : { finishReason }),
            })
            measuredInput = canMeasureInput && requestInputTokens && !incompleteOutcome && !hadUnfinishedToolDraft
              && nextAction !== 'provider_continuation' && providerActivities.size === 0
              ? { session: requestSession, messageCount: request.messages.length, context: request.context,
                  tools: request.tools, inputTokens: requestInputTokens }
              : undefined
            break
          } catch (error) {
            const partial = commands?.started
            await commands?.cancel()
            commands = undefined
            if (partial) {
              // A provider retry or a truncated-argument recovery would replay
              // effects already audited by the host. Fail this attempt closed.
              throw new HarnessModelProtocolError('stream_interrupted',
                'Independent commands may already have run. Inspect their results and the current state before any further input. Do not replay the batch.')
            }
            measuredInput = undefined
            if (storageWriteFailed || error instanceof HarnessStorageWriteError) throw error
            failedSampling = { error, attemptProjectionEmitted: attemptProjectionEmitted || attemptSideEffectObserved }
            const providerContextOverflow = error instanceof HarnessModelResponseError
              && error.failure?.kind === 'context_window_exceeded'
            const resetAttempt = async () => {
              continuationActivities.clear()
              for (const [key, activity] of priorContinuationActivities) continuationActivities.set(key, activity)
              if (pendingAssistantId) {
                session = await persist(() => this.saveRevision(session!, {
                  turns: replaceTurn(session!.turns, turn!.id, current => {
                    if (current.pendingAssistant?.id !== pendingAssistantId) return current
                    const { pendingAssistant: _pending, ...rest } = current
                    return Object.freeze(retainedFilterPrefix ? { ...rest, pendingAssistant: retainedFilterPrefix } : rest)
                  }),
                }))
              }
              uncommittedText = ''
              uncommittedReasoning = ''
              uncommittedAssistantParts = []
              uncommittedProviderActivities = Object.freeze([])
              uncommittedProviderContinuation = undefined
              uncommittedModelMetadata = Object.freeze([])
              uncommittedToolCalls = Object.freeze([])
            }
            const resetEvent = (reason: 'context_overflow_compaction' | 'transient_retry') => Object.freeze({
              ...base(), type: 'attempt_reset' as const, requestId, modelTurn: lease.modelTurn, attempt: modelAttempt, reason,
            })
            if (providerContextOverflow) {
              if (isCancellation(error, signal)
                  || attemptSideEffectObserved
                  || providerOverflowRecoveryUsed) throw error
              // Without a compactor there is no recovery action to perform.
              // Preserve the Provider's factual overflow instead of replacing
              // it with a locally invented "compaction unavailable" error.
              if (!this.compactor) throw error
              providerOverflowRecoveryUsed = true
              const overflowCompaction = await persist(() => this.compactIfNeeded(
                session!,
                input,
                context,
                definitions,
                signal,
                'provider_overflow',
              ))
              session = overflowCompaction.session
              if (!overflowCompaction.checkpoint) {
                throw error
              }
              await resetAttempt()
              if (attemptProjectionEmitted) yield resetEvent('context_overflow_compaction')
              yield Object.freeze({
                ...base(),
                type: 'context_compacted' as const,
                checkpoint: overflowCompaction.checkpoint,
              })
              retryAttempt = 1
              continue modelRequestLoop
            }
            const allowUnclassified = this.config.retry.allowUnclassified
              ?? (this.config.retry.maxAttempts !== null)
            const offline = error instanceof HarnessModelResponseError && error.failure?.kind === 'network_unreachable'
            if (offline) unreachableStartedAt ??= this.services.now()
            else { unreachableStartedAt = undefined; unreachableRetries = 0 }
            const remainingWindow = offline && unreachableStartedAt !== undefined
              ? (this.config.retry.maxUnreachableWindowMs ?? 0) - (this.services.now() - unreachableStartedAt) : 0
            if (isCancellation(error, signal)
                || attemptSideEffectObserved
                || !isRetryableModelError(error, allowUnclassified)
                || offline && Boolean(this.config.retry.maxUnreachableWindowMs) && remainingWindow <= 0
                || remainingWindow <= 0 && this.config.retry.maxAttempts !== null && retryAttempt >= this.config.retry.maxAttempts) throw error
            await resetAttempt()
            if (attemptProjectionEmitted) yield resetEvent('transient_retry')
            const delayCap = remainingWindow > 0 ? Math.min(15_000, remainingWindow) : this.config.retry.maxDelayMs
            const backoffMs = Math.min(delayCap, this.config.retry.baseDelayMs * 2 ** (remainingWindow > 0 ? unreachableRetries : retryAttempt - 1))
            const jitter = 1 + (Math.random() * 2 - 1) * this.config.retry.jitterRatio
            const delayMs = Math.max(
              Math.min(delayCap, Math.round(backoffMs * jitter)),
              error instanceof HarnessModelResponseError ? error.retryAfterMs ?? 0 : 0,
            )
            const retryAt = this.services.now() + delayMs
            yield Object.freeze({
              ...base(),
              type: 'retry_scheduled' as const,
              attempt: modelAttempt + 1,
              delayMs,
              retryAt,
              message: errorMessage(error),
              ...(() => {
                const code = offline ? 'network_unreachable' : errorCode(error)
                return code === undefined ? {} : { code }
              })(),
            })
            await this.services.sleep(delayMs, signal)
            if (remainingWindow > 0) unreachableRetries += 1
            else retryAttempt += 1
          }
        }
        if (!modelResult) {
          throw new HarnessModelProtocolError(
            'model_retry_exhausted',
            'The model request exhausted its retry budget.',
          )
        }
        pendingRecoveryInstruction = undefined

        const reasoningExhaustedWithoutOutput = definitions.length > 0
          && modelResult.hadUnfinishedToolDraft !== true
          && !modelResult.text.trim()
          && Boolean(modelResult.reasoning)
        const reason = modelResult.outcome?.reason
        const canContinue = modelResult.outcome?.retryable === true && modelResult.toolCalls.length === 0
          && (!input.finalOutput || input.finalOutput.toolMode === 'available')
          && (this.config.toolLoop.maxModelTurns === null || lease.modelTurn < this.config.toolLoop.maxModelTurns)
        const visibleText = Boolean(modelResult.text.trim())
        const recoverFilter = canContinue && (reason === 'content_filter' || reason === 'recitation')
          && contentFilterRecoveriesUsed < this.config.toolLoop.maxContentFilterRecoveries
        if (!recoverFilter && (reason === 'content_filter' || reason === 'recitation') && contentFilterRecoveriesUsed > 0
            && contentFilterRecoveriesUsed >= this.config.toolLoop.maxContentFilterRecoveries && modelResult.outcome) {
          modelResult = { ...modelResult, outcome: { ...modelResult.outcome, retryable: false } }
        }
        const recoverLength = canContinue && truncatedToolCallRecoveriesUsed < this.config.toolLoop.maxTruncatedToolCallRecoveries
          && (reason === 'malformed_function_call' && definitions.length > 0
            || reason === 'max_tokens' && (modelResult.hadUnfinishedToolDraft || reasoningExhaustedWithoutOutput || visibleText))
        let recoverOverflow = false
        if (canContinue && reason === 'model_context_window_exceeded' && !providerOverflowRecoveryUsed && this.compactor && !input.finalOutput) {
          providerOverflowRecoveryUsed = true
          const compacted = await persist(() => this.compactIfNeeded(session!, input, context, definitions, signal, 'provider_overflow'))
          session = compacted.session
          if (compacted.checkpoint) {
            recoverOverflow = true
            yield Object.freeze({ ...base(), type: 'context_compacted' as const, checkpoint: compacted.checkpoint })
          }
        }
        const recoverIncomplete = recoverFilter || recoverLength || recoverOverflow
        const keepPrefix = visibleText && (recoverFilter && contentFilterRecoveriesUsed === 0
          || recoverOverflow || recoverLength && (!modelResult.hadUnfinishedToolDraft || reason === 'malformed_function_call'))

        if (modelResult.outcome && !recoverIncomplete && pendingTools.running) {
          internalController.abort(new HarnessAbortError('The Provider ended this turn incomplete.'))
          yield* await drainPendingTools()
        }
        const deferAcceptedSteering = modelResult.toolCalls.some(call => !call.async)
        const acceptedSteering = !deferAcceptedSteering && modelResult.steeringInputs?.length ? await receiveSteering(modelResult.steeringInputs) : []
        const needsContinuation = modelResult.nextAction === 'provider_continuation'
        const hasUnpresentedResults = settlementRevision > modelResult.presentedSettlementRevision
        steeringBoundaryOpen = !needsContinuation
        if (needsContinuation && modelResult.providerContinuation === undefined) {
          throw new HarnessModelProtocolError('provider_continuation_missing', 'A Provider continuation requires durable protocol state.')
        }
        if (modelResult.nextAction === 'host_tools' && modelResult.toolCalls.length === 0) {
          throw new HarnessModelProtocolError('host_tools_missing', 'The model requested Host tools without a call.')
        }
        const providerFinished = modelResult.outcome === undefined && modelResult.toolCalls.length === 0 && !needsContinuation
        // All buffered projections have been delivered. A Host settlement failure
        // can retain this validated sample without publishing a successful turn.
        uncommittedFinalOutput = providerFinished && !hasUnpresentedResults && !pendingTools.pendingIds.length
          ? modelResult.finalOutput : undefined
        let finalSteering = providerFinished ? await receiveSteering() : []
        let stopContext: readonly HarnessExternalContext[] = []
        if (providerFinished && !hasUnpresentedResults && !finalSteering.length && !pendingTools.pendingIds.length && input.lifecycle?.beforeStop) {
          stopContext = normalizeContext(await input.lifecycle.beforeStop({ sessionId: session.id, turnId: turn.id, session, signal, lastAssistantText: modelResult.finalOutput?.canonicalJson ?? modelResult.text, stopHookActive }))
          throwIfAborted(signal)
          // Input accepted while an extension was checking completion takes priority.
          finalSteering = await receiveSteering()
          if (stopContext.length) {
            context = Object.freeze([...context, ...stopContext])
            stopHookActive = true
          }
        }
        const splitBoundaryOutcome = modelResult.outcome !== undefined && !recoverIncomplete
          && [...boundarySteering.keys()].some(id => uncommittedSteering.has(id))
        const terminalAssistant = !splitBoundaryOutcome && !recoverIncomplete && modelResult.toolCalls.length === 0 && !needsContinuation && (!hasUnpresentedResults || modelResult.outcome !== undefined) && finalSteering.length === 0 && pendingTools.pendingIds.length === 0 && stopContext.length === 0
        // A Stop hook, steering input or a tool result can require another sample
        // after the provider validates an answer. Keep its canonical text available
        // for revision; only a completed turn may publish a final-output receipt.
        const finalOutput = terminalAssistant && !modelResult.outcome ? modelResult.finalOutput : undefined
        uncommittedFinalOutput = finalOutput
        const draftText = !finalOutput && !modelResult.text ? modelResult.finalOutput?.canonicalJson : undefined
        const formattedOutput = modelResult.text
          ? formatAssistantOutput(modelResult.assistantParts, modelResult.text, input.formatAssistantText)
          : undefined
        const assistantText = formattedOutput ? formattedOutput.text : draftText
        const formattedParts = formattedOutput ? formattedOutput.parts : modelResult.assistantParts
        const assistantMetadata = terminalAssistant
          ? resolveTerminalAssistantMetadata()
          : undefined
        if (finalOutput) throwIfAborted(signal)
        samplingUncommitted = false
        const reservedAssistantId = reserveAssistantMessageId(terminalAssistant)
        const assistant = Object.freeze({
          id: reservedAssistantId.id,
          role: 'assistant' as const,
          content: Object.freeze(assistantText
            ? [Object.freeze({ type: 'text' as const, text: assistantText })]
            : []),
          createdAt: this.services.now(),
          ...(modelResult.reasoning ? { reasoning: modelResult.reasoning } : {}),
          assistantParts: draftText
            ? Object.freeze([...modelResult.assistantParts, Object.freeze({ type: 'text' as const, text: draftText })])
            : formattedParts,
          ...(modelResult.providerActivities.length ? { providerActivities: modelResult.providerActivities } : {}),
          ...(modelResult.outcome === undefined
            ? {}
            : {
                ...(recoverIncomplete ? {} : { outcome: modelResult.outcome }),
                ...(keepPrefix
                  ? {}
                  : { modelVisibility: 'history_only' as const }),
              }),
          ...(modelResult.providerContinuation === undefined ? {} : {
            providerContinuation: modelResult.providerContinuation,
          }),
          ...(modelResult.finishReason === undefined
            ? {} : { finishReason: modelResult.finishReason }),
          ...(modelResult.modelMetadata.length === 0
            ? {} : { modelMetadata: modelResult.modelMetadata }),
          ...(finalOutput === undefined ? {} : { finalOutput }),
          ...(modelResult.toolCalls.length === 0
            ? {} : { toolCalls: modelResult.toolCalls }),
          ...(assistantMetadata === undefined ? {} : { metadata: assistantMetadata }),
        })
        const stagePrefix = Boolean(recoverFilter && keepPrefix)
        const previous = retainedFilterPrefix && (recoverFilter && contentFilterRecoveriesUsed > 0
          ? Object.freeze({ ...retainedFilterPrefix, modelVisibility: 'history_only' as const }) : retainedFilterPrefix)
        session = await persist(() => this.appendTurnMessages(session!, turn!.id, [
          ...(previous ? [previous] : []), ...(stagePrefix ? [] : [assistant]), ...acceptedSteering, ...finalSteering,
        ], stagePrefix ? assistant : undefined, finalOutput ? projectTerminalSession : undefined))
        retainedFilterPrefix = stagePrefix ? assistant : undefined
        uncommittedFinalOutput = undefined
        reservedAssistantId.commit()
        queueInputReceipts(acceptedSteering)
        queueInputReceipts(finalSteering)
        uncommittedText = ''
        uncommittedReasoning = ''
        uncommittedAssistantParts = []
        uncommittedProviderActivities = Object.freeze([])
        uncommittedProviderContinuation = undefined
        uncommittedModelMetadata = Object.freeze([])
        uncommittedToolCalls = Object.freeze([])

        if (recoverFilter) {
          contentFilterRecoveriesUsed += 1
          pendingRecoveryInstruction = reason === 'recitation' ? RECITATION_RECOVERY_INSTRUCTION
            : contentFilterRecoveriesUsed === 1 ? CONTENT_FILTER_RECOVERY_INSTRUCTION : REPEATED_CONTENT_FILTER_INSTRUCTION
          continue
        }
        if (recoverLength || recoverOverflow) {
          if (recoverLength) truncatedToolCallRecoveriesUsed += 1
          pendingRecoveryInstruction = reason === 'malformed_function_call' ? MALFORMED_TOOL_CALL_RECOVERY_INSTRUCTION
            : modelResult.hadUnfinishedToolDraft ? TRUNCATED_TOOL_CALL_RECOVERY_INSTRUCTION
              : reasoningExhaustedWithoutOutput ? EXHAUSTED_REASONING_RECOVERY_INSTRUCTION : TRUNCATED_TEXT_RECOVERY_INSTRUCTION
          continue
        }

        if (modelResult.outcome !== undefined && (modelResult.toolCalls.length > 0 || splitBoundaryOutcome)) {
          // There is no next boundary. Keep claimed inputs after the cancelled
          // calls and before the terminal receipt, without resampling.
          const claimed = splitBoundaryOutcome ? await receiveSteering([...uncommittedSteering.values()]) : []
          const cancelled = buildInterruptedModelMessages({
            id: assistant.id, text: '', reasoning: '', calls: modelResult.toolCalls,
            modelMetadata: [], modelVisibility: 'history_only',
          }, { now: this.services.now, createMessageId: allocateGeneratedMessageId }).slice(1)
          const outcomeMetadata = resolveTerminalAssistantMetadata()
          const reservedOutcomeAssistantId = reserveAssistantMessageId(true)
          session = await persist(() => this.appendTurnMessages(session!, turn!.id, [
            ...cancelled, ...claimed,
            Object.freeze({
              id: reservedOutcomeAssistantId.id, role: 'assistant' as const,
              content: Object.freeze([]), createdAt: this.services.now(),
              outcome: modelResult!.outcome!, modelVisibility: 'history_only' as const,
              ...(outcomeMetadata === undefined ? {} : { metadata: terminalAssistantMetadata }),
            }),
          ]))
          reservedOutcomeAssistantId.commit()
          for (const message of claimed) uncommittedSteering.delete(message.id)
          for (const inputMessage of claimed) yield Object.freeze({ ...base(), type: 'input_accepted' as const, inputMessage, session })
        }
        if (finalSteering.length || stopContext.length) continue
        if (!modelResult.outcome && !modelResult.toolCalls.length && hasUnpresentedResults) continue
        if (!modelResult.outcome && modelResult.toolCalls.length === 0 && !needsContinuation && pendingTools.pendingIds.length) {
          yield Object.freeze({ ...base(), type: 'tools_waiting' as const, callIds: pendingTools.pendingIds })
          while (pendingTools.pendingIds.length && !pendingTools.hasReady) {
            await pendingTools.wait(signal)
            throwIfAborted(signal)
            const messages = await receiveSteering()
            if (messages.length) {
              session = await persist(() => appendDuringSampling(messages))
              queueInputReceipts(messages)
              break
            }
          }
          continue
        }
        if (modelResult.outcome !== undefined || (modelResult.toolCalls.length === 0 && !needsContinuation)) {
          if (!finalOutput) session = await persist(() => this.terminalizeTurn(session!, turn!.id, 'completed', undefined, modelResult.outcome, projectTerminalSession))
          terminal = true
          releaseAdmission()
          if (finalOutput) yield Object.freeze({ ...base(), type: 'final_output', output: finalOutput })
          yield Object.freeze({
            ...base(),
            type: 'turn_completed' as const,
            ...(modelResult.outcome === undefined ? {} : { outcome: modelResult.outcome }),
            ...(modelResult.finishReason === undefined
              ? {} : { finishReason: modelResult.finishReason }),
            session,
          })
          return
        }

        if (modelResult.toolCalls.length === 0 && needsContinuation) continue

        // Async calls retain their original identity while later sampling runs.
        // Synchronous calls still establish a barrier; no result is fabricated.
        pendingTools.start(toolLoop, lease, modelResult.toolCalls, modelResult.providerActivities.some(
          activity => activity.status === 'running' || activity.status === 'waiting_for_continuation',
        ), namedOverlap)
        while (pendingTools.hasBlocking || pendingTools.hasReady) {
          const event = pendingTools.shift()
          if (event) yield await commitToolEvent(event)
          else await pendingTools.wait(signal)
          throwIfAborted(signal)
        }
        if (deferAcceptedSteering && modelResult.steeringInputs?.length) {
          const messages = await receiveSteering(modelResult.steeringInputs)
          session = await persist(() => appendDuringSampling(messages))
          queueInputReceipts(messages)
        }
        // A host may acknowledge a fully settled one-step task without another
        // provider sample. Never accept a delta, an async/nested result or a
        // failed/unknown delivery. The ordinary stop hook can still veto it.
        const only = modelResult.toolCalls[0]
        if (input.lifecycle?.toolReceipt && lease.modelTurn === 1 && modelAttempt === 1
          && only && !only.async && modelResult.toolCalls.length === 1 && !input.finalOutput
          && !needsContinuation && !modelResult.providerActivities.length && !modelResult.providerContinuation
          && !pendingTools.pendingIds.length && !pendingTools.hasReady && !pendingSteering.size
          && !acceptedSteering.length && !modelResult.steeringInputs?.length
          && session.messages.at(-2)?.id === assistant.id) {
          const settled = session.messages.at(-1)
          if (settled?.toolResult?.callId === only.id && settled.toolResult.toolName === only.name
            && settled.toolResult.status === 'completed' && !settled.toolResult.isError
            && settled.metadata?.handlerStarted === true && !await collectSteering()) {
            const receipt = input.lifecycle.toolReceipt({ sessionId: session.id, turnId: turn.id, session, signal, call: only })
            if (receipt?.trim()) {
              const extra = normalizeContext(await input.lifecycle.beforeStop?.({
                sessionId: session.id, turnId: turn.id, session, signal, lastAssistantText: receipt, stopHookActive,
              }) ?? [])
              throwIfAborted(signal)
              if (extra.length) {
                context = Object.freeze([...context, ...extra])
                stopHookActive = true
                continue
              }
              if (await collectSteering()) continue
              throwIfAborted(signal)
              const metadata = resolveTerminalAssistantMetadata()
              const reserved = reserveAssistantMessageId(true)
              const part = Object.freeze({ type: 'text' as const, text: receipt })
              session = await persist(() => this.appendTurnMessages(session!, turn!.id, [
                Object.freeze({ id: reserved.id, role: 'assistant' as const, createdAt: this.services.now(),
                  content: Object.freeze([part]), assistantParts: Object.freeze([part]),
                  ...(metadata === undefined ? {} : { metadata }) }),
              ]))
              reserved.commit()
              session = await persist(() => this.terminalizeTurn(session!, turn!.id, 'completed', undefined, undefined, projectTerminalSession))
              terminal = true
              releaseAdmission()
              yield Object.freeze({ ...base(), type: 'turn_completed' as const, session })
              return
            }
          }
        }
        // An uncertain effect remains an uncertain tool result. Give the model
        // the evidence without replaying the call or ending unrelated work.
      }
    } catch (caughtError) {
      try {
        const wasCancelled = signal.aborted
        if (pendingTools.running) internalController.abort(caughtError)
        if (session && turn && !storageWriteFailed) yield* await drainPendingTools()
        const error = !(caughtError instanceof HarnessStorageWriteError)
          && signal.aborted && signal.reason instanceof HarnessTurnInterruptedError
          ? signal.reason : caughtError
        if (!session || !turn) throw error
        if (storageWriteFailed
            || error instanceof HarnessStorageWriteError
              && terminalAssistantMetadataFailure?.error !== error) throw error
        const terminalMetadataFailure = terminalAssistantMetadataFailure?.error === error
          ? terminalAssistantMetadataFailure : undefined
        const interruptedOutcome: Readonly<HarnessIncompleteOutcome> | undefined = failedSampling !== undefined
          && failedSampling.error === error && (uncommittedProviderActivities.length > 0
          || (samplingUncommitted && Boolean(input.hostedTools?.length))) && !wasCancelled
          ? Object.freeze({ status: 'incomplete', reason: 'provider_activity_interrupted',
              message: `${errorCode(error) ? `[${errorCode(error)}] ` : ''}${errorMessage(error)}`, retryable: true })
          : undefined
        // Keep partial output before the native input, but reserve the bound
        // terminal id and the incomplete receipt for after the last input.
        const splitReceipt = interruptedOutcome !== undefined && uncommittedSteering.size > 0
        if (splitReceipt) await persistInterruptedOutputIfNeeded(undefined, true)
        else await persistInterruptedOutputIfNeeded(interruptedOutcome)
        // The next checkpoint can be interrupted after an in-sample claim
        // was committed. Ordinary inputs still require that checkpoint.
        const committedClaims = pendingInputReceipts.filter(receipt => receipt.claimed).map(receipt => receipt.inputMessage)
        for (const inputMessage of [...committedClaims, ...await retainNativeInputs()]) {
          yield Object.freeze({ ...base(), type: 'input_accepted' as const, inputMessage, session })
        }
        if (interruptedOutcome !== undefined) {
          if (splitReceipt) await persistInterruptedOutputIfNeeded(interruptedOutcome)
          session = await persist(() => this.terminalizeTurn(session!, turn!.id, 'completed', undefined, interruptedOutcome, projectTerminalSession))
          terminal = true
          releaseAdmission()
          yield Object.freeze({ ...base(), type: 'turn_completed' as const, outcome: interruptedOutcome, session })
          return
        }
        if ((wasCancelled || error instanceof HarnessAbortError) && !(error instanceof HarnessTurnInterruptedError)) {
          session = await persist(() => this.terminalizeTurn(
            session!,
            turn!.id,
            'cancelled',
            terminalAssistantMetadataFailure?.diagnostic,
            undefined,
            projectTerminalSession,
          ))
          terminal = true
          releaseAdmission()
          yield Object.freeze({
            ...base(),
            type: 'turn_cancelled' as const,
            session,
          })
          return
        }
        const code = terminalMetadataFailure?.diagnostic.code ?? errorCode(error)
        const message = errorMessage(error)
        const modelDetails = error instanceof HarnessModelResponseError
          ? error.details
          : undefined
        const details = terminalAssistantMetadataFailure === undefined
          ? modelDetails
          : Object.freeze({
            ...modelDetails,
            terminalAssistantMetadataError: terminalAssistantMetadataFailure.diagnostic,
          })
        const retryable = error instanceof HarnessModelResponseError
          ? error.retryable
          : undefined
        const checkpointRetryable = (
          retryable === true
          || (retryable === undefined && isRetryableModelError(error, false))
        )
          && failedSampling !== undefined
          && failedSampling.error === error
          && !sampledWithPendingPrefix
          && failedSampling.attemptProjectionEmitted !== true
          && session.turns.find((candidate) => candidate.id === turn!.id)?.samplingCheckpoint !== undefined
        session = await persist(() => this.terminalizeTurn(session!, turn!.id, 'failed', {
          ...(code === undefined ? {} : { code }),
          message,
          ...(checkpointRetryable ? { retryable: true } : {}),
        }, undefined, projectTerminalSession))
        terminal = true
        releaseAdmission()
        yield Object.freeze({
          ...base(),
          type: 'turn_failed' as const,
          ...(code === undefined ? {} : { code }),
          message,
          ...(retryable === undefined ? {} : { retryable }),
          ...(details === undefined ? {} : { details }),
          session,
        })
      } catch (settlementError) {
        catchThrew = true
        throw settlementError
      }
    } finally {
      try {
        await commands?.cancel()
        if (!terminal && !catchThrew && session && turn) {
          await finalizeAbandonedTurn()
        }
      } finally {
        releaseAdmission()
      }
    }
  }
}

/** Plans the existing recovery operation against a validated session view. */
export function planHarnessInterruptedSessionRecovery(
  snapshot: HarnessSessionSnapshot,
  services: Pick<HarnessRuntimeServices, 'now' | 'createId'>,
  externallyReservedMessageIds: ReadonlySet<string> = new Set(),
): HarnessSessionSnapshot {
  const session = decodeHarnessSessionSnapshotBoundary(snapshot)
  const runningTurns = session.turns.filter((turn) => turn.status === 'running')
  if (runningTurns.length === 0) return session
  const occupiedMessageIds = new Set(session.messages.map((message) => message.id))
  for (const turn of session.turns) {
    occupiedMessageIds.add(turn.inputMessageId)
    for (const outputMessageId of turn.outputMessageIds) {
      occupiedMessageIds.add(outputMessageId)
    }
    if (turn.assistantMessageId !== undefined) {
      occupiedMessageIds.add(turn.assistantMessageId)
    }
    if (turn.pendingAssistant !== undefined) occupiedMessageIds.add(turn.pendingAssistant.id)
  }
  for (const id of externallyReservedMessageIds) occupiedMessageIds.add(id)
  const createRecoveryMessageId = (): string => reserveIdentity(
    undefined,
    'message',
    'recoveryMessageId',
    occupiedMessageIds,
    services,
  )

  const runningTurnByOutputMessage = new Map<string, string>()
  const runningTurnOutputMessageIds = new Map<string, ReadonlySet<string>>()
  for (const turn of runningTurns) {
    runningTurnOutputMessageIds.set(turn.id, new Set(turn.outputMessageIds))
    for (const messageId of turn.outputMessageIds) {
      runningTurnByOutputMessage.set(messageId, turn.id)
    }
  }
  const recoveredMessageIds = new Map<string, string[]>()
  const insertions = new Map<number, HarnessMessage[]>()
  for (const [messageIndex, message] of session.messages.entries()) {
    const ownerTurnId = runningTurnByOutputMessage.get(message.id)
    if (!ownerTurnId || !message.toolCalls?.length) continue
    const callsById = new Map(message.toolCalls.map((call) => [call.id, call]))
    const callIds = new Set(callsById.keys())
    const settledCallIds = new Set<string>()
    const ownerOutputIds = runningTurnOutputMessageIds.get(ownerTurnId)!
    const asynchronous = message.toolCalls.some(call => call.async)
    const steeringIds = new Set(session.turns.find(turn => turn.id === ownerTurnId)?.steeringMessageIds ?? [])
    let insertionIndex = messageIndex
    for (let index = messageIndex + 1; index < session.messages.length; index += 1) {
      const candidate = session.messages[index]
      if (!candidate || !ownerOutputIds.has(candidate.id) && !(asynchronous && steeringIds.has(candidate.id))
          || !asynchronous && candidate.role === 'assistant' && candidate.modelVisibility !== 'history_only') break
      insertionIndex = index
      if (candidate.role !== 'tool' || !candidate.toolResult || !callIds.has(candidate.toolResult.callId)) continue
      const expectedCall = callsById.get(candidate.toolResult.callId)
      if (expectedCall?.name === candidate.toolResult.toolName) {
        settledCallIds.add(candidate.toolResult.callId)
      }
    }
    for (const call of message.toolCalls) {
      if (settledCallIds.has(call.id)) continue
      const result = interruptedToolResult(call.name)
      const childCalls = new Map<string, { callId: string; toolName: string; status: HarnessToolResult['status'] }>()
      for (let index = messageIndex + 1; index <= insertionIndex; index += 1) {
        const candidate = session.messages[index]!
        if (readHarnessNestedToolSource(candidate)?.parentCallId !== call.id) continue
        for (const child of candidate.toolCalls ?? []) childCalls.set(child.id, { callId: child.id, toolName: child.name, status: 'indeterminate' })
        if (candidate.toolResult) {
          const child = childCalls.get(candidate.toolResult.callId)
          if (child) child.status = candidate.toolResult.status
        }
      }
      const id = createRecoveryMessageId()
      const additions = insertions.get(insertionIndex) ?? []
      additions.push(Object.freeze({
          id,
          role: 'tool' as const,
          content: childCalls.size ? [...result.content, { type: 'text' as const, text: JSON.stringify({ childToolResults: [...childCalls.values()] }) }] : result.content,
          createdAt: services.now(),
          ...(message.modelVisibility === undefined ? {} : { modelVisibility: message.modelVisibility }),
          toolResult: Object.freeze({
            callId: call.id,
            toolName: call.name,
            status: result.status,
            isError: true,
          }),
        metadata: { ...result.metadata, ...(readHarnessNestedToolSource(message) ? { [HARNESS_NESTED_TOOL_METADATA_KEY]: message.metadata![HARNESS_NESTED_TOOL_METADATA_KEY]! } : {}) },
      }))
      insertions.set(insertionIndex, additions)
      const recovered = recoveredMessageIds.get(ownerTurnId) ?? []
      recovered.push(id)
      recoveredMessageIds.set(ownerTurnId, recovered)
    }
  }
  const recoveredMessages = session.messages.flatMap((message, index) => {
    const additions = insertions.get(index) ?? []
    return [message, ...additions.filter(addition => readHarnessNestedToolSource(addition)), ...additions.filter(addition => !readHarnessNestedToolSource(addition))]
  })

  const completedAt = services.now()
  const recoveredOutcomes = new Map<string, HarnessIncompleteOutcome>()
  for (const turn of runningTurns) {
    const pending = turn.pendingAssistant
    if (pending !== undefined) {
      const outcome = pending.metadata?.streamingTextCheckpoint === true ? undefined : Object.freeze({
        status: 'incomplete' as const, reason: 'provider_activity_interrupted',
        message: 'The process stopped before the Provider request completed.', retryable: true,
      })
      if (outcome) recoveredOutcomes.set(turn.id, outcome)
      const pendingId = !pending.toolCalls?.length && turn.assistantMessageId !== undefined
        ? turn.assistantMessageId : pending.id
      const additions = buildInterruptedModelMessages({
        id: pendingId,
        text: pending.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(''),
        reasoning: pending.reasoning ?? '',
        ...(pending.assistantParts === undefined ? {} : { assistantParts: pending.assistantParts }),
        providerActivities: (pending.providerActivities ?? []).map((activity) => (
          activity.status === 'running' || activity.status === 'waiting_for_continuation'
            ? Object.freeze({ ...activity, status: 'incomplete' as const }) : activity
        )),
        ...(pending.providerContinuation === undefined ? {} : { providerContinuation: pending.providerContinuation }),
        calls: pending.toolCalls ?? [], modelMetadata: pending.modelMetadata ?? [],
        ...(outcome ? { outcome } : {}), modelVisibility: 'history_only',
        metadata: mergeAssistantMetadata(turn.assistantMetadata, true) ?? {},
      }, { now: services.now, createMessageId: createRecoveryMessageId })
      recoveredMessages.push(...additions)
      recoveredMessageIds.set(turn.id, [
        ...(recoveredMessageIds.get(turn.id) ?? []), ...additions.map((message) => message.id),
      ])
    }
    if (turn.assistantMessageId === undefined) continue
    const existingAssistant = recoveredMessages.find(
      (message) => message.id === turn.assistantMessageId,
    )
    if (existingAssistant) {
      if (existingAssistant.role !== 'assistant'
          || (!turn.outputMessageIds.includes(existingAssistant.id)
            && !recoveredMessageIds.get(turn.id)?.includes(existingAssistant.id))) {
        throw new TypeError(
          `assistantMessageId ${JSON.stringify(turn.assistantMessageId)} does not identify an assistant message.`,
        )
      }
      continue
    }
    const metadata = mergeAssistantMetadata(turn.assistantMetadata, true)
    recoveredMessages.push(Object.freeze({
      id: turn.assistantMessageId,
      role: 'assistant' as const,
      content: Object.freeze([]),
      createdAt: completedAt,
      modelVisibility: 'history_only' as const,
      ...(recoveredOutcomes.has(turn.id) ? { outcome: recoveredOutcomes.get(turn.id)! } : {}),
      ...(metadata === undefined ? {} : { metadata }),
    }))
    const recovered = recoveredMessageIds.get(turn.id) ?? []
    recovered.push(turn.assistantMessageId)
    recoveredMessageIds.set(turn.id, recovered)
  }
  const messages = Object.freeze(recoveredMessages)

  const turns = Object.freeze(session.turns.map((turn) => {
    if (turn.status !== 'running') return turn
    const recovered = recoveredMessageIds.get(turn.id) ?? []
    const outputIds = new Set([...turn.outputMessageIds, ...recovered])
    const { pendingAssistant: _pendingAssistant, ...settledTurn } = turn
    const outcome = recoveredOutcomes.get(turn.id)
    return Object.freeze({
      ...settledTurn,
      status: outcome === undefined ? 'failed' as const : 'completed' as const,
      completedAt,
      outputMessageIds: Object.freeze(messages.filter(message => outputIds.has(message.id)).map(message => message.id)),
      ...(outcome === undefined ? { error: Object.freeze({
        code: 'interrupted_turn_recovered',
        message: 'The previous process stopped before this turn completed.',
      }) } : { outcome }),
    })
  }))
  return decodeHarnessSessionSnapshotRevision({
    ...session,
    messages,
    turns,
    revision: session.revision + 1,
    updatedAt: services.now(),
  }, session)
}

export function createHarnessCore(
  options: Readonly<CreateHarnessCoreOptions>,
): HarnessCore {
  return new HarnessCoreRuntime(options)
}
