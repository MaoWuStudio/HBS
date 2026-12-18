// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { getSessionParentSessionId } from './sessionVisibility'

/** One rendered sidebar row: `isBranch` marks the ones drawn indented under their source. */
export interface SessionBranchRow {
  session: SessionInfo
  isBranch: boolean
}

/**
 * Branches stay next to their parent, unless explicitly pinned or separated by manual ordering.
 *
 * 每一行还带着「是不是从别人下面挂出来的」，侧栏据此决定缩进。
 *
 * 缩进不能只看 parentSessionId：置顶的分叉是独立顶层行，导入的环状父子里也总有一条要当根，
 * 所以这里按「实际是从谁下面挂出来的」来标，跟真正的排布保持一致。
 */
export function orderSessionBranchRows(sessions: readonly SessionInfo[], manualOrder?: readonly string[]): SessionBranchRow[] {
  const ranks = new Map(manualOrder?.map((id, index) => [id, index]))
  const ordered = [...sessions].sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))
    || (ranks.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (ranks.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    || (right.lastMessageAt ?? right.updatedAt) - (left.lastMessageAt ?? left.updatedAt))
  const byId = new Map(ordered.map((session) => [session.id, session]))
  const manuallyAttached = new Set<string>()
  let family = new Set<string>()
  for (const id of manualOrder ?? []) {
    const session = byId.get(id)
    if (!session) continue
    const parent = getSessionParentSessionId(session)
    if (parent && family.has(parent)) manuallyAttached.add(id)
    else family = new Set()
    family.add(id)
  }
  const children = new Map<string, SessionInfo[]>()
  const attached = new Set<string>()
  for (const session of ordered) {
    const parentId = getSessionParentSessionId(session)
    if (!parentId || !byId.has(parentId) || parentId === session.id || session.pinned && !byId.get(parentId)?.pinned) continue
    if (ranks.has(session.id) && ranks.has(parentId) && !manuallyAttached.has(session.id)) continue
    attached.add(session.id)
    const siblings = children.get(parentId) ?? []
    siblings.push(session); children.set(parentId, siblings)
  }
  const result: SessionBranchRow[] = [], seen = new Set<string>()
  const appendFamily = (session: SessionInfo) => {
    const pending: SessionBranchRow[] = [{ session, isBranch: false }]
    while (pending.length) {
      const next = pending.pop()!
      if (seen.has(next.session.id)) continue
      seen.add(next.session.id); result.push(next)
      pending.push(...(children.get(next.session.id) ?? []).slice().reverse().map((child) => ({ session: child, isBranch: true })))
    }
  }
  for (const session of ordered) if (!attached.has(session.id)) appendFamily(session)
  // Imported parent references can form cycles; every saved session remains reachable.
  for (const session of ordered) appendFamily(session)
  return result
}
