// SPDX-License-Identifier: MPL-2.0
import { guardPlanMountWriteBack } from '@shared/plans/planMountSnapshot'
import type { PlanMountWriteBackAction } from '@shared/plans/planMountSnapshot'
import { createPlanDocumentBlockRef } from '@shared/plans/planDocumentBlockIdentity'
import { getWorkObjectRefKey, normalizeWorkObjectRefPart } from '@shared/workspace/workObjectRefs'
import type {
  PlanAnnotation,
  PlanStepDto,
} from '@shared/plans/planProtocol'
import type {
  PlanDocumentDto,
  PlanUpdatePayload,
} from '@shared/chat/workbenchProtocol'
import type { VerificationRef, WorkArtifactRef } from '@shared/workspace/workContext'
import type {
  PlanApplyPatchActor,
  PlanApplyPatchAddAnnotationOperation,
  PlanApplyPatchAppendCheckpointOperation,
  PlanApplyPatchAppliedOperation,
  PlanApplyPatchInput,
  PlanApplyPatchMarkBlockAsTaskOperation,
  PlanApplyPatchOperation,
  PlanApplyPatchResult,
} from '@shared/plans/planApplyPatch'

type PlanApplyPatchFailureResult = Extract<PlanApplyPatchResult, { ok: false }>

type MutableBlock = Record<string, unknown> & {
  id?: string
  type?: string
  props?: Record<string, unknown>
  children?: MutableBlock[]
}

const PLAN_STEP_STATUSES = new Set<PlanStepDto['status']>([
  'pending',
  'in_progress',
  'completed',
  'failed',
  'skipped',
])

const PLAN_ANNOTATION_PRIORITIES = new Set<PlanAnnotation['priority']>([
  'normal',
  'notice',
  'important',
])

function normalizeText(value: string | null | undefined): string {
  return (typeof value === 'string' ? value : '').trim()
}

function isPlanStepStatus(value: unknown): value is PlanStepDto['status'] {
  return typeof value === 'string' && PLAN_STEP_STATUSES.has(value as PlanStepDto['status'])
}

function isPlanAnnotationPriority(value: unknown): value is PlanAnnotation['priority'] {
  return typeof value === 'string' && PLAN_ANNOTATION_PRIORITIES.has(value as PlanAnnotation['priority'])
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

function clonePlan(plan: PlanUpdatePayload): PlanUpdatePayload {
  return JSON.parse(JSON.stringify(plan)) as PlanUpdatePayload
}

function stableHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function operationId(operation: PlanApplyPatchOperation, index: number, now: string): string {
  return operation.id?.trim() || `plan-op-${stableHash(`${now}:${index}:${operation.type}`)}`
}

function annotationId(operation: PlanApplyPatchOperation, index: number, now: string): string {
  return `annotation-${stableHash(`${operationId(operation, index, now)}:${now}`)}`
}

function getPlanId(plan: PlanUpdatePayload): string {
  return normalizeText(plan.metadata?.id) || 'untracked-plan'
}

function getStep(plan: PlanUpdatePayload, stepId: string): PlanStepDto | null {
  return plan.steps.find((step) => step.id === stepId) ?? null
}

function getOperationStepId(operation: PlanApplyPatchOperation): string | undefined {
  return 'stepId' in operation ? normalizeText(operation.stepId) || undefined : undefined
}

function getOperationBlockId(operation: PlanApplyPatchOperation): string | undefined {
  return 'blockId' in operation ? normalizeText(operation.blockId) || undefined : undefined
}

function createUniqueStepId(plan: PlanUpdatePayload, seed: string): string {
  const existing = new Set(plan.steps.map((step) => step.id))
  const base = `step-${stableHash(seed)}`
  if (!existing.has(base)) {
    return base
  }
  let suffix = 2
  while (existing.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  return `${base}-${suffix}`
}

function nextRootStepIndex(plan: PlanUpdatePayload): number {
  const rootSteps = plan.steps.filter((step) => !step.parentStepId)
  if (rootSteps.length === 0) {
    return 0
  }
  return Math.max(...rootSteps.map((step) => step.index)) + 1
}

function createStepFromTaskBlock(input: {
  plan: PlanUpdatePayload
  operation: PlanApplyPatchMarkBlockAsTaskOperation
  index: number
  now: string
  title: string
}): PlanStepDto {
  const step: PlanStepDto = {
    id: createUniqueStepId(
      input.plan,
      `${getPlanId(input.plan)}:${operationId(input.operation, input.index, input.now)}:${input.operation.blockId}`,
    ),
    index: nextRootStepIndex(input.plan),
    title: input.title,
    status: 'pending',
    sourceBlockId: input.operation.blockId,
    ...(input.operation.targetRefs?.length ? { targetRefs: input.operation.targetRefs } : {}),
    ...(input.operation.contextRefs?.length ? { contextRefs: input.operation.contextRefs } : {}),
    ...(input.operation.verificationRefs?.length ? { verificationRefs: input.operation.verificationRefs } : {}),
  }
  input.plan.steps = [...input.plan.steps, step]
  return step
}

function getOperationAction(operation: PlanApplyPatchOperation): PlanMountWriteBackAction {
  switch (operation.type) {
    case 'update_step_status':
      return 'status'
    case 'append_checkpoint':
      return 'checkpoint'
    case 'add_annotation':
      return 'annotation'
    case 'bind_refs':
      return 'refs'
    case 'mark_block_as_task':
      return 'doc_patch'
    case 'bind_block_to_step':
      return 'doc_patch'
    case 'mark_block_as_target':
      return 'refs'
    case 'mark_block_as_context':
      return 'refs'
    case 'mark_block_as_verification':
      return 'refs'
    case 'append_checkpoint_block':
      return 'checkpoint'
  }
}

function getAdditionalGuardActions(operation: PlanApplyPatchOperation): PlanMountWriteBackAction[] {
  switch (operation.type) {
    case 'mark_block_as_task':
      return ['task_block']
    case 'mark_block_as_target':
    case 'mark_block_as_context':
    case 'mark_block_as_verification':
      return ['doc_patch']
    case 'append_checkpoint_block':
      return ['doc_patch']
    default:
      return []
  }
}

function operationChangesDocument(operation: PlanApplyPatchOperation): boolean {
  switch (operation.type) {
    case 'mark_block_as_task':
    case 'bind_block_to_step':
    case 'mark_block_as_target':
    case 'mark_block_as_context':
    case 'mark_block_as_verification':
    case 'append_checkpoint_block':
      return true
    default:
      return false
  }
}

function validateOperation(operation: PlanApplyPatchOperation): string | null {
  switch (operation.type) {
    case 'update_step_status':
      if (!normalizeText(operation.stepId) || !isPlanStepStatus(operation.status)) {
        return 'update_step_status requires stepId and a valid status.'
      }
      return null
    case 'append_checkpoint':
      if (!normalizeText(operation.stepId) || !normalizeText(operation.summary)) {
        return 'append_checkpoint requires stepId and summary.'
      }
      if (operation.priority && !isPlanAnnotationPriority(operation.priority)) {
        return 'append_checkpoint priority must be normal, notice, or important.'
      }
      return null
    case 'add_annotation':
      if (!normalizeText(operation.stepId) || !normalizeText(operation.content)) {
        return 'add_annotation requires stepId and content.'
      }
      if (operation.priority && !isPlanAnnotationPriority(operation.priority)) {
        return 'add_annotation priority must be normal, notice, or important.'
      }
      return null
    case 'bind_refs': {
      const hasRefs = Boolean(operation.targetRefs?.length || operation.contextRefs?.length || operation.verificationRefs?.length)
      if (!normalizeText(operation.stepId) || !hasRefs) {
        return 'bind_refs requires stepId and at least one refs field.'
      }
      if (operation.mode && operation.mode !== 'append' && operation.mode !== 'replace') {
        return 'bind_refs mode must be append or replace.'
      }
      return null
    }
    case 'mark_block_as_task':
      return normalizeText(operation.blockId) && normalizeText(operation.title)
        ? null
        : 'mark_block_as_task requires blockId and title.'
    case 'bind_block_to_step':
      return normalizeText(operation.blockId) && normalizeText(operation.stepId)
        ? null
        : 'bind_block_to_step requires blockId and stepId.'
    case 'mark_block_as_target':
      return normalizeText(operation.blockId) && normalizeText(operation.stepId)
        ? null
        : 'mark_block_as_target requires blockId and stepId.'
    case 'mark_block_as_context':
      return normalizeText(operation.blockId) && normalizeText(operation.stepId)
        ? null
        : 'mark_block_as_context requires blockId and stepId.'
    case 'mark_block_as_verification':
      return normalizeText(operation.blockId) && normalizeText(operation.stepId)
        ? null
        : 'mark_block_as_verification requires blockId and stepId.'
    case 'append_checkpoint_block':
      if (!normalizeText(operation.blockId) || !normalizeText(operation.stepId)) {
        return 'append_checkpoint_block requires blockId and stepId.'
      }
      if (operation.priority && !isPlanAnnotationPriority(operation.priority)) {
        return 'append_checkpoint_block priority must be normal, notice, or important.'
      }
      return null
  }
}

function mergeWorkRefs(
  current: WorkArtifactRef[] | undefined,
  next: WorkArtifactRef[] | undefined,
  mode: 'append' | 'replace',
): WorkArtifactRef[] | undefined {
  if (!next) {
    return current
  }
  if (mode === 'replace') {
    return next.length ? next : undefined
  }
  const seen = new Set<string>()
  const refs: WorkArtifactRef[] = []
  for (const ref of [...(current ?? []), ...next]) {
    const key = getWorkObjectRefKey(ref) || JSON.stringify(ref)
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    refs.push(ref)
  }
  return refs.length ? refs : undefined
}

function mergeVerificationRefs(
  current: VerificationRef[] | undefined,
  next: VerificationRef[] | undefined,
  mode: 'append' | 'replace',
): VerificationRef[] | undefined {
  if (!next) {
    return current
  }
  if (mode === 'replace') {
    return next.length ? next : undefined
  }
  const seen = new Set<string>()
  const refs: VerificationRef[] = []
  for (const ref of [...(current ?? []), ...next]) {
    const key = ref.id || JSON.stringify(ref)
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    refs.push(ref)
  }
  return refs.length ? refs : undefined
}

function findBlock(blocks: unknown[], blockId: string): MutableBlock | null {
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      continue
    }
    const candidate = block as MutableBlock
    if (candidate.id === blockId) {
      return candidate
    }
    const child = Array.isArray(candidate.children) ? findBlock(candidate.children, blockId) : null
    if (child) {
      return child
    }
  }
  return null
}

function extractBlockTextContent(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => extractBlockTextContent(item)).join(' ').trim()
  }
  if (!value || typeof value !== 'object') {
    return ''
  }
  const record = value as Record<string, unknown>
  if (typeof record.text === 'string') {
    return record.text
  }
  if ('content' in record) {
    return extractBlockTextContent(record.content)
  }
  return ''
}

function summarizeBlock(block: MutableBlock, fallback: string): string {
  const text = extractBlockTextContent(block.content).replace(/\s+/g, ' ').trim()
  if (!text) {
    return fallback
  }
  return text.length > 96 ? `${text.slice(0, 93)}...` : text
}

function createBlockVerificationRef(input: {
  plan: PlanUpdatePayload
  block: MutableBlock
  blockId: string
  step: PlanStepDto
  label?: string
  status?: VerificationRef['status']
}): VerificationRef {
  const planId = normalizeWorkObjectRefPart(input.plan.metadata?.id) || 'untracked-plan'
  const sourceRef = createPlanDocumentBlockRef({
    plan: input.plan,
    blockId: input.blockId,
    step: input.step,
    label: input.label ?? summarizeBlock(input.block, 'Plan verification block'),
    relation: 'verifies',
  })
  return {
    id: `plan-block-verification:${planId}:${input.blockId}`,
    kind: 'manual-check',
    label: input.label ?? summarizeBlock(input.block, 'Plan document verification'),
    ...(input.status ? { status: input.status } : {}),
    sourceRefs: [sourceRef],
  }
}

function ensureDocument(plan: PlanUpdatePayload, now: string): PlanDocumentDto {
  if (plan.document) {
    return plan.document
  }
  plan.document = {
    format: 'blocknote',
    blocks: [],
    updatedAt: now,
  }
  return plan.document
}

function touchPlan(plan: PlanUpdatePayload, now: string, options?: { documentChanged?: boolean }) {
  if (plan.metadata) {
    plan.metadata.updatedAt = now
  }
  if (options?.documentChanged && plan.document) {
    plan.document.updatedAt = now
  }
}

function addAnnotation(input: {
  step: PlanStepDto
  operation: PlanApplyPatchAddAnnotationOperation | PlanApplyPatchAppendCheckpointOperation
  index: number
  now: string
  authorId: string
  authorName: string
  authorRole?: string
  checkpoint?: boolean
}) {
  const content = 'content' in input.operation ? input.operation.content : input.operation.summary
  const refs = [
    ...('targetRefs' in input.operation ? input.operation.targetRefs ?? [] : []),
    ...(input.operation.sourceRefs ?? []),
  ]
  const annotation: PlanAnnotation = {
    id: annotationId(input.operation, input.index, input.now),
    stepId: input.step.id,
    authorId: input.authorId,
    authorName: input.authorName,
    ...(input.authorRole ? { authorRole: input.authorRole } : {}),
    content: input.checkpoint ? `Checkpoint: ${content}` : content,
    ...(refs.length ? { targetRefs: refs } : {}),
    priority: input.operation.priority ?? (input.checkpoint ? 'notice' : 'normal'),
    createdAt: input.now,
    ...('parentAnnotationId' in input.operation && input.operation.parentAnnotationId
      ? { parentAnnotationId: input.operation.parentAnnotationId }
      : {}),
  }
  input.step.annotations = [...(input.step.annotations ?? []), annotation]
  return annotation
}

function applyOperation(input: {
  plan: PlanUpdatePayload
  operation: PlanApplyPatchOperation
  index: number
  now: string
  actor: PlanApplyPatchActor
  authorId: string
  authorName: string
  authorRole?: string
}): PlanApplyPatchAppliedOperation | PlanApplyPatchFailureResult {
  const { plan, operation, now } = input
  const stepId = getOperationStepId(operation)
  const blockId = getOperationBlockId(operation)
  const step = stepId ? getStep(plan, stepId) : null

  if (stepId && !step) {
    return {
      ok: false,
      code: 'step_not_found',
      operationIndex: input.index,
      operationType: operation.type,
      message: `Step ${stepId} does not exist.`,
    }
  }

  switch (operation.type) {
    case 'update_step_status': {
      step!.status = operation.status
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'status',
        stepId,
        summary: `Updated step status to ${operation.status}.`,
      }
    }
    case 'append_checkpoint': {
      addAnnotation({
        step: step!,
        operation,
        index: input.index,
        now,
        authorId: input.authorId,
        authorName: input.authorName,
        ...(input.authorRole ? { authorRole: input.authorRole } : {}),
        checkpoint: true,
      })
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'checkpoint',
        stepId,
        summary: 'Appended checkpoint annotation.',
      }
    }
    case 'add_annotation': {
      addAnnotation({
        step: step!,
        operation,
        index: input.index,
        now,
        authorId: input.authorId,
        authorName: input.authorName,
        ...(input.authorRole ? { authorRole: input.authorRole } : {}),
      })
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'annotation',
        stepId,
        summary: 'Added Plan annotation.',
      }
    }
    case 'bind_refs': {
      const mode = operation.mode ?? 'append'
      step!.targetRefs = mergeWorkRefs(step!.targetRefs, operation.targetRefs, mode)
      step!.contextRefs = mergeWorkRefs(step!.contextRefs, operation.contextRefs, mode)
      step!.verificationRefs = mergeVerificationRefs(step!.verificationRefs, operation.verificationRefs, mode)
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'refs',
        stepId,
        summary: `Bound Plan step refs using ${mode} mode.`,
      }
    }
    case 'mark_block_as_task': {
      const document = ensureDocument(plan, now)
      const block = findBlock(document.blocks, operation.blockId)
      if (!block) {
        return {
          ok: false,
          code: 'block_not_found',
          operationIndex: input.index,
          operationType: operation.type,
          message: `Block ${operation.blockId} does not exist.`,
        }
      }
      const boundStep = step ?? createStepFromTaskBlock({
        plan,
        operation,
        index: input.index,
        now,
        title: operation.title,
      })
      boundStep.sourceBlockId = operation.blockId
      block.props = {
        ...(block.props ?? {}),
        sourceStepId: boundStep.id,
        hbsTask: {
          title: operation.title,
          stepId: boundStep.id,
          ...(operation.targetRefs?.length ? { targetRefs: operation.targetRefs } : {}),
          ...(operation.contextRefs?.length ? { contextRefs: operation.contextRefs } : {}),
          ...(operation.verificationRefs?.length ? { verificationRefs: operation.verificationRefs } : {}),
          ...(operation.sourceRefs?.length ? { sourceRefs: operation.sourceRefs } : {}),
          markedAt: now,
        },
      }
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: step ? 'doc_patch' : 'task_block',
        stepId: boundStep.id,
        blockId,
        summary: step
          ? 'Marked Plan document block as a task candidate.'
          : 'Created Plan step from document task block.',
      }
    }
    case 'bind_block_to_step': {
      const document = ensureDocument(plan, now)
      const block = findBlock(document.blocks, operation.blockId)
      if (!block) {
        return {
          ok: false,
          code: 'block_not_found',
          operationIndex: input.index,
          operationType: operation.type,
          message: `Block ${operation.blockId} does not exist.`,
        }
      }
      step!.sourceBlockId = operation.blockId
      block.props = {
        ...(block.props ?? {}),
        sourceStepId: operation.stepId,
        hbsBinding: {
          kind: 'source',
          stepId: operation.stepId,
          title: operation.title ?? summarizeBlock(block, 'Plan block binding'),
          ...(operation.sourceRefs?.length ? { sourceRefs: operation.sourceRefs } : {}),
          boundAt: now,
        },
      }
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'doc_patch',
        stepId,
        blockId,
        summary: 'Bound Plan document block to step.',
      }
    }
    case 'mark_block_as_target': {
      const document = ensureDocument(plan, now)
      const block = findBlock(document.blocks, operation.blockId)
      if (!block) {
        return {
          ok: false,
          code: 'block_not_found',
          operationIndex: input.index,
          operationType: operation.type,
          message: `Block ${operation.blockId} does not exist.`,
        }
      }
      const label = operation.label ?? summarizeBlock(block, 'Plan target block')
      const blockRef = createPlanDocumentBlockRef({
        plan,
        blockId: operation.blockId,
        step,
        label,
        relation: 'targets',
      })
      step!.targetRefs = mergeWorkRefs(step!.targetRefs, [blockRef], 'append')
      block.props = {
        ...(block.props ?? {}),
        sourceStepId: operation.stepId,
        hbsTarget: {
          stepId: operation.stepId,
          ref: blockRef.ref,
          label,
          ...(operation.sourceRefs?.length ? { sourceRefs: operation.sourceRefs } : {}),
          markedAt: now,
        },
      }
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'refs',
        stepId,
        blockId,
        summary: 'Marked Plan document block as step target.',
      }
    }
    case 'mark_block_as_context': {
      const document = ensureDocument(plan, now)
      const block = findBlock(document.blocks, operation.blockId)
      if (!block) {
        return {
          ok: false,
          code: 'block_not_found',
          operationIndex: input.index,
          operationType: operation.type,
          message: `Block ${operation.blockId} does not exist.`,
        }
      }
      const label = operation.label ?? summarizeBlock(block, 'Plan context block')
      const blockRef = createPlanDocumentBlockRef({
        plan,
        blockId: operation.blockId,
        step,
        label,
        relation: 'documents',
      })
      step!.contextRefs = mergeWorkRefs(step!.contextRefs, [blockRef], 'append')
      block.props = {
        ...(block.props ?? {}),
        sourceStepId: operation.stepId,
        hbsContext: {
          stepId: operation.stepId,
          ref: blockRef.ref,
          label,
          ...(operation.sourceRefs?.length ? { sourceRefs: operation.sourceRefs } : {}),
          markedAt: now,
        },
      }
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'refs',
        stepId,
        blockId,
        summary: 'Marked Plan document block as step context.',
      }
    }
    case 'mark_block_as_verification': {
      const document = ensureDocument(plan, now)
      const block = findBlock(document.blocks, operation.blockId)
      if (!block) {
        return {
          ok: false,
          code: 'block_not_found',
          operationIndex: input.index,
          operationType: operation.type,
          message: `Block ${operation.blockId} does not exist.`,
        }
      }
      const verificationRef = createBlockVerificationRef({
        plan,
        block,
        blockId: operation.blockId,
        step: step!,
        ...(operation.label ? { label: operation.label } : {}),
        ...(operation.status ? { status: operation.status } : {}),
      })
      step!.verificationRefs = mergeVerificationRefs(step!.verificationRefs, [verificationRef], 'append')
      block.props = {
        ...(block.props ?? {}),
        sourceStepId: operation.stepId,
        hbsVerification: {
          stepId: operation.stepId,
          verificationRefId: verificationRef.id,
          ref: verificationRef.sourceRefs?.[0]?.ref,
          label: verificationRef.label,
          ...(operation.sourceRefs?.length ? { sourceRefs: operation.sourceRefs } : {}),
          markedAt: now,
        },
      }
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'refs',
        stepId,
        blockId,
        summary: 'Marked Plan document block as verification evidence.',
      }
    }
    case 'append_checkpoint_block': {
      const document = ensureDocument(plan, now)
      const block = findBlock(document.blocks, operation.blockId)
      if (!block) {
        return {
          ok: false,
          code: 'block_not_found',
          operationIndex: input.index,
          operationType: operation.type,
          message: `Block ${operation.blockId} does not exist.`,
        }
      }
      const fallbackSummary = summarizeBlock(block, 'Plan checkpoint block')
      const summary = normalizeText(operation.summary) || fallbackSummary
      const blockRef = createPlanDocumentBlockRef({
        plan,
        blockId: operation.blockId,
        step,
        label: summary,
        relation: 'documents',
      })
      const checkpointOperation: PlanApplyPatchAppendCheckpointOperation = {
        ...operation,
        type: 'append_checkpoint',
        summary,
        targetRefs: [blockRef],
      }
      const annotation = addAnnotation({
        step: step!,
        operation: checkpointOperation,
        index: input.index,
        now,
        authorId: input.authorId,
        authorName: input.authorName,
        ...(input.authorRole ? { authorRole: input.authorRole } : {}),
        checkpoint: true,
      })
      block.props = {
        ...(block.props ?? {}),
        sourceStepId: operation.stepId,
        hbsCheckpoint: {
          stepId: operation.stepId,
          annotationId: annotation.id,
          ref: blockRef.ref,
          summary,
          ...(operation.sourceRefs?.length ? { sourceRefs: operation.sourceRefs } : {}),
          markedAt: now,
        },
      }
      return {
        id: operationId(operation, input.index, now),
        type: operation.type,
        action: 'checkpoint',
        stepId,
        blockId,
        summary: 'Appended checkpoint annotation from Plan document block.',
      }
    }
  }
}

export function applyPlanPatch(input: PlanApplyPatchInput): PlanApplyPatchResult {
  if (input.operations.length === 0) {
    return {
      ok: false,
      code: 'empty_operations',
      message: 'plan.apply_patch requires at least one operation.',
    }
  }

  const now = isoString(input.now)
  const planId = getPlanId(input.plan)
  const draft = clonePlan(input.plan)
  const appliedOperations: PlanApplyPatchAppliedOperation[] = []
  let documentChanged = false

  for (const [index, operation] of input.operations.entries()) {
    const validationError = validateOperation(operation)
    if (validationError) {
      return {
        ok: false,
        code: 'invalid_operation',
        operationIndex: index,
        operationType: operation.type,
        message: validationError,
      }
    }

    const action = getOperationAction(operation)
    const guard = guardPlanMountWriteBack(input.snapshot, {
      planId,
      plan: input.plan,
      action,
      stepId: getOperationStepId(operation),
      blockId: getOperationBlockId(operation),
      requireDetailStep: action === 'status',
    })
    if (!guard.ok) {
      return {
        ok: false,
        code: 'guard_rejected',
        operationIndex: index,
        operationType: operation.type,
        message: guard.message,
        guard,
        recoveryPolicy: guard.recoveryPolicy,
      }
    }

    for (const extraAction of getAdditionalGuardActions(operation)) {
      const extraGuard = guardPlanMountWriteBack(input.snapshot, {
        planId,
        plan: input.plan,
        action: extraAction,
        stepId: getOperationStepId(operation),
        blockId: getOperationBlockId(operation),
      })
      if (!extraGuard.ok) {
        return {
          ok: false,
          code: 'guard_rejected',
          operationIndex: index,
          operationType: operation.type,
          message: extraGuard.message,
          guard: extraGuard,
          recoveryPolicy: extraGuard.recoveryPolicy,
        }
      }
    }

    const result = applyOperation({
      plan: draft,
      operation,
      index,
      now,
      actor: input.actor ?? 'agent',
      authorId: input.authorId ?? input.actor ?? 'agent',
      authorName: input.authorName ?? 'Agent',
      ...(input.authorRole ? { authorRole: input.authorRole } : {}),
    })
    if ('ok' in result) {
      return result
    }
    documentChanged = documentChanged || operationChangesDocument(operation)
    appliedOperations.push(result)
  }

  touchPlan(draft, now, { documentChanged })
  return {
    ok: true,
    plan: draft,
    appliedOperations,
  }
}
