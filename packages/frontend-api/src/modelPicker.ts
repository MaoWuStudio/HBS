// SPDX-License-Identifier: Apache-2.0
/** A purpose can narrow the Host's choices. It never grants inference or access to a channel. */
export type HbsModelCapability = 'chat' | 'vision' | 'image' | 'image-edit' | 'video' | 'audio' | 'model3d' | 'tts' | 'stt' | 'stt-stream' | 'live' | 'tools' | 'structured' | 'reasoning' | 'stream'
export interface HbsModelPurpose {
  readonly id: string
  readonly label: string
  readonly capabilities?: readonly HbsModelCapability[]
  readonly localOnly?: boolean
}
export interface HbsModelScope {
  readonly purpose: string
  readonly objectId: string
  readonly roleId?: string
  readonly inputTarget: string
  /** Bump on reload or revision change. Not part of the durable preference key. */
  readonly stateVersion: string
  readonly workspaceSlotId?: string
  readonly workspaceCollectionId?: string
  readonly sessionProfileId?: string
  readonly sessionKey?: string
}
export interface HbsModelQuery {
  readonly scope: HbsModelScope
  readonly requires?: readonly HbsModelCapability[]
  readonly localOnly?: boolean
  readonly parameters?: readonly ('thinkingTier' | 'contextWindow' | 'maxOutputTokens')[]
}
export interface HbsModelOption {
  readonly candidate: string
  readonly label: string
  readonly source: 'local' | 'lan' | 'remote' | 'official' | 'plugin'
  readonly capabilities: readonly HbsModelCapability[]
  readonly available: boolean
  readonly thinkingTiers?: readonly string[]
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
}
export interface HbsModelBinding {
  readonly ref: string
  readonly scope: HbsModelScope
}
export interface HbsModelSelection extends HbsModelBinding {
  readonly label: string
  readonly mode: 'fixed' | 'inherit' | 'match' | 'route' | 'fast' | 'balanced' | 'deep'
  readonly persistent: boolean
  readonly available: boolean
  readonly thinkingTier?: string
}
export type HbsModelPickerRequest =
  | { type: 'model-picker:open'; query: HbsModelQuery; persist?: boolean; candidate?: string }
  | { type: 'model-picker:list'; query: HbsModelQuery }
  | { type: 'model-picker:read'; query: HbsModelQuery }
  | { type: 'model-picker:invalidate'; inputTarget: string }
