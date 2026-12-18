// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import type { SessionWorkContext } from '@shared/workspace/workContext'

interface WorkspaceContextSource {
  id?: string | null
  path?: string | null
  kind?: 'main' | 'worktree' | null
  sessionId?: string | null
}

interface SessionContextSource {
  id?: string | null
  workContext?: unknown
  metadata?: Record<string, unknown> | null
}

function normalizeWorkspacePathForCompare(path: string | null | undefined): string {
  return (typeof path === 'string' ? path : '')
    .replace(/\\/g, '/')
    .replace(/\/+$/g, '')
    .toLowerCase()
}

export function isSessionWorkContext(value: unknown): value is SessionWorkContext {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof (value as Partial<SessionWorkContext>).runPosture === 'string',
  )
}

function resolveSessionWorkContextRootPath(context: SessionWorkContext | null): string | null {
  return context?.workspaceBinding?.rootPath
    ?? context?.projectRef?.rootPath
    ?? null
}

export function resolveActiveSessionWorkContext(
  session: SessionContextSource | null | undefined,
  workspaceRoot: string | null | undefined,
): SessionWorkContext | null {
  const workContext = isSessionWorkContext(session?.workContext)
    ? session.workContext
    : isSessionWorkContext(session?.metadata?.workContext)
      ? session.metadata.workContext
      : null

  if (!workContext) {
    return null
  }

  const contextRootPath = resolveSessionWorkContextRootPath(workContext)
  if (!contextRootPath) {
    return workContext
  }

  return normalizeWorkspacePathForCompare(contextRootPath) === normalizeWorkspacePathForCompare(workspaceRoot)
    ? workContext
    : null
}

export function buildWorkspaceFileOperationContext(input: {
  session?: SessionContextSource | null
  sessionId?: string | null
  workspace?: WorkspaceContextSource | null
  workspaceRoot?: string | null
  source: NonNullable<WorkspaceFileOperationContext['source']>
  actor?: WorkspaceFileOperationContext['actor']
  bindSession?: boolean
}): WorkspaceFileOperationContext | null {
  const workspaceRoot = input.workspaceRoot ?? input.workspace?.path ?? null
  if (!workspaceRoot) {
    return null
  }

  // A session worktree is private Main-owned authority. Even surfaces whose
  // ordinary workspace operations are intentionally session-agnostic must
  // carry the worktree's session selector so Main can rebind it to the private
  // provisioned binding. The selector is never sufficient without that Main
  // binding and exact workspace/path agreement.
  const bindSession = input.workspace?.kind === 'worktree'
    ? true
    : input.bindSession ?? true
  const sessionId = input.sessionId ?? input.session?.id ?? input.workspace?.sessionId ?? null

  return {
    sessionId: bindSession ? sessionId : null,
    workspaceId: input.workspace?.id ?? null,
    workspaceRoot,
    workContext: bindSession ? resolveActiveSessionWorkContext(input.session, workspaceRoot) : null,
    actor: input.actor ?? 'user',
    source: input.source,
  }
}
