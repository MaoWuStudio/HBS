// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { CHAT_TURN_CONTROL_CHANNEL, parseChatTurnControlRequest, type ChatTurnControlResult } from '@shared/chat/chatTurnControl'
import { currentChatTurnControlService, projectImmediateQueueImages } from '../../../services/harness/sessions/chat-turn-control-service'
import { currentChatGoalController } from '../../../services/harness/sessions/chat-goal-controller'
import { verifyRendererChatTurnImages } from '../../../services/chat/dispatch/chat-user-turn-admission'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../../runtime/host-pinned-app-trust'

export function registerChatTurnControlHandler(
  windowGetter: () => BrowserWindow | null,
  appLocation: HostPinnedAppLocation,
  loadRuntime: () => Promise<unknown>,
): void {
  ipcMain.handle(CHAT_TURN_CONTROL_CHANNEL, async (event, raw: unknown): Promise<ChatTurnControlResult> => {
    assertHostPinnedMainFrame(event, windowGetter, appLocation, 'chat_privileged_ipc_sender_untrusted')
    const request = parseChatTurnControlRequest(raw)
    if (!request) return { ok: false, error: 'chat_turn_control_invalid_request' }
    try {
      await loadRuntime()
      const service = currentChatTurnControlService()
      if (!service) return { ok: false, error: 'chat_turn_control_unavailable' }
      if ((request.type === 'enqueue' || request.type === 'goal_create') && request.send?.userTurn.attachments?.length) {
        const invalidImage = await verifyRendererChatTurnImages(request.send.userTurn.attachments)
        if (invalidImage) return invalidImage
      }
      if (request.type === 'preferences') return { ok: true, defaultMode: service.preferences(request.defaultMode) }
      if (request.type === 'read') return { ok: true, snapshot: service.read(request.sessionId) }
      if (request.type === 'goal_create' || request.type === 'goal_action') {
        const goals = currentChatGoalController()
        if (!goals) return { ok: false, error: 'chat_goal_unavailable' }
        if (request.type === 'goal_create') goals.create(request)
        else await goals.actAndInterrupt(request)
        return { ok: true, snapshot: service.read(request.sessionId) }
      }
      if (request.type === 'enqueue') {
        const snapshot = service.enqueue(request)
        const files = request.send.userTurn.attachments
        // The submitting preload already holds the original input until invoke resolves.
        const images = files?.map(file => file.type === 'image' ? file.content : '')
        return { ok: true, snapshot: images ? projectImmediateQueueImages(snapshot, new Map([[request.send.requestId, images]])) : snapshot }
      }
      return { ok: true, snapshot: service.act(request) }
    } catch (error) {
      console.warn('[ChatTurnControl]', error)
      return { ok: false, error: error instanceof Error ? error.message : 'chat_turn_control_failed' }
    }
  })
}
