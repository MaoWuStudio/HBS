// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { currentHumanToolApprovalHost } from '../tools/permissions/human-tool-approval-host'
import { evaluateHbsTurnFilesystemPathAccess } from '../tools/permissions/turn-filesystem-access'
import { currentAppResourceService } from './app-resource-service'
import { isHbsFullAccessTurn, type HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import type { AppResourceResult } from '@shared/links/appResources'
import { isTerminalOutputAddress, readTerminalOutputReference } from '../terminal/terminal-output-references'

const grants = new WeakMap<Readonly<HbsTurnPermissionState>, Set<string>>()
export async function executeAppResourceTool(input: {
  tool: 'file_read' | 'glob_files' | 'search_files'; args: Readonly<Record<string, unknown>>
  permissionState: Readonly<HbsTurnPermissionState>; signal: AbortSignal; assertCurrent: () => void
}): Promise<AppResourceResult> {
  if (input.tool === 'file_read' && (input.args.format === 'notebook' || input.args.notebook_image !== undefined)) {
    throw new Error('Notebook parsing requires a filesystem file or session attachment. Application resources use ordinary offset/limit reads.')
  }
  if (isTerminalOutputAddress(input.args.path)) {
    if (input.tool !== 'file_read') throw new Error('terminal_output_read_only')
    if (input.args.ranges !== undefined) throw new Error('ranges requires a filesystem text file')
    return readTerminalOutputReference(input.args, () => { input.signal.throwIfAborted(); input.assertCurrent() }, input.permissionState.sessionId)
  }
  const service = currentAppResourceService()
  if (!service) throw new Error('app_resources_unavailable')
  const state = input.permissionState
  return service.execute(input.tool, input.args, {
    sessionId: state.sessionId, workspacePath: state.workspaceRoot, signal: input.signal, assertCurrent: input.assertCurrent,
    authorizeOtherWorkspaces: async (paths) => {
      input.assertCurrent()
      if (isHbsFullAccessTurn(state)) return true
      for (const canonicalPath of paths.filter(Boolean)) {
        const access = evaluateHbsTurnFilesystemPathAccess({ permissionState: state, operation: 'read', canonicalPath })
        if (access.decision === 'deny' && access.reasonCode !== 'hbs_permission_profile_no_matching_path_rule') throw new Error(access.reasonCode)
      }
      const allowed = grants.get(state) ?? new Set<string>(), missing = paths.filter((path) => !allowed.has(path))
      if (!missing.length) return true
      const host = currentHumanToolApprovalHost()
      if (!host) return false
      const result = await host.request({ permissionState: state, signal: input.signal, event: {
        schemaVersion: 2, requestId: randomUUID(), sessionId: state.sessionId, turnId: state.turnId, principalKind: 'root-agent', principalId: 'root-agent:main',
        toolName: 'read_session_history', requestKind: 'session_history_read', workspaces: missing, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      } })
      input.assertCurrent()
      if (result.approved) { for (const path of missing) allowed.add(path); grants.set(state, allowed) }
      return result.approved
    },
  })
}
