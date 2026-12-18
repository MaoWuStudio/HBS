// SPDX-License-Identifier: MPL-2.0
import type { ChatChunk } from '../../ai/types'

const CLAUDE_NATIVE_NAME_MAX_CHARS = 256

type ClaudeCliProviderObservationName =
  | 'claude_code_cli'
  | 'claude_code_persistent_cli'

function readTrimmedText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const text = value.trim()
  return text || undefined
}

function capText(value: unknown, maxChars: number, label: string): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const text = value.trim()
  if (text.length <= maxChars) {
    return text
  }
  const suffix = `\n[${label}]`
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}

function boundProviderValue(value: unknown): unknown {
  if (value === undefined) {
    return null
  }
  if (typeof value === 'string') {
    return value
  }
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) {
      return null
    }
    return value
  } catch {
    return {
      truncated: true,
      preview: '[provider payload could not be serialized]',
    }
  }
}

function boundProviderArguments(value: unknown): Record<string, unknown> {
  const bounded = boundProviderValue(value)
  return bounded && typeof bounded === 'object' && !Array.isArray(bounded)
    ? bounded as Record<string, unknown>
    : { value: bounded }
}

function describeProviderError(value: unknown) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }
  return 'Claude provider-native tool reported an error.'
}

export class ClaudeCliNativeToolEventProjector {
  private readonly pendingCalls = new Map<string, string>()

  constructor(private readonly providerName: ClaudeCliProviderObservationName) {}

  projectAssistantContent(content: unknown, includeNarrative: boolean): ChatChunk[] {
    if (!Array.isArray(content)) {
      return []
    }

    const chunks: ChatChunk[] = []
    for (const candidate of content) {
      if (!candidate || typeof candidate !== 'object') {
        continue
      }
      const block = candidate as Record<string, unknown>
      if (includeNarrative && block.type === 'text' && typeof block.text === 'string' && block.text) {
        chunks.push({ type: 'text', content: block.text })
        continue
      }
      if (
        includeNarrative
        && block.type === 'thinking'
        && typeof block.thinking === 'string'
        && block.thinking
      ) {
        chunks.push({ type: 'thinking', content: block.thinking })
        continue
      }
      if (block.type !== 'tool_use') {
        continue
      }

      const callId = readTrimmedText(block.id)
      const toolName = capText(block.name, CLAUDE_NATIVE_NAME_MAX_CHARS, 'provider tool name truncated')
      if (!callId || !toolName) {
        continue
      }
      const args = boundProviderArguments(block.input)
      this.pendingCalls.set(callId, toolName)
      chunks.push({
        type: 'tool_call',
        content: '',
        callId,
        toolName,
        arguments: args,
        argumentsJson: JSON.stringify(args),
        executionProvenance: 'provider_observed',
        providerName: this.providerName,
      })
    }
    return chunks
  }

  projectUserMessage(message: Record<string, unknown>): ChatChunk[] {
    const content = (message.message as Record<string, unknown> | undefined)?.content
    if (!Array.isArray(content)) {
      return []
    }
    const resultBlocks = content.filter((candidate) =>
      candidate
      && typeof candidate === 'object'
      && (candidate as Record<string, unknown>).type === 'tool_result')
    const sharedStructuredResult = resultBlocks.length === 1
      ? message.tool_use_result
      : undefined

    const chunks: ChatChunk[] = []
    for (const candidate of resultBlocks) {
      const block = candidate as Record<string, unknown>
      const callId = readTrimmedText(block.tool_use_id)
      if (!callId) {
        continue
      }
      const toolName = this.pendingCalls.get(callId)
      this.pendingCalls.delete(callId)
      const output = boundProviderValue(
        sharedStructuredResult === undefined ? block.content : sharedStructuredResult,
      )
      const success = block.is_error !== true
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: this.providerName,
        status: success ? 'completed' : 'failed',
        ...(toolName ? { toolName } : {}),
        output,
      }
      chunks.push({
        type: 'tool_result',
        content: '',
        callId,
        success,
        result,
        resultJson: JSON.stringify(result),
        ...(!success ? { error: describeProviderError(output) } : {}),
        executionProvenance: 'provider_observed',
        providerName: this.providerName,
      })
    }
    return chunks
  }

  drainUnconfirmedResults(): ChatChunk[] {
    const chunks: ChatChunk[] = []
    for (const [callId, toolName] of this.pendingCalls) {
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: this.providerName,
        status: 'provider_outcome_unconfirmed',
        reasonCode: 'provider_outcome_unconfirmed',
        toolName,
      }
      chunks.push({
        type: 'tool_result',
        content: '',
        callId,
        success: false,
        result,
        resultJson: JSON.stringify(result),
        error: 'Claude provider-native tool outcome is unconfirmed.',
        executionProvenance: 'provider_observed',
        providerName: this.providerName,
      })
    }
    this.pendingCalls.clear()
    return chunks
  }

  reset() {
    this.pendingCalls.clear()
  }
}
