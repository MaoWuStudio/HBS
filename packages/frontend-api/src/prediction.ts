// SPDX-License-Identifier: Apache-2.0
export interface HbsPredictionRecentTurn {
  /** Local source identity for per-message visibility checks. Never included in the model prompt. */
  readonly messageId?: string
  readonly role: 'user' | 'assistant' | 'system'
  readonly text: string
}

/** Local business identity. Never a reference to a Host session, document or credential. */
export interface HbsPredictionScene {
  /** Visible business record, stable across view refreshes. No authority over host chat IDs. */
  readonly anchorId?: string
  readonly simulationTime?: string
  readonly objectId?: string
  readonly instanceId?: string
  /** Rotate on restore/fork. Unlike stateVersion this also isolates feedback and suggestion history. */
  readonly timelineId?: string
  readonly participantId?: string
  /** One current suggestion per target in the requesting document. */
  readonly inputTarget?: string
  /** Change on restore or edit. Excluded from the durable learning scope. */
  readonly stateVersion?: string
  /** Package-local profile, used for ownership only. Does not start an agent. */
  readonly sessionProfileId?: string
  /** Supply both only for a project mounted on this app's workspaceSlotsV1 grant. */
  readonly workspaceSlotId?: string
  readonly workspaceCollectionId?: string
  readonly rolePlay?: boolean
}

export type HbsPredictionEvent = 'shown' | 'switched' | 'partial' | 'accepted' | 'edited' | 'sent' | 'dismissed' | 'expired'

export interface HbsPredictionSuggestRequest {
  readonly predictionRequestId?: string
  readonly mode: 'completion' | 'next_turn'
  readonly draftText: string
  readonly recentTurns?: readonly HbsPredictionRecentTurn[]
  readonly sceneContext?: string
  readonly contextBlocks?: readonly (import('./extensionAgentRuntime.js').HbsExtensionContextBlock & { readonly visibility: 'user' })[]
  readonly directionHint?: string
  readonly excludeCandidates?: readonly string[]
  readonly profileScopeKey?: string
  readonly count?: number
  readonly scene?: HbsPredictionScene
  /** Chosen by the user in the bundled secretary composer. */
  readonly assistantDirection?: { readonly installationId: string; readonly id: string }
}

/** Ephemeral text only. No prediction history, action, persistent learning or replay handle. */
export interface HbsDictationResult {
  readonly text: string
  readonly status: 'original' | 'reviewed' | 'unavailable' | 'cancelled'
}

export interface HbsPredictionSuggestResult {
  readonly historyBatchId?: string
  readonly predictionRequestId: string
  readonly candidates: readonly string[]
  /** Opaque acknowledgement handle for this document and scene, when supported. */
  readonly receiptId?: string
}

export type HbsPredictionHistoryChange =
  | { action: 'favorite'; id: string; value: boolean }
  | { action: 'delete' | 'delete_batch'; id: string }
  | { action: 'clear' | 'clear_object' }
  | { action: 'observe'; id: string; event: Exclude<HbsPredictionEvent, 'expired' | 'edited'> }
  | { action: 'bookmark'; receiptId: string; index: number }

export interface HbsPredictionHistoryPage {
  readonly before?: number
  readonly batches: readonly {
    id: string; createdAt: number; restorable: boolean; mode: 'completion' | 'next_turn'
    candidates: readonly { id: string; text: string; favorite: boolean; event?: HbsPredictionEvent }[]
  }[]
}

export interface HbsPredictionEnvironment {
  readonly historyEnabled: boolean
  readonly facts: readonly {
    kind: 'clock' | 'simulation'; scope: string; revision: string; observedAt: number
    value: string; source: string; accuracy: 'measured'
  }[]
}

export interface HbsPredictionFeedbackRequest {
  readonly sentRequestId?: string
  readonly scene?: HbsPredictionScene
  readonly receiptId?: string
  readonly profileScopeKey: string
  readonly mode: 'completion' | 'next_turn'
  readonly draftText: string
  readonly candidates: readonly string[]
  readonly adoptedText: string
  readonly wasEdited: boolean
}
