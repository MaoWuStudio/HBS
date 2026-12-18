// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { AGENT_TASK_CHANNEL, parseAgentTaskRequest, type AgentTaskResponse } from '@shared/agents/agentTasks'
import { currentAgentTaskService } from '../../services/harness/agents/agent-task-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

export function registerAgentTaskHandler(windowGetter: () => BrowserWindow | null, appLocation: HostPinnedAppLocation, loadRuntime: () => Promise<unknown>): void {
  ipcMain.handle(AGENT_TASK_CHANNEL, async (event, raw: unknown): Promise<AgentTaskResponse> => {
    assertHostPinnedMainFrame(event, windowGetter, appLocation, 'agent_task_ipc_sender_untrusted')
    const request = parseAgentTaskRequest(raw)
    if (!request) return { ok: false, error: 'agent_task_request_invalid' }
    try {
      await loadRuntime()
      const service = currentAgentTaskService()
      if (!service) return { ok: false, error: 'agent_task_unavailable' }
      if (request.type === 'detail') return { ok: true, snapshot: { sessionId: request.sessionId, tasks: service.list(request.sessionId) },
        detail: await service.detail(request.sessionId, request.taskId, request.beforeMessageId) }
      if (request.type === 'interrupt') await service.interrupt(request.sessionId, request.taskId, request.executionId)
      if (request.type === 'continue') service.continue(request.sessionId, request.taskId, request.requestId)
      return { ok: true, snapshot: { sessionId: request.sessionId, tasks: service.list(request.sessionId) } }
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'agent_task_operation_failed' } }
  })
}
