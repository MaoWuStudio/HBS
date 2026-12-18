// SPDX-License-Identifier: MPL-2.0
export const predictionChoices = {
  route: ['configured', 'session', 'dedicated', 'auxiliary'],
  contextMode: ['compact', 'auto', 'full', 'session'],
  resources: ['saving', 'balanced', 'quality'],
  profileScope: ['global', 'workspace', 'session'],
  direction: ['natural', 'thinking', 'custom'],
  expression: ['faithful', 'organize', 'polish'],
  environmentMode: ['off', 'local', 'prediction'],
  reviewMode: ['quick', 'enhanced', 'deep'],
  reasoning: ['auto', 'off', 'low', 'mid', 'high'],
} as const
export type PredictionPromptName = 'next_turn' | 'completion' | 'thinking' | 'multiple' | 'profile'
export type PredictionPolicy = {
  [K in keyof typeof predictionChoices]?: typeof predictionChoices[K][number]
} & {
  chatEnabled?: boolean
  pluginEnabled?: boolean
  learningEnabled?: boolean
  profileEnabled?: boolean
  historyEnabled?: boolean
  includePersonalStyle?: boolean
  checkOmissions?: boolean
  noiseGuidance?: string
  localOnly?: boolean
  count?: number
  inputBudget?: number
  guidance?: string
  guidanceEnabled?: boolean
  referenceText?: string
  referenceEnabled?: boolean
  prompts?: Partial<Record<PredictionPromptName, string>>
}

function record(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw)
}
export function parsePredictionPolicy(raw: unknown): PredictionPolicy {
  if (!record(raw)) throw new TypeError('prediction_policy_invalid')
  for (const [key, value] of Object.entries(raw)) {
    if (Object.hasOwn(predictionChoices, key)) {
      if ((predictionChoices[key as keyof typeof predictionChoices] as readonly unknown[]).includes(value)) continue
    } else if (key === 'count' || key === 'inputBudget') {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) continue
    } else if (['chatEnabled', 'pluginEnabled', 'learningEnabled', 'localOnly', 'profileEnabled', 'historyEnabled',
      'includePersonalStyle', 'checkOmissions', 'guidanceEnabled', 'referenceEnabled'].includes(key)) {
      if (typeof value === 'boolean') continue
    } else if (key === 'guidance' || key === 'noiseGuidance' || key === 'referenceText') {
      if (typeof value === 'string' && !value.includes('\0')) continue
    } else if (key === 'prompts' && record(value) && Object.entries(value).every(([name, text]) =>
      ['next_turn', 'completion', 'thinking', 'multiple', 'profile'].includes(name)
      && typeof text === 'string' && !!text.trim() && !text.includes('\0'))) continue
    throw new TypeError('prediction_policy_invalid:' + key)
  }
  const policy = raw as PredictionPolicy
  return { ...policy, ...(policy.prompts && { prompts: { ...policy.prompts } }) }
}
