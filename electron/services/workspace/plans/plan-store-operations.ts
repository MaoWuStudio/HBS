// SPDX-License-Identifier: MPL-2.0
import path from 'path'
import { createHash } from 'node:crypto'
import { buildResourceUsageId, buildWorkspaceResourceId } from '../resources/resource-identity'
import type { PlanImportMediaPayload } from '@shared/chat/workbenchProtocol'
import type {
  PlanApplyPatchActor,
  PlanApplyPatchAppliedOperation,
  PlanApplyPatchOperation,
  PlanApplyPatchResult,
} from '@shared/plans/planApplyPatch'
import { applyPlanPatch } from './plan-apply-patch'
import type { PlanChangeExplainQuery } from '@shared/plans/planChangeExplain'
import { createPlanChangeExplain } from './plan-change-explain'
import { collectPlanDocumentResourceUsages } from '@shared/plans/planDocumentResourceUsages'
import {
  getPlanMountRevisionId,
  type PlanMountSnapshot,
} from '@shared/plans/planMountSnapshot'
import { assertPlanStepStatusInput } from '@shared/plans/planToolContract'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  issuePlanProjectMediaPreviewUrl,
  writeUniquePlanProjectFile,
  type PlanSelectedFile,
} from './plan-project-filesystem'
import { getResourceIndexStore, type ResourceIndexStore } from '../resources/resource-index-store'
import type {
  PlanAnnotation,
  PlanStepDto,
} from '@shared/plans/planProtocol'
import type {
  PlanCreatePayload,
  PlanDocumentDto,
  PlanDocumentResourceUsageDto,
  PlanImportedMediaDto,
  PlanManagePayload,
  PlanMetadataDto,
  PlanStepEditPayload,
  PlanStepMovePayload,
  PlanUpdatePayload,
  TrashItemDto,
  TrashListPayload,
  TrashMutationResultPayload,
} from '@shared/chat/workbenchProtocol'
import type { WorkArtifactRef } from '@shared/workspace/workContext'

import {
  type StoredPlanRecord,
  type StoredPlanIndexEntry,
  type StoredPlanTrashEntry,
  type StoredPlanIndexState,
  type LocatedPlan,
  findPlan,
  hasPlanRecordFile,
  PLAN_STORE_VERSION,
  nowIso,
  toSourceResourceKind,
  uid,
  trimSnippet,
  normalizePlanTitle,
  normalizePlanContext,
  normalizePlanSuccessCriteria,
  normalizePlanDocument,
  createIndexEntry,
  toSummary,
  toUpdate,
  toRecordFromUpdate,
  resolveIndexStoreLocation,
  resolvePlanStorePath,
  sanitizePlanFileName,
  sanitizeImportedFileName,
  findPlanDocumentBlockById,
  summarizePlanDocumentBlock,
  ensureFileNameHasExtension,
  inferPlanMediaKind,
  inferMimeTypeFromFileName,
  normalizePlanDocumentResourceUsages,
  resolvePlanDocumentResourceAbsolutePath,
  isPlanAssetRelativePath,
  normalizeProjectPath,
  normalizeProjectPathComparisonKey,
  normalizePersistentProjectPath,
  resolveConfiguredPlanProjectPath,
  resolveProjectStoreDirs,
  resolvePlanAssetDir,
  resolvePlanDocumentPath,
  resolvePlanHistoryPath,
  assertPlanProjectMutationAuthorityAvailable,
  writeIndex,
  writePlanRecordFile,
  inspectPlanFile,
  resolveSessionProjectPath,
  iteratePlanHistoryRevisions,
  appendPlanRevision,
  createScopedPatchRevisionMetadata,
  readPlanRecordFile,
  removePlanRecordFile,
  removePlanHistoryFile,
  removePlanAssetDirectory,
  getSessionBucket,
  normalizeStringList,
  normalizeWorkArtifactRefs,
  normalizeVerificationRefs,
  resolveExecutionContextProjectPath,
  buildPlanExecutionMetadata,
  resolvePlanExecutionContext,
  readIndex,
  readIndexForProjectPath,
  collectLocatedPlans,
  isTransientLocatedPlan,
} from './plan-store'

type ScopedPlanPatchResult =
  | {
      ok: true
      planId: string
      update: PlanUpdatePayload
      list: ReturnType<typeof listPlansForLocatedPlan>
      appliedOperations: PlanApplyPatchAppliedOperation[]
    }
  | {
      ok: false
      planId: string
      result: Extract<PlanApplyPatchResult, { ok: false }>
    }

function buildPlanListInputForLocatedPlan(located: LocatedPlan, planId?: string): Parameters<typeof listPlans>[0] {
  const projectPath = normalizePersistentProjectPath(located.entry.metadata.projectPath)
  return {
    ...(planId ? { planId } : {}),
    ...(projectPath ? { projectPath } : located.sessionId ? { sessionId: located.sessionId } : {}),
  }
}

function listPlansForLocatedPlan(located: LocatedPlan, planId?: string) {
  return listPlans(buildPlanListInputForLocatedPlan(located, planId))
}

function safeAppendPlanRevision(
  planId: string,
  projectPath: string | undefined,
  entry: Parameters<typeof appendPlanRevision>[2],
  executionContext?: ToolExecutionContext,
): string | undefined {
  try {
    appendPlanRevision(planId, projectPath, entry, executionContext)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function persistPlanRecord(index: StoredPlanIndexState, input: {
  scope: 'global' | 'session'
  sessionId?: string
  record: StoredPlanRecord
  active?: boolean
  executionContext?: ToolExecutionContext
}) {
  const bucket = input.scope === 'global'
    ? index.global
    : getSessionBucket(index, input.sessionId!)

  writePlanRecordFile(input.record, input.executionContext
    ? { executionContext: input.executionContext }
    : undefined)
  bucket.plans[input.record.metadata.id] = createIndexEntry(input.record)
  if (input.active !== false) {
    bucket.activePlanId = input.record.metadata.id
  }
}

function createPlanTrashItemId(planId: string) {
  return `plan:${planId}`
}

function normalizeTrashItemId(value: unknown) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) {
    throw new Error('Trash item id is required')
  }
  return normalized
}

function findPlanTrashEntry(index: StoredPlanIndexState, itemId: string) {
  const normalizedItemId = normalizeTrashItemId(itemId)
  const directPlanId = normalizedItemId.startsWith('plan:')
    ? normalizedItemId.slice('plan:'.length)
    : normalizedItemId
  const directEntry = index.trash.plans[directPlanId]
  if (directEntry && (directEntry.itemId === normalizedItemId || directEntry.planId === normalizedItemId || directPlanId === directEntry.planId)) {
    return {
      planId: directPlanId,
      entry: directEntry,
    }
  }

  for (const [planId, entry] of Object.entries(index.trash.plans)) {
    if (entry.itemId === normalizedItemId || entry.planId === normalizedItemId) {
      return {
        planId,
        entry,
      }
    }
  }

  return null
}

function toTrashItem(entry: StoredPlanTrashEntry): TrashItemDto {
  const planEntry = entry.entry
  return {
    id: entry.itemId,
    kind: 'plan',
    entityId: entry.planId,
    title: planEntry.metadata.title,
    deletedAt: entry.deletedAt,
    updatedAt: planEntry.metadata.updatedAt,
    ...(planEntry.metadata.projectPath ? { projectPath: planEntry.metadata.projectPath } : {}),
    scope: planEntry.metadata.scope,
    status: planEntry.metadata.status,
    ...(planEntry.contextSnippet ? { summary: planEntry.contextSnippet } : {}),
    recordAvailable: hasPlanRecordFile(entry.planId, planEntry.metadata.projectPath),
    metadata: {
      totalSteps: planEntry.totalSteps,
      completedSteps: planEntry.completedSteps,
      source: planEntry.metadata.source,
      ...(planEntry.metadata.sessionId ? { sessionId: planEntry.metadata.sessionId } : {}),
      originalScope: entry.originalScope,
      ...(entry.originalSessionId ? { originalSessionId: entry.originalSessionId } : {}),
    },
  }
}

function moveLocatedPlanToTrash(index: StoredPlanIndexState, located: LocatedPlan, snapshot: PlanUpdatePayload, summary: string) {
  const planId = located.entry.metadata.id
  const activePlanId = located.bucket.activePlanId
  index.trash.plans[planId] = {
    itemId: createPlanTrashItemId(planId),
    kind: 'plan',
    planId,
    deletedAt: nowIso(),
    originalScope: located.scope,
    ...(located.sessionId ? { originalSessionId: located.sessionId } : {}),
    ...(activePlanId ? { originalActivePlanId: activePlanId } : {}),
    entry: located.entry,
  }
  delete located.bucket.plans[planId]
  if (located.bucket.activePlanId === planId) {
    located.bucket.activePlanId = null
  }
  writeIndex(index)
  safeAppendPlanRevision(planId, located.entry.metadata.projectPath, {
    action: 'trash.move',
    actor: 'user',
    summary,
    snapshot,
  })
}

export function listPlanTrashItems(input?: TrashListPayload) {
  const index = readIndex()
  const projectPath = normalizeProjectPath(input?.projectPath)
  const items = Object.values(index.trash.plans)
    .filter((entry) => !projectPath || normalizeProjectPath(entry.entry.metadata.projectPath) === projectPath)
    .map(toTrashItem)
    .sort((left, right) => right.deletedAt.localeCompare(left.deletedAt))

  return {
    items,
  }
}

export function restorePlanTrashItem(itemId: string): TrashMutationResultPayload {
  const index = readIndex()
  const located = findPlanTrashEntry(index, itemId)
  if (!located) {
    throw new Error('Trash item not found')
  }

  const trashEntry = located.entry
  assertPlanProjectMutationAuthorityAvailable(
    trashEntry.entry.metadata.projectPath,
    trashEntry.entry.metadata.sessionId,
  )
  const targetBucket = trashEntry.originalScope === 'session' && trashEntry.originalSessionId
    ? getSessionBucket(index, trashEntry.originalSessionId)
    : index.global
  if (targetBucket.plans[trashEntry.planId] || findPlan(index, trashEntry.planId)) {
    throw new Error('A plan with this id already exists')
  }

  targetBucket.plans[trashEntry.planId] = trashEntry.entry
  if (!targetBucket.activePlanId && trashEntry.originalActivePlanId === trashEntry.planId) {
    targetBucket.activePlanId = trashEntry.planId
  }
  delete index.trash.plans[located.planId]
  writeIndex(index)
  const restoredRecord = readPlanRecordFile(trashEntry.planId, trashEntry.entry.metadata.projectPath)
  safeAppendPlanRevision(trashEntry.planId, trashEntry.entry.metadata.projectPath, {
    action: 'trash.restore',
    actor: 'user',
    summary: 'Restored plan from trash',
    snapshot: restoredRecord ? toUpdate(restoredRecord) : buildIndexedPlanFallback(trashEntry.entry),
  })

  return {
    item: null,
    items: listPlanTrashItems().items,
    list: listPlans({
      planId: trashEntry.planId,
      ...(trashEntry.entry.metadata.projectPath
        ? { projectPath: trashEntry.entry.metadata.projectPath }
        : trashEntry.originalSessionId
          ? { sessionId: trashEntry.originalSessionId }
          : {}),
    }),
  }
}

export function deletePlanTrashItemPermanently(itemId: string): TrashMutationResultPayload {
  const index = readIndex()
  const located = findPlanTrashEntry(index, itemId)
  if (!located) {
    throw new Error('Trash item not found')
  }

  const trashEntry = located.entry
  assertPlanProjectMutationAuthorityAvailable(
    trashEntry.entry.metadata.projectPath,
    trashEntry.entry.metadata.sessionId,
  )
  getResourceIndexStore().deleteResourceUsagesByOwner('plan-block', trashEntry.planId)
  getResourceIndexStore().deleteResourceUsagesByOwner('plan', trashEntry.planId)
  removePlanRecordFile(
    trashEntry.planId,
    trashEntry.entry.metadata.projectPath,
    trashEntry.entry.metadata.sessionId,
  )
  removePlanHistoryFile(
    trashEntry.planId,
    trashEntry.entry.metadata.projectPath,
    trashEntry.entry.metadata.sessionId,
  )
  removePlanAssetDirectory(
    trashEntry.planId,
    trashEntry.entry.metadata.projectPath,
    trashEntry.entry.metadata.sessionId,
  )
  delete index.trash.plans[located.planId]
  writeIndex(index)

  return {
    item: null,
    items: listPlanTrashItems().items,
    list: listPlans({
      ...(trashEntry.entry.metadata.projectPath
        ? { projectPath: trashEntry.entry.metadata.projectPath }
        : trashEntry.originalSessionId
          ? { sessionId: trashEntry.originalSessionId }
          : {}),
    }),
  }
}

function reindexAllSiblings(steps: PlanStepDto[]) {
  const groups = new Map<string, PlanStepDto[]>()
  for (const step of steps) {
    const key = step.parentStepId ?? '__root__'
    if (!groups.has(key)) {
      groups.set(key, [])
    }
    groups.get(key)!.push(step)
  }

  for (const siblings of groups.values()) {
    siblings.sort((left, right) => left.index - right.index)
    siblings.forEach((step, index) => {
      step.index = index
    })
  }

  return steps
}

function parseStepDependenciesInput(raw: unknown, stepId: string, steps: PlanStepDto[]) {
  const knownIds = new Set(steps.map((item) => item.id))
  const values = Array.isArray(raw)
    ? raw
    : (() => {
        let parsed: unknown = raw
        if (typeof raw === 'string') {
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = raw
          }
        }
        if (Array.isArray(parsed)) {
          return parsed
        }
        return String(parsed ?? '')
          .split(/[\n,]+/)
          .map((item) => item.trim())
          .filter(Boolean)
      })()

  return [...new Set(
    values
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
      .filter((item) => item !== stepId && knownIds.has(item)),
  )]
}

function parseStepPriorityInput(raw: unknown) {
  const value = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(value) ? value : null
}

function parseAnnotationAddInput(raw: unknown): {
  content: string
  priority?: 'normal' | 'notice' | 'important'
  authorId?: string
  authorName?: string
  authorRole?: string
  targetRefs?: WorkArtifactRef[]
  parentAnnotationId?: string | null
} {
  let parsed = raw
  if (typeof raw === 'string') {
    parsed = JSON.parse(raw)
  }
  const record = parsed as {
    content?: string
    priority?: 'normal' | 'notice' | 'important'
    authorId?: string
    authorName?: string
    authorRole?: string
    targetRefs?: unknown
    parentAnnotationId?: string | null
  }
  if (!record || typeof record !== 'object' || typeof record.content !== 'string' || record.content.trim().length === 0) {
    throw new Error('annotation_add 缺少 content')
  }
  const targetRefs = normalizeWorkArtifactRefs(record.targetRefs)
  return {
    content: record.content,
    ...(record.priority ? { priority: record.priority } : {}),
    ...(record.authorId ? { authorId: record.authorId } : {}),
    ...(record.authorName ? { authorName: record.authorName } : {}),
    ...(record.authorRole ? { authorRole: record.authorRole } : {}),
    ...(targetRefs?.length ? { targetRefs } : {}),
    ...(record.parentAnnotationId ? { parentAnnotationId: record.parentAnnotationId } : {}),
  }
}

function parseAnnotationEditInput(raw: unknown): {
  annotationId: string
  content: string
  priority?: 'normal' | 'notice' | 'important'
  targetRefs?: WorkArtifactRef[]
} {
  let parsed = raw
  if (typeof raw === 'string') {
    parsed = JSON.parse(raw)
  }
  const record = parsed as {
    annotationId?: string
    content?: string
    priority?: 'normal' | 'notice' | 'important'
    targetRefs?: unknown
  }
  if (
    !record
    || typeof record !== 'object'
    || typeof record.annotationId !== 'string'
    || typeof record.content !== 'string'
  ) {
    throw new Error('annotation_edit 缺少 annotationId 或 content')
  }
  const hasTargetRefs = Object.prototype.hasOwnProperty.call(record, 'targetRefs')
  const targetRefs = normalizeWorkArtifactRefs(record.targetRefs)
  return {
    annotationId: record.annotationId,
    content: record.content,
    ...(record.priority ? { priority: record.priority } : {}),
    ...(hasTargetRefs ? { targetRefs: targetRefs ?? [] } : {}),
  }
}

function parseAnnotationDeleteInput(raw: unknown) {
  let parsed = raw
  if (typeof raw === 'string') {
    parsed = JSON.parse(raw)
  }
  const record = parsed as { annotationId?: string }
  if (!record || typeof record !== 'object' || typeof record.annotationId !== 'string') {
    throw new Error('annotation_delete 缺少 annotationId')
  }
  return record
}

function resolveStepEditValue(input: PlanStepEditPayload) {
  return input.value !== undefined ? input.value : input.newValue
}

function cascadeRemoveSteps(steps: PlanStepDto[], stepId: string) {
  const toDelete = new Set<string>([stepId])
  const collect = (parentId: string) => {
    for (const step of steps) {
      if (step.parentStepId === parentId && !toDelete.has(step.id)) {
        toDelete.add(step.id)
        collect(step.id)
      }
    }
  }
  collect(stepId)
  return reindexAllSiblings(steps.filter((step) => !toDelete.has(step.id)))
}

function isDescendant(steps: PlanStepDto[], maybeParentId: string, stepId: string) {
  let currentParentId = steps.find((step) => step.id === maybeParentId)?.parentStepId
  while (currentParentId) {
    if (currentParentId === stepId) {
      return true
    }
    currentParentId = steps.find((step) => step.id === currentParentId)?.parentStepId
  }
  return false
}

export function listPlans(input?: {
  scope?: 'global' | 'session' | null
  sessionId?: string
  planId?: string
  projectPath?: string | null
  includeTransient?: boolean
}) {
  const index = readIndexForProjectPath(input?.projectPath)
  const includeTransient = input?.includeTransient === true
  const projectPathKey = normalizeProjectPathComparisonKey(input?.projectPath)
  const plans = collectLocatedPlans(index, input?.scope, input?.sessionId)
    .filter((item) => includeTransient || !isTransientLocatedPlan(item))
    .filter((item) => !projectPathKey || normalizeProjectPathComparisonKey(item.entry.metadata.projectPath) === projectPathKey)
  const focusPlanId = input?.planId
    ?? (input?.sessionId && input.scope !== 'global'
      ? index.sessions[input.sessionId]?.activePlanId
      : index.global.activePlanId)
    ?? undefined
  const focusedLocation = focusPlanId ? findPlan(index, focusPlanId) : null
  const focused = focusPlanId
    && focusedLocation
    && (includeTransient || !isTransientLocatedPlan(focusedLocation))
    && (!projectPathKey || normalizeProjectPathComparisonKey(focusedLocation.entry.metadata.projectPath) === projectPathKey)
    ? readPlanRecordFile(focusPlanId, focusedLocation?.entry.metadata.projectPath)
    : null

  return {
    plans: plans.map((item) => toSummary(item.entry, {
      recordAvailable: hasPlanRecordFile(item.entry.metadata.id, item.entry.metadata.projectPath),
    })),
    focus: focused ? projectPlanResourceUsageIndex(focused) : null,
  }
}

function resolveRequiredProjectPath(projectPath?: string | null) {
  const resolved = normalizePersistentProjectPath(projectPath) ?? resolveConfiguredPlanProjectPath()
  if (!resolved) {
    throw new Error('Configure a project path before using Plan')
  }
  return resolved
}

function resolvePlanProjectPath(record: StoredPlanRecord) {
  return resolveRequiredProjectPath(
    normalizePersistentProjectPath(record.metadata.projectPath)
    ?? resolveSessionProjectPath(record.metadata.sessionId)
    ?? resolveConfiguredPlanProjectPath(),
  )
}

export function createPlanRecord(input: PlanCreatePayload) {
  const index = readIndex()
  const requestedScope = input.scope === 'global' ? 'global' : 'session'
  const targetScope = requestedScope === 'session' && !input.sessionId ? 'global' : requestedScope
  const requestedProjectPath = normalizePersistentProjectPath(input.projectPath)
  const executionContext = resolvePlanExecutionContext({
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(requestedProjectPath ? { projectPath: requestedProjectPath } : {}),
    scope: targetScope,
  })
  const projectPath = requestedProjectPath
    ?? normalizePersistentProjectPath(resolveExecutionContextProjectPath(executionContext))
  const planId = uid('plan')
  const timestamp = nowIso()
  const metadata: PlanMetadataDto = {
    id: planId,
    title: normalizePlanTitle(input.title),
    createdAt: timestamp,
    updatedAt: timestamp,
    scope: targetScope,
    status: 'active',
    source: 'user_created',
    ...(targetScope === 'session' && input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...buildPlanExecutionMetadata(executionContext, {
      scope: targetScope,
      ...(targetScope === 'session' && input.sessionId ? { sessionId: input.sessionId } : {}),
    }),
    ...(normalizeWorkArtifactRefs(input.targetRefs) ? { targetRefs: normalizeWorkArtifactRefs(input.targetRefs) } : {}),
    ...(normalizeWorkArtifactRefs(input.contextRefs) ? { contextRefs: normalizeWorkArtifactRefs(input.contextRefs) } : {}),
    ...(normalizeVerificationRefs(input.verificationRefs) ? { verificationRefs: normalizeVerificationRefs(input.verificationRefs) } : {}),
  }
  const steps: PlanStepDto[] = (input.steps ?? [])
    .slice()
    .sort((left, right) => left.index - right.index)
    .map((step, index2) => ({
      id: uid('step'),
      index: index2,
      title: step.title,
      ...(step.description ? { description: step.description } : {}),
      ...(normalizeStringList(step.affectedFiles) ? { affectedFiles: normalizeStringList(step.affectedFiles) } : {}),
      ...(normalizeWorkArtifactRefs(step.targetRefs) ? { targetRefs: normalizeWorkArtifactRefs(step.targetRefs) } : {}),
      ...(normalizeWorkArtifactRefs(step.contextRefs) ? { contextRefs: normalizeWorkArtifactRefs(step.contextRefs) } : {}),
      ...(normalizeVerificationRefs(step.verificationRefs) ? { verificationRefs: normalizeVerificationRefs(step.verificationRefs) } : {}),
      ...(step.acceptanceCriteria ? { acceptanceCriteria: step.acceptanceCriteria } : {}),
      ...(normalizeStringList(step.dependencies) ? { dependencies: normalizeStringList(step.dependencies) } : {}),
      ...(step.notes ? { notes: step.notes } : {}),
      ...(Number.isFinite(step.priority) ? { priority: step.priority } : {}),
      ...(step.parentStepId ? { parentStepId: step.parentStepId } : {}),
      status: 'pending',
    }))
  const successCriteria = normalizePlanSuccessCriteria(input.successCriteria) ?? undefined

  const record: StoredPlanRecord = {
    metadata,
    steps,
    ...(input.context ? { context: input.context } : {}),
    ...(successCriteria ? { successCriteria } : {}),
    document: normalizePlanDocument(input.document, timestamp, {
      context: input.context,
      successCriteria,
    }, planId),
  }

  persistPlanRecord(index, {
    scope: targetScope,
    ...(targetScope === 'session' ? { sessionId: input.sessionId! } : {}),
    record,
    executionContext,
  })
  writeIndex(index)
  const update = toUpdate(record)
  const revisionHistoryIssue = safeAppendPlanRevision(planId, metadata.projectPath, {
    action: 'create',
    actor: 'user',
    summary: `Created plan []`,
    snapshot: update,
  }, executionContext)

  return {
    planId,
    update: revisionHistoryIssue ? { ...update, revisionHistoryIssue } : update,
    list: listPlans({ ...(projectPath ? { projectPath } : {}), planId }),
  }
}

function buildIndexedPlanFallback(entry: StoredPlanIndexEntry): PlanUpdatePayload {
  return {
    metadata: entry.metadata,
    steps: [],
    ...(entry.contextSnippet ? { context: entry.contextSnippet } : {}),
  }
}

function ensureResourceRecordForPlanDocumentUsage(resourceIndexStore: ResourceIndexStore, input: {
  planId: string
  projectPath: string
  usage: PlanDocumentResourceUsageDto
  absolutePath: string
  byteLength: number
}) {
  const { absolutePath, byteLength } = input

  const existingById = input.usage.resourceId
    ? resourceIndexStore.getSourceResource(input.usage.resourceId)
    : null
  if (existingById && !existingById.deletedAt
    && normalizeProjectPathComparisonKey(existingById.absolutePath) === normalizeProjectPathComparisonKey(absolutePath)
    && normalizeProjectPathComparisonKey(existingById.projectPath) === normalizeProjectPathComparisonKey(input.projectPath)) {
    return existingById
  }

  const existingByPath = resourceIndexStore.findSourceResourceByAbsolutePath(absolutePath)
  if (existingByPath) {
    return existingByPath
  }

  const timestamp = nowIso()
  const relativePath = input.usage.relativePath.replace(/\\/g, '/')
  const resourceId = buildWorkspaceResourceId({
    projectPath: input.projectPath,
    relativePath,
    absolutePath,
    origin: isPlanAssetRelativePath(relativePath) ? 'plan-import' : 'workspace',
  })

  resourceIndexStore.upsertSourceResource({
    resourceId,
    projectPath: input.projectPath,
    relativePath,
    absolutePath,
    kind: toSourceResourceKind(input.usage.kind),
    mimeType: inferMimeTypeFromFileName(relativePath, input.usage.kind),
    extension: path.extname(absolutePath).toLowerCase() || null,
    byteLength,
    origin: isPlanAssetRelativePath(relativePath) ? 'plan-import' : 'workspace',
    sourceOfTruth: isPlanAssetRelativePath(relativePath) ? 'project-asset' : 'workspace-file',
    createdAt: timestamp,
    updatedAt: timestamp,
    lastSeenAt: timestamp,
    metadata: {
      planId: input.planId,
      source: 'plan-document-sync',
    },
  })

  return resourceIndexStore.getSourceResource(resourceId) ?? {
    resourceId,
    projectPath: input.projectPath,
    relativePath,
    absolutePath,
    kind: toSourceResourceKind(input.usage.kind),
    mimeType: inferMimeTypeFromFileName(relativePath, input.usage.kind),
    extension: path.extname(absolutePath).toLowerCase() || null,
    byteLength,
    origin: isPlanAssetRelativePath(relativePath) ? 'plan-import' : 'workspace',
    sourceOfTruth: isPlanAssetRelativePath(relativePath) ? 'project-asset' : 'workspace-file',
    createdAt: timestamp,
    updatedAt: timestamp,
    lastSeenAt: timestamp,
  }
}

function projectPlanResourceUsageIndex(record: StoredPlanRecord): PlanUpdatePayload {
  const update = toUpdate(record), projection = record.resourceUsageProjection
  if (projection === undefined) return update
  if (!projection || projection.version !== 1 || projection.override !== undefined && !Array.isArray(projection.override)) {
    return { ...update, resourceIndexIssue: 'plan_resource_projection_unsupported' }
  }
  try {
    const planId = record.metadata.id, projectPath = normalizeProjectPath(record.metadata.projectPath)
    const desired = desiredPlanResourceUsages(record)
    const observed = projectPath ? desired.flatMap(usage => {
      const absolutePath = resolvePlanDocumentResourceAbsolutePath(projectPath, usage.relativePath)
      const metadata = inspectPlanFile(absolutePath, projectPath)
      return metadata ? [{ projectPath, usage, absolutePath, byteLength: metadata.byteLength }] : []
    }) : []
    // The document/override is durable. The SQLite receipt says only which
    // derived projection was applied, and disappears if the index is rebuilt.
    const fingerprint = createHash('sha256').update(JSON.stringify([1, projectPath, observed])).digest('hex')
    const resourceIndexStore = getResourceIndexStore()
    const timestamp = nowIso()
    resourceIndexStore.replaceResourceUsageProjection('plan-block', planId, fingerprint, () => {
      const current = readPlanRecordFile(planId, projectPath)
      if (current?.metadata.updatedAt !== record.metadata.updatedAt || current?.resourceUsageProjection?.version !== 1
        || JSON.stringify(desiredPlanResourceUsages(current)) !== JSON.stringify(desired)) {
        throw new Error('plan_resource_projection_changed')
      }
      for (const input of observed) {
        const { usage } = input
        const resource = ensureResourceRecordForPlanDocumentUsage(resourceIndexStore, { ...input, planId })
        resourceIndexStore.upsertResourceUsage({
          usageId: buildResourceUsageId({
            resourceId: resource.resourceId,
            ownerType: 'plan-block',
            ownerId: planId,
            usageKind: usage.usageKind ?? 'embed',
            blockId: usage.blockId,
          }),
          resourceId: resource.resourceId,
          ownerType: 'plan-block',
          ownerId: planId,
          usageKind: usage.usageKind ?? 'embed',
          blockId: usage.blockId,
          createdAt: timestamp,
          updatedAt: timestamp,
          metadata: {
            kind: usage.kind,
            relativePath: usage.relativePath,
            source: 'plan-document',
          },
        })
      }
    })
  } catch (error) {
    return { ...update, resourceIndexIssue: error instanceof Error ? error.message : String(error) }
  }
  return update
}

function desiredPlanResourceUsages(record: StoredPlanRecord): PlanDocumentResourceUsageDto[] {
  return normalizePlanDocumentResourceUsages(record.resourceUsageProjection?.override ?? collectPlanDocumentResourceUsages(record.document?.blocks ?? []))
}

export function managePlanRecord(input: PlanManagePayload) {
  const index = readIndex()
  const located = findPlan(index, input.planId)
  if (!located) {
    if (input.action === 'delete') {
      return {
        update: null,
        list: listPlans(),
      }
    }
    throw new Error('Plan not found')
  }
  assertPlanProjectMutationAuthorityAvailable(
    located.entry.metadata.projectPath,
    located.entry.metadata.sessionId,
  )
  const record = readPlanRecordFile(input.planId, located.entry.metadata.projectPath)
  const now = nowIso()

  if (!record) {
    const fallbackSnapshot = buildIndexedPlanFallback(located.entry)

    switch (input.action) {
      case 'pause':
        located.entry.metadata.status = 'paused'
        break
      case 'resume':
        located.entry.metadata.status = 'active'
        break
      case 'complete':
        located.entry.metadata.status = 'completed'
        break
      case 'archive':
        located.entry.metadata.status = 'archived'
        break
      case 'delete':
        moveLocatedPlanToTrash(index, located, fallbackSnapshot, 'Moved indexed-only plan entry to trash')
        return {
          update: null,
          list: listPlansForLocatedPlan(located),
        }
      case 'update': {
        const payload = (input.payload ?? {}) as {
          title?: string | null
          context?: string | null
        }
        if (payload.title !== undefined) {
          located.entry.metadata.title = normalizePlanTitle(payload.title)
        }
        if (payload.context !== undefined) {
          const nextContext = normalizePlanContext(payload.context)
          if (!nextContext) {
            delete located.entry.contextSnippet
          } else {
            located.entry.contextSnippet = trimSnippet(nextContext)
          }
        }
        break
      }
      case 'add_step':
      case 'remove_step':
      case 'reorder':
        throw new Error('Plan content file is missing')
      default:
        throw new Error('Unsupported plan action')
    }

    located.entry.metadata.updatedAt = now
    writeIndex(index)
    safeAppendPlanRevision(input.planId, located.entry.metadata.projectPath, {
      action: `manage.${input.action}`,
      actor: 'user',
      summary: 'Updated indexed-only plan entry',
      snapshot: buildIndexedPlanFallback(located.entry),
    })

    return {
      update: null,
      list: listPlansForLocatedPlan(located, input.planId),
    }
  }

  switch (input.action) {
    case 'pause':
      record.metadata.status = 'paused'
      break
    case 'resume':
      record.metadata.status = 'active'
      break
    case 'complete':
      record.metadata.status = 'completed'
      break
    case 'archive':
      record.metadata.status = 'archived'
      break
    case 'delete':
      moveLocatedPlanToTrash(index, located, toUpdate(record), 'Moved plan to trash')
      return {
        update: null,
        list: listPlansForLocatedPlan(located),
      }
    case 'add_step': {
      const payload = (input.payload ?? {}) as {
        title?: string
        index?: number
        parentStepId?: string | null
        affectedFiles?: unknown
        targetRefs?: unknown
        contextRefs?: unknown
        verificationRefs?: unknown
        acceptanceCriteria?: string | null
        notes?: string | null
      }
      const siblings = record.steps
        .filter((step) => (step.parentStepId ?? null) === (payload.parentStepId ?? null))
        .sort((left, right) => left.index - right.index)
      const insertAt = Math.max(0, Math.min(payload.index ?? siblings.length, siblings.length))
      for (const sibling of siblings) {
        if (sibling.index >= insertAt) {
          sibling.index += 1
        }
      }
      record.steps.push({
        id: uid('step'),
        title: payload.title?.trim() || 'New step',
        index: insertAt,
        status: 'pending',
        ...(payload.parentStepId ? { parentStepId: payload.parentStepId } : {}),
        ...(normalizeStringList(payload.affectedFiles) ? { affectedFiles: normalizeStringList(payload.affectedFiles) } : {}),
        ...(normalizeWorkArtifactRefs(payload.targetRefs) ? { targetRefs: normalizeWorkArtifactRefs(payload.targetRefs) } : {}),
        ...(normalizeWorkArtifactRefs(payload.contextRefs) ? { contextRefs: normalizeWorkArtifactRefs(payload.contextRefs) } : {}),
        ...(normalizeVerificationRefs(payload.verificationRefs) ? { verificationRefs: normalizeVerificationRefs(payload.verificationRefs) } : {}),
        ...(payload.acceptanceCriteria ? { acceptanceCriteria: payload.acceptanceCriteria } : {}),
        ...(payload.notes ? { notes: payload.notes } : {}),
      })
      reindexAllSiblings(record.steps)
      break
    }
    case 'remove_step': {
      const payload = (input.payload ?? {}) as { stepId?: string }
      if (!payload.stepId) {
        throw new Error('缺少 stepId')
      }
      record.steps = cascadeRemoveSteps(record.steps, payload.stepId)
      break
    }
    case 'reorder':
      break
    case 'update': {
      const payload = (input.payload ?? {}) as {
        title?: string | null
        context?: string | null
        successCriteria?: string[] | string | null
        document?: PlanDocumentDto | null
        resourceUsages?: PlanDocumentResourceUsageDto[] | null
      }
      if (payload.title !== undefined) {
        record.metadata.title = normalizePlanTitle(payload.title)
      }
      if (payload.context !== undefined) {
        const nextContext = normalizePlanContext(payload.context)
        if (nextContext === null) {
          delete record.context
        } else {
          record.context = nextContext
        }
      }
      if (payload.successCriteria !== undefined) {
        const nextCriteria = normalizePlanSuccessCriteria(payload.successCriteria)
        if (!nextCriteria) {
          delete record.successCriteria
        } else {
          record.successCriteria = nextCriteria
        }
      }
      if (payload.document !== undefined && payload.document !== null) {
        record.document = normalizePlanDocument(payload.document, now, undefined, record.metadata.id)
      }
      if ((payload.document != null || payload.resourceUsages !== undefined)
        && (record.resourceUsageProjection === undefined || record.resourceUsageProjection?.version === 1)) {
        const override = payload.resourceUsages === undefined ? undefined : normalizePlanDocumentResourceUsages(payload.resourceUsages)
        const derived = normalizePlanDocumentResourceUsages(collectPlanDocumentResourceUsages(record.document?.blocks ?? []))
        record.resourceUsageProjection = { version: 1,
          ...(override !== undefined && JSON.stringify(override) !== JSON.stringify(derived) ? { override } : {}),
        }
      }
      break
    }
    default:
      throw new Error('Unsupported plan action')
  }

  record.metadata.updatedAt = now
  persistPlanRecord(index, {
    scope: located.scope,
    ...(located.sessionId ? { sessionId: located.sessionId } : {}),
    record,
  })
  writeIndex(index)
  const revisionHistoryIssue = safeAppendPlanRevision(input.planId, record.metadata.projectPath, {
    action: `manage.${input.action}`,
    actor: 'user',
    summary: `Plan [] executed `,
    snapshot: toUpdate(record),
  })

  const list = listPlansForLocatedPlan(located, input.planId)
  const update = list.focus?.metadata?.id === record.metadata.id ? list.focus : projectPlanResourceUsageIndex(record)
  return { update: revisionHistoryIssue ? { ...update, revisionHistoryIssue } : update, list }
}

function toImportedPlanMediaBuffer(value: PlanImportMediaPayload['data']) {
  if (!value) {
    return null
  }

  return value instanceof ArrayBuffer
    ? Buffer.from(value)
    : ArrayBuffer.isView(value)
      ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      : null
}

export function importPlanMedia(input: PlanImportMediaPayload): PlanImportedMediaDto
export function importPlanMedia(input: PlanImportMediaPayload, selectedFile: PlanSelectedFile): Promise<PlanImportedMediaDto>
export function importPlanMedia(input: PlanImportMediaPayload, selectedFile?: PlanSelectedFile) {
  const index = readIndex()
  const located = findPlan(index, input.planId)
  if (!located) {
    throw new Error('Plan not found')
  }

  const record = readPlanRecordFile(input.planId, located.entry.metadata.projectPath)
  if (!record) {
    throw new Error('Plan file not found')
  }

  const projectPath = resolvePlanProjectPath(record)
  const fallbackFileName = 'attachment'
  const normalizedMimeType = typeof input.mimeType === 'string' && input.mimeType.trim()
    ? input.mimeType.trim()
    : 'application/octet-stream'
  const desiredFileName = ensureFileNameHasExtension(
    sanitizeImportedFileName(input.fileName ?? fallbackFileName),
    normalizedMimeType,
  )
  const mutationAuthority = {
    projectPath,
    ...(record.metadata.sessionId ? { sessionId: record.metadata.sessionId } : {}),
  }
  const content = selectedFile ?? toImportedPlanMediaBuffer(input.data)
  if (!content) {
    throw new Error('No media bytes were provided for this import')
  }
  const normalizedProjectPath = normalizeProjectPath(record.metadata.projectPath)
  if (normalizedProjectPath !== projectPath) {
    record.metadata.projectPath = projectPath
    persistPlanRecord(index, {
      scope: located.scope,
      ...(located.sessionId ? { sessionId: located.sessionId } : {}),
      record,
      active: false,
    })
    writeIndex(index)
  }

  const destination = {
    targetDir: resolvePlanAssetDir(input.planId, projectPath),
    fileName: desiredFileName,
    authority: mutationAuthority,
  }
  const project = (written: { absolutePath: string; byteLength: number }) => (
    projectImportedPlanMedia(input.planId, projectPath, normalizedMimeType, written)
  )
  return Buffer.isBuffer(content)
    ? project(writeUniquePlanProjectFile({ ...destination, content }))
    : writeUniquePlanProjectFile({ ...destination, content }).then(project)
}

function projectImportedPlanMedia(
  planId: string,
  projectPath: string,
  mimeType: string,
  written: { absolutePath: string; byteLength: number },
): PlanImportedMediaDto {
  const { absolutePath: targetPath, byteLength } = written
  const fileName = path.basename(targetPath)
  const kind = inferPlanMediaKind(fileName, mimeType)
  const relativePath = path.relative(projectPath, targetPath).replace(/\\/g, '/')
  const resourceId = buildWorkspaceResourceId({
    projectPath,
    relativePath,
    absolutePath: targetPath,
    origin: 'plan-import',
  })
  let resourceIndexIssue: string | undefined
  try {
    const resourceIndexStore = getResourceIndexStore()
    const timestamp = nowIso()
    resourceIndexStore.upsertSourceResource({
      resourceId,
      projectPath,
      relativePath,
      absolutePath: targetPath,
      kind: toSourceResourceKind(kind),
      mimeType,
      extension: path.extname(targetPath).toLowerCase() || null,
      byteLength,
      origin: 'plan-import',
      sourceOfTruth: 'project-asset',
      createdAt: timestamp,
      updatedAt: timestamp,
      lastSeenAt: timestamp,
      metadata: {
        planId,
        importedFrom: null,
      },
    })

    resourceIndexStore.upsertResourceUsage({
      usageId: buildResourceUsageId({
        resourceId,
        ownerType: 'plan',
        ownerId: planId,
        usageKind: 'embed',
      }),
      resourceId,
      ownerType: 'plan',
      ownerId: planId,
      usageKind: 'embed',
      createdAt: timestamp,
      updatedAt: timestamp,
      metadata: {
        source: 'plan-import',
      },
    })
  } catch (error) {
    // The file is already committed. A document referencing it repairs the
    // derived source resource and usage on save or reopen.
    resourceIndexIssue = error instanceof Error ? error.message : String(error)
  }

  return {
    resourceId,
    ...(resourceIndexIssue ? { resourceIndexIssue } : {}),
    planId,
    kind,
    fileName,
    mimeType,
    byteLength,
    projectPath,
    relativePath,
    absolutePath: targetPath,
  }
}

export function applyScopedPlanPatchRecord(input: {
  planId: string
  snapshot: PlanMountSnapshot
  operations: PlanApplyPatchOperation[]
  actor?: PlanApplyPatchActor
  authorId?: string
  authorName?: string
  authorRole?: string
}): ScopedPlanPatchResult {
  const index = readIndex()
  const located = findPlan(index, input.planId)
  if (!located) {
    throw new Error('Plan not found')
  }
  const record = readPlanRecordFile(input.planId, located.entry.metadata.projectPath)
  if (!record) {
    throw new Error('Plan file not found')
  }

  const now = nowIso()
  const result = applyPlanPatch({
    plan: toUpdate(record),
    snapshot: input.snapshot,
    operations: input.operations,
    actor: input.actor,
    authorId: input.authorId,
    authorName: input.authorName,
    authorRole: input.authorRole,
    now,
  })

  if (!result.ok) {
    safeAppendPlanRevision(input.planId, record.metadata.projectPath, {
      action: 'scoped_patch_rejected',
      actor: input.actor ?? 'agent',
      summary: result.message,
      metadata: createScopedPatchRevisionMetadata({
        snapshot: input.snapshot,
        operations: input.operations,
        result,
        actor: input.actor,
        authorId: input.authorId,
        authorName: input.authorName,
        authorRole: input.authorRole,
      }),
      snapshot: toUpdate(record),
    })
    return {
      ok: false,
      planId: input.planId,
      result,
    }
  }

  const nextRecord = toRecordFromUpdate(result.plan, record)
  nextRecord.document = normalizePlanDocument(nextRecord.document, now, {
    context: nextRecord.context,
    successCriteria: nextRecord.successCriteria,
  }, nextRecord.metadata.id)
  nextRecord.metadata.updatedAt = now

  persistPlanRecord(index, {
    scope: located.scope,
    ...(located.sessionId ? { sessionId: located.sessionId } : {}),
    record: nextRecord,
  })
  writeIndex(index)
  const update = toUpdate(nextRecord)
  const revisionHistoryIssue = safeAppendPlanRevision(input.planId, nextRecord.metadata.projectPath, {
    action: 'scoped_patch',
    actor: input.actor ?? 'agent',
    summary: result.appliedOperations.map((operation) => operation.summary).join(' '),
    metadata: createScopedPatchRevisionMetadata({
      snapshot: input.snapshot,
      operations: input.operations,
      result,
      actor: input.actor,
      authorId: input.authorId,
      authorName: input.authorName,
      authorRole: input.authorRole,
      nextRevisionId: getPlanMountRevisionId(update),
    }),
    snapshot: update,
  })

  return {
    ok: true,
    planId: input.planId,
    update: revisionHistoryIssue ? { ...update, revisionHistoryIssue } : update,
    list: listPlansForLocatedPlan(located, input.planId),
    appliedOperations: result.appliedOperations,
  }
}

export function editPlanStep(input: PlanStepEditPayload) {
  const index = readIndex()
  const located = findPlan(index, input.planId)
  if (!located) {
    throw new Error('Plan not found')
  }
  const record = readPlanRecordFile(input.planId, located.entry.metadata.projectPath)
  if (!record) {
    throw new Error('Plan file not found')
  }
  const step = record.steps.find((item) => item.id === input.stepId)
  if (!step) {
    throw new Error('Step not found')
  }

  const value = resolveStepEditValue(input)

  switch (input.field) {
    case 'title': {
      const nextTitle = String(value ?? '').trim()
      step.title = nextTitle || step.title
      break
    }
    case 'description':
      step.description = typeof value === 'string' ? value : String(value ?? '')
      break
    case 'status': {
      step.status = assertPlanStepStatusInput(value)
      break
    }
    case 'affectedFiles': {
      const affectedFiles = normalizeStringList(value)
      if (affectedFiles?.length) {
        step.affectedFiles = affectedFiles
      } else {
        delete step.affectedFiles
      }
      break
    }
    case 'targetRefs': {
      const targetRefs = normalizeWorkArtifactRefs(value)
      if (targetRefs?.length) {
        step.targetRefs = targetRefs
      } else {
        delete step.targetRefs
      }
      break
    }
    case 'contextRefs': {
      const contextRefs = normalizeWorkArtifactRefs(value)
      if (contextRefs?.length) {
        step.contextRefs = contextRefs
      } else {
        delete step.contextRefs
      }
      break
    }
    case 'verificationRefs': {
      const verificationRefs = normalizeVerificationRefs(value)
      if (verificationRefs?.length) {
        step.verificationRefs = verificationRefs
      } else {
        delete step.verificationRefs
      }
      break
    }
    case 'notes':
      step.notes = typeof value === 'string' ? value : String(value ?? '')
      break
    case 'acceptanceCriteria':
      step.acceptanceCriteria = typeof value === 'string' ? value : String(value ?? '')
      break
    case 'dependencies':
      step.dependencies = parseStepDependenciesInput(value, step.id, record.steps)
      break
    case 'priority': {
      const nextPriority = parseStepPriorityInput(value)
      if (nextPriority === null) {
        delete step.priority
      } else {
        step.priority = nextPriority
      }
      break
    }
    case 'annotation_add': {
      const payload = parseAnnotationAddInput(value)
      const annotation: PlanAnnotation = {
        id: uid('annotation'),
        stepId: step.id,
        authorId: payload.authorId ?? 'user',
        authorName: payload.authorName ?? 'User',
        ...(payload.authorRole ? { authorRole: payload.authorRole } : {}),
        content: payload.content,
        ...(payload.targetRefs?.length ? { targetRefs: payload.targetRefs } : {}),
        priority: payload.priority ?? 'normal',
        createdAt: nowIso(),
        ...(payload.parentAnnotationId ? { parentAnnotationId: payload.parentAnnotationId } : {}),
      }
      step.annotations = [...(step.annotations ?? []), annotation]
      break
    }
    case 'annotation_edit': {
      const payload = parseAnnotationEditInput(value)
      step.annotations = (step.annotations ?? []).map((annotation) =>
        annotation.id === payload.annotationId
          ? (() => {
              const nextAnnotation = {
                ...annotation,
                content: payload.content,
                priority: payload.priority ?? annotation.priority,
              }
              if (payload.targetRefs !== undefined) {
                if (payload.targetRefs.length > 0) {
                  nextAnnotation.targetRefs = payload.targetRefs
                } else {
                  delete nextAnnotation.targetRefs
                }
              }
              return nextAnnotation
            })()
          : annotation,
      )
      break
    }
    case 'annotation_delete': {
      const payload = parseAnnotationDeleteInput(value)
      step.annotations = (step.annotations ?? []).filter(
        (annotation) =>
          annotation.id !== payload.annotationId &&
          annotation.parentAnnotationId !== payload.annotationId,
      )
      break
    }
  }

  record.metadata.updatedAt = nowIso()
  persistPlanRecord(index, {
    scope: located.scope,
    ...(located.sessionId ? { sessionId: located.sessionId } : {}),
    record,
  })
  writeIndex(index)
  const update = toUpdate(record)
  const revisionHistoryIssue = safeAppendPlanRevision(input.planId, record.metadata.projectPath, {
    action: `step_edit.${input.field}`,
    actor: input.actor ?? 'user',
    summary: `Step [] updated `,
    snapshot: update,
  })

  return {
    update: revisionHistoryIssue ? { ...update, revisionHistoryIssue } : update,
    list: listPlansForLocatedPlan(located, input.planId),
  }
}

export function movePlanStepRecord(input: PlanStepMovePayload) {
  const index = readIndex()
  const located = findPlan(index, input.planId)
  if (!located) {
    throw new Error('Plan not found')
  }
  const record = readPlanRecordFile(input.planId, located.entry.metadata.projectPath)
  if (!record) {
    throw new Error('Plan file not found')
  }
  const step = record.steps.find((item) => item.id === input.stepId)
  if (!step) {
    throw new Error('Step not found')
  }
  if (
    input.newParentStepId === step.id
    || (input.newParentStepId && isDescendant(record.steps, input.newParentStepId, step.id))
  ) {
    throw new Error('Cannot move a step into itself or its descendant')
  }

  const oldParentStepId = step.parentStepId ?? null
  step.parentStepId = input.newParentStepId ?? undefined

  const oldSiblings = record.steps
    .filter((item) => item.id !== step.id && (item.parentStepId ?? null) === oldParentStepId)
    .sort((left, right) => left.index - right.index)
  oldSiblings.forEach((item, index2) => { item.index = index2 })

  const newSiblings = record.steps
    .filter((item) => item.id !== step.id && (item.parentStepId ?? null) === (input.newParentStepId ?? null))
    .sort((left, right) => left.index - right.index)
  const insertAt = Math.max(0, Math.min(input.newIndex ?? newSiblings.length, newSiblings.length))
  newSiblings.splice(insertAt, 0, step)
  newSiblings.forEach((item, index2) => { item.index = index2 })

  record.metadata.updatedAt = nowIso()
  persistPlanRecord(index, {
    scope: located.scope,
    ...(located.sessionId ? { sessionId: located.sessionId } : {}),
    record,
  })
  writeIndex(index)
  const update = toUpdate(record)
  const revisionHistoryIssue = safeAppendPlanRevision(input.planId, record.metadata.projectPath, {
    action: 'step_move',
    actor: 'user',
    summary: `Step [] moved`,
    snapshot: update,
  })

  return {
    update: revisionHistoryIssue ? { ...update, revisionHistoryIssue } : update,
    list: listPlansForLocatedPlan(located, input.planId),
  }
}

export function respondPlanApproval(input: { planId: string; approved: boolean; feedback?: string }) {
  const index = readIndex()
  const located = findPlan(index, input.planId)
  if (!located) {
    throw new Error('Plan not found')
  }
  const record = readPlanRecordFile(input.planId, located.entry.metadata.projectPath)
  if (!record) {
    throw new Error('Plan file not found')
  }

  record.metadata.status = input.approved ? 'active' : 'draft'
  record.metadata.updatedAt = nowIso()
  persistPlanRecord(index, {
    scope: located.scope,
    ...(located.sessionId ? { sessionId: located.sessionId } : {}),
    record,
    active: input.approved,
  })
  if (!input.approved && located.bucket.activePlanId === input.planId) {
    located.bucket.activePlanId = null
  }
  writeIndex(index)
  const update = toUpdate(record)
  const revisionHistoryIssue = safeAppendPlanRevision(input.planId, record.metadata.projectPath, {
    action: input.approved ? 'approval.approve' : 'approval.reject',
    actor: 'user',
    summary: input.approved ? `Plan [] approved` : `Plan [] rejected`,
    snapshot: update,
  })

  return {
    update: revisionHistoryIssue ? { ...update, revisionHistoryIssue } : update,
    list: listPlansForLocatedPlan(located, input.planId),
  }
}

export function getPlanStorePathForDebug() {
  return resolvePlanStorePath()
}

export function describePlanStorage(planId?: string) {
  const location = resolveIndexStoreLocation()
  const currentProjectPath = resolveConfiguredPlanProjectPath()
  const located = planId ? findPlan(readIndex(), planId) : null
  const effectiveProjectPath = normalizeProjectPath(located?.entry.metadata.projectPath) ?? currentProjectPath
  const projectStorage = resolveProjectStoreDirs(effectiveProjectPath)
  return {
    version: PLAN_STORE_VERSION,
    format: 'json_directory_v2',
    rootDir: projectStorage.rootDir,
    indexPath: location.indexPath,
    documentsDir: projectStorage.documentsDir,
    historyDir: projectStorage.historyDir,
    legacyPath: location.legacyPath,
    currentProjectPath,
    ...(planId
      ? {
          planId,
          documentPath: resolvePlanDocumentPath(planId, effectiveProjectPath),
          revisionPath: resolvePlanHistoryPath(planId, effectiveProjectPath),
        }
      : {}),
  }
}

export function readPlanRecord(planId: string) {
  const located = findPlan(readIndex(), planId)
  const record = readPlanRecordFile(planId, located?.entry.metadata.projectPath)
  return record ? projectPlanResourceUsageIndex(record) : null
}

export function resolvePlanMediaPreviewUrl(planIdInput: string, relativePathInput: string): string {
  const planId = sanitizePlanFileName(planIdInput)
  const relativePath = relativePathInput.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.split('/').some((part) => part === '..' || part === '.')) {
    throw new Error('plan_media_path_invalid')
  }
  const index = readIndex()
  const located = findPlan(index, planIdInput)
  if (!located) throw new Error('Plan not found')
  const record = readPlanRecordFile(planIdInput, located.entry.metadata.projectPath)
  if (!record) throw new Error('Plan file not found')
  const projectPath = resolvePlanProjectPath(record)
  const assetRoot = path.resolve(resolvePlanAssetDir(planId, projectPath))
  const targetPath = path.resolve(projectPath, relativePath)
  const relativeToAssetRoot = path.relative(assetRoot, targetPath)
  if (
    !relativeToAssetRoot
    || relativeToAssetRoot === '..'
    || relativeToAssetRoot.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeToAssetRoot)
  ) throw new Error('plan_media_path_invalid')

  return issuePlanProjectMediaPreviewUrl({
    projectPath,
    ...(record.metadata.sessionId ? { sessionId: record.metadata.sessionId } : {}),
  }, targetPath)
}

/** App-index metadata only; never opens a project-backed Plan record. */
export function readPlanMetadataForAuthority(planId: string): PlanMetadataDto | null {
  const located = findPlan(readIndex(), planId)
  return located ? { ...located.entry.metadata } : null
}

export function describePlanUsageTarget(planId: string, blockId?: string | null) {
  const located = findPlan(readIndex(), planId)
  if (!located) {
    return null
  }

  const record = readPlanRecordFile(planId, located.entry.metadata.projectPath)
  if (!record) {
    return null
  }

  const ownerTitle = normalizePlanTitle(record.metadata.title) || normalizePlanTitle(located.entry.metadata.title) || null
  const summaryBlockId = typeof blockId === 'string' && blockId.trim() ? blockId.trim() : null
  const blockSummary = summaryBlockId && Array.isArray(record.document?.blocks)
    ? summarizePlanDocumentBlock(findPlanDocumentBlockById(record.document.blocks, summaryBlockId))
    : null

  return {
    ownerTitle,
    blockSummary,
  }
}

export function listPlanRevisions(planId: string, limit = 20) {
  const located = findPlan(readIndex(), planId)
  const size = Math.max(1, Math.trunc(limit) || 1)
  const revisions = []
  for (const revision of iteratePlanHistoryRevisions(planId, located?.entry.metadata.projectPath)) {
    revisions.push(revision)
    if (revisions.length >= size) break
  }
  return revisions
}

export function listPlanChangeExplain(planId: string, query: PlanChangeExplainQuery = {}) {
  const located = findPlan(readIndex(), planId)
  return createPlanChangeExplain({
    planId,
    revisions: iteratePlanHistoryRevisions(planId, located?.entry.metadata.projectPath),
    query: { ...query, limit: query.limit ?? 20 },
  })
}
