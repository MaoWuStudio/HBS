// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { ToolExecutionContext, ResolvedToolExecutionPath } from '@shared/tools/toolExecutionContext'
import { isAppResourcePath } from '@shared/links/appResources'
import type { FileBatchResult, FileOperationPreview } from '@shared/workspace/fileBatchOperations'
import { FileBatchStore, type FileBatchRecord } from '../../persistence/database/file-batch-store'
import type { HostAuthorizedPathIdentity, WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { evaluateHbsTurnFilesystemPathAccess } from '../permissions/turn-filesystem-access'
import { revalidateHbsTurnPermissionStateFilesystem, type HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { isForbiddenDestructiveActionClassification, classifyDestructiveAction } from '../governance/destructive-action-governance'
import type { HumanToolApprovalResult } from '../permissions/human-tool-approval-host'

type FileOperationInput = { path: string; destination_path?: string }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stable = (a: HostAuthorizedPathIdentity, b: HostAuthorizedPathIdentity) => a.deviceId === b.deviceId && a.fileId === b.fileId && a.birthtimeNs === b.birthtimeNs && a.kind === b.kind
const sameRecordedIdentity = (actual: HostAuthorizedPathIdentity, expected: HostAuthorizedPathIdentity) =>
  isDeepStrictEqual(expected.mode === undefined ? { ...actual, mode: undefined } : actual, expected.mode === undefined ? { ...expected, mode: undefined } : expected)
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
/** Directory moves require full access. Record descendant identities without following symlinks. */
async function treeRevision(root: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256'), pending = ['']
  let nextYield = Date.now() + 16
  while (pending.length) {
    signal?.throwIfAborted()
    if (Date.now() >= nextYield) { await yieldTurn(); signal?.throwIfAborted(); nextYield = Date.now() + 16 }
    const relative = pending.pop()!, absolute = path.join(root, relative), stat = fs.lstatSync(absolute, { bigint: true })
    hash.update(JSON.stringify([relative, String(stat.dev), String(stat.ino), String(stat.birthtimeNs), String(stat.mtimeNs), String(stat.size), String(stat.mode)]))
    if (stat.isDirectory() && !stat.isSymbolicLink()) for (const name of fs.readdirSync(absolute).sort()) pending.push(path.join(relative, name))
  }
  return hash.digest('hex')
}
function parse(tool: 'file_move' | 'file_delete', raw: unknown): FileOperationInput[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('file_batch_arguments_invalid')
  const value = raw as Record<string, unknown>, field = tool === 'file_move' ? 'items' : 'paths', items = value[field]
  if (Object.keys(value).some((key) => value[key] != null && key !== field) || !Array.isArray(items) || !items.length) throw new Error('file_batch_items_required')
  return items.map((item) => {
    const row: unknown = tool === 'file_delete' ? { path: item } : item
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('file_batch_item_invalid')
    const entry = row as Record<string, unknown>
    if (typeof entry.path !== 'string' || !entry.path.trim() || tool === 'file_move' && (typeof entry.destination_path !== 'string' || !entry.destination_path.trim())
        || Object.keys(entry).some((key) => entry[key] != null && key !== 'path' && !(tool === 'file_move' && key === 'destination_path'))) throw new Error('file_batch_item_invalid')
    const destinationPath = typeof entry.destination_path === 'string' ? entry.destination_path : undefined
    if (isAppResourcePath(entry.path) || isAppResourcePath(destinationPath)) throw new Error('app_resource_read_only')
    return { path: entry.path, ...(destinationPath !== undefined ? { destination_path: destinationPath } : {}) }
  })
}
interface Execution {
  context: Readonly<ToolExecutionContext>
  permissionState: Readonly<HbsTurnPermissionState>
  invocationId: string
  signal?: AbortSignal
  assertCurrent: () => void
  approve: (items: readonly FileOperationPreview[]) => Promise<HumanToolApprovalResult>
  onTargetStart?: () => void
}

/** Whole-batch preparation, one approval, sequential effects and durable conflict-aware move undo. */
export class FileBatchService {
  private readonly active = new Set<string>()
  constructor(private readonly ports: { store: FileBatchStore; authority: () => WorkspaceFilesystemAuthorityPort; trash: (path: string) => Promise<void> }) { ports.store.initialize() }
  private authority(context: ToolExecutionContext): WorkspaceFilesystemAuthorityPort {
    const authority = this.ports.authority()
    if (!authority.isCurrentContext(context)) throw new Error('file_batch_context_retired')
    return authority
  }
  private target(context: ToolExecutionContext, requested: string, state?: Readonly<HbsTurnPermissionState>): ResolvedToolExecutionPath {
    const target = this.authority(context).resolvePathWithinToolExecutionContext(context, requested, 'write')
    const first = target.relativePath.replaceAll('\\', '/').split('/')[0]?.toLowerCase()
    if (!first || first === '.' || ['.git', '.hongbaoshu'].includes(first)) throw new Error('structured_workspace_protected_path')
    if (state) { const access = evaluateHbsTurnFilesystemPathAccess({ permissionState: state, operation: 'write', canonicalPath: target.absolutePath }); if (access.decision === 'deny') throw new Error(access.reasonCode) }
    return target
  }
  private absent(context: ToolExecutionContext, target: ResolvedToolExecutionPath): void {
    try { this.authority(context).captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['file', 'directory'] }); throw new Error('file_move_destination_exists') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  private checkMoveDestination(input: Execution, source: ResolvedToolExecutionPath, destination: ResolvedToolExecutionPath): void {
    const authority = this.authority(input.context)
    if (!source.insideWorkspace || !destination.insideWorkspace || source.scopeRoot !== destination.scopeRoot) {
      throw new Error('file_move_outside_workspace')
    }
    if (destination.scopeRelativePath.toLowerCase().split('/').some(part => part === '.git' || part === '.hongbaoshu')) {
      throw new Error('structured_workspace_protected_path')
    }
    let cursor = destination.scopeRoot
    for (const part of destination.scopeRelativePath.split('/').slice(0, -1)) {
      cursor = path.join(cursor, part)
      const parent = authority.resolvePathWithinToolExecutionContext(input.context, cursor, 'write')
      const stat = fs.lstatSync(parent.absolutePath, { throwIfNoEntry: false })
      if (!stat) this.target(input.context, cursor, input.permissionState)
      else if (!stat.isDirectory()) throw new Error(`ENOTDIR: move destination parent is not a directory: ${cursor}`)
    }
    this.absent(input.context, destination)
  }
  private cleanCreatedDirectories(context: ToolExecutionContext, record: FileBatchRecord): void {
    const authority = this.authority(context)
    for (const dir of [...record.createdDirectories ?? []].reverse()) {
      try {
        const target = this.target(context, dir.path)
        const isDestinationParent = record.items.some(item => {
          if (!item.destination) return false
          const relative = path.relative(target.absolutePath, item.destination)
          return relative !== '' && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..'
        })
        if (!target.insideWorkspace || !isDestinationParent) throw new Error('file_batch_directory_binding_invalid')
        const current = authority.captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['directory', 'file'] })
        if (stable(dir.identity, current)) {
          authority.removeHostAuthorizedPath({ context, target, expectedIdentity: dir.identity, emptyDirectoryOnly: true })
        }
      } catch (error) {
        // Replaced parents (including junctions) and directories with new
        // children cease to be cleanup targets. Never traverse their contents.
        if (['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
        if (['workspace_path_reparse_escape', 'workspace_path_unresolved_reparse', 'workspace_mutation_reparse_target'].includes(reason(error))) continue
        throw error
      }
    }
  }
  private rootIdentity(context: ToolExecutionContext): HostAuthorizedPathIdentity {
    const authority = this.authority(context), target = authority.resolvePathWithinToolExecutionContext(context, '.', 'write')
    return authority.captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['directory'] })
  }
  private project(record: FileBatchRecord, message?: string): FileBatchResult {
    return { schemaVersion: 1, kind: 'file-operations', sessionId: record.sessionId, action: record.lastAction ?? record.action, status: record.status,
      items: record.items.map(({ path, destinationPath, operation, state, error }) => ({ path, ...(destinationPath ? { destinationPath } : {}), operation, state, ...(error ? { error } : {}) })),
      ...(record.action === 'move' && record.items.some((item) => item.state === 'completed' || item.undoStarted && item.state === 'unknown') ? { changeId: record.id } : {}),
      ...(record.action === 'delete' ? { trash: 'system' as const } : {}), ...(message ? { message } : {}) }
  }
  read(id: string, sessionId: string): FileBatchResult {
    const record = this.ports.store.get(id)
    if (!record || record.sessionId !== sessionId) throw new Error('file_batch_record_missing')
    return this.project(record)
  }
  async execute(tool: 'file_move' | 'file_delete', raw: unknown, input: Execution): Promise<FileBatchResult> {
    let record: FileBatchRecord | undefined
    let requestDigest: string | undefined
    let currentTargetStarted = false
    const onTargetStart = () => { currentTargetStarted = true; input.onTargetStart?.() }
    const action = tool === 'file_move' ? 'move' : 'delete'
    const check = () => {
      input.signal?.throwIfAborted(); input.assertCurrent()
      if (!revalidateHbsTurnPermissionStateFilesystem(input.permissionState) || input.permissionState.sandboxMode === 'read-only'
          || input.context.sessionId !== input.permissionState.sessionId || input.context.workspaceRoot !== input.permissionState.workspaceRoot) throw new Error('file_batch_permission_unavailable')
      this.authority(input.context)
    }
    try {
      check()
      const items = parse(tool, raw)
      requestDigest = digest({ tool, items })
      const previous = this.ports.store.find(input.permissionState.sessionId, input.invocationId)
      if (previous) { if (previous.requestDigest !== requestDigest) throw new Error('file_batch_replay_diverged'); return this.project(previous) }
      const authority = this.authority(input.context), names = new Set<string>()
      const prepared: Array<{ source: ResolvedToolExecutionPath; destination?: ResolvedToolExecutionPath; before: HostAuthorizedPathIdentity; beforeTree?: string; operation: FileOperationPreview['operation'] }> = []
      let yieldAt = performance.now() + 16
      for (const item of items) {
        if (performance.now() >= yieldAt) { await yieldTurn(); yieldAt = performance.now() + 16 }
        check()
        if (isForbiddenDestructiveActionClassification(classifyDestructiveAction({ toolName: tool, args: item }))) throw new Error('file_batch_target_forbidden')
        const source = this.target(input.context, item.path, input.permissionState)
        const before = authority.captureHostAuthorizedPathIdentity({ context: input.context, target: source, allowedKinds: action === 'delete' ? ['file'] : ['file', 'directory'] })
        if (before.kind === 'directory' && input.permissionState.permissionProfile.type !== 'disabled') throw new Error('hbs_permission_profile_directory_relocation_unavailable')
        const destination = item.destination_path ? this.target(input.context, item.destination_path, input.permissionState) : undefined
        for (const target of [source, destination].filter((value): value is ResolvedToolExecutionPath => Boolean(value))) {
          const key = authority.normalizeFilesystemPathForComparison(target.absolutePath)
          if (names.has(key)) throw new Error('file_batch_overlapping_paths')
          names.add(key)
        }
        if (destination) this.checkMoveDestination(input, source, destination)
        prepared.push({ source, destination, before, ...(before.kind === 'directory' ? { beforeTree: await treeRevision(source.absolutePath, input.signal) } : {}), operation: action === 'delete' ? 'delete' : path.dirname(source.absolutePath) === path.dirname(destination!.absolutePath) ? 'rename' : 'move' })
      }
      // Moving a parent and a child in one sequential batch would invalidate later prepared identities.
      for (const candidate of names) {
        for (let i = 0; i < candidate.length; i++) {
          if ((candidate[i] === '/' || candidate[i] === '\\') && names.has(candidate.slice(0, i))) {
            throw new Error('file_batch_overlapping_paths')
          }
        }
      }
      const rootIdentity = this.rootIdentity(input.context)
      const approved = await input.approve(prepared.map((entry) => ({ path: entry.source.absolutePath, ...(entry.destination ? { destinationPath: entry.destination.absolutePath } : {}), kind: entry.before.kind, operation: entry.operation, revision: digest([entry.before, entry.beforeTree]) })))
      if (!approved.approved) return { schemaVersion: 1, kind: 'file-operations', action, status: approved.status === 'cancelled' ? 'cancelled' : 'failed', sessionId: input.permissionState.sessionId, items: [], message: approved.message }
      const checkReviewedRoot = () => {
        check()
        if (!stable(rootIdentity, this.rootIdentity(input.context))) throw new Error('file_batch_workspace_changed')
      }
      checkReviewedRoot()
      for (const entry of prepared) {
        if (performance.now() >= yieldAt) { await yieldTurn(); checkReviewedRoot(); yieldAt = performance.now() + 16 }
        if (!isDeepStrictEqual(authority.captureHostAuthorizedPathIdentity({ context: input.context, target: entry.source, allowedKinds: [entry.before.kind] }), entry.before)) throw new Error('file_batch_changed_since_review')
        if (entry.beforeTree && await treeRevision(entry.source.absolutePath, input.signal) !== entry.beforeTree) throw new Error('file_batch_changed_since_review')
        if (entry.destination) this.checkMoveDestination(input, entry.source, entry.destination)
      }
      record = { schemaVersion: 1, id: randomUUID(), sessionId: input.permissionState.sessionId, invocationId: input.invocationId, requestDigest, workspaceId: input.context.workspaceId!, root: input.context.workspaceRoot!, rootIdentity, action, status: 'partial',
        items: prepared.map((entry) => ({ path: entry.source.relativePath, ...(entry.destination ? { destinationPath: entry.destination.relativePath, destination: entry.destination.absolutePath } : {}), source: entry.source.absolutePath, before: entry.before, ...(entry.beforeTree ? { beforeTree: entry.beforeTree } : {}), operation: entry.operation, state: 'pending' })) }
      const winner = this.ports.store.create(record)
      if (winner) {
        record = undefined
        if (winner.requestDigest !== requestDigest) throw new Error('file_batch_replay_diverged')
        return this.project(winner)
      }
      this.active.add(record.id)
      for (let index = 0; index < prepared.length; index += 1) {
        if (performance.now() >= yieldAt) { await yieldTurn(); checkReviewedRoot(); yieldAt = performance.now() + 16 }
        check()
        const entry = prepared[index], row = record.items[index]
        // Recheck each path after prior asynchronous system-trash operations.
        const source = this.target(input.context, entry.source.absolutePath, input.permissionState)
        if (!isDeepStrictEqual(authority.captureHostAuthorizedPathIdentity({ context: input.context, target: source, allowedKinds: [entry.before.kind] }), entry.before)) throw new Error('file_batch_changed_since_review')
        if (entry.beforeTree && await treeRevision(source.absolutePath, input.signal) !== entry.beforeTree) throw new Error('file_batch_changed_since_review')
        const destination = entry.destination ? this.target(input.context, entry.destination.absolutePath, input.permissionState) : undefined
        if (destination) this.absent(input.context, destination)
        check()
        currentTargetStarted = false
        row.state = 'unknown'; this.ports.store.save(record, { item: index })
        if (destination) {
          const batch = record
          row.after = authority.renameHostAuthorizedPath({ context: input.context, source, destination, expectedSourceIdentity: entry.before, onTargetStart, exclusive: true,
            createParents: {
              authorizeCreation: parent => { check(); this.target(input.context, parent, input.permissionState) },
              onCreated: (parent, identity) => {
                (batch.createdDirectories ??= []).push({ path: parent, identity })
                this.ports.store.save(batch, { directory: batch.createdDirectories.length - 1 })
              },
            },
          })
        } else await authority.trashHostAuthorizedPath({ context: input.context, target: source, expectedIdentity: entry.before, trash: async target => { onTargetStart(); await this.ports.trash(target) } })
        if (destination && entry.before.kind === 'directory') row.afterTree = await treeRevision(destination.absolutePath, input.signal)
        row.state = 'completed'; this.ports.store.save(record, { item: index })
      }
      record.status = 'completed'; this.ports.store.save(record)
      return this.project(record)
    } catch (error) {
      // Another invocation may have committed while this preview was waiting
      // for approval, even changing a reviewed path before our next check.
      if (!record && requestDigest !== undefined) {
        try {
          check()
          const winner = this.ports.store.find(input.permissionState.sessionId, input.invocationId)
          if (winner?.requestDigest === requestDigest) return this.project(winner)
        } catch { /* Preserve the original authorization or preparation failure. */ }
      }
      if (record) {
        const row = record.items.find((item) => item.state === 'unknown') ?? record.items.find((item) => item.state === 'pending')
        if (row) {
          // A fresh pre-effect intent is not evidence of dispatch. Retained
          // intents return above unchanged; started effects remain unknown.
          if (row.state === 'pending' || !currentTargetStarted) row.state = 'failed'
          row.error = reason(error)
        }
        record.status = record.items.some((item) => item.state === 'completed' || item.state === 'unknown') ? 'partial' : input.signal?.aborted ? 'cancelled' : 'failed'
        let message = reason(error)
        if (record.status !== 'partial') {
          try { this.cleanCreatedDirectories(input.context, record) }
          catch (cleanupError) { message += '\n' + reason(cleanupError) }
        }
        try { this.ports.store.save(record) } catch { /* The pre-effect intent remains durable; never replay an uncertain operation. */ }
        return this.project(record, message)
      }
      return { schemaVersion: 1, kind: 'file-operations', sessionId: input.permissionState.sessionId, action, status: input.signal?.aborted ? 'cancelled' : 'failed', items: [], message: reason(error) }
    } finally { if (record) this.active.delete(record.id) }
  }

  async undo(id: string, sessionId: string): Promise<FileBatchResult> {
    if (this.active.has(id)) throw new Error('file_batch_in_progress')
    this.active.add(id)
    let context: ToolExecutionContext | null = null
    try {
      const record = this.ports.store.get(id)
      if (!record || record.sessionId !== sessionId || record.action !== 'move') throw new Error('file_batch_record_missing')
      if (record.status === 'undone') return this.project(record)
      const authority = this.ports.authority()
      context = authority.resolveHostWorkspaceWriteContext({ folderPath: record.root, sessionId, workspaceId: record.workspaceId, workspaceRoot: record.root })
      if (!context || !stable(record.rootIdentity, this.rootIdentity(context))) throw new Error('file_batch_workspace_changed')
      record.lastAction = 'undo'; this.ports.store.save(record)
      const errors: string[] = []
      let yieldAt = performance.now() + 16
      for (let index = record.items.length - 1; index >= 0; index--) {
        if (performance.now() >= yieldAt) {
          await yieldTurn()
          if (!stable(record.rootIdentity, this.rootIdentity(context))) throw new Error('file_batch_workspace_changed')
          yieldAt = performance.now() + 16
        }
        const item = record.items[index]!
        if (item.state !== 'completed' && !(item.state === 'unknown' && item.undoStarted)) continue
        try {
          const source = this.target(context, item.destination!), destination = this.target(context, item.source)
          if (item.undoStarted) {
            try {
              const restored = authority.captureHostAuthorizedPathIdentity({ context, target: destination, allowedKinds: [item.before.kind] })
              if (item.after && stable(item.after, restored)) { this.absent(context, source); item.state = 'restored'; this.ports.store.save(record, { item: index }); continue }
            } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code))) throw error }
          }
          const currentSourceIdentity = item.after
            ? authority.captureHostAuthorizedPathIdentity({ context, target: source, allowedKinds: [item.after.kind] })
            : null
          if (!item.after || !currentSourceIdentity || !sameRecordedIdentity(currentSourceIdentity, item.after)) throw new Error('file_batch_undo_conflict')
          if (item.after.kind === 'directory' && (!item.afterTree || await treeRevision(source.absolutePath) !== item.afterTree)) throw new Error('file_batch_undo_conflict')
          this.absent(context, destination)
          item.undoStarted = true; item.state = 'unknown'; this.ports.store.save(record, { item: index })
          authority.renameHostAuthorizedPath({ context, source, destination, expectedSourceIdentity: currentSourceIdentity, exclusive: true })
          item.state = 'restored'; delete item.error; this.ports.store.save(record, { item: index })
        } catch (error) { item.error = reason(error); errors.push(item.error); this.ports.store.save(record, { item: index }) }
      }
      try { this.cleanCreatedDirectories(context, record) } catch (error) { errors.push(reason(error)) }
      record.status = !errors.length && record.items.every((item) => ['restored', 'pending', 'failed'].includes(item.state)) ? 'undone' : 'partial'
      this.ports.store.save(record)
      return this.project(record, errors.join('\n') || undefined)
    } finally { if (context) this.ports.authority().releaseContext(context); this.active.delete(id) }
  }
}
let installed: FileBatchService | undefined
export function installFileBatchService(service: FileBatchService): void { installed = service }
export function currentFileBatchService(): FileBatchService | undefined { return installed }
