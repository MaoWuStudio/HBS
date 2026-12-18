// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

import {
  normalizeShellCommandInput,
  type ShellCommandInput,
} from '@shared/commands/shellCommandContract'
import type { HbsCommandApprovalEvidence } from '@shared/permissions/commandApprovalEvidence'
import type { HbsPermissionProfileId } from '@shared/permissions/permissionProfiles'
import type { HbsPermissionProfile } from '../../sandbox/permission-profile'
import type { CommandSandboxMode } from '../../sandbox/command-sandbox-policy'
import {
  DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  compileHbsPermissionProfileCatalog,
} from '../../sandbox/command-sandbox-profile-catalog'
import {
  isRuntimeCommandAuthorizationDeadlineCurrent,
  readRuntimeCommandSystemUptimeMs,
} from '../runtime-command/runtime-command-authorization-deadline'
import { createHbsToolInvocationDigest } from './baseline-tool-execution-grant'
import { isIssuedHbsCommandApprovalEvidence } from './command-approval-evidence'
import {
  consumeHbsCommandApprovalGrant,
  type HbsCommandApprovalGrant,
} from './command-approval-grant'
import { hbsProfileHasDeniedReadRestrictions } from './denied-read-escalation'
import { activeHbsEnvironmentProfileId } from './environment-permission-snapshot'
import { isIssuedHbsExecPolicyEvaluationForCommand, type HbsExecPolicyEvaluation } from './exec-policy'
import {
  isIssuedHbsReviewerReadOnlyTurnPermissionState,
  isIssuedHbsTurnPermissionState,
  revalidateHbsTurnPermissionStateFilesystem,
  type HbsTurnPermissionState,
} from './turn-permission-state'

const authorizedCommandPlanBrand: unique symbol = Symbol('authorized-command-plan')
const issuedAuthorizedCommandPlans = new WeakSet<object>()
const consumedAuthorizedCommandPlans = new WeakSet<object>()

export type HbsAuthorizedShellCommand = Readonly<
  Omit<
    ShellCommandInput,
    'sandbox_permissions' | 'justification' | 'workdir'
  >
  & { readonly workdir: string }
>

export interface HbsAuthorizedCommandPlan {
  readonly [authorizedCommandPlanBrand]: true
  readonly schemaVersion: 1
  readonly planId: string
  readonly kind: 'baseline' | 'reviewer_read_only' | 'approved_escalation' | 'exec_policy'
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly sessionId: string
  readonly turnId: string
  readonly principalId: string
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
  readonly permissionStateDigest: `sha256:${string}`
  readonly environmentId: string
  readonly environmentProfileDigest: `sha256:${string}`
  readonly command: HbsAuthorizedShellCommand
  readonly canonicalWorkdir: string
  readonly workdirInsideWorkspace: boolean
  readonly effectiveProfileId: HbsPermissionProfileId
  readonly effectivePermissionProfile: Readonly<HbsPermissionProfile>
  readonly effectiveSandboxMode: CommandSandboxMode
  readonly authorizationDigest: `sha256:${string}`
  readonly approvalRequestId?: string
  readonly approvalEvidence?: Readonly<HbsCommandApprovalEvidence>
  readonly authorizationExpiresAt?: string
  readonly authorizationExpiresAtUptimeMs?: number
  readonly issuedAt: string
}

function normalizeIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized
    && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : undefined
}

function preserveProviderToolCallIdentity(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function normalizedCommandForPlan(
  args: unknown,
  canonicalWorkdir: unknown,
  platform: NodeJS.Platform,
): HbsAuthorizedShellCommand | null {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (
    typeof canonicalWorkdir !== 'string'
    || !canonicalWorkdir
    || canonicalWorkdir.includes('\0')
    || !pathApi.isAbsolute(canonicalWorkdir)
  ) return null
  const normalized = normalizeShellCommandInput(args)
  if (normalized.status !== 'normalized') return null
  return Object.freeze({
    command: normalized.input.command,
    workdir: pathApi.normalize(canonicalWorkdir),
    ...(normalized.input.shell === undefined ? {} : { shell: normalized.input.shell }),
    ...(normalized.input.login === undefined ? {} : { login: normalized.input.login }),
    ...(normalized.input.timeout === undefined ? {} : { timeout: normalized.input.timeout }),
    ...(normalized.input.description === undefined
      ? {}
      : { description: normalized.input.description }),
    ...(normalized.input.run_in_background === undefined
      ? {}
      : { run_in_background: normalized.input.run_in_background }),
    ...(normalized.input.unified_exec === undefined
      ? {}
      : { unified_exec: normalized.input.unified_exec }),
  })
}

function issuePlan(input: Readonly<{
  kind: HbsAuthorizedCommandPlan['kind']
  permissionState: Readonly<HbsTurnPermissionState>
  providerToolCallIdentity: string
  capabilityId: string
  invocationDigest: `sha256:${string}`
  command: HbsAuthorizedShellCommand
  workdirInsideWorkspace: boolean
  effectiveProfileId: HbsPermissionProfileId
  effectivePermissionProfile: Readonly<HbsPermissionProfile>
  effectiveSandboxMode: CommandSandboxMode
  approvalRequestId?: string
  approvalEvidence?: Readonly<HbsCommandApprovalEvidence>
  authorizationExpiresAt?: string
  authorizationExpiresAtUptimeMs?: number
  now?: Date
}>): Readonly<HbsAuthorizedCommandPlan> {
  const planId = randomUUID()
  const semantic = Object.freeze({
    schemaVersion: 1 as const,
    planId,
    kind: input.kind,
    sessionId: input.permissionState.sessionId,
    turnId: input.permissionState.turnId,
    principalId: input.permissionState.principalId,
    providerToolCallIdentity: input.providerToolCallIdentity,
    capabilityId: input.capabilityId,
    invocationDigest: input.invocationDigest,
    permissionStateDigest: input.permissionState.stateDigest,
    environmentId: input.permissionState.environmentId,
    environmentProfileDigest: input.permissionState.environmentProfileDigest,
    command: input.command,
    canonicalWorkdir: input.command.workdir,
    workdirInsideWorkspace: input.workdirInsideWorkspace,
    effectiveProfileId: input.effectiveProfileId,
    effectivePermissionProfile: input.effectivePermissionProfile,
    effectiveSandboxMode: input.effectiveSandboxMode,
    ...(input.approvalRequestId ? { approvalRequestId: input.approvalRequestId } : {}),
    ...(input.approvalEvidence ? { approvalEvidence: input.approvalEvidence } : {}),
    ...(input.authorizationExpiresAt
      ? { authorizationExpiresAt: input.authorizationExpiresAt }
      : {}),
    ...(input.authorizationExpiresAtUptimeMs === undefined
      ? {}
      : { authorizationExpiresAtUptimeMs: input.authorizationExpiresAtUptimeMs }),
    issuedAt: (input.now ?? new Date()).toISOString(),
  })
  const authorizationDigest = `sha256:${createHash('sha256')
    .update(JSON.stringify(semantic), 'utf8')
    .digest('hex')}` as const
  const plan: HbsAuthorizedCommandPlan = Object.freeze({
    [authorizedCommandPlanBrand]: true as const,
    permissionState: input.permissionState,
    ...semantic,
    authorizationDigest,
  })
  issuedAuthorizedCommandPlans.add(plan)
  return plan
}

export function issueHbsBaselineAuthorizedCommandPlan(input: Readonly<{
  permissionState: unknown
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  workdirInsideWorkspace: boolean
  now?: Date
}>): Readonly<HbsAuthorizedCommandPlan> | null {
  if (
    !isIssuedHbsTurnPermissionState(input.permissionState)
    || input.permissionState.principalKind !== 'root-agent'
    || isIssuedHbsReviewerReadOnlyTurnPermissionState(input.permissionState)
  ) return null
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  const command = normalizedCommandForPlan(input.args, input.canonicalWorkdir, input.permissionState.platform)
  const normalized = normalizeShellCommandInput(input.args)
  if (
    providerToolCallIdentity === undefined
    || !capabilityId
    || !invocationDigest
    || !command
    || normalized.status !== 'normalized'
    || (
      normalized.input.sandbox_permissions === 'require_escalated'
      && input.permissionState.sandboxMode !== 'danger-full-access'
    )
  ) return null
  return issuePlan({
    kind: 'baseline',
    permissionState: input.permissionState,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    command,
    workdirInsideWorkspace: input.workdirInsideWorkspace,
    effectiveProfileId: activeHbsEnvironmentProfileId(
      input.permissionState.environment,
      input.permissionState.profileId,
    ),
    effectivePermissionProfile: input.permissionState.permissionProfile,
    effectiveSandboxMode: input.permissionState.sandboxMode,
    ...(input.now ? { now: input.now } : {}),
  })
}

/** Stable ExecPolicy Allow: bypasses the sandbox only for an explicit all-segment rule match. */
export function issueHbsExecPolicyAuthorizedCommandPlan(input: Readonly<{
  permissionState: unknown
  evaluation: unknown
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  workdirInsideWorkspace: boolean
  now?: Date
}>): Readonly<HbsAuthorizedCommandPlan> | null {
  if (
    !isIssuedHbsTurnPermissionState(input.permissionState)
    || input.permissionState.principalKind !== 'root-agent'
    || isIssuedHbsReviewerReadOnlyTurnPermissionState(input.permissionState)
  ) return null
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  const command = normalizedCommandForPlan(input.args, input.canonicalWorkdir, input.permissionState.platform)
  const normalized = normalizeShellCommandInput(input.args)
  const evaluation = input.evaluation as Readonly<HbsExecPolicyEvaluation>
  if (
    providerToolCallIdentity === undefined
    || !capabilityId
    || !invocationDigest
    || !command
    || normalized.status !== 'normalized'
    || !isIssuedHbsExecPolicyEvaluationForCommand(evaluation, command.command)
    || evaluation.decision !== 'allow'
    || evaluation.bypassSandbox !== true
  ) return null
  const preserveDeniedReads = hbsProfileHasDeniedReadRestrictions(
    input.permissionState.permissionProfile,
    input.permissionState.platform,
  )
  let effectiveProfileId: HbsPermissionProfileId
  let effectivePermissionProfile: Readonly<HbsPermissionProfile>
  let effectiveSandboxMode: CommandSandboxMode
  if (preserveDeniedReads) {
    effectiveProfileId = activeHbsEnvironmentProfileId(
      input.permissionState.environment,
      input.permissionState.profileId,
    )
    effectivePermissionProfile = input.permissionState.permissionProfile
    effectiveSandboxMode = input.permissionState.sandboxMode
  } else {
    const compilation = compileHbsPermissionProfileCatalog({
      catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
      policyCwd: input.permissionState.workspaceRoot,
      selectedProfileId: ':danger-full-access',
    })
    if (
      compilation.status !== 'compiled'
      || compilation.permissionProfile.type !== 'disabled'
    ) return null
    effectiveProfileId = ':danger-full-access'
    effectivePermissionProfile = compilation.permissionProfile
    effectiveSandboxMode = 'danger-full-access'
  }
  return issuePlan({
    kind: 'exec_policy',
    permissionState: input.permissionState,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    command,
    workdirInsideWorkspace: input.workdirInsideWorkspace,
    effectiveProfileId,
    effectivePermissionProfile,
    effectiveSandboxMode,
    ...(input.now ? { now: input.now } : {}),
  })
}

/** Main-private Reviewer command issuer. The independent read-only Turn is mandatory. */
export function issueHbsReviewerReadOnlyAuthorizedCommandPlan(input: Readonly<{
  permissionState: unknown
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  authorizationExpiresAt: unknown
  authorizationExpiresAtUptimeMs: unknown
  now?: Date
}>): Readonly<HbsAuthorizedCommandPlan> | null {
  if (
    !isIssuedHbsTurnPermissionState(input.permissionState)
    || !isIssuedHbsReviewerReadOnlyTurnPermissionState(input.permissionState)
  ) return null
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  const command = normalizedCommandForPlan(input.args, input.canonicalWorkdir, input.permissionState.platform)
  const normalized = normalizeShellCommandInput(input.args)
  const expiresAt = typeof input.authorizationExpiresAt === 'string'
    ? input.authorizationExpiresAt
    : ''
  const expiresAtUptimeMs = Number(input.authorizationExpiresAtUptimeMs)
  if (
    providerToolCallIdentity === undefined
    || !capabilityId
    || !invocationDigest
    || !command
    || normalized.status !== 'normalized'
    || normalized.input.sandbox_permissions !== undefined
    || normalized.input.justification !== undefined
    || command.workdir !== input.permissionState.workspaceRoot
    || !Number.isFinite(Date.parse(expiresAt))
    || !Number.isSafeInteger(expiresAtUptimeMs)
    || expiresAtUptimeMs <= 0
    || !isRuntimeCommandAuthorizationDeadlineCurrent({
      wallClockExpiresAtMs: Date.parse(expiresAt),
      uptimeExpiresAtMs: expiresAtUptimeMs,
      wallClockNowMs: (input.now ?? new Date()).getTime(),
      uptimeNowMs: readRuntimeCommandSystemUptimeMs(),
    })
  ) return null
  return issuePlan({
    kind: 'reviewer_read_only',
    permissionState: input.permissionState,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    command,
    workdirInsideWorkspace: true,
    effectiveProfileId: activeHbsEnvironmentProfileId(
      input.permissionState.environment,
      input.permissionState.profileId,
    ),
    effectivePermissionProfile: input.permissionState.permissionProfile,
    effectiveSandboxMode: 'read-only',
    authorizationExpiresAt: expiresAt,
    authorizationExpiresAtUptimeMs: expiresAtUptimeMs,
    ...(input.now ? { now: input.now } : {}),
  })
}

export function issueHbsEscalatedAuthorizedCommandPlan(input: Readonly<{
  permissionState: unknown
  approvalGrant: Readonly<HbsCommandApprovalGrant>
  providerToolCallIdentity: unknown
  capabilityId: unknown
  args: unknown
  canonicalWorkdir: unknown
  workdirInsideWorkspace: boolean
  now?: Date
  uptimeNowMs?: number
}>): Readonly<HbsAuthorizedCommandPlan> | null {
  if (!isIssuedHbsTurnPermissionState(input.permissionState)) return null
  const providerToolCallIdentity = preserveProviderToolCallIdentity(input.providerToolCallIdentity)
  const capabilityId = normalizeIdentity(input.capabilityId)
  const invocationDigest = capabilityId
    ? createHbsToolInvocationDigest(capabilityId, input.args)
    : null
  const command = normalizedCommandForPlan(input.args, input.canonicalWorkdir, input.permissionState.platform)
  const normalized = normalizeShellCommandInput(input.args)
  if (
    providerToolCallIdentity === undefined
    || !capabilityId
    || !invocationDigest
    || !command
    || normalized.status !== 'normalized'
    || normalized.input.sandbox_permissions !== 'require_escalated'
    || input.permissionState.approvalPolicy !== 'on-request'
    || input.permissionState.grantPolicy !== 'baseline-and-on-request'
    || input.permissionState.sandboxMode === 'danger-full-access'
  ) return null
  const preserveDeniedReads = hbsProfileHasDeniedReadRestrictions(
    input.permissionState.permissionProfile,
    input.permissionState.platform,
  )
  let effectiveProfileId: HbsPermissionProfileId
  let effectivePermissionProfile: Readonly<HbsPermissionProfile>
  let effectiveSandboxMode: CommandSandboxMode
  if (preserveDeniedReads) {
    effectiveProfileId = activeHbsEnvironmentProfileId(
      input.permissionState.environment,
      input.permissionState.profileId,
    )
    effectivePermissionProfile = input.permissionState.permissionProfile
    effectiveSandboxMode = input.permissionState.sandboxMode
  } else {
    const compilation = compileHbsPermissionProfileCatalog({
      catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
      policyCwd: input.permissionState.workspaceRoot,
      selectedProfileId: ':danger-full-access',
    })
    if (
      compilation.status !== 'compiled'
      || compilation.permissionProfile.type !== 'disabled'
    ) return null
    effectiveProfileId = ':danger-full-access'
    effectivePermissionProfile = compilation.permissionProfile
    effectiveSandboxMode = 'danger-full-access'
  }
  if (!consumeHbsCommandApprovalGrant({
      grant: input.approvalGrant,
      permissionState: input.permissionState,
      providerToolCallIdentity,
      capabilityId,
      args: input.args,
      canonicalWorkdir: command.workdir,
      ...(input.now ? { now: input.now } : {}),
      ...(input.uptimeNowMs === undefined ? {} : { uptimeNowMs: input.uptimeNowMs }),
    })) return null
  return issuePlan({
    kind: 'approved_escalation',
    permissionState: input.permissionState,
    providerToolCallIdentity,
    capabilityId,
    invocationDigest,
    command,
    workdirInsideWorkspace: input.workdirInsideWorkspace,
    effectiveProfileId,
    effectivePermissionProfile,
    effectiveSandboxMode,
    approvalRequestId: input.approvalGrant.requestId,
    approvalEvidence: input.approvalGrant.approvalEvidence,
    ...(input.now ? { now: input.now } : {}),
  })
}

export function consumeHbsAuthorizedCommandPlan(
  value: unknown,
  clocks: Readonly<{
    now?: Date
    uptimeNowMs?: number
  }> = {},
): value is Readonly<HbsAuthorizedCommandPlan> {
  if (
    !value
    || typeof value !== 'object'
    || !issuedAuthorizedCommandPlans.has(value)
    || consumedAuthorizedCommandPlans.has(value)
  ) return false
  const plan = value as HbsAuthorizedCommandPlan
  const hasWallClockDeadline = plan.authorizationExpiresAt !== undefined
  const hasUptimeDeadline = plan.authorizationExpiresAtUptimeMs !== undefined
  if (
    !isIssuedHbsTurnPermissionState(plan.permissionState)
    || (plan.kind === 'reviewer_read_only'
      ? !isIssuedHbsReviewerReadOnlyTurnPermissionState(plan.permissionState)
      : plan.permissionState.principalKind !== 'root-agent')
    || !revalidateHbsTurnPermissionStateFilesystem(plan.permissionState)
    || plan.sessionId !== plan.permissionState.sessionId
    || plan.turnId !== plan.permissionState.turnId
    || plan.principalId !== plan.permissionState.principalId
    || plan.permissionStateDigest !== plan.permissionState.stateDigest
    || plan.environmentId !== plan.permissionState.environmentId
    || plan.environmentProfileDigest !== plan.permissionState.environmentProfileDigest
    || plan.command.workdir !== plan.canonicalWorkdir
    || (plan.approvalRequestId !== undefined) !== (plan.approvalEvidence !== undefined)
    || (
      plan.approvalEvidence !== undefined
      && !isIssuedHbsCommandApprovalEvidence(plan.approvalEvidence)
    )
    || hasWallClockDeadline !== hasUptimeDeadline
    || (hasWallClockDeadline && !isRuntimeCommandAuthorizationDeadlineCurrent({
      wallClockExpiresAtMs: Date.parse(plan.authorizationExpiresAt!),
      uptimeExpiresAtMs: plan.authorizationExpiresAtUptimeMs,
      wallClockNowMs: (clocks.now ?? new Date()).getTime(),
      uptimeNowMs: clocks.uptimeNowMs ?? readRuntimeCommandSystemUptimeMs(),
    }))
  ) return false
  consumedAuthorizedCommandPlans.add(value)
  return true
}

export function isIssuedHbsAuthorizedCommandPlan(
  value: unknown,
): value is Readonly<HbsAuthorizedCommandPlan> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedAuthorizedCommandPlans.has(value as object)
}
