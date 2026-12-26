// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import {
  parseRuntimeTurnCheckpoint,
  parseRuntimeTurnCheckpointHistoryLedger,
} from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import {
  parseContextCompactionLedgerSnapshot,
  type ContextCompactionLedgerSnapshot,
} from '../harness/compaction/context-compaction'
import {
  CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
  CONTEXT_COMPACTION_SIDECAR_LIMITS,
  saveContextCompactionLedger,
} from '../harness/compaction/context-compaction-store'
import {
  getRuntimeTurnCheckpointHistoryPath,
  getRuntimeTurnCheckpointPath,
  RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS,
} from '../harness/sessions/runtime-turn-checkpoint-store'
import { createProviderNeutralCommandTaskScopeDirectoryName, createProviderNeutralCommandTaskScopeKey } from '../tools/runtime-command/provider-neutral-command-task-scope'
import {
  consumeProviderNeutralCommandSessionCleanupProof,
  type ProviderNeutralCommandSessionCleanupProof,
} from '../tools/runtime-command/provider-neutral-command-executor'
import { readBoundedWorkspaceSidecarJsonSync } from '../workspace/sidecars/bounded-workspace-sidecar-json'
import {
  resolveWorkspaceSidecarMutationPath,
  resolveWorkspaceSidecarReadPath,
  revalidateWorkspaceSidecarMutationPath,
  type WorkspaceSidecarMutationPath,
  type WorkspaceSidecarReadPath,
} from '../workspace/sidecars/workspace-sidecar-authority'

const SESSION_ID_MAX_CHARS = 512
const RUNTIME_COMMAND_RECEIPT_ID_RE = /^runtime-command-[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,110}[a-zA-Z0-9])?$/
const RUNTIME_EXECUTION_ID_RE = /^runtime-execution-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const TASK_HISTORY_FILE_RE = /^[a-zA-Z0-9_-]+(?:\.log|\.task\.json(?:\.tmp-\d+-[0-9a-f-]{36})?)$/i

type PathIdentity = Readonly<{
  device: string
  inode: string
  birthtimeMs: number
  linkCount: number
  isDirectory: boolean
  isFile: boolean
}>

type OwnedFileDeletionPlan = Readonly<{
  rootPath: string
  rootIdentity: PathIdentity
  absolutePath: string
  identity: PathIdentity
}>

type WorkspaceFileDeletionPlan = Readonly<{
  authorized: WorkspaceSidecarMutationPath
  kind: 'runtime_checkpoint' | 'runtime_checkpoint_history'
}>

type ContextLedgerRewritePlan = Readonly<{
  workspaceRoot: string
  authorized: WorkspaceSidecarMutationPath
  ledger: ContextCompactionLedgerSnapshot
  deletedSegmentCount: number
  deletedEdgeCount: number
}>

type ProviderNeutralTaskScopeDeletionPlan = Readonly<{
  historyRootPath: string
  historyRootIdentity: PathIdentity
  scopePath: string
  scopeIdentity: PathIdentity
  files: readonly OwnedFileDeletionPlan[]
}>

export interface SessionRuntimeCommandReceiptIdentity {
  readonly commandId: string
  readonly executionId: string
}

export interface SessionExternalDerivedDataCleanupTarget {
  readonly sessionId: string
  readonly workspaceRoots?: readonly string[]
  /** IDs must come from Main-owned session runtime rows before those rows are deleted. */
  readonly runtimeCommandEvidenceIds?: readonly string[]
  /** Identities must come from Main-owned execution-control rows before reset. */
  readonly runtimeCommandReceipts?: readonly SessionRuntimeCommandReceiptIdentity[]
}

export interface ClearSessionExternalDerivedDataInput {
  readonly appStorageBaseDir: string
  readonly localAppDataDir?: string
  readonly targets: readonly SessionExternalDerivedDataCleanupTarget[]
  /** Opaque Main proof issued only after exact command owners settle. */
  readonly commandOwnerCleanupProof: ProviderNeutralCommandSessionCleanupProof
}

export type InspectSessionExternalDerivedDataInput = Omit<
  ClearSessionExternalDerivedDataInput,
  'commandOwnerCleanupProof'
>

export interface SessionExternalDerivedDataCleanupInspection {
  readonly runtimeCheckpointPaths: readonly string[]
  readonly runtimeCheckpointHistoryPaths: readonly string[]
  readonly contextCompactionLedgerRewrites: readonly Readonly<{
    path: string
    deletedSegmentCount: number
    deletedEdgeCount: number
  }>[]
  readonly providerNeutralTaskScopePaths: readonly string[]
  readonly runtimeCommandEvidencePaths: readonly string[]
  readonly runtimeCommandReceiptPaths: readonly string[]
  readonly missingPathCount: number
  readonly ownershipMismatchCount: number
  readonly warnings: readonly string[]
}

export interface SessionExternalDerivedDataCleanupReport {
  readonly runtimeCheckpointFilesDeleted: number
  readonly runtimeCheckpointHistoryFilesDeleted: number
  readonly contextCompactionLedgersRewritten: number
  readonly contextCompactionSegmentsDeleted: number
  readonly contextCompactionEdgesDeleted: number
  readonly providerNeutralTaskScopeDirectoriesDeleted: number
  readonly providerNeutralTaskScopeFilesDeleted: number
  readonly runtimeCommandEvidenceFilesDeleted: number
  readonly runtimeCommandReceiptFilesDeleted: number
  readonly missingPathCount: number
  readonly ownershipMismatchCount: number
  readonly warnings: readonly string[]
}

type NormalizedTarget = Readonly<{
  sessionId: string
  workspaceRoots: readonly string[]
  runtimeCommandEvidenceIds: readonly string[]
  runtimeCommandReceipts: readonly SessionRuntimeCommandReceiptIdentity[]
}>

type CleanupPlan = Readonly<{
  workspaceFiles: readonly WorkspaceFileDeletionPlan[]
  contextLedgers: readonly ContextLedgerRewritePlan[]
  taskScopes: readonly ProviderNeutralTaskScopeDeletionPlan[]
  evidenceFiles: readonly OwnedFileDeletionPlan[]
  receiptFiles: readonly OwnedFileDeletionPlan[]
  missingPathCount: number
  ownershipMismatchCount: number
  warnings: readonly string[]
}>

function isSecurityBoundaryCleanupError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('not a regular single-link file')
    || message.includes('refuses symbolic links')
    || message.includes('crosses a link')
    || message.includes('escaped its')
    || message.includes('Unexpected file in Provider-neutral task scope')
    || message.includes('not a canonical directory')
}

function describeCleanupWarning(prefix: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  return `${prefix}: ${detail}`
}

/**
 * Removes only database-external files that can be deterministically bound to
 * the supplied session/workspace/runtime identities. Shared workspace ledgers
 * are rewritten atomically with every unrelated session retained.
 *
 * Corrupt/unreadable/concurrently-removed sidecars and individual IO glitches
 * are isolated into `warnings` so one broken artifact cannot abort session
 * deletion, while link/escape/unexpected-entry security checks fail closed.
 */
export function clearSessionExternalDerivedData(
  input: ClearSessionExternalDerivedDataInput,
): SessionExternalDerivedDataCleanupReport {
  if (!consumeProviderNeutralCommandSessionCleanupProof(
    input.commandOwnerCleanupProof,
    input.targets,
  )) {
    throw new Error('Session derived-file cleanup requires confirmed stopped owners.')
  }
  const plan = prepareCleanupPlan(input)
  const warnings = [...plan.warnings]

  let runtimeCheckpointFilesDeleted = 0
  let runtimeCheckpointHistoryFilesDeleted = 0
  for (const file of plan.workspaceFiles) {
    try {
      revalidateWorkspaceSidecarMutationPath(file.authorized)
      fs.unlinkSync(file.authorized.resolved.absolutePath)
      if (file.kind === 'runtime_checkpoint') {
        runtimeCheckpointFilesDeleted += 1
      } else {
        runtimeCheckpointHistoryFilesDeleted += 1
      }
    } catch (error) {
      if (isSecurityBoundaryCleanupError(error)) throw error
      warnings.push(describeCleanupWarning(
        `Skipped workspace ${file.kind} cleanup (${file.authorized.resolved.absolutePath})`,
        error,
      ))
    }
  }

  let contextCompactionLedgersRewritten = 0
  let contextCompactionSegmentsDeleted = 0
  let contextCompactionEdgesDeleted = 0
  for (const rewrite of plan.contextLedgers) {
    try {
      revalidateWorkspaceSidecarMutationPath(rewrite.authorized)
      saveContextCompactionLedger(rewrite.workspaceRoot, rewrite.ledger)
      contextCompactionLedgersRewritten += 1
      contextCompactionSegmentsDeleted += rewrite.deletedSegmentCount
      contextCompactionEdgesDeleted += rewrite.deletedEdgeCount
    } catch (error) {
      if (isSecurityBoundaryCleanupError(error)) throw error
      warnings.push(describeCleanupWarning(
        `Skipped context compaction ledger rewrite (${rewrite.authorized.resolved.absolutePath})`,
        error,
      ))
    }
  }

  let providerNeutralTaskScopeDirectoriesDeleted = 0
  let providerNeutralTaskScopeFilesDeleted = 0
  for (const scope of plan.taskScopes) {
    try {
      assertIdentity(scope.historyRootPath, scope.historyRootIdentity)
      assertIdentity(scope.scopePath, scope.scopeIdentity)
      let allFilesRemoved = true
      for (const file of scope.files) {
        try {
          unlinkOwnedFile(file)
          providerNeutralTaskScopeFilesDeleted += 1
        } catch (error) {
          if (isSecurityBoundaryCleanupError(error)) throw error
          allFilesRemoved = false
          warnings.push(describeCleanupWarning(
            `Skipped Provider-neutral task file cleanup (${file.absolutePath})`,
            error,
          ))
        }
      }
      if (allFilesRemoved) {
        assertIdentity(scope.scopePath, scope.scopeIdentity)
        fs.rmdirSync(scope.scopePath)
        providerNeutralTaskScopeDirectoriesDeleted += 1
      }
    } catch (error) {
      if (isSecurityBoundaryCleanupError(error)) throw error
      warnings.push(describeCleanupWarning(
        `Skipped Provider-neutral task scope cleanup (${scope.scopePath})`,
        error,
      ))
    }
  }

  let runtimeCommandEvidenceFilesDeleted = 0
  for (const file of plan.evidenceFiles) {
    try {
      unlinkOwnedFile(file)
      runtimeCommandEvidenceFilesDeleted += 1
    } catch (error) {
      if (isSecurityBoundaryCleanupError(error)) throw error
      warnings.push(describeCleanupWarning(
        `Skipped Runtime Command evidence cleanup (${file.absolutePath})`,
        error,
      ))
    }
  }

  let runtimeCommandReceiptFilesDeleted = 0
  for (const file of plan.receiptFiles) {
    try {
      unlinkOwnedFile(file)
      runtimeCommandReceiptFilesDeleted += 1
    } catch (error) {
      if (isSecurityBoundaryCleanupError(error)) throw error
      warnings.push(describeCleanupWarning(
        `Skipped Runtime Command receipt cleanup (${file.absolutePath})`,
        error,
      ))
    }
  }

  return Object.freeze({
    runtimeCheckpointFilesDeleted,
    runtimeCheckpointHistoryFilesDeleted,
    contextCompactionLedgersRewritten,
    contextCompactionSegmentsDeleted,
    contextCompactionEdgesDeleted,
    providerNeutralTaskScopeDirectoriesDeleted,
    providerNeutralTaskScopeFilesDeleted,
    runtimeCommandEvidenceFilesDeleted,
    runtimeCommandReceiptFilesDeleted,
    missingPathCount: plan.missingPathCount,
    ownershipMismatchCount: plan.ownershipMismatchCount,
    warnings: Object.freeze(warnings),
  })
}

/** Read-only preflight for showing and confirming every exact mutation target. */
export function inspectSessionExternalDerivedDataCleanup(
  input: InspectSessionExternalDerivedDataInput,
): SessionExternalDerivedDataCleanupInspection {
  const plan = prepareCleanupPlan(input)
  return Object.freeze({
    runtimeCheckpointPaths: Object.freeze(plan.workspaceFiles
      .filter((file) => file.kind === 'runtime_checkpoint')
      .map((file) => file.authorized.resolved.absolutePath)),
    runtimeCheckpointHistoryPaths: Object.freeze(plan.workspaceFiles
      .filter((file) => file.kind === 'runtime_checkpoint_history')
      .map((file) => file.authorized.resolved.absolutePath)),
    contextCompactionLedgerRewrites: Object.freeze(plan.contextLedgers.map((rewrite) => Object.freeze({
      path: rewrite.authorized.resolved.absolutePath,
      deletedSegmentCount: rewrite.deletedSegmentCount,
      deletedEdgeCount: rewrite.deletedEdgeCount,
    }))),
    providerNeutralTaskScopePaths: Object.freeze(plan.taskScopes.map((scope) => scope.scopePath)),
    runtimeCommandEvidencePaths: Object.freeze(plan.evidenceFiles.map((file) => file.absolutePath)),
    runtimeCommandReceiptPaths: Object.freeze(plan.receiptFiles.map((file) => file.absolutePath)),
    missingPathCount: plan.missingPathCount,
    ownershipMismatchCount: plan.ownershipMismatchCount,
    warnings: plan.warnings,
  })
}

export function resolveProviderNeutralCommandTaskScopePathForCleanup(input: {
  appStorageBaseDir: string
  sessionId: string
  workspaceRoot: string
}): string {
  const appStorageBaseDir = normalizeAbsolutePath(input.appStorageBaseDir, 'app storage base')
  const sessionId = normalizeSessionId(input.sessionId)
  const workspaceRoot = normalizeAbsolutePath(input.workspaceRoot, 'workspace root')
  const scopeKey = createProviderNeutralCommandTaskScopeKey({
    sessionId,
    contextId: sessionId,
    workspaceRoot,
  })
  return path.join(
    appStorageBaseDir,
    'runtime',
    'provider-neutral-command',
    createProviderNeutralCommandTaskScopeDirectoryName(scopeKey),
  )
}

export function resolveRuntimeCommandEvidencePathForCleanup(input: {
  appStorageBaseDir: string
  commandId: string
}): string {
  const appStorageBaseDir = normalizeAbsolutePath(input.appStorageBaseDir, 'app storage base')
  const commandId = normalizeRuntimeCommandEvidenceId(input.commandId)
  return path.join(
    appStorageBaseDir,
    'HongBaoShu',
    'runtime',
    'command-evidence',
    `${commandId}.log`,
  )
}

export function resolveRuntimeCommandReceiptPathForCleanup(input: {
  localAppDataDir: string
  commandId: string
  executionId: string
}): string {
  const localAppDataDir = normalizeAbsolutePath(input.localAppDataDir, 'LocalAppData base')
  const commandId = normalizeRuntimeCommandReceiptId(input.commandId)
  const executionId = normalizeRuntimeExecutionId(input.executionId)
  return path.join(
    localAppDataDir,
    'HongBaoShu',
    'runtime-command-receipts',
    `${commandId}--${executionId}.json`,
  )
}

function createCleanupPlan(input: {
  appStorageBaseDir: string
  localAppDataDir?: string
  targets: readonly NormalizedTarget[]
}): CleanupPlan {
  let missingPathCount = 0
  let ownershipMismatchCount = 0
  const warnings: string[] = []
  const workspaceFiles = new Map<string, WorkspaceFileDeletionPlan>()
  const contextLedgers: ContextLedgerRewritePlan[] = []
  const taskScopes = new Map<string, ProviderNeutralTaskScopeDeletionPlan>()
  const evidenceFiles = new Map<string, OwnedFileDeletionPlan>()
  const receiptFiles = new Map<string, OwnedFileDeletionPlan>()

  const sessionsByWorkspace = new Map<string, { workspaceRoot: string; sessionIds: Set<string> }>()
  for (const target of input.targets) {
    for (const workspaceRoot of target.workspaceRoots) {
      const key = hostPathKey(workspaceRoot)
      const group = sessionsByWorkspace.get(key) ?? { workspaceRoot, sessionIds: new Set<string>() }
      group.sessionIds.add(target.sessionId)
      sessionsByWorkspace.set(key, group)

      const scopePath = resolveProviderNeutralCommandTaskScopePathForCleanup({
        appStorageBaseDir: input.appStorageBaseDir,
        sessionId: target.sessionId,
        workspaceRoot,
      })
      if (!taskScopes.has(hostPathKey(scopePath))) {
        try {
          const taskScope = planProviderNeutralTaskScope(scopePath, warnings)
          if (taskScope) taskScopes.set(hostPathKey(scopePath), taskScope)
          else missingPathCount += 1
        } catch (error) {
          if (isSecurityBoundaryCleanupError(error)) throw error
          warnings.push(describeCleanupWarning(
            `Provider-neutral task scope could not be planned (${scopePath})`,
            error,
          ))
        }
      }
    }

    for (const commandId of target.runtimeCommandEvidenceIds) {
      const evidencePath = resolveRuntimeCommandEvidencePathForCleanup({
        appStorageBaseDir: input.appStorageBaseDir,
        commandId,
      })
      if (evidenceFiles.has(hostPathKey(evidencePath))) continue
      try {
        const evidence = planOwnedFile(evidencePath)
        if (evidence) evidenceFiles.set(hostPathKey(evidencePath), evidence)
        else missingPathCount += 1
      } catch (error) {
        if (isSecurityBoundaryCleanupError(error)) throw error
        warnings.push(describeCleanupWarning(
          `Runtime Command evidence could not be planned (${evidencePath})`,
          error,
        ))
      }
    }

    for (const receipt of target.runtimeCommandReceipts) {
      const receiptPath = resolveRuntimeCommandReceiptPathForCleanup({
        localAppDataDir: input.localAppDataDir!,
        commandId: receipt.commandId,
        executionId: receipt.executionId,
      })
      if (receiptFiles.has(hostPathKey(receiptPath))) continue
      try {
        const receiptFile = planOwnedFile(receiptPath)
        if (receiptFile) receiptFiles.set(hostPathKey(receiptPath), receiptFile)
        else missingPathCount += 1
      } catch (error) {
        if (isSecurityBoundaryCleanupError(error)) throw error
        warnings.push(describeCleanupWarning(
          `Runtime Command receipt could not be planned (${receiptPath})`,
          error,
        ))
      }
    }
  }

  for (const { workspaceRoot, sessionIds } of sessionsByWorkspace.values()) {
    // A deleted workspace cannot contain reachable sidecars. Treat the exact
    // root as missing without invoking authority helpers that may materialize
    // directories; app-owned hashed task scopes were planned independently.
    if (!fs.existsSync(workspaceRoot)) {
      missingPathCount += 1
      continue
    }
    const checkpointPaths = new Map<string, 'runtime_checkpoint' | 'runtime_checkpoint_history'>()
    for (const sessionId of sessionIds) {
      checkpointPaths.set(
        workspaceRelativePath(workspaceRoot, getRuntimeTurnCheckpointPath(workspaceRoot, sessionId)),
        'runtime_checkpoint',
      )
      checkpointPaths.set(
        workspaceRelativePath(workspaceRoot, getRuntimeTurnCheckpointHistoryPath(workspaceRoot, sessionId)),
        'runtime_checkpoint_history',
      )
    }
    for (const [relativePath, kind] of checkpointPaths) {
      try {
        const planned = planWorkspaceCheckpointFile({
          workspaceRoot,
          relativePath,
          kind,
          sessionIds,
          warnings,
        })
        if (planned.status === 'missing') {
          missingPathCount += 1
        } else if (planned.status === 'ownership_mismatch') {
          ownershipMismatchCount += 1
        } else if (planned.status === 'planned') {
          workspaceFiles.set(hostPathKey(planned.plan.authorized.resolved.absolutePath), planned.plan)
        }
      } catch (error) {
        if (isSecurityBoundaryCleanupError(error)) throw error
        warnings.push(describeCleanupWarning(
          `Workspace ${kind} sidecar could not be planned (${relativePath})`,
          error,
        ))
      }
    }

    try {
      const ledger = planContextLedgerRewrite(workspaceRoot, sessionIds, warnings)
      if (ledger.status === 'missing') {
        missingPathCount += 1
      } else if (ledger.status === 'rewrite') {
        contextLedgers.push(ledger.plan)
      }
    } catch (error) {
      if (isSecurityBoundaryCleanupError(error)) throw error
      warnings.push(describeCleanupWarning(
        `Context compaction ledger could not be planned (${workspaceRoot})`,
        error,
      ))
    }
  }

  return Object.freeze({
    workspaceFiles: [...workspaceFiles.values()],
    contextLedgers,
    taskScopes: [...taskScopes.values()],
    evidenceFiles: [...evidenceFiles.values()],
    receiptFiles: [...receiptFiles.values()],
    missingPathCount,
    ownershipMismatchCount,
    warnings: Object.freeze(warnings),
  })
}

function prepareCleanupPlan(
  input: InspectSessionExternalDerivedDataInput,
): CleanupPlan {
  const appStorageBaseDir = normalizeAbsolutePath(input.appStorageBaseDir, 'app storage base')
  const targets = normalizeTargets(input.targets)
  const receiptCount = targets.reduce((count, target) => count + target.runtimeCommandReceipts.length, 0)
  const localAppDataDir = input.localAppDataDir === undefined
    ? undefined
    : normalizeAbsolutePath(input.localAppDataDir, 'LocalAppData base')
  if (receiptCount > 0 && !localAppDataDir) {
    throw new Error('Runtime Command receipt cleanup requires the exact LocalAppData base.')
  }
  return createCleanupPlan({ appStorageBaseDir, localAppDataDir, targets })
}

function planWorkspaceCheckpointFile(input: {
  workspaceRoot: string
  relativePath: string
  kind: WorkspaceFileDeletionPlan['kind']
  sessionIds: ReadonlySet<string>
  warnings: string[]
}):
  | Readonly<{ status: 'missing' | 'skipped' }>
  | Readonly<{ status: 'ownership_mismatch' }>
  | Readonly<{ status: 'planned'; plan: WorkspaceFileDeletionPlan }> {
  const read = resolveWorkspaceSidecarReadPath({
    workspacePath: input.workspaceRoot,
    relativePath: input.relativePath,
  })
  if (!read.identity.exists) return Object.freeze({ status: 'missing' })
  assertWorkspaceRegularFile(read, input.relativePath)
  const result = readBoundedWorkspaceSidecarJsonSync(
    read,
    RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS,
  )
  if (!result.ok) {
    input.warnings.push(
      `Runtime checkpoint sidecar could not be validated (${read.resolved.absolutePath}): ${result.reasonCode}`,
    )
    return Object.freeze({ status: 'skipped' })
  }
  const parsed = input.kind === 'runtime_checkpoint'
    ? parseRuntimeTurnCheckpoint(result.value)
    : parseRuntimeTurnCheckpointHistoryLedger(result.value)
  if (!parsed) {
    input.warnings.push(`Runtime checkpoint sidecar payload is invalid: ${read.resolved.absolutePath}`)
    return Object.freeze({ status: 'skipped' })
  }
  if (!input.sessionIds.has(parsed.sessionId)) {
    return Object.freeze({ status: 'ownership_mismatch' })
  }
  const mutation = resolveWorkspaceSidecarMutationPath({
    workspacePath: input.workspaceRoot,
    relativePath: input.relativePath,
  })
  if (!sidecarIdentitiesMatch(read, mutation)) {
    input.warnings.push(
      `Runtime checkpoint sidecar changed during cleanup planning: ${read.resolved.absolutePath}`,
    )
    return Object.freeze({ status: 'skipped' })
  }
  return Object.freeze({
    status: 'planned',
    plan: Object.freeze({ authorized: mutation, kind: input.kind }),
  })
}

function planContextLedgerRewrite(
  workspaceRoot: string,
  sessionIds: ReadonlySet<string>,
  warnings: string[],
):
  | Readonly<{ status: 'missing' | 'unchanged' | 'skipped' }>
  | Readonly<{ status: 'rewrite'; plan: ContextLedgerRewritePlan }> {
  const read = resolveWorkspaceSidecarReadPath({
    workspacePath: workspaceRoot,
    relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
  })
  if (!read.identity.exists) return Object.freeze({ status: 'missing' })
  assertWorkspaceRegularFile(read, CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH)
  const result = readBoundedWorkspaceSidecarJsonSync(read, CONTEXT_COMPACTION_SIDECAR_LIMITS)
  if (!result.ok) {
    warnings.push(
      `Context compaction ledger could not be validated (${read.resolved.absolutePath}): ${result.reasonCode}`,
    )
    return Object.freeze({ status: 'skipped' })
  }
  const ledger = parseContextCompactionLedgerSnapshot(result.value)
  if (!ledger) {
    warnings.push(`Context compaction ledger payload is invalid: ${read.resolved.absolutePath}`)
    return Object.freeze({ status: 'skipped' })
  }
  const retainedSegments = ledger.segments.filter((segment) => !sessionIds.has(segment.sessionId))
  const removedSegmentIds = new Set(
    ledger.segments
      .filter((segment) => sessionIds.has(segment.sessionId))
      .map((segment) => segment.id),
  )
  const retainedEdges = ledger.attachmentEdges.filter((edge) => (
    !removedSegmentIds.has(edge.segmentId)
    && !sessionIds.has(edge.sessionId)
    && !(
      (edge.targetKind === 'session' || edge.targetKind === 'session_thread')
      && sessionIds.has(edge.targetId)
    )
  ))
  const deletedSegmentCount = ledger.segments.length - retainedSegments.length
  const deletedEdgeCount = ledger.attachmentEdges.length - retainedEdges.length
  if (deletedSegmentCount === 0 && deletedEdgeCount === 0) {
    return Object.freeze({ status: 'unchanged' })
  }
  const mutation = resolveWorkspaceSidecarMutationPath({
    workspacePath: workspaceRoot,
    relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
  })
  if (!sidecarIdentitiesMatch(read, mutation)) {
    warnings.push(
      `Context compaction ledger changed during cleanup planning: ${read.resolved.absolutePath}`,
    )
    return Object.freeze({ status: 'skipped' })
  }
  return Object.freeze({
    status: 'rewrite',
    plan: Object.freeze({
      workspaceRoot,
      authorized: mutation,
      ledger: Object.freeze({
        version: 1 as const,
        updatedAt: Date.now(),
        segments: retainedSegments,
        attachmentEdges: retainedEdges,
      }),
      deletedSegmentCount,
      deletedEdgeCount,
    }),
  })
}

function planProviderNeutralTaskScope(
  scopePath: string,
  warnings: string[],
): ProviderNeutralTaskScopeDeletionPlan | null {
  if (!fs.existsSync(scopePath)) return null
  const historyRootPath = path.dirname(scopePath)
  const historyRootIdentity = requireCanonicalDirectory(historyRootPath)
  const scopeIdentity = requireCanonicalDirectory(scopePath)
  if (!sameHostPath(path.dirname(scopePath), historyRootPath)) {
    throw new Error('Provider-neutral task scope escaped its fixed history root.')
  }
  const files: OwnedFileDeletionPlan[] = []
  for (const name of fs.readdirSync(scopePath)) {
    if (!TASK_HISTORY_FILE_RE.test(name)) {
      throw new Error(`Unexpected file in Provider-neutral task scope: ${name}`)
    }
    const absolutePath = path.join(scopePath, name)
    if (!sameHostPath(path.dirname(absolutePath), scopePath)) {
      throw new Error('Provider-neutral task history file escaped its session scope.')
    }
    const planned = planOwnedFile(absolutePath)
    if (!planned) {
      warnings.push(`Provider-neutral task history entry disappeared during planning: ${absolutePath}`)
      continue
    }
    files.push(planned)
  }
  return Object.freeze({
    historyRootPath,
    historyRootIdentity,
    scopePath,
    scopeIdentity,
    files,
  })
}

function planOwnedFile(absolutePath: string): OwnedFileDeletionPlan | null {
  const rootPath = path.dirname(absolutePath)
  if (!fs.existsSync(absolutePath)) return null
  const rootIdentity = requireCanonicalDirectory(rootPath)
  const identity = requireCanonicalRegularFile(absolutePath)
  if (!sameHostPath(path.dirname(absolutePath), rootPath)) {
    throw new Error(`Owned derived file escaped its fixed root: ${absolutePath}`)
  }
  return Object.freeze({ rootPath, rootIdentity, absolutePath, identity })
}

function unlinkOwnedFile(plan: OwnedFileDeletionPlan): void {
  assertIdentity(plan.rootPath, plan.rootIdentity)
  assertIdentity(plan.absolutePath, plan.identity)
  fs.unlinkSync(plan.absolutePath)
}

function normalizeTargets(
  targets: readonly SessionExternalDerivedDataCleanupTarget[],
): readonly NormalizedTarget[] {
  const bySession = new Map<string, {
    workspaceRoots: Map<string, string>
    evidenceIds: Set<string>
    receipts: Map<string, SessionRuntimeCommandReceiptIdentity>
  }>()
  for (const target of targets) {
    const sessionId = normalizeSessionId(target.sessionId)
    const current = bySession.get(sessionId) ?? {
      workspaceRoots: new Map<string, string>(),
      evidenceIds: new Set<string>(),
      receipts: new Map<string, SessionRuntimeCommandReceiptIdentity>(),
    }
    for (const workspaceRootInput of target.workspaceRoots ?? []) {
      const workspaceRoot = normalizeAbsolutePath(workspaceRootInput, 'workspace root')
      current.workspaceRoots.set(hostPathKey(workspaceRoot), workspaceRoot)
    }
    for (const commandId of target.runtimeCommandEvidenceIds ?? []) {
      current.evidenceIds.add(normalizeRuntimeCommandEvidenceId(commandId))
    }
    for (const receipt of target.runtimeCommandReceipts ?? []) {
      const normalized = Object.freeze({
        commandId: normalizeRuntimeCommandReceiptId(receipt.commandId),
        executionId: normalizeRuntimeExecutionId(receipt.executionId),
      })
      current.receipts.set(`${normalized.commandId}\0${normalized.executionId}`, normalized)
    }
    bySession.set(sessionId, current)
  }
  return Object.freeze([...bySession.entries()].map(([sessionId, value]) => Object.freeze({
    sessionId,
    workspaceRoots: Object.freeze([...value.workspaceRoots.values()]),
    runtimeCommandEvidenceIds: Object.freeze([...value.evidenceIds]),
    runtimeCommandReceipts: Object.freeze([...value.receipts.values()]),
  })))
}

function normalizeSessionId(value: string): string {
  if (
    typeof value !== 'string'
    || value.trim() !== value
    || !value
    || value.length > SESSION_ID_MAX_CHARS
    || /[\0\r\n]/u.test(value)
  ) {
    throw new Error('Session derived-file cleanup requires an exact safe session ID.')
  }
  return value
}

function normalizeRuntimeCommandEvidenceId(value: string): string {
  // Cleanup intentionally accepts every path-safe Host command identity so a
  // pre-reset inventory can remove evidence written by earlier dev routes too.
  if (typeof value !== 'string' || !RUNTIME_COMMAND_RECEIPT_ID_RE.test(value)) {
    throw new Error('Runtime Command evidence identity is invalid.')
  }
  return value
}

function normalizeRuntimeCommandReceiptId(value: string): string {
  if (typeof value !== 'string' || !RUNTIME_COMMAND_RECEIPT_ID_RE.test(value)) {
    throw new Error('Runtime Command receipt identity is invalid.')
  }
  return value
}

function normalizeRuntimeExecutionId(value: string): string {
  if (typeof value !== 'string' || !RUNTIME_EXECUTION_ID_RE.test(value)) {
    throw new Error('Runtime Command execution identity is invalid.')
  }
  return value
}

function normalizeAbsolutePath(value: string, label: string): string {
  if (
    typeof value !== 'string'
    || value.trim() !== value
    || !value
    || /[\u0000-\u001f\u007f]/u.test(value)
    || !path.isAbsolute(value)
  ) {
    throw new Error(`Session derived-file cleanup ${label} must be an exact absolute path.`)
  }
  const resolved = path.resolve(value)
  if (sameHostPath(resolved, path.parse(resolved).root)) {
    throw new Error(`Session derived-file cleanup refuses filesystem root as ${label}.`)
  }
  return resolved
}

function workspaceRelativePath(workspaceRoot: string, absolutePath: string): string {
  const relativePath = path.relative(workspaceRoot, absolutePath)
  if (
    !relativePath
    || relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
  ) {
    throw new Error('Session sidecar cleanup path escaped its workspace.')
  }
  return relativePath.replace(/\\/g, '/')
}

function assertWorkspaceRegularFile(
  authorized: WorkspaceSidecarReadPath,
  relativePath: string,
): void {
  if (
    !authorized.identity.isFile
    || authorized.identity.linkCount !== 1
  ) {
    throw new Error(`Session sidecar cleanup target is not a regular single-link file: ${relativePath}`)
  }
}

function sidecarIdentitiesMatch(
  left: WorkspaceSidecarReadPath,
  right: WorkspaceSidecarMutationPath,
): boolean {
  return left.identity.exists === right.identity.exists
    && left.identity.device === right.identity.device
    && left.identity.inode === right.identity.inode
    && left.identity.birthtimeMs === right.identity.birthtimeMs
    && left.identity.linkCount === right.identity.linkCount
    && left.identity.isDirectory === right.identity.isDirectory
    && left.identity.isFile === right.identity.isFile
}

function requireCanonicalDirectory(absolutePath: string): PathIdentity {
  const identity = capturePathIdentity(absolutePath)
  if (!identity.isDirectory || identity.linkCount < 1) {
    throw new Error(`Session derived-file cleanup root is not a canonical directory: ${absolutePath}`)
  }
  const canonicalPath = fs.realpathSync.native(absolutePath)
  if (!sameHostPath(canonicalPath, absolutePath)) {
    throw new Error(`Session derived-file cleanup root crosses a link: ${absolutePath}`)
  }
  return identity
}

function requireCanonicalRegularFile(absolutePath: string): PathIdentity {
  const identity = capturePathIdentity(absolutePath)
  if (!identity.isFile || identity.linkCount !== 1) {
    throw new Error(`Session derived-file cleanup target is not a regular single-link file: ${absolutePath}`)
  }
  const canonicalPath = fs.realpathSync.native(absolutePath)
  if (!sameHostPath(canonicalPath, absolutePath)) {
    throw new Error(`Session derived-file cleanup target crosses a link: ${absolutePath}`)
  }
  return identity
}

function capturePathIdentity(absolutePath: string): PathIdentity {
  const stats = fs.lstatSync(absolutePath)
  if (stats.isSymbolicLink()) {
    throw new Error(`Session derived-file cleanup refuses symbolic links: ${absolutePath}`)
  }
  return Object.freeze({
    device: String(stats.dev),
    inode: String(stats.ino),
    birthtimeMs: stats.birthtimeMs,
    linkCount: stats.nlink,
    isDirectory: stats.isDirectory(),
    isFile: stats.isFile(),
  })
}

function assertIdentity(absolutePath: string, expected: PathIdentity): void {
  const current = capturePathIdentity(absolutePath)
  if (
    current.device !== expected.device
    || current.inode !== expected.inode
    || current.birthtimeMs !== expected.birthtimeMs
    || current.linkCount !== expected.linkCount
    || current.isDirectory !== expected.isDirectory
    || current.isFile !== expected.isFile
  ) {
    throw new Error(`Session derived-file cleanup target changed after planning: ${absolutePath}`)
  }
}

function sameHostPath(left: string, right: string): boolean {
  return hostPathKey(left) === hostPathKey(right)
}

function hostPathKey(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/g, '')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}
