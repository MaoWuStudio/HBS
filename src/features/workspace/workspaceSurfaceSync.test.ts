// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'

const storeHarness = vi.hoisted(() => {
  const state = {
    workspaces: [] as Array<Record<string, unknown>>,
    currentWorkspace: null as Record<string, unknown> | null,
    setWorkspaces: vi.fn((workspaces: Array<Record<string, unknown>>) => {
      state.workspaces = workspaces
    }),
    setCurrentWorkspace: vi.fn((workspace: Record<string, unknown> | null) => {
      state.currentWorkspace = workspace
    }),
  }
  return { state }
})

vi.mock('@/store', () => ({
  useWorkbenchStore: {
    getState: () => storeHarness.state,
  },
}))

import {
  ensureDefaultWorkspaceIndexedAcrossSurfaces,
  indexProjectPathAcrossSurfaces,
  registerWorkspaceAcrossSurfaces,
  removeWorkspaceAcrossSurfaces,
  selectDetectedWorkspaceAcrossSurfaces,
  selectWorkspaceAcrossSurfaces,
} from './workspaceSurfaceSync'
import { runSerializedMainWorkspaceMutation } from './workspaceMainActivation'

function workspace(id: string, workspacePath: string) {
  return {
    id,
    name: id,
    path: workspacePath,
    branch: 'main',
    isGitRepo: true,
  }
}

describe('Main-owned workspace surface synchronization', () => {
  beforeEach(() => {
    storeHarness.state.workspaces = []
    storeHarness.state.currentWorkspace = null
    storeHarness.state.setWorkspaces.mockClear()
    storeHarness.state.setCurrentWorkspace.mockClear()
  })

  it('registers through the shared Main mutation queue without activating the workspace', async () => {
    const existing = workspace('workspace-existing', 'D:\\workspace-existing')
    const registered = workspace('workspace-registered', 'D:\\workspace-registered')
    storeHarness.state.workspaces = [existing]
    const activateWorkspace = vi.fn()
    vi.stubGlobal('window', { workbench: { activateWorkspace } })

    let releaseBlocker: (() => void) | undefined
    let blockerStarted = false
    const blocker = runSerializedMainWorkspaceMutation(() => new Promise<void>((resolve) => {
      blockerStarted = true
      releaseBlocker = resolve
    }))
    await vi.waitFor(() => expect(blockerStarted).toBe(true))

    const registration = registerWorkspaceAcrossSurfaces(registered)
    await Promise.resolve()
    expect(storeHarness.state.setWorkspaces).not.toHaveBeenCalled()

    expect(releaseBlocker).toBeTypeOf('function')
    releaseBlocker?.()
    await blocker
    const result = await registration

    expect(result).toEqual({
      workspace: registered,
      workspaces: [existing, registered],
      inserted: true,
    })
    expect(storeHarness.state.setWorkspaces).toHaveBeenCalledOnce()
    expect(storeHarness.state.setWorkspaces).toHaveBeenCalledWith([existing, registered])
    expect(storeHarness.state.setCurrentWorkspace).not.toHaveBeenCalled()
    expect(activateWorkspace).not.toHaveBeenCalled()
  })

  it('uses the Main-returned workspace id when registration repairs the same path', async () => {
    const staleRendererEntry = workspace('workspace-renderer-stale', 'D:\\Projects\\Workspace')
    const mainRegistered = {
      ...workspace('workspace-host-id', 'd:/projects/workspace/'),
      name: 'Updated workspace',
      branch: 'feature/updated',
    }
    storeHarness.state.workspaces = [staleRendererEntry]
    const activateWorkspace = vi.fn()
    vi.stubGlobal('window', { workbench: { activateWorkspace } })

    const result = await registerWorkspaceAcrossSurfaces(mainRegistered)

    expect(result.inserted).toBe(false)
    expect(result.workspace).toMatchObject({
      ...mainRegistered,
      id: mainRegistered.id,
    })
    expect(result.workspaces).toHaveLength(1)
    expect(result.workspaces[0]?.id).toBe(mainRegistered.id)
    expect(result.workspaces.some(({ id }) => id === staleRendererEntry.id)).toBe(false)
    expect(storeHarness.state.setWorkspaces).toHaveBeenCalledOnce()
    expect(storeHarness.state.setCurrentWorkspace).not.toHaveBeenCalled()
    expect(activateWorkspace).not.toHaveBeenCalled()
  })

  it('refreshes an already-active same-path workspace to the Main-owned id', async () => {
    const staleRendererEntry = workspace('workspace-renderer-stale', 'D:\\Projects\\Workspace')
    const mainRegistered = {
      ...workspace('workspace-host-id', 'd:/projects/workspace/'),
      name: 'Updated workspace',
    }
    storeHarness.state.workspaces = [staleRendererEntry]
    storeHarness.state.currentWorkspace = staleRendererEntry
    const activateWorkspace = vi.fn()
    vi.stubGlobal('window', { workbench: { activateWorkspace } })

    await registerWorkspaceAcrossSurfaces(mainRegistered)

    expect(storeHarness.state.currentWorkspace).toMatchObject({
      id: mainRegistered.id,
      name: mainRegistered.name,
    })
    expect(storeHarness.state.setCurrentWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ id: mainRegistered.id }),
      { persistSessionPreference: false },
    )
    expect(activateWorkspace).not.toHaveBeenCalled()
  })

  it('keeps a queued registration when a later activation began from the older Store view', async () => {
    const previous = workspace('workspace-previous', 'D:\\workspace-previous')
    const selected = workspace('workspace-selected', 'D:\\workspace-selected')
    const registered = workspace('workspace-registered', 'D:\\workspace-registered')
    storeHarness.state.workspaces = [previous, selected]
    storeHarness.state.currentWorkspace = previous
    const activateWorkspace = vi.fn(async () => selected)
    vi.stubGlobal('window', { workbench: { activateWorkspace } })

    let releaseBlocker: (() => void) | undefined
    let blockerStarted = false
    const blocker = runSerializedMainWorkspaceMutation(() => new Promise<void>((resolve) => {
      blockerStarted = true
      releaseBlocker = resolve
    }))
    await vi.waitFor(() => expect(blockerStarted).toBe(true))

    const registration = registerWorkspaceAcrossSurfaces(registered)
    const activation = selectWorkspaceAcrossSurfaces(selected, {
      persistSessionPreference: false,
    })
    releaseBlocker?.()

    await Promise.all([blocker, registration, activation])

    expect(storeHarness.state.workspaces.map(({ id }) => id)).toEqual([
      previous.id,
      selected.id,
      registered.id,
    ])
    expect(storeHarness.state.currentWorkspace).toMatchObject(selected)
  })

  it('activates a Main-registered selection without posting a Renderer workspace table', async () => {
    const selected = workspace('workspace-1', 'D:\\workspace')
    const activateWorkspace = vi.fn().mockResolvedValue(selected)
    const saveWorkspaces = vi.fn()
    vi.stubGlobal('window', { workbench: { activateWorkspace, saveWorkspaces } })

    const result = await selectDetectedWorkspaceAcrossSurfaces(selected)

    expect(activateWorkspace).toHaveBeenCalledWith('workspace-1')
    expect(saveWorkspaces).not.toHaveBeenCalled()
    expect(result.workspace).toMatchObject(selected)
    expect(storeHarness.state.currentWorkspace).toMatchObject(selected)
    expect(storeHarness.state.setCurrentWorkspace).toHaveBeenCalledWith(selected, {
      persistSessionPreference: true,
    })
  })

  it('can switch only the browsing surface without persisting an active-session preference', async () => {
    const selected = workspace('workspace-surface-only', 'D:\\workspace-surface-only')
    vi.stubGlobal('window', {
      workbench: {
        activateWorkspace: vi.fn().mockResolvedValue(selected),
      },
    })

    const result = await selectDetectedWorkspaceAcrossSurfaces(selected, {
      persistSessionPreference: false,
    })

    expect(result.committed).toBe(true)
    expect(storeHarness.state.currentWorkspace).toMatchObject(selected)
    expect(storeHarness.state.setCurrentWorkspace).toHaveBeenCalledWith(selected, {
      persistSessionPreference: false,
    })
  })

  it('does not mutate Renderer state when Main rejects or substitutes the workspace id', async () => {
    const selected = workspace('workspace-1', 'D:\\workspace')
    vi.stubGlobal('window', {
      workbench: {
        activateWorkspace: vi.fn().mockResolvedValue(workspace('workspace-2', 'D:\\other')),
      },
    })

    await expect(selectDetectedWorkspaceAcrossSurfaces(selected)).rejects.toThrow(
      'workspace_registry_activation_mismatch',
    )
    expect(storeHarness.state.setWorkspaces).not.toHaveBeenCalled()
    expect(storeHarness.state.setCurrentWorkspace).not.toHaveBeenCalled()
  })

  it('admits the target before draft detachment and rolls Main back when detachment is cancelled', async () => {
    const previous = workspace('workspace-previous', 'D:\\workspace-previous')
    const selected = workspace('workspace-selected', 'D:\\workspace-selected')
    storeHarness.state.workspaces = [previous, selected]
    storeHarness.state.currentWorkspace = previous
    const events: string[] = []
    const activateWorkspace = vi.fn(async (workspaceId: string | null) => {
      events.push(`activate:${workspaceId}`)
      return workspaceId === selected.id ? selected : previous
    })
    vi.stubGlobal('window', { workbench: { activateWorkspace } })

    const result = await selectWorkspaceAcrossSurfaces(selected, {
      workspaces: [previous, selected],
      beforeCommit: async () => {
        events.push('before-commit')
        return false
      },
    })

    expect(events).toEqual([
      'activate:workspace-selected',
      'before-commit',
      'activate:workspace-previous',
    ])
    expect(result.committed).toBe(false)
    expect(storeHarness.state.currentWorkspace).toBe(previous)
    expect(storeHarness.state.setWorkspaces).not.toHaveBeenCalled()
    expect(storeHarness.state.setCurrentWorkspace).not.toHaveBeenCalled()
  })

  it('commits Renderer selection only after the admitted draft transition succeeds', async () => {
    const previous = workspace('workspace-previous', 'D:\\workspace-previous')
    const selected = workspace('workspace-selected', 'D:\\workspace-selected')
    storeHarness.state.workspaces = [previous, selected]
    storeHarness.state.currentWorkspace = previous
    const events: string[] = []
    vi.stubGlobal('window', {
      workbench: {
        activateWorkspace: vi.fn(async () => {
          events.push('activate')
          return selected
        }),
      },
    })

    const result = await selectWorkspaceAcrossSurfaces(selected, {
      workspaces: [previous, selected],
      beforeCommit: async () => {
        events.push('before-commit')
        return true
      },
    })

    expect(events).toEqual(['activate', 'before-commit'])
    expect(result.committed).toBe(true)
    expect(storeHarness.state.currentWorkspace).toMatchObject(selected)
  })

  it('serializes overlapping selections so the latest user intent remains final', async () => {
    const previous = workspace('workspace-previous', 'D:\\workspace-previous')
    const first = workspace('workspace-first', 'D:\\workspace-first')
    const latest = workspace('workspace-latest', 'D:\\workspace-latest')
    storeHarness.state.workspaces = [previous, first, latest]
    storeHarness.state.currentWorkspace = previous
    let releaseFirst!: () => void
    const firstAdmission = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const activateWorkspace = vi.fn(async (workspaceId: string | null) => {
      if (workspaceId === first.id) await firstAdmission
      return workspaceId === latest.id ? latest : first
    })
    vi.stubGlobal('window', { workbench: { activateWorkspace } })

    const firstSelection = selectWorkspaceAcrossSurfaces(first, {
      workspaces: [previous, first, latest],
    })
    await vi.waitFor(() => expect(activateWorkspace).toHaveBeenCalledWith(first.id))
    const latestSelection = selectWorkspaceAcrossSurfaces(latest, {
      workspaces: [previous, first, latest],
    })

    expect(activateWorkspace).toHaveBeenCalledTimes(1)
    releaseFirst()
    await Promise.all([firstSelection, latestSelection])

    expect(activateWorkspace.mock.calls.map(([workspaceId]) => workspaceId)).toEqual([
      first.id,
      latest.id,
    ])
    expect(storeHarness.state.currentWorkspace).toMatchObject(latest)
  })

  it('removes by Main registry id and activates the authoritative fallback', async () => {
    const first = workspace('workspace-1', 'D:\\workspace-1')
    const second = workspace('workspace-2', 'D:\\workspace-2')
    storeHarness.state.workspaces = [first, second]
    storeHarness.state.currentWorkspace = first
    const removeWorkspace = vi.fn().mockResolvedValue([second])
    const activateWorkspace = vi.fn().mockResolvedValue(second)
    vi.stubGlobal('window', { workbench: { removeWorkspace, activateWorkspace } })

    const result = await removeWorkspaceAcrossSurfaces('workspace-1', {
      persistSessionPreference: false,
    })

    expect(removeWorkspace).toHaveBeenCalledWith('workspace-1')
    expect(activateWorkspace).toHaveBeenCalledWith('workspace-2')
    expect(result.workspaces).toEqual([second])
    expect(storeHarness.state.currentWorkspace).toEqual(second)
    expect(storeHarness.state.setCurrentWorkspace).toHaveBeenCalledWith(second, {
      persistSessionPreference: false,
    })
  })

  it('clears Main before removal when every registered fallback activation fails', async () => {
    const first = workspace('workspace-1', 'D:\\workspace-1')
    const offline = {
      ...workspace('workspace-offline', 'D:\\workspace-offline'),
      workspaceAvailability: 'offline',
    }
    storeHarness.state.workspaces = [first, offline]
    storeHarness.state.currentWorkspace = first
    let mainWorkspaceId: string | null = first.id
    const activateWorkspace = vi.fn(async (workspaceId: string | null) => {
      if (workspaceId === offline.id) throw new Error('workspace_path_unavailable')
      mainWorkspaceId = workspaceId
      return null
    })
    const removeWorkspace = vi.fn(async () => [offline])
    vi.stubGlobal('window', { workbench: { removeWorkspace, activateWorkspace } })

    const result = await removeWorkspaceAcrossSurfaces(first.id, {
      persistSessionPreference: false,
    })

    expect(activateWorkspace.mock.calls.map(([workspaceId]) => workspaceId)).toEqual([
      offline.id,
      null,
    ])
    expect(removeWorkspace).toHaveBeenCalledWith(first.id)
    expect(mainWorkspaceId).toBeNull()
    expect(result.workspace).toBeNull()
    expect(storeHarness.state.currentWorkspace).toBeNull()
  })

  it('rolls Main back and leaves Renderer untouched when removal fails after fallback admission', async () => {
    const first = workspace('workspace-1', 'D:\\workspace-1')
    const second = workspace('workspace-2', 'D:\\workspace-2')
    storeHarness.state.workspaces = [first, second]
    storeHarness.state.currentWorkspace = first
    let mainWorkspaceId: string | null = first.id
    const activateWorkspace = vi.fn(async (workspaceId: string | null) => {
      mainWorkspaceId = workspaceId
      return workspaceId === first.id ? first : second
    })
    const removeWorkspace = vi.fn().mockRejectedValue(new Error('registry write failed'))
    vi.stubGlobal('window', { workbench: { removeWorkspace, activateWorkspace } })

    await expect(removeWorkspaceAcrossSurfaces(first.id, {
      persistSessionPreference: false,
    })).rejects.toThrow('registry write failed')

    expect(activateWorkspace.mock.calls.map(([workspaceId]) => workspaceId)).toEqual([
      second.id,
      first.id,
    ])
    expect(mainWorkspaceId).toBe(first.id)
    expect(storeHarness.state.currentWorkspace).toBe(first)
    expect(storeHarness.state.setWorkspaces).not.toHaveBeenCalled()
    expect(storeHarness.state.setCurrentWorkspace).not.toHaveBeenCalled()
  })

  it('does not turn an unregistered historical path into workspace authority', async () => {
    const detectWorkspace = vi.fn()
    const saveWorkspaces = vi.fn()
    vi.stubGlobal('window', { workbench: { detectWorkspace, saveWorkspaces } })

    await expect(indexProjectPathAcrossSurfaces('D:\\unregistered')).resolves.toBeNull()
    expect(detectWorkspace).not.toHaveBeenCalled()
    expect(saveWorkspaces).not.toHaveBeenCalled()
  })

  it('does not let default-workspace bootstrap overwrite Main persisted selection', async () => {
    const selected = workspace('workspace-selected', 'D:\\workspace-selected')
    const defaultWorkspace = workspace('workspace-default-local', 'D:\\workspace-default')
    storeHarness.state.workspaces = [selected]
    const activateWorkspace = vi.fn(async (workspaceId: string | null) => (
      workspaceId === selected.id ? selected : defaultWorkspace
    ))
    vi.stubGlobal('window', {
      workbench: {
        ensureDefaultLocalWorkspace: vi.fn().mockResolvedValue(defaultWorkspace),
        getPlanProjectPath: vi.fn().mockResolvedValue(selected.path),
        activateWorkspace,
      },
    })

    const result = await ensureDefaultWorkspaceIndexedAcrossSurfaces({ selectWhenEmpty: true })

    expect(activateWorkspace).toHaveBeenCalledOnce()
    expect(activateWorkspace).toHaveBeenCalledWith(selected.id)
    expect(storeHarness.state.currentWorkspace).toMatchObject(selected)
    expect(result?.selected).toBe(true)
  })

  it('can prepare the default browsing workspace without rebinding an active session', async () => {
    const defaultWorkspace = workspace('workspace-default-local', 'D:\\workspace-default')
    vi.stubGlobal('window', {
      workbench: {
        ensureDefaultLocalWorkspace: vi.fn().mockResolvedValue(defaultWorkspace),
        activateWorkspace: vi.fn().mockResolvedValue(defaultWorkspace),
      },
    })

    const result = await ensureDefaultWorkspaceIndexedAcrossSurfaces({
      force: true,
      selectWhenEmpty: true,
      persistSessionPreference: false,
    })

    expect(result?.selected).toBe(true)
    expect(storeHarness.state.setCurrentWorkspace).toHaveBeenCalledWith(defaultWorkspace, {
      persistSessionPreference: false,
    })
  })
})
