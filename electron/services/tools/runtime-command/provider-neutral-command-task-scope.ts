// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import path from 'node:path'

import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

export type ProviderNeutralCommandTaskScopeInput = Readonly<Pick<
  ToolExecutionContext,
  'sessionId' | 'contextId' | 'workspaceRoot'
>>

const privateContextIds = new Set<string>()

/** Main-owned private work retains the parent permissions and audit identity,
 * but its command output and task notifications belong to this context only. */
export function registerProviderNeutralCommandPrivateTaskScope(context: Readonly<Pick<ToolExecutionContext, 'contextId'>>): () => void {
  privateContextIds.add(context.contextId)
  return () => { privateContextIds.delete(context.contextId) }
}

export function isProviderNeutralCommandPrivateTaskScope(context: Readonly<{ contextId?: string }>): boolean {
  return context.contextId !== undefined && privateContextIds.has(context.contextId)
}

/**
 * Stable Host-owned scope identity for Provider-neutral command task history.
 * The session/workspace pair is intentionally the only durable namespace.
 */
export function createProviderNeutralCommandTaskScopeKey(
  context: ProviderNeutralCommandTaskScopeInput,
): string {
  const workspaceRoot = path.resolve(context.workspaceRoot ?? '')
  const normalizedWorkspaceRoot = process.platform === 'win32'
    ? workspaceRoot.toLocaleLowerCase()
    : workspaceRoot
  const sessionId = context.sessionId?.trim()
  if (isProviderNeutralCommandPrivateTaskScope(context)) {
    return `private:${context.contextId}\0session:${sessionId ?? ''}\0workspace:${normalizedWorkspaceRoot}`
  }
  return sessionId
    ? `session:${sessionId}\0workspace:${normalizedWorkspaceRoot}`
    : `context:${context.contextId}\0workspace:${normalizedWorkspaceRoot}`
}

export function createProviderNeutralCommandTaskScopeDirectoryName(
  scopeKey: string,
): string {
  return createHash('sha256').update(scopeKey, 'utf8').digest('hex').slice(0, 24)
}
