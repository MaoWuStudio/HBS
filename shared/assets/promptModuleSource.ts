// SPDX-License-Identifier: MPL-2.0
import type { AssetStoreScope } from './assetContracts'

export const PROMPT_MODULE_SOURCE_CHANNEL = 'assets:prompt-module:read-source' as const
export type PromptModuleSourceScope = AssetStoreScope | 'builtin'
export interface PromptModuleSourceRequest {
  id: string
  scope?: PromptModuleSourceScope
  workspacePath?: string | null
  sessionId?: string | null
  offset?: number
  expectedRevision?: string
}
export interface PromptModuleSourcePage {
  id: string
  scope: PromptModuleSourceScope
  name: string
  manifestPath: string
  sourceKind: 'inline' | 'file' | 'user-profile'
  contentRef?: string
  revision: string
  /** UTF-16 offsets preserve exact JavaScript strings when reassembled. */
  offset: number
  nextOffset: number | null
  totalLength: number
  content: string
}
export interface PromptModuleSourceApi {
  readPromptModuleSource(input: PromptModuleSourceRequest): Promise<PromptModuleSourcePage>
}
