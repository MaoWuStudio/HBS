// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./session-security-instance', async () => (
  await import('./test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import type { HbsShellEnvironmentPolicy } from '@shared/commands/shellEnvironmentPolicy'
import { normalizeHbsCustomPermissionProfileId } from '@shared/permissions/permissionProfiles'
import type { HbsBuiltInPermissionProfileId } from '../../sandbox/command-sandbox-profile-catalog'
import {
  DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  compileHbsPermissionProfileCatalog,
} from '../../sandbox/command-sandbox-profile-catalog'
import {
  digestMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
} from './main-workspace-binding'
import type { SessionPermissionProfileSelection } from './session-permission-profile-state'
import {
  createHbsTurnPermissionState,
  issueTestHbsSessionSecurityInstanceSnapshot,
  removeTestHbsSessionSecurityInstance,
  resetTestHbsSessionSecurityInstances,
  rotateTestHbsSessionSecurityInstance,
} from './test-support/create-turn-permission-state'
import {
  HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
  DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
  describeHbsTrustedPermissionProfile,
  loadHbsTrustedPermissionProfileCatalog,
  type HbsTrustedPermissionProfileCatalogSnapshot,
} from './trusted-permission-profile-catalog'
import { installHbsTrustedPermissionProfileCatalog } from './trusted-permission-profile-catalog-host'
import {
  isIssuedHbsTurnPermissionState,
  resolveHbsTurnApprovalReviewBinding,
  revalidateHbsTurnPermissionStateFilesystem,
  type HbsTurnPermissionState
} from './turn-permission-state'

const PROTECTED_METADATA_NAMES = ['.git', '.agents', '.codex'] as const
const TEMPORARY_ROOT = os.tmpdir()
const createdRoots: string[] = []

function temporaryRoot(label: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `hbs-turn-state-${label}-`))
  createdRoots.push(root)
  return root
}

function workspaceRoot(protectMetadata = true): string {
  const root = temporaryRoot('workspace')
  if (protectMetadata) {
    for (const name of PROTECTED_METADATA_NAMES) {
      fs.mkdirSync(path.join(root, name))
    }
  }
  return root
}

function protectedWritableRoot(label: string): string {
  const root = temporaryRoot(label)
  for (const name of PROTECTED_METADATA_NAMES) fs.mkdirSync(path.join(root, name))
  return root
}

function createOrdinaryWorkspaceConfig(root: string): string {
  const configRoot = path.join(root, '.config')
  fs.mkdirSync(configRoot)
  fs.writeFileSync(path.join(configRoot, 'settings.json'), JSON.stringify({
    activeMode: 'api',
    providers: {},
    workspaces: [],
    agentProfiles: [],
    localSpace: {},
  }), 'utf8')
  return configRoot
}

function workspaceDirectoryEntries(root: string): readonly string[] {
  return fs.readdirSync(root).sort()
}

function workspaceBinding(root: string, sessionId = 'session-1') {
  const resolution = resolveMainHbsWorkspaceBinding({
    sessionId,
    selectors: [root],
    registeredWorkspaces: [{
      id: `workspace-${sessionId}`,
      path: root,
      sessionId,
    }],
    platform: 'win32',
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.binding
}

function multiWorkspaceBinding(roots: readonly string[], sessionId = 'session-1') {
  const registeredWorkspaces = roots.map((root, index) => ({
    id: `workspace-${index + 1}`,
    path: root,
    sessionId,
  }))
  const resolution = resolveMainHbsWorkspaceBinding({
    sessionId,
    selectors: [],
    rootSelectorTokens: registeredWorkspaces.map((workspace) => workspace.id),
    registeredWorkspaces,
    platform: 'win32',
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.binding
}

function selection(
  profileId: HbsBuiltInPermissionProfileId,
  sessionId = 'session-1',
  revision = 1,
  approvalReviewer: 'user' | 'reviewer' = 'user',
): SessionPermissionProfileSelection {
  return {
    schemaVersion: 1,
    sessionId,
    profileId,
    approvalReviewer,
    modeId: profileId === ':danger-full-access'
      ? 'full_access'
      : approvalReviewer === 'reviewer'
        ? 'approve_for_me'
        : 'request',
    revision,
    selectedAt: '2026-08-10T10:00:00.000Z',
    source: 'session-metadata',
  }
}

function readyState(
  profileId: HbsBuiltInPermissionProfileId,
  shellEnvironmentPolicy?: Readonly<HbsShellEnvironmentPolicy>,
) {
  const binding = workspaceBinding(workspaceRoot())
  const resolution = createHbsTurnPermissionState({
    sessionId: 'session-1',
    turnId: 'turn-1',
    workspaceBinding: binding,
    selection: selection(profileId),
    platform: 'win32',
    sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT.toLowerCase() },
    ...(shellEnvironmentPolicy === undefined ? {} : { shellEnvironmentPolicy }),
  })
  if (resolution.status !== 'ready') {
    throw new Error(`Expected ready state, received ${resolution.reasonCode}`)
  }
  return resolution.state
}

async function customCatalog(input: Readonly<{
  workspaceRoot: string
  additionalWritableRoot: string
  description?: string
  networkEnabled?: boolean
}>): Promise<Readonly<HbsTrustedPermissionProfileCatalogSnapshot>> {
  const securityRoot = temporaryRoot('security')
  const catalogPath = path.join(securityRoot, 'permission-profiles.json')
  fs.writeFileSync(catalogPath, JSON.stringify({
    default_permissions: 'custom-workspace',
    permissions: {
      'custom-workspace': {
        extends: ':workspace',
        ...(input.description === undefined ? {} : { description: input.description }),
        workspace_roots: { [input.additionalWritableRoot]: true },
        ...(input.networkEnabled === undefined ? {} : { network: { enabled: input.networkEnabled } }),
      },
    },
  }))
  const loaded = await loadHbsTrustedPermissionProfileCatalog({
    securityRoot,
    catalogPath,
    workspaceRoots: [input.workspaceRoot],
  })
  if (loaded.status !== 'ready') throw new Error(loaded.reasonCode)
  return loaded.snapshot
}

async function customReadCatalog(input: Readonly<{
  workspaceRoot: string
  filesystem: Readonly<Record<string, unknown>>
}>): Promise<Readonly<HbsTrustedPermissionProfileCatalogSnapshot>> {
  const securityRoot = temporaryRoot('read-security')
  const catalogPath = path.join(securityRoot, 'permission-profiles.json')
  fs.writeFileSync(catalogPath, JSON.stringify({
    default_permissions: 'custom-workspace',
    permissions: {
      'custom-workspace': {
        filesystem: input.filesystem,
      },
    },
  }))
  const loaded = await loadHbsTrustedPermissionProfileCatalog({
    securityRoot,
    catalogPath,
    workspaceRoots: [input.workspaceRoot],
  })
  if (loaded.status !== 'ready') throw new Error(loaded.reasonCode)
  return loaded.snapshot
}

function customSelection(
  catalogSnapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>,
  binding: ReturnType<typeof workspaceBinding>,
  overrides: Partial<SessionPermissionProfileSelection> = {},
): SessionPermissionProfileSelection {
  const profileId = normalizeHbsCustomPermissionProfileId('custom-workspace')!
  const descriptor = describeHbsTrustedPermissionProfile(catalogSnapshot, profileId)
  const workspaceBindingDigest = digestMainHbsWorkspaceBinding(binding)
  if (!descriptor || !workspaceBindingDigest) throw new Error('custom profile provenance unavailable')
  return {
    schemaVersion: 1,
    sessionId: binding.sessionId,
    profileId,
    profileKind: 'custom',
    profileDigest: descriptor.profileDigest,
    compilerVersion: descriptor.compilerVersion,
    workspaceBindingDigest,
    executionStatus: 'ready',
    revision: 3,
    selectedAt: '2026-08-11T08:00:00.000Z',
    source: 'session-metadata',
    ...overrides,
  }
}

describe.skipIf(process.platform !== 'win32')('Codex turn permission state', () => {
  afterEach(() => {
    resetTestHbsSessionSecurityInstances()
    for (const root of createdRoots.splice(0).reverse()) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('binds an exact current session incarnation into the state and use-time guard', () => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    const admittedInstance = issueTestHbsSessionSecurityInstanceSnapshot('session-1')
    const create = (sessionSecurityInstance: unknown, turnId: string) => (
      createHbsTurnPermissionState({
        sessionId: 'session-1',
        turnId,
        workspaceBinding: binding,
        selection: selection(':read-only'),
        sessionSecurityInstance,
        platform: 'win32',
      })
    )

    const admitted = create(admittedInstance, 'turn-session-instance')
    expect(admitted.status).toBe('ready')
    if (admitted.status !== 'ready') return
    expect(admitted.state.sessionSecurityInstanceDigest).toBe(admittedInstance.instanceDigest)
    expect(admitted.state.stateDigest).toMatch(/^sha256:[0-9a-f]{64}$/u)
    expect('instanceId' in admitted.state).toBe(false)
    expect('sessionSecurityInstance' in admitted.state).toBe(false)
    expect(revalidateHbsTurnPermissionStateFilesystem(admitted.state)).toBe(true)

    expect(create(undefined, 'turn-missing-instance')).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_session_instance_changed',
    })
    expect(create({ ...admittedInstance }, 'turn-forged-instance')).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_session_instance_changed',
    })
    expect(create(
      issueTestHbsSessionSecurityInstanceSnapshot('different-session'),
      'turn-wrong-session-instance',
    )).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_session_instance_changed',
    })

    rotateTestHbsSessionSecurityInstance('session-1')
    expect(revalidateHbsTurnPermissionStateFilesystem(admitted.state)).toBe(false)
    expect(create(admittedInstance, 'turn-replayed-after-recreate')).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_session_instance_changed',
    })

    const recreatedInstance = issueTestHbsSessionSecurityInstanceSnapshot('session-1')
    const recreated = create(recreatedInstance, 'turn-session-instance')
    expect(recreated.status).toBe('ready')
    if (recreated.status !== 'ready') return
    expect(recreated.state.sessionSecurityInstanceDigest).not.toBe(
      admitted.state.sessionSecurityInstanceDigest,
    )
    expect(recreated.state.stateDigest).not.toBe(admitted.state.stateDigest)

    removeTestHbsSessionSecurityInstance('session-1')
    expect(revalidateHbsTurnPermissionStateFilesystem(recreated.state)).toBe(false)
  })

  it.each([
    {
      profileId: ':workspace' as const,
      approvalPolicy: 'never' as const,
      expectedGrantPolicy: 'baseline-only' as const,
    },
    {
      profileId: ':danger-full-access' as const,
      approvalPolicy: 'on-request' as const,
      expectedGrantPolicy: 'baseline-and-on-request' as const,
    },
  ])('keeps $profileId independent from $approvalPolicy', ({
    profileId,
    approvalPolicy,
    expectedGrantPolicy,
  }) => {
    const binding = workspaceBinding(workspaceRoot())
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: `turn-${profileId}-${approvalPolicy}`,
      workspaceBinding: binding,
      selection: { ...selection(profileId), approvalPolicy },
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT.toLowerCase() },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.approvalPolicy).toBe(approvalPolicy)
    expect(resolution.state.grantPolicy).toBe(expectedGrantPolicy)
  })

  it.each([
    { relation: 'equal' as const },
    { relation: 'authority-under-temp' as const },
  ])('admits built-in :workspace when TEMP is $relation to the catalog authority root without adding a deny', async ({
    relation,
  }) => {
    const mainRoot = workspaceRoot()
    const additionalRoot = protectedWritableRoot(`overlap-${relation}`)
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
    })
    const catalogPath = snapshot.source.catalogPath
    if (!catalogPath) throw new Error('expected security-root catalog path')
    const catalogAuthorityRoot = path.dirname(catalogPath)
    const targetTemporaryRoot = relation === 'equal'
      ? catalogAuthorityRoot
      : path.dirname(catalogAuthorityRoot)

    const create = (profileId: ':workspace' | ':danger-full-access') => (
      createHbsTurnPermissionState({
        sessionId: binding.sessionId,
        turnId: `turn-${relation}-${profileId}`,
        workspaceBinding: binding,
        selection: selection(profileId),
        catalogSnapshot: snapshot,
        platform: 'win32',
        sourceEnvironment: { TEMP: targetTemporaryRoot, TMP: targetTemporaryRoot },
      })
    )
    const workspaceResolution = create(':workspace')
    expect(workspaceResolution.status).toBe('ready')
    if (workspaceResolution.status !== 'ready') return
    expect(workspaceResolution.state.temporaryWriteRoots).toContain(targetTemporaryRoot)
    expect(workspaceResolution.state.permissionProfile.type).toBe('managed')
    if (workspaceResolution.state.permissionProfile.type === 'managed'
      && workspaceResolution.state.permissionProfile.file_system.type === 'restricted') {
      expect(workspaceResolution.state.permissionProfile.file_system.entries).not.toEqual(
        expect.arrayContaining([expect.objectContaining({
          access: 'deny',
          path: { type: 'path', path: catalogAuthorityRoot },
        })]),
      )
    }
    expect(create(':danger-full-access').status).toBe('ready')
  })

  it('admits custom managed TEMP below a Main authority root without adding a deny carveout', async () => {
    const mainRoot = workspaceRoot()
    const additionalRoot = protectedWritableRoot('custom-overlap-additional')
    const authorityRoot = temporaryRoot('custom-authority')
    const safeTemporaryRoot = temporaryRoot('custom-safe-temp')
    const targetTemporaryRoot = path.join(authorityRoot, 'target-temp')
    fs.mkdirSync(targetTemporaryRoot)
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
    })
    const admittedSelection = customSelection(snapshot, binding)

    const resolution = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-custom-temp-under-authority',
      workspaceBinding: binding,
      selection: admittedSelection,
      catalogSnapshot: snapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: safeTemporaryRoot, TMP: targetTemporaryRoot },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.temporaryWriteRoots).toEqual(expect.arrayContaining([
      safeTemporaryRoot,
      targetTemporaryRoot,
    ]))
    expect(resolution.state.permissionProfile.type).toBe('managed')
    if (resolution.state.permissionProfile.type === 'managed'
      && resolution.state.permissionProfile.file_system.type === 'restricted') {
      expect(resolution.state.permissionProfile.file_system.entries).not.toEqual(
        expect.arrayContaining([expect.objectContaining({
          access: 'deny',
          path: { type: 'path', path: authorityRoot },
        })]),
      )
    }
  })

  it('does not turn a materialized TMP junction into a Host-only Turn rejection', async () => {
    const mainRoot = workspaceRoot()
    const additionalRoot = protectedWritableRoot('temp-alias-additional')
    const authorityRoot = temporaryRoot('temp-alias-authority')
    const authorityChild = path.join(authorityRoot, 'private-child')
    fs.mkdirSync(authorityChild)
    const targetParent = temporaryRoot('temp-alias-parent')
    const safeTemporaryRoot = path.join(targetParent, 'safe-temp')
    const aliasedTemporaryRoot = path.join(targetParent, 'aliased-temp')
    fs.mkdirSync(safeTemporaryRoot)
    fs.symlinkSync(authorityChild, aliasedTemporaryRoot, 'junction')
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
    })

    const resolution = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-temporary-root-authority-alias',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      catalogSnapshot: snapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: safeTemporaryRoot, TMP: aliasedTemporaryRoot },
    })
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.temporaryWriteRoots).toEqual(expect.arrayContaining([
      safeTemporaryRoot,
      aliasedTemporaryRoot,
    ]))
    expect(resolution.state.temporaryWriteRootIdentitySnapshots).toEqual([])
  })

  it('invalidates the Turn when a captured temporary root identity changes', async () => {
    const mainRoot = workspaceRoot()
    const additionalRoot = protectedWritableRoot('temp-replace-additional')
    const authorityRoot = temporaryRoot('temp-replace-authority')
    const authorityChild = path.join(authorityRoot, 'private-child')
    fs.mkdirSync(authorityChild)
    const targetParent = temporaryRoot('temp-replace-parent')
    const targetTemporaryRoot = path.join(targetParent, 'target-temp')
    fs.mkdirSync(targetTemporaryRoot)
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
    })
    const admitted = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-temporary-root-before-replacement',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      catalogSnapshot: snapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: targetTemporaryRoot, TMP: targetTemporaryRoot },
    })
    expect(admitted.status).toBe('ready')
    if (admitted.status !== 'ready') return
    expect(admitted.state.temporaryWriteRootIdentitySnapshots).toEqual([
      expect.objectContaining({ temporaryWriteRoot: targetTemporaryRoot }),
    ])
    expect(revalidateHbsTurnPermissionStateFilesystem(admitted.state)).toBe(true)

    fs.renameSync(targetTemporaryRoot, `${targetTemporaryRoot}-original`)
    fs.symlinkSync(authorityChild, targetTemporaryRoot, 'junction')
    expect(revalidateHbsTurnPermissionStateFilesystem(admitted.state)).toBe(false)
  })

  it('keeps different TEMP and TMP lexical roots that alias one directory', () => {
    const mainRoot = workspaceRoot()
    const targetParent = temporaryRoot('duplicate-temp-alias-parent')
    const targetTemporaryRoot = path.join(targetParent, 'target-temp')
    const aliasTemporaryRoot = path.join(targetParent, 'alias-temp')
    fs.mkdirSync(targetTemporaryRoot)
    fs.symlinkSync(targetTemporaryRoot, aliasTemporaryRoot, 'junction')
    const binding = workspaceBinding(mainRoot)

    const resolution = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-duplicate-temporary-alias',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      platform: 'win32',
      sourceEnvironment: { TEMP: targetTemporaryRoot, TMP: aliasTemporaryRoot },
    })
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.temporaryWriteRoots).toEqual(expect.arrayContaining([
      targetTemporaryRoot,
      aliasTemporaryRoot,
    ]))
    expect(resolution.state.temporaryWriteRootIdentitySnapshots).toEqual([])
  })

  it.each([
    { readGrantKind: 'absolute' as const },
    { readGrantKind: 'project-child' as const },
  ])('does not turn a $readGrantKind read-root junction into a Host-only rejection', async ({
    readGrantKind,
  }) => {
    const mainRoot = workspaceRoot()
    const authorityRoot = temporaryRoot(`read-authority-${readGrantKind}`)
    const authorityChild = path.join(authorityRoot, 'private-child')
    fs.mkdirSync(authorityChild)
    const aliasParent = readGrantKind === 'absolute'
      ? temporaryRoot('absolute-read-alias-parent')
      : mainRoot
    const aliasRoot = path.join(aliasParent, 'linked-read')
    fs.symlinkSync(authorityChild, aliasRoot, 'junction')
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customReadCatalog({
      workspaceRoot: mainRoot,
      filesystem: readGrantKind === 'absolute'
        ? { [aliasRoot]: 'read' }
        : { ':workspace_roots': { 'linked-read': 'read' } },
    })

    const resolution = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: `turn-read-alias-${readGrantKind}`,
      workspaceBinding: binding,
      selection: customSelection(snapshot, binding),
      catalogSnapshot: snapshot,
      platform: 'win32',
    })
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.readGrantIdentitySnapshots).toEqual([])
  })

  it('invalidates the Turn when a captured concrete read-root identity changes', async () => {
    const mainRoot = workspaceRoot()
    const authorityRoot = temporaryRoot('replacement-authority')
    const authorityChild = path.join(authorityRoot, 'private-child')
    fs.mkdirSync(authorityChild)
    const readParent = temporaryRoot('replacement-read-parent')
    const readRoot = path.join(readParent, 'read-root')
    fs.mkdirSync(readRoot)
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customReadCatalog({
      workspaceRoot: mainRoot,
      filesystem: { [readRoot]: 'read' },
    })
    const admitted = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-read-root-before-replacement',
      workspaceBinding: binding,
      selection: customSelection(snapshot, binding),
      catalogSnapshot: snapshot,
      platform: 'win32',
    })
    expect(admitted.status).toBe('ready')
    if (admitted.status !== 'ready') return
    expect(admitted.state.readGrantIdentitySnapshots).toEqual([
      expect.objectContaining({
        readRoot,
        kind: 'directory',
      }),
    ])
    expect(revalidateHbsTurnPermissionStateFilesystem(admitted.state)).toBe(true)

    fs.renameSync(readRoot, `${readRoot}-original`)
    fs.symlinkSync(authorityChild, readRoot, 'junction')
    expect(revalidateHbsTurnPermissionStateFilesystem(admitted.state)).toBe(false)
  })

  it.each([
    {
      profileId: ':read-only' as const,
      profileType: 'managed' as const,
      sandboxMode: 'read-only' as const,
      approvalPolicy: 'on-request' as const,
      grantPolicy: 'baseline-and-on-request' as const,
      temporaryRootCount: 0,
      protectedMetadataCount: 0,
    },
    {
      profileId: ':workspace' as const,
      profileType: 'managed' as const,
      sandboxMode: 'workspace-write' as const,
      approvalPolicy: 'on-request' as const,
      grantPolicy: 'baseline-and-on-request' as const,
      temporaryRootCount: 1,
      protectedMetadataCount: 3,
    },
    {
      profileId: ':danger-full-access' as const,
      profileType: 'disabled' as const,
      sandboxMode: 'danger-full-access' as const,
      approvalPolicy: 'never' as const,
      grantPolicy: 'baseline-only' as const,
      temporaryRootCount: 0,
      protectedMetadataCount: 0,
    },
  ])('compiles immutable $profileId semantics into a Windows turn snapshot', ({
    profileId,
    profileType,
    sandboxMode,
    approvalPolicy,
    grantPolicy,
    temporaryRootCount,
    protectedMetadataCount,
  }) => {
    const state = readyState(profileId)

    expect(state).toMatchObject({
      schemaVersion: 1,
      sessionId: 'session-1',
      turnId: 'turn-1',
      principalKind: 'root-agent',
      principalId: 'root-agent:main',
      profileId,
      profileKind: 'built-in',
      profileDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      profileCompilerVersion: HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_COMPILER_VERSION,
      catalogDigest: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT.catalogDigest,
      profileSelectionRevision: 1,
      approvalPolicy,
      reviewer: 'user',
      grantPolicy,
      environmentId: 'local',
      workspaceId: 'workspace-session-1',
      workspaceRoot: state.workspaceBinding.canonicalPath,
      workspaceRoots: [state.workspaceBinding.canonicalPath],
      sandboxMode,
      sandboxImplementation: 'unelevated',
      sandboxPrivateDesktop: true,
      permissionProfile: { type: profileType },
    })
    expect(state.environment).toMatchObject({
      schemaVersion: 1,
      environmentId: 'local',
      configOrigin: 'thread',
      cwd: state.workspaceBinding.canonicalPath,
      workspaceRoots: [state.workspaceBinding.canonicalPath],
      config: {
        allowLoginShell: true,
        permissionProfile: {
          activePermissionProfile: { id: profileId },
        },
        selectedCapabilityRoots: [],
      },
      environmentProfileDigest: state.environmentProfileDigest,
    })
    expect(state.workspaceIdentitySnapshots).toHaveLength(1)
    expect(state.workspaceIdentitySnapshots[0]?.protectedMetadata).toHaveLength(
      protectedMetadataCount,
    )
    expect(state.temporaryWriteRoots).toHaveLength(temporaryRootCount)
    if (temporaryRootCount === 1) {
      expect(state.temporaryWriteRoots[0]?.toLowerCase()).toBe(
        path.win32.normalize(TEMPORARY_ROOT).toLowerCase(),
      )
    }
    expect(state.stateDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(Object.isFrozen(state)).toBe(true)
    expect(Object.isFrozen(state.workspaceRoots)).toBe(true)
    expect(Object.isFrozen(state.workspaceIdentitySnapshots)).toBe(true)
    expect(Object.isFrozen(state.workspaceIdentitySnapshots[0])).toBe(true)
    expect(Object.isFrozen(state.temporaryWriteRoots)).toBe(true)
    expect(Object.isFrozen(state.permissionProfile)).toBe(true)
    expect(Object.isFrozen(state.shellEnvironmentPolicy)).toBe(true)
    expect(isIssuedHbsTurnPermissionState(state)).toBe(true)
    expect(revalidateHbsTurnPermissionStateFilesystem(state)).toBe(true)
  })

  it('applies the configured shell environment policy before managed overrides', () => {
    const state = readyState(':workspace', {
      schemaVersion: 1,
      inherit: 'none',
      ignore_default_excludes: false,
      exclude: ['SECRET_*'],
      set: { CI: '1' },
      include_only: ['PATH'],
      use_profile: true,
    })
    expect(state.shellEnvironmentPolicy).toEqual({
      schemaVersion: 1,
      inherit: 'none',
      ignore_default_excludes: false,
      exclude: ['SECRET_*'],
      set: { CI: '1' },
      include_only: ['PATH'],
      use_profile: true,
    })
  })

  it('does not let the network_proxy feature widen a profile with restricted network access', () => {
    const binding = workspaceBinding(workspaceRoot())
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-network-feature-restricted-profile',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      networkProxyFeatureEnabled: true,
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT.toLowerCase() },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.environment.config.networkProxyFeatureEnabled).toBe(false)
    expect(resolution.state.environment.config.configuredNetworkProxyConfig).not.toMatchObject({
      enabled: true,
      proxy_url: 'http://127.0.0.1:7777',
      domains: { 'example.com': 'allow' },
    })
  })

  it.each([
    { thread: 'restricted', owner: 'enabled', proxyEnabled: true, blocked: true },
    { thread: 'full-access', owner: 'enabled', proxyEnabled: true, blocked: true },
    { thread: 'enabled', owner: 'enabled', proxyEnabled: true, blocked: true },
    { thread: 'restricted', owner: 'restricted', proxyEnabled: true, blocked: false },
    { thread: 'full-access', owner: 'restricted', proxyEnabled: true, blocked: false },
    { thread: 'enabled', owner: 'restricted', proxyEnabled: true, blocked: false },
    { thread: 'restricted', owner: 'full-access', proxyEnabled: true, blocked: false },
    { thread: 'full-access', owner: 'full-access', proxyEnabled: true, blocked: false },
    { thread: 'enabled', owner: 'full-access', proxyEnabled: true, blocked: false },
    { thread: 'restricted', owner: 'enabled', proxyEnabled: false, blocked: false },
    { thread: 'full-access', owner: 'enabled', proxyEnabled: false, blocked: false },
    { thread: 'enabled', owner: 'enabled', proxyEnabled: false, blocked: false },
    { thread: 'restricted', owner: 'enabled', proxyEnabled: undefined, blocked: false },
    { thread: 'full-access', owner: 'enabled', proxyEnabled: undefined, blocked: false },
    { thread: 'enabled', owner: 'enabled', proxyEnabled: undefined, blocked: false },
  ] as const)('checks proxy retirement for the effective owner profile: $thread -> $owner, enabled=$proxyEnabled', async ({
    thread, owner, proxyEnabled, blocked,
  }) => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    const catalogSnapshot = thread === 'enabled'
      ? await customCatalog({
          workspaceRoot: root,
          additionalWritableRoot: protectedWritableRoot('network-profile'),
          networkEnabled: true,
        })
      : undefined
    const threadSelection = catalogSnapshot
      ? customSelection(catalogSnapshot, binding)
      : selection(thread === 'full-access' ? ':danger-full-access' : ':workspace')
    const ownerProfile = compileHbsPermissionProfileCatalog({
      catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
      policyCwd: binding.canonicalPath,
      selectedProfileId: owner === 'full-access' ? ':danger-full-access' : ':read-only',
    })
    if (ownerProfile.status !== 'compiled') throw new Error(ownerProfile.reasonCode)
    const permissionProfile = owner === 'full-access'
      ? ownerProfile.permissionProfile
      : { ...ownerProfile.permissionProfile, network: owner }
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-ready-owner-network-retirement',
      workspaceBinding: binding,
      selection: threadSelection,
      ...(catalogSnapshot ? { catalogSnapshot } : {}),
      ...(proxyEnabled === undefined ? {} : { networkProxyFeatureEnabled: proxyEnabled }),
      environmentSelection: {
        environmentId: 'local', cwd: root, workspaceRoots: [root],
        config: { state: 'ready', allowLoginShell: false, permissionProfile, selectedCapabilityRoots: [] },
      },
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT },
    })

    if (blocked) {
      expect(resolution).toMatchObject({
        status: 'unavailable',
        reasonCode: 'hbs_permission_turn_environment_invalid',
        details: expect.arrayContaining(['hbs_environment_network_proxy_retired']),
      })
    } else {
      expect(resolution.status).toBe('ready')
      if (resolution.status !== 'ready') return
      expect(resolution.state.permissionProfile).toMatchObject(owner === 'full-access'
        ? { type: 'disabled' }
        : { type: 'managed', network: owner })
      expect(resolution.state.environment.configOrigin).toBe('owner')
      expect(resolution.state.environment.config.networkProxyFeatureEnabled).toBe(false)
    }
  })

  it('lets a Ready owner Environment override a workspace thread with read-only permissions', () => {
    const root = workspaceRoot()
    const cwd = path.join(root, 'owner-cwd')
    fs.mkdirSync(cwd)
    const binding = workspaceBinding(root)
    const readOnly = compileHbsPermissionProfileCatalog({
      catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
      policyCwd: binding.canonicalPath,
      selectedProfileId: ':read-only',
    })
    if (readOnly.status !== 'compiled') throw new Error(readOnly.reasonCode)

    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-owner-read-only',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      environmentSelection: Object.freeze({
        environmentId: 'local',
        cwd,
        workspaceRoots: Object.freeze([binding.canonicalPath]),
        config: Object.freeze({
          state: 'ready' as const,
          allowLoginShell: false,
          permissionProfile: readOnly.permissionProfile,
          activePermissionProfile: Object.freeze({ id: ':read-only' as const }),
          selectedCapabilityRoots: Object.freeze([Object.freeze({
            id: 'owner-root',
            location: Object.freeze({
              type: 'environment' as const,
              environmentId: 'local',
              path: binding.canonicalPath,
            }),
          })]),
        }),
      }),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.profileId).toBe(':workspace')
    expect(resolution.state.approvalPolicy).toBe('on-request')
    expect(resolution.state.sandboxMode).toBe('read-only')
    expect(resolution.state.temporaryWriteRoots).toEqual([])
    expect(resolution.state.environment).toMatchObject({
      environmentId: 'local',
      configOrigin: 'owner',
      cwd: path.win32.normalize(cwd),
      workspaceRoots: [binding.canonicalPath],
      config: {
        allowLoginShell: false,
        permissionProfile: {
          activePermissionProfile: { id: ':read-only' },
          permissionProfile: { type: 'managed', network: 'restricted' },
        },
        selectedCapabilityRoots: [{ id: 'owner-root' }],
      },
    })
    expect(resolution.state.environmentProfileDigest).toBe(
      resolution.state.environment.environmentProfileDigest,
    )
    expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)
  })

  it('keeps stable Windows managed-unrestricted unavailable for both network values', () => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    const create = (network: 'enabled' | 'restricted') => createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: `turn-unrestricted-${network}`,
      workspaceBinding: binding,
      selection: selection(':workspace'),
      environmentSelection: {
        environmentId: 'local',
        cwd: root,
        workspaceRoots: [root],
        config: {
          state: 'ready',
          allowLoginShell: true,
          permissionProfile: {
            type: 'managed',
            file_system: { type: 'unrestricted' },
            network,
          },
          selectedCapabilityRoots: [],
        },
      },
      platform: 'win32',
    })
    expect(create('enabled')).toMatchObject({
      status: 'unavailable',
      reasonCode: 'windows_sandbox_managed_profile_required',
    })
    expect(create('restricted')).toMatchObject({
      status: 'unavailable',
      reasonCode: 'windows_sandbox_managed_profile_required',
    })
  })

  it('copies the Main-owned reviewer into the immutable turn without changing sandbox scope', () => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-reviewer',
      workspaceBinding: binding,
      selection: selection(':workspace', 'session-1', 4, 'reviewer'),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state).toMatchObject({
      profileId: ':workspace',
      approvalPolicy: 'on-request',
      reviewer: 'reviewer',
      sandboxMode: 'workspace-write',
    })
    expect(resolution.state.approvalReviewBindingDigest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(resolution.state.approvalAuthorizationContextDigest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(resolution.state.approvalReviewerOwnerDigest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(resolveHbsTurnApprovalReviewBinding(resolution.state)).toMatchObject({
      sessionId: 'session-1',
      turnId: 'turn-reviewer',
      authorizationContext: {
        authorizationAnchor: {
          currentUserTask: 'Complete the scoped test task in this workspace.',
        },
      },
    })
  })

  it('materializes built-in workspace access across the ordered Main-bound root set', () => {
    const first = workspaceRoot()
    const second = temporaryRoot('ordinary-multi-root')
    const binding = multiWorkspaceBinding([second, first])
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-multi-root',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT },
    })
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.workspaceRoot).toBe(fs.realpathSync.native(second))
    expect(resolution.state.workspaceRoots).toEqual([
      fs.realpathSync.native(second),
      fs.realpathSync.native(first),
    ])
    expect(resolution.state.workspaceIdentitySnapshots.map((snapshot) => snapshot.workspaceRoot))
      .toEqual(expect.arrayContaining([...resolution.state.workspaceRoots]))
    const writeRoots = resolution.state.permissionProfile.type === 'managed'
      && resolution.state.permissionProfile.file_system.type === 'restricted'
      ? resolution.state.permissionProfile.file_system.entries.filter((entry) => (
          entry.access === 'write'
          && entry.path.type === 'special'
          && entry.path.value.kind === 'project_roots'
        ))
      : []
    expect(writeRoots).toHaveLength(1)
  })

  it('does not turn ordinary multi-root admission into an implicit custom write grant', async () => {
    const first = workspaceRoot()
    const second = temporaryRoot('ordinary-multi-root-read')
    const binding = multiWorkspaceBinding([first, second])
    const catalogSnapshot = await customReadCatalog({
      workspaceRoot: first,
      filesystem: { ':workspace_roots': { '.': 'read' } },
    })
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-multi-root-read',
      workspaceBinding: binding,
      selection: customSelection(catalogSnapshot, binding),
      catalogSnapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT },
    })
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.workspaceRoots).toEqual([
      fs.realpathSync.native(first),
      fs.realpathSync.native(second),
    ])
    expect(resolution.state.sandboxMode).toBe('read-only')
    if (resolution.state.permissionProfile.type !== 'managed'
      || resolution.state.permissionProfile.file_system.type !== 'restricted') return
    expect(resolution.state.permissionProfile.file_system.entries.some((entry) => (
      entry.access === 'write'
    ))).toBe(false)
  })

  it('admits the fixed managed :root write profile without an HBS custom-profile deny', async () => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    const catalogSnapshot = await customReadCatalog({
      workspaceRoot: root,
      filesystem: { ':root': 'write' },
    })
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-managed-root-write',
      workspaceBinding: binding,
      selection: customSelection(catalogSnapshot, binding),
      catalogSnapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT },
    })
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state).toMatchObject({
      profileKind: 'custom',
      sandboxMode: 'workspace-write',
      permissionProfile: {
        type: 'managed',
        file_system: {
          entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'write' }],
        },
      },
    })
  })

  it('rejects reviewer mode without an exact Main-issued Turn binding', () => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    expect(createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-reviewer-unbound',
      workspaceBinding: binding,
      selection: selection(':workspace', 'session-1', 5, 'reviewer'),
      approvalReviewBinding: Object.freeze({}),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT, TMP: TEMPORARY_ROOT },
    })).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_reviewer_binding_invalid',
    })
  })

  it('freezes profile selection semantics for the lifetime of the turn', () => {
    const mutableSelection: SessionPermissionProfileSelection = {
      schemaVersion: 1,
      sessionId: 'session-1',
      profileId: ':workspace',
      revision: 7,
      selectedAt: '2026-08-10T10:00:00.000Z',
      source: 'session-metadata',
    }
    const binding = workspaceBinding(workspaceRoot())
    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-snapshot',
      workspaceBinding: binding,
      selection: mutableSelection,
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })
    if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
    const digest = resolution.state.stateDigest

    Object.assign(mutableSelection, {
      profileId: ':danger-full-access',
      revision: 8,
    })

    expect(resolution.state.profileId).toBe(':workspace')
    expect(resolution.state.profileSelectionRevision).toBe(7)
    expect(resolution.state.sandboxMode).toBe('workspace-write')
    expect(resolution.state.stateDigest).toBe(digest)
  })

  it('admits custom writable roots without recreating built-in metadata skip rules', async () => {
    const mainRoot = workspaceRoot()
    const additionalRoot = protectedWritableRoot('additional-write')
    const targetTemporaryRoot = temporaryRoot('custom-target-temp')
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
      description: 'Custom workspace with an additional root',
    })
    const admittedSelection = customSelection(snapshot, binding)

    const resolution = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-custom-profile',
      workspaceBinding: binding,
      selection: admittedSelection,
      catalogSnapshot: snapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: targetTemporaryRoot },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state).toMatchObject({
      profileId: 'custom-workspace',
      profileKind: 'custom',
      profileDigest: admittedSelection.profileDigest,
      profileCompilerVersion: admittedSelection.compilerVersion,
      catalogDigest: snapshot.catalogDigest,
      sandboxMode: 'workspace-write',
    })
    expect(resolution.state.workspaceRoots.map((root) => root.toLowerCase())).toEqual([
      binding.canonicalPath.toLowerCase(),
      additionalRoot.toLowerCase(),
    ])
    expect(resolution.state.environment.config.permissionProfile).toMatchObject({
      activePermissionProfile: {
        id: 'custom-workspace',
        extends: ':workspace',
      },
      profileWorkspaceRoots: [additionalRoot],
    })
    expect(resolution.state.workspaceIdentitySnapshots).toHaveLength(2)
    for (const identitySnapshot of resolution.state.workspaceIdentitySnapshots) {
      expect(identitySnapshot.protectedMetadata).toEqual([])
    }
    const additionalSnapshot = resolution.state.workspaceIdentitySnapshots.find((candidate) => (
      candidate.workspaceRoot.toLowerCase() === additionalRoot.toLowerCase()
    ))
    expect(additionalSnapshot?.protectedMetadata).toEqual([])
    expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)

    fs.renameSync(path.join(additionalRoot, '.agents'), path.join(additionalRoot, '.agents-original'))
    fs.mkdirSync(path.join(additionalRoot, '.agents'))
    expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)
  })

  it('does not recursively reapply metadata defaults inside an explicit metadata write', async () => {
    const root = workspaceRoot()
    const writableMetadataRoot = path.join(root, '.codex')
    for (const name of PROTECTED_METADATA_NAMES) {
      fs.mkdirSync(path.join(writableMetadataRoot, name))
    }
    const binding = workspaceBinding(root)
    const catalogSnapshot = await customReadCatalog({
      workspaceRoot: root,
      filesystem: { ':workspace_roots': { '.codex': 'write' } },
    })

    const resolution = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-explicit-metadata-write',
      workspaceBinding: binding,
      selection: customSelection(catalogSnapshot, binding),
      catalogSnapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    const metadataRootSnapshot = resolution.state.workspaceIdentitySnapshots.find((snapshot) => (
      snapshot.workspaceRoot.toLowerCase() === writableMetadataRoot.toLowerCase()
    ))
    expect(metadataRootSnapshot?.protectedMetadata).toEqual([])
    expect(resolution.state.permissionProfile.type).toBe('managed')
    if (resolution.state.permissionProfile.type !== 'managed'
      || resolution.state.permissionProfile.file_system.type !== 'restricted') return
    for (const name of PROTECTED_METADATA_NAMES) {
      const nestedMetadataPath = path.join(writableMetadataRoot, name).toLowerCase()
      expect(resolution.state.permissionProfile.file_system.entries).not.toContainEqual({
        path: { type: 'path', path: nestedMetadataPath },
        access: 'read',
        missing_path_behavior: 'skip',
      })
      expect(resolution.state.permissionProfile.file_system.entries.some((entry) => (
        entry.path.type === 'path'
        && entry.path.path.toLowerCase() === nestedMetadataPath
        && entry.access === 'read'
      ))).toBe(false)
    }
  })

  it('keeps the Turn available when an additional Codex writable root is missing', async () => {
    const mainRoot = workspaceRoot()
    const missingParent = temporaryRoot('missing-additional-parent')
    const missingAdditionalRoot = path.join(missingParent, 'not-created')
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: missingAdditionalRoot,
    })

    const resolution = createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-missing-additional-root',
      workspaceBinding: binding,
      selection: customSelection(snapshot, binding),
      catalogSnapshot: snapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.workspaceRoots).toContain(missingAdditionalRoot)
    expect(resolution.state.workspaceIdentitySnapshots.map((entry) => entry.workspaceRoot))
      .not.toContain(missingAdditionalRoot)
    expect(fs.existsSync(missingAdditionalRoot)).toBe(false)
  })

  it('rejects forged catalog snapshots and mismatched custom provenance', async () => {
    const mainRoot = workspaceRoot()
    const additionalRoot = protectedWritableRoot('provenance-additional')
    const binding = workspaceBinding(mainRoot)
    const snapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
    })
    const admittedSelection = customSelection(snapshot, binding)
    const create = (
      selectionValue: SessionPermissionProfileSelection,
      catalogSnapshot: unknown = snapshot,
    ) => createHbsTurnPermissionState({
      sessionId: binding.sessionId,
      turnId: 'turn-custom-provenance',
      workspaceBinding: binding,
      selection: selectionValue,
      catalogSnapshot,
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })

    expect(create(admittedSelection, { ...snapshot })).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_profile_snapshot_invalid',
    })
    for (const mismatch of [
      { profileDigest: `sha256:${'0'.repeat(64)}` as const },
      { compilerVersion: 'forged-compiler-version' },
      { workspaceBindingDigest: `sha256:${'1'.repeat(64)}` as const },
      { profileKind: 'built-in' as const },
    ]) {
      expect(create({ ...admittedSelection, ...mismatch })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'hbs_permission_turn_profile_snapshot_invalid',
      })
    }
  })

  it('keeps the admitted definition snapshot stable across a Host catalog reload', async () => {
    const mainRoot = workspaceRoot()
    const additionalRoot = protectedWritableRoot('reload-additional')
    const targetTemporaryRoot = temporaryRoot('reload-target-temp')
    const binding = workspaceBinding(mainRoot)
    const admittedSnapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
      description: 'definition-a',
    })
    const admittedSelection = customSelection(admittedSnapshot, binding)
    const reloadedSnapshot = await customCatalog({
      workspaceRoot: mainRoot,
      additionalWritableRoot: additionalRoot,
      description: 'definition-b',
    })
    expect(reloadedSnapshot.customProfiles['custom-workspace'].profileDigest)
      .not.toBe(admittedSelection.profileDigest)

    installHbsTrustedPermissionProfileCatalog({ status: 'ready', snapshot: reloadedSnapshot })
    try {
      const frozenAdmission = createHbsTurnPermissionState({
        sessionId: binding.sessionId,
        turnId: 'turn-before-reload',
        workspaceBinding: binding,
        selection: admittedSelection,
        catalogSnapshot: admittedSnapshot,
        platform: 'win32',
        sourceEnvironment: { TEMP: targetTemporaryRoot },
      })
      expect(frozenAdmission).toMatchObject({
        status: 'ready',
        state: {
          profileDigest: admittedSelection.profileDigest,
          catalogDigest: admittedSnapshot.catalogDigest,
        },
      })

      expect(createHbsTurnPermissionState({
        sessionId: binding.sessionId,
        turnId: 'turn-stale-selection-new-snapshot',
        workspaceBinding: binding,
        selection: admittedSelection,
        catalogSnapshot: reloadedSnapshot,
        platform: 'win32',
        sourceEnvironment: { TEMP: TEMPORARY_ROOT },
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'hbs_permission_turn_profile_snapshot_invalid',
      })
    } finally {
      installHbsTrustedPermissionProfileCatalog({
        status: 'ready',
        snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
      })
    }
  })

  it('requires the exact Main-issued WorkspaceBinding and rejects structural clones', () => {
    const binding = workspaceBinding(workspaceRoot())

    expect(createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-forged-binding',
      workspaceBinding: { ...binding },
      selection: selection(':read-only'),
      platform: 'win32',
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_workspace_invalid',
      details: [],
    })
  })

  it.each([
    { label: '.git directory', name: '.git' as const, materialization: 'directory' as const, expectedKind: 'directory' as const },
    { label: '.git file', name: '.git' as const, materialization: 'file' as const, expectedKind: 'file' as const },
    { label: 'missing .git', name: '.git' as const, materialization: 'missing' as const, expectedKind: null },
    { label: 'existing .agents', name: '.agents' as const, materialization: 'directory' as const, expectedKind: 'directory' as const },
    { label: 'missing .agents', name: '.agents' as const, materialization: 'missing' as const, expectedKind: null },
    { label: 'existing .codex', name: '.codex' as const, materialization: 'directory' as const, expectedKind: 'directory' as const },
    { label: 'missing .codex', name: '.codex' as const, materialization: 'missing' as const, expectedKind: null },
    { label: 'existing .hongbaoshu', name: '.hongbaoshu' as const, materialization: 'directory' as const, expectedKind: 'directory' as const },
    { label: 'missing .hongbaoshu', name: '.hongbaoshu' as const, materialization: 'missing' as const, expectedKind: null },
  ])('admits $label without materializing missing metadata', ({
    label,
    name,
    materialization,
    expectedKind,
  }) => {
    const root = workspaceRoot(false)
    const metadataPath = path.join(root, name)
    if (materialization === 'directory') fs.mkdirSync(metadataPath)
    if (materialization === 'file') fs.writeFileSync(metadataPath, 'not-a-git-pointer\n', 'utf8')
    const beforeEntries = workspaceDirectoryEntries(root)
    const binding = workspaceBinding(root)

    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: `turn-metadata-${label.replaceAll(' ', '-')}`,
      workspaceBinding: binding,
      selection: selection(':workspace'),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    expect(workspaceDirectoryEntries(root)).toEqual(beforeEntries)
    expect(fs.existsSync(path.join(root, '.config'))).toBe(false)
    if (resolution.status !== 'ready') return
    const protectedMetadata = resolution.state.workspaceIdentitySnapshots[0]?.protectedMetadata
    if (expectedKind === null) {
      expect(protectedMetadata).toEqual([])
    } else {
      expect(protectedMetadata).toEqual([
        expect.objectContaining({
          name,
          absolutePath: metadataPath,
          kind: expectedKind,
          role: 'namespace',
          access: 'read_only_carveout',
        }),
      ])
    }
    expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)
  })

  it('keeps skip-missing protection when an unpinned metadata junction disappears', () => {
    const root = workspaceRoot(false)
    const junctionTarget = temporaryRoot('metadata-junction-target')
    const metadataPath = path.join(root, '.agents')
    fs.symlinkSync(junctionTarget, metadataPath, 'junction')
    const binding = workspaceBinding(root)

    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-unpinned-metadata-junction',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.workspaceIdentitySnapshots[0]?.protectedMetadata).toEqual([])

    fs.unlinkSync(metadataPath)
    expect(fs.existsSync(metadataPath)).toBe(false)
    expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)
    expect(fs.existsSync(metadataPath)).toBe(false)

    const { permissionProfile } = resolution.state
    expect(permissionProfile).toMatchObject({
      type: 'managed',
      file_system: { type: 'restricted' },
    })
    if (permissionProfile.type !== 'managed' || permissionProfile.file_system.type !== 'restricted') {
      return
    }
    expect(permissionProfile.file_system.entries).toContainEqual({
      path: {
        type: 'special',
        value: { kind: 'project_roots', subpath: '.agents' },
      },
      access: 'read',
      missing_path_behavior: 'skip',
    })
  })

  it('issues native file authority for .git files above the historical 64 KiB cap', () => {
    const root = workspaceRoot(false)
    const gitPath = path.join(root, '.git')
    fs.writeFileSync(
      gitPath,
      Buffer.alloc(64 * 1024 + 1, 0x78),
    )
    const binding = workspaceBinding(root)

    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-oversized-git-file',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.state.workspaceIdentitySnapshots[0]?.protectedMetadata).toEqual([
      expect.objectContaining({
        absolutePath: gitPath,
        kind: 'file',
        access: 'read_only_carveout',
        identity: expect.objectContaining({ byteLength: 64 * 1024 + 1 }),
      }),
    ])
    expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)
    const { permissionProfile } = resolution.state
    expect(permissionProfile).toMatchObject({
      type: 'managed',
      file_system: { type: 'restricted' },
    })
    if (permissionProfile.type !== 'managed' || permissionProfile.file_system.type !== 'restricted') {
      return
    }
    expect(permissionProfile.file_system.entries).toContainEqual({
      path: {
        type: 'special',
        value: { kind: 'project_roots', subpath: '.git' },
      },
      access: 'read',
      missing_path_behavior: 'skip',
    })
  })

  it.each(['relative', 'absolute', 'malformed', 'missing-target'] as const)(
    'pins the official %s gitdir projection without filesystem side effects',
    (kind) => {
      const root = workspaceRoot(false)
      const gitFile = path.join(root, '.git')
      let gitdirTarget: string | undefined
      if (kind === 'relative') {
        gitdirTarget = path.join(root, 'relative-gitdir')
        fs.mkdirSync(gitdirTarget)
        fs.writeFileSync(gitFile, 'gitdir: relative-gitdir\n', 'utf8')
      } else if (kind === 'absolute') {
        gitdirTarget = temporaryRoot('absolute-gitdir')
        fs.writeFileSync(gitFile, `gitdir: ${gitdirTarget}\n`, 'utf8')
      } else if (kind === 'malformed') {
        fs.writeFileSync(gitFile, 'not-a-git-pointer\n', 'utf8')
      } else {
        fs.writeFileSync(gitFile, 'gitdir: missing-gitdir\n', 'utf8')
      }
      const beforeEntries = workspaceDirectoryEntries(root)
      const beforeTargetEntries = gitdirTarget
        ? workspaceDirectoryEntries(gitdirTarget)
        : undefined
      const binding = workspaceBinding(root)

      const resolution = createHbsTurnPermissionState({
        sessionId: 'session-1',
        turnId: `turn-gitfile-${kind}`,
        workspaceBinding: binding,
        selection: selection(':workspace'),
        platform: 'win32',
        sourceEnvironment: { TEMP: TEMPORARY_ROOT },
      })

      expect(resolution.status).toBe('ready')
      expect(workspaceDirectoryEntries(root)).toEqual(beforeEntries)
      if (gitdirTarget && beforeTargetEntries) {
        expect(workspaceDirectoryEntries(gitdirTarget)).toEqual(beforeTargetEntries)
      }
      if (resolution.status !== 'ready') return
      const protectedMetadata = resolution.state.workspaceIdentitySnapshots[0]?.protectedMetadata ?? []
      expect(protectedMetadata).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: '.git',
          absolutePath: gitFile,
          kind: 'file',
          role: 'namespace',
          access: 'read_only_carveout',
        }),
      ]))
      expect(protectedMetadata).toHaveLength(gitdirTarget ? 2 : 1)
      if (gitdirTarget) {
        expect(protectedMetadata).toEqual(expect.arrayContaining([
          expect.objectContaining({
            name: '.git',
            absolutePath: gitdirTarget,
            kind: 'directory',
            role: 'gitdir_target',
            access: 'read_only_carveout',
          }),
        ]))
      }
      expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)

      if (gitdirTarget) {
        const displacedTarget = `${gitdirTarget}-displaced`
        fs.renameSync(gitdirTarget, displacedTarget)
        createdRoots.push(displacedTarget)
        fs.mkdirSync(gitdirTarget)
        expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(false)
      }
    },
  )

  it.each([':read-only', ':workspace', ':danger-full-access'] as const)(
    'treats an ordinary workspace .config directory as ordinary data for %s',
    (profileId) => {
      const root = workspaceRoot()
      const configRoot = createOrdinaryWorkspaceConfig(root)
      const beforeEntries = workspaceDirectoryEntries(root)
      const binding = workspaceBinding(root)
      const resolution = createHbsTurnPermissionState({
        sessionId: 'session-1',
        turnId: `turn-ordinary-config-${profileId}`,
        workspaceBinding: binding,
        selection: selection(profileId),
        platform: 'win32',
        sourceEnvironment: { TEMP: TEMPORARY_ROOT },
      })

      expect(resolution.status).toBe('ready')
      expect(workspaceDirectoryEntries(root)).toEqual(beforeEntries)
      if (resolution.status !== 'ready') return
      expect(resolution.state.workspaceIdentitySnapshots.flatMap((snapshot) => (
        snapshot.protectedMetadata.map((metadata) => metadata.absolutePath)
      ))).not.toContain(configRoot)
      if (resolution.state.permissionProfile.type === 'managed'
        && resolution.state.permissionProfile.file_system.type === 'restricted') {
        expect(resolution.state.permissionProfile.file_system.entries).not.toEqual(
          expect.arrayContaining([expect.objectContaining({
            path: { type: 'path', path: configRoot },
          })]),
        )
      }
      expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)

      fs.renameSync(configRoot, `${configRoot}-displaced`)
      fs.mkdirSync(configRoot)
      expect(revalidateHbsTurnPermissionStateFilesystem(resolution.state)).toBe(true)
    },
  )

  it('does not fail Turn admission for an ordinary linked .config path', () => {
    const root = workspaceRoot()
    const target = temporaryRoot('ordinary-config-link-target')
    const targetConfig = createOrdinaryWorkspaceConfig(target)
    fs.symlinkSync(targetConfig, path.join(root, '.config'), 'junction')
    const beforeEntries = workspaceDirectoryEntries(root)
    const binding = workspaceBinding(root)

    for (const profileId of [':read-only', ':workspace'] as const) {
      const resolution = createHbsTurnPermissionState({
        sessionId: 'session-1',
        turnId: `turn-linked-config-${profileId}`,
        workspaceBinding: binding,
        selection: selection(profileId),
        platform: 'win32',
        sourceEnvironment: { TEMP: TEMPORARY_ROOT },
      })
      expect(resolution.status).toBe('ready')
      if (resolution.status !== 'ready') continue
      expect(resolution.state.workspaceIdentitySnapshots.flatMap((snapshot) => (
        snapshot.protectedMetadata.map((metadata) => metadata.absolutePath)
      ))).not.toContain(path.join(root, '.config'))
    }
    expect(workspaceDirectoryEntries(root)).toEqual(beforeEntries)
  })

  it.each([
    { label: 'absolute child read', filesystem: (root: string) => ({ [path.join(root, '.config', 'settings.json')]: 'read' }) },
    { label: 'absolute child write', filesystem: (root: string) => ({ [path.join(root, '.config', 'cache')]: 'write' }) },
    { label: 'project child read', filesystem: () => ({ ':workspace_roots': { '.config/settings.json': 'read' } }) },
    { label: 'project child write', filesystem: () => ({ ':workspace_roots': { '.config/cache': 'write' } }) },
  ])('accepts a custom $label grant for ordinary .config data', async ({ filesystem }) => {
    const root = workspaceRoot()
    createOrdinaryWorkspaceConfig(root)
    fs.mkdirSync(path.join(root, '.config', 'cache'))
    const beforeEntries = workspaceDirectoryEntries(root)
    const binding = workspaceBinding(root)
    const catalogSnapshot = await customReadCatalog({
      workspaceRoot: root,
      filesystem: filesystem(root),
    })

    const resolution = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-ordinary-config-grant',
      workspaceBinding: binding,
      catalogSnapshot,
      selection: customSelection(catalogSnapshot, binding),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })

    expect(resolution.status).toBe('ready')
    expect(workspaceDirectoryEntries(root)).toEqual(beforeEntries)
    if (resolution.status !== 'ready') return
    expect(resolution.state.workspaceIdentitySnapshots.flatMap((snapshot) => (
      snapshot.protectedMetadata.map((metadata) => metadata.absolutePath)
    ))).not.toContain(path.join(root, '.config'))
  })

  it('invalidates the Turn when the workspace directory object is replaced', () => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    const ready = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-before-workspace-drift',
      workspaceBinding: binding,
      selection: selection(':read-only'),
      platform: 'win32',
    })
    if (ready.status !== 'ready') throw new Error(ready.reasonCode)

    const displacedRoot = `${root}-original`
    fs.renameSync(root, displacedRoot)
    createdRoots.push(displacedRoot)
    fs.mkdirSync(root)

    expect(revalidateHbsTurnPermissionStateFilesystem(ready.state)).toBe(false)
    const afterDrift = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-after-workspace-drift',
      workspaceBinding: binding,
      selection: selection(':read-only'),
      platform: 'win32',
    })
    expect(afterDrift.status).toBe('ready')
  })

  it('invalidates the Turn when captured protected metadata identity drifts', () => {
    const root = workspaceRoot()
    const binding = workspaceBinding(root)
    const ready = createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-metadata-drift',
      workspaceBinding: binding,
      selection: selection(':workspace'),
      platform: 'win32',
      sourceEnvironment: { TEMP: TEMPORARY_ROOT },
    })
    if (ready.status !== 'ready') throw new Error(ready.reasonCode)

    fs.renameSync(path.join(root, '.git'), path.join(root, '.git-original'))
    fs.mkdirSync(path.join(root, '.git'))

    expect(revalidateHbsTurnPermissionStateFilesystem(ready.state)).toBe(false)
    expect(ready.state.permissionProfile).toMatchObject({
      type: 'managed',
      file_system: {
        entries: expect.arrayContaining([{
          path: {
            type: 'special',
            value: { kind: 'project_roots', subpath: '.git' },
          },
          access: 'read',
          missing_path_behavior: 'skip',
        }]),
      },
    })
  })

  it('rejects cloned or structurally forged turn states', () => {
    const state = readyState(':workspace')
    const clone = { ...state }
    const wrongPrincipalClone = {
      ...state,
      principalId: 'subagent:forged',
    } as unknown as Readonly<HbsTurnPermissionState>
    const serializedClone = JSON.parse(JSON.stringify(state)) as unknown

    expect(isIssuedHbsTurnPermissionState(clone)).toBe(false)
    expect(isIssuedHbsTurnPermissionState(wrongPrincipalClone)).toBe(false)
    expect(isIssuedHbsTurnPermissionState(serializedClone)).toBe(false)
    expect(isIssuedHbsTurnPermissionState({
      ...serializedClone as Record<string, unknown>,
      stateDigest: state.stateDigest,
    })).toBe(false)
    expect(revalidateHbsTurnPermissionStateFilesystem(clone)).toBe(false)
    expect(revalidateHbsTurnPermissionStateFilesystem(wrongPrincipalClone)).toBe(false)
  })

  it('fails closed on unsupported platforms and on a session mismatch', () => {
    expect(createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-1',
      workspaceBinding: {},
      selection: selection(':workspace'),
      platform: 'freebsd',
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_windows_required',
      details: [],
    })
    const binding = workspaceBinding(workspaceRoot())
    expect(createHbsTurnPermissionState({
      sessionId: 'session-1',
      turnId: 'turn-1',
      workspaceBinding: binding,
      selection: selection(':workspace', 'different-session'),
      platform: 'win32',
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_session_mismatch',
      details: [],
    })
  })

  it('reuses settled file-identity digests during synchronous turn revalidation while failing closed on content edits', async () => {
    const root = workspaceRoot(false)
    const gitdir = path.join(root, '.worktree-gitdir')
    fs.mkdirSync(gitdir)
    const gitFile = path.join(root, '.git')
    fs.writeFileSync(gitFile, `gitdir: ${gitdir}\n`, 'utf8')
    await new Promise(resolve => setTimeout(resolve, 280))

    const outcome = createHbsTurnPermissionState({
      sessionId: 'session-settled-gitfile',
      turnId: 'turn-settled-gitfile',
      workspaceBinding: workspaceBinding(root, 'session-settled-gitfile'),
      selection: selection(':workspace', 'session-settled-gitfile'),
      platform: 'win32',
    })
    expect(outcome.status).toBe('ready')
    if (outcome.status !== 'ready') return

    const readSyncSpy = vi.spyOn(fs, 'readSync')
    try {
      expect(revalidateHbsTurnPermissionStateFilesystem(outcome.state)).toBe(true)
      expect(revalidateHbsTurnPermissionStateFilesystem(outcome.state)).toBe(true)
      expect(readSyncSpy).not.toHaveBeenCalled()
    } finally {
      readSyncSpy.mockRestore()
    }

    fs.writeFileSync(gitFile, `gitdir: ${gitdir} \n`, 'utf8')
    expect(revalidateHbsTurnPermissionStateFilesystem(outcome.state)).toBe(false)
  })
})
