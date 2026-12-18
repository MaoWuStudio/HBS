// SPDX-License-Identifier: MPL-2.0
import { assertObjectJsonSchema, type HarnessToolResolver, type JsonValue } from '@hongbaoshu/harness-core'
import {
  GET_CHAT_GOAL_TOOL_NAME, GET_CHAT_GOAL_DESCRIPTION, UPDATE_CHAT_GOAL_TOOL_NAME, UPDATE_CHAT_GOAL_DESCRIPTION,
  CREATE_CHAT_GOAL_TOOL_NAME, CREATE_CHAT_GOAL_DESCRIPTION,
  createChatGoalReadParameters, createChatGoalCreateParameters, createChatGoalUpdateParameters,
  parseChatGoalModelUpdate, parseChatGoalModelCreate, parseChatGoalModelControl,
  type ChatGoalModelCreate, type ChatGoalModelControl,
} from '@shared/chat/chatGoalTools'
import type { ChatGoal } from '@shared/chat/chatTurnControl'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome } from './hbs-harness-tool-resolver'
import type { ChatGoalController, ChatGoalWorkRef } from './chat-goal-controller'

/** Main-issued goal authority; model arguments never select a session or execution binding. */
export interface HbsHarnessGoalToolOptions {
  readonly controller: ChatGoalController
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly signal?: AbortSignal
  readonly getWork: () => ChatGoalWorkRef | undefined
  readonly hasDirectUserAuthority: () => boolean
  readonly create?: (request: ChatGoalModelCreate, invocationId: string) => ChatGoalWorkRef | Promise<ChatGoalWorkRef>
  readonly control?: (request: ChatGoalModelControl) => ChatGoal | Promise<ChatGoal>
}

/** Resolve a stable tool surface while the Host binds a goal created during the current turn. */
export function createHbsHarnessGoalToolResolver(input: HbsHarnessGoalToolOptions): HarnessToolResolver {
  const read = getCanonicalToolRegistryEntry(GET_CHAT_GOAL_TOOL_NAME)!
  const create = getCanonicalToolRegistryEntry(CREATE_CHAT_GOAL_TOOL_NAME)!
  const update = getCanonicalToolRegistryEntry(UPDATE_CHAT_GOAL_TOOL_NAME)!
  const readSchema = createChatGoalReadParameters(), createSchema = createChatGoalCreateParameters(), updateSchema = createChatGoalUpdateParameters()
  assertObjectJsonSchema(readSchema); assertObjectJsonSchema(createSchema); assertObjectJsonSchema(updateSchema)
  return createHbsHarnessToolResolver({
    sessionId: input.sessionId, turnId: input.turnId,
    registrations: [
      { capabilityId: read.capabilityId, definition: { name: read.wireName, description: GET_CHAT_GOAL_DESCRIPTION, inputSchema: readSchema }, concurrency: 'serial' },
      { capabilityId: create.capabilityId, definition: { name: create.wireName, description: CREATE_CHAT_GOAL_DESCRIPTION, inputSchema: createSchema }, concurrency: 'serial' },
      { capabilityId: update.capabilityId, definition: { name: update.wireName, description: UPDATE_CHAT_GOAL_DESCRIPTION, inputSchema: updateSchema }, concurrency: 'serial' },
    ],
    executionPort: { execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
      try {
        if (request.signal.aborted || input.signal?.aborted
            || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration) throw new Error('chat_goal_authority_revoked')
        const isUpdate = request.capabilityId === update.capabilityId
        const work = input.getWork()
        if (work && work.sessionId !== input.sessionId) throw new Error('chat_goal_work_invalid')
        let goal
        if (request.capabilityId === create.capabilityId) {
          if (!input.hasDirectUserAuthority() || !input.create) throw new Error('chat_goal_human_authority_required')
          const creation = parseChatGoalModelCreate(request.arguments)
          if (!creation) throw new Error('chat_goal_create_invalid')
          const adopted = await input.create(creation, request.invocationId)
          if (adopted.sessionId !== input.sessionId) throw new Error('chat_goal_work_invalid')
          goal = input.controller.readBound(adopted)
        } else if (isUpdate) {
          const change = parseChatGoalModelUpdate(request.arguments)
          if (change) {
            if (!work) throw new Error('chat_goal_work_missing')
            goal = input.controller.report(work, change)
          } else {
            const control = parseChatGoalModelControl(request.arguments)
            if (!control) throw new Error('chat_goal_update_invalid')
            if (!input.hasDirectUserAuthority() || !input.control) throw new Error('chat_goal_human_authority_required')
            const current = input.controller.readCurrent(input.sessionId)
            if (!current || current.id !== control.goalId || current.intentRevision !== control.intentRevision) throw new Error('chat_goal_changed')
            goal = await input.control(control)
          }
        } else {
          if (Object.keys(request.arguments).length) throw new Error('chat_goal_read_invalid')
          goal = work ? input.controller.readBound(work) : input.controller.readCurrent(input.sessionId)
        }
        const text = JSON.stringify({ goal,
          ...(isUpdate && request.arguments.status === 'achieved' ? { completionReportSaved: true, instruction: 'Finish the current response. Achievement is committed after this turn settles successfully.' } : {}),
        })
        return { status: 'completed', content: [{ type: 'text', text }], programData: JSON.parse(text) as JsonValue }
      } catch (error) {
        return { status: request.signal.aborted || input.signal?.aborted ? 'cancelled' : 'failed', retryable: false,
          reasonCode: 'chat_goal_update_rejected', content: [{ type: 'text', text: error instanceof Error ? error.message : 'Goal operation failed.' }] }
      }
    } },
  })
}
