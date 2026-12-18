// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { isMainSessionExecutionDirectory, issueMainSessionDirectoryContext } from '../../tools/permissions/session-execution-directory'

import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import type { HbsMainWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { isCurrentMainProvisionedSessionWorktreeBinding } from '../../tools/permissions/session-workspace-root-selection'
import type { MainOwnedWorkspaceAssetAuthorityIssuer } from '../../workspace/assets/workspace-asset-scan-authority'
import {
  issueMainOwnedWorkspaceContext,
  issueMainProvisionedSessionWorktreeContext,
  type MainOwnedWorkspaceAuthorityDependencies,
} from '../../workspace/files/workspace-filesystem-authority-composition'

function normalizePath(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}

export function createChatWorkspaceAssetAuthorityIssuer(input: Readonly<{
  binding: Readonly<HbsMainWorkspaceBinding>
  sessionId: string
}>): MainOwnedWorkspaceAssetAuthorityIssuer | undefined {
  const sessionId = input.sessionId.trim()
  if (!isMainSessionExecutionDirectory(input.binding) && !isCurrentMainProvisionedSessionWorktreeBinding({
    sessionId,
    binding: input.binding,
  })) return undefined
  return ({ workspacePath, sessionId: requestedSessionId }) => {
    if (requestedSessionId !== sessionId
      || normalizePath(workspacePath) !== normalizePath(input.binding.canonicalPath)) {
      throw new Error('chat_workspace_asset_authority_mismatch')
    }
    const contextInput = { accessMode: 'read-only' as const, sessionId, actor: 'system' as const, persistence: 'workspace' as const }
    const executionContext = isMainSessionExecutionDirectory(input.binding)
      ? issueMainSessionDirectoryContext(input.binding, contextInput)
      : issueMainProvisionedSessionWorktreeContext(input.binding, contextInput)
    return Object.freeze({
      workspace: Object.freeze({
        id: input.binding.workspaceId,
        name: input.binding.workspaceId,
        path: input.binding.canonicalPath,
        branch: '',
        ...(!isMainSessionExecutionDirectory(input.binding) ? { kind: 'worktree' as const } : {}),
        sessionId,
      }),
      executionContext,
    })
  }
}

export function issueChatHostWorkspaceExecutionContext(input: Readonly<{
  binding: Readonly<HbsMainWorkspaceBinding>
  folderPath: string
  accessMode: 'read-only' | 'workspace-write'
  sessionId: string
  loadWorkspaces: MainOwnedWorkspaceAuthorityDependencies['loadWorkspaces']
}>): ToolExecutionContext {
  const contextInput = {
    accessMode: input.accessMode,
    sessionId: input.sessionId,
    actor: 'main-agent' as const,
    persistence: 'runtime' as const,
  }
  if (isMainSessionExecutionDirectory(input.binding)) {
    return issueMainSessionDirectoryContext(input.binding, contextInput)
  }
  try {
    return issueMainProvisionedSessionWorktreeContext(input.binding, contextInput)
  } catch {
    return issueMainOwnedWorkspaceContext(
      { loadWorkspaces: input.loadWorkspaces },
      {
        workspaceId: input.binding.workspaceId,
        folderPath: input.folderPath,
        ...contextInput,
      },
    )
  }
}
