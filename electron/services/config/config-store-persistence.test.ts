// SPDX-License-Identifier: MPL-2.0
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { promises as asyncFs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronHarness = vi.hoisted(() => ({
  userDataPath: '',
  appPath: '',
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: vi.fn((name: string) => {
      if (name !== 'userData') throw new Error(`Unexpected Electron path: ${name}`)
      return electronHarness.userDataPath
    }),
    getAppPath: vi.fn(() => electronHarness.appPath),
  },
}).electronMock)

import { patchUserProfile } from '@shared/agents/userProfile'
import {
  clearResetSessionHistoryConfigPointers,
  flushLastSessionWrites,
  getConfigPath,
  getProviderApiKeyEntries,
  initializeHbsNewSessionPermissionMode,
  inspectHbsNewSessionPermissionModePersistence,
  loadConfig,
  loadConfigAfterPendingWrites,
  loadConfigAsync,
  loadConfigWithState,
  loadInstructionPredictionSettingsAsync,
  loadMainWindowPreferences,
  loadProductBootstrap,
  loadStartupHardwareAcceleration,
  loadTerminalDefaultShell,
  onCustomizationSafeModeChanged,
  persistHbsNewSessionPermissionMode,
  registerRuntimeConfigurationListener,
  saveConfig,
  saveLastSessionId as persistLastSessionId,
  saveModalitySettings,
  savePlanProjectPath,
  updateConfig,
  updateProductBootstrap,
  withConfigAfterPendingWrites,
} from './config-store'
import { configFilePersistenceTestHooks } from './config-file-persistence'
import { readPermissionApprovalSettings, updatePermissionApprovalSettings } from './permission-approval-settings'
import {
  digestScopedPermissionDefaults,
  hasScopedPermissionDefaults,
  permissionDefaultsWorkspaceId,
  permissionModeDefaults,
  resolveScopedPermissionDefaults,
} from './scoped-permission-defaults'
import { prepareConfigSettingsPatch } from './settings-config-unit'
import { resolveOwnerOnlySecretStorePath } from '../persistence/owner-only-secret-store'
import {
  providerAuthStoreTestHooks,
  saveProviderApiKeySecrets,
} from '../providers/auth/provider-auth-store'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

function createConfigHarness(prefix: string) {
  mkdirSync(ARTIFACT_ROOT, { recursive: true })
  const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, prefix))
  electronHarness.appPath = path.join(runDirectory, 'workspace')
  electronHarness.userDataPath = path.join(runDirectory, 'user-data')
  mkdirSync(electronHarness.appPath, { recursive: true })
  mkdirSync(electronHarness.userDataPath, { recursive: true })
  const configDirectory = path.join(electronHarness.userDataPath, '.config')
  const settingsPath = path.join(configDirectory, 'settings.json')
  const authPath = path.join(configDirectory, 'auth.json')
  providerAuthStoreTestHooks.setAuthStorePath(authPath)
  providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
  return {
    runDirectory,
    configDirectory,
    settingsPath,
    backupPath: `${settingsPath}.bak`,
    authPath,
  }
}

function cleanupConfigHarness(runDirectory: string) {
  providerAuthStoreTestHooks.setWriteFailure()
  providerAuthStoreTestHooks.setWindowsAclHardener()
  providerAuthStoreTestHooks.setAuthStorePath()
  if (runDirectory && path.dirname(runDirectory) === ARTIFACT_ROOT) {
    rmSync(runDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

describe('ConfigStore app-owned storage boundary, durability, and caching', () => {
  let harness: ReturnType<typeof createConfigHarness>

  beforeEach(() => {
    harness = createConfigHarness('config-persistence-')
  })

  afterEach(() => {
    cleanupConfigHarness(harness.runDirectory)
  })

  it('persists approval preferences, rejects stale writes, and restores workspace inheritance without deleting future fields', () => {
    updateConfig({
      workspaces: [{ id: 'approval-workspace', name: 'Approval', path: 'F:\\approval-workspace', branch: '', sessionId: '' }],
      permissionApprovalSettings: {
        schemaVersion: 1,
        reviewerModel: { providerId: 'custom', modelId: 'future-model', future: 'keep' },
        future: { preserve: true },
      },
      workspacePermissionDefaults: { 'approval-workspace': { futureWorkspaceField: 7 } },
    })
    const first = readPermissionApprovalSettings()
    if (!first.ok) throw new Error(first.reason)
    expect(first.settings).toMatchObject({
      autoApproveReads: true,
      autoApproveWorkspaceWrites: true,
      commandExecution: 'default',
      reviewerModel: { providerId: 'custom', modelId: 'future-model' },
    })
    expect(updatePermissionApprovalSettings({
      expectedRevision: first.revision,
      patch: { reviewerModel: { providerId: 'custom', modelId: 'reviewer-b' }, autoApproveReads: false },
    })).toMatchObject({
      ok: true,
      settings: { reviewerModel: { providerId: 'custom', modelId: 'reviewer-b' }, autoApproveReads: true },
    })
    expect(updatePermissionApprovalSettings({ expectedRevision: first.revision, patch: { reviewerModel: null } }))
      .toMatchObject({ ok: false, reason: 'changed' })
    expect(loadConfig().permissionApprovalSettings).toMatchObject({ future: { preserve: true } })

    const workspace = readPermissionApprovalSettings('approval-workspace')
    if (!workspace.ok) throw new Error(workspace.reason)
    const saved = updatePermissionApprovalSettings({
      workspaceId: 'approval-workspace',
      expectedWorkspacePath: workspace.workspacePath,
      expectedRevision: workspace.revision,
      patch: { reviewerModel: { providerId: 'ws', modelId: 'ws-reviewer' }, commandExecution: 'ask' },
    })
    expect(saved).toMatchObject({
      ok: true,
      overridden: true,
      settings: { reviewerModel: { providerId: 'ws', modelId: 'ws-reviewer' }, autoApproveReads: true, commandExecution: 'default' },
    })
    if (!saved.ok) throw new Error(saved.reason)
    expect(updatePermissionApprovalSettings({
      workspaceId: 'approval-workspace',
      expectedWorkspacePath: saved.workspacePath,
      expectedRevision: saved.revision,
      patch: null,
    })).toMatchObject({
      ok: true,
      overridden: false,
      settings: { reviewerModel: { providerId: 'custom', modelId: 'reviewer-b' }, commandExecution: 'default' },
    })
    expect(loadConfig().workspacePermissionDefaults?.['approval-workspace']).toMatchObject({ futureWorkspaceField: 7 })
    updateConfig({ permissionApprovalSettings: { schemaVersion: 2, future: 'untouched' } })
    expect(readPermissionApprovalSettings()).toEqual({ ok: false, reason: 'invalid_settings' })
    expect(updatePermissionApprovalSettings({ expectedRevision: first.revision, patch: {} })).toEqual({ ok: false, reason: 'invalid_settings' })
    expect(loadConfig().permissionApprovalSettings).toEqual({ schemaVersion: 2, future: 'untouched' })
  })

  it('resolves the owner-only secret path without creating its directory', () => {
    expect(existsSync(harness.configDirectory)).toBe(false)
    expect(resolveOwnerOnlySecretStorePath()).toBe(harness.authPath)
    expect(existsSync(harness.configDirectory)).toBe(false)
  })

  it('does not import legacy workspace config or accept storage-root fields from it', () => {
    const legacyConfigDirectory = path.join(electronHarness.appPath, '.config')
    mkdirSync(legacyConfigDirectory, { recursive: true })
    const legacySettingsPath = path.join(legacyConfigDirectory, 'settings.json')
    const legacySettings = JSON.stringify({
      lastSessionId: 'legacy-workspace-session',
      appStorageRoot: electronHarness.appPath,
      securityRoot: path.join(electronHarness.appPath, '.config', 'security'),
    })
    writeFileSync(legacySettingsPath, legacySettings, 'utf8')

    const loaded = loadConfig()
    expect(loaded.lastSessionId).not.toBe('legacy-workspace-session')
    expect(loaded).not.toHaveProperty('appStorageRoot')
    expect(loaded).not.toHaveProperty('securityRoot')
    expect(readFileSync(legacySettingsPath, 'utf8')).toBe(legacySettings)
  })

  it('drops Renderer/config attempts to persist an app or security storage root', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    writeFileSync(harness.settingsPath, JSON.stringify({
      lastSessionId: 'owned-session',
      appStorageRoot: electronHarness.appPath,
      securityRoot: path.join(electronHarness.appPath, '.config', 'security'),
    }), 'utf8')

    const loaded = loadConfig()
    expect(loaded.lastSessionId).toBe('owned-session')
    expect(loaded).not.toHaveProperty('appStorageRoot')
    expect(loaded).not.toHaveProperty('securityRoot')

    updateConfig({
      appStorageRoot: electronHarness.appPath,
      securityRoot: path.join(electronHarness.appPath, '.config', 'security'),
    } as never)
    const persisted = JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as Record<string, unknown>
    expect(persisted).not.toHaveProperty('appStorageRoot')
    expect(persisted).not.toHaveProperty('securityRoot')
    expect(persisted).not.toHaveProperty('codexNewSessionPermissionMode')
    expect(persisted).not.toHaveProperty('codexNewSessionPermissionProfileId')
    expect(persisted).not.toHaveProperty('codexNewSessionApprovalPolicy')
    expect(persisted).not.toHaveProperty('codexNewSessionApprovalReviewer')
  })

  it('round-trips named workspaces and notifications while retaining unknown root fields on disk', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    const workspaceCollections = {
      schemaVersion: 1,
      collections: [{ id: 'collection-a', name: 'A', workspaceIds: ['root-a'], futureCollection: { retained: true } }],
      futureCollections: ['keep'],
    }
    const workbenchNotifications = { schemaVersion: 1, completed: 'never', futureNotification: { retained: true } }
    const legacyProcessEnvironment = {
      schemaVersion: 1,
      global: { variables: { NODE_ENV: { value: 'development', futureVariable: 'retain' } }, futureLayer: true },
      futureEnvironment: 'retain',
    }
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {},
      agentProfiles: [],
      workspaceCollections,
      workbenchNotifications,
      processEnvironment: legacyProcessEnvironment,
      futureRoot: { retained: true },
    }))
    expect(loadConfig()).toMatchObject({ workspaceCollections, workbenchNotifications })
    updateConfig({
      workspaceCollections: {
        ...workspaceCollections,
        collections: workspaceCollections.collections.map((entry) => ({ ...entry, name: 'Renamed' })),
      },
      workbenchNotifications: { ...workbenchNotifications, completed: 'always' },
    })
    const expected = {
      workspaceCollections: { ...workspaceCollections, collections: [{ ...workspaceCollections.collections[0], name: 'Renamed' }] },
      workbenchNotifications: { ...workbenchNotifications, completed: 'always' },
    }
    expect(loadConfig()).toMatchObject(expected)
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject({
      ...expected,
      processEnvironment: legacyProcessEnvironment,
      futureRoot: { retained: true },
    })
  })

  it('persists local identity independently of the AI profile, cloud identity and other preferences', () => {
    const avatar = 'data:image/webp;base64,UklGRg=='
    const cloudIdentity = { userId: 'remote-id', displayName: 'Remote', email: 'other@example.org' }
    const userProfile = { schemaVersion: 1 as const, name: '小林', instructions: '简洁', occupation: '', replyLanguage: '' }
    updateConfig({ userProfile })
    const { localProfileId } = updateProductBootstrap({ account: { cloudIdentity, localProfileName: '林一' } }).account
    updateProductBootstrap({ account: { localProfileUsername: ' @lin ', localProfileAvatar: avatar, localProfileEmail: ' lin+test@example.com ' } })
    updateProductBootstrap({ appearance: { fontScale: 110 } })
    expect(loadProductBootstrap().account).toMatchObject({
      localProfileId, localProfileName: '林一', localProfileUsername: 'lin', localProfileAvatar: avatar, localProfileEmail: 'lin+test@example.com', cloudIdentity,
    })
    expect(() => updateProductBootstrap({ account: { localProfileEmail: 'lin@@example.com' } })).toThrow('invalid_profile_email')
    expect(loadProductBootstrap().account.localProfileEmail).toBe('lin+test@example.com')
    updateProductBootstrap({ account: { localProfileEmail: '' } })
    expect(loadProductBootstrap().account).toMatchObject({ localProfileEmail: '', cloudIdentity })
    expect(() => updateProductBootstrap({ account: { localProfileAvatar: 'https://example.org/avatar' } })).toThrow('invalid_local_avatar')
    expect(loadProductBootstrap().account.localProfileAvatar).toBe(avatar)
    updateProductBootstrap({ account: { localProfileAvatar: null, localProfileUsername: '' } })
    expect(loadProductBootstrap().account.localProfileAvatar).toBeUndefined()
    expect(loadProductBootstrap().account.localProfileUsername).toBe('')
    expect(loadConfig().userProfile).toEqual(userProfile)
  })

  it('migrates legacy themes to paper and persists all supported theme presets and extension preferences', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    for (const legacyTheme of ['comfort', 'sepia', 'jade', 'amber'] as const) {
      writeFileSync(harness.settingsPath, JSON.stringify({
        lastSessionId: 'preserved-session',
        providers: { preserved: { displayName: 'Preserved provider' } },
        futureFeature: { nested: ['keep', { enabled: true }] },
        appearance: { themePreset: legacyTheme, fontScale: 108, futureAppearance: { density: 'adaptive' } },
        appStorageRoot: 'must-not-return',
        securityRoot: 'must-not-return',
      }), 'utf8')
      expect(loadProductBootstrap().appearance).toMatchObject({ themePreset: 'paper', fontScale: 108 })
      updateProductBootstrap({ appearance: { fontScale: 112 } })
      const saved = JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as Record<string, unknown>
      expect(saved).toMatchObject({
        lastSessionId: 'preserved-session',
        providers: { preserved: { displayName: 'Preserved provider' } },
        futureFeature: { nested: ['keep', { enabled: true }] },
        appearance: { themePreset: 'paper', fontScale: 112, futureAppearance: { density: 'adaptive' } },
      })
      expect(saved).not.toHaveProperty('appStorageRoot')
      expect(saved).not.toHaveProperty('securityRoot')
    }

    const preference = { extensionId: 'installed-theme', themeId: 'forest' }
    for (const themePreset of ['system', 'light', 'dark', 'paper', 'eink'] as const) {
      updateProductBootstrap({ appearance: { themePreset, extensionTheme: preference } })
      expect(loadProductBootstrap().appearance).toMatchObject({ themePreset, extensionTheme: preference })
      updateProductBootstrap({ appearance: { extensionTheme: null } })
      expect(loadProductBootstrap().appearance).toMatchObject({ themePreset, extensionTheme: null })
    }
  })

  it('clears only matching reset session pointers and never rewrites unchanged or corrupt settings', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: { preserved: { displayName: 'Preserved provider' } },
      lastSessionId: 'cleared-session',
      workspaces: [
        { id: 'cleared-workspace', name: 'Cleared pointer', path: 'D:/cleared', branch: 'main', sessionId: 'cleared-session' },
        { id: 'preserved-workspace', name: 'Preserved pointer', path: 'D:/preserved', branch: 'main', sessionId: 'current-session' },
      ],
    }), 'utf8')

    const result = clearResetSessionHistoryConfigPointers(['cleared-session'])
    expect(result.lastSessionId).toBeNull()
    expect(result.workspaces).toEqual([
      expect.objectContaining({ id: 'cleared-workspace', sessionId: null }),
      expect.objectContaining({ id: 'preserved-workspace', sessionId: 'current-session' }),
    ])
    expect(result.providers.preserved?.displayName).toBe('Preserved provider')

    const unchanged = JSON.stringify({ activeMode: 'api', providers: {}, lastSessionId: 'current-session' })
    writeFileSync(harness.settingsPath, unchanged, 'utf8')
    clearResetSessionHistoryConfigPointers(['cleared-session'])
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(unchanged)

    const corrupt = '{"lastSessionId":"cleared-session"'
    writeFileSync(harness.settingsPath, corrupt, 'utf8')
    expect(() => clearResetSessionHistoryConfigPointers(['cleared-session']))
      .toThrow('session_history_config_pointer_cleanup_unavailable')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(corrupt)
  })

  it('reads the startup GPU preference without writing settings or migrating unrelated fields', () => {
    expect(loadStartupHardwareAcceleration()).toBe(true)
    mkdirSync(harness.configDirectory, { recursive: true })
    const legacy = JSON.stringify({ windowBehavior: { hardwareAccelerationEnabled: 'false', future: true } })
    writeFileSync(harness.settingsPath, legacy)
    expect(loadStartupHardwareAcceleration()).toBe(true)
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(legacy)
    expect(() => updateProductBootstrap({ windowBehavior: { hardwareAccelerationEnabled: 1 as never } }))
      .toThrow('invalid_hardware_acceleration')
    updateProductBootstrap({ windowBehavior: { hardwareAccelerationEnabled: false } })
    updateProductBootstrap({ windowBehavior: { floatingDockEnabled: false } })
    expect(loadStartupHardwareAcceleration()).toBe(false)
    expect(loadProductBootstrap().windowBehavior).toMatchObject({
      hardwareAccelerationEnabled: false,
      floatingDockEnabled: false,
      startupSessionBehavior: 'new_session',
      future: true,
    })
    expect(() => updateProductBootstrap({ windowBehavior: { startupSessionBehavior: 'invalid' as never } }))
      .toThrow('invalid_startup_session_behavior')
    updateProductBootstrap({ windowBehavior: { startupSessionBehavior: 'restore_last' } })
    expect(loadProductBootstrap().windowBehavior.startupSessionBehavior).toBe('restore_last')
    writeFileSync(harness.settingsPath, '{broken')
    expect(loadStartupHardwareAcceleration()).toBe(false)
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe('{broken')
  })

  it('provides ephemeral Main window preferences without overwriting unreadable settings', () => {
    const defaults = loadProductBootstrap()
    mkdirSync(harness.configDirectory, { recursive: true })
    writeFileSync(harness.settingsPath, '{broken', 'utf8')

    expect(loadMainWindowPreferences()).toEqual({ appearance: defaults.appearance, windowBehavior: defaults.windowBehavior })
    expect(loadStartupHardwareAcceleration()).toBe(true)
    expect(() => loadProductBootstrap()).toThrow('config_store_corrupt')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe('{broken')
  })

  it('starts first-run sessions with reviewer approval and keeps later manual choices', () => {
    const readConfirmedMode = vi.fn()
    initializeHbsNewSessionPermissionMode(readConfirmedMode)
    expect(loadConfig()).toMatchObject({
      newSessionPermissionMode: 'approve_for_me',
      newSessionPermissionProfileId: ':workspace',
      newSessionApprovalPolicy: 'on-request',
      newSessionApprovalReviewer: 'reviewer',
    })
    expect(resolveScopedPermissionDefaults(loadConfig())).toEqual(permissionModeDefaults('approve_for_me'))

    for (const mode of ['request', 'full_access'] as const) {
      updateConfig(permissionModeDefaults(mode))
      initializeHbsNewSessionPermissionMode(readConfirmedMode)
      expect(loadConfig()).toMatchObject(permissionModeDefaults(mode))
    }
    expect(readConfirmedMode).not.toHaveBeenCalled()
  })

  it('preserves independent approval preferences even without a saved mode', () => {
    updateConfig({ newSessionApprovalReviewer: 'user' })
    initializeHbsNewSessionPermissionMode(() => undefined)
    expect(loadConfig().newSessionPermissionMode).toBeUndefined()
    expect(resolveScopedPermissionDefaults(loadConfig())).toEqual(permissionModeDefaults('request'))
  })

  it('keeps the request fallback after onboarding when no mode was saved', () => {
    updateProductBootstrap({ account: { firstRunCompleted: true } })
    initializeHbsNewSessionPermissionMode(() => undefined)
    expect(loadConfig()).toMatchObject(permissionModeDefaults('request'))
  })

  it.each(['request', 'approve_for_me', undefined] as const)('migrates the last confirmed session choice %s before first-run defaults', (mode) => {
    updateConfig({ lastSessionId: 'previous' })
    const readConfirmedMode = vi.fn(() => mode)
    initializeHbsNewSessionPermissionMode(readConfirmedMode)
    expect(readConfirmedMode).toHaveBeenCalledWith('previous')
    expect(loadConfig()).toMatchObject(permissionModeDefaults(mode ?? 'request'))
  })

  it('persists new-session permission modes, independent defaults, and rejects corrupt or invalid modes', () => {
    expect(inspectHbsNewSessionPermissionModePersistence()).toBe('absent')
    expect(loadConfig().newSessionPermissionMode).toBeUndefined()

    expect(persistHbsNewSessionPermissionMode('approve_for_me')).toEqual({ ok: true, modeId: 'approve_for_me' })
    expect(inspectHbsNewSessionPermissionModePersistence()).toBe('present')
    expect(loadConfig()).toMatchObject({ newSessionPermissionMode: 'approve_for_me', newSessionApprovalReviewer: 'reviewer' })

    expect(persistHbsNewSessionPermissionMode('full_access')).toEqual({ ok: true, modeId: 'full_access' })
    expect(loadConfig().newSessionPermissionMode).toBe('full_access')

    expect(persistHbsNewSessionPermissionMode('request', {
      profileId: ':danger-full-access',
      approvalPolicy: 'never',
    })).toEqual({ ok: true, modeId: 'request' })
    expect(loadConfig()).toMatchObject({
      newSessionPermissionMode: 'request',
      newSessionPermissionProfileId: ':danger-full-access',
      newSessionApprovalPolicy: 'never',
      newSessionApprovalReviewer: 'user',
    })

    const persisted = JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as Record<string, unknown>
    persisted.codexNewSessionPermissionMode = 'invalid_unknown_mode'
    delete persisted.newSessionPermissionMode
    writeFileSync(harness.settingsPath, JSON.stringify(persisted), 'utf8')
    expect(loadConfig().newSessionPermissionMode).toBeUndefined()
    updateConfig({ newSessionPermissionMode: 'invalid_unknown_mode' as never })
    expect(loadConfig().newSessionPermissionMode).toBeUndefined()

    const truncated = '{"providers":{"deepseek":{"model":"safe"}},'
    writeFileSync(harness.settingsPath, truncated, 'utf8')
    expect(inspectHbsNewSessionPermissionModePersistence()).toBe('unavailable')
    expect(persistHbsNewSessionPermissionMode('approve_for_me')).toEqual({
      ok: false,
      modeId: 'approve_for_me',
      reasonCode: 'hbs_new_session_permission_mode_persistence_failed',
    })
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(truncated)

    rmSync(harness.settingsPath)
    mkdirSync(harness.settingsPath)
    expect(inspectHbsNewSessionPermissionModePersistence()).toBe('unavailable')
    expect(persistHbsNewSessionPermissionMode('request').ok).toBe(false)
  })

  it('normalizes and persists shell environment policy, network_proxy features, and exact host-executable rules', () => {
    const shellEnvironmentPolicy = {
      schemaVersion: 1 as const,
      inherit: 'none' as const,
      ignore_default_excludes: false,
      exclude: ['SECRET_*'],
      set: { CI: '1' },
      include_only: ['PATH'],
      use_profile: true,
    }
    const networkProxy = {
      enabled: true,
      proxy_url: 'http://127.0.0.1:8118',
      enable_socks5: true,
      socks_url: 'socks5://127.0.0.1:1080',
      enable_socks5_udp: true,
      allow_upstream_proxy: false,
      dangerously_allow_non_loopback_proxy: false,
      dangerously_allow_all_unix_sockets: false,
      mode: 'limited' as const,
      domains: { 'docs.example.com': 'allow' as const, 'blocked.example.com': 'deny' as const },
      unix_sockets: { '/var/run/example.sock': 'allow' as const },
      allow_local_binding: true,
    }
    const gitPath = process.platform === 'win32' ? 'C:\\CodexTools\\git.exe' : '/opt/codex-tools/git'
    const wrongBasename = process.platform === 'win32' ? 'C:\\CodexTools\\node.exe' : '/opt/codex-tools/node'

    updateConfig({
      sandbox: { shellEnvironmentPolicy },
      features: { network_proxy: networkProxy },
      execPolicyHostExecutables: {
        [process.platform === 'win32' ? 'Git.EXE' : 'git']: [gitPath, gitPath, wrongBasename, 'relative/git'],
        '../git': [gitPath],
      },
    })

    const loaded = loadConfig()
    expect(loaded.sandbox?.shellEnvironmentPolicy).toEqual(shellEnvironmentPolicy)
    expect(loaded.features?.network_proxy).toEqual(networkProxy)
    expect(loaded.execPolicyHostExecutables).toEqual({ git: [path.normalize(gitPath)] })

    const persisted = JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as {
      features?: { network_proxy?: unknown }
      codexExecPolicyHostExecutables?: unknown
    }
    expect(persisted.features?.network_proxy).toEqual(networkProxy)
    expect(persisted.codexExecPolicyHostExecutables).toEqual({ git: [path.normalize(gitPath)] })
  })

  it('commits cross-owner batches atomically, preserves pre-batch backups, and rolls back rejected or failed commits', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api', providers: {}, agentProfiles: [], localePreference: 'zh-CN',
      appearance: { themePreset: 'light', fontScale: 105, extensionTheme: { extensionId: 'theme-pack', themeId: 'forest' }, futureAppearance: { retain: true } },
      userProfile: { schemaVersion: 1, name: 'Old', occupation: '工程师', instructions: '保留原文', futureProfile: { retain: true } },
      futureRoot: { retained: ['unchanged'] },
    }), 'utf8')
    loadConfig()
    const beforeBatch = readFileSync(harness.settingsPath, 'utf8')

    const saved = updateConfig((current) => ({
      appearance: { ...current.appearance!, themePreset: 'dark', extensionTheme: null },
      userProfile: patchUserProfile(current.userProfile, { name: '老周' }),
      localePreference: 'en-US',
    }))
    expect(saved).toMatchObject({ appearance: { themePreset: 'dark', extensionTheme: null }, userProfile: { name: '老周' }, localePreference: 'en-US' })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject({
      appearance: { themePreset: 'dark', fontScale: 105, extensionTheme: null, futureAppearance: { retain: true } },
      userProfile: { name: '老周', occupation: '工程师', instructions: '保留原文', futureProfile: { retain: true } },
      localePreference: 'en-US', futureRoot: { retained: ['unchanged'] },
    })
    expect(readFileSync(harness.backupPath, 'utf8')).toBe(beforeBatch)

    // External update before functional patch is observed rather than clobbered.
    const external = JSON.parse(readFileSync(harness.settingsPath, 'utf8'))
    external.appearance.fontScale = 113
    external.userProfile.occupation = '新保存的职业'
    writeFileSync(harness.settingsPath, JSON.stringify(external, null, 2), 'utf8')
    updateConfig((current) => ({
      appearance: { ...current.appearance!, themePreset: 'light' },
      userProfile: patchUserProfile(current.userProfile, { name: '老李' }),
    }))
    expect(loadConfig()).toMatchObject({ appearance: { themePreset: 'light', fontScale: 113 }, userProfile: { name: '老李', occupation: '新保存的职业' } })

    // Rejected owner batch leaves both primary and backup untouched.
    const beforeReject = readFileSync(harness.settingsPath, 'utf8')
    const backupBeforeReject = readFileSync(harness.backupPath, 'utf8')
    expect(() => updateConfig((current) => ({
      appearance: { ...current.appearance!, themePreset: 'dark', extensionTheme: null },
      userProfile: patchUserProfile(current.userProfile, { occupation: 9 }),
      localePreference: 'zh-CN',
    }))).toThrow('user_profile_patch_invalid')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(beforeReject)
    expect(readFileSync(harness.backupPath, 'utf8')).toBe(backupBeforeReject)

    // Durable backup rename failure leaves primary unchanged and removes .tmp files.
    rmSync(harness.backupPath, { force: true })
    mkdirSync(harness.backupPath)
    expect(() => updateConfig({ lastSessionId: 'must-not-be-acknowledged' })).toThrow('config_store_write_failed')
    expect(() => updateConfig((current) => ({
      appearance: { ...current.appearance!, themePreset: 'dark', extensionTheme: null },
      userProfile: patchUserProfile(current.userProfile, { name: '失败写入' }),
    }))).toThrow('config_store_write_failed')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(beforeReject)
    expect(readdirSync(harness.configDirectory).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('caches stable reads, isolates caller mutations, and invalidates on external settings or secret-store changes', () => {
    updateConfig({
      lastSessionId: 'cached-session',
      providers: {
        cached: { displayName: 'Stable provider' },
        deepseek: { apiKeys: [{ id: 'primary', name: 'Primary', apiKey: 'before-secret-change' }], activeApiKeyId: 'primary' },
      },
      workspaces: [{ id: 'cached-workspace', name: 'Cached workspace', path: 'D:\\cached-workspace', branch: 'main' }],
    })
    const first = loadConfig()
    expect(first.lastSessionId).toBe('cached-session')
    configFilePersistenceTestHooks.resetConfigDocumentReadCount()

    first.providers.cached!.displayName = 'Mutated provider'
    first.workspaces![0]!.name = 'Mutated workspace'
    for (let index = 0; index < 10; index += 1) {
      const next = loadConfig()
      expect(next.lastSessionId).toBe('cached-session')
      expect(next.providers.cached?.displayName).toBe('Stable provider')
      expect(next.workspaces?.[0]?.name).toBe('Cached workspace')
      expect(next).not.toBe(first)
    }
    expect(configFilePersistenceTestHooks.configDocumentReadCount()).toBe(0)

    const external = JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as Record<string, unknown>
    external.lastSessionId = 'after-external-change-with-a-different-size'
    writeFileSync(harness.settingsPath, `${JSON.stringify(external, null, 2)}\n`, 'utf8')
    expect(loadConfig().lastSessionId).toBe('after-external-change-with-a-different-size')
    expect(configFilePersistenceTestHooks.configDocumentReadCount()).toBe(2)

    saveProviderApiKeySecrets('deepseek', { primary: 'after-secret-change' })
    configFilePersistenceTestHooks.resetConfigDocumentReadCount()
    expect(getProviderApiKeyEntries(loadConfig().providers.deepseek)[0]?.apiKey).toBe('after-secret-change')
    expect(configFilePersistenceTestHooks.configDocumentReadCount()).toBe(2)

    const alternateAuthPath = path.join(path.dirname(electronHarness.userDataPath), 'alternate-owner-store', 'auth.json')
    expect(existsSync(alternateAuthPath)).toBe(false)
    providerAuthStoreTestHooks.setAuthStorePath(alternateAuthPath)
    configFilePersistenceTestHooks.resetConfigDocumentReadCount()
    expect(loadConfig().lastSessionId).toBe('after-external-change-with-a-different-size')
    expect(configFilePersistenceTestHooks.configDocumentReadCount()).toBe(2)
  })

  it('rejects truncated settings without backup and recovers from durable backup on corruption', () => {
    mkdirSync(harness.configDirectory, { recursive: true })
    const truncated = '{"providers":{"preserved":{"displayName":"Keep me"}},'
    writeFileSync(harness.settingsPath, truncated, 'utf8')
    expect(() => loadConfigWithState()).toThrow('config_store_corrupt')
    expect(() => updateConfig({ lastSessionId: 'must-not-overwrite' })).toThrow('config_store_corrupt')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(truncated)

    rmSync(harness.settingsPath)
    updateConfig({ lastSessionId: 'preserved-session', providers: { preserved: { displayName: 'Preserved provider' } } })
    updateConfig({ localePreference: 'zh-CN' })
    const durableBackup = JSON.parse(readFileSync(harness.backupPath, 'utf8')) as Record<string, unknown>
    expect(durableBackup).toMatchObject({
      lastSessionId: 'preserved-session',
      providers: { preserved: { displayName: 'Preserved provider' } },
    })

    writeFileSync(harness.settingsPath, '{"lastSessionId":"truncated"', 'utf8')
    const recovered = loadConfigWithState()
    expect(recovered.state).toBe('backup_recovery')
    expect(recovered.config).toMatchObject({
      lastSessionId: 'preserved-session',
      providers: { preserved: { displayName: 'Preserved provider' } },
    })

    updateConfig({ appearance: { themePreset: 'dark', fontScale: 110 } })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject({
      lastSessionId: 'preserved-session',
      providers: { preserved: { displayName: 'Preserved provider' } },
      appearance: { themePreset: 'dark', fontScale: 110 },
    })
    expect(JSON.parse(readFileSync(harness.backupPath, 'utf8'))).toEqual(durableBackup)
    expect(readdirSync(harness.configDirectory).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})

describe('permission storage, scoped defaults, and terminal shell persistence', () => {
  let harness: ReturnType<typeof createConfigHarness>

  beforeEach(() => {
    harness = createConfigHarness('config-permissions-shell-')
    mkdirSync(harness.configDirectory, { recursive: true })
  })

  afterEach(() => {
    cleanupConfigHarness(harness.runDirectory)
  })

  it('loads legacy permission keys, preserves them on unrelated saves, and rejects conflicting duplicates', () => {
    const stored = {
      codexNewSessionPermissionMode: 'approve_for_me',
      codexNewSessionPermissionProfileId: ':workspace',
      codexNewSessionApprovalPolicy: 'on-request',
      codexNewSessionApprovalReviewer: 'reviewer',
      codexSandbox: { allowLoginShell: false, windowsSandbox: 'unelevated', sandboxPrivateDesktop: false },
      codexExecPolicyAllowPrefixes: [['git', 'status']],
      codexFullAccessConfirmationGrant: { scope: 'local-codex-environment', grantedAt: '2026-10-15T12:00:00.000Z' },
      lastSessionId: 'existing-conversation',
      futureSetting: { preserved: true },
    }
    writeFileSync(harness.settingsPath, JSON.stringify(stored))
    expect(loadConfig()).toMatchObject({
      newSessionPermissionMode: 'approve_for_me',
      newSessionApprovalReviewer: 'reviewer',
      sandbox: stored.codexSandbox,
      execPolicyAllowPrefixes: stored.codexExecPolicyAllowPrefixes,
      fullAccessConfirmationGrant: stored.codexFullAccessConfirmationGrant,
    })
    updateConfig({ localePreference: 'zh-CN' })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject(stored)
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).not.toHaveProperty('newSessionPermissionMode')
    expect(loadConfig().lastSessionId).toBe('existing-conversation')

    const conflict = JSON.stringify({ codexNewSessionPermissionMode: 'approve_for_me', newSessionPermissionMode: 'request' })
    writeFileSync(harness.settingsPath, conflict)
    expect(() => loadConfig()).toThrow('hbs_permission_config_storage_conflict')
    expect(() => updateConfig({ localePreference: 'en-US' })).toThrow('hbs_permission_config_storage_conflict')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(conflict)
  })

  it('resolves scoped permission defaults across global, workspace, legacy overrides, and collection roots', () => {
    const config = {
      ...permissionModeDefaults('request'),
      workspaces: [{ id: 'one', path: 'F:/one', name: 'One', branch: '', sessionId: '' }],
      workspacePermissionDefaults: { one: { ...permissionModeDefaults('approve_for_me'), future: true } },
    }
    expect(resolveScopedPermissionDefaults(config)).toEqual(permissionModeDefaults('request'))
    expect(resolveScopedPermissionDefaults(config, 'one')).toEqual(permissionModeDefaults('approve_for_me'))
    expect(permissionDefaultsWorkspaceId(config, { preferredWorkspaceId: 'one' })).toBe('one')
    expect(permissionDefaultsWorkspaceId(config, { preferredWorkspaceId: 'unregistered' })).toBeUndefined()
    expect(digestScopedPermissionDefaults(config, 'one')).not.toBe(digestScopedPermissionDefaults(config))

    const futureOnly = { ...permissionModeDefaults('request'), workspacePermissionDefaults: { one: { future: { retain: true } } } }
    expect(hasScopedPermissionDefaults(futureOnly, 'one')).toBe(false)
    expect(resolveScopedPermissionDefaults(futureOnly, 'one')).toEqual(permissionModeDefaults('request'))
    expect(futureOnly.workspacePermissionDefaults.one.future).toEqual({ retain: true })

    const collectionConfig = {
      ...permissionModeDefaults('full_access'),
      workspaces: [
        { id: 'one', path: 'F:/one', name: 'One', branch: '', sessionId: '' },
        { id: 'two', path: 'F:/two', name: 'Two', branch: '', sessionId: '' },
      ],
      workspaceCollections: { schemaVersion: 1 as const, collections: [{ id: 'col-1', name: 'Collection', workspaceIds: ['two', 'one'] }] },
      workspacePermissionDefaults: { two: { newSessionPermissionMode: 'approve_for_me' as const } },
    }
    expect(resolveScopedPermissionDefaults(collectionConfig, 'two')).toEqual(permissionModeDefaults('approve_for_me'))
    expect(permissionDefaultsWorkspaceId(collectionConfig, { preferredWorkspaceCollectionId: 'col-1', preferredWorkspaceId: 'one' })).toBe('two')
    expect(permissionDefaultsWorkspaceId({ ...collectionConfig, workspaceCollections: { schemaVersion: 99 } as never }, { preferredWorkspaceCollectionId: 'col-1' })).toBeUndefined()

    expect(resolveScopedPermissionDefaults({})).toEqual(permissionModeDefaults('request'))
    expect(resolveScopedPermissionDefaults({ newSessionPermissionMode: 'approve_for_me' })).toEqual(permissionModeDefaults('approve_for_me'))
    expect(resolveScopedPermissionDefaults({ newSessionPermissionMode: 'request', newSessionPermissionProfileId: ':read-only' })).toEqual(permissionModeDefaults('request'))
  })

  it('persists terminal default shell independently, retains retired fields, and isolates malformed values', () => {
    expect(loadConfig().terminalDefaultShell).toBe('auto')
    writeFileSync(harness.settingsPath, JSON.stringify({
      activeMode: 'api', providers: {}, terminalCommandMode: 'new', terminalDefaultShell: 'bash', futurePreference: { keep: true },
    }))
    updateConfig({ lastSessionId: 'keep-session' })
    expect(loadConfig()).toMatchObject({ terminalDefaultShell: 'bash' })
    expect(loadConfig()).not.toHaveProperty('terminalCommandMode')
    updateConfig({ terminalDefaultShell: 'future-installed-shell' })
    updateConfig({ lastSessionId: 'another-session' })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject({
      terminalDefaultShell: 'future-installed-shell', terminalCommandMode: 'new', futurePreference: { keep: true },
    })
    const bytes = readFileSync(harness.settingsPath, 'utf8')
    expect(() => updateConfig({ terminalDefaultShell: {} as never })).toThrow('terminal_default_shell_invalid')
    expect(() => saveConfig({ ...loadConfig(), terminalDefaultShell: null as never })).toThrow('terminal_default_shell_invalid')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(bytes)

    const terminalDefaultShell = { futureShell: 'kept' }
    writeFileSync(harness.settingsPath, JSON.stringify({ activeMode: 'api', providers: {}, terminalDefaultShell }))
    expect(loadProductBootstrap()).toHaveProperty('appearance')
    expect(() => loadTerminalDefaultShell()).toThrow('terminal_default_shell_invalid')
    updateConfig({ lastSessionId: 'changed' })
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toMatchObject({ terminalDefaultShell, lastSessionId: 'changed' })
    updateConfig({ terminalDefaultShell: 'bash' })
    expect(loadTerminalDefaultShell()).toBe('bash')
  })
})

describe('full access confirmation grant and runtime configuration listeners', () => {
  let harness: ReturnType<typeof createConfigHarness>

  const writeSettings = (document: Record<string, unknown>) => {
    mkdirSync(harness.configDirectory, { recursive: true })
    writeFileSync(harness.settingsPath, JSON.stringify(document), 'utf8')
  }
  const readSettings = () => JSON.parse(readFileSync(harness.settingsPath, 'utf8')) as Record<string, unknown>

  beforeEach(() => {
    harness = createConfigHarness('config-full-access-')
  })

  afterEach(() => {
    cleanupConfigHarness(harness.runDirectory)
  })

  it('reads older config as unauthorized, rejects invalid grants, and persists/revokes valid grants', () => {
    writeSettings({ activeMode: 'api', providers: {} })
    expect(loadConfig().fullAccessConfirmationGrant).toBeUndefined()
    expect(readSettings()).not.toHaveProperty('codexFullAccessConfirmationGrant')

    for (const stored of [
      { scope: 'remote-agent', grantedAt: '2026-09-10T00:00:00.000Z' },
      { scope: 'local-codex-environment' },
      { scope: 'local-codex-environment', grantedAt: 'yesterday' },
      'granted',
    ]) {
      writeSettings({ activeMode: 'api', providers: {}, fullAccessConfirmationGrant: stored })
      expect(loadConfig().fullAccessConfirmationGrant).toBeUndefined()
    }

    writeSettings({ activeMode: 'api', providers: {}, futureSetting: { keep: true } })
    updateConfig({
      fullAccessConfirmationGrant: { scope: 'local-codex-environment', grantedAt: '2026-09-10T03:04:05.000Z' },
    })
    expect(readSettings().codexFullAccessConfirmationGrant).toEqual({
      scope: 'local-codex-environment', grantedAt: '2026-09-10T03:04:05.000Z',
    })
    expect(loadConfig().fullAccessConfirmationGrant).toMatchObject({ scope: 'local-codex-environment' })

    updateConfig({ fullAccessConfirmationGrant: undefined })
    expect(readSettings()).not.toHaveProperty('codexFullAccessConfirmationGrant')
    expect(readSettings().futureSetting).toEqual({ keep: true })
    expect(loadConfig().fullAccessConfirmationGrant).toBeUndefined()
  })

  it('fires runtime configuration and plugin safe mode listeners only on relevant committed transitions', () => {
    writeSettings({ activeMode: 'api', providers: { xai: { authType: 'oauth', activeOAuthCredentialId: 'stable-account', oauthExpires: 100 } } })
    updateConfig({})
    const changed = vi.fn()
    const modes: boolean[] = []
    const detachRuntime = registerRuntimeConfigurationListener(changed)
    const detachSafeMode = onCustomizationSafeModeChanged(() => {
      modes.push(loadConfig(['appearance']).appearance?.customizationSafeMode === true)
    })
    try {
      const current = loadConfig()
      updateConfig({ providers: { ...current.providers, xai: { ...current.providers.xai, oauthExpires: 200, oauthAccountId: 'display-account' } } })
      expect(changed).not.toHaveBeenCalled()
      updateConfig({ providers: { ...loadConfig().providers, xai: { ...loadConfig().providers.xai, activeOAuthCredentialId: 'other-account' } } })
      expect(changed).toHaveBeenCalledWith({ providers: ['xai'] })

      changed.mockClear()
      updateConfig({ localePreference: 'zh-CN' })
      expect(changed).not.toHaveBeenCalled()
      updateConfig({ sandbox: { allowLoginShell: false } })
      expect(changed).toHaveBeenCalledOnce()
      updateConfig({ sandbox: { allowLoginShell: false } })
      expect(changed).toHaveBeenCalledOnce()

      changed.mockClear()
      const appearance = loadConfig(['appearance']).appearance!
      updateConfig({ appearance: { ...appearance, customizationSafeMode: true } })
      updateConfig({ appearance: { ...appearance, customizationSafeMode: true, contrast: 60 } })
      updateConfig({ appearance: { ...appearance, customizationSafeMode: false } })
      expect(modes).toEqual([true, false])
      expect(changed).not.toHaveBeenCalled()
      detachSafeMode()
      updateConfig({ appearance: { ...appearance, customizationSafeMode: true } })
      expect(modes).toEqual([true, false])
    } finally {
      detachSafeMode()
      detachRuntime()
    }
  })

  it('does not fire runtime invalidation on unrelated writes or same-workspace savePlanProjectPath when raw profile ordering differs', () => {
    const workspacePath = path.join(electronHarness.appPath, 'mobile-project')
    mkdirSync(workspacePath, { recursive: true })
    writeSettings({
      activeMode: 'api',
      providers: {},
      planProjectPath: workspacePath,
      planProjectPathHistory: [workspacePath],
      codexSandbox: { allowLoginShell: true },
      agentProfiles: [{
        id: 'default',
        name: 'Default',
        active: true,
        runtimeContextPolicy: {
          sources: [
            { id: 'memory', enabled: true },
            { id: 'skills', enabled: true },
            { id: 'tools', enabled: true },
          ],
        },
      }],
    })
    const changed = vi.fn()
    const detach = registerRuntimeConfigurationListener(changed)
    try {
      expect(savePlanProjectPath(workspacePath)).toBe(path.resolve(workspacePath))
      expect(changed).not.toHaveBeenCalled()
      updateConfig({ lastSessionId: 'session-switched-target' })
      expect(changed).not.toHaveBeenCalled()
    } finally {
      detach()
    }
  })
})

describe('config projection and modality settings', () => {
  let harness: ReturnType<typeof createConfigHarness>

  beforeEach(() => {
    harness = createConfigHarness('config-projection-')
  })

  afterEach(() => {
    cleanupConfigHarness(harness.runDirectory)
  })

  it('persists dedicated audio bindings separately from voice and video and rejects wrong model families', () => {
    const moss = { execution: 'local-sound', channelId: 'local-sound', model: 'MOSS-SoundEffect-v2.0' }
    const seed = { execution: 'volcengine', channelId: 'volcengine', model: 'doubao-seed-audio-1-5-261128' }
    expect(saveModalitySettings({ audioGeneration: moss }).audioGeneration).toEqual(moss)
    expect(loadConfig(['audioGenerationSettings']).audioGenerationSettings).toEqual(moss)
    const other = { ...moss, model: 'independent-sfx-v1' }
    expect(saveModalitySettings({ audioGeneration: other }).audioGeneration).toEqual(other)
    expect(() => saveModalitySettings({ audioGeneration: { ...seed, model: other.model } })).toThrow()
    expect(saveModalitySettings({ audioGeneration: seed }).audioGeneration).toEqual(seed)
    expect(saveModalitySettings({ audioGeneration: { execution: 'off' } }).audioGeneration).toEqual({ execution: 'off' })
    expect(saveModalitySettings({ audioGeneration: { execution: 'auto' } }).audioGeneration).toEqual({ execution: 'auto' })
  })

  it('keeps 3D selection separate, rejects mismatched channels, and clears stale ids', () => {
    const scene = { execution: 'tencent_hunyuan', channelId: 'tencent_hunyuan', model: 'hy-3d-3.6-flash' }
    const video = { execution: 'volcengine', channelId: 'volcengine', model: 'ep-video-1' }
    expect(saveModalitySettings({ model3dGeneration: scene, videoGeneration: video }).model3dGeneration).toEqual(scene)
    for (const invalid of [{ model: 'hy-chat' }, { channelId: 'openai' }, { execution: 'auto', model: scene.model }, { execution: 'off', channelId: scene.channelId }]) {
      expect(() => saveModalitySettings({ model3dGeneration: invalid })).toThrow()
    }
    expect(loadConfig(['model3dGenerationSettings']).model3dGenerationSettings).toEqual(scene)
    const plugin = { execution: 'plugin:hbs.demo:local', channelId: 'plugin:hbs.demo:local', model: 'local-mesh' }
    expect(saveModalitySettings({ model3dGeneration: plugin }).model3dGeneration).toEqual(plugin)
    expect(saveModalitySettings({ model3dGeneration: { execution: 'off' } }).model3dGeneration).toEqual({ execution: 'off' })
    expect(saveModalitySettings({ model3dGeneration: { execution: 'auto', channelId: null } }).model3dGeneration).toEqual({ execution: 'auto' })
    expect(loadConfig().videoGenerationSettings).toEqual(video)
  })

  it('stores Ark and loopback video choices independently and forgets the old model on auto or off', () => {
    const fixed = { execution: 'volcengine', channelId: 'volcengine', model: 'ep-video-1' } as const
    expect(saveModalitySettings({ videoGeneration: fixed }).videoGeneration).toEqual(fixed)
    expect(saveModalitySettings({ videoGeneration: { execution: 'auto' } }).videoGeneration).toEqual({ execution: 'auto' })
    const local = { execution: 'local-8189', channelId: 'local-8189', model: 'wan-local' } as const
    expect(saveModalitySettings({ videoGeneration: local }).videoGeneration).toEqual(local)
    expect(saveModalitySettings({ videoGeneration: { execution: 'off', channelId: null } }).videoGeneration).toEqual({ execution: 'off' })
    expect(loadConfig().videoGenerationSettings).toEqual({ execution: 'off' })
  })

  it('stores the two Qwen model choices independently without replacing OpenAI or enabling video', () => {
    const imageGeneration = { execution: 'qwen', channelId: 'qwen', qwenModel: 'qwen-image-3.5' } as const
    const live = { execution: 'qwen', channelId: 'qwen', qwenModel: 'qwen-audio-4-live' } as const
    saveModalitySettings({ imageGeneration: { openaiModel: 'gpt-image-2.6-sunburst' } })
    const saved = saveModalitySettings({ imageGeneration, voice: { live } })
    expect(saved.voice?.live).toMatchObject(live)
    expect(saved.imageGeneration).toMatchObject({ ...imageGeneration, openaiModel: 'gpt-image-2.6-sunburst' })
    expect(loadConfig().imageGenerationSettings).toMatchObject(imageGeneration)
    expect(loadConfig().voiceSettings?.live).toMatchObject(live)
    expect(() => saveModalitySettings({ videoGeneration: { execution: 'qwen' } })).toThrow()
  })

  it('resets implicit routes, keeps explicit channels and preserves unrecognized media settings', async () => {
    const original = { channelId: 'api_old', future: { keep: true } }
    updateConfig({
      videoGenerationSettings: original,
      imageGenerationSettings: original,
      voiceSettings: { speechToText: original, textToSpeech: original, live: original, future: 'keep' },
    })
    const auto = { execution: 'auto' }
    const off = { execution: 'off' }
    saveModalitySettings({
      videoGeneration: off, imageGeneration: auto,
      voice: { speechToText: auto, textToSpeech: off, live: auto },
    })
    const persisted = JSON.parse(await asyncFs.readFile(getConfigPath(), 'utf8'))
    const reset = { ...auto, future: original.future }
    const disabled = { ...off, future: original.future }
    expect(persisted.videoGenerationSettings).toEqual(disabled)
    expect(persisted.imageGenerationSettings).toEqual(reset)
    expect(persisted.voiceSettings).toEqual({ speechToText: reset, textToSpeech: disabled, live: reset, future: 'keep' })
    const explicit = { ...auto, channelId: '  api_selected  ' }
    const saved = saveModalitySettings({
      imageGeneration: explicit, videoGeneration: explicit,
      voice: { speechToText: explicit, textToSpeech: explicit, live: explicit },
    })
    for (const route of [saved.imageGeneration, saved.videoGeneration, saved.voice?.speechToText, saved.voice?.textToSpeech, saved.voice?.live]) {
      expect(route?.channelId).toBe('api_selected')
    }
  })

  it('keeps voice edits consistent across settings entry points and rejects a bad batch before writing', async () => {
    const before = loadConfig()
    const speechToText = { recognitionLanguage: 'zh-CN', vocabulary: ['Alpha', 'Alpha', 'Beta'], dictationBufferEnabled: false }
    const patch = prepareConfigSettingsPatch(before, {
      'voice.microphoneDeviceId': '  mic  ', 'voice.recognitionLanguage': 'zh-CN',
      'voice.vocabulary': speechToText.vocabulary, 'voice.dictationBufferEnabled': false,
    })
    saveModalitySettings({ voice: { microphoneDeviceId: '  mic  ', speechToText } })
    expect(loadConfig().voiceSettings).toEqual(patch.voiceSettings)
    expect(patch.voiceSettings).toMatchObject({ microphoneDeviceId: 'mic', speechToText: { dictationBufferEnabled: false, recognitionLanguage: 'zh-CN' } })
    const original = await asyncFs.readFile(getConfigPath(), 'utf8')
    expect(() => saveModalitySettings({
      videoGeneration: { model: 'would-be-updated' },
      voice: { speechToText: { execution: 'deepseek' }, live: { execution: 'deepseek' } },
    })).toThrow('live_voice_execution_invalid')
    expect(await asyncFs.readFile(getConfigPath(), 'utf8')).toBe(original)
  })

  it('returns isolated selected fields, observes external changes, and matches full-reader recovery rules', async () => {
    const first = { id: 'a', name: 'First', path: harness.runDirectory, branch: '' }
    updateConfig({ workspaces: [first] })
    const selected = loadConfig(['workspaces'])
    expect(Object.keys(selected)).toEqual(['workspaces'])
    selected.workspaces![0].name = 'Consumer mutation'
    expect(loadConfig(['workspaces']).workspaces).toEqual([first])
    updateConfig({ workspaces: [{ ...first, name: 'Internal update' }] })
    expect(loadConfig(['workspaces']).workspaces![0].name).toBe('Internal update')
    const file = getConfigPath(), document = JSON.parse(await asyncFs.readFile(file, 'utf8'))
    await asyncFs.writeFile(file, JSON.stringify({ ...document, workspaces: [{ ...first, name: 'External update' }] }))
    expect(loadConfig(['workspaces']).workspaces![0].name).toBe('External update')
    expect(loadConfig(['workspaces'])).toEqual({ workspaces: loadConfig().workspaces })

    updateConfig({ workspaces: [{ id: 'a', name: 'Backup', path: harness.runDirectory, branch: '' }] })
    updateConfig({ workspaces: [{ id: 'b', name: 'Primary', path: harness.runDirectory, branch: '' }] })
    loadConfig(['workspaces'])
    await asyncFs.writeFile(file, '{broken')
    expect(loadConfig(['workspaces']).workspaces).toEqual(loadConfig().workspaces)
    await asyncFs.unlink(file)
    expect(loadConfig(['workspaces']).workspaces ?? []).toEqual([])
  })
})

describe('last session durable navigation pointer', () => {
  let harness: ReturnType<typeof createConfigHarness>
  let removed: Set<string>
  const saveLastSessionId = (id: string | null) => persistLastSessionId(id, value => !removed.has(value))

  beforeEach(() => {
    harness = createConfigHarness(`last-session-${randomUUID().slice(0, 8)}-`)
    removed = new Set()
    updateConfig({ lastSessionId: 'original' })
  })

  afterEach(async () => {
    await flushLastSessionWrites().catch(() => {})
    vi.restoreAllMocks()
    cleanupConfigHarness(harness.runDirectory)
  })

  function holdFirstSync() {
    const original = asyncFs.open.bind(asyncFs)
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    vi.spyOn(asyncFs, 'open').mockImplementationOnce(async (...args) => {
      const file = await original(...args)
      const sync = file.sync.bind(file)
      file.sync = async () => { entered(); await gate; await sync() }
      return file
    })
    return { release, started }
  }

  it('returns current prediction settings after an external edit even without a navigation flush', async () => {
    const original = await loadInstructionPredictionSettingsAsync()
    const document = JSON.parse(readFileSync(harness.settingsPath, 'utf8'))
    document.instructionPrediction = { ...document.instructionPrediction, enabled: !original.enabled }
    writeFileSync(harness.settingsPath, JSON.stringify(document))
    expect((await loadInstructionPredictionSettingsAsync()).enabled).toBe(!original.enabled)
  })

  it('validates a selected snapshot asynchronously without waiting for an unchanged navigation flush', async () => {
    const pause = holdFirstSync(), pending = saveLastSessionId('next')
    await pause.started
    configFilePersistenceTestHooks.resetConfigDocumentReadCount()
    let saved = false
    void pending.then(() => { saved = true })
    try {
      const snapshot = await loadConfigAsync(['lastSessionId', 'providers'])
      expect(saved).toBe(false)
      expect(snapshot.lastSessionId).toBe('original')
      expect(configFilePersistenceTestHooks.configDocumentReadCount()).toBe(0)
      snapshot.providers.callerOnly = { displayName: 'Caller' }
      expect((await loadConfigAsync(['providers'])).providers.callerOnly).toBeUndefined()
    } finally { pause.release(); await pending }
  })

  it('does not reuse a snapshot changed while asynchronous fingerprinting yields', async () => {
    const pause = holdFirstSync(), pending = saveLastSessionId('next')
    await pause.started
    const original = asyncFs.stat.bind(asyncFs)
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    vi.spyOn(asyncFs, 'stat').mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      entered(); await gate
      return result
    })
    const snapshot = loadConfigAsync(['newSessionPermissionMode'])
    await started
    updateConfig({ newSessionPermissionMode: 'approve_for_me' })
    release(); pause.release()
    await pending
    expect(await snapshot).toEqual({ newSessionPermissionMode: 'approve_for_me' })
  })

  it('reloads an external configuration edit instead of reusing the snapshot during navigation', async () => {
    const pause = holdFirstSync(), pending = saveLastSessionId('next')
    await pause.started
    const raw = JSON.parse(readFileSync(harness.settingsPath, 'utf8'))
    writeFileSync(harness.settingsPath, JSON.stringify({ ...raw, newSessionPermissionMode: 'approve_for_me' }))
    const snapshot = loadConfigAsync(['newSessionPermissionMode'])
    pause.release(); await pending
    expect(await snapshot).toEqual({ newSessionPermissionMode: 'approve_for_me' })
  })

  it('yields UI observations during a pending flush and reads the latest settings after it settles', async () => {
    expect(withConfigAfterPendingWrites(['lastSessionId'], config => config.lastSessionId)).toBe('original')
    const pause = holdFirstSync(), pending = saveLastSessionId('next')
    await pause.started
    let observed = false
    const snapshot = Promise.resolve(withConfigAfterPendingWrites(['lastSessionId', 'localePreference'], config => config)).then(value => { observed = true; return value })
    let fullObserved = false
    const fullSnapshot = loadConfigAfterPendingWrites().then(value => { fullObserved = true; return value })
    await new Promise(resolve => setImmediate(resolve))
    expect(observed).toBe(false)
    expect(fullObserved).toBe(false)
    updateConfig({ localePreference: 'en-US' })
    pause.release(); await pending
    expect(await snapshot).toEqual({ lastSessionId: 'next', localePreference: 'en-US' })
    const fullConfig = await fullSnapshot
    expect(fullConfig).toMatchObject({ lastSessionId: 'next', localePreference: 'en-US' })
    fullConfig.providers.callerOnly = { displayName: 'Caller' }
    expect(loadConfig().providers.callerOnly).toBeUndefined()
  })

  it('keeps the validated settings snapshot across pointer-only saves without rereading the documents', async () => {
    const before = loadConfig()
    await saveLastSessionId('next')
    configFilePersistenceTestHooks.resetConfigDocumentReadCount()
    expect(loadConfig()).toEqual({ ...before, lastSessionId: 'next' })
    expect(configFilePersistenceTestHooks.configDocumentReadCount()).toBe(0)
    const caller = loadConfig()
    caller.providers.mutated = { displayName: 'Caller only' }
    expect(loadConfig().providers).toEqual(before.providers)
  })

  it('reloads credentials changed during a pointer save instead of retaining an older hydrated snapshot', async () => {
    updateConfig({ providers: { deepseek: { apiKeys: [{ id: 'primary', name: 'Primary', apiKey: 'before' }], activeApiKeyId: 'primary' } } })
    expect(loadConfig().providers.deepseek?.apiKeys?.[0]?.apiKey).toBe('before')
    const pause = holdFirstSync(), pending = saveLastSessionId('next')
    await pause.started
    saveProviderApiKeySecrets('deepseek', { primary: 'after' })
    const selected = loadConfigAsync(['providers'])
    pause.release(); await pending
    expect((await selected).providers.deepseek?.apiKeys?.[0]?.apiKey).toBe('after')
    expect(loadConfig()).toMatchObject({ lastSessionId: 'next', providers: { deepseek: { apiKeys: [{ apiKey: 'after' }] } } })
  })

  it('does not replace a newer snapshot after publication yields for directory sync', async () => {
    const original = asyncFs.open.bind(asyncFs)
    let entered!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(asyncFs, 'open').mockImplementation(async (...args) => {
      if (args[0] === path.dirname(harness.settingsPath)) { entered(); await gate }
      return original(...args)
    })
    const pending = saveLastSessionId('next')
    await started
    expect(loadConfig().lastSessionId).toBe('next')
    updateConfig({ localePreference: 'en-US', lastSessionId: 'newer' })
    expect(loadConfig().lastSessionId).toBe('newer')
    release(); await pending
    expect(loadConfig()).toMatchObject({ lastSessionId: 'newer', localePreference: 'en-US' })
  })

  it('yields during disk flush, confirms in order, retains a valid backup and drains pending saves', async () => {
    const pause = holdFirstSync()
    const first = saveLastSessionId('first'), second = saveLastSessionId('second')
    await pause.started
    let drained = false
    const drain = flushLastSessionWrites().then(() => { drained = true })
    const third = saveLastSessionId('third')
    await new Promise(resolve => setImmediate(resolve))
    expect(drained).toBe(false)
    expect(loadConfig().lastSessionId).toBe('original')
    pause.release(); await Promise.all([first, second, third, drain])
    expect(loadConfig().lastSessionId).toBe('third')
    expect(JSON.parse(readFileSync(harness.backupPath, 'utf8')).lastSessionId).toBe('second')
    expect(readdirSync(harness.configDirectory).filter(file => file.endsWith('.tmp'))).toEqual([])
  })

  it('rebases a concurrent settings edit and preserves unrecognized fields', async () => {
    const raw = JSON.parse(readFileSync(harness.settingsPath, 'utf8'))
    writeFileSync(harness.settingsPath, JSON.stringify({ ...raw, future: { keep: 'unchanged' } }))
    const pause = holdFirstSync(), pending = saveLastSessionId('next')
    await pause.started
    updateConfig({ localePreference: 'en-US' })
    const concurrent = JSON.parse(readFileSync(harness.settingsPath, 'utf8'))
    pause.release(); await pending
    expect(JSON.parse(readFileSync(harness.settingsPath, 'utf8'))).toEqual({ ...concurrent, lastSessionId: 'next' })
    expect(JSON.parse(readFileSync(harness.backupPath, 'utf8'))).toEqual(concurrent)
  })

  it('handles reset, deletion, removal, disk failure, corruption, and secret-free persistence during navigation flush', async () => {
    // Does not resurrect a pointer cleared by a newer synchronous reset.
    let pause = holdFirstSync(), pending = saveLastSessionId('old-intent')
    await pause.started
    updateConfig({ lastSessionId: null })
    pause.release(); await pending
    expect(loadConfig().lastSessionId).toBeNull()

    // Does not publish a session deleted while its pointer was being saved.
    updateConfig({ lastSessionId: 'original' })
    pause = holdFirstSync(); pending = saveLastSessionId('deleted')
    await pause.started
    removed.add('deleted')
    pause.release(); await pending
    expect(loadConfig().lastSessionId).toBe('original')

    // Keeps provider credentials out of both settings files.
    const raw = JSON.parse(readFileSync(harness.settingsPath, 'utf8'))
    raw.providers = { custom: { activeApiKeyId: 'key', apiKeys: [{ id: 'key', name: 'local', enabled: true }] } }
    writeFileSync(harness.settingsPath, JSON.stringify(raw))
    await saveLastSessionId('next')
    for (const name of [harness.settingsPath, harness.backupPath]) {
      expect(JSON.parse(readFileSync(name, 'utf8')).providers).toEqual(raw.providers)
    }

    // Rejects disk failure without replacing settings and permits retry.
    const beforeFailure = readFileSync(harness.settingsPath, 'utf8')
    vi.spyOn(asyncFs, 'open').mockRejectedValueOnce(new Error('disk full'))
    await expect(saveLastSessionId('failed')).rejects.toThrow('config_store_write_failed')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe(beforeFailure)
    await saveLastSessionId('retry')
    expect(loadConfig().lastSessionId).toBe('retry')

    // Preserves a document corrupted during flush.
    pause = holdFirstSync(); pending = saveLastSessionId('after-corrupt')
    await pause.started
    writeFileSync(harness.settingsPath, '{damaged bytes')
    pause.release()
    await expect(pending).rejects.toThrow('config_store_corrupt')
    expect(readFileSync(harness.settingsPath, 'utf8')).toBe('{damaged bytes')

    // Does not recreate settings removed during a pending save even when the old pointer was null.
    rmSync(harness.settingsPath)
    rmSync(harness.backupPath, { force: true })
    updateConfig({ lastSessionId: null })
    pause = holdFirstSync(); pending = saveLastSessionId('after-remove')
    await pause.started
    rmSync(harness.settingsPath)
    pause.release(); await pending
    expect(existsSync(harness.settingsPath)).toBe(false)
  })
})
