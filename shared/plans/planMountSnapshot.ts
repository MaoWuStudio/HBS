// SPDX-License-Identifier: MPL-2.0
import type { ObjectDomainCapabilityMount, ObjectDomainWriteBackAction } from '../permissions/objectDomainCapability'
import { ensurePlanDocumentBlockIdentities } from './planDocumentBlockIdentity'
import {
  createStaleWriteStateRecoveryPolicy,
  createToolPreconditionFailedRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '../runtime/recoveryPolicy'
import type {
  PlanAnnotation,
  PlanStepDto,
} from './planProtocol'
import type {
  PlanDocumentDto,
  PlanStepEditField,
  PlanUpdatePayload,
} from '../chat/workbenchProtocol'
import type { VerificationRef, WorkArtifactRef } from '../workspace/workContext'

export type PlanMountScopeKind =
  | 'full-plan'
  | 'subtree'
  | 'single-step'
  | 'parallel-related'
  | 'review'

export type PlanMountStepRetention =
  | 'detail'
  | 'checkpoint'
  | 'summary'

export type PlanMountWriteBackAction = Extract<
  ObjectDomainWriteBackAction,
  'status' | 'checkpoint' | 'annotation' | 'refs' | 'doc_patch' | 'task_block' | 'runtime_todo'
>

export interface PlanMountStepView {
  id: string
  path: string
  title: string
  status: PlanStepDto['status']
  retention: PlanMountStepRetention
  reason: string
  parentStepId?: string | null
  description?: string
  targetRefs?: WorkArtifactRef[]
  contextRefs?: WorkArtifactRef[]
  verificationRefs?: VerificationRef[]
  annotations?: PlanAnnotation[]
}

export interface PlanMountStepSummary {
  id: string
  path: string
  title: string
  status: PlanStepDto['status']
}

export interface PlanMountDependencySummary extends PlanMountStepSummary {
  dependedByStepIds: string[]
}

export interface PlanMountCheckpoint {
  stepId: string
  path: string
  title: string
  status: PlanStepDto['status']
  summary?: string
  verificationRefs?: VerificationRef[]
  annotationIds?: string[]
}

export interface PlanMountBlockView {
  id: string
  type: string
  depth: number
  text?: string
  parentBlockId?: string
  sourceStepIds?: string[]
}

export interface PlanMountTodoItem {
  id: string
  stepId: string
  title: string
  status: 'todo' | 'doing' | 'blocked'
  source: 'plan-step' | 'runtime'
}

export interface PlanMountSnapshot {
  mountId: string
  planId: string
  revisionId: string
  sessionId?: string
  rootBlockId?: string
  rootStepId?: string
  scopeKind: PlanMountScopeKind
  frozenAt: string
  planTitle?: string
  baseUpdatedAt?: string
  visibleSteps: PlanMountStepView[]
  visibleBlocks: PlanMountBlockView[]
  ancestorSummary: PlanMountStepSummary[]
  dependencySummary: PlanMountDependencySummary[]
  recentCheckpoints: PlanMountCheckpoint[]
  allowedWriteBacks: PlanMountWriteBackAction[]
  runtimeTodo: PlanMountTodoItem[]
}

export interface CreatePlanMountSnapshotInput {
  plan?: PlanUpdatePayload | null
  sessionId?: string | null
  rootStepId?: string | null
  rootBlockId?: string | null
  scopeKind?: PlanMountScopeKind | null
  revisionId?: string | null
  frozenAt?: string | Date | null
  allowedWriteBacks?: PlanMountWriteBackAction[] | null
  runtimeTodo?: PlanMountTodoItem[] | null
  maxVisibleBlocks?: number
  maxRecentCheckpoints?: number
}

export type PlanMountWriteBackGuardCode =
  | 'plan_mismatch'
  | 'stale_revision'
  | 'action_not_allowed'
  | 'step_required'
  | 'step_out_of_scope'
  | 'step_not_writable'
  | 'block_required'
  | 'block_out_of_scope'

export type PlanMountWriteBackGuardResult =
  | {
      ok: true
      action: PlanMountWriteBackAction
      step?: PlanMountStepView
      block?: PlanMountBlockView
    }
  | {
      ok: false
      code: PlanMountWriteBackGuardCode
      message: string
      recoveryPolicy?: RuntimeRecoveryPolicy
    }

export interface PlanMountWriteBackRequest {
  planId: string
  action: PlanMountWriteBackAction
  stepId?: string | null
  blockId?: string | null
  plan?: PlanUpdatePayload | null
  revisionId?: string | null
  requireDetailStep?: boolean
}

interface PlanDocumentBlockRecord {
  id?: string
  type?: string
  content?: unknown
  children?: unknown[]
  props?: Record<string, unknown>
}

type StepMaps = {
  stepsById: Map<string, PlanStepDto>
  childrenByParent: Map<string | undefined, PlanStepDto[]>
  numbering: Map<string, string>
}

function normalizeText(value: string | null | undefined): string {
  return (typeof value === 'string' ? value : '').trim()
}

function stableHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function isoString(value: string | Date | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString()
  }
  const normalized = normalizeText(value ?? undefined)
  if (normalized) {
    return normalized
  }
  return new Date().toISOString()
}

function getPlanId(plan: PlanUpdatePayload): string {
  return normalizeText(plan.metadata?.id) || 'untracked-plan'
}

function getPlanTitle(plan: PlanUpdatePayload): string | undefined {
  return normalizeText(plan.metadata?.title) || undefined
}

function getPlanUpdatedAt(plan: PlanUpdatePayload): string | undefined {
  return normalizeText(plan.metadata?.updatedAt) || plan.document?.updatedAt || undefined
}

export function getPlanMountRevisionId(plan: PlanUpdatePayload, revisionId?: string | null): string {
  const explicit = normalizeText(revisionId ?? undefined)
  if (explicit) {
    return explicit
  }
  const planId = getPlanId(plan)
  const updatedAt = getPlanUpdatedAt(plan)
  if (updatedAt) {
    return `${planId}@${updatedAt}`
  }
  return `${planId}@steps:${plan.steps.length}:${stableHash(JSON.stringify(plan.steps.map((step) => [
    step.id,
    step.index,
    step.status,
    step.title,
  ])))}`
}

function buildStepMaps(steps: readonly PlanStepDto[]): StepMaps {
  const stepsById = new Map<string, PlanStepDto>()
  const childrenByParent = new Map<string | undefined, PlanStepDto[]>()
  for (const step of steps) {
    const stepId = normalizeText(step.id)
    if (!stepId) {
      continue
    }
    stepsById.set(stepId, step)
    const parentId = normalizeText(step.parentStepId ?? undefined) || undefined
    const siblings = childrenByParent.get(parentId) ?? []
    siblings.push(step)
    childrenByParent.set(parentId, siblings)
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort((left, right) => left.index - right.index)
  }

  const numbering = new Map<string, string>()
  const visit = (parentId: string | undefined, prefix: string[]) => {
    const siblings = childrenByParent.get(parentId) ?? []
    siblings.forEach((step, index) => {
      const path = [...prefix, String(index + 1)]
      numbering.set(step.id, path.join('.'))
      visit(step.id, path)
    })
  }
  visit(undefined, [])

  return { stepsById, childrenByParent, numbering }
}

function isTerminalStep(step: PlanStepDto): boolean {
  return step.status === 'completed' || step.status === 'skipped'
}

function isActiveOrUnresolvedStep(step: PlanStepDto): boolean {
  return step.status === 'in_progress' || step.status === 'pending' || step.status === 'failed'
}

function collectAncestorIds(step: PlanStepDto | undefined, stepsById: Map<string, PlanStepDto>): string[] {
  const ids: string[] = []
  let cursor = step
  while (cursor?.parentStepId) {
    const parentId = normalizeText(cursor.parentStepId)
    if (!parentId) {
      break
    }
    ids.unshift(parentId)
    cursor = stepsById.get(parentId)
  }
  return ids
}

function collectSubtreeIds(stepId: string, childrenByParent: Map<string | undefined, PlanStepDto[]>): string[] {
  const ids = [stepId]
  for (const child of childrenByParent.get(stepId) ?? []) {
    ids.push(...collectSubtreeIds(child.id, childrenByParent))
  }
  return ids
}

function findFocusStep(
  steps: readonly PlanStepDto[],
  input: Pick<CreatePlanMountSnapshotInput, 'rootStepId'>,
): PlanStepDto | null {
  const explicitStepId = normalizeText(input.rootStepId ?? undefined)
  if (explicitStepId) {
    const explicit = steps.find((step) => step.id === explicitStepId)
    if (explicit) {
      return explicit
    }
  }

  const candidates = [...steps]
  return (
    candidates.find((step) => step.status === 'in_progress')
    ?? candidates.find((step) => step.status === 'pending')
    ?? candidates.find((step) => step.status === 'failed')
    ?? candidates[0]
    ?? null
  )
}

function defaultScopeKind(input: CreatePlanMountSnapshotInput, focusStep: PlanStepDto | null): PlanMountScopeKind {
  if (input.scopeKind) {
    return input.scopeKind
  }
  return 'full-plan'
}

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    const normalized = normalizeText(id)
    if (!normalized || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function selectVisibleStepIds(input: {
  steps: readonly PlanStepDto[]
  focusStep: PlanStepDto | null
  scopeKind: PlanMountScopeKind
  maps: StepMaps
}): string[] {
  const { steps, focusStep, scopeKind, maps } = input
  if (steps.length === 0) {
    return []
  }
  if (scopeKind === 'full-plan') {
    return steps.map((step) => step.id)
  }

  const focusIds = focusStep
    ? [
        ...collectAncestorIds(focusStep, maps.stepsById),
        ...(scopeKind === 'subtree' || scopeKind === 'parallel-related'
          ? collectSubtreeIds(focusStep.id, maps.childrenByParent)
          : [focusStep.id]),
      ]
    : []

  if (scopeKind === 'parallel-related') {
    const activeIds = steps
      .filter((step) => step.status === 'in_progress' || step.annotations?.some((annotation) => annotation.priority === 'important'))
      .map((step) => step.id)
    return uniqueIds([...focusIds, ...activeIds])
  }

  if (scopeKind === 'review') {
    return uniqueIds([
      ...focusIds,
      ...steps
        .filter((step) => isTerminalStep(step))
        .slice(0, 6)
        .map((step) => step.id),
    ])
  }

  return uniqueIds(focusIds)
}

function summarizeStep(step: PlanStepDto, numbering: Map<string, string>): PlanMountStepSummary {
  return {
    id: step.id,
    path: numbering.get(step.id) ?? String(step.index + 1),
    title: step.title,
    status: step.status,
  }
}

function shouldKeepStepDetail(input: {
  step: PlanStepDto
  focusStepId?: string
  scopeKind: PlanMountScopeKind
}): boolean {
  if (input.step.id === input.focusStepId) {
    return true
  }
  if (input.scopeKind === 'full-plan' || input.scopeKind === 'parallel-related') {
    return isActiveOrUnresolvedStep(input.step)
  }
  if (input.scopeKind === 'subtree') {
    return !isTerminalStep(input.step)
  }
  return false
}

function buildStepView(input: {
  step: PlanStepDto
  maps: StepMaps
  focusStepId?: string
  scopeKind: PlanMountScopeKind
}): PlanMountStepView {
  const { step } = input
  const detail = shouldKeepStepDetail(input)
  const retention: PlanMountStepRetention = detail
    ? 'detail'
    : isTerminalStep(step)
      ? 'checkpoint'
      : 'summary'

  return {
    id: step.id,
    path: input.maps.numbering.get(step.id) ?? String(step.index + 1),
    title: step.title,
    status: step.status,
    retention,
    reason: retention === 'detail'
      ? 'focused, active, or unresolved step keeps detail in this mount'
      : retention === 'checkpoint'
        ? 'terminal step keeps checkpoint and verification refs only'
        : 'out-of-focus step is summarized to avoid scope drift',
    ...(step.parentStepId !== undefined ? { parentStepId: step.parentStepId } : {}),
    ...(detail && step.description ? { description: step.description } : {}),
    ...(detail && step.targetRefs?.length ? { targetRefs: step.targetRefs } : {}),
    ...(detail && step.contextRefs?.length ? { contextRefs: step.contextRefs } : {}),
    ...((detail || retention === 'checkpoint') && step.verificationRefs?.length ? { verificationRefs: step.verificationRefs } : {}),
    ...((detail || retention === 'checkpoint') && step.annotations?.length ? { annotations: step.annotations } : {}),
  }
}

function buildDependencySummary(input: {
  visibleSteps: readonly PlanStepDto[]
  maps: StepMaps
}): PlanMountDependencySummary[] {
  const dependedBy = new Map<string, string[]>()
  for (const step of input.visibleSteps) {
    for (const dependencyId of step.dependencies ?? []) {
      const ids = dependedBy.get(dependencyId) ?? []
      ids.push(step.id)
      dependedBy.set(dependencyId, ids)
    }
  }

  return [...dependedBy.entries()]
    .flatMap(([dependencyId, dependedByStepIds]) => {
      const dependency = input.maps.stepsById.get(dependencyId)
      if (!dependency) {
        return []
      }
      return [{
        ...summarizeStep(dependency, input.maps.numbering),
        dependedByStepIds: uniqueIds(dependedByStepIds),
      }]
    })
}

function buildRecentCheckpoints(input: {
  visibleSteps: readonly PlanStepDto[]
  maps: StepMaps
  maxRecentCheckpoints: number
}): PlanMountCheckpoint[] {
  return input.visibleSteps
    .filter((step) => isTerminalStep(step) || step.annotations?.some((annotation) => annotation.priority === 'important' || annotation.priority === 'notice'))
    .slice(-input.maxRecentCheckpoints)
    .map((step) => ({
      stepId: step.id,
      path: input.maps.numbering.get(step.id) ?? String(step.index + 1),
      title: step.title,
      status: step.status,
      ...(step.notes ? { summary: step.notes } : {}),
      ...(step.verificationRefs?.length ? { verificationRefs: step.verificationRefs } : {}),
      ...(step.annotations?.length ? { annotationIds: step.annotations.map((annotation) => annotation.id) } : {}),
    }))
}

function readBlockTextContent(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return normalizeText(content) || undefined
  }
  if (!Array.isArray(content)) {
    return undefined
  }
  const text = content
    .map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return ''
      }
      const candidate = item as Record<string, unknown>
      return typeof candidate.text === 'string' ? candidate.text : ''
    })
    .join('')
  return normalizeText(text) || undefined
}

function readBlockSourceStepIds(block: PlanDocumentBlockRecord): string[] | undefined {
  const raw = block.props?.sourceStepId ?? block.props?.sourceStepIds ?? block.props?.stepId
  if (typeof raw === 'string') {
    return [raw]
  }
  if (Array.isArray(raw)) {
    const ids = raw.filter((item): item is string => typeof item === 'string')
    return ids.length ? ids : undefined
  }
  return undefined
}

function collectDocumentBlocks(input: {
  document?: PlanDocumentDto
  planId?: string
  rootBlockId?: string
  maxVisibleBlocks: number
}): PlanMountBlockView[] {
  const blocks = ensurePlanDocumentBlockIdentities({
    planId: input.planId,
    blocks: input.document?.blocks ?? [],
  }).blocks
  const rootBlockId = normalizeText(input.rootBlockId)
  const collected: PlanMountBlockView[] = []

  const visit = (block: unknown, depth: number, parentBlockId: string | undefined, withinRoot: boolean): boolean => {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      return false
    }
    const record = block as PlanDocumentBlockRecord
    const blockId = normalizeText(record.id)
    const isRoot = Boolean(rootBlockId && blockId === rootBlockId)
    const include = !rootBlockId || withinRoot || isRoot

    if (include && blockId && collected.length < input.maxVisibleBlocks) {
      collected.push({
        id: blockId,
        type: normalizeText(record.type) || 'paragraph',
        depth,
        ...(readBlockTextContent(record.content) ? { text: readBlockTextContent(record.content) } : {}),
        ...(parentBlockId ? { parentBlockId } : {}),
        ...(readBlockSourceStepIds(record)?.length ? { sourceStepIds: readBlockSourceStepIds(record) } : {}),
      })
    }

    let foundRoot = isRoot
    for (const child of record.children ?? []) {
      foundRoot = visit(child, depth + 1, blockId || parentBlockId, include) || foundRoot
    }
    return foundRoot
  }

  for (const block of blocks) {
    const foundRoot = visit(block, 0, undefined, false)
    if (rootBlockId && foundRoot) {
      break
    }
  }

  return collected
}

function defaultAllowedWriteBacks(scopeKind: PlanMountScopeKind): PlanMountWriteBackAction[] {
  switch (scopeKind) {
    case 'review':
      return ['annotation', 'checkpoint', 'refs']
    case 'parallel-related':
      return ['annotation', 'refs', 'checkpoint', 'runtime_todo']
    case 'full-plan':
      return ['status', 'checkpoint', 'annotation', 'refs', 'task_block', 'runtime_todo']
    default:
      return ['status', 'checkpoint', 'annotation', 'refs', 'runtime_todo']
  }
}

function buildRuntimeTodo(visibleSteps: readonly PlanMountStepView[]): PlanMountTodoItem[] {
  return visibleSteps
    .filter((step) => step.retention === 'detail' && (step.status === 'pending' || step.status === 'in_progress' || step.status === 'failed'))
    .map((step) => ({
      id: `todo:${step.id}`,
      stepId: step.id,
      title: step.title,
      status: step.status === 'in_progress' ? 'doing' : step.status === 'failed' ? 'blocked' : 'todo',
      source: 'plan-step',
    }))
}

export function planStepEditFieldToMountWriteBackAction(field: PlanStepEditField): PlanMountWriteBackAction {
  switch (field) {
    case 'status':
      return 'status'
    case 'annotation_add':
    case 'annotation_edit':
    case 'annotation_delete':
      return 'annotation'
    case 'targetRefs':
    case 'contextRefs':
    case 'verificationRefs':
    case 'dependencies':
    case 'affectedFiles':
      return 'refs'
    case 'notes':
    case 'acceptanceCriteria':
      return 'checkpoint'
    case 'title':
    case 'description':
    case 'priority':
      return 'task_block'
  }
}

export function createPlanMountSnapshot(input: CreatePlanMountSnapshotInput): PlanMountSnapshot | null {
  const plan = input.plan
  if (!plan) {
    return null
  }

  const maps = buildStepMaps(plan.steps)
  const focusStep = findFocusStep(plan.steps, input)
  const scopeKind = defaultScopeKind(input, focusStep)
  const visibleStepIds = selectVisibleStepIds({
    steps: plan.steps,
    focusStep,
    scopeKind,
    maps,
  })
  const visibleStepRecords = visibleStepIds
    .map((stepId) => maps.stepsById.get(stepId))
    .filter((step): step is PlanStepDto => Boolean(step))
  const focusStepId = focusStep?.id
  const visibleSteps = visibleStepRecords.map((step) => buildStepView({
    step,
    maps,
    focusStepId,
    scopeKind,
  }))
  const frozenAt = isoString(input.frozenAt)
  const planId = getPlanId(plan)
  const revisionId = getPlanMountRevisionId(plan, input.revisionId)

  return {
    mountId: `plan-mount:${planId}:${stableHash(`${revisionId}:${input.sessionId ?? ''}:${focusStepId ?? ''}:${scopeKind}`)}`,
    planId,
    revisionId,
    ...(normalizeText(input.sessionId ?? undefined) ? { sessionId: normalizeText(input.sessionId ?? undefined) } : {}),
    ...(normalizeText(input.rootBlockId ?? undefined) ? { rootBlockId: normalizeText(input.rootBlockId ?? undefined) } : {}),
    ...(focusStepId ? { rootStepId: focusStepId } : {}),
    scopeKind,
    frozenAt,
    ...(getPlanTitle(plan) ? { planTitle: getPlanTitle(plan) } : {}),
    ...(getPlanUpdatedAt(plan) ? { baseUpdatedAt: getPlanUpdatedAt(plan) } : {}),
    visibleSteps,
    visibleBlocks: collectDocumentBlocks({
      document: plan.document,
      planId,
      rootBlockId: normalizeText(input.rootBlockId ?? undefined) || undefined,
      maxVisibleBlocks: input.maxVisibleBlocks ?? 24,
    }),
    ancestorSummary: focusStep
      ? collectAncestorIds(focusStep, maps.stepsById)
          .map((stepId) => maps.stepsById.get(stepId))
          .filter((step): step is PlanStepDto => Boolean(step))
          .map((step) => summarizeStep(step, maps.numbering))
      : [],
    dependencySummary: buildDependencySummary({ visibleSteps: visibleStepRecords, maps }),
    recentCheckpoints: buildRecentCheckpoints({
      visibleSteps: visibleStepRecords,
      maps,
      maxRecentCheckpoints: input.maxRecentCheckpoints ?? 6,
    }),
    allowedWriteBacks: uniqueIds(input.allowedWriteBacks?.length ? input.allowedWriteBacks : defaultAllowedWriteBacks(scopeKind)) as PlanMountWriteBackAction[],
    runtimeTodo: input.runtimeTodo?.length ? input.runtimeTodo : buildRuntimeTodo(visibleSteps),
  }
}

export function isPlanMountSnapshotStale(input: {
  snapshot: Pick<PlanMountSnapshot, 'planId' | 'revisionId'>
  plan?: PlanUpdatePayload | null
  revisionId?: string | null
}): boolean {
  if (!input.plan) {
    return true
  }
  if (input.snapshot.planId !== getPlanId(input.plan)) {
    return true
  }
  return input.snapshot.revisionId !== getPlanMountRevisionId(input.plan, input.revisionId)
}

export function guardPlanMountWriteBack(
  snapshot: PlanMountSnapshot,
  request: PlanMountWriteBackRequest,
): PlanMountWriteBackGuardResult {
  if (snapshot.planId !== request.planId) {
    return {
      ok: false,
      code: 'plan_mismatch',
      message: 'Plan mount belongs to a different plan.',
      recoveryPolicy: createStaleWriteStateRecoveryPolicy({
        target: request.planId,
        operation: 'plan_apply_patch',
        reason: 'Plan mount belongs to a different plan.',
        expectedRevision: snapshot.revisionId,
        currentRevision: request.revisionId ?? undefined,
        details: {
          snapshotPlanId: snapshot.planId,
          requestPlanId: request.planId,
        },
      }),
    }
  }

  if (request.plan && isPlanMountSnapshotStale({
    snapshot,
    plan: request.plan,
    revisionId: request.revisionId,
  })) {
    return {
      ok: false,
      code: 'stale_revision',
      message: 'Plan was updated after this mount was created.',
      recoveryPolicy: createStaleWriteStateRecoveryPolicy({
        target: request.planId,
        operation: 'plan_apply_patch',
        reason: 'Plan was updated after this mount was created.',
        expectedRevision: snapshot.revisionId,
        currentRevision: getPlanMountRevisionId(request.plan, request.revisionId),
        suggestedTool: {
          toolName: 'read_plan',
          args: { planId: request.planId },
        },
      }),
    }
  }

  if (!snapshot.allowedWriteBacks.includes(request.action)) {
    return {
      ok: false,
      code: 'action_not_allowed',
      message: `Plan mount does not allow ${request.action} writeback.`,
      recoveryPolicy: createToolPreconditionFailedRecoveryPolicy({
        toolName: 'plan_apply_patch',
        code: 'plan_mount_action_not_allowed',
        reason: `Plan mount does not allow ${request.action} writeback.`,
        suggestions: snapshot.allowedWriteBacks,
        details: {
          action: request.action,
          allowedWriteBacks: snapshot.allowedWriteBacks,
        },
      }),
    }
  }

  const normalizedStepId = normalizeText(request.stepId ?? undefined)
  const normalizedBlockId = normalizeText(request.blockId ?? undefined)
  const needsStep = request.action === 'status'
    || request.action === 'checkpoint'
    || request.action === 'annotation'
    || request.action === 'refs'
    || request.action === 'runtime_todo'
  const needsBlock = request.action === 'doc_patch'

  const step = normalizedStepId
    ? snapshot.visibleSteps.find((candidate) => candidate.id === normalizedStepId)
    : undefined
  if (needsStep && !normalizedStepId) {
    return {
      ok: false,
      code: 'step_required',
      message: `${request.action} writeback requires a stepId in this mount.`,
      recoveryPolicy: createToolPreconditionFailedRecoveryPolicy({
        toolName: 'plan_apply_patch',
        code: 'plan_mount_step_required',
        reason: `${request.action} writeback requires a stepId in this mount.`,
        suggestedArgs: { stepId: '<visible step id from read_plan/list_plans>' },
      }),
    }
  }
  if (normalizedStepId && !step) {
    return {
      ok: false,
      code: 'step_out_of_scope',
      message: `Step ${normalizedStepId} is outside this Plan mount scope.`,
      recoveryPolicy: createToolPreconditionFailedRecoveryPolicy({
        toolName: 'plan_apply_patch',
        code: 'plan_mount_step_out_of_scope',
        reason: `Step ${normalizedStepId} is outside this Plan mount scope.`,
        details: {
          stepId: normalizedStepId,
          visibleStepIds: snapshot.visibleSteps.map((candidate) => candidate.id),
        },
      }),
    }
  }
  if (
    step
    && (request.requireDetailStep || request.action === 'status')
    && step.retention !== 'detail'
  ) {
    return {
      ok: false,
      code: 'step_not_writable',
      message: `Step ${step.id} is mounted as ${step.retention}, not writable detail.`,
      recoveryPolicy: createToolPreconditionFailedRecoveryPolicy({
        toolName: 'plan_apply_patch',
        code: 'plan_mount_step_not_writable',
        reason: `Step ${step.id} is mounted as ${step.retention}, not writable detail.`,
        details: {
          stepId: step.id,
          retention: step.retention,
        },
      }),
    }
  }

  const block = normalizedBlockId
    ? snapshot.visibleBlocks.find((candidate) => candidate.id === normalizedBlockId)
    : undefined
  if (needsBlock && !normalizedBlockId) {
    return {
      ok: false,
      code: 'block_required',
      message: `${request.action} writeback requires a blockId in this mount.`,
      recoveryPolicy: createToolPreconditionFailedRecoveryPolicy({
        toolName: 'plan_apply_patch',
        code: 'plan_mount_block_required',
        reason: `${request.action} writeback requires a blockId in this mount.`,
        suggestedArgs: { blockId: '<visible block id from read_plan/list_plans>' },
      }),
    }
  }
  if (normalizedBlockId && !block) {
    return {
      ok: false,
      code: 'block_out_of_scope',
      message: `Block ${normalizedBlockId} is outside this Plan mount scope.`,
      recoveryPolicy: createToolPreconditionFailedRecoveryPolicy({
        toolName: 'plan_apply_patch',
        code: 'plan_mount_block_out_of_scope',
        reason: `Block ${normalizedBlockId} is outside this Plan mount scope.`,
        details: {
          blockId: normalizedBlockId,
          visibleBlockIds: snapshot.visibleBlocks.map((candidate) => candidate.id),
        },
      }),
    }
  }

  return {
    ok: true,
    action: request.action,
    ...(step ? { step } : {}),
    ...(block ? { block } : {}),
  }
}

export function createPlanObjectDomainCapabilityMount(input: {
  snapshot: PlanMountSnapshot
  intent?: string
  instructionSetRef?: string
  toolNames?: string[]
  lifecycle?: ObjectDomainCapabilityMount<PlanMountSnapshot>['lifecycle']
  expiresAt?: string
}): ObjectDomainCapabilityMount<PlanMountSnapshot> {
  return {
    mountId: input.snapshot.mountId,
    domain: 'plan',
    intent: input.intent ?? 'plan.mount',
    scope: {
      ...(input.snapshot.sessionId ? { sessionId: input.snapshot.sessionId } : {}),
      objectId: input.snapshot.planId,
      rootObjectId: input.snapshot.planId,
      ...(input.snapshot.rootBlockId ? { rootBlockId: input.snapshot.rootBlockId } : {}),
      ...(input.snapshot.rootStepId ? { rootStepId: input.snapshot.rootStepId } : {}),
      baseRevisionId: input.snapshot.revisionId,
      scopeKind: input.snapshot.scopeKind === 'full-plan'
        ? 'full'
        : input.snapshot.scopeKind === 'single-step'
          ? 'single-object'
          : input.snapshot.scopeKind,
    },
    instructionSetRef: input.instructionSetRef ?? 'plan.object-domain.v1',
    toolNames: input.toolNames ?? ['plan.read', 'plan.apply_patch'],
    allowedWriteBacks: input.snapshot.allowedWriteBacks,
    lifecycle: input.lifecycle ?? 'run',
    createdAt: input.snapshot.frozenAt,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    snapshot: input.snapshot,
  }
}
