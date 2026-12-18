// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY } from '@shared/permissions/permissionProfiles'

interface TestSessionRow {
  metadataJson: string | null
  instanceId: string | null
  updatedAt: number
}

const database = vi.hoisted(() => {
  const sessions = new Map<string, TestSessionRow>()
  const delegations = new Map<string, { id: string; parentSessionId: string; rootSessionId: string }>()
  const delegatedModes = new Map<string, 'request' | 'approve_for_me'>()
  const updateRuns: Array<{
    sessionId: string
    instanceId: string
    metadataJson: string
    updatedAt: number
  }> = []
  let beforeUpdateRun: (() => void) | undefined
  let failInstanceReads = false

  const db = {
    prepare: vi.fn((sql: string) => {
      if (sql.includes('SELECT session_security_instances.instance_id AS instanceId')) {
        return {
          get: vi.fn((sessionId: string) => {
            if (failInstanceReads) throw new Error('database unavailable')
            const instanceId = sessions.get(sessionId)?.instanceId
            return instanceId ? { instanceId } : undefined
          }),
        }
      }
      if (sql.includes("sqlite_master") && sql.includes("agent_tasks")) return { get: vi.fn(() => ({ present: 1 })) }
      if (sql.includes('FROM agent_tasks WHERE child_session_id')) return { get: vi.fn((id: string) => delegations.get(id)) }
      if (sql.includes('SELECT metadata AS metadataJson FROM sessions')) {
        return {
          get: vi.fn((sessionId: string) => {
            const row = sessions.get(sessionId)
            return row ? { metadataJson: row.metadataJson } : undefined
          }),
        }
      }
      if (sql.includes('SELECT sessions.metadata AS metadataJson')) {
        return {
          get: vi.fn((sessionId: string) => {
            const row = sessions.get(sessionId)
            return row
              ? {
                  metadataJson: row.metadataJson,
                  sessionInstanceId: row.instanceId,
                }
              : undefined
          }),
        }
      }
      if (sql.includes('SELECT metadata FROM sessions WHERE id = ?')) {
        return {
          get: vi.fn((sessionId: string) => {
            const row = sessions.get(sessionId)
            return row ? { metadata: row.metadataJson } : undefined
          }),
        }
      }
      if (sql.startsWith('SELECT EXISTS (SELECT 1 FROM main.hbs_harness_core_')) return { pluck: () => ({ get: () => 0 }) }
      if (sql.includes('FROM sqlite_schema')) {
        return { get: vi.fn(() => undefined) }
      }
      if (sql.includes('UPDATE sessions')) {
        return {
          run: vi.fn((
            metadataJson: string,
            updatedAt: number,
            sessionId: string,
            expectedMetadataJson: string | null,
            instanceId: string,
          ) => {
            const hook = beforeUpdateRun
            beforeUpdateRun = undefined
            hook?.()
            updateRuns.push({ sessionId, instanceId, metadataJson, updatedAt })
            const row = sessions.get(sessionId)
            if (
              !row
              || row.instanceId !== instanceId
              || row.metadataJson !== expectedMetadataJson
            ) return { changes: 0 }
            row.metadataJson = metadataJson
            row.updatedAt = updatedAt
            return { changes: 1 }
          }),
        }
      }
      throw new Error(`Unexpected SQL in profile-state test: ${sql}`)
    }),
    transaction: vi.fn((work: () => unknown) => Object.assign(
      () => work(),
      { immediate: () => work() },
    )),
  }

  const getDb = vi.fn(() => db)
  const getSessionMetadata = vi.fn((sessionId: string) => {
    const raw = sessions.get(sessionId)?.metadataJson
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null
    } catch {
      return null
    }
  })

  return {
    sessions,
    delegations,
    delegatedModes,
    updateRuns,
    db,
    getDb,
    getSessionMetadata,
    setBeforeUpdateRun(hook: (() => void) | undefined) {
      beforeUpdateRun = hook
    },
    setFailInstanceReads(value: boolean) {
      failInstanceReads = value
    },
  }
})

vi.mock('../../persistence/database/app-database', () => ({
  getDb: database.getDb,
  getSessionMetadata: database.getSessionMetadata,
}))
vi.mock('../../persistence/database/agent-task-store', async original => ({
  ...await original<typeof import('../../persistence/database/agent-task-store')>(),
  AgentTaskStore: class { findChild(id: string) { return { settings: { subagent: { permissionMode: database.delegatedModes.get(id) } } } } },
}))

import {
  digestMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
  revalidateMainHbsWorkspaceBinding,
  type HbsMainWorkspaceBinding,
} from './main-workspace-binding'
import {
  issueHbsProfileSelectionConfirmation,
  type HbsProfileSelectionIntent,
} from './profile-selection-confirmation'
import {
  captureHbsSessionSecurityInstanceSnapshot,
  isIssuedHbsSessionSecurityInstanceSnapshot,
  revalidateHbsSessionSecurityInstanceSnapshot,
} from './session-security-instance'
import {
  commitConfirmedSessionPermissionProfileChange,
  prepareSessionPermissionProfileChange,
  projectConfirmedWorkspaceReviewerModeFromMetadata,
  resolveDefaultPermissionProfileSelection,
  resolveSessionPermissionProfileSelection,
} from './session-permission-profile-state'
import { createHbsTurnPermissionState } from './test-support/create-turn-permission-state'
import {
  DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
  describeHbsTrustedPermissionProfile,
  loadHbsTrustedPermissionProfileCatalog,
  type HbsTrustedPermissionProfileCatalogSnapshot,
} from './trusted-permission-profile-catalog'
import { installHbsTrustedPermissionProfileCatalog } from './trusted-permission-profile-catalog-host'

const CONFIRMED_AT = new Date('2026-08-11T01:02:03.000Z')
const createdRoots: string[] = []

const DEFAULT_CATALOG = DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT

function profileDefinition(
  profileId: string,
  catalogSnapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot> = DEFAULT_CATALOG,
) {
  const descriptor = describeHbsTrustedPermissionProfile(catalogSnapshot, profileId)
  if (!descriptor) throw new Error(`Missing test profile ${profileId}`)
  return {
    expectedCatalogDigest: catalogSnapshot.catalogDigest,
    expectedProfileDigest: descriptor.profileDigest,
    catalogSnapshot,
  }
}

function selectionProvenance(
  profileId: string,
  catalogSnapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot> = DEFAULT_CATALOG,
) {
  const descriptor = describeHbsTrustedPermissionProfile(catalogSnapshot, profileId)
  if (!descriptor) throw new Error(`Missing test profile ${profileId}`)
  return {
    approvalPolicy: profileId === ':danger-full-access'
      ? 'never' as const
      : 'on-request' as const,
    approvalReviewer: 'user' as const,
    ...(profileId === ':danger-full-access'
      ? { modeId: 'full_access' as const }
      : profileId === ':workspace'
        ? { modeId: 'request' as const }
        : {}),
    profileKind: descriptor.kind,
    profileDigest: descriptor.profileDigest,
    compilerVersion: descriptor.compilerVersion,
    executionStatus: 'ready' as const,
  }
}

async function loadCustomCatalog(
  permissions: Record<string, unknown>,
  defaultPermissions = ':workspace',
): Promise<Readonly<HbsTrustedPermissionProfileCatalogSnapshot>> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-session-profile-v3-'))
  createdRoots.push(root)
  const securityRoot = path.join(root, 'security')
  const workspaceRoot = path.join(root, 'catalog-workspace')
  const catalogPath = path.join(securityRoot, 'permission-profiles.json')
  fs.mkdirSync(securityRoot, { recursive: true })
  fs.mkdirSync(workspaceRoot, { recursive: true })
  fs.writeFileSync(catalogPath, JSON.stringify({
    permissions,
    default_permissions: defaultPermissions,
  }))
  const loaded = await loadHbsTrustedPermissionProfileCatalog({
    securityRoot,
    catalogPath,
    workspaceRoots: [workspaceRoot],
    generation: createdRoots.length,
    loadedAt: '2026-08-11T01:00:00.000Z',
  })
  if (loaded.status !== 'ready') throw new Error(loaded.reasonCode)
  return loaded.snapshot
}

function issueWorkspaceBinding(
  sessionId: string,
  workspaceId = `workspace-${sessionId}`,
): Readonly<HbsMainWorkspaceBinding> {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-session-binding-'))
  createdRoots.push(workspaceRoot)
  return issueWorkspaceBindingAt(sessionId, workspaceRoot, workspaceId)
}

function issueWorkspaceBindingAt(
  sessionId: string,
  workspaceRoot: string,
  workspaceId = `workspace-${sessionId}`,
): Readonly<HbsMainWorkspaceBinding> {
  const resolution = resolveMainHbsWorkspaceBinding({
    sessionId,
    selectors: [workspaceRoot],
    registeredWorkspaces: [{ id: workspaceId, path: workspaceRoot, sessionId }],
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.binding
}

function putSession(
  sessionId: string,
  metadata: Record<string, unknown> = {},
  instanceId = `instance-${sessionId}`,
): void {
  database.sessions.set(sessionId, {
    metadataJson: JSON.stringify(metadata),
    instanceId,
    updatedAt: 0,
  })
}

function readMetadata(sessionId: string): Record<string, unknown> {
  const raw = database.sessions.get(sessionId)?.metadataJson
  if (!raw) throw new Error(`Missing metadata for ${sessionId}`)
  return JSON.parse(raw) as Record<string, unknown>
}

function prepareChange(
  sessionId: string,
  targetProfileId: string,
  expectedRevision: number,
  catalogSnapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot> = DEFAULT_CATALOG,
  workspaceBinding?: Readonly<HbsMainWorkspaceBinding>,
): Readonly<HbsProfileSelectionIntent> {
  const definition = profileDefinition(targetProfileId, catalogSnapshot)
  const preparation = prepareSessionPermissionProfileChange({
    sessionId,
    profileId: targetProfileId,
    expectedRevision,
    ...definition,
    ...(workspaceBinding
      ? {
          workspaceBinding,
          expectedWorkspaceBindingDigest: digestMainHbsWorkspaceBinding(workspaceBinding),
        }
      : {}),
  })
  if (preparation.status !== 'prepared') {
    throw new Error(`Expected prepared change, received ${preparation.status}`)
  }
  return preparation.intent
}

function confirmIntent(
  intent: Readonly<HbsProfileSelectionIntent>,
  confirmedAt = CONFIRMED_AT,
) {
  const confirmation = issueHbsProfileSelectionConfirmation({
    intent,
    parentWindow: Object.freeze({ kind: 'window' }),
    webContents: Object.freeze({ kind: 'web-contents' }),
    mainFrame: Object.freeze({ kind: 'main-frame' }),
    confirmationId: 'confirmation-1',
    confirmedAt,
  })
  if (!confirmation) throw new Error('Expected confirmation issuance')
  return confirmation
}

describe('session permission profile state', () => {
  beforeEach(() => {
    installHbsTrustedPermissionProfileCatalog({ status: 'ready', snapshot: DEFAULT_CATALOG })
    database.sessions.clear()
    database.delegations.clear()
    database.delegatedModes.clear()
    database.updateRuns.splice(0)
    database.setBeforeUpdateRun(undefined)
    vi.clearAllMocks()
  })

  afterEach(() => {
    for (const root of createdRoots.splice(0).reverse()) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('inherits the current parent mode without trusting child metadata', () => {
    putSession('parent', { codexPermissionModeSeedV1: { schemaVersion: 1, modeId: 'request' } })
    putSession('child', { codexPermissionModeSeedV1: { schemaVersion: 1, modeId: 'approve_for_me' } })
    database.delegations.set('child', { id: 'task', parentSessionId: 'parent', rootSessionId: 'parent' })
    const context = { defaultProfileId: ':workspace', defaultApprovalReviewer: 'reviewer' }
    expect(resolveSessionPermissionProfileSelection('child', context)).toMatchObject({ status: 'ready', selection: { sessionId: 'child', approvalReviewer: 'user' } })
    putSession('parent', { codexPermissionModeSeedV1: { schemaVersion: 1, modeId: 'approve_for_me' } })
    expect(resolveSessionPermissionProfileSelection('child', context)).toMatchObject({ status: 'ready', selection: { sessionId: 'child', approvalReviewer: 'reviewer' } })
    database.sessions.delete('parent')
    expect(resolveSessionPermissionProfileSelection('child', context).status).toBe('unavailable')
  })

  it('rejects a corrupt delegation cycle instead of resolving a default permission', () => {
    putSession('child', {})
    database.delegations.set('child', { id: 'task', parentSessionId: 'child', rootSessionId: 'child' })
    expect(resolveSessionPermissionProfileSelection('child').status).toBe('unavailable')
  })
  it('propagates Full Access to delegated children and applies child ceilings under restricted parents', () => {
    putSession('root', { [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { schemaVersion: 1, profileId: ':danger-full-access', revision: 4, selectedAt: '2026-08-10T10:00:00.000Z' } })
    putSession('child', {}); putSession('grandchild', {})
    database.delegations.set('child', { id: 't1', parentSessionId: 'root', rootSessionId: 'root' })
    database.delegations.set('grandchild', { id: 't2', parentSessionId: 'child', rootSessionId: 'root' })
    database.delegatedModes.set('child', 'request')
    database.delegatedModes.set('grandchild', 'approve_for_me')
    expect(resolveSessionPermissionProfileSelection('child')).toMatchObject({ status: 'ready', selection: { profileId: ':danger-full-access', approvalPolicy: 'never', approvalReviewer: 'user', modeId: 'full_access' } })
    expect(resolveSessionPermissionProfileSelection('grandchild')).toMatchObject({ status: 'ready', selection: { profileId: ':danger-full-access', approvalPolicy: 'never', approvalReviewer: 'user', modeId: 'full_access' } })
    putSession('root', {})
    const reviewerContext = { defaultProfileId: ':workspace' as const, defaultApprovalReviewer: 'reviewer' as const }
    expect(resolveSessionPermissionProfileSelection('child', reviewerContext)).toMatchObject({ status: 'ready', selection: { profileId: ':workspace', approvalPolicy: 'on-request', approvalReviewer: 'user', modeId: 'request' } })
    expect(resolveSessionPermissionProfileSelection('grandchild', reviewerContext)).toMatchObject({ status: 'ready', selection: { profileId: ':workspace', approvalReviewer: 'user', modeId: 'request' } })
    database.delegatedModes.set('child', 'approve_for_me')
    expect(resolveSessionPermissionProfileSelection('grandchild', reviewerContext)).toMatchObject({ status: 'ready', selection: { profileId: ':workspace', approvalReviewer: 'reviewer', modeId: 'approve_for_me' } })
    putSession('root', { [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { schemaVersion: 1, profileId: ':read-only', revision: 5, selectedAt: '2026-08-10T10:00:00.000Z' } })
    expect(resolveSessionPermissionProfileSelection('grandchild')).toMatchObject({ status: 'ready', selection: { profileId: ':read-only', approvalReviewer: 'user' } })
  })

  it.each([
    { profileId: ':workspace', policy: 'on-request', reviewer: 'user', modeId: 'request' },
    { profileId: ':workspace', policy: 'on-request', reviewer: 'reviewer', modeId: 'approve_for_me' },
    { profileId: ':read-only', policy: 'on-request', reviewer: 'user', modeId: undefined },
    { profileId: ':danger-full-access', policy: 'never', reviewer: 'user', modeId: 'full_access' },
  ])('previews the persisted $profileId / $reviewer default without accessing session storage', ({
    profileId, policy, reviewer, modeId,
  }) => {
    const result = resolveDefaultPermissionProfileSelection({
      defaultModeId: reviewer === 'reviewer' ? 'approve_for_me' : 'request',
      defaultProfileId: profileId,
      defaultApprovalPolicy: policy,
      defaultApprovalReviewer: reviewer,
    })

    expect(result).toMatchObject({
      status: 'ready',
      selection: {
        profileId,
        approvalPolicy: policy,
        approvalReviewer: reviewer,
        revision: 0,
        source: 'default',
      },
    })
    if (result.status !== 'ready') throw new Error(result.reasonCode)
    expect(result.selection.modeId).toBe(modeId)
    expect(result.selection).not.toHaveProperty('sessionId')
    expect(database.getDb).not.toHaveBeenCalled()
  })

  it.each(['request', undefined])(
    'matches the new-session reviewer seed when the configured mode is %s',
    (defaultModeId) => {
      const context = {
        defaultModeId,
        defaultProfileId: ':workspace',
        defaultApprovalReviewer: 'reviewer',
      }
      const preview = resolveDefaultPermissionProfileSelection(context)
      expect(database.getDb).not.toHaveBeenCalled()
      putSession('new-session', {
        codexPermissionModeSeedV1: { schemaVersion: 1, modeId: 'request' },
      })
      const session = resolveSessionPermissionProfileSelection('new-session', context)

      expect(preview).toMatchObject({
        status: 'ready',
        selection: { approvalReviewer: 'user', modeId: 'request' },
      })
      if (preview.status !== 'ready' || session.status !== 'ready') {
        throw new Error('Expected preview and new session to resolve')
      }
      expect(session.selection).toEqual({ ...preview.selection, sessionId: 'new-session' })
      expect(database.updateRuns).toHaveLength(0)
    },
  )

  it('previews custom defaults through the same catalog resolver', async () => {
    const catalogSnapshot = await loadCustomCatalog({
      'team-safe': { extends: ':read-only', description: 'Team read-only profile' },
    }, 'team-safe')

    const preview = resolveDefaultPermissionProfileSelection({ catalogSnapshot })

    expect(preview).toMatchObject({
      status: 'ready',
      selection: { profileId: 'team-safe', profileKind: 'custom', source: 'default' },
    })
    expect(database.getDb).not.toHaveBeenCalled()
  })

  it('defaults a session without project trust to stable :read-only revision zero', () => {
    putSession('session-1', { unrelated: 'preserved' })

    const resolution = resolveSessionPermissionProfileSelection(' session-1 ')

    expect(resolution).toEqual({
      status: 'ready',
      selection: {
        schemaVersion: 1,
        sessionId: 'session-1',
        profileId: ':read-only',
        ...selectionProvenance(':read-only'),
        revision: 0,
        source: 'default',
        profileSelectionSource: 'implicit-default',
      },
    })
    expect(database.getDb).toHaveBeenCalledTimes(1)
    expect(database.updateRuns).toHaveLength(0)
    expect(resolution.status === 'ready' && Object.isFrozen(resolution.selection)).toBe(true)
  })

  it('projects a one-time default migration only from confirmed v4 workspace selections', () => {
    const descriptor = describeHbsTrustedPermissionProfile(DEFAULT_CATALOG, ':workspace')!
    const confirmed = {
      schemaVersion: 4,
      profileId: ':workspace',
      profileKind: 'built-in',
      approvalReviewer: 'reviewer',
      revision: 3,
      selectedAt: '2026-08-14T01:00:00.000Z',
      authority: 'main-native-dialog-v2',
      profileDigest: descriptor.profileDigest,
      compilerVersion: descriptor.compilerVersion,
    }
    expect(projectConfirmedWorkspaceReviewerModeFromMetadata({
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: confirmed,
    })).toBe('approve_for_me')
    expect(projectConfirmedWorkspaceReviewerModeFromMetadata({
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        ...confirmed,
        profileId: ':danger-full-access',
      },
    })).toBeUndefined()
    expect(projectConfirmedWorkspaceReviewerModeFromMetadata({
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        ...confirmed,
        schemaVersion: 3,
        approvalReviewer: undefined,
      },
    })).toBeUndefined()
  })

  it('uses independent application reviewer defaults before a new session row exists', () => {
    expect(resolveSessionPermissionProfileSelection('session-default-reviewer', {
      defaultModeId: 'approve_for_me',
    })).toEqual({
      status: 'ready',
      selection: {
        schemaVersion: 1,
        sessionId: 'session-default-reviewer',
        profileId: ':read-only',
        approvalPolicy: 'on-request',
        approvalReviewer: 'reviewer',
        profileKind: 'built-in',
        profileDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        compilerVersion: DEFAULT_CATALOG.compilerVersion,
        executionStatus: 'ready',
        revision: 0,
        source: 'default',
        profileSelectionSource: 'implicit-default',
      },
    })

    expect(resolveSessionPermissionProfileSelection('session-default-reviewer-independent', {
      defaultModeId: 'request',
      defaultApprovalReviewer: 'reviewer',
    })).toMatchObject({
      status: 'ready',
      selection: {
        profileId: ':read-only',
        approvalReviewer: 'reviewer',
      },
    })

    expect(resolveSessionPermissionProfileSelection('session-default-reviewer', {
      defaultModeId: 'full_access',
    })).toMatchObject({
      status: 'ready',
      selection: {
        profileId: ':read-only',
        approvalReviewer: 'user',
      },
    })
  })

  it('freezes a safe default in session metadata and does not drift with global changes', () => {
    putSession('session-seeded-reviewer', {
      unrelated: 'preserved',
      codexPermissionModeSeedV1: {
        schemaVersion: 1,
        modeId: 'approve_for_me',
      },
    })

    for (const defaultModeId of ['request', 'approve_for_me', 'full_access']) {
      expect(resolveSessionPermissionProfileSelection('session-seeded-reviewer', {
        defaultModeId,
        defaultApprovalReviewer: 'user',
      })).toMatchObject({
        status: 'ready',
        selection: {
          profileId: ':read-only',
          approvalReviewer: 'reviewer',
          revision: 0,
          source: 'default',
        },
      })
    }

    putSession('legacy-unseeded-session', { unrelated: 'preserved' })
    expect(resolveSessionPermissionProfileSelection('legacy-unseeded-session', {
      defaultModeId: 'approve_for_me',
    })).toMatchObject({
      status: 'ready',
      selection: {
        approvalReviewer: 'reviewer',
      },
    })

    expect(resolveSessionPermissionProfileSelection('session-seeded-reviewer', {
      defaultModeId: 'request',
      defaultProfileId: ':danger-full-access',
    })).toMatchObject({
      status: 'ready',
      selection: {
        profileId: ':danger-full-access',
        approvalPolicy: 'never',
        approvalReviewer: 'user',
        modeId: 'full_access',
        revision: 0,
        source: 'default',
      },
    })
  })

  it('keeps an explicit session reviewer authoritative over the application preference', () => {
    const descriptor = describeHbsTrustedPermissionProfile(DEFAULT_CATALOG, ':workspace')!
    putSession('session-explicit-request', {
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 4,
        profileId: ':workspace',
        profileKind: 'built-in',
        approvalReviewer: 'user',
        revision: 3,
        selectedAt: '2026-08-14T01:00:00.000Z',
        authority: 'main-native-dialog-v2',
        profileDigest: descriptor.profileDigest,
        compilerVersion: descriptor.compilerVersion,
      },
    })

    expect(resolveSessionPermissionProfileSelection('session-explicit-request', {
      defaultModeId: 'approve_for_me',
    })).toMatchObject({
      status: 'ready',
      selection: {
        approvalReviewer: 'user',
        modeId: 'request',
        revision: 3,
        source: 'session-metadata',
      },
    })
  })

  it('migrates a legacy v1 Full Access selection without a second confirmation gate', () => {
    putSession('session-v1-danger', {
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 1,
        profileId: ':danger-full-access',
        revision: 4,
        selectedAt: '2026-08-10T10:00:00.000Z',
      },
    })

    expect(resolveSessionPermissionProfileSelection('session-v1-danger')).toMatchObject({
      status: 'ready',
      selection: {
        profileId: ':danger-full-access',
        approvalPolicy: 'never',
        approvalReviewer: 'user',
        modeId: 'full_access',
        revision: 4,
        source: 'session-metadata',
      },
    })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-v1-danger',
      profileId: ':workspace',
      expectedRevision: 4,
      ...profileDefinition(':workspace'),
    })).toMatchObject({ status: 'prepared' })
    expect(database.updateRuns).toHaveLength(0)
  })

  it('restores only an exact v2 Main-confirmed Full Access selection', () => {
    putSession('session-v2-danger', {
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 2,
        profileId: ':danger-full-access',
        revision: 7,
        selectedAt: '2026-08-11T01:00:00.000Z',
        authority: 'main-native-dialog-v1',
      },
    })

    expect(resolveSessionPermissionProfileSelection('session-v2-danger')).toEqual({
      status: 'ready',
      selection: {
        schemaVersion: 1,
        sessionId: 'session-v2-danger',
        profileId: ':danger-full-access',
        ...selectionProvenance(':danger-full-access'),
        revision: 7,
        selectedAt: '2026-08-11T01:00:00.000Z',
        source: 'session-metadata',
        profileSelectionSource: 'explicit',
      },
    })

    for (const invalidSelection of [
      { schemaVersion: 2, profileId: ':danger-full-access', revision: 7, selectedAt: '2026-08-11T01:00:00.000Z' },
      { schemaVersion: 2, profileId: ':danger-full-access', revision: 7, selectedAt: '2026-08-11T01:00:00.000Z', authority: 'renderer-dialog' },
      { schemaVersion: 2, profileId: ':danger-full-access', revision: 7, selectedAt: '2026-08-11T01:00:00.000Z', authority: 'main-native-dialog-v1', forged: true },
    ]) {
      putSession('session-invalid-v2', { [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: invalidSelection })
      expect(resolveSessionPermissionProfileSelection('session-invalid-v2')).toEqual({
        status: 'unavailable', reasonCode: 'hbs_permission_session_profile_invalid',
      })
    }
  })

  it('requires an exact expected revision and exposes every stable built-in profile', () => {
    putSession('session-revision')

    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-revision', profileId: ':danger-full-access', expectedRevision: -1,
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_profile_expected_revision_invalid' })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-revision', profileId: ':danger-full-access', expectedRevision: 1, ...profileDefinition(':danger-full-access'),
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_profile_revision_conflict' })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-revision', profileId: ':read-only', expectedRevision: 0, ...profileDefinition(':read-only'),
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_profile_not_user_selectable' })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-revision', profileId: ':workspace', expectedRevision: 0, ...profileDefinition(':workspace'),
    })).toMatchObject({ status: 'prepared', intent: { targetProfileId: ':workspace' } })

    putSession('session-unchanged', {
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 2, profileId: ':workspace', revision: 1, selectedAt: '2026-08-11T01:00:00.000Z', authority: 'main-native-dialog-v1',
      },
    })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-unchanged', profileId: ':workspace', expectedRevision: 1, ...profileDefinition(':workspace'),
    })).toEqual({
      status: 'unchanged',
      selection: {
        schemaVersion: 1, sessionId: 'session-unchanged', profileId: ':workspace',
        ...selectionProvenance(':workspace'), revision: 1, source: 'session-metadata',
        profileSelectionSource: 'explicit', selectedAt: '2026-08-11T01:00:00.000Z',
      },
    })
    expect(database.updateRuns).toHaveLength(0)
  })

  it('fails closed without writing when a stored revision reaches the safe-integer ceiling', () => {
    const ceilingSelection = {
      schemaVersion: 2, profileId: ':workspace', revision: Number.MAX_SAFE_INTEGER,
      selectedAt: '2026-08-11T01:00:00.000Z', authority: 'main-native-dialog-v1',
    }
    putSession('session-prepare-ceiling', { [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: ceilingSelection })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-prepare-ceiling', profileId: ':danger-full-access',
      expectedRevision: Number.MAX_SAFE_INTEGER, ...profileDefinition(':danger-full-access'),
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_session_profile_invalid' })

    putSession('session-commit-ceiling', { [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { ...ceilingSelection, revision: 1 } })
    const confirmation = confirmIntent(prepareChange('session-commit-ceiling', ':danger-full-access', 1))
    putSession('session-commit-ceiling', { [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: ceilingSelection })
    expect(commitConfirmedSessionPermissionProfileChange(confirmation)).toEqual({
      status: 'unavailable', reasonCode: 'hbs_permission_session_profile_invalid',
    })
    expect(database.updateRuns).toHaveLength(0)
  })

  it('commits a confirmed selection as v6 and preserves explicit profile provenance', () => {
    putSession('session-commit', {
      unrelated: Object.freeze({ keep: true }),
    })
    const intent = prepareChange('session-commit', ':danger-full-access', 0)

    const result = commitConfirmedSessionPermissionProfileChange(confirmIntent(intent))

    expect(result).toEqual({
      status: 'updated',
      selection: {
        schemaVersion: 1,
        sessionId: 'session-commit',
        profileId: ':danger-full-access',
        ...selectionProvenance(':danger-full-access'),
        revision: 1,
        selectedAt: CONFIRMED_AT.toISOString(),
        source: 'session-metadata',
        profileSelectionSource: 'explicit',
      },
    })
    expect(readMetadata('session-commit')).toEqual({
      unrelated: { keep: true },
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 6,
        profileId: ':danger-full-access',
        profileKind: 'built-in',
        approvalPolicy: 'never',
        approvalReviewer: 'user',
        profileSelectionSource: 'explicit',
        revision: 1,
        selectedAt: CONFIRMED_AT.toISOString(),
        authority: 'main-native-dialog-v2',
        profileDigest: selectionProvenance(':danger-full-access').profileDigest,
        compilerVersion: selectionProvenance(':danger-full-access').compilerVersion,
      },
    })
    expect(resolveSessionPermissionProfileSelection('session-commit')).toEqual({
      status: 'ready',
      selection: result.status === 'updated' ? result.selection : undefined,
    })
    expect(database.db.transaction).toHaveBeenCalledTimes(1)
  })

  it('rejects structural confirmation clones without burning the exact capability, then rejects replay', () => {
    putSession('session-capability')
    const confirmation = confirmIntent(
      prepareChange('session-capability', ':danger-full-access', 0),
    )

    expect(commitConfirmedSessionPermissionProfileChange({ ...confirmation })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_confirmation_aborted',
    })
    expect(commitConfirmedSessionPermissionProfileChange(confirmation).status).toBe('updated')
    expect(commitConfirmedSessionPermissionProfileChange(confirmation)).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_confirmation_aborted',
    })
    expect(database.updateRuns).toHaveLength(1)
  })

  it('persists Approve for Me as a reviewer-only workspace change with revision CAS', () => {
    const definition = profileDefinition(':workspace')
    const descriptor = describeHbsTrustedPermissionProfile(DEFAULT_CATALOG, ':workspace')!
    putSession('session-reviewer', {
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 6,
        profileId: ':workspace',
        profileKind: 'built-in',
        approvalPolicy: 'on-request',
        approvalReviewer: 'user',
        profileSelectionSource: 'explicit',
        revision: 1,
        selectedAt: '2026-08-14T03:00:00.000Z',
        authority: 'main-native-dialog-v2',
        profileDigest: descriptor.profileDigest,
        compilerVersion: descriptor.compilerVersion,
      },
    })
    const preparation = prepareSessionPermissionProfileChange({
      sessionId: 'session-reviewer',
      profileId: ':workspace',
      approvalReviewer: 'reviewer',
      expectedRevision: 1,
      ...definition,
    })
    expect(preparation).toMatchObject({
      status: 'prepared',
      selection: {
        profileId: ':workspace',
        approvalReviewer: 'user',
        modeId: 'request',
      },
      intent: {
        currentApprovalReviewer: 'user',
        targetApprovalReviewer: 'reviewer',
      },
    })
    if (preparation.status !== 'prepared') return

    const committed = commitConfirmedSessionPermissionProfileChange(
      confirmIntent(preparation.intent),
    )
    expect(committed).toMatchObject({
      status: 'updated',
      selection: {
        profileId: ':workspace',
        approvalReviewer: 'reviewer',
        modeId: 'approve_for_me',
        revision: 2,
        profileSelectionSource: 'explicit',
      },
    })
    expect(readMetadata('session-reviewer')).toMatchObject({
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 6,
        profileId: ':workspace',
        approvalPolicy: 'on-request',
        approvalReviewer: 'reviewer',
        profileSelectionSource: 'explicit',
        revision: 2,
      },
    })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-reviewer',
      profileId: ':workspace',
      approvalReviewer: 'user',
      expectedRevision: 0,
      ...definition,
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_revision_conflict',
    })
  })

  it('keeps the reviewer orthogonal to Full Access', () => {
    putSession('session-invalid-reviewer')

    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-invalid-reviewer',
      profileId: ':danger-full-access',
      approvalReviewer: 'reviewer',
      expectedRevision: 0,
      ...profileDefinition(':danger-full-access'),
    })).toMatchObject({
      status: 'prepared',
      intent: {
        targetProfileId: ':danger-full-access',
        targetApprovalPolicy: 'never',
        targetApprovalReviewer: 'reviewer',
      },
    })
    expect(database.updateRuns).toHaveLength(0)
  })

  it('detects a concurrent profile change with selection-digest CAS and burns the confirmation', () => {
    putSession('session-conflict')
    const confirmation = confirmIntent(
      prepareChange('session-conflict', ':danger-full-access', 0),
    )
    putSession('session-conflict', {
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 1,
        profileId: ':workspace',
        revision: 1,
        selectedAt: '2026-08-11T01:01:00.000Z',
      },
    })

    expect(commitConfirmedSessionPermissionProfileChange(confirmation)).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_revision_conflict',
    })
    expect(commitConfirmedSessionPermissionProfileChange(confirmation)).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_confirmation_aborted',
    })
    expect(database.updateRuns).toHaveLength(0)
  })

  it('uses selection-only CAS while preserving unrelated metadata changed after preparation', () => {
    putSession('session-unrelated', { unrelated: 'before' })
    const confirmation = confirmIntent(
      prepareChange('session-unrelated', ':danger-full-access', 0),
    )
    putSession('session-unrelated', {
      unrelated: 'newest',
      addedConcurrently: true,
    })

    expect(commitConfirmedSessionPermissionProfileChange(confirmation).status).toBe('updated')
    expect(readMetadata('session-unrelated')).toMatchObject({
      unrelated: 'newest',
      addedConcurrently: true,
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 6,
        profileId: ':danger-full-access',
        revision: 1,
      },
    })
  })

  it('fails closed when the session is deleted or deleted and recreated after confirmation', () => {
    putSession('session-deleted')
    const deletedConfirmation = confirmIntent(
      prepareChange('session-deleted', ':danger-full-access', 0),
    )
    database.sessions.delete('session-deleted')
    expect(commitConfirmedSessionPermissionProfileChange(deletedConfirmation)).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_not_found',
    })

    putSession('session-recreated', {}, 'instance-original')
    const recreatedConfirmation = confirmIntent(
      prepareChange('session-recreated', ':danger-full-access', 0),
    )
    putSession('session-recreated', {}, 'instance-recreated')
    expect(commitConfirmedSessionPermissionProfileChange(recreatedConfirmation)).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_instance_changed',
    })
    expect(database.updateRuns).toHaveLength(0)
  })

  it('keeps the conditional update fail closed if the session instance changes at the write boundary', () => {
    putSession('session-write-cas', {}, 'instance-original')
    const confirmation = confirmIntent(
      prepareChange('session-write-cas', ':danger-full-access', 0),
    )
    database.setBeforeUpdateRun(() => {
      putSession('session-write-cas', {}, 'instance-replaced')
    })

    expect(commitConfirmedSessionPermissionProfileChange(confirmation)).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_instance_changed',
    })
    expect(resolveSessionPermissionProfileSelection('session-write-cas')).toEqual({
      status: 'ready',
      selection: {
        schemaVersion: 1,
        sessionId: 'session-write-cas',
        profileId: ':read-only',
        ...selectionProvenance(':read-only'),
        revision: 0,
        source: 'default',
        profileSelectionSource: 'implicit-default',
      },
    })
  })

  it('persists a confirmed custom profile as v6 with exact profile, policy, reviewer, and workspace provenance', async () => {
    const sessionId = 'session-custom-v3'
    putSession(sessionId, { unrelated: 'preserved' })
    const catalogSnapshot = await loadCustomCatalog({
      dev: {
        extends: ':workspace',
        description: 'Development',
        filesystem: { ':workspace_roots': { cache: 'write' } },
      },
    })
    const workspaceBinding = issueWorkspaceBinding(sessionId)
    const workspaceBindingDigest = digestMainHbsWorkspaceBinding(workspaceBinding)
    const descriptor = describeHbsTrustedPermissionProfile(catalogSnapshot, 'dev')!

    const intent = prepareChange(sessionId, 'dev', 0, catalogSnapshot, workspaceBinding)
    const committed = commitConfirmedSessionPermissionProfileChange(
      confirmIntent(intent),
      { catalogSnapshot, workspaceBinding },
    )

    expect(committed).toMatchObject({
      status: 'updated',
      selection: {
        sessionId,
        profileId: 'dev',
        profileKind: 'custom',
        profileDigest: descriptor.profileDigest,
        compilerVersion: descriptor.compilerVersion,
        workspaceBindingDigest,
        executionStatus: 'ready',
        revision: 1,
        profileSelectionSource: 'explicit',
      },
    })
    expect(readMetadata(sessionId)).toEqual({
      unrelated: 'preserved',
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 6,
        profileId: 'dev',
        profileKind: 'custom',
        approvalPolicy: 'on-request',
        approvalReviewer: 'user',
        profileSelectionSource: 'explicit',
        revision: 1,
        selectedAt: CONFIRMED_AT.toISOString(),
        authority: 'main-native-dialog-v2',
        profileDigest: descriptor.profileDigest,
        compilerVersion: descriptor.compilerVersion,
        workspaceBindingDigest,
      },
    })
    expect(resolveSessionPermissionProfileSelection(sessionId, {
      catalogSnapshot,
      workspaceBinding,
    })).toEqual({
      status: 'ready',
      selection: committed.status === 'updated' ? committed.selection : undefined,
    })
  })

  it('applies a trusted custom definition update without a second confirmation', async () => {
    const sessionId = 'session-custom-definition-drift'
    putSession(sessionId)
    const firstCatalog = await loadCustomCatalog({ dev: { extends: ':workspace', filesystem: { ':workspace_roots': { cache: 'write' } } } })
    const changedCatalog = await loadCustomCatalog({ dev: { extends: ':workspace', filesystem: { ':workspace_roots': { cache: 'deny' } } } })
    const workspaceBinding = issueWorkspaceBinding(sessionId)
    const originalDescriptor = describeHbsTrustedPermissionProfile(firstCatalog, 'dev')!
    const changedDescriptor = describeHbsTrustedPermissionProfile(changedCatalog, 'dev')!
    expect(commitConfirmedSessionPermissionProfileChange(
      confirmIntent(prepareChange(sessionId, 'dev', 0, firstCatalog, workspaceBinding)),
      { catalogSnapshot: firstCatalog, workspaceBinding },
    ).status).toBe('updated')

    expect(resolveSessionPermissionProfileSelection(sessionId, { catalogSnapshot: changedCatalog, workspaceBinding })).toMatchObject({
      status: 'ready',
      selection: { profileId: 'dev', profileDigest: changedDescriptor.profileDigest, executionStatus: 'ready' },
    })
    expect(changedDescriptor.profileDigest).not.toBe(originalDescriptor.profileDigest)
    expect(prepareSessionPermissionProfileChange({
      sessionId, profileId: 'dev', expectedRevision: 1, ...profileDefinition('dev', changedCatalog),
      workspaceBinding, expectedWorkspaceBindingDigest: digestMainHbsWorkspaceBinding(workspaceBinding),
    })).toMatchObject({ status: 'unchanged', selection: { executionStatus: 'ready' } })
  })

  it('keeps a custom selection ready when the same registered path is recreated', async () => {
    const sessionId = 'session-custom-path-recreated'
    putSession(sessionId)
    const catalogSnapshot = await loadCustomCatalog({ dev: { extends: ':workspace' } })
    const workspaceBinding = issueWorkspaceBinding(sessionId)
    const workspaceBindingDigest = digestMainHbsWorkspaceBinding(workspaceBinding)
    expect(commitConfirmedSessionPermissionProfileChange(
      confirmIntent(prepareChange(sessionId, 'dev', 0, catalogSnapshot, workspaceBinding)),
      { catalogSnapshot, workspaceBinding },
    ).status).toBe('updated')

    const movedRoot = `${workspaceBinding.canonicalPath}-previous`
    fs.renameSync(workspaceBinding.canonicalPath, movedRoot)
    createdRoots.push(movedRoot)
    fs.mkdirSync(workspaceBinding.canonicalPath, { recursive: true })

    expect(revalidateMainHbsWorkspaceBinding(workspaceBinding)).toBe(true)
    expect(digestMainHbsWorkspaceBinding(workspaceBinding)).toBe(workspaceBindingDigest)
    expect(resolveSessionPermissionProfileSelection(sessionId, { catalogSnapshot, workspaceBinding })).toMatchObject({
      status: 'ready', selection: { workspaceBindingDigest, executionStatus: 'ready' },
    })
    expect(prepareSessionPermissionProfileChange({
      sessionId, profileId: 'dev', expectedRevision: 1, ...profileDefinition('dev', catalogSnapshot),
      workspaceBinding, expectedWorkspaceBindingDigest: workspaceBindingDigest,
    })).toMatchObject({ status: 'unchanged' })
  })

  it('fails closed for a deleted or invalid custom catalog but still allows switching to a built-in', async () => {
    const sessionId = 'session-custom-deleted'
    putSession(sessionId)
    const customCatalog = await loadCustomCatalog({ dev: { extends: ':workspace' } })
    const workspaceBinding = issueWorkspaceBinding(sessionId)
    expect(commitConfirmedSessionPermissionProfileChange(
      confirmIntent(prepareChange(sessionId, 'dev', 0, customCatalog, workspaceBinding)),
      { catalogSnapshot: customCatalog, workspaceBinding },
    ).status).toBe('updated')

    for (const catalogSnapshot of [DEFAULT_CATALOG, { ...DEFAULT_CATALOG }]) {
      expect(resolveSessionPermissionProfileSelection(sessionId, { catalogSnapshot, workspaceBinding })).toEqual({
        status: 'unavailable', reasonCode: 'hbs_permission_profile_catalog_unavailable',
      })
    }
    expect(prepareSessionPermissionProfileChange({
      sessionId, profileId: ':workspace', expectedRevision: 1, ...profileDefinition(':workspace'),
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_profile_catalog_unavailable' })
  })

  it('applies the current trusted workspace binding without a second confirmation', async () => {
    const sessionId = 'session-custom-workspace-drift'
    putSession(sessionId)
    const catalogSnapshot = await loadCustomCatalog({ dev: { extends: ':workspace' } })
    const originalBinding = issueWorkspaceBinding(sessionId, 'workspace-original')
    const changedBinding = issueWorkspaceBinding(sessionId, 'workspace-changed')
    expect(commitConfirmedSessionPermissionProfileChange(
      confirmIntent(prepareChange(sessionId, 'dev', 0, catalogSnapshot, originalBinding)),
      { catalogSnapshot, workspaceBinding: originalBinding },
    ).status).toBe('updated')

    expect(resolveSessionPermissionProfileSelection(sessionId, { catalogSnapshot, workspaceBinding: changedBinding })).toMatchObject({
      status: 'ready',
      selection: { executionStatus: 'ready', workspaceBindingDigest: digestMainHbsWorkspaceBinding(changedBinding) },
    })
    const definition = profileDefinition('dev', catalogSnapshot)
    expect(prepareSessionPermissionProfileChange({
      sessionId, profileId: 'dev', expectedRevision: 1, ...definition,
      workspaceBinding: changedBinding, expectedWorkspaceBindingDigest: digestMainHbsWorkspaceBinding(originalBinding),
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_profile_workspace_changed' })
    expect(prepareSessionPermissionProfileChange({
      sessionId, profileId: 'dev', expectedRevision: 1, ...definition,
      workspaceBinding: changedBinding, expectedWorkspaceBindingDigest: digestMainHbsWorkspaceBinding(changedBinding),
    })).toMatchObject({ status: 'unchanged' })
  })

  it('keeps a selected custom profile ready when only an unrelated profile changes', async () => {
    const sessionId = 'session-unrelated-profile-change'
    putSession(sessionId)
    const firstCatalog = await loadCustomCatalog({ dev: { extends: ':workspace' }, auxiliary: { extends: ':read-only', description: 'before' } })
    const changedCatalog = await loadCustomCatalog({ dev: { extends: ':workspace' }, auxiliary: { extends: ':read-only', description: 'after' } })
    const workspaceBinding = issueWorkspaceBinding(sessionId)
    expect(firstCatalog.catalogDigest).not.toBe(changedCatalog.catalogDigest)
    expect(describeHbsTrustedPermissionProfile(firstCatalog, 'dev')?.profileDigest)
      .toBe(describeHbsTrustedPermissionProfile(changedCatalog, 'dev')?.profileDigest)
    expect(commitConfirmedSessionPermissionProfileChange(
      confirmIntent(prepareChange(sessionId, 'dev', 0, firstCatalog, workspaceBinding)),
      { catalogSnapshot: firstCatalog, workspaceBinding },
    ).status).toBe('updated')

    expect(resolveSessionPermissionProfileSelection(sessionId, { catalogSnapshot: changedCatalog, workspaceBinding })).toMatchObject({
      status: 'ready', selection: { profileId: 'dev', executionStatus: 'ready' },
    })
  })

  it('burns confirmations when catalog, selected profile, or workspace CAS drifts', async () => {
    const baseCatalog = await loadCustomCatalog({ dev: { extends: ':workspace' }, auxiliary: { extends: ':read-only', description: 'before' } })
    const catalogOnlyDrift = await loadCustomCatalog({ dev: { extends: ':workspace' }, auxiliary: { extends: ':read-only', description: 'after' } })
    const profileDrift = await loadCustomCatalog({ dev: { extends: ':read-only' }, auxiliary: { extends: ':read-only', description: 'before' } })
    expect(describeHbsTrustedPermissionProfile(baseCatalog, 'dev')?.profileDigest)
      .toBe(describeHbsTrustedPermissionProfile(catalogOnlyDrift, 'dev')?.profileDigest)
    expect(describeHbsTrustedPermissionProfile(baseCatalog, 'dev')?.profileDigest)
      .not.toBe(describeHbsTrustedPermissionProfile(profileDrift, 'dev')?.profileDigest)

    for (const [suffix, commitCatalog] of [['catalog', catalogOnlyDrift], ['profile', profileDrift]] as const) {
      const sessionId = `session-confirmed-${suffix}-drift`
      putSession(sessionId)
      const workspaceBinding = issueWorkspaceBinding(sessionId)
      const confirmation = confirmIntent(prepareChange(sessionId, 'dev', 0, baseCatalog, workspaceBinding))
      expect(commitConfirmedSessionPermissionProfileChange(confirmation, { catalogSnapshot: commitCatalog, workspaceBinding })).toEqual({
        status: 'unavailable', reasonCode: 'hbs_permission_profile_definition_changed',
      })
      expect(commitConfirmedSessionPermissionProfileChange(confirmation, { catalogSnapshot: baseCatalog, workspaceBinding })).toEqual({
        status: 'unavailable', reasonCode: 'hbs_permission_profile_confirmation_aborted',
      })
    }

    const workspaceSessionId = 'session-confirmed-workspace-drift'
    putSession(workspaceSessionId)
    const originalBinding = issueWorkspaceBinding(workspaceSessionId, 'workspace-original')
    const changedBinding = issueWorkspaceBinding(workspaceSessionId, 'workspace-changed')
    const confirmation = confirmIntent(prepareChange(workspaceSessionId, 'dev', 0, baseCatalog, originalBinding))
    expect(commitConfirmedSessionPermissionProfileChange(confirmation, { catalogSnapshot: baseCatalog, workspaceBinding: changedBinding })).toEqual({
      status: 'unavailable', reasonCode: 'hbs_permission_profile_workspace_changed',
    })
    expect(database.updateRuns).toHaveLength(0)
  })

  it('fails closed for malformed metadata and invalid identities without persisting', () => {
    putSession('session-bad', {
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: {
        schemaVersion: 2, profileId: ':workspace', revision: 0, selectedAt: 'not-a-date', authority: 'main-native-dialog-v1',
      },
    })
    expect(resolveSessionPermissionProfileSelection('session-bad')).toEqual({
      status: 'unavailable', reasonCode: 'hbs_permission_session_profile_invalid',
    })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'session-bad', profileId: ':danger-full-access', expectedRevision: 0, ...profileDefinition(':danger-full-access'),
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_session_profile_invalid' })
    expect(resolveSessionPermissionProfileSelection('bad\0session')).toEqual({
      status: 'unavailable', reasonCode: 'hbs_permission_session_id_invalid',
    })
    expect(prepareSessionPermissionProfileChange({
      sessionId: 'missing-session', profileId: ':danger-full-access', expectedRevision: 0, ...profileDefinition(':danger-full-access'),
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_permission_session_not_found' })
    expect(database.updateRuns).toHaveLength(0)
  })

  it.skipIf(process.platform !== 'win32')('keeps an admitted Turn unchanged and applies a confirmed profile only to the next Turn', () => {
    const sessionId = 'session-turn-snapshot'
    putSession(sessionId, { unrelated: 'preserved' }, 'a'.repeat(32))
    const securityInstance = captureHbsSessionSecurityInstanceSnapshot(sessionId)
    if (securityInstance.status !== 'ready') throw new Error(securityInstance.reasonCode)
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-turn-profile-snapshot-'))
    createdRoots.push(workspaceRoot)
    for (const name of ['.git', '.agents', '.codex']) fs.mkdirSync(path.join(workspaceRoot, name))
    const binding = issueWorkspaceBindingAt(sessionId, workspaceRoot, 'workspace-snapshot')
    const initialSelection = resolveSessionPermissionProfileSelection(sessionId)
    if (initialSelection.status !== 'ready') throw new Error(initialSelection.reasonCode)

    const admittedTurn = createHbsTurnPermissionState({
      sessionId, turnId: 'turn-admitted-before-profile-change', workspaceBinding: binding,
      selection: initialSelection.selection, sessionSecurityInstance: securityInstance.snapshot,
      platform: 'win32', sourceEnvironment: { TEMP: os.tmpdir() },
    })
    if (admittedTurn.status !== 'ready') throw new Error(admittedTurn.reasonCode)
    const admittedDigest = admittedTurn.state.stateDigest

    const changedSelection = commitConfirmedSessionPermissionProfileChange(
      confirmIntent(prepareChange(sessionId, ':danger-full-access', initialSelection.selection.revision)),
    )
    if (changedSelection.status !== 'updated') throw new Error(changedSelection.reasonCode)

    expect(admittedTurn.state).toMatchObject({
      profileId: ':read-only', profileSelectionRevision: 0, sandboxMode: 'read-only', stateDigest: admittedDigest,
    })
    const nextTurn = createHbsTurnPermissionState({
      sessionId, turnId: 'turn-admitted-after-profile-change', workspaceBinding: binding,
      selection: changedSelection.selection, sessionSecurityInstance: securityInstance.snapshot, platform: 'win32',
    })
    if (nextTurn.status !== 'ready') throw new Error(nextTurn.reasonCode)
    expect(nextTurn.state).toMatchObject({
      profileId: ':danger-full-access', profileSelectionRevision: 1, sandboxMode: 'danger-full-access', permissionProfile: { type: 'disabled' },
    })
  })
})

describe('Codex session security instance snapshot', () => {
  beforeEach(() => {
    database.sessions.clear()
    database.setFailInstanceReads(false)
  })

  afterEach(() => {
    database.setFailInstanceReads(false)
  })

  it('issues an exact frozen snapshot bound to the persisted row incarnation and invalidates after rotation', () => {
    database.sessions.set('session-1', { metadataJson: null, instanceId: '1'.repeat(32), updatedAt: 1 })
    const captured = captureHbsSessionSecurityInstanceSnapshot('session-1')
    expect(captured.status).toBe('ready')
    if (captured.status !== 'ready') return

    expect(Object.isFrozen(captured.snapshot)).toBe(true)
    expect(captured.snapshot).toMatchObject({
      schemaVersion: 1,
      sessionId: 'session-1',
      instanceId: '1'.repeat(32),
      instanceDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    })
    expect(isIssuedHbsSessionSecurityInstanceSnapshot(captured.snapshot)).toBe(true)
    expect(revalidateHbsSessionSecurityInstanceSnapshot(captured.snapshot, 'session-1')).toBe(true)
    expect(revalidateHbsSessionSecurityInstanceSnapshot(captured.snapshot, 'session-2')).toBe(false)
    expect(isIssuedHbsSessionSecurityInstanceSnapshot({ ...captured.snapshot })).toBe(false)
    expect(revalidateHbsSessionSecurityInstanceSnapshot({ ...captured.snapshot })).toBe(false)

    database.sessions.delete('session-1')
    expect(revalidateHbsSessionSecurityInstanceSnapshot(captured.snapshot)).toBe(false)

    database.sessions.set('session-1', { metadataJson: null, instanceId: 'b'.repeat(32), updatedAt: 2 })
    expect(revalidateHbsSessionSecurityInstanceSnapshot(captured.snapshot)).toBe(false)
    const recaptured = captureHbsSessionSecurityInstanceSnapshot('session-1')
    expect(recaptured.status).toBe('ready')
    if (recaptured.status !== 'ready') return
    expect(recaptured.snapshot.instanceDigest).not.toBe(captured.snapshot.instanceDigest)
    expect(revalidateHbsSessionSecurityInstanceSnapshot(recaptured.snapshot)).toBe(true)
  })

  it('rejects malformed, missing, and unreadable instance rows', () => {
    expect(captureHbsSessionSecurityInstanceSnapshot('')).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_id_invalid',
    })
    expect(captureHbsSessionSecurityInstanceSnapshot('session-1')).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_instance_unavailable',
    })

    database.sessions.set('session-1', { metadataJson: null, instanceId: 'not-an-instance', updatedAt: 1 })
    expect(captureHbsSessionSecurityInstanceSnapshot('session-1')).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_instance_unavailable',
    })

    database.setFailInstanceReads(true)
    expect(captureHbsSessionSecurityInstanceSnapshot('session-1')).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_session_instance_persistence_failed',
    })
  })
})
