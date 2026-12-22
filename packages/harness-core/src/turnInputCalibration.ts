// SPDX-License-Identifier: MPL-2.0
import { serializeCanonicalJson } from './cache.js'
import { estimateModelContextTokens } from './context.js'
import type { HarnessCoreConfig } from './defaultConfig.js'
import type {
  HarnessExternalContext,
  HarnessInputTokenEstimator,
  HarnessModelMessage,
  HarnessSessionSnapshot,
  HarnessToolDefinition,
  JsonValue,
} from './types.js'

/** Scoped to a single runTurn, whose provider, model settings and output contract are fixed. */
export interface MeasuredInput {
  readonly session: HarnessSessionSnapshot
  readonly messageCount: number
  readonly context: readonly HarnessExternalContext[]
  readonly tools: readonly HarnessToolDefinition[]
  readonly inputTokens: number
}

function sameProjection<T>(previous: readonly T[], next: readonly T[]): boolean {
  return previous === next || (previous.length === next.length
    && serializeCanonicalJson(previous as unknown as JsonValue) === serializeCanonicalJson(next as unknown as JsonValue))
}

export function estimateCalibratedInput(
  measured: MeasuredInput | undefined,
  session: HarnessSessionSnapshot,
  messages: readonly HarnessModelMessage[],
  context: readonly HarnessExternalContext[],
  tools: readonly HarnessToolDefinition[],
  config: HarnessCoreConfig,
  estimator: HarnessInputTokenEstimator,
): number | undefined {
  if (!measured) return undefined
  const previous = measured.session
  // The codec shares immutable message objects across append-only revisions.
  // Validate identity without loading deferred messages or comparing image bytes.
  if (previous.id !== session.id || previous.modelId !== session.modelId
      || previous.systemPrompt !== session.systemPrompt || previous.metadata !== session.metadata
      || previous.contextCheckpoints.length !== session.contextCheckpoints.length
      || previous.contextCheckpoints.some((item, index) => item !== session.contextCheckpoints[index])
      || measured.messageCount > messages.length
      || previous.messages.some((message, index) => session.messages[index] !== message)
      || !sameProjection(measured.context, context) || !sameProjection(measured.tools, tools)) return undefined
  for (let index = previous.messages.length; index < session.messages.length; index++) {
    if (session.messages[index]!.role === 'user') return undefined
  }
  // Input usage covers the prompt only. Include the assistant's visible
  // projection and tool results once, excluding request overhead already paid.
  const added = messages.slice(measured.messageCount)
  if (!added.length) return measured.inputTokens
  const extra = estimateModelContextTokens(added, [], undefined, [], config, estimator)
    - estimateModelContextTokens([], [], undefined, [], config, estimator)
  return Math.min(Number.MAX_SAFE_INTEGER, measured.inputTokens + Math.max(0, extra))
}
