// SPDX-License-Identifier: MPL-2.0
import type { IpcMainInvokeEvent } from 'electron'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceFilesystemAuthorityPort } from '../../services/workspace/files/workspace-filesystem-authority-port'
import type { TerminalWorkbenchService } from '../../services/terminal/terminal-workbench-service'
import { BrowserDevelopmentServers } from '../../services/browser/browser-development-servers'
import { installBrowserDevelopmentPort } from '../../services/browser/browser-development-port'

interface Invocation { record: Record<string, unknown>; workspace: { path: string }; context: ToolExecutionContext }
export function registerWorkspaceBrowserDevelopmentHandlers(host: {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
  withWorkspace<Result>(payload: unknown, mode: 'read-only' | 'workspace-write', keys: readonly string[], operation: (input: Invocation) => Result): Promise<Awaited<Result>>
  filesystemAuthority: WorkspaceFilesystemAuthorityPort
  terminals: () => TerminalWorkbenchService | undefined
  isEnabled: () => boolean
}) {
  const servers = new BrowserDevelopmentServers(host.terminals)
  const read = ({ context }: Invocation) => {
    const target = host.filesystemAuthority.resolvePathWithinToolExecutionContext(context, 'package.json', 'read')
    const identity = host.filesystemAuthority.captureHostReadableFileIdentity({ context, target })
    return host.filesystemAuthority.readHostReadableFile({ context, target, expectedIdentity: identity, maxBytes: Number(identity.byteLength) }).toString('utf8')
  }
  const payload = (raw: unknown) => {
    if (!host.isEnabled()) throw new Error('browser_module_disabled')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('browser_development_request_invalid')
    const record = raw as Record<string, unknown>
    if (typeof record.workspacePath !== 'string' || Object.keys(record).some((key) => key !== 'workspacePath' && key !== 'id')) throw new Error('browser_development_request_invalid')
    return { folderPath: record.workspacePath, ...(record.id === undefined ? {} : { id: record.id }) }
  }
  installBrowserDevelopmentPort({ servers, terminals: host.terminals, isEnabled: host.isEnabled,
    readPackage: scope => host.withWorkspace({ folderPath: scope.workspacePath }, 'read-only', ['folderPath'], input => {
      scope.signal.throwIfAborted(); scope.assertCurrent()
      try { return { workspacePath: input.workspace.path, source: read(input) } }
      catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null; throw error }
    }),
  })
  host.handle('browser-workbench:list-dev-servers', (_event, raw) => host.withWorkspace(payload(raw), 'read-only', ['folderPath'], (input) => {
    try { return servers.list(input.workspace.path, read(input)) }
    catch (failure) { if (failure && typeof failure === 'object' && 'code' in failure && failure.code === 'ENOENT') return []; throw failure }
  }))
  host.handle('browser-workbench:start-dev-server', (_event, raw) => host.withWorkspace(payload(raw), 'read-only', ['folderPath', 'id'], async (input) => {
    if (typeof input.record.id !== 'string') throw new Error('browser_development_id_invalid')
    return servers.start(input.workspace.path, read(input), input.record.id)
  }))
}
