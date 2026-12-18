// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import {
  SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  type SelectionAiPersistedRunRequest,
  type SelectionAiPersistedRunSelectionEditPlan,
  type SelectionAiPersistedRunTerminalResult,
} from '@shared/selection-ai/selectionAiPersistedRun'
import type Database from 'better-sqlite3'
import {
  commitCanonicalAssistantTurnTerminal,
  CanonicalAssistantTurnCommitError,
  type CanonicalAssistantTurnTerminalCommitResult,
} from '../../persistence/database/canonical-assistant-turn-commit'
import {
  getDb,
  getMessagesByIds,
  type DbMessage,
} from '../../persistence/database/app-database'
import {
  assertSelectionAiPersistedRunTerminalAdmissionInDatabase,
  assertStoredSelectionAiPersistedRunAdmissionInDatabase,
  createSelectionAiPersistedRunRequestDigest,
  deriveSelectionAiPersistedRunMessageIds,
  type SelectionAiPersistedRunAdmissionResult,
} from '../../persistence/database/selection-ai-persisted-run-admission'
import {
  createSelectionAiPersistedOutputEvidence,
  createSelectionAiSelectionBoundEditPlan,
} from './selection-ai-persisted-output'
import type { SelectionAiPersistedProviderCompletion } from './selection-ai-persisted-provider-completion'

const TERMINAL_METADATA_KEY = 'selectionAiPersistedRunTerminal'
const SHA256_PATTERN = /^[a-f0-9]{64}$/u
const MAX_TERMINAL_ERROR_CODE_BYTES = 256
const MAX_TERMINAL_ERROR_MESSAGE_BYTES = 4096

type SelectionAiPersistedTerminalOutcome =
  | SelectionAiPersistedProviderCompletion
  | Readonly<{ status: 'cancelled' }>

export interface SelectionAiPersistedTerminalSettlement {
  readonly terminalResult: SelectionAiPersistedRunTerminalResult
  readonly mutation?: CanonicalAssistantTurnTerminalCommitResult
}

export class SelectionAiPersistedTerminalError extends Error {
  constructor(
    readonly code:
      | 'selection_ai_persisted_terminal_invalid_input'
      | 'selection_ai_persisted_terminal_missing_admission'
      | 'selection_ai_persisted_terminal_corrupt',
  ) {
    super(code)
    this.name = 'SelectionAiPersistedTerminalError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function boundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string'
    && Boolean(value.trim())
    && Buffer.byteLength(value, 'utf8') <= maxBytes
}

function assertProviderOutcome(outcome: SelectionAiPersistedProviderCompletion): void {
  if (
    !SHA256_PATTERN.test(outcome.rawOutputSha256)
    || !Number.isSafeInteger(outcome.rawOutputBytes)
    || outcome.rawOutputBytes < 0
  ) {
    throw new SelectionAiPersistedTerminalError(
      'selection_ai_persisted_terminal_invalid_input',
    )
  }
  if (outcome.status === 'completed') {
    if (typeof outcome.normalizedResultText !== 'string' || outcome.normalizedResultText.length === 0) {
      throw new SelectionAiPersistedTerminalError(
        'selection_ai_persisted_terminal_invalid_input',
      )
    }
    return
  }
  if (
    !boundedText(outcome.errorCode, MAX_TERMINAL_ERROR_CODE_BYTES)
    || !boundedText(outcome.errorMessage, MAX_TERMINAL_ERROR_MESSAGE_BYTES)
    || typeof outcome.retryable !== 'boolean'
  ) {
    throw new SelectionAiPersistedTerminalError(
      'selection_ai_persisted_terminal_invalid_input',
    )
  }
}

function safeTimestamp(now: () => number): number {
  const timestamp = now()
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new SelectionAiPersistedTerminalError(
      'selection_ai_persisted_terminal_invalid_input',
    )
  }
  return timestamp
}

function terminalMetadata(
  requestId: string,
  runId: string,
  requestDigest: string,
  outcome: SelectionAiPersistedTerminalOutcome,
): Readonly<Record<string, unknown>> {
  return {
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    requestId,
    runId,
    requestDigest,
    status: outcome.status,
    ...('rawOutputSha256' in outcome
      ? {
          rawOutputSha256: outcome.rawOutputSha256,
          rawOutputBytes: outcome.rawOutputBytes,
        }
      : {}),
    ...(outcome.status === 'failed'
      ? {
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
          retryable: outcome.retryable,
        }
      : {}),
    ...(outcome.status === 'completed' && outcome.documentEditPlan
      ? { documentEditPlan: outcome.documentEditPlan }
      : {}),
  }
}

function assistantTerminalMetadata(input: Readonly<{
  runId: string
  surface: SelectionAiPersistedRunRequest['surface']
  executionSessionId: string
  terminal: Readonly<Record<string, unknown>>
}>): Readonly<Record<string, unknown>> {
  return {
    selectionAiRunId: input.runId,
    surface: input.surface,
    executionSessionId: input.executionSessionId,
    [TERMINAL_METADATA_KEY]: input.terminal,
  }
}

function parseSelectionBoundEditPlan(
  value: unknown,
  expectedMarkdown: string,
): SelectionAiPersistedRunSelectionEditPlan | null {
  if (
    !isRecord(value)
    || Object.keys(value).length !== 2
    || !Object.keys(value).every((key) => ['version', 'operations'].includes(key))
    || value.version !== 'hongbaoshu.document-edit-plan.v1'
  ) return null
  if (!Array.isArray(value.operations) || value.operations.length !== 1) return null
  const operation = value.operations[0]
  if (
    !isRecord(operation)
    || Object.keys(operation).length !== 4
    || !Object.keys(operation).every((key) => [
      'id', 'type', 'target', 'markdown',
    ].includes(key))
    || operation.id !== 'replaceSelection-1'
    || operation.type !== 'replaceSelection'
    || operation.markdown !== expectedMarkdown
    || !isRecord(operation.target)
    || Object.keys(operation.target).length !== 2
    || !Object.keys(operation.target).every((key) => ['kind', 'quote'].includes(key))
    || operation.target.kind !== 'selection'
    || typeof operation.target.quote !== 'string'
  ) {
    return null
  }
  return {
    version: 'hongbaoshu.document-edit-plan.v1',
    operations: [{
      id: 'replaceSelection-1',
      type: 'replaceSelection',
      target: { kind: 'selection', quote: operation.target.quote },
      markdown: expectedMarkdown,
    }],
  }
}

function parseMessageMetadata(message: DbMessage): Record<string, unknown> {
  if (message.role !== 'assistant' || !message.isComplete || !message.metadata) {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  try {
    const parsed = JSON.parse(message.metadata) as unknown
    if (!isRecord(parsed)) throw new Error('metadata_not_record')
    return parsed
  } catch {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
}

function readTerminalMetadata(
  message: DbMessage,
  identity: Readonly<{
    requestId: string
    runId: string
    requestDigest: string
    surface: SelectionAiPersistedRunRequest['surface']
    sessionId: string
    userMessageId: string
    assistantMessageId: string
  }>,
): Record<string, unknown> {
  const metadata = parseMessageMetadata(message)
  const terminal = metadata[TERMINAL_METADATA_KEY]
  const surface = metadata.surface
  const metadataKeys = Object.keys(metadata)
  if (
    !isRecord(terminal)
    || terminal.schemaVersion !== SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
    || terminal.requestId !== identity.requestId
    || terminal.runId !== identity.runId
    || terminal.requestDigest !== identity.requestDigest
    || metadata.selectionAiRunId !== identity.runId
    || metadata.executionSessionId !== identity.sessionId
    || message.sessionId !== identity.sessionId
    || (surface !== 'skill' && surface !== 'plan' && surface !== 'documents')
    || surface !== identity.surface
    || (terminal.status !== 'completed'
      && terminal.status !== 'failed'
      && terminal.status !== 'cancelled')
  ) {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  const terminalKeys = Object.keys(terminal)
  const expectedTerminalKeys = terminal.status === 'failed'
    ? [
        'schemaVersion', 'requestId', 'runId', 'requestDigest', 'status',
        'rawOutputSha256', 'rawOutputBytes', 'errorCode', 'errorMessage', 'retryable',
      ]
    : terminal.status === 'completed'
      ? [
          'schemaVersion', 'requestId', 'runId', 'requestDigest', 'status',
          'rawOutputSha256', 'rawOutputBytes',
          ...(terminal.documentEditPlan === undefined ? [] : ['documentEditPlan']),
        ]
      : ['schemaVersion', 'requestId', 'runId', 'requestDigest', 'status']
  if (
    terminalKeys.length !== expectedTerminalKeys.length
    || terminalKeys.some((key) => !expectedTerminalKeys.includes(key))
    || metadataKeys.length !== (terminal.status === 'failed' ? 6 : 5)
    || metadataKeys.some((key) => ![
      'selectionAiRunId',
      'surface',
      'executionSessionId',
      TERMINAL_METADATA_KEY,
      'turnSettlement',
      ...(terminal.status === 'failed' ? ['turnError'] : []),
    ].includes(key))
  ) {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  const hasDigest = Object.prototype.hasOwnProperty.call(terminal, 'rawOutputSha256')
  const hasByteCount = Object.prototype.hasOwnProperty.call(terminal, 'rawOutputBytes')
  if (terminal.status === 'cancelled' ? hasDigest || hasByteCount : !hasDigest || !hasByteCount) {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  if (hasDigest) {
    if (
      typeof terminal.rawOutputSha256 !== 'string'
      || !SHA256_PATTERN.test(terminal.rawOutputSha256)
      || !Number.isSafeInteger(terminal.rawOutputBytes)
      || (terminal.rawOutputBytes as number) < 0
    ) {
      throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
    }
  }
  const settlement = metadata.turnSettlement
  const expectedSettlement = terminal.status === 'completed'
    ? 'normal'
    : terminal.status === 'failed'
      ? 'error'
      : 'cancel'
  if (
    !isRecord(settlement)
    || settlement.version !== 1
    || settlement.status !== expectedSettlement
    || settlement.requestId !== identity.requestId
    || settlement.userMessageId !== identity.userMessageId
    || settlement.assistantMessageId !== identity.assistantMessageId
    || settlement.settledAt !== message.timestamp
    || message.id !== identity.assistantMessageId
  ) {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  const settlementKeys = Object.keys(settlement)
  const expectedReason = terminal.status === 'failed'
    ? terminal.errorCode
    : terminal.status === 'cancelled'
      ? 'selection_ai_cancelled'
      : undefined
  const expectedSettlementKeys = [
    'version', 'status', 'assistantMessageId', 'settledAt', 'metadataDigest',
    'requestId', 'userMessageId',
    ...(expectedReason === undefined ? [] : ['reason']),
  ]
  const terminalMetadataJson = JSON.stringify(assistantTerminalMetadata({
    runId: identity.runId,
    surface,
    executionSessionId: identity.sessionId,
    terminal,
  }))
  const expectedDigest = `sha256:${createHash('sha256').update(terminalMetadataJson).digest('hex')}`
  if (
    settlementKeys.length !== expectedSettlementKeys.length
    || settlementKeys.some((key) => !expectedSettlementKeys.includes(key))
    || settlement.metadataDigest !== expectedDigest
    || settlement.reason !== expectedReason
  ) {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  if (terminal.status === 'failed') {
    const turnError = metadata.turnError
    if (
      !isRecord(turnError)
      || Object.keys(turnError).length !== 3
      || turnError.code !== terminal.errorCode
      || turnError.message !== terminal.errorMessage
      || turnError.retryable !== terminal.retryable
    ) {
      throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
    }
  }
  return terminal
}

function projectTerminalResult(
  message: DbMessage,
  identity: Readonly<{
    requestId: string
    runId: string
    requestDigest: string
    surface: SelectionAiPersistedRunRequest['surface']
    sessionId: string
    userMessageId: string
    assistantMessageId: string
  }>,
  request?: Readonly<SelectionAiPersistedRunRequest>,
): SelectionAiPersistedRunTerminalResult {
  const terminal = readTerminalMetadata(message, identity)
  const base = {
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    requestId: identity.requestId,
    runId: identity.runId,
    executionSessionId: identity.sessionId,
  } as const
  if (terminal.status === 'completed') {
    if (typeof message.content !== 'string' || message.content.length === 0) {
      throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
    }
    let persistedPlan = terminal.documentEditPlan === undefined
      ? null
      : parseSelectionBoundEditPlan(terminal.documentEditPlan, message.content)
    if (terminal.documentEditPlan !== undefined && !persistedPlan) {
      throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
    }
    if (request && persistedPlan) {
      if (request.surface !== 'documents' || request.outputMode !== 'replacement') {
        throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
      }
      const quote = persistedPlan.operations[0].target.quote
      if (quote !== request.selection.text) {
        // Older snapshots trimmed the quote even though admission hashed the
        // exact original text. Recover only from that same durable request.
        if (quote !== request.selection.text.trim() || createSelectionAiPersistedRunRequestDigest(request) !== identity.requestDigest) {
          throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
        }
        persistedPlan = createSelectionAiSelectionBoundEditPlan({ markdown: message.content, selectionText: request.selection.text })
      }
    }
    return {
      ...base,
      status: 'completed',
      normalizedResultText: message.content,
      ...(persistedPlan
        ? { documentEditPlan: persistedPlan }
        : request?.surface === 'documents' && request.outputMode === 'replacement'
        ? {
            documentEditPlan: createSelectionAiSelectionBoundEditPlan({
              markdown: message.content,
              selectionText: request.selection.text,
            }),
          }
        : {}),
    }
  }
  if (terminal.status === 'cancelled') {
    if (message.content !== '') {
      throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
    }
    return {
      ...base,
      status: 'cancelled',
      reasonCode: 'selection_ai_cancelled',
    }
  }
  if (
    !boundedText(terminal.errorCode, MAX_TERMINAL_ERROR_CODE_BYTES)
    || !boundedText(terminal.errorMessage, MAX_TERMINAL_ERROR_MESSAGE_BYTES)
    || typeof terminal.retryable !== 'boolean'
  ) {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  if (message.content !== '') {
    throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
  }
  return {
    ...base,
    status: 'failed',
    errorCode: terminal.errorCode,
    errorMessage: terminal.errorMessage,
    retryable: terminal.retryable,
  }
}

export function readSelectionAiPersistedTerminal(input: Readonly<{
  requestId: string
  executionSessionId: string
  runId: string
  request?: Readonly<SelectionAiPersistedRunRequest>
}>): SelectionAiPersistedRunTerminalResult | null {
  const database = getDb()
  return database.transaction(() => {
    let stored: ReturnType<typeof assertStoredSelectionAiPersistedRunAdmissionInDatabase>
    try {
      stored = assertStoredSelectionAiPersistedRunAdmissionInDatabase(database, input)
    } catch {
      throw new SelectionAiPersistedTerminalError(
        'selection_ai_persisted_terminal_missing_admission',
      )
    }
    if (
      input.request
      && (
        input.request.requestId !== stored.admission.requestId
        || input.request.newSessionId !== stored.admission.sessionId
        || input.request.runId !== stored.admission.runId
        || input.request.surface !== stored.admission.surface
      )
    ) {
      throw new SelectionAiPersistedTerminalError(
        'selection_ai_persisted_terminal_missing_admission',
      )
    }
    const message = getMessagesByIds(
      stored.admission.sessionId,
      [stored.admission.assistantMessageId],
    )[0]
    return message
      ? projectTerminalResult(message, {
          ...input,
          requestDigest: stored.admission.requestDigest,
          surface: stored.admission.surface,
          sessionId: stored.admission.sessionId,
          userMessageId: stored.admission.userMessageId,
          assistantMessageId: stored.admission.assistantMessageId,
        }, input.request)
      : null
  })()
}

function terminalCommitInput(input: Readonly<{
  request: Readonly<SelectionAiPersistedRunRequest>
  admission: Readonly<SelectionAiPersistedRunAdmissionResult>
  outcome: SelectionAiPersistedProviderCompletion
  timestamp: number
}>) {
  const { request, admission, outcome, timestamp } = input
  assertProviderOutcome(outcome)
  const messageIds = deriveSelectionAiPersistedRunMessageIds(request.newSessionId)
  if (
    admission.requestId !== request.requestId
    || admission.runId !== request.runId
    || admission.sessionId !== request.newSessionId
    || admission.userMessageId !== messageIds.userMessageId
    || admission.assistantMessageId !== messageIds.assistantMessageId
  ) {
    throw new SelectionAiPersistedTerminalError(
      'selection_ai_persisted_terminal_invalid_input',
    )
  }
  const failed = outcome.status === 'failed'
  let persistedOutcome = outcome
  if (outcome.status === 'completed') {
    const completedOutcome = {
      status: outcome.status,
      normalizedResultText: outcome.normalizedResultText,
      rawOutputSha256: outcome.rawOutputSha256,
      rawOutputBytes: outcome.rawOutputBytes,
    } as const
    if (request.surface === 'documents' && request.outputMode === 'replacement') {
      persistedOutcome = {
        ...completedOutcome,
        documentEditPlan: createSelectionAiSelectionBoundEditPlan({
          markdown: outcome.normalizedResultText,
          selectionText: request.selection.text,
        }),
      }
    } else {
      persistedOutcome = completedOutcome
    }
  }
  return {
    sessionId: request.newSessionId,
    assistantMessageId: admission.assistantMessageId,
    settlement: failed ? 'error' as const : 'normal' as const,
    content: failed ? '' : outcome.normalizedResultText,
    timestamp,
    requestId: request.requestId,
    userMessageId: admission.userMessageId,
    ...(failed ? { reason: outcome.errorCode } : {}),
    backendType: request.routeRequest.backendType,
    modelId: request.routeRequest.model ?? null,
    modelLabel: request.routeRequest.model ?? null,
    providerLabel: request.routeRequest.backendType === 'native_agent'
      ? request.routeRequest.apiProvider ?? null
      : request.routeRequest.backendType,
    agentName: null,
    metadata: assistantTerminalMetadata({
      runId: request.runId,
      surface: request.surface,
      executionSessionId: request.newSessionId,
      terminal: terminalMetadata(
        request.requestId,
        request.runId,
        admission.requestDigest,
        persistedOutcome,
      ),
    }),
    ...(failed
      ? {
          turnError: {
            code: outcome.errorCode,
            message: outcome.errorMessage,
            retryable: outcome.retryable,
          },
        }
      : {}),
  }
}

function settleAfterPossibleRace(input: Readonly<{
  requestId: string
  executionSessionId: string
  runId: string
  request?: Readonly<SelectionAiPersistedRunRequest>
  commit: () => CanonicalAssistantTurnTerminalCommitResult
}>): SelectionAiPersistedTerminalSettlement {
  try {
    const mutation = input.commit()
    const terminalResult = readSelectionAiPersistedTerminal(input)
    if (!terminalResult) {
      throw new SelectionAiPersistedTerminalError('selection_ai_persisted_terminal_corrupt')
    }
    return { terminalResult, mutation }
  } catch (error) {
    if (
      !(error instanceof CanonicalAssistantTurnCommitError)
      || error.code !== 'assistant_turn_terminal_replay_diverged'
    ) {
      throw error
    }
    const terminalResult = readSelectionAiPersistedTerminal(input)
    if (!terminalResult) throw error
    return { terminalResult }
  }
}

export function settleSelectionAiPersistedProviderCompletion(input: Readonly<{
  request: Readonly<SelectionAiPersistedRunRequest>
  admission: Readonly<SelectionAiPersistedRunAdmissionResult>
  outcome: SelectionAiPersistedProviderCompletion
  now?: () => number
}>): SelectionAiPersistedTerminalSettlement {
  const existing = readSelectionAiPersistedTerminal({
    requestId: input.request.requestId,
    executionSessionId: input.request.newSessionId,
    runId: input.request.runId,
    request: input.request,
  })
  if (existing) return { terminalResult: existing }
  const timestamp = Math.max(
    safeTimestamp(input.now ?? Date.now),
    input.admission.timestamp,
  )
  return settleAfterPossibleRace({
    requestId: input.request.requestId,
    executionSessionId: input.request.newSessionId,
    runId: input.request.runId,
    request: input.request,
    commit: () => {
      const database = getDb()
      return database.transaction(() => {
        try {
          assertSelectionAiPersistedRunTerminalAdmissionInDatabase(database, {
            request: input.request,
            admission: input.admission,
          })
        } catch {
          throw new SelectionAiPersistedTerminalError(
            'selection_ai_persisted_terminal_missing_admission',
          )
        }
        return commitCanonicalAssistantTurnTerminal(terminalCommitInput({
          request: input.request,
          admission: input.admission,
          outcome: input.outcome,
          timestamp,
        }))
      })()
    },
  })
}

function readCancellationAdmission(input: Readonly<{
  requestId: string
  executionSessionId: string
  runId: string
}>, database: Database.Database): Readonly<{
  userMessageId: string
  assistantMessageId: string
  backendType: SelectionAiPersistedRunRequest['routeRequest']['backendType'] | null
  modelId: string | null
  providerLabel: string | null
  surface: SelectionAiPersistedRunRequest['surface']
  sessionId: string
  requestDigest: string
  userTimestamp: number
}> {
  let stored: ReturnType<typeof assertStoredSelectionAiPersistedRunAdmissionInDatabase>
  try {
    stored = assertStoredSelectionAiPersistedRunAdmissionInDatabase(database, input)
  } catch {
    throw new SelectionAiPersistedTerminalError(
      'selection_ai_persisted_terminal_missing_admission',
    )
  }
  const sessionMetadata = isRecord(stored.session.metadata) ? stored.session.metadata : null
  const preferredBackendType = sessionMetadata?.preferredBackendType
  const backendType = preferredBackendType === 'native_agent'
    || preferredBackendType === 'claude_code'
    || preferredBackendType === 'codex'
    || preferredBackendType === 'grok_build'
    ? preferredBackendType
    : null
  const preferredModelId = sessionMetadata?.preferredModelId
  const modelId = typeof preferredModelId === 'string' && preferredModelId.trim()
    ? preferredModelId
    : null
  const preferredApiProvider = sessionMetadata?.preferredApiProvider
  const providerLabel = backendType === 'native_agent'
    ? typeof preferredApiProvider === 'string' && preferredApiProvider.trim()
      ? preferredApiProvider
      : null
    : backendType
  return {
    userMessageId: stored.admission.userMessageId,
    assistantMessageId: stored.admission.assistantMessageId,
    backendType,
    modelId,
    providerLabel,
    surface: stored.admission.surface,
    sessionId: stored.admission.sessionId,
    requestDigest: stored.admission.requestDigest,
    userTimestamp: stored.userTimestamp,
  }
}

export function settleSelectionAiPersistedCancellation(input: Readonly<{
  requestId: string
  executionSessionId: string
  runId: string
  now?: () => number
}>): SelectionAiPersistedTerminalSettlement {
  const existing = readSelectionAiPersistedTerminal(input)
  if (existing) return { terminalResult: existing }
  const requestedTimestamp = safeTimestamp(input.now ?? Date.now)
  const outcome = { status: 'cancelled' as const }
  return settleAfterPossibleRace({
    ...input,
    commit: () => {
      const database = getDb()
      return database.transaction(() => {
        const messageIds = readCancellationAdmission(input, database)
        return commitCanonicalAssistantTurnTerminal({
          sessionId: messageIds.sessionId,
          assistantMessageId: messageIds.assistantMessageId,
          settlement: 'cancel',
          content: '',
          timestamp: Math.max(requestedTimestamp, messageIds.userTimestamp),
          requestId: input.requestId,
          userMessageId: messageIds.userMessageId,
          reason: 'selection_ai_cancelled',
          backendType: messageIds.backendType,
          modelId: messageIds.modelId,
          modelLabel: messageIds.modelId,
          providerLabel: messageIds.providerLabel,
          agentName: null,
          metadata: assistantTerminalMetadata({
            runId: input.runId,
            surface: messageIds.surface,
            executionSessionId: messageIds.sessionId,
            terminal: terminalMetadata(
              input.requestId,
              input.runId,
              messageIds.requestDigest,
              outcome,
            ),
          }),
        })
      })()
    },
  })
}

export function settleInterruptedSelectionAiPersistedRun(input: Readonly<{
  requestId: string
  executionSessionId: string
  runId: string
  now?: () => number
}>): SelectionAiPersistedTerminalSettlement {
  const existing = readSelectionAiPersistedTerminal(input)
  if (existing) return { terminalResult: existing }
  const requestedTimestamp = safeTimestamp(input.now ?? Date.now)
  const outcome: SelectionAiPersistedProviderCompletion = {
    status: 'failed',
    errorCode: 'selection_ai_interrupted_before_terminal',
    errorMessage: 'Selection AI was interrupted before its result was safely persisted.',
    retryable: true,
    ...createSelectionAiPersistedOutputEvidence(''),
  }
  return settleAfterPossibleRace({
    ...input,
    commit: () => {
      const database = getDb()
      return database.transaction(() => {
        const admission = readCancellationAdmission(input, database)
        return commitCanonicalAssistantTurnTerminal({
          sessionId: admission.sessionId,
          assistantMessageId: admission.assistantMessageId,
          settlement: 'error',
          content: '',
          timestamp: Math.max(requestedTimestamp, admission.userTimestamp),
          requestId: input.requestId,
          userMessageId: admission.userMessageId,
          reason: outcome.errorCode,
          backendType: admission.backendType,
          modelId: admission.modelId,
          modelLabel: admission.modelId,
          providerLabel: admission.providerLabel,
          agentName: null,
          metadata: assistantTerminalMetadata({
            runId: input.runId,
            surface: admission.surface,
            executionSessionId: admission.sessionId,
            terminal: terminalMetadata(
              input.requestId,
              input.runId,
              admission.requestDigest,
              outcome,
            ),
          }),
          turnError: {
            code: outcome.errorCode,
            message: outcome.errorMessage,
            retryable: outcome.retryable,
          },
        })
      })()
    },
  })
}

/** Converts user-only admissions left by a dead Main process into stable failures. */
export function recoverInterruptedSelectionAiPersistedRuns(): readonly Readonly<
  CanonicalAssistantTurnTerminalCommitResult
>[] {
  const database = getDb()
  const rows = database.prepare(`
    SELECT id, metadata
    FROM sessions
    WHERE metadata IS NOT NULL
  `).all() as Array<{ id: string; metadata: string }>
  const mutations: CanonicalAssistantTurnTerminalCommitResult[] = []
  for (const row of rows) {
    let marker: unknown = null
    try {
      const metadata = JSON.parse(row.metadata) as unknown
      marker = isRecord(metadata)
        ? metadata[SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]
        : null
    } catch {
      marker = null
    }
    if (
      !isRecord(marker)
      || marker.sessionId !== row.id
      || typeof marker.requestId !== 'string'
      || typeof marker.runId !== 'string'
    ) continue
    try {
      const settlement = settleInterruptedSelectionAiPersistedRun({
        requestId: marker.requestId,
        executionSessionId: marker.sessionId,
        runId: marker.runId,
      })
      if (settlement.mutation) mutations.push(settlement.mutation)
    } catch (error) {
      console.warn('[SelectionAiPersistedRun] Failed to recover interrupted admission:', error)
    }
  }
  return Object.freeze(mutations)
}
