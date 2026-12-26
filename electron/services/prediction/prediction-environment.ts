// SPDX-License-Identifier: MPL-2.0
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { clockFacts, contextHeadroom, recommendHandoff, type PredictionEnvironment } from '@shared/agents/predictionFacts'
import { parseInstructionPredictionRequest, type InstructionPredictionRequest } from '@shared/agents/instructionPrediction'
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import { estimateRuntimePromptTokens } from '@shared/runtime/context/runtimePromptTokenEstimate'
import { loadInstructionPredictionSettings } from '../config/config-store'
import { conversationContextPolicy } from '../harness/context/conversation-context-policy'
import { getSessionById } from '../persistence/database/app-database'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { readCurrentHandoff, readHandoffSource } from '../chat/context/handoff-evidence'
import { readPredictionEvidence } from './prediction-evidence'
import { predictionLocation } from './prediction-location'
import { predictionAttachments } from './prediction-media'
import { resolvePredictionExecutionRoute } from './prediction-route'
import { routeStamp } from '../providers/auxiliary-models'
import type { InstructionPredictionDependencies } from './instruction-prediction-service'

const signingKey = randomBytes(32)
export function reviewBinding(sessionId: string, revision: string, target: { provider: string; model: string },
  deps: Pick<InstructionPredictionDependencies, 'loadConfig'>) {
  return createHmac('sha256', signingKey).update(JSON.stringify([sessionId, revision, target.provider, target.model,
    routeStamp(deps.loadConfig(), target.provider, target.model), getMainSessionRuntimeAuthorityGeneration(sessionId)])).digest('hex')
}

type Evidence = ReturnType<typeof readPredictionEvidence>
export function currentEnvironment(request: InstructionPredictionRequest, evidence: Evidence,
  options: { preview?: boolean; wall?: boolean } = {}): PredictionEnvironment {
  const { sessionId, fallbackModel, estimate } = request
  if (!sessionId || !evidence.current()) return { facts: [], unavailable: '会话已改变' }
  const scope = { scope: sessionId, revision: evidence.revision, observedAt: Date.now() }
  const recent = evidence.messages
  const last = recent.at(-1)
  const question = request.draftText || [...recent].reverse().find(item => item.role === 'user')?.content || ''
  const timed = options.wall || /(?:今天|昨天|明天|日期|几点|时区|时间|多久|deadline|today|tomorrow|time zone)/iu.test(question)
  const facts = timed ? clockFacts(scope, { wall: true, lastInteraction: last?.timestamp }) : []
  const policy = (() => {
    try {
      return conversationContextPolicy.read({ sessionId, followSessionModel: true, selection: {
        backendType: fallbackModel?.backendType, model: fallbackModel?.model, apiProvider: fallbackModel?.provider,
      } })
    } catch { return null }
  })()
  // Use the pinned composer's full projection (provider anchor + deltas + draft) as an estimate only.
  // A different model or stale window can never become an execution or billing input.
  const matching = estimate && estimate.model === policy?.modelId && estimate.capacity === policy.modelCapacityTokens
  const tokens = matching ? estimate.tokens : null
  facts.push(...contextHeadroom(scope, { estimated: tokens, capacity: policy?.effectiveInputBudgetTokens ?? null,
    trigger: policy?.autoCompactTriggerTokens ?? null, automatic: !!policy?.automaticCompaction, source: '会话预算与输入器估算' }))
  const lastUser = recent.map(item => item.role).lastIndexOf('user')
  const growth = lastUser < 0 ? undefined : recent.slice(lastUser).reduce((sum, row) =>
    sum + estimateRuntimePromptTokens(row.content, policy?.modelId ?? undefined), 0)
  const decision = /已确认|已决定|已通过|已完成|已验收|agreed|decided|verified/iu.test(last?.content ?? '')
  const canPause = last?.role === 'assistant' && last.isComplete
  let reason = recommendHandoff(facts, { canPause, growth, decision, covered: false })
  if (reason) {
    const asset = readCurrentHandoff(sessionId)
    if (asset && asset.sourceMessageCount === readHandoffSource(sessionId)?.ids.length) reason = undefined
  }
  const key = createHash('sha256').update(JSON.stringify([sessionId, scope.revision, policy?.revision, evidence.checkpointId,
    getMainSessionRuntimeAuthorityGeneration(sessionId)])).digest('hex')
  return { facts, key, reason, ...(options.preview && { media: predictionAttachments(sessionId, recent) }) }
}

export function previewPredictionEnvironment(raw: unknown, deps?: InstructionPredictionDependencies): PredictionEnvironment {
  const request = parseInstructionPredictionRequest(raw)
  if (!request.sessionId) return { facts: [], unavailable: '没有已保存的会话' }
  const row = getSessionById(request.sessionId)
  const { allowed, workspacePath } = predictionLocation(row)
  if (!row || !allowed) return { facts: [], unavailable: '会话当前不可用' }
  const policy = predictionSettingsForScope(loadInstructionPredictionSettings(), workspacePath, row.id)
  if (!policy.chatEnabled || policy.environmentMode === 'off') return { facts: [], unavailable: '当前范围已关闭环境提示' }
  const evidence = readPredictionEvidence(row.id, 6)
  const deep = request.review === 'deep'
  const snapshot = currentEnvironment(request, evidence, { preview: deep && policy.environmentMode === 'prediction', wall: deep })
  if (!deep || !deps) return snapshot
  const target = resolvePredictionExecutionRoute({ ...request, workspacePath, settings: policy }, deps, 'prediction-review:' + randomUUID())
  if (!target.ok) return { ...snapshot, media: [], mediaUnavailable: target.message }
  const model = target.modelUsed
  return { ...snapshot, target: model.provider + ' · ' + model.model,
    binding: reviewBinding(row.id, evidence.revision, model, deps) }
}
