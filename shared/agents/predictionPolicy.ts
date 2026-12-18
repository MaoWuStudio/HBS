// SPDX-License-Identifier: MPL-2.0
import type { InstructionPredictionSettings } from './instructionPrediction'
import { parsePredictionPolicy, type PredictionPolicy } from '../contracts/predictionPolicy'
export { parsePredictionPolicy, predictionChoices, type PredictionPolicy, type PredictionPromptName } from '../contracts/predictionPolicy'

export function parsePredictionOverrides(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('prediction_overrides_invalid')
  return Object.fromEntries(Object.entries(raw).map(([key, policy]) => {
    if (!/^(workspace|plugin|session):[^\0\r\n]+$/u.test(key)) throw new TypeError('prediction_scope_invalid')
    return [key, parsePredictionPolicy(policy)]
  }))
}

export function predictionWorkspaceKey(path?: string | null) {
  if (!path) return ''
  const normalized = /^[a-z]:[\\/]|^\\\\/iu.test(path) ? path.replaceAll('\\', '/').toLowerCase() : path
  return 'workspace:' + (normalized.replace(/\/+$/u, '') || '/')
}

const defaults = {
  route: 'configured', contextMode: 'session', resources: 'balanced', profileScope: 'global',
  guidanceEnabled: true, referenceText: '', referenceEnabled: false,
  direction: 'natural', reasoning: 'auto', localOnly: false, chatEnabled: true, pluginEnabled: true,
  learningEnabled: true, guidance: '', expression: 'faithful', environmentMode: 'prediction', reviewMode: 'quick',
  profileEnabled: true, historyEnabled: true, includePersonalStyle: false, checkOmissions: false, noiseGuidance: '',
} as const

export function predictionSettingsForScope(settings: InstructionPredictionSettings, workspacePath?: string | null,
  sessionId?: string | null, installationId?: string, secretary = false) {
  const keys = installationId ? ['plugin:' + installationId]
    : [predictionWorkspaceKey(workspacePath), sessionId ? 'session:' + sessionId : '']
  const layers: PredictionPolicy[] = [settings.policy ?? {}]
  const sources: Record<string, string> = {}
  for (const key of keys) {
    const layer = key && settings.overrides?.[key]
    if (!layer) continue
    layers.push(layer)
    for (const field of Object.keys(layer)) sources[field] = key
  }
  const effective: PredictionPolicy = Object.assign({}, defaults, ...layers)
  const budgets = layers.flatMap(layer => layer.inputBudget ? [layer.inputBudget] : [])
  const prompts: NonNullable<PredictionPolicy['prompts']> = Object.assign({}, ...layers.map(layer => layer.prompts))
  const profileEnabled = settings.enabled && layers.every(layer => layer.profileEnabled ?? layer.learningEnabled ?? true)
  const plugin = installationId && settings.overrides?.['plugin:' + installationId]
  const readScopes: NonNullable<PredictionPolicy['profileScope']>[] = []
  // Retain a legacy single-scope selection. Layered project/session scopes explicitly opt into composition.
  if (profileEnabled && !installationId) {
    const composite = effective.includePersonalStyle && (effective.profileScope !== 'workspace' || workspacePath)
      && (effective.profileScope !== 'session' || sessionId)
    if (effective.profileScope === 'global' || composite) readScopes.push('global')
    if (workspacePath && (effective.profileScope === 'workspace' || (composite && layers.some(layer => layer.profileScope === 'workspace')))) {
      readScopes.push('workspace')
    }
    if (sessionId && effective.profileScope === 'session') readScopes.push('session')
  }
  return {
    ...settings, ...defaults, ...effective, prompts, sources,
    contextMode: effective.contextMode === 'auto' ? (effective.resources === 'saving' || (effective.resources !== 'quality' && !budgets.length) ? 'compact' : 'session') : effective.contextMode ?? defaults.contextMode,
    profileEnabled, readScopes,
    includePersonalStyle: installationId ? !!plugin && !!plugin.includePersonalStyle : !!effective.includePersonalStyle,
    historyEnabled: settings.enabled && layers.every(layer => layer.historyEnabled !== false)
      && (!installationId || secretary || (!!plugin && plugin.historyEnabled === true)),
    environmentMode: layers.some(layer => layer.environmentMode === 'off') ? 'off' as const
      : layers.some(layer => layer.environmentMode === 'local') ? 'local' as const : defaults.environmentMode,
    inputBudget: budgets.length ? Math.min(...budgets) : undefined,
    localOnly: layers.some(layer => layer.localOnly),
    learningEnabled: settings.enabled && layers.every(layer => layer.learningEnabled !== false),
    chatEnabled: settings.enabled && layers.every(layer => layer.chatEnabled !== false),
    pluginEnabled: settings.enabled && layers.every(layer => layer.pluginEnabled !== false),
  }
}
export type EffectivePredictionSettings = ReturnType<typeof predictionSettingsForScope>
export interface PredictionInputEstimate {
  input: number
  reusable?: number
  added: number
  basis: 'verified' | 'session' | 'compact'
  reply: number
  instruction: number
  profile: number
  rules: number
  reference: number
  draft: number
}
export interface PredictionLedgerRow {
  id: string
  at: number
  model: string | null
  kind: 'prediction' | 'answer'
  input: number | null
  read: number | null
  write: number | null
  output: number | null
  estimate?: PredictionInputEstimate
  selected?: boolean
}
export interface PredictionPreview {
  breakdown?: PredictionInputEstimate
  target: string
  model?: { provider: string; model: string }
  mode: 'compact' | 'full' | 'unavailable'
  reason: string
  sources: readonly string[]
  estimate?: number
  systemPrompt: string
  input: string
  receipt?: string
}
