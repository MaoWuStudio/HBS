// SPDX-License-Identifier: MPL-2.0
import { requireSystemPromptCachePrefixLength, serializeCanonicalJson } from './cache.js'
import { readHarnessNestedToolSource } from './nestedTools.js'
import { decodeHarnessFinalOutput } from './finalOutput.js'
import { cloneFrozenCanonicalJsonValue, cloneFrozenSnapshotJson, freezeCodecContainer, freezeCodecProjection, isJsonObject } from './json.js'
import { HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION } from './sessionSchema.js'
import { decodeIncompleteOutcome, decodeProviderActivity } from './providerActivity.js'
import { bindHarnessDeferredMessage, deferredMessage, type HarnessDeferredMessageShape } from './deferredTranscript.js'
import type {
  HarnessAssistantPart,
  HarnessContentPart,
  HarnessContextCheckpoint,
  HarnessDocumentContentLayer,
  HarnessDocumentPageSlice,
  HarnessExternalContext,
  HarnessFilePart,
  HarnessFileSlice,
  HarnessMediaClipSlice,
  HarnessMessage,
  HarnessMessageRole,
  HarnessProviderContinuation,
  HarnessSamplingCheckpoint,
  HarnessSessionSnapshot,
  HarnessSpreadsheetContentLayer,
  HarnessSpreadsheetSlice,
  HarnessToolCall,
  HarnessToolResultReference,
  HarnessTurnSnapshot,
  HarnessVideoContentLayer,
  HarnessVideoProcessingMode,
  HarnessVideoSlice,
  JsonObject,
  JsonValue,
} from './types.js'

const MESSAGE_ROLES = new Set<HarnessMessageRole>([
  'system',
  'user',
  'assistant',
  'tool',
])
const IMAGE_DETAILS = new Set(['auto', 'low', 'high', 'original'])
const DOCUMENT_CONTENT_LAYERS = new Set<HarnessDocumentContentLayer>(['page_image', 'page_text'])
const SPREADSHEET_CONTENT_LAYERS = new Set<HarnessSpreadsheetContentLayer>(['data', 'formulas', 'visual'])
const VIDEO_CONTENT_LAYERS = new Set<HarnessVideoContentLayer>(['frames', 'audio', 'transcript'])
const VIDEO_PROCESSING_MODES = new Set<HarnessVideoProcessingMode>(['auto', 'static', 'agentic'])
const TOOL_RESULT_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'indeterminate',
])
const TURN_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled'])
const decodedSessionSnapshots = new WeakSet<object>()
const decodedMessages = new WeakMap<object, HarnessMessage>()
const decodedTurns = new WeakMap<object, HarnessTurnSnapshot>()
const verifiedSnapshotTransitions = new WeakMap<HarnessSessionSnapshot, Readonly<{
  previous: HarnessSessionSnapshot
  changedTurns: readonly number[]
}>>()
const decodedSamplingCheckpoints = new WeakMap<object, Readonly<HarnessSamplingCheckpoint>>()
const boundSamplingPrefixes = new WeakMap<object, Readonly<{
  ids: readonly string[]
  count: number
}>>()
const detachedSamplingIdVectors = new WeakMap<object, readonly string[]>()
const samplingIdsBySnapshot = new WeakMap<HarnessSessionSnapshot, { ids: string[]; count: number }>()
const samplingVectorIdentities = new WeakMap<object, object>()

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value
}

function requireSafeInteger(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new TypeError(`${label} must be a safe integer greater than or equal to ${minimum}.`)
  }
  return Number(value)
}

function requireExactKeys(
  value: JsonObject,
  required: readonly string[],
  _optional: readonly string[] = [],
  label = 'value',
): void {
  if (required.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError(`${label} has an invalid shape.`)
  }
}

function requireJsonObject(value: unknown, label: string): JsonObject {
  // Every caller receives a child of canonicalJson's validated immutable tree.
  // Revalidating its entire subtree at every field makes nested history decoding
  // traverse the same metadata repeatedly.
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a JSON object.`)
  }
  return value as JsonObject
}

function canonicalJson(value: unknown, label: string): JsonValue {
  return cloneFrozenCanonicalJsonValue(value, label)
}

export function decodeHarnessProviderContinuation(
  value: unknown,
  label = 'Provider continuation',
): Readonly<HarnessProviderContinuation> {
  const envelope = requireJsonObject(canonicalJson(value, label), label)
  requireExactKeys(envelope, ['schemaVersion', 'provider', 'protocol', 'data'], ['modelId'], label)
  if (envelope.schemaVersion !== 1) throw new TypeError(`${label} has an unsupported schema version.`)
  return Object.freeze({
    schemaVersion: 1,
    provider: requireIdentifier(envelope.provider, `${label}.provider`),
    protocol: requireIdentifier(envelope.protocol, `${label}.protocol`),
    ...(envelope.modelId === undefined ? {} : {
      modelId: requireIdentifier(envelope.modelId, `${label}.modelId`),
    }),
    data: requireJsonObject(envelope.data, `${label}.data`),
  })
}

function decodeAssistantParts(value: unknown, label: string): readonly HarnessAssistantPart[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array.`)
  return Object.freeze(value.map((candidate, index): HarnessAssistantPart => {
    const part = requireJsonObject(candidate, `${label}[${index}]`)
    if (part.type === 'provider_activity') {
      requireExactKeys(part, ['type', 'activityId'], [], label)
      return Object.freeze({ type: 'provider_activity', activityId: requireIdentifier(part.activityId, label) })
    }
    if (part.type === 'tool_call') {
      requireExactKeys(part, ['type', 'callId'], [], label)
      return Object.freeze({ type: 'tool_call', callId: requireIdentifier(part.callId, label) })
    }
    requireExactKeys(part, ['type', 'text'], [], label)
    if ((part.type !== 'text' && part.type !== 'reasoning') || typeof part.text !== 'string') {
      throw new TypeError(`${label}[${index}] has an unknown public assistant part.`)
    }
    return Object.freeze({ type: part.type, text: part.text })
  }))
}

function decodeNonNegativeFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative finite number.`)
  }
  return value
}

function decodeContentLayerList<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  label: string,
): readonly T[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty array.`)
  }
  return Object.freeze(value.map((entry, idx) => {
    if (typeof entry !== 'string' || !allowed.has(entry as T)) {
      throw new TypeError(`${label}[${idx}] is invalid.`)
    }
    return entry as T
  }))
}

function rejectUnexpectedKeys(
  value: JsonObject,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TypeError(`${label} contains an unexpected property ${JSON.stringify(key)}.`)
    }
  }
}

const FILE_PART_ALLOWED_KEYS = new Set(['type', 'source', 'detail', 'name', 'slice'])
const FILE_SLICE_ALLOWED_KEYS = new Set(['pages', 'spreadsheet', 'audio', 'video'])
const PAGE_SLICE_ALLOWED_KEYS = new Set(['startPage', 'endPage', 'contentLayers'])
const SPREADSHEET_SLICE_ALLOWED_KEYS = new Set(['sheetIndex', 'visibleCells', 'contentLayers'])
const AUDIO_SLICE_ALLOWED_KEYS = new Set(['startOffsetSeconds', 'endOffsetSeconds'])
const VIDEO_SLICE_ALLOWED_KEYS = new Set(['startOffsetSeconds', 'endOffsetSeconds', 'fps', 'processing', 'contentLayers'])

function decodeFileSliceFromCanonical(value: unknown, label: string): Readonly<HarnessFileSlice> {
  const raw = requireJsonObject(value, label)
  rejectUnexpectedKeys(raw, FILE_SLICE_ALLOWED_KEYS, label)

  let pages: Readonly<HarnessDocumentPageSlice> | undefined
  if (raw.pages !== undefined) {
    const pagesObj = requireJsonObject(raw.pages, `${label}.pages`)
    rejectUnexpectedKeys(pagesObj, PAGE_SLICE_ALLOWED_KEYS, `${label}.pages`)
    const startPage = pagesObj.startPage === undefined
      ? undefined
      : requireSafeInteger(pagesObj.startPage, `${label}.pages.startPage`, 1)
    const endPage = pagesObj.endPage === undefined
      ? undefined
      : requireSafeInteger(pagesObj.endPage, `${label}.pages.endPage`, 1)
    if (startPage !== undefined && endPage !== undefined && endPage < startPage) {
      throw new TypeError(`${label}.pages.endPage must be greater than or equal to startPage.`)
    }
    const contentLayers = pagesObj.contentLayers === undefined
      ? undefined
      : decodeContentLayerList(pagesObj.contentLayers, DOCUMENT_CONTENT_LAYERS, `${label}.pages.contentLayers`)
    pages = Object.freeze({
      ...(startPage === undefined ? {} : { startPage }),
      ...(endPage === undefined ? {} : { endPage }),
      ...(contentLayers === undefined ? {} : { contentLayers }),
    })
  }

  let spreadsheet: Readonly<HarnessSpreadsheetSlice> | undefined
  if (raw.spreadsheet !== undefined) {
    const sheetObj = requireJsonObject(raw.spreadsheet, `${label}.spreadsheet`)
    rejectUnexpectedKeys(sheetObj, SPREADSHEET_SLICE_ALLOWED_KEYS, `${label}.spreadsheet`)
    const sheetIndex = sheetObj.sheetIndex === undefined
      ? undefined
      : requireSafeInteger(sheetObj.sheetIndex, `${label}.spreadsheet.sheetIndex`, 1)
    const visibleCells = sheetObj.visibleCells === undefined
      ? undefined
      : requireIdentifier(sheetObj.visibleCells, `${label}.spreadsheet.visibleCells`)
    const contentLayers = sheetObj.contentLayers === undefined
      ? undefined
      : decodeContentLayerList(sheetObj.contentLayers, SPREADSHEET_CONTENT_LAYERS, `${label}.spreadsheet.contentLayers`)
    spreadsheet = Object.freeze({
      ...(sheetIndex === undefined ? {} : { sheetIndex }),
      ...(visibleCells === undefined ? {} : { visibleCells }),
      ...(contentLayers === undefined ? {} : { contentLayers }),
    })
  }

  let audio: Readonly<HarnessMediaClipSlice> | undefined
  if (raw.audio !== undefined) {
    const audioObj = requireJsonObject(raw.audio, `${label}.audio`)
    rejectUnexpectedKeys(audioObj, AUDIO_SLICE_ALLOWED_KEYS, `${label}.audio`)
    const startOffsetSeconds = audioObj.startOffsetSeconds === undefined
      ? undefined
      : decodeNonNegativeFiniteNumber(audioObj.startOffsetSeconds, `${label}.audio.startOffsetSeconds`)
    const endOffsetSeconds = audioObj.endOffsetSeconds === undefined
      ? undefined
      : decodeNonNegativeFiniteNumber(audioObj.endOffsetSeconds, `${label}.audio.endOffsetSeconds`)
    if (startOffsetSeconds !== undefined && endOffsetSeconds !== undefined && endOffsetSeconds < startOffsetSeconds) {
      throw new TypeError(`${label}.audio.endOffsetSeconds must be greater than or equal to startOffsetSeconds.`)
    }
    audio = Object.freeze({
      ...(startOffsetSeconds === undefined ? {} : { startOffsetSeconds }),
      ...(endOffsetSeconds === undefined ? {} : { endOffsetSeconds }),
    })
  }

  let video: Readonly<HarnessVideoSlice> | undefined
  if (raw.video !== undefined) {
    const videoObj = requireJsonObject(raw.video, `${label}.video`)
    rejectUnexpectedKeys(videoObj, VIDEO_SLICE_ALLOWED_KEYS, `${label}.video`)
    const startOffsetSeconds = videoObj.startOffsetSeconds === undefined
      ? undefined
      : decodeNonNegativeFiniteNumber(videoObj.startOffsetSeconds, `${label}.video.startOffsetSeconds`)
    const endOffsetSeconds = videoObj.endOffsetSeconds === undefined
      ? undefined
      : decodeNonNegativeFiniteNumber(videoObj.endOffsetSeconds, `${label}.video.endOffsetSeconds`)
    if (startOffsetSeconds !== undefined && endOffsetSeconds !== undefined && endOffsetSeconds < startOffsetSeconds) {
      throw new TypeError(`${label}.video.endOffsetSeconds must be greater than or equal to startOffsetSeconds.`)
    }
    let fps: number | undefined
    if (videoObj.fps !== undefined) {
      if (typeof videoObj.fps !== 'number' || !Number.isFinite(videoObj.fps) || videoObj.fps <= 0 || videoObj.fps > 24) {
        throw new TypeError(`${label}.video.fps must be in (0, 24].`)
      }
      fps = videoObj.fps
    }
    let processing: HarnessVideoProcessingMode | undefined
    if (videoObj.processing !== undefined) {
      if (typeof videoObj.processing !== 'string' || !VIDEO_PROCESSING_MODES.has(videoObj.processing as HarnessVideoProcessingMode)) {
        throw new TypeError(`${label}.video.processing is invalid.`)
      }
      processing = videoObj.processing as HarnessVideoProcessingMode
    }
    const contentLayers = videoObj.contentLayers === undefined
      ? undefined
      : decodeContentLayerList(videoObj.contentLayers, VIDEO_CONTENT_LAYERS, `${label}.video.contentLayers`)
    video = Object.freeze({
      ...(startOffsetSeconds === undefined ? {} : { startOffsetSeconds }),
      ...(endOffsetSeconds === undefined ? {} : { endOffsetSeconds }),
      ...(fps === undefined ? {} : { fps }),
      ...(processing === undefined ? {} : { processing }),
      ...(contentLayers === undefined ? {} : { contentLayers }),
    })
  }

  if (pages === undefined && spreadsheet === undefined && audio === undefined && video === undefined) {
    throw new TypeError(`${label} must specify at least one slice dimension.`)
  }
  return Object.freeze({
    ...(pages === undefined ? {} : { pages }),
    ...(spreadsheet === undefined ? {} : { spreadsheet }),
    ...(audio === undefined ? {} : { audio }),
    ...(video === undefined ? {} : { video }),
  })
}

function decodeFilePartFromCanonical(part: JsonObject, label: string): HarnessFilePart {
  requireExactKeys(part, ['type', 'source'], ['detail', 'name', 'slice'], label)
  rejectUnexpectedKeys(part, FILE_PART_ALLOWED_KEYS, label)
  const sourceValue = requireJsonObject(part.source, `${label}.source`)
  const source = (() => {
    if (sourceValue.type === 'base64') {
      requireExactKeys(sourceValue, ['type', 'mediaType', 'data'], [], `${label}.source`)
      rejectUnexpectedKeys(sourceValue, new Set(['type', 'mediaType', 'data']), `${label}.source`)
      return Object.freeze({
        type: 'base64' as const,
        mediaType: requireIdentifier(sourceValue.mediaType, `${label}.source.mediaType`),
        data: requireIdentifier(sourceValue.data, `${label}.source.data`),
      })
    }
    if (sourceValue.type === 'url') {
      requireExactKeys(sourceValue, ['type', 'url', 'mediaType'], ['byteLength', 'sha256'], `${label}.source`)
      rejectUnexpectedKeys(sourceValue, new Set(['type', 'url', 'mediaType', 'byteLength', 'sha256']), `${label}.source`)
      const byteLength = sourceValue.byteLength === undefined
        ? undefined
        : requireSafeInteger(sourceValue.byteLength, `${label}.source.byteLength`, 0)
      const sha256 = sourceValue.sha256 === undefined
        ? undefined
        : requireIdentifier(sourceValue.sha256, `${label}.source.sha256`)
      return Object.freeze({
        type: 'url' as const,
        url: requireIdentifier(sourceValue.url, `${label}.source.url`),
        mediaType: requireIdentifier(sourceValue.mediaType, `${label}.source.mediaType`),
        ...(byteLength === undefined ? {} : { byteLength }),
        ...(sha256 === undefined ? {} : { sha256 }),
      })
    }
    throw new TypeError(`${label}.source has an unknown type.`)
  })()
  if (part.detail !== undefined && (typeof part.detail !== 'string' || !IMAGE_DETAILS.has(part.detail))) {
    throw new TypeError(`${label}.detail is invalid.`)
  }
  if (part.name !== undefined && typeof part.name !== 'string') {
    throw new TypeError(`${label}.name must be a string.`)
  }
  const slice = part.slice === undefined
    ? undefined
    : decodeFileSliceFromCanonical(part.slice, `${label}.slice`)
  return Object.freeze({
    type: 'file',
    source,
    ...(part.detail === undefined ? {} : { detail: part.detail as 'auto' | 'low' | 'high' | 'original' }),
    ...(part.name === undefined ? {} : { name: part.name }),
    ...(slice === undefined ? {} : { slice }),
  })
}

const decodedContentParts = new WeakSet<object>()
export function isDecodedContentPart(part: HarnessContentPart): boolean { return decodedContentParts.has(part) }

function decodeContentFromCanonical(
  value: unknown,
  label: string,
): readonly HarnessContentPart[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array.`)
  return Object.freeze(value.map((candidate, index): HarnessContentPart => {
    const part = requireJsonObject(candidate, `${label}[${index}]`)
    if (decodedContentParts.has(part)) return part as unknown as HarnessContentPart
    if (part.type === 'text') {
      requireExactKeys(part, ['type', 'text'], [], `${label}[${index}]`)
      if (typeof part.text !== 'string') {
        throw new TypeError(`${label}[${index}].text must be a string.`)
      }
      const text = freezeCodecContainer({ type: 'text' as const, text: part.text }, label)
      decodedContentParts.add(text)
      return text
    }
    if (part.type === 'file') {
      return decodeFilePartFromCanonical(part, `${label}[${index}]`)
    }
    requireExactKeys(
      part,
      ['type', 'source'],
      ['detail', 'name', 'width', 'height'],
      `${label}[${index}]`,
    )
    if (part.type !== 'image') {
      throw new TypeError(`${label}[${index}] has an unknown content type.`)
    }
    const sourceValue = requireJsonObject(part.source, `${label}[${index}].source`)
    const source = (() => {
      if (sourceValue.type === 'base64') {
        requireExactKeys(
          sourceValue,
          ['type', 'mediaType', 'data'],
          [],
          `${label}[${index}].source`,
        )
        return Object.freeze({
          type: 'base64' as const,
          mediaType: requireIdentifier(
            sourceValue.mediaType,
            `${label}[${index}].source.mediaType`,
          ),
          data: requireIdentifier(sourceValue.data, `${label}[${index}].source.data`),
        })
      }
      if (sourceValue.type === 'url') {
        requireExactKeys(
          sourceValue,
          ['type', 'url'],
          ['mediaType'],
          `${label}[${index}].source`,
        )
        const mediaType = sourceValue.mediaType === undefined
          ? undefined
          : requireIdentifier(sourceValue.mediaType, `${label}[${index}].source.mediaType`)
        return Object.freeze({
          type: 'url' as const,
          url: requireIdentifier(sourceValue.url, `${label}[${index}].source.url`),
          ...(mediaType === undefined ? {} : { mediaType }),
        })
      }
      throw new TypeError(`${label}[${index}].source has an unknown type.`)
    })()
    if (part.detail !== undefined && (
      typeof part.detail !== 'string' || !IMAGE_DETAILS.has(part.detail)
    )) {
      throw new TypeError(`${label}[${index}].detail is invalid.`)
    }
    if (part.name !== undefined && typeof part.name !== 'string') {
      throw new TypeError(`${label}[${index}].name must be a string.`)
    }
    const width = part.width === undefined
      ? undefined
      : requireSafeInteger(part.width, `${label}[${index}].width`, 1)
    const height = part.height === undefined
      ? undefined
      : requireSafeInteger(part.height, `${label}[${index}].height`, 1)
    const image = freezeCodecContainer({
      type: 'image' as const,
      source,
      ...(part.detail === undefined
        ? {} : { detail: part.detail as 'auto' | 'low' | 'high' | 'original' }),
      ...(part.name === undefined ? {} : { name: part.name }),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
    }, label)
    decodedContentParts.add(image)
    return image
  }))
}

/** Internal value boundary shared by turn input and the public session codecs. */
export function decodeHarnessContent(
  value: unknown,
  label = 'Harness content',
): readonly HarnessContentPart[] {
  return decodeContentFromCanonical(canonicalJson(value, label), label)
}

const decodedToolCalls = new WeakSet<object>()
export function isDecodedToolCall(call: HarnessToolCall): boolean { return decodedToolCalls.has(call) }

function decodeToolCallFromCanonical(value: unknown, label: string): HarnessToolCall {
  const call = requireJsonObject(value, label)
  if (decodedToolCalls.has(call)) return call as unknown as HarnessToolCall
  requireExactKeys(call, ['id', 'name', 'arguments', 'argumentsJson'], ['async'], label)
  if (call.async !== undefined && typeof call.async !== 'boolean') throw new TypeError(`${label}.async must be boolean.`)
  const asyncFlag = call.async === undefined ? {} : { async: call.async as boolean }
  const id = requireIdentifier(call.id, `${label}.id`)
  const name = requireIdentifier(call.name, `${label}.name`)
  const argumentsValue = call.arguments === null ? null : requireJsonObject(call.arguments, `${label}.arguments`)
  if (typeof call.argumentsJson !== 'string') {
    throw new TypeError(`${label}.argumentsJson must be a string.`)
  }
  let parsedArguments: unknown
  try {
    parsedArguments = JSON.parse(call.argumentsJson) as unknown
  } catch {
    if (argumentsValue !== null) throw new TypeError(`${label}.argumentsJson must contain valid JSON.`)
  }
  if (argumentsValue === null) {
    if (isJsonObject(parsedArguments)) throw new TypeError(`${label}.arguments contradicts valid object JSON.`)
  } else if (!isJsonObject(parsedArguments)
      || serializeCanonicalJson(argumentsValue)
        !== serializeCanonicalJson(parsedArguments)) {
    throw new TypeError(`${label}.arguments and argumentsJson must describe the same object.`)
  }
  const decoded = freezeCodecContainer({
    id,
    name,
    arguments: argumentsValue,
    argumentsJson: call.argumentsJson,
    ...asyncFlag,
  }, label)
  decodedToolCalls.add(decoded)
  return decoded
}

function decodeToolResultFromCanonical(
  value: unknown,
  label: string,
): Readonly<HarnessToolResultReference> {
  const result = requireJsonObject(value, label)
  requireExactKeys(result, ['callId', 'toolName', 'status', 'isError'], [], label)
  const callId = requireIdentifier(result.callId, `${label}.callId`)
  const toolName = requireIdentifier(result.toolName, `${label}.toolName`)
  if (typeof result.status !== 'string' || !TOOL_RESULT_STATUSES.has(result.status)) {
    throw new TypeError(`${label}.status is invalid.`)
  }
  if (typeof result.isError !== 'boolean') {
    throw new TypeError(`${label}.isError must be a boolean.`)
  }
  if (result.isError !== (result.status !== 'completed')) {
    throw new TypeError(`${label}.isError does not match its status.`)
  }
  return Object.freeze({
    callId,
    toolName,
    status: result.status as HarnessToolResultReference['status'],
    isError: result.isError,
  })
}

function decodeMessageFromCanonical(value: unknown, label: string): HarnessMessage {
  const message = requireJsonObject(value, label)
  const existing = decodedMessages.get(message)
  if (existing) return existing
  requireExactKeys(
    message,
    ['id', 'role', 'content', 'createdAt'],
    [
      'delivery',
      'reasoning',
      'assistantParts',
      'providerActivities',
      'outcome',
      'modelVisibility',
      'providerContinuation',
      'finishReason',
      'modelMetadata',
      'finalOutput',
      'toolCalls',
      'toolResult',
      'metadata',
    ],
    label,
  )
  const id = requireIdentifier(message.id, `${label}.id`)
  if (typeof message.role !== 'string' || !MESSAGE_ROLES.has(message.role as HarnessMessageRole)) {
    throw new TypeError(`${label}.role is invalid.`)
  }
  const role = message.role as HarnessMessageRole
  if (message.delivery !== undefined && (message.delivery !== 'async' || role !== 'assistant' || message.modelVisibility !== 'history_only')) throw new TypeError(`${label}.delivery requires an async history-only assistant message.`)
  const createdAt = requireSafeInteger(message.createdAt, `${label}.createdAt`)
  const content = decodeContentFromCanonical(message.content, `${label}.content`)
  if (message.reasoning !== undefined && typeof message.reasoning !== 'string') {
    throw new TypeError(`${label}.reasoning must be a string.`)
  }
  if (message.finishReason !== undefined && typeof message.finishReason !== 'string') {
    throw new TypeError(`${label}.finishReason must be a string.`)
  }
  if (role !== 'assistant' && (
    message.reasoning !== undefined
    || message.assistantParts !== undefined
    || message.providerActivities !== undefined
    || message.outcome !== undefined
    || message.providerContinuation !== undefined
    || message.finishReason !== undefined
    || message.modelMetadata !== undefined
    || message.finalOutput !== undefined
  )) {
    throw new TypeError(`${label} has assistant-only fields on a non-assistant role.`)
  }
  const modelMetadata = (() => {
    if (message.modelMetadata === undefined) return undefined
    if (!Array.isArray(message.modelMetadata)) {
      throw new TypeError(`${label}.modelMetadata must be an array.`)
    }
    return Object.freeze(message.modelMetadata.map((entry, index) => (
      requireJsonObject(entry, `${label}.modelMetadata[${index}]`)
    )))
  })()
  const finalOutput = message.finalOutput === undefined
    ? undefined
    : decodeHarnessFinalOutput(message.finalOutput, `${label}.finalOutput`)
  const providerContinuation = message.providerContinuation === undefined ? undefined
    : decodeHarnessProviderContinuation(message.providerContinuation, `${label}.providerContinuation`)
  const assistantParts = message.assistantParts === undefined ? undefined
    : decodeAssistantParts(message.assistantParts, `${label}.assistantParts`)
  const providerActivities = message.providerActivities === undefined ? undefined : (() => {
    if (!Array.isArray(message.providerActivities)) throw new TypeError(`${label}.providerActivities must be an array.`)
    const activities = message.providerActivities.map(decodeProviderActivity)
    if (new Set(activities.map((activity) => activity.id)).size !== activities.length) {
      throw new TypeError(`${label}.providerActivities contains duplicate ids.`)
    }
    return Object.freeze(activities)
  })()
  const outcome = message.outcome === undefined ? undefined : decodeIncompleteOutcome(message.outcome)
  if (message.modelVisibility !== undefined && message.modelVisibility !== 'history_only') {
    throw new TypeError(`${label}.modelVisibility is invalid.`)
  }
  if (message.modelVisibility !== undefined && role !== 'assistant' && role !== 'tool') {
    throw new TypeError(`${label}.modelVisibility requires assistant or tool output.`)
  }
  const toolCalls = (() => {
    if (message.toolCalls === undefined) return undefined
    if (!Array.isArray(message.toolCalls) || message.toolCalls.length === 0) {
      throw new TypeError(`${label}.toolCalls must be a non-empty array.`)
    }
    const calls = message.toolCalls.map((entry, index) => (
      decodeToolCallFromCanonical(entry, `${label}.toolCalls[${index}]`)
    ))
    const callIds = new Set(calls.map((call) => call.id))
    if (callIds.size !== calls.length) {
      throw new TypeError(`${label}.toolCalls contains duplicate call ids.`)
    }
    return Object.freeze(calls)
  })()
  const toolResult = message.toolResult === undefined
    ? undefined
    : decodeToolResultFromCanonical(message.toolResult, `${label}.toolResult`)
  if (assistantParts !== undefined) {
    const partText = (type: 'text' | 'reasoning') => assistantParts
      .flatMap((part) => part.type === type ? [part.text] : []).join('')
    const text = content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('')
    const partCallIds = assistantParts.flatMap((part) => part.type === 'tool_call' ? [part.callId] : [])
    const activityIds = assistantParts.flatMap((part) => part.type === 'provider_activity' ? [part.activityId] : [])
    const publicActivityIds = new Set(activityIds)
    const publicCallIds = new Set(partCallIds)
    if (partText('text') !== text || partText('reasoning') !== (message.reasoning ?? '')
        || publicActivityIds.size !== activityIds.length
        || activityIds.length !== (providerActivities?.length ?? 0)
        || providerActivities?.some(activity => !publicActivityIds.has(activity.id))
        || publicCallIds.size !== partCallIds.length
        || partCallIds.length !== (toolCalls?.length ?? 0)
        || toolCalls?.some(call => !publicCallIds.has(call.id))) {
      throw new TypeError(`${label}.assistantParts does not match the public assistant output.`)
    }
  }
  if (toolCalls !== undefined && (role !== 'assistant' || toolResult !== undefined)) {
    throw new TypeError(`${label}.toolCalls requires an assistant message without a result.`)
  }
  if (finalOutput !== undefined && toolCalls !== undefined) {
    throw new TypeError(`${label}.finalOutput cannot be combined with tool calls.`)
  }
  if (toolResult !== undefined && role !== 'tool') {
    throw new TypeError(`${label}.toolResult requires the tool role.`)
  }
  if (role === 'tool' && toolResult === undefined) {
    throw new TypeError(`${label} has the tool role without a tool result.`)
  }
  const metadata = message.metadata === undefined
    ? undefined
    : requireJsonObject(message.metadata, `${label}.metadata`)
  const decoded = Object.freeze({
    id,
    role,
    content,
    createdAt,
    ...(message.reasoning === undefined ? {} : { reasoning: message.reasoning }),
    ...(assistantParts === undefined ? {} : { assistantParts }),
    ...(providerActivities === undefined ? {} : { providerActivities }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(message.modelVisibility === undefined ? {} : { modelVisibility: 'history_only' as const }),
    ...(providerContinuation === undefined ? {} : { providerContinuation }),
    ...(message.finishReason === undefined ? {} : { finishReason: message.finishReason }),
    ...(modelMetadata === undefined ? {} : { modelMetadata }),
    ...(finalOutput === undefined ? {} : { finalOutput }),
    ...(message.delivery === undefined ? {} : { delivery: message.delivery as 'async' }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(toolResult === undefined ? {} : { toolResult }),
    ...(metadata === undefined ? {} : { metadata }),
  })
  // Register only our normalized immutable JSON, never a caller's frozen wrapper.
  // Subsequent revisions can then reuse unchanged payloads while the snapshot
  // decoder still checks all cross-message and cross-turn relationships.
  const canonical = canonicalJson(decoded, label) as unknown as HarnessMessage
  decodedMessages.set(message, canonical)
  decodedMessages.set(canonical, canonical)
  return canonical
}

/** Decode scalar text-storage columns without constructing an untrusted nested JSON tree. */
export function decodeHarnessTextMessage(
  id: unknown, role: unknown, text: unknown, createdAt: unknown,
): HarnessMessage {
  if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string') {
    throw new TypeError('Invalid stored text message.')
  }
  const part = freezeCodecContainer({ type: 'text' as const, text }, 'message content')
  decodedContentParts.add(part)
  const message = freezeCodecContainer<HarnessMessage>({
    id: requireIdentifier(id, 'message.id'),
    role,
    content: freezeCodecContainer([part], 'message.content'),
    createdAt: requireSafeInteger(createdAt, 'message.createdAt'),
  }, 'message')
  decodedMessages.set(message, message)
  return message
}

export function decodeHarnessMessage(value: unknown): HarnessMessage {
  return decodeMessageFromCanonical(canonicalJson(value, 'Harness message'), 'Harness message')
}

const MESSAGE_KEY_SET = new Set<keyof HarnessMessage>([
  'id',
  'role',
  'content',
  'createdAt',
  'delivery',
  'reasoning',
  'assistantParts',
  'providerActivities',
  'outcome',
  'modelVisibility',
  'providerContinuation',
  'finishReason',
  'modelMetadata',
  'finalOutput',
  'toolCalls',
  'toolResult',
  'metadata',
])

const ASSISTANT_ONLY_MESSAGE_KEY_SET = new Set<keyof HarnessMessage>([
  'delivery',
  'reasoning',
  'assistantParts',
  'providerActivities',
  'outcome',
  'providerContinuation',
  'finishReason',
  'modelMetadata',
  'finalOutput',
  'toolCalls',
])

function isPlainObjectInput(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function requireDenseArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array.`)
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${label} must contain only dense arrays.`)
    }
  }
  return value
}

function decodeDeferredMessageShape(value: unknown): HarnessDeferredMessageShape {
  const label = 'Harness deferred message'
  if (!isPlainObjectInput(value)) throw new TypeError(`${label} shape must be a plain object.`)
  const id = requireIdentifier(value.id, `${label}.id`)
  if (typeof value.role !== 'string' || !MESSAGE_ROLES.has(value.role as HarnessMessageRole)) {
    throw new TypeError(`${label}.role is invalid.`)
  }
  const role = value.role as HarnessMessageRole
  const createdAt = requireSafeInteger(value.createdAt, `${label}.createdAt`)
  const rawKeys = requireDenseArray(value.keys, `${label}.keys`)
  const keySet = new Set<keyof HarnessMessage>()
  for (const [index, entry] of rawKeys.entries()) {
    if (typeof entry !== 'string' || !MESSAGE_KEY_SET.has(entry as keyof HarnessMessage)) {
      throw new TypeError(`${label}.keys[${index}] is invalid.`)
    }
    const key = entry as keyof HarnessMessage
    if (keySet.has(key)) throw new TypeError(`${label}.keys contains duplicate keys.`)
    keySet.add(key)
  }
  if (!keySet.has('id') || !keySet.has('role') || !keySet.has('content') || !keySet.has('createdAt')) {
    throw new TypeError(`${label}.keys is missing required message properties.`)
  }
  if (role !== 'assistant' && [...keySet].some((key) => ASSISTANT_ONLY_MESSAGE_KEY_SET.has(key))) {
    throw new TypeError(`${label} has assistant-only keys on a non-assistant role.`)
  }
  if (keySet.has('finalOutput') && keySet.has('toolCalls')) {
    throw new TypeError(`${label}.finalOutput cannot be combined with tool calls.`)
  }
  if ((value.delivery !== undefined) !== keySet.has('delivery')) {
    throw new TypeError(`${label}.delivery does not match its declared keys.`)
  }
  if (value.delivery !== undefined && (value.delivery !== 'async' || role !== 'assistant' || value.modelVisibility !== 'history_only')) {
    throw new TypeError(`${label}.delivery requires an async history-only assistant message.`)
  }
  if ((value.modelVisibility !== undefined) !== keySet.has('modelVisibility')) {
    throw new TypeError(`${label}.modelVisibility does not match its declared keys.`)
  }
  if (value.modelVisibility !== undefined && (value.modelVisibility !== 'history_only' || (role !== 'assistant' && role !== 'tool'))) {
    throw new TypeError(`${label}.modelVisibility is invalid.`)
  }
  if (typeof value.modelVisible !== 'boolean') {
    throw new TypeError(`${label}.modelVisible must be a boolean.`)
  }
  if ((value.modelVisibility === 'history_only' && value.modelVisible)
      || (value.modelVisibility === undefined && (
        role !== 'assistant'
        || keySet.has('toolCalls')
        || keySet.has('providerContinuation')
        || keySet.has('finalOutput')
      ) && !value.modelVisible)) {
    throw new TypeError(`${label}.modelVisible contradicts its structural visibility.`)
  }
  if ((role === 'tool') !== keySet.has('toolResult') || (value.toolResult !== undefined) !== (role === 'tool')) {
    throw new TypeError(`${label}.toolResult must be present if and only if role is tool.`)
  }
  const toolResult = value.toolResult === undefined
    ? undefined
    : decodeToolResultFromCanonical(canonicalJson(value.toolResult, `${label}.toolResult`), `${label}.toolResult`)
  if ((value.toolCalls !== undefined) !== keySet.has('toolCalls')) {
    throw new TypeError(`${label}.toolCalls does not match its declared keys.`)
  }
  const toolCalls = value.toolCalls === undefined ? undefined : (() => {
    const entries = requireDenseArray(value.toolCalls, `${label}.toolCalls`)
    if (entries.length === 0) throw new TypeError(`${label}.toolCalls must be a non-empty array.`)
    const callIds = new Set<string>()
    return Object.freeze(entries.map((entry, index) => {
      const entryLabel = `${label}.toolCalls[${index}]`
      if (!isPlainObjectInput(entry)) throw new TypeError(`${entryLabel} must be a plain object.`)
      for (const key of Object.keys(entry)) {
        if (key !== 'id' && key !== 'name' && key !== 'async') throw new TypeError(`${entryLabel} has an invalid shape.`)
      }
      const callId = requireIdentifier(entry.id, `${entryLabel}.id`)
      if (callIds.has(callId)) throw new TypeError(`${label}.toolCalls contains duplicate call ids.`)
      callIds.add(callId)
      const name = requireIdentifier(entry.name, `${entryLabel}.name`)
      if (entry.async !== undefined && typeof entry.async !== 'boolean') {
        throw new TypeError(`${entryLabel}.async must be boolean.`)
      }
      return Object.freeze({
        id: callId,
        name,
        ...(entry.async === undefined ? {} : { async: entry.async }),
      })
    }))
  })()
  const nestedSource = value.nestedSource === undefined ? undefined : (() => {
    const nestedLabel = `${label}.nestedSource`
    if (value.modelVisibility !== 'history_only' || !keySet.has('metadata')) {
      throw new TypeError(`${nestedLabel} requires a history-only message with metadata.`)
    }
    if (!isPlainObjectInput(value.nestedSource)) throw new TypeError(`${nestedLabel} must be a plain object.`)
    const nestedKeys = Object.keys(value.nestedSource)
    if (nestedKeys.length !== 2 || !Object.hasOwn(value.nestedSource, 'parentCallId') || !Object.hasOwn(value.nestedSource, 'modelTurn')) {
      throw new TypeError(`${nestedLabel} has an invalid shape.`)
    }
    return Object.freeze({
      parentCallId: requireIdentifier(value.nestedSource.parentCallId, `${nestedLabel}.parentCallId`),
      modelTurn: requireSafeInteger(value.nestedSource.modelTurn, `${nestedLabel}.modelTurn`, 1),
    })
  })()
  return Object.freeze({
    id,
    role,
    createdAt,
    keys: Object.freeze([...keySet]),
    modelVisible: value.modelVisible,
    ...(value.delivery === undefined ? {} : { delivery: 'async' as const }),
    ...(value.modelVisibility === undefined ? {} : { modelVisibility: 'history_only' as const }),
    ...(toolResult === undefined ? {} : { toolResult }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(nestedSource === undefined ? {} : { nestedSource }),
  })
}

function matchesDeferredMessageShape(message: HarnessMessage, shape: HarnessDeferredMessageShape): boolean {
  if (message.id !== shape.id
      || message.role !== shape.role
      || message.createdAt !== shape.createdAt
      || message.delivery !== shape.delivery
      || message.modelVisibility !== shape.modelVisibility) {
    return false
  }
  const messageKeys = Object.keys(message)
  if (messageKeys.length !== shape.keys.length || shape.keys.some((key) => !Object.hasOwn(message, key))) {
    return false
  }
  const modelVisible = message.modelVisibility !== 'history_only' && (
    message.role !== 'assistant'
    || Boolean(message.toolCalls?.length)
    || message.providerContinuation !== undefined
    || message.finalOutput !== undefined
    || message.content.some((part) => part.type !== 'text' || part.text.length > 0)
  )
  if (modelVisible !== shape.modelVisible) return false
  if ((message.toolResult === undefined) !== (shape.toolResult === undefined)) return false
  if (shape.toolResult && (
    message.toolResult!.callId !== shape.toolResult.callId
    || message.toolResult!.toolName !== shape.toolResult.toolName
    || message.toolResult!.status !== shape.toolResult.status
    || message.toolResult!.isError !== shape.toolResult.isError
  )) {
    return false
  }
  if ((message.toolCalls === undefined) !== (shape.toolCalls === undefined)) return false
  if (shape.toolCalls && (
    message.toolCalls!.length !== shape.toolCalls.length
    || shape.toolCalls.some((expected, index) => {
      const actual = message.toolCalls![index]
      return !actual || actual.id !== expected.id || actual.name !== expected.name || actual.async !== expected.async
    })
  )) {
    return false
  }
  const actualNested = readHarnessNestedToolSource(message)
  if ((actualNested === undefined) !== (shape.nestedSource === undefined)) return false
  if (shape.nestedSource && (
    actualNested!.parentCallId !== shape.nestedSource.parentCallId
    || actualNested!.modelTurn !== shape.nestedSource.modelTurn
  )) {
    return false
  }
  return true
}

/**
 * Creates a deferred message handle backed by immutable storage. Both the
 * structural shape and every materialized payload are validated by the codec.
 */
export function createHarnessDeferredMessage(
  shapeInput: unknown,
  load: () => HarnessMessage,
  toolImageProjection?: readonly HarnessContentPart[],
  toolImageBase64Chars?: number,
): HarnessMessage {
  const shape = decodeDeferredMessageShape(shapeInput)
  if (typeof load !== 'function') {
    throw new TypeError('Harness deferred message requires a callable loader.')
  }
  const projection = toolImageProjection === undefined ? undefined : decodeHarnessContent(toolImageProjection, 'Deferred tool image projection')
  if (projection && (shape.role !== 'tool' || !projection.some(part => part.type === 'image'))) {
    throw new TypeError('A tool image projection requires a tool result with images.')
  }
  // Older storage adapters may still supply the optional byte-count hint.
  if (toolImageBase64Chars !== undefined) requireSafeInteger(toolImageBase64Chars, 'toolImageBase64Chars', 0)
  return bindHarnessDeferredMessage(shape, () => {
    const decoded = decodeHarnessMessage(load())
    if (!matchesDeferredMessageShape(decoded, shape)) {
      throw new TypeError('Deferred Harness message does not match its declared shape.')
    }
    return decoded
  }, projection)
}

function decodeTurnFromCanonical(value: unknown, label: string): HarnessTurnSnapshot {
  const turn = requireJsonObject(value, label)
  const existing = decodedTurns.get(turn)
  if (existing) return existing
  requireExactKeys(
    turn,
    ['id', 'status', 'startedAt', 'inputMessageId', 'outputMessageIds'],
    [
      'completedAt',
      'assistantMessageId',
      'assistantMetadata',
      'runtimeId',
      'modelId',
      'error',
      'outcome',
      'samplingCheckpoint',
      'pendingAssistant',
      'retryOf',
      'continuationOf',
      'steeringMessageIds',
    ],
    label,
  )
  const id = requireIdentifier(turn.id, `${label}.id`)
  if (typeof turn.status !== 'string' || !TURN_STATUSES.has(turn.status)) {
    throw new TypeError(`${label}.status is invalid.`)
  }
  const status = turn.status as HarnessTurnSnapshot['status']
  const outcome = turn.outcome === undefined ? undefined : decodeIncompleteOutcome(turn.outcome)
  if (outcome !== undefined && status !== 'completed') throw new TypeError(`${label}.outcome requires a completed lifecycle.`)
  const retryOf = turn.retryOf === undefined ? undefined : requireIdentifier(turn.retryOf, `${label}.retryOf`)
  const continuationOf = turn.continuationOf === undefined ? undefined : requireIdentifier(turn.continuationOf, `${label}.continuationOf`)
  if (retryOf !== undefined && continuationOf !== undefined) throw new TypeError(`${label} cannot be both a retry and a runtime continuation.`)
  const samplingCheckpoint = turn.samplingCheckpoint === undefined ? undefined
    : decodeSamplingCheckpoint(turn.samplingCheckpoint, `${label}.samplingCheckpoint`)
  const pendingAssistant = turn.pendingAssistant === undefined ? undefined
    : decodeMessageFromCanonical(turn.pendingAssistant, `${label}.pendingAssistant`)
  if (pendingAssistant !== undefined && (status !== 'running' || pendingAssistant.role !== 'assistant')) {
    throw new TypeError(`${label}.pendingAssistant requires a running assistant observation.`)
  }
  const startedAt = requireSafeInteger(turn.startedAt, `${label}.startedAt`)
  const completedAt = turn.completedAt === undefined
    ? undefined
    : requireSafeInteger(turn.completedAt, `${label}.completedAt`)
  if (status === 'running' && (completedAt !== undefined || turn.error !== undefined)) {
    throw new TypeError(`${label} cannot have terminal fields while running.`)
  }
  if (status !== 'running' && completedAt === undefined) {
    throw new TypeError(`${label} must have completedAt after it reaches a terminal status.`)
  }
  if (completedAt !== undefined && completedAt < startedAt) {
    throw new TypeError(`${label}.completedAt cannot precede startedAt.`)
  }
  const inputMessageId = requireIdentifier(turn.inputMessageId, `${label}.inputMessageId`)
  const steeringMessageIds = turn.steeringMessageIds === undefined ? undefined : (() => {
    if (!Array.isArray(turn.steeringMessageIds)) throw new TypeError(`${label}.steeringMessageIds must be an array.`)
    const ids = turn.steeringMessageIds.map((entry) => requireIdentifier(entry, `${label}.steeringMessageIds`))
    if (new Set([inputMessageId, ...ids]).size !== ids.length + 1) {
      throw new TypeError(`${label}.steeringMessageIds contains duplicate inputs.`)
    }
    return Object.freeze(ids)
  })()
  const assistantMessageId = turn.assistantMessageId === undefined
    ? undefined
    : requireIdentifier(turn.assistantMessageId, `${label}.assistantMessageId`)
  if (assistantMessageId === inputMessageId) {
    throw new TypeError(`${label}.assistantMessageId must differ from inputMessageId.`)
  }
  const assistantMetadata = turn.assistantMetadata === undefined
    ? undefined
    : requireJsonObject(turn.assistantMetadata, `${label}.assistantMetadata`)
  if (assistantMetadata !== undefined && assistantMessageId === undefined) {
    throw new TypeError(`${label}.assistantMetadata requires an assistant message id.`)
  }
  if (!Array.isArray(turn.outputMessageIds)) {
    throw new TypeError(`${label}.outputMessageIds must be an array.`)
  }
  turn.outputMessageIds.forEach((entry, index) => requireIdentifier(entry, `${label}.outputMessageIds[${index}]`))
  // This array belongs to the detached, canonical input tree.
  const outputMessageIds = turn.outputMessageIds as readonly string[]
  if (new Set(outputMessageIds).size !== outputMessageIds.length) {
    throw new TypeError(`${label}.outputMessageIds contains duplicate ids.`)
  }
  const runtimeId = turn.runtimeId === undefined
    ? undefined
    : requireIdentifier(turn.runtimeId, `${label}.runtimeId`)
  const modelId = turn.modelId === undefined
    ? undefined
    : requireIdentifier(turn.modelId, `${label}.modelId`)
  const error = (() => {
    if (turn.error === undefined) return undefined
    const errorValue = requireJsonObject(turn.error, `${label}.error`)
    requireExactKeys(errorValue, ['message'], ['code', 'retryable'], `${label}.error`)
    if (typeof errorValue.message !== 'string') {
      throw new TypeError(`${label}.error.message must be a string.`)
    }
    const code = errorValue.code === undefined
      ? undefined
      : requireIdentifier(errorValue.code, `${label}.error.code`)
    if (errorValue.retryable !== undefined && typeof errorValue.retryable !== 'boolean') {
      throw new TypeError(`${label}.error.retryable must be a boolean.`)
    }
    return Object.freeze({
      message: errorValue.message,
      ...(code === undefined ? {} : { code }),
      ...(errorValue.retryable === undefined ? {} : { retryable: errorValue.retryable }),
    })
  })()
  const decoded = Object.freeze({
    id,
    status,
    startedAt,
    ...(completedAt === undefined ? {} : { completedAt }),
    inputMessageId,
    ...(steeringMessageIds === undefined ? {} : { steeringMessageIds }),
    ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
    ...(assistantMetadata === undefined ? {} : { assistantMetadata }),
    outputMessageIds,
    ...(outcome === undefined ? {} : { outcome }),
    ...(samplingCheckpoint === undefined ? {} : { samplingCheckpoint }),
    ...(pendingAssistant === undefined ? {} : { pendingAssistant }),
    ...(retryOf === undefined ? {} : { retryOf }),
    ...(continuationOf === undefined ? {} : { continuationOf }),
    ...(runtimeId === undefined ? {} : { runtimeId }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(error === undefined ? {} : { error }),
  })
  const canonical = freezeCodecContainer(decoded, label)
  decodedTurns.set(turn, canonical)
  decodedTurns.set(canonical, canonical)
  return canonical
}

function decodeSamplingCheckpoint(value: unknown, label: string): Readonly<HarnessSamplingCheckpoint> {
  const checkpoint = requireJsonObject(value, label)
  const existing = decodedSamplingCheckpoints.get(checkpoint)
  if (existing) return existing
  requireExactKeys(checkpoint, ['requestId', 'messageIds', 'contextCheckpointIds', 'modelTurn', 'attempt'], ['retryOf', 'context'], label)
  const ids = (value: unknown, label: string): readonly string[] => {
    if (!Array.isArray(value)) throw new TypeError(`${label} must be an array.`)
    const entries = value.map((entry) => requireIdentifier(entry, label))
    if (new Set(entries).size !== entries.length) throw new TypeError(`${label} contains duplicate ids.`)
    return Object.freeze(entries)
  }
  const context = checkpoint.context === undefined ? undefined : (() => {
    if (!Array.isArray(checkpoint.context)) throw new TypeError(`${label}.context must be an array.`)
    return Object.freeze(checkpoint.context.map((value, index): HarnessExternalContext => {
      const entryLabel = `${label}.context[${index}]`
      const entry = requireJsonObject(value, entryLabel)
      requireExactKeys(entry, ['content'], ['id', 'label', 'metadata'], entryLabel)
      if (entry.id !== undefined && typeof entry.id !== 'string') throw new TypeError(`${entryLabel}.id must be a string.`)
      if (entry.label !== undefined && typeof entry.label !== 'string') throw new TypeError(`${entryLabel}.label must be a string.`)
      return Object.freeze({
        content: decodeContentFromCanonical(entry.content, `${entryLabel}.content`),
        ...(entry.id === undefined ? {} : { id: entry.id }),
        ...(entry.label === undefined ? {} : { label: entry.label }),
        ...(entry.metadata === undefined ? {} : { metadata: requireJsonObject(entry.metadata, `${entryLabel}.metadata`) }),
      })
    }))
  })()
  const decoded = Object.freeze({
    requestId: requireIdentifier(checkpoint.requestId, `${label}.requestId`),
    messageIds: ids(checkpoint.messageIds, `${label}.messageIds`),
    contextCheckpointIds: ids(checkpoint.contextCheckpointIds, `${label}.contextCheckpointIds`),
    modelTurn: requireSafeInteger(checkpoint.modelTurn, `${label}.modelTurn`, 1),
    attempt: requireSafeInteger(checkpoint.attempt, `${label}.attempt`, 1),
    ...(context === undefined ? {} : { context }),
    ...(checkpoint.retryOf === undefined ? {} : { retryOf: requireIdentifier(checkpoint.retryOf, `${label}.retryOf`) }),
  })
  decodedSamplingCheckpoints.set(checkpoint, decoded)
  decodedSamplingCheckpoints.set(decoded, decoded)
  return decoded
}

/** Restore a compact checkpoint against the ordered history verified by its storage owner. */
export function decodeHarnessSamplingCheckpointWithMessagePrefix(
  value: unknown,
  historyIds: readonly string[],
  countInput: number,
): Readonly<HarnessSamplingCheckpoint> {
  const label = 'Stored Harness sampling checkpoint'
  const count = requireSafeInteger(countInput, `${label}.messageCount`)
  const immutable = Object.isFrozen(historyIds)
  let ids = immutable ? detachedSamplingIdVectors.get(historyIds) : undefined
  if (!ids) {
    const vector = cloneFrozenCanonicalJsonValue(historyIds, `${label}.historyIds`, true)
    if (!Array.isArray(vector) || vector.some(id => typeof id !== 'string' || !id.trim()) || new Set(vector).size !== vector.length) {
      throw new TypeError(`${label} has invalid history identities.`)
    }
    ids = vector as readonly string[]
    if (immutable) detachedSamplingIdVectors.set(historyIds, ids)
  }
  if (count > ids.length) throw new TypeError(`${label} has an invalid message prefix.`)
  return createBoundSamplingCheckpoint(value, ids, count)
}

function createBoundSamplingCheckpoint(value: unknown, ids: readonly string[], count: number): Readonly<HarnessSamplingCheckpoint> {
  const label = 'Harness sampling checkpoint'
  const detached = requireJsonObject(cloneFrozenCanonicalJsonValue(value, label, true), label)
  if (Object.hasOwn(detached, 'messageIds')) throw new TypeError(`${label} already has message identities.`)
  const { requestId, messageIds: _unused, ...fields } = decodeSamplingCheckpoint({ ...detached, messageIds: [] }, label)
  let expanded: readonly string[] | undefined
  const checkpoint = freezeCodecProjection({
    requestId,
    get messageIds(): readonly string[] { return expanded ??= Object.freeze(ids.slice(0, count)) },
    ...fields,
  }, () => ({ requestId, messageIds: expanded ?? ids.slice(0, count), ...fields }) as unknown as JsonObject)
  decodedSamplingCheckpoints.set(checkpoint, checkpoint)
  boundSamplingPrefixes.set(checkpoint, { ids, count })
  return checkpoint
}

/** Internal runtime seam: successive request receipts share an append-only ID vector. */
export function createHarnessSamplingCheckpointForSnapshot(
  value: Omit<HarnessSamplingCheckpoint, 'messageIds'>,
  snapshot: HarnessSessionSnapshot,
): Readonly<HarnessSamplingCheckpoint> {
  if (!decodedSessionSnapshots.has(snapshot)) throw new TypeError('Sampling requires a decoded session snapshot.')
  let history = samplingIdsBySnapshot.get(snapshot)
  if (!history) {
    history = { ids: snapshot.messages.map(message => message.id), count: snapshot.messages.length }
    samplingIdsBySnapshot.set(snapshot, history)
  }
  return createBoundSamplingCheckpoint(value, history.ids, history.count)
}

/** Iterate exact ordered IDs for storage encoding without expanding the public array. */
export function getHarnessSamplingCheckpointMessageIds(
  checkpoint: Readonly<HarnessSamplingCheckpoint>,
): Readonly<{
  count: number
  identity: object | undefined
  visit: (fromIndex: number, accept: (id: string) => void) => void
}> {
  const binding = boundSamplingPrefixes.get(checkpoint)
  const ids = binding?.ids ?? checkpoint.messageIds
  const count = binding?.count ?? ids.length
  const immutable = Boolean(binding) || (Object.isFrozen(checkpoint) && Object.isFrozen(ids)
    && Object.getOwnPropertyDescriptor(checkpoint, 'messageIds')?.value === ids)
  let identity = immutable ? samplingVectorIdentities.get(ids) : undefined
  if (immutable && !identity) {
    identity = Object.freeze({})
    samplingVectorIdentities.set(ids, identity)
  }
  return {
    count, identity,
    visit(fromIndex, accept) {
      if (!Number.isSafeInteger(fromIndex) || fromIndex < 0 || fromIndex > count) throw new TypeError('Sampling identity offset is invalid.')
      for (let index = fromIndex; index < count; index += 1) accept(ids[index]!)
    },
  }
}

function decodeCheckpointFromCanonical(
  value: unknown,
  messages: readonly HarnessMessage[],
  label: string,
): HarnessContextCheckpoint {
  const checkpoint = requireJsonObject(value, label)
  requireExactKeys(
    checkpoint,
    [
      'id',
      'createdAt',
      'sourceMessageCount',
      'sourceMessageIds',
      'summary',
      'estimatedTokensBefore',
      'estimatedTokensAfter',
    ],
    ['metadata', 'sourceProjection'],
    label,
  )
  const id = requireIdentifier(checkpoint.id, `${label}.id`)
  const createdAt = requireSafeInteger(checkpoint.createdAt, `${label}.createdAt`)
  const sourceMessageCount = requireSafeInteger(
    checkpoint.sourceMessageCount,
    `${label}.sourceMessageCount`,
  )
  if (!Array.isArray(checkpoint.sourceMessageIds)
      || checkpoint.sourceMessageIds.length !== sourceMessageCount
      || sourceMessageCount > messages.length) {
    throw new TypeError(`${label}.sourceMessageIds does not match its source message count.`)
  }
  const sourceMessageIds = Object.freeze(checkpoint.sourceMessageIds.map((entry, index) => {
    const messageId = requireIdentifier(entry, `${label}.sourceMessageIds[${index}]`)
    if (messageId !== messages[index]?.id) {
      throw new TypeError(`${label}.sourceMessageIds is not a transcript prefix.`)
    }
    return messageId
  }))
  const summary = decodeContentFromCanonical(checkpoint.summary, `${label}.summary`)
  const estimatedTokensBefore = requireSafeInteger(
    checkpoint.estimatedTokensBefore,
    `${label}.estimatedTokensBefore`,
  )
  const estimatedTokensAfter = requireSafeInteger(
    checkpoint.estimatedTokensAfter,
    `${label}.estimatedTokensAfter`,
  )
  const metadata = checkpoint.metadata === undefined
    ? undefined
    : requireJsonObject(checkpoint.metadata, `${label}.metadata`)
  if (checkpoint.sourceProjection !== undefined && checkpoint.sourceProjection !== 'tool_results') {
    throw new TypeError(`${label}.sourceProjection is not supported.`)
  }
  return freezeCodecContainer({
    id,
    createdAt,
    sourceMessageCount,
    sourceMessageIds,
    summary,
    ...(checkpoint.sourceProjection === undefined ? {} : { sourceProjection: 'tool_results' as const }),
    estimatedTokensBefore,
    estimatedTokensAfter,
    ...(metadata === undefined ? {} : { metadata }),
  }, label)
}

interface ToolBatchRange {
  readonly ownerMessageId: string
  readonly startMessageIndex: number
  readonly endMessageIndexExclusive: number
  readonly unsettled: boolean
}

interface NestedPair { parentCallId: string; toolName: string; settled: boolean }
class NestedPairs {
  private readonly byId = new Map<string, NestedPair>()
  private readonly byParent = new Map<string, Set<string>>()

  copy(): NestedPairs {
    const copy = new NestedPairs()
    for (const [id, entry] of this.byId) copy.add(id, { ...entry })
    return copy
  }
  private add(id: string, entry: NestedPair): void {
    const children = this.byParent.get(entry.parentCallId) ?? new Set<string>()
    children.add(id)
    this.byParent.set(entry.parentCallId, children)
    this.byId.set(id, entry)
  }
  observe(parentCallId: string, pending: ReadonlyMap<string, unknown>, calls: readonly Pick<HarnessToolCall, 'id' | 'name'>[] | undefined,
    result: HarnessToolResultReference | undefined): void {
    if (!pending.has(parentCallId)) throw new TypeError('snapshot.messages contains an invalid nested tool origin.')
    if (calls?.length === 1) {
      const call = calls[0]!
      if (this.byId.has(call.id) || pending.has(call.id)) throw new TypeError('snapshot.messages repeats a nested tool identity.')
      this.add(call.id, { parentCallId, toolName: call.name, settled: false })
    } else if (result) {
      const call = this.byId.get(result.callId)
      if (!call || call.settled || call.toolName !== result.toolName || call.parentCallId !== parentCallId) throw new TypeError('snapshot.messages contains an invalid nested tool pairing.')
      call.settled = true
    } else throw new TypeError('snapshot.messages contains an invalid nested tool record.')
  }
  isEmpty(): boolean {
    return this.byId.size === 0
  }
  closeParent(id: string): boolean {
    const children = this.byParent.get(id)
    if (children) {
      for (const child of children) if (!this.byId.get(child)!.settled) return false
      for (const child of children) this.byId.delete(child)
      this.byParent.delete(id)
    }
    return true
  }
}

function validateToolBatches(messages: readonly HarnessMessage[]) {
  const ranges: Array<{ ownerMessageId: string; startMessageIndex: number; endMessageIndexExclusive: number; unsettled: boolean; remaining: Set<string> }> = []
  const pending = new Map<string, { name: string; async: boolean; batch: typeof ranges[number] }>()
  const nested = new NestedPairs()
  messages.forEach((message, index) => {
    if (message.delivery === 'async') return
    const deferred = deferredMessage(message)
    const origin = readHarnessNestedToolSource(message)
    const toolCalls = deferred ? deferred.shape.toolCalls : message.toolCalls
    if (origin) {
      const parent = pending.get(origin.parentCallId)
      nested.observe(origin.parentCallId, pending, toolCalls, message.toolResult)
      parent!.batch.endMessageIndexExclusive = index + 1
      return
    }
    if (message.toolResult) {
      const call = pending.get(message.toolResult.callId)
      if (!call && pending.size === 0) throw new TypeError('snapshot.messages contains a tool result outside an active batch.')
      if (!call || call.name !== message.toolResult.toolName || !nested.closeParent(message.toolResult.callId)) throw new TypeError('snapshot.messages contains an invalid tool result pairing.')
      call.batch.endMessageIndexExclusive = index + 1
      call.batch.remaining.delete(message.toolResult.callId)
      pending.delete(message.toolResult.callId)
      return
    }
    if (pending.size && [...pending.values()].some(call => !call.async)) throw new TypeError('snapshot.messages interrupts an unsettled tool call batch.')
    if (toolCalls) {
      const batch = { ownerMessageId: message.id, startMessageIndex: index, endMessageIndexExclusive: index + 1, unsettled: false, remaining: new Set<string>() }
      ranges.push(batch)
      for (const call of toolCalls) {
        if (pending.has(call.id)) throw new TypeError('snapshot.messages repeats a pending tool identity.')
        batch.remaining.add(call.id)
        pending.set(call.id, { name: call.name, async: call.async === true, batch })
      }
    }
  })
  const toolBatchRanges = Object.freeze(ranges.map(({ remaining, ...range }) => Object.freeze({
    ...range, unsettled: remaining.size > 0,
    ...(remaining.size ? { endMessageIndexExclusive: messages.length } : {}),
  })))
  const hasAsyncPending = [...pending.values()].some(call => call.async)
  return { toolBatchRanges, pending: new Map([...pending].map(([id, call]) => [id, call.name])), nested, hasAsyncPending }
}

interface TranscriptIndex {
  messages: readonly HarnessMessage[]
  messageIndexById: ReadonlyMap<string, number>
  toolBatchRanges: readonly ToolBatchRange[]
  pending: Map<string, string>
  nested: NestedPairs
  hasAsyncPending: boolean
}

interface IncrementalTurnTailState {
  readonly baseMessageIds: ReadonlyMap<string, number>
  readonly extraMessageIds: ReadonlySet<string>
  readonly allTurnInputIds: ReadonlySet<string>
  readonly reservedAssistantIds: ReadonlySet<string>
  readonly pending: ReadonlyMap<string, string>
  readonly hasAsyncPending: boolean
  readonly hasNested: boolean
  readonly openBatchesOwnedByLastTurn: boolean
}
const incrementalTailStates = new WeakMap<HarnessSessionSnapshot, IncrementalTurnTailState>()

/**
 * Returns the exact changed turn ordinals when `next` is a Core-attested
 * append-only revision derived directly from `previous`.
 */
export function readVerifiedHarnessSnapshotTransition(
  previous: HarnessSessionSnapshot,
  next: HarnessSessionSnapshot,
): readonly number[] | undefined {
  const entry = verifiedSnapshotTransitions.get(next)
  if (!entry || entry.previous !== previous) return undefined
  return entry.changedTurns
}

function sameStringArrayPrefix(
  previous: readonly string[] | undefined,
  next: readonly string[] | undefined,
): boolean {
  const prevLen = previous?.length ?? 0
  const nextLen = next?.length ?? 0
  if (prevLen !== nextLen) return false
  for (let index = 0; index < prevLen; index += 1) {
    if (previous![index] !== next![index]) return false
  }
  return true
}

function sameImmutableRunningTurnHeader(
  previous: HarnessTurnSnapshot,
  next: HarnessTurnSnapshot,
): boolean {
  return previous.id === next.id
    && previous.startedAt === next.startedAt
    && previous.completedAt === next.completedAt
    && previous.inputMessageId === next.inputMessageId
    && previous.assistantMessageId === next.assistantMessageId
    && previous.runtimeId === next.runtimeId
    && previous.modelId === next.modelId
    && previous.retryOf === next.retryOf
    && previous.continuationOf === next.continuationOf
    && previous.samplingCheckpoint === next.samplingCheckpoint
    && previous.assistantMetadata === next.assistantMetadata
    && previous.error === next.error
    && previous.outcome === next.outcome
    && sameStringArrayPrefix(previous.steeringMessageIds, next.steeringMessageIds)
}

function tryDecodeIncrementalRevision(
  snapshot: JsonObject,
  previous: HarnessSessionSnapshot,
  fields: Readonly<{
    id: string
    revision: number
    createdAt: number
    updatedAt: number
    modelId: string | undefined
    systemPrompt: string | undefined
    systemPromptCachePrefixLength: number | undefined
    metadata: JsonObject | undefined
  }>,
): HarnessSessionSnapshot | undefined {
  if (
    !decodedSessionSnapshots.has(previous)
    || previous.id !== fields.id
    || previous.createdAt !== fields.createdAt
    || fields.updatedAt < previous.updatedAt
  ) return undefined
  const rawMessages = snapshot.messages
  const rawTurns = snapshot.turns
  const rawCheckpoints = snapshot.contextCheckpoints
  if (!Array.isArray(rawMessages) || !Array.isArray(rawTurns) || !Array.isArray(rawCheckpoints)) return undefined

  const prevMsgCount = previous.messages.length
  const deltaMessages = rawMessages.length - prevMsgCount
  if (deltaMessages !== 0 && deltaMessages !== 1) return undefined

  const prevTurnCount = previous.turns.length
  if (prevTurnCount === 0 || rawTurns.length !== prevTurnCount) return undefined
  const prevLastTurn = previous.turns[prevTurnCount - 1]!
  if (prevLastTurn.status !== 'running') return undefined

  if (rawCheckpoints.length !== previous.contextCheckpoints.length) return undefined
  for (let index = 0; index < rawCheckpoints.length; index += 1) {
    if (rawCheckpoints[index] !== previous.contextCheckpoints[index]) return undefined
  }
  for (let index = 0; index < prevTurnCount - 1; index += 1) {
    if (rawTurns[index] !== previous.turns[index]) return undefined
  }
  for (let index = 0; index < prevMsgCount; index += 1) {
    if (rawMessages[index] !== previous.messages[index]) return undefined
  }

  const nextLastTurn = decodeTurnFromCanonical(rawTurns[prevTurnCount - 1]!, `snapshot.turns[${prevTurnCount - 1}]`)
  if (nextLastTurn.status !== 'running' || !sameImmutableRunningTurnHeader(prevLastTurn, nextLastTurn)) {
    return undefined
  }

  let messages: readonly HarnessMessage[]
  let nextTailState: IncrementalTurnTailState | undefined
  let nextReservedAssistantIds: ReadonlySet<string> | undefined

  if (deltaMessages === 0) {
    if (!sameStringArrayPrefix(prevLastTurn.outputMessageIds, nextLastTurn.outputMessageIds)) return undefined
    messages = previous.messages
    nextTailState = incrementalTailStates.get(previous)
    nextReservedAssistantIds = reservedAssistantIdsBySnapshot.get(previous)
  } else {
    const tailState = incrementalTailStates.get(previous)
    if (!tailState || tailState.hasAsyncPending || tailState.hasNested || !tailState.openBatchesOwnedByLastTurn) {
      return undefined
    }
    const prevOutLen = prevLastTurn.outputMessageIds.length
    if (nextLastTurn.outputMessageIds.length !== prevOutLen + 1) return undefined
    for (let index = 0; index < prevOutLen; index += 1) {
      if (nextLastTurn.outputMessageIds[index] !== prevLastTurn.outputMessageIds[index]) return undefined
    }
    const newMsg = decodeMessageFromCanonical(rawMessages[prevMsgCount]!, `snapshot.messages[${prevMsgCount}]`)
    if (nextLastTurn.outputMessageIds[prevOutLen] !== newMsg.id) return undefined
    if (
      (newMsg.role !== 'assistant' && newMsg.role !== 'tool')
      || newMsg.delivery === 'async'
      || readHarnessNestedToolSource(newMsg) !== undefined
      || tailState.baseMessageIds.has(newMsg.id)
      || tailState.extraMessageIds.has(newMsg.id)
      || tailState.allTurnInputIds.has(newMsg.id)
      || (tailState.reservedAssistantIds.has(newMsg.id) && newMsg.id !== prevLastTurn.assistantMessageId)
      || (newMsg.id === prevLastTurn.assistantMessageId && newMsg.role !== 'assistant')
    ) return undefined

    let nextPending: Map<string, string>
    if (newMsg.toolResult) {
      if (newMsg.toolCalls?.length) return undefined
      if (tailState.pending.get(newMsg.toolResult.callId) !== newMsg.toolResult.toolName) return undefined
      nextPending = new Map(tailState.pending)
      nextPending.delete(newMsg.toolResult.callId)
    } else {
      if (tailState.pending.size > 0) return undefined
      nextPending = new Map<string, string>()
      if (newMsg.toolCalls?.length) {
        for (const call of newMsg.toolCalls) {
          if (call.async === true || nextPending.has(call.id)) return undefined
          nextPending.set(call.id, call.name)
        }
      }
    }

    messages = Object.freeze([...previous.messages, newMsg])
    let nextReserved = tailState.reservedAssistantIds
    if (newMsg.id === prevLastTurn.assistantMessageId && nextReserved.has(newMsg.id)) {
      const reduced = new Set(nextReserved)
      reduced.delete(newMsg.id)
      nextReserved = reduced
    }
    if (tailState.extraMessageIds.size < 512) {
      const nextExtra = new Set(tailState.extraMessageIds)
      nextExtra.add(newMsg.id)
      nextTailState = {
        ...tailState,
        extraMessageIds: nextExtra,
        reservedAssistantIds: nextReserved,
        pending: nextPending,
      }
    }
    if (nextPending.size > 0) nextReservedAssistantIds = nextReserved
  }

  const turns = nextLastTurn === prevLastTurn
    ? previous.turns
    : Object.freeze([...previous.turns.slice(0, -1), nextLastTurn])
  const decoded = Object.freeze({
    schemaVersion: HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
    id: fields.id,
    revision: fields.revision,
    createdAt: fields.createdAt,
    updatedAt: fields.updatedAt,
    ...(fields.modelId === undefined ? {} : { modelId: fields.modelId }),
    ...(fields.systemPrompt === undefined ? {} : { systemPrompt: fields.systemPrompt }),
    ...(fields.systemPromptCachePrefixLength === undefined
      ? {} : { systemPromptCachePrefixLength: fields.systemPromptCachePrefixLength }),
    messages,
    turns,
    contextCheckpoints: previous.contextCheckpoints,
    ...(fields.metadata === undefined ? {} : { metadata: fields.metadata }),
  })
  decodedSessionSnapshots.add(decoded)
  if (deferredSnapshots.has(previous)) deferredSnapshots.add(decoded)
  if (nextReservedAssistantIds) reservedAssistantIdsBySnapshot.set(decoded, nextReservedAssistantIds)
  if (nextTailState) incrementalTailStates.set(decoded, nextTailState)
  extendSamplingIds(previous, decoded)
  verifiedSnapshotTransitions.set(decoded, Object.freeze({
    previous,
    changedTurns: nextLastTurn === prevLastTurn ? Object.freeze([]) : Object.freeze([prevTurnCount - 1]),
  }))
  return decoded
}

// Concurrent sessions can reuse their own indexes. Old revisions never pin their lookup maps.
const transcriptIndexes = new WeakMap<readonly unknown[], WeakRef<TranscriptIndex>>()
const reservedAssistantIdsBySnapshot = new WeakMap<HarnessSessionSnapshot, ReadonlySet<string>>()

/** A linear continuation may consume its predecessor's evidence. A sibling rebuilds it. */
interface SettlementBatch {
  readonly pending: Map<string, string>
  readonly nested: NestedPairs
  readonly baseIds: ReadonlyMap<string, number>
  readonly appendedIds: Set<string>
  readonly reserved: ReadonlySet<string>
}
const settlementBatches = new WeakMap<HarnessSessionSnapshot, SettlementBatch>()

function openSettlementBatch(session: HarnessSessionSnapshot): SettlementBatch | undefined {
  const index = transcriptIndexes.get(session.messages)?.deref()
  const reserved = reservedAssistantIdsBySnapshot.get(session)
  if (!index?.pending.size || !reserved) return undefined
  return { pending: new Map(index.pending), nested: index.nested.copy(), baseIds: index.messageIndexById, appendedIds: new Set(), reserved }
}

/** Extend verified tool exchanges. Arbitrary edits and untrusted snapshots go through the full codec. */
export function appendVerifiedToolSettlement(
  previous: HarnessSessionSnapshot, turnId: string, input: HarnessMessage, clock: () => number,
): HarnessSessionSnapshot | undefined {
  const turn = previous.turns.at(-1)
  if (!decodedSessionSnapshots.has(previous) || turn?.id !== turnId || turn.status !== 'running'
      || turn.pendingAssistant || input.delivery === 'async') return undefined
  const batch = settlementBatches.get(previous) ?? openSettlementBatch(previous)
  if (!batch) return undefined
  const message = decodeHarnessMessage(input)
  const result = message.toolResult
  if (batch.baseIds.has(message.id) || batch.appendedIds.has(message.id) || batch.reserved.has(message.id)) return undefined
  const origin = readHarnessNestedToolSource(message)
  const revision = requireSafeInteger(previous.revision + 1, 'snapshot.revision')
  const time = requireSafeInteger(clock(), 'snapshot.updatedAt')
  if (time < previous.createdAt) throw new TypeError('snapshot.updatedAt cannot precede createdAt.')
  if (origin) batch.nested.observe(origin.parentCallId, batch.pending, message.toolCalls, result)
  else {
    if (!result || batch.pending.get(result.callId) !== result.toolName || !batch.nested.closeParent(result.callId)) return undefined
    batch.pending.delete(result.callId)
  }
  settlementBatches.delete(previous)
  // All older output identities and batch owners were proved on the exact predecessor.
  const outputMessageIds = freezeCodecContainer([...turn.outputMessageIds, message.id], 'turn.outputMessageIds')
  const nextTurn = freezeCodecContainer({ ...turn, outputMessageIds }, 'turn')
  decodedTurns.set(nextTurn, nextTurn)
  const turns = [...previous.turns]
  turns[turns.length - 1] = nextTurn
  const next = Object.freeze({ ...previous, revision, updatedAt: time,
    messages: Object.freeze([...previous.messages, message]), turns: Object.freeze(turns) })
  if (batch.pending.size) {
    batch.appendedIds.add(message.id)
    settlementBatches.set(next, batch)
  }
  decodedSessionSnapshots.add(next)
  if (deferredSnapshots.has(previous)) deferredSnapshots.add(next)
  extendSamplingIds(previous, next)
  verifiedSnapshotTransitions.set(next, Object.freeze({
    previous,
    changedTurns: Object.freeze([turns.length - 1]),
  }))
  const prevTail = incrementalTailStates.get(previous)
  if (prevTail && !origin && !prevTail.hasAsyncPending && !prevTail.hasNested && prevTail.extraMessageIds.size < 512) {
    const nextExtra = new Set(prevTail.extraMessageIds)
    nextExtra.add(message.id)
    incrementalTailStates.set(next, {
      ...prevTail,
      extraMessageIds: nextExtra,
      pending: new Map(batch.pending),
    })
  }
  return next
}

/** The source array is already detached and canonical. Preserve that evidence when decoding did not change any element. */
function decodeSnapshotArray<T>(entries: readonly JsonValue[], decode: (entry: JsonValue, index: number) => T): readonly T[] {
  let result: T[] | undefined
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const decoded = decode(entry, index)
    if (!result && !Object.is(entry, decoded)) {
      result = entries.slice(0, index) as T[]
    }
    result?.push(decoded)
  }
  return result ? Object.freeze(result) : entries as readonly T[]
}

/** Only receives arrays from the canonical JSON decoder. Turn ownership is validated per revision below. */
function indexSnapshotMessages(entries: JsonValue | readonly HarnessMessage[] | undefined, deferred = false): TranscriptIndex {
  if (!Array.isArray(entries)) throw new TypeError('snapshot.messages must be an array.')
  const cached = transcriptIndexes.get(entries)?.deref()
  if (cached) return cached
  const messages = deferred
    ? Object.freeze((entries as readonly HarnessMessage[]).map(entry => deferredMessage(entry) ? entry : decodeHarnessMessage(entry)))
    : decodeSnapshotArray(entries as readonly JsonValue[], (entry, index) => (
      decodeMessageFromCanonical(entry, `snapshot.messages[${index}]`)
    ))
  const messageIndexById = new Map<string, number>()
  for (const [index, message] of messages.entries()) {
    if (messageIndexById.has(message.id)) throw new TypeError('snapshot.messages contains duplicate ids.')
    messageIndexById.set(message.id, index)
  }
  const result = { messages, messageIndexById, ...validateToolBatches(messages) }
  const reference = new WeakRef(result)
  // A deferred boundary accepts caller-owned arrays whose elements may change
  // between loads. Only the canonical decoder's inputs and our detached result are reusable.
  if (!deferred) transcriptIndexes.set(entries, reference)
  transcriptIndexes.set(messages, reference)
  return result
}

export function decodeHarnessSessionSnapshot(value: unknown): HarnessSessionSnapshot {
  return decodeCanonicalSnapshot(canonicalJson(value, 'Harness session snapshot'))
}

const deferredSnapshots = new WeakSet<object>()

/** Decode an active-turn view whose archived messages have trusted storage bindings. */
export function decodeHarnessDeferredSessionSnapshot(
  input: unknown,
  previous?: HarnessSessionSnapshot,
): HarnessSessionSnapshot {
  if (!isPlainObjectInput(input)) {
    throw new TypeError('Harness session snapshot must be a finite, acyclic JSON value made from plain objects.')
  }
  const messages = requireDenseArray(input.messages, 'snapshot.messages') as readonly HarnessMessage[]
  const { messages: _messages, ...envelope } = input
  const snapshot = decodeCanonicalSnapshot(cloneFrozenSnapshotJson({ ...envelope, messages: [] }), previous, messages)
  deferredSnapshots.add(snapshot)
  return snapshot
}

function decodeCanonicalSnapshot(
  canonical: JsonValue,
  previous?: HarnessSessionSnapshot,
  boundMessages?: readonly HarnessMessage[],
): HarnessSessionSnapshot {
  const snapshot = requireJsonObject(canonical, 'snapshot')
  requireExactKeys(
    snapshot,
    [
      'schemaVersion',
      'id',
      'revision',
      'createdAt',
      'updatedAt',
      'messages',
      'turns',
      'contextCheckpoints',
    ],
    ['modelId', 'systemPrompt', 'systemPromptCachePrefixLength', 'metadata'],
    'snapshot',
  )
  if (snapshot.schemaVersion !== HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION) {
    throw new TypeError('Harness session snapshot schema version is unsupported.')
  }
  const id = requireIdentifier(snapshot.id, 'snapshot.id')
  const revision = requireSafeInteger(snapshot.revision, 'snapshot.revision')
  const createdAt = requireSafeInteger(snapshot.createdAt, 'snapshot.createdAt')
  const updatedAt = requireSafeInteger(snapshot.updatedAt, 'snapshot.updatedAt')
  if (updatedAt < createdAt) throw new TypeError('snapshot.updatedAt cannot precede createdAt.')
  const modelId = snapshot.modelId === undefined
    ? undefined
    : requireIdentifier(snapshot.modelId, 'snapshot.modelId')
  if (snapshot.systemPrompt !== undefined && typeof snapshot.systemPrompt !== 'string') {
    throw new TypeError('snapshot.systemPrompt must be a string.')
  }
  const systemPromptCachePrefixLength = requireSystemPromptCachePrefixLength(
    snapshot.systemPromptCachePrefixLength, snapshot.systemPrompt, 'snapshot.systemPromptCachePrefixLength',
  )
  const metadata = snapshot.metadata === undefined
    ? undefined
    : requireJsonObject(snapshot.metadata, 'snapshot.metadata')
  if (previous && boundMessages === undefined) {
    const incremental = tryDecodeIncrementalRevision(snapshot, previous, {
      id,
      revision,
      createdAt,
      updatedAt,
      modelId,
      systemPrompt: snapshot.systemPrompt,
      systemPromptCachePrefixLength,
      metadata,
    })
    if (incremental) return incremental
  }
  const { messages, messageIndexById, toolBatchRanges, pending, nested, hasAsyncPending } = indexSnapshotMessages(
    boundMessages ?? snapshot.messages,
    boundMessages !== undefined,
  )
  if (!Array.isArray(snapshot.turns)) throw new TypeError('snapshot.turns must be an array.')
  const turns = decodeSnapshotArray(snapshot.turns, (entry, index) => (
    decodeTurnFromCanonical(entry, `snapshot.turns[${index}]`)
  ))
  const allTurnInputIds = new Set<string>()
  for (const turn of turns) {
    allTurnInputIds.add(turn.inputMessageId)
    for (const steeringId of turn.steeringMessageIds ?? []) allTurnInputIds.add(steeringId)
  }
  const turnIds = new Set<string>()
  const retryableTurnsByRequestId = new Map<string, HarnessTurnSnapshot>()
  const turnInputs = new Set<string>()
  const turnAssistantIds = new Set<string>()
  const reservedAssistantIds = new Set<string>()
  const outputIds = new Set<string>()
  const toolBatchOwners = new Map<string, Readonly<{
    turn: HarnessTurnSnapshot
    outputIndex: number
  }>>()
  let previousTurn: HarnessTurnSnapshot | undefined
  for (const turn of turns) {
    const candidateRetrySource = turn.retryOf === undefined ? undefined : retryableTurnsByRequestId.get(turn.retryOf)
    const retrySource = candidateRetrySource !== undefined && candidateRetrySource.inputMessageId === turn.inputMessageId
      ? candidateRetrySource
      : undefined
    if (turn.retryOf !== undefined && retrySource === undefined) {
      throw new TypeError('snapshot.turn retry does not reference a retryable failed sampling.')
    }
    const continuationSource = turn.continuationOf !== undefined
      && previousTurn?.id === turn.continuationOf
      && previousTurn.status !== 'running'
      && previousTurn.inputMessageId === turn.inputMessageId ? previousTurn : undefined
    if (turn.continuationOf !== undefined && continuationSource === undefined) {
      throw new TypeError('snapshot.turn continuation does not reference its previous settled turn.')
    }
    if (turnIds.has(turn.id) || (turnInputs.has(turn.inputMessageId) && retrySource === undefined && continuationSource === undefined)) {
      throw new TypeError('snapshot.turns contains duplicate identities.')
    }
    const inputMessageIndex = messageIndexById.get(turn.inputMessageId)
    if (inputMessageIndex === undefined) {
      throw new TypeError('snapshot.turn input does not reference a persisted message.')
    }
    if (messages[inputMessageIndex]!.role !== 'user') {
      throw new TypeError('snapshot.turn input must reference a user message.')
    }
    if (turn.assistantMessageId !== undefined) {
      if (turnAssistantIds.has(turn.assistantMessageId)
          || turnInputs.has(turn.assistantMessageId)) {
        throw new TypeError('snapshot.turns contains duplicate assistant identities.')
      }
      const assistantIndex = messageIndexById.get(turn.assistantMessageId)
      if (assistantIndex === undefined) reservedAssistantIds.add(turn.assistantMessageId)
      const assistantMessage = assistantIndex === undefined ? undefined : messages[assistantIndex]
      if (assistantMessage && (
        assistantMessage.role !== 'assistant'
        || !turn.outputMessageIds.includes(turn.assistantMessageId)
      )) {
        throw new TypeError('snapshot.turn assistant id has an invalid message reference.')
      }
      if (turn.status === 'completed' && (
        !assistantMessage
        || turn.outputMessageIds.at(-1) !== turn.assistantMessageId
      )) {
        throw new TypeError(
          'snapshot.completed turn assistant id must reference its final persisted output.',
        )
      }
      turnAssistantIds.add(turn.assistantMessageId)
    }
    if (turnAssistantIds.has(turn.inputMessageId)) {
      throw new TypeError('snapshot.turns contains duplicate assistant identities.')
    }
    turnIds.add(turn.id)
    if ((turn.outcome?.retryable === true || (turn.status === 'failed' && turn.error?.retryable === true))
        && turn.samplingCheckpoint?.requestId !== undefined
        && !retryableTurnsByRequestId.has(turn.samplingCheckpoint.requestId)) {
      retryableTurnsByRequestId.set(turn.samplingCheckpoint.requestId, turn)
    }
    turnInputs.add(turn.inputMessageId)
    let previousSteeringIndex = inputMessageIndex
    for (const id of turn.steeringMessageIds ?? []) {
      const index = messageIndexById.get(id) ?? -1
      const message = messages[index]
      if (message?.role !== 'user' || index <= previousSteeringIndex
          || turnInputs.has(id) || turnAssistantIds.has(id)) {
        throw new TypeError('snapshot.turn steering inputs must be distinct user messages in transcript order.')
      }
      turnInputs.add(id)
      previousSteeringIndex = index
    }
    let previousOutputMessageIndex = inputMessageIndex
    turn.outputMessageIds.forEach((messageId, outputIndex) => {
      const outputMessageIndex = messageIndexById.get(messageId)
      if (outputMessageIndex === undefined || outputIds.has(messageId)) {
        throw new TypeError('snapshot.turn output has an invalid message reference.')
      }
      if (allTurnInputIds.has(messageId)) {
        throw new TypeError('snapshot.turn output cannot also be a turn input.')
      }
      const outputMessage = messages[outputMessageIndex]!
      if (outputMessage.role !== 'assistant' && outputMessage.role !== 'tool') {
        throw new TypeError('snapshot.turn output must reference an assistant or tool message.')
      }
      if (outputMessageIndex <= inputMessageIndex) {
        throw new TypeError('snapshot.turn output must follow its input in the transcript.')
      }
      if (outputMessageIndex <= previousOutputMessageIndex) {
        throw new TypeError(
          'snapshot.turn outputs must follow strict transcript order.',
        )
      }
      previousOutputMessageIndex = outputMessageIndex
      outputIds.add(messageId)
      const deferred = deferredMessage(outputMessage)
      if (deferred ? deferred.shape.toolCalls : outputMessage.toolCalls) toolBatchOwners.set(messageId, { turn, outputIndex })
    })
    if (turn.status === 'completed' && turn.steeringMessageIds?.length
        && previousOutputMessageIndex <= previousSteeringIndex) {
      throw new TypeError('snapshot.completed turn must retain output after its last steering input.')
    }
    previousTurn = turn
  }
  let earliestOpen = messages.length
  let openBatchesOwnedByLastTurn = true
  for (const batch of toolBatchRanges) {
    const owner = toolBatchOwners.get(batch.ownerMessageId)
    const expectedBatchOutputIds = messages
      .slice(batch.startMessageIndex, batch.endMessageIndexExclusive)
      .filter(message => message.role !== 'user')
      .map((message) => message.id)
    if (!owner || expectedBatchOutputIds.some((messageId, index) => (
      owner.turn.outputMessageIds[owner.outputIndex + index] !== messageId
    ))) {
      throw new TypeError(
        'snapshot.messages tool batch does not match its owning turn output sequence.',
      )
    }
    if (batch.unsettled && owner.turn.status !== 'running') {
      throw new TypeError(
        'snapshot.messages may end with an unsettled tool call batch only on a running turn.',
      )
    }
    if (batch.unsettled) {
      earliestOpen = Math.min(earliestOpen, batch.startMessageIndex)
      if (owner.turn !== turns.at(-1)) openBatchesOwnedByLastTurn = false
    }
  }
  if (!Array.isArray(snapshot.contextCheckpoints)) {
    throw new TypeError('snapshot.contextCheckpoints must be an array.')
  }
  const previousPrefix = previous?.id === id && decodedSessionSnapshots.has(previous) && previous.messages.length <= messages.length
    && (previous.messages === messages || previous.messages.every((message, index) => message === messages[index]))
    ? previous : undefined
  const contextCheckpoints = Object.freeze(snapshot.contextCheckpoints.map((entry, index) => {
    const verified = previousPrefix?.contextCheckpoints[index]
    return verified && Object.is(verified, entry) ? verified
      : decodeCheckpointFromCanonical(entry, messages, `snapshot.contextCheckpoints[${index}]`)
  }))
  const contextCheckpointIds = new Set(contextCheckpoints.map((checkpoint) => checkpoint.id))
  const verifiedSamplingPrefixes = new Map<readonly string[], number>()
  for (const [index, turn] of turns.entries()) {
    const sampling = turn.samplingCheckpoint
    if (!sampling) continue
    // An identical immutable checkpoint on the same transcript prefix already
    // proved its message ids. Context checkpoints can change independently.
    const verifiedPrefix = previousPrefix?.turns[index]?.samplingCheckpoint === sampling
    if (!verifiedPrefix) {
      const binding = boundSamplingPrefixes.get(sampling)
      if (binding) {
        const start = verifiedSamplingPrefixes.get(binding.ids) ?? 0
        for (let offset = start; offset < binding.count; offset += 1) {
          if (messages[offset]?.id !== binding.ids[offset]) throw new TypeError('snapshot.turn sampling checkpoint does not match durable history.')
        }
        if (binding.count > start) verifiedSamplingPrefixes.set(binding.ids, binding.count)
      } else if (sampling.messageIds.some((messageId, offset) => messages[offset]?.id !== messageId)) {
        throw new TypeError('snapshot.turn sampling checkpoint does not match durable history.')
      }
    }
    if (sampling.contextCheckpointIds.some((checkpointId) => !contextCheckpointIds.has(checkpointId))) {
      throw new TypeError('snapshot.turn sampling checkpoint does not match durable history.')
    }
  }
  if (contextCheckpoints.some((checkpoint) => toolBatchRanges.some((batch) => (
    checkpoint.sourceMessageCount > batch.startMessageIndex
    && checkpoint.sourceMessageCount < batch.endMessageIndexExclusive
  )))) {
    throw new TypeError(
      'snapshot.contextCheckpoints cannot split an assistant tool call batch.',
    )
  }
  if (contextCheckpointIds.size !== contextCheckpoints.length) {
    throw new TypeError('snapshot.contextCheckpoints contains duplicate ids.')
  }
  const decoded = Object.freeze({
    schemaVersion: HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
    id,
    revision,
    createdAt,
    updatedAt,
    ...(modelId === undefined ? {} : { modelId }),
    ...(snapshot.systemPrompt === undefined ? {} : { systemPrompt: snapshot.systemPrompt }),
    ...(systemPromptCachePrefixLength === undefined ? {} : { systemPromptCachePrefixLength }),
    messages,
    turns,
    contextCheckpoints,
    ...(metadata === undefined ? {} : { metadata }),
  })
  decodedSessionSnapshots.add(decoded)
  if (earliestOpen < messages.length && openBatchesOwnedByLastTurn
      && contextCheckpoints.every(checkpoint => checkpoint.sourceMessageCount <= earliestOpen)) {
    reservedAssistantIdsBySnapshot.set(decoded, reservedAssistantIds)
  }
  if (
    turns.length > 0
    && turns.at(-1)!.status === 'running'
    && nested.isEmpty()
    && !hasAsyncPending
    && openBatchesOwnedByLastTurn
    && contextCheckpoints.every(checkpoint => checkpoint.sourceMessageCount <= earliestOpen)
  ) {
    incrementalTailStates.set(decoded, {
      baseMessageIds: messageIndexById,
      extraMessageIds: new Set(),
      allTurnInputIds,
      reservedAssistantIds,
      pending: new Map(pending),
      hasAsyncPending: false,
      hasNested: false,
      openBatchesOwnedByLastTurn: true,
    })
  }
  if (previousPrefix) {
    extendSamplingIds(previousPrefix, decoded)
    if (
      previousPrefix.createdAt === createdAt
      && previousPrefix.updatedAt <= updatedAt
      && previousPrefix.contextCheckpoints.length <= contextCheckpoints.length
      && previousPrefix.contextCheckpoints.every((cp, index) => cp === contextCheckpoints[index])
      && previousPrefix.turns.length <= turns.length
    ) {
      const changedTurns: number[] = []
      let appendOnlyTurns = true
      for (let index = 0; index < previousPrefix.turns.length; index += 1) {
        const prevTurn = previousPrefix.turns[index]!
        const nextTurn = turns[index]!
        if (prevTurn === nextTurn) continue
        if (
          prevTurn.status !== 'running'
          || prevTurn.id !== nextTurn.id
          || prevTurn.startedAt !== nextTurn.startedAt
          || prevTurn.inputMessageId !== nextTurn.inputMessageId
          || prevTurn.assistantMessageId !== nextTurn.assistantMessageId
          || prevTurn.assistantMetadata !== nextTurn.assistantMetadata
          || prevTurn.runtimeId !== nextTurn.runtimeId
          || prevTurn.modelId !== nextTurn.modelId
          || prevTurn.outputMessageIds.length > nextTurn.outputMessageIds.length
          || (prevTurn.steeringMessageIds ?? []).some((sid, sIdx) => sid !== nextTurn.steeringMessageIds?.[sIdx])
          || prevTurn.outputMessageIds.some((mid, oIdx) => mid !== nextTurn.outputMessageIds[oIdx])
          || !['running', 'completed', 'failed', 'cancelled'].includes(nextTurn.status)
        ) {
          appendOnlyTurns = false
          break
        }
        changedTurns.push(index)
      }
      if (appendOnlyTurns) {
        for (let index = previousPrefix.turns.length; index < turns.length; index += 1) {
          changedTurns.push(index)
        }
        verifiedSnapshotTransitions.set(decoded, Object.freeze({
          previous: previousPrefix,
          changedTurns: Object.freeze(changedTurns),
        }))
      }
    }
  }
  return decoded
}

function extendSamplingIds(previous: HarnessSessionSnapshot, next: HarnessSessionSnapshot): void {
  const previousSamplingIds = samplingIdsBySnapshot.get(previous)
  if (previousSamplingIds) {
    // A sibling revision can extend the same older snapshot. Keep its frozen
    // prefix but give the divergent suffix a separate backing vector.
    const ids = previousSamplingIds.ids.length === previousSamplingIds.count || next.messages.length === previousSamplingIds.count
      ? previousSamplingIds.ids : previousSamplingIds.ids.slice(0, previousSamplingIds.count)
    for (let index = previousSamplingIds.count; index < next.messages.length; index += 1) ids.push(next.messages[index]!.id)
    samplingIdsBySnapshot.set(next, { ids, count: next.messages.length })
  }
}

/**
 * Storage-boundary decoder. A snapshot already produced by this codec
 * is immutable and cannot be forged, so Core-owned storage may reuse it without
 * repeating a full-history traversal.
 */
export function decodeHarnessSessionSnapshotBoundary(
  value: unknown,
  previous?: HarnessSessionSnapshot,
): HarnessSessionSnapshot {
  if (
    typeof value === 'object'
    && value !== null
    && decodedSessionSnapshots.has(value)
  ) {
    return value as HarnessSessionSnapshot
  }
  return decodeCanonicalSnapshot(
    cloneFrozenSnapshotJson(value),
    previous && decodedSessionSnapshots.has(previous) ? previous : undefined,
  )
}

/** Internal decoder for a new runtime revision of a previously decoded snapshot. */
export function decodeHarnessSessionSnapshotRevision(
  value: unknown,
  previous: HarnessSessionSnapshot,
): HarnessSessionSnapshot {
  if (deferredSnapshots.has(previous)) return decodeHarnessDeferredSessionSnapshot(value as HarnessSessionSnapshot, previous)
  return decodeCanonicalSnapshot(
    cloneFrozenSnapshotJson(value),
    decodedSessionSnapshots.has(previous) ? previous : undefined,
  )
}

/** Internal decoder for the untrusted collection returned by a HarnessStorage. */
export function decodeHarnessSessionSnapshotList(
  value: unknown,
): readonly HarnessSessionSnapshot[] {
  if (!Array.isArray(value)) throw new TypeError('Harness session snapshot list must be an array.')
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError('Harness session snapshot list must contain only dense arrays.')
    }
  }
  const decodedEntries: HarnessSessionSnapshot[] = []
  for (const entry of value) {
    try {
      decodedEntries.push(decodeHarnessSessionSnapshotBoundary(entry))
    } catch {
      // Fault-isolate corrupted individual session entries so one bad record cannot brick listing all sessions.
    }
  }
  const snapshots = Object.freeze(decodedEntries)
  if (new Set(snapshots.map((snapshot) => snapshot.id)).size !== snapshots.length) {
    throw new TypeError('Harness session snapshot list contains duplicate session ids.')
  }
  return snapshots
}
