// SPDX-License-Identifier: MPL-2.0
import path from 'path'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { HongBaoShuRuntimeService } from './runtime-service'

const MAX_SHARED_RUNTIME_WORKSPACES = 32
const runtimeByWorkspace = new BoundedLruMap<string, HongBaoShuRuntimeService>(
  MAX_SHARED_RUNTIME_WORKSPACES,
)

function normalizeWorkspaceRoot(cwd?: string) {
  return path.resolve(cwd || process.cwd())
}

export function getSharedRuntimeService(options?: { cwd?: string }) {
  const workspaceRoot = normalizeWorkspaceRoot(options?.cwd)
  let runtime = runtimeByWorkspace.get(workspaceRoot)

  if (!runtime) {
    runtime = new HongBaoShuRuntimeService(workspaceRoot)
    runtimeByWorkspace.set(workspaceRoot, runtime)
  }

  return {
    workspaceRoot,
    runtime,
  }
}

export function clearSharedRuntimeServices() {
  runtimeByWorkspace.clear()
}

export function listSharedRuntimeWorkspaces() {
  return [...runtimeByWorkspace.keys()]
}
