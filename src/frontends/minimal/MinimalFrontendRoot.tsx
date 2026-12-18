// SPDX-License-Identifier: MPL-2.0
import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type FormEvent,
  type ReactElement,
} from 'react'
import {
  useHbsAppWindow,
  useHbsAppWindowActions,
  useHbsApprovalActionsV1,
  useHbsApprovalsV1,
  useHbsConnection,
  useHbsConnectionActions,
  useHbsClarificationActionsV1,
  useHbsClarificationsV1,
  useHbsConversation,
  useHbsConversationActions,
  useHbsConversationHistoryActionsV1,
  useHbsConversationHistoryV1,
  useHbsModelActions,
  useHbsModels,
  useHbsSessionActions,
  useHbsSessions,
  useHbsWorkspaceActions,
  useHbsWorkspaceRegistrationActionsV1,
  useHbsWorkspaces,
  type HbsConversationSendTarget,
  type HbsConversationHistoryCapabilityV1,
  type HbsFrontendClient,
  type HbsModelView,
  type HbsSessionView,
  type HbsWorkspaceRegistrationCapabilityV1,
  type HbsWorkspaceView,
} from '@hongbaoshu/frontend-api/experimental'
import { MinimalApprovalPanel } from './MinimalApprovalPanel'
import { MinimalClarificationPanel } from './MinimalClarificationPanel'
import './minimal.css'

function statusLabel(value: string) {
  return value.replaceAll('_', ' ')
}

export function applyMinimalDocumentLanguage(
  documentElement: Pick<HTMLElement, 'lang'>,
): () => void {
  const previousLanguage = documentElement.lang
  documentElement.lang = 'en'
  return () => {
    documentElement.lang = previousLanguage
  }
}

export async function runMinimalResultAction(
  action: () => Promise<{ readonly ok: boolean; readonly error?: Readonly<{ message: string }> }>,
  reportError: ((message: string | null) => void) | undefined,
  fallbackMessage: string,
): Promise<boolean> {
  reportError?.(null)
  try {
    const result = await action()
    if (result.ok) return true
    reportError?.(result.error?.message ?? fallbackMessage)
  } catch {
    reportError?.(fallbackMessage)
  }
  return false
}

export function minimalConversationTarget({
  activeSessionId,
  conversationSessionId,
}: Readonly<{
  activeSessionId: string | null
  conversationSessionId: string | null
}>): HbsConversationSendTarget {
  return activeSessionId && activeSessionId === conversationSessionId
    ? { kind: 'session', sessionId: activeSessionId }
    : { kind: 'new' }
}

export async function submitMinimalMessage({
  actions,
  activeSessionId,
  conversationSessionId,
  text,
  clearSubmittedText,
  reportError,
}: Readonly<{
  actions: Pick<HbsFrontendClient['conversation'], 'send'>
  activeSessionId: string | null
  conversationSessionId: string | null
  text: string
  clearSubmittedText: () => void
  reportError: (message: string) => void
}>): Promise<void> {
  try {
    const result = await actions.send({
      target: minimalConversationTarget({ activeSessionId, conversationSessionId }),
      text,
    })
    if (result.ok) {
      clearSubmittedText()
      return
    }
    reportError(result.error.message)
  } catch {
    reportError('Unable to send message.')
  }
}

export function MinimalWorkspaceButton({
  actions,
  active,
  reportError,
  workspace,
}: Readonly<{
  actions: Pick<HbsFrontendClient['workspaces'], 'activate'>
  active: boolean
  reportError?: (message: string | null) => void
  workspace: HbsWorkspaceView
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  return (
    <button
      aria-current={active ? 'true' : undefined}
      className="minimal-frontend__selection"
      data-active={active || undefined}
      disabled={workspace.availability !== 'available'}
      type="button"
      onClick={() => void runMinimalResultAction(
        () => actions.activate({ workspaceId: workspace.id }),
        reportError,
        'Unable to activate the workspace.',
      )}
    >
      <span>{workspace.name}</span>
      <small>{workspace.path}</small>
    </button>
  )
}

export function MinimalAddWorkspaceButton({
  actions,
  reportError,
}: Readonly<{
  actions: Pick<HbsWorkspaceRegistrationCapabilityV1, 'pickAndRegister'>
  reportError: (message: string | null) => void
}>): ReactElement {
  const [isRegistering, setIsRegistering] = useState(false)
  const pendingRef = useRef(false)

  const pickAndRegister = async () => {
    if (pendingRef.current) return
    pendingRef.current = true
    setIsRegistering(true)
    reportError(null)
    try {
      const result = await actions.pickAndRegister()
      if (!result.ok) reportError(result.error.message)
    } catch {
      reportError('Unable to add workspace.')
    } finally {
      pendingRef.current = false
      setIsRegistering(false)
    }
  }

  return (
    <button
      aria-busy={isRegistering}
      className="minimal-frontend__add-workspace"
      disabled={isRegistering}
      type="button"
      onClick={() => void pickAndRegister()}
    >
      {isRegistering ? 'Adding…' : 'Add workspace'}
    </button>
  )
}

export function MinimalSessionButton({
  actions,
  active,
  reportError,
  session,
}: Readonly<{
  actions: Pick<HbsFrontendClient['sessions'], 'activate'>
  active: boolean
  reportError?: (message: string | null) => void
  session: HbsSessionView
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  return (
    <button
      aria-current={active ? 'page' : undefined}
      className="minimal-frontend__selection"
      data-active={active || undefined}
      type="button"
      onClick={() => void runMinimalResultAction(
        () => actions.activate({ sessionId: session.id }),
        reportError,
        'Unable to open the conversation.',
      )}
    >
      <span>{session.title}</span>
      <small>
        {session.messageCount} {session.messageCount === 1 ? 'message' : 'messages'}
        {session.archived ? ' · archived' : ''}
      </small>
    </button>
  )
}

export function MinimalModelButton({
  actions,
  active,
  reportError,
  model,
}: Readonly<{
  actions: Pick<HbsFrontendClient['models'], 'select'>
  active: boolean
  reportError?: (message: string | null) => void
  model: HbsModelView
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  return (
    <button
      aria-pressed={active}
      className="minimal-frontend__selection"
      data-active={active || undefined}
      type="button"
      onClick={() => void runMinimalResultAction(
        () => actions.select({ modelId: model.id }),
        reportError,
        'Unable to select the model.',
      )}
    >
      <span>{model.name}</span>
      <small>{model.description || model.source.name}</small>
    </button>
  )
}

export function MinimalStopButton({
  actions,
  reportError,
  sessionId,
}: Readonly<{
  actions: Pick<HbsFrontendClient['conversation'], 'stop'>
  reportError?: (message: string | null) => void
  sessionId: string
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  return (
    <button
      className="minimal-frontend__stop"
      type="button"
      onClick={() => void runMinimalResultAction(
        () => actions.stop({ sessionId }),
        reportError,
        'Unable to stop the response.',
      )}
    >
      Stop response
    </button>
  )
}

export function MinimalLoadEarlierButton({
  actions,
  loadingEarlier,
  reportError,
  sessionId,
}: Readonly<{
  actions: Pick<HbsConversationHistoryCapabilityV1, 'loadEarlier'>
  loadingEarlier: boolean
  reportError: (message: string | null) => void
  sessionId: string
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadEarlier = async () => {
    if (pendingRef.current || loadingEarlier) return
    pendingRef.current = true
    setPending(true)
    reportError(null)
    try {
      const result = await actions.loadEarlier({ sessionId })
      if (mountedRef.current && !result.ok) reportError(result.error.message)
    } catch {
      if (mountedRef.current) reportError('Unable to load earlier messages.')
    } finally {
      pendingRef.current = false
      if (mountedRef.current) setPending(false)
    }
  }

  const loading = pending || loadingEarlier
  return (
    <button
      aria-busy={loading}
      className="minimal-frontend__load-earlier"
      disabled={loading}
      type="button"
      onClick={() => void loadEarlier()}
    >
      {loading ? 'Loading earlier messages…' : 'Load earlier messages'}
    </button>
  )
}

export function MinimalMinimizeWindowButton({
  actions,
  available,
  reportError,
}: Readonly<{
  actions: Pick<HbsFrontendClient['appWindow'], 'minimize'>
  available: boolean
  reportError?: (message: string | null) => void
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  return (
    <button
      aria-label="Minimize window"
      disabled={!available}
      title="Minimize"
      type="button"
      onClick={() => void runMinimalResultAction(
        () => actions.minimize(),
        reportError,
        'Unable to minimize the window.',
      )}
    >
      <span aria-hidden="true">−</span>
    </button>
  )
}

export function MinimalToggleMaximizedWindowButton({
  actions,
  available,
  isMaximized,
  reportError,
}: Readonly<{
  actions: Pick<HbsFrontendClient['appWindow'], 'toggleMaximized'>
  available: boolean
  isMaximized: boolean
  reportError?: (message: string | null) => void
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  return (
    <button
      aria-label={isMaximized ? 'Restore window' : 'Maximize window'}
      disabled={!available}
      title={isMaximized ? 'Restore' : 'Maximize'}
      type="button"
      onClick={() => void runMinimalResultAction(
        () => actions.toggleMaximized(),
        reportError,
        'Unable to resize the window.',
      )}
    >
      <span aria-hidden="true">{isMaximized ? '❐' : '□'}</span>
    </button>
  )
}

export function MinimalCloseWindowButton({
  actions,
  available,
}: Readonly<{
  actions: Pick<HbsFrontendClient['appWindow'], 'requestClose'>
  available: boolean
}>): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>> {
  return (
    <button
      aria-label="Close window"
      className="minimal-frontend__window-close"
      disabled={!available}
      title="Close"
      type="button"
      onClick={actions.requestClose}
    >
      <span aria-hidden="true">×</span>
    </button>
  )
}

export function MinimalFrontendRoot(): ReactElement {
  useEffect(() => applyMinimalDocumentLanguage(document.documentElement), [])
  const appWindow = useHbsAppWindow()
  const appWindowActions = useHbsAppWindowActions()
  const approvals = useHbsApprovalsV1()
  const approvalActions = useHbsApprovalActionsV1()
  const connection = useHbsConnection()
  const connectionActions = useHbsConnectionActions()
  const clarifications = useHbsClarificationsV1()
  const clarificationActions = useHbsClarificationActionsV1()
  const conversation = useHbsConversation()
  const conversationActions = useHbsConversationActions()
  const conversationHistory = useHbsConversationHistoryV1()
  const conversationHistoryActions = useHbsConversationHistoryActionsV1()
  const models = useHbsModels()
  const modelActions = useHbsModelActions()
  const sessions = useHbsSessions()
  const sessionActions = useHbsSessionActions()
  const workspaces = useHbsWorkspaces()
  const workspaceActions = useHbsWorkspaceActions()
  const workspaceRegistrationActions = useHbsWorkspaceRegistrationActionsV1()
  const [composerText, setComposerText] = useState('')
  const [composerError, setComposerError] = useState<string | null>(null)
  const [newConversationError, setNewConversationError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [isBeginningDraft, setIsBeginningDraft] = useState(false)
  const [isSending, setIsSending] = useState(false)

  const handleBeginDraft = async () => {
    if (isBeginningDraft) return
    setIsBeginningDraft(true)
    setNewConversationError(null)
    try {
      const result = await sessionActions.beginDraft()
      if (!result.ok) setNewConversationError(result.error.message)
    } catch {
      setNewConversationError('Unable to start a new conversation.')
    } finally {
      setIsBeginningDraft(false)
    }
  }

  const handleComposerSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isSending || composerText.trim().length === 0) return

    const submittedText = composerText
    setComposerError(null)
    setIsSending(true)
    try {
      await submitMinimalMessage({
        actions: conversationActions,
        activeSessionId: sessions.activeSessionId,
        conversationSessionId: conversation.sessionId,
        text: submittedText,
        clearSubmittedText: () => {
          setComposerText((currentText) => (
            currentText === submittedText ? '' : currentText
          ))
        },
        reportError: setComposerError,
      })
    } finally {
      setIsSending(false)
    }
  }

  return (
    <main className="minimal-frontend">
      <div
        className="minimal-frontend__titlebar"
        data-window-controls-available={appWindow.controlsAvailable}
      >
        <span className="minimal-frontend__titlebar-label">HBS / Minimal</span>
        <div className="minimal-frontend__window-actions" aria-label="Window controls">
          <MinimalMinimizeWindowButton
            actions={appWindowActions}
            available={appWindow.controlsAvailable}
            reportError={setActionError}
          />
          <MinimalToggleMaximizedWindowButton
            actions={appWindowActions}
            available={appWindow.controlsAvailable}
            isMaximized={appWindow.isMaximized}
            reportError={setActionError}
          />
          <MinimalCloseWindowButton
            actions={appWindowActions}
            available={appWindow.controlsAvailable}
          />
        </div>
      </div>

      <header className="minimal-frontend__header">
        <div>
          <p className="minimal-frontend__eyebrow">Independent React consumer</p>
          <h1>Minimal HBS frontend</h1>
          <p className="minimal-frontend__intro">
            An independent contract sample built without HBS internal UI modules.
          </p>
        </div>

        <div className="minimal-frontend__connection-panel">
          <div className="minimal-frontend__status-row">
            <span
              className="minimal-frontend__status"
              data-connection-status={connection.status}
            >
              {statusLabel(connection.status)}
            </span>
            <span className="minimal-frontend__host-status">
              Host: {statusLabel(connection.hostStatus)}
            </span>
          </div>
          <div className="minimal-frontend__actions">
            <button type="button" onClick={connectionActions.reconnect}>
              Reconnect
            </button>
            {connection.canRestartHost ? (
              <button
                className="minimal-frontend__button--secondary"
                type="button"
                onClick={() => void runMinimalResultAction(
                  connectionActions.restartHost,
                  setActionError,
                  'Unable to restart the HBS host.',
                )}
              >
                Restart host
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {actionError ? (
        <p className="minimal-frontend__global-error" role="alert">{actionError}</p>
      ) : null}

      <div className="minimal-frontend__layout">
        <aside className="minimal-frontend__sidebar" aria-label="Workspace controls">
          <section className="minimal-frontend__panel" aria-labelledby="minimal-workspaces">
            <div className="minimal-frontend__panel-heading">
              <h2 id="minimal-workspaces">Workspaces</h2>
              {workspaceRegistrationActions ? (
                <MinimalAddWorkspaceButton
                  actions={workspaceRegistrationActions}
                  reportError={setActionError}
                />
              ) : null}
            </div>
            {workspaces.items.length === 0 ? (
              <p className="minimal-frontend__empty">No workspaces are available.</p>
            ) : (
              <div className="minimal-frontend__list">
                {workspaces.items.map((workspace) => {
                  const active = workspaces.activeWorkspaceId === workspace.id
                  return (
                    <MinimalWorkspaceButton
                      key={workspace.id}
                      actions={workspaceActions}
                      active={active}
                      reportError={setActionError}
                      workspace={workspace}
                    />
                  )
                })}
              </div>
            )}
          </section>

          <section className="minimal-frontend__panel" aria-labelledby="minimal-sessions">
            <div className="minimal-frontend__panel-heading">
              <h2 id="minimal-sessions">Conversations</h2>
              <button
                aria-busy={isBeginningDraft}
                className="minimal-frontend__new-conversation"
                disabled={isBeginningDraft}
                type="button"
                onClick={() => void handleBeginDraft()}
              >
                {isBeginningDraft ? 'Starting…' : 'New Conversation'}
              </button>
            </div>
            {newConversationError ? (
              <p className="minimal-frontend__action-error" role="alert">
                {newConversationError}
              </p>
            ) : null}
            {sessions.items.length === 0 ? (
              <p className="minimal-frontend__empty">No conversations yet.</p>
            ) : (
              <div className="minimal-frontend__list">
                {sessions.items.map((session) => {
                  const active = sessions.activeSessionId === session.id
                  return (
                    <MinimalSessionButton
                      key={session.id}
                      actions={sessionActions}
                      active={active}
                      reportError={setActionError}
                      session={session}
                    />
                  )
                })}
              </div>
            )}
          </section>

          <section className="minimal-frontend__panel" aria-labelledby="minimal-models">
            <h2 id="minimal-models">Models</h2>
            {models.items.length === 0 ? (
              <p className="minimal-frontend__empty">No selectable models.</p>
            ) : (
              <div className="minimal-frontend__list">
                {models.items.map((model) => {
                  const active = models.selectedModelId === model.id
                  return (
                    <MinimalModelButton
                      key={model.id}
                      actions={modelActions}
                      active={active}
                      reportError={setActionError}
                      model={model}
                    />
                  )
                })}
              </div>
            )}
          </section>
        </aside>

        <section className="minimal-frontend__conversation" aria-labelledby="minimal-messages">
          <div className="minimal-frontend__conversation-header">
            <div>
              <p className="minimal-frontend__eyebrow">Active conversation</p>
              <h2 id="minimal-messages">Messages</h2>
            </div>
            {conversation.activity === 'in_progress' && conversation.sessionId ? (
              <MinimalStopButton
                actions={conversationActions}
                reportError={setActionError}
                sessionId={conversation.sessionId}
              />
            ) : null}
          </div>

          {conversation.sessionId
            && conversationHistory?.sessionId === conversation.sessionId
            && conversationHistory.hasEarlier
            && conversationHistoryActions ? (
              <MinimalLoadEarlierButton
                key={conversation.sessionId}
                actions={conversationHistoryActions}
                loadingEarlier={conversationHistory.loadingEarlier}
                reportError={setActionError}
                sessionId={conversation.sessionId}
              />
            ) : null}

          {conversation.items.length === 0 ? (
            <div className="minimal-frontend__conversation-empty">
              <p>Select a conversation to see its current message window.</p>
            </div>
          ) : (
            <div className="minimal-frontend__messages">
              {conversation.items.map((message) => (
                <article
                  key={message.id}
                  className="minimal-frontend__message"
                  data-message-role={message.role}
                  data-message-status={message.status}
                >
                  <div className="minimal-frontend__message-meta">
                    <strong>{message.role}</strong>
                    <span>{statusLabel(message.status)}</span>
                  </div>
                  <p>{message.text || '(No text projection available)'}</p>
                  {message.error ? (
                    <p className="minimal-frontend__message-error" role="alert">
                      {message.error.message}
                    </p>
                  ) : null}
                </article>
              ))}
            </div>
          )}

          {clarifications?.current && clarificationActions ? (
            <MinimalClarificationPanel
              key={clarifications.current.id}
              actions={clarificationActions}
              clarification={clarifications.current}
            />
          ) : null}

          {approvals?.current && approvalActions ? (
            <MinimalApprovalPanel
              key={approvals.current.id}
              actions={approvalActions}
              approval={approvals.current}
            />
          ) : null}

          <form className="minimal-frontend__composer" onSubmit={handleComposerSubmit}>
            <label htmlFor="minimal-conversation-message">Message</label>
            <textarea
              id="minimal-conversation-message"
              aria-describedby={composerError ? 'minimal-composer-error' : undefined}
              disabled={isSending}
              placeholder="Write a plain-text message"
              rows={4}
              value={composerText}
              onChange={(event) => setComposerText(event.currentTarget.value)}
            />
            {composerError ? (
              <p
                id="minimal-composer-error"
                className="minimal-frontend__action-error"
                role="alert"
              >
                {composerError}
              </p>
            ) : null}
            <div className="minimal-frontend__composer-actions">
              <button
                aria-busy={isSending}
                disabled={isSending || composerText.trim().length === 0}
                type="submit"
              >
                {isSending ? 'Sending…' : 'Send message'}
              </button>
            </div>
          </form>
        </section>
      </div>
    </main>
  )
}

export const SelectedFrontend = MinimalFrontendRoot
