// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../../config/app-shutdown-activity'
import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import {
  isSupervisedManagedServiceTask,
  observeManagedTaskServiceCommandStatus,
  resolveTransferredCommandTaskOriginSession,
} from './managed-task-service-registry'
import { commandBackend } from './command-backend'
import { comparisonPath } from '../../sandbox/permission-profile'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'

import { normalizeShellCommandInput } from '@shared/commands/shellCommandContract'
import {
  PROVIDER_NEUTRAL_COMMAND_TASK_UI_OUTPUT_PAGE_BYTES,
  type ProviderNeutralCommandTaskHistoryClearResult,
  type ProviderNeutralCommandTaskHistoryRemoveResult,
  type ProviderNeutralCommandTaskHistoryRetentionResult,
  type ProviderNeutralCommandTaskLifecycleSnapshot,
  type ProviderNeutralCommandTaskLifecycleStatus,
  type ProviderNeutralCommandTaskUiBackgroundResult,
  type ProviderNeutralCommandTaskUiCancelResult,
  type ProviderNeutralCommandTaskUiOutputPageResult,
} from '@shared/runtime/runtimeCommandTask'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { createExplicitFullAccessBackendCapability } from '../../sandbox/command-sandbox-policy'
import {
  consumeHbsAuthorizedCommandPlan,
  isIssuedHbsAuthorizedCommandPlan,
  type HbsAuthorizedCommandPlan,
} from '../permissions/authorized-command-plan'
import { evaluateHbsTurnFilesystemPathAccess } from '../permissions/turn-filesystem-access'
import {
  isIssuedHbsTurnPermissionState,
  revalidateHbsTurnPermissionStateFilesystem,
  type HbsTurnPermissionState,
} from '../permissions/turn-permission-state'
import {
  adaptProviderNeutralCommandResultToRuntimeTool,
  createProviderNeutralCommandService,
  type ProviderNeutralCommandService,
  type ProviderNeutralCommandTerminalTaskHistoryRemovalPreparation,
} from './provider-neutral-command-service'
import { ProviderNeutralCommandTaskHistory } from './provider-neutral-command-task-history'
import {
  createProviderNeutralCommandTaskScopeDirectoryName,
  createProviderNeutralCommandTaskScopeKey,
  isProviderNeutralCommandPrivateTaskScope,
} from './provider-neutral-command-task-scope'
import type { RuntimeCommandSandboxPolicyRootAuthority } from './runtime-command-broker-client'
import type { ProviderNeutralCommandTaskControl } from './runtime-command-task-control-adapter'
import {
  clearRuntimeCommandUnifiedExecSessions,
  findRuntimeCommandUnifiedExecSessionId,
  releaseRuntimeCommandUnifiedExecSession,
} from './runtime-command-unified-exec-session'
import { enqueueRuntimeTaskNotification } from './runtime-task-notification-queue'
import type { RecoveredSandboxCommandTask, SandboxCommandTaskSnapshot } from './sandbox-command-task-manager'
import {
  deleteSandboxCommandTaskHistoryEntry,
  listValidatedSandboxCommandTaskHistory,
  pruneSandboxCommandTaskHistory,
  readRecoveredSandboxCommandTask,
  readRecoveredSandboxCommandTaskOutput,
  readRecoveredSandboxCommandTasks,
} from './sandbox-command-task-manager'
import { resolveShellCommandLifecycleBinding } from './shell-command-lifecycle-policy'

const commandTaskOrigins = new WeakMap<HbsTurnPermissionState, Readonly<{
  turnId: string
  runtimeAuthorityGeneration: number
  sourceWakeEpoch?: number
}>>()

/** Main binds command completions to the Core turn that actually issued them. */
export function bindProviderNeutralCommandTaskOrigin(
  permissionState: Readonly<HbsTurnPermissionState>,
  origin: Readonly<{ turnId: string; runtimeAuthorityGeneration: number; sourceWakeEpoch?: number }>,
): void {
  if (!isIssuedHbsTurnPermissionState(permissionState)) throw new Error('hbs_permission_turn_state_invalid')
  commandTaskOrigins.set(permissionState, Object.freeze({ ...origin }))
}

export interface ProviderNeutralCommandExecutionInput {
  readonly executionContext: ToolExecutionContext
  /** Exact one-shot Main plan. Provider/model arguments can never construct it. */
  readonly authorizationPlan?: Readonly<HbsAuthorizedCommandPlan>
  readonly signal?: AbortSignal
}

interface CachedCommandService {
  readonly turnId?: string
  readonly scopeKey: string
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly permissionStateDigest: string
  readonly serviceReuseDigest: string
  readonly service: ProviderNeutralCommandService
  releaseRequested: boolean
}

export interface ProviderNeutralCommandTaskUpdate {
  readonly sessionId: string
  readonly workspacePath: string
  readonly task: Readonly<ProviderNeutralCommandTaskLifecycleSnapshot>
}

type ProviderNeutralCommandTaskUpdateListener = (
  update: Readonly<ProviderNeutralCommandTaskUpdate>,
) => void

const services = new Map<string, CachedCommandService>()
registerAppShutdownActivity(sink => {
  // list() reads the service's in-memory projection. Restored manifests are
  // orphaned_unconfirmed, never authority to wait for a process from a prior host.
  for (const { service, sessionId } of services.values()) {
    for (const task of service.list()) {
      if ((task.status === 'running' || task.status === 'backgrounded') && !isSupervisedManagedServiceTask(task.taskId)) {
        sink.command(task.taskId, sessionId, task.status === 'backgrounded')
      }
    }
  }
})
// Only observations made by this Host populate this map. Disk UI records never do.
const settledTaskFacts = new Map<string, Map<string, Readonly<ProviderNeutralCommandTaskLifecycleSnapshot>>>()
const taskHistoryViews = new Map<string, ProviderNeutralCommandTaskHistory>()
function taskHistoryView(scopeKey: string) {
  let view = taskHistoryViews.get(scopeKey)
  if (!view) { view = new ProviderNeutralCommandTaskHistory(providerNeutralCommandTaskOutputDirectory(scopeKey)); taskHistoryViews.set(scopeKey, view) }
  return view
}
const sessionHistoryCleanupAdmissions = new Set<string>()
const activeSessionHistoryCleanupOperations = new Set<string>()
const SESSION_HISTORY_CLEANUP_PROOF = Symbol('provider-neutral-command-history-cleanup-proof')
const issuedSessionHistoryCleanupProofs = new WeakSet<object>()
const providerNeutralCommandTaskUpdateListeners = new Set<ProviderNeutralCommandTaskUpdateListener>()
let serviceShutdownRequested = false
const recoveredTaskScopeKeys = new Set<string>()
const taskHistoryMutationsByScope = new Map<string, Promise<void>>()
let taskHistoryRetentionInitialization:
  | Promise<ProviderNeutralCommandTaskHistoryRetentionResult>
  | undefined
let taskHistoryRootDirectory: string | undefined

export const __providerNeutralCommandExecutorLifecycleTestHooks = Object.freeze({
  rememberRecoveredTaskScope(input: Readonly<Pick<
    ToolExecutionContext,
    'sessionId' | 'contextId' | 'workspaceRoot'
  >>): void {
    recoveredTaskScopeKeys.add(createProviderNeutralCommandTaskScopeKey(input))
  },
  serializeTaskHistoryMutation(
    scopeKey: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    return serializeProviderNeutralCommandTaskHistoryMutation(scopeKey, operation)
  },
  snapshotCounts() {
    return Object.freeze({
      services: services.size,
      sessionHistoryCleanupAdmissions: sessionHistoryCleanupAdmissions.size,
      activeSessionHistoryCleanupOperations: activeSessionHistoryCleanupOperations.size,
      recoveredTaskScopeKeys: recoveredTaskScopeKeys.size,
      taskHistoryMutationsByScope: taskHistoryMutationsByScope.size,
    })
  },
})

export interface ProviderNeutralCommandSessionCleanupTarget {
  readonly sessionId: string
  readonly workspaceRoots?: readonly string[]
}

export interface ProviderNeutralCommandSessionCleanupProof {
  readonly [SESSION_HISTORY_CLEANUP_PROOF]: true
  readonly targets: readonly Readonly<{
    sessionId: string
    workspaceRoots: readonly string[]
  }>[]
  release(): void
}

export async function executeProviderNeutralCommand(
  input: Readonly<ProviderNeutralCommandExecutionInput>,
) {
  if (serviceShutdownRequested || isAppShutdownCommitted()) {
    return unavailable('provider_neutral_command_host_shutting_down')
  }
  if (!commandBackend) {
    return unavailable('provider_neutral_command_requires_win32')
  }
  if (!isIssuedHbsAuthorizedCommandPlan(input.authorizationPlan)) {
    return unavailable('hbs_authorized_command_plan_invalid')
  }
  const authorizationPlan = input.authorizationPlan
  const permissionState = authorizationPlan.permissionState
  if (!isIssuedHbsTurnPermissionState(permissionState)) {
    return unavailable('hbs_permission_turn_state_invalid')
  }
  if (!revalidateHbsTurnPermissionStateFilesystem(permissionState)) {
    return unavailable(authorizationPlan.approvalEvidence
      ? 'hbs_command_approval_state_changed'
      : 'hbs_permission_turn_workspace_identity_changed')
  }
  const sessionId = input.executionContext.sessionId?.trim()
  const workspaceRoot = input.executionContext.workspaceRoot
  if (
    !sessionId
    || sessionId !== permissionState.sessionId
    || !workspaceRoot
    || !path.isAbsolute(workspaceRoot)
    || normalizeFilesystemPathForComparison(workspaceRoot) !== normalizeFilesystemPathForComparison(permissionState.workspaceRoot)
  ) {
    return unavailable('hbs_permission_turn_context_mismatch')
  }
  if (sessionHistoryCleanupAdmissions.has(sessionId)) {
    return unavailable('provider_neutral_command_session_cleanup_in_progress')
  }
  const capabilityId = authorizationPlan.capabilityId
  const commandInput = normalizeShellCommandInput(authorizationPlan.command)
  if (commandInput.status === 'rejected') return unavailable(commandInput.reasonCode)
  const unifiedExec = commandInput.input.unified_exec
  if (
    unifiedExec?.environmentId
    && unifiedExec.environmentId !== permissionState.environmentId
  ) return unavailable('exec_command_environment_id_mismatch')
  const resolvedCommandInput = Object.freeze({
    ...commandInput.input,
    workdir: authorizationPlan.canonicalWorkdir,
  })
  const lifecycleResolution = resolveShellCommandLifecycleBinding({
    commandInput: resolvedCommandInput,
  })
  if (lifecycleResolution.status === 'rejected') {
    return unavailable(lifecycleResolution.reasonCode)
  }
  if (!consumeHbsAuthorizedCommandPlan(authorizationPlan)) {
    return unavailable('hbs_authorized_command_plan_invalid_or_replayed')
  }

  let service: ProviderNeutralCommandService
  try {
    service = getOrCreateService(input.executionContext, authorizationPlan, commandBackend)
  } catch (error) {
    return unavailable(error instanceof Error
      ? error.message
      : 'provider_neutral_command_service_unavailable')
  }
  const fullAccess = authorizationPlan.effectiveSandboxMode === 'danger-full-access'
  const sandboxBackend = fullAccess
    ? createExplicitFullAccessBackendCapability({ available: true })
    : commandBackend.restricted(permissionState)
  const result = await service.execute({
    input: resolvedCommandInput,
    lifecycle: lifecycleResolution.binding,
    sessionId,
    sandboxMode: authorizationPlan.effectiveSandboxMode,
    permissionProfile: authorizationPlan.effectivePermissionProfile,
    workspaceRoots: permissionState.workspaceRoots,
    temporaryWriteRoots: permissionState.temporaryWriteRoots,
    sandboxBackend,
    capabilityId,
    ...(unifiedExec
      ? {
          terminalSession: unifiedExec.tty
            ? { type: commandBackend.tty, columns: 80, rows: 24 }
            : { type: 'pipes' as const, stdinOpen: true },
        }
      : {}),
    signal: input.signal,
  })
  const adapted = adaptProviderNeutralCommandResultToRuntimeTool(result)
  if (!fullAccess) commandBackend.recordSetupFailure?.(permissionState, result)
  if (!authorizationPlan.approvalEvidence) return adapted
  return Object.freeze({
    ...adapted,
    data: Object.freeze({
      ...adapted.data,
      approvalEvidence: authorizationPlan.approvalEvidence,
    }),
  })
}

function getOrCreateService(
  context: Readonly<ToolExecutionContext>,
  authorizationPlan: Readonly<HbsAuthorizedCommandPlan>,
  backend: NonNullable<typeof commandBackend>,
): ProviderNeutralCommandService {
  if (serviceShutdownRequested || isAppShutdownCommitted()) {
    throw new Error('provider_neutral_command_host_shutting_down')
  }
  if (!isIssuedHbsAuthorizedCommandPlan(authorizationPlan)) {
    throw new Error('hbs_authorized_command_plan_invalid')
  }
  const permissionState = authorizationPlan.permissionState
  const sandboxPolicyRootAuthorities = resolveSandboxPolicyRootAuthorities(
    authorizationPlan,
  )
  const scopeKey = providerNeutralCommandTaskScopeKey(context)
  const sessionId = context.sessionId?.trim()
  const workspaceRoot = context.workspaceRoot?.trim()
  if (!sessionId || !workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    throw new Error('provider_neutral_command_task_scope_invalid')
  }
  if (sessionHistoryCleanupAdmissions.has(sessionId)) {
    throw new Error('provider_neutral_command_session_cleanup_in_progress')
  }
  const taskOrigin = commandTaskOrigins.get(permissionState)
  const reusableTurnPlan = authorizationPlan.kind !== 'approved_escalation'
    && authorizationPlan.authorizationExpiresAt === undefined
    && authorizationPlan.authorizationExpiresAtUptimeMs === undefined
  const serviceReuseDigest = createHash('sha256')
    .update(JSON.stringify({
      contextId: context.contextId,
      sessionId: context.sessionId ?? null,
      actor: context.actor,
      workspaceId: context.workspaceId ?? null,
      workspaceRoot: path.resolve(context.workspaceRoot ?? ''),
      projectRef: context.projectRef ?? null,
      runPosture: context.runPosture,
      persistence: context.persistence,
      candidateRoot: context.candidateRoot ?? null,
      devTargetId: context.devTargetId ?? null,
      ownerRef: context.ownerRef ?? null,
      source: context.source ?? null,
      workContext: context.workContext ?? null,
      permissionStateDigest: permissionState.stateDigest,
      taskOrigin: taskOrigin
        ? {
            turnId: taskOrigin.turnId,
            runtimeAuthorityGeneration: taskOrigin.runtimeAuthorityGeneration,
          }
        : null,
      effectiveProfileId: authorizationPlan.effectiveProfileId,
      effectiveSandboxMode: authorizationPlan.effectiveSandboxMode,
      canonicalWorkdir: comparisonPath(authorizationPlan.canonicalWorkdir),
      sandboxPolicyRootAuthorities: sandboxPolicyRootAuthorities ?? null,
      oneShotAuthorizationDigest: reusableTurnPlan
        ? null
        : authorizationPlan.authorizationDigest,
    }), 'utf8')
    .digest('hex')
  const existingReusable = services.get(serviceReuseDigest)
  if (existingReusable && !existingReusable.releaseRequested) {
    if (
      existingReusable.permissionState !== permissionState
      || existingReusable.permissionStateDigest !== permissionState.stateDigest
    ) {
      throw new Error('hbs_permission_turn_state_changed')
    }
    if (existingReusable.serviceReuseDigest !== serviceReuseDigest) {
      throw new Error('hbs_authorized_command_plan_changed')
    }
    return existingReusable.service
  }
  const cacheKey = existingReusable?.releaseRequested
    ? `${serviceReuseDigest}:${authorizationPlan.authorizationDigest}`
    : serviceReuseDigest

  const recoverPersistedTasks = !recoveredTaskScopeKeys.has(scopeKey)
  if (recoverPersistedTasks) recoveredTaskScopeKeys.add(scopeKey)
  let service: ProviderNeutralCommandService
  const privateTaskScope = isProviderNeutralCommandPrivateTaskScope(context)
  try {
    service = createProviderNeutralCommandService({
      launcherFactory: backend.createLauncher(context, authorizationPlan, sandboxPolicyRootAuthorities),
      outputDirectory: providerNeutralCommandTaskOutputDirectory(scopeKey),
      recoverPersistedTasks,
      notify: (task) => {
        if (privateTaskScope) return
        const cancelled = task.status === 'killed'
          && ['cancelled', 'aborted', 'host_shutdown'].includes(task.terminationReason ?? '')
        const completed = task.status === 'completed' && task.exitCode === 0
        const needsHelp = task.status === 'orphaned_unconfirmed' || task.status === 'wait_budget'
        enqueueRuntimeTaskNotification({
          sessionId,
          workspacePath: workspaceRoot,
          taskId: task.taskId,
          priority: 'next',
          kind: task.status === 'wait_budget' ? 'background_command_wait_budget'
            : task.status === 'orphaned_unconfirmed' ? 'background_command_orphaned'
              : cancelled ? 'background_command_cancelled'
                : completed ? 'background_command_completed' : 'background_command_failed',
          status: needsHelp ? 'need_help' : cancelled ? 'cancelled' : completed ? 'completed' : 'failed',
          origin: taskOrigin ? 'agent' : context.actor === 'user' ? 'user' : 'runtime',
          autoResumeEligible: Boolean(taskOrigin) && !cancelled && !needsHelp,
          title: task.description ?? 'Background command',
          data: {
            exitCode: task.exitCode,
            ...(taskOrigin ? {
              sourceTurnId: taskOrigin.turnId,
              runtimeAuthorityGeneration: taskOrigin.runtimeAuthorityGeneration,
              ...(taskOrigin.sourceWakeEpoch === undefined ? {} : { sourceWakeEpoch: taskOrigin.sourceWakeEpoch }),
            } : {}),
          },
        })
      },
      onTaskUpdate: (task) => {
        observeManagedTaskServiceCommandStatus(task.taskId, task.status)
        queueMicrotask(() => releaseCachedCommandServiceWhenIdle(cacheKey))
        const projected = projectProviderNeutralCommandTaskLifecycle(task)
        const projectedSessionId = context.sessionId?.trim()
        const workspacePath = context.workspaceRoot?.trim()
        if (!projected || !projectedSessionId || !workspacePath) return
        const view = taskHistoryView(scopeKey)
        if (projected.status === 'completed' || projected.status === 'failed' || projected.status === 'cancelled' || projected.status === 'timed_out') {
          let facts = settledTaskFacts.get(scopeKey)
          if (!facts) { facts = new Map(); settledTaskFacts.set(scopeKey, facts) }
          facts.set(task.taskId, projected)
          void view.observe(task.taskId, { ...projected, status: projected.status }).catch(() => undefined)
        } else if (projected.status === 'running' || projected.status === 'backgrounded') {
          settledTaskFacts.get(scopeKey)?.delete(task.taskId)
          try { if (view.read()[task.taskId]?.removed) void view.show(task.taskId).catch(() => undefined) } catch { /* Read errors are exposed by the UI listing. */ }
        }
        try { if (view.read()[task.taskId]?.removed && projected.status !== 'running' && projected.status !== 'backgrounded') return } catch { /* Keep live observations visible. */ }
        const update = Object.freeze({
          sessionId: projectedSessionId,
          workspacePath,
          task: projected,
        })
        if (privateTaskScope) return
        for (const listener of providerNeutralCommandTaskUpdateListeners) {
          try {
            listener(update)
          } catch {
            // Renderer lifecycle projection is advisory; Host task state remains authoritative.
          }
        }
      },
    })
  } catch (error) {
    if (recoverPersistedTasks) recoveredTaskScopeKeys.delete(scopeKey)
    throw error
  }
  services.set(cacheKey, {
    turnId: taskOrigin?.turnId,
    scopeKey,
    sessionId,
    workspaceRoot: path.resolve(workspaceRoot),
    permissionState,
    permissionStateDigest: permissionState.stateDigest,
    serviceReuseDigest,
    service,
    releaseRequested: false,
  })
  return service
}

function resolveSandboxPolicyRootAuthorities(
  plan: Readonly<HbsAuthorizedCommandPlan>,
): readonly Readonly<RuntimeCommandSandboxPolicyRootAuthority>[] | undefined {
  // Full Access has no native policy-root binding. Restricted commands carry
  // the frozen Turn identities to the broker's final pre-spawn handle check.
  if (plan.effectiveSandboxMode === 'danger-full-access') return undefined
  const permissionState = plan.permissionState
  const authorities: RuntimeCommandSandboxPolicyRootAuthority[] = []
  const authorityIndexes = new Map<string, number>()
  const authorityIdentityPaths = new Map<string, string>()
  const identityKey = (
    identity: Readonly<RuntimeCommandSandboxPolicyRootAuthority['expectedIdentity']>,
  ) => `${identity.volumeSerialNumber}:${identity.fileId}`
  const addAuthority = (authority: RuntimeCommandSandboxPolicyRootAuthority) => {
    const key = comparisonPath(authority.canonicalPath)
    const existingIndex = authorityIndexes.get(key)
    if (existingIndex === undefined) {
      authorityIndexes.set(key, authorities.length)
      authorityIdentityPaths.set(identityKey(authority.expectedIdentity), key)
      authorities.push(Object.freeze(authority))
      return
    }
    const existing = authorities[existingIndex]!
    if (sameSandboxPolicyRootIdentity(existing.expectedIdentity, authority.expectedIdentity)) {
      if (authority.access === 'namespace') return
      if (existing.access === 'namespace') {
        authorities[existingIndex] = Object.freeze(authority)
        return
      }
    }
    if (
      existing.access !== authority.access
      || existing.authorityScope !== authority.authorityScope
      || existing.expectedKind !== authority.expectedKind
      || !sameSandboxPolicyRootIdentity(existing.expectedIdentity, authority.expectedIdentity)
    ) {
      throw new Error('hbs_turn_sandbox_policy_root_authority_conflict')
    }
  }
  const addTurnSnapshotAuthority = (
    authority: RuntimeCommandSandboxPolicyRootAuthority,
  ) => {
    const key = comparisonPath(authority.canonicalPath)
    const existingIndex = authorityIndexes.get(key)
    if (existingIndex !== undefined) {
      const existing = authorities[existingIndex]!
      if (!sameSandboxPolicyRootIdentity(existing.expectedIdentity, authority.expectedIdentity)) {
        throw new Error('hbs_turn_sandbox_policy_root_authority_conflict')
      }
      // Retain the strongest identity-only evidence for baseline projections.
      const priority = (access: RuntimeCommandSandboxPolicyRootAuthority['access']) => (
        access === 'read_only_carveout' || access === 'deny_carveout'
          ? 3
          : access === 'write'
            ? 2
            : 1
      )
      if (priority(authority.access) > priority(existing.access)) {
        authorities[existingIndex] = Object.freeze(authority)
      }
      return
    }
    const existingIdentityPath = authorityIdentityPaths.get(identityKey(authority.expectedIdentity))
    // The native protocol intentionally rejects aliases for one filesystem
    // object. Main still revalidates every lexical snapshot; pin one canonical
    // representative at the broker boundary instead of emitting an invalid set.
    if (existingIdentityPath !== undefined) return
    addAuthority(authority)
  }

  const addPermissionRoot = (input: Readonly<{
    canonicalPath: string
    expectedKind: 'directory' | 'file'
    expectedIdentity: RuntimeCommandSandboxPolicyRootAuthority['expectedIdentity']
  }>) => {
    const decision = evaluateHbsTurnFilesystemPathAccess({
      permissionState,
      operation: 'read',
      canonicalPath: input.canonicalPath,
    })
    if (decision.decision !== 'allow') return
    // Native ACL policy does not represent writable single-file roots. Main's
    // use-time identity check remains authoritative for that uncommon overlap.
    if (input.expectedKind === 'file' && decision.effectiveAccess === 'write') return
    addTurnSnapshotAuthority({
      canonicalPath: input.canonicalPath,
      access: decision.effectiveAccess,
      authorityScope: 'turn_snapshot',
      expectedKind: input.expectedKind,
      expectedIdentity: input.expectedIdentity,
    })
  }
  for (const snapshot of permissionState.workspaceIdentitySnapshots) {
    addPermissionRoot({
      canonicalPath: snapshot.workspaceRoot,
      expectedKind: 'directory',
      expectedIdentity: snapshot.rootIdentity,
    })
  }
  for (const snapshot of permissionState.readGrantIdentitySnapshots) {
    addPermissionRoot({
      canonicalPath: snapshot.readRoot,
      expectedKind: snapshot.kind,
      expectedIdentity: snapshot.identity,
    })
  }
  for (const snapshot of permissionState.temporaryWriteRootIdentitySnapshots) {
    addTurnSnapshotAuthority({
      canonicalPath: snapshot.temporaryWriteRoot,
      access: 'write',
      authorityScope: 'turn_snapshot',
      expectedKind: 'directory',
      expectedIdentity: snapshot.identity,
    })
  }
  for (const snapshot of permissionState.workspaceIdentitySnapshots) {
    for (const metadata of snapshot.protectedMetadata) {
      addTurnSnapshotAuthority({
        canonicalPath: metadata.absolutePath,
        access: 'read_only_carveout',
        authorityScope: 'turn_snapshot',
        expectedKind: metadata.kind,
        expectedIdentity: metadata.identity,
      })
    }
  }
  return authorities.length > 0 ? Object.freeze(authorities) : undefined
}

function sameSandboxPolicyRootIdentity(
  left: Readonly<RuntimeCommandSandboxPolicyRootAuthority['expectedIdentity']>,
  right: Readonly<RuntimeCommandSandboxPolicyRootAuthority['expectedIdentity']>,
): boolean {
  const leftFile = left as typeof left & Readonly<{ sha256?: string; byteLength?: number }>
  const rightFile = right as typeof right & Readonly<{ sha256?: string; byteLength?: number }>
  return left.volumeSerialNumber === right.volumeSerialNumber
    && left.fileId === right.fileId
    && left.linkCount === right.linkCount
    && leftFile.sha256 === rightFile.sha256
    && leftFile.byteLength === rightFile.byteLength
}
export function subscribeProviderNeutralCommandTaskUpdates(
  listener: ProviderNeutralCommandTaskUpdateListener,
) {
  providerNeutralCommandTaskUpdateListeners.add(listener)
  return () => {
    providerNeutralCommandTaskUpdateListeners.delete(listener)
  }
}

function providerNeutralCommandTaskScopeKey(
  context: Readonly<Pick<ToolExecutionContext, 'sessionId' | 'contextId' | 'workspaceRoot'>>,
) {
  return createProviderNeutralCommandTaskScopeKey(context)
}

function providerNeutralCommandTaskOutputDirectory(scopeKey: string) {
  return path.join(
    providerNeutralCommandTaskHistoryRootDirectory(),
    createProviderNeutralCommandTaskScopeDirectoryName(scopeKey),
  )
}

function providerNeutralCommandTaskHistoryRootDirectory() {
  if (!taskHistoryRootDirectory) {
    throw new Error('provider_neutral_command_task_history_root_unconfigured')
  }
  return taskHistoryRootDirectory
}

async function runProviderNeutralCommandTaskHistoryRetention():
Promise<ProviderNeutralCommandTaskHistoryRetentionResult> {
  // Startup maintenance is intentionally cold-only. Pruning durable manifests
  // while a service owns a live process or an in-memory terminal projection
  // could either delete an active task or let a stale cache resurrect history.
  if (services.size > 0) {
    return Object.freeze({
      status: 'failed',
      reasonCode: 'task_history_live_owner_detected',
    })
  }

  const rootDirectory = path.resolve(providerNeutralCommandTaskHistoryRootDirectory())
  let entries: Dirent<string>[]
  try {
    entries = await readdir(rootDirectory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return Object.freeze({
        status: 'completed',
        scannedScopeCount: 0,
        validManifestCount: 0,
        invalidManifestCount: 0,
        deletedCount: 0,
        partialCount: 0,
        failedCount: 0,
      })
    }
    return Object.freeze({
      status: 'failed',
      reasonCode: 'task_history_root_unavailable',
    })
  }

  let scannedScopeCount = 0
  let validManifestCount = 0
  let invalidManifestCount = 0
  let deletedCount = 0
  let partialCount = 0
  let failedCount = 0
  const scopeDirectoryNames = entries
    .filter((entry) => entry.isDirectory() && /^[a-f0-9]{24}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  for (const name of scopeDirectoryNames) {
    // No service should be constructible before Main awaits this gate. Keep a
    // second ownership check at each boundary so a future startup reorder fails
    // closed instead of treating a live background manifest as an orphan.
    if (services.size > 0) {
      return Object.freeze({
        status: 'failed',
        reasonCode: 'task_history_live_owner_detected',
      })
    }
    const outputDirectory = path.resolve(rootDirectory, name)
    if (path.dirname(outputDirectory) !== rootDirectory) continue
    scannedScopeCount += 1
    const result = await pruneSandboxCommandTaskHistory(outputDirectory, {
      backgroundedOwnership: 'confirmed_no_live_owner',
    })
    validManifestCount += result.validManifestCount
    invalidManifestCount += result.invalidManifestCount
    deletedCount += result.deletedCount
    partialCount += result.partialCount
    failedCount += result.failedCount
  }
  return Object.freeze({
    status: 'completed',
    scannedScopeCount,
    validManifestCount,
    invalidManifestCount,
    deletedCount,
    partialCount,
    failedCount,
  })
}

/**
 * One cold-start scan over the Provider-neutral sidecar root. RuntimeTask
 * history remains derived from validated manifest/log pairs; this does not
 * create or hydrate a second registry.
 */
export function initializeProviderNeutralCommandTaskHistoryRetention(input: {
  historyRootDirectory: string
}): Promise<ProviderNeutralCommandTaskHistoryRetentionResult> {
  try {
    configureProviderNeutralCommandTaskHistoryRoot(input.historyRootDirectory)
  } catch {
    return Promise.resolve(Object.freeze({
      status: 'failed',
      reasonCode: 'task_history_root_unavailable',
    }))
  }
  taskHistoryRetentionInitialization ??= runProviderNeutralCommandTaskHistoryRetention()
  return taskHistoryRetentionInitialization
}

/** Configures the exact sidecar root without running retention or deletion. */
export function configureProviderNeutralCommandTaskHistoryRoot(
  historyRootDirectory: string,
): void {
  if (!path.isAbsolute(historyRootDirectory)) {
    throw new Error('provider_neutral_command_task_history_root_invalid')
  }
  const nextRootDirectory = path.resolve(historyRootDirectory)
  if (taskHistoryRootDirectory && taskHistoryRootDirectory !== nextRootDirectory) {
    throw new Error('provider_neutral_command_task_history_root_changed')
  }
  taskHistoryRootDirectory = nextRootDirectory
}

/**
 * Stops every process-local Provider-neutral command owner before Main tears
 * down the native control plane or managed network proxy. Once requested, new
 * commands fail closed for the remainder of this Host process.
 */
export async function shutdownProviderNeutralCommandServices(): Promise<void> {
  serviceShutdownRequested = true
  clearRuntimeCommandUnifiedExecSessions()
  const owned = [...services.values()]
  services.clear()
  await Promise.allSettled(owned.map(({ service }) => service.shutdown()))
  await Promise.all([...taskHistoryViews.values()].map((view) => view.flush()))
}

function normalizeSessionCleanupTargets(
  targets: readonly ProviderNeutralCommandSessionCleanupTarget[],
) {
  const normalized = new Map<string, Map<string, string>>()
  for (const target of targets) {
    const sessionId = target.sessionId.trim()
    if (!sessionId || sessionId.length > 256 || /[\0\r\n]/u.test(sessionId)) {
      throw new Error('provider_neutral_command_cleanup_session_id_invalid')
    }
    const workspaceRoots = normalized.get(sessionId) ?? new Map<string, string>()
    for (const candidate of target.workspaceRoots ?? []) {
      const value = candidate.trim()
      if (!value || !path.isAbsolute(value)) {
        throw new Error('provider_neutral_command_cleanup_workspace_invalid')
      }
      const resolved = path.resolve(value)
      const key = normalizeFilesystemPathForComparison(resolved)
      workspaceRoots.set(key, resolved)
    }
    normalized.set(sessionId, workspaceRoots)
  }
  return normalized
}

/**
 * Blocks new commands for the selected sessions, then strictly settles only
 * their exact process-local owners. Durable task manifests are output/history
 * catalogs rather than live-owner authority and therefore do not block this
 * lifecycle on their own.
 */
export async function quiesceProviderNeutralCommandSessionScopes(
  targets: readonly ProviderNeutralCommandSessionCleanupTarget[],
): Promise<ProviderNeutralCommandSessionCleanupProof> {
  const normalized = normalizeSessionCleanupTargets(targets)
  if (normalized.size === 0) throw new Error('provider_neutral_command_cleanup_scope_empty')
  if ([...normalized.keys()].some((sessionId) => (
    activeSessionHistoryCleanupOperations.has(sessionId)
  ))) {
    throw new Error('provider_neutral_command_session_cleanup_in_progress')
  }
  for (const sessionId of normalized.keys()) {
    sessionHistoryCleanupAdmissions.add(sessionId)
    activeSessionHistoryCleanupOperations.add(sessionId)
  }

  const selectedEntries = [...services.entries()].filter(([, entry]) => (
    normalized.has(entry.sessionId)
  ))
  for (const [, entry] of selectedEntries) {
    const roots = normalized.get(entry.sessionId)!
    const key = normalizeFilesystemPathForComparison(entry.workspaceRoot)
    roots.set(key, entry.workspaceRoot)
  }

  const selectedScopeKeys = new Set(selectedEntries.map(([, entry]) => entry.scopeKey))
  for (const [sessionId, workspaceRoots] of normalized) {
    for (const workspaceRoot of workspaceRoots.values()) {
      selectedScopeKeys.add(createProviderNeutralCommandTaskScopeKey({
        sessionId,
        contextId: sessionId,
        workspaceRoot,
      }))
    }
  }

  try {
    const quiescence = await Promise.allSettled(selectedEntries.map(([, entry]) => (
      entry.service.quiesceForHistoryRemoval()
    )))
    const failed = quiescence.find((result): result is PromiseRejectedResult => (
      result.status === 'rejected'
    ))
    if (failed) throw failed.reason
    const scopeMutations = new Set([...selectedScopeKeys].map((scopeKey) => (
      taskHistoryMutationsByScope.get(scopeKey)
    )).filter((value): value is Promise<void> => value !== undefined))
    await Promise.all(scopeMutations)
    await Promise.all([...selectedScopeKeys].map((scopeKey) => taskHistoryViews.get(scopeKey)?.flush()))
  } catch (error) {
    // Keep command admission closed, but release the deletion-operation lock so
    // a later retry can re-check settlement without admitting new work.
    for (const sessionId of normalized.keys()) {
      activeSessionHistoryCleanupOperations.delete(sessionId)
    }
    throw error
  }

  for (const [cacheKey, entry] of selectedEntries) {
    if (services.get(cacheKey) === entry) services.delete(cacheKey)
  }

  let released = false
  const proof: ProviderNeutralCommandSessionCleanupProof = Object.freeze({
    [SESSION_HISTORY_CLEANUP_PROOF]: true as const,
    targets: Object.freeze([...normalized].map(([sessionId, workspaceRoots]) => Object.freeze({
      sessionId,
      workspaceRoots: Object.freeze([...workspaceRoots.values()]),
    }))),
    release() {
      if (released) return
      released = true
      issuedSessionHistoryCleanupProofs.delete(proof)
      for (const scopeKey of selectedScopeKeys) {
        recoveredTaskScopeKeys.delete(scopeKey)
      }
      for (const sessionId of normalized.keys()) {
        activeSessionHistoryCleanupOperations.delete(sessionId)
        sessionHistoryCleanupAdmissions.delete(sessionId)
      }
    },
  })
  issuedSessionHistoryCleanupProofs.add(proof)
  return proof
}

export function consumeProviderNeutralCommandSessionCleanupProof(
  proof: ProviderNeutralCommandSessionCleanupProof,
  targets: readonly ProviderNeutralCommandSessionCleanupTarget[],
): boolean {
  if (!issuedSessionHistoryCleanupProofs.has(proof)) return false
  const expected = normalizeSessionCleanupTargets(targets)
  const actual = normalizeSessionCleanupTargets(proof.targets)
  if (expected.size !== actual.size) return false
  for (const [sessionId, expectedRoots] of expected) {
    const actualRoots = actual.get(sessionId)
    if (!actualRoots || expectedRoots.size !== actualRoots.size) return false
    for (const root of expectedRoots.keys()) {
      if (!actualRoots.has(root)) return false
    }
  }
  issuedSessionHistoryCleanupProofs.delete(proof)
  return true
}

/**
 * Releases a per-turn service once it no longer owns a live foreground or
 * background Job. A background command keeps its exact turn owner until its
 * native lease settles, then the update callback removes the cache entry.
 */
export function releaseProviderNeutralCommandTurn(
  permissionState: unknown,
): void {
  if (!isIssuedHbsTurnPermissionState(permissionState)) return
  for (const [cacheKey, entry] of services) {
    if (entry.permissionStateDigest !== permissionState.stateDigest) continue
    entry.releaseRequested = true
    releaseCachedCommandServiceWhenIdle(cacheKey)
  }
}

function releaseCachedCommandServiceWhenIdle(cacheKey: string): void {
  const entry = services.get(cacheKey)
  if (!entry?.releaseRequested) return
  if (entry.service.list().some((task) => (
    task.status === 'running' || task.status === 'backgrounded'
  ))) return
  services.delete(cacheKey)
  void entry.service.shutdown().catch(() => undefined)
}

function serializeProviderNeutralCommandTaskHistoryMutation<T>(
  scopeKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = taskHistoryMutationsByScope.get(scopeKey) ?? Promise.resolve()
  const result = previous.catch(() => undefined).then(operation)
  const settled = result.then(
    () => undefined,
    () => undefined,
  )
  taskHistoryMutationsByScope.set(scopeKey, settled)
  void settled.then(() => {
    if (taskHistoryMutationsByScope.get(scopeKey) === settled) {
      taskHistoryMutationsByScope.delete(scopeKey)
    }
  })
  return result
}

function projectProviderNeutralCommandTaskLifecycle(
  task: Readonly<SandboxCommandTaskSnapshot>,
): Readonly<ProviderNeutralCommandTaskLifecycleSnapshot> | null {
  let status: ProviderNeutralCommandTaskLifecycleStatus
  let reasonCode = task.reasonCode
  if (task.status === 'running') {
    status = 'running'
  } else if (task.status === 'backgrounded') {
    status = 'backgrounded'
  } else if (task.status === 'orphaned_unconfirmed') {
    status = 'orphaned_unconfirmed'
    reasonCode ??= 'sandbox_command_task_host_restarted'
  } else if (task.status === 'completed') {
    status = task.exitCode === 0 ? 'completed' : 'failed'
    if (status === 'failed') reasonCode ??= 'runtime_command_failed'
  } else if (task.status === 'killed') {
    if (task.terminationReason === 'timeout') {
      status = 'timed_out'
      reasonCode ??= 'runtime_command_timeout'
    } else if (
      task.terminationReason === 'cancelled'
      || task.terminationReason === 'aborted'
      || task.terminationReason === 'host_shutdown'
    ) {
      status = 'cancelled'
      reasonCode ??= 'runtime_command_cancelled'
    } else {
      status = 'failed'
      reasonCode ??= 'runtime_command_failed'
    }
  } else {
    return null
  }
  return Object.freeze({
    taskId: task.taskId,
    status,
    ...(task.description ? { description: task.description } : {}),
    createdAt: task.createdAt,
    updatedAt: task.finishedAt ?? task.createdAt,
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(task.message ? { message: task.message } : {}),
  })
}

/**
 * Renderer-safe lifecycle projection for the Provider-neutral command route.
 * It is scoped by the Host-owned session/workspace pair and intentionally
 * exposes neither the command text nor output/log paths. Live task ownership
 * overrides durable manifests; after a Host restart the manifest readback
 * turns an interrupted `backgrounded` task into `orphaned_unconfirmed`.
 */
function collectProviderNeutralCommandTasks(input: Readonly<{
  sessionId: string
  workspacePath: string
}>): readonly Readonly<ProviderNeutralCommandTaskLifecycleSnapshot>[] {
  const sessionId = input.sessionId.trim()
  const workspacePath = input.workspacePath.trim()
  if (!sessionId || !workspacePath || !path.isAbsolute(workspacePath)) {
    return Object.freeze([])
  }
  const scopeKey = providerNeutralCommandTaskScopeKey({
    sessionId,
    contextId: sessionId,
    workspaceRoot: workspacePath,
  })
  const tasks = new Map<string, Readonly<ProviderNeutralCommandTaskLifecycleSnapshot>>()
  for (const recovered of readRecoveredSandboxCommandTasks(
    providerNeutralCommandTaskOutputDirectory(scopeKey),
  )) {
    const projected = projectProviderNeutralCommandTaskLifecycle(recovered.snapshot)
    if (projected) tasks.set(projected.taskId, projected)
  }
  for (const task of settledTaskFacts.get(scopeKey)?.values() ?? []) {
    if (!tasks.has(task.taskId) || tasks.get(task.taskId)?.createdAt === task.createdAt) tasks.set(task.taskId, task)
  }
  for (const entry of services.values()) {
    if (entry.scopeKey !== scopeKey) continue
    for (const task of entry.service.list()) {
      const projected = projectProviderNeutralCommandTaskLifecycle(task)
      if (projected) {
        const settled = settledTaskFacts.get(scopeKey)?.get(task.taskId)
        tasks.set(projected.taskId, projected.status === 'orphaned_unconfirmed' && settled?.createdAt === projected.createdAt ? settled : projected)
      }
    }
  }
  return Object.freeze(
    [...tasks.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
  )
}

export function listProviderNeutralCommandTasks(input: Readonly<{ sessionId: string; workspacePath: string; limit?: number }>): readonly Readonly<ProviderNeutralCommandTaskLifecycleSnapshot>[] {
  const limit = Number.isSafeInteger(input.limit) ? Math.max(1, Math.min(100, input.limit!)) : 50
  const tasks = collectProviderNeutralCommandTasks(input)
  if (!tasks.length) return tasks
  const scopeKey = providerNeutralCommandTaskScopeKey({ sessionId: input.sessionId, contextId: input.sessionId, workspaceRoot: input.workspacePath })
  const view = taskHistoryView(scopeKey)
  let entries: ReturnType<ProviderNeutralCommandTaskHistory['read']> = {}
  let historyError = view.persistenceError as ProviderNeutralCommandTaskLifecycleSnapshot['historyError']
  try { entries = view.read() } catch { historyError = 'task_history_read_failed' }
  return Object.freeze(tasks.flatMap((task) => {
    const live = task.status === 'running' || task.status === 'backgrounded'
    const entry = entries[task.taskId]
    if (!live && entry?.removed) return []
    return [{ ...task, ...(task.status === 'orphaned_unconfirmed' && entry?.result?.createdAt === task.createdAt ? { historicalResult: entry.result } : {}), ...(historyError ? { historyError } : {}) }]
  }).slice(0, limit))
}

/** Removes only presentation indexes; task evidence and execution owners remain. */
export async function removeProviderNeutralCommandTaskHistory(context: Readonly<ToolExecutionContext>, taskIds: readonly string[]): Promise<ProviderNeutralCommandTaskHistoryRemoveResult> {
  const sessionId = context.sessionId?.trim()
  const workspacePath = context.workspaceRoot?.trim()
  if (!sessionId || !workspacePath || !path.isAbsolute(workspacePath)) return { ok: false, reasonCode: 'invalid_task_scope' }
  if (taskIds.some((id) => !/^[a-zA-Z0-9_-]{1,128}$/u.test(id))) return { ok: false, reasonCode: 'invalid_task_id' }
  if (sessionHistoryCleanupAdmissions.has(sessionId)) return { ok: false, reasonCode: 'task_history_remove_failed' }
  const scopeKey = providerNeutralCommandTaskScopeKey(context)
  try {
    return await serializeProviderNeutralCommandTaskHistoryMutation(scopeKey, async () => {
      const tasks = new Map(collectProviderNeutralCommandTasks({ sessionId, workspacePath }).map((task) => [task.taskId, task]))
      const removedTaskIds: string[] = [], skippedTaskIds: string[] = []
      for (const id of new Set(taskIds)) {
        const task = tasks.get(id)
        if (!task || task.status === 'running' || task.status === 'backgrounded') skippedTaskIds.push(id)
        else removedTaskIds.push(id)
      }
      if (removedTaskIds.length) {
        const view = taskHistoryView(scopeKey)
        await view.remove(removedTaskIds)
        const latest = collectProviderNeutralCommandTasks({ sessionId, workspacePath })
        for (const task of latest) {
          if ((task.status === 'running' || task.status === 'backgrounded') && removedTaskIds.includes(task.taskId)) {
            await view.show(task.taskId)
            removedTaskIds.splice(removedTaskIds.indexOf(task.taskId), 1)
            skippedTaskIds.push(task.taskId)
          }
        }
      }
      return { ok: true, removedTaskIds, skippedTaskIds }
    })
  } catch { return { ok: false, reasonCode: 'task_history_remove_failed' } }
}

/** Lifecycle admission must inspect all tasks, independently of the UI page size. */
export function hasNonterminalProviderNeutralCommandTasks(input: Readonly<{ sessionId: string; workspacePath: string }>): boolean {
  return collectProviderNeutralCommandTasks(input).some((task) => task.status === 'running' || task.status === 'backgrounded' || task.status === 'orphaned_unconfirmed')
}

/**
 * Child-turn drain waits only for live one-shot commands. Supervised session_service
 * daemons and unconfirmed orphan outcomes do not hang child result delivery forever,
 * while worktree/session teardown still uses `hasNonterminalProviderNeutralCommandTasks`.
 */
export function hasBlockingOneShotProviderNeutralCommandTasks(input: Readonly<{ sessionId: string; workspacePath: string }>): boolean {
  return collectProviderNeutralCommandTasks(input).some((task) => (
    (task.status === 'running' || task.status === 'backgrounded')
    && !isSupervisedManagedServiceTask(task.taskId)
  ))
}

export async function readProviderNeutralCommandTaskOutputPage(
  context: Readonly<ToolExecutionContext>,
  input: Readonly<{
    taskId: string
    afterOffset?: number
  }>,
): Promise<ProviderNeutralCommandTaskUiOutputPageResult> {
  const taskId = input.taskId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(taskId)) {
    return Object.freeze({ ok: false, reasonCode: 'invalid_task_id' })
  }
  const afterOffset = input.afterOffset ?? 0
  if (!Number.isSafeInteger(afterOffset) || afterOffset < 0) {
    return Object.freeze({ ok: false, reasonCode: 'invalid_output_offset' })
  }
  const control = resolveProviderNeutralCommandTaskControl(context, taskId)
  if (!control) {
    return await readPersistedProviderNeutralCommandTaskOutputPage(context, taskId, afterOffset)
  }
  try {
    const output = await control.output(
      afterOffset,
      PROVIDER_NEUTRAL_COMMAND_TASK_UI_OUTPUT_PAGE_BYTES,
    )
    const lifecycle = projectProviderNeutralCommandTaskLifecycle(control.status())
    if (!lifecycle || output.status === 'lost') {
      return Object.freeze({ ok: false, reasonCode: 'task_output_unavailable' })
    }
    return Object.freeze({
      ok: true,
      status: lifecycle.status,
      content: output.data,
      nextOffset: output.nextOffset,
      hasMore: output.nextOffset < output.totalBytes,
      localEvidenceTruncated: output.localEvidenceTruncated === true,
    })
  } catch {
    return Object.freeze({ ok: false, reasonCode: 'task_output_unavailable' })
  }
}

/**
 * The live service cache is per turn: it is released once a turn owns no running Job,
 * and a Host restart leaves nothing in it at all. The task listing already reads the
 * persisted manifests directly, so the output reader has to as well — otherwise every
 * settled and every recovered task answers `task_not_found_in_scope`, and the UI shows
 * a read failure whose retry can never succeed.
 *
 * This path only replays bytes already on disk. It opens no broker pipe, revives no
 * task identity, and keeps whatever status the manifest projects — an unconfirmed
 * task stays unconfirmed and non-replayable.
 */
async function readPersistedProviderNeutralCommandTaskOutputPage(
  context: Readonly<ToolExecutionContext>,
  taskId: string,
  afterOffset: number,
): Promise<ProviderNeutralCommandTaskUiOutputPageResult> {
  let recovered: Readonly<RecoveredSandboxCommandTask> | null
  try {
    // Addressed by id rather than by scanning: the panel pages output per task,
    // so a directory-wide scan here would reparse every manifest once per row.
    recovered = readRecoveredSandboxCommandTask(
      providerNeutralCommandTaskOutputDirectory(providerNeutralCommandTaskScopeKey(context)),
      taskId,
    )
  } catch {
    return Object.freeze({ ok: false, reasonCode: 'task_not_found_in_scope' })
  }
  if (!recovered) {
    return Object.freeze({ ok: false, reasonCode: 'task_not_found_in_scope' })
  }
  const lifecycle = projectProviderNeutralCommandTaskLifecycle(recovered.snapshot)
  if (!lifecycle) {
    return Object.freeze({ ok: false, reasonCode: 'task_output_unavailable' })
  }
  try {
    const output = await readRecoveredSandboxCommandTaskOutput(
      recovered,
      afterOffset,
      PROVIDER_NEUTRAL_COMMAND_TASK_UI_OUTPUT_PAGE_BYTES,
    )
    return Object.freeze({
      ok: true,
      status: lifecycle.status,
      content: output.data,
      nextOffset: output.nextOffset,
      hasMore: output.nextOffset < output.totalBytes,
      localEvidenceTruncated: output.localEvidenceTruncated === true,
    })
  } catch {
    return Object.freeze({ ok: false, reasonCode: 'task_output_unavailable' })
  }
}

export async function cancelProviderNeutralCommandTask(
  context: Readonly<ToolExecutionContext>,
  input: Readonly<{ taskId: string }>,
): Promise<ProviderNeutralCommandTaskUiCancelResult> {
  const taskId = input.taskId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(taskId)) {
    return Object.freeze({ ok: false, reasonCode: 'invalid_task_id' })
  }
  const control = resolveProviderNeutralCommandTaskControl(context, taskId)
  if (!control) {
    return Object.freeze({ ok: false, reasonCode: 'task_not_found_in_scope' })
  }
  const before = control.status()
  const beforeLifecycle = projectProviderNeutralCommandTaskLifecycle(before)
  if (before.status !== 'running' && before.status !== 'backgrounded') {
    return Object.freeze({
      ok: false,
      ...(beforeLifecycle ? { status: beforeLifecycle.status } : {}),
      reasonCode: 'task_not_running',
    })
  }
  try {
    const after = await control.cancel()
    const lifecycle = projectProviderNeutralCommandTaskLifecycle(after)
    if (lifecycle?.status === 'cancelled') {
      return Object.freeze({ ok: true, status: 'cancelled' })
    }
    return Object.freeze({
      ok: false,
      ...(lifecycle ? { status: lifecycle.status } : {}),
      reasonCode: 'task_not_running',
    })
  } catch {
    return Object.freeze({
      ok: false,
      ...(beforeLifecycle ? { status: beforeLifecycle.status } : {}),
      reasonCode: 'task_cancel_failed',
    })
  }
}

/** Stop only live commands issued by the selected Host-owned goal turns. */
export async function cancelProviderNeutralCommandTurns(sessionId: string, turnIds: readonly string[]): Promise<void> {
  const selected = new Set(turnIds)
  const results = await Promise.allSettled([...services.values()].filter(entry => entry.sessionId === sessionId
    && entry.turnId !== undefined && selected.has(entry.turnId)).flatMap(entry => entry.service.list()
    .filter(task => task.status === 'running' || task.status === 'backgrounded')
    .map(async task => {
      const settled = await entry.service.cancel(task.taskId)
      if (settled.status === 'running' || settled.status === 'backgrounded' || settled.status === 'orphaned_unconfirmed'
          || settled.status === 'lost' || settled.targetProcessFinalStateKnown === false) throw new Error('chat_goal_stop_unconfirmed')
    })))
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failure) throw failure.reason
}

/**
 * Moves the exact scoped Provider-neutral task to background ownership. The
 * service delegates to the owning manager, which hands off the already-running
 * native Job; this control path never invokes command execution or dispatch.
 */
export async function backgroundProviderNeutralCommandTask(
  context: Readonly<ToolExecutionContext>,
  input: Readonly<{ taskId: string }>,
): Promise<ProviderNeutralCommandTaskUiBackgroundResult> {
  const taskId = input.taskId.trim()
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(taskId)) {
    return Object.freeze({ ok: false, reasonCode: 'invalid_task_id' })
  }
  const control = resolveProviderNeutralCommandTaskControl(context, taskId)
  if (!control) {
    return Object.freeze({ ok: false, reasonCode: 'task_not_found_in_scope' })
  }
  const before = control.status()
  const beforeLifecycle = projectProviderNeutralCommandTaskLifecycle(before)
  if (before.status !== 'running') {
    return Object.freeze({
      ok: false,
      ...(beforeLifecycle ? { status: beforeLifecycle.status } : {}),
      reasonCode: 'task_not_running',
    })
  }
  if (!control.background) {
    return Object.freeze({
      ok: false,
      ...(beforeLifecycle ? { status: beforeLifecycle.status } : {}),
      reasonCode: 'task_background_failed',
    })
  }
  try {
    const after = await control.background()
    const lifecycle = projectProviderNeutralCommandTaskLifecycle(after)
    if (lifecycle?.status === 'backgrounded') {
      return Object.freeze({ ok: true, status: 'backgrounded' })
    }
    return Object.freeze({
      ok: false,
      ...(lifecycle ? { status: lifecycle.status } : {}),
      reasonCode: 'task_not_running',
    })
  } catch (error) {
    const afterLifecycle = projectProviderNeutralCommandTaskLifecycle(control.status())
    return Object.freeze({
      ok: false,
      ...(afterLifecycle
        ? { status: afterLifecycle.status }
        : beforeLifecycle ? { status: beforeLifecycle.status } : {}),
      reasonCode: error instanceof Error
        && error.message === 'sandbox_command_background_tasks_disabled'
        ? 'background_tasks_disabled'
        : 'task_background_failed',
    })
  }
}

/**
 * Deletes only validated terminal manifest/log pairs in the current
 * Host-derived session/workspace scope. Live and recovered service projections
 * are invalidated only after durable deletion succeeds, so a cleared task
 * cannot reappear from an in-memory cache on the next list poll.
 */
export async function clearProviderNeutralCommandTaskHistory(
  context: Readonly<ToolExecutionContext>,
): Promise<ProviderNeutralCommandTaskHistoryClearResult> {
  const sessionId = context.sessionId?.trim()
  const workspaceRoot = context.workspaceRoot?.trim()
  if (!sessionId || !workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    return Object.freeze({ ok: false, reasonCode: 'invalid_task_scope' })
  }
  if (sessionHistoryCleanupAdmissions.has(sessionId)) {
    return Object.freeze({ ok: false, reasonCode: 'task_history_clear_failed' })
  }
  const scopeKey = providerNeutralCommandTaskScopeKey(context)
  try {
    return await serializeProviderNeutralCommandTaskHistoryMutation(scopeKey, async () => {
      const outputDirectory = providerNeutralCommandTaskOutputDirectory(scopeKey)
      const scopeServices = [...services.values()]
        .filter((entry) => entry.scopeKey === scopeKey)
        .map((entry) => entry.service)
      const taskIds = new Set(
        listValidatedSandboxCommandTaskHistory(outputDirectory).entries
          .filter((entry) => entry.status === 'completed' || entry.status === 'killed')
          .map((entry) => entry.taskId),
      )
      // A task can publish its terminal status immediately before the settled
      // chain flushes and persists the manifest. Include those live terminal
      // rows, then let prepareTerminalTaskHistoryRemoval() join settle.
      for (const service of scopeServices) {
        for (const task of service.list()) {
          if (task.status === 'completed' || task.status === 'killed') {
            taskIds.add(task.taskId)
          }
        }
      }

      let deletedCount = 0
      let missingCount = 0
      let skippedCount = 0
      let failedCount = 0
      for (const taskId of [...taskIds].sort()) {
        const preparations = await Promise.all(
          scopeServices.map((service) => service.prepareTerminalTaskHistoryRemoval(taskId)),
        )
        if (preparations.some((preparation) => (
          preparation.status === 'active'
          || preparation.status === 'attention'
          || preparation.status === 'settle_failed'
        ))) {
          skippedCount += 1
          continue
        }
        const ready = preparations.filter((
          preparation,
        ): preparation is Extract<
          ProviderNeutralCommandTerminalTaskHistoryRemovalPreparation,
          { status: 'ready' }
        > => preparation.status === 'ready')
        const deletion = await deleteSandboxCommandTaskHistoryEntry(
          outputDirectory,
          taskId,
          'terminal_only',
        )
        if (deletion.status === 'deleted' || deletion.status === 'not_found') {
          settledTaskFacts.get(scopeKey)?.delete(taskId)
          for (const preparation of ready) preparation.commit()
          const unifiedSessionId = findRuntimeCommandUnifiedExecSessionId(context, taskId)
          if (unifiedSessionId !== undefined) releaseRuntimeCommandUnifiedExecSession(unifiedSessionId)
          if (deletion.status === 'deleted') {
            deletedCount += 1
          } else {
            missingCount += 1
          }
        } else if (deletion.status === 'retained') {
          skippedCount += 1
        } else {
          // In particular, a manifest-delete failure leaves the manifest as
          // history truth. Its service cache must remain visible as well.
          failedCount += 1
        }
      }
      return Object.freeze({
        ok: true as const,
        deletedCount,
        missingCount,
        skippedCount,
        failedCount,
      })
    })
  } catch {
    return Object.freeze({ ok: false, reasonCode: 'task_history_clear_failed' })
  }
}

/**
 * Session-scoped control port for tasks created by the Provider-neutral
 * command route. A model-provided task id is never searched globally: the
 * current Host execution context must match the same session/workspace scope.
 * An omitted task id resolves only to the most recent active task.
 */
export function resolveProviderNeutralCommandTaskControl(
  context: Readonly<ToolExecutionContext>,
  requestedTaskId?: string,
): ProviderNeutralCommandTaskControl | undefined {
  const scopeKey = providerNeutralCommandTaskScopeKey(context)
  const taskId = requestedTaskId?.trim()
  let matched:
    | { entry: CachedCommandService; task: Readonly<SandboxCommandTaskSnapshot> }
    | undefined
  const consider = (
    entry: CachedCommandService,
    task: Readonly<SandboxCommandTaskSnapshot>,
  ) => {
    if (taskId ? task.taskId !== taskId : task.status !== 'backgrounded') return
    if (!matched || task.createdAt > matched.task.createdAt) {
      matched = { entry, task }
    }
  }
  const callerSessionId = context.sessionId?.trim()
  const isTransferredToCaller = Boolean(
    taskId
    && callerSessionId
    && resolveTransferredCommandTaskOriginSession(taskId, callerSessionId),
  )
  for (const entry of services.values()) {
    if (entry.scopeKey !== scopeKey && !isTransferredToCaller) continue
    for (const task of entry.service.list()) consider(entry, task)
  }
  if (!matched) return undefined
  const { entry, task } = matched
  return Object.freeze({
    taskId: task.taskId,
    status: () => entry.service.status(task.taskId),
    output: (afterOffset?: number, maxBytes?: number) => entry.service.output(task.taskId, afterOffset, maxBytes),
    wait: (timeoutMs?: number) => entry.service.wait(task.taskId, timeoutMs),
    extendTimeout: (input = {}) => entry.service.extendTimeout(task.taskId, input),
    cancel: () => entry.service.cancel(task.taskId),
    background: () => entry.service.background(task.taskId),
    input: (data: string | Uint8Array) => entry.service.input(task.taskId, data),
  })
}

/** A retained unified-exec handle can outlive the per-turn live service. Read
 * its existing manifest/log in the same scope without reviving a process. */
export function resolveProviderNeutralCommandUnifiedExecControl(
  context: Readonly<ToolExecutionContext>,
  taskId: string,
): (Pick<ProviderNeutralCommandTaskControl, 'status' | 'wait' | 'input' | 'output'> & Partial<Pick<ProviderNeutralCommandTaskControl, 'cancel'>>) | undefined {
  const live = resolveProviderNeutralCommandTaskControl(context, taskId)
  if (live) return live
  let recovered: Readonly<RecoveredSandboxCommandTask> | null
  try {
    recovered = readRecoveredSandboxCommandTask(
      providerNeutralCommandTaskOutputDirectory(providerNeutralCommandTaskScopeKey(context)), taskId,
    )
  } catch { return undefined }
  if (!recovered) return undefined
  const retained = recovered
  return Object.freeze({
    status: () => retained.snapshot,
    wait: async () => retained.snapshot,
    output: (afterOffset?: number, maxBytes?: number) => readRecoveredSandboxCommandTaskOutput(retained, afterOffset, maxBytes),
    input: async () => { throw new Error('write_stdin_input_unavailable_without_live_task') },
  })
}

function unavailable(reasonCode: string) {
  return Object.freeze({
    ok: false,
    status: 'unavailable' as const,
    reasonCode,
    toolName: 'run_command' as const,
    data: Object.freeze({
      status: 'unavailable',
      ok: false,
      durableCoordinationUsed: false,
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
      reasonCode,
    }),
  })
}
