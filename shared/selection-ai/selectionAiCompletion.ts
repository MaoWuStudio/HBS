// SPDX-License-Identifier: MPL-2.0
import type {
  SelectionAiPersistedRunOutputMode,
  SelectionAiPersistedRunSurface,
} from './selectionAiPersistedRun'
import {
  resolveExecutionRoute,
  type DirectModelBackendType,
} from '../providers/executionRoute'
import type { ReasoningTier } from '../runtime/reasoningRuntime'

export const SELECTION_AI_COMPLETE_CHANNEL = 'selection-ai:complete' as const

export type SelectionAiCompletionSurface = SelectionAiPersistedRunSurface
export type SelectionAiCompletionOutputMode = SelectionAiPersistedRunOutputMode

export const SELECTION_AI_COMPLETE_LIMITS = Object.freeze({
  requestIdBytes: 256,
  routeValueBytes: 512,
})

/** Renderer intent only. Main owns Provider prompts, runtime config, and workspace authority. */
export interface RendererSelectionAiCompleteRequest {
  readonly requestId: string
  readonly surface: SelectionAiCompletionSurface
  readonly outputMode: SelectionAiCompletionOutputMode
  readonly userPrompt: string
  readonly backendType: DirectModelBackendType
  readonly apiProvider?: string
  readonly model?: string
  readonly thinkingTier: ReasoningTier
}

export type RendererSelectionAiCompleteRequestProjection =
  | Readonly<{ ok: true; request: Readonly<RendererSelectionAiCompleteRequest> }>
  | Readonly<{ ok: false }>

const RENDERER_SELECTION_AI_COMPLETE_KEYS = new Set<string>([
  'requestId',
  'surface',
  'outputMode',
  'userPrompt',
  'backendType',
  'apiProvider',
  'model',
  'thinkingTier',
])

type DataRecord = Readonly<{
  descriptors: Readonly<Record<string, PropertyDescriptor>>
  keys: readonly string[]
}>

function inspectDataRecord(value: unknown): DataRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.some((key) => typeof key !== 'string')) return null
  const keys = ownKeys as string[]
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (keys.some((key) => {
    const descriptor = descriptors[key]
    return !descriptor || !descriptor.enumerable || !('value' in descriptor)
  })) return null
  return { descriptors, keys }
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

function validText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && !/[\u0000\uD800-\uDFFF]/u.test(value) ? value : null
}

function boundedString(value: unknown, maxBytes: number): string | null {
  const valid = validText(value)
  if (valid === null) return null
  return utf8ByteLength(valid) <= maxBytes ? valid : null
}

function boundedIdentifier(value: unknown, maxBytes: number): string | null {
  const identifier = boundedString(value, maxBytes)
  if (identifier === null || identifier !== identifier.trim() || /[\r\n]/u.test(identifier)) {
    return null
  }
  return identifier
}

function optionalBoundedString(
  value: unknown,
  maxBytes: number,
): Readonly<{ ok: true; value?: string }> | Readonly<{ ok: false }> {
  if (value === undefined) return { ok: true }
  const normalized = boundedString(value, maxBytes)
  return normalized === null ? { ok: false } : { ok: true, value: normalized }
}

/**
 * Runtime-untrusted IPC decoder. It rejects every field outside the public
 * intent contract, including system prompt, workspace, and presentation data.
 */
export function projectRendererSelectionAiCompleteRequest(
  input: unknown,
): RendererSelectionAiCompleteRequestProjection {
  try {
    const inspected = inspectDataRecord(input)
    if (!inspected || inspected.keys.some((key) => !RENDERER_SELECTION_AI_COMPLETE_KEYS.has(key))) {
      return { ok: false }
    }
    const valueFor = (key: string): unknown => inspected.descriptors[key]?.value
    const requestId = boundedIdentifier(
      valueFor('requestId'),
      SELECTION_AI_COMPLETE_LIMITS.requestIdBytes,
    )
    const userPrompt = validText(valueFor('userPrompt'))
    const surface = valueFor('surface')
    const outputMode = valueFor('outputMode')
    const backendType = valueFor('backendType')
    const thinkingTier = valueFor('thinkingTier')
    if (
      requestId === null
      || userPrompt === null
      || (surface !== 'documents' && surface !== 'plan' && surface !== 'skill')
      || (outputMode !== 'replacement' && outputMode !== 'answer')
      || backendType !== 'native_agent'
      || (
        thinkingTier !== 'off'
        && thinkingTier !== 'low'
        && thinkingTier !== 'mid'
        && thinkingTier !== 'high'
        && thinkingTier !== 'xhigh'
        && thinkingTier !== 'max'
      )
    ) return { ok: false }

    const apiProvider = optionalBoundedString(
      valueFor('apiProvider'),
      SELECTION_AI_COMPLETE_LIMITS.routeValueBytes,
    )
    const model = optionalBoundedString(
      valueFor('model'),
      SELECTION_AI_COMPLETE_LIMITS.routeValueBytes,
    )
    if (!apiProvider.ok || !model.ok) return { ok: false }
    if (resolveExecutionRoute({
      backendType,
      apiProvider: apiProvider.value,
      model: model.value,
    })?.kind !== 'direct_model') return { ok: false }

    return {
      ok: true,
      request: Object.freeze({
        requestId,
        surface,
        outputMode,
        userPrompt,
        backendType,
        thinkingTier,
        ...(apiProvider.value ? { apiProvider: apiProvider.value } : {}),
        ...(model.value ? { model: model.value } : {}),
      }),
    }
  } catch {
    return { ok: false }
  }
}
