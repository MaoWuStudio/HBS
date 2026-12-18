// SPDX-License-Identifier: MPL-2.0
import type { WorkArtifactRef, WorkArtifactRefKind } from './workContext'

export type WorkObjectRefKind = WorkArtifactRefKind | (string & {})

export interface WorkObjectRef {
  kind: WorkObjectRefKind
  ref: string
  id?: string
  path?: string
  title?: string
  workspacePath?: string
  parentRef?: string
  runId?: string
  blockId?: string
  blockIds?: string[]
  source?: string
}

export interface WorkObjectRefIdentityLike {
  kind?: string
  ref?: string
  id?: string
  path?: string
  title?: string
  workspacePath?: string
  workspaceId?: string
  projectId?: string
  parentRef?: string
  runId?: string
  blockId?: string
  blockIds?: readonly string[]
  source?: string
}

export interface CreateBlockSelectionRefsInput {
  selectionKind: WorkObjectRefKind
  nodeKind: WorkObjectRefKind
  selectionPrimary?: string
  nodePrimary?: string
  parentRef?: string
  path?: string
  title?: string
  workspacePath?: string
  runId?: string
  blockIds?: readonly string[]
}

export interface ParsedWorkObjectRefAddress {
  ref: string
  kind?: WorkObjectRefKind
  primary?: string
  fragment?: string
}

function compactObject<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null && entry !== ''),
  ) as Partial<T>
}

export function normalizeWorkObjectRefPart(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function normalizeWorkObjectBlockIds(blockIds: readonly string[] | null | undefined): string[] {
  return [...new Set(
    (blockIds ?? [])
      .map((blockId) => normalizeWorkObjectRefPart(blockId))
      .filter(Boolean),
  )]
}

export function parseWorkObjectRefAddress(value: unknown): ParsedWorkObjectRefAddress | null {
  const ref = normalizeWorkObjectRefPart(value)
  if (!ref) return null
  const separatorIndex = ref.indexOf(':')
  const kind = separatorIndex >= 0
    ? normalizeWorkObjectRefPart(ref.slice(0, separatorIndex)) as WorkObjectRefKind
    : undefined
  const address = separatorIndex >= 0 ? ref.slice(separatorIndex + 1) : ref
  const fragmentIndex = address.indexOf('#')
  const primary = normalizeWorkObjectRefPart(fragmentIndex >= 0 ? address.slice(0, fragmentIndex) : address)
  const fragment = fragmentIndex >= 0 ? normalizeWorkObjectRefPart(address.slice(fragmentIndex + 1)) : ''
  return compactObject({
    ref,
    kind,
    primary,
    fragment,
  }) as ParsedWorkObjectRefAddress
}

export function getWorkObjectRefAddressPrimary(
  ref: WorkObjectRefIdentityLike | null | undefined,
): string | undefined {
  if (!ref) return undefined
  return normalizeWorkObjectRefPart(ref.path)
    || parseWorkObjectRefAddress(ref.ref)?.primary
    || parseWorkObjectRefAddress(ref.id)?.primary
}

export function getWorkObjectRefAddressFragment(
  ref: WorkObjectRefIdentityLike | null | undefined,
): string | undefined {
  if (!ref) return undefined
  return normalizeWorkObjectRefPart(ref.blockId)
    || parseWorkObjectRefAddress(ref.ref)?.fragment
    || parseWorkObjectRefAddress(ref.id)?.fragment
}

export function getWorkObjectRefDocumentPath(
  ref: WorkObjectRefIdentityLike | null | undefined,
): string | undefined {
  if (
    ref?.kind !== 'document'
    && ref?.kind !== 'document-annotation'
    && ref?.kind !== 'document-selection'
    && ref?.kind !== 'document-node'
    && ref?.kind !== 'plan-document-selection'
    && ref?.kind !== 'plan-document-node'
  ) {
    return undefined
  }
  return getWorkObjectRefAddressPrimary(ref)
}

export function getWorkObjectRefIdentityTokens(
  ref: WorkObjectRefIdentityLike | null | undefined,
): string[] {
  if (!ref) return []
  const parsedRef = parseWorkObjectRefAddress(ref.ref)
  const parsedParentRef = parseWorkObjectRefAddress(ref.parentRef)
  return [...new Set([
    ref.ref,
    ref.id,
    ref.path,
    ref.parentRef,
    ref.workspacePath,
    ref.workspaceId,
    ref.projectId,
    ref.runId,
    ref.blockId,
    ...(ref.blockIds ?? []),
    parsedRef?.primary,
    parsedRef?.fragment,
    parsedParentRef?.primary,
    parsedParentRef?.fragment,
  ].map(normalizeWorkObjectRefPart).filter(Boolean))]
}

export function createWorkObjectRef(
  kind: WorkObjectRefKind,
  primary: string | undefined,
  details: Omit<WorkObjectRef, 'kind' | 'ref'> = {},
  fragment?: string,
): WorkObjectRef | null {
  const normalizedPrimary = normalizeWorkObjectRefPart(primary)
  if (!normalizedPrimary) return null
  const normalizedFragment = normalizeWorkObjectRefPart(fragment)
  return compactObject({
    kind,
    ref: `${kind}:${normalizedPrimary}${normalizedFragment ? `#${normalizedFragment}` : ''}`,
    ...details,
  }) as WorkObjectRef
}

export function dedupeWorkObjectRefs<T extends WorkObjectRef>(
  refs: Array<T | null | undefined>,
): T[] {
  const seen = new Set<string>()
  const result: T[] = []
  for (const ref of refs) {
    if (!ref?.ref || seen.has(ref.ref)) continue
    seen.add(ref.ref)
    result.push(ref)
  }
  return result
}

export function getWorkObjectRefKey(
  ref: (Partial<WorkObjectRef> & Partial<WorkArtifactRef>) | null | undefined,
): string {
  if (!ref?.kind) return ''
  const explicitRef = normalizeWorkObjectRefPart(ref.ref)
  if (explicitRef) return explicitRef
  const primary = normalizeWorkObjectRefPart(ref.path)
    || normalizeWorkObjectRefPart(ref.id)
    || normalizeWorkObjectRefPart(ref.projectId)
  if (primary) {
    const fragment = ref.kind === 'document-node' || ref.kind === 'plan-document-node'
      ? normalizeWorkObjectRefPart(ref.blockId)
      : ref.kind === 'document-selection' || ref.kind === 'plan-document-selection'
        ? normalizeWorkObjectRefPart(ref.runId)
        : ''
    return `${ref.kind}:${primary}${fragment ? `#${fragment}` : ''}`
  }
  return [
    ref.kind,
    normalizeWorkObjectRefPart(ref.blockId),
  ].filter(Boolean).join(':')
}

export function createBlockSelectionObjectRefs(input: CreateBlockSelectionRefsInput): WorkObjectRef[] {
  const blockIds = normalizeWorkObjectBlockIds(input.blockIds)
  const selectionRef = input.runId
    ? createWorkObjectRef(input.selectionKind, input.selectionPrimary ?? input.runId, {
        path: input.path,
        title: input.title,
        workspacePath: input.workspacePath,
        parentRef: input.parentRef,
        runId: input.runId,
        blockIds: blockIds.length ? blockIds : undefined,
      }, input.runId)
    : null
  const nodeRefs = input.nodePrimary
    ? blockIds.map((blockId) =>
        createWorkObjectRef(input.nodeKind, input.nodePrimary, {
          path: input.path,
          title: input.title,
          workspacePath: input.workspacePath,
          parentRef: selectionRef?.ref ?? input.parentRef,
          blockId,
        }, blockId),
      )
    : []
  return dedupeWorkObjectRefs([selectionRef, ...nodeRefs])
}

export function createWorkspaceWorkObjectRef(input: {
  id?: string
  name?: string
  path?: string
} | null | undefined): WorkObjectRef | null {
  return createWorkObjectRef('workspace', input?.path ?? input?.id, {
    id: input?.id,
    path: input?.path,
    title: input?.name,
    workspacePath: input?.path,
  })
}

export function createFileWorkObjectRefs(input: {
  filePath?: string
  fileTitle?: string
  workspacePath?: string
} = {}): WorkObjectRef[] {
  const workspaceRef = input.workspacePath
    ? createWorkObjectRef('workspace-files', input.workspacePath, {
        path: input.workspacePath,
        title: input.fileTitle,
        workspacePath: input.workspacePath,
      })
    : null
  const fileRef = input.filePath
    ? createWorkObjectRef('file', input.filePath, {
        path: input.filePath,
        title: input.fileTitle,
        workspacePath: input.workspacePath,
        parentRef: workspaceRef?.ref,
      })
    : null
  return dedupeWorkObjectRefs([workspaceRef, fileRef])
}

export function createDocumentWorkObjectRefs(input: {
  documentPath?: string
  documentTitle?: string
  workspacePath?: string
  runId?: string
  blockIds?: readonly string[]
} = {}): WorkObjectRef[] {
  const documentRef = input.documentPath || input.documentTitle
    ? createWorkObjectRef('document', input.documentPath ?? input.documentTitle, {
        path: input.documentPath,
        title: input.documentTitle,
        workspacePath: input.workspacePath,
      })
    : null
  const selectionRefs = createBlockSelectionObjectRefs({
    selectionKind: 'document-selection',
    nodeKind: 'document-node',
    selectionPrimary: input.documentPath ?? input.runId,
    nodePrimary: input.documentPath,
    path: input.documentPath,
    title: input.documentTitle,
    workspacePath: input.workspacePath,
    parentRef: documentRef?.ref,
    runId: input.runId,
    blockIds: input.blockIds,
  })
  return dedupeWorkObjectRefs([documentRef, ...selectionRefs])
}

export function createPlanWorkObjectRefs(input: {
  planId?: string
  planTitle?: string
  projectPath?: string
  stepId?: string
  stepTitle?: string
  runId?: string
  blockIds?: readonly string[]
} = {}): WorkObjectRef[] {
  const projectRef = input.projectPath
    ? createWorkObjectRef('plan-project', input.projectPath, {
        path: input.projectPath,
        title: input.planTitle,
        workspacePath: input.projectPath,
      })
    : null
  const planRef = input.planId
    ? createWorkObjectRef('plan', input.planId, {
        id: input.planId,
        title: input.planTitle,
        path: input.projectPath,
        workspacePath: input.projectPath,
        parentRef: projectRef?.ref,
      })
    : null
  const stepRef = input.stepId && input.planId
    ? createWorkObjectRef('plan-step', input.planId, {
        id: input.stepId,
        title: input.stepTitle,
        path: input.projectPath,
        workspacePath: input.projectPath,
        parentRef: planRef?.ref,
      }, input.stepId)
    : null
  const selectionRefs = createBlockSelectionObjectRefs({
    selectionKind: 'plan-document-selection',
    nodeKind: 'plan-document-node',
    selectionPrimary: input.planId,
    nodePrimary: input.planId,
    path: input.projectPath,
    title: input.planTitle,
    workspacePath: input.projectPath,
    parentRef: stepRef?.ref ?? planRef?.ref,
    runId: input.runId,
    blockIds: input.blockIds,
  })
  return dedupeWorkObjectRefs([projectRef, planRef, stepRef, ...selectionRefs])
}
