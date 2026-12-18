// SPDX-License-Identifier: MPL-2.0
import { pluginPredictionSettings } from './plugin-prediction-settings'
import { predictionSettingsForScope, type EffectivePredictionSettings, type PredictionPreview } from '@shared/agents/predictionPolicy'
import { buildPredictionPrompt } from '@shared/agents/predictionPrompts'
import { resolvePredictionExecutionRoute } from './prediction-route'
import { beginPredictionUsage, budgetBlockedForPrediction } from '../persistence/prediction-usage'
import { forgetPredictionPrefixes, inspectPredictionPrefix } from './prediction-prefix'
import { preparePredictionSample, samplePrediction, predictionFailure } from './prediction-sampling'
import { estimateRuntimePromptTokens } from '@shared/runtime/context/runtimePromptTokenEstimate'
import type { PredictionInputEstimate } from '@shared/agents/predictionPolicy'
import { compactEvidence, predictionTranscript, readPredictionEvidence } from './prediction-evidence'
import { reviewPredictionContext } from './prediction-review'
import { readReviewMedia } from './prediction-media'
import { previewPredictionEnvironment, reviewBinding } from './prediction-environment'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { randomUUID } from 'node:crypto'
import { parsePredictionModelOutput } from './prediction-candidates'
import { rememberChatPrediction } from './chat-prediction-history'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createModelCacheHint } from '@hongbaoshu/harness-core'
import { auxiliaryPlan, conversationScopeKeys, routeStamp } from '../providers/auxiliary-models'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import {
  parseInstructionPredictionRequest,
  type InstructionPredictionMode,
  type InstructionPredictionModelSelection,
  type InstructionPredictionRequest,
  type InstructionPredictionResult,
  type InstructionPredictionSignalInput,
  type InstructionPredictionStateSnapshot,
  type InstructionPredictionSummarizeRequest,
  type InstructionPredictionSummarizeResult,
} from '@shared/agents/instructionPrediction'
import { resolveApiProviderConfig } from '../chat/providers/api-provider-config'
import { ProviderManager } from '../ai/provider-manager'
import {
  loadConfig,
  loadInstructionPredictionSettings,
  loadInstructionPredictionSettingsAsync,
  saveInstructionPredictionSettings,
  type AppConfig,
} from '../config/config-store'
import { captureWorkspaceAgentsSnapshot } from '../harness/chat/workspace-agents-context'
import { getRecentPredictionMessages, getSessionById, getSessionMetadata, type DbMessage } from '../persistence/database/app-database'
import { WorkspaceGitReviewService } from '../workspace/git/workspace-git-review-service'
import { readProjectMemoryEnabled } from '../workspace/project-memory-preferences'
import { boundProfileScope, predictionLocation, predictionPersistenceAllowed, readPredictionWorkspaceSummary } from './prediction-location'
import {
  readPrivateProjectMemory,
  resolveProjectMemoryStoragePath,
} from '../workspace/project-memory-storage'
import { loadRecentWorkLedger } from '../workspace/sidecars/recent-work-ledger'
import { withPredictionStore } from './instruction-prediction-store'
import { parsePredictionLearningRequest, type PredictionLearningReview } from '@shared/agents/predictionLearning'
import { inspectLearningBatch, profilePrompts } from './prediction-learning-review'

type PredictionProviderManagerPort = Pick<
  ProviderManager,
  'configureForExecutionRoute' | 'acquireHarnessCoreSessionModelLease' | 'destroyAll'
>

export interface InstructionPredictionDependencies {
  readonly loadConfig: () => AppConfig
  readonly resolveApiProviderConfig: typeof resolveApiProviderConfig
  readonly createProviderManager: () => PredictionProviderManagerPort
  readonly getSessionById: typeof getSessionById
  readonly getSessionMetadata: typeof getSessionMetadata
  readonly getRecentPredictionMessages: typeof getRecentPredictionMessages
  readonly readWorkspaceContextSummary: (workspacePath: string | null, signal: AbortSignal) => Promise<string>
}

const MAX_RECENT_TURNS = 6
const MAX_MESSAGE_EXCERPT_CHARS = 520
const MAX_WORKSPACE_DOC_CHARS = 900

const inFlightPredictions = new Map<string, AbortController>()
const changeListeners = new Set<(snapshot: InstructionPredictionStateSnapshot) => void>()
let personalRevision = 0

export function onInstructionPredictionStateChanged(
  listener: (snapshot: InstructionPredictionStateSnapshot) => void,
): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

function notifyStateChanged(snapshot: InstructionPredictionStateSnapshot): InstructionPredictionStateSnapshot {
  if (!snapshot.scope) personalRevision++
  for (const listener of changeListeners) {
    try {
      listener(snapshot)
    } catch {
      // Listener errors must never break host operations.
    }
  }
  return snapshot
}

export async function getInstructionPredictionState(): Promise<InstructionPredictionStateSnapshot> {
  return withPredictionStore(async store => {
    const [profile, settings] = await Promise.all([store.readPredictionProfileSnapshot(), loadInstructionPredictionSettingsAsync()])
    return { settings, profile }
  })
}

export function invalidatePredictionRuns() {
  cancelPredictionLearning()
  for (const controller of inFlightPredictions.values()) controller.abort()
  forgetPredictionPrefixes()
}

export async function publishPredictionChanges() {
  invalidatePredictionRuns()
  return notifyStateChanged(await getInstructionPredictionState())
}

export async function updateInstructionPredictionSettingsState(
  rawPatch: unknown,
): Promise<InstructionPredictionStateSnapshot> {
  return withPredictionStore(async store => {
    const profile = await store.readPredictionProfileSnapshot()
    const settings = saveInstructionPredictionSettings(
      rawPatch && typeof rawPatch === 'object' ? rawPatch as Record<string, unknown> : {},
    )
    invalidatePredictionRuns()
    return notifyStateChanged({ settings, profile })
  })
}

export async function updateInstructionPredictionProfileContent(
  rawContent: unknown,
): Promise<InstructionPredictionStateSnapshot> {
  if (typeof rawContent !== 'string' || rawContent.includes('\0')) {
    throw new TypeError('instruction_prediction_profile_content_invalid')
  }
  return withPredictionStore(async store => {
    cancelPredictionLearning('global')
    for (const ctrl of inFlightPredictions.values()) ctrl.abort()
    const config = loadConfig()
    const profile = await store.savePredictionProfileContent(rawContent, Boolean(config.instructionPrediction?.policy?.localOnly
      || auxiliaryPlan(config, 'prediction')?.localOnly))
    return notifyStateChanged({ settings: await loadInstructionPredictionSettingsAsync(), profile })
  })
}

export function cancelInstructionPrediction(requestId: unknown): boolean {
  if (typeof requestId !== 'string' || !requestId.trim()) return false
  const controller = inFlightPredictions.get(requestId.trim())
  if (!controller) return false
  inFlightPredictions.delete(requestId.trim())
  controller.abort()
  return true
}

function escapeXml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars)}…`
}

async function readWorkspaceMemoryExcerptReadOnly(
  workspacePath: string,
  config: AppConfig,
  signal: AbortSignal,
): Promise<string> {
  if (!readProjectMemoryEnabled(workspacePath, config.projectMemoryPreferences)) {
    return ''
  }
  try {
    const storagePath = resolveProjectMemoryStoragePath(workspacePath)
    if (storagePath) {
      const relocated = await readPrivateProjectMemory(storagePath, signal)
      if (relocated?.content.trim()) {
        return clipText(relocated.content, MAX_WORKSPACE_DOC_CHARS)
      }
    }
    const legacyPath = path.join(workspacePath, PROJECT_MEMORY_RELATIVE_PATH)
    const stat = await fs.lstat(legacyPath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > 128 * 1024) {
      return ''
    }
    const content = await fs.readFile(legacyPath, 'utf8')
    return content.includes('\0') ? '' : clipText(content, MAX_WORKSPACE_DOC_CHARS)
  } catch {
    return ''
  }
}

async function defaultReadWorkspaceContextSummary(
  workspacePath: string | null,
  signal: AbortSignal,
): Promise<string> {
  if (!workspacePath) return ''
  let rootRealPath: string
  try {
    rootRealPath = await fs.realpath(workspacePath)
  } catch {
    return ''
  }
  if (signal.aborted) return ''

  const config = loadConfig()
  const parts: string[] = [`workspace_name: ${path.basename(rootRealPath)}`]

  const [agentsResult, memoryResult, gitResult] = await Promise.allSettled([
    captureWorkspaceAgentsSnapshot(rootRealPath, signal),
    readWorkspaceMemoryExcerptReadOnly(rootRealPath, config, signal),
    new WorkspaceGitReviewService().getSummary(rootRealPath),
  ])

  if (agentsResult.status === 'fulfilled' && agentsResult.value?.body) {
    parts.push(`[${agentsResult.value.fileName} excerpt]\n${clipText(agentsResult.value.body, MAX_WORKSPACE_DOC_CHARS)}`)
  }
  if (memoryResult.status === 'fulfilled' && memoryResult.value) {
    parts.push(`[project_memory read-only excerpt]\n${memoryResult.value}`)
  }
  try {
    const recent = loadRecentWorkLedger(rootRealPath)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, 6)
    if (recent.length > 0) {
      const lines = recent
        .map((entry) => `${entry.operation ?? entry.kind}: ${entry.path ?? entry.summary ?? ''}`.trim())
        .filter(Boolean)
      if (lines.length > 0) {
        parts.push(`[recent_workspace_activity]\n${lines.join('\n')}`)
      }
    }
  } catch {
    // Non-fatal sidecar read isolation.
  }

  if (gitResult.status === 'fulfilled') {
    const summary = gitResult.value
    const fileSample = summary.files.slice(0, 12).map((item) => `${item.status}: ${item.path}`)
    parts.push(
      `[git_status] branch=${summary.branch ?? 'detached'} changed_count=${summary.files.length}${
        fileSample.length > 0 ? `\n${fileSample.join('\n')}` : ''
      }`,
    )
  }

  return parts.join('\n\n')
}

const defaultDependencies: InstructionPredictionDependencies = {
  loadConfig,
  resolveApiProviderConfig,
  createProviderManager: () => new ProviderManager(),
  getSessionById,
  getSessionMetadata,
  getRecentPredictionMessages,
  readWorkspaceContextSummary: defaultReadWorkspaceContextSummary,
}

export { defaultDependencies as predictionDependencies }

export { normalizeCompletionSuffix, parsePredictionModelOutput } from './prediction-candidates'

export function inspectPredictionEnvironment(raw: unknown) {
  return previewPredictionEnvironment(raw, defaultDependencies)
}

function formatRecentConversation(messages: readonly Pick<DbMessage, 'role' | 'content'>[]): string {
  const conversational = messages.filter(
    (msg) => (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string' && msg.content.trim(),
  )
  const tail = conversational.slice(-MAX_RECENT_TURNS)
  if (tail.length === 0) return '(new conversation with no prior messages)'
  return tail
    .map((msg) => {
      const roleTag = msg.role === 'user' ? 'USER' : 'ASSISTANT'
      const excerpt = compactEvidence(msg.content, MAX_MESSAGE_EXCERPT_CHARS)
      return `[${roleTag}]\n${escapeXml(excerpt)}`
    })
    .join('\n\n')
}

export { requestExtensionPrediction } from './extension-prediction'

function promptFor(settings: EffectivePredictionSettings, mode: InstructionPredictionMode, count: number) {
  return [buildPredictionPrompt({ mode, count, direction: settings.direction, prompts: settings.prompts,
    expression: settings.expression, checkOmissions: settings.checkOmissions }),
    settings.guidanceEnabled && settings.guidance.trim()].filter(Boolean).join('\n')
}

/** Agent-visible route proof. Do not expose workspace samples, credentials or a live provider config. */
export function describePredictionTarget(settings: EffectivePredictionSettings, sessionId: string, metadata: Record<string, unknown>, workspacePath?: string | null) {
  const route = resolvePredictionExecutionRoute({ settings, sessionId, workspacePath: workspacePath ?? null }, {
    ...defaultDependencies, getSessionMetadata: () => metadata,
  }, 'prediction-review:' + randomUUID())
  return route.ok ? route.modelUsed : { unavailable: route.message }
}

export async function runPluginPrediction(input: {
  dependencies?: Partial<InstructionPredictionDependencies>
  secretary?: { sessionModel: InstructionPredictionModelSelection | undefined; keys: string[] }
  installationId: string
  packageId?: string
  appId?: string
  requestId: string
  scopeKey: string
  signal: AbortSignal
  assertCurrent(): void
  mode: InstructionPredictionMode
  draftText: string
  userPrompt: string
  count: number
  excludeCandidates?: readonly string[]
  rolePlay?: boolean
  onModel?(model: string): void
}) {
  const deps = { ...defaultDependencies, ...input.dependencies }
  const { installationId, requestId, packageId, appId, signal, count, mode } = input
  const usage = beginPredictionUsage({ kind: 'plugin', requestId, installationId, packageId, appId })
  try {
    const readSettings = () => pluginPredictionSettings(installationId, deps, !!input.secretary, input.secretary?.keys)
    const settings = readSettings()
    const revision = personalRevision
    if (!settings.enabled) throw new Error('prediction_disabled')
    const assertCurrent = () => {
      input.assertCurrent()
      if (settings.includePersonalStyle && personalRevision !== revision) throw new Error('prediction_stale')
      if (JSON.stringify(settings) !== JSON.stringify(readSettings())) throw new Error('prediction_stale')
    }
    assertCurrent()
    const providerSessionId = 'plugin-prediction:' + randomUUID()
    const target = resolvePredictionExecutionRoute({ settings, secretaryKeys: input.secretary?.keys ?? [], fallbackModel: input.secretary?.sessionModel ?? null }, deps, providerSessionId)
    if (!target.ok) {
      usage.finish('denied')
      throw new Error('Prediction model is unavailable. ' + target.message)
    }
    const personal = settings.profileEnabled && settings.includePersonalStyle && !input.rolePlay
      ? await withPredictionStore(store => store.readPredictionProfileSnapshot()) : undefined
    assertCurrent()
    const userPrompt = personal?.content && (!personal.localOnly || settings.localOnly)
      ? input.userPrompt + '\n<global_input_style_profile>' + escapeXml(personal.content) + '</global_input_style_profile>' : input.userPrompt
    const sample = preparePredictionSample({ providerSessionId, signal, settings, target, assertCurrent, plugin: true,
      userPrompt, systemPrompt: promptFor(settings, mode, count) })
    const { text } = await samplePrediction(sample, deps, usage)
    input.onModel?.(target.modelId)
    const candidates = parsePredictionModelOutput(text, mode, input.draftText, count, input.excludeCandidates, input.rolePlay)
    usage.finish(candidates.length ? 'generated' : emptyOutcome(text))
    return [...candidates]
  } catch (error) {
    usage.finish(predictionFailure(error, signal))
    throw error
  }
}

function emptyOutcome(text: string) {
  return !text.trim() || /^\s*(?:\{\s*"candidates"\s*:\s*)?\[\s*\]\s*\}?\s*$/u.test(text) ? 'empty' : 'filtered'
}

async function runPredictionSummary(input: {
  deps: InstructionPredictionDependencies
  request: InstructionPredictionSummarizeRequest
  userPrompt: string
  systemPrompt: string
  signal: AbortSignal
  assertCurrent(): void
}) {
  const { deps, request, signal } = input
  const { workspacePath, sessionId, automatic } = request
  const providerSessionId = 'profile-summary:' + randomUUID()
  const usage = beginPredictionUsage({ requestId: providerSessionId, kind: 'profile', sessionId, workspacePath, automatic })
  try {
    const settings = predictionSettingsForScope(loadInstructionPredictionSettings(), workspacePath, sessionId)
    if (request.forceLocalOnly) settings.localOnly = true
    if (!settings.learningEnabled || automatic && !settings.profileAutoUpdateEnabled) throw new Error('prediction_disabled')
    const target = resolvePredictionExecutionRoute({ ...request, settings }, deps, providerSessionId)
    if (!target.ok) {
      usage.finish('denied')
      throw new Error(target.message)
    }
    const sample = preparePredictionSample({ ...input, settings, target, sessionId, workspacePath, providerSessionId, maxOutputTokens: 512, profile: true })
    const { text } = await samplePrediction(sample, deps, usage)
    usage.finish(text.trim() ? 'generated' : 'empty')
    return text
  } catch (error) {
    usage.finish(predictionFailure(error, signal))
    throw error
  }
}

async function prepareChat(request: InstructionPredictionRequest, deps: InstructionPredictionDependencies, signal: AbortSignal,
  usage?: Pick<ReturnType<typeof beginPredictionUsage>, 'blocked'>): Promise<
    | { sample: ReturnType<typeof preparePredictionSample>; preview: PredictionPreview; mode: InstructionPredictionMode; count: number }
    | { sample?: undefined; code: string; message: string; target?: string; systemPrompt?: string; preview?: PredictionPreview }
  > {
  const { sessionId } = request
  const initial = loadInstructionPredictionSettings()
  const disabled = !initial.enabled || request.trigger === 'auto_after_turn' && !initial.autoTriggerAfterTurn
  if (disabled) return { code: 'prediction_disabled', message: '预测已关闭。' } as const
  const row = sessionId ? deps.getSessionById(sessionId) : null
  const { workspacePath, allowed } = predictionLocation(row, request.workspacePath)
  if (!allowed || sessionId && !row) return { code: 'prediction_session_denied', message: '当前会话已失效或不允许使用对话预测。' } as const
  const settings = predictionSettingsForScope(initial, workspacePath, sessionId)
  if (auxiliaryPlan(deps.loadConfig(), 'prediction', conversationScopeKeys(sessionId, workspacePath))?.localOnly) settings.localOnly = true
  if (!settings.chatEnabled) return { code: 'prediction_disabled', message: '当前范围的对话预测已关闭。' } as const
  const budget = usage ?? { blocked: (estimate: number | null, max?: number) => budgetBlockedForPrediction({
    kind: request.trigger === 'manual' ? 'manual' : 'auto', requestId: request.requestId, sessionId, workspacePath,
  }, estimate, max) }
  const providerSessionId = 'prediction:' + randomUUID()
  const target = resolvePredictionExecutionRoute({ ...request, workspacePath, settings }, deps, providerSessionId)
  if (!target.ok) return target
  const mode = request.draftText.trim() ? 'completion' : 'next_turn'
  const count = settings.count ?? 3
  const systemPrompt = promptFor(settings, mode, count)
  const summary = { target: target.modelUsed.provider + ' · ' + target.modelId, model: target.modelUsed, systemPrompt }
  const authority = getMainSessionRuntimeAuthorityGeneration(sessionId)
  const evidence = sessionId && deps.getRecentPredictionMessages === getRecentPredictionMessages
    ? readPredictionEvidence(sessionId, MAX_RECENT_TURNS) : undefined
  const messages = evidence?.messages ?? (sessionId ? deps.getRecentPredictionMessages(sessionId, MAX_RECENT_TURNS, MAX_MESSAGE_EXCERPT_CHARS) : [])
  const last = messages.at(-1)
  if (!sessionId || !last || !messages.some(msg => msg.content?.trim())) {
    return { ...summary, code: 'prediction_empty', message: '当前会话暂无可见消息。' } as const
  }
  if (request.media && (!evidence || settings.contextMode === 'full' || settings.environmentMode !== 'prediction')) {
    return { ...summary, code: 'prediction_media_denied', message: '附件复核需要允许预测读取资料并使用独立精简请求，未发送附件。' }
  }
  if (request.media && evidence && request.media.binding !== reviewBinding(sessionId, evidence.revision, target.modelUsed, deps)) {
    return { ...summary, code: 'prediction_stale', message: '会话或预测渠道已改变，请重新选择要复核的附件。' }
  }
  let workspaceBinding: string | undefined
  let recheckEvidence: (() => void) | undefined
  const assertCurrent = () => {
    signal.throwIfAborted()
    recheckEvidence?.()
    if (workspaceBinding && workspaceBinding !== boundProfileScope('workspace', workspacePath, sessionId)) throw new Error('prediction_stale')
    const live = deps.getSessionById(sessionId)
    const location = predictionLocation(live)
    if (!live || !location.allowed || location.workspacePath !== workspacePath
      || authority !== getMainSessionRuntimeAuthorityGeneration(sessionId) || evidence && !evidence.current()
      || JSON.stringify(initial) !== JSON.stringify(loadInstructionPredictionSettings())
      || row && live.updatedAt !== row.updatedAt) throw new Error('prediction_stale')
  }
  const sections: string[] = []
  const sources = ['当前草稿', '可见会话']
  if (evidence && request.review && !request.media) {
    const review = await reviewPredictionContext(request, settings, evidence, workspacePath, signal, MAX_WORKSPACE_DOC_CHARS)
    recheckEvidence = review.validate
    assertCurrent()
    if (review.data) sections.push('<reference_only>' + escapeXml(review.data) + '</reference_only>')
    sources.push(...review.sources)
  }
  if (settings.referenceEnabled && settings.referenceText.trim()) {
    sections.push('<reference_only>' + escapeXml(settings.referenceText.trim()) + '</reference_only>')
    sources.push('附加资料')
  }
  if (request.review && settings.environmentMode === 'prediction' && !request.media) {
    const workspaceSummary = await readPredictionWorkspaceSummary(workspacePath, sessionId, signal, deps.readWorkspaceContextSummary)
    if (workspaceSummary.trim()) {
      sections.push('<workspace_context>\n' + escapeXml(workspaceSummary.trim()) + '\n</workspace_context>')
      sources.push('工作区只读摘要')
    }
  }
  const referenceEnd = sections.length
  if (settings.profileEnabled && !settings.readScopes.length) sources.push('未绑定工作区，未读取画像')
  for (const [field, key] of Object.entries(settings.sources)) {
    sources.push((key.startsWith('session:') ? '会话覆盖' : '工作区覆盖') + ' · ' + field)
  }
  for (const kind of settings.readScopes) {
    const scope = boundProfileScope(kind, workspacePath, sessionId)
    if (kind === 'workspace') workspaceBinding = scope
    const style = await withPredictionStore(store => store.readPredictionContext(3, sessionId, settings.localOnly, workspacePath), scope)
    if (scope !== boundProfileScope(kind, workspacePath, sessionId)) throw new Error('prediction_stale')
    if (style.profile.localOnly && !settings.localOnly) sources.push('已排除仅本机画像')
    else if (style.profile.content.trim()) {
      sources.push('输入画像 · ' + kind)
      const tag = kind + '_input_style_profile'
      sections.push('<' + tag + '>\n' + escapeXml(style.profile.content.trim()) + '\n</' + tag + '>')
    }
    if (kind === settings.profileScope && style.recentEdits.length) {
      sources.push('本会话纠偏')
      const edits = style.recentEdits.map(pair => '- suggested: ' + escapeXml(pair.suggestedText) + ' => user_edited_to: ' + escapeXml(pair.actualText))
      sections.push('<recent_user_edits>\n' + edits.join('\n') + '\n</recent_user_edits>')
    }
  }
  const profileEnd = sections.length
  if (request.directionHint) {
    sections.push('<direction_hint>' + escapeXml(request.directionHint) + '</direction_hint>')
    sources.push('本次预测方向')
  }
  const draft = '<current_draft mode="' + mode + '">\n' + escapeXml(request.draftText) + '\n</current_draft>'
  const media = request.media && evidence && await readReviewMedia({ sessionId, messages: evidence.messages, media: request.media,
    signal, provider: target.providerConfig, config: deps.loadConfig(), assertCurrent })
  if (media) sources.push('本次授权 · ' + media.transfer)
  const common = { target, settings, providerSessionId, sessionId, workspacePath, signal, assertCurrent, media: media?.part,
    maxOutputTokens: count <= 3 ? 320 : Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(count * 320 / 3)), systemPrompt }
  const tokens = (text: string) => estimateRuntimePromptTokens(text, target.modelId)
  const profile = tokens(sections.slice(referenceEnd, profileEnd).join('\n'))
  const reference = tokens(sections.slice(0, referenceEnd).join('\n'))
  const rules = settings.guidanceEnabled ? tokens(settings.guidance.trim()) : 0
  const draftTokens = tokens(request.draftText)
  function estimate(input: number, basis: PredictionInputEstimate['basis'], base: number) {
    const reply = basis === 'verified' ? tokens(last?.content ?? '') : 0
    const known = reply + profile + rules + reference + draftTokens
    const added = Math.min(input, Math.max(known, input - base))
    return { input, basis, added, ...(basis === 'verified' && { reusable: input - added }),
      reply, instruction: Math.max(0, added - known), profile, reference, rules, draft: draftTokens }
  }
  const strict = settings.contextMode === 'full'
  const session = settings.contextMode === 'session'
  let reason = '仅摘要与近期对话'
  if ((strict || session) && !media) {
    const inspected = inspectPredictionPrefix(sessionId, target.providerConfig,
      routeStamp(deps.loadConfig(), target.modelUsed.provider, target.modelId), last.role === 'assistant' ? last.content : '', evidence?.checkpointId)
    reason = inspected.reason
    if (inspected.snapshot) {
      const userPrompt = [...sections, draft].join('\n\n')
      const sample = preparePredictionSample({ ...common, snapshot: inspected.snapshot, userPrompt })
      if (!sample.allowed(budget)) return { ...summary, code: 'usage_budget', message: '会话上下文超出预测预算。' }
      assertCurrent()
      const prefix = inspected.snapshot.prefix
      const base = tokens(JSON.stringify({ ...prefix, messages: prefix.messages.slice(0, -1) }))
      const preview: PredictionPreview = { ...summary, mode: 'full', input: userPrompt, reason,
        sources: [...sources, '会话请求 · ' + sample.request.messages.length + ' 条消息 · ' + sample.request.tools.length + ' 项声明'],
        estimate: sample.estimate, breakdown: estimate(sample.estimate, 'verified', base) }
      return { sample, preview, mode, count } as const
    }
    if (strict) return { ...summary, code: 'prediction_full_unavailable', message: reason }
  }
  target.assertRouteCurrent?.()
  assertCurrent()
  const contextStart = sections.length
  if (session) {
    const transcript = evidence ? predictionTranscript(sessionId) : messages.map(({ role, content }) => ({ role, text: content }))
    if (!transcript.length) return { ...summary, code: 'prediction_empty', message: '当前会话暂无可见内容。' }
    sections.push('<session_context>\n' + escapeXml(JSON.stringify(transcript)) + '\n</session_context>')
    sources.push('当前有效会话 · ' + transcript.length + ' 条')
    reason = '沿用会话上下文 · 未核验缓存前缀'
  } else {
    if (evidence?.summary) {
      sections.push('<checkpoint>\n' + escapeXml(compactEvidence(evidence.summary, MAX_WORKSPACE_DOC_CHARS)) + '\n</checkpoint>')
      sources.push('可见压缩摘要')
    }
    sections.push('<recent_conversation>\n' + formatRecentConversation(messages) + '\n</recent_conversation>')
  }
  const base = tokens(sections.slice(contextStart).join('\n\n'))
  sections.push(draft)
  const userPrompt = sections.join('\n\n')
  const sample = preparePredictionSample({ ...common, userPrompt, cacheKey: createModelCacheHint({
    cacheIdentity: 'predict:' + sessionId, messages: [], tools: [],
  }).key })
  const preview: PredictionPreview = { ...summary, input: userPrompt, sources, estimate: sample.estimate, mode: session ? 'full' : 'compact', reason,
    ...(!media && { breakdown: estimate(sample.estimate, session ? 'session' : 'compact', base) }) }
  if (!sample.allowed(budget)) return { ...summary, code: 'usage_budget', message: '预测输入超出预算。', preview } as const
  return { sample, preview, mode, count } as const
}

export async function previewInstructionPrediction(raw: unknown, dependencies?: Partial<InstructionPredictionDependencies>): Promise<PredictionPreview> {
  const plan = await prepareChat(parseInstructionPredictionRequest(raw), { ...defaultDependencies, ...dependencies }, new AbortController().signal)
  if (plan.sample) return plan.preview
  return { target: plan.target ?? '', sources: [], systemPrompt: plan.systemPrompt ?? '', input: '',
    ...plan.preview, mode: 'unavailable', reason: plan.message }
}

export async function predictNextInstructions(rawRequest: unknown, dependencies?: Partial<InstructionPredictionDependencies>): Promise<InstructionPredictionResult> {
  const deps = { ...defaultDependencies, ...dependencies }
  const request = parseInstructionPredictionRequest(rawRequest)
  const { requestId, trigger, sessionId } = request
  const row = sessionId && loadInstructionPredictionSettings().enabled ? deps.getSessionById(sessionId) : null
  const { workspacePath } = predictionLocation(row, null)
  const usage = beginPredictionUsage({ requestId, kind: trigger === 'manual' ? 'manual' : 'auto', sessionId, workspacePath })
  cancelInstructionPrediction(requestId)
  const controller = new AbortController()
  inFlightPredictions.set(requestId, controller)
  try {
    const plan = await prepareChat(request, deps, controller.signal, usage)
    if (!plan.sample) {
      const { code, message } = plan
      usage.finish(code === 'usage_budget' ? 'budget' : code === 'prediction_disabled' ? 'disabled' : code === 'prediction_empty' ? 'skipped' : 'denied')
      if (code === 'prediction_disabled' || code === 'prediction_empty') return { status: 'empty', requestId }
      return { status: 'error', requestId, code, message }
    }
    usage.plan(plan.preview.breakdown)
    const { text, receipt, cache, duration, used } = await samplePrediction(plan.sample, deps, usage)
    const candidates = parsePredictionModelOutput(text, plan.mode, request.draftText, plan.count, request.excludeCandidates)
    plan.sample.input.assertCurrent()
    usage.finish(candidates.length ? 'generated' : emptyOutcome(text))
    if (!candidates.length) return { status: 'empty', requestId }
    const generated = { status: 'ok', requestId, mode: plan.mode, candidates, modelUsed: plan.sample.input.target.modelUsed } as const
    let history
    if (deps.getRecentPredictionMessages === getRecentPredictionMessages) {
      try { history = rememberChatPrediction(request, generated) }
      catch { return { ...generated, ...(receipt && { receipt }), diagnostics: ['本次候选未能保存，仅临时显示。'] } }
    }
    return { ...generated, ...(history && { history }),
      diagnostics: [...plan.preview.sources, plan.preview.reason,
        '估算输入 ' + plan.sample.estimate + ' Token · ' + (used === undefined ? '实际输入未知' : '渠道输入 ' + used + ' Token'),
        cache, '采样耗时 ' + duration + ' ms'],
      ...(receipt && { receipt }) }
  } catch (error) {
    const outcome = predictionFailure(error, controller.signal)
    usage.finish(outcome)
    if (outcome === 'cancelled' || outcome === 'stale') return { status: 'cancelled', requestId }
    return { status: 'error', requestId, code: 'prediction_execution_failed',
      message: outcome === 'budget' ? '预测预算不足。' : error instanceof Error ? error.message : String(error) }
  } finally {
    if (inFlightPredictions.get(requestId) === controller) inFlightPredictions.delete(requestId)
  }
}

const activeSummaries = new Map<string, AbortController>()
const scheduledSummaries = new Map<string, ReturnType<typeof setTimeout>>()

function cancelPredictionLearning(scope?: string) {
  for (const [key, timer] of scheduledSummaries) {
    if (scope && key !== scope) continue
    clearTimeout(timer)
    scheduledSummaries.delete(key)
  }
  for (const [key, active] of activeSummaries) {
    if (scope && key !== scope) continue
    active.abort()
    activeSummaries.delete(key)
  }
}

function learningLocation(input: InstructionPredictionSummarizeRequest, deps: InstructionPredictionDependencies) {
  const settings = loadInstructionPredictionSettings()
  const row = input.sessionId ? deps.getSessionById(input.sessionId) : null
  if (input.sessionId && !row) throw new Error('找不到当前会话，无法确认画像范围。')
  const { workspacePath, allowed } = predictionLocation(row, input.workspacePath)
  if (!allowed || !predictionPersistenceAllowed(row?.metadata)) throw new Error('当前会话不允许使用输入风格画像。')
  if (input.workspacePath && input.sessionId && input.workspacePath !== workspacePath) throw new Error('会话工作区已更改或尚未绑定。')
  const policy = predictionSettingsForScope(settings, workspacePath, input.sessionId)
  if (auxiliaryPlan(deps.loadConfig(), 'prediction', conversationScopeKeys(input.sessionId, workspacePath))?.localOnly) policy.localOnly = true
  return { settings, policy, workspacePath }
}

function learningContext(input: InstructionPredictionSummarizeRequest, deps: InstructionPredictionDependencies) {
  const location = learningLocation(input, deps)
  return { ...location, scope: boundProfileScope(location.policy.profileScope, location.workspacePath, input.sessionId) }
}

export async function reviewPredictionLearning(raw: unknown,
  dependencies?: Partial<InstructionPredictionDependencies>): Promise<PredictionLearningReview> {
  const deps = { ...defaultDependencies, ...dependencies }
  const input = parsePredictionLearningRequest(raw)
  const location = learningLocation(input, deps)
  const scope = boundProfileScope(input.kind, location.workspacePath, input.sessionId)
  if (input.action === 'summarize') {
    if (input.kind !== location.policy.profileScope) throw new Error('只能对当前生效的画像进行提炼。')
    const result = await summarizeInstructionPredictionProfile(input, deps, input.version)
    if (!result.ok) throw new Error(result.message)
  }
  return withPredictionStore(async store => {
    const live = learningLocation(input, deps)
    if (scope !== boundProfileScope(input.kind, live.workspacePath, input.sessionId)) throw new Error('画像范围已更改，请重新查看。')
    const inspect = async () => {
      const details = input.action === 'details' || input.action === 'reason'
      const batch = await store.readSignalsForSummarization(details, input.rebuild)
      const review = inspectLearningBatch(batch, {
        deps, settings: live.policy, active: live.policy.profileScope === input.kind, scope,
        request: { ...input, workspacePath: live.workspacePath }, details,
      })
      return batch.records ? { ...review, records: batch.records } : review
    }
    const before = await inspect()
    if (input.action !== 'clear' && input.action !== 'save' && input.action !== 'restore' && input.action !== 'reason') return before
    if (before.version !== input.version) throw new Error('画像或学习记录已更改，请重新查看。')
    cancelPredictionLearning(scope)
    for (const controller of inFlightPredictions.values()) controller.abort()
    const profile = input.action === 'clear' ? await store.clearLearningData(input.part)
      : input.action === 'restore' ? await store.restoreProfile()
      : input.action === 'reason' ? await store.explainCorrection(input.id, input.reason, live.policy.localOnly)
      : await store.savePredictionProfileContent(input.content, live.policy.localOnly)
    notifyStateChanged({ settings: live.settings, profile, ...scopeField(scope) })
    return inspect()
  }, scope)
}

export async function summarizeInstructionPredictionProfile(
  request: InstructionPredictionSummarizeRequest = {},
  dependencies?: Partial<InstructionPredictionDependencies>,
  expectedVersion?: string,
): Promise<InstructionPredictionSummarizeResult> {
  const deps = { ...defaultDependencies, ...dependencies }
  const controller = new AbortController()
  let scope: string | undefined
  try {
    const initial = learningContext(request, deps)
    const { policy } = initial
    scope = initial.scope
    const skip = (reason: 'disabled' | 'skipped' | 'stale' | 'denied') => beginPredictionUsage({
      kind: 'profile', requestId: 'profile-summary:' + randomUUID(), sessionId: request.sessionId,
      workspacePath: initial.workspacePath, automatic: request.automatic,
    }).finish(reason)
    if (!policy.learningEnabled || (request.automatic && !policy.profileAutoUpdateEnabled)) {
      skip('disabled')
      return { ok: false, code: 'prediction_learning_disabled', message: '当前范围未开启画像学习。' }
    }
    if (activeSummaries.has(scope)) {
      skip('skipped')
      return { ok: false, code: 'prediction_profile_busy', message: '该画像正在提炼，请稍后查看。' }
    }
    cancelPredictionLearning(scope)
    activeSummaries.set(scope, controller)
    const assertCurrent = () => {
      controller.signal.throwIfAborted()
      const current = learningContext(request, deps)
      if (scope !== current.scope || initial.workspacePath !== current.workspacePath || JSON.stringify(policy) !== JSON.stringify(current.policy)) {
        throw new Error('画像设置已更改，本次提炼已取消。')
      }
    }
    const batch = await withPredictionStore(store => store.readSignalsForSummarization(false, request.rebuild), scope)
    assertCurrent()
    if (!batch.signals.length || (request.automatic && batch.watermarkSignalId.capturedSinceSummary < policy.profileAutoUpdateThreshold)) {
      skip('skipped')
      return { ok: false, code: 'prediction_signals_empty', message: '此范围还没有需要提炼的新记录。' }
    }
    if (expectedVersion) {
      const preview = inspectLearningBatch(batch, {
        deps, scope, active: true, settings: policy, request: { ...request, workspacePath: initial.workspacePath },
      })
      if (preview.version !== expectedVersion) {
        skip('stale')
        throw new Error('提炼目标或学习记录已更改，请重新预览。')
      }
      if (preview.unavailable) {
        skip('denied')
        throw new Error(preview.unavailable)
      }
    }
    const generated = await runPredictionSummary({
      deps, request: { ...request, workspacePath: initial.workspacePath, forceLocalOnly: batch.watermarkSignalId.forceLocalOnly },
      ...profilePrompts(batch, policy), signal: controller.signal, assertCurrent,
    })
    assertCurrent()
    const cleaned = generated.replace(/^\x60\x60\x60(?:markdown|md)?\s*/iu, '').replace(/\s*\x60\x60\x60$/u, '').trim()
    if (!cleaned) {
      return { ok: false, code: 'prediction_profile_empty_output', message: '模型未返回有效的输入风格画像内容，请稍后重试。' }
    }
    const profile = await withPredictionStore(async store => {
      assertCurrent()
      const result = await store.commitSummarizedPredictionProfile(cleaned, {
        ...batch.watermarkSignalId, forceLocalOnly: policy.localOnly || batch.watermarkSignalId.forceLocalOnly,
      })
      notifyStateChanged({ settings: await loadInstructionPredictionSettingsAsync(), profile: result, ...scopeField(initial.scope) })
      return result
    }, scope)
    return { ok: true, profile }
  } catch (error) {
    return {
      ok: false,
      code: controller.signal.aborted ? 'prediction_profile_cancelled' : 'prediction_profile_summarize_failed',
      message: controller.signal.aborted ? '本次提炼已取消。' : error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (scope && activeSummaries.get(scope) === controller) activeSummaries.delete(scope)
  }
}

function scopeField(scope: string) {
  return scope === 'global' ? {} : { scope }
}

export async function recordInstructionPredictionSignal(
  input: InstructionPredictionSignalInput,
  dependencies?: Partial<InstructionPredictionDependencies>,
): Promise<InstructionPredictionStateSnapshot> {
  const deps = { ...defaultDependencies, ...dependencies }
  const { scope, workspacePath } = learningContext(input, deps)
  return withPredictionStore(async store => {
    const current = learningContext(input, deps)
    const { settings, policy } = current
    if (scope !== current.scope || current.workspacePath !== workspacePath || !policy.learningEnabled) {
      return { settings, profile: await store.readPredictionProfileSnapshot(), ...scopeField(scope) }
    }
    const { recorded, profile, capturedSinceSummary } = await store.appendPredictionSignal(input, policy.localOnly, workspacePath)
    const snapshot = { settings, profile, ...scopeField(scope) }
    if (recorded) notifyStateChanged(snapshot)

    if (recorded && settings.profileAutoUpdateEnabled && (capturedSinceSummary ?? 0) >= settings.profileAutoUpdateThreshold
      && !activeSummaries.has(scope) && !scheduledSummaries.has(scope)) {
      const generation = getMainSessionRuntimeAuthorityGeneration(input.sessionId)
      const timer = setTimeout(async () => {
        let deferred = false
        try {
          const { currentChatTurnControlService } = await import('../harness/chat/chat-turn-control-service')
          if (scheduledSummaries.get(scope) !== timer || generation !== getMainSessionRuntimeAuthorityGeneration(input.sessionId)) return
          const live = learningContext(input, deps)
          if (live.scope !== scope || live.workspacePath !== current.workspacePath || JSON.stringify(policy) !== JSON.stringify(live.policy)) return
          if (inFlightPredictions.size || activeSummaries.size || input.sessionId && currentChatTurnControlService()?.isSessionBusy(input.sessionId)) {
            // Recheck after the active turn, never retry the model call on a failure.
            deferred = true
            timer.refresh()
            return
          }
          scheduledSummaries.delete(scope)
          void summarizeInstructionPredictionProfile({ sessionId: input.sessionId, automatic: true }, dependencies).catch(() => {})
        } catch { /* A removed session cannot authorize a delayed run. */ }
        finally { if (!deferred && scheduledSummaries.get(scope) === timer) scheduledSummaries.delete(scope) }
      }, 1_500)
      timer.unref?.()
      scheduledSummaries.set(scope, timer)
    }
    return snapshot
  }, scope)
}
