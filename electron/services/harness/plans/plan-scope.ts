// SPDX-License-Identifier: MPL-2.0
import { createPlanMountSnapshot, type PlanMountScopeKind } from '@shared/plans/planMountSnapshot'
import type {
  PlanAnnotation,
  PlanStep,
  PlanStepDto,
} from '@shared/plans/planProtocol'
import type {
  Plan,
  PlanMetadataDto,
  PlanUpdatePayload,
} from '@shared/chat/workbenchProtocol'
import type {
  PlanScopeDescriptor,
  PlanScopeEntry,
  PlanScopeScenario,
} from '@shared/plans/planScope'

type PlanLike = Plan | PlanUpdatePayload
type PlanStepLike = PlanStep | PlanStepDto

function getPlanSteps(plan: PlanLike | null | undefined): PlanStepLike[] {
  return plan?.steps ?? []
}

function getPlanCreatedAt(plan: PlanLike | null | undefined): number | null {
  if (!plan) return null
  if ('metadata' in plan) {
    const value = typeof plan.metadata?.createdAt === 'string' ? Date.parse(plan.metadata.createdAt) : NaN
    return Number.isFinite(value) ? value : null
  }
  return 'createdAt' in plan && typeof plan.createdAt === 'number' ? plan.createdAt : null
}

function normalizePlanDate(value: number | undefined): string {
  return new Date(typeof value === 'number' && Number.isFinite(value) ? value : Date.now()).toISOString()
}

function normalizePlanMetadataSource(value: string | undefined): PlanMetadataDto['source'] {
  return value === 'user_created' || value === 'template' ? value : 'ai_generated'
}

function toPlanUpdatePayload(plan: PlanLike): PlanUpdatePayload {
  if (!('id' in plan)) {
    return plan
  }

  return {
    metadata: {
      id: plan.id,
      title: plan.title,
      createdAt: normalizePlanDate(plan.createdAt),
      updatedAt: normalizePlanDate(plan.updatedAt),
      scope: plan.scope === 'session' ? 'session' : 'global',
      status: plan.status,
      source: normalizePlanMetadataSource(plan.source),
      ...(plan.sessionId ? { sessionId: plan.sessionId } : {}),
      ...(plan.projectPath ? { projectPath: plan.projectPath } : {}),
      ...(plan.projectRef ? { projectRef: plan.projectRef } : {}),
      ...(plan.runPosture ? { runPosture: plan.runPosture } : {}),
      ...(plan.workContext ? { workContext: plan.workContext } : {}),
      ...(plan.persistence ? { persistence: plan.persistence } : {}),
      ...(plan.ownerRef ? { ownerRef: plan.ownerRef } : {}),
      ...(plan.targetRefs?.length ? { targetRefs: plan.targetRefs } : {}),
      ...(plan.contextRefs?.length ? { contextRefs: plan.contextRefs } : {}),
      ...(plan.verificationRefs?.length ? { verificationRefs: plan.verificationRefs } : {}),
      ...(plan.writeBackCandidates?.length ? { writeBackCandidates: plan.writeBackCandidates } : {}),
    },
    steps: plan.steps,
    ...(plan.context ? { context: plan.context } : {}),
    ...(plan.successCriteria?.length ? { successCriteria: plan.successCriteria } : {}),
    ...(plan.document ? { document: plan.document } : {}),
  }
}

function buildStepMaps(steps: PlanStepLike[]) {
  const stepsById = new Map<string, PlanStepLike>()
  const childrenByParent = new Map<string | undefined, PlanStepLike[]>()
  for (const step of steps) {
    stepsById.set(step.id, step)
    const parentId = step.parentStepId ?? undefined
    const siblings = childrenByParent.get(parentId) ?? []
    siblings.push(step)
    childrenByParent.set(parentId, siblings)
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort((left, right) => left.index - right.index)
  }
  return { stepsById, childrenByParent }
}

function buildNumberingMap(childrenByParent: Map<string | undefined, PlanStepLike[]>) {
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
  return numbering
}

function collectAncestorIds(step: PlanStepLike | undefined, stepsById: Map<string, PlanStepLike>) {
  const ids: string[] = []
  let cursor = step
  while (cursor?.parentStepId) {
    ids.unshift(cursor.parentStepId)
    cursor = stepsById.get(cursor.parentStepId)
  }
  return ids
}

function findFocusStep(steps: PlanStepLike[], focusStepId?: string) {
  if (focusStepId) {
    const matched = steps.find((step) => step.id === focusStepId)
    if (matched) return matched
  }
  return (
    steps.find((step) => step.status === 'in_progress')
    ?? steps.find((step) => step.status === 'pending')
    ?? steps[0]
    ?? null
  )
}

function getBlockedDependencyCount(step: PlanStepLike, stepsById: Map<string, PlanStepLike>) {
  return (step.dependencies ?? []).filter((dependencyId) => {
    const dependency = stepsById.get(dependencyId)
    return dependency && dependency.status !== 'completed'
  }).length
}

function hasImportantAnnotation(step: PlanStepLike) {
  return (step.annotations ?? []).some((annotation: PlanAnnotation) => annotation.priority === 'important')
}

function uniqueEntries(ids: string[], stepsById: Map<string, PlanStepLike>, numbering: Map<string, string>): PlanScopeEntry[] {
  const seen = new Set<string>()
  const entries: PlanScopeEntry[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const step = stepsById.get(id)
    const path = numbering.get(id)
    if (!step || !path) continue
    entries.push({
      id,
      path,
      title: step.title,
    })
  }
  return entries
}

function summarizeRange(entries: PlanScopeEntry[]) {
  if (entries.length === 0) return '无'
  const core = entries.slice(0, 4).map((entry) => entry.path)
  return entries.length > 4 ? `${core.join(' + ')} +${entries.length - 4}` : core.join(' + ')
}

function toPlanMountScopeKind(scenario: PlanScopeScenario): PlanMountScopeKind {
  switch (scenario) {
    case 'parallel_related':
      return 'parallel-related'
    case 'long_running':
      return 'subtree'
    case 'single_focus':
      return 'single-step'
  }
}

function buildSingleFocusEntries(
  focusStep: PlanStepLike,
  stepsById: Map<string, PlanStepLike>,
  childrenByParent: Map<string | undefined, PlanStepLike[]>,
) {
  const ids = [
    ...collectAncestorIds(focusStep, stepsById),
    focusStep.id,
  ]
  const siblings = (childrenByParent.get(focusStep.parentStepId ?? undefined) ?? [])
    .slice(0, 4)
    .map((step) => step.id)
  ids.push(...siblings)
  const rootSiblings = childrenByParent.get(undefined) ?? []
  const nextRoot = rootSiblings.find((step) => step.index > focusStep.index && !focusStep.parentStepId)
  if (nextRoot) {
    ids.push(nextRoot.id)
  }
  return ids
}

function buildParallelEntries(steps: PlanStepLike[], stepsById: Map<string, PlanStepLike>) {
  const activeSteps = steps.filter((step) => step.status === 'in_progress')
  const ids: string[] = []
  for (const step of activeSteps) {
    ids.push(...collectAncestorIds(step, stepsById), step.id, ...(step.dependencies ?? []))
    ids.push(
      ...steps
        .filter((candidate) => (candidate.dependencies ?? []).includes(step.id))
        .map((candidate) => candidate.id),
    )
  }
  return ids
}

function buildLongRunningEntries(
  focusStep: PlanStepLike,
  steps: PlanStepLike[],
  stepsById: Map<string, PlanStepLike>,
  childrenByParent: Map<string | undefined, PlanStepLike[]>,
) {
  let milestone = focusStep
  while (milestone.parentStepId) {
    const parent = stepsById.get(milestone.parentStepId)
    if (!parent) break
    milestone = parent
  }
  const ids = [milestone.id]
  const milestoneChildren = childrenByParent.get(milestone.id) ?? []
  ids.push(...milestoneChildren.slice(0, 4).map((step) => step.id))
  const activeSteps = steps.filter((step) => step.status === 'in_progress').map((step) => step.id)
  ids.push(...activeSteps)
  ids.push(
    ...steps
      .filter((step) => hasImportantAnnotation(step))
      .slice(0, 2)
      .map((step) => step.id),
  )
  return ids
}

export function derivePlanScopeDescriptor(
  plan: PlanLike | null | undefined,
  options?: {
    focusStepId?: string | null
    sessionId?: string | null
    now?: number
  },
): PlanScopeDescriptor | null {
  const steps = getPlanSteps(plan)
  if (!plan || steps.length === 0) return null

  const { stepsById, childrenByParent } = buildStepMaps(steps)
  const numbering = buildNumberingMap(childrenByParent)
  const focusStep = findFocusStep(steps, options?.focusStepId ?? undefined)
  if (!focusStep) return null

  const createdAt = getPlanCreatedAt(plan)
  const now = typeof options?.now === 'number' ? options.now : Date.now()
  const activeSteps = steps.filter((step) => step.status === 'in_progress')
  const activeHasBlockedDependency = activeSteps.some((step) => getBlockedDependencyCount(step, stepsById) > 0)

  let scenario: PlanScopeScenario = 'single_focus'
  let scenarioLabel = '单线聚焦'
  let tokenBudget = 800
  let reason = '当前仅有单一焦点步骤，优先注入当前步骤和所在分组。'
  let visibleIds = buildSingleFocusEntries(focusStep, stepsById, childrenByParent)
  let milestoneTitle: string | undefined

  if (createdAt && now - createdAt > 24 * 60 * 60 * 1000) {
    scenario = 'long_running'
    scenarioLabel = '长期托管'
    tokenBudget = 1500
    reason = '计划已持续超过 24 小时，优先注入当前里程碑、近期决策和关键批注。'
    visibleIds = buildLongRunningEntries(focusStep, steps, stepsById, childrenByParent)
    let milestone = focusStep
    while (milestone.parentStepId) {
      const parent = stepsById.get(milestone.parentStepId)
      if (!parent) break
      milestone = parent
    }
    milestoneTitle = milestone.title
  } else if (activeSteps.length > 1 || activeHasBlockedDependency) {
    scenario = 'parallel_related'
    scenarioLabel = '并行关联'
    tokenBudget = 2000
    reason = activeSteps.length > 1
      ? '存在多个并行中的步骤，需要同时暴露活跃链路与共享依赖。'
      : '活跃步骤仍依赖未完成项，需要同时暴露阻塞链路。'
    visibleIds = buildParallelEntries(steps, stepsById)
  }

  const visibleEntries = uniqueEntries(visibleIds, stepsById, numbering)
  const mountSnapshot = createPlanMountSnapshot({
    plan: toPlanUpdatePayload(plan),
    rootStepId: focusStep.id,
    scopeKind: toPlanMountScopeKind(scenario),
    sessionId: options?.sessionId,
    frozenAt: new Date(now),
  })
  const mountedEntries = mountSnapshot?.visibleSteps.map((step) => ({
    id: step.id,
    path: step.path,
    title: step.title,
  }))
  const nextVisibleEntries = mountedEntries?.length ? mountedEntries : visibleEntries
  return {
    scenario,
    scenarioLabel,
    tokenBudget,
    reason,
    visibleEntries: nextVisibleEntries,
    visibleRangeLabel: summarizeRange(nextVisibleEntries),
    focusStepId: mountSnapshot?.rootStepId ?? focusStep.id,
    focusStepPath: mountSnapshot?.visibleSteps.find((step) => step.id === (mountSnapshot.rootStepId ?? focusStep.id))?.path ?? numbering.get(focusStep.id),
    ...(milestoneTitle ? { milestoneTitle } : {}),
    ...(mountSnapshot ? { mountSnapshot } : {}),
  }
}
