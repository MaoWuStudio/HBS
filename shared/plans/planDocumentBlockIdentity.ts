// SPDX-License-Identifier: MPL-2.0
import {
  getWorkObjectRefKey,
  normalizeWorkObjectBlockIds,
  normalizeWorkObjectRefPart,
  parseWorkObjectRefAddress,
} from '../workspace/workObjectRefs'
import type {
  PlanAnnotation,
  PlanStepDto,
} from './planProtocol'
import type { PlanUpdatePayload } from '../chat/workbenchProtocol'
import type { VerificationRef, WorkArtifactRef } from '../workspace/workContext'

export type PlanDocumentBlockIdentitySource = 'explicit' | 'generated'

export type PlanDocumentStepBlockRefRole =
  | 'source'
  | 'target'
  | 'context'
  | 'verification'
  | 'checkpoint'

export type PlanDocumentStepBlockRefSource =
  | 'step-source'
  | 'step-target-ref'
  | 'step-context-ref'
  | 'step-verification-ref'
  | 'checkpoint-annotation'

export interface PlanDocumentBlockIdentity {
  blockId: string
  sourceBlockId: string
  type: string
  depth: number
  path: string
  identitySource: PlanDocumentBlockIdentitySource
  text?: string
  parentBlockId?: string
}

export interface EnsurePlanDocumentBlockIdentitiesResult {
  blocks: unknown[]
  identities: PlanDocumentBlockIdentity[]
  changed: boolean
}

export interface PlanDocumentStepBlockRef {
  role: PlanDocumentStepBlockRefRole
  source: PlanDocumentStepBlockRefSource
  stepId: string
  blockId: string
  ref?: string
  label?: string
  verificationRefId?: string
  verificationStatus?: VerificationRef['status']
  annotationId?: string
}

export interface PlanDocumentBlockRefIndex {
  planId: string
  refs: PlanDocumentStepBlockRef[]
  byBlockId: Record<string, PlanDocumentStepBlockRef[]>
  byStepId: Record<string, PlanDocumentStepBlockRef[]>
  byRef: Record<string, PlanDocumentStepBlockRef[]>
}

type MutableBlock = Record<string, unknown> & {
  id?: string
  type?: string
  content?: unknown
  children?: unknown[]
  props?: Record<string, unknown>
}

function stableHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeHashText(value: unknown): string {
  return normalizeText(value).replace(/\s+/g, ' ').toLowerCase()
}

function sanitizeIdPart(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

function getPlanId(plan: PlanUpdatePayload): string {
  return normalizeText(plan.metadata?.id) || 'untracked-plan'
}

function getPlanTitle(plan: PlanUpdatePayload): string | undefined {
  return normalizeText(plan.metadata?.title) || undefined
}

function readInlineText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(readInlineText).join(' ').trim()
  }
  if (!value || typeof value !== 'object') {
    return ''
  }
  const record = value as Record<string, unknown>
  if (typeof record.text === 'string') {
    return record.text
  }
  if ('content' in record) {
    return readInlineText(record.content)
  }
  return ''
}

export function readPlanDocumentBlockText(block: { content?: unknown }): string | undefined {
  const text = readInlineText(block.content).replace(/\s+/g, ' ').trim()
  return text || undefined
}

export function createStablePlanDocumentBlockId(input: {
  planId?: string | null
  path: string
  type?: string | null
  text?: string | null
  idPrefix?: string | null
}): string {
  const planId = normalizeWorkObjectRefPart(input.planId) || 'untracked-plan'
  const prefix = normalizeWorkObjectRefPart(input.idPrefix) || 'plan-block'
  const hash = stableHash([
    planId,
    normalizeWorkObjectRefPart(input.path),
    normalizeWorkObjectRefPart(input.type),
    normalizeHashText(input.text),
  ].join('\n'))
  const safePlanId = sanitizeIdPart(planId) || 'plan'
  return `${prefix}-${safePlanId}-${hash}`
}

export function ensurePlanDocumentBlockIdentities(input: {
  planId?: string | null
  blocks?: readonly unknown[] | null
  idPrefix?: string | null
}): EnsurePlanDocumentBlockIdentitiesResult {
  const planId = normalizeWorkObjectRefPart(input.planId) || 'untracked-plan'
  const identities: PlanDocumentBlockIdentity[] = []
  let changed = false

  const visit = (
    value: unknown,
    path: string,
    depth: number,
    parentBlockId: string | undefined,
  ): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return value
    }

    const block = value as MutableBlock
    const type = normalizeText(block.type) || 'paragraph'
    const existingBlockId = normalizeText(block.id)
    const text = readPlanDocumentBlockText(block)
    const blockId = existingBlockId || createStablePlanDocumentBlockId({
      planId,
      path,
      type,
      text,
      idPrefix: input.idPrefix,
    })
    const nextBlock: MutableBlock = {
      ...block,
      id: blockId,
    }
    if (!existingBlockId) {
      changed = true
    }

    identities.push({
      blockId,
      sourceBlockId: blockId,
      type,
      depth,
      path,
      identitySource: existingBlockId ? 'explicit' : 'generated',
      ...(text ? { text } : {}),
      ...(parentBlockId ? { parentBlockId } : {}),
    })

    if (Array.isArray(block.children)) {
      nextBlock.children = block.children.map((child, index) =>
        visit(child, `${path}.${index}`, depth + 1, blockId),
      )
    }

    return nextBlock
  }

  const blocks = (input.blocks ?? []).map((block, index) => visit(block, String(index), 0, undefined))
  return { blocks, identities, changed }
}

export function createPlanStepRef(plan: PlanUpdatePayload, step: PlanStepDto | null | undefined): string | undefined {
  const planId = normalizeWorkObjectRefPart(plan.metadata?.id)
  if (!planId || !step?.id) {
    return undefined
  }
  return `plan-step:${planId}#${step.id}`
}

export function createPlanDocumentBlockRef(input: {
  plan: PlanUpdatePayload
  blockId: string
  step?: PlanStepDto | null
  label?: string
  relation?: WorkArtifactRef['relation']
}): WorkArtifactRef {
  const planId = normalizeWorkObjectRefPart(input.plan.metadata?.id) || 'untracked-plan'
  const blockId = normalizeWorkObjectRefPart(input.blockId)
  const ref = `plan-document-node:${planId}#${blockId}`
  const planTitle = getPlanTitle(input.plan)
  const parentRef = createPlanStepRef(input.plan, input.step ?? null)
  return {
    kind: 'plan-document-node',
    ref,
    id: blockId,
    blockId,
    ...(planTitle ? { label: input.label ?? planTitle } : input.label ? { label: input.label } : {}),
    ...(input.plan.metadata?.projectPath ? { path: input.plan.metadata.projectPath } : {}),
    ...(parentRef ? { parentRef } : {}),
    ...(input.relation ? { relation: input.relation } : {}),
  }
}

export function createPlanDocumentSelectionRef(input: {
  plan: PlanUpdatePayload
  blockIds: readonly string[]
  runId?: string | null
  step?: PlanStepDto | null
  label?: string
  relation?: WorkArtifactRef['relation']
}): WorkArtifactRef | null {
  const blockIds = normalizeWorkObjectBlockIds(input.blockIds)
  if (!blockIds.length) {
    return null
  }
  const planId = normalizeWorkObjectRefPart(input.plan.metadata?.id) || 'untracked-plan'
  const runId = normalizeWorkObjectRefPart(input.runId)
    || `selection-${stableHash(`${planId}:${blockIds.join(',')}`)}`
  const planTitle = getPlanTitle(input.plan)
  const parentRef = createPlanStepRef(input.plan, input.step ?? null)
  return {
    kind: 'plan-document-selection',
    ref: `plan-document-selection:${planId}#${runId}`,
    id: runId,
    runId,
    blockIds,
    ...(planTitle ? { label: input.label ?? planTitle } : input.label ? { label: input.label } : {}),
    ...(input.plan.metadata?.projectPath ? { path: input.plan.metadata.projectPath } : {}),
    ...(parentRef ? { parentRef } : {}),
    ...(input.relation ? { relation: input.relation } : {}),
  }
}

export function getPlanDocumentBlockIdsFromRef(ref: WorkArtifactRef, planId: string): string[] {
  if (ref.kind !== 'plan-document-node' && ref.kind !== 'plan-document-selection') {
    return []
  }

  const explicitIds = normalizeWorkObjectBlockIds([
    ...(ref.blockIds ?? []),
    ...(ref.blockId ? [ref.blockId] : []),
  ])
  if (explicitIds.length) {
    return explicitIds
  }

  const address = parseWorkObjectRefAddress(ref.ref)
  if (
    ref.kind === 'plan-document-node'
    && address?.fragment
    && (!address.primary || normalizeWorkObjectRefPart(address.primary) === normalizeWorkObjectRefPart(planId))
  ) {
    return [address.fragment]
  }
  return []
}

function pushRef(index: PlanDocumentBlockRefIndex, ref: PlanDocumentStepBlockRef) {
  index.refs.push(ref)
  index.byBlockId[ref.blockId] = [...(index.byBlockId[ref.blockId] ?? []), ref]
  index.byStepId[ref.stepId] = [...(index.byStepId[ref.stepId] ?? []), ref]
  if (ref.ref) {
    index.byRef[ref.ref] = [...(index.byRef[ref.ref] ?? []), ref]
  }
}

function pushRefsForWorkRefs(input: {
  index: PlanDocumentBlockRefIndex
  refs: WorkArtifactRef[] | undefined
  planId: string
  step: PlanStepDto
  role: PlanDocumentStepBlockRefRole
  source: PlanDocumentStepBlockRefSource
  label?: string
  verificationRef?: VerificationRef
}) {
  const seen = new Set<string>()
  for (const workRef of input.refs ?? []) {
    const refKey = getWorkObjectRefKey(workRef)
    for (const blockId of getPlanDocumentBlockIdsFromRef(workRef, input.planId)) {
      const key = [input.role, input.source, input.step.id, blockId, refKey].join(':')
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
      pushRef(input.index, {
        role: input.role,
        source: input.source,
        stepId: input.step.id,
        blockId,
        ...(workRef.ref ? { ref: workRef.ref } : {}),
        ...(input.label ?? workRef.label ? { label: input.label ?? workRef.label } : {}),
        ...(input.verificationRef?.id ? { verificationRefId: input.verificationRef.id } : {}),
        ...(input.verificationRef?.status ? { verificationStatus: input.verificationRef.status } : {}),
      })
    }
  }
}

function isCheckpointAnnotation(annotation: PlanAnnotation): boolean {
  return /^checkpoint:/iu.test(annotation.content.trim())
}

export function createPlanDocumentBlockRefIndex(plan: PlanUpdatePayload): PlanDocumentBlockRefIndex {
  const planId = getPlanId(plan)
  const index: PlanDocumentBlockRefIndex = {
    planId,
    refs: [],
    byBlockId: {},
    byStepId: {},
    byRef: {},
  }

  for (const step of plan.steps) {
    const sourceBlockId = normalizeText(step.sourceBlockId)
    if (sourceBlockId) {
      pushRef(index, {
        role: 'source',
        source: 'step-source',
        stepId: step.id,
        blockId: sourceBlockId,
        label: normalizeText(step.title) || undefined,
      })
    }

    pushRefsForWorkRefs({
      index,
      refs: step.targetRefs,
      planId,
      step,
      role: 'target',
      source: 'step-target-ref',
    })
    pushRefsForWorkRefs({
      index,
      refs: step.contextRefs,
      planId,
      step,
      role: 'context',
      source: 'step-context-ref',
    })

    for (const verificationRef of step.verificationRefs ?? []) {
      pushRefsForWorkRefs({
        index,
        refs: verificationRef.sourceRefs,
        planId,
        step,
        role: 'verification',
        source: 'step-verification-ref',
        label: verificationRef.label,
        verificationRef,
      })
    }

    for (const annotation of step.annotations ?? []) {
      if (!isCheckpointAnnotation(annotation)) {
        continue
      }
      pushRefsForWorkRefs({
        index,
        refs: annotation.targetRefs,
        planId,
        step,
        role: 'checkpoint',
        source: 'checkpoint-annotation',
        label: annotation.content.replace(/^checkpoint:\s*/iu, '').trim() || annotation.content,
      })
      for (const ref of index.refs) {
        if (
          ref.stepId === step.id
          && ref.role === 'checkpoint'
          && ref.source === 'checkpoint-annotation'
          && !ref.annotationId
        ) {
          ref.annotationId = annotation.id
        }
      }
    }
  }

  return index
}
