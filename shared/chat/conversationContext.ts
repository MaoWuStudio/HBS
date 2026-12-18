// SPDX-License-Identifier: MPL-2.0
export const CONVERSATION_CONTEXT_METADATA_KEY = 'conversationContext'
export const CONVERSATION_CONTEXT_VERSION = 1

const CONVERSATION_CHANNEL_IDS = new Set<string>([
  'general.chat',
  'document.selection',
  'plan.selection',
])

const CONVERSATION_SURFACES = new Set<string>([
  'full-chat',
  'floating-window',
  'surface-side-panel',
  'inline-preview',
])

const CONVERSATION_INTERACTION_KINDS = new Set<string>([
  'general',
  'local-temporary',
])

const CONVERSATION_LIFECYCLE_KINDS = new Set<string>([
  'session',
  'ephemeral',
])

export type ConversationChannelId =
  | 'general.chat'
  | 'document.selection'
  | 'plan.selection'

export type ConversationSurface =
  | 'full-chat'
  | 'floating-window'
  | 'surface-side-panel'
  | 'inline-preview'

export type ConversationDomain =
  | 'chat'
  | 'documents'
  | 'files'
  | 'plan'
  | 'runtime'
  | 'workspace'
  | 'agent'
  | 'settings'
  | 'trash'

export type ConversationLifecycleKind = 'session' | 'ephemeral'
export type ConversationInteractionKind = 'general' | 'local-temporary'

export interface ConversationWorkspaceScope {
  id?: string
  name?: string
  path?: string
  branch?: string
  kind?: 'main' | 'worktree'
  basePath?: string
  baseWorkspaceId?: string | null
  isGitRepo?: boolean
}

export type ConversationObjectRefKind =
  | 'workspace'
  | 'workspace-files'
  | 'file'
  | 'plan-project'
  | 'plan'
  | 'plan-step'
  | 'plan-document-selection'
  | 'plan-document-node'
  | 'document'
  | 'document-selection'
  | 'document-node'
  | (string & {})

export interface ConversationObjectRef {
  kind: ConversationObjectRefKind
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

export interface ConversationDomainObject {
  kind: string
  ref?: string
  id?: string
  path?: string
  title?: string
  runId?: string
  blockId?: string
  blockIds?: string[]
}

export interface ConversationDomainContext {
  domain: ConversationDomain
  surfaceView?: string
  roleHint?: string
  activeObject?: ConversationDomainObject
  activeObjectRef?: ConversationObjectRef
  relatedObjectRefs?: ConversationObjectRef[]
  tools?: string[]
}

export interface ConversationRuntimeProfile {
  backendType?: string
  model?: string
  thinkingTier?: string
  thinkingDisplayMode?: string
  useWorktree?: boolean
  execEnvironment?: string
}

export interface ConversationLifecycle {
  kind: ConversationLifecycleKind
  promotable?: boolean
  promotedAt?: string
  expiresAt?: string
}

export interface ConversationContextMetadata {
  version: typeof CONVERSATION_CONTEXT_VERSION
  channel: ConversationChannelId
  surface: ConversationSurface
  interactionKind?: ConversationInteractionKind
  workspace?: ConversationWorkspaceScope
  objectRefs?: ConversationObjectRef[]
  domainContext?: ConversationDomainContext
  runtimeProfile?: ConversationRuntimeProfile
  lifecycle: ConversationLifecycle
  createdAt: string
  updatedAt: string
}

export function resolveConversationInteractionKind(input: {
  channel?: ConversationChannelId | string | null
  lifecycle?: Partial<ConversationLifecycle> | null
  interactionKind?: ConversationInteractionKind | string | null
}): ConversationInteractionKind {
  if (input.interactionKind === 'general' || input.interactionKind === 'local-temporary') {
    return input.interactionKind
  }
  if (
    input.lifecycle?.kind === 'ephemeral'
    || input.channel === 'document.selection'
    || input.channel === 'plan.selection'
  ) {
    return 'local-temporary'
  }
  return 'general'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isConversationContextMetadata(value: unknown): value is ConversationContextMetadata {
  return isRecord(value)
    && value.version === CONVERSATION_CONTEXT_VERSION
    && typeof value.channel === 'string'
    && CONVERSATION_CHANNEL_IDS.has(value.channel)
    && typeof value.surface === 'string'
    && CONVERSATION_SURFACES.has(value.surface)
    && isRecord(value.lifecycle)
    && typeof value.lifecycle.kind === 'string'
    && CONVERSATION_LIFECYCLE_KINDS.has(value.lifecycle.kind)
    && (
      value.interactionKind === undefined
      || (
        typeof value.interactionKind === 'string'
        && CONVERSATION_INTERACTION_KINDS.has(value.interactionKind)
      )
    )
    && typeof value.createdAt === 'string'
    && typeof value.updatedAt === 'string'
}
