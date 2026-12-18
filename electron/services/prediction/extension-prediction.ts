// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { resolveDictationPolicy } from '@shared/contracts/dictationPolicy'
import { clockFacts } from '@shared/agents/predictionFacts'
import { readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { secretaryScopeKeys } from '../providers/auxiliary-models'
import { appSubject, MemoryLibrary } from '../harness/memory/memory-library'
import { DreamStore } from '../harness/memory/dream-store'
import { getDb } from '../persistence/database/app-database'
import { suppressedMessages } from '../secretary/secretary-memory-history'
import { sceneHistory, sceneOwner, secretaryReplyOwner, type CompletionBookmark } from './scene-history'
import { savePredictionBatch } from './prediction-history-store'
import type { HbsPredictionEvent, HbsPredictionRecentTurn, HbsPredictionScene } from '@hongbaoshu/frontend-api/plugin'
import { recordPredictionUsage } from '../persistence/prediction-usage'
import { loadConfig, onPredictionPolicyChanged, onWorkspaceMountsChanged } from '../config/config-store'
import { decodeExtensionContextBlocks } from '../extensions/extension-context-blocks'
import { pluginPredictionSettings } from './plugin-prediction-settings'
import { type InstructionPredictionDependencies, predictionDependencies, runPluginPrediction } from './instruction-prediction-service'
import { extensionPredictionProfile, isCorrection, isExtensionFeedback, isPlainRecord } from './instruction-prediction-store'

interface Scope {
  speech?: boolean
  secretary?: boolean
  installedAt?: string
  root: string
  installationId: string
  packageId?: string
  appId?: string
  binding?: string
  access: 'read' | 'read-write'
  signal: AbortSignal
  pending: Map<string, AbortController>
  assertCurrent(): void
  mount?(slotId: string, collectionId: string): string
  hasProfile?(id: string, slotId?: string): boolean
  checkTimeline?(scene:HbsPredictionScene):void
  watchContributors?(listener: () => void): () => void
  onExpired?(receiptId: string): void
  direction?(installationId: string, id: string): { directionHint: string; count?: number; generation?: string | number } | undefined
}

function learningScope(scope: Scope,scene?: HbsPredictionScene) {
  if (!scope.secretary || !scene || scene.timelineId || scene.rolePlay || scene.workspaceSlotId || scene.sessionProfileId || scene.participantId || scene.simulationTime) return
  const contact = secretaryReplyOwner(scene)
  if (!contact) return
  const db = getDb()
  const installation = appSubject({id:scope.installationId,installedAt:scope.installedAt ?? ''},'secretary')
  const subject = db.prepare(`SELECT r.subject FROM secretary_memory_roles r JOIN secretary_sessions s USING(slot)
    WHERE s.id=? AND r.installation=?`).pluck().get(contact.id,installation)
  if (typeof subject === 'string') return { dreams:new DreamStore(new MemoryLibrary(db)),subject,sessionId:contact.id }
}

function fingerprint(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

const sceneKeys = ['objectId', 'instanceId', 'timelineId', 'participantId', 'inputTarget', 'stateVersion', 'sessionProfileId', 'workspaceSlotId', 'workspaceCollectionId', 'anchorId', 'simulationTime']
function parseScene(raw: unknown, scope: Scope): HbsPredictionScene | undefined {
  if (raw === undefined) return
  if (!isPlainRecord(raw) || Object.keys(raw).some(key => !sceneKeys.includes(key) && key !== 'rolePlay')
    || sceneKeys.some(key => raw[key] !== undefined && (typeof raw[key] !== 'string' || !raw[key].trim()))
    || raw.rolePlay !== undefined && typeof raw.rolePlay !== 'boolean') {
    throw new Error('Invalid prediction scene.')
  }
  const scene: HbsPredictionScene = raw
  if ((scene.workspaceSlotId || scene.workspaceCollectionId) && (!scope.mount || !scene.workspaceSlotId || !scene.workspaceCollectionId)
    || scene.sessionProfileId && !scope.hasProfile?.(scene.sessionProfileId, scene.workspaceSlotId)) throw new Error('Invalid prediction scene.')
  return scene
}

function namespace(scope: Scope, scene?: HbsPredictionScene) {
  if (!scene) return fingerprint(scope.installedAt,scope.appId,scope.binding)
  if (scene.instanceId) scope.checkTimeline?.(scene)
  const mounted = scene.workspaceSlotId && scene.workspaceCollectionId && scope.mount?.(scene.workspaceSlotId, scene.workspaceCollectionId)
  const base = fingerprint(scope.installedAt,scope.appId, scope.binding, mounted, scene.objectId, scene.instanceId, scene.timelineId, scene.participantId, scene.inputTarget,
    scene.sessionProfileId, !!scene.rolePlay)
  const contact = scope.secretary && secretaryReplyOwner(scene)
  if (!contact) return base
  const blocked = suppressedMessages(getDb(),contact.id)
  return blocked.size ? fingerprint(base,[...blocked].sort()) : base
}

// Only the bundled Secretary has several
// independently editable conversations sharing the same physical reply field.
function liveInput(scope: Scope, scene?: HbsPredictionScene) {
  const contact = scope.secretary ? secretaryReplyOwner(scene) : undefined
  const key = contact ? 'reply:' + contact.id : scope.secretary ? 'reply' : scene?.inputTarget ?? ''
  return { key, contact }
}

function selectedDirection(scope: Scope, raw: unknown) {
  if (raw === undefined) return
  if (!isPlainRecord(raw) || typeof raw.installationId !== 'string' || typeof raw.id !== 'string') throw new Error('Invalid prediction direction.')
  const { installationId, id } = raw
  const selected = scope.direction?.(installationId, id)
  if (!selected) throw new Error('Prediction direction unavailable.')
  const stamp = fingerprint(selected)
  return { ...selected, id, assertCurrent() {
    if (stamp !== fingerprint(scope.direction?.(installationId, id))) throw new Error('Prediction direction changed.')
  } }
}

const events: readonly HbsPredictionEvent[] = ['shown', 'switched', 'partial', 'accepted', 'edited', 'sent', 'dismissed', 'expired']
interface LiveTarget {
  bookmark?: CompletionBookmark
  sceneStamp: string
  controller: AbortController
  requestId: string
  operation: string
  context: string
  assertCurrent(): void
  receiptId?: string
}

// The document, not the client-provided request id, owns the current input and receipt.
const targets = new WeakMap<Scope['pending'], Map<string, LiveTarget>>()
const profileUsers = new Map<string, Set<AbortController>>()
const expired = Symbol('expired')

function observe(scope: Scope, operation: string, event: HbsPredictionEvent) {
  recordPredictionUsage(operation, event, scope.installationId)
}

export async function requestExtensionPrediction(scope: Scope, raw: unknown, dependencies?: Partial<InstructionPredictionDependencies>) {
  scope.assertCurrent()
  scope.signal.throwIfAborted()
  if (!isPlainRecord(raw)) throw new Error('Invalid prediction request.')
  const current = targets.get(scope.pending) ?? new Map<string, LiveTarget>()
  const receipt = (id: unknown) => {
    const target = typeof id === 'string' && [...current.values()].find(item => item.receiptId === id)
    if (!target) throw new Error('Prediction receipt expired.')
    try { target.assertCurrent() } catch (error) { target.controller.abort(expired); throw error }
    return target
  }
  if (raw.type === 'prediction:cancel') {
    if (typeof raw.predictionRequestId !== 'string' || !raw.predictionRequestId.trim()) throw new Error('Invalid predictionRequestId.')
    scope.pending.get(raw.predictionRequestId)?.abort()
    for (const item of current.values()) if (item.requestId === raw.predictionRequestId) item.controller.abort()
    return null
  }
  if (raw.type === 'prediction:observe') {
    const event = events.find(item => item === raw.event)
    if (!event) throw new Error('Invalid prediction event.')
    const live = receipt(raw.receiptId)
    observe(scope, live.operation, event)
    if (event === 'sent' || event === 'expired' || event === 'dismissed') live.controller.abort()
    return null
  }
  let keys: string[] = []
  const settings = () => pluginPredictionSettings(scope.installationId, dependencies, !!scope.secretary, keys)
  if (raw.type === 'prediction:dictation' || raw.type === 'prediction:dictation-check') {
    const scene = parseScene(raw.scene, scope)
    const space = namespace(scope, scene)
    if (!scene?.inputTarget || !scene.stateVersion || !scene.objectId || !scene.instanceId || !space
      || !scope.packageId || !scope.appId || !scope.speech && !scope.secretary) throw new Error('Dictation scene unavailable.')
    const { key: target } = liveInput(scope, scene)
    const stamp = fingerprint(space, scene.stateVersion, scene.anchorId)
    const prior = current.get(target)
    if (prior && prior.sceneStamp !== stamp) prior.controller.abort(expired)
    const config = (dependencies?.loadConfig ?? loadConfig)()
    const policy = resolveDictationPolicy(config.voiceSettings?.speechToText?.dictationPolicy)
    const initial = settings()
    const enabled = !!(initial.enabled && policy.allowExtensions && policy.model && policy.mode !== 'faithful')
    if (raw.type === 'prediction:dictation-check') return { enabled }
    const id = raw.predictionRequestId
    if (typeof id !== 'string' || !id.trim() || scope.pending.has(id) || typeof raw.text !== 'string' || !raw.text.trim()
      || Object.keys(raw).some(key => !['type', 'scene', 'predictionRequestId', 'text', 'channel', 'requestId'].includes(key))) {
      throw new Error('Invalid dictation request.')
    }
    if (!enabled) return { status: 'original', text: raw.text }
    const controller = new AbortController()
    const signal = AbortSignal.any([scope.signal, controller.signal])
    const operation = randomUUID()
    const assertCurrent = () => {
      signal.throwIfAborted()
      scope.assertCurrent()
      if (current.get(target)?.controller !== controller || namespace(scope, scene) !== space ||
        fingerprint(settings()) !== fingerprint(initial)) throw new Error('Dictation scene expired.')
    }
    prior?.controller.abort(expired)
    current.set(target, { controller, requestId: id, operation, sceneStamp: stamp, context: space, assertCurrent })
    targets.set(scope.pending, current)
    scope.pending.set(id, controller)
    try {
      const { reviewSpeech } = await import('../voice/dictation-review')
      assertCurrent()
      const { text, status } = await reviewSpeech({ requestId: operation, recordingId: operation, phase: 'final', text: raw.text },
        signal, { installationId: scope.installationId, packageId: scope.packageId, appId: scope.appId, assertCurrent,
          localOnly: initial.localOnly }, { ...predictionDependencies, ...dependencies })
      assertCurrent()
      return { status, text }
    } catch {
      throw new Error('Dictation unavailable.')
    } finally {
      if (current.get(target)?.controller === controller) current.delete(target)
      scope.pending.delete(id)
    }
  }
  if (raw.type === 'prediction:environment' || raw.type === 'prediction:history') {
    const scene = parseScene(raw.scene, scope)
    const space = namespace(scope, scene)
    const policy = settings()
    if (!scene?.stateVersion || !scene.inputTarget || !space || !policy.enabled) throw new Error('Prediction scene unavailable.')
    const prior = current.get(liveInput(scope, scene).key)
    if (prior && prior.sceneStamp !== fingerprint(space, scene.stateVersion, scene.anchorId)) prior.controller.abort(expired)
    const owner = policy.historyEnabled && scope.access === 'read-write' && sceneOwner(scope, space, scene)
    if (raw.type === 'prediction:environment') {
      if (!Array.isArray(raw.fields) || raw.fields.some(f => f !== 'clock' && f !== 'simulation')) throw new Error('Unknown prediction field.')
      return { historyEnabled: !!owner, facts: policy.environmentMode === 'off' ? [] : clockFacts({
        scope: scene.inputTarget, observedAt: Date.now(), revision: scene.stateVersion,
      }, { wall: raw.fields.includes('clock'), simulation: raw.fields.includes('simulation') ? scene.simulationTime : undefined }) }
    }
    if (!owner) throw new Error('Prediction history unavailable.')
    if (isPlainRecord(raw.change) && (raw.change.action === 'clear' || raw.change.action === 'clear_object')) {
      prior?.controller.abort(expired)
    }
    return sceneHistory(owner, raw.query, raw.change, id => receipt(id).bookmark)
  }
  const group = (space?: string, key?: string) => fingerprint(scope.root, scope.installationId, space, key)
  const context = (scene?: HbsPredictionScene, key?: string) => fingerprint(group(namespace(scope, scene), key), scene?.stateVersion)
  if (raw.type === 'prediction:reset-profile' || raw.type === 'prediction:record-feedback') {
    if (scope.access !== 'read-write') throw new Error('Prediction write access required.')
    if (raw.type === 'prediction:reset-profile') {
      if (typeof raw.profileScopeKey !== 'string' || !raw.profileScopeKey.trim()) throw new Error('Invalid prediction profile scope.')
      const scene = parseScene(raw.scene,scope)
      const space = namespace(scope,scene)
      for (const user of profileUsers.get(group(space, raw.profileScopeKey)) ?? []) user.abort(expired)
      await extensionPredictionProfile(scope.root, scope.installationId, raw.profileScopeKey, 'reset', scope.assertCurrent, space)
      const role = raw.profileScopeKey === 'im' && learningScope(scope,scene)
      if (role) getDb().transaction(() => role.dreams.clearFeedback(role.subject,role.sessionId))()
    } else {
      const record = raw.request
      if (!isExtensionFeedback(record)) throw new Error('Invalid prediction feedback.')
      const { profileScopeKey, mode, draftText, adoptedText, candidates, wasEdited } = record
      const scene = parseScene(record.scene, scope)
      const contact = scope.secretary && secretaryReplyOwner(scene)
      if (contact) keys = secretaryScopeKeys(contact.id, contact.metadata)
      const localOnly = settings().localOnly
      const assertWritable = () => {
        scope.assertCurrent()
        scope.signal.throwIfAborted()
        const policy = settings()
        if (!policy.enabled || !policy.learningEnabled || policy.localOnly !== localOnly) throw new Error('Prediction learning disabled.')
        if ((scene || record.receiptId) && receipt(record.receiptId).context !== context(scene, profileScopeKey)) throw new Error('Prediction scene changed.')
      }
      assertWritable()
      await extensionPredictionProfile(scope.root, scope.installationId, profileScopeKey, { profileScopeKey, mode, draftText, adoptedText, candidates, wasEdited },
        assertWritable, namespace(scope, scene), localOnly)
      if (contact && !localOnly && settings().profileEnabled && profileScopeKey === 'im'
        && typeof record.sentRequestId === 'string' && isCorrection(record)) {
        const role = learningScope(scope,scene)
        if (role) role.dreams.confirmEdit(role.subject,role.sessionId,record.sentRequestId,record.adoptedText)
      }
    }
    return null
  }
  const input = raw.request
  if (raw.type !== 'prediction:suggest' || !isPlainRecord(input) || (input.mode !== 'completion' && input.mode !== 'next_turn') || typeof input.draftText !== 'string'
    || input.count !== undefined && (typeof input.count !== 'number' || !Number.isSafeInteger(input.count) || input.count < 1)
    || input.sceneContext !== undefined && typeof input.sceneContext !== 'string' || input.directionHint !== undefined && typeof input.directionHint !== 'string'
    || input.profileScopeKey !== undefined && (typeof input.profileScopeKey !== 'string' || !input.profileScopeKey.trim())
    || input.predictionRequestId !== undefined && (typeof input.predictionRequestId !== 'string' || !input.predictionRequestId.trim())
    || input.excludeCandidates !== undefined && (!Array.isArray(input.excludeCandidates) || !input.excludeCandidates.every(text => typeof text === 'string'))
    || input.recentTurns !== undefined && (!Array.isArray(input.recentTurns) || !input.recentTurns.every(turn => isPlainRecord(turn)
      && (turn.messageId === undefined || typeof turn.messageId === 'string' && turn.messageId.trim())
      && (turn.role === 'user' || turn.role === 'assistant' || turn.role === 'system') && typeof turn.text === 'string'))) throw new Error('Invalid prediction request.')
  const id = input.predictionRequestId ?? randomUUID()
  if (scope.pending.has(id)) throw new Error('Prediction request already active.')
  const scene = parseScene(input.scene, scope)
  const contextBlocks = decodeExtensionContextBlocks(input.contextBlocks, true)?.map(({ title, content }) => ({ title, content }))
  const direction = selectedDirection(scope, input.assistantDirection)
  const { key: target, contact } = liveInput(scope, scene)
  // Secretary synchronizes the preferred route on role changes. The last executed
  // model can be older. Pass only the verified choice, never the private transcript.
  const contactId = contact?.id
  if (contact) keys = secretaryScopeKeys(contact.id, contact.metadata)
  const route = contact && readPreferredSessionExecutionRoute(contact.metadata)
  const sessionModel = route?.backendType === 'native_agent' && route.apiProvider
    ? { provider: route.apiProvider, model: route.model } : undefined
  const space = namespace(scope, scene)
  const initial = settings()
  const policyStamp = fingerprint(initial)
  const controller = new AbortController()
  const signal = AbortSignal.any([scope.signal, controller.signal])
  const operation = randomUUID()
  const key = group(space, input.profileScopeKey)
  const role = initial.enabled && initial.profileEnabled && initial.learningEnabled && input.profileScopeKey === 'im'
    ? learningScope(scope,scene) : undefined
  const readPhrasing = () => role?.dreams.phrasing(role.subject,role.sessionId) ?? []
  const learned = readPhrasing()
  const assertCurrent = () => {
    signal.throwIfAborted()
    scope.assertCurrent()
    if (contactId) {
      const owner = secretaryReplyOwner(scene)
      if (role && fingerprint(readPhrasing()) !== fingerprint(learned)) throw new Error('Prediction profile changed.')
      if (owner?.id !== contactId || namespace(scope,scene) !== space) throw new Error('Prediction receipt expired.')
      if (readPreferredSessionExecutionRoute(owner.metadata)?.selectionId !== route?.selectionId) throw new Error('prediction_stale')
    }
    if ((scene?.workspaceSlotId || scene?.instanceId) && namespace(scope, scene) !== space) throw new Error('Prediction workspace changed.')
    direction?.assertCurrent()
    if (!initial.enabled || policyStamp !== fingerprint(settings())) throw new Error('Prediction permission changed.')
  }
  const live: LiveTarget = { controller, requestId: id, operation, assertCurrent, context: context(scene, input.profileScopeKey),
    sceneStamp: fingerprint(space, scene?.stateVersion, scene?.anchorId) }
  const users = profileUsers.get(key) ?? new Set<AbortController>()
  users.add(controller)
  profileUsers.set(key, users)
  scope.pending.set(id, controller)
  if (scene) {
    current.get(target)?.controller.abort(expired)
    current.set(target, live)
    targets.set(scope.pending, current)
  }
  const invalidate = () => {
    try { assertCurrent() } catch { controller.abort(expired) }
  }
  const unsubscribe = onPredictionPolicyChanged(invalidate)
  const stopWatchingContributions = direction && scope.watchContributors?.(invalidate)
  const stopWatchingMount = scene?.workspaceSlotId && onWorkspaceMountsChanged(invalidate)
  signal.addEventListener('abort', () => {
    unsubscribe()
    stopWatchingContributions?.()
    if (stopWatchingMount) stopWatchingMount()
    users.delete(controller)
    if (!users.size) profileUsers.delete(key)
    if (current.get(target) === live) current.delete(target)
    if (signal.reason === expired && live.receiptId && !scope.signal.aborted) {
      try { scope.onExpired?.(live.receiptId) } catch { /* The document can already be closing. */ }
      try { observe(scope, operation, 'expired') } catch { /* Bookkeeping never owns request lifetime. */ }
    }
  }, { once: true })
  try {
    const profile = initial.enabled && initial.profileEnabled && input.profileScopeKey
      ? await extensionPredictionProfile(scope.root, scope.installationId, input.profileScopeKey, undefined, assertCurrent, space, initial.localOnly)
      : undefined
    signal.throwIfAborted()
    const count = initial.count ?? direction?.count ?? input.count ?? 3
    const withheld = contactId && suppressedMessages(getDb(),contactId)
    // A fresh anchor (for example a passive report) may follow withdrawn
    // bubbles in the very same exchange. Filter every source independently.
    const turns = withheld && withheld.size && (!scene?.anchorId || withheld.has(scene.anchorId)) ? []
      : (input.recentTurns as HbsPredictionRecentTurn[] | undefined)?.flatMap(({ messageId, role, text }) =>
        withheld && withheld.size && (!messageId || withheld.has(messageId)) ? [] : [{ role, text }])
    // Only projected content enters the prompt. Identity, source handles and epochs stay local.
    const userPrompt = JSON.stringify({ mode: input.mode, draftText: input.draftText, recentTurns: turns, sceneContext: input.sceneContext, contextBlocks,
      ...(scene?.simulationTime && initial.environmentMode === 'prediction' && { simulationTime: scene.simulationTime }),
      directionHint: direction?.directionHint ?? input.directionHint, excludeCandidates: input.excludeCandidates, count, styleProfile: learned.length ? { ...profile,learned } : profile })
    const owner = initial.historyEnabled && scope.access === 'read-write' && sceneOwner(scope, space, scene)
    let model = ''
    const candidates = await runPluginPrediction({ dependencies, installationId: scope.installationId, packageId: scope.packageId, appId: scope.appId,
      ...(scope.secretary && { secretary: { sessionModel, keys } }),
      onModel: name => { model = name },
      requestId: operation, scopeKey: key, signal, assertCurrent, mode: input.mode, draftText: input.draftText, count,
      excludeCandidates: input.excludeCandidates, rolePlay: scene?.rolePlay, userPrompt })
    assertCurrent()
    if (scene && candidates.length) live.receiptId = randomUUID()
    let historyBatchId: string | undefined
    if (owner && candidates.length && model && JSON.stringify(owner) === JSON.stringify(sceneOwner(scope, space, scene))) {
      if (input.mode === 'next_turn' && !input.draftText.trim()) {
        historyBatchId = savePredictionBatch(owner, { requestId: operation, candidates, mode: input.mode, model,
          source: scope.secretary ? 'secretary' : 'plugin', direction: direction?.id }).id
      } else if (input.mode === 'completion') live.bookmark = { owner, operation, candidates, model }
    }
    return { predictionRequestId: id, candidates, ...(historyBatchId && { historyBatchId }), ...(live.receiptId && { receiptId: live.receiptId }) }
  } catch (error) {
    // Provider diagnostics can contain endpoint, account or authentication details.
    if (signal.aborted) throw new Error('Prediction cancelled.')
    if (error instanceof Error && ['prediction_disabled', 'prediction_stale', 'usage_budget'].includes(error.message)) throw error
    throw new Error('Prediction unavailable.')
  } finally {
    if (!live.receiptId) controller.abort()
    scope.pending.delete(id)
  }
}
