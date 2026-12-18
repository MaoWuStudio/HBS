// SPDX-License-Identifier: Apache-2.0
import {
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
  type PropsWithChildren,
} from 'react'
import type {
  HbsApprovalsView,
  HbsClarificationsView,
  HbsConnectionView,
  HbsConversationHistoryView,
  HbsFrontendClient,
} from './client.js'

const ABSENT_APPROVALS_VIEW: HbsApprovalsView = Object.freeze({
  current: null,
})
const ABSENT_CLARIFICATIONS_VIEW: HbsClarificationsView = Object.freeze({
  current: null,
})
const ABSENT_CONVERSATION_HISTORY_VIEW: HbsConversationHistoryView = Object.freeze({
  sessionId: null,
  hasEarlier: false,
  loadingEarlier: false,
})
const subscribeToNothing = () => () => undefined
const readAbsentApprovals = () => ABSENT_APPROVALS_VIEW
const readAbsentClarifications = () => ABSENT_CLARIFICATIONS_VIEW
const readAbsentConversationHistory = () => ABSENT_CONVERSATION_HISTORY_VIEW

const HbsFrontendClientContext = createContext<HbsFrontendClient | null>(null)

export interface HbsFrontendProviderProps extends PropsWithChildren {
  readonly client: HbsFrontendClient
}

export function HbsFrontendProvider({
  children,
  client,
}: HbsFrontendProviderProps) {
  return (
    <HbsFrontendClientContext.Provider value={client}>
      {children}
    </HbsFrontendClientContext.Provider>
  )
}

export function useHbsFrontendClient(): HbsFrontendClient {
  const client = useContext(HbsFrontendClientContext)
  if (!client) {
    throw new Error('HbsFrontendProvider is required.')
  }
  return client
}

export function useHbsAppWindow() {
  const client = useHbsFrontendClient()
  return useSyncExternalStore(
    client.appWindow.subscribe,
    client.appWindow.getSnapshot,
    client.appWindow.getSnapshot,
  )
}

export function useHbsAppWindowActions() {
  const client = useHbsFrontendClient()
  return useMemo(() => Object.freeze({
    minimize: () => client.appWindow.minimize(),
    toggleMaximized: () => client.appWindow.toggleMaximized(),
    requestClose: () => client.appWindow.requestClose(),
  }), [client])
}

export function useHbsConnection(): HbsConnectionView {
  const client = useHbsFrontendClient()
  return useSyncExternalStore(
    client.connection.subscribe,
    client.connection.getSnapshot,
    client.connection.getSnapshot,
  )
}

export function useHbsConnectionActions() {
  const client = useHbsFrontendClient()
  return useMemo(() => Object.freeze({
    reconnect: () => client.connection.reconnect(),
    restartHost: () => client.connection.restartHost(),
  }), [client])
}

/** Returns null when this runtime does not implement clarifications-v1. */
export function useHbsClarificationsV1(): HbsClarificationsView | null {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.clarificationsV1
  const snapshot = useSyncExternalStore(
    capability?.subscribe ?? subscribeToNothing,
    capability?.getSnapshot ?? readAbsentClarifications,
    capability?.getSnapshot ?? readAbsentClarifications,
  )
  return capability ? snapshot : null
}

/** Returns null when this runtime does not implement clarifications-v1. */
export function useHbsClarificationActionsV1() {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.clarificationsV1
  return useMemo(() => capability
    ? Object.freeze({
        submit: (input: Parameters<typeof capability.submit>[0]) => capability.submit(input),
        skip: (input: Parameters<typeof capability.skip>[0]) => capability.skip(input),
      })
    : null, [capability])
}

/** Returns null when this runtime does not implement approvals-v1. */
export function useHbsApprovalsV1(): HbsApprovalsView | null {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.approvalsV1
  const snapshot = useSyncExternalStore(
    capability?.subscribe ?? subscribeToNothing,
    capability?.getSnapshot ?? readAbsentApprovals,
    capability?.getSnapshot ?? readAbsentApprovals,
  )
  return capability ? snapshot : null
}

/** Returns null when this runtime does not implement approvals-v1. */
export function useHbsApprovalActionsV1() {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.approvalsV1
  return useMemo(() => capability
    ? Object.freeze({
        choose: (input: Parameters<typeof capability.choose>[0]) => capability.choose(input),
      })
    : null, [capability])
}

export function useHbsWorkspaces() {
  const client = useHbsFrontendClient()
  return useSyncExternalStore(
    client.workspaces.subscribe,
    client.workspaces.getSnapshot,
    client.workspaces.getSnapshot,
  )
}

export function useHbsWorkspaceActions() {
  const client = useHbsFrontendClient()
  return useMemo(() => Object.freeze({
    activate: (input: Parameters<HbsFrontendClient['workspaces']['activate']>[0]) => (
      client.workspaces.activate(input)
    ),
  }), [client])
}

/** Returns null when this runtime does not implement workspace-registration-v1. */
export function useHbsWorkspaceRegistrationActionsV1() {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.workspaceRegistrationV1
  return useMemo(() => capability
    ? Object.freeze({
        pickAndRegister: () => capability.pickAndRegister(),
      })
    : null, [capability])
}

export function useHbsSessions() {
  const client = useHbsFrontendClient()
  return useSyncExternalStore(
    client.sessions.subscribe,
    client.sessions.getSnapshot,
    client.sessions.getSnapshot,
  )
}

export function useHbsSessionActions() {
  const client = useHbsFrontendClient()
  return useMemo(() => Object.freeze({
    beginDraft: () => client.sessions.beginDraft(),
    activate: (input: Parameters<HbsFrontendClient['sessions']['activate']>[0]) => (
      client.sessions.activate(input)
    ),
  }), [client])
}

export function useHbsConversation() {
  const client = useHbsFrontendClient()
  return useSyncExternalStore(
    client.conversation.subscribe,
    client.conversation.getSnapshot,
    client.conversation.getSnapshot,
  )
}

export function useHbsConversationActions() {
  const client = useHbsFrontendClient()
  return useMemo(() => Object.freeze({
    send: (input: Parameters<HbsFrontendClient['conversation']['send']>[0]) => (
      client.conversation.send(input)
    ),
    stop: (input: Parameters<HbsFrontendClient['conversation']['stop']>[0]) => (
      client.conversation.stop(input)
    ),
  }), [client])
}

/** Returns null when this runtime does not implement conversation-history-v1. */
export function useHbsConversationHistoryV1(): HbsConversationHistoryView | null {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.conversationHistoryV1
  const snapshot = useSyncExternalStore(
    capability?.subscribe ?? subscribeToNothing,
    capability?.getSnapshot ?? readAbsentConversationHistory,
    capability?.getSnapshot ?? readAbsentConversationHistory,
  )
  return capability ? snapshot : null
}

/** Returns null when this runtime does not implement conversation-history-v1. */
export function useHbsConversationHistoryActionsV1() {
  const client = useHbsFrontendClient()
  const capability = client.capabilities.conversationHistoryV1
  return useMemo(() => capability
    ? Object.freeze({
        loadEarlier: (input: Parameters<typeof capability.loadEarlier>[0]) => (
          capability.loadEarlier(input)
        ),
      })
    : null, [capability])
}

export function useHbsModels() {
  const client = useHbsFrontendClient()
  return useSyncExternalStore(
    client.models.subscribe,
    client.models.getSnapshot,
    client.models.getSnapshot,
  )
}

export function useHbsModelActions() {
  const client = useHbsFrontendClient()
  return useMemo(() => Object.freeze({
    select: (input: Parameters<HbsFrontendClient['models']['select']>[0]) => (
      client.models.select(input)
    ),
  }), [client])
}
