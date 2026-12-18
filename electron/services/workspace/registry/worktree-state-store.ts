// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../host/platform-composition'
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreePreferences } from '@shared/workspace/worktreeManagement'
import type { WorkspaceEntry } from './workspace-registry-service'
import { readConfigDocument, writeConfigDocumentAtomically } from '../../config/config-file-persistence'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'

export interface ManagedWorktreeRecord extends WorkspaceEntry { basePath: string; commonDirectory: string; createdAt: number; [key: string]: unknown }
export interface WorktreeSnapshotRecord {
  id: string
  workspace: ManagedWorktreeRecord
  directory: string
  gitDirectory: string
  head: string
  objectPacks?: string[]
  deletedAt: string
  state: 'ready' | 'removed'
  [key: string]: unknown
}
interface WorktreeState {
  schemaVersion: 1
  preferences: WorktreePreferences & { [key: string]: unknown }
  worktrees: ManagedWorktreeRecord[]
  snapshots: WorktreeSnapshotRecord[]
  [key: string]: unknown
}
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const defaults = (): WorktreeState => ({ schemaVersion: 1, preferences: { rootPath: null, fetchBeforeCreate: false, autoCleanup: false, keepCount: 15 }, worktrees: [], snapshots: [] })
const { absoluteKey: pathKey } = workspacePlatform

function validPreferences(value: unknown): value is WorktreeState['preferences'] {
  return object(value) && (value.rootPath === null || typeof value.rootPath === 'string' && path.isAbsolute(value.rootPath))
    && typeof value.fetchBeforeCreate === 'boolean' && typeof value.autoCleanup === 'boolean'
    && Number.isSafeInteger(value.keepCount) && Number(value.keepCount) >= 0
}

function validWorktree(value: unknown): value is ManagedWorktreeRecord {
  return object(value) && ['id', 'name', 'path', 'branch', 'basePath', 'commonDirectory'].every(key => typeof value[key] === 'string')
    && [value.path, value.basePath, value.commonDirectory].every(value => path.isAbsolute(String(value)))
    && typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
    && (value.baseWorkspaceId == null || typeof value.baseWorkspaceId === 'string')
    && (value.sessionId == null || typeof value.sessionId === 'string')
}

function validSnapshot(value: unknown): value is WorktreeSnapshotRecord {
  return object(value) && typeof value.id === 'string' && /^[a-f\d-]{36}$/iu.test(value.id)
    && typeof value.directory === 'string' && path.isAbsolute(value.directory) && path.basename(value.directory) === value.id
    && typeof value.gitDirectory === 'string' && path.isAbsolute(value.gitDirectory)
    && typeof value.head === 'string' && /^[a-f\d]{40,64}$/iu.test(value.head) && typeof value.deletedAt === 'string'
    && (value.state === 'ready' || value.state === 'removed') && validWorktree(value.workspace)
    && (value.objectPacks === undefined || Array.isArray(value.objectPacks) && value.objectPacks.every(value => typeof value === 'string' && /^[a-f\d]{40,64}$/iu.test(value)))
}

function rawId(value: unknown): string | undefined { return object(value) && typeof value.id === 'string' ? value.id : undefined }

function inspectRows<T extends { id: string }>(value: unknown, valid: (entry: unknown) => entry is T) {
  const raw: unknown[] = Array.isArray(value) ? value : []
  const counts = new Map<string, number>()
  for (const row of raw) {
    const id = rawId(row)
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const rows = raw.filter((entry): entry is T => valid(entry) && counts.get(entry.id) === 1)
  return { rows, incomplete: !Array.isArray(value) || rows.length !== raw.length }
}

function replaceRows<T extends { id: string }>(raw: unknown, previous: T[], next: T[], error: string): unknown {
  if (previous === next) return raw
  if (!Array.isArray(raw)) throw new Error(error)
  const previousRows = new Set<unknown>(previous), nextById = new Map(next.map(row => [row.id, row]))
  if (nextById.size !== next.length || raw.some(row => !previousRows.has(row) && nextById.has(rawId(row) ?? ''))) throw new Error(error)
  const result: unknown[] = []
  for (const row of raw) {
    if (!previousRows.has(row)) { result.push(row); continue }
    const id = rawId(row)!
    const replacement = nextById.get(id)
    if (replacement) { result.push(replacement); nextById.delete(id) }
  }
  return [...result, ...nextById.values()]
}

export class WorktreeStateStore {
  constructor(private readonly filename = path.join(resolveAppStorageBaseDir(), 'worktree-management.json')) {}
  private assertRegularConfigurationFile(): void {
    const stat = fs.lstatSync(this.filename)
    if (!stat.isFile() || stat.isSymbolicLink() || pathKey(fs.realpathSync.native(this.filename)) !== pathKey(this.filename)) {
      throw new Error('worktree_state_path_invalid')
    }
  }
  prepareConfigurationFile(): string {
    try { this.assertRegularConfigurationFile() }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      fs.mkdirSync(path.dirname(this.filename), { recursive: true })
      try { fs.writeFileSync(this.filename, `${JSON.stringify(defaults(), null, 2)}\n`, { flag: 'wx', mode: 0o600 }) }
      catch (failure) { if ((failure as NodeJS.ErrnoException)?.code !== 'EEXIST') throw failure }
      this.assertRegularConfigurationFile()
    }
    return this.filename
  }
  private readDocument(): Record<string, unknown> {
    try { this.assertRegularConfigurationFile() }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return defaults()
      throw error
    }
    const result = readConfigDocument(this.filename)
    if (result.status === 'absent') return defaults()
    if (result.status !== 'valid') throw new Error('worktree_state_unreadable')
    const value = result.parsed
    if (value.schemaVersion !== 1) throw new Error('worktree_state_version_unsupported')
    return value
  }
  private project(document: Record<string, unknown>): { state: WorktreeState; metadataIssues: string[] } {
    const worktrees = inspectRows(document.worktrees, validWorktree), snapshots = inspectRows(document.snapshots, validSnapshot)
    const preferences = validPreferences(document.preferences) ? document.preferences : null
    const metadataIssues = [!preferences && 'worktree_preferences_invalid', worktrees.incomplete && 'managed_worktree_record_invalid', snapshots.incomplete && 'worktree_snapshot_invalid'].filter((issue): issue is string => Boolean(issue))
    return { state: { ...document, schemaVersion: 1, preferences: preferences ?? defaults().preferences, worktrees: worktrees.rows, snapshots: snapshots.rows }, metadataIssues }
  }
  observe() { return this.project(this.readDocument()) }
  read(): WorktreeState { return this.observe().state }
  readPreferences(): WorktreeState['preferences'] {
    const { preferences } = this.readDocument()
    if (!validPreferences(preferences)) throw new Error('worktree_preferences_invalid')
    return preferences
  }
  assertSnapshotsWritable(): void {
    if (!Array.isArray(this.readDocument().snapshots)) throw new Error('worktree_snapshot_records_unavailable')
  }
  assertWorktreeTarget(record: Pick<ManagedWorktreeRecord, 'id' | 'path' | 'commonDirectory' | 'sessionId'>, remove = false): void {
    const { worktrees } = this.readDocument()
    if (!Array.isArray(worktrees)) throw new Error('managed_worktree_records_unavailable')
    const target = pathKey(record.path)
    const common = pathKey(record.commonDirectory)
    const matches = worktrees.filter(candidate => object(candidate) && (candidate.id === record.id
      || typeof candidate.path === 'string' && path.isAbsolute(candidate.path) && pathKey(candidate.path) === target
      || Boolean(record.sessionId) && candidate.sessionId === record.sessionId && typeof candidate.commonDirectory === 'string'
        && path.isAbsolute(candidate.commonDirectory) && pathKey(candidate.commonDirectory) === common))
    if (matches.length > 1 || matches.some(candidate => !validWorktree(candidate) || candidate.id !== record.id
      || pathKey(candidate.path) !== target || pathKey(candidate.commonDirectory) !== common
      || (candidate.sessionId ?? null) !== (record.sessionId ?? null))) {
      throw new Error('managed_worktree_identity_conflict')
    }
    if (remove && worktrees.some(candidate => object(candidate) && typeof candidate.path === 'string' && path.isAbsolute(candidate.path)
      && pathKey(candidate.path).startsWith(`${target}${path.sep}`))) throw new Error('该目录内还有独立工作树，请先处理其中的工作树。')
  }
  update(change: (state: WorktreeState) => WorktreeState): WorktreeState {
    const document = this.readDocument(), { state } = this.project(document), next = change(state)
    if (state.preferences !== next.preferences && (!validPreferences(document.preferences) || !validPreferences(next.preferences))) {
      throw new Error('worktree_preferences_invalid')
    }
    const retained = { ...document, ...next,
      preferences: state.preferences === next.preferences ? document.preferences : next.preferences,
      worktrees: replaceRows(document.worktrees, state.worktrees, next.worktrees, 'managed_worktree_identity_conflict'),
      snapshots: replaceRows(document.snapshots, state.snapshots, next.snapshots, 'worktree_snapshot_identity_conflict'),
    }
    writeConfigDocumentAtomically({ configPath: this.filename, backupPath: `${this.filename}.bak`, contents: `${JSON.stringify(retained, null, 2)}\n` })
    return next
  }
}
