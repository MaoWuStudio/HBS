// SPDX-License-Identifier: MPL-2.0
import type { SessionRegexRuntime } from '../../harness/regex/session-regex-runtime'
import { VOICE_DELEGATED_TURN_METADATA_KEY } from '@shared/contracts/voiceRouting'
import { guideReceipt, voiceDelegationForInput } from '../../voice/voice-delegated-turn'
import type { OrchestratorPhase } from '@shared/agents/orchestratorSettings'
import type { HarnessEvent, HarnessHostedToolDescriptor, HarnessTurnInput, JsonObject } from '@hongbaoshu/harness-core'
import { WORKSPACE_CONTEXT_RECEIPT } from '../../harness/context/workspace-context-segment'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { yieldToWorkbench } from '../../session-operations/yield-to-workbench'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import type {
  HarnessCoreAwareProviderStreamFactoryOptions,
} from '../../harness/model-adapters/harness-model-dispatch'
import type { HarnessExternalContext } from '@hongbaoshu/harness-core'
import type { PrepareActivity } from '../../harness/sessions/conversation-activity'
import { bindDurableHbsHarnessCoreRuntime } from '../../harness/sessions/durable-harness-runtime'
import type { HbsHarnessWorkspaceRuntimeToolBinding } from '../../harness/tool-bindings/workspace-runtime-tools'
import {
  createHbsHarnessCoreAssistantMetadata,
  createHbsHarnessCoreUserMetadata,
} from '../../persistence/database/hbs-harness-core-presentation'
import type { DispatchChatParams } from './chat-dispatch-support'
import type { AdmittedChatTurnCanonicalRouteIdentity } from './chat-active-turn-projection'
import type { ChatDispatchContextOwner } from './chat-dispatch-harness-core-owner'
import type { AdmittedChatTranscriptLifecycle } from './chat-dispatch-transcript-lifecycle'
import { runAgentLifecycleHooks } from '../../harness/hooks/agent-hook-runtime'
import { finishBrowserTurn } from '../../browser/browser-workbench-service'
import { finishComputerUseTurn } from '../../computer-use/computer-use-service'
import { CHAT_CALLER_TOOL_SELECTION_METADATA_KEY } from './chat-background-command-resume'
import { createAgentHookTurnLifecycle } from '../../harness/hooks/agent-hook-turn'
import { resolveHostBoundWorkspaceBinding } from '../../harness/sessions/host-workspace-binding'
import { getSessionMetadata } from '../../persistence/database/app-database'
import { isAuthorizedDelegatedAgentMessageMetadata } from '../../harness/agents/agent-task-authority'
import { captureDiscoveryTurn } from '../../secretary/discovery-turn'

type DurableTurn = NonNullable<
  HarnessCoreAwareProviderStreamFactoryOptions['durableTurn']
>

/** Builds the one durable Core turn descriptor after transcript-owner selection. */
export function createAdmittedChatHarnessCoreDurableTurn(input: Readonly<{
  personalMemory?: () => readonly HarnessExternalContext[]
  collectReports?: NonNullable<HarnessTurnInput['lifecycle']>['finalizeModelRequest']
  prepareActivity?: PrepareActivity
  regex?: SessionRegexRuntime
  contextOwner: ChatDispatchContextOwner
  bareEnvelope?: boolean
  orchestratorPhase?: OrchestratorPhase
  orchestratorTurnLifecycle?: Pick<NonNullable<HarnessTurnInput['lifecycle']>, 'beforeTurn' | 'finalizeModelRequest' | 'projectContext'>
  params: Pick<
    DispatchChatParams,
    | 'content'
    | 'rawUserContent'
    | 'rendererUserTurnClaim'
    | 'scheduledDelivery'
    | 'requestId'
    | 'userMessageId'
    | 'samplingRetry'
    | 'interruptedContinuation'
    | 'runtimeTaskContinuation'
    | 'inboxContinuation'
    | 'orchestratorContinuation'
    | 'finalOutput'
    | 'goalContinuation'
    | 'goalWork'
    | 'agentTaskWork'
    | 'cwd'
    | 'allowedTools'
  > & Partial<Pick<DispatchChatParams,'sessionId'>>
  assistantMessageId: string | undefined
  turnId: string | undefined
  runtimeAuthorityGeneration: number
  signal?: AbortSignal
  hasIssuedToolBinding: boolean
  toolBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined
  /** Provider-executed tools the tool plan selected for this turn. */
  hostedTools?: readonly HarnessHostedToolDescriptor[]
  workspaceContextReceipt?: JsonObject
  astraMetadata?: JsonObject
  canonicalRoute: Readonly<AdmittedChatTurnCanonicalRouteIdentity>
  /** Main-only metadata already admitted before the Provider stream starts. */
  initialAssistantMessageMetadata?: unknown
  /** Reads the latest accepted Main projection at Core's terminal commit point. */
  readAssistantMessageMetadata?: () => unknown
  transcriptLifecycle: AdmittedChatTranscriptLifecycle
  onInputAccepted?: (event: Extract<HarnessEvent, { type: 'input_accepted' }>) => void | Promise<void>
  onBeforeTurnTerminal?: () => void
}>): Readonly<DurableTurn> | undefined {
  if (
    input.contextOwner !== 'harness_core'
    || !input.params.userMessageId
    || !input.assistantMessageId
    || !input.turnId
  ) return undefined
  const userMessageId = input.params.userMessageId
  const anchorGoal = !!input.params.goalWork && !input.params.goalContinuation?.allowInterrupted
  let goalBoundary: number | undefined
  const continuations: { index: number; activity: boolean }[] = []
  const discovery = input.params.rendererUserTurnClaim === 'new' && !input.params.scheduledDelivery &&
    !input.params.samplingRetry && !input.params.agentTaskWork && !input.params.goalContinuation &&
    !input.params.interruptedContinuation && !input.params.runtimeTaskContinuation &&
    !input.params.inboxContinuation && !input.params.orchestratorContinuation
    ? captureDiscoveryTurn() : undefined
  let terminalUserMessageId = userMessageId
  const createAssistantMetadata = (providerMessageMetadata?: unknown) => {
    const hostMetadata = normalizeProviderMessageMetadata(providerMessageMetadata)
    if (hostMetadata) {
      // Retry progress is live presentation state, including when a turn is cancelled during backoff.
      delete hostMetadata.providerRecovery
      // Core already commits these observations on their own sampling messages.
      // Copying the turn-wide UI aggregate here duplicates all search sources and
      // can exhaust the much smaller budget for Host-authored metadata.
      delete hostMetadata.providerActivities
      delete hostMetadata.providerVisitedSources
      delete hostMetadata.providerWebCitations
      delete hostMetadata.providerHostedActivityCounts
      delete hostMetadata.providerReportedUsage
    }
    const delegated = voiceDelegationForInput(input.params.sessionId,terminalUserMessageId)
    return { ...input.astraMetadata, ...(delegated ? { [VOICE_DELEGATED_TURN_METADATA_KEY]:delegated } : {}), ...createHbsHarnessCoreAssistantMetadata({
      ...(input.params.requestId === undefined ? {} : { requestId: input.params.requestId }),
      userMessageId: terminalUserMessageId,
      backendType: input.canonicalRoute.backendType,
      modelId: input.canonicalRoute.modelId,
      modelLabel: input.canonicalRoute.modelLabel,
      providerLabel: input.canonicalRoute.providerLabel,
      ...(hostMetadata === undefined
        ? {} : { providerMessageMetadata: hostMetadata }),
    }), ...(input.orchestratorPhase ? { orchestratorPhase: input.orchestratorPhase } : {}), [CHAT_CALLER_TOOL_SELECTION_METADATA_KEY]: {
      ...(input.params.allowedTools === undefined ? {} : { allowedTools: [...input.params.allowedTools] }),
    } }
  }
  const acceptTerminal = async (event: Extract<HarnessEvent, { type: 'turn_completed' | 'turn_failed' | 'turn_cancelled' }>) => {
    input.onBeforeTurnTerminal?.()
    await input.transcriptLifecycle.acceptCoreTurnTerminal(event)
    if (event.type === 'turn_completed' && !event.outcome) discovery?.(event.sessionId, event.turnId)
    finishBrowserTurn(event.sessionId, event.turnId)
    finishComputerUseTurn(event.sessionId, event.turnId, event.type === 'turn_completed')
    const cancelled = event.type === 'turn_cancelled'
    const facts = { cwd: input.params.cwd, sessionId: event.sessionId, turnId: event.turnId }
    // These events observe an already durable result. They still run after a
    // cancellation, with the Host Hook owner holding their remaining lifetime.
    void (async () => {
      if (cancelled) await runAgentLifecycleHooks({ ...facts, event: 'Interrupt', invocationId: event.turnId })
      await runAgentLifecycleHooks({
        ...facts, event: 'turn-end', ...(cancelled ? {} : { signal: input.signal }),
        details: { status: event.type === 'turn_completed' ? event.outcome?.status ?? 'completed' : cancelled ? 'cancelled' : 'failed' },
      })
    })().catch(error => console.warn('[Hooks] Post-turn notification failed:', error))
  }
  const hookLifecycle = createAgentHookTurnLifecycle({ omitPromptContext: input.bareEnvelope, cwd: input.params.cwd, model: input.canonicalRoute.modelId ?? undefined,
    resolveCwd: sessionId => resolveHostBoundWorkspaceBinding(sessionId, input.params.cwd, getSessionMetadata(sessionId))?.canonicalPath,
    ...(!input.params.interruptedContinuation && !input.params.goalContinuation && !input.params.runtimeTaskContinuation && !input.params.inboxContinuation && !input.params.orchestratorContinuation && !input.params.agentTaskWork ? { prompt: input.params.content } : {}) })
  const voiceTask = voiceDelegationForInput(input.params.sessionId, userMessageId)
  const baseLifecycle: NonNullable<HarnessTurnInput['lifecycle']> = input.orchestratorTurnLifecycle
    ? {
        projectContext: input.orchestratorTurnLifecycle.projectContext,
        async beforeTurn(boundary) {
          const hookEntries = await hookLifecycle.beforeTurn?.(boundary) ?? []
          const stage = await input.orchestratorTurnLifecycle?.beforeTurn?.(boundary) ?? []
          return [...hookEntries, ...stage]
        },
        ...(hookLifecycle.beforeModelRequest && { beforeModelRequest: hookLifecycle.beforeModelRequest }),
        ...(input.orchestratorTurnLifecycle.finalizeModelRequest && { finalizeModelRequest: input.orchestratorTurnLifecycle.finalizeModelRequest }),
        ...(hookLifecycle.beforeStop ? { beforeStop: hookLifecycle.beforeStop } : {}),
      }
    : { ...hookLifecycle, ...(voiceTask?.callId && !voiceTask.deliverToChat && !input.params.goalWork
        && !input.params.agentTaskWork && !input.params.samplingRetry && !input.params.interruptedContinuation && {
        toolReceipt: ({ call, session }) => terminalUserMessageId === userMessageId
          && session.messages.at(-1)?.metadata?.hbsGuidesDelivered === true
          ? guideReceipt(voiceTask.spokenRequest, call) : undefined,
      }) }
  const turnLifecycle: NonNullable<HarnessTurnInput['lifecycle']> = input.collectReports ? {
    ...baseLifecycle,
    finalizeModelRequest: boundary => [
      ...baseLifecycle.finalizeModelRequest?.(boundary) ?? [],
      ...input.collectReports?.(boundary) ?? [],
    ],
  } : baseLifecycle
  return Object.freeze({
    regex: input.regex,
    bindRuntime: input.prepareActivity ? options => bindDurableHbsHarnessCoreRuntime({ ...options, prepareActivity: input.prepareActivity }) : bindDurableHbsHarnessCoreRuntime,
    turnId: input.turnId,
    inputMessageId: userMessageId,
    assistantMessageId: input.assistantMessageId,
    runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
    turnLifecycle: input.personalMemory || anchorGoal ? {
      ...turnLifecycle,
      async beforeTurn(boundary) {
        // A continuation reuses the original user input. Pin only the stable
        // policy there, leaving new events and current authority at the tail.
        if (anchorGoal) {
          const index = boundary.session.messages.findIndex(message => message.id === userMessageId && message.role === 'user')
          if (index >= 0) goalBoundary = index + 1
          const receipts = input.params.goalWork && currentChatGoalController()?.continuationReceipts(input.params.goalWork)
          continuations.length = 0
          if (receipts?.size) boundary.session.messages.forEach((message, offset) => {
            const activity = receipts.get(message.id)
            if (message.role === 'assistant' && offset > index && activity !== undefined) {
              continuations.push({ index: offset + 1, activity })
            }
          })
        }
        return await turnLifecycle.beforeTurn?.(boundary) ?? []
      },
      projectContext(boundary) {
        const context = turnLifecycle.projectContext?.(boundary) ?? boundary.context
        const sourceMessageCount = goalBoundary
        const anchored = sourceMessageCount === undefined ? context : context.map(entry =>
          entry.id === 'goal-policy' && entry.metadata?.source === 'hbs-goal-policy'
            ? { ...entry, metadata: { ...entry.metadata, placement: 'model_step', sourceMessageCount,
              projectedMessageIndex: boundary.messageTimeline.project(sourceMessageCount) } }
            : entry)
        // Replay the same small state receipt at each retained boundary. Appending
        // bare consecutive assistant replies invites repetition on continuation.
        const events: HarnessExternalContext[] = []
        for (const { index, activity } of continuations) {
          const projected = boundary.messageTimeline.project(index)
          if (!projected || projected === boundary.messageTimeline.project(index - 1)) continue
          events.push({ id: 'goal-continuation-' + index,
            metadata: { source: 'hbs-goal-continuation', placement: 'model_step', sourceMessageCount: index, projectedMessageIndex: projected },
            content: [{ type: 'text', text: JSON.stringify({ event: 'goal_continuation', status: 'running', previousAction: activity }) }],
          })
        }
        return [...anchored, ...events, ...input.personalMemory?.() ?? []]
      },
    } : turnLifecycle,
    ...(input.bareEnvelope && { bareEnvelope: true }),    subscribeSteering: (sessionId, listener) => currentChatTurnControlService()?.subscribeSteering(sessionId, listener) ?? (() => {}),
    receiveSteering: (boundary) => currentChatTurnControlService()?.receiveSteering(boundary, input.regex) ?? [],
    ...(input.params.samplingRetry === undefined ? {} : { retryOf: input.params.samplingRetry.requestId }),
    ...(input.params.runtimeTaskContinuation === undefined ? {} : {
      continueFromTurnId: input.params.runtimeTaskContinuation.fromTurnId,
    }),
    ...(input.params.inboxContinuation === undefined ? {} : {
      continueFromTurnId: input.params.inboxContinuation.fromTurnId,
    }),
    ...(input.params.samplingRetry === undefined && input.params.orchestratorContinuation?.fromTurnId !== undefined ? {
      continueFromTurnId: input.params.orchestratorContinuation.fromTurnId,
    } : {}),
    ...(input.params.interruptedContinuation && {
      continueFromTurnId: input.params.interruptedContinuation.fromTurnId, allowInterruptedContinuation: true,
    }),
    ...(input.params.goalContinuation?.fromTurnId === undefined ? {} : {
      continueFromTurnId: input.params.goalContinuation.fromTurnId,
      ...(input.params.goalContinuation.allowInterrupted ? { allowInterruptedContinuation: true } : {}),
    }),
    ...(input.params.rendererUserTurnClaim === 'existing' && !input.params.interruptedContinuation && !input.params.goalContinuation?.fromTurnId
      ? { reuseInputMessage: true } : {}),
    ...(input.hasIssuedToolBinding ? { toolBinding: input.toolBinding } : {}),
    ...(input.hostedTools?.length ? { hostedTools: input.hostedTools } : {}),
    ...(input.params.finalOutput === undefined ? {} : { finalOutput: input.params.finalOutput }),
    userMetadata: { ...createHbsHarnessCoreUserMetadata({
      delegated:voiceTask,
      displayContent: input.params.rawUserContent ?? input.params.content,
      ...(input.params.requestId === undefined ? {} : { requestId: input.params.requestId }),
      userMessageId,
      ...(input.transcriptLifecycle.pendingUserTurn?.quotes === undefined
        ? {} : { quotes: input.transcriptLifecycle.pendingUserTurn.quotes }),
      ...(input.transcriptLifecycle.pendingUserTurn?.attachments === undefined
        ? {} : { attachments: input.transcriptLifecycle.pendingUserTurn.attachments }),
    }), ...(input.workspaceContextReceipt ? { [WORKSPACE_CONTEXT_RECEIPT]: input.workspaceContextReceipt } : {}) },
    assistantMetadata: createAssistantMetadata(input.initialAssistantMessageMetadata),
    ...(input.readAssistantMessageMetadata === undefined
      ? {} : {
          resolveTerminalAssistantMetadata: () => createAssistantMetadata(
            input.readAssistantMessageMetadata?.(),
          ),
        }),
    lifecycle: {
      onInputAccepted: async (event) => {
        if (!isAuthorizedDelegatedAgentMessageMetadata(
          event.inputMessage.metadata,
          input.params.agentTaskWork,
          event.sessionId,
          event.inputMessage.id,
        )) {
          terminalUserMessageId = event.inputMessage.id
        }
        if (input.params.goalWork) currentChatGoalController()?.acceptSteering(input.params.goalWork)
        await input.onInputAccepted?.(event)
        currentChatTurnControlService()?.steeringAccepted(event)
      },
      onTurnStarted: async (event) => {
        await input.transcriptLifecycle.acceptCoreTurnStarted(event)
        if (input.params.goalWork) currentChatGoalController()?.started(input.params.goalWork, event.turnId)
        await yieldToWorkbench()
      },
      onTurnCompleted: acceptTerminal,
      onTurnFailed: acceptTerminal,
      onTurnCancelled: acceptTerminal,
    },
  })
}
