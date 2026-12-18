// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { resolveMainHbsWorkspaceBinding } from '../permissions/main-workspace-binding'
import { issueHbsBaselineToolExecutionGrant } from '../permissions/baseline-tool-execution-grant'
import { createHbsTurnPermissionState } from '../permissions/test-support/create-turn-permission-state'
import type { HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { executeMainOwnedWorkspaceCapability } from './main-owned-workspace-capability-executor'
import { reconcileWorkspaceSearchScope } from './workspace-search-snapshots'

const registry = (root: string, sessionId: string) => [{ id: 'workspace', path: root, name: 'workspace', branch: '', sessionId }]

export function issueSearchTurn(root: string, sessionId: string, turnId: string, profileId: ':workspace' | ':danger-full-access' = ':workspace', environmentSelection?: unknown) {
  const selected = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [root], registeredWorkspaces: registry(root, sessionId), platform: 'win32' })
  if (selected.status !== 'ready') throw new Error(selected.reasonCode)
  const resolution = createHbsTurnPermissionState({ sessionId, turnId, workspaceBinding: selected.binding, platform: 'win32', sourceEnvironment: {}, environmentSelection,
    selection: { schemaVersion: 1, sessionId, profileId, source: 'session-metadata', revision: 1, approvalPolicy: 'on-request', approvalReviewer: 'user' } })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.state
}

export function admitSearchTurn(...args: Parameters<typeof issueSearchTurn>) {
  const state = issueSearchTurn(...args)
  reconcileWorkspaceSearchScope(state.sessionId, state)
  return state
}

export async function executeSnapshotTool(state: Readonly<HbsTurnPermissionState>, name: 'glob_files' | 'search_files', args: Record<string, unknown>, signal?: AbortSignal) {
  const { sessionId, workspaceRoot: root } = state
  const deps = { loadWorkspaces: () => registry(root, sessionId) }
  const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(deps)
  const context = issueMainOwnedWorkspaceContext(deps, { sessionId, workspaceId: 'workspace', folderPath: root, accessMode: 'workspace-write', actor: 'main-agent', persistence: 'runtime' })
  const id = randomUUID(), capability = createBuiltinCapability(name)
  try {
    const grant = issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity: id, capabilityId: capability.id, args })
    if (!grant) throw new Error('missing test grant')
    const result = await executeMainOwnedWorkspaceCapability({ sessionId, workspacePath: root, capability, args }, {
      permissionState: state, executionContext: context, baselineGrant: grant, providerToolCallIdentity: id, filesystemAuthority: authority, signal,
    })
    return result.data
  } finally { authority.releaseContext(context) }
}
