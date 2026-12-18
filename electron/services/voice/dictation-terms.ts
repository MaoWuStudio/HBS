// SPDX-License-Identifier: MPL-2.0
import { predictionWorkspaceKey } from '@shared/agents/predictionPolicy'
import { resolveDictationPolicy, type DictationPolicy, type DictationTerm } from '@shared/contracts/dictationPolicy'
import { normalizeVoiceVocabularyList } from '@shared/contracts/voiceRouting'
import { getSessionById, getSessionSecurityInstanceId } from '../persistence/database/app-database'
import { boundProfileScope, predictionLocation, predictionPersistenceAllowed } from '../prediction/prediction-location'
import { predictionLearningScope } from '../prediction/instruction-prediction-store'

// An optional path is a claim, never authority to access another project's dictionary.
export function dictationLocation(sessionId?: string | null, workspacePath?: string | null) {
  const denied = { allowed: false, workspacePath: null, binding: '' } as const
  try {
    if (sessionId != null && (typeof sessionId !== 'string' || !sessionId.trim())
      || workspacePath != null && (typeof workspacePath !== 'string' || !workspacePath.trim())) return denied
    const row = sessionId ? getSessionById(sessionId) : null
    if (sessionId && !row || !predictionPersistenceAllowed(row?.metadata)) return denied
    const current = predictionLocation(row, workspacePath)
    if (!current.allowed || workspacePath && predictionWorkspaceKey(current.workspacePath) !== predictionWorkspaceKey(workspacePath)) return denied
    const instance = sessionId ? getSessionSecurityInstanceId(sessionId) : null
    if (sessionId && !instance) return denied
    const scope = current.workspacePath ? boundProfileScope('workspace', current.workspacePath, sessionId) : null
    return { ...current, binding: JSON.stringify([instance, scope]) }
  } catch {
    return denied
  }
}

export function dictationTerms(policy: DictationPolicy, workspacePath?: string | null, sessionId?: string | null): DictationTerm[] {
  if (!policy.useDictionary) return []
  let binding: string | undefined
  if (workspacePath) {
    try { binding = boundProfileScope('workspace', workspacePath, sessionId) }
    catch { return [] }
  }
  const scoped = policy.terms.filter(item => !item.pending && (!item.workspacePath
    || predictionWorkspaceKey(item.workspacePath) === predictionWorkspaceKey(workspacePath)
      && binding === predictionLearningScope('workspace', item.workspacePath) + ':' + item.workspaceId))
  // Project-specific spelling takes precedence over an equally named personal rule.
  const projectKeys = new Set(scoped.filter(item => item.workspacePath && item.from).map(item => item.from))
  return scoped.filter(item => !!item.workspacePath || !projectKeys.has(item.from))
}

export function dictationVocabulary(stt: { vocabulary?: unknown; dictationPolicy?: unknown } | undefined,
  workspacePath?: string | null, sessionId?: string | null) {
  const current = dictationTerms(resolveDictationPolicy(stt?.dictationPolicy), workspacePath, sessionId)
  return normalizeVoiceVocabularyList([...normalizeVoiceVocabularyList(stt?.vocabulary), ...current.map(item => item.to)])
}
