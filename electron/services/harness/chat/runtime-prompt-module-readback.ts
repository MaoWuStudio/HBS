// SPDX-License-Identifier: MPL-2.0
import { computePromptModuleContentHash } from '@shared/prompts/promptModuleManifest'
import { readRuntimePromptModuleSources } from '../../assets/prompt-module-source'

export interface RuntimePromptModuleReadback {
  id: string
  title: string
  source: string
  scope: string
  tags: string[]
  description?: string
  tokenBudgetHint?: number
  content?: string
  contentHash?: string
  readError?: string
}

export function readRuntimePromptModules(input: { ids: string[]; workspacePath?: string | null; sessionId?: string | null }): RuntimePromptModuleReadback[] {
  return readRuntimePromptModuleSources(input).map(({ entry, content, readError }) => ({
    id: entry.asset.id,
    title: entry.asset.name,
    source: entry.asset.source,
    scope: entry.manifestPath.startsWith('builtin://') ? 'builtin' : entry.scope,
    tags: entry.asset.tags ?? [],
    ...(entry.asset.description ? { description: entry.asset.description } : {}),
    ...(entry.asset.tokenBudgetHint ? { tokenBudgetHint: entry.asset.tokenBudgetHint } : {}),
    ...(content !== undefined ? { content, contentHash: computePromptModuleContentHash({ ...entry.asset, inlineContent: content }) } : {}),
    ...(readError ? { readError } : {}),
  }))
}
