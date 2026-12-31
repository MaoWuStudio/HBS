// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelRequest, type HarnessSessionSnapshot, type JsonObject } from '@hongbaoshu/harness-core'
import { normalizeAppearanceFontFamily, normalizeSystemFontFamilies } from '@shared/app/productBootstrap'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, type HbsSettingsApprovalRequestedEvent } from '@shared/permissions/toolApprovals'
import { REGEX_RULES_CHANNELS, type RegexRulesWorkbenchApi } from '@shared/regex'
import { SETTINGS_RENDERER_REQUEST_CHANNEL, type SettingsRendererRequest, type SettingValue } from '@shared/settings/settingsOperations'
import { resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'

const host = vi.hoisted(() => ({
  userDataPath: '',
  appPath: '',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}))
const authority = vi.hoisted(() => ({ generation: 0 }))
const controls = vi.hoisted(() => ({
  mockReviewBinding: false,
  evidenceCurrent: true,
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => host.userDataPath,
    getAppPath: () => host.appPath,
  },
  ipcMain: {
    handle: (key: string, handler: (...args: unknown[]) => unknown) => host.handlers.set(key, handler),
    removeHandler: (key: string) => host.handlers.delete(key),
  },
  net: { fetch: globalThis.fetch },
}).electronMock)
vi.mock('../../ipc/runtime/host-pinned-app-trust', () => ({ assertHostPinnedMainFrame: vi.fn() }))
vi.mock('../persistence/session-runtime-authority-lifecycle', () => ({
  registerMainSessionRuntimeAuthorityRevoker: vi.fn(),
  getMainSessionRuntimeAuthorityGeneration: () => authority.generation,
}))
vi.mock('../tools/permissions/session-security-instance', async () => (
  (await import('../tools/permissions/test-support/session-security-instance-stub')).sessionSecurityInstanceModuleStub
))
vi.mock('../tools/permissions/approval-review-turn-binding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/permissions/approval-review-turn-binding')>()
  return {
    ...actual,
    captureHbsApprovalReviewEvidence: (
      binding: import('../tools/permissions/approval-review-turn-binding').ResolvedHbsApprovalReviewTurnBinding,
    ) => (
      controls.mockReviewBinding
        ? actual.issueHbsApprovalReviewEvidenceFromMainSnapshot(binding, binding.reviewBoundarySource.boundUserContextRows.map((entry) => ({
          id: entry.messageId, sessionId: binding.sessionId, role: 'user' as const, content: entry.content, timestamp: entry.timestamp, isComplete: true,
        })))
        : actual.captureHbsApprovalReviewEvidence(binding)
    ),
    revalidateHbsApprovalReviewEvidence: (...args: Parameters<typeof actual.revalidateHbsApprovalReviewEvidence>) => (
      controls.mockReviewBinding ? controls.evidenceCurrent : actual.revalidateHbsApprovalReviewEvidence(...args)
    ),
  }
})
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { registerConfigHandlers } from '../../ipc/system/config-handler'
import { createAgentsPreloadApi } from '../../preload/api-agents'
import type { PreloadBridgeContext } from '../../preload/preload-ipc-cache'
import { AppSettingsService, installAppSettingsService, type SettingsExecutionContext } from './app-settings-service'
import { getConfigPath, loadConfig, updateConfig } from './config-store'
import { exportRegexRules, getRegexRules, importRegexRules, resolveHostEffectiveRegexPacks, updateRegexRules } from './regex-rules-settings'
import { installServiceConfigurationService, ServiceConfigurationService } from './service-configuration'
import { SettingsApprovalHost } from './settings-approval-host'
import { prepareConfigSettingsPatch } from './settings-config-unit'
import { SettingsDatabaseUnit } from './settings-database-unit'
import { SettingsRendererBridge } from './settings-renderer-bridge'
import { emitRendererChatResponse } from '../chat/dispatch/renderer-chat-response-ipc'
import {
  createHbsHarnessSettingsToolRegistrations,
  createHbsHarnessSettingsToolResolver,
  resolveManagementTools,
} from '../harness/tool-bindings/settings-tools'
import { isInternalChatSession, publishWorkbenchAttention, subscribeWorkbenchAttention } from '../notifications/workbench-notification-events'
import {
  compactNotificationPreview,
  formatWorkbenchNotificationCopy,
  WorkbenchNotificationService,
} from '../notifications/workbench-notification-service'
import { ensureChatTurnControlSchema } from '../persistence/database/chat-turn-control-store'
import { SettingsChangeStore } from '../persistence/database/settings-change-store'
import { providerAuthStoreTestHooks } from '../providers/auth/provider-auth-store'
import { createHbsModelApprovalReviewer } from '../tools/permissions/approval-reviewer'
import { HumanToolApprovalHost, installHumanToolApprovalHost } from '../tools/permissions/human-tool-approval-host'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import {
  createHbsTurnPermissionState,
  resetTestHbsSessionSecurityInstances,
  rotateTestHbsSessionSecurityInstance,
} from '../tools/permissions/test-support/create-turn-permission-state'

describe('application settings through the Host service', () => {
  const parent = path.resolve('.tmp/test-artifacts/settings-service')
  let root: string
  let db: Database.Database
  let service: AppSettingsService
  let store: SettingsChangeStore
  let renderer: SettingsRendererBridge
  let window: BrowserWindow
  let local: Record<string, SettingValue>
  let failRenderer: boolean
  let release: (() => void) | undefined
  const apply = vi.fn()
  const approve = vi.fn()
  const send = vi.fn()
  const context = (invocationId = 'call-1', overrides: Partial<SettingsExecutionContext> = {}): SettingsExecutionContext => (
    { sessionId: 's', invocationId, assertCurrent: () => {}, approve, ...overrides }
  )
  const changes = (...entries: Array<[string, SettingValue]>) => ({ changes: entries.map(([key, value]) => ({ key, value })) })

  beforeEach(() => {
    authority.generation = 0
    controls.mockReviewBinding = false
    mkdirSync(parent, { recursive: true })
    root = mkdtempSync(path.join(parent, 'run-'))
    host.userDataPath = path.join(root, 'user-data')
    host.appPath = path.join(root, 'workspace')
    mkdirSync(host.userDataPath, { recursive: true })
    mkdirSync(host.appPath, { recursive: true })
    providerAuthStoreTestHooks.setAuthStorePath(path.join(host.userDataPath, '.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT, updated_at INTEGER NOT NULL DEFAULT 1); INSERT INTO sessions(id, metadata) VALUES ('s', '{}'), ('other', '{\"preferredThinkingDisplayMode\":\"hidden\",\"future\":true}')")
    ensureChatTurnControlSchema(db)
    local = {
      'appearance.fileIconMode': 'color',
      'appearance.readingWidth': 760,
      'appearance.chatNavigation.show': 'auto',
      'appearance.chatNavigation.side': 'left',
      'appearance.chatNavigation.style': 'capsules',
      'appearance.thinkingDisplayMode': 'expanded',
    }
    failRenderer = false
    const webContents = Object.assign(new EventEmitter(), { send, isDestroyed: () => false })
    window = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    renderer = new SettingsRendererBridge(() => window, () => true)
    renderer.setReady(window, true)
    send.mockReset().mockImplementation((channel: string, request: SettingsRendererRequest) => {
      if (channel !== SETTINGS_RENDERER_REQUEST_CHANNEL) return
      if (request.write && !failRenderer) Object.assign(local, request.write.after)
      renderer.respond(window, {
        requestId: request.requestId,
        ok: !request.write || !failRenderer,
        values: Object.fromEntries(request.keys.map((key) => [key, local[key]])),
        effectState: request.write && !failRenderer ? 'committed' : 'not_started',
        ...(request.write && failRenderer ? { error: 'local_storage_write_failed' } : {}),
      })
    })
    apply.mockReset().mockImplementation(() => {})
    approve.mockReset().mockResolvedValue({ approved: true })
    store = new SettingsChangeStore(() => db)
    service = new AppSettingsService({ store, database: new SettingsDatabaseUnit(() => db), renderer, apply })
    updateConfig({
      appearance: { themePreset: 'light', fontScale: 100, extensionTheme: { extensionId: 'theme-pack', themeId: 'forest' } },
      userProfile: { schemaVersion: 1, name: 'Old', occupation: '工程师', replyLanguage: '粤语', instructions: '保留原文', future: 'retained' },
    })
  })

  afterEach(async () => {
    release?.()
    release = undefined
    service.dispose()
    db.close()
    resetTestHbsSessionSecurityInstances()
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    if (path.dirname(root) !== parent) throw new Error('Unexpected test artifact directory')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('uses registered close preferences on dock edits and keeps model tool bindings in sync', () => {
    const defaults = { activeMode: 'cli', providers: {} } as const
    expect(prepareConfigSettingsPatch(defaults, { 'windowBehavior.floatingDockEnabled': false }).windowBehavior)
      .toMatchObject({ closeAction: 'hide', minimizeToTray: true, reopenEntryPoint: 'system_tray', floatingDockEnabled: false, hardwareAccelerationEnabled: true, startupSessionBehavior: 'new_session' })
    expect(prepareConfigSettingsPatch(defaults, { 'windowBehavior.hardwareAccelerationEnabled': false }).windowBehavior)
      .toMatchObject({ hardwareAccelerationEnabled: false, floatingDockEnabled: true })
    expect(prepareConfigSettingsPatch(defaults, { 'windowBehavior.startupSessionBehavior': 'restore_last' }).windowBehavior)
      .toMatchObject({ startupSessionBehavior: 'restore_last', floatingDockEnabled: true })
    expect(() => prepareConfigSettingsPatch(defaults, { 'windowBehavior.startupSessionBehavior': 'invalid' }))
      .toThrow('settings_window_startup_session_invalid')

    const list = (enabled: boolean, selected = true) => {
      const tools = resolveManagementTools(enabled, name => selected && name === 'update_settings')
      const bound = createHbsHarnessSettingsToolRegistrations(tools.flags)
      expect(bound.map(entry => entry.definition.name)).toEqual(tools.names.map(resolveBuiltinToolWireAlias))
      return tools.names
    }
    expect(list(true)).toEqual([])
    release = installAppSettingsService(service)
    expect(list(true)).toEqual(['update_settings'])
    expect(list(false)).toEqual([])
    expect(list(true, false)).toEqual([])
  })

  it('lets the Core model configure Exa, receive a real tool failure and continue without exposing credentials', async () => {
    const bound = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [host.appPath], registeredWorkspaces: [{ id: 'w', path: host.appPath, sessionId: 's' }], platform: 'win32' })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 's', turnId: 't', workspaceBinding: bound.binding, platform: 'win32', sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId: 's', profileId: ':danger-full-access', modeId: 'full_access', approvalPolicy: 'never', approvalReviewer: 'user', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const owner = new ServiceConfigurationService({
      inventory: async () => ({ roots: { profileRoot: host.userDataPath, workspaceRoot: null }, assets: [], errors: [] }),
      writeAsset: async () => {}, deleteAsset: async () => {}, credential: async () => 'fixture-private-key', openAuthorization: async () => {}, changed: () => {},
    })
    const uninstall = installServiceConfigurationService(owner)
    const requests: HarnessModelRequest[] = []
    const approval = new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer: { review: vi.fn() } })
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessSettingsToolResolver({
        sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, settingsEnabled: false, servicesEnabled: true,
        permissionState: () => permission.state, requestApproval: input => approval.request(input),
      }),
      model: {
        async *stream(request) {
          requests.push(request)
          const args: JsonObject | undefined = requests.length === 1
            ? { action: 'search', providerId: 'exa', active: true, enabled: true, execution: 'host' }
            : requests.length === 2 ? { action: 'credential', target: { kind: 'search', providerId: 'exa' } }
              : requests.length === 3 ? { action: 'credential', target: { kind: 'search', providerId: 'exa' }, environmentVariable: 'INVALID NAME' } : undefined
          if (args) yield { type: 'tool_call', call: { id: `setup-${requests.length}`, name: 'configure_service', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId: 's', turnId: 't', message: [{ type: 'text', text: 'Configure Exa search and its credential.' }] })) { /* consume */ }
      expect(requests).toHaveLength(4)
      expect(loadConfig().webSearchSettings?.activeProviderId).toBe('exa')
      expect(requests[3].messages.find(message => message.toolResult?.callId === 'setup-3')?.toolResult?.status).toBe('failed')
      expect(JSON.stringify(requests)).not.toContain('fixture-private-key')
      expect(send.mock.calls.some(([channel]) => channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL)).toBe(false)
    } finally { uninstall(); approval.cancelAll() }
  })

  it.each(['allow_once', 'reject', 'cancel'] as const)('pauses the explicit Core tool deadline during a real settings approval: %s', async (decision) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    let approval: SettingsApprovalHost | undefined
    try {
      release = installAppSettingsService(service)
      const bound = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [host.appPath], registeredWorkspaces: [{ id: 'w', path: host.appPath, sessionId: 's' }], platform: 'win32' })
      if (bound.status !== 'ready') throw new Error(bound.reasonCode)
      const permission = createHbsTurnPermissionState({
        sessionId: 's', turnId: 't', workspaceBinding: bound.binding, platform: 'win32', sourceEnvironment: {},
        selection: { schemaVersion: 1, sessionId: 's', profileId: ':workspace', modeId: 'approve_for_me', approvalPolicy: 'on-request', approvalReviewer: 'reviewer', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
      })
      if (permission.status !== 'ready') throw new Error(permission.reasonCode)
      approval = new SettingsApprovalHost({
        getMainWindow: () => window, isWindowTrusted: () => true,
        reviewer: { review: vi.fn(async () => { throw new Error('User confirmation must remain a user interaction.') }) },
      })
      const hostApproval = approval
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        compactor: null, config: { timeout: { toolMs: 40 } },
        resolveTools: createHbsHarnessSettingsToolResolver({
          sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0,
          permissionState: () => permission.state, requestApproval: input => hostApproval.request(input),
        }),
        model: {
          async *stream(request) {
            requests.push(request)
            if (requests.length === 1) {
              const args = { changes: [{ key: 'userProfile.name', value: 'New name' }] }
              yield { type: 'tool_call', call: { id: 'settings-approval', name: 'manage_settings', arguments: args, argumentsJson: JSON.stringify(args) } }
            }
            yield { type: 'done' }
          },
        },
      })
      let finished = false
      const running = (async () => {
        for await (const _event of core.runTurn({ sessionId: 's', turnId: 't', message: [{ type: 'text', text: 'Update my saved name.' }], signal: controller.signal })) { /* consume */ }
        finished = true
      })()
      await vi.advanceTimersByTimeAsync(0)
      const event = send.mock.calls.find(([channel]) => channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL)?.[1] as HbsSettingsApprovalRequestedEvent | undefined
      expect(event).toBeDefined()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(finished).toBe(false)
      expect(requests).toHaveLength(1)
      expect(loadConfig().userProfile?.name).toBe('Old')

      if (decision === 'cancel') controller.abort()
      else expect(hostApproval.respond({ requestId: event!.requestId, decision })).toMatchObject({ ok: true, status: 'accepted' })
      await running
      expect(loadConfig().userProfile?.name).toBe(decision === 'allow_once' ? 'New name' : 'Old')
      if (decision !== 'cancel') {
        expect(requests).toHaveLength(2)
        const result = requests[1]!.messages.find(message => message.toolResult?.callId === 'settings-approval')!
        expect(result.toolResult?.status).not.toBe('indeterminate')
        expect(JSON.stringify(result)).not.toContain('tool_execution_timeout')
      } else expect(requests).toHaveLength(1)
    } finally {
      controller.abort()
      approval?.cancelAll()
      vi.useRealTimers()
    }
  })

  it('persists and undoes capture defaults without accepting microphone scope', async () => {
    const scope = 'mediaCapture.defaultAudioScope'
    const mute = 'mediaCapture.muteBrowserOutputWhileRecording'
    const initial = await service.execute({ read: [scope, mute] }, context('read-recording'))
    expect(initial.values.map(entry => entry.value)).toEqual(['target', false])
    const change = await service.execute(changes([scope, 'system_exclude_hbs'], [mute, true]), context('set-recording'))
    expect(change.status).toBe('changed')
    expect(loadConfig().mediaCapture).toEqual({ defaultAudioScope: 'system_exclude_hbs', muteBrowserOutputWhileRecording: true })
    expect((await service.execute(changes([scope, 'microphone']), context('bad-recording'))).status).toBe('failed')
    expect((await service.undo(change.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().mediaCapture).toEqual({ defaultAudioScope: 'target', muteBrowserOutputWhileRecording: false })
  })

  it('reads, writes, validates, and undoes terminal shell, prediction policy, public search, extension theme, command layout, and colors', async () => {
    const initial = await service.execute({ read: ['terminalDefaultShell', 'appearance.themePreset', 'appearance.readingWidth', 'userProfile.replyLanguage'] }, context('read-all'))
    expect(initial.status).toBe('read')
    expect(initial.values).toContainEqual(expect.objectContaining({ key: 'terminalDefaultShell', value: 'auto', address: 'hongbaoshu://settings/window#terminalDefaultShell' }))
    expect(initial.values.slice(1).map((entry) => entry.value)).toEqual(['light', 760, '粤语'])
    expect(approve).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()

    const term = await service.execute(changes(['terminalDefaultShell', 'pwsh']), context('set-terminal'))
    expect(term).toMatchObject({ status: 'changed', units: [expect.objectContaining({ id: 'config', persistence: 'committed', application: 'applied' })] })
    expect(loadConfig().terminalDefaultShell).toBe('pwsh')
    expect((await service.undo(term.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().terminalDefaultShell).toBe('auto')
    expect((await service.execute(changes(['terminalDefaultShell', '   ']), context('invalid-terminal'))).status).toBe('failed')

    const prevPred = loadConfig().instructionPrediction?.policy
    const pred = await service.execute(changes(['instructionPrediction.policy', { direction: 'thinking', count: 4 }]), context('pred'))
    expect(pred.status).toBe('changed')
    expect(loadConfig().instructionPrediction?.policy).toEqual({ direction: 'thinking', count: 4 })
    expect((await service.undo(pred.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().instructionPrediction?.policy).toEqual(prevPred)

    const search = await service.execute(changes(
      ['webSearchSettings.activeProviderId', 'exa'], ['webSearchSettings.execution', 'host'],
      ['webSearchSettings.providers', [{ providerId: 'exa', status: 'enabled', maxResults: 7 }]],
    ), context('search'))
    expect(search.status).toBe('changed')
    expect(loadConfig().webSearchSettings).toMatchObject({ activeProviderId: 'exa', execution: 'host' })
    expect(search.values.find(value => value.key === 'webSearchSettings.providers')?.value).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'exa', maxResults: 7, runtimeAvailable: true, endpoint: 'https://api.exa.ai/search' }),
    ]))
    expect((await service.undo(search.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().webSearchSettings?.activeProviderId).toBe('disabled')

    approve.mockClear()
    const rawCred = await service.execute(changes(['appearance.fontScale', 105], ['webSearchSettings.providers', [{ providerId: 'exa', apiKey: 'private-secret' }]]), context('raw-cred'))
    expect(rawCred).toMatchObject({ status: 'failed', message: 'web_search_public_configuration_only' })
    expect(loadConfig().appearance?.fontScale).toBe(100)
    expect(approve).not.toHaveBeenCalled()
    expect(store.find('s', 'raw-cred')).toBeUndefined()

    const themeChoices = vi.fn().mockResolvedValue([{ extensionId: 'theme-pack', themeId: 'ocean', label: 'Ocean' }])
    service = new AppSettingsService({ store, database: new SettingsDatabaseUnit(() => db), renderer, apply, themeChoices })
    const theme = await service.execute(changes(['appearance.extensionTheme', { extensionId: 'theme-pack', themeId: 'ocean' }]), context('theme'))
    expect(theme.status).toBe('changed')
    expect(loadConfig().appearance?.extensionTheme?.themeId).toBe('ocean')
    expect((await service.undo(theme.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().appearance?.extensionTheme?.themeId).toBe('forest')
    expect((await service.execute(changes(['appearance.extensionTheme', { extensionId: 'missing', themeId: 'ocean' }]), context('missing'))).message).toBe('settings_extension_theme_unavailable')

    const layers = [{ scope: 'side', items: [{ id: 'composer.predict', place: 'hidden' }] }]
    const layout = await service.execute(changes(['commandLayout', layers]), context('layout'))
    expect(layout.status).toBe('changed')
    expect(loadConfig().commandLayout).toEqual(layers)
    expect((await service.execute(changes(['commandLayout', [{ scope: 'main', items: [{ id: 'composer.predict', run: 'launch' }] }]]), context('bad-layout'))).status).toBe('failed')
    expect((await service.undo(layout.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().commandLayout).toEqual([])

    const color1 = await service.execute(changes(['appearance.colors.composerSendFill', '#0d9488'], ['appearance.colors.chatBubbleFill', { dark: '#1e293b', paper: '#efe3cc' }]), context('color-1'))
    expect(color1.status).toBe('changed')
    const color2 = await service.execute(changes(['appearance.colors.accentPrimary', '#2563eb']), context('color-2'))
    expect(loadConfig().appearance?.colors).toEqual({ composerSendFill: '#0D9488', chatBubbleFill: { dark: '#1E293B', paper: '#EFE3CC' }, accentPrimary: '#2563EB' })
    expect((await service.execute(changes(['appearance.colors.composerSendFill', 'not-a-color']), context('color-bad'))).message).toContain('settings_value_type_invalid:appearance.colors.composerSendFill')
    expect((await service.undo(color2.changeId!, 's')).status).toBe('undone')
    expect((await service.undo(color1.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().appearance?.colors).toBeUndefined()
  })

  it('preserves unfamiliar feature envelopes and future config fields across batched writes and undo', async () => {
    const filename = path.join(host.userDataPath, '.config/settings.json')
    for (const [index, features] of ([null, ['future-feature-format'], 'future-feature-format'] as const).entries()) {
      const doc = JSON.parse(readFileSync(filename, 'utf8'))
      doc.features = features
      writeFileSync(filename, JSON.stringify(doc))
      expect((await service.execute(changes(['appearance.fontScale', 105 + index]), context(`feat-${index}`))).status).toBe('changed')
      expect(JSON.parse(readFileSync(filename, 'utf8')).features).toEqual(features)
    }

    const doc = JSON.parse(readFileSync(filename, 'utf8'))
    doc.features = {}
    for (const key of ['windowBehavior', 'archiveSettings', 'trashSettings', 'fileEditorPreferences', 'features']) {
      doc[key] = { ...doc[key], futureOption: { version: 4 } }
    }
    doc.features.network_proxy = { enabled: true, futureProxyMode: 'v2' }
    doc.features.guardianv2 = { enabled: true, futureClassifier: 'retained' }
    doc.codexExecPolicyNetworkRules = [{ futureRule: 'retained' }]
    writeFileSync(filename, JSON.stringify(doc))
    const output = await service.execute(changes(['windowBehavior.floatingDockEnabled', true], ['archiveSettings.autoArchiveDays', 90], ['appearance.fontScale', 106]), context('batch-future'))
    expect(output.status).toBe('changed')
    expect(output.units).toHaveLength(1)
    const saved = JSON.parse(readFileSync(filename, 'utf8'))
    for (const key of ['windowBehavior', 'archiveSettings', 'trashSettings', 'fileEditorPreferences', 'features']) expect(saved[key].futureOption).toEqual({ version: 4 })
    expect(saved.features.network_proxy).toEqual({ enabled: true, futureProxyMode: 'v2' })
    expect(saved.features.guardianv2).toEqual({ enabled: true, futureClassifier: 'retained' })
    expect(saved.codexExecPolicyNetworkRules).toEqual([{ futureRule: 'retained' }])
    expect((await service.undo(output.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().archiveSettings?.autoArchiveDays).toBeNull()
  })

  it('enforces batch gating, coupled theme undo after reload, partial failure reporting, idempotency, SQLite transactions, and conflict safety', async () => {
    const filename = path.join(host.userDataPath, '.config/settings.json')
    const beforeBlocked = readFileSync(filename, 'utf8')
    for (const [key, val] of [['newSessionPermissionMode', 'full_access'], ['workspacePermissionDefaults', {}], ['newSessionPermissionProfileId', ':danger-full-access']] as const) {
      const blocked = await service.execute(changes(['appearance.fontScale', 105], [key, val]), context(`block-${key}`))
      expect(blocked.status).toBe('blocked')
      expect(blocked.links?.[0].key).toBe(key)
    }
    expect((await service.execute(changes(['appearance.themePreset', 'dark'], ['workbenchNotifications.quietHours.start', '99:99']), context('bad-quiet'))).status).toBe('failed')
    expect(readFileSync(filename, 'utf8')).toBe(beforeBlocked)
    expect(approve).not.toHaveBeenCalled()

    // Commit file batch once, confirm profiles, reload service, and idempotently undo coupled theme state.
    const batch = await service.execute(changes(['appearance.themePreset', 'dark'], ['userProfile.name', '老周'], ['localePreference', 'en-US']), context('coupled'))
    expect(batch.status).toBe('changed')
    expect(batch.units).toHaveLength(1)
    expect(approve).toHaveBeenCalledOnce()
    expect(approve.mock.calls[0][1]).toBe(true)
    expect(readFileSync(`${filename}.bak`, 'utf8')).toBe(beforeBlocked)
    const reloaded = new AppSettingsService({ store: new SettingsChangeStore(() => db), database: new SettingsDatabaseUnit(() => db), renderer, apply })
    expect((await reloaded.undo(batch.changeId!, 's')).status).toBe('undone')
    expect(loadConfig()).toMatchObject({ appearance: { themePreset: 'light', extensionTheme: { extensionId: 'theme-pack', themeId: 'forest' } }, userProfile: { name: 'Old', future: 'retained' } })
    const restored = readFileSync(filename, 'utf8')
    expect((await reloaded.undo(batch.changeId!, 's')).status).toBe('undone')
    expect(readFileSync(filename, 'utf8')).toBe(restored)

    // Denial, stale review, retired turn, and foreign-session undo checks.
    approve.mockResolvedValueOnce({ approved: false, status: 'denied', message: 'rejected' })
    expect((await service.execute(changes(['appearance.fontScale', 105]), context('deny'))).status).toBe('blocked')
    approve.mockImplementationOnce(async () => { updateConfig((c) => ({ appearance: { ...c.appearance!, fontScale: 110 } })); return { approved: true } })
    expect(await service.execute(changes(['appearance.fontScale', 105]), context('stale'))).toMatchObject({ status: 'failed', message: 'settings_changed_since_review' })
    let current = true
    approve.mockImplementationOnce(async () => { current = false; return { approved: true } })
    expect((await service.execute(changes(['appearance.fontScale', 106]), context('retired', { assertCurrent: () => { if (!current) throw new Error('retired') } }))).status).toBe('failed')
    expect(loadConfig().appearance?.fontScale).toBe(110)

    // Partial failure (renderer fails, config succeeds) + undo only committed unit.
    failRenderer = true
    const partial = await service.execute(changes(['appearance.themePreset', 'dark'], ['appearance.readingWidth', 850]), context('partial'))
    expect(partial.status).toBe('partial')
    expect(partial.units.map(u => u.persistence)).toEqual(['committed', 'failed'])
    expect((await service.undo(partial.changeId!, 's')).status).toBe('undone')
    expect(loadConfig().appearance?.themePreset).toBe('light')
    failRenderer = false

    // Application failure keeps committed data, prevents replay, detects diverged replay, and handles undo conflict / future receipt / foreign session.
    apply.mockRejectedValueOnce(new Error('settings_saved_application_failed'))
    const replayInput = changes(['appearance.fontScale', 105])
    const appFail = await service.execute(replayInput, context('replay-id'))
    expect(appFail).toMatchObject({ status: 'partial', units: [{ persistence: 'committed', application: 'failed' }] })
    const again = await service.execute(replayInput, context('replay-id'))
    expect(again.changeId).toBe(appFail.changeId)
    expect((await service.execute(changes(['appearance.fontScale', 107]), context('replay-id'))).message).toBe('settings_change_replay_diverged')
    expect((await service.undo(appFail.changeId!, 'other')).message).toBe('settings_change_missing')
    updateConfig((c) => ({ appearance: { ...c.appearance!, fontScale: 111 } }))
    expect(await service.undo(appFail.changeId!, 's')).toMatchObject({ status: 'partial', action: 'undo', message: expect.stringContaining('settings_undo_conflict') })

    const futureChange = await service.execute(changes(['appearance.fontScale', 104]), context('future-receipt'))
    const record = { ...store.get(futureChange.changeId!)!, schemaVersion: 2, future: true }
    db.prepare('UPDATE settings_changes SET document_json = ? WHERE id = ?').run(JSON.stringify(record), futureChange.changeId)
    expect((await service.undo(futureChange.changeId!, 's')).message).toBe('settings_change_record_version_unsupported')

    // SQLite settings commit together, scope per session, and roll back on receipt failure.
    const sqlChange = await service.execute(changes(['appearance.thinkingDisplayMode', 'collapsed'], ['conversation.runningSendMode', 'steer']), context('sql-1'))
    expect(sqlChange).toMatchObject({ status: 'changed', units: [{ id: 'database', persistence: 'committed' }] })
    const readMeta = (id: string) => JSON.parse((db.prepare('SELECT metadata FROM sessions WHERE id = ?').get(id) as { metadata: string }).metadata)
    expect(readMeta('s').preferredThinkingDisplayMode).toBe('collapsed')
    expect(readMeta('other')).toEqual({ preferredThinkingDisplayMode: 'hidden', future: true })
    expect((await service.undo(sqlChange.changeId!, 's')).status).toBe('undone')
    expect(readMeta('s') ?? {}).not.toHaveProperty('preferredThinkingDisplayMode')

    db.exec("CREATE TRIGGER fail_commit BEFORE UPDATE ON settings_changes WHEN NEW.document_json LIKE '%\"persistence\":\"committed\"%' BEGIN SELECT RAISE(FAIL, 'receipt failure'); END")
    expect((await service.execute(changes(['conversation.runningSendMode', 'steer'], ['appearance.thinkingDisplayMode', 'hidden']), context('sql-fail'))).status).toBe('failed')
    expect((await service.execute({ read: ['conversation.runningSendMode', 'appearance.thinkingDisplayMode'] }, context('sql-read'))).values.map(e => e.value)).toEqual(['queue', null])
  })

  it('runs a real Core Host tool call through human profile approval and rejects a retired binding', async () => {
    release = installAppSettingsService(service)
    const bound = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [host.appPath], registeredWorkspaces: [{ id: 'w', path: host.appPath, sessionId: 's' }], platform: 'win32' })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 's', turnId: 't', workspaceBinding: bound.binding, platform: 'win32', sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId: 's', profileId: ':workspace', modeId: 'approve_for_me', approvalPolicy: 'on-request', approvalReviewer: 'reviewer', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const reviewer = { review: vi.fn(async () => { throw new Error('Human confirmation cannot be replaced by Guardian.') }) }
    const approval = new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer })
    const signal = new AbortController().signal
    const resolver = createHbsHarnessSettingsToolResolver({
      sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, permissionState: () => permission.state, requestApproval: (input) => approval.request(input),
    })
    const session: HarnessSessionSnapshot = {
      schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [],
      turns: [{ id: 't', status: 'running', inputMessageId: 'u', outputMessageIds: [], startedAt: 1 }],
    }
    const [tool] = await resolver({ sessionId: 's', turnId: 't', session, signal })
    const pending = tool!.execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId: 'profile', arguments: { changes: [{ key: 'userProfile.name', value: '老周' }] }, signal })
    await vi.waitFor(() => expect(send.mock.calls.some(([channel]) => channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL)).toBe(true))
    expect(loadConfig().userProfile?.name).toBe('Old')
    const request = send.mock.calls.find(([channel]) => channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL)![1] as HbsSettingsApprovalRequestedEvent
    approval.respond({ requestId: request.requestId, decision: 'allow_once' })
    expect(await pending).toMatchObject({ status: 'completed' })
    expect(loadConfig().userProfile?.name).toBe('老周')
    expect(reviewer.review).not.toHaveBeenCalled()
    const blocked = await tool!.execute({ sessionId: 's', turnId: 't', modelTurn: 2, callId: 'policy', arguments: { changes: [{ key: 'workspacePermissionDefaults', value: { enabled: true } }] }, signal })
    expect(JSON.parse((blocked.content[0] as { type: 'text'; text: string }).text)).toMatchObject({ status: 'blocked', links: [{ key: 'workspacePermissionDefaults' }] })
    authority.generation += 1
    expect(await tool!.execute({ sessionId: 's', turnId: 't', modelTurn: 2, callId: 'stale', arguments: { changes: [{ key: 'appearance.fontScale', value: 110 }] }, signal })).toMatchObject({ status: 'failed' })
    expect(loadConfig().appearance?.fontScale).toBe(100)
  })
})

describe('settings approvals use the existing operation modes', () => {
  const roots: string[] = []

  beforeEach(() => {
    controls.mockReviewBinding = true
    controls.evidenceCurrent = true
  })

  afterEach(() => {
    controls.mockReviewBinding = false
    controls.evidenceCurrent = true
    resetTestHbsSessionSecurityInstances()
    roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  })

  function fixture(mode: 'request' | 'approve_for_me' | 'full_access', fullAccessReviewer = false) {
    const parent = path.resolve('.tmp/test-artifacts/settings-approval')
    mkdirSync(parent, { recursive: true })
    const root = mkdtempSync(path.join(parent, 'run-'))
    roots.push(root)
    const bound = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [root], registeredWorkspaces: [{ id: 'w', path: root, sessionId: 's' }], platform: 'win32' })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const state = createHbsTurnPermissionState({
      sessionId: 's', turnId: 't', workspaceBinding: bound.binding, platform: 'win32', sourceEnvironment: {},
      selection: {
        schemaVersion: 1, sessionId: 's', profileId: mode === 'full_access' ? ':danger-full-access' : ':workspace', modeId: mode,
        approvalPolicy: mode === 'full_access' ? 'never' : 'on-request', approvalReviewer: mode === 'approve_for_me' || fullAccessReviewer ? 'reviewer' : 'user',
        revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata',
      },
    })
    if (state.status !== 'ready') throw new Error(state.reasonCode)
    const send = vi.fn()
    const webContents = Object.assign(new EventEmitter(), { send })
    const window = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    const complete = vi.fn(async () => '{"outcome":"allow"}')
    const approvalHost = new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer: createHbsModelApprovalReviewer({ complete }) })
    const human = new HumanToolApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true })
    installHumanToolApprovalHost(human)
    const input = {
      permissionState: state.state, providerToolCallIdentity: 'call-1', forceUser: false,
      changes: [{ key: 'appearance.themePreset', label: '主题', before: 'light', after: 'dark' }],
    }
    const request = () => send.mock.calls.filter(([channel]) => channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL).at(-1)?.[1] as HbsSettingsApprovalRequestedEvent | undefined
    return { host: approvalHost, human, input, complete, request, window }
  }

  it('routes protected host desktop, file operations, and builtin tools through reviewer or one-shot human gates', async () => {
    const f1 = fixture('full_access', true)
    expect(await f1.host.requestBuiltinTool({
      permissionState: f1.input.permissionState, providerToolCallIdentity: 'desktop', capabilityId: 'builtin.tool:observe',
      tool: 'observe', requireDecision: true, arguments: { desktopObservation: { targetWindow: { isHostWorkbench: true } } },
    })).toEqual({ approved: true })
    expect(f1.complete).toHaveBeenCalledOnce()
    expect(JSON.stringify(f1.complete.mock.calls)).toContain('isHostWorkbench')

    const f2 = fixture('full_access')
    const pendingAct = f2.host.requestBuiltinTool({
      permissionState: f2.input.permissionState, providerToolCallIdentity: 'desktop', capabilityId: 'builtin.tool:act',
      tool: 'act', requireDecision: true, arguments: { desktopObservation: { targetWindow: { isHostWorkbench: true } } },
    })
    expect(f2.human.hasPendingUserApproval()).toBe(true)
    const actId = f2.request()!.requestId
    expect(f2.human.respond({ requestId: actId, decision: 'grant_for_session' }).ok).toBe(false)
    expect(f2.human.respond({ requestId: actId, decision: 'allow_once' }).ok).toBe(true)
    expect(await pendingAct).toEqual({ approved: true })
    expect(f2.human.hasPendingUserApproval()).toBe(false)

    const f3 = fixture('approve_for_me')
    expect(await f3.host.requestBuiltinTool({
      permissionState: f3.input.permissionState, providerToolCallIdentity: 'file-write',
      capabilityId: 'builtin:profile-tools:file_write', tool: 'file_write', arguments: { path: 'notes.md', content: 'exact content' },
    })).toEqual({ approved: true })
    expect(JSON.stringify(f3.complete.mock.calls)).toContain('exact content')
    expect(f3.request()).toBeUndefined()

    const items = [{ path: 'F:\\workspace\\a.txt', destinationPath: 'F:\\workspace\\b.txt', kind: 'file' as const, operation: 'rename' as const, revision: 'file-version' }]
    expect(await f3.host.requestFileOperations({ ...f3.input, tool: 'file_move', items })).toEqual({ approved: true })
    f3.complete.mockClear()
    const pendingDel = f3.host.requestFileOperations({ ...f3.input, tool: 'file_delete', items: [{ path: items[0].path, kind: 'file', operation: 'delete', revision: 'file-version' }] })
    expect(f3.request()).toMatchObject({ requestKind: 'file_operations', toolName: 'file_delete' })
    expect(f3.complete).not.toHaveBeenCalled()
    expect(f3.human.respond({ requestId: f3.request()!.requestId, decision: 'allow_always' }).ok).toBe(false)
    f3.human.respond({ requestId: f3.request()!.requestId, decision: 'allow_once' })
    expect(await pendingDel).toEqual({ approved: true })

    const req = fixture('request')
    const pendingWeb = req.host.requestBuiltinTool({
      permissionState: req.input.permissionState, providerToolCallIdentity: 'web-1',
      capabilityId: 'builtin:profile-tools:web_search', tool: 'web_search', arguments: { query: 'docs' },
    })
    expect(req.request()).toMatchObject({ requestKind: 'builtin_tool', toolName: 'web_search', arguments: { query: 'docs' } })
    req.human.respond({ requestId: req.request()!.requestId, decision: 'reject' })
    expect(await pendingWeb).toMatchObject({ approved: false, status: 'denied' })
    expect(await f2.host.requestBuiltinTool({
      permissionState: f2.input.permissionState, providerToolCallIdentity: 'web-2',
      capabilityId: 'builtin:profile-tools:web_search', tool: 'web_search', arguments: { query: 'docs' },
    })).toEqual({ approved: true })
  })

  it('enforces request, approve-for-me, full-access, reviewer denial, window loss, and authority rotation on settings approvals', async () => {
    const req = fixture('request')
    const pendingReq = req.host.request(req.input)
    const event = req.request()!
    expect(event).toMatchObject({ requestKind: 'settings_change', toolName: 'update_settings', changes: req.input.changes })
    expect(req.host.respond({ requestId: event.requestId, decision: 'allow_always' }).ok).toBe(false)
    expect(req.host.respond({ requestId: event.requestId, decision: 'allow_once' }).ok).toBe(true)
    expect(await pendingReq).toEqual({ approved: true })
    expect(req.complete).not.toHaveBeenCalled()
    expect(req.host.respond({ requestId: event.requestId, decision: 'allow_once' }).ok).toBe(false)

    const auto = fixture('approve_for_me')
    expect(await auto.host.request(auto.input)).toEqual({ approved: true })
    expect(auto.complete).toHaveBeenCalledOnce()
    expect(JSON.stringify(auto.complete.mock.calls)).toContain('appearance.themePreset')
    expect(auto.request()).toBeUndefined()

    const full = fixture('full_access')
    expect(await full.host.request(full.input)).toEqual({ approved: true })
    expect(full.complete).not.toHaveBeenCalled()
    expect(await full.host.request({ ...full.input, forceUser: true, changes: [{ key: 'userProfile.name', label: '称呼', before: 'Old', after: '老周' }] })).toEqual({ approved: true })
    expect(full.request()).toBeUndefined()

    const profileReview = fixture('approve_for_me')
    const pendingProfile = profileReview.host.request({ ...profileReview.input, changes: [{ key: 'userProfile.name', label: '称呼', before: 'Old', after: '老周' }] })
    expect(profileReview.request()?.changes[0].after).toBe('老周')
    expect(profileReview.complete).not.toHaveBeenCalled()
    profileReview.host.respond({ requestId: profileReview.request()!.requestId, decision: 'reject' })
    expect(await pendingProfile).toMatchObject({ approved: false, status: 'denied' })

    const denied = fixture('approve_for_me')
    denied.complete.mockResolvedValue('{"risk_level":"high","user_authorization":"low","outcome":"deny","rationale":"Not authorized."}')
    expect(await denied.host.request(denied.input)).toMatchObject({ approved: false, status: 'denied' })
    expect(denied.request()).toBeUndefined()

    const loss = fixture('request')
    const pendingClose = loss.host.request(loss.input)
    loss.window.emit('closed')
    expect(await pendingClose).toMatchObject({ approved: false, status: 'cancelled' })
    const again = loss.host.request(loss.input)
    const rotatedEvent = loss.request()!
    rotateTestHbsSessionSecurityInstance('s')
    expect(loss.host.respond({ requestId: rotatedEvent.requestId, decision: 'allow_once' }).ok).toBe(false)
    expect(await again).toMatchObject({ approved: false, status: 'cancelled' })
  })
})

describe('settings renderer bridge and font family normalization', () => {
  function bridgeFixture() {
    const send = vi.fn()
    const webContents = Object.assign(new EventEmitter(), { send, isDestroyed: () => false })
    const window = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    const bridge = new SettingsRendererBridge(() => window, () => true)
    bridge.setReady(window, true)
    return { bridge, window, webContents, send }
  }

  it('detaches on destruction, requires readiness after navigation, and guards write receipts', async () => {
    let destroyed = false
    const contents = Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => destroyed })
    const destroyedWin = Object.assign(new EventEmitter(), { isDestroyed: () => destroyed }) as unknown as BrowserWindow
    Object.defineProperty(destroyedWin, 'webContents', { get: () => { if (destroyed) throw new TypeError('Object has been destroyed'); return contents } })
    const bridge = new SettingsRendererBridge(() => destroyedWin, () => true)
    bridge.setReady(destroyedWin, true)
    const pending = bridge.request({ keys: ['appearance.fileIconMode'], write: { before: { 'appearance.fileIconMode': 'color' }, after: { 'appearance.fileIconMode': 'mono' } } })
    const rejected = expect(pending).rejects.toMatchObject({ effectState: 'unknown' })
    destroyed = true
    expect(() => destroyedWin.emit('closed')).not.toThrow()
    expect(() => contents.emit('destroyed')).not.toThrow()
    await rejected
    await expect(bridge.request({ keys: ['appearance.fileIconMode'] })).rejects.toMatchObject({ effectState: 'not_started' })
    expect(contents.listenerCount('did-start-navigation')).toBe(0)

    const f1 = bridgeFixture()
    f1.webContents.emit('did-start-navigation', {}, 'app://reload', false, true)
    await expect(f1.bridge.request({ keys: ['appearance.fileIconMode'] })).rejects.toMatchObject({ effectState: 'not_started' })

    const f2 = bridgeFixture()
    const values = { 'appearance.fileIconMode': 'mono' }
    const pending2 = f2.bridge.request({ keys: Object.keys(values), write: { before: { 'appearance.fileIconMode': 'color' }, after: values } })
    const rejected2 = expect(pending2).rejects.toMatchObject({ effectState: 'unknown' })
    const response = { requestId: f2.send.mock.calls[0][1].requestId, ok: true, values, effectState: 'not_started' as const }
    expect(f2.bridge.respond({} as BrowserWindow, response)).toBe(false)
    expect(f2.bridge.respond(f2.window, response)).toBe(false)
    await rejected2
  })

  it('deduplicates, filters vertical/invalid system font families and rejects unsafe appearance font strings', () => {
    expect(normalizeSystemFontFamilies([
      '  Bahnschrift  ', '@Microsoft YaHei', '.AppleSystemUIFont', 'Arial', 'arial',
      'Noto Sans CJK SC, Noto Sans CJK SC Regular', 'Agency FB', 'bad{\nfont}', '',
    ])).toEqual(['Agency FB', 'Arial', 'Bahnschrift', 'Noto Sans CJK SC', 'Noto Sans CJK SC Regular'])
    expect(normalizeAppearanceFontFamily('  Consolas  ')).toBe('Consolas')
    expect(normalizeAppearanceFontFamily('')).toBeNull()
    expect(normalizeAppearanceFontFamily('   ')).toBeNull()
    expect(normalizeAppearanceFontFamily('Arial\nbody{}')).toBeNull()
    expect(normalizeAppearanceFontFamily('Arial{color:red}')).toBeNull()
  })
})

describe('regex rules settings and IPC bridge', () => {
  const parent = path.resolve('.tmp/test-artifacts/regex-settings')
  const pack = { id: 'local', name: 'Local', rules: [{ id: 'r', name: 'Good', pattern: 'Hello', stages: ['display'], action: { type: 'replace', replacement: 'Hi' } }] }
  let root: string

  beforeEach(() => {
    host.handlers.clear()
    mkdirSync(parent, { recursive: true })
    root = mkdtempSync(path.join(parent, 'run-'))
    host.userDataPath = path.join(root, 'user-data')
    host.appPath = path.join(root, 'app')
    mkdirSync(host.appPath)
    mkdirSync(path.join(host.userDataPath, '.config'), { recursive: true })
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(host.userDataPath, '.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    host.handlers.clear()
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.unstubAllEnvs()
    if (path.dirname(root) === parent) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('merges imports by ID, preserves unreadable sections, respects safeMode, and routes preload IPC handlers', async () => {
    const manager = getExtensionManager()
    const pluginPack = { id: 'p', name: 'Plugin pack', scope: { tier: 'global' }, rules: [] }
    vi.spyOn(manager, 'readWorkbenchInstallations').mockReturnValue([{
      id: 'installation', installed: true, enabled: true,
      manifest: { name: 'Plugin', contributes: { regexRulePacks: [pluginPack] } },
    }] as unknown as ReturnType<typeof manager.readWorkbenchInstallations>)
    const localPack = { ...pack, extra: 42, rules: [...pack.rules, { ...pack.rules[0], id: 'bad', pattern: '(a+)+' }] }
    const overrides = { builtinOverrides: { official: { enabled: false, future: 1 } }, pluginOverrides: { plugin: { enabled: true } } }
    updateConfig(() => ({ regexRules: { future: ['saved'], packs: [localPack], ...overrides } }))
    expect(getRegexRules()).toMatchObject({ diagnostics: [expect.anything()], packs: [{ rules: [{ id: 'r' }] }] })
    const incoming = { ...pack, id: 'imported', future: { nested: true } }
    expect(importRegexRules(JSON.stringify({ packs: [incoming], importer: 2, builtinOverrides: { official: { enabled: true } } }))).toMatchObject({ ok: true, importedPackCount: 1 })
    expect(updateRegexRules({ upsertPacks: [{ ...incoming, name: 'Updated' }] }).document).toMatchObject({ importer: 2, packs: [localPack, { name: 'Updated', future: { nested: true } }], ...overrides })
    expect(JSON.parse(exportRegexRules(['imported'])).packs).toHaveLength(1)
    expect(importRegexRules(JSON.stringify({ scriptName: 'ST', findRegex: '/hello/gi', replaceString: 'Hi', placement: [2] }))).toMatchObject({ ok: true, format: 'sillytavern', importedRuleCount: 1 })
    expect(JSON.parse(exportRegexRules()).packs.at(-1).rules[0]).toMatchObject({ stages: ['output_persist'] })
    updateRegexRules({ removePackIds: ['imported'] })
    expect(JSON.parse(readFileSync(getConfigPath(), 'utf8')).regexRules).toMatchObject({ future: ['saved'], ...overrides })
    expect(getRegexRules().packs.map(item => item.id)).not.toContain('imported')
    expect(resolveHostEffectiveRegexPacks().some(item => item.id === 'plugin:installation:p')).toBe(true)
    expect(resolveHostEffectiveRegexPacks({ safeMode: true }).some(item => item.source === 'plugin')).toBe(false)

    // Unreadable sections kept verbatim when editing another section.
    updateConfig(() => ({ regexRules: { packs: { futureFormat: true }, pluginOverrides: ['unrecognized'] } }))
    const damaged = updateRegexRules({ builtinOverrides: { one: { enabled: false } } })
    expect(damaged.document).toMatchObject({ packs: { futureFormat: true }, pluginOverrides: ['unrecognized'] })
    expect(damaged.diagnostics).toContainEqual(expect.objectContaining({ path: 'packs' }))

    // Typed preload operations over pinned Main handlers.
    updateConfig(() => ({ regexRules: undefined }))
    const bus = new EventEmitter()
    const send = vi.fn((channel: string, value: unknown) => bus.emit(channel, {}, value))
    registerConfigHandlers(() => ({ webContents: { send } }) as unknown as Electron.BrowserWindow, { kind: 'development-origin', origin: 'http://localhost' })
    const invoke = (channel: string, ...args: unknown[]) => Promise.resolve(host.handlers.get(channel)!({}, ...args))
    const api: RegexRulesWorkbenchApi = createAgentsPreloadApi({ ipcRenderer: Object.assign(bus, { invoke }) } as unknown as PreloadBridgeContext)
    expect((await api.getRegexRules()).packs).toEqual([])
    const changed = vi.fn()
    const off = api.onRegexRulesChanged(changed)
    expect((await api.updateRegexRules({ builtinOverrides: { a: { enabled: true } } })).builtinOverrides.a?.enabled).toBe(true)
    expect(await api.validateRegexRulesImport(JSON.stringify(pack))).toMatchObject({ ok: true })
    expect(await api.importRegexRules('bad')).toMatchObject({ ok: false })
    expect(changed).toHaveBeenCalledTimes(1)
    expect(await api.importRegexRules(JSON.stringify(pack))).toMatchObject({ ok: true, settings: { packs: [{ id: 'local' }] } })
    expect(JSON.parse(await api.exportRegexRules(['local'])).packs).toHaveLength(1)
    expect(send.mock.calls.filter(([channel]) => channel === 'config:ack')).toHaveLength(2)
    bus.emit(REGEX_RULES_CHANNELS.changed, {}, { document: { packs: [pack] }, packs: ['untrusted'] })
    expect(changed.mock.lastCall![0].packs[0].id).toBe('local')
    off()
    expect(bus.listenerCount(REGEX_RULES_CHANNELS.changed)).toBe(0)
  })
})

describe('Main-owned workbench notification policy', () => {
  let stored: unknown
  let focused = true
  let now = new Date(2026, 8, 7, 12)
  let service: WorkbenchNotificationService
  let unsubscribe: () => void
  const desktop = vi.fn()
  const sound = vi.fn()
  const send = vi.fn()
  const window = { isFocused: () => focused, webContents: { send } } as unknown as BrowserWindow
  beforeEach(() => {
    stored = undefined; focused = true; now = new Date(2026, 8, 7, 12)
    desktop.mockReset(); sound.mockReset(); send.mockReset()
    service = new WorkbenchNotificationService({ readStored: () => stored, writeStored: (next) => { stored = next }, desktopSupported: () => true, sessionTitle: () => 'Conversation', desktop, sound, now: () => now })
    unsubscribe = subscribeWorkbenchAttention((event) => service.observe(event))
  })
  afterEach(() => unsubscribe())
  const attention = (kind: 'approval' | 'question', id: string = kind) => publishWorkbenchAttention({ window, kind, id, sessionId: 'session' })
  const complete = (id = 'turn') => publishWorkbenchAttention({ window, kind: 'completed', sessionId: 'session', id })

  it('mutes only completed work for the active live session while preserving actionable notifications', () => {
    focused = false
    const live = new WorkbenchNotificationService({ readStored: () => ({ schemaVersion: 1, completed: 'always', subagentCompleted: true, sound: true }),
      writeStored: vi.fn(), desktopSupported: () => true, sessionTitle: () => 'Test', desktop, sound,
      isSessionInLiveVoiceCall: id => id === 'speaking' })
    for (const kind of ['completed', 'subagent_completed', 'approval', 'question', 'failed'] as const) {
      live.observe({ window, kind, id: kind, sessionId: 'speaking' })
    }
    live.observe({ window, kind: 'completed', id: 'other', sessionId: 'other' })
    expect(desktop.mock.calls.map(([, item]) => item.kind)).toEqual(['approval', 'question', 'failed', 'completed'])
    expect(sound).not.toHaveBeenCalled()
  })

  it('respects focus for Main terminal facts and leaves Renderer errors and model completions as projections only', () => {
    complete('focused')
    expect(desktop).not.toHaveBeenCalled()
    focused = false
    for (const finishReason of ['stop', 'tool_calls', 'cancelled', 'length'] as const) emitRendererChatResponse(window, { type: 'response', sessionId: 'session', messageId: finishReason, content: '', isComplete: true, finishReason })
    emitRendererChatResponse(window, { type: 'error', sessionId: 'session', code: 'chat_session_dispatch_queue_full', message: 'The current turn keeps running.' })
    expect(desktop).not.toHaveBeenCalled()
    complete('background')
    expect(desktop).toHaveBeenCalledWith(window, expect.objectContaining({ kind: 'completed', sessionId: 'session' }), true)
    expect(desktop).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(5)
  })

  it('deduplicates attention requests and lets each real request retain its own reminder', () => {
    attention('approval', 'first'); attention('approval', 'first'); attention('question', 'question')
    expect(desktop.mock.calls.map(([, value]) => value.kind)).toEqual(['approval', 'question'])
    service.update({ approval: false })
    attention('approval', 'next')
    expect(desktop).toHaveBeenCalledTimes(2)
  })

  it('keeps internal task sessions out of top-level chat notifications', () => {
    expect(isInternalChatSession({ hbsAgentTask: { parentSessionId: 'parent' } })).toBe(true)
    expect(isInternalChatSession({ extensionBackground: true })).toBe(true)
    expect(isInternalChatSession({ secretaryBackground: true })).toBe(true)
    expect(isInternalChatSession({ parentSessionId: 'branch' })).toBe(false)
    expect(isInternalChatSession(null)).toBe(false)
  })

  it('defaults child reminders off and preserves stored choices and unknown preferences', () => {
    expect(service.read().preferences.subagentCompleted).toBe(false)
    for (const subagentCompleted of [false, true]) {
      stored = { schemaVersion: 1, future: 42, subagentCompleted }
      expect(service.update({ sound: true }).preferences.subagentCompleted).toBe(subagentCompleted)
      expect(stored).toMatchObject({ future: 42, subagentCompleted })
    }
    const child = { window, kind: 'subagent_completed' as const, sessionId: 'session', id: 'focused' }
    publishWorkbenchAttention(child)
    expect(desktop).not.toHaveBeenCalled()
    service.update({ completed: 'always' })
    publishWorkbenchAttention({ ...child, id: 'always' })
    expect(desktop).toHaveBeenCalledOnce()
  })

  it('cleans table delimiters without stripping pipes from prose or inline code', () => {
    expect(compactNotificationPreview('| 仓库 | 跟踪分支 |\n|---|:---:|\n| 模块 || 主线 |')).toBe('仓库 跟踪分支 模块 主线')
    expect(compactNotificationPreview('列一 | 列二\n---|---\n甲 | 乙\n丙 | 丁')).toBe('列一 列二 甲 乙 丙 丁')
    expect(compactNotificationPreview('保留 a | b 和 `x || y`')).toBe('保留 a | b 和 x || y')
  })

  it('controls subagent completion independently from main-turn reminders and keeps duplicate suppression across parent turns', () => {
    focused = false
    service.update({ completed: 'never', subagentCompleted: true })
    const event = { window, kind: 'subagent_completed' as const, sessionId: 'session', id: 'child-task-one' }
    publishWorkbenchAttention(event)
    complete('parent-turn')
    publishWorkbenchAttention(event)
    expect(desktop.mock.calls.map(([, value]) => value.kind)).toEqual(['subagent_completed'])
    service.update({ subagentCompleted: false })
    publishWorkbenchAttention({ ...event, id: 'child-task-two' })
    expect(desktop).toHaveBeenCalledOnce()
    expect(service.read().preferences.subagentCompleted).toBe(false)
  })

  it('keeps a failed turn from being reported as successfully completed', () => {
    service.update({ completed: 'always' })
    publishWorkbenchAttention({ window, kind: 'failed', sessionId: 'session', id: 'turn' })
    complete()
    expect(desktop.mock.calls.map(([, value]) => value.kind)).toEqual(['failed'])
    expect(desktop.mock.calls[0][1].body).not.toContain('diagnostic details')
  })

  it('honors quiet hours across midnight without changing the underlying response', () => {
    service.update({ completed: 'always', sound: true, quietHours: { enabled: true, start: '22:00', end: '08:00' } })
    now = new Date(2026, 8, 7, 23)
    emitRendererChatResponse(window, { type: 'response', sessionId: 'session', messageId: 'night', content: '', isComplete: true, finishReason: 'stop' })
    complete('night')
    expect(send).toHaveBeenCalledTimes(1)
    expect(desktop).not.toHaveBeenCalled(); expect(sound).not.toHaveBeenCalled()
    now = new Date(2026, 8, 8, 8)
    complete('morning')
    expect(desktop).toHaveBeenCalledWith(window, expect.anything(), false)
  })

  it('persists partial choices without losing legacy or unknown stored fields and rejects unsupported versions', () => {
    stored = { schemaVersion: 1, banner: false, future: { keep: true }, quietHours: { enabled: true, start: '23:00', end: '07:00', future: 'retain' } }
    expect(service.update({ quietHours: { enabled: false } }).preferences).toMatchObject({ quietHours: { enabled: false, start: '23:00', end: '07:00' } })
    expect(stored).toMatchObject({ banner: false, future: { keep: true }, quietHours: { future: 'retain' } })
    const future = { schemaVersion: 2, keep: 'original' }
    stored = future
    expect(() => service.update({ sound: true })).toThrow('原配置已保留')
    expect(stored).toBe(future)
  })

  it('can use sound without system notifications and isolates presentation failures from chat completion', () => {
    service.update({ system: false, sound: true })
    attention('question')
    expect(sound).toHaveBeenCalledOnce(); expect(desktop).not.toHaveBeenCalled()
    const failure = vi.spyOn(console, 'error').mockImplementation(() => {})
    sound.mockImplementation(() => { throw new Error('presentation unavailable') })
    expect(() => attention('approval')).not.toThrow()
    expect(failure).toHaveBeenCalled()
    failure.mockRestore()
  })

  it('formats detailed ChatGPT/secretary-style notification titles and plain-text summaries without leaking failure diagnostics', () => {
    expect(compactNotificationPreview('**清理完成。**\n```powershell\nRemove-Item C:\\temp\n```\nC 盘可用空间从 `6.32 GiB` 增至 [10.06 GiB](https://example.com)。'))
      .toBe('清理完成。 C 盘可用空间从 6.32 GiB 增至 10.06 GiB。')

    expect(formatWorkbenchNotificationCopy({
      kind: 'completed',
      baseTitle: '排查并清理 C 盘驱动残留',
      detail: '**清理完成。** C 盘可用空间从 `6.32 GiB` 增至 `10.06 GiB`。',
    })).toEqual({
      title: '排查并清理 C 盘驱动残留',
      body: '清理完成。 C 盘可用空间从 6.32 GiB 增至 10.06 GiB。',
    })

    expect(formatWorkbenchNotificationCopy({
      kind: 'completed',
      baseTitle: '秘书',
      contactName: '秘书',
      topicHint: '帮我检查收件箱并发一封测试邮件',
      detail: '我看了最新 5 封未读邮件，测试邮件已发送至 recipient@example.org。',
    })).toEqual({
      title: '秘书 · 帮我检查收件箱并发一封测试邮件',
      body: '我看了最新 5 封未读邮件，测试邮件已发送至 recipient@example.org。',
    })

    expect(formatWorkbenchNotificationCopy({
      kind: 'approval',
      baseTitle: '新对话',
      topicHint: '运行项目定向单元测试',
      detail: '执行命令 npm',
    })).toEqual({
      title: '运行项目定向单元测试',
      body: '等待批准：执行命令 npm',
    })

    expect(formatWorkbenchNotificationCopy({
      kind: 'failed',
      baseTitle: '秘书',
      contactName: '秘书',
      detail: 'raw internal diagnostic details sk-secret',
    })).toEqual({
      title: '秘书',
      body: '这一轮因错误停下，请查看会话。',
    })
  })
})
