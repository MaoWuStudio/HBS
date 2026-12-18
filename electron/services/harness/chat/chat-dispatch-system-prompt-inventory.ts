// SPDX-License-Identifier: MPL-2.0
import type { ModelTuningOverlay } from '@shared/prompts/modelTuning'
import type { EffectivePromptSegment, PromptSegmentContent } from '@shared/runtime/runtimeContextLedgerContract'
import { resolveTextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { projectPromptSegment, projectSystemPromptBlock } from './effective-prompt-segments'
import type {
  CacheProjection,
  CacheAffinity,
  EnvelopePlan,
  ModelPromptProfile,
  PromptEnvelope,
  PromptEnvelopeSnapshot,
  PromptSegmentMutability,
  PromptSegmentPlacement,
  ResolvedSegment,
  SegmentSpec,
} from '@shared/prompts/prompt-envelope'
import { hashText, stableJson } from '@shared/prompts/prompt-envelope/hash'
import {
  compileEnvelopeSystemPromptAppend,
  compilePromptEnvelopePlan,
  isSystemPromptPlacement,
  snapshotPromptEnvelope,
} from '@shared/prompts/prompt-envelope/compiler'
import {
  derivePromptSegmentAccessPolicy,
  derivePromptSegmentCacheAffinity,
  derivePromptSegmentMutability,
} from '@shared/prompts/prompt-envelope/placement'
import { projectProviderPromptPayload, type ProviderPromptPayload } from '../../providers/protocol/provider-prompt-payload'

export const CHAT_DISPATCH_SYSTEM_PROMPT_MIRROR_SCHEMA_VERSION = '2026-06-21.chat-dispatch-system-prompt-mirror.v0' as const
export const CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAY_MIRROR_SCHEMA_VERSION = '2026-06-22.chat-dispatch-provider-message-overlay-mirror.v0' as const
const STABLE_PROMPT_CACHE_AFFINITIES = new Set<CacheAffinity>(['kernel', 'policy', 'persona'])

export type ChatDispatchSystemPromptCacheProjection = 'placement-default'
export type ChatDispatchProviderMessageOverlayCacheProjection = 'turn-gated-overlay'

interface ChatDispatchSystemPromptBlockDescriptor {
  id: string
  source: string
  placement: PromptSegmentPlacement
  cacheProjection: ChatDispatchSystemPromptCacheProjection
  modelVisible: true
}

interface ChatDispatchProviderMessageOverlayDescriptor {
  id: string
  source: string
  role: 'system'
  providerPayload: 'messages'
  placement: PromptSegmentPlacement
  cacheProjection: ChatDispatchProviderMessageOverlayCacheProjection
  effectiveMutability: 'turn'
  effectiveCacheAffinity: 'tail'
  stableCacheEligible: false
  modelVisible: true
}

export const CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS = [
  {
    id: 'narration-guidance',
    source: 'buildNarrationGuidance',
    placement: 'policy-system',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'agent-preset',
    source: 'buildAgentPresetSystemPrompt',
    placement: 'persona-system',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'model-tuning',
    source: 'resolveModelTuning',
    placement: 'persona-system',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'project-memory-guidance',
    source: 'PROJECT_MEMORY_GUIDANCE',
    placement: 'policy-system',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'skills-catalog',
    source: 'defaultSkillCatalog',
    placement: 'capability-contract',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'tool-action-surface',
    source: 'buildToolActionSurfaceSummary',
    placement: 'capability-contract',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'context-scope',
    source: 'RUNTIME_CONTEXT_HYDRATION_AUTHORITY_INSTRUCTION',
    placement: 'runtime-context',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'continuation',
    source: 'buildContinuationSystemPrompt',
    placement: 'user-turn-tail',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'gen-ui-turn-context',
    source: 'buildGenUiTurnTailContext',
    placement: 'user-turn-tail',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'workspace-reference-update',
    source: 'planWorkspaceContextSegment',
    placement: 'user-turn-tail',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'explicit-skill',
    source: 'compileExplicitChatSkill',
    placement: 'user-turn-tail',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
  {
    id: 'runtime-permissions',
    source: 'projectChatDispatchPermissionPrompt',
    placement: 'runtime-context',
    cacheProjection: 'placement-default',
    modelVisible: true,
  },
] as const satisfies readonly ChatDispatchSystemPromptBlockDescriptor[]

export const CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAYS = [
  {
    id: 'runtime-task-notification',
    source: 'formatRuntimeTaskNotificationsForSystemPrompt',
    role: 'system',
    providerPayload: 'messages',
    placement: 'runtime-context',
    cacheProjection: 'turn-gated-overlay',
    effectiveMutability: 'turn',
    effectiveCacheAffinity: 'tail',
    stableCacheEligible: false,
    modelVisible: true,
  },
  {
    id: 'runtime-turn-checkpoint-recovery',
    source: 'formatRuntimeTurnCheckpointRecoveryPrompt',
    role: 'system',
    providerPayload: 'messages',
    placement: 'compaction-ledger',
    cacheProjection: 'turn-gated-overlay',
    effectiveMutability: 'turn',
    effectiveCacheAffinity: 'tail',
    stableCacheEligible: false,
    modelVisible: true,
  },
  {
    id: 'runtime-context-hydration',
    source: 'formatRuntimeContextHydrationBlock',
    role: 'system',
    providerPayload: 'messages',
    placement: 'runtime-context',
    cacheProjection: 'turn-gated-overlay',
    effectiveMutability: 'turn',
    effectiveCacheAffinity: 'tail',
    stableCacheEligible: false,
    modelVisible: true,
  },
] as const satisfies readonly ChatDispatchProviderMessageOverlayDescriptor[]

export type ChatDispatchSystemPromptBlockId = typeof CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS[number]['id']
export type ChatDispatchProviderMessageOverlayId = typeof CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAYS[number]['id']

export type ChatDispatchSystemPromptParts = Partial<Record<
  ChatDispatchSystemPromptBlockId,
  string | null | undefined
>>

export type ChatDispatchProviderMessageOverlayParts = Partial<Record<
  ChatDispatchProviderMessageOverlayId,
  string | null | undefined
>>

/** A live fork may reuse the sampled system blocks. User-turn overlays belong only to the invoking user. */
export function projectForkSystemPromptParts(parts: ChatDispatchSystemPromptParts): ChatDispatchSystemPromptParts {
  return Object.fromEntries(CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS.filter(block => isSystemPromptPlacement(block.placement))
    .map(block => [block.id, parts[block.id]]))
}

export interface ChatDispatchProviderMessageOverlayMessage {
  role: 'system'
  content: string
}

export interface ChatDispatchSystemPromptMirrorBlock {
  id: ChatDispatchSystemPromptBlockId
  source: string
  placement: PromptSegmentPlacement
  cacheProjection: ChatDispatchSystemPromptCacheProjection
  mutability: PromptSegmentMutability
  cacheAffinity: CacheAffinity
  effectiveMutability: PromptSegmentMutability
  effectiveCacheAffinity: CacheAffinity
  stableCacheEligible: boolean
  modelVisible: true
  present: boolean
  textLength?: number
  contentHash?: string
}

export interface ChatDispatchProviderMessageOverlayMirrorBlock {
  id: ChatDispatchProviderMessageOverlayId
  source: string
  role: 'system'
  providerPayload: 'messages'
  placement: PromptSegmentPlacement
  cacheProjection: ChatDispatchProviderMessageOverlayCacheProjection
  effectiveMutability: 'turn'
  effectiveCacheAffinity: 'tail'
  stableCacheEligible: false
  modelVisible: true
  present: boolean
  textLength?: number
  contentHash?: string
}

export interface ChatDispatchProviderMessageOverlayMirrorSnapshot {
  schemaVersion: typeof CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAY_MIRROR_SCHEMA_VERSION
  source: 'chat-dispatch-provider-message-overlays'
  blocks: ChatDispatchProviderMessageOverlayMirrorBlock[]
}

interface ChatDispatchSystemPromptEnvelopeBlock {
  id: ChatDispatchSystemPromptBlockId
  source: string
  placement: PromptSegmentPlacement
  cacheProjection: ChatDispatchSystemPromptCacheProjection
  mutability: PromptSegmentMutability
  cacheAffinity: CacheAffinity
  effectiveMutability: PromptSegmentMutability
  effectiveCacheAffinity: CacheAffinity
  stableCacheEligible: boolean
  modelVisible: true
  text: string
  textLength: number
  contentHash: string
}

export interface ChatDispatchSystemPromptMirrorSnapshot {
  schemaVersion: typeof CHAT_DISPATCH_SYSTEM_PROMPT_MIRROR_SCHEMA_VERSION
  source: 'chat-dispatch-system-prompt'
  blocks: ChatDispatchSystemPromptMirrorBlock[]
  providerMessageOverlays?: ChatDispatchProviderMessageOverlayMirrorSnapshot
  cacheProjection: CacheProjection
  promptEnvelopeSnapshot?: PromptEnvelopeSnapshot
  compiledSystemPromptHash: string
  compiledSystemPromptLength: number
}

export interface ChatDispatchSystemPromptEnvelope {
  effectivePromptSegments: EffectivePromptSegment[]
  source: 'chat-dispatch-system-prompt'
  /** Text-free diagnostic snapshot for VCR/readback; adapters must not serialize it into model messages. */
  promptEnvelopeSnapshot?: PromptEnvelopeSnapshot
  /** Model-visible provider payload text. Use mirrorSnapshot/promptEnvelopeSnapshot for diagnostics instead. */
  systemPrompt: string
  /** Cache boundary from the compiled stable blocks, separate from diagnostic snapshots. */
  systemPromptCachePrefixLength: number
  /** Turn-tail text that must be merged into the current user modelContent, not the cacheable system prefix. */
  userTurnTail?: string
  /** Text-free turn-local mirror that proves the compiled provider payload matches the descriptor order. */
  mirrorSnapshot: ChatDispatchSystemPromptMirrorSnapshot
}

export interface ChatDispatchProviderPromptPayload extends ProviderPromptPayload {
  systemPrompt: string
}

export interface ChatDispatchSystemPromptEnvelopeOptions {
  personaSections?: PromptSegmentContent[]
  modelTuning?: ModelTuningOverlay
  previousProjection?: CacheProjection | null
  providerMessageOverlays?: ChatDispatchProviderMessageOverlayParts | null
  requestId?: string | null
  sessionId?: string | null
  modelProfile?: ModelPromptProfile | null
}

export interface ChatDispatchSystemPromptMirrorCompletenessInput {
  systemPrompt: string
  snapshot?: ChatDispatchSystemPromptMirrorSnapshot | null
}

export interface ChatDispatchProviderMessageOverlayMirrorCompletenessInput {
  messages: readonly ChatDispatchProviderMessageOverlayMessage[]
  snapshot?: ChatDispatchProviderMessageOverlayMirrorSnapshot | null
}

function isRenderablePromptBlock(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.length > 0
}

function deriveChatDispatchSystemPromptEffectiveCache(block: ChatDispatchSystemPromptBlockDescriptor) {
  const mutability = derivePromptSegmentMutability(block.placement)
  const cacheAffinity = derivePromptSegmentCacheAffinity(block.placement)
  return {
    mutability,
    cacheAffinity,
    effectiveMutability: mutability,
    effectiveCacheAffinity: cacheAffinity,
    stableCacheEligible: STABLE_PROMPT_CACHE_AFFINITIES.has(cacheAffinity),
  }
}

export function buildChatDispatchSystemPromptParts(
  input: ChatDispatchSystemPromptParts,
  disabledIds: readonly string[] = [],
): ChatDispatchSystemPromptParts {
  return Object.fromEntries(
    CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS.map((block) => [block.id, disabledIds.includes(block.id) ? undefined : input[block.id]]),
  ) as ChatDispatchSystemPromptParts
}

export function buildChatDispatchProviderMessageOverlayMessages(
  parts: ChatDispatchProviderMessageOverlayParts,
): ChatDispatchProviderMessageOverlayMessage[] {
  return CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAYS.flatMap((overlay) => {
    const content = parts[overlay.id]
    if (!isRenderablePromptBlock(content)) {
      return []
    }
    return [{
      role: overlay.role,
      content,
    }]
  })
}

export function buildChatDispatchProviderMessageOverlayUserModelContent(
  parts: ChatDispatchProviderMessageOverlayParts,
  userContent: string,
): string {
  const overlayContents = buildChatDispatchProviderMessageOverlayMessages(parts)
    .map((message) => message.content)
    .filter(isRenderablePromptBlock)
  if (overlayContents.length === 0) {
    return userContent
  }
  return [
    ...overlayContents,
    userContent,
  ].join('\n\n')
}

export function buildChatDispatchUserTurnTailModelContent(
  userTurnTail: string | null | undefined,
  userContent: string,
): string {
  if (!isRenderablePromptBlock(userTurnTail)) {
    return userContent
  }
  return [
    userContent,
    userTurnTail,
  ].join('\n\n')
}

export function buildChatDispatchProviderMessageOverlayMirrorSnapshot(
  parts: ChatDispatchProviderMessageOverlayParts,
): ChatDispatchProviderMessageOverlayMirrorSnapshot {
  return {
    schemaVersion: CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAY_MIRROR_SCHEMA_VERSION,
    source: 'chat-dispatch-provider-message-overlays',
    blocks: CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAYS.map((overlay) => {
      const content = parts[overlay.id]
      const present = isRenderablePromptBlock(content)
      return {
        id: overlay.id,
        source: overlay.source,
        role: overlay.role,
        providerPayload: overlay.providerPayload,
        placement: overlay.placement,
        cacheProjection: overlay.cacheProjection,
        effectiveMutability: overlay.effectiveMutability,
        effectiveCacheAffinity: overlay.effectiveCacheAffinity,
        stableCacheEligible: overlay.stableCacheEligible,
        modelVisible: overlay.modelVisible,
        present,
        ...(present
          ? {
              textLength: content.length,
              contentHash: hashText(content),
            }
          : {}),
      }
    }),
  }
}

function buildChatDispatchSystemPromptEnvelopeBlocks(
  parts: ChatDispatchSystemPromptParts,
): ChatDispatchSystemPromptEnvelopeBlock[] {
  return CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS
    .flatMap((block) => {
      const text = parts[block.id]?.trim()
      if (!isRenderablePromptBlock(text)) {
        return []
      }
      const cacheProjection = deriveChatDispatchSystemPromptEffectiveCache(block)
      return [{
        id: block.id,
        source: block.source,
        placement: block.placement,
        cacheProjection: block.cacheProjection,
        mutability: cacheProjection.mutability,
        cacheAffinity: cacheProjection.cacheAffinity,
        effectiveMutability: cacheProjection.effectiveMutability,
        effectiveCacheAffinity: cacheProjection.effectiveCacheAffinity,
        stableCacheEligible: cacheProjection.stableCacheEligible,
        modelVisible: block.modelVisible,
        text,
        textLength: text.length,
        contentHash: hashText(text),
      }]
    })
}

function buildChatDispatchPromptResolvedSegments(
  blocks: readonly ChatDispatchSystemPromptEnvelopeBlock[],
): ResolvedSegment[] {
  return blocks.map((block, index) => {
    const body = { text: block.text }
    return {
      id: block.id,
      placement: block.placement,
      source: block.source,
      priority: index,
      body,
      contentHash: hashText(stableJson(body)),
      mutability: block.mutability,
      cacheAffinity: block.cacheAffinity,
      accessPolicy: derivePromptSegmentAccessPolicy(block.placement),
      resolvedDependencyHashes: {},
    }
  })
}

function buildChatDispatchPromptSegmentSpecs(
  blocks: readonly ChatDispatchSystemPromptEnvelopeBlock[],
): Array<SegmentSpec<Record<string, never>>> {
  return blocks.map((block, index) => ({
    id: block.id,
    placement: block.placement,
    source: block.source,
    priority: index,
    resolve: () => ({ text: block.text }),
  }))
}

function buildChatDispatchPromptEnvelopePlan(
  resolvedSegments: readonly ResolvedSegment[],
  previousProjection?: CacheProjection | null,
): EnvelopePlan {
  const plan = compilePromptEnvelopePlan([...resolvedSegments], {
    previousProjection,
  })
  return {
    ...plan,
    meta: {
      ...plan.meta,
      source: 'chat-dispatch-system-prompt',
      providerPayloadRole: 'systemPrompt',
    },
  }
}

function normalizeEnvelopeMetadataId(value: string | null | undefined): string | undefined {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized || undefined
}

function buildChatDispatchPromptEnvelopeRequest(input: {
  requestId?: string | null
  sessionId?: string | null
  modelProfile?: ModelPromptProfile | null
  blocks: readonly ChatDispatchSystemPromptEnvelopeBlock[]
  resolvedSegments: ResolvedSegment[]
  plan: EnvelopePlan
}): PromptEnvelope | undefined {
  const requestId = normalizeEnvelopeMetadataId(input.requestId)
  const sessionId = normalizeEnvelopeMetadataId(input.sessionId)
  if (!requestId || !sessionId || !input.modelProfile) {
    return undefined
  }
  return {
    version: 1,
    requestId,
    sessionId,
    modelProfile: input.modelProfile,
    specs: buildChatDispatchPromptSegmentSpecs(input.blocks),
    resolvedSegments: input.resolvedSegments,
    plan: input.plan,
  }
}

export function buildChatDispatchSystemPromptEnvelope(
  parts: ChatDispatchSystemPromptParts,
  options: ChatDispatchSystemPromptEnvelopeOptions = {},
): ChatDispatchSystemPromptEnvelope {
  const envelopeBlocks = buildChatDispatchSystemPromptEnvelopeBlocks(parts)
  const envelopeBlockById = new Map(envelopeBlocks.map((block) => [block.id, block]))
  const resolvedSegments = buildChatDispatchPromptResolvedSegments(envelopeBlocks)
  const plan = buildChatDispatchPromptEnvelopePlan(resolvedSegments, options.previousProjection)
  const promptEnvelope = buildChatDispatchPromptEnvelopeRequest({
    requestId: options.requestId,
    sessionId: options.sessionId,
    modelProfile: options.modelProfile,
    blocks: envelopeBlocks,
    resolvedSegments,
    plan,
  })
  const promptEnvelopeSnapshot = promptEnvelope ? snapshotPromptEnvelope(promptEnvelope) : undefined
  const systemPrompt = compileEnvelopeSystemPromptAppend(plan) ?? ''
  const family = resolveTextTokenFamily(options.modelProfile?.model)
  const readBlock = (block: ChatDispatchSystemPromptEnvelopeBlock) =>
    projectSystemPromptBlock(block, family, options.personaSections, options.modelTuning)
  const overlayTitles: Record<ChatDispatchProviderMessageOverlayId, string> = {
    'runtime-task-notification': '任务通知', 'runtime-turn-checkpoint-recovery': '回合恢复', 'runtime-context-hydration': '本轮上下文状态',
  }
  const effectivePromptSegments = [
    ...envelopeBlocks.filter(block => isSystemPromptPlacement(block.placement)).flatMap(readBlock),
    ...CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAYS.flatMap(({ id, source }) => {
      const content = options.providerMessageOverlays?.[id]
      return content ? [projectPromptSegment({ id, title: overlayTitles[id], category: 'host-policy', source, content }, 'user-turn-tail', family)] : []
    }),
    ...envelopeBlocks.filter(block => !isSystemPromptPlacement(block.placement)).flatMap(readBlock),
  ]
  const systemPromptCachePrefixLength = plan.systemBlocks
    .slice(0, plan.cacheProjection.expectedStableThrough + 1)
    .map(block => block.text)
    .join('\n\n').length
  const providerMessageOverlays = options.providerMessageOverlays
    ? buildChatDispatchProviderMessageOverlayMirrorSnapshot(options.providerMessageOverlays)
    : undefined
  return {
    source: 'chat-dispatch-system-prompt',
    ...(promptEnvelopeSnapshot ? { promptEnvelopeSnapshot } : {}),
    systemPrompt,
    systemPromptCachePrefixLength,
    effectivePromptSegments,
    ...(plan.userTurnTail ? { userTurnTail: plan.userTurnTail } : {}),
    mirrorSnapshot: {
      schemaVersion: CHAT_DISPATCH_SYSTEM_PROMPT_MIRROR_SCHEMA_VERSION,
      source: 'chat-dispatch-system-prompt',
      blocks: CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS.map((block) => {
        const envelopeBlock = envelopeBlockById.get(block.id)
        const cacheProjection = deriveChatDispatchSystemPromptEffectiveCache(block)
        return {
          id: block.id,
          source: block.source,
          placement: block.placement,
          cacheProjection: block.cacheProjection,
          mutability: cacheProjection.mutability,
          cacheAffinity: cacheProjection.cacheAffinity,
          effectiveMutability: cacheProjection.effectiveMutability,
          effectiveCacheAffinity: cacheProjection.effectiveCacheAffinity,
          stableCacheEligible: cacheProjection.stableCacheEligible,
          modelVisible: block.modelVisible,
          present: Boolean(envelopeBlock),
          ...(envelopeBlock
            ? {
                textLength: envelopeBlock.textLength,
                contentHash: envelopeBlock.contentHash,
              }
            : {}),
        }
      }),
      ...(providerMessageOverlays ? { providerMessageOverlays } : {}),
      cacheProjection: plan.cacheProjection,
      ...(promptEnvelopeSnapshot ? { promptEnvelopeSnapshot } : {}),
      compiledSystemPromptHash: hashText(systemPrompt),
      compiledSystemPromptLength: systemPrompt.length,
    },
  }
}

export function projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload(
  envelope: ChatDispatchSystemPromptEnvelope,
): ChatDispatchProviderPromptPayload {
  return projectProviderPromptPayload(envelope)
}

export function isChatDispatchSystemPromptMirrorCompleteForSystemPrompt(
  input: ChatDispatchSystemPromptMirrorCompletenessInput,
): boolean {
  const { snapshot, systemPrompt } = input
  if (!snapshot || snapshot.schemaVersion !== CHAT_DISPATCH_SYSTEM_PROMPT_MIRROR_SCHEMA_VERSION) {
    return false
  }
  if (
    snapshot.source !== 'chat-dispatch-system-prompt'
    || snapshot.compiledSystemPromptHash !== hashText(systemPrompt)
    || snapshot.compiledSystemPromptLength !== systemPrompt.length
  ) {
    return false
  }
  if (snapshot.blocks.length !== CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS.length) {
    return false
  }
  const blocksComplete = CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS.every((block, index) => {
    const mirrored = snapshot.blocks[index]
    const cacheProjection = deriveChatDispatchSystemPromptEffectiveCache(block)
    return mirrored?.id === block.id
      && mirrored.source === block.source
      && mirrored.placement === block.placement
      && mirrored.cacheProjection === block.cacheProjection
      && mirrored.mutability === cacheProjection.mutability
      && mirrored.cacheAffinity === cacheProjection.cacheAffinity
      && mirrored.effectiveMutability === cacheProjection.effectiveMutability
      && mirrored.effectiveCacheAffinity === cacheProjection.effectiveCacheAffinity
      && mirrored.stableCacheEligible === cacheProjection.stableCacheEligible
      && mirrored.modelVisible === block.modelVisible
  })
  if (!blocksComplete) {
    return false
  }

  const presentBlocks = snapshot.blocks.filter((block) => block.present && isSystemPromptPlacement(block.placement))
  const projection = snapshot.cacheProjection
  if (!projection || projection.blockHashes.length !== presentBlocks.length) {
    return false
  }
  if (
    !Number.isInteger(projection.expectedStableThrough)
    || projection.expectedStableThrough < -1
    || projection.expectedStableThrough >= projection.blockHashes.length
  ) {
    return false
  }
  if (!projection.lastTurnDeltaBlocks.every((index) => (
    Number.isInteger(index) && index >= 0 && index < projection.blockHashes.length
  ))) {
    return false
  }
  return projection.blockHashes.every((blockHash, index) => {
    const mirrored = presentBlocks[index]
    return blockHash.index === index
      && blockHash.sourceSegments.length === 1
      && blockHash.sourceSegments[0] === mirrored?.id
      && blockHash.cacheAffinity === mirrored.effectiveCacheAffinity
      && blockHash.hash === mirrored.contentHash
      && typeof blockHash.cumulativeHash === 'string'
      && blockHash.cumulativeHash.length > 0
  })
}

export function isChatDispatchProviderMessageOverlayMirrorCompleteForMessages(
  input: ChatDispatchProviderMessageOverlayMirrorCompletenessInput,
): boolean {
  const { messages, snapshot } = input
  if (
    !snapshot
    || snapshot.schemaVersion !== CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAY_MIRROR_SCHEMA_VERSION
    || snapshot.source !== 'chat-dispatch-provider-message-overlays'
    || snapshot.blocks.length !== CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAYS.length
  ) {
    return false
  }
  const blocksComplete = CHAT_DISPATCH_PROVIDER_MESSAGE_OVERLAYS.every((overlay, index) => {
    const mirrored = snapshot.blocks[index]
    return mirrored?.id === overlay.id
      && mirrored.source === overlay.source
      && mirrored.role === overlay.role
      && mirrored.providerPayload === overlay.providerPayload
      && mirrored.placement === overlay.placement
      && mirrored.cacheProjection === overlay.cacheProjection
      && mirrored.effectiveMutability === overlay.effectiveMutability
      && mirrored.effectiveCacheAffinity === overlay.effectiveCacheAffinity
      && mirrored.stableCacheEligible === overlay.stableCacheEligible
      && mirrored.modelVisible === overlay.modelVisible
  })
  if (!blocksComplete) {
    return false
  }

  const presentBlocks = snapshot.blocks.filter((block) => block.present)
  if (messages.length !== presentBlocks.length) {
    return false
  }
  return presentBlocks.every((block, index) => {
    const message = messages[index]
    return message?.role === block.role
      && block.textLength === message.content.length
      && block.contentHash === hashText(message.content)
  })
}
