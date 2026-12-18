// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { STAGE_WORKFLOW_CHANNEL, parseStageWorkflowRequest, type StageWorkflowResponse } from '@shared/workflows/stageWorkflows'
import { currentStageWorkflowService } from '../../services/harness/agents/stage-workflow-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

export function registerStageWorkflowHandler(windowGetter: () => BrowserWindow | null, appLocation: HostPinnedAppLocation, loadRuntime: () => Promise<unknown>): void {
  ipcMain.handle(STAGE_WORKFLOW_CHANNEL, async (event, raw: unknown): Promise<StageWorkflowResponse> => {
    assertHostPinnedMainFrame(event, windowGetter, appLocation, 'stage_workflow_ipc_sender_untrusted')
    const request = parseStageWorkflowRequest(raw)
    if (!request) return { ok: false, error: 'stage_workflow_request_invalid' }
    try {
      await loadRuntime()
      const service = currentStageWorkflowService()
      if (!service) return { ok: false, error: 'stage_workflow_unavailable' }
      if (request.type !== 'list') await service.action(request)
      return { ok: true, snapshot: { sessionId: request.sessionId, workflows: service.list(request.sessionId) } }
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'stage_workflow_operation_failed' } }
  })
}
