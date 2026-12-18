// SPDX-License-Identifier: MPL-2.0
import type {
  HbsFrontendError,
  HbsFrontendResult,
  HbsWorkspaceRegistrationOutcome,
} from '@hongbaoshu/frontend-api/experimental'
import type { Workspace } from '@/store'

export type FilesWorkspaceConnectionOutcome =
  | Readonly<{ status: 'unavailable' }>
  | Readonly<{ status: 'pending' }>
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{
      status: 'failed'
      phase: 'registration' | 'activation'
      error: HbsFrontendError | null
    }>
  | Readonly<{ status: 'activated'; workspace: Workspace }>

type FilesWorkspaceConnectionPending = {
  current: boolean
}

export async function runFilesWorkspaceConnection(input: Readonly<{
  pending: FilesWorkspaceConnectionPending
  pickAndRegister: (() => Promise<HbsFrontendResult<HbsWorkspaceRegistrationOutcome>>) | null
  readWorkspaces: () => Workspace[]
  switchWorkspace: (
    workspace: Workspace,
    workspaces: Workspace[],
  ) => Promise<Readonly<{ committed: boolean; workspace: Workspace | null }>>
}>): Promise<FilesWorkspaceConnectionOutcome> {
  if (!input.pickAndRegister) {
    return Object.freeze({ status: 'unavailable' })
  }
  if (input.pending.current) {
    return Object.freeze({ status: 'pending' })
  }

  input.pending.current = true
  try {
    let registration: HbsFrontendResult<HbsWorkspaceRegistrationOutcome>
    try {
      registration = await input.pickAndRegister()
    } catch {
      return Object.freeze({
        status: 'failed',
        phase: 'registration',
        error: null,
      })
    }
    if (!registration.ok) {
      return Object.freeze({
        status: 'failed',
        phase: 'registration',
        error: registration.error,
      })
    }
    if (registration.value.status === 'cancelled') {
      return Object.freeze({ status: 'cancelled' })
    }

    try {
      const registeredWorkspaceId = registration.value.workspace.id
      const workspaces = input.readWorkspaces()
      const workspace = workspaces.find(
        (candidate) => candidate.id === registeredWorkspaceId,
      )
      if (!workspace) {
        throw new Error('workspace_registration_target_unavailable')
      }
      const activation = await input.switchWorkspace(workspace, workspaces)
      if (!activation.committed || !activation.workspace) {
        return Object.freeze({
          status: 'failed',
          phase: 'activation',
          error: null,
        })
      }
      return Object.freeze({
        status: 'activated',
        workspace: activation.workspace,
      })
    } catch {
      return Object.freeze({
        status: 'failed',
        phase: 'activation',
        error: null,
      })
    }
  } finally {
    input.pending.current = false
  }
}
