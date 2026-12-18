// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type { HbsModelCapability, HbsModelPurpose, HbsModelQuery, HbsModelScope, HbsModelSelection } from '@hongbaoshu/frontend-api/plugin'
import { isModelCapability, type ModelPickerMenu } from '@shared/extensions/modelPicker'
import { capabilityPlan, updateCapabilityBinding } from '@shared/providers/auxiliaryRouting'
import type { DirectoryItem } from '@shared/providers/modelDirectory'
import { loadConfig } from '../config/config-store'
import { saveAuxiliarySettings } from '../config/auxiliary-routing-settings'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import { getDb } from '../persistence/database/app-database'
import { originalPluginTarget } from '../providers/auxiliary-models'
import { rankedAutomaticModels, readModelDirectory, resolveModelTier } from '../providers/catalog/model-directory'
import { isExtensionRecord } from './extension-manifest'
import { modalityDestination } from './background-modality-routing'
import { mediaOperations as media, purposeRoute } from './model-purposes'

type Mode = HbsModelSelection['mode']
export interface PickerOwner {
  installationId: string
  appId: string
  generation: string
  workspace: string
  access: 'read' | 'request'
  purposes?: readonly HbsModelPurpose[]
  secretary?: boolean
  mount?(slot: string, collection: string): string
  hasProfile(id: string): boolean
  assertCurrent(): void
}
interface Preference {
  revision: string
  mode: Mode
  identity?: string
  thinkingTier?: string
  localOnly: boolean
  requires: HbsModelCapability[]
}
interface Scene {
  key: string
  state: string
  title: string
  query: HbsModelQuery
  localOnly: boolean
  requires: HbsModelCapability[]
}
interface Candidate {
  token: string
  item: DirectoryItem
}
interface Session {
  scene: Scene
  menu?: { token: string; stamp: string; revision?: string; persistent: boolean; modes: Mode[] }
  candidates: Candidate[]
  active?: { ref: string; lifetime: AbortController; preference: Preference; persistent: boolean; revision?: string }
}
const targetId = (item: DirectoryItem) => item.targetId ?? item.identity
const modes: Mode[] = ['inherit', 'fixed', 'route', 'match', 'fast', 'balanced', 'deep']
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validId = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.trim() === value && !/[\r\n\0]/u.test(value)
const fail = (): never => { throw new Error('Model selection expired or unavailable. Select an eligible model again.') }

function readScope(input: unknown): HbsModelScope {
  if (!isExtensionRecord(input)) return fail()
  const { purpose, objectId, roleId, inputTarget, stateVersion, workspaceSlotId, workspaceCollectionId, sessionProfileId, sessionKey } = input
  if (!validId(purpose) || !validId(objectId) || !validId(inputTarget) || !validId(stateVersion)
    || roleId !== undefined && !validId(roleId) || sessionProfileId !== undefined && !validId(sessionProfileId)
    || sessionKey !== undefined && !validId(sessionKey)
    || workspaceSlotId !== undefined && !validId(workspaceSlotId) || workspaceCollectionId !== undefined && !validId(workspaceCollectionId)
    || (workspaceSlotId === undefined) !== (workspaceCollectionId === undefined)) return fail()
  return { purpose, objectId, roleId, inputTarget, stateVersion, workspaceSlotId, workspaceCollectionId, sessionProfileId, sessionKey }
}

function sceneOf(owner: PickerOwner, raw: unknown): Scene {
  owner.assertCurrent()
  if (!isExtensionRecord(raw)) return fail()
  const scope = readScope(raw.scope)
  const { stateVersion, ...stable } = scope
  const purpose = owner.purposes?.find(item => item.id === scope.purpose)
  if (owner.purposes && !purpose || scope.sessionProfileId && !owner.hasProfile(scope.sessionProfileId)) return fail()
  const mount = scope.workspaceSlotId && scope.workspaceCollectionId
    ? owner.mount?.(scope.workspaceSlotId, scope.workspaceCollectionId) ?? fail() : undefined
  if (raw.requires !== undefined && (!Array.isArray(raw.requires) || !raw.requires.every(isModelCapability))
    || raw.localOnly !== undefined && typeof raw.localOnly !== 'boolean'
    || raw.parameters !== undefined && (!Array.isArray(raw.parameters)
      || !raw.parameters.every(value => value === 'thinkingTier' || value === 'maxOutputTokens' || value === 'contextWindow'))) return fail()
  const requires = [...new Set([...purpose?.capabilities ?? [], ...raw.requires ?? []])]
  if (!requires.length) requires.push('chat')
  const localOnly = !!purpose?.localOnly || raw.localOnly === true
  const query: HbsModelQuery = { scope, requires, localOnly, parameters: raw.parameters }
  const key = fingerprint([owner.installationId, owner.appId, owner.generation, owner.workspace, mount, stable])
  return { key, state: fingerprint([key, stateVersion, query]), title: purpose?.label ?? scope.purpose, query, requires, localOnly }
}

/** No table creation or mutation on open, list, cancellation or preview. */
function readPreference(key: string): Preference | undefined {
  const db = getDb()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='extension_model_preferences'").get()) return
  const row = db.prepare('SELECT value FROM extension_model_preferences WHERE scope=?').pluck().get(key)
  if (row === undefined) return
  if (typeof row !== 'string') return fail()
  const value: unknown = JSON.parse(row)
  if (!isExtensionRecord(value) || !validId(value.revision) || !modes.some(mode => mode === value.mode)
    || typeof value.localOnly !== 'boolean' || !Array.isArray(value.requires) || !value.requires.length || !value.requires.every(isModelCapability)
    || value.mode === 'fixed' && !validId(value.identity) || value.thinkingTier !== undefined && !validId(value.thinkingTier)) return fail()
  return value as unknown as Preference
}

function writePreference(key: string, previous: string | undefined, value: Preference) {
  const db = getDb()
  db.transaction(() => {
    if (readPreference(key)?.revision !== previous) return fail()
    db.exec('CREATE TABLE IF NOT EXISTS extension_model_preferences (scope TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.prepare('INSERT INTO extension_model_preferences (scope,value) VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value))
  })()
}

function inspect(owner: PickerOwner, scene: Scene, saved?: Preference) {
  const config = loadConfig()
  const requires = [...new Set([...scene.requires, ...saved?.requires ?? []])]
  const operation = requires.find((kind): kind is keyof typeof media => Object.hasOwn(media, kind))
  const capability = operation ? media[operation] : 'text.generate'
  const parent = operation ? undefined : originalPluginTarget(config)
  // The first-party assistant's role picker edits a chat preference, not an auxiliary task.
  const settings = storedAuxiliarySettings(owner.secretary ? undefined : config.auxiliaryRouting)
  const purpose = owner.purposes?.find(item => item.id === scene.query.scope.purpose)
  const declaration = purpose && purposeRoute(owner.appId, owner.generation, purpose)
  if (declaration && declaration.capability !== capability) return fail()
  const scope = { capability, installationId: owner.installationId, ...declaration }
  const plan = capabilityPlan(settings, scope, parent, scene.localOnly || saved?.localOnly)
  const items = readModelDirectory(config).filter(item => {
    if (!requires.every(kind => item.capabilities.includes(kind)) || plan.localOnly && item.source !== 'local' || plan.reason === 'disabled') return false
    if (!operation) return item.capabilities.includes('chat')
    const destination = modalityDestination(config, capability, { provider: item.provider, modelId: item.model })
    return !destination.reason && destination.provider === item.provider && destination.model === item.model
  })
  const eligible = items.filter(item => item.available)
  function target(mode: Mode, identity?: string) {
    if (mode === 'fixed') return eligible.find(item => targetId(item) === identity)
    if (mode === 'inherit') return parent && eligible.find(item => item.provider === parent.provider && item.model === parent.modelId)
    if (mode === 'match') return rankedAutomaticModels(config, eligible)[0]
    if (mode === 'route') {
      if (plan.reason) return
      for (const route of plan.targets) {
        const item = eligible.find(item => item.provider === route.provider && item.model === route.modelId
          && (!route.thinkingTier || item.thinkingTiers?.includes(route.thinkingTier)))
        if (item) return item
      }
      return
    }
    if (!operation) {
      const tier = resolveModelTier(config, mode, eligible)
      return tier && eligible.find(item => item.provider === tier.provider && item.model === tier.model)
    }
  }
  const options = items.filter(item => item.visible)
  const stamp = fingerprint([options, plan, parent, settings.routes?.filter(row => row.purposeId === scope.purposeId), modes.map(mode => target(mode)?.identity)])
  return { config, target, options, stamp, capability, plan, settings, scope }
}

function resolveSelection(session: Session, view: ReturnType<typeof inspect>) {
  const { ref, preference, persistent } = session.active ?? fail()
  const { mode, identity } = preference
  const item = view.target(mode, identity)
  const routedTier = mode === 'route' && item ? view.plan.targets.find(target => item.provider === target.provider && item.model === target.modelId)?.thinkingTier : undefined
  const thinkingTier = routedTier ?? preference.thinkingTier
  const available = !!item && (!thinkingTier || !!item.thinkingTiers?.includes(thinkingTier))
  const selection: HbsModelSelection = { ref, scope: session.scene.query.scope, mode, persistent, available,
    label: item?.label ?? '', ...(thinkingTier && { thinkingTier }) }
  return { item, selection }
}

function optionView({ token, item }: Candidate, scene: Scene) {
  const { label, source, capabilities, thinkingTiers, contextWindow, maxOutputTokens, available } = item
  const parameters = scene.query.parameters
  return { candidate: token, label, source, capabilities, available,
    ...(parameters?.includes('thinkingTier') && { thinkingTiers }),
    ...(parameters?.includes('contextWindow') && { contextWindow }),
    ...(parameters?.includes('maxOutputTokens') && { maxOutputTokens }) }
}

/** Owned by one active document. Candidate handles cannot be used as execution references. */
export class ExtensionModelPicker {
  private sessions = new Map<string, Session>()

  request(owner: PickerOwner, input: Record<string, unknown>) {
    owner.assertCurrent()
    if (input.type === 'model-picker:invalidate') {
      if (!validId(input.inputTarget)) return fail()
      this.sessions.get(input.inputTarget)?.active?.lifetime.abort()
      this.sessions.delete(input.inputTarget)
      return null
    }
    if (input.type === 'host-model:commit' || input.type === 'host-model:cancel') return this.finish(owner, input)
    if (input.type === 'model-picker:list' && owner.access !== 'read') return fail()
    const scene = sceneOf(owner, input.query)
    const { inputTarget } = scene.query.scope
    const prior = this.sessions.get(inputTarget)
    const session: Session = prior?.scene.state === scene.state ? prior : { scene, candidates: [] }
    if (prior && prior !== session) prior.active?.lifetime.abort()
    this.sessions.set(inputTarget, session)
    const saved = readPreference(scene.key)
    if (input.type === 'model-picker:read') {
      if (saved && session.active?.persistent && session.active.revision === saved.revision) {
        return resolveSelection(session, inspect(owner, scene, saved)).selection
      }
      session.active?.lifetime.abort()
      session.active = saved && { ref: randomUUID(), lifetime: new AbortController(), preference: saved, persistent: true, revision: saved.revision }
      return saved ? resolveSelection(session, inspect(owner, scene, saved)).selection : null
    }
    const view = inspect(owner, scene)
    const existing = new Map(session.candidates.map(candidate => [candidate.item.identity, candidate.token]))
    const candidates = view.options.map(item => ({
      item, token: existing.get(item.identity) ?? randomUUID(),
    }))
    session.candidates = candidates
    if (input.type === 'model-picker:list') return candidates.map(candidate => optionView(candidate, scene))
    if (input.type !== 'host-model:open' || input.persist !== undefined && typeof input.persist !== 'boolean') return fail()
    if (input.candidate !== undefined && (owner.access !== 'read' || !candidates.some(c => c.token === input.candidate && c.item.available))) return fail()
    const secretary = owner.secretary && scene.query.scope.purpose === 'assistant'
    const choices = secretary ? ['inherit', 'fixed'] as Mode[] : modes.filter(mode => mode === 'fixed' || !!view.target(mode))
    const menu = session.menu = { token: randomUUID(), stamp: view.stamp, revision: saved?.revision,
      persistent: !secretary && input.persist === true, modes: choices }
    const selected = input.candidate !== undefined ? candidates.find(c => c.token === input.candidate)
      : candidates.find(c => secretary ? 'api_' + c.item.provider + '::' + c.item.model === input.selected : saved?.identity === targetId(c.item))
    const value: ModelPickerMenu = {
      token: menu.token, title: scene.title, localOnly: view.plan.localOnly, persistent: menu.persistent, modes: choices,
      selected: selected?.token, mode: selected ? 'fixed' : saved?.mode, thinkingTier: saved?.thinkingTier,
      canSetPurpose: !!view.scope.purposeId && view.capability !== 'speech.live' && menu.persistent && !secretary,
      ...(secretary && { secretaryParent: scene.query.scope.roleId === 'chief' ? 'application' : 'assistant' }),
      items: candidates.map(c => ({ ...optionView(c, scene), channel: c.item.provider,
        channelName: view.config.providers[c.item.provider]?.displayName || c.item.provider })),
    }
    return value
  }

  private finish(owner: PickerOwner, input: Record<string, unknown>) {
    if (!validId(input.token)) return fail()
    const session = [...this.sessions.values()].find(item => item.menu?.token === input.token)
    if (!session?.menu) return fail()
    const { scene, menu } = session
    delete session.menu
    if (input.type === 'host-model:cancel') return null
    const mode = menu.modes.find(value => value === input.mode)
    if (!mode || sceneOf(owner, scene.query).state !== scene.state || readPreference(scene.key)?.revision !== menu.revision) return fail()
    const view = inspect(owner, scene)
    if (view.stamp !== menu.stamp) return fail()
    const identity = mode === 'fixed' ? targetId(session.candidates.find(c => c.token === input.candidate)?.item ?? fail()) : undefined
    const target = view.target(mode, identity)
    if (owner.secretary && scene.query.scope.purpose === 'assistant') {
      if (mode === 'inherit') return { assistantModel: '' }
      return target ? { assistantModel: 'api_' + target.provider + '::' + target.model } : fail()
    }
    const { thinkingTier } = input
    if (!target || thinkingTier !== undefined && (!scene.query.parameters?.includes('thinkingTier') || mode !== 'fixed'
      || !validId(thinkingTier) || !target.thinkingTiers?.includes(thinkingTier))) return fail()
    const savePurpose = input.savePurpose === true
    if (savePurpose && (!view.scope.purposeId || view.capability === 'speech.live' || !menu.persistent || mode !== 'fixed')) return fail()
    const preference: Preference = { ...(savePurpose ? { mode: 'route' as const } : { mode, identity, thinkingTier }),
      revision: randomUUID(), requires: scene.requires, localOnly: scene.localOnly }
    owner.assertCurrent()
    if (savePurpose) {
      saveAuxiliarySettings(updateCapabilityBinding(view.settings, { ...view.scope, mode: 'model',
        target: { provider: target.provider, modelId: target.model, thinkingTier }, localOnly: view.plan.localOnly }))
    }
    if (menu.persistent) writePreference(scene.key, menu.revision, preference)
    session.active?.lifetime.abort()
    session.active = { ref: randomUUID(), lifetime: new AbortController(), preference, persistent: menu.persistent, revision: menu.persistent ? preference.revision : menu.revision }
    return resolveSelection(session, savePurpose ? inspect(owner, scene) : view).selection
  }

  resolve(owner: PickerOwner, binding: unknown, capability: string) {
    owner.assertCurrent()
    if (!isExtensionRecord(binding) || !validId(binding.ref)) return fail()
    const scope = readScope(binding.scope)
    const session = this.sessions.get(scope.inputTarget)
    if (!session?.active || session.active.ref !== binding.ref) return fail()
    const scene = sceneOf(owner, { ...session.scene.query, scope })
    if (session.scene.state !== scene.state || readPreference(scene.key)?.revision !== session.active.revision) return fail()
    const view = inspect(owner, scene, session.active.preference)
    const { item, selection } = resolveSelection(session, view)
    if (capability !== view.capability || !item || !selection.available || capability === 'text.generate' && !item.capabilities.includes('chat')) return fail()
    return { item, scope, key: scene.key, signal: session.active.lifetime.signal, thinkingTier: selection.thinkingTier, localOnly: view.plan.localOnly }
  }
}
