// SPDX-License-Identifier: MPL-2.0
import {
  useLayoutEffect,
  useMemo,
  useRef,
  type PropsWithChildren,
} from 'react'
import { workbenchConnection } from '@/app/ipcConnection'
import { respondToClarificationRequest } from '@/app/workbenchBridge'
import { HbsFrontendProvider } from '@hongbaoshu/frontend-api/experimental'
import { pendingClarificationKey } from '@/features/chat/turn-control/pendingClarificationQueue'
import { isAssistantActivityInFlight } from '@/features/chat/activity/chatSessionActivity'
import { revalidateOfflineWorkspaceFromWorkbench } from '@/features/workspace/workspaceAvailability'
import {
  registerWorkspaceAcrossSurfaces,
  selectWorkspaceAcrossSurfaces,
} from '@/features/workspace/workspaceSurfaceSync'
import { useWorkbenchBridge } from '@/hooks/useWorkbenchBridge'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { isKnownAgentTaskSession } from '@/features/agent/useAgentTasks'
import {
  createLegacyHbsFrontendRuntime,
  type LegacyFrontendHostPort,
} from './legacyFrontendClient'
import { createPublicConversationProjector } from './legacyConversationProjection'
import { projectLegacyModels } from './legacyModelProjection'
import { projectLegacySessionStates } from './legacySessionProjection'
import { createLegacyConversationCommandCoordinator } from './legacyConversationCommandCoordinator'
import { projectCurrentLegacyClarification } from './legacyClarificationProjection'
import {
  buildClarificationResult,
  clarificationResponseRequestId,
} from '@shared/tools/clarification'
import {
  createLegacyApprovalController,
  type LegacyApprovalHostPort,
} from './legacyApprovalController'
import { decodeLegacyWorkspaceRegistrationSelection } from './legacyWorkspaceRegistration'
import { SessionConversationRuntimeProvider } from './SessionConversationRuntime'
import { createLegacyContextPolicyCapability } from './legacyContextPolicyCapability'
import { createLegacyDocumentsCapability } from './legacyDocumentsCapability'
import { anchorInterruption, forgetInterruptionPresentation } from '@/features/chat/turn-control/interruptionPresentation'
import { captureInterruptionAnchor } from '@/features/chat/turn-control/interruptionTimeline'

function resolveLegacyHostPort(): LegacyFrontendHostPort {
  return (window as unknown as {
    workbench?: LegacyFrontendHostPort
  }).workbench ?? {}
}

function supportsLegacyApprovalHost(
  host: LegacyFrontendHostPort,
): host is LegacyFrontendHostPort & LegacyApprovalHostPort {
  return typeof host.onHbsToolApprovalRequested === 'function'
    && typeof host.onHbsToolApprovalResolved === 'function'
    && typeof host.respondHbsToolApproval === 'function'
}

export function DefaultHbsFrontendRuntime({ children }: PropsWithChildren) {
  useWorkbenchBridge()
  const { t } = useI18n()
  const initialTranslator = useRef(t).current
  const runtimeBundle = useMemo(() => {
    const host = resolveLegacyHostPort()
    const initialState = useWorkbenchStore.getState()
    let sessionSource = initialState.sessions
    let projectedSessions = projectLegacySessionStates(sessionSource)
    let publicSessionIds = new Set(projectedSessions.map((session) => session.id))
    const updateSessionProjection = (
      sessions: typeof initialState.sessions,
    ) => {
      if (sessions === sessionSource) return
      sessionSource = sessions
      projectedSessions = projectLegacySessionStates(sessionSource)
      publicSessionIds = new Set(projectedSessions.map((session) => session.id))
    }
    const readActivePublicSessionId = () => {
      const state = useWorkbenchStore.getState()
      updateSessionProjection(state.sessions)
      return state.currentSessionId && publicSessionIds.has(state.currentSessionId)
        ? state.currentSessionId
        : null
    }
    const projectConversation = createPublicConversationProjector()
    let modelSource = initialState.availableModels
    let selectedModelSource = initialState.selectedModel
    let selectedBackendSource = initialState.selectedBackendType
    let projectedModels = projectLegacyModels(
      modelSource,
      selectedModelSource,
      selectedBackendSource,
    )
    let clarificationQueueSource = initialState.pendingUserQuestionQueue
    let clarificationResultsSource = initialState.clarificationResults
    let clarificationSessionSource = readActivePublicSessionId()
    let projectedClarification = projectCurrentLegacyClarification({
      activeSessionId: clarificationSessionSource,
      queue: clarificationQueueSource,
      results: clarificationResultsSource,
    })
    const conversationCommands = createLegacyConversationCommandCoordinator({
      getState: () => useWorkbenchStore.getState(),
    })
    const selectAndRegisterWorkspace = host.selectAndRegisterWorkspace
    const approval = supportsLegacyApprovalHost(host)
      ? createLegacyApprovalController({
          host,
          getActivePublicSessionId: readActivePublicSessionId,
          isPublicSessionId: (sessionId) => { updateSessionProjection(useWorkbenchStore.getState().sessions); return publicSessionIds.has(sessionId) || isKnownAgentTaskSession(sessionId) || useWorkbenchStore.getState().sessions.some(item => item.id === sessionId && item.sessionKind === 'secretary') },
          translator: initialTranslator,
          onRequested: view => {
            const state = useWorkbenchStore.getState()
            const messages = view.sessionId === state.currentSessionId ? state.messages : state.messagesBySession[view.sessionId] ?? []
            anchorInterruption(view.id, captureInterruptionAnchor(messages), false)
          },
          onResolved: forgetInterruptionPresentation,
          diagnostic: (operation, detail) => {
            console.error(`[FrontendRuntime] ${operation} failed.`, detail)
          },
        })
      : undefined
    const runtime = createLegacyHbsFrontendRuntime({
      state: {
        getState: () => {
          const state = useWorkbenchStore.getState()
          updateSessionProjection(state.sessions)
          if (
            state.availableModels !== modelSource
            || state.selectedModel !== selectedModelSource
            || state.selectedBackendType !== selectedBackendSource
          ) {
            modelSource = state.availableModels
            selectedModelSource = state.selectedModel
            selectedBackendSource = state.selectedBackendType
            projectedModels = projectLegacyModels(
              modelSource,
              selectedModelSource,
              selectedBackendSource,
            )
          }
          const publicSessionId = state.currentSessionId
            && publicSessionIds.has(state.currentSessionId)
            ? state.currentSessionId
            : null
          if (
            state.pendingUserQuestionQueue !== clarificationQueueSource
            || state.clarificationResults !== clarificationResultsSource
            || publicSessionId !== clarificationSessionSource
          ) {
            clarificationQueueSource = state.pendingUserQuestionQueue
            clarificationResultsSource = state.clarificationResults
            clarificationSessionSource = publicSessionId
            projectedClarification = projectCurrentLegacyClarification({
              activeSessionId: clarificationSessionSource,
              queue: clarificationQueueSource,
              results: clarificationResultsSource,
            })
          }
          const conversation = projectConversation(publicSessionId, state.messages)
          const messageHistory = conversation.sessionId
            ? state.messageHistoryBySession?.[conversation.sessionId]
            : undefined
          return {
            connectionStatus: state.connectionStatus,
            reconnectAttempt: state.reconnectAttempt,
            currentSessionId: state.currentSessionId,
            sessions: projectedSessions,
            conversation,
            conversationHistory: {
              sessionId: conversation.sessionId,
              hasEarlier: messageHistory?.hasMore === true,
              loadingEarlier: messageHistory?.loading === true,
            },
            clarification: projectedClarification,
            models: projectedModels,
            currentWorkspace: state.currentWorkspace,
            workspaces: state.workspaces,
          }
        },
        subscribe: (listener) => useWorkbenchStore.subscribe(listener),
      },
      connection: {
        reconnect: () => workbenchConnection.reconnect(),
      },
      host,
      workspace: {
        ...(selectAndRegisterWorkspace
          ? {
              pickAndRegister: async () => {
                const selected = decodeLegacyWorkspaceRegistrationSelection(
                  await selectAndRegisterWorkspace(),
                )
                if (!selected) return null
                const registered = await registerWorkspaceAcrossSurfaces(selected)
                return registered.workspace
              },
            }
          : {}),
        resolveAvailable: async (workspace) => {
          const registeredWorkspace = useWorkbenchStore.getState().workspaces.find(
            (candidate) => candidate.id === workspace.id,
          )
          return registeredWorkspace
            ? revalidateOfflineWorkspaceFromWorkbench(registeredWorkspace)
            : null
        },
        activate: async ({ workspace }) => {
          const state = useWorkbenchStore.getState()
          const registeredWorkspace = state.workspaces.find(
            (candidate) => candidate.id === workspace.id,
          )
          if (!registeredWorkspace) {
            return { committed: false as const, workspace: null }
          }
          return selectWorkspaceAcrossSurfaces(registeredWorkspace)
        },
      },
      session: {
        beginDraft: async () => {
          const started = await useWorkbenchStore.getState().beginDraftSession({
            preserveActiveView: true,
          })
          if (!started) return 'unavailable'
          return useWorkbenchStore.getState().currentSessionId === null
            ? 'started'
            : 'superseded'
        },
        activate: ({ sessionId }) => (
          useWorkbenchStore.getState().switchSession(sessionId, {
            preserveActiveView: true,
          })
        ),
      },
      conversation: {
        send: (input) => conversationCommands.send(input),
        stop: async ({ sessionId }) => {
          const state = useWorkbenchStore.getState()
          if (state.currentSessionId !== sessionId) return 'not_active'
          if (!host.stopChat) return 'unavailable'

          let stoppingMessageId: string | null = null
          for (let index = state.messages.length - 1; index >= 0; index -= 1) {
            const message = state.messages[index]!
            if (isAssistantActivityInFlight(message)) {
              stoppingMessageId = message.id
              break
            }
          }

          const result = await host.stopChat(sessionId)
          if (!result.ok) return 'unavailable'

          const latestState = useWorkbenchStore.getState()
          const latestMessage = stoppingMessageId
            ? latestState.messages.find((message) => message.id === stoppingMessageId)
            : undefined
          if (
            stoppingMessageId
            && latestState.currentSessionId === sessionId
            && latestMessage
            && isAssistantActivityInFlight(latestMessage)
          ) {
            latestState.forceStopGeneration({
              sessionId,
              messageId: stoppingMessageId,
            })
          }
          return 'stopped'
        },
      },
      conversationHistory: {
        loadEarlier: ({ sessionId }) => (
          useWorkbenchStore.getState().loadOlderMessagesForSession(sessionId)
        ),
      },
      model: {
        select: ({ modelId }) => useWorkbenchStore.getState().selectModelAndWait(modelId),
      },
      clarification: {
        respond: async ({ clarificationId, status, answers }) => {
          const state = useWorkbenchStore.getState()
          const entry = state.pendingUserQuestionQueue.entries[clarificationId]
          if (!entry) return 'not_found'
          if (state.currentSessionId !== entry.sessionId) return 'superseded'
          if (state.clarificationResults[
            pendingClarificationKey(entry.sessionId, entry.request.id)
          ]) {
            state.removePendingUserQuestion(entry.sessionId, entry.request.id)
            return 'not_found'
          }

          const mutableAnswers = answers
            ? Object.fromEntries(Object.entries(answers).map(([questionId, answer]) => [
                questionId,
                {
                  optionIds: [...answer.optionIds],
                  ...(answer.otherText ? { otherText: answer.otherText } : {}),
                },
              ]))
            : undefined
          try {
            const acknowledged = await respondToClarificationRequest(
              clarificationResponseRequestId(entry.request),
              {
                status,
                ...(mutableAnswers ? { answers: mutableAnswers } : {}),
              },
            )
            if (!acknowledged.ok) return 'not_found'

            const latest = useWorkbenchStore.getState()
            const result = buildClarificationResult({
              request: entry.request,
              status,
              ...(mutableAnswers ? { answers: mutableAnswers } : {}),
            })
            latest.recordClarificationResult(entry.sessionId, {
              request: entry.request,
              result,
            })
            latest.removePendingUserQuestion(entry.sessionId, entry.request.id)
            return 'responded'
          } catch (error) {
            console.error('[FrontendRuntime] Clarification bridge response failed.', error)
            return 'unavailable'
          }
        },
      },
      approval,
      contextPolicy: createLegacyContextPolicyCapability(window.workbench),
      documents: createLegacyDocumentsCapability(window.workbench),
    })
    return Object.freeze({ approval, runtime })
  }, [initialTranslator])

  useLayoutEffect(() => {
    runtimeBundle.approval?.setTranslator(t)
  }, [runtimeBundle, t])

  useLayoutEffect(() => runtimeBundle.runtime.attach(), [runtimeBundle])

  return (
    <HbsFrontendProvider client={runtimeBundle.runtime.client}>
      <SessionConversationRuntimeProvider approval={runtimeBundle.approval}>{children}</SessionConversationRuntimeProvider>
    </HbsFrontendProvider>
  )
}
