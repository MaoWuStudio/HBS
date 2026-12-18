// SPDX-License-Identifier: MPL-2.0
import { hashText } from './hash'
import { inferContextCacheGranularity } from './model-profile'
import { resolveReasoningCapability } from '../../runtime/reasoningRuntime'
import type {
  CacheAffinity,
  CacheProjection,
  CacheProjectionBlock,
  EnvelopePlan,
  EnvelopeRecentMessage,
  EnvelopeSyntheticProtocolMessage,
  ModelPromptProfile,
  PromptEnvelope,
  PromptEnvelopeSnapshot,
  PromptSegmentPlacement,
  ResolvedSegment,
} from './types'

const STABLE_CACHE_AFFINITIES = new Set<CacheAffinity>(['kernel', 'policy', 'persona'])

export interface CompilePromptEnvelopePlanOptions {
  previousProjection?: CacheProjection | null
}

export function isSystemPromptPlacement(placement: PromptSegmentPlacement): boolean {
  return placement === 'static-system' || placement === 'policy-system' || placement === 'policy-turn-overlay'
    || placement === 'persona-system' || placement === 'capability-contract' || placement === 'runtime-context'
    || placement === 'compaction-ledger'
}

export function compilePromptEnvelopePlan(
  segments: ResolvedSegment[],
  options: CompilePromptEnvelopePlanOptions = {},
): EnvelopePlan {
  const orderedSegments = [...segments].sort((left, right) => {
    if (left.priority === right.priority) {
      return left.id.localeCompare(right.id)
    }
    return left.priority - right.priority
  })
  const systemBlocks: EnvelopePlan['systemBlocks'] = []
  const syntheticProtocolMessages: EnvelopeSyntheticProtocolMessage[] = []
  const recentMessages: EnvelopeRecentMessage[] = []
  const userTurnTail: string[] = []
  const assistantPrefill: string[] = []
  const meta: EnvelopePlan['meta'] = {}

  for (const segment of orderedSegments) {
    const text = segment.body.text?.trim()
    if (text && isSystemPromptPlacement(segment.placement)) {
      systemBlocks.push({
        text,
        sourceSegments: [segment.id],
        cacheAffinity: segment.cacheAffinity,
        cacheBreakpoint: STABLE_CACHE_AFFINITIES.has(segment.cacheAffinity),
      })
    }

    if (segment.placement === 'synthetic-protocol') {
      for (const message of segment.body.messages ?? []) {
        if (message.role === 'system') {
          continue
        }
        syntheticProtocolMessages.push({
          role: message.role,
          content: message.content,
          sourceSegments: [segment.id],
          synthetic: message.synthetic === 'compaction-derived' ? 'compaction-derived' : 'host-protocol',
        })
      }
    }

    if (segment.placement === 'recent-transcript') {
      for (const message of segment.body.messages ?? []) {
        recentMessages.push({
          role: message.role,
          content: message.content,
        })
      }
    }

    if (segment.placement === 'user-turn-tail' && text) {
      userTurnTail.push(text)
    }
    if (segment.placement === 'assistant-prefill' && text) {
      assistantPrefill.push(text)
    }
    if (segment.body.meta) {
      Object.assign(meta, segment.body.meta)
    }
  }

  return {
    systemBlocks,
    syntheticProtocolMessages,
    recentMessages,
    userTurnTail: userTurnTail.join('\n\n'),
    ...(assistantPrefill.length ? { assistantPrefill: assistantPrefill.join('\n') } : {}),
    meta,
    cacheProjection: projectEnvelopeSystemBlockCacheProjection(systemBlocks, options.previousProjection),
  }
}

export function compileEnvelopeSystemPromptAppend(plan: Pick<EnvelopePlan, 'systemBlocks'>): string | undefined {
  const text = plan.systemBlocks
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n\n')
  return text || undefined
}

export function snapshotPromptEnvelope(envelope: PromptEnvelope): PromptEnvelopeSnapshot {
  const compiledSystemPrompt = compileEnvelopeSystemPromptAppend(envelope.plan) ?? ''
  return {
    version: envelope.version,
    requestId: envelope.requestId,
    sessionId: envelope.sessionId,
    modelProfile: envelope.modelProfile,
    resolvedSegments: envelope.resolvedSegments.map((segment) => ({
      id: segment.id,
      placement: segment.placement,
      source: segment.source,
      priority: segment.priority,
      contentHash: segment.contentHash,
      mutability: segment.mutability,
      cacheAffinity: segment.cacheAffinity,
      accessPolicy: segment.accessPolicy,
      ...(typeof segment.tokenBudgetHint === 'number' ? { tokenBudgetHint: segment.tokenBudgetHint } : {}),
      resolvedDependencyHashes: segment.resolvedDependencyHashes,
    })),
    plan: {
      systemBlocks: envelope.plan.systemBlocks.map((block) => ({
        sourceSegments: block.sourceSegments,
        cacheAffinity: block.cacheAffinity,
        hash: hashText(block.text),
        textLength: block.text.length,
        ...(block.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
      })),
      syntheticProtocolMessages: envelope.plan.syntheticProtocolMessages.length,
      recentMessages: envelope.plan.recentMessages.length,
      hasUserTurnTail: envelope.plan.userTurnTail.trim().length > 0,
      hasAssistantPrefill: Boolean(envelope.plan.assistantPrefill?.trim()),
      meta: envelope.plan.meta,
      cacheProjection: envelope.plan.cacheProjection,
    },
    compiledSystemPromptHash: hashText(compiledSystemPrompt),
  }
}

export function defaultModelPromptProfile(input: {
  provider?: string | null
  model?: string | null
  backendType?: string | null
} = {}): ModelPromptProfile {
  const provider = input.provider?.trim() || input.backendType?.trim() || 'unknown'
  const model = input.model?.trim() || 'unknown'
  const cliProvider = input.backendType === 'claude_code'
    || input.backendType === 'codex'
    || input.backendType === 'grok_build'
  const reasoningCapability = resolveReasoningCapability({
    backendType: input.backendType,
    provider,
    model,
  })
  const profile = {
    provider,
    model,
    reasoningMode: reasoningCapability.promptEnvelopeReasoningMode,
    toolMode: cliProvider ? 'cli-adapter' : 'native-tools',
    supportsSystemMessages: true,
    supportsAssistantPrefill: provider.toLowerCase().includes('anthropic')
      || provider.toLowerCase().includes('claude')
      || model.toLowerCase().includes('claude'),
  } satisfies ModelPromptProfile
  return {
    ...profile,
    contextCacheGranularity: inferContextCacheGranularity(profile),
  }
}

export function projectEnvelopeSystemBlockCacheProjection(
  systemBlocks: EnvelopePlan['systemBlocks'],
  previousProjection?: CacheProjection | null,
): CacheProjection {
  const blockHashes: CacheProjectionBlock[] = []
  let cumulativeHash = ''
  for (let index = 0; index < systemBlocks.length; index += 1) {
    const block = systemBlocks[index]!
    const hash = hashText(block.text)
    cumulativeHash = hashText(`${cumulativeHash}\n${hash}`)
    blockHashes.push({
      index,
      sourceSegments: block.sourceSegments,
      cacheAffinity: block.cacheAffinity,
      hash,
      cumulativeHash,
    })
  }

  const expectedStableThrough = computeExpectedStableThrough(blockHashes)
  const lastTurnDeltaBlocks = previousProjection
    ? blockHashes
        .filter((block) => previousProjection.blockHashes[block.index]?.hash !== block.hash)
        .map((block) => block.index)
    : []

  return {
    blockHashes,
    expectedStableThrough,
    lastTurnDeltaBlocks,
  }
}

function computeExpectedStableThrough(blocks: CacheProjectionBlock[]) {
  let stableThrough = -1
  for (const block of blocks) {
    if (!STABLE_CACHE_AFFINITIES.has(block.cacheAffinity)) {
      break
    }
    stableThrough = block.index
  }
  return stableThrough
}
