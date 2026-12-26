// SPDX-License-Identifier: MPL-2.0
import {
  ipcMain,
  type BrowserWindow,
} from 'electron'
import {
  CONTEXT_COMPACTION_COMMAND_CHANNEL,
  parseContextCompactionCommandInput,
  type ContextCompactionCommandService,
} from '@shared/chat/contextCompactionCommand'
import { parseChatTurnControlRequest } from '@shared/chat/chatTurnControl'
import { HANDOFF_CHANNEL, parseHandoffRequest } from '@shared/chat/sessionHandoff'
import { currentChatTurnControlService } from '../../../services/harness/sessions/chat-turn-control-service'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../../runtime/host-pinned-app-trust'
import { executeManualCompaction, failedCompactionResult } from '../../../services/chat/context/manual-compaction'

export function registerContextCompactionCommandHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
  contextCompactionCommandService: ContextCompactionCommandService,
  loadRuntime: () => Promise<Pick<typeof import('../../../services/chat/dispatch/chat-runtime'), 'handleChatContinue'> | void>,
) {
  ipcMain.handle(HANDOFF_CHANNEL, async (event, payload: unknown) => {
    const check = () => assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    check()
    const request = parseHandoffRequest(payload)
    if (!request) throw new Error('invalid_request')
    const runtime = request.type === 'execute' ? await loadRuntime() : undefined
    const { handleHandoff } = await import('../../../services/chat/context/handoff-service')
    return handleHandoff(request, windowGetter, () => {
      try { check(); return true } catch { return false }
    }, runtime?.handleChatContinue)
  })
  ipcMain.handle(CONTEXT_COMPACTION_COMMAND_CHANNEL, async (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const input = parseContextCompactionCommandInput(payload)
    if (!input) {
      return failedCompactionResult('invalid_request')
    }
    if (payload && typeof payload === 'object' && 'queueIfBusy' in payload) {
      const request = parseChatTurnControlRequest(payload.queueIfBusy)
      if (input.mode !== 'commit' || request?.type !== 'enqueue' || request.sessionId !== input.sessionId) return failedCompactionResult('invalid_request')
      try {
        await loadRuntime()
        const control = currentChatTurnControlService()
        if (!control) return failedCompactionResult('chat_turn_control_unavailable')
        if (control.enqueue(request, { compactIfIdle: input.focusInstruction ?? '' })) return { status: 'queued' }
      } catch (error) {
        return failedCompactionResult(error instanceof Error ? error.message : 'chat_turn_control_failed')
      }
    }
    return executeManualCompaction(windowGetter, contextCompactionCommandService, input)
  })
}
