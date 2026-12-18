// SPDX-License-Identifier: MPL-2.0
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import { normalizeInstructionPredictionSettings } from '@shared/agents/instructionPrediction'
import { loadConfig, type AppConfig } from '../config/config-store'
import { auxiliaryPlan } from '../providers/auxiliary-models'

export function pluginPredictionSettings(installationId: string, dependencies?: { loadConfig?: () => AppConfig }, secretary = false, keys: readonly string[] = []) {
  const config = dependencies?.loadConfig?.() ?? loadConfig(['instructionPrediction','auxiliaryRouting'])
  const policy = predictionSettingsForScope(normalizeInstructionPredictionSettings(config.instructionPrediction), null, null, installationId, secretary)
  return { ...policy, enabled: policy.pluginEnabled, localOnly: policy.localOnly || !!auxiliaryPlan(config, 'prediction', keys)?.localOnly }
}
