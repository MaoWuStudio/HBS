// SPDX-License-Identifier: MPL-2.0
import type {
  HbsAppWindowView,
  HbsClarificationsView,
  HbsConnectionView,
  HbsConversationSendReceipt,
  HbsConversationHistoryView,
  HbsConversationView,
  HbsFrontendErrorCode,
  HbsFrontendClient,
  HbsFrontendResult,
  HbsHostBridgeStatus,
  HbsModelsView,
  HbsModelView,
  HbsSessionsView,
  HbsSessionView,
  HbsWorkspacesView,
  HbsWorkspaceRegistrationOutcome,
  HbsWorkspaceView,
} from '@hongbaoshu/frontend-api/experimental'
import { decodeFrontendConversationSendInput } from './frontendConversationSendInput'
import {
  decodeConversationHistoryLoadRequest,
  decodeIdentifierRequest,
  decodeWorkspaceActivationRequest,
} from './frontendResourceInput'
import type {
  LegacyApprovalController,
} from './legacyApprovalController'
import { createLegacyClarificationCapability } from './legacyClarificationCapability'
import type { LegacyClarificationControl } from './legacyClarificationCapability'
import type { LegacyMessageState } from './legacyConversationProjection'
import type {
  LegacyModelsProjection,
  LegacyModelState,
} from './legacyModelProjection'
import type {
  LegacyConnectionControl,
  LegacyConversationControl,
  LegacyConversationHistoryControl,
  LegacyConversationSendOutcome,
  LegacyFrontendHostPort,
  LegacyFrontendState,
  LegacyFrontendStateSource,
  LegacyHbsFrontendRuntime,
  LegacyModelControl,
  LegacySessionControl,
  LegacySessionState,
  LegacyWorkspaceControl,
  LegacyWorkspaceState,
} from './legacyFrontendRuntimeContract'
import {
  normalizeHostStatus,
  sameConnectionView,
  sameConversationHistoryView,
  sameModelsView,
  sameSessionsView,
  sameWorkspacesView,
  toModelView,
  toSessionView,
  toWorkspaceView,
} from './legacyFrontendSnapshots'

export type { LegacyMessageState } from './legacyConversationProjection'
export type { LegacyModelState } from './legacyModelProjection'
export type { LegacyClarificationControl } from './legacyClarificationCapability'
export type {
  LegacyConnectionControl,
  LegacyConversationControl,
  LegacyConversationHistoryControl,
  LegacyConversationHistoryLoadOutcome,
  LegacyConversationSendOutcome,
  LegacyFrontendHostPort,
  LegacyFrontendState,
  LegacyFrontendStateSource,
  LegacyHbsFrontendRuntime,
  LegacyModelControl,
  LegacySessionControl,
  LegacySessionState,
  LegacyWorkspaceControl,
  LegacyWorkspaceState,
} from './legacyFrontendRuntimeContract'

const EMPTY_LEGACY_MESSAGES: readonly LegacyMessageState[] = Object.freeze([])

function frontendFailure<T>(
  code: HbsFrontendErrorCode,
  message: string,
  retryable = false,
): HbsFrontendResult<T> {
  return Object.freeze({
    ok: false,
    error: Object.freeze({ code, message, retryable }),
  })
}

function frontendSuccess<T>(value: T): HbsFrontendResult<T> {
  return Object.freeze({ ok: true, value })
}

function reportAdapterError(operation: string, error: unknown): void {
  console.error(`[FrontendRuntime] ${operation} failed.`, error)
}

function publicConversationFailureMessage(
  code: Exclude<LegacyConversationSendOutcome['status'], 'admitted'>,
): string {
  if (code === 'not_ready') return 'The conversation is not ready for another message.'
  if (code === 'not_found') return 'The requested conversation is not available.'
  if (code === 'cancelled') return 'The message was superseded by a newer action.'
  return 'The message could not be admitted.'
}

export function createLegacyHbsFrontendRuntime(input: Readonly<{
  state: LegacyFrontendStateSource
  connection: LegacyConnectionControl
  host: LegacyFrontendHostPort
  workspace: LegacyWorkspaceControl
  session: LegacySessionControl
  conversation: LegacyConversationControl
  conversationHistory?: LegacyConversationHistoryControl
  model?: LegacyModelControl
  clarification?: LegacyClarificationControl
  approval?: LegacyApprovalController
  contextPolicy?: import('@hongbaoshu/frontend-api/experimental').HbsContextPolicyCapabilityV1
  documents?: import('@hongbaoshu/frontend-api/experimental').HbsDocumentsCapabilityV1
}>): LegacyHbsFrontendRuntime {
  const appWindowListeners = new Set<() => void>()
  const connectionListeners = new Set<() => void>()
  const workspaceListeners = new Set<() => void>()
  const sessionListeners = new Set<() => void>()
  const conversationListeners = new Set<() => void>()
  const conversationHistoryListeners = new Set<() => void>()
  const modelListeners = new Set<() => void>()
  const clarificationListeners = new Set<() => void>()
  let hostStatus: HbsHostBridgeStatus = 'unknown'
  let attachCount = 0
  let stopStateSubscription: (() => void) | undefined
  let stopHostSubscription: (() => void) | undefined
  let stopWindowSubscription: (() => void) | undefined
  let stopApprovalSubscription: (() => void) | undefined
  let windowObservationGeneration = 0
  let windowObservationRevision = 0
  let workspaceItemsSource: readonly LegacyWorkspaceState[] | undefined
  let workspaceItemsSnapshot: readonly HbsWorkspaceView[] = Object.freeze([])
  let sessionItemsSource: readonly LegacySessionState[] | undefined
  let sessionItemsSnapshot: readonly HbsSessionView[] = Object.freeze([])
  let modelItemsSource: readonly LegacyModelState[] | undefined
  let modelItemsSnapshot: readonly HbsModelView[] = Object.freeze([])
  const emptyLegacyModels: LegacyModelsProjection = Object.freeze({
    selectedModelId: null,
    items: Object.freeze([]),
  })
  const emptyClarifications: HbsClarificationsView = Object.freeze({ current: null })
  const emptyConversationHistory: HbsConversationHistoryView = Object.freeze({
    sessionId: null,
    hasEarlier: false,
    loadingEarlier: false,
  })

  let appWindowSnapshot: HbsAppWindowView = Object.freeze({
    isMaximized: false,
    controlsAvailable: Boolean(
      input.host.minimize
      && input.host.maximize
      && input.host.close,
    ),
  })

  const publishAppWindow = (isMaximized: boolean) => {
    if (appWindowSnapshot.isMaximized === isMaximized) return
    appWindowSnapshot = Object.freeze({
      ...appWindowSnapshot,
      isMaximized,
    })
    for (const listener of appWindowListeners) listener()
  }

  const readConnectionSnapshot = (
    state: LegacyFrontendState = input.state.getState(),
  ): HbsConnectionView => {
    return Object.freeze({
      status: state.connectionStatus,
      reconnectAttempt: state.reconnectAttempt,
      hostStatus,
      canRestartHost: Boolean(input.host.restartWorkbenchBridge),
    })
  }

  let cachedWorkspaceCurrentId: string | null | undefined
  let cachedWorkspaceView: HbsWorkspacesView | undefined
  const readWorkspacesSnapshot = (
    state: LegacyFrontendState = input.state.getState(),
  ): HbsWorkspacesView => {
    const currentWorkspaceId = state.currentWorkspace?.id ?? null
    if (
      cachedWorkspaceView
      && state.workspaces === workspaceItemsSource
      && currentWorkspaceId === cachedWorkspaceCurrentId
    ) {
      return cachedWorkspaceView
    }
    if (state.workspaces !== workspaceItemsSource) {
      workspaceItemsSource = state.workspaces
      workspaceItemsSnapshot = Object.freeze(state.workspaces.map(toWorkspaceView))
    }
    cachedWorkspaceCurrentId = currentWorkspaceId
    cachedWorkspaceView = Object.freeze({
      activeWorkspaceId: currentWorkspaceId
        && state.workspaces.some((workspace) => workspace.id === currentWorkspaceId)
        ? currentWorkspaceId
        : null,
      items: workspaceItemsSnapshot,
    })
    return cachedWorkspaceView
  }

  let cachedSessionCurrentId: string | null | undefined
  let cachedSessionView: HbsSessionsView | undefined
  const readSessionsSnapshot = (
    state: LegacyFrontendState = input.state.getState(),
  ): HbsSessionsView => {
    if (
      cachedSessionView
      && state.sessions === sessionItemsSource
      && state.currentSessionId === cachedSessionCurrentId
    ) {
      return cachedSessionView
    }
    if (state.sessions !== sessionItemsSource) {
      sessionItemsSource = state.sessions
      sessionItemsSnapshot = Object.freeze(state.sessions.map(toSessionView))
    }
    cachedSessionCurrentId = state.currentSessionId
    const activeSessionId = state.currentSessionId
      && state.sessions.some((session) => session.id === state.currentSessionId)
      ? state.currentSessionId
      : null
    cachedSessionView = Object.freeze({
      activeSessionId,
      items: sessionItemsSnapshot,
    })
    return cachedSessionView
  }

  let lastItemsIdentity: object | undefined
  let lastConversation: HbsConversationView | undefined
  const readConversationSnapshot = (state: LegacyFrontendState): HbsConversationView => {
    const conversation = state.conversation
    const { sessionId } = conversation
    const activity = sessionId ? conversation.activity : 'idle'
    const identity = sessionId ? conversation.itemsIdentity ?? conversation.items : EMPTY_LEGACY_MESSAGES
    if (lastConversation && lastItemsIdentity === identity && lastConversation.sessionId === sessionId
      && lastConversation.activity === activity) return lastConversation
    lastItemsIdentity = identity
    // Capture this publication; an older snapshot remains readable after subsequent appends.
    const eager = !sessionId ? EMPTY_LEGACY_MESSAGES : conversation.itemsIdentity ? undefined : conversation.items
    lastConversation = Object.freeze({ sessionId, activity, get items() { return eager ?? conversation.items } })
    return lastConversation
  }

  const readConversationHistorySnapshot = (
    state: LegacyFrontendState = input.state.getState(),
  ): HbsConversationHistoryView => {
    const publicSessionId = state.conversation.sessionId
    const history = state.conversationHistory
    if (!publicSessionId || history?.sessionId !== publicSessionId) {
      return emptyConversationHistory
    }
    return Object.freeze({
      sessionId: publicSessionId,
      hasEarlier: history.hasEarlier === true,
      loadingEarlier: history.loadingEarlier === true,
    })
  }

  const readModelsSnapshot = (
    state: LegacyFrontendState = input.state.getState(),
  ): HbsModelsView => {
    const models = state.models ?? emptyLegacyModels
    if (models.items !== modelItemsSource) {
      modelItemsSource = models.items
      modelItemsSnapshot = Object.freeze(models.items.map(toModelView))
    }
    return Object.freeze({
      selectedModelId: models.selectedModelId,
      items: modelItemsSnapshot,
    })
  }

  const readClarificationsSnapshot = (
    state: LegacyFrontendState = input.state.getState(),
  ): HbsClarificationsView => {
    const current = state.clarification ?? null
    return current ? Object.freeze({ current }) : emptyClarifications
  }

  const initialState = input.state.getState()
  let connectionSnapshot = readConnectionSnapshot(initialState)
  let workspaceSnapshot = readWorkspacesSnapshot(initialState)
  let sessionSnapshot = readSessionsSnapshot(initialState)
  let conversationSnapshot = readConversationSnapshot(initialState)
  let conversationHistorySnapshot = readConversationHistorySnapshot(initialState)
  let modelsSnapshot = readModelsSnapshot(initialState)
  let clarificationsSnapshot = readClarificationsSnapshot(initialState)

  const publish = () => {
    const state = input.state.getState()
    const nextConnection = readConnectionSnapshot(state)
    const nextWorkspaces = readWorkspacesSnapshot(state)
    const nextSessions = readSessionsSnapshot(state)
    const nextConversation = readConversationSnapshot(state)
    const nextConversationHistory = readConversationHistorySnapshot(state)
    const nextModels = readModelsSnapshot(state)
    const nextClarifications = readClarificationsSnapshot(state)

    const connectionChanged = !sameConnectionView(connectionSnapshot, nextConnection)
    const workspacesChanged = !sameWorkspacesView(workspaceSnapshot, nextWorkspaces)
    const sessionsChanged = !sameSessionsView(sessionSnapshot, nextSessions)
    const conversationChanged = conversationSnapshot !== nextConversation
    const conversationHistoryChanged = !sameConversationHistoryView(
      conversationHistorySnapshot,
      nextConversationHistory,
    )
    const modelsChanged = !sameModelsView(modelsSnapshot, nextModels)
    const clarificationsChanged = clarificationsSnapshot.current !== nextClarifications.current

    // Commit one coherent Store projection before invoking any consumer. A
    // synchronous listener may update the Store and re-enter publish(); the
    // outer publication must never write its older state back afterward.
    if (connectionChanged) connectionSnapshot = nextConnection
    if (workspacesChanged) workspaceSnapshot = nextWorkspaces
    if (sessionsChanged) sessionSnapshot = nextSessions
    if (conversationChanged) conversationSnapshot = nextConversation
    if (conversationHistoryChanged) conversationHistorySnapshot = nextConversationHistory
    if (modelsChanged) modelsSnapshot = nextModels
    if (clarificationsChanged) clarificationsSnapshot = nextClarifications

    input.approval?.refreshContext()

    if (connectionChanged) {
      for (const listener of connectionListeners) listener()
    }
    if (workspacesChanged) {
      for (const listener of workspaceListeners) listener()
    }
    if (sessionsChanged) {
      for (const listener of sessionListeners) listener()
    }
    if (conversationChanged) {
      for (const listener of conversationListeners) listener()
    }
    if (conversationHistoryChanged) {
      for (const listener of conversationHistoryListeners) listener()
    }
    if (modelsChanged) {
      for (const listener of modelListeners) listener()
    }
    if (clarificationsChanged) {
      for (const listener of clarificationListeners) listener()
    }
  }

  const startSubscriptions = () => {
    stopApprovalSubscription = input.approval?.attach()
    const windowGeneration = ++windowObservationGeneration
    stopWindowSubscription = input.host.onMaximizedChange?.((maximized) => {
      if (windowGeneration !== windowObservationGeneration) return
      windowObservationRevision += 1
      publishAppWindow(maximized === true)
    })
    const initialWindowRevision = windowObservationRevision
    void input.host.isMaximized?.()
      .then((maximized) => {
        if (
          windowGeneration !== windowObservationGeneration
          || initialWindowRevision !== windowObservationRevision
        ) return
        publishAppWindow(maximized === true)
      })
      .catch(() => {})
    stopStateSubscription = input.state.subscribe(publish)
    stopHostSubscription = input.host.onWorkbenchBridgeStatus?.((status) => {
      hostStatus = normalizeHostStatus(status)
      publish()
      if (hostStatus === 'ready') input.connection.reconnect()
    })
    // The bridge hook may update the Store before this passive effect starts.
    publish()
  }

  const stopSubscriptions = () => {
    windowObservationGeneration += 1
    stopApprovalSubscription?.()
    stopWindowSubscription?.()
    stopHostSubscription?.()
    stopStateSubscription?.()
    stopWindowSubscription = undefined
    stopApprovalSubscription = undefined
    stopHostSubscription = undefined
    stopStateSubscription = undefined
    hostStatus = 'unknown'
    publish()
  }

  const runWindowCommand = async (
    action: (() => Promise<void>) | undefined,
    unavailableMessage: string,
  ): Promise<HbsFrontendResult<void>> => {
    if (!action) {
      return frontendFailure<void>('unavailable', unavailableMessage)
    }
    try {
      await action()
      return frontendSuccess<void>(undefined)
    } catch (error) {
      reportAdapterError('Desktop window command', error)
      return frontendFailure<void>(
        'unavailable',
        'The desktop window command could not be completed.',
        true,
      )
    }
  }

  const appWindow = Object.freeze({
    getSnapshot: () => appWindowSnapshot,
    subscribe: (listener: () => void) => {
      appWindowListeners.add(listener)
      return () => appWindowListeners.delete(listener)
    },
    minimize: () => runWindowCommand(
      input.host.minimize,
      'Window minimize is unavailable.',
    ),
    toggleMaximized: () => runWindowCommand(
      input.host.maximize,
      'Window maximize is unavailable.',
    ),
    requestClose: () => {
      try {
        void input.host.close?.().catch((error) => {
          reportAdapterError('Desktop window close request', error)
        })
      } catch (error) {
        reportAdapterError('Desktop window close request', error)
      }
    },
  })

  const connection = Object.freeze({
    getSnapshot: () => connectionSnapshot,
    subscribe: (listener: () => void) => {
      connectionListeners.add(listener)
      return () => connectionListeners.delete(listener)
    },
    reconnect: () => {
      try {
        input.connection.reconnect()
      } catch (error) {
        reportAdapterError('Reconnect request', error)
      }
    },
    restartHost: async () => {
      if (!input.host.restartWorkbenchBridge) {
        return frontendFailure<void>(
          'unavailable',
          'The HBS host cannot be restarted in this environment.',
        )
      }
      try {
        await input.host.restartWorkbenchBridge()
        return frontendSuccess<void>(undefined)
      } catch (error) {
        reportAdapterError('Host restart request', error)
        return frontendFailure<void>(
          'unavailable',
          'The HBS host could not be restarted.',
          true,
        )
      }
    },
  })

  const workspaces = Object.freeze({
    getSnapshot: () => workspaceSnapshot,
    subscribe: (listener: () => void) => {
      workspaceListeners.add(listener)
      return () => workspaceListeners.delete(listener)
    },
    activate: async (request: Readonly<{
      workspaceId: string
    }>) => {
      const decoded = decodeWorkspaceActivationRequest(request)
      if (!decoded.ok) {
        return frontendFailure<HbsWorkspaceView>(
          'invalid_input',
          decoded.message,
        )
      }
      const { workspaceId } = decoded.value
      const state = input.state.getState()
      const target = state.workspaces.find((workspace) => workspace.id === workspaceId)
      if (!target) {
        return frontendFailure<HbsWorkspaceView>(
          'not_found',
          'The requested workspace is not registered.',
        )
      }
      try {
        const availableTarget = await input.workspace.resolveAvailable(target)
        if (!availableTarget) {
          return frontendFailure<HbsWorkspaceView>(
            'unavailable',
            'The workspace path is unavailable.',
            true,
          )
        }
        const result = await input.workspace.activate({
          workspace: availableTarget,
        })
        if (!result.committed || !result.workspace) {
          return frontendFailure<HbsWorkspaceView>(
            'cancelled',
            'Workspace activation was cancelled.',
          )
        }
        return frontendSuccess(toWorkspaceView(result.workspace))
      } catch (error) {
        reportAdapterError('Workspace activation', error)
        return frontendFailure<HbsWorkspaceView>(
          'unavailable',
          'The workspace could not be activated.',
          true,
        )
      }
    },
  })

  const pickAndRegisterWorkspace = input.workspace.pickAndRegister
  const workspaceRegistration = pickAndRegisterWorkspace
    ? Object.freeze({
        pickAndRegister: async (): Promise<
          HbsFrontendResult<HbsWorkspaceRegistrationOutcome>
        > => {
          try {
            const registeredWorkspace = await pickAndRegisterWorkspace()
            if (!registeredWorkspace) {
              return frontendSuccess(Object.freeze({ status: 'cancelled' as const }))
            }

            // Registration owns the Store update. Re-read it before resolving so
            // every frontend observes the required workspace snapshot first.
            publish()
            const registeredView = workspaceSnapshot.items.find(
              (workspace) => workspace.id === registeredWorkspace.id,
            )
            if (!registeredView) {
              return frontendFailure<HbsWorkspaceRegistrationOutcome>(
                'unavailable',
                'The selected workspace could not be registered.',
                true,
              )
            }

            return frontendSuccess(Object.freeze({
              status: 'registered' as const,
              workspace: registeredView,
            }))
          } catch (error) {
            reportAdapterError('Workspace registration', error)
            return frontendFailure<HbsWorkspaceRegistrationOutcome>(
              'unavailable',
              'The workspace picker could not be completed.',
              true,
            )
          }
        },
      })
    : undefined

  const sessions = Object.freeze({
    getSnapshot: () => sessionSnapshot,
    subscribe: (listener: () => void) => {
      sessionListeners.add(listener)
      return () => sessionListeners.delete(listener)
    },
    beginDraft: async () => {
      try {
        const outcome = await input.session.beginDraft()
        if (outcome === 'superseded') {
          return frontendFailure<void>(
            'cancelled',
            'A newer conversation selection replaced this request.',
          )
        }
        if (outcome === 'unavailable') {
          return frontendFailure<void>(
            'unavailable',
            'A new conversation could not be prepared.',
            true,
          )
        }
        if (input.state.getState().currentSessionId !== null) {
          return frontendFailure<void>(
            'cancelled',
            'The active conversation changed while preparing a draft.',
          )
        }
        return frontendSuccess<void>(undefined)
      } catch (error) {
        reportAdapterError('New conversation preparation', error)
        return frontendFailure<void>(
          'unavailable',
          'A new conversation could not be prepared.',
          true,
        )
      }
    },
    activate: async (rawRequest: unknown) => {
      const decoded = decodeIdentifierRequest(
        rawRequest,
        'sessionId',
        'The conversation activation request is invalid.',
        'The conversation identifier is invalid.',
      )
      if (!decoded.ok) {
        return frontendFailure<HbsSessionView>('invalid_input', decoded.message)
      }
      const sessionId = decoded.value.identifier
      const state = input.state.getState()
      const target = state.sessions.find((session) => session.id === sessionId)
      if (!target) {
        return frontendFailure<HbsSessionView>(
          'not_found',
          'The requested conversation is not available.',
        )
      }
      try {
        const outcome = await input.session.activate({ sessionId })
        if (outcome === 'superseded') {
          return frontendFailure<HbsSessionView>(
            'cancelled',
            'Session activation was superseded by a newer selection.',
          )
        }
        if (outcome === 'unavailable') {
          return frontendFailure<HbsSessionView>(
            'unavailable',
            'The conversation could not be loaded.',
            true,
          )
        }
        const latestState = input.state.getState()
        const latestTarget = latestState.sessions.find(
          (session) => session.id === sessionId,
        )
        if (latestState.currentSessionId !== sessionId || !latestTarget) {
          return frontendFailure<HbsSessionView>(
            'unavailable',
            'The activated conversation is no longer available.',
            true,
          )
        }
        return frontendSuccess(toSessionView(latestTarget))
      } catch (error) {
        reportAdapterError('Conversation activation', error)
        return frontendFailure<HbsSessionView>(
          'unavailable',
          'The conversation could not be loaded.',
          true,
        )
      }
    },
  })

  const conversation = Object.freeze({
    getSnapshot: () => conversationSnapshot,
    subscribe: (listener: () => void) => {
      conversationListeners.add(listener)
      return () => conversationListeners.delete(listener)
    },
    send: async (rawRequest: unknown) => {
      const decoded = decodeFrontendConversationSendInput(rawRequest)
      if (!decoded.ok) {
        return frontendFailure<HbsConversationSendReceipt>(
          'invalid_input',
          decoded.message,
        )
      }
      const request = decoded.value

      if (request.target.kind === 'session') {
        const targetSessionId = request.target.sessionId
        const state = input.state.getState()
        if (!state.sessions.some((session) => session.id === targetSessionId)) {
          return frontendFailure<HbsConversationSendReceipt>(
            'not_found',
            'The requested conversation is not available.',
          )
        }
        if (state.conversation.sessionId !== targetSessionId) {
          return frontendFailure<HbsConversationSendReceipt>(
            'not_ready',
            'The requested conversation is not active.',
          )
        }
        if (state.conversation.activity === 'in_progress') {
          return frontendFailure<HbsConversationSendReceipt>(
            'not_ready',
            'The conversation is already processing a turn.',
            true,
          )
        }
      }

      try {
        const outcome = await input.conversation.send(request)
        if (outcome.status === 'admitted') {
          return frontendSuccess(outcome.receipt)
        }
        console.warn('[FrontendRuntime] Message admission was rejected.', {
          status: outcome.status,
          message: outcome.message,
        })
        return frontendFailure<HbsConversationSendReceipt>(
          outcome.status,
          publicConversationFailureMessage(outcome.status),
          outcome.retryable === true,
        )
      } catch (error) {
        reportAdapterError('Message admission', error)
        return frontendFailure<HbsConversationSendReceipt>(
          'unavailable',
          'The message could not be admitted.',
          true,
        )
      }
    },
    stop: async (rawRequest: unknown) => {
      const decoded = decodeIdentifierRequest(
        rawRequest,
        'sessionId',
        'The conversation stop request is invalid.',
        'The conversation identifier is invalid.',
      )
      if (!decoded.ok) {
        return frontendFailure<void>('invalid_input', decoded.message)
      }
      const sessionId = decoded.value.identifier
      const state = input.state.getState().conversation
      if (!state.sessionId || state.sessionId !== sessionId) {
        return frontendFailure<void>(
          'not_ready',
          'The requested conversation is not active.',
        )
      }
      if (state.activity === 'idle') return frontendSuccess<void>(undefined)
      try {
        const outcome = await input.conversation.stop({ sessionId })
        if (outcome === 'not_active') {
          return frontendFailure<void>(
            'cancelled',
            'The active conversation changed before it could be stopped.',
          )
        }
        if (outcome === 'unavailable') {
          return frontendFailure<void>(
            'unavailable',
            'Conversation stop is unavailable.',
            true,
          )
        }
        return frontendSuccess<void>(undefined)
      } catch (error) {
        reportAdapterError('Conversation stop', error)
        return frontendFailure<void>(
          'unavailable',
          'The conversation could not be stopped.',
          true,
        )
      }
    },
  })

  const conversationHistoryControl = input.conversationHistory
  const conversationHistory = conversationHistoryControl
    ? Object.freeze({
        getSnapshot: () => conversationHistorySnapshot,
        subscribe: (listener: () => void) => {
          conversationHistoryListeners.add(listener)
          return () => conversationHistoryListeners.delete(listener)
        },
        loadEarlier: async (rawRequest: Readonly<{ sessionId: string }>) => {
          const decoded = decodeConversationHistoryLoadRequest(rawRequest)
          if (!decoded.ok) {
            return frontendFailure<void>('invalid_input', decoded.message)
          }
          const { sessionId } = decoded.value
          const state = input.state.getState()
          if (!state.sessions.some((session) => session.id === sessionId)) {
            return frontendFailure<void>(
              'not_found',
              'The requested conversation is not available.',
            )
          }
          const history = readConversationHistorySnapshot()
          if (history.sessionId !== sessionId) {
            return frontendFailure<void>(
              'not_ready',
              'The requested conversation is not active.',
            )
          }
          if (history.loadingEarlier) {
            return frontendFailure<void>(
              'not_ready',
              'Earlier conversation messages are already loading.',
              true,
            )
          }
          if (!history.hasEarlier) return frontendSuccess<void>(undefined)

          try {
            const outcome = await conversationHistoryControl.loadEarlier({ sessionId })
            publish()
            if (outcome === 'busy') {
              return frontendFailure<void>(
                'not_ready',
                'Conversation history is changing. Try again shortly.',
                true,
              )
            }
            if (outcome === 'already_loading') {
              return frontendFailure<void>(
                'not_ready',
                'Earlier conversation messages are already loading.',
                true,
              )
            }
            if (outcome === 'superseded') {
              return frontendFailure<void>(
                'cancelled',
                'Conversation history loading was superseded by a newer action.',
              )
            }
            if (outcome === 'unavailable') {
              return frontendFailure<void>(
                'unavailable',
                'Earlier conversation messages could not be loaded.',
                true,
              )
            }
            if (
              conversationHistorySnapshot.sessionId !== sessionId
              || conversationHistorySnapshot.loadingEarlier
            ) {
              return frontendFailure<void>(
                'cancelled',
                'The active conversation changed while loading its history.',
              )
            }
            return frontendSuccess<void>(undefined)
          } catch (error) {
            reportAdapterError('Conversation history loading', error)
            return frontendFailure<void>(
              'unavailable',
              'Earlier conversation messages could not be loaded.',
              true,
            )
          }
        },
      })
    : undefined

  const models = Object.freeze({
    getSnapshot: () => modelsSnapshot,
    subscribe: (listener: () => void) => {
      modelListeners.add(listener)
      return () => modelListeners.delete(listener)
    },
    select: async (rawRequest: unknown) => {
      const decoded = decodeIdentifierRequest(
        rawRequest,
        'modelId',
        'The model selection request is invalid.',
        'The model identifier is invalid.',
      )
      if (!decoded.ok) {
        return frontendFailure<HbsModelView>('invalid_input', decoded.message)
      }
      const modelId = decoded.value.identifier
      const initialTarget = modelsSnapshot.items.find((model) => model.id === modelId)
      if (!initialTarget) {
        return frontendFailure<HbsModelView>('not_found', 'The requested model was not found.')
      }
      if (!input.model) {
        return frontendFailure<HbsModelView>(
          'unavailable',
          'Model selection is unavailable.',
          true,
        )
      }

      try {
        const outcome = await input.model.select({ modelId })
        if (outcome === 'superseded') {
          return frontendFailure<HbsModelView>(
            'cancelled',
            'A newer model selection replaced this request.',
          )
        }
        if (outcome === 'unavailable') {
          return frontendFailure<HbsModelView>(
            'unavailable',
            'The model selection could not be saved.',
            true,
          )
        }

        const current = readModelsSnapshot()
        const selected = current.items.find((model) => model.id === modelId)
        if (!selected) {
          return frontendFailure<HbsModelView>(
            'unavailable',
            'The selected model is no longer available.',
            true,
          )
        }
        if (current.selectedModelId !== modelId) {
          return frontendFailure<HbsModelView>(
            'cancelled',
            'The active model changed before selection completed.',
          )
        }
        return frontendSuccess(selected)
      } catch (error) {
        reportAdapterError('Model selection', error)
        return frontendFailure<HbsModelView>(
          'unavailable',
          'The model could not be selected.',
          true,
        )
      }
    },
  })

  const clarifications = input.clarification
    ? createLegacyClarificationCapability({
        getSnapshot: () => clarificationsSnapshot,
        subscribe: (listener: () => void) => {
          clarificationListeners.add(listener)
          return () => clarificationListeners.delete(listener)
        },
        control: input.clarification,
        diagnostic: reportAdapterError,
      })
    : undefined

  return Object.freeze({
    client: Object.freeze({
      contractVersion: 1,
      capabilities: Object.freeze({
        ...(input.contextPolicy ? { contextPolicyV1: input.contextPolicy } : {}),
        ...(input.documents ? { documentsV1: input.documents } : {}),
        ...(clarifications ? { clarificationsV1: clarifications } : {}),
        ...(input.approval ? { approvalsV1: input.approval.capability } : {}),
        ...(conversationHistory ? { conversationHistoryV1: conversationHistory } : {}),
        ...(workspaceRegistration ? { workspaceRegistrationV1: workspaceRegistration } : {}),
      }),
      appWindow,
      connection,
      workspaces,
      sessions,
      conversation,
      models,
    }),
    attach: () => {
      attachCount += 1
      if (attachCount === 1) startSubscriptions()
      let released = false
      return () => {
        if (released) return
        released = true
        attachCount = Math.max(0, attachCount - 1)
        if (attachCount === 0) stopSubscriptions()
      }
    },
  })
}
