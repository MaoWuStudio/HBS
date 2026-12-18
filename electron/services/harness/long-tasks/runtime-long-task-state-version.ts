// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_LONG_TASK_STATE_VERSION_SCHEMA_VERSION = '2026-06-12.long-task-state-version.v1' as const

export type RuntimeLongTaskStateVersionState = 'no_context' | 'available'

export type RuntimeLongTaskStateVersionEventKind =
  | 'mutation'
  | 'verification_run'
  | 'read_only_observation'
  | 'unknown'

export type RuntimeLongTaskStateVersionEventSource =
  | 'native_tool'
  // Legacy persisted-event compatibility only.
  | 'hbs_text_tool'
  | 'runtime_capability'
  | 'mcp_tool'
  | 'host_internal'
  | 'unknown'

export type RuntimeLongTaskStateVersionSideEffectState =
  | 'none'
  | 'attempted'
  | 'partial'
  | 'completed'
  | 'unknown'

export type RuntimeLongTaskStateVersionFreshness = 'fresh' | 'stale' | 'unknown'

export interface RuntimeLongTaskStateVersionEventInput {
  eventId?: string
  toolCallRef?: string
  action?: string
  source?: RuntimeLongTaskStateVersionEventSource
  eventKind?: RuntimeLongTaskStateVersionEventKind
  executed?: boolean
  exactVerification?: boolean
  sideEffectState?: RuntimeLongTaskStateVersionSideEffectState
  touchedFiles?: string[]
  idempotencyKey?: string
  sideEffectRef?: string
}

export interface RuntimeLongTaskStateVersionInput {
  turnCheckpointId?: string
  events?: RuntimeLongTaskStateVersionEventInput[]
}

export interface RuntimeLongTaskStateVersionCounts {
  events: number
  mutations: number
  exactVerificationRuns: number
  readOnlyObservations: number
  unknownExecuted: number
  skipped: number
  touchedFiles: number
}

export interface RuntimeLongTaskStateVersion {
  schemaVersion: typeof RUNTIME_LONG_TASK_STATE_VERSION_SCHEMA_VERSION
  versionState: RuntimeLongTaskStateVersionState
  stateVersionRef?: string
  turnCheckpointRef?: string
  mutationRefs: string[]
  lastMutationRef?: string
  touchedFilesRef?: string
  counts: RuntimeLongTaskStateVersionCounts
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

const SAFE_VERSION_STATES = new Set<RuntimeLongTaskStateVersionState>([
  'no_context',
  'available',
])

const SAFE_EVENT_KINDS = new Set<RuntimeLongTaskStateVersionEventKind>([
  'mutation',
  'verification_run',
  'read_only_observation',
  'unknown',
])

const SAFE_EVENT_SOURCES = new Set<RuntimeLongTaskStateVersionEventSource>([
  'native_tool',
  // Legacy persisted-event compatibility only.
  'hbs_text_tool',
  'runtime_capability',
  'mcp_tool',
  'host_internal',
  'unknown',
])

const SAFE_SIDE_EFFECT_STATES = new Set<RuntimeLongTaskStateVersionSideEffectState>([
  'none',
  'attempted',
  'partial',
  'completed',
  'unknown',
])

const SAFE_REQUIREMENT_CODES = new Set([
  'state_version.turn_checkpoint_required',
])

const SAFE_RISK_CODES = new Set([
  'state_version.risk_unknown_executed_treated_as_mutation',
  'state_version.risk_side_effect_attempt_treated_as_mutation',
])

const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_STATE_VERSION_REF_PATTERN = /^state_version:fnv1a32:[a-z0-9]+$/
const SAFE_TURN_CHECKPOINT_REF_PATTERN = /^turn_checkpoint:fnv1a32:[a-z0-9]+$/
const SAFE_MUTATION_REF_PATTERN = /^mutation_event:fnv1a32:[a-z0-9]+$/
const SAFE_TOUCHED_FILES_REF_PATTERN = /^touched_files:fnv1a32:[a-z0-9]+$/

const SAFE_LINE_PATTERNS = [
  /^longTaskStateVersion state=(?:no_context|available) events=\d+ mutations=\d+ verification=\d+ readOnly=\d+ unknownExecuted=\d+ skipped=\d+ touchedFiles=\d+$/,
  /^longTaskStateVersionRef=state_version:fnv1a32:[a-z0-9]+$/,
  /^longTaskStateVersionTurnRef=turn_checkpoint:fnv1a32:[a-z0-9]+$/,
  /^longTaskStateVersionMutationRefs=mutation_event:fnv1a32:[a-z0-9]+(?:, mutation_event:fnv1a32:[a-z0-9]+)*$/,
  /^longTaskStateVersionTouchedFiles=touched_files:fnv1a32:[a-z0-9]+$/,
]

const READ_ONLY_ACTION_PATTERN = /(?:^|[:._-])(?:get|list|read|search|inspect|observe|preview|stat|status)(?:$|[:._-])/iu
const MUTATION_ACTION_PATTERN = /(?:^|[:._-])(?:add|append|apply|assign|commit|create|delegate|delete|edit|extend|modify|patch|promote|remove|replace|report|run|save|start|stop|sync|update|write)(?:$|[:._-])/iu

interface EvaluatedEvent {
  index: number
  source: RuntimeLongTaskStateVersionEventSource
  eventKind: RuntimeLongTaskStateVersionEventKind
  executed: boolean
  exactVerification: boolean
  sideEffectState: RuntimeLongTaskStateVersionSideEffectState
  actionText?: string
  touchedFiles: string[]
  mutation: boolean
  readOnly: boolean
  unknownExecuted: boolean
  skipped: boolean
  mutationRef?: string
  risks: string[]
}

export function buildRuntimeLongTaskStateVersion(input: RuntimeLongTaskStateVersionInput): RuntimeLongTaskStateVersion {
  const turnCheckpointId = safeOptionalString(input.turnCheckpointId)
  const turnCheckpointRef = turnCheckpointId ? hashedRef('turn_checkpoint', turnCheckpointId) : undefined
  const events = Array.isArray(input.events) ? input.events.filter(isRecord) : []
  const evaluatedEvents = events.map((event, index) => evaluateEvent(event, index))
  const mutationRefs = evaluatedEvents
    .map((event) => event.mutationRef)
    .filter((ref): ref is string => Boolean(ref))
  const touchedFiles = evaluatedEvents
    .filter((event) => event.mutation)
    .flatMap((event) => event.touchedFiles)
  const touchedFilesRef = touchedFiles.length > 0
    ? hashedRef('touched_files', uniqueSorted(touchedFiles).join('|'))
    : undefined
  const requirements = mergeSafeRequirementLists(
    turnCheckpointRef ? undefined : ['state_version.turn_checkpoint_required'],
  )
  const risks = mergeSafeRiskLists(evaluatedEvents.flatMap((event) => event.risks))
  const counts: RuntimeLongTaskStateVersionCounts = {
    events: evaluatedEvents.length,
    mutations: mutationRefs.length,
    exactVerificationRuns: evaluatedEvents.filter((event) => event.exactVerification).length,
    readOnlyObservations: evaluatedEvents.filter((event) => event.readOnly).length,
    unknownExecuted: evaluatedEvents.filter((event) => event.unknownExecuted).length,
    skipped: evaluatedEvents.filter((event) => event.skipped).length,
    touchedFiles: uniqueSorted(touchedFiles).length,
  }
  const stateVersionRef = turnCheckpointRef
    ? hashedRef('state_version', [
      RUNTIME_LONG_TASK_STATE_VERSION_SCHEMA_VERSION,
      turnCheckpointRef,
      mutationRefs.join('|') || 'no-mutations',
    ].join('|'))
    : undefined
  const version: RuntimeLongTaskStateVersion = {
    schemaVersion: RUNTIME_LONG_TASK_STATE_VERSION_SCHEMA_VERSION,
    versionState: stateVersionRef ? 'available' : 'no_context',
    ...(stateVersionRef ? { stateVersionRef } : {}),
    ...(turnCheckpointRef ? { turnCheckpointRef } : {}),
    mutationRefs,
    ...(mutationRefs.length > 0 ? { lastMutationRef: mutationRefs[mutationRefs.length - 1] } : {}),
    ...(touchedFilesRef ? { touchedFilesRef } : {}),
    counts,
    requirements,
    risks,
    safeSummaryLines: [],
  }
  version.safeSummaryLines = formatTrustedRuntimeLongTaskStateVersionLines(version)
  return version
}

export function sanitizeRuntimeLongTaskStateVersion(
  value: unknown,
  sourceInput?: RuntimeLongTaskStateVersionInput,
): RuntimeLongTaskStateVersion | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskStateVersion(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_STATE_VERSION_SCHEMA_VERSION) {
    return undefined
  }
  const stateVersionRef = safeOptionalRef(value.stateVersionRef, SAFE_STATE_VERSION_REF_PATTERN)
  const turnCheckpointRef = safeOptionalRef(value.turnCheckpointRef, SAFE_TURN_CHECKPOINT_REF_PATTERN)
  const mutationRefs = safeRefList(value.mutationRefs, SAFE_MUTATION_REF_PATTERN)
  const lastMutationRef = safeOptionalRef(value.lastMutationRef, SAFE_MUTATION_REF_PATTERN)
  const touchedFilesRef = safeOptionalRef(value.touchedFilesRef, SAFE_TOUCHED_FILES_REF_PATTERN)
  const requirements = mergeSafeRequirementLists(value.requirements)
  const risks = mergeSafeRiskLists(value.risks)
  const counts = sanitizeCounts(value.counts, mutationRefs.length)
  const rawVersionState = readEnum(value.versionState, SAFE_VERSION_STATES)
  const versionState: RuntimeLongTaskStateVersionState = stateVersionRef && rawVersionState !== 'no_context'
    ? 'available'
    : 'no_context'
  if (
    !stateVersionRef
    && !turnCheckpointRef
    && mutationRefs.length === 0
    && !touchedFilesRef
    && requirements.length === 0
    && risks.length === 0
    && counts.events === 0
  ) {
    return undefined
  }
  const version: RuntimeLongTaskStateVersion = {
    schemaVersion: RUNTIME_LONG_TASK_STATE_VERSION_SCHEMA_VERSION,
    versionState,
    ...(stateVersionRef ? { stateVersionRef } : {}),
    ...(turnCheckpointRef ? { turnCheckpointRef } : {}),
    mutationRefs,
    ...(lastMutationRef && mutationRefs.includes(lastMutationRef) ? { lastMutationRef } : {}),
    ...(touchedFilesRef ? { touchedFilesRef } : {}),
    counts,
    requirements,
    risks,
    safeSummaryLines: [],
  }
  version.safeSummaryLines = formatTrustedRuntimeLongTaskStateVersionLines(version)
  return version
}

export function formatRuntimeLongTaskStateVersionLines(value: RuntimeLongTaskStateVersion): string[] {
  const sanitized = sanitizeRuntimeLongTaskStateVersion(value)
  return sanitized?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskStateVersionLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafeLine(item)))]
}

export function compareRuntimeLongTaskStateVersionRefs(input: {
  stateVersionAtEvidence?: string
  stateVersionAtFinalize?: string
}): RuntimeLongTaskStateVersionFreshness {
  const evidenceRef = safeOptionalRef(input.stateVersionAtEvidence, SAFE_STATE_VERSION_REF_PATTERN)
  const finalizeRef = safeOptionalRef(input.stateVersionAtFinalize, SAFE_STATE_VERSION_REF_PATTERN)
  if (!evidenceRef || !finalizeRef) {
    return 'unknown'
  }
  return evidenceRef === finalizeRef ? 'fresh' : 'stale'
}

function evaluateEvent(
  event: RuntimeLongTaskStateVersionEventInput,
  index: number,
): EvaluatedEvent {
  const source = readEnum(event.source, SAFE_EVENT_SOURCES) ?? 'unknown'
  const explicitEventKind = readEnum(event.eventKind, SAFE_EVENT_KINDS)
  const sideEffectState = readEnum(event.sideEffectState, SAFE_SIDE_EFFECT_STATES) ?? 'none'
  const actionText = safeOptionalString(event.action)
  const executed = event.executed === true || Boolean(sideEffectState !== 'none' && event.executed !== false)
  const exactVerification = event.exactVerification === true
  const inferredEventKind = explicitEventKind ?? inferEventKind({ actionText, exactVerification, executed, sideEffectState })
  const skipped = !executed
  const hasReadOnlyAction = Boolean(actionText && READ_ONLY_ACTION_PATTERN.test(actionText) && !MUTATION_ACTION_PATTERN.test(actionText))
  const hasMutationAction = Boolean(actionText && MUTATION_ACTION_PATTERN.test(actionText))
  const unknownExecuted = executed
    && !exactVerification
    && inferredEventKind === 'unknown'
  const sideEffectAttempted = executed
    && !exactVerification
    && sideEffectState !== 'none'
  const explicitMutation = inferredEventKind === 'mutation'
  const readOnly = executed
    && !exactVerification
    && !explicitMutation
    && !sideEffectAttempted
    && (inferredEventKind === 'read_only_observation' || hasReadOnlyAction)
  const mutation = executed
    && !exactVerification
    && !readOnly
    && (
      explicitMutation
      || unknownExecuted
      || sideEffectAttempted
      || hasMutationAction
    )
  const touchedFiles = safeStringList(event.touchedFiles)
  const risks = mergeSafeRiskLists(
    unknownExecuted ? ['state_version.risk_unknown_executed_treated_as_mutation'] : undefined,
    sideEffectAttempted ? ['state_version.risk_side_effect_attempt_treated_as_mutation'] : undefined,
  )
  return {
    index,
    source,
    eventKind: inferredEventKind,
    executed,
    exactVerification,
    sideEffectState,
    ...(actionText ? { actionText } : {}),
    touchedFiles,
    mutation,
    readOnly,
    unknownExecuted,
    skipped,
    ...(mutation ? { mutationRef: mutationRefForEvent(event, index, source, inferredEventKind, sideEffectState, touchedFiles) } : {}),
    risks,
  }
}

function inferEventKind(input: {
  actionText?: string
  exactVerification: boolean
  executed: boolean
  sideEffectState: RuntimeLongTaskStateVersionSideEffectState
}): RuntimeLongTaskStateVersionEventKind {
  if (input.exactVerification) {
    return 'verification_run'
  }
  if (input.actionText && READ_ONLY_ACTION_PATTERN.test(input.actionText) && !MUTATION_ACTION_PATTERN.test(input.actionText)) {
    return 'read_only_observation'
  }
  if (
    input.actionText && MUTATION_ACTION_PATTERN.test(input.actionText)
    || input.sideEffectState !== 'none'
  ) {
    return 'mutation'
  }
  return input.executed ? 'unknown' : 'read_only_observation'
}

function mutationRefForEvent(
  event: RuntimeLongTaskStateVersionEventInput,
  index: number,
  source: RuntimeLongTaskStateVersionEventSource,
  eventKind: RuntimeLongTaskStateVersionEventKind,
  sideEffectState: RuntimeLongTaskStateVersionSideEffectState,
  touchedFiles: string[],
) {
  return hashedRef('mutation_event', [
    index,
    source,
    eventKind,
    sideEffectState,
    safeOptionalString(event.eventId),
    safeOptionalString(event.toolCallRef),
    safeOptionalString(event.action),
    safeOptionalString(event.idempotencyKey),
    safeOptionalString(event.sideEffectRef),
    uniqueSorted(touchedFiles).join('|'),
  ].filter((item) => item !== undefined).join('|'))
}

function formatTrustedRuntimeLongTaskStateVersionLines(version: RuntimeLongTaskStateVersion): string[] {
  const lines = [
    `longTaskStateVersion state=${version.versionState} events=${version.counts.events} mutations=${version.counts.mutations} verification=${version.counts.exactVerificationRuns} readOnly=${version.counts.readOnlyObservations} unknownExecuted=${version.counts.unknownExecuted} skipped=${version.counts.skipped} touchedFiles=${version.counts.touchedFiles}`,
  ]
  if (version.stateVersionRef) {
    lines.push(`longTaskStateVersionRef=${version.stateVersionRef}`)
  }
  if (version.turnCheckpointRef) {
    lines.push(`longTaskStateVersionTurnRef=${version.turnCheckpointRef}`)
  }
  if (version.mutationRefs.length > 0) {
    lines.push(`longTaskStateVersionMutationRefs=${version.mutationRefs.join(', ')}`)
  }
  if (version.touchedFilesRef) {
    lines.push(`longTaskStateVersionTouchedFiles=${version.touchedFilesRef}`)
  }
  if (version.requirements.length > 0) {
    lines.push(`longTaskStateVersionRequirements=${version.requirements.join(', ')}`)
  }
  if (version.risks.length > 0) {
    lines.push(`longTaskStateVersionRisks=${version.risks.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskStateVersionLines(lines)
}

function isSafeLine(value: string): boolean {
  if (SAFE_LINE_PATTERNS.some((pattern) => pattern.test(value))) {
    return true
  }
  if (value.startsWith('longTaskStateVersionRequirements=')) {
    return value.slice('longTaskStateVersionRequirements='.length)
      .split(',')
      .map((item) => item.trim())
      .every((item) => SAFE_REQUIREMENT_CODES.has(item))
  }
  if (value.startsWith('longTaskStateVersionRisks=')) {
    return value.slice('longTaskStateVersionRisks='.length)
      .split(',')
      .map((item) => item.trim())
      .every((item) => SAFE_RISK_CODES.has(item))
  }
  return false
}

function sanitizeCounts(value: unknown, mutationRefCount: number): RuntimeLongTaskStateVersionCounts {
  const input = isRecord(value) ? value : {}
  return {
    events: nonNegativeInteger(input.events),
    mutations: Math.max(nonNegativeInteger(input.mutations), mutationRefCount),
    exactVerificationRuns: nonNegativeInteger(input.exactVerificationRuns),
    readOnlyObservations: nonNegativeInteger(input.readOnlyObservations),
    unknownExecuted: nonNegativeInteger(input.unknownExecuted),
    skipped: nonNegativeInteger(input.skipped),
    touchedFiles: nonNegativeInteger(input.touchedFiles),
  }
}

function mergeSafeRequirementLists(...lists: Array<unknown>) {
  return uniqueSorted(lists.flatMap((list) => safeCodeList(list, SAFE_REQUIREMENT_CODES)))
}

function mergeSafeRiskLists(...lists: Array<unknown>) {
  return uniqueSorted(lists.flatMap((list) => safeCodeList(list, SAFE_RISK_CODES)))
}

function safeCodeList(value: unknown, allowlist: Set<string>) {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => allowlist.has(item))
}

function safeStringList(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter(Boolean)
}

function safeRefList(value: unknown, pattern: RegExp) {
  if (!Array.isArray(value)) {
    return []
  }
  return uniqueSorted(value
    .map((item) => safeOptionalRef(item, pattern))
    .filter((item): item is string => Boolean(item)))
}

function safeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function safeOptionalRef(value: unknown, pattern: RegExp): string | undefined {
  const safeString = safeOptionalString(value)
  return safeString && pattern.test(safeString) && SAFE_REF_PATTERN.test(safeString)
    ? safeString
    : undefined
}

function readEnum<T extends string>(value: unknown, safeValues: Set<T>): T | undefined {
  return typeof value === 'string' && safeValues.has(value as T) ? value as T : undefined
}

function nonNegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0
}

function uniqueSorted<T extends string>(value: Array<T | undefined>) {
  return [...new Set(value.filter((item): item is T => Boolean(item)))].sort()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hashedRef(prefix: string, value: string) {
  return `${prefix}:fnv1a32:${hashText(value)}`
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
