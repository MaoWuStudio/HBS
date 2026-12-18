// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BUILTIN_SETTINGS, type BuiltinSettingDefinition } from '@shared/settings/settingsRegistry'
import { isAppearanceColorRole, parseAppearanceColorRoleSettingInput } from '@shared/settings/appearanceColorOverrides'
import { parseSettingsToolInput, type SettingChange, type SettingValue, type SettingsChangedEvent, type SettingsOperationResult, type SettingsReadValue } from '@shared/settings/settingsOperations'
import { formatHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import { SettingsChangeStore, type StoredSettingsChange, type StoredSettingsUnit } from '../persistence/database/settings-change-store'
import { configOwnsSetting, readConfigSettings, prepareConfigSettingsPatch, expandConfigSettingsChanges, commitConfigSettings, type SettingsValues } from './settings-config-unit'
import { SettingsRendererBridge, SettingsRendererFailure } from './settings-renderer-bridge'
import { SettingsDatabaseUnit } from './settings-database-unit'
import type { SettingsApprovalResult } from './settings-approval-host'
import { loadConfig } from './config-store'
import { secretaryStore, updateSecretaryPreferences } from '../secretary/secretary-runtime'

export interface SettingsExecutionContext {
  readonly sessionId: string
  readonly invocationId: string
  readonly signal?: AbortSignal
  readonly assertCurrent: () => void
  readonly approve: (changes: readonly SettingChange[], forceUser: boolean) => Promise<SettingsApprovalResult>
}
const linkedLabels: Record<string, string> = {
  'appearance.extensionTheme': '扩展主题', 'windowBehavior.minimizeToTray': '最小化到托盘', 'windowBehavior.reopenEntryPoint': '重新打开入口',
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const result = (status: SettingsOperationResult['status'], fields: Partial<SettingsOperationResult> = {}): SettingsOperationResult => ({ schemaVersion: 1, kind: 'settings', status, values: [], changes: [], units: [], ...fields })
function definition(key: string): BuiltinSettingDefinition {
  if (!Object.hasOwn(BUILTIN_SETTINGS, key)) throw new Error(`settings_key_unknown:${key}`)
  return BUILTIN_SETTINGS[key as keyof typeof BUILTIN_SETTINGS]
}
function address(key: string): string { return formatHongbaoshuAddress({ kind: 'settings', section: definition(key).section, key }) }
function unitFor(key: string): string {
  const entry = definition(key)
  if (entry.owner === 'secretary') return 'secretary'
  if (configOwnsSetting(key)) return 'config'
  if (entry.owner === 'chat-turn-control' || entry.owner === 'interaction-preferences') return 'database'
  if (entry.owner === 'permissions') return 'permissions'
  return `renderer:${entry.owner}`
}
function validate(key: string, value: SettingValue): void {
  const entry = definition(key)
  if (entry.nullable && value === null) return
  if (entry.type === 'entries') { if (!Array.isArray(value)) throw new TypeError(`settings_value_type_invalid:${key}`); return }
  if (entry.type === 'json') { if (!value || typeof value !== 'object') throw new TypeError(`settings_value_type_invalid:${key}`); return }
  if (entry.type === 'theme') {
    const theme = value as Record<string, SettingValue> | null
    if (theme !== null && (typeof theme !== 'object' || Array.isArray(theme) || typeof theme.extensionId !== 'string' || !theme.extensionId || typeof theme.themeId !== 'string' || !theme.themeId || Object.keys(theme).some((key) => key !== 'extensionId' && key !== 'themeId'))) throw new TypeError(`settings_value_type_invalid:${key}`)
    return
  }
  if (entry.type === 'color') {
    const role = key.startsWith('appearance.colors.') ? key.slice('appearance.colors.'.length) : ''
    if (!isAppearanceColorRole(role)) throw new TypeError(`settings_value_type_invalid:${key}`)
    try {
      parseAppearanceColorRoleSettingInput(role, value)
    } catch {
      throw new TypeError(`settings_value_type_invalid:${key}`)
    }
    return
  }
  if (entry.type === 'choice' ? !entry.options.some((option) => option.value === value) : typeof value !== entry.type) throw new TypeError(`settings_value_type_invalid:${key}`)
  if (typeof value === 'number' && (!Number.isFinite(value) || entry.min !== undefined && value < entry.min || entry.max !== undefined && value > entry.max)) throw new TypeError(`settings_value_range_invalid:${key}`)
}

/** Host-owned preparation, atomic storage units, approval and durable undo. UI projections never authorize a write. */
export class AppSettingsService {
  private readonly undoing = new Set<string>()
  private readonly running = new Set<string>()
  private closed = false
  constructor(private readonly ports: {
    store: SettingsChangeStore
    renderer: SettingsRendererBridge
    database: SettingsDatabaseUnit
    apply: (event: SettingsChangedEvent) => void | Promise<void>
    themeChoices?: () => Promise<readonly { extensionId: string; themeId: string; label: string }[]>
  }) { ports.store.initialize() }

  dispose(): void { this.closed = true; this.ports.renderer.cancelAll() }
  private assertCurrent(context: SettingsExecutionContext): void {
    if (this.closed) throw new Error('settings_owner_unavailable')
    context.assertCurrent()
  }

  private async readUnit(id: string, keys: readonly string[], sessionId: string, signal?: AbortSignal): Promise<Record<string, SettingValue>> {
    if (id === 'secretary') {
      const { DEFAULT_SECRETARY_DREAM_PROMPT } = await import('../secretary/secretary-store')
      const profile = secretaryStore().profile()
      const values: SettingsValues = {'secretary.dreamPrompt':profile.dreamPrompt?.trim() || DEFAULT_SECRETARY_DREAM_PROMPT,
        'secretary.autoDreamEnabled':profile.autoDreamEnabled,...secretaryContextValues(profile)}
      return Object.fromEntries(keys.map(key => [key,values[key]]))
    }
    if (id === 'config') return readConfigSettings(keys)
    if (id === 'database') return this.ports.database.read(sessionId, keys)
    if (id === 'permissions') {
      const config = loadConfig()
      return Object.fromEntries(keys.map((key) => [key, config[key as 'newSessionPermissionMode'] ?? null]))
    }
    const response = await this.ports.renderer.request({ keys }, signal)
    if (!response.ok) throw new Error(response.error ?? 'settings_renderer_read_failed')
    return { ...response.values }
  }

  private async commitSecretary(before: SettingsValues, values: SettingsValues) {
    const { DEFAULT_SECRETARY_DREAM_PROMPT } = await import('../secretary/secretary-store')
    const store=secretaryStore(), profile=store.profile()
    const current:SettingsValues={'secretary.dreamPrompt':profile.dreamPrompt?.trim() || DEFAULT_SECRETARY_DREAM_PROMPT,
      ...secretaryContextValues(profile),'secretary.autoDreamEnabled':profile.autoDreamEnabled}
    if (Object.keys(before).some(key=>!isDeepStrictEqual(before[key],current[key]))) throw new Error('settings_changed_since_review')
    updateSecretaryPreferences(Object.fromEntries(Object.entries(values).map(([key,value]) => [key.slice('secretary.'.length),value])))
  }

  private async read(keys: readonly string[], sessionId: string, signal?: AbortSignal): Promise<SettingsReadValue[]> {
    const groups = new Map<string, string[]>()
    for (const key of keys) { const unit = unitFor(key); groups.set(unit, [...groups.get(unit) ?? [], key]) }
    const values: Record<string, SettingValue> = {}
    for (const [unit, names] of groups) Object.assign(values, await this.readUnit(unit, names, sessionId, signal))
    const themes = keys.includes('appearance.extensionTheme') ? await this.ports.themeChoices?.() ?? [] : undefined
    return keys.map((key) => ({ key, value: values[key], address: address(key), agentAccess: definition(key).agentAccess,
      ...(key === 'appearance.extensionTheme' ? { choices: themes } : {}),
      source: definition(key).agentAccess === 'never' ? 'configured' : values[key] === null ? 'inherited' : 'effective' }))
  }

  async execute(raw: unknown, context: SettingsExecutionContext): Promise<SettingsOperationResult> {
    let record: StoredSettingsChange | undefined
    try {
      this.assertCurrent(context)
      const input = parseSettingsToolInput(raw)
      const keys = [...new Set([...input.read, ...input.changes.map((change) => change.key)])]
      keys.forEach(definition)
      const blocked = input.changes.filter((change) => definition(change.key).agentAccess === 'never')
      if (blocked.length) return result('blocked', { message: '这些设置需要你在设置页中修改，本批尚未提交。', links: blocked.map(({ key }) => ({ key, address: address(key), reason: 'requires_user_settings_action' })) })
      for (const change of input.changes) validate(change.key, change.value)
      const theme = input.changes.find((change) => change.key === 'appearance.extensionTheme')?.value as Record<string, SettingValue> | null | undefined
      const validateTheme = async () => {
        if (theme && typeof theme === 'object' && !Array.isArray(theme)
            && !(await this.ports.themeChoices?.() ?? []).some((entry) => entry.extensionId === theme.extensionId && entry.themeId === theme.themeId)) throw new Error('settings_extension_theme_unavailable')
      }
      await validateTheme()
      const previous = this.ports.store.find(context.sessionId, context.invocationId)
      if (previous) {
        if (!isDeepStrictEqual(previous.request, input)) throw new Error('settings_change_replay_diverged')
        return this.project(previous, previous.status === 'completed' ? 'changed' : previous.status === 'undone' ? 'undone' : 'partial', '该调用已有记录，未重放写入。')
      }
      if (!input.changes.length) return result('read', { values: await this.read(keys, context.sessionId, context.signal) })
      const grouped = new Map<string, Record<string, SettingValue>>()
      for (const change of input.changes) { const unit = unitFor(change.key); grouped.set(unit, { ...grouped.get(unit), [change.key]: change.value }) }
      const units: StoredSettingsUnit[] = []
      const changes: SettingChange[] = []
      for (const [id, requested] of grouped) {
        let after = requested, before: Record<string, SettingValue>
        if (id === 'config') {
          const config = loadConfig(), expanded = expandConfigSettingsChanges(requested, config)
          const candidate = prepareConfigSettingsPatch(config, expanded)
          after = readConfigSettings(Object.keys(expanded), { ...config, ...candidate })
          before = readConfigSettings(Object.keys(after), config)
        } else before = await this.readUnit(id, Object.keys(after), context.sessionId, context.signal)
        if (id === 'secretary' && typeof after['secretary.dreamPrompt'] === 'string') {
          const { DEFAULT_SECRETARY_DREAM_PROMPT } = await import('../secretary/secretary-store')
          after={...after,'secretary.dreamPrompt':after['secretary.dreamPrompt'].trim() || DEFAULT_SECRETARY_DREAM_PROMPT}
        }
        const changedKeys = Object.keys(after).filter((key) => !isDeepStrictEqual(before[key], after[key]))
        if (!changedKeys.length) continue
        const committedKeys = new Set(changedKeys)
        if (id === 'config') {
          if (committedKeys.has('appearance.themePreset') || committedKeys.has('appearance.extensionTheme')) {
            committedKeys.add('appearance.themePreset'); committedKeys.add('appearance.extensionTheme')
          }
          if (['windowBehavior.closeAction', 'windowBehavior.minimizeToTray', 'windowBehavior.reopenEntryPoint'].some((key) => committedKeys.has(key))) {
            for (const key of ['windowBehavior.closeAction', 'windowBehavior.minimizeToTray', 'windowBehavior.reopenEntryPoint']) committedKeys.add(key)
          }
        }
        after = Object.fromEntries([...committedKeys].map((key) => [key, after[key]]))
        before = Object.fromEntries([...committedKeys].map((key) => [key, before[key]]))
        let effectiveBefore: SettingsValues | undefined
        if (id === 'database' && Object.hasOwn(after, 'appearance.thinkingDisplayMode') && before['appearance.thinkingDisplayMode'] === null) {
          const snapshot = await this.ports.renderer.request({ keys: ['appearance.thinkingDisplayMode'], sessionId: context.sessionId }, context.signal)
          if (!snapshot.ok) throw new Error(snapshot.error ?? 'settings_renderer_read_failed')
          effectiveBefore = snapshot.values
        }
        // Retain coupled fields even if one currently matches: approval and undo bind their whole state.
        units.push({ id, keys: Object.keys(after), before, after, persistence: 'pending', application: 'pending', ...(effectiveBefore ? { effectiveBefore } : {}) })
        changes.push(...changedKeys.map((key) => {
          const entry = Object.hasOwn(BUILTIN_SETTINGS, key) ? definition(key) : undefined
          const afterLabel = entry?.type === 'choice' ? entry.options.find((option) => option.value === after[key])?.label : undefined
          const beforeLabel = entry?.type === 'choice' ? entry.options.find((option) => option.value === before[key])?.label : undefined
          return { key, label: linkedLabels[key] ?? definition(key).label, before: before[key], after: after[key], ...(beforeLabel ? { beforeLabel } : {}), ...(afterLabel ? { afterLabel } : {}) }
        }))
      }
      if (!changes.length) return result('no_change', { values: await this.read(keys, context.sessionId, context.signal) })
      this.assertCurrent(context)
      const approved = await context.approve(changes, changes.some(({ key }) => Object.hasOwn(BUILTIN_SETTINGS, key) && definition(key).agentAccess === 'always_ask'))
      if (!approved.approved) return result(approved.status === 'cancelled' ? 'cancelled' : 'blocked', { changes, message: approved.message })
      this.assertCurrent(context)
      // Revalidate all prepared units before the first side effect, then again in each atomic owner.
      await validateTheme()
      for (const unit of units) {
        if (!isDeepStrictEqual(await this.readUnit(unit.id, unit.keys, context.sessionId, context.signal), unit.before)) throw new Error('settings_changed_since_review')
      }
      this.assertCurrent(context)
      record = { schemaVersion: 1, id: randomUUID(), sessionId: context.sessionId, invocationId: context.invocationId, request: input, createdAt: new Date().toISOString(), changes, units, status: 'pending' }
      this.ports.store.create(record)
      this.running.add(record.id)
      for (let index = 0; index < record.units.length; index += 1) {
        this.assertCurrent(context)
        const unit = record.units[index]
        let committed = false
        try {
          // Persist the uncertain interval before a side effect. After a crash it must not look unattempted.
          record = this.replaceUnit(record, index, { ...unit, persistence: 'unknown' })
          this.ports.store.save(record)
          let applicationError: string | undefined
          if (unit.id === 'config') { commitConfigSettings(unit.before, unit.after); committed = true }
          else if (unit.id === 'secretary') { await this.commitSecretary(unit.before, unit.after); committed = true }
          else if (unit.id === 'database') {
            this.ports.database.commit(context.sessionId, unit.before, unit.after, () => {
              this.ports.store.save(this.replaceUnit(record!, index, { ...unit, persistence: 'committed' }))
            }); committed = true
          } else {
            const response = await this.ports.renderer.request({ keys: unit.keys, write: { before: unit.before, after: unit.after } }, context.signal)
            committed = response.effectState === 'committed'
            if (!response.ok) {
              if (!committed) throw new SettingsRendererFailure(response.error ?? 'settings_renderer_write_failed', response.effectState === 'unknown' ? 'unknown' : 'not_started')
              applicationError = response.error ?? 'settings_renderer_application_failed'
            }
          }
          record = this.replaceUnit(record, index, { ...unit, persistence: 'committed' })
          this.ports.store.save(record)
          try { await this.ports.apply({ keys: unit.keys, values: unit.after, sessionId: context.sessionId }) }
          catch (error) { applicationError = message(error) }
          record = this.replaceUnit(record, index, { ...record.units[index], application: applicationError ? 'failed' : 'applied', ...(applicationError ? { error: applicationError } : {}) })
          this.ports.store.save(record)
        } catch (error) {
          record = this.replaceUnit(record, index, { ...unit, persistence: committed ? 'committed' : error instanceof SettingsRendererFailure && error.effectState === 'unknown' ? 'unknown' : 'failed', application: 'failed', error: message(error) })
          record = { ...record, status: record.units.some((item) => item.persistence === 'committed' || item.persistence === 'unknown') ? 'partial' : 'failed' }
          this.ports.store.save(record)
          return this.project(record, record.status === 'partial' ? 'partial' : 'failed', message(error))
        }
      }
      record = { ...record, status: record.units.every((unit) => unit.application === 'applied') ? 'completed' : 'partial' }
      this.ports.store.save(record)
      return { ...this.project(record, record.status === 'completed' ? 'changed' : 'partial'), values: await this.read(keys, context.sessionId, context.signal) }
    } catch (error) {
      if (record) {
        record = { ...record, status: record.units.some((unit) => unit.persistence === 'committed' || unit.persistence === 'unknown') ? 'partial' : 'failed' }
        try { this.ports.store.save(record) } catch { /* Retain the pending/uncertain durable record; never replay a possible effect. */ }
        return this.project(record, record.status === 'partial' ? 'partial' : context.signal?.aborted ? 'cancelled' : 'failed', message(error))
      }
      return result(context.signal?.aborted ? 'cancelled' : 'failed', { message: message(error) })
    } finally { if (record) this.running.delete(record.id) }
  }

  async undo(changeId: string, sessionId: string): Promise<SettingsOperationResult> {
    if (this.closed) return result('failed', { message: 'settings_owner_unavailable' })
    if (this.undoing.has(changeId) || this.running.has(changeId)) return result('blocked', { message: 'settings_undo_in_progress' })
    this.undoing.add(changeId)
    try {
      let record = this.ports.store.get(changeId)
      if (!record || record.sessionId !== sessionId) throw new Error('settings_change_missing')
      if (record.status === 'undone') return this.project(record, 'undone')
      record = { ...record, lastAction: 'undo' }
      this.ports.store.save(record)
      const errors: string[] = []
      for (let index = record.units.length - 1; index >= 0; index -= 1) {
        if (this.closed) throw new Error('settings_owner_unavailable')
        const unit = record.units[index]
        if (unit.undoState === 'restored' && unit.application === 'applied' || unit.persistence === 'failed' || unit.persistence === 'pending') continue
        if (unit.persistence === 'unknown') { errors.push(`${unit.id}: settings_commit_unknown`); continue }
        try {
          const current = await this.readUnit(unit.id, unit.keys, sessionId)
          const alreadyRestored = unit.undoState !== undefined && isDeepStrictEqual(current, unit.before)
          if (!alreadyRestored) {
            if (!isDeepStrictEqual(current, unit.after)) throw new Error('settings_undo_conflict')
            record = this.replaceUnit(record, index, { ...unit, undoState: 'unknown' })
            this.ports.store.save(record)
            if (unit.id === 'config') commitConfigSettings(unit.after, unit.before)
            else if (unit.id === 'secretary') await this.commitSecretary(unit.after, unit.before)
            else if (unit.id === 'database') this.ports.database.commit(sessionId, unit.after, unit.before, () => {
              this.ports.store.save(this.replaceUnit(record!, index, { ...unit, undoState: 'restored', application: 'pending' }))
            })
            else {
              const response = await this.ports.renderer.request({ keys: unit.keys, write: { before: unit.after, after: unit.before } })
              if (response.effectState !== 'committed') throw new Error(response.error ?? 'settings_undo_unconfirmed')
              if (!response.ok) errors.push(response.error ?? 'settings_renderer_application_failed')
            }
          }
          record = this.replaceUnit(record, index, { ...unit, undoState: 'restored', application: 'pending' })
          this.ports.store.save(record)
          await this.ports.apply({ keys: unit.keys, values: unit.before, effectiveValues: unit.effectiveBefore, sessionId })
          record = this.replaceUnit(record, index, { ...record.units[index], application: 'applied' })
          this.ports.store.save(record)
        } catch (error) {
          errors.push(`${unit.id}: ${message(error)}`)
          record = this.replaceUnit(record, index, { ...record.units[index], application: 'failed', error: message(error) })
          this.ports.store.save(record)
        }
      }
      record = { ...record, status: record.units.every((unit) => unit.undoState === 'restored' && unit.application === 'applied' || unit.persistence === 'failed' || unit.persistence === 'pending') ? 'undone' : 'partial' }
      this.ports.store.save(record)
      return this.project(record, errors.length ? 'partial' : record.status === 'undone' ? 'undone' : 'partial', errors.join('\n') || undefined)
    } catch (error) { return result('failed', { message: message(error) }) }
    finally { this.undoing.delete(changeId) }
  }

  readChange(changeId: string, sessionId: string): SettingsOperationResult {
    try {
      const record = this.ports.store.get(changeId)
      if (!record || record.sessionId !== sessionId) throw new Error('settings_change_missing')
      return this.project(record, record.status === 'completed' ? 'changed' : record.status === 'undone' ? 'undone' : record.status === 'failed' ? 'failed' : 'partial')
    } catch (error) { return result('failed', { message: message(error) }) }
  }

  private replaceUnit(record: StoredSettingsChange, index: number, unit: StoredSettingsUnit): StoredSettingsChange {
    return { ...record, units: record.units.map((previous, position) => position === index ? unit : previous) }
  }
  private project(record: StoredSettingsChange, status: SettingsOperationResult['status'], detail?: string): SettingsOperationResult {
    return result(status, { sessionId: record.sessionId, action: record.lastAction ?? 'apply', changes: record.changes, units: record.units.map(({ id, keys, persistence, application, error, undoState }) => ({ id, keys, persistence, application, ...(error ? { error } : {}), ...(undoState ? { undoState } : {}) })),
      ...(record.units.some((unit) => unit.persistence === 'committed' && (unit.undoState !== 'restored' || unit.application !== 'applied')) ? { changeId: record.id } : {}), ...(detail ? { message: detail } : {}) })
  }
}

let activeSettingsService: AppSettingsService | undefined
export function installAppSettingsService(service: AppSettingsService): () => void {
  activeSettingsService = service
  return () => { if (activeSettingsService === service) { service.dispose(); activeSettingsService = undefined } }
}
export function currentAppSettingsService(): AppSettingsService | undefined { return activeSettingsService }

function secretaryContextValues(profile: ReturnType<ReturnType<typeof secretaryStore>['profile']>) {
  return {
    'secretary.activityIdleMinutes': profile.activityIdleMinutes,
    'secretary.activityDefaultMinutes': profile.activityDefaultMinutes,
    'secretary.recentActivityCount': profile.recentActivityCount,
    'secretary.recentMessageCount': profile.recentMessageCount,
    'secretary.historyTokenBudget': profile.historyTokenBudget,
  }
}
