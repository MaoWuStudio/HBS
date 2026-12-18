// SPDX-License-Identifier: MPL-2.0
import { useMemo } from 'react'
import { WORKBENCH_PACKAGE_IDS, findWorkbenchPackageApp } from '@shared/extensions/workbenchPackages'
import { useWorkbenchStore } from '@/store'
import { resolveActiveSessionExecutionWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'
import { useInstalledExtensions } from './ExtensionRegistry'
import { InstalledExtensionApp } from './ExtensionAppView'
import { resolveSessionBoundWorkspace } from '@/features/workspace/workspaceDisplayNames'

/** Existing shortcuts select an installed app. They never load a product implementation. */
export function PackagedWorkbenchSurface({ moduleId, visible, layoutKey, narrow, context, workspaceId, sessionId: boundSessionId, instanceId }: {
  moduleId: keyof typeof WORKBENCH_PACKAGE_IDS
  visible: boolean
  layoutKey?: string
  narrow?: boolean
  context?: Readonly<Record<string, unknown>>
  workspaceId?: string | null
  sessionId?: string | null
  instanceId?: string
}) {
  const { extensions } = useInstalledExtensions()
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const terminalOpen = useWorkbenchStore(state => state.workbenchPanel.terminalOpenRequest)
  const workspaceCollectionId = useWorkbenchStore(state => state.preferredWorkspaceCollectionId)
  const sessionId = boundSessionId === undefined ? currentSessionId : boundSessionId
  const workspace = useWorkbenchStore(resolveActiveSessionExecutionWorkspace)
  const currentWorkspace = useWorkbenchStore(state => state.currentWorkspace)
  const workspaces = useWorkbenchStore(state => state.workspaces)
  const boundSession = useWorkbenchStore(state => boundSessionId ? state.sessions.find(session => session.id === boundSessionId) : undefined)
  const sessionWorktrees = useWorkbenchStore(state => state.sessionWorktrees)
  const selectedWorkspace = workspaceId === null ? null : workspaceId ? workspaces.find(item => item.id === workspaceId) ?? (workspace?.id === workspaceId ? workspace : null)
    : boundSessionId !== undefined ? boundSession ? resolveSessionBoundWorkspace(boundSession, workspaces, sessionWorktrees) : null : workspace ?? currentWorkspace
  const extension = extensions.find(item => item.packageId === WORKBENCH_PACKAGE_IDS[moduleId])
  const app = extension ? findWorkbenchPackageApp(extension.contributes, moduleId) : undefined
  const openRequestId = moduleId === 'terminal' && terminalOpen?.sessionId === sessionId && terminalOpen.workspacePath === (selectedWorkspace?.path || null) ? terminalOpen.id : undefined
  const appContext = useMemo(() => ({ ...context, visible, layoutKey, narrow, ...(moduleId === 'terminal' ? { openRequestId: openRequestId ?? null, workspaceCollectionId } : {}) }), [context, visible, layoutKey, narrow, openRequestId, moduleId, workspaceCollectionId])
  return <InstalledExtensionApp key={instanceId ? `${extension?.id ?? moduleId}:${instanceId}` : `${extension?.id ?? moduleId}:${sessionId ?? ''}:${selectedWorkspace?.id ?? ''}`}
    extensionId={extension?.id} appId={app?.id} sessionId={sessionId} workspaceId={selectedWorkspace?.id}
    instanceId={instanceId ?? `workbench:${moduleId}`} embedded chrome={false} appContext={appContext} />
}
