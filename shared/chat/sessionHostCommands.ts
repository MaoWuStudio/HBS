// SPDX-License-Identifier: MPL-2.0
/** JSON data that Renderer may propose when creating a product session. */
export type RendererSafeSessionMetadataValue =
  | null
  | boolean
  | number
  | string
  | readonly RendererSafeSessionMetadataValue[]
  | Readonly<{ [key: string]: RendererSafeSessionMetadataValue }>

export type RendererSafeSessionMetadata = Readonly<{
  [key: string]: RendererSafeSessionMetadataValue
}>

/**
 * Product intent only. Session identity, timestamps, infrastructure seeds, and
 * provisional ownership are all minted by Electron Main.
 */
export interface CreateSessionCommandRequest {
  readonly title: string
  readonly initialMetadata?: RendererSafeSessionMetadata | null
  readonly provisional: boolean
}

interface CreatedSessionCommandResultBase {
  readonly id: string
  readonly title: string
  readonly createdAt: number
  readonly updatedAt: number
  /** Main-reserved metadata is never projected across the Renderer boundary. */
  readonly metadata: RendererSafeSessionMetadata | null
}

export type CreateSessionCommandResult =
  | Readonly<CreatedSessionCommandResultBase & {
    readonly provisional: false
  }>
  | Readonly<CreatedSessionCommandResultBase & {
    readonly provisional: true
    readonly provisionalOwnerToken: string
  }>

export const SESSION_CREATE_CHANNEL = 'session:create' as const
export const SESSION_PATCH_STATE_CHANNEL = 'session:patch-state' as const
export const SESSION_FINALIZE_DRAFT_CHANNEL = 'session:finalize-draft' as const
export const SESSION_ABORT_PROVISIONAL_CHANNEL = 'session:abort-provisional' as const
export const SESSION_RENAME_CHANNEL = 'session:rename' as const
export const SESSION_CREATE_BRANCH_CHANNEL = 'session:create-branch-through' as const

/** Field-level Renderer intent; Main merges it into current canonical state. */
export interface SessionMetadataPatchCommand {
  readonly set?: RendererSafeSessionMetadata
  readonly remove?: readonly string[]
}

export interface PatchSessionStateCommandRequest {
  readonly sessionId: string
  readonly patch: SessionMetadataPatchCommand
  /** Main chooses the timestamp; Renderer can only request that activity be touched. */
  readonly touchUpdatedAt?: boolean
  /** Receipt-only callers do not hydrate Renderer metadata. */
  readonly returnMetadata?: false
}

export interface PatchSessionStateCommandResult {
  readonly sessionId: string
  readonly updatedAt: number
  readonly metadata: RendererSafeSessionMetadata | null
}

export interface FinalizeSessionDraftCommandRequest {
  readonly sessionId: string
  readonly provisionalOwnerToken: string
  readonly title: string
  readonly taskDescription: string
}

export interface FinalizeSessionDraftCommandResult {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: number
  readonly taskDescription?: string
  readonly metadata: RendererSafeSessionMetadata | null
}

export interface RenameSessionCommandRequest {
  readonly sessionId: string
  readonly title: string
}

export interface RenameSessionCommandResult {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: number
}

export interface CreateSessionBranchCommandRequest {
  readonly sourceSessionId: string
  /** Revalidate the selected candidate's immutable source when branching from history. */
  readonly predictionCandidateId?: string
  /** Omit to fork the entire settled session head (sidebar full-session fork). */
  readonly throughMessageId?: string
  readonly title: string
  readonly initialMetadata?: RendererSafeSessionMetadata
}
