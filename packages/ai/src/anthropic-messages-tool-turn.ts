// SPDX-License-Identifier: MPL-2.0
import type { ProviderTurnFinishReason } from '../../../shared/providers/providerTurnSettlementContract'
import {
  PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH,
  isProviderToolWireName,
  type ProviderToolCall,
  type ProviderToolTurn,
} from '../../../shared/providers/providerToolProtocol'

export interface AnthropicMessagesToolTurnLimits {
  readonly maxContentBlocks: number | null
  readonly maxContentChars: number | null
  readonly maxReasoningChars: number | null
  readonly maxToolCallIdChars: number | null
  readonly maxToolNameChars: number
  readonly maxToolArgumentsChars: number | null
  readonly maxStreamToolArgumentsChars: number | null
  readonly maxJsonDepth: number | null
  readonly maxJsonNodes: number | null
  readonly maxReplayMetadataChars: number | null
  readonly maxReplayContentChars: number | null
  readonly maxReplayJsonNodes: number | null
}

const DEFAULT_ANTHROPIC_MESSAGES_TOOL_TURN_LIMITS = Object.freeze({
  maxContentBlocks: null,
  maxContentChars: null,
  maxReasoningChars: null,
  maxToolCallIdChars: null,
  maxToolNameChars: PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH,
  maxToolArgumentsChars: null,
  maxStreamToolArgumentsChars: null,
  maxJsonDepth: null,
  maxJsonNodes: null,
  maxReplayMetadataChars: null,
  maxReplayContentChars: null,
  maxReplayJsonNodes: null,
}) satisfies Readonly<AnthropicMessagesToolTurnLimits>

function isAnthropicMessagesRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isAnthropicMessagesRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback
}

function optionalCharacterLimit(value: number | null | undefined): number | null {
  if (value == null) return null
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('Budget must be a positive integer or null.')
  return value
}

function resolveAnthropicMessagesToolTurnLimits(
  limits: Partial<AnthropicMessagesToolTurnLimits> | undefined,
): Readonly<AnthropicMessagesToolTurnLimits> {
  return Object.freeze({
    maxContentBlocks: optionalCharacterLimit(limits?.maxContentBlocks),
    maxContentChars: optionalCharacterLimit(limits?.maxContentChars),
    maxReasoningChars: optionalCharacterLimit(limits?.maxReasoningChars),
    maxToolCallIdChars: optionalCharacterLimit(limits?.maxToolCallIdChars),
    maxToolNameChars: positiveInteger(
      limits?.maxToolNameChars,
      DEFAULT_ANTHROPIC_MESSAGES_TOOL_TURN_LIMITS.maxToolNameChars,
    ),
    maxToolArgumentsChars: optionalCharacterLimit(limits?.maxToolArgumentsChars),
    maxStreamToolArgumentsChars: optionalCharacterLimit(limits?.maxStreamToolArgumentsChars),
    maxJsonDepth: optionalCharacterLimit(limits?.maxJsonDepth),
    maxJsonNodes: optionalCharacterLimit(limits?.maxJsonNodes),
    maxReplayMetadataChars: optionalCharacterLimit(limits?.maxReplayMetadataChars),
    maxReplayContentChars: optionalCharacterLimit(limits?.maxReplayContentChars),
    maxReplayJsonNodes: optionalCharacterLimit(limits?.maxReplayJsonNodes),
  })
}

class BoundedTextAccumulator {
  private value = ''
  truncated = false

  constructor(private readonly maxChars: number | null) {}

  append(rawValue: unknown) {
    if (typeof rawValue !== 'string') {
      this.truncated = true
      return
    }
    if (!rawValue) return
    const remaining = this.maxChars === null ? rawValue.length : this.maxChars - this.value.length
    if (remaining <= 0) {
      this.truncated = true
      return
    }
    this.value += rawValue.slice(0, remaining)
    if (rawValue.length > remaining) this.truncated = true
  }

  read(): string {
    return this.value
  }
}

type BoundedJsonSerialization =
  | { readonly ok: true; readonly value: string; readonly nodeCount: number }
  | { readonly ok: false; readonly issue: string }

function serializeBoundedJson(
  root: unknown,
  limits: Readonly<AnthropicMessagesToolTurnLimits>,
  budgetOverrides?: Readonly<{
    maxChars?: number | null
    maxDepth?: number | null
    maxNodes?: number | null
  }>,
): BoundedJsonSerialization {
  const maxChars = budgetOverrides?.maxChars === undefined ? limits.maxToolArgumentsChars : budgetOverrides.maxChars
  const maxDepth = budgetOverrides?.maxDepth === undefined ? limits.maxJsonDepth : budgetOverrides.maxDepth
  const maxNodes = budgetOverrides?.maxNodes === undefined ? limits.maxJsonNodes : budgetOverrides.maxNodes
  const pending: Array<{ value: unknown; depth: number } | { complete: object }> = [{ value: root, depth: 0 }]
  const seen = new WeakSet<object>()
  let nodes = 0
  let approximateChars = 0

  while (pending.length > 0) {
    const current = pending.pop()!
    if ('complete' in current) { seen.delete(current.complete); continue }
    nodes += 1
    if (maxNodes !== null && nodes > maxNodes) {
      return { ok: false, issue: 'Anthropic tool input exceeded the JSON node budget.' }
    }
    if (maxDepth !== null && current.depth > maxDepth) {
      return { ok: false, issue: 'Anthropic tool input exceeded the JSON depth budget.' }
    }

    const value = current.value
    if (value === null) {
      approximateChars += 4
    } else if (typeof value === 'string') {
      approximateChars += value.length + 2
    } else if (typeof value === 'boolean') {
      approximateChars += value ? 4 : 5
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return { ok: false, issue: 'Anthropic tool input contained a non-finite number.' }
      }
      approximateChars += String(value).length
    } else if (typeof value === 'object') {
      if (seen.has(value)) {
        return { ok: false, issue: 'Anthropic tool input contained a cycle.' }
      }
      seen.add(value)
      pending.push({ complete: value })
      if (!Array.isArray(value) && !isPlainRecord(value)) {
        return { ok: false, issue: 'Anthropic tool input contained a non-JSON object.' }
      }
      if (Array.isArray(value)) {
        if (maxNodes !== null && nodes + value.length > maxNodes) {
          return { ok: false, issue: 'Anthropic tool input exceeded the JSON node budget.' }
        }
        approximateChars += 2 + Math.max(0, value.length - 1)
        for (let index = value.length - 1; index >= 0; index -= 1) {
          pending.push({ value: value[index], depth: current.depth + 1 })
        }
      } else {
        const keys = Object.keys(value)
        if (maxNodes !== null && nodes + keys.length > maxNodes) {
          return { ok: false, issue: 'Anthropic tool input exceeded the JSON node budget.' }
        }
        approximateChars += 2
        for (let index = 0; index < keys.length; index += 1) {
          const key = keys[index]!
          approximateChars += key.length + 3 + (index > 0 ? 1 : 0)
          pending.push({ value: (value as Record<string, unknown>)[key], depth: current.depth + 1 })
        }
      }
    } else {
      return { ok: false, issue: 'Anthropic tool input was not JSON-serializable.' }
    }

    if (maxChars !== null && approximateChars > maxChars) {
      return { ok: false, issue: 'Anthropic tool input exceeded the argument size budget.' }
    }
  }

  try {
    const value = JSON.stringify(root)
    if (typeof value !== 'string') {
      return { ok: false, issue: 'Anthropic tool input was not JSON-serializable.' }
    }
    if (maxChars !== null && value.length > maxChars) {
      return { ok: false, issue: 'Anthropic tool input exceeded the argument size budget.' }
    }
    return { ok: true, value, nodeCount: nodes }
  } catch {
    return { ok: false, issue: 'Anthropic tool input was not JSON-serializable.' }
  }
}

function validatedWireIdentifier(rawValue: unknown, maxChars: number | null): string | null {
  if (typeof rawValue !== 'string') return null
  if (!rawValue || rawValue !== rawValue.trim() || (maxChars !== null && rawValue.length > maxChars)) return null
  return rawValue
}

function validatedAnthropicMessagesWireToolName(rawValue: unknown, maxChars: number): string | null {
  if (!isProviderToolWireName(rawValue) || rawValue.length > maxChars) return null
  return rawValue
}

export type AnthropicMessagesStreamDelta = Readonly<{
  type: 'text' | 'thinking'
  content: string
}>

export class AnthropicMessagesToolTurnLimitError extends Error {
  readonly code = 'anthropic_messages_protocol_limit_exceeded' as const

  constructor(readonly field: string) {
    super(`Anthropic Messages response exceeded the configured local ${field} budget.`)
    this.name = 'AnthropicMessagesToolTurnLimitError'
  }
}

export class AnthropicMessagesStreamBudget {
  private readonly limits: Readonly<AnthropicMessagesToolTurnLimits>
  private contentChars = 0
  private reasoningChars = 0
  private toolArgumentChars = 0
  private replayMetadataChars = 0
  private replayContentChars = 0
  private replayJsonNodes = 0
  private contentBlockCount = 0

  constructor(limitOverrides?: Partial<AnthropicMessagesToolTurnLimits>) {
    this.limits = resolveAnthropicMessagesToolTurnLimits(limitOverrides)
  }

  observe(rawEvent: unknown): AnthropicMessagesStreamDelta | null {
    if (!isAnthropicMessagesRecord(rawEvent)) {
      return null
    }
    if (rawEvent.type === 'content_block_start' && rawEvent.content_block !== undefined) {
      this.contentBlockCount += 1
      if (this.limits.maxContentBlocks !== null && this.contentBlockCount > this.limits.maxContentBlocks) {
        throw new AnthropicMessagesToolTurnLimitError('content block count')
      }
      this.addReplayJson(rawEvent.content_block)
      return null
    }
    if (rawEvent.type !== 'content_block_delta' || !isAnthropicMessagesRecord(rawEvent.delta)) return null
    const delta = rawEvent.delta
    if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
      this.contentChars = this.addChars(
        this.contentChars,
        delta.text.length,
        this.limits.maxContentChars,
        'text',
      )
      return Object.freeze({ type: 'text', content: delta.text })
    }
    if (
      delta.type === 'thinking_delta'
      && typeof delta.thinking === 'string'
      && delta.thinking
    ) {
      this.reasoningChars = this.addChars(
        this.reasoningChars,
        delta.thinking.length,
        this.limits.maxReasoningChars,
        'reasoning',
      )
      return Object.freeze({ type: 'thinking', content: delta.thinking })
    }
    if (
      delta.type === 'input_json_delta'
      && typeof delta.partial_json === 'string'
    ) {
      this.toolArgumentChars = this.addChars(
        this.toolArgumentChars,
        delta.partial_json.length,
        this.limits.maxStreamToolArgumentsChars,
        'tool arguments',
      )
    }
    if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
      this.replayMetadataChars = this.addChars(
        this.replayMetadataChars,
        delta.signature.length,
        this.limits.maxReplayMetadataChars,
        'replay metadata',
      )
    }
    if (delta.type === 'citations_delta' && delta.citation !== undefined) {
      this.addReplayJson(delta.citation)
    }
    return null
  }

  assertFinalMessage(rawMessage: unknown) {
    if (!isAnthropicMessagesRecord(rawMessage) || !Array.isArray(rawMessage.content)) return
    if (this.limits.maxContentBlocks !== null && rawMessage.content.length > this.limits.maxContentBlocks) {
      throw new AnthropicMessagesToolTurnLimitError('content block count')
    }
    const replayContent = serializeBoundedJson(rawMessage.content, this.limits, {
      maxChars: this.limits.maxReplayContentChars,
      maxDepth: this.limits.maxJsonDepth,
      maxNodes: this.limits.maxReplayJsonNodes,
    })
    if (!replayContent.ok) {
      throw new AnthropicMessagesToolTurnLimitError('replay content')
    }
    let contentChars = 0
    let reasoningChars = 0
    let replayMetadataChars = 0
    for (const block of rawMessage.content) {
      if (!isAnthropicMessagesRecord(block) || typeof block.type !== 'string') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        contentChars = this.addChars(
          contentChars,
          block.text.length,
          this.limits.maxContentChars,
          'text',
        )
      } else if (block.type === 'thinking') {
        if (typeof block.thinking === 'string') {
          reasoningChars = this.addChars(
            reasoningChars,
            block.thinking.length,
            this.limits.maxReasoningChars,
            'reasoning',
          )
        }
        if (typeof block.signature === 'string') {
          replayMetadataChars = this.addChars(
            replayMetadataChars,
            block.signature.length,
            this.limits.maxReplayMetadataChars,
            'replay metadata',
          )
        }
      } else if (block.type === 'redacted_thinking' && typeof block.data === 'string') {
        replayMetadataChars = this.addChars(
          replayMetadataChars,
          block.data.length,
          this.limits.maxReplayMetadataChars,
          'replay metadata',
        )
      } else if (block.type === 'tool_use') {
        if (typeof block.id === 'string' && this.limits.maxToolCallIdChars !== null && block.id.length > this.limits.maxToolCallIdChars) {
          throw new AnthropicMessagesToolTurnLimitError('tool call id')
        }
        if (typeof block.name === 'string' && block.name.length > this.limits.maxToolNameChars) {
          throw new AnthropicMessagesToolTurnLimitError('tool name')
        }
        const serialized = serializeBoundedJson(block.input, this.limits)
        if (!serialized.ok) {
          throw new AnthropicMessagesToolTurnLimitError('tool arguments')
        }
      }
    }
  }

  private addReplayJson(value: unknown) {
    const serialized = serializeBoundedJson(value, this.limits, {
      maxChars: this.limits.maxReplayContentChars,
      maxDepth: this.limits.maxJsonDepth,
      maxNodes: this.limits.maxReplayJsonNodes,
    })
    if (!serialized.ok) {
      throw new AnthropicMessagesToolTurnLimitError('replay content')
    }
    this.replayContentChars = this.addChars(
      this.replayContentChars,
      serialized.value.length,
      this.limits.maxReplayContentChars,
      'replay content',
    )
    this.replayJsonNodes = this.addChars(
      this.replayJsonNodes,
      serialized.nodeCount,
      this.limits.maxReplayJsonNodes,
      'replay JSON nodes',
    )
  }

  private addChars(current: number, addition: number, limit: number | null, field: string) {
    if (limit !== null && addition > limit - current) {
      throw new AnthropicMessagesToolTurnLimitError(field)
    }
    return current + addition
  }
}

function finishReasonForAnthropicMessages(
  stopReason: unknown,
): ProviderTurnFinishReason {
  switch (stopReason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop'
    case 'tool_use':
      return 'tool_calls'
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length'
    case 'pause_turn':
      return 'end_turn_false'
    case 'refusal':
    case 'schema_enforcement_failed':
      return 'error'
    default:
      return 'unknown'
  }
}

export function normalizeAnthropicMessagesToolTurn(
  message: unknown,
  limitOverrides?: Partial<AnthropicMessagesToolTurnLimits>,
): ProviderToolTurn {
  const limits = resolveAnthropicMessagesToolTurnLimits(limitOverrides)
  const text = new BoundedTextAccumulator(limits.maxContentChars)
  const reasoning = new BoundedTextAccumulator(limits.maxReasoningChars)
  const toolCalls: ProviderToolCall[] = []
  const toolCallIds = new Set<string>()
  let protocolIncomplete = false
  let replayMetadataChars = 0

  if (!isAnthropicMessagesRecord(message) || message.stop_reason === 'schema_enforcement_failed' || !Array.isArray(message.content)) {
    return {
      content: '',
      reasoningContent: '',
      toolCalls: [],
      finishReason: finishReasonForAnthropicMessages(isAnthropicMessagesRecord(message) ? message.stop_reason : undefined),
      terminationStatus: 'incomplete_provider_turn',
    }
  }

  if (limits.maxContentBlocks !== null && message.content.length > limits.maxContentBlocks) protocolIncomplete = true
  const inspectedBlocks = limits.maxContentBlocks === null ? message.content : message.content.slice(0, limits.maxContentBlocks)
  for (const [index, rawBlock] of inspectedBlocks.entries()) {
    if (!isAnthropicMessagesRecord(rawBlock) || typeof rawBlock.type !== 'string') {
      protocolIncomplete = true
      continue
    }
    const block = rawBlock
    if (block.type === 'text') {
      text.append(block.text)
      continue
    }
    if (block.type === 'thinking') {
      reasoning.append(block.thinking)
      if (typeof block.signature === 'string') {
        if (
          limits.maxReplayMetadataChars !== null && block.signature.length > limits.maxReplayMetadataChars - replayMetadataChars
        ) {
          protocolIncomplete = true
        } else {
          replayMetadataChars += block.signature.length
        }
      } else if (block.signature !== undefined && block.signature !== null) {
        protocolIncomplete = true
      }
      continue
    }
    if (block.type === 'redacted_thinking') {
      if (
        typeof block.data !== 'string'
        || (limits.maxReplayMetadataChars !== null && block.data.length > limits.maxReplayMetadataChars - replayMetadataChars)
      ) {
        protocolIncomplete = true
      } else {
        replayMetadataChars += block.data.length
      }
      continue
    }
    if (block.type !== 'tool_use') continue

    const id = validatedWireIdentifier(block.id, limits.maxToolCallIdChars)
    const name = validatedAnthropicMessagesWireToolName(block.name, limits.maxToolNameChars)
    if (!id || !name || toolCallIds.has(id)) {
      protocolIncomplete = true
      continue
    }
    toolCallIds.add(id)

    const serialized = serializeBoundedJson(block.input, limits)
    const argumentsJson = serialized.ok ? serialized.value : '{}'
    if (isAnthropicMessagesRecord(block.input) && serialized.ok) {
      toolCalls.push({
        index,
        id,
        name,
        argumentsJson,
        status: 'ready',
        issues: [],
        parsedArguments: JSON.parse(argumentsJson) as Record<string, unknown>,
      })
    } else {
      toolCalls.push({
        index,
        id,
        name,
        argumentsJson,
        status: 'malformed',
        issues: [serialized.ok
          ? 'arguments_not_object'
          : serialized.issue],
      })
    }
  }

  if (text.truncated || reasoning.truncated) protocolIncomplete = true

  const terminationStatus = protocolIncomplete
    ? toolCalls.length > 0 ? 'incomplete_tool_use_turn' : 'incomplete_provider_turn'
    : toolCalls.length > 0
      ? message.stop_reason === 'tool_use' ? 'completed' : 'incomplete_tool_use_turn'
      : message.stop_reason === 'tool_use' || message.stop_reason === 'pause_turn' || !message.stop_reason
      ? 'incomplete_provider_turn'
      : 'completed'

  return {
    content: text.read(),
    reasoningContent: reasoning.read(),
    toolCalls,
    finishReason: finishReasonForAnthropicMessages(message.stop_reason),
    terminationStatus,
  }
}
