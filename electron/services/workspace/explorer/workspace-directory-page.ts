// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceDirectoryPage } from '@shared/workspace/workspaceFiles'
import type { HostAuthorizedPathIdentity, HostReadableDirectoryCursor, WorkspaceFilesystemAuthorityPort } from '../files/workspace-filesystem-authority-port'

export const ignoredWorkspaceTreeEntries = new Set(['.git', '.config', '.claude', '.hongbaoshu', 'node_modules'])
// A transport page, never a total-result limit. Empty filtered pages retain their cursor.
const DIRECTORY_PAGE_SIZE = 256

function snapshotKey(identity: HostAuthorizedPathIdentity): string {
  return JSON.stringify([identity.deviceId, identity.fileId, identity.birthtimeNs, identity.modifiedAtNs, identity.byteLength])
}

interface ActivePage {
  senderId: number
  scope: string
  sessionId?: string
  rootPath: string
  cursor: HostReadableDirectoryCursor
  offset: number
  busy: boolean
}

function decodeCursor(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') throw new Error('workspace_directory_cursor_invalid')
  const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('workspace_directory_cursor_invalid')
  return parsed as Record<string, unknown>
}

export class WorkspaceDirectoryPageReader {
  private readonly active = new Map<string, ActivePage>()

  async close(senderId: number, encoded: unknown, failedRequest?: { folderPath?: unknown; sessionId?: unknown }): Promise<void> {
    if (typeof encoded !== 'string') return
    let token: unknown
    try { token = decodeCursor(encoded).token } catch { return }
    if (typeof token !== 'string') return
    const page = this.active.get(token)
    if (failedRequest && page) {
      const session = typeof failedRequest.sessionId === 'string' ? failedRequest.sessionId.trim() || undefined : undefined
      if (session !== page.sessionId || typeof failedRequest.folderPath !== 'string' || !path.isAbsolute(failedRequest.folderPath)
        || path.relative(page.rootPath, failedRequest.folderPath) !== '') return
    }
    await this.release(senderId, token)
  }

  async closeSender(senderId: number) {
    await Promise.all([...this.active.entries()].filter(([, page]) => page.senderId === senderId)
      .map(([token]) => this.release(senderId, token)))
  }

  private async release(senderId: number, token: string) {
    const current = this.active.get(token)
    if (current?.senderId !== senderId) return
    this.active.delete(token)
    await current.cursor.close()
  }

  async read(input: {
    authority: WorkspaceFilesystemAuthorityPort
    context: ToolExecutionContext
    rootPath: string
    relativePath: string
    senderId: number
    cursor?: unknown
  }): Promise<WorkspaceDirectoryPage> {
    const normalize = input.authority.normalizeFilesystemPathForComparison
    const scope = JSON.stringify([input.context.workspaceId, input.context.workspaceRoot && normalize(input.context.workspaceRoot),
      input.context.sessionId, input.context.actor, input.context.ownerRef])
    let parsed: Record<string, unknown> | undefined
    if (input.cursor != null) {
      try { parsed = decodeCursor(input.cursor) } catch { throw new Error('workspace_directory_cursor_invalid') }
    }
    let token = typeof parsed?.token === 'string' ? parsed.token : undefined
    let active = token ? this.active.get(token) : undefined
    if (active && (active.senderId !== input.senderId || active.scope !== scope)) throw new Error('workspace_directory_cursor_owner_changed')

    const target = input.authority.resolvePathWithinToolExecutionContext(input.context, input.relativePath || '.', 'read')
    const identity = input.authority.captureHostReadablePathIdentity({ context: input.context, target, allowedKinds: ['directory'] })
    const key = snapshotKey(identity)
    let offset = 0
    if (parsed) {
      if (!Number.isSafeInteger(parsed.offset) || (parsed.offset as number) < 0 || typeof parsed.path !== 'string'
        || normalize(parsed.path) !== normalize(target.absolutePath)) throw new Error('workspace_directory_cursor_invalid')
      if (parsed.identity !== key) throw new Error('目录在扫描中发生变化，请重新搜索。')
      offset = parsed.offset as number
    }
    if (active && (active.offset !== offset || active.busy)) active = undefined
    if (!active && input.authority.createDirectoryReadCursor) {
      token = randomUUID()
      active = { senderId: input.senderId, scope, sessionId: input.context.sessionId, rootPath: input.rootPath, cursor: input.authority.createDirectoryReadCursor(), busy: false, offset }
      this.active.set(token, active)
    }
    if (active) active.busy = true
    try {
      const page = await input.authority.readHostReadableDirectorySnapshotAsync({ context: input.context, target, expectedIdentity: identity,
        maxEntries: DIRECTORY_PAGE_SIZE, offset, cursor: active?.cursor, skipUnsupportedEntries: true, isolateUnreadableEntries: true })
      const unreadablePaths = page.unreadableEntryNames?.filter((name) => !ignoredWorkspaceTreeEntries.has(name.toLocaleLowerCase()))
        .map((name) => path.relative(input.rootPath, path.join(target.absolutePath, name)).replace(/\\/gu, '/'))
      const nodes = page.entries.filter(entry => !ignoredWorkspaceTreeEntries.has(entry.name.toLocaleLowerCase()))
        .map(entry => ({ name: entry.name, path: path.relative(input.rootPath, entry.target.absolutePath).replace(/\\/gu, '/'), isFolder: entry.identity.kind === 'directory' }))
      if (active && token) {
        if (page.nextOffset === undefined) await this.release(input.senderId, token)
        else active.offset = page.nextOffset
      }
      return { nodes, nextCursor: page.nextOffset === undefined ? null
        : Buffer.from(JSON.stringify({ offset: page.nextOffset, path: target.absolutePath, identity: key, token })).toString('base64url'),
        ...(unreadablePaths?.length ? { unreadablePaths } : {}) }
    } catch (error) {
      if (active && token) await this.release(input.senderId, token)
      throw error
    } finally { if (active) active.busy = false }
  }
}
