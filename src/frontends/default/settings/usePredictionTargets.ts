// SPDX-License-Identifier: MPL-2.0
import { getPathLeaf, getWorkspaceDisplayName, useWorkspaceDisplayNamesVersion } from '@/features/workspace/workspaceDisplayNames'
import { useWorkbenchStore } from '@/store'

/** Policy and learning must describe the same object even while Settings is open. */
export function usePredictionTargets() {
  const sessionId = useWorkbenchStore(state => state.currentSessionId)
  const session = useWorkbenchStore(state => state.sessions.find(item => item.id === state.currentSessionId))
  const current = useWorkbenchStore(state => state.currentWorkspace)
  const workspacePath = sessionId ? session?.workspacePath : current?.path
  const registered = useWorkbenchStore(state => state.workspaces.find(item => item.path === workspacePath)?.name)
  useWorkspaceDisplayNamesVersion(!!workspacePath)
  const name = getWorkspaceDisplayName(workspacePath) || registered
    || (current?.path === workspacePath && current?.name) || getPathLeaf(workspacePath) || workspacePath
  const names = {
    global: '全局',
    workspace: name ? '工作区 · ' + name : '未绑定工作区',
    session: sessionId ? '会话 · ' + (session?.title || sessionId) : '未选择会话',
  }
  return { workspacePath, sessionId, names }
}
