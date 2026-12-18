// SPDX-License-Identifier: Apache-2.0
/** Ids locate entries. The host derives the caller from the live app document. */
export interface HbsMemoryDraft {
  id: string
  text: string
  topic: string
  layer?: 'recent' | 'long'
  pinned?: boolean
  expiresAt?: number | null
  expectedVersion?: number
}
export interface HbsMemoryItem extends HbsMemoryDraft {
  key: string
  collection: string
  version: number
  updatedAt: number
  layer: 'recent' | 'long'
  pinned: boolean
  shared: boolean
}
export interface HbsMemorySelection {
  text: string
  tokens: number
  budget: number
  selected: { key: string; version: number }[]
  excluded: { key: string; reason: 'budget' | 'oversized' | 'pinned_conflict' }[]
}
/** An agentRuntimeV1 app owns its private entries. Shared entries are read-only. */
export interface HbsAgentTimeline {
  readonly instanceId: string
  readonly timelineId: string
  /** Generation of the active timeline, independent of individual memory versions. */
  readonly revision: number
}
export interface HbsAgentSubjectScope extends HbsAgentTimeline {
  readonly subjectId: string
}
export interface HbsAgentSubject {
  readonly subjectId: string
  readonly cardVersion: string
  readonly roleInstructions: string
}
export type HbsAgentInstanceRequest =
  | { action:'create'; instanceId:string; subjects:readonly HbsAgentSubject[] }
  | { action:'inspect'; instanceId:string }
  | ({ action:'checkpoint' } & HbsAgentTimeline)
  | ({ action:'restore'; checkpointId:string } & HbsAgentTimeline)
export interface HbsAgentInstance extends HbsAgentTimeline {
  readonly subjects: readonly HbsAgentSubject[]
  readonly checkpoints: readonly string[]
  readonly checkpointId?: string
}

/** Omitted scope addresses the app itself. A managed subject never inherits the app's personal grants. */
export type HbsAgentMemoryRequest = { scope?: HbsAgentSubjectScope } & (
  | { action: 'dream_prepare'; evidence: { id: string; revision: string; text: string; at: number }[]; instructions?: string }
  | { action: 'dream_commit'; snapshot: string; result: { save: { kind:'fact'; id:string; topic:string; text:string; refs:number[] }[]; prune:string[] } }
  | { action: 'search'; query?: string }
  | { action: 'assemble'; budget?: number }
  | { action: 'save'; entry: HbsMemoryDraft }
  | { action: 'remove'; id: string; expectedVersion: number }
)

export type HbsAgentMemoryResult =
  | { pending: false } | { pending:true; snapshot:string; prompt:string }
  | { committed:true; changes:number; skipped:string[] }
  | { items: HbsMemoryItem[] } | HbsMemorySelection | { saved: HbsMemoryItem } | { removed: true }

export interface HbsAssistantMemoryPolicy {
  mode: 'private' | 'mixed' | 'shared' | 'off'
  budget: number
  profile: boolean
  occupation: boolean
  instructions: boolean
  name: string
  replyLanguage: string
}
export type HbsAssistantMemoryRequest =
  | { action: 'inspect'; role: string }
  | { action: 'configure'; role: string; policy: HbsAssistantMemoryPolicy }
  | { action: 'create_collection'; title: string }
  | { action: 'share'; role: string; collection: string; entry?: string; enabled: boolean; fixedVersion?: number }
  | { action: 'save'; collection: string; entry: HbsMemoryDraft }
  | { action: 'remove' | 'preview_forget' | 'forget'; collection: string; id: string; expectedVersion: number; preview?: string }
  | { action: 'copy'; collection: string; id: string; expectedVersion: number; destination: string }
