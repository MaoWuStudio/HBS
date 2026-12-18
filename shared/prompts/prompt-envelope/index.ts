// SPDX-License-Identifier: MPL-2.0
import {
  compileEnvelopeSystemPromptAppend,
  compilePromptEnvelopePlan,
  defaultModelPromptProfile,
  snapshotPromptEnvelope,
  type CompilePromptEnvelopePlanOptions,
} from './compiler'
import { probeFromModelProfile } from './model-profile'
import { resolvePromptSegments } from './resolver'
import type {
  ModelCapabilityProbe,
  ModelPromptProfile,
  PromptEnvelope,
  PromptEnvelopeSnapshot,
  PromptSegmentAccessPolicy,
  PromptSegmentPlacement,
  ResolvedDeps,
  SegmentBody,
  SegmentSpec,
} from './types'

export type {
  CacheAffinity,
  CacheProjection,
  CacheProjectionBlock,
  EnvelopePlan,
  EnvelopeRecentMessage,
  EnvelopeSyntheticProtocolMessage,
  EnvelopeSystemBlock,
  ModelCapabilityProbe,
  ModelPromptProfile,
  PromptEnvelope,
  PromptEnvelopeSnapshot,
  PromptSegmentMutability,
  PromptSegmentPlacement,
  PromptSegmentAccessPolicy,
  PromptSegmentEditRequirement,
  PromptSegmentOverrideRequirement,
  PromptSegmentVisibility,
  PromptSegmentWorkspaceTrust,
  ResolvedDeps,
  ResolvedSegment,
  SegmentBody,
  SegmentDependency,
  SegmentProtocolMessage,
  SegmentSpec,
  CapabilityContractDelta,
  CapabilityContractSegment,
  CapabilityDigest,
  CapabilityDigestDomain,
  CapabilityDigestProjectionInput,
  CapabilityDomainId,
  CapabilityRiskClass,
  CapabilitySchemaSource,
} from './types'

export {
  compileEnvelopeSystemPromptAppend,
  compilePromptEnvelopePlan,
  defaultModelPromptProfile,
  snapshotPromptEnvelope,
} from './compiler'
export { derivePromptSegmentAccessPolicy } from './placement'
export { hashText } from './hash'
export {
  formatCapabilityContractSegment,
  projectCapabilityContractSegment,
  projectCapabilityDigest,
} from './capability-projection'
export {
  inferContextCacheGranularity,
  probeFromModelProfile,
} from './model-profile'
export {
  createPromptSegmentRegistry,
  type PromptSegmentRegistry,
  type PromptSegmentRegistryFilter,
} from './registry'
export { resolvePromptSegments } from './resolver'

export interface AssemblePromptEnvelopeOptions<TContext = unknown> extends CompilePromptEnvelopePlanOptions {
  requestId: string
  sessionId: string
  specs: Array<SegmentSpec<TContext>>
  context: TContext
  modelProfile?: ModelPromptProfile
  probe?: ModelCapabilityProbe
}

export async function assemblePromptEnvelope<TContext = unknown>(
  options: AssemblePromptEnvelopeOptions<TContext>,
): Promise<PromptEnvelope> {
  const modelProfile = options.modelProfile ?? defaultModelPromptProfile()
  const probe = options.probe ?? probeFromModelProfile(modelProfile)
  const resolvedSegments = await resolvePromptSegments({
    specs: options.specs,
    context: options.context,
    probe,
  })
  const plan = compilePromptEnvelopePlan(resolvedSegments, {
    previousProjection: options.previousProjection,
  })

  return {
    version: 1,
    requestId: options.requestId,
    sessionId: options.sessionId,
    modelProfile,
    specs: options.specs,
    resolvedSegments,
    plan,
  }
}

export function createTextSegmentSpec<TContext = unknown>(input: {
  id: string
  placement: PromptSegmentPlacement
  source: string
  text?: string | null
  priority?: number
  accessPolicy?: Partial<PromptSegmentAccessPolicy>
  tokenBudgetHint?: number
  enabledWhen?: (probe: ModelCapabilityProbe) => boolean
  requires?: SegmentSpec<TContext>['requires']
}): SegmentSpec<TContext> {
  return {
    id: input.id,
    placement: input.placement,
    source: input.source,
    ...(typeof input.priority === 'number' ? { priority: input.priority } : {}),
    ...(input.accessPolicy ? { accessPolicy: input.accessPolicy } : {}),
    ...(typeof input.tokenBudgetHint === 'number' ? { tokenBudgetHint: input.tokenBudgetHint } : {}),
    ...(input.enabledWhen ? { enabledWhen: input.enabledWhen } : {}),
    ...(input.requires ? { requires: input.requires } : {}),
    resolve: () => ({ text: input.text?.trim() ?? '' }),
  }
}

export function createResolvedTextSegmentSpec<TContext = unknown>(input: {
  id: string
  placement: PromptSegmentPlacement
  source: string
  priority?: number
  accessPolicy?: Partial<PromptSegmentAccessPolicy>
  tokenBudgetHint?: number
  enabledWhen?: (probe: ModelCapabilityProbe) => boolean
  requires?: SegmentSpec<TContext>['requires']
  resolve: (ctx: TContext, deps: ResolvedDeps) => string | null | undefined | Promise<string | null | undefined>
}): SegmentSpec<TContext> {
  return {
    id: input.id,
    placement: input.placement,
    source: input.source,
    ...(typeof input.priority === 'number' ? { priority: input.priority } : {}),
    ...(input.accessPolicy ? { accessPolicy: input.accessPolicy } : {}),
    ...(typeof input.tokenBudgetHint === 'number' ? { tokenBudgetHint: input.tokenBudgetHint } : {}),
    ...(input.enabledWhen ? { enabledWhen: input.enabledWhen } : {}),
    ...(input.requires ? { requires: input.requires } : {}),
    resolve: async (ctx, deps) => ({ text: (await input.resolve(ctx, deps))?.trim() ?? '' }),
  }
}

export function createBodySegmentSpec<TContext = unknown>(input: {
  id: string
  placement: PromptSegmentPlacement
  source: string
  priority?: number
  accessPolicy?: Partial<PromptSegmentAccessPolicy>
  tokenBudgetHint?: number
  enabledWhen?: (probe: ModelCapabilityProbe) => boolean
  requires?: SegmentSpec<TContext>['requires']
  resolve: (ctx: TContext, deps: ResolvedDeps) => SegmentBody | Promise<SegmentBody>
}): SegmentSpec<TContext> {
  return {
    id: input.id,
    placement: input.placement,
    source: input.source,
    ...(typeof input.priority === 'number' ? { priority: input.priority } : {}),
    ...(input.accessPolicy ? { accessPolicy: input.accessPolicy } : {}),
    ...(typeof input.tokenBudgetHint === 'number' ? { tokenBudgetHint: input.tokenBudgetHint } : {}),
    ...(input.enabledWhen ? { enabledWhen: input.enabledWhen } : {}),
    ...(input.requires ? { requires: input.requires } : {}),
    resolve: input.resolve,
  }
}

export interface SnapshotSystemPromptAppendEnvelopeOptions {
  requestId: string
  sessionId: string
  blocks: Array<{
    id: string
    source: string
    placement: PromptSegmentPlacement
    text?: string | null
    priority?: number
  }>
  modelProfile?: ModelPromptProfile
  probe?: ModelCapabilityProbe
  previousProjection?: CompilePromptEnvelopePlanOptions['previousProjection']
}

export async function snapshotSystemPromptAppendEnvelope(
  options: SnapshotSystemPromptAppendEnvelopeOptions,
): Promise<{
  envelope: PromptEnvelope
  snapshot: PromptEnvelopeSnapshot
}> {
  const specs = options.blocks.map((block) => createTextSegmentSpec({
    id: block.id,
    source: block.source,
    placement: block.placement,
    text: block.text,
    ...(typeof block.priority === 'number' ? { priority: block.priority } : {}),
  }))
  const envelope = await assemblePromptEnvelope({
    requestId: options.requestId,
    sessionId: options.sessionId,
    specs,
    context: {},
    previousProjection: options.previousProjection,
    ...(options.modelProfile ? { modelProfile: options.modelProfile } : {}),
    ...(options.probe ? { probe: options.probe } : {}),
  })
  return {
    envelope,
    snapshot: snapshotPromptEnvelope(envelope),
  }
}
