// SPDX-License-Identifier: MPL-2.0
import { hashText, stableJson } from './hash'
import {
  defaultPromptSegmentPriority,
  derivePromptSegmentAccessPolicy,
  derivePromptSegmentCacheAffinity,
  derivePromptSegmentMutability,
} from './placement'
import type {
  ModelCapabilityProbe,
  ResolvedDeps,
  ResolvedSegment,
  SegmentBody,
  SegmentSpec,
} from './types'

export interface ResolvePromptSegmentsOptions<TContext = unknown> {
  specs: Array<SegmentSpec<TContext>>
  context: TContext
  probe: ModelCapabilityProbe
}

export async function resolvePromptSegments<TContext = unknown>(
  options: ResolvePromptSegmentsOptions<TContext>,
): Promise<ResolvedSegment[]> {
  const activeSpecs = options.specs.filter((spec) => spec.enabledWhen?.(options.probe) ?? true)
  const byId = new Map<string, SegmentSpec<TContext>>()
  for (const spec of activeSpecs) {
    if (byId.has(spec.id)) {
      throw new Error(`Duplicate PromptEnvelope segment id: ${spec.id}`)
    }
    byId.set(spec.id, spec)
  }

  const resolved = new Map<string, ResolvedSegment>()
  const resolving = new Set<string>()

  const resolveOne = async (id: string): Promise<ResolvedSegment> => {
    const existing = resolved.get(id)
    if (existing) {
      return existing
    }
    if (resolving.has(id)) {
      throw new Error(`Circular PromptEnvelope segment dependency: ${[...resolving, id].join(' -> ')}`)
    }
    const spec = byId.get(id)
    if (!spec) {
      throw new Error(`Missing PromptEnvelope segment: ${id}`)
    }

    resolving.add(id)
    const deps: ResolvedDeps = {}
    const dependencyHashes: Record<string, string> = {}
    for (const dependency of spec.requires ?? []) {
      const dependencySpec = byId.get(dependency.id)
      if (!dependencySpec) {
        if (dependency.optional) {
          continue
        }
        throw new Error(`PromptEnvelope segment "${spec.id}" requires missing segment "${dependency.id}"`)
      }
      const dependencySegment = await resolveOne(dependencySpec.id)
      dependencyHashes[dependency.id] = dependencySegment.contentHash
      deps[dependency.id] = {
        segmentId: dependencySegment.id,
        contentHash: dependencySegment.contentHash,
        ...(dependency.consumes === 'content' || dependency.consumes === 'handles'
          ? { body: dependencySegment.body }
          : {}),
        ...(dependency.consumes === 'meta' && dependencySegment.body.meta
          ? { meta: dependencySegment.body.meta }
          : {}),
      }
    }

    const body = normalizeSegmentBody(await spec.resolve(options.context, deps))
    const segment: ResolvedSegment = {
      id: spec.id,
      placement: spec.placement,
      source: spec.source,
      priority: spec.priority ?? defaultPromptSegmentPriority(spec.placement),
      body,
      contentHash: hashSegmentBody(body),
      mutability: derivePromptSegmentMutability(spec.placement),
      cacheAffinity: derivePromptSegmentCacheAffinity(spec.placement),
      accessPolicy: derivePromptSegmentAccessPolicy(spec.placement, spec.accessPolicy),
      resolvedDependencyHashes: dependencyHashes,
      ...(typeof spec.tokenBudgetHint === 'number' ? { tokenBudgetHint: spec.tokenBudgetHint } : {}),
    }
    resolving.delete(id)
    resolved.set(id, segment)
    return segment
  }

  for (const spec of activeSpecs) {
    await resolveOne(spec.id)
  }

  return activeSpecs
    .map((spec) => resolved.get(spec.id))
    .filter((segment): segment is ResolvedSegment => Boolean(segment))
}

function normalizeSegmentBody(body: SegmentBody): SegmentBody {
  return {
    ...(typeof body.text === 'string' ? { text: body.text.trim() } : {}),
    ...(body.messages?.length
      ? {
          messages: body.messages
            .map((message) => ({
              ...message,
              content: message.content.trim(),
            }))
            .filter((message) => message.content.length > 0),
        }
      : {}),
    ...(body.meta && Object.keys(body.meta).length > 0 ? { meta: body.meta } : {}),
  }
}

function hashSegmentBody(body: SegmentBody) {
  return hashText(stableJson(body))
}
