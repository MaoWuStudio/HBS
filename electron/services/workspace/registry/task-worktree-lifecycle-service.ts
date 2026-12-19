// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../../host/platform-composition'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { putImmutableAsyncResult } from '../../harness/agents/task-result-reader'
import { hasLiveManagedServicesInDirectory } from '../../tools/runtime-command/managed-task-service-registry'
import { getWorktreeLifecyclePort } from './worktree-lifecycle-port'
import { runWorkspaceGit, type WorkspaceGitOptions, type WorkspaceGitResult } from './workspace-git-process'

export type TaskWorktreeState =
  | 'provisioning'
  | 'bound'
  | 'review_ready'
  | 'merge_planned'
  | 'merged'
  | 'conflict'
  | 'archived'
  | 'retained'
  | 'missing'

export interface TaskWorktreeSummaryDto {
  readonly ref: string
  readonly revision: number
  readonly state: TaskWorktreeState
  readonly base_oid?: string
  readonly head_oid?: string
  readonly target_oid?: string
  readonly branch?: string
  readonly dirty_state?: 'clean' | 'dirty' | 'unknown'
  readonly files_ref?: string
  readonly diff_ref?: string
  readonly stat?: {
    readonly files?: number
    readonly insertions?: number
    readonly deletions?: number
    readonly binary_files?: number
  }
  readonly plan_ref?: string
  readonly conflicts_ref?: string
  readonly archive_ref?: string
}

export type ControlTaskWorktreeOutcome =
  | { readonly ok: true; readonly worktree: TaskWorktreeSummaryDto }
  | {
      readonly ok: false
      readonly code:
        | 'unavailable'
        | 'revision_conflict'
        | 'stale_plan'
        | 'merge_conflict'
        | 'target_dirty_conflict'
        | 'worktree_pinned'
        | 'git_operation_failed'
        | 'invalid_arguments'
      readonly message: string
      readonly effect: 'none' | 'not_started' | 'unknown'
      readonly retry: 'observe' | 'after_change' | 'never'
      readonly current_ref?: string
      readonly detail_ref?: string
    }

type GitRunner = (cwd: string, args: string[], options?: WorkspaceGitOptions) => Promise<WorkspaceGitResult>

const pinnedWorktreePathsInMemory = new Set<string>()

const { absoluteKey: normalizePathKey } = workspacePlatform

export function ensureTaskWorktreeLifecycleSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS task_worktree_resources (
      ref TEXT PRIMARY KEY,
      task_id TEXT NOT NULL UNIQUE,
      child_session_id TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      root_session_id TEXT NOT NULL,
      managed_worktree_id TEXT,
      worktree_path TEXT,
      base_path TEXT NOT NULL,
      branch TEXT,
      base_oid TEXT,
      head_oid TEXT,
      target_oid TEXT,
      dirty_state TEXT CHECK (dirty_state IN ('clean', 'dirty', 'unknown')),
      state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      files_ref TEXT,
      diff_ref TEXT,
      plan_ref TEXT,
      conflicts_ref TEXT,
      archive_ref TEXT,
      stat_json TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_worktree_resources_root
      ON task_worktree_resources(root_session_id);
    CREATE TABLE IF NOT EXISTS task_worktree_merge_plans (
      plan_ref TEXT PRIMARY KEY,
      worktree_ref TEXT NOT NULL,
      source_head_oid TEXT NOT NULL,
      effective_source_oid TEXT NOT NULL,
      target_path TEXT NOT NULL,
      target_oid TEXT NOT NULL,
      merged_tree_oid TEXT,
      conflict_files_json TEXT NOT NULL,
      touched_paths_json TEXT NOT NULL,
      conflicts_ref TEXT,
      applied_operation_id TEXT,
      created_at INTEGER NOT NULL
    );
  `)
}

export function isWorktreePathPinnedByTaskOrService(
  worktreePath: string,
  database?: Database.Database,
): boolean {
  const normalized = normalizePathKey(worktreePath)
  if (pinnedWorktreePathsInMemory.has(normalized)) return true
  if (hasLiveManagedServicesInDirectory(worktreePath, database)) return true
  if (!database) return false
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_worktree_resources'").get()) {
    return false
  }
  const rows = database.prepare(`
    SELECT worktree_path AS worktreePath, state
    FROM task_worktree_resources
    WHERE state IN ('provisioning', 'bound', 'review_ready', 'merge_planned', 'conflict', 'retained')
  `).all() as Array<{ worktreePath?: unknown; state?: unknown }>
  return rows.some(
    (row) => typeof row.worktreePath === 'string' && normalizePathKey(row.worktreePath) === normalized,
  )
}

export async function recordTaskWorktreeProvisioning(
  database: Database.Database,
  input: Readonly<{
    taskId: string
    childSessionId: string
    parentSessionId: string
    rootSessionId: string
    basePath: string
    runGit?: GitRunner
  }>,
): Promise<string> {
  ensureTaskWorktreeLifecycleSchema(database)
  const defaultWorktreeGit: GitRunner = (cwd, args, options) => runWorkspaceGit(
    cwd,
    [
      '-c',
      workspacePlatform.disabledHooks,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.pager=cat',
      ...args,
    ],
    { configuration: 'user-action', ...options },
  )
  const git = input.runGit ?? defaultWorktreeGit
  const headRes = await git(input.basePath, ['rev-parse', 'HEAD'])
  const baseOid = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined
  const ref = `worktree-task:${input.taskId}`
  const now = Date.now()
  database.prepare(`
    INSERT INTO task_worktree_resources (
      ref, task_id, child_session_id, parent_session_id, root_session_id,
      base_path, base_oid, state, revision, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'provisioning', 0, ?)
    ON CONFLICT(task_id) DO NOTHING
  `).run(
    ref,
    input.taskId,
    input.childSessionId,
    input.parentSessionId,
    input.rootSessionId,
    input.basePath,
    baseOid ?? null,
    now,
  )
  return ref
}

export async function recordTaskWorktreeBound(
  database: Database.Database,
  input: Readonly<{
    taskId: string
    managedWorktreeId: string
    worktreePath: string
    branch: string
    runGit?: GitRunner
  }>,
): Promise<void> {
  ensureTaskWorktreeLifecycleSchema(database)
  const defaultWorktreeGit: GitRunner = (cwd, args, options) => runWorkspaceGit(
    cwd,
    [
      '-c',
      workspacePlatform.disabledHooks,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.pager=cat',
      ...args,
    ],
    { configuration: 'user-action', ...options },
  )
  const git = input.runGit ?? defaultWorktreeGit
  const headRes = await git(input.worktreePath, ['rev-parse', 'HEAD'])
  const headOid = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined
  const now = Date.now()
  pinnedWorktreePathsInMemory.add(normalizePathKey(input.worktreePath))
  database.prepare(`
    UPDATE task_worktree_resources
    SET managed_worktree_id = ?,
        worktree_path = ?,
        branch = ?,
        base_oid = COALESCE(base_oid, ?),
        head_oid = ?,
        dirty_state = 'clean',
        state = CASE WHEN state = 'provisioning' THEN 'bound' ELSE state END,
        revision = revision + 1,
        updated_at = ?
    WHERE task_id = ?
  `).run(
    input.managedWorktreeId,
    input.worktreePath,
    input.branch,
    headOid ?? null,
    headOid ?? null,
    now,
    input.taskId,
  )
}

interface StoredWorktreeRow {
  ref: string
  taskId: string
  childSessionId: string
  parentSessionId: string
  rootSessionId: string
  managedWorktreeId: string | null
  worktreePath: string | null
  basePath: string
  branch: string | null
  baseOid: string | null
  headOid: string | null
  targetOid: string | null
  dirtyState: 'clean' | 'dirty' | 'unknown' | null
  state: TaskWorktreeState
  revision: number
  filesRef: string | null
  diffRef: string | null
  planRef: string | null
  conflictsRef: string | null
  archiveRef: string | null
  statJson: string | null
}

function readStoredWorktreeRow(database: Database.Database, refOrTaskId: string): StoredWorktreeRow | undefined {
  ensureTaskWorktreeLifecycleSchema(database)
  const normalizedRef = refOrTaskId.startsWith('worktree-task:') ? refOrTaskId : `worktree-task:${refOrTaskId}`
  const row = database.prepare(`
    SELECT ref, task_id AS taskId, child_session_id AS childSessionId,
           parent_session_id AS parentSessionId, root_session_id AS rootSessionId,
           managed_worktree_id AS managedWorktreeId, worktree_path AS worktreePath,
           base_path AS basePath, branch, base_oid AS baseOid, head_oid AS headOid,
           target_oid AS targetOid, dirty_state AS dirtyState, state, revision,
           files_ref AS filesRef, diff_ref AS diffRef, plan_ref AS planRef,
           conflicts_ref AS conflictsRef, archive_ref AS archiveRef, stat_json AS statJson
    FROM task_worktree_resources
    WHERE ref = ? OR task_id = ? OR managed_worktree_id = ?
  `).get(normalizedRef, refOrTaskId, refOrTaskId) as StoredWorktreeRow | undefined
  return row
}

function parseWorktreeStatJson(raw: string | null | undefined): TaskWorktreeSummaryDto['stat'] {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const obj = parsed as Record<string, unknown>
    if (
      typeof obj.files !== 'number' || !Number.isFinite(obj.files)
      || typeof obj.insertions !== 'number' || !Number.isFinite(obj.insertions)
      || typeof obj.deletions !== 'number' || !Number.isFinite(obj.deletions)
      || typeof obj.binary_files !== 'number' || !Number.isFinite(obj.binary_files)
    ) {
      return undefined
    }
    return {
      files: obj.files,
      insertions: obj.insertions,
      deletions: obj.deletions,
      binary_files: obj.binary_files,
    }
  } catch {
    return undefined
  }
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function toSummaryDto(row: StoredWorktreeRow): TaskWorktreeSummaryDto {
  const stat = parseWorktreeStatJson(row.statJson)
  return Object.freeze({
    ref: row.ref,
    revision: row.revision,
    state: row.state,
    ...(row.baseOid ? { base_oid: row.baseOid } : {}),
    ...(row.headOid ? { head_oid: row.headOid } : {}),
    ...(row.targetOid ? { target_oid: row.targetOid } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.dirtyState ? { dirty_state: row.dirtyState } : {}),
    ...(row.filesRef ? { files_ref: row.filesRef } : {}),
    ...(row.diffRef ? { diff_ref: row.diffRef } : {}),
    ...(stat ? { stat } : {}),
    ...(row.planRef ? { plan_ref: row.planRef } : {}),
    ...(row.conflictsRef ? { conflicts_ref: row.conflictsRef } : {}),
    ...(row.archiveRef ? { archive_ref: row.archiveRef } : {}),
  })
}

export function listTaskWorktreeSummariesForRoot(
  database: Database.Database,
  rootSessionId: string,
): readonly TaskWorktreeSummaryDto[] {
  ensureTaskWorktreeLifecycleSchema(database)
  const rows = database.prepare(`
    SELECT ref FROM task_worktree_resources WHERE root_session_id = ? ORDER BY updated_at ASC
  `).all(rootSessionId) as Array<{ ref: string }>
  return rows.flatMap((item) => {
    const row = readStoredWorktreeRow(database, item.ref)
    return row ? [toSummaryDto(row)] : []
  })
}

function parsePorcelainStatusZ(stdout: string): {
  staged: string[]
  unstaged: string[]
  untracked: string[]
  allDirtyPaths: string[]
} {
  const staged: string[] = []
  const unstaged: string[] = []
  const untracked: string[] = []
  const all = new Set<string>()
  const entries = stdout.split('\0')
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (entry.length < 4) continue
    const x = entry[0]!
    const y = entry[1]!
    const filePath = entry.slice(3)
    if (x === '?' && y === '?') {
      untracked.push(filePath)
      all.add(filePath)
      continue
    }
    if (x !== ' ' && x !== '?') {
      staged.push(filePath)
      all.add(filePath)
    }
    if (y !== ' ' && y !== '?') {
      unstaged.push(filePath)
      all.add(filePath)
    }
    if (x === 'R' || x === 'C') {
      const origPath = entries[i + 1]
      if (origPath) {
        all.add(origPath)
        i += 1
      }
    }
  }
  return { staged, unstaged, untracked, allDirtyPaths: [...all] }
}

function parseNumstat(stdout: string): {
  files: number
  insertions: number
  deletions: number
  binary_files: number
} {
  let files = 0
  let insertions = 0
  let deletions = 0
  let binaryFiles = 0
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const [ins, del] = line.split('\t')
    files += 1
    if (ins === '-' || del === '-') {
      binaryFiles += 1
    } else {
      insertions += Number.parseInt(ins ?? '0', 10) || 0
      deletions += Number.parseInt(del ?? '0', 10) || 0
    }
  }
  return { files, insertions, deletions, binary_files: binaryFiles }
}

async function createSnapshotCommitIncludingDirtyWorktree(
  worktreePath: string,
  headOid: string,
  git: GitRunner,
): Promise<string> {
  const statusRes = await git(worktreePath, ['status', '--porcelain=v1', '-z', '-uall'])
  const dirtyPaths = statusRes.exitCode === 0
    ? parsePorcelainStatusZ(statusRes.stdout).allDirtyPaths
    : []
  if (dirtyPaths.length === 0) {
    return headOid
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-wt-index-'))
  const tempIndex = path.join(tempDir, 'index')
  try {
    const readRes = await git(worktreePath, ['read-tree', headOid], { indexFile: tempIndex })
    if (readRes.exitCode !== 0) throw new Error(readRes.stderr.trim() || 'git read-tree failed')
    const addRes = await git(worktreePath, ['add', '-A', '--', ...dirtyPaths], { indexFile: tempIndex })
    if (addRes.exitCode !== 0) throw new Error(addRes.stderr.trim() || 'git add failed')
    const writeRes = await git(worktreePath, ['write-tree'], { indexFile: tempIndex })
    if (writeRes.exitCode !== 0) throw new Error(writeRes.stderr.trim() || 'git write-tree failed')
    const treeOid = writeRes.stdout.trim()
    const headTreeRes = await git(worktreePath, ['rev-parse', `${headOid}^{tree}`])
    if (headTreeRes.exitCode === 0 && headTreeRes.stdout.trim() === treeOid) {
      return headOid
    }
    const commitRes = await git(
      worktreePath,
      [
        '-c',
        'user.name=HBS Worktree',
        '-c',
        'user.email=worktree@hbs.local',
        'commit-tree',
        treeOid,
        '-p',
        headOid,
        '-m',
        'HBS worktree snapshot for merge plan',
      ],
    )
    if (commitRes.exitCode !== 0) throw new Error(commitRes.stderr.trim() || 'git commit-tree failed')
    return commitRes.stdout.trim()
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function controlTaskWorktree(
  database: Database.Database,
  input: Readonly<{
    callerSessionId: string
    callerRootSessionId: string
    ref: string
    action: 'inspect' | 'prepare_merge' | 'apply_merge' | 'archive' | 'restore'
    targetRef?: string
    planRef?: string
    ifRevision?: number
    markReviewReady?: boolean
    isTaskActive?: (taskId: string) => boolean
    runGit?: GitRunner
  }>,
): Promise<ControlTaskWorktreeOutcome> {
  const defaultWorktreeGit: GitRunner = (cwd, args, options) => runWorkspaceGit(
    cwd,
    [
      '-c',
      workspacePlatform.disabledHooks,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.pager=cat',
      ...args,
    ],
    { configuration: 'user-action', ...options },
  )
  const git = input.runGit ?? defaultWorktreeGit
  const row = readStoredWorktreeRow(database, input.ref)
  if (!row || row.rootSessionId !== input.callerRootSessionId) {
    return {
      ok: false,
      code: 'unavailable',
      message: `Task worktree "${input.ref}" was not found in this session tree.`,
      effect: 'none',
      retry: 'never',
    }
  }
  if (input.ifRevision !== undefined && input.ifRevision !== row.revision) {
    return {
      ok: false,
      code: 'revision_conflict',
      message: `Worktree "${row.ref}" revision mismatch (expected ${input.ifRevision}, actual ${row.revision}).`,
      effect: 'none',
      retry: 'observe',
      current_ref: row.ref,
    }
  }

  if (input.action === 'inspect') {
    if (!row.worktreePath || !fs.existsSync(row.worktreePath)) {
      const nextState: TaskWorktreeState = row.archiveRef ? 'archived' : 'missing'
      database.prepare(`
        UPDATE task_worktree_resources
        SET state = ?, dirty_state = 'unknown', updated_at = ?
        WHERE ref = ?
      `).run(nextState, Date.now(), row.ref)
      return { ok: true, worktree: toSummaryDto(readStoredWorktreeRow(database, row.ref)!) }
    }
    const headRes = await git(row.worktreePath, ['rev-parse', 'HEAD'])
    const headOid = headRes.exitCode === 0 ? headRes.stdout.trim() : row.headOid ?? undefined
    const statusRes = await git(row.worktreePath, ['status', '--porcelain=v1', '-z', '-uall'])
    const parsedStatus = statusRes.exitCode === 0
      ? parsePorcelainStatusZ(statusRes.stdout)
      : { staged: [], unstaged: [], untracked: [], allDirtyPaths: [] }
    const dirtyState: 'clean' | 'dirty' | 'unknown' = statusRes.exitCode !== 0
      ? 'unknown'
      : parsedStatus.allDirtyPaths.length > 0 ? 'dirty' : 'clean'

    const baseOid = row.baseOid ?? headOid
    const committedFilesRes = baseOid && headOid
      ? await git(row.worktreePath, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', `${baseOid}..${headOid}`])
      : { exitCode: 0, stdout: '', stderr: '' }
    const effectiveSourceOid = headOid && dirtyState === 'dirty'
      ? await createSnapshotCommitIncludingDirtyWorktree(row.worktreePath, headOid, git)
      : headOid
    const numstatRes = baseOid && effectiveSourceOid
      ? await git(row.worktreePath, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', baseOid, effectiveSourceOid])
      : { exitCode: 0, stdout: '', stderr: '' }
    const diffRes = baseOid && effectiveSourceOid
      ? await git(row.worktreePath, ['diff', '--no-ext-diff', '--no-textconv', baseOid, effectiveSourceOid])
      : { exitCode: 0, stdout: '', stderr: '' }
    const stat = parseNumstat(numstatRes.stdout)

    const stamp = `${row.revision + 1}:${headOid ?? 'none'}:${dirtyState}`
    const filesRef = `worktree-files:${row.taskId}:${Buffer.from(stamp).toString('base64url')}`
    const diffRef = `worktree-diff:${row.taskId}:${Buffer.from(stamp).toString('base64url')}`
    putImmutableAsyncResult(database, {
      resultRef: filesRef,
      rootSessionId: row.rootSessionId,
      ownerSessionId: row.parentSessionId,
      sourceKind: 'worktree',
      sourceId: row.ref,
      mediaType: 'application/json',
      structured: {
        base_oid: baseOid ?? null,
        head_oid: headOid ?? null,
        committed: committedFilesRes.stdout.trim() ? committedFilesRes.stdout.trim().split(/\r?\n/u) : [],
        staged: parsedStatus.staged,
        unstaged: parsedStatus.unstaged,
        untracked: parsedStatus.untracked,
      },
      summary: `${stat.files} changed file(s), +${stat.insertions} -${stat.deletions}`,
    })
    putImmutableAsyncResult(database, {
      resultRef: diffRef,
      rootSessionId: row.rootSessionId,
      ownerSessionId: row.parentSessionId,
      sourceKind: 'worktree',
      sourceId: row.ref,
      mediaType: 'text/x-diff; charset=utf-8',
      text: diffRes.stdout,
      summary: `Unified diff (${stat.files} file(s), +${stat.insertions} -${stat.deletions})`,
    })

    const nextState: TaskWorktreeState =
      input.markReviewReady && (row.state === 'bound' || row.state === 'provisioning')
        ? 'review_ready'
        : row.state === 'provisioning'
          ? 'bound'
          : row.state
    database.prepare(`
      UPDATE task_worktree_resources
      SET head_oid = ?, dirty_state = ?, files_ref = ?, diff_ref = ?, stat_json = ?,
          state = ?, updated_at = ?
      WHERE ref = ?
    `).run(
      headOid ?? null,
      dirtyState,
      filesRef,
      diffRef,
      JSON.stringify(stat),
      nextState,
      Date.now(),
      row.ref,
    )
    return { ok: true, worktree: toSummaryDto(readStoredWorktreeRow(database, row.ref)!) }
  }

  if (input.action === 'prepare_merge') {
    if (!row.worktreePath || !fs.existsSync(row.worktreePath)) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'Worktree directory is missing or archived.',
        effect: 'none',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }
    const targetRefArg = input.targetRef ?? 'HEAD'
    const targetOidRes = await git(row.basePath, ['rev-parse', '--verify', `${targetRefArg}^{commit}`])
    if (targetOidRes.exitCode !== 0) {
      return {
        ok: false,
        code: 'invalid_arguments',
        message: `Target ref "${targetRefArg}" could not be resolved in base repository.`,
        effect: 'none',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }
    const targetOid = targetOidRes.stdout.trim()
    const headRes = await git(row.worktreePath, ['rev-parse', 'HEAD'])
    if (headRes.exitCode !== 0) {
      return {
        ok: false,
        code: 'git_operation_failed',
        message: headRes.stderr.trim() || 'Could not resolve worktree HEAD.',
        effect: 'none',
        retry: 'observe',
        current_ref: row.ref,
      }
    }
    const sourceHeadOid = headRes.stdout.trim()
    const effectiveSourceOid = await createSnapshotCommitIncludingDirtyWorktree(row.worktreePath, sourceHeadOid, git)

    const mergeTreeRes = await git(row.basePath, ['merge-tree', '--write-tree', targetOid, effectiveSourceOid])
    const planRef = `merge-plan:${randomUUID()}`
    const now = Date.now()
    if (mergeTreeRes.exitCode === 0) {
      const mergedTreeOid = mergeTreeRes.stdout.trim().split(/\r?\n/u)[0]!.trim()
      const touchedRes = await git(row.basePath, ['diff-tree', '-r', '--name-only', targetOid, mergedTreeOid])
      const touchedPaths = touchedRes.stdout.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
      database.transaction(() => {
        database.prepare(`
          INSERT INTO task_worktree_merge_plans (
            plan_ref, worktree_ref, source_head_oid, effective_source_oid,
            target_path, target_oid, merged_tree_oid, conflict_files_json,
            touched_paths_json, conflicts_ref, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, NULL, ?)
        `).run(
          planRef,
          row.ref,
          sourceHeadOid,
          effectiveSourceOid,
          row.basePath,
          targetOid,
          mergedTreeOid,
          JSON.stringify(touchedPaths),
          now,
        )
        database.prepare(`
          UPDATE task_worktree_resources
          SET head_oid = ?, target_oid = ?, plan_ref = ?, conflicts_ref = NULL,
              state = 'merge_planned', revision = revision + 1, updated_at = ?
          WHERE ref = ?
        `).run(sourceHeadOid, targetOid, planRef, now, row.ref)
      })()
      return { ok: true, worktree: toSummaryDto(readStoredWorktreeRow(database, row.ref)!) }
    }

    // Merge conflict detected by git merge-tree.
    const conflictText = [mergeTreeRes.stdout.trim(), mergeTreeRes.stderr.trim()].filter(Boolean).join('\n')
    const conflictFiles = conflictText
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('CONFLICT '))
    const conflictsRef = `merge-conflicts:${planRef}`
    putImmutableAsyncResult(database, {
      resultRef: conflictsRef,
      rootSessionId: row.rootSessionId,
      ownerSessionId: row.parentSessionId,
      sourceKind: 'worktree',
      sourceId: row.ref,
      mediaType: 'text/plain; charset=utf-8',
      text: conflictText || 'Merge conflict detected.',
      summary: `${conflictFiles.length || 1} merge conflict(s) detected`,
    })
    database.transaction(() => {
      database.prepare(`
        INSERT INTO task_worktree_merge_plans (
          plan_ref, worktree_ref, source_head_oid, effective_source_oid,
          target_path, target_oid, merged_tree_oid, conflict_files_json,
          touched_paths_json, conflicts_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, '[]', ?, ?)
      `).run(
        planRef,
        row.ref,
        sourceHeadOid,
        effectiveSourceOid,
        row.basePath,
        targetOid,
        JSON.stringify(conflictFiles),
        conflictsRef,
        now,
      )
      database.prepare(`
        UPDATE task_worktree_resources
        SET head_oid = ?, target_oid = ?, plan_ref = ?, conflicts_ref = ?,
            state = 'conflict', revision = revision + 1, updated_at = ?
        WHERE ref = ?
      `).run(sourceHeadOid, targetOid, planRef, conflictsRef, now, row.ref)
    })()
    return { ok: true, worktree: toSummaryDto(readStoredWorktreeRow(database, row.ref)!) }
  }

  if (input.action === 'apply_merge') {
    const selectedPlanRef = input.planRef ?? row.planRef
    if (!selectedPlanRef) {
      return {
        ok: false,
        code: 'invalid_arguments',
        message: 'apply_merge requires a prepared plan_ref (call prepare_merge first).',
        effect: 'not_started',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }
    const plan = database.prepare(`
      SELECT plan_ref AS planRef, worktree_ref AS worktreeRef,
             source_head_oid AS sourceHeadOid, effective_source_oid AS effectiveSourceOid,
             target_path AS targetPath, target_oid AS targetOid,
             merged_tree_oid AS mergedTreeOid, conflict_files_json AS conflictFilesJson,
             touched_paths_json AS touchedPathsJson, conflicts_ref AS conflictsRef,
             applied_operation_id AS appliedOperationId
      FROM task_worktree_merge_plans WHERE plan_ref = ? AND worktree_ref = ?
    `).get(selectedPlanRef, row.ref) as Record<string, unknown> | undefined
    if (!plan) {
      return {
        ok: false,
        code: 'stale_plan',
        message: `Merge plan "${selectedPlanRef}" was not found for worktree "${row.ref}".`,
        effect: 'not_started',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }
    if (typeof plan.appliedOperationId === 'string' && plan.appliedOperationId) {
      return { ok: true, worktree: toSummaryDto(row) }
    }
    if (typeof plan.mergedTreeOid !== 'string' || !plan.mergedTreeOid) {
      return {
        ok: false,
        code: 'merge_conflict',
        message: 'Prepared merge plan contains unresolved conflicts.',
        effect: 'not_started',
        retry: 'after_change',
        current_ref: row.ref,
        ...(typeof plan.conflictsRef === 'string' ? { detail_ref: plan.conflictsRef } : {}),
      }
    }
    const currentTargetHeadRes = await git(row.basePath, ['rev-parse', 'HEAD'])
    if (currentTargetHeadRes.exitCode !== 0 || currentTargetHeadRes.stdout.trim() !== plan.targetOid) {
      return {
        ok: false,
        code: 'stale_plan',
        message: 'Target repository HEAD changed since prepare_merge; prepare a fresh merge plan.',
        effect: 'not_started',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }
    if (row.worktreePath && fs.existsSync(row.worktreePath)) {
      const currentWtHead = await git(row.worktreePath, ['rev-parse', 'HEAD'])
      if (currentWtHead.exitCode === 0 && currentWtHead.stdout.trim() !== plan.sourceHeadOid) {
        return {
          ok: false,
          code: 'stale_plan',
          message: 'Worktree HEAD changed since prepare_merge; prepare a fresh merge plan.',
          effect: 'not_started',
          retry: 'after_change',
          current_ref: row.ref,
        }
      }
    }
    const targetStatusRes = await git(row.basePath, ['status', '--porcelain=v1', '-z', '-uall'])
    const targetDirty = targetStatusRes.exitCode === 0
      ? new Set(parsePorcelainStatusZ(targetStatusRes.stdout).allDirtyPaths)
      : new Set<string>()
    const touchedPaths = parseStringArrayJson(plan.touchedPathsJson)
    const overlappingDirty = touchedPaths.filter((p) => targetDirty.has(p))
    if (overlappingDirty.length > 0) {
      return {
        ok: false,
        code: 'target_dirty_conflict',
        message: `Target checkout has uncommitted changes overlapping planned merge paths: ${overlappingDirty.slice(0, 5).join(', ')}`,
        effect: 'not_started',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }

    // Apply two-way tree transition from targetOid -> mergedTreeOid preserving unrelated working tree files.
    const checkoutTreeRes = await git(row.basePath, ['read-tree', '-m', '-u', String(plan.targetOid), plan.mergedTreeOid])
    if (checkoutTreeRes.exitCode !== 0) {
      return {
        ok: false,
        code: 'target_dirty_conflict',
        message: checkoutTreeRes.stderr.trim() || 'Git refused tree update due to working-tree overlap.',
        effect: 'none',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }
    const commitRes = await git(
      row.basePath,
      [
        '-c',
        'user.name=HBS Workbench',
        '-c',
        'user.email=workbench@hbs.local',
        'commit-tree',
        plan.mergedTreeOid,
        '-p',
        String(plan.targetOid),
        '-p',
        String(plan.effectiveSourceOid),
        '-m',
        `Merge task worktree ${row.branch ?? row.taskId}`,
      ],
    )
    if (commitRes.exitCode !== 0) {
      return {
        ok: false,
        code: 'git_operation_failed',
        message: commitRes.stderr.trim() || 'Failed to create merge commit object.',
        effect: 'unknown',
        retry: 'observe',
        current_ref: row.ref,
      }
    }
    const newCommitOid = commitRes.stdout.trim()
    const updateRefRes = await git(row.basePath, ['update-ref', 'HEAD', newCommitOid, String(plan.targetOid)])
    if (updateRefRes.exitCode !== 0) {
      return {
        ok: false,
        code: 'stale_plan',
        message: updateRefRes.stderr.trim() || 'Target HEAD moved concurrently.',
        effect: 'unknown',
        retry: 'observe',
        current_ref: row.ref,
      }
    }

    const operationId = `merge-op:${randomUUID()}`
    const now = Date.now()
    if (row.worktreePath) {
      pinnedWorktreePathsInMemory.delete(normalizePathKey(row.worktreePath))
    }
    database.transaction(() => {
      database.prepare(`
        UPDATE task_worktree_merge_plans SET applied_operation_id = ? WHERE plan_ref = ?
      `).run(operationId, selectedPlanRef)
      database.prepare(`
        UPDATE task_worktree_resources
        SET target_oid = ?, state = 'merged', revision = revision + 1, updated_at = ?
        WHERE ref = ?
      `).run(newCommitOid, now, row.ref)
    })()
    return { ok: true, worktree: toSummaryDto(readStoredWorktreeRow(database, row.ref)!) }
  }

  if (input.action === 'archive') {
    if (row.state === 'archived') return { ok: true, worktree: toSummaryDto(row) }
    if (
      input.isTaskActive?.(row.taskId) === true
      || (row.worktreePath && hasLiveManagedServicesInDirectory(row.worktreePath, database))
    ) {
      return {
        ok: false,
        code: 'worktree_pinned',
        message: 'Worktree still has an active task execution or supervised session_service.',
        effect: 'none',
        retry: 'after_change',
        current_ref: row.ref,
      }
    }
    const lifecycle = getWorktreeLifecyclePort()
    if (!lifecycle || !row.managedWorktreeId) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'Worktree lifecycle manager is unavailable for snapshot archiving.',
        effect: 'none',
        retry: 'never',
        current_ref: row.ref,
      }
    }
    if (row.worktreePath) {
      pinnedWorktreePathsInMemory.delete(normalizePathKey(row.worktreePath))
    }
    const trash = await lifecycle.remove(row.basePath, row.managedWorktreeId)
    const snapshotItem = trash.items.find(
      (item) => item.kind === 'worktree' && (
        (row.worktreePath && normalizePathKey(String(item.metadata?.workspacePath ?? '')) === normalizePathKey(row.worktreePath))
        || item.metadata?.sessionId === row.childSessionId
      ),
    ) ?? trash.items[0]
    const archiveRef = snapshotItem?.entityId ?? `worktree-archive:${row.taskId}`
    database.prepare(`
      UPDATE task_worktree_resources
      SET archive_ref = ?, state = 'archived', revision = revision + 1, updated_at = ?
      WHERE ref = ?
    `).run(archiveRef, Date.now(), row.ref)
    return { ok: true, worktree: toSummaryDto(readStoredWorktreeRow(database, row.ref)!) }
  }

  // action === 'restore'
  if (!row.archiveRef) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: 'Worktree has no archived snapshot to restore.',
      effect: 'none',
      retry: 'never',
      current_ref: row.ref,
    }
  }
  const lifecycle = getWorktreeLifecyclePort()
  if (!lifecycle) {
    return {
      ok: false,
      code: 'unavailable',
      message: 'Worktree lifecycle manager is unavailable.',
      effect: 'none',
      retry: 'never',
      current_ref: row.ref,
    }
  }
  await lifecycle.restore(row.archiveRef)
  if (row.worktreePath) {
    pinnedWorktreePathsInMemory.add(normalizePathKey(row.worktreePath))
  }
  database.prepare(`
    UPDATE task_worktree_resources
    SET state = 'review_ready', revision = revision + 1, updated_at = ?
    WHERE ref = ?
  `).run(Date.now(), row.ref)
  return { ok: true, worktree: toSummaryDto(readStoredWorktreeRow(database, row.ref)!) }
}

export function listTaskWorktreeSummaries(
  database: Database.Database,
  rootSessionId: string,
): readonly TaskWorktreeSummaryDto[] {
  ensureTaskWorktreeLifecycleSchema(database)
  const rows = database.prepare(`
    SELECT ref, task_id AS taskId, child_session_id AS childSessionId,
           parent_session_id AS parentSessionId, root_session_id AS rootSessionId,
           managed_worktree_id AS managedWorktreeId, worktree_path AS worktreePath,
           base_path AS basePath, branch, base_oid AS baseOid, head_oid AS headOid,
           target_oid AS targetOid, dirty_state AS dirtyState, state, revision,
           files_ref AS filesRef, diff_ref AS diffRef, plan_ref AS planRef,
           conflicts_ref AS conflictsRef, archive_ref AS archiveRef, stat_json AS statJson
    FROM task_worktree_resources
    WHERE root_session_id = ?
    ORDER BY updated_at ASC, ref ASC
  `).all(rootSessionId) as StoredWorktreeRow[]
  return Object.freeze(rows.map(toSummaryDto))
}

export function resetTaskWorktreePinsForTests(): void {
  pinnedWorktreePathsInMemory.clear()
}
