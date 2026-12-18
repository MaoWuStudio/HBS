// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson, HbsSessionEnvelopeMode } from './plugin.js'

export type HbsExtensionModelTier = 'fast' | 'balanced' | 'deep'
export interface HbsExtensionTurnSampling {
  readonly temperature?: number
  readonly topP?: number
  readonly maxOutputTokens?: number
}
export interface HbsExtensionAgentTurnUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedInputTokens?: number
}

export interface HbsExtensionContextBlock {
  readonly id: string
  readonly title: string
  readonly content: string
  /** Defaults to user-turn-tail. */
  readonly placement?: 'runtime-context' | 'user-turn-tail'
}

export interface HbsExtensionAgentContext {
  readonly sessionKey: string
  readonly scope?: import('./memory.js').HbsAgentSubjectScope
  /** restart retains the chapter. new-chapter archives it. Neither deletes messages. */
  readonly history?: 'append' | 'restart' | 'new-chapter'
  /** Only for scoped subjects. Zero disables automatic memory assembly. */
  readonly memoryBudget?: number
}
/** Select either the current key with a preview, or one owned chapter's indexes only. */
export type HbsExtensionAgentContextQuery =
  | (HbsExtensionAgentContext & { readonly sessionId?: never })
  | { readonly sessionId: string; readonly scope?: HbsExtensionAgentContext['scope']
      readonly sessionKey?: never; readonly history?: never; readonly memoryBudget?: never }
export interface HbsExtensionAgentChapterReport {
  readonly sessionId: string
  readonly state: 'active' | 'archived'
  readonly requests: HbsExtensionAgentContextReport['requests']
}
export interface HbsExtensionAgentContextReport {
  readonly sessionId?: string
  readonly preview: {
    history: NonNullable<HbsExtensionAgentContext['history']>
    restartReason?: 'memory'
    cardVersion?: string
    memory?: import('./memory.js').HbsMemorySelection
  }
  readonly requests: readonly {
    turnId:string; requestId:string; activityId:string; at:number; purpose:'answer'|'compaction'
    history:NonNullable<HbsExtensionAgentContext['history']>; restartReason?:'memory'; messages:number; stablePrefix:number; model?:string
    systemVersion:string; tools:string[]; toolVersion:string; contextIds:string[]
    memory?: import('./memory.js').HbsMemorySelection['selected']
    status:'pending'|'completed'|'interrupted'|'failed'
    usage?: HbsExtensionAgentTurnUsage & {final?:boolean}
  }[]
}
export interface HbsExtensionAgentTurnRequest extends HbsExtensionAgentContext {
  readonly envelopeMode?: HbsSessionEnvelopeMode
  /** Single sampling with a fresh input, independent of durable sessions with this key. */
  readonly ephemeral?: boolean
  readonly modelBinding?: import('./modelPicker.js').HbsModelBinding
  readonly modelTier?: HbsExtensionModelTier
  readonly responseJsonSchema?: Readonly<Record<string, HbsPluginJson>>
  readonly sampling?: HbsExtensionTurnSampling
  readonly skills?: readonly string[]
  readonly sessionProfileId?: string
  readonly tags?: readonly string[]
  readonly allowedMcpTools?: readonly string[]
  readonly contextBlocks?: readonly HbsExtensionContextBlock[]
  readonly title?: string
  readonly roleInstructions?: string
  readonly promptModules?: readonly string[]
  readonly inputText: string
  readonly mediaFiles?: readonly string[]
  readonly mcpServers?: readonly string[]
  readonly modelId?: string
  readonly thinkingTier?: 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  readonly allowWebSearch?: boolean
}
export interface HbsExtensionAgentEvent {
  readonly scope?: import('./memory.js').HbsAgentSubjectScope
  readonly type: 'turn_started' | 'text_delta' | 'tool_call' | 'turn_completed' | 'turn_failed'
  readonly sessionKey: string
  readonly turnId: string
  readonly delta?: string
  readonly text?: string
  readonly toolName?: string
  readonly error?: string
  readonly usage?: HbsExtensionAgentTurnUsage
  readonly finishReason?: string
}

export type HbsExtensionSessionLifecycleState = 'active' | 'archived' | 'trashed'
export interface HbsExtensionManagedSessionSummary {
  scope?: import('./memory.js').HbsAgentSubjectScope
  sessionKey: string
  sessionId: string
  title: string
  state: HbsExtensionSessionLifecycleState
  createdAt: number
  updatedAt: number
  archivedAt?: number | null
  trashedAt?: number | null
  messageCount: number
}
export type HbsExtensionSessionLifecycleRequest =
  | { type: 'agent-runtime:list-sessions'; state?: HbsExtensionSessionLifecycleState | 'all'; query?: string }
  | ({ type: 'agent-runtime:archive-session' | 'agent-runtime:unarchive-session' | 'agent-runtime:trash-session'
      | 'agent-runtime:restore-session' | 'agent-runtime:delete-session' } & ({ sessionKey: string } | { sessionId: string }))
