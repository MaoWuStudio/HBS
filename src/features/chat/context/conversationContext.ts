// SPDX-License-Identifier: MPL-2.0
import type { Workspace } from '@/store'

export type ConversationContextBeforeSendInput = {
  content: string
  rawModelContent: string
  sessionId: string
  now: number
}
import type { WorkArtifactRef } from '@shared/workspace/workContext'
import {
  createDocumentWorkObjectRefs,
  createFileWorkObjectRefs,
  createPlanWorkObjectRefs,
  createWorkspaceWorkObjectRef,
  createWorkObjectRef,
  dedupeWorkObjectRefs,
  normalizeWorkObjectRefPart,
  type WorkObjectRef,
} from '@shared/workspace/workObjectRefs'
import {
  CONVERSATION_CONTEXT_METADATA_KEY,
  CONVERSATION_CONTEXT_VERSION,
  isConversationContextMetadata,
  resolveConversationInteractionKind,
  type ConversationChannelId,
  type ConversationContextMetadata,
  type ConversationDomain,
  type ConversationDomainContext,
  type ConversationDomainObject,
  type ConversationInteractionKind,
  type ConversationLifecycle,
  type ConversationObjectRef,
  type ConversationObjectRefKind,
  type ConversationRuntimeProfile,
  type ConversationSurface,
  type ConversationWorkspaceScope,
} from '@shared/chat/conversationContext'

export {
  CONVERSATION_CONTEXT_METADATA_KEY,
  CONVERSATION_CONTEXT_VERSION,
  isConversationContextMetadata,
  resolveConversationInteractionKind,
} from '@shared/chat/conversationContext'
export type {
  ConversationChannelId,
  ConversationContextMetadata,
  ConversationDomain,
  ConversationDomainContext,
  ConversationDomainObject,
  ConversationInteractionKind,
  ConversationLifecycle,
  ConversationLifecycleKind,
  ConversationObjectRef,
  ConversationObjectRefKind,
  ConversationRuntimeProfile,
  ConversationSurface,
  ConversationWorkspaceScope,
} from '@shared/chat/conversationContext'

export interface CreateConversationContextInput {
  channel?: ConversationChannelId
  surface: ConversationSurface
  workspace?: Workspace | ConversationWorkspaceScope | null
  domainContext?: ConversationDomainContext | null
  objectRefs?: readonly ConversationObjectRef[] | null
  runtimeProfile?: ConversationRuntimeProfile | null
  lifecycle?: Partial<ConversationLifecycle> | null
  interactionKind?: ConversationInteractionKind | null
  now?: Date | number | string
}

const surfaceDomainByView: Record<string, ConversationDomain> = {
  chat: 'chat',
  documents: 'documents',
  files: 'files',
  plan: 'plan',
  diff: 'files',
  runtime: 'runtime',
  agent: 'agent',
  settings: 'settings',
  trash: 'trash',
}

export const DOCUMENT_DOMAIN_TOOLS = [
  'documents.read.index',
  'documents.read.navigation',
  'documents.write.body',
  'documents.write.transaction',
] as const

export const FILE_DOMAIN_TOOLS = [
  'file.read',
  'file.search',
  'file.edit',
  'file.ops',
] as const

export const PLAN_DOMAIN_TOOLS = [
  'list_plans',
  'read_plan',
  'modify_plan',
  'update_plan_step',
  'plan_apply_patch',
  'add_annotation',
] as const

function compactObject<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null && entry !== ''),
  ) as Partial<T>
}

function normalizeTimestamp(value: Date | number | string | undefined): string {
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString()
    }
  }
  return new Date().toISOString()
}

export function createWorkspaceScope(workspace: Workspace | ConversationWorkspaceScope | null | undefined): ConversationWorkspaceScope | undefined {
  if (!workspace) return undefined
  return compactObject({
    id: workspace.id,
    name: workspace.name,
    path: workspace.path,
    branch: workspace.branch,
    kind: workspace.kind,
    basePath: workspace.basePath,
    baseWorkspaceId: workspace.baseWorkspaceId,
    isGitRepo: workspace.isGitRepo,
  }) as ConversationWorkspaceScope
}

function createObjectRef(
  kind: ConversationObjectRefKind,
  primary: string | undefined,
  details: Omit<ConversationObjectRef, 'kind' | 'ref'> = {},
  fragment?: string,
): ConversationObjectRef | null {
  return createWorkObjectRef(kind, primary, details, fragment) as ConversationObjectRef | null
}

function dedupeObjectRefs(refs: Array<ConversationObjectRef | null | undefined>): ConversationObjectRef[] {
  return dedupeWorkObjectRefs(refs as Array<WorkObjectRef | null | undefined>) as ConversationObjectRef[]
}

function normalizeObjectRefList(refs: readonly ConversationObjectRef[] | null | undefined): ConversationObjectRef[] {
  return dedupeObjectRefs([...(refs ?? [])])
}

export function conversationObjectRefToWorkArtifactRef(
  ref: ConversationObjectRef | null | undefined,
  relation?: WorkArtifactRef['relation'],
): WorkArtifactRef | null {
  if (!ref?.kind || !ref.ref) return null
  return compactObject({
    kind: ref.kind as WorkArtifactRef['kind'],
    ref: ref.ref,
    id: ref.id,
    path: ref.path,
    projectId: ref.workspacePath,
    label: ref.title,
    parentRef: ref.parentRef,
    runId: ref.runId,
    blockId: ref.blockId,
    blockIds: ref.blockIds?.length ? ref.blockIds : undefined,
    source: ref.source,
    relation,
  }) as WorkArtifactRef
}

export function conversationObjectRefsToWorkArtifactRefs(
  refs: readonly ConversationObjectRef[] | null | undefined,
  relation?: WorkArtifactRef['relation'],
): WorkArtifactRef[] {
  const seen = new Set<string>()
  const result: WorkArtifactRef[] = []
  for (const ref of normalizeObjectRefList(refs)) {
    const artifactRef = conversationObjectRefToWorkArtifactRef(ref, relation)
    const key = artifactRef?.ref
      ?? [artifactRef?.kind, artifactRef?.id, artifactRef?.path, artifactRef?.blockId].filter(Boolean).join(':')
    if (!artifactRef || !key || seen.has(key)) continue
    seen.add(key)
    result.push(artifactRef)
  }
  return result
}

export function workArtifactRefToConversationObjectRef(
  artifactRef: WorkArtifactRef | null | undefined,
): ConversationObjectRef | null {
  if (!artifactRef?.kind) return null
  const kind = artifactRef.kind as ConversationObjectRefKind
  const explicitRef = normalizeWorkObjectRefPart(artifactRef.ref)
  const fallbackPrimary = normalizeWorkObjectRefPart(
    artifactRef.kind === 'plan' ? artifactRef.id
      : artifactRef.kind === 'plan-step' ? artifactRef.parentRef ?? artifactRef.projectId ?? artifactRef.id
        : artifactRef.kind === 'plan-document-selection' || artifactRef.kind === 'plan-document-node' ? artifactRef.parentRef ?? artifactRef.id ?? artifactRef.projectId
        : artifactRef.path ?? artifactRef.id ?? artifactRef.projectId,
  )
  const fallbackFragment = normalizeWorkObjectRefPart(
    artifactRef.kind === 'document-node' ? artifactRef.blockId
      : artifactRef.kind === 'document-selection' ? artifactRef.runId
        : artifactRef.kind === 'plan-document-node' ? artifactRef.blockId
          : artifactRef.kind === 'plan-document-selection' ? artifactRef.runId
            : artifactRef.kind === 'plan-step' && !artifactRef.ref ? artifactRef.id
              : undefined,
  )
  const baseRef = explicitRef
    ? explicitRef
    : createObjectRef(kind, fallbackPrimary, {}, fallbackFragment)?.ref
  if (!baseRef) return null

  return compactObject({
    kind,
    ref: baseRef,
    id: artifactRef.id,
    path: artifactRef.path,
    title: artifactRef.label,
    workspacePath: artifactRef.projectId,
    parentRef: artifactRef.parentRef,
    runId: artifactRef.runId,
    blockId: artifactRef.blockId,
    blockIds: artifactRef.blockIds?.length ? artifactRef.blockIds : undefined,
    source: artifactRef.source,
  }) as ConversationObjectRef
}

export function workArtifactRefsToConversationObjectRefs(
  refs: readonly WorkArtifactRef[] | null | undefined,
): ConversationObjectRef[] {
  return dedupeObjectRefs((refs ?? []).map((ref) => workArtifactRefToConversationObjectRef(ref)))
}

function toDomainObject(ref: ConversationObjectRef | null | undefined): ConversationDomainObject | undefined {
  if (!ref) return undefined
  return compactObject({
    kind: ref.kind,
    ref: ref.ref,
    id: ref.id,
    path: ref.path,
    title: ref.title,
    runId: ref.runId,
    blockId: ref.blockId,
    blockIds: ref.blockIds?.length ? ref.blockIds : undefined,
  }) as ConversationDomainObject
}

export function createWorkspaceObjectRef(
  workspace: Workspace | ConversationWorkspaceScope | null | undefined,
): ConversationObjectRef | null {
  const scope = createWorkspaceScope(workspace)
  return createWorkspaceWorkObjectRef(scope) as ConversationObjectRef | null
}

export function createFileObjectRefs(input: {
  filePath?: string
  fileTitle?: string
  workspacePath?: string
} = {}): ConversationObjectRef[] {
  return createFileWorkObjectRefs(input) as ConversationObjectRef[]
}

export function createPlanObjectRefs(input: {
  planId?: string
  planTitle?: string
  projectPath?: string
  stepId?: string
  stepTitle?: string
  runId?: string
  blockIds?: readonly string[]
} = {}): ConversationObjectRef[] {
  return createPlanWorkObjectRefs(input) as ConversationObjectRef[]
}

export function createDocumentObjectRefs(input: {
  documentPath?: string
  documentTitle?: string
  workspacePath?: string
  runId?: string
  blockIds?: readonly string[]
} = {}): ConversationObjectRef[] {
  return createDocumentWorkObjectRefs(input) as ConversationObjectRef[]
}

function extractDomainObjectRefs(domainContext: ConversationDomainContext | null | undefined): ConversationObjectRef[] {
  if (!domainContext) return []
  return dedupeObjectRefs([
    domainContext.activeObjectRef,
    ...(domainContext.relatedObjectRefs ?? []),
  ])
}

export function createSurfaceDomainContext(
  surfaceView: string | null | undefined,
  overrides: Partial<ConversationDomainContext> = {},
): ConversationDomainContext | undefined {
  const normalizedView = surfaceView?.trim()
  const domain = overrides.domain ?? (normalizedView ? surfaceDomainByView[normalizedView] : undefined)
  if (!domain) return undefined
  return compactObject({
    domain,
    surfaceView: normalizedView,
    roleHint: overrides.roleHint,
    activeObject: overrides.activeObject,
    activeObjectRef: overrides.activeObjectRef,
    relatedObjectRefs: overrides.relatedObjectRefs?.length ? overrides.relatedObjectRefs : undefined,
    tools: overrides.tools,
  }) as ConversationDomainContext
}

export function createDocumentDomainContext(input: {
  surfaceView?: string
  roleHint?: string
  documentPath?: string
  documentTitle?: string
  runId?: string
  workspacePath?: string
  selectionBlockIds?: readonly string[]
  tools?: readonly string[]
} = {}): ConversationDomainContext {
  const objectRefs = createDocumentObjectRefs({
    documentPath: input.documentPath,
    documentTitle: input.documentTitle,
    workspacePath: input.workspacePath,
    runId: input.runId,
    blockIds: input.selectionBlockIds,
  })
  const activeObjectRef = input.runId
    ? objectRefs.find((ref) => ref.kind === 'document-selection')
    : objectRefs.find((ref) => ref.kind === 'document')
  return compactObject({
    domain: 'documents' as const,
    surfaceView: input.surfaceView ?? 'documents',
    roleHint: input.roleHint,
    activeObject: toDomainObject(activeObjectRef),
    activeObjectRef,
    relatedObjectRefs: objectRefs.length ? objectRefs : undefined,
    tools: [...(input.tools?.length ? input.tools : DOCUMENT_DOMAIN_TOOLS)],
  }) as ConversationDomainContext
}

export function createFileDomainContext(input: {
  surfaceView?: string
  roleHint?: string
  filePath?: string
  fileTitle?: string
  workspacePath?: string
  tools?: readonly string[]
} = {}): ConversationDomainContext {
  const objectRefs = createFileObjectRefs(input)
  const activeObjectRef = input.filePath
    ? objectRefs.find((ref) => ref.kind === 'file')
    : objectRefs.find((ref) => ref.kind === 'workspace-files')
  return compactObject({
    domain: 'files' as const,
    surfaceView: input.surfaceView ?? 'files',
    roleHint: input.roleHint,
    activeObject: toDomainObject(activeObjectRef),
    activeObjectRef,
    relatedObjectRefs: objectRefs.length ? objectRefs : undefined,
    tools: [...(input.tools?.length ? input.tools : FILE_DOMAIN_TOOLS)],
  }) as ConversationDomainContext
}

export function createPlanDomainContext(input: {
  surfaceView?: string
  roleHint?: string
  planId?: string
  planTitle?: string
  projectPath?: string
  stepId?: string
  stepTitle?: string
  runId?: string
  selectionBlockIds?: readonly string[]
  tools?: readonly string[]
} = {}): ConversationDomainContext {
  const objectRefs = createPlanObjectRefs({
    planId: input.planId,
    planTitle: input.planTitle,
    projectPath: input.projectPath,
    stepId: input.stepId,
    stepTitle: input.stepTitle,
    runId: input.runId,
    blockIds: input.selectionBlockIds,
  })
  const activeObjectRef = input.runId
    ? objectRefs.find((ref) => ref.kind === 'plan-document-selection')
    : input.stepId
    ? objectRefs.find((ref) => ref.kind === 'plan-step')
    : input.planId
      ? objectRefs.find((ref) => ref.kind === 'plan')
      : objectRefs.find((ref) => ref.kind === 'plan-project')
  return compactObject({
    domain: 'plan' as const,
    surfaceView: input.surfaceView ?? 'plan',
    roleHint: input.roleHint,
    activeObject: toDomainObject(activeObjectRef),
    activeObjectRef,
    relatedObjectRefs: objectRefs.length ? objectRefs : undefined,
    tools: [...(input.tools?.length ? input.tools : PLAN_DOMAIN_TOOLS)],
  }) as ConversationDomainContext
}

export function createMountedPlanChatConversationContext(input: {
  surface?: ConversationSurface
  workspace?: Workspace | ConversationWorkspaceScope | null
  planId: string
  planTitle?: string | null
  projectPath?: string | null
  runtimeProfile?: ConversationRuntimeProfile | null
  now?: Date | number | string
}): ConversationContextMetadata {
  return createConversationContext({
    channel: 'general.chat',
    surface: input.surface ?? 'full-chat',
    workspace: input.workspace ?? undefined,
    domainContext: createPlanDomainContext({
      roleHint: 'plan-agent',
      planId: input.planId,
      planTitle: input.planTitle ?? undefined,
      projectPath: input.projectPath ?? undefined,
    }),
    runtimeProfile: input.runtimeProfile ?? undefined,
    lifecycle: { kind: 'session' },
    now: input.now,
  })
}

export function createConversationContext(input: CreateConversationContextInput): ConversationContextMetadata {
  const timestamp = normalizeTimestamp(input.now)
  const workspace = createWorkspaceScope(input.workspace)
  const domainContext = input.domainContext ?? undefined
  const lifecycle: ConversationLifecycle = {
    kind: input.lifecycle?.kind ?? 'session',
    ...(typeof input.lifecycle?.promotable === 'boolean' ? { promotable: input.lifecycle.promotable } : {}),
    ...(input.lifecycle?.promotedAt ? { promotedAt: input.lifecycle.promotedAt } : {}),
    ...(input.lifecycle?.expiresAt ? { expiresAt: input.lifecycle.expiresAt } : {}),
  }
  const channel = input.channel ?? 'general.chat'
  const interactionKind = resolveConversationInteractionKind({
    channel,
    lifecycle,
    interactionKind: input.interactionKind,
  })
  const objectRefs = dedupeObjectRefs([
    createWorkspaceObjectRef(workspace),
    ...extractDomainObjectRefs(domainContext),
    ...(input.objectRefs ?? []),
  ])
  return compactObject({
    version: CONVERSATION_CONTEXT_VERSION,
    channel,
    surface: input.surface,
    interactionKind,
    workspace,
    objectRefs: objectRefs.length ? objectRefs : undefined,
    domainContext,
    runtimeProfile: input.runtimeProfile ?? undefined,
    lifecycle,
    createdAt: timestamp,
    updatedAt: timestamp,
  }) as ConversationContextMetadata
}

export function createLocalTemporaryConversationContext(
  input: Omit<CreateConversationContextInput, 'lifecycle' | 'interactionKind'> & {
    lifecycle?: Partial<ConversationLifecycle> | null
  },
): ConversationContextMetadata {
  return createConversationContext({
    ...input,
    channel: input.channel ?? 'document.selection',
    lifecycle: {
      kind: 'ephemeral',
      promotable: true,
      ...(input.lifecycle ?? {}),
    },
    interactionKind: 'local-temporary',
  })
}

export function createConversationSessionMetadata(
  input: CreateConversationContextInput & { base?: Record<string, unknown> | null },
): Record<string, unknown> {
  const context = createConversationContext(input)
  return createConversationSessionMetadataFromContext(context, input.base)
}

export function createConversationSessionMetadataFromContext(
  context: ConversationContextMetadata,
  base?: Record<string, unknown> | null,
): Record<string, unknown> {
  return compactObject({
    ...(base ?? {}),
    [CONVERSATION_CONTEXT_METADATA_KEY]: context,
    conversationChannel: context.channel,
    conversationSurface: context.surface,
    conversationLifecycleKind: context.lifecycle.kind,
    conversationInteractionKind: context.interactionKind,
    ...(context.objectRefs?.length ? { conversationObjectRefs: context.objectRefs } : {}),
    ...(context.workspace?.id ? { preferredWorkspaceId: context.workspace.id } : {}),
    ...(context.workspace?.path ? {
      preferredWorkspacePath: context.workspace.path,
      preferredProjectPath: context.workspace.path,
    } : {}),
    ...(context.runtimeProfile?.model ? { preferredModelId: context.runtimeProfile.model } : {}),
    ...(context.runtimeProfile?.backendType ? { preferredBackendType: context.runtimeProfile.backendType } : {}),
    ...(context.runtimeProfile?.thinkingTier ? { preferredThinkingTier: context.runtimeProfile.thinkingTier } : {}),
    ...(context.runtimeProfile?.thinkingDisplayMode ? { preferredThinkingDisplayMode: context.runtimeProfile.thinkingDisplayMode } : {}),
    ...(typeof context.runtimeProfile?.useWorktree === 'boolean' ? { preferredUseWorktree: context.runtimeProfile.useWorktree } : {}),
    ...(context.runtimeProfile?.execEnvironment ? { preferredExecEnvironment: context.runtimeProfile.execEnvironment } : {}),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function getConversationContextMetadata(metadata: unknown): ConversationContextMetadata | null {
  if (!isRecord(metadata)) return null
  const context = metadata[CONVERSATION_CONTEXT_METADATA_KEY]
  return isConversationContextMetadata(context) ? context : null
}

export function shouldUseCapturedConversationContextForMessageRole(role: unknown): boolean {
  return role === 'user'
}

export function stripCapturedConversationContextFromMetadata<T extends Record<string, unknown>>(metadata: T): T {
  const next = { ...metadata } as Record<string, unknown>
  delete next.capturedContext
  delete next.conversationContextSnapshot
  delete next[CONVERSATION_CONTEXT_METADATA_KEY]
  return next as T
}

export function getCapturedConversationContextFromMessage(message: {
  capturedContext?: unknown
  meta?: unknown
} | null | undefined): ConversationContextMetadata | null {
  if (!message) return null
  if (isConversationContextMetadata(message.capturedContext)) {
    return message.capturedContext
  }

  const meta = isRecord(message.meta) ? message.meta : null
  if (isConversationContextMetadata(meta?.capturedContext)) {
    return meta.capturedContext
  }
  if (isConversationContextMetadata(meta?.conversationContextSnapshot)) {
    return meta.conversationContextSnapshot
  }
  const nested = getConversationContextMetadata(meta)
  return nested
}

export function isEphemeralConversationMetadata(metadata: unknown): boolean {
  return getConversationContextMetadata(metadata)?.lifecycle.kind === 'ephemeral'
}

export function isEphemeralConversationSession(session: unknown): boolean {
  return isRecord(session) && (
    session.sessionKind === 'ephemeral'
    || isEphemeralConversationMetadata(session.metadata)
  )
}

export function isLocalTemporaryConversationMetadata(metadata: unknown): boolean {
  const context = getConversationContextMetadata(metadata)
  if (!context) return false
  return resolveConversationInteractionKind({
    channel: context.channel,
    lifecycle: context.lifecycle,
    interactionKind: context.interactionKind,
  }) === 'local-temporary'
}

export function isLocalTemporaryConversationSession(session: unknown): boolean {
  return isRecord(session) && (
    session.sessionKind === 'ephemeral'
    || session.sessionKind === 'local_temporary'
    || isLocalTemporaryConversationMetadata(session.metadata)
  )
}
