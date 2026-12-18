// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { APPROVAL_REVIEW_READ_CHANNEL } from '@shared/permissions/approvalReview'
import { WINDOWS_COMMAND_ISOLATION_CHANNEL, WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL, WINDOWS_COMMAND_ISOLATION_CHANGED_CHANNEL, type WindowsCommandIsolationReadResult } from '@shared/permissions/windowsCommandIsolation'
import { getWindowsCommandSandboxSetupService } from '../../services/tools/runtime-command/windows-command-sandbox-setup-service'
import { readActiveApprovalReviews } from '../../services/tools/permissions/approval-review-display'
import { readSessionApprovalReviews } from '../../services/persistence/database/hbs-harness-core-session-history-read'
import path from 'node:path'
import { PERMISSION_APPROVAL_SETTINGS_GET, PERMISSION_APPROVAL_SETTINGS_UPDATE } from '@shared/permissions/permissionApprovalSettings'
import { readPermissionApprovalSettings, updatePermissionApprovalSettings } from '../../services/config/permission-approval-settings'

import {
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'

import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  HBS_PERMISSION_PROFILE_CHANGE_CHANNEL,
  HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL,
  HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL,
  HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL,
  HBS_PERMISSION_PROFILE_GET_CHANNEL,
  HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL,
  normalizeHbsCustomPermissionProfileId,
  type HbsPermissionProfileId,
  type HbsApprovalReviewer,
  type HbsPermissionProfileKind,
  type HbsPermissionProfileSummary,
  type HbsDefaultPermissionProfileReadResult,
  type HbsSessionPermissionProfileChangeFailureCode,
  type HbsSessionPermissionProfileChangeResult,
  type HbsSessionPermissionProfileReadFailureCode,
  type HbsSessionPermissionProfileReadResult,
  type HbsUserSelectablePermissionProfileId,
  type GetHbsSessionPermissionProfileInput,
  type GetHbsDefaultPermissionProfileInput,
  type SetHbsDefaultPermissionProfileResult,
  type RequestHbsSessionPermissionProfileChangeInput,
  type RequestHbsSessionWorkspaceRootSelectionChangeInput,
  type HbsSessionWorkspaceRootSelectionChangeResult,
} from '@shared/permissions/permissionProfiles'
import {
  HBS_FULL_ACCESS_CONFIRMATION_GRANT_GET_CHANNEL,
  HBS_FULL_ACCESS_CONFIRMATION_GRANT_REVOKE_CHANNEL,
  HBS_FULL_ACCESS_CONFIRMATION_GRANT_SCOPE,
  type HbsFullAccessConfirmationGrantReadResult,
  type HbsPermissionApprovalSource,
} from '@shared/permissions/permissionConfirmation'
import {
  loadConfig,
  loadConfigAfterPendingWrites,
  withConfigAfterPendingWrites,
  persistHbsNewSessionPermissionMode,
  updateConfig,
} from '../../services/config/config-store'
import { digestScopedPermissionDefaults, hasScopedPermissionDefaults, permissionModeDefaults, resolveScopedPermissionDefaults, SCOPED_PERMISSION_DEFAULT_KEYS } from '../../services/config/scoped-permission-defaults'
import { getDb, getSessionById, getSessionSecurityInstanceId } from '../../services/persistence/database/app-database'
import { IMAGE_TRANSFER_PERMISSIONS } from '@shared/permissions/toolApprovals'
import { imageJournal } from '../../services/tools/image-generation/image-journal'
import { PROTECTED_WORKSPACE_METADATA_NAMES } from '../../services/sandbox/permission-profile'
import {
  digestMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
  type HbsMainWorkspaceBinding,
} from '../../services/tools/permissions/main-workspace-binding'
import {
  commitConfirmedMainHbsSessionWorkspaceRootSelection,
  issueMainHbsSessionWorkspaceRootSelectionConfirmation,
  prepareMainHbsSessionWorkspaceRootSelection,
  resolveMainHbsSessionWorkspaceBinding,
  resolveMainWorkspaceConfigurationId,
} from '../../services/tools/permissions/session-workspace-root-selection'
import {
  commitConfirmedSessionPermissionProfileChange,
  prepareSessionPermissionProfileChange,
  resolveDefaultPermissionProfileSelection,
  resolveSessionPermissionProfileSelection,
} from '../../services/tools/permissions/session-permission-profile-state'
import { issueHbsProfileSelectionConfirmation } from '../../services/tools/permissions/profile-selection-confirmation'
import { getHbsTrustedPermissionProfileCatalogHostState } from '../../services/tools/permissions/trusted-permission-profile-catalog-host'
import {
  describeHbsTrustedPermissionProfiles,
  resolveHbsTrustedPermissionProfileForWorkspace,
  type HbsTrustedResolvedPermissionProfile,
} from '../../services/tools/permissions/trusted-permission-profile-catalog'
import {
  assertHostPinnedMainFrame,
  isHostPinnedAppUrl,
  type HostPinnedAppLocation,
} from './host-pinned-app-trust'

const SHA256 = /^sha256:[a-f0-9]{64}$/
const NATIVE_PROFILE_SCOPE_MAX_UTF16_UNITS = 64 * 1024
const windowsWithPendingProfileConfirmation = new WeakSet<BrowserWindow>()
const windowsWithPendingWorkspaceRootConfirmation = new WeakSet<BrowserWindow>()

export interface HbsPermissionProfileConfirmationPrompt {
  readonly parentWindow: BrowserWindow
  readonly currentProfileId: HbsPermissionProfileId
  readonly targetProfileId: HbsUserSelectablePermissionProfileId
  readonly targetApprovalReviewer: HbsApprovalReviewer
  readonly targetProfileKind: HbsPermissionProfileKind
  readonly targetDescription?: string
  readonly targetScopeSummary?: string
}

/**
 * 交互确认的结果。rememberFullAccess 只在完全访问提示上可能为真，表示用户在
 * 可信授权窗口里主动建立免确认授权；取消、关闭或提示不带复选框时恒为 false。
 */
export interface HbsPermissionProfileConfirmationOutcome {
  readonly confirmed: boolean
  readonly rememberFullAccess: boolean
}

export type ConfirmHbsPermissionProfileChange = (
  prompt: Readonly<HbsPermissionProfileConfirmationPrompt>,
) => Promise<HbsPermissionProfileConfirmationOutcome>

export interface HbsWorkspaceRootSelectionConfirmationPrompt {
  readonly parentWindow: BrowserWindow
  readonly roots: readonly Readonly<{
    workspaceId: string
    canonicalPath: string
  }>[]
}

export type ConfirmHbsWorkspaceRootSelectionChange = (
  prompt: Readonly<HbsWorkspaceRootSelectionConfirmationPrompt>,
) => Promise<boolean>

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  const sortedExpected = [...expected].sort()
  return keys.length === sortedExpected.length
    && keys.every((key, index) => key === sortedExpected[index])
}

function readUnavailable(
  reasonCode: HbsSessionPermissionProfileReadFailureCode,
): HbsSessionPermissionProfileReadResult {
  return Object.freeze({ ok: false, reasonCode })
}

function changeUnavailable(
  reasonCode: HbsSessionPermissionProfileChangeFailureCode,
): HbsSessionPermissionProfileChangeResult {
  return Object.freeze({ ok: false, reasonCode })
}

function projectReadResolution(
  resolution: ReturnType<typeof resolveSessionPermissionProfileSelection>,
  view: Readonly<{
    catalogDigest: `sha256:${string}`
    catalogGeneration: number
    profiles: readonly Readonly<HbsPermissionProfileSummary>[]
    workspaceBindingDigest?: `sha256:${string}`
  }>,
): HbsSessionPermissionProfileReadResult {
  return resolution.status === 'ready'
    ? Object.freeze({
        ok: true,
        selection: resolution.selection,
        catalogDigest: view.catalogDigest,
        catalogGeneration: view.catalogGeneration,
        profiles: view.profiles,
        ...(view.workspaceBindingDigest
          ? { workspaceBindingDigest: view.workspaceBindingDigest }
          : {}),
      })
    : readUnavailable(resolution.reasonCode)
}

function projectSuccessfulChange(
  outcome: 'unchanged' | 'updated' | 'updated_default_persistence_failed',
  selection: Extract<
    ReturnType<typeof resolveSessionPermissionProfileSelection>,
    { status: 'ready' }
  >['selection'],
): HbsSessionPermissionProfileChangeResult {
  if (outcome === 'updated_default_persistence_failed') {
    return Object.freeze({
      ok: true,
      outcome,
      warningCode: 'hbs_permission_new_session_default_persistence_failed',
      selection,
      effectiveFrom: 'next-admitted-turn',
      currentTurnUnchanged: true,
    })
  }
  return Object.freeze({
    ok: true,
    outcome,
    selection,
    effectiveFrom: 'next-admitted-turn',
    currentTurnUnchanged: true,
  })
}

function describeMainOwnedProfileScope(
  profile: Readonly<HbsTrustedResolvedPermissionProfile>,
): string | undefined {
  if (profile.permissionProfile.type === 'disabled') return 'Unrestricted host access'
  if (profile.permissionProfile.type === 'external') {
    return `Externally enforced sandbox\nNetwork: ${profile.permissionProfile.network}`
  }
  if (profile.permissionProfile.file_system.type === 'unrestricted') {
    return `Managed sandbox with unrestricted filesystem access\nNetwork: ${profile.permissionProfile.network}`
  }

  const filesystemRules: string[] = []
  const protectedMetadataNames = new Set<string>()
  for (const entry of profile.permissionProfile.file_system.entries) {
    if (
      entry.access === 'read'
      && entry.missing_path_behavior === 'skip'
      && entry.path.type === 'special'
      && entry.path.value.kind === 'project_roots'
      && entry.path.value.subpath
      && (PROTECTED_WORKSPACE_METADATA_NAMES as readonly string[])
        .includes(entry.path.value.subpath.toLowerCase())
    ) protectedMetadataNames.add(entry.path.value.subpath.toLowerCase())
    const targets: string[] = []
    if (entry.path.type === 'path') {
      targets.push(entry.path.path)
    } else if (entry.path.type === 'glob_pattern') {
      targets.push(`glob:${entry.path.pattern}`)
    } else if (entry.path.value.kind === 'project_roots') {
      const special = entry.path.value
      for (const workspaceRoot of profile.workspaceRoots) {
        targets.push(special.subpath
          ? path.resolve(workspaceRoot, special.subpath)
          : workspaceRoot)
      }
    } else {
      const special = entry.path.value
      if (special.kind === 'tmpdir') targets.push('system temporary directory')
      else if (special.kind === 'slash_tmp') targets.push('/tmp')
      else if (special.kind === 'root') targets.push('filesystem root')
      else if (special.kind === 'minimal') targets.push('minimal runtime paths')
      else {
        targets.push(special.subpath
          ? path.resolve(special.path, special.subpath)
          : special.path)
      }
    }
    const suffix = entry.missing_path_behavior === 'skip' ? ' (skip if missing)' : ''
    for (const target of targets) {
      filesystemRules.push(`- ${entry.access}: ${JSON.stringify(target)}${suffix}`)
    }
  }

  const summary = [
    'Managed restricted sandbox',
    `Network: ${profile.permissionProfile.network}`,
    'Filesystem rules (longest path specificity wins; at equal specificity deny > write > read):',
    ...(filesystemRules.length > 0 ? filesystemRules : ['- none']),
    ...(protectedMetadataNames.size > 0
      ? [`Profile metadata skip/read rules: ${[...protectedMetadataNames].sort().join(', ')}.`]
      : []),
  ].join('\n')
  return summary.length <= NATIVE_PROFILE_SCOPE_MAX_UTF16_UNITS ? summary : undefined
}

function readGetInput(value: unknown): GetHbsSessionPermissionProfileInput | null {
  if (!isRecord(value) || !hasExactKeys(value, ['sessionId'])) return null
  return typeof value.sessionId === 'string'
    ? Object.freeze({ sessionId: value.sessionId })
    : null
}

function readDefaultGetInput(value: unknown): GetHbsDefaultPermissionProfileInput | null {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'workspaceId')) return null
  if (value.workspaceId === undefined) return Object.freeze({})
  if (typeof value.workspaceId !== 'string' || !value.workspaceId.trim()
    || value.workspaceId.includes('\0')) return null
  return Object.freeze({ workspaceId: value.workspaceId.trim() })
}

function readChangeInput(
  value: unknown,
): RequestHbsSessionPermissionProfileChangeInput | null {
  if (
    !isRecord(value)
    || !['sessionId', 'profileId', 'approvalReviewer', 'expectedRevision',
      'expectedCatalogDigest', 'expectedProfileDigest'].every((key) => (
      Object.prototype.hasOwnProperty.call(value, key)
    ))
    || Object.keys(value).some((key) => ![
      'sessionId', 'profileId', 'approvalPolicy', 'approvalReviewer', 'expectedRevision',
      'expectedCatalogDigest', 'expectedProfileDigest', 'expectedWorkspaceBindingDigest',
    ].includes(key))
    || typeof value.sessionId !== 'string'
    || typeof value.profileId !== 'string'
    || (value.approvalReviewer !== 'user' && value.approvalReviewer !== 'reviewer')
    || (value.approvalPolicy !== undefined
      && value.approvalPolicy !== 'untrusted'
      && value.approvalPolicy !== 'on-request'
      && value.approvalPolicy !== 'never')
    || !Number.isSafeInteger(value.expectedRevision)
    || Number(value.expectedRevision) < 0
    || typeof value.expectedCatalogDigest !== 'string'
    || !SHA256.test(value.expectedCatalogDigest)
    || typeof value.expectedProfileDigest !== 'string'
    || !SHA256.test(value.expectedProfileDigest)
    || (value.expectedWorkspaceBindingDigest !== undefined
      && (typeof value.expectedWorkspaceBindingDigest !== 'string'
        || !SHA256.test(value.expectedWorkspaceBindingDigest)))
  ) return null
  const profileId = value.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
    || value.profileId === ':workspace'
    ? value.profileId as HbsUserSelectablePermissionProfileId
    : normalizeHbsCustomPermissionProfileId(value.profileId)
  if (!profileId) return null
  const approvalReviewer = value.approvalReviewer as HbsApprovalReviewer
  const customProfile = normalizeHbsCustomPermissionProfileId(profileId) !== null
  if (
    (customProfile && value.expectedWorkspaceBindingDigest === undefined)
    || (!customProfile && value.expectedWorkspaceBindingDigest !== undefined)
  ) return null
  return Object.freeze({
    sessionId: value.sessionId,
    profileId,
    ...(value.approvalPolicy === undefined
      ? {}
      : { approvalPolicy: value.approvalPolicy as 'untrusted' | 'on-request' | 'never' }),
    approvalReviewer,
    expectedRevision: Number(value.expectedRevision),
    expectedCatalogDigest: value.expectedCatalogDigest as `sha256:${string}`,
    expectedProfileDigest: value.expectedProfileDigest as `sha256:${string}`,
    ...(value.expectedWorkspaceBindingDigest === undefined
      ? {}
      : { expectedWorkspaceBindingDigest: value.expectedWorkspaceBindingDigest as `sha256:${string}` }),
  })
}

function readWorkspaceRootSelectionInput(
  value: unknown,
): RequestHbsSessionWorkspaceRootSelectionChangeInput | null {
  if (!isRecord(value)
    || !hasExactKeys(value, ['sessionId', 'workspaceRootIds'])
    || typeof value.sessionId !== 'string'
    || !Array.isArray(value.workspaceRootIds)
    || value.workspaceRootIds.length === 0
    || value.workspaceRootIds.some((entry) => (
      typeof entry !== 'string' || !entry.trim() || entry.includes('\0')
    ))) return null
  return Object.freeze({
    sessionId: value.sessionId,
    workspaceRootIds: Object.freeze([...value.workspaceRootIds] as string[]),
  })
}

const PERMISSION_VIEW_CONFIG_FIELDS = [...SCOPED_PERMISSION_DEFAULT_KEYS,
  'workspacePermissionDefaults', 'workspaces', 'workspaceCollections', 'sandbox'] as const

function resolveSessionWorkspaceBinding(
  sessionId: string,
  config = loadConfig(['workspaces', 'workspaceCollections']),
): Readonly<HbsMainWorkspaceBinding> | undefined {
  const session = getSessionById(sessionId)
  if (!session) return undefined
  return resolveMainHbsSessionWorkspaceBinding({
    sessionId,
    allowSessionDirectory: session.metadata?.preferredExecEnvironment !== 'remote',
    preferProvisionedSessionWorktree: session.metadata?.preferredUseWorktree === true
      && session.metadata?.preferredExecEnvironment !== 'remote',
    legacyRootSelectorToken: session.metadata?.preferredWorkspaceId,
    workspaceCollectionId: session.metadata?.preferredWorkspaceCollectionId,
    workspaceCollections: config.workspaceCollections,
    legacyPathSelectors: [
      session.metadata?.preferredWorkspacePath,
      session.metadata?.preferredProjectPath,
    ],
    registeredWorkspaces: config.workspaces ?? [],
  })
}

function resolvePermissionCatalogView(
  workspaceBinding?: Readonly<HbsMainWorkspaceBinding>,
  config = loadConfig(PERMISSION_VIEW_CONFIG_FIELDS),
) {
  const host = getHbsTrustedPermissionProfileCatalogHostState()
  if (host.status !== 'ready') {
    return Object.freeze({
      status: 'unavailable' as const,
      reasonCode: host.unavailableReasonCode,
    })
  }
  const defaults = resolveScopedPermissionDefaults(config, resolveMainWorkspaceConfigurationId(workspaceBinding))
  const defaultModeId = defaults.newSessionPermissionMode
  const defaultProfileId = defaults.newSessionPermissionProfileId
  const defaultApprovalPolicy = defaults.newSessionApprovalPolicy
  const defaultApprovalReviewer = defaults.newSessionApprovalReviewer
  const workspaceBindingDigest = workspaceBinding
    ? digestMainHbsWorkspaceBinding(workspaceBinding)
    : undefined
  const profiles = describeHbsTrustedPermissionProfiles(host.snapshot).map((profile) => {
    if (!workspaceBinding) {
      return profile.kind === 'built-in'
        ? profile
        : Object.freeze({
            ...profile,
            selectable: false,
            diagnostics: Object.freeze([
              ...profile.diagnostics,
              'hbs_workspace_binding_not_registered',
            ]),
          })
    }
    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(host.snapshot, {
      profileId: profile.profileId,
      policyCwd: workspaceBinding.canonicalPath,
      workspaceRoots: workspaceBinding.roots.map((root) => root.canonicalPath),
    })
    return resolved.status === 'ready'
      ? profile
      : Object.freeze({
          ...profile,
          selectable: false,
          diagnostics: Object.freeze([...profile.diagnostics, ...resolved.details]),
        })
  })
  return Object.freeze({
    status: 'ready' as const,
    catalogSnapshot: host.snapshot,
    catalogDigest: host.snapshot.catalogDigest,
    catalogGeneration: host.generation,
    profiles: Object.freeze(profiles),
    defaultModeId,
    defaultProfileId,
    defaultApprovalPolicy,
    defaultApprovalReviewer,
    ...(workspaceBindingDigest
      ? { workspaceBindingDigest }
      : {}),
    ...(workspaceBinding ? { workspaceBinding } : {}),
  })
}

function resolveSessionCatalogView(sessionId: string, config = loadConfig(PERMISSION_VIEW_CONFIG_FIELDS)) {
  return resolvePermissionCatalogView(resolveSessionWorkspaceBinding(sessionId, config), config)
}

async function isolationUiOptions(input: unknown) {
  if (process.platform !== 'win32' || !isRecord(input) || Object.keys(input).some(key => key !== 'sessionId' && key !== 'workspaceId')
    || (input.sessionId !== undefined && (typeof input.sessionId !== 'string' || !input.sessionId))
    || (input.workspaceId !== undefined && (typeof input.workspaceId !== 'string' || !input.workspaceId))) return undefined
  const config = await loadConfigAfterPendingWrites(PERMISSION_VIEW_CONFIG_FIELDS)
  const binding = typeof input.workspaceId === 'string' ? resolveMainHbsWorkspaceBinding({ sessionId: randomUUID(), selectors: [], rootSelectorTokens: [input.workspaceId], registeredWorkspaces: config.workspaces ?? [] }) : undefined
  if (binding?.status === 'unavailable') return undefined
  if (input.sessionId && !getSessionById(input.sessionId as string)) return undefined
  const view = typeof input.sessionId === 'string' ? resolveSessionCatalogView(input.sessionId, config) : resolvePermissionCatalogView(binding?.binding, config)
  if (view.status !== 'ready') return undefined
  const resolution = typeof input.sessionId === 'string' ? resolveSessionPermissionProfileSelection(input.sessionId, view) : resolveDefaultPermissionProfileSelection(view)
  if (resolution.status !== 'ready') return undefined
  if (!view.workspaceBinding && resolution.selection.profileKind === 'custom') return undefined
  const profile = resolveHbsTrustedPermissionProfileForWorkspace(view.catalogSnapshot, {
    profileId: resolution.selection.profileId,
    policyCwd: view.workspaceBinding?.canonicalPath ?? path.parse(process.cwd()).root,
    ...(view.workspaceBinding ? { workspaceRoots: view.workspaceBinding.roots.map(root => root.canonicalPath) } : {}),
    selectionSource: resolution.selection.profileSelectionSource,
  })
  if (profile.status !== 'ready' || profile.profile.permissionProfile.type !== 'managed') return undefined
  return { implementation: config.sandbox?.windowsSandbox ?? 'unelevated' as const, privateDesktop: config.sandbox?.sandboxPrivateDesktop ?? true }
}

function isUsableConfirmationWindow(window: BrowserWindow | null): window is BrowserWindow {
  return Boolean(
    window
    && !window.isDestroyed()
    && window.isVisible()
    && window.webContents
    && !window.webContents.isDestroyed(),
  )
}

/**
 * Renderer requests are selectors only. Authority-expanding changes are
 * confirmed by a fixed Main-owned native prompt and committed through a
 * one-shot exact-object capability. The active/queued chat entry already holds
 * its own selection snapshot, so the result applies only to a subsequently
 * admitted turn.
 */
export function registerHbsPermissionHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
  confirmProfileChange: ConfirmHbsPermissionProfileChange,
  confirmWorkspaceRootSelection?: ConfirmHbsWorkspaceRootSelectionChange,
): void {
  ipcMain.handle(IMAGE_TRANSFER_PERMISSIONS, (event, raw: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!isRecord(raw) || typeof raw.sessionId !== 'string' || !raw.sessionId.trim()
      || (raw.action !== 'list' && raw.action !== 'revoke')
      || !hasExactKeys(raw, raw.action === 'list' ? ['sessionId', 'action'] : ['sessionId', 'action', 'id'])
      || (raw.action === 'revoke' && (typeof raw.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(raw.id)))) {
      throw new Error('invalid_image_permission_request')
    }
    const instance = getSessionSecurityInstanceId(raw.sessionId)
    if (!instance) throw new Error('image_transfer_session_unavailable')
    const journal = imageJournal(getDb(), raw.sessionId, instance)
    if (raw.action === 'revoke' && typeof raw.id === 'string') journal.revoke(raw.id)
    return journal.permissions()
  })
  ipcMain.handle(PERMISSION_APPROVAL_SETTINGS_GET, (event, raw: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const scope = readDefaultGetInput(raw)
    return scope ? readPermissionApprovalSettings(scope.workspaceId) : { ok: false, reason: 'invalid_scope' }
  })
  ipcMain.handle(PERMISSION_APPROVAL_SETTINGS_UPDATE, (event, raw: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const result = updatePermissionApprovalSettings(raw)
    if (result.ok) {
      try { windowGetter()?.webContents.send(HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL, { workspaceId: (raw as { workspaceId?: string }).workspaceId }) }
      catch { /* Saving succeeded; a closed view must not turn that into a false save failure. */ }
    }
    return result
  })
  const setup = getWindowsCommandSandboxSetupService()
  setup.subscribe(state => {
    const window = windowGetter()
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed() && isHostPinnedAppUrl(window.webContents.getURL(), hostPinnedAppLocation)) window.webContents.send(WINDOWS_COMMAND_ISOLATION_CHANGED_CHANNEL, state)
  })
  ipcMain.handle(WINDOWS_COMMAND_ISOLATION_CHANNEL, async (event, input: unknown): Promise<WindowsCommandIsolationReadResult> => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const options = await isolationUiOptions(input)
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return options ? { applicable: true, ...options, state: setup.readState(options) } : { applicable: false, state: null }
  })
  ipcMain.handle(WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL, async (event, input: unknown): Promise<WindowsCommandIsolationReadResult> => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!isRecord(input) || Object.keys(input).some(key => key !== 'scope' && key !== 'action') || input.action !== 'retry') return { applicable: false, state: null }
    const options = await isolationUiOptions(input.scope)
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!options) return { applicable: false, state: null }
    const current = setup.readState(options)
    if (current?.canRetry === false) return { applicable: true, ...options, state: current }
    await setup.start(options).completion
    return { applicable: true, ...options, state: setup.readState(options) }
  })
  ipcMain.handle(APPROVAL_REVIEW_READ_CHANNEL, (event, input: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.sessionId !== 'string') return []
    return [...readSessionApprovalReviews(input.sessionId), ...readActiveApprovalReviews(input.sessionId)]
  })
  // 读取与撤销免确认授权。撤销只恢复确认要求，不改变任何会话当前的权限档位。
  ipcMain.handle(HBS_FULL_ACCESS_CONFIRMATION_GRANT_GET_CHANNEL, (
    event: IpcMainInvokeEvent,
  ): HbsFullAccessConfirmationGrantReadResult => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const grant = loadConfig().fullAccessConfirmationGrant
    return grant ? Object.freeze({ granted: true, grant }) : Object.freeze({ granted: false })
  })

  ipcMain.handle(HBS_FULL_ACCESS_CONFIRMATION_GRANT_REVOKE_CHANNEL, (
    event: IpcMainInvokeEvent,
  ): HbsFullAccessConfirmationGrantReadResult => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    updateConfig({ fullAccessConfirmationGrant: undefined })
    return Object.freeze({ granted: false })
  })

  ipcMain.handle(HBS_PERMISSION_PROFILE_DEFAULT_GET_CHANNEL, (
    event,
    rawInput: unknown,
  ): HbsDefaultPermissionProfileReadResult | Promise<HbsDefaultPermissionProfileReadResult> => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const input = readDefaultGetInput(rawInput)
    if (!input) return Object.freeze({
      ok: false,
      reasonCode: 'hbs_workspace_binding_selector_invalid',
    })
    return withConfigAfterPendingWrites(PERMISSION_VIEW_CONFIG_FIELDS, config => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      // A fresh, non-persisted scope prevents an existing session's workspace
      // registration from becoming draft authority. No binding leaves Main.
      const bindingResolution = input.workspaceId === undefined
        ? undefined
        : resolveMainHbsWorkspaceBinding({
            sessionId: randomUUID(),
            selectors: [],
            rootSelectorTokens: [input.workspaceId],
            registeredWorkspaces: config.workspaces ?? [],
          })
      if (bindingResolution?.status === 'unavailable') return Object.freeze({
        ok: false,
        reasonCode: bindingResolution.reasonCode,
    })
    const view = resolvePermissionCatalogView(bindingResolution?.binding, config)
    if (view.status !== 'ready') {
      return readUnavailable('hbs_permission_profile_catalog_unavailable')
    }
    const resolution = resolveDefaultPermissionProfileSelection(view)
    return resolution.status === 'ready'
      ? Object.freeze({
          ok: true,
          selection: resolution.selection,
          catalogDigest: view.catalogDigest,
          catalogGeneration: view.catalogGeneration,
          profiles: view.profiles,
          defaultsDigest: digestScopedPermissionDefaults(config, input.workspaceId),
          ...(bindingResolution?.status === 'ready' ? { workspacePath: bindingResolution.binding.canonicalPath, overridden: hasScopedPermissionDefaults(config, input.workspaceId) } : {}),
          ...(view.workspaceBindingDigest
            ? { workspaceBindingDigest: view.workspaceBindingDigest }
            : {}),
        })
      : Object.freeze({ ok: false, reasonCode: resolution.reasonCode })
    })
  })

  ipcMain.handle(HBS_PERMISSION_PROFILE_DEFAULT_SET_CHANNEL, async (event: IpcMainInvokeEvent, rawInput: unknown): Promise<SetHbsDefaultPermissionProfileResult> => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    if (!isRecord(rawInput) || (rawInput.modeId !== null && rawInput.modeId !== 'request' && rawInput.modeId !== 'approve_for_me' && rawInput.modeId !== 'full_access') || typeof rawInput.expectedDefaultsDigest !== 'string' || !SHA256.test(rawInput.expectedDefaultsDigest) || typeof rawInput.expectedCatalogDigest !== 'string' || !SHA256.test(rawInput.expectedCatalogDigest)) return { ok: false, reasonCode: 'hbs_permission_profile_not_user_selectable' }
    const scope = readDefaultGetInput({ ...(rawInput.workspaceId === undefined ? {} : { workspaceId: rawInput.workspaceId }) })
    if (!scope || (rawInput.modeId === null && !scope.workspaceId)) return { ok: false, reasonCode: 'hbs_workspace_binding_selector_invalid' }
    const config = loadConfig()
    if (digestScopedPermissionDefaults(config, scope.workspaceId) !== rawInput.expectedDefaultsDigest) return { ok: false, reasonCode: 'hbs_permission_defaults_changed' }
    const scopeSessionId = randomUUID()
    const bind = (current = loadConfig()) => scope.workspaceId ? resolveMainHbsWorkspaceBinding({ sessionId: scopeSessionId, selectors: [], rootSelectorTokens: [scope.workspaceId], registeredWorkspaces: current.workspaces ?? [] }) : undefined
    const binding = bind(config)
    if (binding?.status === 'unavailable') return { ok: false, reasonCode: binding.reasonCode }
    if (binding && rawInput.expectedWorkspacePath !== binding.binding.canonicalPath) return { ok: false, reasonCode: 'hbs_permission_profile_workspace_changed' }
    const view = resolvePermissionCatalogView(binding?.binding, config)
    if (view.status !== 'ready' || view.catalogDigest !== rawInput.expectedCatalogDigest) return { ok: false, reasonCode: 'hbs_permission_profile_definition_changed' }
    const defaults = rawInput.modeId === null ? resolveScopedPermissionDefaults(config) : permissionModeDefaults(rawInput.modeId)
    const proposedView = resolvePermissionCatalogView(binding?.binding, { ...config, ...defaults, workspacePermissionDefaults: undefined })
    if (proposedView.status !== 'ready') return { ok: false, reasonCode: 'hbs_permission_profile_catalog_unavailable' }
    const proposedSelection = resolveDefaultPermissionProfileSelection(proposedView)
    if (proposedSelection.status !== 'ready') return { ok: false, reasonCode: proposedSelection.reasonCode }
    const targetId = proposedSelection.selection.profileId
    if (rawInput.modeId !== null && (targetId !== defaults.newSessionPermissionProfileId || proposedSelection.selection.approvalPolicy !== defaults.newSessionApprovalPolicy || proposedSelection.selection.approvalReviewer !== defaults.newSessionApprovalReviewer)) return { ok: false, reasonCode: 'hbs_permission_profile_backend_unsupported' }
    const target = view.profiles.find((profile) => profile.profileId === targetId)
    if (!target || !target.selectable || targetId === ':read-only' || (rawInput.modeId !== null && target.profileDigest !== rawInput.expectedProfileDigest)) return { ok: false, reasonCode: 'hbs_permission_profile_not_user_selectable' }
    const parentWindow = windowGetter()
    if (!isUsableConfirmationWindow(parentWindow)) return { ok: false, reasonCode: 'hbs_permission_profile_confirmation_unavailable' }
    if (windowsWithPendingProfileConfirmation.has(parentWindow)) return { ok: false, reasonCode: 'hbs_permission_profile_confirmation_in_progress' }
    const contents = parentWindow.webContents; const frame = event.senderFrame
    windowsWithPendingProfileConfirmation.add(parentWindow)
    try {
      if (target.kind === 'custom') {
        const current = resolveDefaultPermissionProfileSelection(view)
        const compiledScope = binding ? resolveHbsTrustedPermissionProfileForWorkspace(view.catalogSnapshot, { profileId: targetId, policyCwd: binding.binding.canonicalPath, workspaceRoots: binding.binding.roots.map((root) => root.canonicalPath) }) : undefined
        if (compiledScope?.status !== 'ready') return { ok: false, reasonCode: 'hbs_permission_profile_backend_unsupported' }
        const description = describeMainOwnedProfileScope(compiledScope.profile)
        let outcome: HbsPermissionProfileConfirmationOutcome
        try {
          outcome = await confirmProfileChange({ parentWindow, currentProfileId: current.status === 'ready' ? current.selection.profileId : HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE, targetProfileId: targetId, targetApprovalReviewer: defaults.newSessionApprovalReviewer ?? 'user', targetProfileKind: target.kind, targetDescription: target.description, targetScopeSummary: `${scope.workspaceId ? `工作区 ${binding?.binding.canonicalPath ?? scope.workspaceId}` : '全局'}的默认设置。继承此设置的会话将在后续回合使用该档位。${description ? `\n${description}` : ''}` })
        } catch { return { ok: false, reasonCode: 'hbs_permission_profile_confirmation_unavailable' } }
        if (!outcome.confirmed) return { ok: false, reasonCode: 'hbs_permission_profile_confirmation_cancelled' }
      }
      if (windowGetter() !== parentWindow || !isUsableConfirmationWindow(parentWindow) || parentWindow.webContents !== contents || event.senderFrame !== frame || contents.mainFrame !== frame || !frame) return { ok: false, reasonCode: 'hbs_permission_profile_confirmation_aborted' }
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      const freshConfig = loadConfig(); const freshBinding = bind(freshConfig)
      if (freshBinding?.status === 'unavailable' || (binding && digestMainHbsWorkspaceBinding(binding.binding) !== digestMainHbsWorkspaceBinding(freshBinding?.binding))) return { ok: false, reasonCode: 'hbs_permission_profile_workspace_changed' }
      const freshView = resolvePermissionCatalogView(freshBinding?.binding, freshConfig)
      if (freshView.status !== 'ready' || freshView.catalogDigest !== view.catalogDigest || freshView.profiles.find((profile) => profile.profileId === targetId)?.profileDigest !== target.profileDigest) return { ok: false, reasonCode: 'hbs_permission_profile_definition_changed' }
      if (digestScopedPermissionDefaults(freshConfig, scope.workspaceId) !== rawInput.expectedDefaultsDigest) return { ok: false, reasonCode: 'hbs_permission_defaults_changed' }
      if (scope.workspaceId) {
        const overrides = { ...freshConfig.workspacePermissionDefaults }
        if (rawInput.modeId === null) {
          const retained = { ...overrides[scope.workspaceId] }
          for (const key of SCOPED_PERMISSION_DEFAULT_KEYS) delete retained[key]
          if (Object.keys(retained).length) Object.defineProperty(overrides, scope.workspaceId, { value: retained, enumerable: true, writable: true, configurable: true })
          else delete overrides[scope.workspaceId]
        }
        else Object.defineProperty(overrides, scope.workspaceId, { value: { ...overrides[scope.workspaceId], ...defaults }, enumerable: true, writable: true, configurable: true })
        updateConfig({ workspacePermissionDefaults: overrides })
      } else updateConfig({ ...defaults })
      const saved = loadConfig(); const savedView = resolvePermissionCatalogView(freshBinding?.binding, saved)
      if (savedView.status !== 'ready') return { ok: false, reasonCode: 'hbs_permission_profile_catalog_unavailable' }
      const selection = resolveDefaultPermissionProfileSelection(savedView)
      if (selection.status !== 'ready') return { ok: false, reasonCode: selection.reasonCode }
      parentWindow.webContents.send(HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL, scope)
      return { ok: true, selection: selection.selection, catalogDigest: savedView.catalogDigest, catalogGeneration: savedView.catalogGeneration, profiles: savedView.profiles, defaultsDigest: digestScopedPermissionDefaults(saved, scope.workspaceId), ...(freshBinding?.status === 'ready' ? { workspacePath: freshBinding.binding.canonicalPath, overridden: hasScopedPermissionDefaults(saved, scope.workspaceId) } : {}) }
    } catch { return { ok: false, reasonCode: 'hbs_permission_profile_persistence_failed' } }
    finally { windowsWithPendingProfileConfirmation.delete(parentWindow) }
  })

  ipcMain.handle(HBS_PERMISSION_PROFILE_GET_CHANNEL, (event, rawInput: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const input = readGetInput(rawInput)
    if (!input) return readUnavailable('hbs_permission_session_id_invalid')
    const sessionId = input.sessionId.trim()
    if (!sessionId || !getSessionById(sessionId)) {
      return readUnavailable('hbs_permission_session_not_found')
    }
    return withConfigAfterPendingWrites(PERMISSION_VIEW_CONFIG_FIELDS, config => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      if (!getSessionById(sessionId)) return readUnavailable('hbs_permission_session_not_found')
      const view = resolveSessionCatalogView(sessionId, config)
      if (view.status !== 'ready') {
        return readUnavailable('hbs_permission_profile_catalog_unavailable')
      }
      return projectReadResolution(resolveSessionPermissionProfileSelection(sessionId, {
        catalogSnapshot: view.catalogSnapshot,
        ...(view.workspaceBinding ? { workspaceBinding: view.workspaceBinding } : {}),
        defaultModeId: view.defaultModeId,
        defaultProfileId: view.defaultProfileId,
        defaultApprovalPolicy: view.defaultApprovalPolicy,
        defaultApprovalReviewer: view.defaultApprovalReviewer,
      }), view)
    })
  })

  ipcMain.handle(HBS_PERMISSION_PROFILE_CHANGE_CHANNEL, async (
    event: IpcMainInvokeEvent,
    rawInput: unknown,
  ): Promise<HbsSessionPermissionProfileChangeResult> => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const input = readChangeInput(rawInput)
    if (!input) {
      if (
        isRecord(rawInput)
        && Object.prototype.hasOwnProperty.call(rawInput, 'expectedRevision')
        && (!Number.isSafeInteger(rawInput.expectedRevision) || Number(rawInput.expectedRevision) < 0)
      ) return changeUnavailable('hbs_permission_profile_expected_revision_invalid')
      if (isRecord(rawInput) && Object.prototype.hasOwnProperty.call(rawInput, 'profileId')) {
        return changeUnavailable('hbs_permission_profile_not_user_selectable')
      }
      return changeUnavailable('hbs_permission_session_id_invalid')
    }

    const sessionId = input.sessionId.trim()
    const view = resolveSessionCatalogView(sessionId)
    if (view.status !== 'ready') {
      return changeUnavailable('hbs_permission_profile_catalog_unavailable')
    }
    let preparation: ReturnType<typeof prepareSessionPermissionProfileChange>
    try {
      preparation = prepareSessionPermissionProfileChange({
        ...input,
        catalogSnapshot: view.catalogSnapshot,
        ...(view.workspaceBinding ? { workspaceBinding: view.workspaceBinding } : {}),
        defaultModeId: view.defaultModeId,
        defaultProfileId: view.defaultProfileId,
        defaultApprovalPolicy: view.defaultApprovalPolicy,
        defaultApprovalReviewer: view.defaultApprovalReviewer,
      })
    } catch {
      return changeUnavailable('hbs_permission_profile_persistence_failed')
    }
    if (preparation.status === 'unavailable') {
      return changeUnavailable(preparation.reasonCode)
    }
    if (preparation.status === 'unchanged') {
      return projectSuccessfulChange('unchanged', preparation.selection)
    }

    const parentWindow = windowGetter()
    if (!isUsableConfirmationWindow(parentWindow)) {
      return changeUnavailable('hbs_permission_profile_confirmation_unavailable')
    }
    if (windowsWithPendingProfileConfirmation.has(parentWindow)) {
      return changeUnavailable('hbs_permission_profile_confirmation_in_progress')
    }
    const expectedWebContents = parentWindow.webContents
    const expectedMainFrame = event.senderFrame
    if (!expectedMainFrame) {
      return changeUnavailable('hbs_permission_profile_confirmation_aborted')
    }

    windowsWithPendingProfileConfirmation.add(parentWindow)
    try {
      let confirmed: boolean
      let approvalSource: HbsPermissionApprovalSource = 'interactive'
      let establishesFullAccessGrant = false
      try {
        const targetProfile = view.profiles.find((profile) => (
          profile.profileId === preparation.intent.targetProfileId
        ))
        if (!targetProfile?.selectable) {
          return changeUnavailable('hbs_permission_profile_backend_unsupported')
        }
        const targetResolution = view.workspaceBinding
          ? resolveHbsTrustedPermissionProfileForWorkspace(view.catalogSnapshot, {
              profileId: preparation.intent.targetProfileId,
              policyCwd: view.workspaceBinding.canonicalPath,
              workspaceRoots: view.workspaceBinding.roots.map((root) => root.canonicalPath),
            })
          : undefined
        const targetScopeSummary = targetResolution?.status === 'ready'
          ? describeMainOwnedProfileScope(targetResolution.profile)
          : undefined
        if (preparation.intent.targetProfileKind === 'custom' && !targetScopeSummary) {
          return changeUnavailable('hbs_permission_profile_backend_unsupported')
        }
        const requiresScopeWarning = preparation.intent.targetProfileKind === 'custom'
        if (!requiresScopeWarning) {
          confirmed = true
        } else {
          const outcome = await confirmProfileChange({
            parentWindow,
            currentProfileId: preparation.selection.profileId,
            targetProfileId: preparation.intent.targetProfileId,
            targetApprovalReviewer: preparation.intent.targetApprovalReviewer,
            targetProfileKind: preparation.intent.targetProfileKind,
            ...(targetProfile.description ? { targetDescription: targetProfile.description } : {}),
            ...(targetScopeSummary ? { targetScopeSummary } : {}),
          })
          confirmed = outcome.confirmed
        }
      } catch {
        return changeUnavailable('hbs_permission_profile_confirmation_unavailable')
      }
      if (!confirmed) {
        return changeUnavailable('hbs_permission_profile_confirmation_cancelled')
      }

      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      if (
        windowGetter() !== parentWindow
        || !isUsableConfirmationWindow(parentWindow)
        || parentWindow.webContents !== expectedWebContents
        || event.sender !== expectedWebContents
        || event.senderFrame !== expectedMainFrame
        || expectedWebContents.mainFrame !== expectedMainFrame
      ) {
        return changeUnavailable('hbs_permission_profile_confirmation_aborted')
      }

      const confirmation = issueHbsProfileSelectionConfirmation({
        intent: preparation.intent,
        parentWindow,
        webContents: expectedWebContents,
        mainFrame: expectedMainFrame,
        approvalSource,
      })
      if (!confirmation) {
        return changeUnavailable('hbs_permission_profile_confirmation_aborted')
      }
      const freshView = resolveSessionCatalogView(sessionId)
      if (freshView.status !== 'ready') {
        return changeUnavailable('hbs_permission_profile_catalog_unavailable')
      }
      const committed = commitConfirmedSessionPermissionProfileChange(confirmation, {
        catalogSnapshot: freshView.catalogSnapshot,
        ...(freshView.workspaceBinding ? { workspaceBinding: freshView.workspaceBinding } : {}),
        defaultModeId: freshView.defaultModeId,
        defaultProfileId: freshView.defaultProfileId,
        defaultApprovalPolicy: freshView.defaultApprovalPolicy,
        defaultApprovalReviewer: freshView.defaultApprovalReviewer,
      })
      if (committed.status === 'updated') {
        const persistedMode = committed.selection.modeId
          ?? (committed.selection.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
            ? 'full_access'
            : committed.selection.approvalReviewer === 'reviewer'
              ? 'approve_for_me'
              : 'request')
        const defaultPersistence = persistHbsNewSessionPermissionMode(
          persistedMode,
          {
            profileId: committed.selection.profileId,
            approvalPolicy: committed.selection.approvalPolicy
              ?? (committed.selection.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
                ? 'never'
                : 'on-request'),
          },
        )
        if (!defaultPersistence.ok) {
          return projectSuccessfulChange(
            'updated_default_persistence_failed',
            committed.selection,
          )
        }
        const workspaceConfigId = resolveMainWorkspaceConfigurationId(freshView.workspaceBinding)
        if (workspaceConfigId) {
          try {
            const latestConfig = loadConfig()
            if (hasScopedPermissionDefaults(latestConfig, workspaceConfigId)) {
              const overrides = { ...latestConfig.workspacePermissionDefaults }
              const retained = { ...overrides[workspaceConfigId] }
              for (const key of SCOPED_PERMISSION_DEFAULT_KEYS) delete retained[key]
              if (Object.keys(retained).length) {
                Object.defineProperty(overrides, workspaceConfigId, {
                  value: retained,
                  enumerable: true,
                  writable: true,
                  configurable: true,
                })
              } else {
                delete overrides[workspaceConfigId]
              }
              updateConfig({ workspacePermissionDefaults: overrides })
            }
          } catch {
            // Session and global default are already committed; keep them intact.
          }
        }
        try {
          expectedWebContents.send(HBS_PERMISSION_PROFILE_DEFAULT_CHANGED_CHANNEL, {})
        } catch {
          // A closed view must not turn a committed permission change into an error.
        }
      }
      return committed.status === 'updated'
        ? projectSuccessfulChange('updated', committed.selection)
        : changeUnavailable(committed.reasonCode)
    } finally {
      windowsWithPendingProfileConfirmation.delete(parentWindow)
    }
  })

  ipcMain.handle(HBS_WORKSPACE_ROOT_SELECTION_CHANGE_CHANNEL, async (
    event: IpcMainInvokeEvent,
    rawInput: unknown,
  ): Promise<HbsSessionWorkspaceRootSelectionChangeResult> => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const input = readWorkspaceRootSelectionInput(rawInput)
    if (!input) return Object.freeze({
      ok: false,
      reasonCode: 'hbs_workspace_binding_selector_invalid',
    })
    const sessionId = input.sessionId.trim()
    if (!sessionId || !getSessionById(sessionId)) return Object.freeze({
      ok: false,
      reasonCode: 'hbs_permission_session_not_found',
    })
    const preparation = prepareMainHbsSessionWorkspaceRootSelection({
      sessionId,
      rootSelectorTokens: input.workspaceRootIds,
      registeredWorkspaces: loadConfig().workspaces ?? [],
    })
    if (preparation.status !== 'ready') return Object.freeze({
      ok: false,
      reasonCode: preparation.reasonCode,
    })
    const parentWindow = windowGetter()
    if (!confirmWorkspaceRootSelection || !isUsableConfirmationWindow(parentWindow)) {
      return Object.freeze({
        ok: false,
        reasonCode: 'hbs_workspace_root_selection_confirmation_unavailable',
      })
    }
    if (windowsWithPendingWorkspaceRootConfirmation.has(parentWindow)) return Object.freeze({
      ok: false,
      reasonCode: 'hbs_workspace_root_selection_confirmation_in_progress',
    })
    const expectedWebContents = parentWindow.webContents
    const expectedMainFrame = event.senderFrame
    if (!expectedMainFrame) return Object.freeze({
      ok: false,
      reasonCode: 'hbs_workspace_root_selection_confirmation_aborted',
    })
    windowsWithPendingWorkspaceRootConfirmation.add(parentWindow)
    try {
      let confirmed: boolean
      try {
        confirmed = await confirmWorkspaceRootSelection({
          parentWindow,
          roots: Object.freeze(preparation.intent.binding.roots.map((root) => Object.freeze({
            workspaceId: root.workspaceId,
            canonicalPath: root.canonicalPath,
          }))),
        })
      } catch {
        return Object.freeze({
          ok: false,
          reasonCode: 'hbs_workspace_root_selection_confirmation_unavailable',
        })
      }
      if (!confirmed) return Object.freeze({
        ok: false,
        reasonCode: 'hbs_workspace_root_selection_confirmation_cancelled',
      })
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      if (windowGetter() !== parentWindow
        || !isUsableConfirmationWindow(parentWindow)
        || parentWindow.webContents !== expectedWebContents
        || event.sender !== expectedWebContents
        || event.senderFrame !== expectedMainFrame
        || expectedWebContents.mainFrame !== expectedMainFrame) return Object.freeze({
          ok: false,
          reasonCode: 'hbs_workspace_root_selection_confirmation_aborted',
        })
      const fresh = prepareMainHbsSessionWorkspaceRootSelection({
        sessionId,
        rootSelectorTokens: input.workspaceRootIds,
        registeredWorkspaces: loadConfig().workspaces ?? [],
      })
      if (fresh.status !== 'ready'
        || fresh.intent.bindingDigest !== preparation.intent.bindingDigest) return Object.freeze({
          ok: false,
          reasonCode: 'hbs_workspace_root_selection_changed',
        })
      const confirmation = issueMainHbsSessionWorkspaceRootSelectionConfirmation(fresh.intent)
      const binding = confirmation
        ? commitConfirmedMainHbsSessionWorkspaceRootSelection(confirmation)
        : undefined
      const workspaceBindingDigest = binding ? digestMainHbsWorkspaceBinding(binding) : undefined
      return workspaceBindingDigest
        ? Object.freeze({
            ok: true,
            workspaceBindingDigest,
            workspaceRootCount: binding!.roots.length,
            effectiveFrom: 'next-admitted-turn',
            currentTurnUnchanged: true,
          })
        : Object.freeze({
            ok: false,
            reasonCode: 'hbs_workspace_root_selection_changed',
          })
    } finally {
      windowsWithPendingWorkspaceRootConfirmation.delete(parentWindow)
    }
  })
}
