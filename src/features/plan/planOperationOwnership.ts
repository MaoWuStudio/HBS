// SPDX-License-Identifier: MPL-2.0
import type { Workspace } from '@/app/workbenchStoreTypes'
import {
  resolveBoundWorkspaceFromMetadata,
  resolveWorkspaceProjectPath,
} from '@/features/workspace/workspaceDisplayNames'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type {
  Plan,
  PlanOperationKind,
  PlanOperationOwner,
  PlanSummaryDto,
} from '@shared/chat/workbenchProtocol'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'

export interface PlanOperationStateSnapshot {
  currentSessionId: string | null
  sessions: SessionInfo[]
  currentWorkspace: Workspace | null
  workspaces: Workspace[]
  currentPlan: Plan | null
  planWorksurfacePlan: Plan | null
  planList: PlanSummaryDto[]
}

export type PlanOperationResponseDisposition = 'active' | 'inactive-session' | 'stale'

let nextPlanOperationGeneration = 0
export const PLAN_OPERATION_OWNER_TARGET_LIMIT = 256
const latestPlanOperationByTarget = new BoundedLruMap<string, string>(
  PLAN_OPERATION_OWNER_TARGET_LIMIT,
)

function normalizeOptionalString(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function normalizePlanOperationProjectPath(value: string | null | undefined): string {
  const normalized = normalizeOptionalString(value)
  return normalized
    ? normalized.replace(/\\/g, '/').replace(/\/+$/g, '').toLowerCase()
    : ''
}

function ownerTargetKey(owner: Pick<PlanOperationOwner, 'sessionId' | 'projectPath'>): string {
  return `${normalizeOptionalString(owner.sessionId) ?? ''}\0${normalizePlanOperationProjectPath(owner.projectPath)}`
}

function readWorkContextRoot(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  for (const candidate of [record.workspaceBinding, record.projectRef]) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const rootPath = normalizeOptionalString((candidate as Record<string, unknown>).rootPath as string | null)
    if (rootPath) return rootPath
  }
  return null
}

export function resolvePlanSessionProjectPath(
  state: Pick<PlanOperationStateSnapshot, 'currentSessionId' | 'sessions' | 'currentWorkspace' | 'workspaces'>,
  sessionId: string,
): string | null {
  const session = state.sessions.find((candidate) => candidate.id === sessionId) ?? null
  if (!session) return null

  const metadata = session.metadata && typeof session.metadata === 'object'
    ? session.metadata as Record<string, unknown>
    : null
  const workContextRoot = readWorkContextRoot(session.workContext)
    ?? readWorkContextRoot(metadata?.workContext)
  if (workContextRoot) return workContextRoot

  const boundWorkspace = resolveBoundWorkspaceFromMetadata(metadata, state.workspaces)
  const boundProjectPath = resolveWorkspaceProjectPath(boundWorkspace, state.workspaces)
  if (boundProjectPath) return boundProjectPath

  return state.currentSessionId === sessionId
    ? resolveWorkspaceProjectPath(state.currentWorkspace, state.workspaces)
    : null
}

export function resolveCurrentPlanProjectPath(
  state: Pick<PlanOperationStateSnapshot, 'currentWorkspace' | 'workspaces'>,
): string | null {
  return resolveWorkspaceProjectPath(state.currentWorkspace, state.workspaces)
}

function resolveTargetPlan(
  state: Pick<PlanOperationStateSnapshot, 'currentPlan' | 'planWorksurfacePlan' | 'planList'>,
  planId: string | null,
): Pick<Plan, 'sessionId' | 'projectPath'> | PlanSummaryDto | null {
  if (!planId) return null
  if (state.currentPlan?.id === planId) return state.currentPlan
  if (state.planWorksurfacePlan?.id === planId) return state.planWorksurfacePlan
  return state.planList.find((candidate) => candidate.id === planId) ?? null
}

export function beginPlanOperation(
  state: PlanOperationStateSnapshot,
  input: Readonly<{
    kind: PlanOperationKind
    planId?: string | null
    sessionId?: string | null
    projectPath?: string | null
    inferCurrentSession?: boolean
  }>,
): PlanOperationOwner {
  const targetPlan = resolveTargetPlan(state, normalizeOptionalString(input.planId))
  const sessionId = normalizeOptionalString(input.sessionId)
    ?? normalizeOptionalString(targetPlan?.sessionId)
    ?? (input.inferCurrentSession ? normalizeOptionalString(state.currentSessionId) : null)
  const hasExplicitProjectPath = Object.prototype.hasOwnProperty.call(input, 'projectPath')
  const projectPath = hasExplicitProjectPath
    ? normalizeOptionalString(input.projectPath)
    : normalizeOptionalString(targetPlan?.projectPath)
      ?? (sessionId ? resolvePlanSessionProjectPath(state, sessionId) : null)
      ?? resolveCurrentPlanProjectPath(state)

  nextPlanOperationGeneration += 1
  const generation = nextPlanOperationGeneration
  const operationId = `plan-${input.kind}-${generation.toString(36)}`
  const owner: PlanOperationOwner = Object.freeze({
    sessionId,
    projectPath,
    operationId,
    generation,
    kind: input.kind,
  })
  latestPlanOperationByTarget.set(ownerTargetKey(owner), operationId)
  return owner
}

export function isPlanOperationOwner(value: unknown): value is PlanOperationOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<PlanOperationOwner>
  return (candidate.sessionId === null || typeof candidate.sessionId === 'string')
    && (candidate.projectPath === null || typeof candidate.projectPath === 'string')
    && typeof candidate.operationId === 'string'
    && candidate.operationId.trim().length > 0
    && Number.isSafeInteger(candidate.generation)
    && (candidate.generation ?? 0) > 0
    && (
      candidate.kind === 'create'
      || candidate.kind === 'list'
      || candidate.kind === 'focus'
      || candidate.kind === 'manage'
      || candidate.kind === 'step'
      || candidate.kind === 'reorder'
      || candidate.kind === 'approval'
    )
}

export function isLatestPlanOperationOwner(owner: PlanOperationOwner): boolean {
  return latestPlanOperationByTarget.get(ownerTargetKey(owner)) === owner.operationId
}

function sameProjectPath(left: string | null | undefined, right: string | null | undefined): boolean {
  return normalizePlanOperationProjectPath(left) === normalizePlanOperationProjectPath(right)
}

export function classifyPlanOperationResponse(
  owner: PlanOperationOwner,
  state: Pick<
    PlanOperationStateSnapshot,
    'currentSessionId' | 'sessions' | 'currentWorkspace' | 'workspaces'
  >,
): PlanOperationResponseDisposition {
  if (!isPlanOperationOwner(owner) || !isLatestPlanOperationOwner(owner)) return 'stale'

  if (owner.sessionId) {
    const targetSession = state.sessions.find((session) => session.id === owner.sessionId)
    if (!targetSession) return 'stale'
    const targetProjectPath = resolvePlanSessionProjectPath(state, owner.sessionId)
    if (!sameProjectPath(owner.projectPath, targetProjectPath)) return 'stale'
    return state.currentSessionId === owner.sessionId ? 'active' : 'inactive-session'
  }

  return sameProjectPath(owner.projectPath, resolveCurrentPlanProjectPath(state))
    ? 'active'
    : 'stale'
}

export function doesPlanOwnerMatchSession(
  owner: Pick<PlanOperationOwner, 'sessionId' | 'projectPath'>,
  state: Pick<
    PlanOperationStateSnapshot,
    'currentSessionId' | 'sessions' | 'currentWorkspace' | 'workspaces'
  >,
): boolean {
  if (!owner.sessionId) {
    return sameProjectPath(owner.projectPath, resolveCurrentPlanProjectPath(state))
  }
  return state.sessions.some((session) => session.id === owner.sessionId)
    && sameProjectPath(owner.projectPath, resolvePlanSessionProjectPath(state, owner.sessionId))
}

export function resetPlanOperationOwnershipForTest(): void {
  nextPlanOperationGeneration = 0
  latestPlanOperationByTarget.clear()
}
