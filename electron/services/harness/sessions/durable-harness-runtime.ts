// SPDX-License-Identifier: MPL-2.0
import type { ActivityTurn, PrepareActivity } from './conversation-activity'
import { withCompactionSource } from '../compaction/compaction-source'
import type { SessionRegexRuntime } from '../regex/session-regex-runtime'
import { HBS_DURABLE_SAMPLING_RETRY_POLICY } from '../model-adapters/sampling-retry-policy'
import { projectRecentTurnWindow, recentTurnWindowStart } from './session-message-window'
import { buildHbsUserTurnAttachmentManifest } from '../../persistence/database/hbs-user-file-attachments'
import {
  createHarnessCore,
  createModelHarnessCompactor,
  decodeHarnessMessage,
  isJsonObject,
  snapshotHarnessReasoningOptions,
  type HarnessContextCheckpoint,
  type HarnessExternalContext,
  type HarnessHostedToolDescriptor,
  type HarnessInputTokenEstimator,
  type HarnessModel,
  type HarnessReasoningOptions,
  type HarnessSessionSnapshot,
  type HarnessToolResolver,
  type HarnessTurnInput,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE } from '@shared/runtime/context/runtimePromptImage'
import type { RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'

import type { ChatMessage } from '../../ai/types'
import { createWorkbenchYieldPoint } from '../../session-operations/yield-to-workbench'
import { getDb } from '../../persistence/database/app-database'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { resolveSessionCacheAffinityId } from '../agents/agent-task-session'
import {
  type HarnessCoreRuntimeBinding,
} from '../model-adapters/harness-model-adapter'
import {
  preflightHbsHarnessContentImageProjection,
  projectHbsChatMessageToHarnessContent,
} from '../model-adapters/harness-message-codec'

import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'
import { emitNativeRuntimeObservation } from '../../providers/diagnostics/native-runtime-observer'
import { randomUUID } from 'node:crypto'

function observedModel(model: HarnessModel, purpose: 'answer' | 'compaction', activity: () => ActivityTurn | undefined): HarnessModel {
  return {
    get capabilities() { return model.capabilities },
    ...(model.releaseTurn ? { releaseTurn: model.releaseTurn.bind(model) } : {}),
    async *stream(request) {
      const requestKey = randomUUID()
      const active = activity()
      const reply = purpose === 'answer' && active?.localReply?.()
      if (reply) {
        request.signal.throwIfAborted()
        yield { type:'text_delta', delta:reply }
        yield { type:'done', finishReason:'stop' }
        return
      }
      const guard = active?.assertCurrent
      guard?.(request,purpose)
      let usage: ReturnType<ActivityTurn['observe']> | undefined
      try { usage = activity()?.observe(request, purpose) }
      catch (error) { console.warn('[Activity] Request observation unavailable', error) }
      const { signal: _signal, steering: _steering, ...payload } = request
      emitNativeRuntimeObservation(request.sessionId, { kind: 'model_request', requestKey, purpose, request: payload })
      const yieldPoint = createWorkbenchYieldPoint()
      let status: 'completed' | 'failed' | 'interrupted' = 'interrupted'
      try {
        for await (const event of model.stream(request)) {
          if (event.type === 'done') status = event.outcome || event.nextAction === 'incomplete' ? 'interrupted' : 'completed'
          if (event.type === 'error') status = 'failed'
          guard?.()
          if (event.type === 'usage' && usage) {
            try { usage(event.usage, event.final) }
            catch (error) { console.warn('[Activity] Usage observation unavailable', error) }
          }
          if (event.type === 'usage') emitNativeRuntimeObservation(request.sessionId, {
            kind: 'model_usage', requestKey, purpose, usage: event.usage, final: event.final,
          })
          if (event.type === 'provider_continuation') emitNativeRuntimeObservation(request.sessionId, {
            kind: 'provider_continuation', requestKey, purpose, continuation: event.continuation,
          })
          yield event
          // Core can drain the producer independently of the Renderer projection.
          const pending = yieldPoint()
          if (pending) await pending
        }
      } catch (error) {
        status = request.signal.aborted ? 'interrupted' : 'failed'
        throw error
      } finally {
        try { usage?.finish?.(status) }
        catch (error) { console.warn('[Activity] Request result unavailable', error) }
      }
    },
  }
}

export interface DurableHbsHarnessCoreRuntimeBindingInput {
  readonly prepareActivity?: PrepareActivity
  readonly regex?: SessionRegexRuntime
  readonly authority: 'hbs_core_durable'
  readonly sessionId: string
  readonly cacheIdentity?: string
  readonly turnId: string
  readonly inputMessageId: string
  readonly assistantMessageId: string
  readonly runtimeAuthorityGeneration: number
  /** Replays a history-rewrite-retained, currently unowned user tail. */
  readonly reuseInputMessage?: boolean
  readonly retryOf?: string
  readonly continueFromTurnId?: string
  readonly allowInterruptedContinuation?: boolean
  readonly currentUserMessage: Readonly<ChatMessage>
  readonly externalContext?: readonly HarnessExternalContext[]
  readonly userMetadata?: JsonObject
  readonly assistantMetadata?: JsonObject
  readonly resolveTerminalAssistantMetadata?: () => JsonObject | undefined
  readonly receiveSteering?: NonNullable<HarnessTurnInput['receiveSteering']>
  readonly lifecycle?: HarnessTurnInput['lifecycle']
    readonly subscribeSteering?: NonNullable<HarnessTurnInput['subscribeSteering']>
  readonly answerModel: HarnessModel
  readonly summaryModel: HarnessModel
  readonly resolveTools?: HarnessToolResolver
  readonly forkToolDeclarations?: HarnessTurnInput['forkToolDeclarations']
  /** Provider-executed tools for the answer model only; the summary model never sees them. */
  readonly hostedTools?: readonly HarnessHostedToolDescriptor[]
  readonly inputTokenEstimator: Readonly<HarnessInputTokenEstimator>
  readonly planningInputTokenEstimator: Readonly<HarnessInputTokenEstimator>
  readonly model?: string
  readonly systemPrompt?: string
  readonly systemPromptCachePrefixLength?: number
  readonly inputCapacityTokens?: number
  readonly autoCompactTriggerTokens?: number
  readonly initialInputTokenEstimate?: number
  readonly automaticTokenCompaction?: boolean
  readonly compactionPolicy?: RuntimeContextCompactionPolicy
  readonly maxOutputTokens?: number
  readonly reasoning?: Readonly<HarnessReasoningOptions>
  readonly speedTier?: HarnessTurnInput['speedTier']
  readonly finalOutput?: HarnessTurnInput['finalOutput']
  readonly signal?: AbortSignal
}

export type BindDurableHbsHarnessCoreRuntime = (
  input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
) => HarnessCoreRuntimeBinding | Promise<HarnessCoreRuntimeBinding>

const EXTERNAL_CONTEXT_KEYS = new Set(['id', 'label', 'content', 'metadata'])
const EMPTY_EXTERNAL_CONTEXT = Object.freeze([]) as readonly HarnessExternalContext[]

function selectRecoveredCheckpoint(
  session: Readonly<HarnessSessionSnapshot> | null,
): HarnessContextCheckpoint | undefined {
  let selected: HarnessContextCheckpoint | undefined
  let selectedIndex = -1
  for (const [index, checkpoint] of (session?.contextCheckpoints ?? []).entries()) {
    if (selected === undefined
        || checkpoint.sourceMessageCount > selected.sourceMessageCount
        || (checkpoint.sourceMessageCount === selected.sourceMessageCount
          && index > selectedIndex)) {
      selected = checkpoint
      selectedIndex = index
    }
  }
  return selected
}

/**
 * Detaches Host-owned context before it becomes a durable Core turn input.
 * This boundary deliberately accepts only the Core's provider-neutral value
 * contract; queue leases and other product capabilities must remain in Main.
 */
export function snapshotDurableHarnessExternalContext(
  context: readonly HarnessExternalContext[] | undefined,
): readonly HarnessExternalContext[] {
  if (context === undefined) return EMPTY_EXTERNAL_CONTEXT
  if (!Array.isArray(context)) throw new TypeError('externalContext must be an array.')
  if (context.length === 0) return EMPTY_EXTERNAL_CONTEXT
  const snapshot = Object.freeze(context.map((entry, index) => {
    if (!isJsonObject(entry)) {
      throw new TypeError(
        `externalContext[${index}] must be a finite, acyclic JSON object.`,
      )
    }
    const unknownKey = Object.keys(entry).find((key) => !EXTERNAL_CONTEXT_KEYS.has(key))
    if (unknownKey !== undefined) {
      throw new TypeError(`externalContext[${index}].${unknownKey} is not supported.`)
    }
    if (entry.id !== undefined && typeof entry.id !== 'string') {
      throw new TypeError(`externalContext[${index}].id must be a string.`)
    }
    if (entry.label !== undefined && typeof entry.label !== 'string') {
      throw new TypeError(`externalContext[${index}].label must be a string.`)
    }
    const decoded = decodeHarnessMessage({
      id: `external-context-${index}`,
      role: 'system',
      content: entry.content,
      createdAt: 0,
      ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }),
    })
    return Object.freeze({
      ...(entry.id === undefined ? {} : { id: entry.id }),
      ...(entry.label === undefined ? {} : { label: entry.label }),
      content: decoded.content,
      ...(decoded.metadata === undefined ? {} : { metadata: decoded.metadata }),
    })
  }))
  preflightHbsHarnessContentImageProjection(
    Object.freeze(snapshot.flatMap((entry) => entry.content)),
    'externalContext image content',
  )
  return snapshot
}

export { HBS_DURABLE_SAMPLING_RETRY_POLICY }

/**
 * Binds one admitted HBS turn to the durable Core storage adapter. The Core's
 * first save claims an empty session and is the only user/transcript write on
 * this route; HBS supplies Provider sampling and presentation metadata only.
 */
export async function bindDurableHbsHarnessCoreRuntime(
  input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
): Promise<HarnessCoreRuntimeBinding> {
  const reasoning = snapshotHarnessReasoningOptions(input.reasoning)
  const externalContext = snapshotDurableHarnessExternalContext(input.externalContext)
  const storage = createHbsHarnessStorage({
    resolveDatabase: getDb,
    runtimeAuthority: {
      sessionId: input.sessionId,
      generation: input.runtimeAuthorityGeneration,
    },
  })
  const managedWindow = input.compactionPolicy?.mode === 'sliding_window' || input.compactionPolicy?.mode === 'plugin_managed'
  const automaticTokenCompaction = managedWindow ? false : input.automaticTokenCompaction
  let windowStart = 0
  let activity: ActivityTurn | undefined
  const answerModel = observedModel(input.answerModel, 'answer', () => activity)
  const runtime = createHarnessCore({
    model: { ...answerModel, stream: request => answerModel.stream(projectRecentTurnWindow(request, windowStart)) },
    storage,
    ...(input.resolveTools
      ? { resolveTools: async (boundary) => (await input.resolveTools!(boundary)).map(tool => input.regex?.tool(tool) ?? tool) }
      : { tools: Object.freeze([]) }),
    compactor: managedWindow ? null : withCompactionSource(createModelHarnessCompactor(observedModel(input.summaryModel, 'compaction', () => activity), {
      ...(input.compactionPolicy?.summaryPrompt === undefined
        ? {} : { instruction: input.compactionPolicy.summaryPrompt }),
    }), input.compactionPolicy),
    inputTokenEstimator: input.inputTokenEstimator,
    planningInputTokenEstimator: input.planningInputTokenEstimator,
    config: {
      retry: HBS_DURABLE_SAMPLING_RETRY_POLICY,
      // Host admission owns image byte limits; keep admitted originals in Core projections.
      toolLoop: {
        preserveToolResultTextFor: [CLARIFICATION_TOOL_NAME],
        maxToolResultImageSourceBytes: null,
        maxTruncatedToolCallRecoveries: 3,
        maxContentFilterRecoveries: 2,
      },
      context: {
        imageTokenEstimate: RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE,
      },
    },
  })
  emitNativeRuntimeObservation(input.sessionId, { kind: 'runtime_bound',
    core: 'createHarnessCore', compactor: managedWindow ? null : 'createModelHarnessCompactor',
    toolResolverBound: typeof input.resolveTools === 'function',
    automaticTokenCompaction: automaticTokenCompaction !== false,
    systemPromptCachePrefixLength: input.systemPromptCachePrefixLength,
    inputCapacityTokens: input.inputCapacityTokens, autoCompactTriggerTokens: input.autoCompactTriggerTokens,
  })
  // A new Main process receives a new Core runtime identity. Explicit recovery
  // makes a restored/late-admitted Core session usable even if startup skipped
  // it while a product lifecycle gate (for example Trash) was active.
  const current = await storage.loadForTurn?.(input.sessionId)
  const recoveredSession = current === undefined || current?.turns.some(turn => turn.status === 'running')
    ? await runtime.recoverSession(input.sessionId) : current
  windowStart = recentTurnWindowStart(recoveredSession, input.inputMessageId, !input.retryOf && !input.continueFromTurnId, input.compactionPolicy)
  activity = input.prepareActivity?.({
    session: recoveredSession ?? null, turnId: input.turnId, inputId: input.inputMessageId,
    continuing: Boolean(input.retryOf || input.continueFromTurnId || input.reuseInputMessage),
    recovered: Boolean(current?.turns.some(turn => turn.status === 'running')),
    capacity: input.inputCapacityTokens,
  })
  const recoveredCheckpoint = activity?.boundary?.mode === 'restart' ? undefined : selectRecoveredCheckpoint(recoveredSession)
  const retainedInputMessage = input.retryOf !== undefined || input.continueFromTurnId !== undefined
    ? recoveredSession?.messages.find((message) => message.id === input.inputMessageId)
    : input.reuseInputMessage === true
      ? recoveredSession?.messages.at(-1)
      : undefined
  if (input.reuseInputMessage === true && (
    retainedInputMessage?.id !== input.inputMessageId
    || retainedInputMessage.role !== 'user'
  )) {
    throw new Error('hbs_harness_core_reused_input_tail_mismatch')
  }
  const freshUserParts = retainedInputMessage !== undefined
    ? undefined
    : projectHbsChatMessageToHarnessContent(input.currentUserMessage, 'current user message')
  const attachmentManifest = freshUserParts === undefined
    ? undefined
    : buildHbsUserTurnAttachmentManifest(
        input.inputMessageId,
        input.userMetadata,
        freshUserParts.filter((part) => part.type === 'image'),
      )
  // Core includes its transcript-to-model index mapping on turns with a lifecycle observer.
  const projectActivity = activity?.projectContext
  const lifecycle: HarnessTurnInput['lifecycle'] = projectActivity ? {
    ...input.lifecycle,
    projectContext(projection) {
      const context = input.lifecycle?.projectContext?.(projection) ?? projection.context
      return projectActivity({ ...projection, context })
    },
  } : input.lifecycle ?? (windowStart > 0 || activity ? {} : undefined)
  const originalParts = retainedInputMessage?.content ?? freshUserParts!
  const modelParts = activity?.prefix && !retainedInputMessage
    ? [{ type: 'text' as const, text: activity.prefix + '\n\n' }, ...originalParts] : originalParts
  const admission = input.regex && !input.retryOf && !input.continueFromTurnId
    ? input.regex.userInput({ message: modelParts, context: externalContext }) : undefined
  const turnInput: HarnessTurnInput = {
    sessionId: input.sessionId,
    ...(activity?.boundary && { historyBoundary: activity.boundary }),
    cacheIdentity: input.cacheIdentity ?? resolveSessionCacheAffinityId(input.sessionId),
    turnId: input.turnId,
    ...(lifecycle === undefined ? {} : { lifecycle }),
    inputMessageId: input.inputMessageId,
    assistantMessageId: input.assistantMessageId,
    ...(input.subscribeSteering === undefined ? {} : { subscribeSteering: input.subscribeSteering }),
    ...(input.receiveSteering === undefined ? {} : { receiveSteering: input.receiveSteering }),
    ...(input.reuseInputMessage === true ? { reuseInputMessage: true } : {}),
    ...(input.retryOf === undefined ? {} : { retryOf: input.retryOf }),
    ...(input.continueFromTurnId === undefined ? {} : { continueFromTurnId: input.continueFromTurnId }),
    ...(input.allowInterruptedContinuation === true ? { allowInterruptedContinuation: true } : {}),
    message: retainedInputMessage?.content ?? (() => {
      const userParts = admission?.message ?? modelParts
      if (!attachmentManifest) return userParts
      const textParts = userParts.filter((part) => part.type === 'text')
      const mediaParts = userParts.filter((part) => part.type !== 'text')
      return [
        ...textParts,
        { type: 'text' as const, text: attachmentManifest },
        ...mediaParts,
      ]
    })(),
    context: admission?.context ?? externalContext,
    ...(input.reuseInputMessage && admission && retainedInputMessage && {
      reusedInputText: Object.fromEntries(admission.message.flatMap((part, index) => {
        const original = retainedInputMessage.content[index]
        return part.type === 'text' && original?.type === 'text' && original.text !== part.text ? [[String(index), part.text]] : []
      })),
    }),
    ...(input.regex && { formatAssistantText: (text: string) => input.regex!.persist(text) }),
    ...(input.userMetadata || activity?.metadata ? { metadata: { ...input.userMetadata, ...activity?.metadata } } : {}),
    ...(input.assistantMetadata === undefined
      ? {} : { assistantMetadata: input.assistantMetadata }),
    ...(input.resolveTerminalAssistantMetadata === undefined
      ? {} : {
          resolveTerminalAssistantMetadata:
            input.resolveTerminalAssistantMetadata,
        }),
    ...(input.model === undefined ? {} : { modelId: input.model }),
    ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
    ...(input.systemPromptCachePrefixLength === undefined
      ? {} : { systemPromptCachePrefixLength: input.systemPromptCachePrefixLength }),
    ...(input.inputCapacityTokens === undefined
      ? {} : { inputCapacityTokens: input.inputCapacityTokens }),
    ...(input.autoCompactTriggerTokens === undefined
      ? {} : { autoCompactTriggerTokens: input.autoCompactTriggerTokens }),
    ...(activity?.boundary || input.initialInputTokenEstimate === undefined
      ? {} : { initialInputTokenEstimate: input.initialInputTokenEstimate }),
    ...(automaticTokenCompaction === undefined ? {} : { automaticTokenCompaction }),
    ...(input.maxOutputTokens === undefined
      ? {} : { maxOutputTokens: input.maxOutputTokens }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(input.speedTier === undefined ? {} : { speedTier: input.speedTier }),
    ...(input.finalOutput === undefined ? {} : { finalOutput: input.finalOutput }),
    ...(input.forkToolDeclarations === undefined ? {} : { forkToolDeclarations: input.forkToolDeclarations }),
    ...(input.hostedTools === undefined ? {} : { hostedTools: input.hostedTools }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }
  return Object.freeze({
    runtime,
    takeToolReceipt: storage.takeToolReceipt?.bind(storage),
    turnInput: Object.freeze(turnInput),
    ...(recoveredCheckpoint === undefined ? {} : { recoveredCheckpoint }),
  })
}
