// SPDX-License-Identifier: MPL-2.0
import { PROMPT_SEGMENT_PLACEMENT_ORDER, derivePromptSegmentCacheAffinity } from '../prompts/prompt-envelope/placement'
import type { EffectivePromptSegment, PromptSegmentCategory } from './runtimeContextLedgerContract'
import {
  RUNTIME_CONTEXT_SOURCE_IDS,
  isSessionCompactionMode,
  normalizeRuntimeContextCompactionPolicy,
  type RuntimeCompactionPrompt,
  type RuntimeContextSourceId,
} from './runtimeContextPolicy'
import {
  RUNTIME_CONTEXT_LEDGER_DETAIL_LEVELS,
  RUNTIME_CONTEXT_LEDGER_LIMITS,
  type RendererRuntimeContextLedgerRequestProjection,
  type RuntimeCheckpointLedger,
  type RuntimeCheckpointLedgerSnapshot,
  type RuntimeContextLedger,
  type RuntimeContextLedgerDetailLevel,
  type RuntimeLedgerActiveHistoryWindow,
  type RuntimeLedgerActiveToolCallRef,
  type RuntimeLedgerChatDispatchPromptMirror,
  type RuntimeLedgerChatDispatchPromptMirrorBlock,
  type RuntimeLedgerCompactionCheckpoint,
  type RuntimeLedgerCompactionOverview,
  type RuntimeLedgerContextSource,
  type RuntimeLedgerDocumentEntry,
  type RuntimeLedgerPromptBlock,
  type RuntimeLedgerProviderTurnSettlementEvent,
  type RuntimeLedgerProviderTurnSettlementProjection,
  type RuntimeLedgerSessionLineage,
  type RuntimeLedgerToolsSnapshot,
  type RuntimeLedgerWorkspaceFolder,
} from './runtimeContextLedgerContract'
import { normalizeProjectMemoryState } from '../workspace/projectMemory'

type DataRecord = Readonly<{
  source: Readonly<Record<string, unknown>>
  keys: readonly string[]
}>

function inspectDataRecord(
  value: unknown,
  allowedKeys?: ReadonlySet<string>,
  rejectUnknown = false,
): DataRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  if (Object.getOwnPropertySymbols(value).length > 0) return null
  const keys = Object.keys(value)
  if (keys.length > RUNTIME_CONTEXT_LEDGER_LIMITS.recordKeys) return null
  if (rejectUnknown && allowedKeys && keys.some((key) => !allowedKeys.has(key))) return null
  return { source: value as Record<string, unknown>, keys }
}

function valueFor(record: DataRecord, key: string): unknown {
  return record.source[key]
}

function inspectDataArray(value: unknown): unknown[] | null {
  if (!Array.isArray(value) || value.length > RUNTIME_CONTEXT_LEDGER_LIMITS.arrayItems) return null
  if (Object.getOwnPropertySymbols(value).length > 0) return null
  const result: unknown[] = []
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) return null
    result.push(value[index])
  }
  return result
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
  }
  return bytes
}

function readString(value: unknown, allowEmpty = true): string | null {
  if (typeof value !== 'string' || value.includes('\0')) return null
  if (!allowEmpty && !value.trim()) return null
  return utf8ByteLength(value) <= RUNTIME_CONTEXT_LEDGER_LIMITS.stringBytes ? value : null
}

function readIdentifier(value: unknown): string | null {
  const result = readString(value, false)
  return result
    && result === result.trim()
    && !/[\r\n]/u.test(result)
    && utf8ByteLength(result) <= RUNTIME_CONTEXT_LEDGER_LIMITS.sessionIdBytes
    ? result
    : null
}

function readNullableString(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === null) return { ok: true, value: null }
  const result = readString(value)
  return result === null ? { ok: false } : { ok: true, value: result }
}

function readNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function readCacheStableBoundary(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1 ? value : null
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readStringArray(value: unknown, allowEmptyStrings = true): string[] | null {
  const values = inspectDataArray(value)
  if (!values) return null
  const result: string[] = []
  for (const item of values) {
    const normalized = readString(item, !allowEmptyStrings ? false : true)
    if (normalized === null) return null
    result.push(normalized)
  }
  return result
}

function readNumberRecord(value: unknown, _requireKnownFields: boolean): Record<string, number> | null {
  const record = inspectDataRecord(value)
  if (!record) return null
  const entries: Array<[string, number]> = []
  for (const key of record.keys) {
    const item = readFiniteNumber(valueFor(record, key))
    if (item === null) return null
    entries.push([key, item])
  }
  return Object.fromEntries(entries)
}

function readNullableStringRecord(
  value: unknown,
  _requireKnownFields: boolean,
): Record<string, string | null> | null {
  const record = inspectDataRecord(value)
  if (!record) return null
  const entries: Array<[string, string | null]> = []
  for (const key of record.keys) {
    const item = readNullableString(valueFor(record, key))
    if (!item.ok) return null
    entries.push([key, item.value])
  }
  return Object.fromEntries(entries)
}

const JSON_CLONE_FAILED = Symbol('runtime-context-ledger-json-clone-failed')
type JsonCloneFailure = typeof JSON_CLONE_FAILED

function cloneDataValue(value: unknown, depth = 0): unknown | JsonCloneFailure {
  if (depth > RUNTIME_CONTEXT_LEDGER_LIMITS.jsonDepth) return JSON_CLONE_FAILED
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') return readString(value) ?? JSON_CLONE_FAILED
  if (typeof value === 'number') return Number.isFinite(value) ? value : JSON_CLONE_FAILED
  const array = inspectDataArray(value)
  if (array) {
    const result: unknown[] = []
    for (const item of array) {
      const cloned = cloneDataValue(item, depth + 1)
      if (cloned === JSON_CLONE_FAILED) return JSON_CLONE_FAILED
      result.push(cloned)
    }
    return result
  }
  const record = inspectDataRecord(value)
  if (!record) return JSON_CLONE_FAILED
  const entries: Array<[string, unknown]> = []
  for (const key of record.keys) {
    const cloned = cloneDataValue(valueFor(record, key), depth + 1)
    if (cloned === JSON_CLONE_FAILED) return JSON_CLONE_FAILED
    entries.push([key, cloned])
  }
  return Object.fromEntries(entries)
}

const CONTEXT_REQUEST_KEYS = new Set(['sessionId', 'detailLevel'])
const CHECKPOINT_REQUEST_KEYS = new Set(['sessionId', 'checkpointOnly'])

/** Runtime-untrusted decoder. Workspace and route selectors are never part of this contract. */
export function projectRendererRuntimeContextLedgerRequest(
  input: unknown,
): RendererRuntimeContextLedgerRequestProjection {
  try {
    const record = inspectDataRecord(input)
    if (!record) return { ok: false }
    if (record.keys.some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(record.source, key)
      return !descriptor || !('value' in descriptor)
    })) {
      return { ok: false }
    }
    const sessionId = readIdentifier(valueFor(record, 'sessionId'))
    if (!sessionId) return { ok: false }
    const checkpointOnly = valueFor(record, 'checkpointOnly')
    if (checkpointOnly === true) {
      if (record.keys.some((key) => !CHECKPOINT_REQUEST_KEYS.has(key))) return { ok: false }
      return { ok: true, request: Object.freeze({ sessionId, checkpointOnly: true }) }
    }
    if (record.keys.some((key) => !CONTEXT_REQUEST_KEYS.has(key))) return { ok: false }
    const detailLevel = valueFor(record, 'detailLevel')
    if (!RUNTIME_CONTEXT_LEDGER_DETAIL_LEVELS.includes(detailLevel as RuntimeContextLedgerDetailLevel)) {
      return { ok: false }
    }
    return {
      ok: true,
      request: Object.freeze({ sessionId, detailLevel: detailLevel as RuntimeContextLedgerDetailLevel }),
    }
  } catch {
    return { ok: false }
  }
}

const RUNTIME_CONTEXT_LEDGER_KEYS = new Set([
  'projectMemory',
  'lineage',
  'compaction',
  'version',
  'detailLevel',
  'generatedAt',
  'session',
  'workspace',
  'route',
  'contextPolicy',
  'stats',
  'prompt',
  'documents',
  'plan',
  'tools',
])

const OPTIONAL_TOP_LEVEL_LEDGER_KEYS = new Set([
  'projectMemory',
  'lineage',
  'compaction',
])

function readRecord(
  value: unknown,
  keys: readonly string[],
  requireKnownFields: boolean,
  optionalKeys: readonly string[] = [],
): DataRecord | null {
  const record = inspectDataRecord(value)
  if (!record || !requireKnownFields) return record
  const optional = new Set(optionalKeys)
  return keys.some((key) => !optional.has(key) && !record.keys.includes(key))
    ? null
    : record
}

function projectContextSource(value: unknown, requireKnownFields: boolean): RuntimeLedgerContextSource | null {
  const record = readRecord(
    value,
    ['id', 'enabled', 'priority', 'tokenBudget', 'reason'],
    requireKnownFields,
    ['reason'],
  )
  if (!record) return null
  const id = valueFor(record, 'id')
  const priority = readFiniteNumber(valueFor(record, 'priority'))
  const tokenBudget = readNonNegativeInteger(valueFor(record, 'tokenBudget'))
  const rawReason = valueFor(record, 'reason')
  const reason = rawReason === null ? undefined : rawReason
  if (
    !RUNTIME_CONTEXT_SOURCE_IDS.includes(id as RuntimeContextSourceId)
    || typeof valueFor(record, 'enabled') !== 'boolean'
    || priority === null
    || tokenBudget === null
    || (reason !== undefined && readString(reason) === null)
  ) return null
  return {
    id: id as RuntimeContextSourceId,
    enabled: valueFor(record, 'enabled') as boolean,
    priority,
    tokenBudget,
    ...(reason !== undefined ? { reason: reason as string } : {}),
  }
}

function projectContextSources(value: unknown, requireKnownFields: boolean): RuntimeLedgerContextSource[] | null {
  const values = inspectDataArray(value)
  if (!values) return null
  const result: RuntimeLedgerContextSource[] = []
  for (const item of values) {
    const projected = projectContextSource(item, requireKnownFields)
    if (!projected) return null
    result.push(projected)
  }
  return result
}

function projectPromptBlock(value: unknown, requireKnownFields: boolean): RuntimeLedgerPromptBlock | null {
  const record = readRecord(value, [
    'id', 'title', 'source', 'scope', 'tags', 'tokenBudgetHint', 'contentHash',
    'estimatedTokens', 'excerpt',
  ], requireKnownFields, ['tokenBudgetHint', 'contentHash'])
  if (!record) return null
  const requiredStrings = ['id', 'title', 'source', 'scope', 'excerpt'] as const
  const strings = Object.fromEntries(requiredStrings.map((key) => [key, readString(valueFor(record, key))]))
  const tags = readStringArray(valueFor(record, 'tags'))
  const estimatedTokens = readNonNegativeInteger(valueFor(record, 'estimatedTokens'))
  const rawTokenBudgetHint = valueFor(record, 'tokenBudgetHint')
  const tokenBudgetHintValue = rawTokenBudgetHint === null ? undefined : rawTokenBudgetHint
  const tokenBudgetHint = tokenBudgetHintValue === undefined ? undefined : readNonNegativeInteger(tokenBudgetHintValue)
  const rawContentHash = valueFor(record, 'contentHash')
  const contentHashValue = rawContentHash === null ? undefined : rawContentHash
  const contentHash = contentHashValue === undefined ? undefined : readString(contentHashValue)
  if (
    requiredStrings.some((key) => strings[key] === null)
    || !tags
    || estimatedTokens === null
    || (tokenBudgetHintValue !== undefined && tokenBudgetHint === null)
    || (contentHashValue !== undefined && contentHash === null)
  ) return null
  return {
    id: strings.id!,
    title: strings.title!,
    source: strings.source!,
    scope: strings.scope!,
    tags,
    ...(typeof tokenBudgetHint === 'number' ? { tokenBudgetHint } : {}),
    ...(typeof contentHash === 'string' ? { contentHash } : {}),
    estimatedTokens,
    excerpt: strings.excerpt!,
  }
}

function projectPromptBlocks(value: unknown, rejectUnknown: boolean): RuntimeLedgerPromptBlock[] | null {
  const values = inspectDataArray(value)
  if (!values) return null
  const result: RuntimeLedgerPromptBlock[] = []
  for (const item of values) {
    const projected = projectPromptBlock(item, rejectUnknown)
    if (!projected) return null
    result.push(projected)
  }
  return result
}

function projectPromptMirrorBlock(
  value: unknown,
  rejectUnknown: boolean,
): RuntimeLedgerChatDispatchPromptMirrorBlock | null {
  const record = readRecord(value, [
    'id', 'source', 'placement', 'cacheProjection', 'effectiveMutability',
    'effectiveCacheAffinity', 'stableCacheEligible', 'present', 'textLength', 'contentHash',
  ], rejectUnknown)
  if (!record) return null
  const strings = ['id', 'source', 'placement', 'cacheProjection', 'effectiveMutability', 'effectiveCacheAffinity']
    .map((key) => readString(valueFor(record, key)))
  const textLengthValue = valueFor(record, 'textLength')
  const textLength = textLengthValue === null ? null : readNonNegativeInteger(textLengthValue)
  const contentHash = readNullableString(valueFor(record, 'contentHash'))
  if (
    strings.some((value) => value === null)
    || typeof valueFor(record, 'stableCacheEligible') !== 'boolean'
    || typeof valueFor(record, 'present') !== 'boolean'
    || (textLengthValue !== null && textLength === null)
    || !contentHash.ok
  ) return null
  return {
    id: strings[0]!,
    source: strings[1]!,
    placement: strings[2]!,
    cacheProjection: strings[3]!,
    effectiveMutability: strings[4]!,
    effectiveCacheAffinity: strings[5]!,
    stableCacheEligible: valueFor(record, 'stableCacheEligible') as boolean,
    present: valueFor(record, 'present') as boolean,
    textLength,
    contentHash: contentHash.value,
  }
}

function projectPromptMirror(
  value: unknown,
  rejectUnknown: boolean,
): RuntimeLedgerChatDispatchPromptMirror | null {
  if (value === null || value === undefined) return null
  const record = readRecord(value, [
    'schemaVersion', 'source', 'compiledSystemPromptHash', 'compiledSystemPromptLength',
    'blockCount', 'cacheProjection', 'blocks',
  ], rejectUnknown, ['cacheProjection'])
  if (!record || valueFor(record, 'source') !== 'chat-dispatch-system-prompt') return null
  const schemaVersion = readString(valueFor(record, 'schemaVersion'))
  const compiledSystemPromptHash = readString(valueFor(record, 'compiledSystemPromptHash'))
  const compiledSystemPromptLength = readNonNegativeInteger(valueFor(record, 'compiledSystemPromptLength'))
  const blockCount = readNonNegativeInteger(valueFor(record, 'blockCount'))
  const blockValues = inspectDataArray(valueFor(record, 'blocks'))
  if (!schemaVersion || compiledSystemPromptHash === null || compiledSystemPromptLength === null || blockCount === null || !blockValues) return null
  const blocks: RuntimeLedgerChatDispatchPromptMirrorBlock[] = []
  for (const item of blockValues) {
    const block = projectPromptMirrorBlock(item, rejectUnknown)
    if (!block) return null
    blocks.push(block)
  }
  if (blocks.length !== blockCount) return null
  const rawCacheProjection = valueFor(record, 'cacheProjection')
  const cacheProjectionValue = rawCacheProjection === null ? undefined : rawCacheProjection
  let cacheProjection: RuntimeLedgerChatDispatchPromptMirror['cacheProjection']
  if (cacheProjectionValue !== undefined) {
    const cacheRecord = readRecord(cacheProjectionValue, [
      'expectedStableThrough', 'lastTurnDeltaBlocks', 'blockHashes',
    ], rejectUnknown)
    const expectedStableThrough = cacheRecord
      ? readCacheStableBoundary(valueFor(cacheRecord, 'expectedStableThrough'))
      : null
    const lastTurnDeltaValues = cacheRecord ? inspectDataArray(valueFor(cacheRecord, 'lastTurnDeltaBlocks')) : null
    const blockHashValues = cacheRecord ? inspectDataArray(valueFor(cacheRecord, 'blockHashes')) : null
    if (expectedStableThrough === null || !lastTurnDeltaValues || !blockHashValues) return null
    const lastTurnDeltaBlocks = lastTurnDeltaValues.map(readNonNegativeInteger)
    if (lastTurnDeltaBlocks.some((item) => item === null)) return null
    const blockHashes: NonNullable<RuntimeLedgerChatDispatchPromptMirror['cacheProjection']>['blockHashes'] = []
    for (const item of blockHashValues) {
      const blockRecord = readRecord(item, [
        'index', 'sourceSegments', 'cacheAffinity', 'hash', 'cumulativeHash',
      ], rejectUnknown)
      if (!blockRecord) return null
      const index = readNonNegativeInteger(valueFor(blockRecord, 'index'))
      const sourceSegments = readStringArray(valueFor(blockRecord, 'sourceSegments'))
      const cacheAffinity = readString(valueFor(blockRecord, 'cacheAffinity'))
      const hash = readString(valueFor(blockRecord, 'hash'))
      const cumulativeHash = readString(valueFor(blockRecord, 'cumulativeHash'))
      if (index === null || !sourceSegments || cacheAffinity === null || hash === null || cumulativeHash === null) return null
      blockHashes.push({ index, sourceSegments, cacheAffinity, hash, cumulativeHash })
    }
    cacheProjection = {
      expectedStableThrough,
      lastTurnDeltaBlocks: lastTurnDeltaBlocks as number[],
      blockHashes,
    }
  }
  return {
    schemaVersion,
    source: 'chat-dispatch-system-prompt',
    compiledSystemPromptHash,
    compiledSystemPromptLength,
    blockCount,
    ...(cacheProjection ? { cacheProjection } : {}),
    blocks,
  }
}

function projectSettlement(
  value: unknown,
  rejectUnknown: boolean,
): RuntimeLedgerProviderTurnSettlementProjection | null {
  if (value === null || value === undefined) return null
  const record = readRecord(value, ['schemaVersion', 'source', 'settlement', 'eventCount', 'events'], rejectUnknown)
  if (!record || valueFor(record, 'source') !== 'provider-turn-settlement') return null
  const schemaVersion = readString(valueFor(record, 'schemaVersion'))
  const eventCount = readNonNegativeInteger(valueFor(record, 'eventCount'))
  const settlementRecord = readRecord(valueFor(record, 'settlement'), [
    'finishReason', 'continuationState', 'hasHbsToolFacts', 'hasExternalProviderClaims',
  ], rejectUnknown)
  const eventsValue = inspectDataArray(valueFor(record, 'events'))
  if (!schemaVersion || eventCount === null || !settlementRecord || !eventsValue) return null
  const finishReason = readNullableString(valueFor(settlementRecord, 'finishReason'))
  const continuationState = readString(valueFor(settlementRecord, 'continuationState'))
  if (
    !finishReason.ok
    || continuationState === null
    || typeof valueFor(settlementRecord, 'hasHbsToolFacts') !== 'boolean'
    || typeof valueFor(settlementRecord, 'hasExternalProviderClaims') !== 'boolean'
  ) return null
  const events: RuntimeLedgerProviderTurnSettlementEvent[] = []
  for (const item of eventsValue) {
    const eventRecord = readRecord(item, [
      'kind', 'sourceChunkType', 'toolFactAuthority', 'canCreateHbsToolFact', 'textLength',
      'contentHash', 'toolName', 'runtimeStatus',
    ], rejectUnknown, ['textLength', 'contentHash', 'toolName', 'runtimeStatus'])
    if (!eventRecord) return null
    const kind = readString(valueFor(eventRecord, 'kind'))
    const sourceChunkType = readString(valueFor(eventRecord, 'sourceChunkType'))
    const toolFactAuthority = readString(valueFor(eventRecord, 'toolFactAuthority'))
    const rawTextLength = valueFor(eventRecord, 'textLength')
    const textLengthValue = rawTextLength === null ? undefined : rawTextLength
    const textLength = textLengthValue === undefined ? undefined : readNonNegativeInteger(textLengthValue)
    const optionalStrings = ['contentHash', 'toolName', 'runtimeStatus'] as const
    const projectedOptionalStrings = optionalStrings.map((key) => {
      const candidate = valueFor(eventRecord, key)
      return candidate === undefined || candidate === null ? undefined : readString(candidate)
    })
    if (
      kind === null
      || sourceChunkType === null
      || toolFactAuthority === null
      || typeof valueFor(eventRecord, 'canCreateHbsToolFact') !== 'boolean'
      || (textLengthValue !== undefined && textLength === null)
      || projectedOptionalStrings.some((candidate) => candidate === null)
    ) return null
    events.push({
      kind,
      sourceChunkType,
      toolFactAuthority,
      canCreateHbsToolFact: valueFor(eventRecord, 'canCreateHbsToolFact') as boolean,
      ...(typeof textLength === 'number' ? { textLength } : {}),
      ...(projectedOptionalStrings[0] !== undefined ? { contentHash: projectedOptionalStrings[0]! } : {}),
      ...(projectedOptionalStrings[1] !== undefined ? { toolName: projectedOptionalStrings[1]! } : {}),
      ...(projectedOptionalStrings[2] !== undefined ? { runtimeStatus: projectedOptionalStrings[2]! } : {}),
    })
  }
  if (events.length !== eventCount) return null
  return {
    schemaVersion,
    source: 'provider-turn-settlement',
    settlement: {
      finishReason: finishReason.value,
      continuationState,
      hasHbsToolFacts: valueFor(settlementRecord, 'hasHbsToolFacts') as boolean,
      hasExternalProviderClaims: valueFor(settlementRecord, 'hasExternalProviderClaims') as boolean,
    },
    eventCount,
    events,
  }
}

function projectDocumentEntries(value: unknown, rejectUnknown: boolean): RuntimeLedgerDocumentEntry[] | null {
  const values = inspectDataArray(value)
  if (!values) return null
  const result: RuntimeLedgerDocumentEntry[] = []
  for (const item of values) {
    const record = readRecord(
      item,
      ['path', 'title', 'excerpt', 'source', 'missing', 'readError'],
      rejectUnknown,
      ['missing', 'readError'],
    )
    if (!record) return null
    const path = readString(valueFor(record, 'path'))
    const title = readString(valueFor(record, 'title'))
    const excerpt = readString(valueFor(record, 'excerpt'))
    const source = readString(valueFor(record, 'source'))
    const rawMissing = valueFor(record, 'missing')
    const missing = rawMissing === null ? undefined : rawMissing
    const rawReadError = valueFor(record, 'readError')
    const readError = rawReadError === null ? undefined : rawReadError
    if (path === null || title === null || excerpt === null || source === null || (missing !== undefined && typeof missing !== 'boolean')
      || (readError !== undefined && readString(readError, false) === null)) return null
    result.push({ path, title, excerpt, source, ...(missing !== undefined ? { missing } : {}), ...(typeof readError === 'string' ? { readError } : {}) })
  }
  return result
}

function projectPlanSummary(
  value: unknown,
  rejectUnknown: boolean,
): RuntimeContextLedger['plan']['sessionPlan'] | null | false {
  if (value === null) return null
  if (value === undefined) return rejectUnknown ? false : null
  const record = readRecord(value, ['id', 'title', 'status', 'stepCount'], rejectUnknown)
  if (!record) return false
  const id = readNullableString(valueFor(record, 'id'))
  const title = readString(valueFor(record, 'title'))
  const status = readString(valueFor(record, 'status'))
  const stepCount = readNonNegativeInteger(valueFor(record, 'stepCount'))
  return id.ok && title !== null && status !== null && stepCount !== null
    ? { id: id.value, title, status, stepCount }
    : false
}

function projectTools(value: unknown, rejectUnknown: boolean): RuntimeLedgerToolsSnapshot | null {
  const record = readRecord(value, [
    'allowedTools', 'compiledSurface', 'commandSurface', 'toolScopes', 'mcpServers', 'capabilitySummary',
    'capabilities', 'channels', 'requestSnapshot',
  ], rejectUnknown)
  if (!record) return null
  let requestSnapshot: RuntimeLedgerToolsSnapshot['requestSnapshot']
  const requestValue = valueFor(record, 'requestSnapshot')
  if (requestValue === null) requestSnapshot = null
  else if (requestValue !== undefined) {
    const snapshot = readRecord(requestValue, ['tools', 'providerDeclaration'], rejectUnknown, ['providerDeclaration'])
    const rows = snapshot && inspectDataArray(valueFor(snapshot, 'tools'))
    if (!rows) return null
    const tools: Array<{ name: string; revision: string }> = []
    const names = new Set<string>()
    for (const value of rows) {
      const row = readRecord(value, ['name', 'revision'], rejectUnknown)
      if (!row) return null
      const name = readString(valueFor(row, 'name'), false), revision = readString(valueFor(row, 'revision'), false)
      if (!name || !revision || names.has(name)) return null
      names.add(name); tools.push({ name, revision })
    }
    requestSnapshot = { tools }
    const declaration = valueFor(snapshot, 'providerDeclaration')
    if (declaration !== undefined) {
      const provider = readRecord(declaration, ['protocol', 'tools'], rejectUnknown)
      const protocol = provider && readString(valueFor(provider, 'protocol'), false)
      const entries = provider && inspectDataArray(valueFor(provider, 'tools'))
      if (!protocol || !entries) return null
      const declared: Array<{ name: string; logicalName?: string; type?: string }> = []
      for (const entry of entries) {
        const row = readRecord(entry, ['name', 'type', 'logicalName'], rejectUnknown, ['type', 'logicalName'])
        if (!row) return null
        const name = readString(valueFor(row, 'name'), false)
        const type = readString(valueFor(row, 'type'), false)
        const logicalName = readString(valueFor(row, 'logicalName'), false)
        if (!name || (!type && valueFor(row, 'type') !== undefined) || (!logicalName && valueFor(row, 'logicalName') !== undefined)) return null
        declared.push({ name, ...(type ? { type } : {}), ...(logicalName ? { logicalName } : {}) })
      }
      requestSnapshot.providerDeclaration = { protocol, tools: declared }
    }
  }
  const allowedTools = readStringArray(valueFor(record, 'allowedTools'))
  const compiledRecord = readRecord(valueFor(record, 'compiledSurface'), [
    'schemaVersion', 'source', 'toolsSourceEnabled', 'visible', 'executable',
    'visibleToolNames', 'executableToolNames',
  ], rejectUnknown)
  if (!allowedTools || !compiledRecord) return null
  const compiledSchemaVersion = readString(valueFor(compiledRecord, 'schemaVersion'))
  const compiledSource = readString(valueFor(compiledRecord, 'source'))
  const visible = readNonNegativeInteger(valueFor(compiledRecord, 'visible'))
  const executable = readNonNegativeInteger(valueFor(compiledRecord, 'executable'))
  const visibleToolNames = readStringArray(valueFor(compiledRecord, 'visibleToolNames'))
  const executableToolNames = readStringArray(valueFor(compiledRecord, 'executableToolNames'))
  if (
    compiledSchemaVersion === null
    || compiledSource === null
    || typeof valueFor(compiledRecord, 'toolsSourceEnabled') !== 'boolean'
    || visible === null
    || executable === null
    || executable > visible
    || !visibleToolNames
    || !executableToolNames
    || visibleToolNames.length > visible
    || executableToolNames.length > executable
  ) return null

  const commandValue = valueFor(record, 'commandSurface')
  let commandSurface: RuntimeLedgerToolsSnapshot['commandSurface'] = null
  if (commandValue === undefined && rejectUnknown) return null
  if (commandValue !== null && commandValue !== undefined) {
    const commandRecord = readRecord(commandValue, [
      'schemaVersion', 'generatedAt', 'states', 'visible', 'executable', 'items',
    ], rejectUnknown)
    if (!commandRecord) return null
    const schemaVersion = readString(valueFor(commandRecord, 'schemaVersion'))
    const generatedAt = readString(valueFor(commandRecord, 'generatedAt'))
    const states = readNumberRecord(valueFor(commandRecord, 'states'), rejectUnknown)
    const commandVisible = readNonNegativeInteger(valueFor(commandRecord, 'visible'))
    const commandExecutable = readNonNegativeInteger(valueFor(commandRecord, 'executable'))
    const itemValues = inspectDataArray(valueFor(commandRecord, 'items'))
    if (!schemaVersion || !generatedAt || !states || commandVisible === null || commandExecutable === null || !itemValues) return null
    const items: NonNullable<RuntimeLedgerToolsSnapshot['commandSurface']>['items'] = []
    for (const item of itemValues) {
      const itemRecord = readRecord(item, [
        'capabilityId', 'capabilityName', 'commandState', 'risk', 'scopeSummary', 'reason',
      ], rejectUnknown)
      if (!itemRecord) return null
      const values = ['capabilityId', 'capabilityName', 'commandState', 'risk', 'scopeSummary', 'reason']
        .map((key) => readString(valueFor(itemRecord, key)))
      if (values.some((candidate) => candidate === null)) return null
      items.push({
        capabilityId: values[0]!,
        capabilityName: values[1]!,
        commandState: values[2]!,
        risk: values[3]!,
        scopeSummary: values[4]!,
        reason: values[5]!,
      })
    }
    commandSurface = {
      schemaVersion,
      generatedAt,
      states,
      visible: commandVisible,
      executable: commandExecutable,
      items,
    }
  }

  const toolScopeValue = valueFor(record, 'toolScopes')
  const toolScopeValues = toolScopeValue === undefined && !rejectUnknown ? [] : inspectDataArray(toolScopeValue)
  const mcpValues = inspectDataArray(valueFor(record, 'mcpServers'))
  const capabilitySummaryRecord = readRecord(valueFor(record, 'capabilitySummary'), ['total', 'availability', 'risk'], rejectUnknown)
  const capabilityValues = inspectDataArray(valueFor(record, 'capabilities'))
  if (!toolScopeValues || !mcpValues || !capabilitySummaryRecord || !capabilityValues) return null
  const toolScopes: RuntimeLedgerToolsSnapshot['toolScopes'] = []
  for (const item of toolScopeValues) {
    const itemRecord = readRecord(item, ['id', 'label', 'toolNames', 'status'], rejectUnknown)
    if (!itemRecord) return null
    const id = readString(valueFor(itemRecord, 'id'))
    const label = readString(valueFor(itemRecord, 'label'))
    const toolNames = readStringArray(valueFor(itemRecord, 'toolNames'))
    const status = readString(valueFor(itemRecord, 'status'))
    if (id === null || label === null || !toolNames || status === null) return null
    toolScopes.push({ id, label, toolNames, status })
  }
  const mcpServers: RuntimeLedgerToolsSnapshot['mcpServers'] = []
  for (const item of mcpValues) {
    const itemRecord = readRecord(item, ['id', 'name', 'transport', 'enabled'], rejectUnknown)
    if (!itemRecord) return null
    const id = readString(valueFor(itemRecord, 'id'))
    const name = readString(valueFor(itemRecord, 'name'))
    const transport = readString(valueFor(itemRecord, 'transport'))
    if (id === null || name === null || transport === null || typeof valueFor(itemRecord, 'enabled') !== 'boolean') return null
    mcpServers.push({ id, name, transport, enabled: valueFor(itemRecord, 'enabled') as boolean })
  }
  const availabilityRecord = readRecord(valueFor(capabilitySummaryRecord, 'availability'), ['ready', 'unavailable'], rejectUnknown)
  const total = readNonNegativeInteger(valueFor(capabilitySummaryRecord, 'total'))
  const ready = availabilityRecord ? readNonNegativeInteger(valueFor(availabilityRecord, 'ready')) : null
  const unavailable = availabilityRecord ? readNonNegativeInteger(valueFor(availabilityRecord, 'unavailable')) : null
  const risk = readNumberRecord(valueFor(capabilitySummaryRecord, 'risk'), rejectUnknown)
  if (total === null || ready === null || unavailable === null || !risk) return null
  const capabilities: RuntimeLedgerToolsSnapshot['capabilities'] = []
  for (const item of capabilityValues) {
    const itemRecord = readRecord(item, [
      'id', 'name', 'kind', 'risk', 'policyState', 'enabled', 'mounted', 'source', 'auditState', 'reason',
    ], rejectUnknown)
    if (!itemRecord) return null
    const strings = ['id', 'name', 'kind', 'risk', 'source', 'auditState', 'reason']
      .map((key) => readString(valueFor(itemRecord, key)))
    const policyStateValue = valueFor(itemRecord, 'policyState')
    const policyState = policyStateValue === undefined && !rejectUnknown
      ? strings[5]
      : readString(policyStateValue)
    if (
      strings.some((candidate) => candidate === null)
      || policyState === null
      || typeof valueFor(itemRecord, 'enabled') !== 'boolean'
      || typeof valueFor(itemRecord, 'mounted') !== 'boolean'
    ) return null
    capabilities.push({
      id: strings[0]!,
      name: strings[1]!,
      kind: strings[2]!,
      risk: strings[3]!,
      policyState,
      enabled: valueFor(itemRecord, 'enabled') as boolean,
      mounted: valueFor(itemRecord, 'mounted') as boolean,
      source: strings[4]!,
      auditState: strings[5]!,
      reason: strings[6]!,
    })
  }

  const channelValue = valueFor(record, 'channels')
  const channelValues = channelValue === undefined && !rejectUnknown ? [] : inspectDataArray(channelValue)
  if (!channelValues) return null
  const channels: RuntimeLedgerToolsSnapshot['channels'] = []
  for (const item of channelValues) {
    const itemRecord = readRecord(item, [
      'id', 'label', 'kind', 'status', 'backendType', 'apiProvider', 'defaultModel', 'modelCount',
    ], rejectUnknown)
    if (!itemRecord) return null
    const strings = ['id', 'label', 'kind', 'status', 'backendType']
      .map((key) => readString(valueFor(itemRecord, key)))
    const apiProvider = readNullableString(valueFor(itemRecord, 'apiProvider'))
    const defaultModel = readNullableString(valueFor(itemRecord, 'defaultModel'))
    const modelCount = readNonNegativeInteger(valueFor(itemRecord, 'modelCount'))
    if (strings.some((candidate) => candidate === null) || !apiProvider.ok || !defaultModel.ok || modelCount === null) return null
    channels.push({
      id: strings[0]!,
      label: strings[1]!,
      kind: strings[2]!,
      status: strings[3]!,
      backendType: strings[4]!,
      apiProvider: apiProvider.value,
      defaultModel: defaultModel.value,
      modelCount,
    })
  }

  return {
    ...(requestSnapshot !== undefined ? { requestSnapshot } : {}),
    allowedTools,
    compiledSurface: {
      schemaVersion: compiledSchemaVersion,
      source: compiledSource,
      toolsSourceEnabled: valueFor(compiledRecord, 'toolsSourceEnabled') as boolean,
      visible,
      executable,
      visibleToolNames,
      executableToolNames,
    },
    commandSurface,
    toolScopes,
    mcpServers,
    capabilitySummary: { total, availability: { ready, unavailable }, risk },
    capabilities,
    channels,
  }
}

function projectWorkspaceFolders(
  value: unknown,
  requireKnownFields: boolean,
): RuntimeLedgerWorkspaceFolder[] | null {
  const items = inspectDataArray(value)
  if (!items) return null
  const result: RuntimeLedgerWorkspaceFolder[] = []
  for (const item of items) {
    const folder = readRecord(item, ['path', 'name', 'instructions'], requireKnownFields)
    if (!folder) return null
    const folderPath = readString(valueFor(folder, 'path'), false)
    const folderName = readString(valueFor(folder, 'name'), false)
    const instructions = readRecord(
      valueFor(folder, 'instructions'),
      ['present', 'fileName', 'mode', 'totalLines', 'estimatedTokens', 'budgetTokens', 'excerpt', 'content'],
      requireKnownFields,
      ['fileName', 'mode', 'totalLines', 'excerpt', 'content'],
    )
    if (!folderPath || !folderName || !instructions) return null
    const present = valueFor(instructions, 'present')
    const estimatedTokens = readNonNegativeInteger(valueFor(instructions, 'estimatedTokens'))
    const budgetTokens = readNonNegativeInteger(valueFor(instructions, 'budgetTokens'))
    if (typeof present !== 'boolean' || estimatedTokens === null || budgetTokens === null) return null
    const rawFileName = valueFor(instructions, 'fileName')
    const fileName = rawFileName === undefined ? undefined : readString(rawFileName, false)
    if (fileName === null) return null
    const rawMode = valueFor(instructions, 'mode')
    if (rawMode !== undefined && rawMode !== 'inline' && rawMode !== 'index') return null
    const rawTotalLines = valueFor(instructions, 'totalLines')
    const totalLines = rawTotalLines === undefined ? undefined : readNonNegativeInteger(rawTotalLines)
    if (totalLines === null) return null
    const rawExcerpt = valueFor(instructions, 'excerpt')
    const excerpt = rawExcerpt === undefined ? undefined : readString(rawExcerpt)
    if (excerpt === null) return null
    const rawContent = valueFor(instructions, 'content')
    const content = rawContent === undefined ? undefined : readString(rawContent)
    if (content === null) return null
    result.push({
      path: folderPath,
      name: folderName,
      instructions: {
        present,
        ...(fileName !== undefined ? { fileName } : {}),
        ...(rawMode !== undefined ? { mode: rawMode } : {}),
        ...(totalLines !== undefined ? { totalLines } : {}),
        estimatedTokens,
        budgetTokens,
        ...(excerpt !== undefined ? { excerpt } : {}),
        ...(content !== undefined ? { content } : {}),
      },
    })
  }
  return result
}

function projectSessionLineage(
  value: unknown,
  requireKnownFields: boolean,
): RuntimeLedgerSessionLineage | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  const record = readRecord(value, ['parentSessionId', 'branchedFromMessageId', 'branchBoundarySequence'], requireKnownFields)
  if (!record) return undefined
  const parentSessionId = readNullableString(valueFor(record, 'parentSessionId'))
  const branchedFromMessageId = readNullableString(valueFor(record, 'branchedFromMessageId'))
  const rawBoundary = valueFor(record, 'branchBoundarySequence')
  const branchBoundarySequence = rawBoundary === null ? null : readNonNegativeInteger(rawBoundary)
  if (!parentSessionId.ok || !branchedFromMessageId.ok || (rawBoundary !== null && branchBoundarySequence === null)) return undefined
  return {
    parentSessionId: parentSessionId.value,
    branchedFromMessageId: branchedFromMessageId.value,
    branchBoundarySequence,
  }
}

function projectCompactionOverview(
  value: unknown,
  requireKnownFields: boolean,
): RuntimeLedgerCompactionOverview | null | undefined | false {
  if (value === undefined) return undefined
  if (value === null) return null
  const record = readRecord(value, ['checkpoints', 'activeWindow'], requireKnownFields)
  if (!record) return false
  const rawCheckpoints = inspectDataArray(valueFor(record, 'checkpoints'))
  if (!rawCheckpoints) return false
  const checkpoints: RuntimeLedgerCompactionCheckpoint[] = []
  for (const item of rawCheckpoints) {
    const cp = readRecord(item, [
      'id', 'ordinal', 'createdAt', 'trigger', 'sourceProjection', 'summary', 'summaryTokens',
      'startSequence', 'endSequence', 'visibleMessageCount', 'firstVisibleMessageId', 'lastVisibleMessageId',
      'estimatedTokensBefore', 'estimatedTokensAfter', 'inherited',
    ], requireKnownFields)
    if (!cp) return false
    const id = readString(valueFor(cp, 'id'), false)
    const ordinal = readNonNegativeInteger(valueFor(cp, 'ordinal'))
    const createdAt = readString(valueFor(cp, 'createdAt'))
    const trigger = valueFor(cp, 'trigger')
    const sourceProjection = valueFor(cp, 'sourceProjection')
    const summary = readString(valueFor(cp, 'summary'))
    const summaryTokens = readNonNegativeInteger(valueFor(cp, 'summaryTokens'))
    const startSequence = readNonNegativeInteger(valueFor(cp, 'startSequence'))
    const endSequence = readNonNegativeInteger(valueFor(cp, 'endSequence'))
    const visibleMessageCount = readNonNegativeInteger(valueFor(cp, 'visibleMessageCount'))
    const firstVisibleMessageId = readNullableString(valueFor(cp, 'firstVisibleMessageId'))
    const lastVisibleMessageId = readNullableString(valueFor(cp, 'lastVisibleMessageId'))
    const rawBefore = valueFor(cp, 'estimatedTokensBefore')
    const estimatedTokensBefore = rawBefore === null ? null : readNonNegativeInteger(rawBefore)
    const rawAfter = valueFor(cp, 'estimatedTokensAfter')
    const estimatedTokensAfter = rawAfter === null ? null : readNonNegativeInteger(rawAfter)
    const inherited = valueFor(cp, 'inherited')
    if (
      !id
      || ordinal === null
      || createdAt === null
      || (trigger !== 'manual' && trigger !== 'automatic')
      || (sourceProjection !== 'full' && sourceProjection !== 'tool_results')
      || summary === null
      || summaryTokens === null
      || startSequence === null
      || endSequence === null
      || visibleMessageCount === null
      || !firstVisibleMessageId.ok
      || !lastVisibleMessageId.ok
      || (rawBefore !== null && estimatedTokensBefore === null)
      || (rawAfter !== null && estimatedTokensAfter === null)
      || typeof inherited !== 'boolean'
    ) return false
    checkpoints.push({
      id,
      ordinal,
      createdAt,
      trigger,
      sourceProjection,
      summary,
      summaryTokens,
      startSequence,
      endSequence,
      visibleMessageCount,
      firstVisibleMessageId: firstVisibleMessageId.value,
      lastVisibleMessageId: lastVisibleMessageId.value,
      estimatedTokensBefore,
      estimatedTokensAfter,
      inherited,
    })
  }
  const activeRecord = readRecord(valueFor(record, 'activeWindow'), [
    'afterSequence', 'visibleMessageCount', 'firstVisibleMessageId', 'lastVisibleMessageId',
    'conversationTokens', 'toolResultTokens', 'activeSummaryTokens',
    'providerAnchorTokens', 'contextWindowTokens', 'activeToolCalls',
  ], requireKnownFields)
  if (!activeRecord) return false
  const afterSequence = readNonNegativeInteger(valueFor(activeRecord, 'afterSequence'))
  const visibleMessageCount = readNonNegativeInteger(valueFor(activeRecord, 'visibleMessageCount'))
  const firstVisibleMessageId = readNullableString(valueFor(activeRecord, 'firstVisibleMessageId'))
  const lastVisibleMessageId = readNullableString(valueFor(activeRecord, 'lastVisibleMessageId'))
  const conversationTokens = readNonNegativeInteger(valueFor(activeRecord, 'conversationTokens'))
  const toolResultTokens = readNonNegativeInteger(valueFor(activeRecord, 'toolResultTokens'))
  const activeSummaryTokens = readNonNegativeInteger(valueFor(activeRecord, 'activeSummaryTokens'))
  const rawAnchor = valueFor(activeRecord, 'providerAnchorTokens')
  const providerAnchorTokens = rawAnchor === null ? null : readNonNegativeInteger(rawAnchor)
  const rawWindow = valueFor(activeRecord, 'contextWindowTokens')
  const contextWindowTokens = rawWindow === null ? null : readNonNegativeInteger(rawWindow)
  const rawCalls = inspectDataArray(valueFor(activeRecord, 'activeToolCalls'))
  if (
    afterSequence === null
    || visibleMessageCount === null
    || !firstVisibleMessageId.ok
    || !lastVisibleMessageId.ok
    || conversationTokens === null
    || toolResultTokens === null
    || activeSummaryTokens === null
    || (rawAnchor !== null && providerAnchorTokens === null)
    || (rawWindow !== null && contextWindowTokens === null)
    || !rawCalls
  ) return false
  const activeToolCalls: RuntimeLedgerActiveToolCallRef[] = []
  for (const rawCall of rawCalls) {
    const call = readRecord(rawCall, ['messageId', 'callId', 'name', 'hasResult'], requireKnownFields)
    if (!call) return false
    const messageId = readString(valueFor(call, 'messageId'), false)
    const callId = readString(valueFor(call, 'callId'), false)
    const name = readString(valueFor(call, 'name'), false)
    const hasResult = valueFor(call, 'hasResult')
    if (!messageId || !callId || !name || typeof hasResult !== 'boolean') return false
    activeToolCalls.push({ messageId, callId, name, hasResult })
  }
  const activeWindow: RuntimeLedgerActiveHistoryWindow = {
    afterSequence,
    visibleMessageCount,
    firstVisibleMessageId: firstVisibleMessageId.value,
    lastVisibleMessageId: lastVisibleMessageId.value,
    conversationTokens,
    toolResultTokens,
    activeSummaryTokens,
    providerAnchorTokens,
    contextWindowTokens,
    activeToolCalls,
  }
  return { checkpoints, activeWindow }
}

const segmentCategories = new Set<PromptSegmentCategory>(['host-policy', 'model-tuning', 'persona-preset', 'prompt-module',
  'user-profile', 'plugin-hook', 'capability-surface', 'extension-role', 'scene-contract', 'plugin-context'])

export function readEffectivePromptSegments(value: unknown): EffectivePromptSegment[] | null {
  if (!Array.isArray(value)) return null
  const segments: EffectivePromptSegment[] = []
  for (const item of value) {
    const row = inspectDataRecord(item)?.source
    if (!row || typeof row.id !== 'string' || typeof row.title !== 'string' || typeof row.source !== 'string'
        || typeof row.content !== 'string' || typeof row.contentHash !== 'string' || typeof row.excerpt !== 'string'
        || typeof row.enabled !== 'boolean' || readNonNegativeInteger(row.estimatedTokens) === null
        || !segmentCategories.has(row.category as PromptSegmentCategory)
        || typeof row.placement !== 'string' || row.placement !== 'model-step' && !Object.hasOwn(PROMPT_SEGMENT_PLACEMENT_ORDER, row.placement)) return null
    const placement = row.placement as EffectivePromptSegment['placement']
    const cacheAffinity = placement === 'model-step' ? 'tail' : derivePromptSegmentCacheAffinity(placement)
    if (row.cacheAffinity !== cacheAffinity) return null
    const matchedRules = row.matchedRules === undefined ? undefined : inspectDataArray(row.matchedRules)?.map(item => {
      const rule = inspectDataRecord(item)?.source
      return rule && typeof rule.id === 'string' && typeof rule.matcher === 'string' ? { id: rule.id, matcher: rule.matcher } : null
    })
    if (row.matchedRules !== undefined && (!matchedRules || matchedRules.some(rule => !rule))) return null
    const traits = row.traits === undefined ? undefined : readStringArray(row.traits)
    if (traits === null || row.family !== undefined && row.family !== null && typeof row.family !== 'string') return null
    const scene = inspectDataRecord(row.scene)?.source
    const sceneSource = scene && typeof scene.extensionId === 'string' && typeof scene.packageId === 'string'
      && typeof scene.extensionName === 'string' && (scene.slotId === undefined || typeof scene.slotId === 'string')
      && (scene.sessionProfileId === undefined || typeof scene.sessionProfileId === 'string')
      ? { extensionId: scene.extensionId, packageId: scene.packageId, extensionName: scene.extensionName,
        ...(typeof scene.slotId === 'string' && { slotId: scene.slotId }), ...(typeof scene.sessionProfileId === 'string' && { sessionProfileId: scene.sessionProfileId }) } : undefined
    if (row.scene !== undefined && !sceneSource) return null
    if (row.category === 'plugin-context' && (!sceneSource || placement !== 'runtime-context' && placement !== 'user-turn-tail')) return null
    segments.push({ id: row.id, title: row.title, source: row.source, category: row.category as PromptSegmentCategory,
      ...(sceneSource && { scene: sceneSource }),
      placement, cacheAffinity, enabled: row.enabled, estimatedTokens: row.estimatedTokens as number,
      contentHash: row.contentHash, excerpt: row.excerpt, content: row.content,
      ...(matchedRules ? { matchedRules: matchedRules.filter(rule => rule !== null) } : {}),
      ...(typeof row.builtinFamilyEnabled === 'boolean' ? { builtinFamilyEnabled: row.builtinFamilyEnabled } : {}),
      ...(traits ? { traits } : {}), ...(row.family !== undefined ? { family: row.family } : {}) })
  }
  return segments
}

function projectRuntimeContextLedger(
  value: unknown,
  expected: Readonly<{ sessionId: string; detailLevel: RuntimeContextLedgerDetailLevel }>,
  requireKnownFields: boolean,
): RuntimeContextLedger | null {
  try {
    const record = inspectDataRecord(value)
    if (!record) return null
    if (requireKnownFields && [...RUNTIME_CONTEXT_LEDGER_KEYS].some((key) => !OPTIONAL_TOP_LEVEL_LEDGER_KEYS.has(key) && !record.keys.includes(key))) return null
    const lineageValue = valueFor(record, 'lineage')
    const lineage = lineageValue === undefined ? undefined : projectSessionLineage(lineageValue, requireKnownFields)
    if (lineageValue !== undefined && lineage === undefined) return null
    const compactionValueTop = valueFor(record, 'compaction')
    const compactionOverview = projectCompactionOverview(compactionValueTop, requireKnownFields)
    if (compactionOverview === false) return null
    const memoryValue = valueFor(record, 'projectMemory')
    let projectMemory: RuntimeContextLedger['projectMemory']
    if (memoryValue === null) projectMemory = null
    else if (memoryValue !== undefined) {
      const memory = cloneDataValue(memoryValue)
      if (memory === JSON_CLONE_FAILED || !memory || typeof memory !== 'object' || Array.isArray(memory)) return null
      const row = memory as Record<string, unknown>
      const state = normalizeProjectMemoryState(row)
      const requestId = row.requestId === null ? undefined : row.requestId
      if (!state || row.source !== 'project-memory' || typeof row.turnId !== 'string' || !row.turnId
          || typeof row.originalAvailable !== 'boolean' || typeof row.estimatedTokens !== 'number'
          || !Number.isSafeInteger(row.estimatedTokens) || row.estimatedTokens < 0
          || requestId !== undefined && typeof requestId !== 'string') return null
      projectMemory = { ...state, source: 'project-memory', turnId: row.turnId,
        ...(row.requestKind === 'answer' || row.requestKind === 'compaction' ? { requestKind: row.requestKind } : {}),
        estimatedTokens: row.estimatedTokens, originalAvailable: row.originalAvailable,
        ...(typeof requestId === 'string' ? { requestId } : {}),
      }
    }
    const version = readNonNegativeInteger(valueFor(record, 'version'))
    const generatedAt = readString(valueFor(record, 'generatedAt'), false)
    if (version === null || !generatedAt || valueFor(record, 'detailLevel') !== expected.detailLevel) return null

    const sessionRecord = readRecord(valueFor(record, 'session'), ['id', 'title', 'messageCount'], requireKnownFields)
    const workspaceRecord = readRecord(valueFor(record, 'workspace'), ['path', 'folders'], requireKnownFields, ['folders'])
    const routeRecord = readRecord(valueFor(record, 'route'), ['backendType', 'apiProvider', 'model'], requireKnownFields)
    if (!sessionRecord || !workspaceRecord || !routeRecord || valueFor(sessionRecord, 'id') !== expected.sessionId) return null
    const sessionTitle = readString(valueFor(sessionRecord, 'title'))
    const messageCount = readNonNegativeInteger(valueFor(sessionRecord, 'messageCount'))
    const workspacePath = readNullableString(valueFor(workspaceRecord, 'path'))
    const rawWorkspaceFolders = valueFor(workspaceRecord, 'folders')
    const workspaceFolders = rawWorkspaceFolders === undefined ? undefined : projectWorkspaceFolders(rawWorkspaceFolders, requireKnownFields)
    if (rawWorkspaceFolders !== undefined && !workspaceFolders) return null
    const backendType = readNullableString(valueFor(routeRecord, 'backendType'))
    const apiProvider = readNullableString(valueFor(routeRecord, 'apiProvider'))
    const model = readNullableString(valueFor(routeRecord, 'model'))
    if (sessionTitle === null || messageCount === null || !workspacePath.ok || !backendType.ok || !apiProvider.ok || !model.ok) return null

    const contextPolicyRecord = readRecord(valueFor(record, 'contextPolicy'), [
      'profileId', 'profileName', 'scope', 'globalTokenBudget', 'activeSources', 'sources', 'updatedAt', 'compaction',
    ], requireKnownFields, ['compaction'])
    if (!contextPolicyRecord) return null
    const profileId = readNullableString(valueFor(contextPolicyRecord, 'profileId'))
    const profileName = readNullableString(valueFor(contextPolicyRecord, 'profileName'))
    const policyScopeValue = valueFor(contextPolicyRecord, 'scope')
    const globalTokenBudget = readNonNegativeInteger(valueFor(contextPolicyRecord, 'globalTokenBudget'))
    const rawCompaction = valueFor(contextPolicyRecord, 'compaction')
    const compactionValue = rawCompaction === null ? undefined : rawCompaction
    const compaction = compactionValue === undefined ? undefined : normalizeRuntimeContextCompactionPolicy(cloneDataValue(compactionValue))
    const rawPrompt = valueFor(contextPolicyRecord, 'compactionPrompt')
    const p = inspectDataRecord(rawPrompt)?.source
    const compactionPrompt: RuntimeCompactionPrompt | undefined = p && isSessionCompactionMode(p.mode)
      && (p.source === 'builtin' || p.source === 'profile' || p.source === 'session' || p.source === 'plugin-scene')
      && typeof p.title === 'string' && typeof p.instruction === 'string' && (p.promptModuleId === undefined || typeof p.promptModuleId === 'string')
      && (p.keepRecentTurns === undefined || typeof p.keepRecentTurns === 'number' && Number.isSafeInteger(p.keepRecentTurns) && p.keepRecentTurns > 0)
      ? { mode: p.mode, source: p.source, title: p.title, instruction: p.instruction,
        ...(p.promptModuleId !== undefined && { promptModuleId: p.promptModuleId }), ...(p.keepRecentTurns !== undefined && { keepRecentTurns: p.keepRecentTurns }) } : undefined
    if (rawPrompt !== undefined && !compactionPrompt) return null
    const activeSources = projectContextSources(valueFor(contextPolicyRecord, 'activeSources'), requireKnownFields)
    const sources = projectContextSources(valueFor(contextPolicyRecord, 'sources'), requireKnownFields)
    const updatedAt = readNullableString(valueFor(contextPolicyRecord, 'updatedAt'))
    if (
      !profileId.ok
      || !profileName.ok
      || (policyScopeValue !== 'profile' && policyScopeValue !== 'session')
      || globalTokenBudget === null
      || !activeSources
      || !sources
      || !updatedAt.ok
    ) return null

    const statsRecord = readRecord(valueFor(record, 'stats'), [
      'estimatedTotalTokens', 'contextScopeTokens', 'promptAppendTokens', 'promptBlockTokens',
      'documentTokens', 'historyTokens', 'historyMessages',
    ], requireKnownFields)
    if (!statsRecord) return null
    let historyImages: RuntimeContextLedger['stats']['historyImages']
    const imageStats = valueFor(statsRecord, 'historyImages')
    if (imageStats !== undefined) {
      const record = readRecord(imageStats, ['imageCount', 'byteLength'], requireKnownFields)
      if (!record) return null
      const imageCount = readNonNegativeInteger(valueFor(record, 'imageCount'))
      const byteLength = readNonNegativeInteger(valueFor(record, 'byteLength'))
      if (imageCount === null || byteLength === null) return null
      historyImages = { imageCount, byteLength }
    }
    const statsKeys = [
      'estimatedTotalTokens', 'contextScopeTokens', 'promptAppendTokens', 'promptBlockTokens',
      'documentTokens', 'historyTokens', 'historyMessages',
    ] as const
    const statValues = statsKeys.map((key) => readNonNegativeInteger(valueFor(statsRecord, key)))
    if (statValues.some((candidate) => candidate === null)) return null

    const promptRecord = readRecord(valueFor(record, 'prompt'), [
      'profileId', 'profileName', 'libraryAccessEnabled', 'resolvedPromptModuleIds',
      'unresolvedPromptModuleIds', 'disabledPromptModuleIds', 'hashes', 'blocks',
      'chatDispatchSystemPromptMirror', 'providerTurnSettlementProjection',
    ], requireKnownFields)
    if (!promptRecord) return null
    const promptProfileId = readNullableString(valueFor(promptRecord, 'profileId'))
    const promptProfileName = readNullableString(valueFor(promptRecord, 'profileName'))
    const resolvedPromptModuleIds = readStringArray(valueFor(promptRecord, 'resolvedPromptModuleIds'))
    const unresolvedPromptModuleIds = readStringArray(valueFor(promptRecord, 'unresolvedPromptModuleIds'))
    const skipped = valueFor(promptRecord, 'skippedPromptModuleIds')
    const skippedPromptModuleIds = skipped === undefined ? undefined : readStringArray(skipped)
    if (skippedPromptModuleIds === null) return null
    const disabledPromptModuleIds = readStringArray(valueFor(promptRecord, 'disabledPromptModuleIds'))
    const hashesValue = valueFor(promptRecord, 'hashes')
    const hashes = hashesValue === null ? null : readNullableStringRecord(hashesValue, requireKnownFields)
    const segmentBasis = valueFor(promptRecord, 'segmentBasis')
    if (segmentBasis !== undefined && segmentBasis !== 'sampled' && segmentBasis !== 'configuration') return null
    const rawErrors = valueFor(promptRecord, 'promptModuleReadErrors')
    const promptModuleReadErrors = Array.isArray(rawErrors) ? rawErrors.flatMap(row => {
      const error = inspectDataRecord(row)?.source
      return error && typeof error.id === 'string' && typeof error.scope === 'string' && typeof error.message === 'string'
        ? [{ id: error.id, scope: error.scope, message: error.message }] : []
    }) : undefined
    const segmentInput = valueFor(promptRecord, 'effectivePromptSegments')
    const effectivePromptSegments = segmentInput === undefined ? undefined : readEffectivePromptSegments(segmentInput)
    if (effectivePromptSegments === null) return null
    const systemPromptTokens = effectivePromptSegments?.reduce((sum, part) => sum + part.estimatedTokens, 0)
      ?? readNonNegativeInteger(valueFor(statsRecord, 'systemPromptTokens')) ?? undefined
    const blocks = projectPromptBlocks(valueFor(promptRecord, 'blocks'), requireKnownFields)
    const mirrorValue = valueFor(promptRecord, 'chatDispatchSystemPromptMirror')
    const chatDispatchSystemPromptMirror = projectPromptMirror(mirrorValue, requireKnownFields)
    const settlementValue = valueFor(promptRecord, 'providerTurnSettlementProjection')
    const providerTurnSettlementProjection = projectSettlement(settlementValue, requireKnownFields)
    if (
      !promptProfileId.ok
      || !promptProfileName.ok
      || typeof valueFor(promptRecord, 'libraryAccessEnabled') !== 'boolean'
      || !resolvedPromptModuleIds
      || !unresolvedPromptModuleIds
      || !disabledPromptModuleIds
      || (hashesValue !== null && !hashes)
      || !blocks
      || (mirrorValue === undefined && requireKnownFields)
      || (mirrorValue !== null && mirrorValue !== undefined && !chatDispatchSystemPromptMirror)
      || (settlementValue === undefined && requireKnownFields)
      || (settlementValue !== null && settlementValue !== undefined && !providerTurnSettlementProjection)
    ) return null

    const documentsRecord = readRecord(valueFor(record, 'documents'), ['manifestPath', 'pinned', 'excluded'], requireKnownFields)
    if (!documentsRecord) return null
    const manifestPath = readNullableString(valueFor(documentsRecord, 'manifestPath'))
    const pinned = projectDocumentEntries(valueFor(documentsRecord, 'pinned'), requireKnownFields)
    const excluded = readStringArray(valueFor(documentsRecord, 'excluded'))
    if (!manifestPath.ok || !pinned || !excluded) return null

    const planRecord = readRecord(valueFor(record, 'plan'), [
      'includedInContextScope', 'assignedPlanId', 'assignedStepId', 'sessionPlan', 'globalPlan', 'scope',
    ], requireKnownFields)
    if (!planRecord || typeof valueFor(planRecord, 'includedInContextScope') !== 'boolean') return null
    const assignedPlanIdValue = valueFor(planRecord, 'assignedPlanId')
    const assignedStepIdValue = valueFor(planRecord, 'assignedStepId')
    const assignedPlanId = assignedPlanIdValue === undefined && !requireKnownFields
      ? { ok: true as const, value: null }
      : readNullableString(assignedPlanIdValue)
    const assignedStepId = assignedStepIdValue === undefined && !requireKnownFields
      ? { ok: true as const, value: null }
      : readNullableString(assignedStepIdValue)
    const sessionPlan = projectPlanSummary(valueFor(planRecord, 'sessionPlan'), requireKnownFields)
    const globalPlan = projectPlanSummary(valueFor(planRecord, 'globalPlan'), requireKnownFields)
    const planScopeValue = valueFor(planRecord, 'scope')
    const planScopeClone = planScopeValue === null ? null : cloneDataValue(planScopeValue)
    if (
      !assignedPlanId.ok
      || !assignedStepId.ok
      || sessionPlan === false
      || globalPlan === false
      || planScopeClone === JSON_CLONE_FAILED
      || (planScopeClone !== null && !inspectDataRecord(planScopeClone))
    ) return null

    const tools = projectTools(valueFor(record, 'tools'), requireKnownFields)
    if (!tools) return null
    return {
      version,
      detailLevel: expected.detailLevel,
      ...(projectMemory === undefined ? {} : { projectMemory }),
      ...(lineage === undefined ? {} : { lineage }),
      ...(compactionOverview === undefined ? {} : { compaction: compactionOverview }),
      generatedAt,
      session: { id: expected.sessionId, title: sessionTitle, messageCount },
      workspace: {
        path: workspacePath.value,
        ...(workspaceFolders ? { folders: workspaceFolders } : {}),
      },
      route: { backendType: backendType.value, apiProvider: apiProvider.value, model: model.value },
      contextPolicy: {
        profileId: profileId.value,
        profileName: profileName.value,
        scope: policyScopeValue,
        globalTokenBudget,
        ...(compaction ? { compaction } : {}),
        ...(compactionPrompt && { compactionPrompt }),
        activeSources,
        sources,
        updatedAt: updatedAt.value,
      },
      stats: {
        ...Object.fromEntries(statsKeys.map((key, index) => [key, statValues[index]!])) as Omit<RuntimeContextLedger['stats'], 'historyImages'>,
        ...(historyImages ? { historyImages } : {}),
        ...(systemPromptTokens !== undefined ? { systemPromptTokens } : {}),
      },
      prompt: {
        profileId: promptProfileId.value,
        profileName: promptProfileName.value,
        libraryAccessEnabled: valueFor(promptRecord, 'libraryAccessEnabled') as boolean,
        resolvedPromptModuleIds,
        unresolvedPromptModuleIds,
        ...(skippedPromptModuleIds && { skippedPromptModuleIds }),
        disabledPromptModuleIds,
        hashes,
        blocks,
        ...(effectivePromptSegments ? { effectivePromptSegments } : {}),
        ...(segmentBasis ? { segmentBasis } : {}),
        ...(promptModuleReadErrors ? { promptModuleReadErrors } : {}),
        chatDispatchSystemPromptMirror,
        providerTurnSettlementProjection,
      },
      documents: { manifestPath: manifestPath.value, pinned, excluded },
      plan: {
        includedInContextScope: valueFor(planRecord, 'includedInContextScope') as boolean,
        assignedPlanId: assignedPlanId.value,
        assignedStepId: assignedStepId.value,
        sessionPlan,
        globalPlan,
        scope: planScopeClone as Record<string, unknown> | null,
      },
      tools,
    }
  } catch {
    return null
  }
}

/** Main-owned projection from the richer internal ledger to the public IPC DTO. */
export function projectRuntimeContextLedgerResponse(
  value: unknown,
  expected: Readonly<{ sessionId: string; detailLevel: RuntimeContextLedgerDetailLevel }>,
): RuntimeContextLedger | null {
  return projectRuntimeContextLedger(value, expected, false)
}

/** Renderer decoder for the public IPC DTO; tolerates same-schema unknown keys. */
export function parseRuntimeContextLedgerResponse(
  value: unknown,
  expected: Readonly<{ sessionId: string; detailLevel: RuntimeContextLedgerDetailLevel }>,
): RuntimeContextLedger | null {
  return projectRuntimeContextLedger(value, expected, true)
}

const CHECKPOINT_LEDGER_KEYS = new Set(['version', 'generatedAt', 'runtimeCheckpoint'])
const CHECKPOINT_SNAPSHOT_KEYS = [
  'version', 'id', 'sessionId', 'status', 'createdAt', 'updatedAt', 'workspacePath', 'backendType',
  'apiProvider', 'model', 'historyMessageCount', 'retainedMessageCount', 'estimatedInputTokens',
  'estimatedRetainedTokens', 'compactionSegmentIds', 'supersedesCheckpointIds',
  'supersededByCheckpointId', 'recoverySourceCheckpointId', 'recoveryPromptInjectedAt',
  'currentUserPreview', 'responsePreview', 'errorMessage', 'reason',
] as const
const CHECKPOINT_OPTIONAL_STRING_KEYS = new Set([
  'workspacePath', 'backendType', 'apiProvider', 'model', 'supersededByCheckpointId',
  'recoverySourceCheckpointId', 'recoveryPromptInjectedAt', 'currentUserPreview',
  'responsePreview', 'errorMessage', 'reason',
])

function projectRuntimeCheckpointLedger(
  value: unknown,
  expectedSessionId: string,
  requireKnownFields: boolean,
): RuntimeCheckpointLedger | null {
  try {
    const record = inspectDataRecord(value)
    if (!record) return null
    if (requireKnownFields && [...CHECKPOINT_LEDGER_KEYS].some((key) => !record.keys.includes(key))) return null
    const version = readNonNegativeInteger(valueFor(record, 'version'))
    const generatedAt = readString(valueFor(record, 'generatedAt'), false)
    const snapshotValue = valueFor(record, 'runtimeCheckpoint')
    if (version === null || !generatedAt) return null
    if (snapshotValue === null || snapshotValue === undefined) {
      if (snapshotValue === undefined && requireKnownFields) return null
      return { version, generatedAt, runtimeCheckpoint: null }
    }
    const snapshotRecord = readRecord(
      snapshotValue,
      [...CHECKPOINT_SNAPSHOT_KEYS],
      requireKnownFields,
      [...CHECKPOINT_OPTIONAL_STRING_KEYS],
    )
    if (!snapshotRecord || valueFor(snapshotRecord, 'sessionId') !== expectedSessionId) return null
    const numberKeys = [
      'version', 'historyMessageCount', 'retainedMessageCount', 'estimatedInputTokens',
      'estimatedRetainedTokens',
    ] as const
    const stringKeys = [
      'id', 'sessionId', 'status', 'createdAt', 'updatedAt', 'workspacePath', 'backendType',
      'apiProvider', 'model', 'supersededByCheckpointId', 'recoverySourceCheckpointId',
      'recoveryPromptInjectedAt', 'currentUserPreview', 'responsePreview', 'errorMessage', 'reason',
    ] as const
    const numbers = numberKeys.map((key) => readNonNegativeInteger(valueFor(snapshotRecord, key)))
    const strings = stringKeys.map((key) => {
      const candidate = valueFor(snapshotRecord, key)
      if ((candidate === null || candidate === undefined) && CHECKPOINT_OPTIONAL_STRING_KEYS.has(key)) {
        return ''
      }
      return readString(candidate)
    })
    const compactionSegmentIds = readStringArray(valueFor(snapshotRecord, 'compactionSegmentIds'))
    const supersedesCheckpointIds = readStringArray(valueFor(snapshotRecord, 'supersedesCheckpointIds'))
    if (numbers.some((item) => item === null) || strings.some((item) => item === null) || !compactionSegmentIds || !supersedesCheckpointIds) return null
    const numberValues = Object.fromEntries(numberKeys.map((key, index) => [key, numbers[index]!])) as Record<typeof numberKeys[number], number>
    const stringValues = Object.fromEntries(stringKeys.map((key, index) => [key, strings[index]!])) as Record<typeof stringKeys[number], string>
    return {
      version,
      generatedAt,
      runtimeCheckpoint: {
        ...numberValues,
        ...stringValues,
        compactionSegmentIds,
        supersedesCheckpointIds,
      },
    }
  } catch {
    return null
  }
}

export function projectRuntimeCheckpointLedgerResponse(
  value: unknown,
  expectedSessionId: string,
): RuntimeCheckpointLedger | null {
  return projectRuntimeCheckpointLedger(value, expectedSessionId, false)
}

export function parseRuntimeCheckpointLedgerResponse(
  value: unknown,
  expectedSessionId: string,
): RuntimeCheckpointLedger | null {
  return projectRuntimeCheckpointLedger(value, expectedSessionId, true)
}
