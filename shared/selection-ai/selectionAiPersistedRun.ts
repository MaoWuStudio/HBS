// SPDX-License-Identifier: MPL-2.0
import type {
  DirectModelBackendType,
  ExecutionBackendType,
} from '../providers/executionRoute'
import type { ReasoningTier } from '../runtime/reasoningRuntime'

/** Workspace-owned history, read in full independently of ordinary file previews. */
export const SELECTION_AI_RUNS_PATH = '.hongbaoshu/selection-ai-runs.json'

/**
 * Pre-release branch-only schema. Once this seam ships, any incompatible wire
 * or persisted-marker change must use a new version and an explicit policy.
 */
export const SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION =
  '2026-08-28.selection-ai-persisted-run.v1' as const
export const SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY =
  'selectionAiPersistedRun' as const

export const SELECTION_AI_PERSISTED_RUN_RESERVE_CHANNEL =
  'selection-ai:persisted-run:reserve' as const
export const SELECTION_AI_PERSISTED_RUN_COMPLETE_CHANNEL =
  'selection-ai:persisted-run:complete' as const
export const SELECTION_AI_PERSISTED_RUN_CANCEL_CHANNEL =
  'selection-ai:persisted-run:cancel' as const

export const SELECTION_AI_PERSISTED_RUN_LIMITS = Object.freeze({
  idBytes: 256,
  routeValueBytes: 512,
  titleBytes: 4 * 1024,
  pathBytes: 8 * 1024,
  blockIdBytes: 512,
})

export type SelectionAiPersistedRunSurface = 'skill' | 'plan' | 'documents'
export type SelectionAiPersistedRunOutputMode = 'replacement' | 'answer'

/** Main-issued, short-lived identity for one create-only persisted run. */
export interface SelectionAiPersistedRunIdentityResponse {
  readonly schemaVersion: typeof SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
  readonly requestId: string
  readonly newSessionId: string
}

export interface SelectionAiPersistedRunCancelRequest {
  readonly schemaVersion: typeof SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
  readonly requestId: string
  readonly executionSessionId: string
  readonly runId: string
}

interface SelectionAiPersistedRunTerminalBase {
  readonly schemaVersion: typeof SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
  readonly requestId: string
  readonly runId: string
  readonly executionSessionId: string
}

export interface SelectionAiPersistedRunSelectionEditPlan {
  readonly version: 'hongbaoshu.document-edit-plan.v1'
  readonly operations: readonly [Readonly<{
    readonly id: 'replaceSelection-1'
    readonly type: 'replaceSelection'
    readonly target: Readonly<{
      readonly kind: 'selection'
      readonly quote: string
    }>
    readonly markdown: string
  }>]
}

export type SelectionAiPersistedRunTerminalResult =
  | Readonly<SelectionAiPersistedRunTerminalBase & {
      readonly status: 'completed'
      /** Host-normalized, applyable text; never the Provider's raw response. */
      readonly normalizedResultText: string
      /** Optional Main-authored plan, always rebound to the admitted selection. */
      readonly documentEditPlan?: Readonly<SelectionAiPersistedRunSelectionEditPlan>
    }>
  | Readonly<SelectionAiPersistedRunTerminalBase & {
      readonly status: 'cancelled'
      readonly reasonCode: 'selection_ai_cancelled'
    }>
  | Readonly<SelectionAiPersistedRunTerminalBase & {
      readonly status: 'failed'
      readonly errorCode: string
      readonly errorMessage: string
      readonly retryable: boolean
    }>

export interface SelectionAiPersistedRunRejectedResult {
  readonly schemaVersion: typeof SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
  readonly status: 'rejected'
  readonly errorCode: string
  readonly errorMessage: string
  readonly retryable: boolean
}

export type SelectionAiPersistedRunCommandResult =
  | SelectionAiPersistedRunTerminalResult
  | Readonly<SelectionAiPersistedRunRejectedResult>

export interface SelectionAiPersistedRunRouteRequest {
  readonly backendType: ExecutionBackendType
  readonly apiProvider?: string
  readonly model?: string
  readonly thinkingTier: ReasoningTier
}

export interface SelectionAiPersistedRunSelection {
  readonly text: string
  readonly blockIds: readonly string[]
}

export interface SelectionAiPersistedRunModelInput {
  readonly userPrompt: string
}

export interface SelectionAiPersistedRunSkillContext {
  readonly kind: 'skill'
  readonly targetSkillId: string
  readonly targetSkillName?: string
}

export interface SelectionAiPersistedRunPlanContext {
  readonly kind: 'plan'
  readonly planId: string
  readonly planTitle?: string
}

export interface SelectionAiPersistedRunDocumentsContext {
  readonly kind: 'documents'
  readonly documentPath: string
  readonly documentTitle?: string
}

export type SelectionAiPersistedRunContext =
  | SelectionAiPersistedRunSkillContext
  | SelectionAiPersistedRunPlanContext
  | SelectionAiPersistedRunDocumentsContext

export interface SelectionAiPersistedRunRequest {
  readonly schemaVersion: typeof SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
  /** Product-local edit correlation only; never a message or session identity. */
  readonly runId: string
  /** Main-issued idempotency and cancellation correlation identity. */
  readonly requestId: string
  /** Main-issued execution session identity, independent from requestId. */
  readonly newSessionId: string
  readonly surface: SelectionAiPersistedRunSurface
  readonly outputMode: SelectionAiPersistedRunOutputMode
  readonly routeRequest: Readonly<SelectionAiPersistedRunRouteRequest>
  readonly selection: Readonly<SelectionAiPersistedRunSelection>
  readonly modelInput: Readonly<SelectionAiPersistedRunModelInput>
  readonly context: Readonly<SelectionAiPersistedRunContext>
}

export type SelectionAiPersistedDirectModelRouteRequest = Readonly<
  Omit<SelectionAiPersistedRunRouteRequest, 'backendType' | 'apiProvider'>
  & {
    readonly backendType: DirectModelBackendType
    readonly apiProvider: string
  }
>

export type SelectionAiPersistedDirectModelRunRequest = Readonly<
  Omit<SelectionAiPersistedRunRequest, 'routeRequest'>
  & {
    readonly routeRequest: SelectionAiPersistedDirectModelRouteRequest
  }
>

/** New Provider work is admitted only for raw direct-model transports. */
export function isSelectionAiPersistedDirectModelRunRequest(
  request: Readonly<SelectionAiPersistedRunRequest>,
): request is SelectionAiPersistedDirectModelRunRequest {
  return request.routeRequest.backendType === 'native_agent'
    && typeof request.routeRequest.apiProvider === 'string'
    && Boolean(request.routeRequest.apiProvider.trim())
}

const TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'runId',
  'requestId',
  'newSessionId',
  'surface',
  'outputMode',
  'routeRequest',
  'selection',
  'modelInput',
  'context',
])
const DRAFT_KEYS = new Set([...TOP_LEVEL_KEYS].filter(key => !['schemaVersion', 'requestId', 'newSessionId'].includes(key)))
const CANCEL_REQUEST_KEYS = new Set([
  'schemaVersion',
  'requestId',
  'executionSessionId',
  'runId',
])
const ROUTE_REQUEST_KEYS = new Set([
  'backendType',
  'apiProvider',
  'model',
  'thinkingTier',
])
const SELECTION_KEYS = new Set(['text', 'blockIds'])
const MODEL_INPUT_KEYS = new Set(['userPrompt'])
const SKILL_CONTEXT_KEYS = new Set(['kind', 'targetSkillId', 'targetSkillName'])
const PLAN_CONTEXT_KEYS = new Set(['kind', 'planId', 'planTitle'])
const DOCUMENTS_CONTEXT_KEYS = new Set(['kind', 'documentPath', 'documentTitle'])
const EXTERNAL_AGENT_BACKENDS = new Set<ExecutionBackendType>([
  'claude_code',
  'codex',
  'grok_build',
])
const REASONING_TIERS = new Set<ReasoningTier>(['off', 'low', 'mid', 'high', 'xhigh', 'max'])
const SINGLE_LINE_CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u
const INVALID_SOURCE_TEXT_PATTERN = /[\u0000\uD800-\uDFFF]/u

function readPlainDataRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some((key) => typeof key !== 'string')) return null

    const record = Object.create(null) as Record<string, unknown>
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      Object.defineProperty(record, key, {
        value: descriptor.value,
        enumerable: true,
        configurable: false,
        writable: false,
      })
    }
    return record
  } catch {
    return null
  }
}

function hasOnlyKeys(record: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowedKeys.has(key))
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    bytes += codePoint <= 0x7f
      ? 1
      : codePoint <= 0x7ff
        ? 2
        : codePoint <= 0xffff
          ? 3
          : 4
  }
  return bytes
}

function normalizeMultilineText(value: unknown): string | null {
  if (typeof value !== 'string' || INVALID_SOURCE_TEXT_PATTERN.test(value)) return null
  const normalized = value.replace(/\r\n?/g, '\n').trim()
  return normalized || null
}

function preserveExactSelectionText(value: unknown): string | null {
  if (
    typeof value !== 'string'
    || INVALID_SOURCE_TEXT_PATTERN.test(value)
    || !value.trim()
  ) return null
  return value
}

function normalizeSingleLineText(value: unknown, maxBytes: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (
    !normalized
    || SINGLE_LINE_CONTROL_CHARACTER_PATTERN.test(normalized)
    || utf8ByteLength(value) > maxBytes
    || utf8ByteLength(normalized) > maxBytes
  ) {
    return null
  }
  return normalized
}

function normalizeOptionalSingleLineText(
  value: unknown,
  maxBytes: number,
): string | undefined | null {
  if (value === undefined) return undefined
  return normalizeSingleLineText(value, maxBytes)
}

function normalizeRouteRequest(value: unknown): Readonly<SelectionAiPersistedRunRouteRequest> | null {
  const record = readPlainDataRecord(value)
  if (!record || !hasOnlyKeys(record, ROUTE_REQUEST_KEYS)) return null
  const backendType = record.backendType
  if (
    backendType !== 'native_agent'
    && backendType !== 'claude_code'
    && backendType !== 'codex'
    && backendType !== 'grok_build'
  ) {
    return null
  }

  const apiProvider = normalizeOptionalSingleLineText(
    record.apiProvider,
    SELECTION_AI_PERSISTED_RUN_LIMITS.routeValueBytes,
  )
  const model = normalizeOptionalSingleLineText(
    record.model,
    SELECTION_AI_PERSISTED_RUN_LIMITS.routeValueBytes,
  )
  if (apiProvider === null || model === null || !REASONING_TIERS.has(record.thinkingTier as ReasoningTier)) {
    return null
  }
  if (
    (backendType === 'native_agent' && !apiProvider)
    || (EXTERNAL_AGENT_BACKENDS.has(backendType) && apiProvider !== undefined)
  ) {
    return null
  }

  return Object.freeze({
    backendType,
    ...(apiProvider ? { apiProvider: apiProvider.toLowerCase() } : {}),
    ...(model ? { model } : {}),
    thinkingTier: record.thinkingTier as ReasoningTier,
  })
}

function normalizeBlockIds(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) {
    return null
  }

  const normalized: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const blockId = normalizeSingleLineText(
      item,
      SELECTION_AI_PERSISTED_RUN_LIMITS.blockIdBytes,
    )
    if (!blockId) return null
    if (!seen.has(blockId)) {
      seen.add(blockId)
      normalized.push(blockId)
    }
  }
  return Object.freeze(normalized)
}

function normalizeSelection(value: unknown): Readonly<SelectionAiPersistedRunSelection> | null {
  const record = readPlainDataRecord(value)
  if (!record || !hasOnlyKeys(record, SELECTION_KEYS)) return null
  const text = preserveExactSelectionText(record.text)
  const blockIds = normalizeBlockIds(record.blockIds)
  if (!text || !blockIds) return null
  return Object.freeze({ text, blockIds })
}

function normalizeModelInput(value: unknown): Readonly<SelectionAiPersistedRunModelInput> | null {
  const record = readPlainDataRecord(value)
  if (!record || !hasOnlyKeys(record, MODEL_INPUT_KEYS)) return null
  const userPrompt = normalizeMultilineText(record.userPrompt)
  return userPrompt ? Object.freeze({ userPrompt }) : null
}

function normalizeContext(
  value: unknown,
  surface: SelectionAiPersistedRunSurface,
): Readonly<SelectionAiPersistedRunContext> | null {
  const record = readPlainDataRecord(value)
  if (!record || record.kind !== surface) return null

  if (surface === 'skill') {
    if (!hasOnlyKeys(record, SKILL_CONTEXT_KEYS)) return null
    const targetSkillId = normalizeSingleLineText(
      record.targetSkillId,
      SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes,
    )
    const targetSkillName = normalizeOptionalSingleLineText(
      record.targetSkillName,
      SELECTION_AI_PERSISTED_RUN_LIMITS.titleBytes,
    )
    if (!targetSkillId || targetSkillName === null) return null
    return Object.freeze({
      kind: 'skill',
      targetSkillId,
      ...(targetSkillName ? { targetSkillName } : {}),
    })
  }

  if (surface === 'plan') {
    if (!hasOnlyKeys(record, PLAN_CONTEXT_KEYS)) return null
    const planId = normalizeSingleLineText(
      record.planId,
      SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes,
    )
    const planTitle = normalizeOptionalSingleLineText(
      record.planTitle,
      SELECTION_AI_PERSISTED_RUN_LIMITS.titleBytes,
    )
    if (!planId || planTitle === null) return null
    return Object.freeze({
      kind: 'plan',
      planId,
      ...(planTitle ? { planTitle } : {}),
    })
  }

  if (!hasOnlyKeys(record, DOCUMENTS_CONTEXT_KEYS)) return null
  const documentPath = normalizeSingleLineText(
    record.documentPath,
    SELECTION_AI_PERSISTED_RUN_LIMITS.pathBytes,
  )
  const documentTitle = normalizeOptionalSingleLineText(
    record.documentTitle,
    SELECTION_AI_PERSISTED_RUN_LIMITS.titleBytes,
  )
  if (!documentPath || documentTitle === null) return null
  return Object.freeze({
    kind: 'documents',
    documentPath,
    ...(documentTitle ? { documentTitle } : {}),
  })
}

/**
 * Fail-closed IPC projection for the HBS-owned Selection AI persistence path.
 *
 * Renderer-selected message authority is intentionally absent: roles, message
 * IDs, metadata, system prompts, working directories, and authoritative route
 * facts are Host-derived and therefore absent here. Optional context labels and
 * paths are bounded, untrusted UI correlation only; Main never treats them as
 * authority or copies them into canonical session metadata or Provider prompts.
 */
type SelectionAiPersistedRunDraftFields = Readonly<Omit<SelectionAiPersistedRunRequest, 'schemaVersion' | 'requestId' | 'newSessionId'>>

function normalizeDraftFields(record: Record<string, unknown>): SelectionAiPersistedRunDraftFields | null {
  const runId = normalizeSingleLineText(record.runId, SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes)
  if (!runId) return null
  const surface = record.surface
  if (surface !== 'skill' && surface !== 'plan' && surface !== 'documents') return null
  const outputMode = record.outputMode
  if (outputMode !== 'replacement' && outputMode !== 'answer') return null
  const routeRequest = normalizeRouteRequest(record.routeRequest)
  const selection = normalizeSelection(record.selection)
  const modelInput = normalizeModelInput(record.modelInput)
  const context = normalizeContext(record.context, surface)
  if (!routeRequest || !selection || !modelInput || !context) return null
  return Object.freeze({ runId, surface, outputMode, routeRequest, selection, modelInput, context })
}

/** Validate and detach product input before consuming a one-shot Main identity. */
export function parseSelectionAiPersistedRunDraft(value: unknown): SelectionAiPersistedRunDraftFields | null {
  const record = readPlainDataRecord(value)
  return record && hasOnlyKeys(record, DRAFT_KEYS) ? normalizeDraftFields(record) : null
}

export function parseSelectionAiPersistedRunRequest(
  value: unknown,
): Readonly<SelectionAiPersistedRunRequest> | null {
  const record = readPlainDataRecord(value)
  if (!record || !hasOnlyKeys(record, TOP_LEVEL_KEYS)
      || record.schemaVersion !== SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION) return null
  const requestId = normalizeSingleLineText(record.requestId, SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes)
  const newSessionId = normalizeSingleLineText(record.newSessionId, SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes)
  if (!requestId || !newSessionId || requestId === newSessionId) return null
  const draft = normalizeDraftFields(record)
  if (!draft || draft.runId === requestId || draft.runId === newSessionId) return null
  // The v1 admission digest hashes this serialization; preserve its field order.
  return Object.freeze({
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    runId: draft.runId,
    requestId,
    newSessionId,
    surface: draft.surface,
    outputMode: draft.outputMode,
    routeRequest: draft.routeRequest,
    selection: draft.selection,
    modelInput: draft.modelInput,
    context: draft.context,
  })
}

export function normalizeSelectionAiPersistedRunRequest(
  value: unknown,
): Readonly<SelectionAiPersistedRunRequest> | null {
  return parseSelectionAiPersistedRunRequest(value)
}

export function isSelectionAiPersistedRunRequest(
  value: unknown,
): value is SelectionAiPersistedRunRequest {
  return parseSelectionAiPersistedRunRequest(value) !== null
}

/**
 * Strict cancellation projection. Cancellation is correlated to the Host-issued
 * request identity, execution session, and product-local run only; it carries no
 * message data.
 */
export function parseSelectionAiPersistedRunCancelRequest(
  value: unknown,
): Readonly<SelectionAiPersistedRunCancelRequest> | null {
  const record = readPlainDataRecord(value)
  if (
    !record
    || !hasOnlyKeys(record, CANCEL_REQUEST_KEYS)
    || record.schemaVersion !== SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION
  ) {
    return null
  }

  const requestId = normalizeSingleLineText(
    record.requestId,
    SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes,
  )
  const executionSessionId = normalizeSingleLineText(
    record.executionSessionId,
    SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes,
  )
  const runId = normalizeSingleLineText(
    record.runId,
    SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes,
  )
  if (
    !requestId
    || !executionSessionId
    || !runId
    || requestId === executionSessionId
    || requestId === runId
    || executionSessionId === runId
  ) return null

  return Object.freeze({
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    requestId,
    executionSessionId,
    runId,
  })
}
