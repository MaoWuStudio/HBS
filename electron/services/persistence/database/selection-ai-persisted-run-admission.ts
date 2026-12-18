// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import type Database from 'better-sqlite3'

import {
  SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  parseSelectionAiPersistedRunRequest,
  type SelectionAiPersistedRunRequest,
} from '@shared/selection-ai/selectionAiPersistedRun'
import {
  getSessionHistoryLineageHead,
  materializeSessionHistoryRollout,
} from './session-history-lineage'
import { requireContextCompactionSessionHistoryState } from './context-compaction-schema'
import {
  getDb,
  getSessionByIdFromDatabase,
  isSessionTrashedMetadata,
  type DbSession,
  type DbSessionHistoryMutationResult,
} from './app-database'
import {
  admitCanonicalUserTurnInDatabase,
  CanonicalUserTurnAdmissionError,
  issueSelectionAiCanonicalUserAdmissionAuthority,
} from './canonical-user-turn-admission'
import {
  assertHarnessSessionTranscriptOwnerInDatabase,
  stringifyHarnessTranscriptOwnerSeededMetadata,
} from './harness-session-transcript-owner'
import { initializeNewSessionInfrastructureInDatabase } from './new-session-infrastructure'
import {
  commitSelectionAiPersistedRunCreateAuthority,
  validateSelectionAiPersistedRunCreateAuthority,
} from '../../chat/selection-ai/selection-ai-persisted-run-identity'

const REQUEST_DIGEST_DOMAIN = 'hbs.selection-ai.persisted-run.admission.v1\0'
const MAIN_ISSUED_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
export interface SelectionAiPersistedRunAdmissionMetadata {
  readonly schemaVersion: SelectionAiPersistedRunRequest['schemaVersion']
  readonly requestId: string
  readonly sessionId: string
  readonly runId: string
  readonly requestDigest: string
  readonly surface: SelectionAiPersistedRunRequest['surface']
  readonly outputMode: SelectionAiPersistedRunRequest['outputMode']
  readonly userMessageId: string
  readonly assistantMessageId: string
}

export interface SelectionAiPersistedRunAdmissionInput {
  readonly request: Readonly<SelectionAiPersistedRunRequest>
  /** Opaque one-shot authority issued and consumed entirely inside Main. */
  readonly createAuthority?: unknown
}

export interface SelectionAiPersistedRunAdmissionOptions {
  readonly now?: () => number
}

export interface SelectionAiPersistedRunAdmissionResult
  extends DbSessionHistoryMutationResult {
  readonly status: 'fresh' | 'exact_replay'
  readonly session: DbSession
  readonly requestId: string
  readonly runId: string
  readonly requestDigest: string
  readonly userMessageId: string
  readonly assistantMessageId: string
  readonly timestamp: number
}

export class SelectionAiPersistedRunAdmissionError extends Error {
  constructor(
    readonly code:
      | 'selection_ai_persisted_run_invalid_request'
      | 'selection_ai_persisted_run_create_authority_required'
      | 'selection_ai_persisted_run_replay_diverged'
      | 'selection_ai_persisted_run_timestamp_invalid',
  ) {
    super(code)
    this.name = 'SelectionAiPersistedRunAdmissionError'
  }
}

export function createSelectionAiPersistedRunRequestDigest(
  request: Readonly<SelectionAiPersistedRunRequest>,
): string {
  const normalized = parseSelectionAiPersistedRunRequest(request)
  if (!normalized) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_invalid_request',
    )
  }
  return createHash('sha256')
    .update(REQUEST_DIGEST_DOMAIN)
    .update(JSON.stringify(normalized))
    .digest('hex')
}

export function deriveSelectionAiPersistedRunMessageIds(sessionId: string): Readonly<{
  userMessageId: string
  assistantMessageId: string
}> {
  return Object.freeze({
    userMessageId: `selection-ai:${sessionId}:user`,
    assistantMessageId: `selection-ai:${sessionId}:assistant`,
  })
}

function admissionMetadata(
  request: Readonly<SelectionAiPersistedRunRequest>,
  requestDigest: string,
  messageIds: ReturnType<typeof deriveSelectionAiPersistedRunMessageIds>,
): Readonly<SelectionAiPersistedRunAdmissionMetadata> {
  return Object.freeze({
    schemaVersion: request.schemaVersion,
    requestId: request.requestId,
    sessionId: request.newSessionId,
    runId: request.runId,
    requestDigest,
    surface: request.surface,
    outputMode: request.outputMode,
    userMessageId: messageIds.userMessageId,
    assistantMessageId: messageIds.assistantMessageId,
  })
}

function buildSessionMetadata(
  request: Readonly<SelectionAiPersistedRunRequest>,
  admission: Readonly<SelectionAiPersistedRunAdmissionMetadata>,
): Record<string, unknown> {
  const run = {
    runId: request.runId,
    surface: request.surface,
  }
  return {
    localToolSession: true,
    localToolSessionVersion: 1,
    preferredActiveView: 'chat',
    notificationPolicy: 'summary',
    preferredBackendType: request.routeRequest.backendType,
    ...(request.routeRequest.model
      ? { preferredModelId: request.routeRequest.model }
      : {}),
    ...(request.routeRequest.apiProvider
      ? {
          preferredApiProvider: request.routeRequest.apiProvider,
          apiProvider: request.routeRequest.apiProvider,
        }
      : {}),
    preferredThinkingTier: request.routeRequest.thinkingTier,
    surface: request.surface,
    localToolRun: {
      kind: 'selection-ai-run',
      ...run,
      allowedTools: [],
    },
    selectionAiRun: run,
    [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: admission,
  }
}

function buildUserDisplayContent(request: Readonly<SelectionAiPersistedRunRequest>): string {
  const surface = request.surface === 'skill'
    ? 'Skill'
    : request.surface === 'plan'
      ? 'Plan'
      : 'Documents'
  return [
    `${surface} 局部 AI`,
    '',
    '选区：',
    request.selection.text,
  ].join('\n')
}

function buildUserMetadata(
  request: Readonly<SelectionAiPersistedRunRequest>,
  admission: Readonly<SelectionAiPersistedRunAdmissionMetadata>,
): Record<string, unknown> {
  return {
    selectionAiRunId: request.runId,
    surface: request.surface,
    executionSessionId: request.newSessionId,
    [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: admission,
  }
}

function buildSessionTitle(request: Readonly<SelectionAiPersistedRunRequest>): string {
  return request.surface === 'skill'
    ? 'Skill Selection AI'
    : request.surface === 'plan'
      ? 'Plan Selection AI'
      : 'Documents Selection AI'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sameAdmissionMetadata(
  value: unknown,
  expected: Readonly<SelectionAiPersistedRunAdmissionMetadata>,
): boolean {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  return keys.length === Object.keys(expected).length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(expected, key))
    && expected.schemaVersion === value.schemaVersion
    && expected.requestId === value.requestId
    && expected.sessionId === value.sessionId
    && expected.runId === value.runId
    && expected.requestDigest === value.requestDigest
    && expected.surface === value.surface
    && expected.outputMode === value.outputMode
    && expected.userMessageId === value.userMessageId
    && expected.assistantMessageId === value.assistantMessageId
}

function parseStoredAdmissionMetadata(
  value: unknown,
): Readonly<SelectionAiPersistedRunAdmissionMetadata> | null {
  if (!isRecord(value)) return null
  const keys = Object.keys(value)
  if (
    keys.length !== 9
    || !keys.every((key) => [
      'schemaVersion',
      'requestId',
      'sessionId',
      'runId',
      'requestDigest',
      'surface',
      'outputMode',
      'userMessageId',
      'assistantMessageId',
    ].includes(key))
    || value.schemaVersion !== SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
    || typeof value.requestId !== 'string'
    || !MAIN_ISSUED_UUID_PATTERN.test(value.requestId)
    || typeof value.sessionId !== 'string'
    || !MAIN_ISSUED_UUID_PATTERN.test(value.sessionId)
    || value.sessionId === value.requestId
    || typeof value.runId !== 'string'
    || !value.runId.trim()
    || value.runId === value.requestId
    || value.runId === value.sessionId
    || typeof value.requestDigest !== 'string'
    || !/^[a-f0-9]{64}$/u.test(value.requestDigest)
    || (value.surface !== 'skill' && value.surface !== 'plan' && value.surface !== 'documents')
    || (value.outputMode !== 'replacement' && value.outputMode !== 'answer')
    || typeof value.userMessageId !== 'string'
    || typeof value.assistantMessageId !== 'string'
  ) return null
  return value as unknown as Readonly<SelectionAiPersistedRunAdmissionMetadata>
}

export function assertStoredSelectionAiPersistedRunAdmissionInDatabase(
  database: Database.Database,
  input: Readonly<{
    requestId: string
    executionSessionId: string
    runId: string
  }>,
): Readonly<{
  admission: Readonly<SelectionAiPersistedRunAdmissionMetadata>
  session: DbSession
  userTimestamp: number
}> {
  const session = getSessionByIdFromDatabase(database, input.executionSessionId)
  const admission = parseStoredAdmissionMetadata(
    isRecord(session?.metadata)
      ? session.metadata[SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]
      : null,
  )
  const messageIds = deriveSelectionAiPersistedRunMessageIds(input.executionSessionId)
  if (
    !session
    || isSessionTrashedMetadata(session.metadata)
    || !admission
    || session.id !== input.executionSessionId
    || admission.requestId !== input.requestId
    || admission.sessionId !== input.executionSessionId
    || admission.runId !== input.runId
    || admission.userMessageId !== messageIds.userMessageId
    || admission.assistantMessageId !== messageIds.assistantMessageId
  ) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  assertHarnessSessionTranscriptOwnerInDatabase(database, input.executionSessionId, 'legacy')
  const history = materializeSessionHistoryRollout(database, {
    sessionId: input.executionSessionId,
  })
  const user = history[0]
  const assistant = history[1]
  let userMetadata: unknown = null
  try {
    userMetadata = user?.metadata ? JSON.parse(user.metadata) : null
  } catch {
    userMetadata = null
  }
  if (
    (history.length !== 1 && history.length !== 2)
    || user?.id !== messageIds.userMessageId
    || user.role !== 'user'
    || !user.isComplete
    || !Number.isSafeInteger(user.timestamp)
    || user.timestamp < 0
    || !isRecord(userMetadata)
    || !sameAdmissionMetadata(
      userMetadata[SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY],
      admission,
    )
    || (assistant !== undefined && (
      assistant.id !== messageIds.assistantMessageId
      || assistant.role !== 'assistant'
      || !assistant.isComplete
    ))
  ) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  return { admission, session, userTimestamp: user.timestamp }
}

function assertExistingReplayInfrastructure(
  database: Database.Database,
  request: Readonly<SelectionAiPersistedRunRequest>,
  expectedAdmission: Readonly<SelectionAiPersistedRunAdmissionMetadata>,
): DbSession {
  const session = getSessionByIdFromDatabase(database, request.newSessionId)
  if (session) {
    assertHarnessSessionTranscriptOwnerInDatabase(database, request.newSessionId, 'legacy')
  }
  if (
    !session
    || isSessionTrashedMetadata(session.metadata)
    || !isRecord(session.metadata)
    || !sameAdmissionMetadata(
      session.metadata[SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY],
      expectedAdmission,
    )
  ) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  const security = database.prepare(`
    SELECT instance_id AS instanceId
    FROM session_security_instances
    WHERE session_id = ?
  `).get(request.newSessionId) as { instanceId?: unknown } | undefined
  if (typeof security?.instanceId !== 'string' || !/^[0-9a-f]{32}$/u.test(security.instanceId)) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  const historyState = requireContextCompactionSessionHistoryState(
    database,
    request.newSessionId,
  )
  if (historyState.revision < 1 || historyState.nextSequence < 2) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  const history = materializeSessionHistoryRollout(database, {
    sessionId: request.newSessionId,
  })
  const user = history[0]
  const assistant = history[1]
  let userMetadata: unknown = null
  try {
    userMetadata = user?.metadata ? JSON.parse(user.metadata) : null
  } catch {
    userMetadata = null
  }
  if (
    (history.length !== 1 && history.length !== 2)
    || user?.id !== expectedAdmission.userMessageId
    || user.role !== 'user'
    || !user.isComplete
    || !isRecord(userMetadata)
    || !sameAdmissionMetadata(
      userMetadata[SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY],
      expectedAdmission,
    )
    || (assistant !== undefined && (
      assistant.id !== expectedAdmission.assistantMessageId
      || assistant.role !== 'assistant'
      || !assistant.isComplete
    ))
  ) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  return session
}

function assertAdmissionResultMatches(
  admission: Readonly<SelectionAiPersistedRunAdmissionResult>,
  request: Readonly<SelectionAiPersistedRunRequest>,
  expected: Readonly<SelectionAiPersistedRunAdmissionMetadata>,
  requestDigest: string,
): void {
  if (
    admission.sessionId !== request.newSessionId
    || admission.requestId !== request.requestId
    || admission.runId !== request.runId
    || admission.requestDigest !== requestDigest
    || admission.userMessageId !== expected.userMessageId
    || admission.assistantMessageId !== expected.assistantMessageId
    || !Number.isSafeInteger(admission.timestamp)
    || admission.timestamp < 0
  ) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
}

/** Revalidates the complete Selection AI admission lineage inside a caller-owned transaction. */
export function assertSelectionAiPersistedRunTerminalAdmissionInDatabase(
  database: Database.Database,
  input: Readonly<{
    request: Readonly<SelectionAiPersistedRunRequest>
    admission: Readonly<SelectionAiPersistedRunAdmissionResult>
  }>,
): void {
  const requestDigest = createSelectionAiPersistedRunRequestDigest(input.request)
  const expected = admissionMetadata(
    input.request,
    requestDigest,
    deriveSelectionAiPersistedRunMessageIds(input.request.newSessionId),
  )
  assertAdmissionResultMatches(input.admission, input.request, expected, requestDigest)
  assertExistingReplayInfrastructure(database, input.request, expected)
  const replay = canonicalUserAdmission(database, input.request, expected)
  if (replay.status !== 'replayed') {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  const user = database.prepare(`
    SELECT timestamp
    FROM messages
    WHERE session_id = ? AND id = ? AND role = 'user' AND is_complete = 1
  `).get(input.request.newSessionId, expected.userMessageId) as {
    timestamp?: unknown
  } | undefined
  if (user?.timestamp !== input.admission.timestamp) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
}

function canonicalUserAdmission(
  database: Database.Database,
  request: Readonly<SelectionAiPersistedRunRequest>,
  admission: Readonly<SelectionAiPersistedRunAdmissionMetadata>,
  timestamp?: number,
) {
  try {
    return admitCanonicalUserTurnInDatabase(database, {
      sessionId: request.newSessionId,
      messageId: admission.userMessageId,
      displayContent: buildUserDisplayContent(request),
      modelContent: request.modelInput.userPrompt,
      attachments: [],
      canonicalMetadata: buildUserMetadata(request, admission),
      selectionAiOwnerAuthority: issueSelectionAiCanonicalUserAdmissionAuthority(
        request.newSessionId,
      ),
      ...(timestamp === undefined ? {} : { timestamp }),
    })
  } catch (error) {
    if (error instanceof CanonicalUserTurnAdmissionError) {
      throw new SelectionAiPersistedRunAdmissionError(
        'selection_ai_persisted_run_replay_diverged',
      )
    }
    throw error
  }
}

function result(
  database: Database.Database,
  base: ReturnType<typeof canonicalUserAdmission>,
  request: Readonly<SelectionAiPersistedRunRequest>,
  requestDigest: string,
  admission: Readonly<SelectionAiPersistedRunAdmissionMetadata>,
): SelectionAiPersistedRunAdmissionResult {
  const userMessage = database.prepare(`
    SELECT timestamp
    FROM messages
    WHERE session_id = ? AND id = ? AND role = 'user' AND is_complete = 1
  `).get(request.newSessionId, admission.userMessageId) as { timestamp?: unknown } | undefined
  if (
    typeof userMessage?.timestamp !== 'number'
    || !Number.isSafeInteger(userMessage.timestamp)
    || userMessage.timestamp < 0
  ) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_replay_diverged',
    )
  }
  return {
    ...base,
    status: base.status === 'inserted' ? 'fresh' : 'exact_replay',
    requestId: request.requestId,
    runId: request.runId,
    requestDigest,
    userMessageId: admission.userMessageId,
    assistantMessageId: admission.assistantMessageId,
    timestamp: userMessage.timestamp,
  }
}

/** Main-only atomic create-or-exact-replay boundary for persisted Selection AI. */
export function admitSelectionAiPersistedRun(
  input: Readonly<SelectionAiPersistedRunAdmissionInput>,
  options: Readonly<SelectionAiPersistedRunAdmissionOptions> = {},
): SelectionAiPersistedRunAdmissionResult {
  const request = parseSelectionAiPersistedRunRequest(input.request)
  if (
    !request
    || !MAIN_ISSUED_UUID_PATTERN.test(request.requestId)
    || !MAIN_ISSUED_UUID_PATTERN.test(request.newSessionId)
    || request.newSessionId === request.requestId
  ) {
    throw new SelectionAiPersistedRunAdmissionError(
      'selection_ai_persisted_run_invalid_request',
    )
  }
  const requestDigest = createSelectionAiPersistedRunRequestDigest(request)
  const messageIds = deriveSelectionAiPersistedRunMessageIds(request.newSessionId)
  const admission = admissionMetadata(request, requestDigest, messageIds)
  const database = getDb()

  const admitted = database.transaction(() => {
    const existing = getSessionByIdFromDatabase(database, request.newSessionId)
    if (existing) {
      assertExistingReplayInfrastructure(database, request, admission)
      const replay = canonicalUserAdmission(database, request, admission)
      if (replay.status !== 'replayed') {
        throw new SelectionAiPersistedRunAdmissionError(
          'selection_ai_persisted_run_replay_diverged',
        )
      }
      return result(database, replay, request, requestDigest, admission)
    }
    if (!validateSelectionAiPersistedRunCreateAuthority(input.createAuthority, request)) {
      throw new SelectionAiPersistedRunAdmissionError(
        'selection_ai_persisted_run_create_authority_required',
      )
    }

    let timestamp: number
    try {
      timestamp = (options.now ?? Date.now)()
    } catch {
      throw new SelectionAiPersistedRunAdmissionError(
        'selection_ai_persisted_run_timestamp_invalid',
      )
    }
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
      throw new SelectionAiPersistedRunAdmissionError(
        'selection_ai_persisted_run_timestamp_invalid',
      )
    }
    const sessionMetadata = buildSessionMetadata(request, admission)
    const initialized = initializeNewSessionInfrastructureInDatabase(database, {
      id: request.newSessionId,
      title: buildSessionTitle(request),
      createdAt: timestamp,
      updatedAt: timestamp,
      metadataJson: stringifyHarnessTranscriptOwnerSeededMetadata(
        sessionMetadata,
        'legacy',
      ),
    })
    if (initialized !== 'inserted') {
      throw new SelectionAiPersistedRunAdmissionError(
        'selection_ai_persisted_run_replay_diverged',
      )
    }
    const inserted = canonicalUserAdmission(database, request, admission, timestamp)
    if (inserted.status !== 'inserted') {
      throw new SelectionAiPersistedRunAdmissionError(
        'selection_ai_persisted_run_replay_diverged',
      )
    }
    return result(database, inserted, request, requestDigest, admission)
  })()
  commitSelectionAiPersistedRunCreateAuthority(input.createAuthority)
  return admitted
}
