// SPDX-License-Identifier: MPL-2.0
import { useMemo } from 'react'
import { evaluateRegexPipeline } from '@shared/regex'
import { useEffectiveRegexPacks } from './regexRulesStore'

export interface DisplayRegexProjectionOptions {
  readonly workspaceRoot?: string | null | undefined
  readonly sceneIds?: readonly string[] | undefined
  readonly enabled?: boolean | undefined
}

/**
 * Pure presentation projection for chat messages (`stage: 'display'`).
 * Never mutates stored transcript content, copy payloads, or edit drafts.
 */
export function useDisplayRegexProjection(
  text: string,
  options?: DisplayRegexProjectionOptions,
): string {
  const packs = useEffectiveRegexPacks()
  const enabled = options?.enabled !== false
  const workspaceRoot = options?.workspaceRoot ?? null
  const sceneKey = options?.sceneIds?.join('|') ?? 'chat'

  const hasActiveDisplayRule = useMemo(
    () => enabled && packs.some((pack) => pack.enabled && pack.rules.some((rule) => rule.enabled && rule.stages.includes('display'))),
    [enabled, packs],
  )

  return useMemo(() => {
    if (!text || !hasActiveDisplayRule) return text
    const sceneIds = sceneKey ? sceneKey.split('|').filter(Boolean) : ['chat']
    const result = evaluateRegexPipeline({
      text,
      stage: 'display',
      packs,
      context: {
        workspacePath: workspaceRoot,
        sceneIds,
      },
    })
    return result.changed ? result.text : text
  }, [text, hasActiveDisplayRule, packs, workspaceRoot, sceneKey])
}
