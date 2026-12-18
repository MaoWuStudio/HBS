// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { WORKSPACE_USER_FILE_ACTION_CHANNEL, type WorkspaceUserFileActionResult } from '@shared/workspace/workspaceSystemPath'
import type { WorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import { performWorkspaceUserFileAction } from '../../services/workspace/files/workspace-user-file-actions'

interface Invocation { record: Record<string, unknown>; context: ToolExecutionContext }
interface UserFileActionHost {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
  withWorkspace<Result>(payload: unknown, mode: 'read-only' | 'workspace-write', keys: readonly string[], operation: (input: Invocation) => Result): Promise<Awaited<Result>>
  filesystemAuthority: WorkspaceFilesystemAuthorityPort
  windowGetter: () => BrowserWindow | null
}

export function registerWorkspaceUserFileHandlers(host: UserFileActionHost) {
  host.handle(WORKSPACE_USER_FILE_ACTION_CHANNEL, (_event, payload) => host.withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'action', 'context'], async ({ record, context }): Promise<WorkspaceUserFileActionResult> => {
    if (typeof record.relativePath !== 'string' || !record.relativePath.trim()) throw new Error('workspace_file_action_path_invalid')
    if (record.action !== 'open-editor' && record.action !== 'open-with' && record.action !== 'save-as') throw new Error('workspace_file_action_invalid')
    const target = host.filesystemAuthority.resolvePathWithinToolExecutionContext(context, record.relativePath, 'read')
    return performWorkspaceUserFileAction({ action: record.action, context, target, filesystemAuthority: host.filesystemAuthority, window: host.windowGetter() })
  }))
}
