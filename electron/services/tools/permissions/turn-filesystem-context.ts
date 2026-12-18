// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  isCurrentMainWorkspaceToolExecutionContext,
  issueMainToolFilesystemExecutionContext,
} from '../../sandbox/execution-context/tool-execution-context'
import {
  evaluateHbsTurnFilesystemPathAccess,
  snapshotHbsTurnFilesystemReadAuthority,
} from './turn-filesystem-access'
import type { HbsWorkerReadAuthoritySnapshot } from './turn-filesystem-read-evaluator'
import {
  isIssuedHbsTurnPermissionState,
  revalidateHbsTurnPermissionStateFilesystem,
  type HbsTurnPermissionState,
} from './turn-permission-state'

const pathKey = (value: string) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value)

const traversalWindowControllers = new WeakMap<object, Readonly<{
  enable: (windowMs: number) => () => void
  flush: () => void
  snapshotWorkerReadAuthority: () => HbsWorkerReadAuthoritySnapshot | null
}>>()

/**
 * Bounds redundant workspace/session root revalidation to short slices (e.g. 8ms)
 * during multi-entry read-only traversals (`list_files`, `glob_files`, `search_files`),
 * while every target path still resolves canonical identity and path rules on each access.
 * Callers disable the window and perform an uncoalesced check before returning results.
 */
export function enableHbsTurnFilesystemTraversalWindow(
  context: Readonly<ToolExecutionContext>,
  windowMs: number,
): () => void {
  const controller = traversalWindowControllers.get(context as object)
  return controller ? controller.enable(windowMs) : () => {}
}

export function flushHbsTurnFilesystemTraversalWindow(
  context: Readonly<ToolExecutionContext>,
): void {
  traversalWindowControllers.get(context as object)?.flush()
}

/** One invocation's path authority; approval never changes the session profile. */
export function createHbsTurnFilesystemExecutionContext(input: {
  source: ToolExecutionContext
  permissionState: Readonly<HbsTurnPermissionState>
  write: boolean
  approvedWriteTargets?: readonly string[]
  signal?: AbortSignal
}): ToolExecutionContext {
  input.signal?.throwIfAborted()
  const approved = new Set((input.approvedWriteTargets ?? []).map(pathKey))
  for (const target of input.approvedWriteTargets ?? []) {
    // Creating the requested file includes its missing parent directories only.
    let parent = path.dirname(target)
    while (!fs.existsSync(parent)) {
      approved.add(pathKey(parent))
      const next = path.dirname(parent)
      if (next === parent) break
      parent = next
    }
  }
  let activeWindowCount = 0
  let windowSliceMs = 0
  let sourceVerifiedUntil = 0
  let turnStateVerifiedUntil = 0
  const flush = () => {
    sourceVerifiedUntil = 0
    turnStateVerifiedUntil = 0
  }
  const context = issueMainToolFilesystemExecutionContext(input.source, {
    write: input.write,
    readSliceVerification: input.write
      ? undefined
      : {
          isVerified: () => activeWindowCount > 0 && performance.now() < sourceVerifiedUntil,
          markVerified: () => {
            if (activeWindowCount > 0 && windowSliceMs > 0) {
              sourceVerifiedUntil = performance.now() + windowSliceMs
            }
          },
        },
    assertPath: (canonicalPath, operation) => {
      let assumeTurnFilesystemVerified = false
      if (!input.write && operation === 'read' && activeWindowCount > 0 && windowSliceMs > 0) {
        const now = performance.now()
        if (now < turnStateVerifiedUntil) {
          assumeTurnFilesystemVerified = true
        } else if (
          isIssuedHbsTurnPermissionState(input.permissionState)
          && revalidateHbsTurnPermissionStateFilesystem(input.permissionState)
        ) {
          turnStateVerifiedUntil = performance.now() + windowSliceMs
          assumeTurnFilesystemVerified = true
        } else {
          flush()
          throw new Error('hbs_permission_turn_workspace_identity_changed')
        }
      }
      const decision = evaluateHbsTurnFilesystemPathAccess({
        permissionState: input.permissionState,
        operation,
        canonicalPath,
        assumeTurnFilesystemVerified,
      })
      if (decision.decision === 'allow') return
      if (decision.reasonCode === 'hbs_permission_turn_state_invalid_or_stale') throw new Error('hbs_permission_turn_workspace_identity_changed')
      if (operation === 'write' && approved.has(pathKey(canonicalPath))) {
        const read = evaluateHbsTurnFilesystemPathAccess({ permissionState: input.permissionState, operation: 'read', canonicalPath })
        if (read.decision === 'allow') return
      }
      throw new Error(decision.reasonCode)
    },
  })
  if (!input.write) {
    traversalWindowControllers.set(context, Object.freeze({
      enable: (requestedWindowMs: number) => {
        const clampedMs = Math.max(1, Math.min(16, requestedWindowMs))
        activeWindowCount += 1
        windowSliceMs = clampedMs
        let released = false
        return () => {
          if (released) return
          released = true
          activeWindowCount = Math.max(0, activeWindowCount - 1)
          if (activeWindowCount === 0) {
            windowSliceMs = 0
            flush()
          }
        }
      },
      flush,
      snapshotWorkerReadAuthority: () => {
        if (!isCurrentMainWorkspaceToolExecutionContext(input.source)) return null
        return snapshotHbsTurnFilesystemReadAuthority(input.permissionState)
      },
    }))
  }
  return context
}

export function snapshotHbsContextWorkerReadAuthority(
  context: Readonly<ToolExecutionContext>,
): HbsWorkerReadAuthoritySnapshot | null {
  const controller = traversalWindowControllers.get(context as object)
  if (controller) {
    return controller.snapshotWorkerReadAuthority()
  }
  if (!context.workspaceRoot || !isCurrentMainWorkspaceToolExecutionContext(context)) {
    return null
  }
  return Object.freeze({
    kind: 'manual-workspace-root',
    workspaceRoot: context.workspaceRoot,
    platform: process.platform,
  })
}
