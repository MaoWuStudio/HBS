// SPDX-License-Identifier: MPL-2.0
import { readChatModelSpeedTier } from '@/features/chat/models/modelSelectorPreferences'
import type {
  HbsConversationSendInput,
} from '@hongbaoshu/frontend-api/experimental'
import type {
  WorkbenchActions,
  WorkbenchState,
} from '@/app/workbenchStoreTypes'
import {
  sendChatMessage,
  type WorkbenchChatResult,
} from '@/app/workbenchBridge'
import {
  createSessionDraftFromFirstUserMessage,
  deriveChatSessionTaskDescription,
  deriveChatSessionTitle,
} from '@/features/chat/history/chatSessionLifecycle'
import { isAssistantActivityInFlight } from '@/features/chat/activity/chatSessionActivity'
import { CHAT_USER_TURN_DRAFT_VERSION } from '@shared/chat/chatUserTurnDraft'
import { readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import type { LegacyConversationSendOutcome } from './legacyFrontendClient'
import { resolvePublicLegacyModelOption } from './legacyModelProjection'

type ConversationCommandStore = Pick<
  WorkbenchState,
  | 'availableModels'
  | 'connectionStatus'
  | 'currentSessionId'
  | 'currentWorkspace'
  | 'messages'
  | 'selectedBackendType'
  | 'selectedModel'
  | 'sessions'
  | 'thinkingTier'
> & Pick<
  WorkbenchActions,
  | 'abortProvisionalSession'
  | 'addSession'
  | 'beginDraftSession'
  | 'finalizeDraftSession'
  | 'setSession'
>

export interface LegacyConversationCommandCoordinator {
  send(input: HbsConversationSendInput): Promise<LegacyConversationSendOutcome>
}

export interface LegacyConversationCommandCoordinatorDependencies {
  getState(): ConversationCommandStore
  sendChat?: typeof sendChatMessage
  createMessageId?: () => string
}

function defaultMessageId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

function workspaceScope(state: ConversationCommandStore) {
  return Object.freeze({
    id: state.currentWorkspace?.id ?? null,
    path: state.currentWorkspace?.path?.trim() ?? '',
  })
}

function sameWorkspaceScope(
  left: Readonly<{ id: string | null; path: string }>,
  right: Readonly<{ id: string | null; path: string }>,
): boolean {
  return left.id === right.id && left.path === right.path
}

function failure(
  status: Exclude<LegacyConversationSendOutcome['status'], 'admitted'>,
  message: string,
  retryable = false,
): LegacyConversationSendOutcome {
  return Object.freeze({ status, message, retryable })
}

async function abortOwnedDraft(
  dependencies: LegacyConversationCommandCoordinatorDependencies,
  sessionId: string,
  ownerToken: string,
): Promise<boolean> {
  try {
    const result = await dependencies.getState().abortProvisionalSession(sessionId, ownerToken)
    return result.aborted || result.reason === 'missing'
  } catch (error) {
    console.error('[FrontendRuntime] Failed to abort an unadopted public draft:', {
      sessionId,
      error,
    })
    return false
  }
}

/**
 * Adapts the current Renderer Store to one deliberately small public command.
 * It owns no durable state: Main remains the only session/message writer, while
 * this coordinator only protects the provisional hand-off and admission race.
 */
export function createLegacyConversationCommandCoordinator(
  dependencies: LegacyConversationCommandCoordinatorDependencies,
): LegacyConversationCommandCoordinator {
  const dispatch = dependencies.sendChat ?? sendChatMessage
  const createMessageId = dependencies.createMessageId ?? defaultMessageId
  const inFlightSessionIds = new Set<string>()
  let newSendInFlight = false

  return Object.freeze({
    send: async (input: HbsConversationSendInput): Promise<LegacyConversationSendOutcome> => {
      if (
        (input.target.kind === 'new' && newSendInFlight)
        || (
          input.target.kind === 'session'
          && inFlightSessionIds.has(input.target.sessionId)
        )
      ) {
        return failure('not_ready', 'Another message is being admitted.', true)
      }

      let lockedSessionId = input.target.kind === 'session'
        ? input.target.sessionId
        : null
      if (input.target.kind === 'new') {
        newSendInFlight = true
      } else {
        inFlightSessionIds.add(input.target.sessionId)
      }
      try {
        const initial = dependencies.getState()
        if (initial.connectionStatus !== 'connected') {
          return failure('not_ready', 'The HBS runtime is not connected.', true)
        }
        if (initial.selectedBackendType !== 'native_agent') {
          return failure(
            'unavailable',
            'The selected execution route does not support public frontend chat yet.',
          )
        }
        if (!resolvePublicLegacyModelOption(
          initial.availableModels,
          initial.selectedModel,
          initial.selectedBackendType,
        )) {
          return failure('unavailable', 'No supported Chat model is selected.', true)
        }

        let targetSessionId: string
        if (input.target.kind === 'new') {
          const expectedWorkspace = workspaceScope(initial)
          const detached = await initial.beginDraftSession({ preserveActiveView: true })
          if (!detached) {
            return failure('unavailable', 'A new conversation could not be prepared.', true)
          }

          const beforeCreate = dependencies.getState()
          if (
            beforeCreate.currentSessionId !== null
            || !sameWorkspaceScope(workspaceScope(beforeCreate), expectedWorkspace)
          ) {
            return failure(
              'cancelled',
              'The active conversation or workspace changed before creation.',
            )
          }

          let created: Awaited<ReturnType<ConversationCommandStore['addSession']>>
          try {
            const currentModel = resolvePublicLegacyModelOption(
              beforeCreate.availableModels,
              beforeCreate.selectedModel,
              beforeCreate.selectedBackendType,
            )
            created = await beforeCreate.addSession(createSessionDraftFromFirstUserMessage({
              content: input.text,
              fallbackTitle: 'New Chat',
              backendType: beforeCreate.selectedBackendType,
              model: currentModel?.modelId,
              metadata: { preferredModelId: currentModel?.id ?? beforeCreate.selectedModel },
            }), { provisional: true })
          } catch (error) {
            return failure(
              'unavailable',
              error instanceof Error ? error.message : String(error),
              true,
            )
          }

          const ownerToken = created.provisionalOwnerToken
          if (!ownerToken) {
            return failure('unavailable', 'The new conversation has no draft owner.', true)
          }

          const afterCreate = dependencies.getState()
          const creationStillOwned = afterCreate.currentSessionId === null
            && afterCreate.sessions.some((session) => session.id === created.session.id)
            && sameWorkspaceScope(workspaceScope(afterCreate), expectedWorkspace)
          if (!creationStillOwned) {
            const aborted = await abortOwnedDraft(
              dependencies,
              created.session.id,
              ownerToken,
            )
            return failure(
              aborted ? 'cancelled' : 'unavailable',
              aborted
                ? 'The new conversation was superseded before activation.'
                : 'The abandoned conversation could not be cleaned up.',
              !aborted,
            )
          }

          afterCreate.setSession(created.session.id, { preserveActiveView: true })
          targetSessionId = created.session.id
          lockedSessionId = targetSessionId
          inFlightSessionIds.add(targetSessionId)
        } else {
          targetSessionId = input.target.sessionId
        }

        let beforeFinalize = dependencies.getState()
        if (beforeFinalize.currentSessionId !== targetSessionId) {
          return failure('cancelled', 'The active conversation changed before the send.')
        }
        let targetSession = beforeFinalize.sessions.find(
          (session) => session.id === targetSessionId,
        )
        if (!targetSession) {
          return failure('not_found', 'The requested conversation is no longer available.')
        }
        if (beforeFinalize.messages.some(isAssistantActivityInFlight)) {
          return failure('not_ready', 'The conversation is already processing a turn.', true)
        }

        const provisional = readSessionProvisionalMetadata(targetSession, beforeFinalize.messages.length)
        if (provisional) {
          try {
            await beforeFinalize.finalizeDraftSession(targetSessionId, {
              provisionalOwnerToken: provisional.ownerToken,
              title: deriveChatSessionTitle(input.text) ?? targetSession.title,
              taskDescription: deriveChatSessionTaskDescription(input.text),
            })
          } catch (error) {
            return failure(
              'unavailable',
              error instanceof Error ? error.message : String(error),
              true,
            )
          }
        }

        const beforeDispatch = dependencies.getState()
        if (beforeDispatch.currentSessionId !== targetSessionId) {
          return failure('cancelled', 'The active conversation changed before admission.')
        }
        targetSession = beforeDispatch.sessions.find((session) => session.id === targetSessionId)
        if (!targetSession) {
          return failure('not_found', 'The requested conversation is no longer available.')
        }
        if (beforeDispatch.messages.some(isAssistantActivityInFlight)) {
          return failure('not_ready', 'The conversation is already processing a turn.', true)
        }

        const currentModel = resolvePublicLegacyModelOption(
          beforeDispatch.availableModels,
          beforeDispatch.selectedModel,
          beforeDispatch.selectedBackendType,
        )
        if (!currentModel || beforeDispatch.selectedBackendType !== 'native_agent') {
          return failure('unavailable', 'No supported Chat model is selected.', true)
        }

        const messageId = createMessageId()
        try {
          const admission: void | WorkbenchChatResult = await dispatch(
            targetSessionId,
            input.text,
            {
              userTurn: {
                version: CHAT_USER_TURN_DRAFT_VERSION,
                messageId,
                displayContent: input.text,
              },
              backendType: 'native_agent',
              speedTier: readChatModelSpeedTier(currentModel),
              apiProvider: currentModel.providerId,
              model: currentModel.modelId,
              modelLabel: currentModel.name,
              providerLabel: currentModel.channelName ?? currentModel.provider,
              thinkingTier: beforeDispatch.thinkingTier,
            },
          )
          if (admission?.ok === false) {
            return failure(
              'unavailable',
              admission.errorMessage || admission.errorCode || 'Chat dispatch was rejected.',
              true,
            )
          }
        } catch (error) {
          return failure(
            'unavailable',
            error instanceof Error ? error.message : String(error),
            true,
          )
        }

        return Object.freeze({
          status: 'admitted',
          receipt: Object.freeze({ sessionId: targetSessionId, messageId }),
        })
      } finally {
        if (input.target.kind === 'new') newSendInFlight = false
        if (lockedSessionId) inFlightSessionIds.delete(lockedSessionId)
      }
    },
  })
}
