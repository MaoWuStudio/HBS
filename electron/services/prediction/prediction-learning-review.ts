// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type { InstructionPredictionSummarizeRequest } from '@shared/agents/instructionPrediction'
import type { PredictionLearningReview } from '@shared/agents/predictionLearning'
import type { EffectivePredictionSettings } from '@shared/agents/predictionPolicy'
import { buildPredictionPrompt } from '@shared/agents/predictionPrompts'
import { routeStamp } from '../providers/auxiliary-models'
import type { InstructionPredictionDependencies } from './instruction-prediction-service'
import type { InstructionPredictionSignalRecord } from './instruction-prediction-store'
import { resolvePredictionExecutionRoute } from './prediction-route'
import { preparePredictionSample } from './prediction-sampling'
import { budgetBlockedForPrediction } from '../persistence/prediction-usage'

interface LearningBatch {
  currentProfile: string
  signals: readonly InstructionPredictionSignalRecord[]
  watermarkSignalId: { revision?: string; ids: readonly string[]; forceLocalOnly: boolean }
  snapshot: PredictionLearningReview['profile']
  tailId?: string
}

export function profilePrompts(batch: LearningBatch, settings: EffectivePredictionSettings) {
  return {
    systemPrompt: buildPredictionPrompt({ mode: 'profile', prompts: settings.prompts }),
    userPrompt: JSON.stringify({
      existingProfile: batch.currentProfile,
      noiseGuidance: settings.noiseGuidance || undefined,
      samples: batch.signals.map(({ previousAssistantSummary, userMessage, feedback, origins }) => ({
        previousAssistantSummary, userMessage: origins ? undefined : userMessage, outcome: feedback?.outcome ?? 'independent', suggestion: feedback?.suggestedText,
        reason: feedback?.reason, partial: feedback?.partial,
        segments: origins?.map(({ source, start, end }) => ({ source, text: userMessage.slice(start, end) })),
      })),
    }),
  }
}

/** Local preview uses the same sample preparation as execution, without a provider manager or usage reservation. */
export function inspectLearningBatch(batch: LearningBatch, context: {
  request: InstructionPredictionSummarizeRequest
  deps: InstructionPredictionDependencies
  settings: EffectivePredictionSettings
  active: boolean
  scope: string
  details?: boolean
}): PredictionLearningReview {
  const { request, deps, active, scope, details } = context
  const settings = batch.watermarkSignalId.forceLocalOnly ? { ...context.settings, localOnly: true } : context.settings
  const preview = profilePrompts(batch, settings)
  let target = ''
  let stamp = ''
  let estimate: number | undefined
  let unavailable: string | undefined
  if (!active) unavailable = '当前使用其他画像。可在预测策略中切换。'
  else if (!settings.learningEnabled) unavailable = '画像学习已暂停。'
  else {
    try {
      const providerSessionId = 'profile-preview:' + randomUUID()
      const resolved = resolvePredictionExecutionRoute({ ...request, settings }, deps, providerSessionId)
      if (!resolved.ok) unavailable = batch.watermarkSignalId.forceLocalOnly ? '这批资料仅允许本机提炼，请指定本机模型。' : resolved.message
      else {
        target = resolved.modelUsed.provider + ' · ' + resolved.modelId
        stamp = routeStamp(deps.loadConfig(), resolved.modelUsed.provider, resolved.modelId)
        if (batch.signals.length) {
          const sample = preparePredictionSample({
            ...preview, settings, providerSessionId, target: resolved, sessionId: request.sessionId,
            workspacePath: request.workspacePath, profile: true, signal: new AbortController().signal,
            maxOutputTokens: 512, assertCurrent() {},
          })
          estimate = sample.estimate
          if (!sample.allowed({ blocked: (tokens, max) => budgetBlockedForPrediction({
            kind: 'profile', requestId: providerSessionId, sessionId: request.sessionId, workspacePath: request.workspacePath,
          }, tokens, max) })) unavailable = '这批样本的估算输入超过预测预算。'
        }
      }
    } catch { unavailable = '暂时无法读取提炼模型，请检查模型与渠道。' }
  }
  const version = createHash('sha256').update(JSON.stringify([
    scope, batch.watermarkSignalId, batch.tailId, batch.snapshot, target, stamp, settings, request.sessionId, request.workspacePath,
  ])).digest('hex')
  return {
    scope, version, active, target, estimate, unavailable, profile: batch.snapshot, batchSize: batch.signals.length,
    ...(details && batch.signals.length && !unavailable ? { preview } : {}),
  }
}
