// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { normalizeInstructionPredictionSettings } from '@shared/agents/instructionPrediction'
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import { resolveDictationPolicy } from '@shared/contracts/dictationPolicy'
import type { DictationReviewRequest, DictationReviewResult } from '@shared/contracts/dictationReview'
import { onPredictionPolicyChanged, onWorkspaceMountsChanged, registerRuntimeConfigurationListener } from '../config/config-store'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { beginPredictionUsage } from '../persistence/prediction-usage'
import { predictionDependencies, onInstructionPredictionStateChanged, type InstructionPredictionDependencies } from '../prediction/instruction-prediction-service'
import { isPlainRecord, withPredictionStore } from '../prediction/instruction-prediction-store'
import { boundProfileScope } from '../prediction/prediction-location'
import { resolvePredictionExecutionRoute } from '../prediction/prediction-route'
import { preparePredictionSample, samplePrediction, predictionFailure } from '../prediction/prediction-sampling'
import { dictationLocation, dictationTerms } from './dictation-terms'
import { fixedSpelling, reviewedText, reviewEvidence, reviewInstruction } from './dictation-text'

interface ExtensionOwner {
  installationId: string
  packageId: string
  appId: string
  assertCurrent(): void
  localOnly?: boolean
}

function validRequest(raw: unknown): raw is DictationReviewRequest {
  if (!isPlainRecord(raw) || typeof raw.text !== 'string' || !raw.text.trim()
    || typeof raw.requestId !== 'string' || !raw.requestId || typeof raw.recordingId !== 'string' || !raw.recordingId
    || raw.phase !== 'stable' && raw.phase !== 'final'
    || raw.revisions !== undefined && (!Array.isArray(raw.revisions) || raw.revisions.some(t => typeof t !== 'string'))
    || raw.sessionId != null && (typeof raw.sessionId !== 'string' || !raw.sessionId.trim())
    || raw.workspacePath != null && typeof raw.workspacePath !== 'string') return false
  const route = raw.fallbackModel
  return route == null || !raw.sessionId && isPlainRecord(route)
    && ['provider', 'model', 'backendType'].every(key => route[key] === undefined || typeof route[key] === 'string')
}

/** A scoped text task. No audio, conversation log, tool declarations, persistent candidates or prediction feedback. */
export async function reviewSpeech(raw: unknown, signal: AbortSignal, owner?: ExtensionOwner,
  deps: InstructionPredictionDependencies = predictionDependencies): Promise<DictationReviewResult> {
  if (!validRequest(raw)) throw new TypeError('听写整理输入无效。')
  const { sessionId, phase, text } = raw
  const original = { status: 'original', text } as const
  const unavailable = (reason: string): DictationReviewResult => ({ status: 'unavailable', text, reason })
  const cancelled = { status: 'cancelled', text } as const
  if (signal.aborted) return cancelled
  const config = deps.loadConfig()
  const policy = resolveDictationPolicy(config.voiceSettings?.speechToText?.dictationPolicy)
  const stable = phase === 'stable'
  if (stable && (!policy.realtime || policy.mode === 'faithful' || policy.mode === 'intent' || owner)) return original
  if (policy.mode === 'faithful' && !policy.useDictionary) return original
  if (owner && (!policy.allowExtensions || !policy.model || sessionId || raw.workspacePath)) return original

  const location = () => owner ? { allowed: true, workspacePath: null, binding: owner.installationId }
    : dictationLocation(sessionId, raw.workspacePath)
  const { allowed, workspacePath, binding } = location()
  if (!allowed) return unavailable('此会话未启用听写整理，保留原文。')
  const terms = owner ? [] : dictationTerms(policy, workspacePath, sessionId)
  const source = fixedSpelling(text, terms)
  if (policy.mode === 'faithful') return source === text ? original : { status: 'reviewed', text: source }
  const styleSettings = (value: typeof config) => predictionSettingsForScope(
    normalizeInstructionPredictionSettings(value.instructionPrediction), workspacePath, sessionId, owner?.installationId)
  const settings = styleSettings(config)
  if (owner && !settings.pluginEnabled) return original
  const stamp = JSON.stringify([policy, settings])
  settings.localOnly ||= !policy.allowExternal || policy.localOnly || !!owner?.localOnly
  settings.modelSelection = policy.model ?? null
  settings.route = policy.model ? 'dedicated' : 'session'
  settings.inputBudget = policy.inputBudget
  const providerSessionId = 'dictation:' + randomUUID()
  const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
  const abort = new AbortController()
  const combined = AbortSignal.any([signal, abort.signal])
  const target = resolvePredictionExecutionRoute({ settings, sessionId, workspacePath, dictation: true, fallbackModel: raw.fallbackModel }, deps, providerSessionId)
  if (!target.ok) return unavailable('整理模型不可用或不符合外发设置，保留原文。')
  // Session model changes can be independent of provider configuration changes.
  const sessionRoute = () => {
    if (!sessionId || policy.model) return
    const meta = deps.getSessionMetadata(sessionId)
    return JSON.stringify([meta?.apiProvider, meta?.model, meta?.backendType])
  }
  const initialRoute = sessionRoute()
  const assertCurrent = () => {
    combined.throwIfAborted()
    owner?.assertCurrent()
    target.assertRouteCurrent?.()
    const live = deps.loadConfig()
    const current = location()
    if (!current.allowed || current.binding !== binding || sessionRoute() !== initialRoute
      || generation !== getMainSessionRuntimeAuthorityGeneration(sessionId)
      || stamp !== JSON.stringify([resolveDictationPolicy(live.voiceSettings?.speechToText?.dictationPolicy), styleSettings(live)])) {
      throw new Error('prediction_stale')
    }
  }
  const invalidate = () => { try { assertCurrent() } catch { abort.abort() } }
  const borrow = !owner && policy.useProfile && settings.profileEnabled
  const stop = [registerRuntimeConfigurationListener(invalidate), onPredictionPolicyChanged(invalidate),
    onWorkspaceMountsChanged(invalidate)]
  if (borrow) stop.push(onInstructionPredictionStateChanged(() => abort.abort()))
  const usage = beginPredictionUsage({
    requestId: raw.requestId, kind: stable ? 'dictation_stable' : policy.mode === 'intent' ? 'dictation_intent' : 'dictation_review',
    sessionId, workspacePath, installationId: owner?.installationId, packageId: owner?.packageId, appId: owner?.appId,
    automatic: stable,
  })
  try {
    assertCurrent()
    const profiles: string[] = []
    if (borrow) for (const scope of settings.readScopes) {
      const profile = await withPredictionStore(store => store.readPredictionProfileSnapshot(), boundProfileScope(scope, workspacePath, sessionId))
      assertCurrent()
      if (profile.content && (!profile.localOnly || settings.localOnly)) profiles.push(profile.content)
    }
    // Never include every interim character, unassociated terms, project paths or model credentials.
    const sample = preparePredictionSample({
      target, settings, providerSessionId, sessionId, workspacePath, assertCurrent, signal: combined, dictation: true,
      plugin: !!owner, maxOutputTokens: policy.outputBudget,
      systemPrompt: reviewInstruction(policy.mode),
      userPrompt: JSON.stringify({ transcript: source, terms: reviewEvidence(raw, terms),
        ...(profiles.length && { profiles }), ...(policy.mode === 'polish' && !owner && { style: policy.style }) }),
    })
    if (policy.outputBudget && target.providerConfig.provider === 'openai-codex'
      && target.providerConfig.maxTokens === undefined) {
      usage.finish('budget')
      return unavailable('当前模型未启用自定义输出上限，保留原文。')
    }
    const result = await samplePrediction(sample, deps, usage)
    assertCurrent()
    const revision = reviewedText(result.text, source, policy, terms)
    if (!revision) {
      usage.finish(result.text.trim() ? 'filtered' : 'empty')
      return unavailable('未得到可核实的整理结果，保留原文。')
    }
    usage.finish('generated')
    return revision === text ? original : { status: 'reviewed', text: revision }
  } catch (error) {
    const outcome = predictionFailure(error, combined)
    usage.finish(outcome)
    if (signal.aborted) return cancelled
    return unavailable(outcome === 'budget' ? '整理预算不足，保留原文。' : '整理已中止或未完成，保留原文。')
  } finally {
    for (const unsubscribe of stop) unsubscribe()
  }
}
