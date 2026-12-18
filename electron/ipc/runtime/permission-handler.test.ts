// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IMAGE_TRANSFER_PERMISSIONS } from '@shared/permissions/toolApprovals'
import { PERMISSION_APPROVAL_SETTINGS_GET, PERMISSION_APPROVAL_SETTINGS_UPDATE, type PermissionApprovalSettingsResult } from '@shared/permissions/permissionApprovalSettings'
import {
  HBS_PERMISSION_PROFILE_CHANGE_CHANNEL,
  HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL,
  HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL,
  HBS_PERMISSION_PROFILE_GET_CHANNEL,
  HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL,
  type HbsDefaultPermissionProfileReadResult,
  type HbsPermissionProfileId,
  type HbsPermissionProfileKind,
  type HbsUserSelectablePermissionProfileId,
} from '@shared/permissions/permissionProfiles'
import { WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL, WINDOWS_COMMAND_ISOLATION_CHANNEL, type WindowsCommandIsolationState } from '@shared/permissions/windowsCommandIsolation'
import type { AppConfig } from '../../services/config/config-store'

type RegisteredHandler = (event: unknown, payload?: unknown) => unknown
type CatalogHostStateMock =
  | Readonly<{ status: 'ready'; snapshot: object; generation: number; customCatalogStatus: 'ready' }>
  | Readonly<{ status: 'unavailable'; generation: number; customCatalogStatus: 'unavailable'; unavailableReasonCode: string }>

const mocks = vi.hoisted(() => {
  const digest = (ch: string) => `sha256:${ch.repeat(64)}` as const
  const catalogA = Object.freeze({ marker: 'catalog-a', catalogDigest: digest('a') })
  const catalogB = Object.freeze({ marker: 'catalog-b', catalogDigest: digest('b') })
  const workspaceBindingA = Object.freeze({
    workspaceId: 'workspace-1', marker: 'workspace-binding-a', canonicalPath: 'D:\\workspace-a',
    roots: Object.freeze([Object.freeze({ workspaceId: 'workspace-1', canonicalPath: 'D:\\workspace-a' })]),
  })
  const workspaceBindingB = Object.freeze({
    workspaceId: 'workspace-2', marker: 'workspace-binding-b', canonicalPath: 'D:\\workspace-b',
    roots: Object.freeze([Object.freeze({ workspaceId: 'workspace-2', canonicalPath: 'D:\\workspace-b' })]),
  })
  const makeProfile = (profileId: string, kind: 'built-in' | 'custom', description: string, d: string, selectable: boolean) =>
    Object.freeze({ profileId, kind, description, profileDigest: digest(d), compilerVersion: 'compiler-v3', selectable, diagnostics: Object.freeze([]) })
  const profilesA = Object.freeze([
    makeProfile(':read-only', 'built-in', 'Main built-in read-only summary', '1', false),
    makeProfile(':workspace', 'built-in', 'Main built-in workspace summary', '2', true),
    makeProfile(':danger-full-access', 'built-in', 'Main built-in full-access summary', '3', true),
    makeProfile('team-safe', 'custom', 'Main compiled custom profile summary', '4', true),
  ])
  const profilesB = Object.freeze(profilesA.map((p) => Object.freeze({ ...p, profileDigest: p.profileId === 'team-safe' ? digest('5') : p.profileDigest })))
  const state = { catalogSnapshot: catalogA as object, generation: 11, workspaceBinding: workspaceBindingA as object }
  const knownSessions = new Set<string>()
  return {
    catalogA, catalogB, workspaceBindingA, workspaceBindingB, workspaceDigestA: digest('c'), workspaceDigestB: digest('d'),
    profilesA, profilesB, state, knownSessions,
    setup: { readState: vi.fn<() => WindowsCommandIsolationState | null>(() => null), subscribe: vi.fn(() => () => {}), start: vi.fn(() => ({ completion: Promise.resolve({ status: 'ready' }) })) },
    assertHostPinnedMainFrame: vi.fn(),
    loadConfig: vi.fn<(fields?: readonly (keyof AppConfig)[]) => Pick<AppConfig,
      'newSessionPermissionMode' | 'newSessionPermissionProfileId' | 'newSessionApprovalPolicy' | 'newSessionApprovalReviewer'
      | 'workspaces' | 'workspacePermissionDefaults' | 'permissionApprovalSettings' | 'fullAccessConfirmationGrant' | 'sandbox'
    >>(() => ({
      newSessionPermissionMode: 'request' as const,
      workspaces: [{ id: 'workspace-1', name: 'Workspace A', branch: 'main', path: 'D:\\workspace-a', sessionId: 'session-1' }],
    })),
    persistHbsNewSessionPermissionMode: vi.fn<(value: unknown) => { ok: boolean; modeId: 'request' | 'approve_for_me'; reasonCode?: 'hbs_new_session_permission_mode_persistence_failed' }>(() => ({ ok: true as const, modeId: 'request' as const })),
    updateConfig: vi.fn<(patch: Partial<AppConfig>) => void>(),
    getSessionById: vi.fn((sessionId: string) => knownSessions.has(sessionId) ? { id: sessionId, metadata: { preferredWorkspacePath: 'D:\\workspace-a' } } : null),
    resolveMainHbsWorkspaceBinding: vi.fn<(...args: unknown[]) => { status: 'ready'; binding: object } | { status: 'unavailable'; reasonCode: 'hbs_workspace_binding_not_registered' }>(() => ({ status: 'ready', binding: state.workspaceBinding })),
    digestMainHbsWorkspaceBinding: vi.fn((binding: unknown) => (binding === workspaceBindingB ? digest('d') : digest('c'))),
    getCatalogHostState: vi.fn<() => CatalogHostStateMock>(() => ({ status: 'ready' as const, snapshot: state.catalogSnapshot, generation: state.generation, customCatalogStatus: 'ready' as const })),
    describeProfiles: vi.fn((snapshot: unknown) => (snapshot === catalogB ? profilesB : profilesA)),
    resolveCustomProfile: vi.fn<(...args: unknown[]) => unknown>(),
    resolveSessionPermissionProfileSelection: vi.fn(),
    resolveDefaultPermissionProfileSelection: vi.fn(),
    prepareSessionPermissionProfileChange: vi.fn(),
    commitConfirmedSessionPermissionProfileChange: vi.fn(),
    issueHbsProfileSelectionConfirmation: vi.fn(),
    prepareWorkspaceRootSelection: vi.fn(),
    issueWorkspaceRootConfirmation: vi.fn(),
    commitWorkspaceRootSelection: vi.fn(),
  }
})

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock()
})

vi.mock('electron', () => electronHarness.electronMock)
vi.mock('../../services/tools/runtime-command/windows-command-sandbox-setup-service', () => ({ getWindowsCommandSandboxSetupService: () => mocks.setup }))
vi.mock('./host-pinned-app-trust', () => ({ assertHostPinnedMainFrame: mocks.assertHostPinnedMainFrame }))
vi.mock('../../services/config/config-store', () => ({
  loadConfig: mocks.loadConfig,
  loadConfigAfterPendingWrites: async (fields: readonly (keyof AppConfig)[]) => mocks.loadConfig(fields),
  withConfigAfterPendingWrites: (fields: readonly (keyof AppConfig)[], observe: (config: unknown) => unknown) => observe(mocks.loadConfig(fields)),
  persistHbsNewSessionPermissionMode: mocks.persistHbsNewSessionPermissionMode,
  updateConfig: mocks.updateConfig,
}))
vi.mock('../../services/persistence/database/app-database', () => ({ getSessionById: mocks.getSessionById }))
vi.mock('../../services/tools/permissions/main-workspace-binding', () => ({
  resolveMainHbsWorkspaceBinding: mocks.resolveMainHbsWorkspaceBinding,
  digestMainHbsWorkspaceBinding: mocks.digestMainHbsWorkspaceBinding,
}))
vi.mock('../../services/tools/permissions/session-workspace-root-selection', () => ({
  resolveMainWorkspaceConfigurationId: (binding: { workspaceId?: string } | undefined) => binding?.workspaceId,
  resolveMainHbsSessionWorkspaceBinding: vi.fn(() => mocks.state.workspaceBinding),
  prepareMainHbsSessionWorkspaceRootSelection: mocks.prepareWorkspaceRootSelection,
  issueMainHbsSessionWorkspaceRootSelectionConfirmation: mocks.issueWorkspaceRootConfirmation,
  commitConfirmedMainHbsSessionWorkspaceRootSelection: mocks.commitWorkspaceRootSelection,
}))
vi.mock('../../services/tools/permissions/trusted-permission-profile-catalog-host', () => ({ getHbsTrustedPermissionProfileCatalogHostState: mocks.getCatalogHostState }))
vi.mock('../../services/tools/permissions/trusted-permission-profile-catalog', () => ({
  describeHbsTrustedPermissionProfiles: mocks.describeProfiles,
  resolveHbsTrustedPermissionProfileForWorkspace: mocks.resolveCustomProfile,
}))
vi.mock('../../services/tools/permissions/session-permission-profile-state', () => ({
  resolveSessionPermissionProfileSelection: mocks.resolveSessionPermissionProfileSelection,
  resolveDefaultPermissionProfileSelection: mocks.resolveDefaultPermissionProfileSelection,
  prepareSessionPermissionProfileChange: mocks.prepareSessionPermissionProfileChange,
  commitConfirmedSessionPermissionProfileChange: mocks.commitConfirmedSessionPermissionProfileChange,
}))
vi.mock('../../services/tools/permissions/profile-selection-confirmation', () => ({
  issueHbsProfileSelectionConfirmation: mocks.issueHbsProfileSelectionConfirmation,
}))

import {
  registerHbsPermissionHandlers,
  type ConfirmHbsPermissionProfileChange,
  type HbsPermissionProfileConfirmationOutcome,
} from './permission-handler'

const hostPinnedAppLocation = { kind: 'development-origin' as const, origin: 'http://127.0.0.1:5173' }
const customProfileId = 'team-safe' as HbsUserSelectablePermissionProfileId

interface TestWindowHarness {
  readonly browserWindow: BrowserWindow
  readonly webContents: { readonly isDestroyed: ReturnType<typeof vi.fn>; readonly mainFrame: object }
  readonly initialMainFrame: object
  setMainFrame(value: object): void
}

function createWindowHarness(): TestWindowHarness {
  let currentMainFrame: object = Object.freeze({ kind: 'main-frame' })
  const initialMainFrame = currentMainFrame
  const webContents = { send: vi.fn(), isDestroyed: vi.fn(() => false), get mainFrame() { return currentMainFrame } }
  return {
    browserWindow: { isDestroyed: vi.fn(() => false), isVisible: vi.fn(() => true), webContents } as unknown as BrowserWindow,
    webContents,
    initialMainFrame,
    setMainFrame(value) { currentMainFrame = value },
  }
}

const createEvent = (harness: TestWindowHarness) => ({ sender: harness.webContents, senderFrame: harness.initialMainFrame })
const profileSummary = (profileId: string) => {
  const profile = mocks.profilesA.find((candidate) => candidate.profileId === profileId)
  if (!profile) throw new Error(`Missing test profile: ${profileId}`)
  return profile
}
const confirmationOutcome = (confirmed: boolean, rememberFullAccess = false): HbsPermissionProfileConfirmationOutcome =>
  Object.freeze({ confirmed, rememberFullAccess })
const handler = (channel: string): RegisteredHandler => {
  const registered = electronHarness.ipcHandlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
  return registered
}

function profileSelection(profileId: HbsPermissionProfileId = ':workspace', revision = 0) {
  const profile = profileSummary(profileId)
  return Object.freeze({
    schemaVersion: 1 as const,
    sessionId: 'session-1',
    profileId,
    profileKind: profile.kind as HbsPermissionProfileKind,
    profileDigest: profile.profileDigest,
    compilerVersion: profile.compilerVersion,
    ...(profile.kind === 'custom' ? { workspaceBindingDigest: mocks.workspaceDigestA } : {}),
    executionStatus: 'ready' as const,
    revision,
    ...(revision > 0 ? { selectedAt: '2026-08-11T00:00:00.000Z' } : {}),
    source: revision > 0 ? 'session-metadata' as const : 'default' as const,
  })
}

function preparedChange(
  currentProfileId: HbsPermissionProfileId,
  targetProfileId: HbsUserSelectablePermissionProfileId,
  revision = 0,
  targetApprovalReviewer: 'user' | 'reviewer' = 'user',
) {
  const target = profileSummary(targetProfileId)
  return Object.freeze({
    status: 'prepared' as const,
    selection: profileSelection(currentProfileId, revision),
    intent: Object.freeze({
      sessionId: 'session-1',
      sessionInstanceId: 'instance-1',
      currentProfileId,
      currentApprovalReviewer: 'user' as const,
      expectedRevision: revision,
      expectedSelectionDigest: `sha256:${'e'.repeat(64)}`,
      targetProfileId,
      targetApprovalReviewer,
      targetProfileKind: target.kind as HbsPermissionProfileKind,
      expectedCatalogDigest: mocks.catalogA.catalogDigest,
      targetProfileDigest: target.profileDigest,
      targetCompilerVersion: target.compilerVersion,
      ...(target.kind === 'custom' ? { targetWorkspaceBindingDigest: mocks.workspaceDigestA } : {}),
    }),
  })
}

function changePayload(profileId: HbsUserSelectablePermissionProfileId, expectedRevision = 0) {
  const target = profileSummary(profileId)
  return {
    sessionId: 'session-1',
    profileId,
    approvalReviewer: 'user' as const,
    expectedRevision,
    expectedCatalogDigest: mocks.catalogA.catalogDigest,
    expectedProfileDigest: target.profileDigest,
    ...(target.kind === 'custom' ? { expectedWorkspaceBindingDigest: mocks.workspaceDigestA } : {}),
  }
}

describe('Codex session permission profile IPC boundary', () => {
  let activeWindow: BrowserWindow | null
  let windowHarness: TestWindowHarness
  const windowGetter = vi.fn(() => activeWindow)
  const confirmProfileChange = vi.fn<ConfirmHbsPermissionProfileChange>()
  const confirmWorkspaceRootSelection = vi.fn(async () => true)

  function mutableDefaultConfiguration(patch: Partial<AppConfig> = {}) {
    const original = mocks.loadConfig()
    let current = { ...original, ...patch }
    mocks.loadConfig.mockImplementation(() => current)
    mocks.updateConfig.mockImplementation((updates) => { current = { ...current, ...updates } })
    mocks.resolveDefaultPermissionProfileSelection.mockImplementation((context: { defaultProfileId?: string; defaultApprovalPolicy?: string; defaultApprovalReviewer?: string; defaultModeId?: string }) => {
      const profileId = context.defaultProfileId ?? ':workspace'
      const approvalPolicy = context.defaultApprovalPolicy ?? 'on-request'
      const approvalReviewer = context.defaultModeId === 'approve_for_me' ? 'reviewer' : context.defaultApprovalReviewer ?? 'user'
      return {
        status: 'ready',
        selection: {
          schemaVersion: 1, profileId, approvalPolicy, approvalReviewer,
          modeId: profileId === ':danger-full-access' ? 'full_access' : approvalReviewer === 'reviewer' ? 'approve_for_me' : 'request',
          revision: 0, source: 'default',
        },
      }
    })
    return { current: () => current, restore: () => mocks.loadConfig.mockReturnValue(original) }
  }

  function defaultRead(workspaceId?: string) {
    const result = handler(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL)(createEvent(windowHarness), workspaceId ? { workspaceId } : {}) as HbsDefaultPermissionProfileReadResult
    if (!result.ok) throw new Error(result.reasonCode)
    return result
  }

  beforeEach(() => {
    electronHarness.resetIpcState()
    mocks.knownSessions.clear()
    vi.clearAllMocks()

    mocks.state.catalogSnapshot = mocks.catalogA
    mocks.state.generation = 11
    mocks.state.workspaceBinding = mocks.workspaceBindingA
    mocks.knownSessions.add('session-1')
    windowHarness = createWindowHarness()
    activeWindow = windowHarness.browserWindow
    windowGetter.mockImplementation(() => activeWindow)
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    mocks.persistHbsNewSessionPermissionMode.mockReturnValue({ ok: true, modeId: 'request' })
    mocks.resolveMainHbsWorkspaceBinding.mockImplementation(() => ({ status: 'ready', binding: mocks.state.workspaceBinding }))
    mocks.getCatalogHostState.mockImplementation(() => ({
      status: 'ready' as const, snapshot: mocks.state.catalogSnapshot, generation: mocks.state.generation, customCatalogStatus: 'ready' as const,
    }))
    mocks.describeProfiles.mockImplementation((snapshot: unknown) => (snapshot === mocks.catalogB ? mocks.profilesB : mocks.profilesA))
    mocks.resolveCustomProfile.mockReturnValue({
      status: 'ready',
      profile: {
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [
              { path: { type: 'path', path: 'D:\\read-only' }, access: 'read' },
              { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
              { path: { type: 'path', path: 'D:\\shared-write' }, access: 'write' },
              { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
            ],
          },
          network: 'restricted',
        },
        workspaceRoots: ['D:\\workspace-a'],
      },
    })
    mocks.resolveSessionPermissionProfileSelection.mockReturnValue({ status: 'ready', selection: profileSelection() })
    mocks.resolveDefaultPermissionProfileSelection.mockReturnValue({
      status: 'ready',
      selection: { schemaVersion: 1, profileId: ':workspace', approvalPolicy: 'on-request', approvalReviewer: 'user', modeId: 'request', revision: 0, source: 'default' },
    })
    mocks.prepareSessionPermissionProfileChange.mockReturnValue({ status: 'unavailable', reasonCode: 'hbs_permission_session_not_found' })
    mocks.issueHbsProfileSelectionConfirmation.mockReturnValue(Object.freeze({ kind: 'issued-confirmation' }))
    mocks.commitConfirmedSessionPermissionProfileChange.mockReturnValue({ status: 'updated', selection: profileSelection(':danger-full-access', 1) })
    confirmProfileChange.mockResolvedValue(confirmationOutcome(true))
    mocks.prepareWorkspaceRootSelection.mockReturnValue({
      status: 'ready',
      intent: Object.freeze({ binding: mocks.workspaceBindingA, bindingDigest: mocks.workspaceDigestA }),
    })
    mocks.issueWorkspaceRootConfirmation.mockReturnValue(Object.freeze({ kind: 'workspace-root-confirmation' }))
    mocks.commitWorkspaceRootSelection.mockReturnValue(mocks.workspaceBindingA)

    registerHbsPermissionHandlers(windowGetter, hostPinnedAppLocation, confirmProfileChange, confirmWorkspaceRootSelection)
  })

  it('never accepts renderer-authored media grants or unscoped revocation', () => {
    const event = createEvent(windowHarness)
    for (const input of [{ action: 'allow', sessionId: 's' }, { action: 'revoke', sessionId: 's' },
      { action: 'list', sessionId: 's', binding: 'forged' }, { action: 'list', sessionId: '' }]) {
      expect(() => handler(IMAGE_TRANSFER_PERMISSIONS)(event, input)).toThrow('invalid_image_permission_request')
    }
  })

  it('saves reviewer model approval controls, handles conflicts/write failures, and rejects retired or forged fields', () => {
    const config = mutableDefaultConfiguration()
    try {
      const event = createEvent(windowHarness)
      const read = handler(PERMISSION_APPROVAL_SETTINGS_GET)(event, { workspaceId: 'workspace-1' }) as PermissionApprovalSettingsResult
      if (!read.ok) throw new Error(read.reason)
      const reviewerModel = { providerId: 'openai', modelId: 'gpt-5' }
      const input = { workspaceId: 'workspace-1', expectedWorkspacePath: read.workspacePath, expectedRevision: read.revision, patch: { reviewerModel, autoApproveWorkspaceWrites: false } }
      expect(handler(PERMISSION_APPROVAL_SETTINGS_UPDATE)(event, input)).toMatchObject({ ok: true, settings: { reviewerModel, autoApproveWorkspaceWrites: true } })
      expect(handler(PERMISSION_APPROVAL_SETTINGS_UPDATE)(event, input)).toMatchObject({ ok: false, reason: 'changed' })
      const latest = handler(PERMISSION_APPROVAL_SETTINGS_GET)(event, { workspaceId: 'workspace-1' }) as Extract<PermissionApprovalSettingsResult, { ok: true }>
      mocks.updateConfig.mockImplementationOnce(() => { throw new Error('disk failed') })
      expect(handler(PERMISSION_APPROVAL_SETTINGS_UPDATE)(event, { ...input, expectedRevision: latest.revision, patch: { reviewerModel: null } })).toEqual({ ok: false, reason: 'save_failed' })
      expect(handler(PERMISSION_APPROVAL_SETTINGS_GET)(event, {})).toMatchObject({ ok: true, settings: { reviewerModel: null, autoApproveWorkspaceWrites: true } })
      expect(handler(PERMISSION_APPROVAL_SETTINGS_GET)(event, { workspaceId: 'unknown' })).toMatchObject({ ok: false, reason: 'invalid_scope' })
      expect(handler(PERMISSION_APPROVAL_SETTINGS_UPDATE)(event, { ...input, patch: { grantFullAccess: true } })).toMatchObject({ ok: false, reason: 'invalid_settings' })
      expect(handler(PERMISSION_APPROVAL_SETTINGS_UPDATE)(event, { ...input, patch: { commandExecution: ['ask'] } })).toMatchObject({ ok: false, reason: 'invalid_settings' })
    } finally { config.restore() }
  })

  it('reads Windows command isolation options without auto-preparing and excludes disabled full-access profiles', async () => {
    expect(await handler(WINDOWS_COMMAND_ISOLATION_CHANNEL)(createEvent(windowHarness), {})).toMatchObject({ applicable: true, state: null })
    await expect(handler(WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL)(createEvent(windowHarness), { scope: {}, action: 'check' })).resolves.toEqual({ applicable: false, state: null })
    expect(mocks.setup.start).not.toHaveBeenCalled()

    const original = mocks.loadConfig.getMockImplementation()!
    const config: Partial<AppConfig> = {
      ...mocks.loadConfig(),
      newSessionPermissionProfileId: ':workspace',
      newSessionApprovalPolicy: 'on-request',
      newSessionApprovalReviewer: 'reviewer',
      sandbox: { windowsSandbox: 'unelevated', sandboxPrivateDesktop: false },
    }
    mocks.loadConfig.mockImplementation((fields?: readonly (keyof AppConfig)[]) => (fields ? Object.fromEntries(fields.map(key => [key, config[key]])) : config) as never)
    try {
      expect(await handler(WINDOWS_COMMAND_ISOLATION_CHANNEL)(createEvent(windowHarness), { sessionId: 'session-1' }))
        .toMatchObject({ applicable: true, implementation: 'unelevated', privateDesktop: false })
      expect(mocks.resolveSessionPermissionProfileSelection.mock.calls.at(-1)?.[1])
        .toMatchObject({ defaultProfileId: ':workspace', defaultApprovalPolicy: 'on-request', defaultApprovalReviewer: 'reviewer' })
      config.sandbox = { windowsSandbox: 'elevated', sandboxPrivateDesktop: true }
      config.newSessionApprovalReviewer = 'user'
      expect(await handler(WINDOWS_COMMAND_ISOLATION_CHANNEL)(createEvent(windowHarness), { sessionId: 'session-1' }))
        .toMatchObject({ applicable: true, implementation: 'elevated', privateDesktop: true })
      expect(mocks.resolveSessionPermissionProfileSelection.mock.calls.at(-1)?.[1]).toMatchObject({ defaultApprovalReviewer: 'user' })
    } finally { mocks.loadConfig.mockImplementation(original) }

    mocks.resolveCustomProfile.mockReturnValue({ status: 'ready', profile: { permissionProfile: { type: 'disabled' }, workspaceRoots: [] } })
    expect(await handler(WINDOWS_COMMAND_ISOLATION_CHANNEL)(createEvent(windowHarness), {})).toEqual({ applicable: false, state: null })
    await expect(handler(WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL)(createEvent(windowHarness), { scope: {}, action: 'retry' })).resolves.toEqual({ applicable: false, state: null })
    expect(mocks.setup.start).not.toHaveBeenCalled()
  })

  it('commits ordered workspace root selection only after Main native confirmation and fails closed on cancellation', async () => {
    await expect(handler(HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL)(
      createEvent(windowHarness),
      { sessionId: 'session-1', workspaceRootIds: ['workspace-2', 'workspace-1'] },
    )).resolves.toEqual({
      ok: true,
      workspaceBindingDigest: mocks.workspaceDigestA,
      workspaceRootCount: 1,
      effectiveFrom: 'next-admitted-turn',
      currentTurnUnchanged: true,
    })
    expect(mocks.prepareWorkspaceRootSelection).toHaveBeenCalledWith({
      sessionId: 'session-1',
      rootSelectorTokens: ['workspace-2', 'workspace-1'],
      registeredWorkspaces: expect.any(Array),
    })
    expect(confirmWorkspaceRootSelection).toHaveBeenCalledWith({
      parentWindow: windowHarness.browserWindow,
      roots: [{ workspaceId: 'workspace-1', canonicalPath: 'D:\\workspace-a' }],
    })
    expect(mocks.issueWorkspaceRootConfirmation).toHaveBeenCalledOnce()
    expect(mocks.commitWorkspaceRootSelection).toHaveBeenCalledOnce()

    vi.clearAllMocks()
    confirmWorkspaceRootSelection.mockResolvedValueOnce(false)
    await expect(handler(HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL)(
      createEvent(windowHarness),
      { sessionId: 'session-1', workspaceRootIds: ['workspace-1'] },
    )).resolves.toEqual({ ok: false, reasonCode: 'hbs_workspace_root_selection_confirmation_cancelled' })
    expect(mocks.issueWorkspaceRootConfirmation).not.toHaveBeenCalled()
    expect(mocks.commitWorkspaceRootSelection).not.toHaveBeenCalled()
  })

  it('switches built-in reviewer and Full Access directly without extra prompts and warns when only default persistence fails', async () => {
    const reviewerSelection = Object.freeze({ ...profileSelection(':workspace', 1), approvalReviewer: 'reviewer' as const, modeId: 'approve_for_me' as const })
    mocks.prepareSessionPermissionProfileChange.mockReturnValue(preparedChange(':workspace', ':workspace', 0, 'reviewer'))
    mocks.commitConfirmedSessionPermissionProfileChange.mockReturnValue({ status: 'updated', selection: reviewerSelection })

    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(
      createEvent(windowHarness),
      { ...changePayload(':workspace'), approvalReviewer: 'reviewer' },
    )).resolves.toMatchObject({ ok: true, outcome: 'updated', selection: reviewerSelection })
    expect(confirmProfileChange).not.toHaveBeenCalled()
    expect(mocks.persistHbsNewSessionPermissionMode).toHaveBeenCalledWith('approve_for_me', { profileId: ':workspace', approvalPolicy: 'on-request' })

    mocks.persistHbsNewSessionPermissionMode.mockReturnValueOnce({ ok: false, modeId: 'approve_for_me', reasonCode: 'hbs_new_session_permission_mode_persistence_failed' })
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(
      createEvent(windowHarness),
      { ...changePayload(':workspace'), approvalReviewer: 'reviewer' },
    )).resolves.toEqual({
      ok: true,
      outcome: 'updated_default_persistence_failed',
      warningCode: 'hbs_permission_new_session_default_persistence_failed',
      selection: reviewerSelection,
      effectiveFrom: 'next-admitted-turn',
      currentTurnUnchanged: true,
    })

    const fullAccessSelection = profileSelection(':danger-full-access', 1)
    mocks.prepareSessionPermissionProfileChange.mockReturnValue(preparedChange(':workspace', ':danger-full-access'))
    mocks.commitConfirmedSessionPermissionProfileChange.mockReturnValue({ status: 'updated', selection: fullAccessSelection })
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), changePayload(':danger-full-access')))
      .resolves.toMatchObject({ ok: true, outcome: 'updated' })
    expect(confirmProfileChange).not.toHaveBeenCalled()
    expect(mocks.persistHbsNewSessionPermissionMode).toHaveBeenLastCalledWith('full_access', { profileId: ':danger-full-access', approvalPolicy: 'never' })
  })

  it.each([
    HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL,
    IMAGE_TRANSFER_PERMISSIONS,
    PERMISSION_APPROVAL_SETTINGS_GET,
    PERMISSION_APPROVAL_SETTINGS_UPDATE,
    HBS_PERMISSION_PROFILE_GET_CHANNEL,
    HBS_PERMISSION_PROFILE_CHANGE_CHANNEL,
  ])('checks Host-pinned Main frame before reading %s payload fields', async (channel) => {
    const payloadRead = vi.fn()
    const rawPayload = new Proxy({}, {
      ownKeys() { payloadRead(); return [] },
      getOwnPropertyDescriptor() { payloadRead(); return undefined },
      get() { payloadRead(); return undefined },
    })
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('runtime_privileged_ipc_sender_untrusted') })

    const invoke = () => handler(channel)({ sender: 'untrusted-renderer' }, rawPayload)
    if (channel === HBS_PERMISSION_PROFILE_CHANGE_CHANNEL) {
      await expect(invoke()).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    } else {
      expect(invoke).toThrow('runtime_privileged_ipc_sender_untrusted')
    }
    expect(payloadRead).not.toHaveBeenCalled()
    expect(mocks.getSessionById).not.toHaveBeenCalled()
    expect(mocks.prepareSessionPermissionProfileChange).not.toHaveBeenCalled()
  })

  it('validates draft default selectors, resolves Main workspace defaults, and fails closed on unavailable state', () => {
    for (const payload of [undefined, null, [], { workspaceId: 1 }, { workspaceId: '' }, { workspaceId: '   ' }, { workspaceId: 'workspace\0invalid' }, { workspaceId: 'workspace-1', profileId: ':danger-full-access' }, { workspacePath: 'D:\\workspace-a' }]) {
      expect(handler(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL)({}, payload)).toEqual({
        ok: false, reasonCode: 'hbs_workspace_binding_selector_invalid',
      })
    }
    expect(mocks.resolveDefaultPermissionProfileSelection).not.toHaveBeenCalled()

    mocks.loadConfig.mockReturnValueOnce({
      newSessionPermissionMode: 'request',
      newSessionPermissionProfileId: ':danger-full-access',
      newSessionApprovalPolicy: 'never',
      newSessionApprovalReviewer: 'user',
    })
    const selection = { schemaVersion: 1, profileId: ':danger-full-access', approvalPolicy: 'never', approvalReviewer: 'user', modeId: 'full_access', revision: 0, source: 'default' }
    mocks.resolveDefaultPermissionProfileSelection.mockReturnValueOnce({ status: 'ready', selection })
    const preview = handler(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL)({}, {})
    expect(preview).toMatchObject({ ok: true, selection })
    expect(preview).not.toHaveProperty('catalogSnapshot')
    expect(preview).not.toHaveProperty('workspaceBinding')
    expect(mocks.getSessionById).not.toHaveBeenCalled()

    expect(handler(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL)({}, { workspaceId: ' workspace-1 ' }))
      .toMatchObject({ ok: true, workspaceBindingDigest: mocks.workspaceDigestA })
    expect(mocks.resolveMainHbsWorkspaceBinding).toHaveBeenCalledExactlyOnceWith({
      sessionId: expect.any(String),
      selectors: [],
      rootSelectorTokens: ['workspace-1'],
      registeredWorkspaces: mocks.loadConfig().workspaces,
    })

    mocks.resolveMainHbsWorkspaceBinding.mockReturnValueOnce({ status: 'unavailable', reasonCode: 'hbs_workspace_binding_not_registered' })
    expect(handler(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL)({}, { workspaceId: 'missing-workspace' }))
      .toEqual({ ok: false, reasonCode: 'hbs_workspace_binding_not_registered' })

    mocks.resolveDefaultPermissionProfileSelection.mockReturnValueOnce({ status: 'unavailable', reasonCode: 'hbs_permission_session_profile_invalid' })
    expect(handler(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL)({}, {}))
      .toEqual({ ok: false, reasonCode: 'hbs_permission_session_profile_invalid' })
  })

  it('rejects non-exact GET selectors, fails closed when catalog is unavailable, and projects atomic summaries', async () => {
    for (const payload of [undefined, null, [], {}, { sessionId: 1 }, { sessionId: 'session-1', catalogSnapshot: mocks.catalogB }, { sessionId: 'session-1', profiles: mocks.profilesB }]) {
      expect(handler(HBS_PERMISSION_PROFILE_GET_CHANNEL)({}, payload)).toEqual({ ok: false, reasonCode: 'hbs_permission_session_id_invalid' })
    }
    expect(mocks.resolveSessionPermissionProfileSelection).not.toHaveBeenCalled()

    const projected = handler(HBS_PERMISSION_PROFILE_GET_CHANNEL)({}, { sessionId: ' session-1 ' }) as { ok: true; profiles: readonly Record<string, unknown>[] }
    expect(projected).toEqual({
      ok: true,
      selection: profileSelection(),
      catalogDigest: mocks.catalogA.catalogDigest,
      catalogGeneration: 11,
      profiles: mocks.profilesA,
      workspaceBindingDigest: mocks.workspaceDigestA,
    })
    expect(JSON.stringify(projected)).not.toContain('default_permissions')
    expect(JSON.stringify(projected)).not.toContain('file_system')
    const custom = projected.profiles.find((p) => p.profileId === 'team-safe')
    expect(Object.keys(custom ?? {}).sort()).toEqual(['compilerVersion', 'description', 'diagnostics', 'kind', 'profileDigest', 'profileId', 'selectable'])

    mocks.resolveCustomProfile.mockReturnValue({ status: 'unavailable', details: ['custom_profile_workspace_resolution_failed'] })
    const unresolvable = handler(HBS_PERMISSION_PROFILE_GET_CHANNEL)({}, { sessionId: 'session-1' }) as { ok: true; profiles: readonly Record<string, unknown>[] }
    expect(unresolvable.profiles.find((p) => p.profileId === 'team-safe')).toMatchObject({
      profileId: 'team-safe', kind: 'custom', selectable: false, diagnostics: ['custom_profile_workspace_resolution_failed'],
    })

    mocks.getCatalogHostState.mockReturnValue({
      status: 'unavailable', generation: 12, customCatalogStatus: 'unavailable', unavailableReasonCode: 'hbs_permission_profile_catalog_json_invalid',
    })
    expect(handler(HBS_PERMISSION_PROFILE_GET_CHANNEL)({}, { sessionId: 'session-1' })).toEqual({ ok: false, reasonCode: 'hbs_permission_profile_catalog_unavailable' })
    expect(handler(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL)({}, {})).toEqual({ ok: false, reasonCode: 'hbs_permission_profile_catalog_unavailable' })
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), changePayload(':workspace')))
      .resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_catalog_unavailable' })
    expect(confirmProfileChange).not.toHaveBeenCalled()
  })

  it('rejects malformed or internal-only CHANGE payloads and enforces workspace/catalog digests', async () => {
    for (const [omit, extra] of [
      ['expectedCatalogDigest', {}],
      ['expectedProfileDigest', {}],
      [undefined, { catalogSnapshot: mocks.catalogB }],
      [undefined, { profile: { type: 'disabled' } }],
      [undefined, { targetDescription: 'Renderer text' }],
      [undefined, { confirmation: { approved: true } }],
    ] as const) {
      const payload: Record<string, unknown> = { ...changePayload(':danger-full-access'), ...extra }
      if (omit) delete payload[omit]
      await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), payload)).resolves.toMatchObject({ ok: false })
    }
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), {
      ...changePayload(':workspace'), profileId: ':read-only', expectedProfileDigest: profileSummary(':read-only').profileDigest,
    })).resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_not_user_selectable' })
    expect(mocks.prepareSessionPermissionProfileChange).not.toHaveBeenCalled()

    const unchanged = profileSelection(':danger-full-access', 7)
    mocks.prepareSessionPermissionProfileChange.mockReturnValueOnce({ status: 'unchanged', selection: unchanged })
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), changePayload(':danger-full-access', 7)))
      .resolves.toMatchObject({ ok: true, outcome: 'unchanged', selection: unchanged })
    expect(confirmProfileChange).not.toHaveBeenCalled()

    mocks.prepareSessionPermissionProfileChange.mockReturnValueOnce({ status: 'unavailable', reasonCode: 'hbs_permission_profile_workspace_changed' })
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), changePayload(customProfileId)))
      .resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_workspace_changed' })
  })

  it('commits custom profile changes only after native confirmation, rechecks Host frame, and blocks concurrent or stale commits', async () => {
    const preparation = preparedChange(':workspace', customProfileId, 0, 'reviewer')
    const nextSelection = Object.freeze({ ...profileSelection(customProfileId, 1), approvalReviewer: 'reviewer' as const })
    const issued = Object.freeze({ kind: 'custom-confirmation' })
    mocks.prepareSessionPermissionProfileChange.mockReturnValue(preparation)
    mocks.issueHbsProfileSelectionConfirmation.mockReturnValue(issued)
    mocks.commitConfirmedSessionPermissionProfileChange.mockReturnValue({ status: 'updated', selection: nextSelection })

    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(
      createEvent(windowHarness),
      { ...changePayload(customProfileId), approvalReviewer: 'reviewer' },
    )).resolves.toMatchObject({ ok: true, outcome: 'updated', selection: nextSelection })
    expect(confirmProfileChange).toHaveBeenCalledWith(expect.objectContaining({
      parentWindow: windowHarness.browserWindow,
      currentProfileId: ':workspace',
      targetProfileId: customProfileId,
      targetApprovalReviewer: 'reviewer',
      targetProfileKind: 'custom',
      targetDescription: 'Main compiled custom profile summary',
      targetScopeSummary: expect.any(String),
    }))
    expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledTimes(2)
    expect(mocks.issueHbsProfileSelectionConfirmation).toHaveBeenCalledWith({
      intent: preparation.intent,
      parentWindow: windowHarness.browserWindow,
      webContents: windowHarness.webContents,
      mainFrame: windowHarness.initialMainFrame,
      approvalSource: 'interactive',
    })

    // Full Access grant does NOT bypass custom profile confirmation
    const config = mutableDefaultConfiguration({ fullAccessConfirmationGrant: { scope: 'local-codex-environment', grantedAt: '2026-09-10T00:00:00.000Z' } })
    try {
      vi.clearAllMocks()
      mocks.prepareSessionPermissionProfileChange.mockReturnValue(preparedChange(':workspace', customProfileId))
      confirmProfileChange.mockResolvedValueOnce(confirmationOutcome(false))
      await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), changePayload(customProfileId)))
        .resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_confirmation_cancelled' })
      expect(mocks.issueHbsProfileSelectionConfirmation).not.toHaveBeenCalled()
      expect(mocks.commitConfirmedSessionPermissionProfileChange).not.toHaveBeenCalled()
    } finally { config.restore() }

    // Catalog drift between preparation and commit
    mocks.prepareSessionPermissionProfileChange.mockImplementationOnce(() => {
      mocks.state.catalogSnapshot = mocks.catalogB
      mocks.state.generation = 12
      return preparedChange(':workspace', ':danger-full-access')
    })
    mocks.commitConfirmedSessionPermissionProfileChange.mockImplementationOnce((_c: unknown, ctx: { catalogSnapshot?: unknown }) => ({
      status: 'unavailable',
      reasonCode: ctx.catalogSnapshot === mocks.catalogB ? 'hbs_permission_profile_definition_changed' : 'unexpected',
    }))
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), changePayload(':danger-full-access')))
      .resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_definition_changed' })
    mocks.state.catalogSnapshot = mocks.catalogA
    mocks.state.generation = 11

    // Workspace binding drift between preparation and commit
    mocks.prepareSessionPermissionProfileChange.mockImplementationOnce(() => {
      mocks.state.workspaceBinding = mocks.workspaceBindingB
      return preparedChange(':workspace', customProfileId)
    })
    mocks.commitConfirmedSessionPermissionProfileChange.mockImplementationOnce((_c: unknown, ctx: { workspaceBinding?: unknown }) => ({
      status: 'unavailable',
      reasonCode: ctx.workspaceBinding === mocks.workspaceBindingB ? 'hbs_permission_profile_workspace_changed' : 'unexpected',
    }))
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(createEvent(windowHarness), changePayload(customProfileId)))
      .resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_workspace_changed' })
    mocks.state.workspaceBinding = mocks.workspaceBindingA

    // Concurrent confirmation lock + abort when Main frame navigates
    mocks.prepareSessionPermissionProfileChange.mockReturnValue(preparedChange(':workspace', customProfileId))
    mocks.commitConfirmedSessionPermissionProfileChange.mockReturnValue({ status: 'updated', selection: nextSelection })
    let resolveFirst!: (outcome: HbsPermissionProfileConfirmationOutcome) => void
    confirmProfileChange.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
    const event = createEvent(windowHarness)
    const first = handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(event, changePayload(customProfileId))
    await expect(handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(event, changePayload(customProfileId)))
      .resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_confirmation_in_progress' })
    resolveFirst(confirmationOutcome(true))
    await expect(first).resolves.toMatchObject({ ok: true, outcome: 'updated' })

    vi.clearAllMocks()
    let resolveAborted!: (outcome: HbsPermissionProfileConfirmationOutcome) => void
    confirmProfileChange.mockImplementationOnce(() => new Promise((resolve) => { resolveAborted = resolve }))
    const pending = handler(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL)(event, changePayload(customProfileId))
    windowHarness.setMainFrame(Object.freeze({ kind: 'replacement-frame' }))
    resolveAborted(confirmationOutcome(true))
    await expect(pending).resolves.toEqual({ ok: false, reasonCode: 'hbs_permission_profile_confirmation_aborted' })
    expect(mocks.issueHbsProfileSelectionConfirmation).not.toHaveBeenCalled()
    expect(mocks.commitConfirmedSessionPermissionProfileChange).not.toHaveBeenCalled()
  })

  it('saves workspace and global defaults with future-field retention and rollback on persistence failure', async () => {
    const config = mutableDefaultConfiguration({ workspacePermissionDefaults: { 'workspace-1': { futureField: { retain: true } } } })
    try {
      const preview = defaultRead('workspace-1')
      const result = await handler(HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL)(createEvent(windowHarness), {
        workspaceId: 'workspace-1', modeId: 'approve_for_me',
        expectedDefaultsDigest: preview.defaultsDigest, expectedCatalogDigest: preview.catalogDigest,
        expectedProfileDigest: profileSummary(':workspace').profileDigest, expectedWorkspacePath: preview.workspacePath,
      })
      expect(result).toMatchObject({ ok: true, overridden: true, selection: { modeId: 'approve_for_me' } })
      expect(config.current().newSessionPermissionMode).toBe('request')
      expect(config.current().workspacePermissionDefaults?.['workspace-1']).toMatchObject({ newSessionPermissionMode: 'approve_for_me', futureField: { retain: true } })

      const saved = defaultRead('workspace-1')
      const reset = await handler(HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL)(createEvent(windowHarness), {
        workspaceId: 'workspace-1', modeId: null,
        expectedDefaultsDigest: saved.defaultsDigest, expectedCatalogDigest: saved.catalogDigest, expectedWorkspacePath: saved.workspacePath,
      })
      expect(reset).toMatchObject({ ok: true, overridden: false, selection: { modeId: 'request' } })
      expect(config.current().workspacePermissionDefaults?.['workspace-1']).toEqual({ futureField: { retain: true } })
    } finally { config.restore() }

    for (const workspaceId of [undefined, 'workspace-1'] as const) {
      const scopeConfig = mutableDefaultConfiguration()
      const choose = async (modeId: 'request' | 'full_access') => {
        const preview = defaultRead(workspaceId)
        return handler(HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL)(createEvent(windowHarness), {
          ...(workspaceId ? { workspaceId, expectedWorkspacePath: preview.workspacePath } : {}),
          modeId,
          expectedDefaultsDigest: preview.defaultsDigest,
          expectedCatalogDigest: preview.catalogDigest,
          expectedProfileDigest: profileSummary(modeId === 'full_access' ? ':danger-full-access' : ':workspace').profileDigest,
        })
      }
      try {
        await expect(choose('full_access')).resolves.toMatchObject({ ok: true, selection: { modeId: 'full_access' } })
        expect(confirmProfileChange).not.toHaveBeenCalled()
        if (!workspaceId) {
          expect(scopeConfig.current()).toMatchObject({
            newSessionPermissionMode: 'full_access',
            newSessionPermissionProfileId: ':danger-full-access',
            newSessionApprovalPolicy: 'never',
          })
        }
        await expect(choose('request')).resolves.toMatchObject({ ok: true, selection: { modeId: 'request' } })
        mocks.updateConfig.mockImplementationOnce(() => { throw new Error('disk full') })
        await expect(choose('full_access')).resolves.toMatchObject({ ok: false, reasonCode: 'hbs_permission_profile_persistence_failed' })
        expect(defaultRead(workspaceId).selection.modeId).toBe('request')
      } finally { scopeConfig.restore() }
    }
  })
})
