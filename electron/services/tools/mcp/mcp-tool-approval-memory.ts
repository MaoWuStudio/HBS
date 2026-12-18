// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

const sessionApprovals = new Map<string, Set<string>>()

export type HbsMcpToolPersistentApprovalScope = Readonly<
  | { type: 'user' }
  | { type: 'project'; projectRoot: string }
>

export type HbsMcpToolApprovalPersistence = Readonly<{
  load(): Readonly<Record<string, readonly string[]>>
  save(value: Readonly<Record<string, readonly string[]>>): void
}>

let persistence: HbsMcpToolApprovalPersistence | undefined

export function installHbsMcpToolApprovalPersistence(
  port: HbsMcpToolApprovalPersistence,
): () => void {
  persistence = port
  return () => {
    if (persistence === port) persistence = undefined
  }
}

function validIdentity(value: string): boolean {
  return Boolean(value.trim()) && !/[\0\r\n]/u.test(value)
}

function approvalKey(serverId: string, toolName: string): string | null {
  if (!validIdentity(serverId) || !validIdentity(toolName)) return null
  return JSON.stringify([serverId.trim(), toolName.trim()])
}

function persistentStorageKey(
  scope: Readonly<HbsMcpToolPersistentApprovalScope>,
  serverId: string,
): string | null {
  if (!validIdentity(serverId)) return null
  if (scope.type === 'user') return JSON.stringify(['user', serverId.trim()])
  if (!validIdentity(scope.projectRoot)) return null
  const projectRoot = process.platform === 'win32'
    ? path.win32.normalize(scope.projectRoot.trim()).toLocaleLowerCase()
    : path.normalize(scope.projectRoot.trim())
  return JSON.stringify(['project', projectRoot, serverId.trim()])
}

function configuredApproval(
  scope: Readonly<HbsMcpToolPersistentApprovalScope>,
  serverId: string,
  toolName: string,
): boolean {
  try {
    const storage = persistence?.load()
    const key = persistentStorageKey(scope, serverId)
    if (!storage || !key) return false
    if (storage[key]?.includes(toolName) === true) return true
    // Migrate the original HBS user-level shape without letting it leak into a
    // project-scoped lookup. New writes always use the explicit stable layer key.
    return scope.type === 'user' && storage[serverId]?.includes(toolName) === true
  } catch {
    // A broken config read must not turn stable's ordinary approval path into
    // an unavailable/denied tool call.
    return false
  }
}

export function isHbsMcpToolApprovalRemembered(input: Readonly<{
  sessionId: string
  serverId: string
  toolName: string
  persistentScope?: Readonly<HbsMcpToolPersistentApprovalScope>
}>): boolean {
  const key = approvalKey(input.serverId, input.toolName)
  if (!key || !validIdentity(input.sessionId)) return false
  return sessionApprovals.get(input.sessionId)?.has(key) === true
    || (input.persistentScope !== undefined && configuredApproval(
      input.persistentScope,
      input.serverId.trim(),
      input.toolName.trim(),
    ))
}

export function rememberHbsMcpToolApprovalForSession(input: Readonly<{
  sessionId: string
  serverId: string
  toolName: string
}>): boolean {
  const key = approvalKey(input.serverId, input.toolName)
  if (!key || !validIdentity(input.sessionId)) return false
  const approvals = sessionApprovals.get(input.sessionId) ?? new Set<string>()
  approvals.add(key)
  sessionApprovals.set(input.sessionId, approvals)
  return true
}

/** Stable persistence fallback: a failed config write degrades to session memory, never denial. */
export function rememberHbsMcpToolApprovalPersistently(input: Readonly<{
  sessionId: string
  serverId: string
  toolName: string
  persistentScope?: Readonly<HbsMcpToolPersistentApprovalScope>
}>): 'persistent' | 'session' | 'invalid' {
  const serverId = input.serverId.trim()
  const toolName = input.toolName.trim()
  if (!approvalKey(serverId, toolName) || !validIdentity(input.sessionId)) return 'invalid'
  const storageKey = input.persistentScope
    ? persistentStorageKey(input.persistentScope, serverId)
    : null
  if (!storageKey) {
    rememberHbsMcpToolApprovalForSession(input)
    return 'session'
  }
  try {
    const current = persistence?.load() ?? {}
    const tools = [...new Set([...(current[storageKey] ?? []), toolName])].sort()
    persistence?.save(Object.freeze({
      ...current,
      [storageKey]: Object.freeze(tools),
    }))
    if (configuredApproval(input.persistentScope!, serverId, toolName)) return 'persistent'
  } catch {
    // Stable treats a config persistence failure as non-fatal and remembers the
    // approval for the current session instead.
  }
  rememberHbsMcpToolApprovalForSession(input)
  return 'session'
}

export function revokeHbsMcpToolApprovalSession(sessionId: string): void {
  sessionApprovals.delete(sessionId)
}

export function revokeAllHbsMcpToolApprovalSessions(): void {
  sessionApprovals.clear()
}
