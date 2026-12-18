// SPDX-License-Identifier: MPL-2.0
import type {
  PlanRevisionDto,
  PlanRevisionMetadataDto,
  PlanRevisionOperationDto,
} from '@shared/chat/workbenchProtocol'
import type {
  PlanChangeExplainEntry,
  PlanChangeExplainOperation,
  PlanChangeExplainQuery,
  PlanChangeExplainResult,
  PlanChangeExplainResultKind,
} from '@shared/plans/planChangeExplain'

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function compactObject<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null && entry !== ''),
  ) as Partial<T>
}

function normalizeOperation(operation: PlanRevisionOperationDto): PlanChangeExplainOperation {
  return compactObject({
    id: normalizeText(operation.id) || undefined,
    type: normalizeText(operation.type) || 'unknown',
    action: normalizeText(operation.action) || undefined,
    stepId: normalizeText(operation.stepId) || undefined,
    blockId: normalizeText(operation.blockId) || undefined,
    summary: normalizeText(operation.summary) || undefined,
  }) as PlanChangeExplainOperation
}

function getResult(revision: PlanRevisionDto, metadata: PlanRevisionMetadataDto | undefined): PlanChangeExplainResultKind {
  if (metadata?.result === 'applied' || metadata?.result === 'rejected') {
    return metadata.result
  }
  if (/rejected/iu.test(revision.action)) {
    return 'rejected'
  }
  return revision.action === 'scoped_patch' ? 'applied' : 'recorded'
}

function getOperations(metadata: PlanRevisionMetadataDto | undefined): PlanChangeExplainOperation[] {
  const operations = metadata?.appliedOperations?.length
    ? metadata.appliedOperations
    : metadata?.requestedOperations ?? []
  return operations.map(normalizeOperation)
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>()
  const output: string[] = []
  for (const value of values) {
    const normalized = normalizeText(value)
    if (!normalized || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    output.push(normalized)
  }
  return output
}

function createEntry(revision: PlanRevisionDto): PlanChangeExplainEntry {
  const metadata = revision.metadata
  const operations = getOperations(metadata)
  const stepIds = uniqueStrings([
    metadata?.rootStepId,
    ...operations.map((operation) => operation.stepId),
  ])
  const blockIds = uniqueStrings([
    metadata?.rootBlockId,
    ...operations.map((operation) => operation.blockId),
  ])

  return compactObject({
    revisionId: revision.id,
    planId: revision.planId,
    action: revision.action,
    recordedAt: revision.recordedAt,
    actor: revision.actor,
    result: getResult(revision, metadata),
    summary: normalizeText(revision.summary) || undefined,
    mountId: normalizeText(metadata?.mountId) || undefined,
    sessionId: normalizeText(metadata?.sessionId) || undefined,
    agentId: normalizeText(metadata?.agentId) || undefined,
    agentName: normalizeText(metadata?.agentName) || undefined,
    scopeKind: normalizeText(metadata?.scopeKind) || undefined,
    rootStepId: normalizeText(metadata?.rootStepId) || undefined,
    rootBlockId: normalizeText(metadata?.rootBlockId) || undefined,
    baseRevisionId: normalizeText(metadata?.baseRevisionId) || undefined,
    nextRevisionId: normalizeText(metadata?.nextRevisionId) || undefined,
    authorId: normalizeText(metadata?.authorId) || undefined,
    authorName: normalizeText(metadata?.authorName) || undefined,
    authorRole: normalizeText(metadata?.authorRole) || undefined,
    guardCode: normalizeText(metadata?.guard?.code) || undefined,
    guardMessage: normalizeText(metadata?.guard?.message) || undefined,
    operationIndex: typeof metadata?.operationIndex === 'number' ? metadata.operationIndex : undefined,
    operationType: normalizeText(metadata?.operationType) || undefined,
    stepIds,
    blockIds,
    operations,
  }) as PlanChangeExplainEntry
}

function matchesQuery(entry: PlanChangeExplainEntry, query: PlanChangeExplainQuery): boolean {
  const stepId = normalizeText(query.stepId)
  if (stepId && !entry.stepIds.includes(stepId)) {
    return false
  }
  const blockId = normalizeText(query.blockId)
  if (blockId && !entry.blockIds.includes(blockId)) {
    return false
  }
  const sessionId = normalizeText(query.sessionId)
  if (sessionId && entry.sessionId !== sessionId) {
    return false
  }
  const agentId = normalizeText(query.agentId)
  if (agentId && entry.agentId !== agentId) {
    return false
  }
  if (query.actor && entry.actor !== query.actor) {
    return false
  }
  if (query.result && entry.result !== query.result) {
    return false
  }
  return true
}

export function createPlanChangeExplain(input: {
  planId: string
  revisions: Iterable<PlanRevisionDto>
  query?: PlanChangeExplainQuery
}): PlanChangeExplainResult {
  const query = input.query ?? {}
  const entries: PlanChangeExplainEntry[] = []
  const limit = Math.max(1, Math.trunc(query.limit ?? Number.POSITIVE_INFINITY) || 1)
  let total = 0, applied = 0, rejected = 0
  for (const revision of input.revisions) {
    const entry = createEntry(revision)
    total += 1
    if (entry.result === 'applied') applied += 1
    if (entry.result === 'rejected') rejected += 1
    if (entries.length < limit && matchesQuery(entry, query)) entries.push(entry)
  }

  return {
    planId: input.planId,
    entries,
    summary: {
      total,
      applied,
      rejected,
      filtered: entries.length,
    },
  }
}
