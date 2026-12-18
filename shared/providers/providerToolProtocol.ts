// SPDX-License-Identifier: MPL-2.0
import type { ProviderTurnFinishReason } from './providerTurnSettlementContract'

export type ProviderToolInputSchema = Readonly<Record<string, unknown>>

/**
 * Portable client-tool names use the intersection currently accepted by the
 * OpenAI-compatible Chat Completions and Anthropic Messages protocols. Logical
 * Host names must be projected to this wire-safe form before a definition is
 * created.
 */
export const PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH = 64
const PROVIDER_TOOL_WIRE_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

export type ProviderToolWireNameIssueCode =
  | 'name_not_string'
  | 'name_empty'
  | 'name_surrounding_whitespace'
  | 'name_too_long'
  | 'name_invalid_characters'

export interface ProviderToolWireNameIssue {
  readonly code: ProviderToolWireNameIssueCode
  readonly path: '$.name'
  readonly detail: string
}

export function validateProviderToolWireName(value: unknown): ProviderToolWireNameIssue | null {
  if (typeof value !== 'string') {
    return {
      code: 'name_not_string',
      path: '$.name',
      detail: 'Provider tool names must be strings.',
    }
  }
  if (!value.trim()) {
    return {
      code: 'name_empty',
      path: '$.name',
      detail: 'Provider tool names must not be empty.',
    }
  }
  if (value !== value.trim()) {
    return {
      code: 'name_surrounding_whitespace',
      path: '$.name',
      detail: 'Provider tool names must not contain surrounding whitespace.',
    }
  }
  if (value.length > PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH) {
    return {
      code: 'name_too_long',
      path: '$.name',
      detail: `Provider tool names must not exceed ${PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH} characters.`,
    }
  }
  if (!PROVIDER_TOOL_WIRE_NAME_PATTERN.test(value)) {
    return {
      code: 'name_invalid_characters',
      path: '$.name',
      detail: 'Provider tool names may contain only ASCII letters, digits, underscores, and hyphens.',
    }
  }
  return null
}

export function isProviderToolWireName(value: unknown): value is string {
  return validateProviderToolWireName(value) === null
}

export interface ProviderToolDefinition {
  readonly name: string
  readonly description?: string
  readonly inputSchema: ProviderToolInputSchema
  readonly async?: boolean
}

export interface ProviderReadyToolCall {
  readonly index: number
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
  readonly status: 'ready'
  readonly issues: readonly []
  readonly parsedArguments: Readonly<Record<string, unknown>>
}

export interface ProviderMalformedToolCall {
  readonly index: number
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
  readonly status: 'malformed'
  readonly issues: readonly [string, ...string[]]
}

export type ProviderToolCall = ProviderReadyToolCall | ProviderMalformedToolCall

/** Argument text can be corrected by the model while the call identity stays intact. */
export function isRecoverableProviderToolArgumentIssue(issue: string): boolean {
  return issue === 'missing_arguments' || issue === 'arguments_invalid_json' || issue === 'arguments_not_object'
}

export interface ProviderToolTranscriptCall {
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
  readonly async?: boolean
}

export interface ProviderAssistantToolTranscriptEntry {
  readonly kind: 'assistant'
  readonly content: string
  readonly toolCalls?: readonly ProviderToolTranscriptCall[]
  readonly reasoningContent?: string
}

export interface ProviderToolResultTranscriptEntry {
  readonly kind: 'tool_result'
  readonly callId: string
  readonly toolName: string
  readonly content: string
  readonly isError: boolean
  /** Host-validated media returned by the tool; never Provider-authored authority. */
  readonly images?: readonly RuntimePromptImage[]
}

export type ProviderToolTranscriptEntry =
  | ProviderAssistantToolTranscriptEntry
  | ProviderToolResultTranscriptEntry

export type ProviderToolTurnTerminationStatus =
  | 'completed'
  | 'cancelled'
  | 'early_eof'
  | 'timeout'
  | 'error'
  | 'incomplete_provider_turn'
  | 'incomplete_tool_use_turn'

/**
 * Provider-neutral subset consumed by the Host tool loop. Protocol adapters
 * may retain richer turn evidence, but no Provider wire shape is required here.
 */
export interface ProviderToolTurn {
  readonly content: string
  readonly reasoningContent: string
  readonly toolCalls: readonly ProviderToolCall[]
  readonly finishReason: ProviderTurnFinishReason
  readonly terminationStatus: ProviderToolTurnTerminationStatus
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const PROVIDER_TOOL_DEFINITION_KEYS = new Set(['name', 'description', 'inputSchema', 'async'])

function cloneAndFreezeProviderToolInputSchema(
  schema: Readonly<Record<string, unknown>>,
  sortObjectKeys = false,
): ProviderToolInputSchema {
  type Frame = { value: unknown; parent: object; key: string } | { source: object; clone: object }
  const root: { value?: unknown } = {}
  const pending: Frame[] = [{ value: schema, parent: root, key: 'value' }]
  const ancestors = new WeakSet<object>()
  const clones = new WeakMap<object, object>()
  while (pending.length) {
    const frame = pending.pop()!
    if ('source' in frame) {
      ancestors.delete(frame.source)
      Object.freeze(frame.clone)
      continue
    }
    const { value, parent, key } = frame
    let cloned: unknown = value
    if (value !== null && typeof value === 'object') {
      if (ancestors.has(value)) throw new Error('Provider tool input schema must not contain cycles.')
      cloned = clones.get(value)
      if (cloned === undefined) {
        const array = Array.isArray(value)
        const prototype = Object.getPrototypeOf(value)
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
          throw new Error('Provider tool input schema must contain only plain JSON objects and arrays.')
        }
        if (Object.getOwnPropertySymbols(value).length) throw new Error('Provider tool input schema must not contain symbol keys.')
        const entries = Object.entries(Object.getOwnPropertyDescriptors(value))
          .filter(([name, descriptor]) => array ? name !== 'length' : descriptor.enumerable)
        if (array && (entries.length !== value.length || entries.some(([name], index) => name !== String(index)))) {
          throw new Error('Provider tool input schema must contain dense JSON arrays without custom properties.')
        }
        if (sortObjectKeys && !array) entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        const clone: object = array ? [] : Object.create(null)
        cloned = clone
        clones.set(value, clone)
        ancestors.add(value)
        pending.push({ source: value, clone })
        for (let index = entries.length - 1; index >= 0; index--) {
          const [childKey, descriptor] = entries[index]!
          if (!('value' in descriptor)) throw new Error('Provider tool input schema must not contain accessor properties.')
          if (!array && descriptor.value === undefined) continue
          pending.push({ value: descriptor.value, parent: clone, key: childKey })
        }
      }
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('Provider tool input schema contains a non-finite number.')
    } else if (value !== null && typeof value !== 'boolean' && typeof value !== 'string') {
      throw new Error('Provider tool input schema must contain only JSON-safe values.')
    }
    Object.defineProperty(parent, key, { value: cloned, enumerable: true })
  }
  return root.value as ProviderToolInputSchema
}

/**
 * Canonicalizes semantically unordered JSON object keys for externally sourced
 * tool schemas. Built-in schemas keep their authored property order because it
 * is also useful presentation guidance for models.
 */
export function canonicalizeExternalProviderToolInputSchema(
  schema: Readonly<Record<string, unknown>>,
): ProviderToolInputSchema {
  return cloneAndFreezeProviderToolInputSchema(schema, true)
}

export function defineProviderTool(
  definition: ProviderToolDefinition,
): Readonly<ProviderToolDefinition> {
  if (!isRecord(definition)) {
    throw new Error('Provider tool definitions must be objects.')
  }
  const nameIssue = validateProviderToolWireName(definition.name)
  if (nameIssue?.code === 'name_not_string' || nameIssue?.code === 'name_empty') {
    throw new Error('Provider tool definitions require a non-empty name.')
  }
  if (nameIssue?.code === 'name_surrounding_whitespace') {
    throw new Error('Provider tool definition names must not contain surrounding whitespace.')
  }
  if (nameIssue) throw new Error(nameIssue.detail)
  if (definition.description !== undefined && typeof definition.description !== 'string') {
    throw new Error(`Provider tool "${definition.name}" description must be a string.`)
  }
  if (definition.async !== undefined && typeof definition.async !== 'boolean') throw new Error('Provider tool async must be boolean.')
  const unsupportedField = Object.keys(definition).find((key) => (
    (definition as Record<string, unknown>)[key] !== undefined
    && !PROVIDER_TOOL_DEFINITION_KEYS.has(key)
  ))
  if (unsupportedField) {
    throw new Error(
      `Provider tool "${definition.name}" contains unsupported field "${unsupportedField}".`,
    )
  }
  if (!isRecord(definition.inputSchema)) {
    throw new Error(`Provider tool "${definition.name}" requires an object input schema.`)
  }
  const inputSchema = cloneAndFreezeProviderToolInputSchema(definition.inputSchema)
  if (inputSchema.type !== 'object') {
    throw new Error(`Provider tool "${definition.name}" requires a top-level object input schema.`)
  }
  return Object.freeze({
    name: definition.name,
    ...(definition.async === undefined ? {} : { async: definition.async }),
    ...(definition.description !== undefined
      ? { description: definition.description }
      : {}),
    inputSchema,
  })
}
import type { RuntimePromptImage } from '../runtime/context/runtimePromptImage'
