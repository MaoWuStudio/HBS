// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { GLOB_HISTORY_MATCH_LIMIT } from '@shared/tools/workspaceGlobResult'
import { getMainSessionRuntimeAuthorityGeneration, type MainSessionRuntimeAuthorityRevocationReason } from '../../persistence/session-runtime-authority-lifecycle'
import { revalidateHbsTurnPermissionStateAuthority, revalidateHbsTurnPermissionStateFilesystem, type HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import type { MainOwnedWorkspaceFilesystemAuthority } from './main-owned-workspace-capability-executor'
import { selectGlobPage, type GlobCapture } from './workspace-glob-snapshots'
import { selectGrepPage, type GrepCapture } from './workspace-grep-snapshots'
import { GrepContentCapture, type GrepLinePosition } from './workspace-grep-content'
import { finishGrepSpoolCleanup } from './workspace-grep-spool'
import { toPositiveInt } from './structured-tool-arguments'
import { MAX_STRUCTURED_LIST_ENTRIES } from './structured-workspace-file-contracts'

type PathIdentity = ReturnType<MainOwnedWorkspaceFilesystemAuthority['captureHostReadablePathIdentity']>

function objectKey(device: string | bigint, file: string | bigint, birth: string | bigint, kind: PathIdentity['kind']): string {
  return [device, file, birth, kind].join(':')
}

export function searchObjectKey(identity: PathIdentity): string {
  return objectKey(identity.deviceId, identity.fileId, identity.birthtimeNs, identity.kind)
}

export interface SearchDirectory {
  readonly path: string
  readonly key: string
  readonly parent?: SearchDirectory
}
export interface SearchEntry {
  readonly path: string
  readonly key: string
  readonly kind: PathIdentity['kind']
  readonly parent?: SearchDirectory
}

interface ListCapture {
  tool: 'list'
  rows: readonly SearchEntry[]
  path: string
  requestedPath: string
  recursive: boolean
  visitedEntries: number
  skipped: readonly Readonly<{ path: string; reasonCode: string }>[]
}

type Capture = GlobCapture | GrepCapture | ListCapture
type Snapshot = Capture & { turnId: string; positions: Map<number | string, string> }
interface Position { snapshot: Snapshot; index: number; withinLine?: GrepLinePosition }
interface Scope { key: string; cursors: Map<string, Position>; residentGrepBytes: number; pending?: AbortController }

const sessions = new Map<string, Scope>()
const manualListScopes = new Map<string, Scope>()
const admittedScopes = new WeakMap<Readonly<HbsTurnPermissionState>, Scope>()
const permissionKeys = new WeakMap<Readonly<HbsTurnPermissionState>, string>()

function retireSnapshot(scope: Scope, snapshot: Snapshot): Promise<void> | undefined {
  for (const cursor of snapshot.positions.values()) scope.cursors.delete(cursor)
  snapshot.positions.clear()
  // The producer and suspended content pages may still reference the same array.
  if (snapshot.tool === 'grep' && snapshot.outputMode === 'content') return snapshot.content.dispose()
  snapshot.rows = []
}

function retireSession(sessionId: string, scopes = sessions): void {
  const scope = scopes.get(sessionId)
  if (!scope) return
  scopes.delete(sessionId)
  scope.pending?.abort()
  // In-flight scans hold this scope until their pending directory I/O settles.
  for (const { snapshot } of scope.cursors.values()) retireSnapshot(scope, snapshot)
}

// Only read authority belongs here. A new turn ID, credentials or network settings
// need not discard the preceding turn's filesystem observations.
function permissionKey(state: Readonly<HbsTurnPermissionState>): string {
  let key = permissionKeys.get(state)
  if (key === undefined) {
    const profile = state.permissionProfile
    const filesystem = profile.type === 'managed' ? profile.file_system : profile
    const readRules = filesystem.type === 'restricted'
      ? filesystem.entries.filter(entry => entry.missing_path_behavior !== 'skip')
        .map(entry => [entry.path, entry.access === 'deny' ? 'deny' : 'read'])
      : filesystem.type
    key = JSON.stringify([state.sessionSecurityInstanceDigest, state.workspaceId, state.workspaceRoot, state.workspaceRoots,
      state.environmentId, state.environment.cwd, state.workspaceIdentitySnapshots,
      state.readGrantIdentitySnapshots, state.temporaryWriteRootIdentitySnapshots, readRules])
    permissionKeys.set(state, key)
  }
  return key
}

function bindSearchScope(sessionId: string, state: Readonly<HbsTurnPermissionState>): Scope {
  const bound = admittedScopes.get(state)
  if (bound) return bound
  const key = permissionKey(state)
  let scope = sessions.get(sessionId)
  if (scope?.key !== key) {
    retireSession(sessionId)
    scope = { key, cursors: new Map(), residentGrepBytes: 0 }
    sessions.set(sessionId, scope)
  }
  admittedScopes.set(state, scope)
  return scope
}

/** Called on turn admission even when that turn never searches. */
export function reconcileWorkspaceSearchScope(sessionId: string, state?: Readonly<HbsTurnPermissionState>): void {
  if (state) bindSearchScope(sessionId, state)
  else retireSession(sessionId)
}

/** Preflight can detect a replaced filesystem root before the page handler is reached. */
export function revalidateWorkspaceToolFilesystem(state: unknown): boolean {
  if (revalidateHbsTurnPermissionStateFilesystem(state)) return true
  if (revalidateHbsTurnPermissionStateAuthority(state)) {
    const active = sessions.get(state.sessionId)
    const bound = admittedScopes.get(state)
    if (active && (bound ? active === bound : active.key === permissionKey(state))) retireSession(state.sessionId)
  }
  return false
}

export function revokeWorkspaceSearchSnapshots(sessionId: string, reason: MainSessionRuntimeAuthorityRevocationReason, archivedTurnIds?: readonly string[]): void {
  if (reason !== 'history_rewound' && reason !== 'chat_generation_stopped') {
    retireSession(sessionId)
    retireSession(sessionId, manualListScopes)
    return
  }
  const scope = sessions.get(sessionId)
  if (!scope) return
  scope.pending?.abort()
  scope.pending = undefined
  if (reason !== 'history_rewound' || !archivedTurnIds?.length) return
  const removed = new Set(archivedTurnIds)
  for (const { snapshot } of scope.cursors.values()) if (removed.has(snapshot.turnId)) retireSnapshot(scope, snapshot)
}

export function clearAllWorkspaceSearchSnapshots(): Promise<void> {
  for (const sessionId of sessions.keys()) retireSession(sessionId)
  for (const sessionId of manualListScopes.keys()) retireSession(sessionId, manualListScopes)
  return finishGrepSpoolCleanup()
}

function cursorAt(scope: Scope, snapshot: Snapshot, index: number, withinLine?: GrepLinePosition): string {
  const key = withinLine ? index + ':' + withinLine.byte : index
  let cursor = snapshot.positions.get(key)
  if (!cursor) {
    cursor = snapshot.tool + ':' + randomUUID()
    snapshot.positions.set(key, cursor)
    scope.cursors.set(cursor, { snapshot, index, withinLine })
  }
  return cursor
}

function assertObservedObject(stats: fs.BigIntStats, expectedKey: string): void {
  const kind = stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : undefined
  if (!kind || objectKey(stats.dev, stats.ino, stats.birthtimeNs, kind) !== expectedKey) throw new Error('search_object_changed')
}

async function preparePageDisclosure(
  rows: readonly SearchEntry[], context: Readonly<ToolExecutionContext>,
  authority: MainOwnedWorkspaceFilesystemAuthority, checkpoint: () => Promise<void> | void, readFiles: boolean, assertPosition: () => void,
): Promise<() => void> {
  const directories = new Set<SearchDirectory>()
  const rowPaths: string[] = []
  function checkedPath(path: string, key: string, kind: PathIdentity['kind']): string {
    const target = authority.resolvePathWithinToolExecutionContext(context, path, 'read')
    const current = authority.captureHostReadablePathIdentity({ context, target, allowedKinds: [kind] })
    if (searchObjectKey(current) !== key) throw new Error('search_object_changed')
    return target.absolutePath
  }
  for (const row of rows) {
    await checkpoint()
    assertPosition()
    rowPaths.push(checkedPath(row.path, row.key, row.kind))
    if (row.parent && !directories.has(row.parent)) {
      const ancestors: SearchDirectory[] = []
      for (let dir: SearchDirectory | undefined = row.parent; dir && !directories.has(dir); dir = dir.parent) ancestors.push(dir)
      for (const dir of ancestors.reverse()) directories.add(dir)
    }
  }
  for (const directory of directories) {
    await checkpoint()
    assertPosition()
    if (directory.parent) checkedPath(directory.path, directory.key, 'directory')
  }
  // Recheck without yielding between the last authority check and publication.
  return () => {
    for (const directory of directories) {
      if (directory.parent) assertObservedObject(fs.lstatSync(directory.path, { bigint: true }), directory.key)
      else checkedPath(directory.path, directory.key, 'directory')
      fs.opendirSync(directory.path, { bufferSize: 1 }).closeSync()
      assertObservedObject(fs.lstatSync(directory.path, { bigint: true }), directory.key)
    }
    for (const [index, row] of rows.entries()) {
      const path = rowPaths[index]!
      if (readFiles) {
        // A direct file search never enumerated its parent. Re-resolve its path,
        // then prove READ_DATA on the same object without reading its current contents.
        if (!row.parent) checkedPath(path, row.key, row.kind)
        if (row.kind === 'file') {
          const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
          try { assertObservedObject(fs.fstatSync(fd, { bigint: true }), row.key) }
          finally { fs.closeSync(fd) }
        } else {
          // An empty directory search has no matching file to carry its root.
          fs.opendirSync(path, { bufferSize: 1 }).closeSync()
        }
      }
      assertObservedObject(fs.lstatSync(path, { bigint: true }), row.key)
    }
  }
}

/** Bind the search to the current authority before any asynchronous filesystem I/O. */
export function beginWorkspaceSearchAccess(state: Readonly<HbsTurnPermissionState>, tool: Capture['tool'], cursor: unknown, signal?: AbortSignal) {
  const { sessionId } = state
  const unavailable = () => new Error(tool + '_snapshot_unavailable')
  // Standalone Host callers bind their issued state on first use. Once bound,
  // a late call cannot evict its successor, even after switching back to the same rules.
  if (cursor !== undefined && sessions.get(sessionId)?.key !== permissionKey(state)) throw unavailable()
  const scope = bindSearchScope(sessionId, state)
  if (scope !== sessions.get(sessionId)) throw unavailable()
  const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
  return createSearchAccess(tool, scope, state.turnId, signal, () => {
    if (generation !== getMainSessionRuntimeAuthorityGeneration(sessionId) || sessions.get(sessionId) !== scope) throw unavailable()
    if (!revalidateWorkspaceToolFilesystem(state)) throw unavailable()
  }, () => generation === getMainSessionRuntimeAuthorityGeneration(sessionId) && revalidateHbsTurnPermissionStateAuthority(state))
}

export function beginManualWorkspaceListAccess(context: Readonly<ToolExecutionContext>, cursor: unknown, signal?: AbortSignal) {
  const { sessionId, workspaceId, workspaceRoot } = context
  const unavailable = () => new Error('list_snapshot_unavailable')
  if (!sessionId || !workspaceId || !workspaceRoot || !isCurrentMainWorkspaceToolExecutionContext(context)) throw unavailable()
  const key = JSON.stringify([workspaceId, workspaceRoot])
  let scope = manualListScopes.get(sessionId)
  if (scope?.key !== key) {
    if (cursor !== undefined) throw unavailable()
    retireSession(sessionId, manualListScopes)
    scope = { key, cursors: new Map(), residentGrepBytes: 0 }
    manualListScopes.set(sessionId, scope)
  }
  const current = () => manualListScopes.get(sessionId) === scope && isCurrentMainWorkspaceToolExecutionContext(context)
  return createSearchAccess('list', scope, '', signal, () => { if (!current()) throw unavailable() }, current)
}

function selectListPage(snapshot: ListCapture, args: Readonly<Record<string, unknown>>, index: number, at: (index: number) => string) {
  if (args.path !== undefined && args.path !== snapshot.path && args.path !== snapshot.requestedPath
      || args.recursive !== undefined && args.recursive !== snapshot.recursive) throw new Error('list_cursor_query_mismatch')
  const maxEntries = toPositiveInt(args.maxEntries, MAX_STRUCTURED_LIST_ENTRIES, MAX_STRUCTURED_LIST_ENTRIES)
  const rows = snapshot.rows.slice(index, index + maxEntries)
  const end = index + rows.length
  const next = end < snapshot.rows.length ? { cursor: at(end), maxEntries } : null
  const limited = next !== null || snapshot.skipped.length > 0
  return { rows, result: () => ({
    path: snapshot.path,
    entries: rows.map(row => row.kind === 'directory' ? `${row.path}/` : row.path),
    limited, complete: !limited, visitedEntries: snapshot.visitedEntries,
    skippedCount: snapshot.skipped.length,
    ...(snapshot.skipped.length ? { skipped: snapshot.skipped, truncationReason: 'skipped_entries' } : {}),
    nextList: next,
  }) }
}

function createSearchAccess(
  tool: Capture['tool'], scope: Scope, turnId: string, signal: AbortSignal | undefined,
  assertAuthority: () => void, canRetire: () => boolean,
) {
  const unavailable = () => new Error(tool + '_snapshot_unavailable')
  const lifecycle = (scope.pending ??= new AbortController()).signal
  const accessSignal = signal ? AbortSignal.any([signal, lifecycle]) : lifecycle
  const assertCurrent = () => {
    signal?.throwIfAborted()
    if (lifecycle.aborted) throw unavailable()
    assertAuthority()
  }

  async function page(args: Readonly<Record<string, unknown>>, context: Readonly<ToolExecutionContext>,
    authority: MainOwnedWorkspaceFilesystemAuthority, checkpoint: () => Promise<void> | void) {
    assertCurrent()
    const cursor = args.cursor
    if (typeof cursor !== 'string') throw unavailable()
    const position = scope.cursors.get(cursor)
    if (!position || position.snapshot.tool !== tool) throw unavailable()
    const assertPosition = () => {
      if (accessSignal.aborted || scope.cursors.get(cursor) !== position) throw unavailable()
    }
    const { snapshot, index } = position
    const at = (i: number, withinLine?: GrepLinePosition) => cursorAt(scope, snapshot, i, withinLine)
    const selected = snapshot.tool === 'grep' ? selectGrepPage(snapshot, args, index, at, position.withinLine)
      : snapshot.tool === 'glob' ? selectGlobPage(snapshot, args, index, at) : selectListPage(snapshot, args, index, at)
    let contentPage: Awaited<ReturnType<typeof selected.result>> | undefined
    try {
      const verify = await preparePageDisclosure(selected.rows, context, authority, checkpoint, tool === 'grep', assertPosition)
      assertCurrent()
      assertPosition()
      // Decode potentially long fragments privately, between source resolution and
      // the final READ_DATA / directory LIST checks. External ACLs can change during decoding.
      if (snapshot.tool === 'grep' && snapshot.outputMode === 'content') {
        contentPage = await selected.result(assertPosition, accessSignal)
        assertCurrent()
        assertPosition()
      }
      verify()
    } catch {
      contentPage = undefined
      signal?.throwIfAborted()
      if (!lifecycle.aborted && canRetire()) {
        await retireSnapshot(scope, snapshot)
      }
      throw unavailable()
    }
    assertCurrent()
    assertPosition()
    return contentPage ?? selected.result(assertPosition, accessSignal)
  }

  return {
    signal: accessSignal, assertCurrent, page,
    createGrepContent: () => new GrepContentCapture(scope),
    retainGlob(input: GlobCapture, limit: number) {
      assertCurrent()
      try {
        const snapshot: Snapshot = { ...input, turnId, positions: new Map() }
        return { cursor: cursorAt(scope, snapshot, 0), max_results: Math.min(limit, GLOB_HISTORY_MATCH_LIMIT) }
      } catch {
        return undefined
      }
    },
    async firstListPage(input: ListCapture, maxEntries: number, context: Readonly<ToolExecutionContext>,
      authority: MainOwnedWorkspaceFilesystemAuthority, checkpoint: () => Promise<void> | void) {
      assertCurrent()
      const snapshot: Snapshot = { ...input, turnId, positions: new Map() }
      const cursor = cursorAt(scope, snapshot, 0)
      try {
        const result = await page({ cursor, maxEntries }, context, authority, checkpoint)
        // A complete first page needs no retained catalog. An aborted initial
        // call never publishes a continuation.
        assertCurrent()
        if (input.rows.length <= maxEntries) await retireSnapshot(scope, snapshot)
        else scope.cursors.delete(cursor)
        return result
      } catch (error) {
        await retireSnapshot(scope, snapshot)
        throw error
      }
    },
    async firstGrepPage(input: GrepCapture, context: Readonly<ToolExecutionContext>,
      authority: MainOwnedWorkspaceFilesystemAuthority, checkpoint: () => Promise<void> | void) {
      assertCurrent()
      accessSignal.throwIfAborted()
      const snapshot: Snapshot = { ...input, turnId, positions: new Map() }
      const cursor = cursorAt(scope, snapshot, 0)
      const discardUnpublished = () => retireSnapshot(scope, snapshot)
      accessSignal.addEventListener('abort', discardUnpublished, { once: true })
      try {
        const first = await page({ cursor, page_size: input.pageSize }, context, authority, checkpoint)
        assertCurrent()
        if (!scope.cursors.has(cursor)) throw unavailable()
        if (!(snapshot.outputMode === 'content' ? snapshot.content.rows : snapshot.rows).length) await retireSnapshot(scope, snapshot)
        return first
      } catch (error) {
        await discardUnpublished()
        throw error
      } finally {
        accessSignal.removeEventListener('abort', discardUnpublished)
      }
    },
  }
}
