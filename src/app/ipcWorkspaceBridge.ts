// SPDX-License-Identifier: MPL-2.0
import type { ProtocolMessage } from '@shared/chat/workbenchMessageProtocol'
import type { Workspace } from '@/store'
import { getMainWorkspaceMutationRevision } from '@/features/workspace/workspaceMainActivation'
import { bridgeNowMs, logSlowBridgeStep } from './ipcBridgeDiagnostics'

const WORKSPACE_STATUS_REFRESH_CONCURRENCY = 4
const WORKSPACE_STATUS_REFRESH_DELAY_MS = 1_800

interface IpcWorkspaceBridgeDependencies {
  readonly emitMessage: (message: ProtocolMessage) => void
  readonly isConnectionRunActive: (connectionRun: number) => boolean
}

export interface IpcWorkspaceBridge {
  cancel(): void
  load(workbench: Window['workbench'], connectionRun: number): Promise<void>
}

function readActiveProjectPath(workbench: Window['workbench']) {
  let value: string | null | undefined
  const completed = (async () => {
    try {
      const activeProjectPath = await workbench.getPlanProjectPath?.()
      value = typeof activeProjectPath === 'string' && activeProjectPath.trim()
        ? activeProjectPath.trim()
        : null
    } catch {
      value = null
    }
    return value
  })()
  return { get value() { return value }, completed }
}

async function mapWithConcurrency<Input, Output>(
  values: readonly Input[],
  concurrency: number,
  project: (value: Input, index: number) => Promise<Output>,
): Promise<Output[]> {
  const results = new Array<Output>(values.length)
  let nextIndex = 0
  const workerCount = Math.min(values.length, Math.max(1, Math.trunc(concurrency)))
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await project(values[index] as Input, index)
    }
  }))
  return results
}

export function createIpcWorkspaceBridge(
  dependencies: IpcWorkspaceBridgeDependencies,
): IpcWorkspaceBridge {
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let refreshRun = 0
  let projectPathRun = 0

  const publishWorkspaceList = (
    workspaces: Workspace[],
    project: ReturnType<typeof readActiveProjectPath>,
    isProjectPathCurrent: () => boolean,
  ) => {
    const activeProjectPath = project.value
    dependencies.emitMessage({
      type: 'workspace_list',
      workspaces,
      ...(activeProjectPath !== undefined && isProjectPathCurrent() ? { activeProjectPath } : {}),
    } as ProtocolMessage)
    if (activeProjectPath === undefined) {
      void project.completed.then((path) => {
        if (path && isProjectPathCurrent()) {
          // A delayed preference may select from the live registry. It must not
          // republish the directory snapshot captured before that read finished.
          dependencies.emitMessage({ type: 'workspace_list', activeProjectPath: path } as ProtocolMessage)
        }
      })
    }
  }

  const isRefreshCurrent = (runId: number, mutationRevision?: number) => (
    runId === refreshRun
    && (
      mutationRevision === undefined
      || mutationRevision === getMainWorkspaceMutationRevision()
    )
  )

  const refreshStatuses = async (
    workbench: Window['workbench'],
    workspaces: Workspace[],
    runId: number,
  ): Promise<void> => {
    if (!isRefreshCurrent(runId)) return

    const mutationRevision = getMainWorkspaceMutationRevision()
    const startedAt = bridgeNowMs()
    let persistedWorkspaces: unknown
    try {
      persistedWorkspaces = await workbench.loadWorkspaces?.()
    } catch {
      return
    }
    if (!isRefreshCurrent(runId, mutationRevision)) return

    const latestWorkspaces = Array.isArray(persistedWorkspaces)
      ? persistedWorkspaces as Workspace[]
      : workspaces
    const refreshed = await mapWithConcurrency(
      latestWorkspaces,
      WORKSPACE_STATUS_REFRESH_CONCURRENCY,
      async (workspace) => {
        if (!isRefreshCurrent(runId, mutationRevision) || !workspace?.path) {
          return workspace
        }

        try {
          const status = await workbench.getWorkspaceStatus(workspace.path) as Partial<Workspace> | undefined
          return {
            ...workspace,
            ...status,
            branch: status?.branch ?? workspace.branch,
          }
        } catch {
          return workspace
        }
      },
    )

    if (!isRefreshCurrent(runId, mutationRevision) || refreshed.length === 0) return

    const projectRun = ++projectPathRun
    const project = readActiveProjectPath(workbench)
    let finalPersistedWorkspaces: unknown
    try {
      finalPersistedWorkspaces = await workbench.loadWorkspaces?.()
    } catch {
      finalPersistedWorkspaces = null
    }
    if (!isRefreshCurrent(runId, mutationRevision)) return

    const refreshedByRegistryIdentity = new Map(refreshed.map((workspace) => [
      `${String(workspace?.id ?? '')}\u0000${String(workspace?.path ?? '')}`,
      workspace,
    ]))
    const finalWorkspaces = Array.isArray(finalPersistedWorkspaces)
      ? (finalPersistedWorkspaces as Workspace[]).map((workspace) => {
          const refreshedWorkspace = refreshedByRegistryIdentity.get(
            `${String(workspace?.id ?? '')}\u0000${String(workspace?.path ?? '')}`,
          )
          return refreshedWorkspace
            ? { ...workspace, ...refreshedWorkspace }
            : workspace
        })
      : refreshed

    publishWorkspaceList(finalWorkspaces, project, () => (
      projectRun === projectPathRun && isRefreshCurrent(runId, mutationRevision)
    ))
    logSlowBridgeStep('refreshWorkspaceStatuses', startedAt, {
      workspaceCount: finalWorkspaces.length,
    })
  }

  const scheduleStatusRefresh = (
    workbench: Window['workbench'],
    workspaces: Workspace[],
  ): void => {
    if (!workbench.getWorkspaceStatus || workspaces.length === 0) return
    if (refreshTimer) clearTimeout(refreshTimer)

    const runId = ++refreshRun
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refreshStatuses(workbench, workspaces, runId)
    }, WORKSPACE_STATUS_REFRESH_DELAY_MS)
  }

  return Object.freeze({
    cancel() {
      if (refreshTimer) {
        clearTimeout(refreshTimer)
        refreshTimer = null
      }
      refreshRun += 1
      projectPathRun += 1
    },
    async load(workbench: Window['workbench'], connectionRun: number) {
      const startedAt = bridgeNowMs()
      try {
        const projectRun = ++projectPathRun
        const mutationRevision = getMainWorkspaceMutationRevision()
        const project = readActiveProjectPath(workbench)
        const persistedWorkspaces = await workbench.loadWorkspaces?.()
        if (!dependencies.isConnectionRunActive(connectionRun)) return
        const workspaces = Array.isArray(persistedWorkspaces)
          ? persistedWorkspaces as Workspace[]
          : []
        logSlowBridgeStep('loadWorkspaces', startedAt, {
          workspaceCount: workspaces.length,
        })

        if (workspaces.length > 0) {
          publishWorkspaceList(workspaces, project, () => (
            projectRun === projectPathRun
            && dependencies.isConnectionRunActive(connectionRun)
            && mutationRevision === getMainWorkspaceMutationRevision()
          ))
          scheduleStatusRefresh(workbench, workspaces)
        }
      } catch {
        // Workspace hydration must not block startup.
      }
    },
  })
}
