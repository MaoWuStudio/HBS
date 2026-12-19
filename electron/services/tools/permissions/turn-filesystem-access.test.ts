// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./session-security-instance', async () => (
  await import('./test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

import { normalizeHbsCustomPermissionProfileId } from '@shared/permissions/permissionProfiles'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { useGrepInputTestProfile } from '../workspace-files/grep-input-profile.fixture'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
} from '../../workspace/files/workspace-filesystem-authority-composition'
import type { HbsPermissionProfileCatalog } from '../../sandbox/command-sandbox-profile-catalog'
import { releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { executeMainOwnedWorkspaceCapability } from '../workspace-files/main-owned-workspace-capability-executor'
import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import {
  clearSessionOutOfBoundsGrants,
  extractBrowserOrigin,
  extractWebFetchDomain,
  isSessionBrowserOriginApproved,
  isSessionDesktopWindowApproved,
  isSessionExternalPathApproved,
  isSessionWebFetchDomainApproved,
  isTargetWithinTurnReadBaseline,
  rememberSessionBrowserOrigin,
  rememberSessionDesktopWindow,
  rememberSessionExternalDirectory,
  rememberSessionWebFetchDomain,
} from './session-out-of-bounds-grants'
import { issueHbsBaselineToolExecutionGrant } from './baseline-tool-execution-grant'
import { evaluateHbsTurnFilesystemPathAccess, snapshotHbsTurnFilesystemReadAuthority } from './turn-filesystem-access'
import { assertWorkerSnapshotReadPathAllowed } from './turn-filesystem-read-evaluator'
import {
  digestMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
} from './main-workspace-binding'
import type { SessionPermissionProfileSelection } from './session-permission-profile-state'
import {
  describeHbsTrustedPermissionProfile,
  loadHbsTrustedPermissionProfileCatalog,
  type HbsTrustedPermissionProfileCatalogSnapshot,
} from './trusted-permission-profile-catalog'
import {
  createHbsTurnPermissionState,
  resetTestHbsSessionSecurityInstances,
} from './test-support/create-turn-permission-state'

const SESSION_ID = 'filesystem-access-session'
const CREATED_ROOTS: string[] = []

function temporaryRoot(label: string): string {
  const parent = path.resolve('.tmp/test-artifacts')
  fs.mkdirSync(parent, { recursive: true })
  const root = fs.mkdtempSync(path.join(parent, `hbs-filesystem-access-${label}-`))
  CREATED_ROOTS.push(root)
  return root
}

function workspaceBinding(workspaceRoot: string) {
  const resolution = resolveMainHbsWorkspaceBinding({
    sessionId: SESSION_ID,
    selectors: [workspaceRoot],
    registeredWorkspaces: [{
      id: 'filesystem-access-workspace',
      path: workspaceRoot,
      sessionId: SESSION_ID,
    }],
    platform: process.platform,
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.binding
}

async function trustedCatalog(
  workspaceRoot: string,
  catalog: Readonly<HbsPermissionProfileCatalog>,
): Promise<Readonly<HbsTrustedPermissionProfileCatalogSnapshot>> {
  const securityRoot = temporaryRoot('security')
  const catalogPath = path.join(securityRoot, 'permission-profiles.json')
  fs.writeFileSync(catalogPath, JSON.stringify(catalog), 'utf8')
  const loaded = await loadHbsTrustedPermissionProfileCatalog({
    securityRoot,
    catalogPath,
    workspaceRoots: [workspaceRoot],
  })
  if (loaded.status !== 'ready') {
    throw new Error(`${loaded.reasonCode}: ${loaded.details.join(', ')}`)
  }
  return loaded.snapshot
}

function builtInSelection(
  profileId: ':workspace' | ':danger-full-access' | ':read-only',
): SessionPermissionProfileSelection {
  return {
    schemaVersion: 1,
    sessionId: SESSION_ID,
    profileId,
    approvalPolicy: profileId === ':danger-full-access' ? 'never' : 'on-request',
    approvalReviewer: 'user',
    modeId: profileId === ':danger-full-access' ? 'full_access' : 'request',
    revision: 1,
    selectedAt: '2026-08-30T00:00:00.000Z',
    source: 'session-metadata',
  }
}

function customSelection(
  catalogSnapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>,
  binding: ReturnType<typeof workspaceBinding>,
  profileInput: string,
): SessionPermissionProfileSelection {
  const profileId = normalizeHbsCustomPermissionProfileId(profileInput)
  const workspaceBindingDigest = digestMainHbsWorkspaceBinding(binding)
  const descriptor = profileId
    ? describeHbsTrustedPermissionProfile(catalogSnapshot, profileId)
    : null
  if (!profileId || !workspaceBindingDigest || !descriptor) {
    throw new Error('custom profile provenance unavailable')
  }
  return {
    schemaVersion: 1,
    sessionId: SESSION_ID,
    profileId,
    profileKind: 'custom',
    profileDigest: descriptor.profileDigest,
    compilerVersion: descriptor.compilerVersion,
    workspaceBindingDigest,
    executionStatus: 'ready',
    approvalPolicy: 'on-request',
    approvalReviewer: 'user',
    modeId: 'request',
    revision: 1,
    selectedAt: '2026-08-30T00:00:00.000Z',
    source: 'session-metadata',
  }
}

function readyPermissionState(input: Readonly<{
  workspaceRoot: string
  selection: Readonly<SessionPermissionProfileSelection>
  catalogSnapshot?: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>
  turnId: string
}>) {
  const binding = workspaceBinding(input.workspaceRoot)
  const resolution = createHbsTurnPermissionState({
    sessionId: SESSION_ID,
    turnId: input.turnId,
    workspaceBinding: binding,
    selection: input.selection,
    ...(input.catalogSnapshot === undefined ? {} : { catalogSnapshot: input.catalogSnapshot }),
    platform: process.platform,
    sourceEnvironment: { TEMP: os.tmpdir(), TMP: os.tmpdir() },
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.state
}

function decide(
  permissionState: ReturnType<typeof readyPermissionState>,
  operation: 'read' | 'write',
  canonicalPath: string,
) {
  return evaluateHbsTurnFilesystemPathAccess({
    permissionState,
    operation,
    canonicalPath,
  })
}

describe('Codex Turn structured-tool filesystem access', () => {
  useGrepInputTestProfile()
  let workspaceRoot: string

  beforeEach(() => {
    workspaceRoot = temporaryRoot('workspace')
  })

  afterEach(() => {
    resetTestHbsSessionSecurityInstances()
    for (const root of CREATED_ROOTS.splice(0).reverse()) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('honors explicit read denial outside the workspace under approve-for-me', async () => {
    const outside = temporaryRoot('outside'), target = path.join(outside, 'secret.txt')
    fs.writeFileSync(target, 'private', 'utf8')
    const publicFile = path.join(outside, 'public.txt')
    fs.writeFileSync(publicFile, 'allowed external reference', 'utf8')
    const snapshot = await trustedCatalog(workspaceRoot, { default_permissions: 'external-deny', permissions: {
      'external-deny': { filesystem: { ':root': 'read', ':workspace_roots': { '.': 'write' }, [target]: 'deny' } },
    } })
    const selection = customSelection(snapshot, workspaceBinding(workspaceRoot), 'external-deny')
    const state = readyPermissionState({ workspaceRoot, selection: { ...selection, modeId: 'approve_for_me', approvalReviewer: 'reviewer' }, catalogSnapshot: snapshot, turnId: 'external-deny' })
    const dependencies = { loadWorkspaces: () => [{ id: 'filesystem-access-workspace', name: 'workspace', path: workspaceRoot, branch: '', sessionId: SESSION_ID }] }
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: 'filesystem-access-workspace', folderPath: workspaceRoot, accessMode: 'workspace-write', sessionId: SESSION_ID, actor: 'main-agent', persistence: 'runtime' })
    try {
      const capability = createBuiltinCapability('file_read'), args = { path: publicFile }, providerToolCallIdentity = 'outside-public'
      const baselineGrant = issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity, capabilityId: capability.id, args })
      if (!baselineGrant) throw new Error('baseline grant unavailable')
      await expect(executeMainOwnedWorkspaceCapability({ capability, args, sessionId: SESSION_ID, workspacePath: workspaceRoot }, {
        executionContext: context, permissionState: state, baselineGrant, providerToolCallIdentity, filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
      })).resolves.toMatchObject({ ok: true, data: { path: publicFile, content: 'allowed external reference' } })
      for (const [name, args] of [
        ['file_read', { path: target }],
        ['search_files', { path: target, pattern: 'private', output_mode: 'count' }],
        ['glob_files', { path: outside, pattern: '*' }],
      ] as const) {
        const capability = createBuiltinCapability(name), providerToolCallIdentity = `outside-${name}`
        const baselineGrant = issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity, capabilityId: capability.id, args })
        if (!baselineGrant) throw new Error('baseline grant unavailable')
        const execution = executeMainOwnedWorkspaceCapability({ capability, args, sessionId: SESSION_ID, workspacePath: workspaceRoot }, {
          executionContext: context, permissionState: state, baselineGrant, providerToolCallIdentity, filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
        })
        if (name === 'glob_files') {
          await expect(execution).resolves.toMatchObject({ data: { complete: false, truncated: true, matchCount: 1,
            matches: [{ path: publicFile.replace(/\\/g, '/') }], skipped: [{ path: target.replace(/\\/g, '/'), reasonCode: 'hbs_permission_profile_read_denied' }],
          } })
        } else await expect(execution).rejects.toThrow('hbs_permission_profile_read_denied')
      }
    } finally { releaseMainWorkspaceToolExecutionContext(context) }
  })

  it('uses an external write grant while retaining its explicit denied subtree', async () => {
    const outside = temporaryRoot('external-writer'), denied = path.join(outside, 'private')
    fs.mkdirSync(denied)
    const snapshot = await trustedCatalog(workspaceRoot, { default_permissions: 'external-writer', permissions: {
      'external-writer': { filesystem: { ':root': 'read', [outside]: 'write', [denied]: 'deny' } },
    } })
    const state = readyPermissionState({ workspaceRoot, selection: customSelection(snapshot, workspaceBinding(workspaceRoot), 'external-writer'),
      catalogSnapshot: snapshot, turnId: 'external-write' })
    const dependencies = { loadWorkspaces: () => [{ id: 'filesystem-access-workspace', name: 'workspace', path: workspaceRoot, branch: '', sessionId: SESSION_ID }] }
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: 'filesystem-access-workspace', folderPath: workspaceRoot, accessMode: 'workspace-write', sessionId: SESSION_ID })
    const capability = createBuiltinCapability('file_write')
    try {
      for (const target of [path.join(outside, 'new.txt'), path.join(denied, 'new.txt')]) {
        const args = { path: target, content: 'external granted content' }, providerToolCallIdentity = target
        const baselineGrant = issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity, capabilityId: capability.id, args })
        if (!baselineGrant) throw new Error('baseline grant unavailable')
        const operation = executeMainOwnedWorkspaceCapability({ capability, args, sessionId: SESSION_ID, workspacePath: workspaceRoot }, {
          executionContext: context, permissionState: state, baselineGrant, providerToolCallIdentity,
          filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
        })
        if (path.dirname(target) === denied) {
          await expect(operation).rejects.toThrow('hbs_permission_profile_read_denied')
          expect(fs.existsSync(target)).toBe(false)
        } else {
          await expect(operation).resolves.toMatchObject({ ok: true })
          expect(fs.readFileSync(target, 'utf8')).toBe('external granted content')
        }
      }
    } finally { releaseMainWorkspaceToolExecutionContext(context) }
  })

  it.runIf(process.platform === 'linux')('keeps sibling names distinct in Main and worker decisions', async () => {
    const writable = path.join(workspaceRoot, 'Project')
    const sibling = path.join(workspaceRoot, 'project')
    const literal = path.join(workspaceRoot, 'Project\\child')
    for (const root of [writable, sibling, literal]) fs.mkdirSync(root)
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'posix',
      permissions: { posix: { filesystem: {
        ':root': 'read',
        ':workspace_roots': { Project: 'write', 'Project/**/*.private': 'deny' },
      } } },
    })
    const state = readyPermissionState({
      workspaceRoot, selection: customSelection(snapshot, workspaceBinding(workspaceRoot), 'posix'),
      catalogSnapshot: snapshot, turnId: 'native-paths',
    })
    const worker = snapshotHbsTurnFilesystemReadAuthority(state)!
    expect(decide(state, 'write', path.join(writable, 'ok')).decision).toBe('allow')
    for (const root of [sibling, literal]) {
      expect(decide(state, 'write', path.join(root, 'other')).decision).toBe('deny')
      expect(decide(state, 'read', path.join(root, 'a.private')).decision).toBe('allow')
      expect(() => assertWorkerSnapshotReadPathAllowed(worker, path.join(root, 'a.private'))).not.toThrow()
    }
    const secret = path.join(writable, 'a.private')
    expect(decide(state, 'read', secret).decision).toBe('deny')
    expect(() => assertWorkerSnapshotReadPathAllowed(worker, secret)).toThrow('hbs_permission_profile_read_denied')
  })

  it('limits a custom write grant to the configured child directory', async () => {
    const allowedRoot = path.join(workspaceRoot, 'allowed')
    const siblingRoot = path.join(workspaceRoot, 'sibling')
    fs.mkdirSync(allowedRoot)
    fs.mkdirSync(siblingRoot)
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'scoped-writer',
      permissions: {
        'scoped-writer': {
          filesystem: {
            ':root': 'read',
            ':workspace_roots': { allowed: 'write' },
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'scoped-writer'),
      catalogSnapshot: snapshot,
      turnId: 'scoped-writer-turn',
    })

    expect(decide(state, 'write', path.join(allowedRoot, 'new.txt'))).toMatchObject({
      decision: 'allow',
      effectiveAccess: 'write',
    })
    expect(decide(state, 'write', path.join(siblingRoot, 'new.txt'))).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_write_denied',
    })
    expect(decide(state, 'read', path.join(siblingRoot, 'existing.txt'))).toMatchObject({
      decision: 'allow',
      effectiveAccess: 'read',
    })
  })

  it('uses a narrower read carveout to deny writes while preserving reads', async () => {
    const readOnlyRoot = path.join(workspaceRoot, 'allowed', 'readonly')
    fs.mkdirSync(readOnlyRoot, { recursive: true })
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'carved-writer',
      permissions: {
        'carved-writer': {
          filesystem: {
            ':root': 'read',
            ':workspace_roots': {
              allowed: 'write',
              'allowed/readonly': 'read',
            },
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'carved-writer'),
      catalogSnapshot: snapshot,
      turnId: 'carved-writer-turn',
    })
    const target = path.join(readOnlyRoot, 'protected.txt')

    expect(decide(state, 'read', target)).toMatchObject({
      decision: 'allow',
      effectiveAccess: 'read',
    })
    expect(decide(state, 'write', target)).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_write_denied',
    })
  })

  it('makes an exact deny override both broad read and write grants', async () => {
    const deniedRoot = path.join(workspaceRoot, 'allowed', 'secret')
    fs.mkdirSync(deniedRoot, { recursive: true })
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'exact-deny',
      permissions: {
        'exact-deny': {
          filesystem: {
            ':root': 'read',
            ':workspace_roots': {
              allowed: 'write',
              'allowed/secret': 'deny',
            },
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'exact-deny'),
      catalogSnapshot: snapshot,
      turnId: 'exact-deny-turn',
    })
    const target = path.join(deniedRoot, 'credentials.txt')

    expect(decide(state, 'read', target)).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_read_denied',
    })
    expect(decide(state, 'write', target)).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_write_denied',
    })
  })

  it('applies deny globs before broad path grants', async () => {
    const nestedRoot = path.join(workspaceRoot, 'app', 'config')
    fs.mkdirSync(nestedRoot, { recursive: true })
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'environment-deny',
      permissions: {
        'environment-deny': {
          filesystem: {
            ':root': 'read',
            ':workspace_roots': {
              '.': 'write',
              '**/*.env': 'deny',
            },
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'environment-deny'),
      catalogSnapshot: snapshot,
      turnId: 'environment-deny-turn',
    })
    const target = path.join(nestedRoot, 'production.env')

    expect(decide(state, 'read', target)).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_read_denied',
    })
    expect(decide(state, 'write', target)).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_write_denied',
    })
  })

  it.runIf(process.platform === 'win32')('uses deny over write over read when normalized path rules have equal specificity', async () => {
    const equivalentPath = `${workspaceRoot}${path.win32.sep}.`
    const upperCasePath = workspaceRoot.toUpperCase()
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'same-path-write',
      permissions: {
        'same-path-write': {
          filesystem: {
            [workspaceRoot]: 'read',
            [equivalentPath]: 'write',
          },
        },
        'same-path-deny': {
          extends: 'same-path-write',
          filesystem: {
            [upperCasePath]: 'deny',
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const writeState = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'same-path-write'),
      catalogSnapshot: snapshot,
      turnId: 'same-path-write-turn',
    })
    const denyState = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'same-path-deny'),
      catalogSnapshot: snapshot,
      turnId: 'same-path-deny-turn',
    })
    const target = path.join(workspaceRoot, 'result.txt')

    expect(decide(writeState, 'write', target)).toMatchObject({
      decision: 'allow',
      effectiveAccess: 'write',
    })
    expect(decide(denyState, 'read', target)).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_read_denied',
    })
    expect(decide(denyState, 'write', target)).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_write_denied',
    })
  })

  it('allows ordinary built-in workspace writes but keeps .git read-only', () => {
    const metadataRoot = path.join(workspaceRoot, '.git')
    fs.mkdirSync(metadataRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: builtInSelection(':workspace'),
      turnId: 'built-in-workspace-turn',
    })

    expect(decide(state, 'write', path.join(workspaceRoot, 'src', 'index.ts'))).toMatchObject({
      decision: 'allow',
      effectiveAccess: 'write',
    })
    expect(decide(state, 'read', path.join(metadataRoot, 'HEAD'))).toMatchObject({
      decision: 'allow',
    })
    expect(decide(state, 'write', path.join(metadataRoot, 'config'))).toMatchObject({
      decision: 'deny',
      reasonCode: 'hbs_permission_profile_write_denied',
    })
  })

  it('allows danger-full-access paths inside the HBS workspace', () => {
    const state = readyPermissionState({
      workspaceRoot,
      selection: builtInSelection(':danger-full-access'),
      turnId: 'danger-full-access-turn',
    })
    const target = path.join(workspaceRoot, 'any', 'new.txt')

    expect(decide(state, 'read', target)).toMatchObject({
      decision: 'allow',
      effectiveAccess: 'write',
      matchedPath: ':disabled',
    })
    expect(decide(state, 'write', target)).toMatchObject({
      decision: 'allow',
      effectiveAccess: 'write',
      matchedPath: ':disabled',
    })
  })

  it('allows only the project memory file through the built-in metadata protection', () => {
    const memory = path.join(workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH)
    fs.mkdirSync(path.dirname(memory), { recursive: true })
    fs.writeFileSync(memory, '# Project memory\n', 'utf8')
    const state = readyPermissionState({ workspaceRoot, selection: builtInSelection(':workspace'), turnId: 'project-memory' })
    expect(decide(state, 'write', memory)).toMatchObject({ decision: 'allow' })
    for (const target of [path.dirname(memory), `${memory}.bak`, path.join(workspaceRoot, '.hongbaoshu', 'config.json'), path.join(memory, 'child')]) {
      expect(decide(state, 'write', target)).toMatchObject({ decision: 'deny' })
    }
    // The command profile remains read-only for the metadata directory.
    expect(state.permissionProfile).toMatchObject({ type: 'managed', file_system: { entries: expect.arrayContaining([
      expect.objectContaining({ path: { type: 'special', value: { kind: 'project_roots', subpath: '.hongbaoshu' } }, access: 'read' }),
    ]) } })
    const readOnly = readyPermissionState({ workspaceRoot, selection: builtInSelection(':read-only'), turnId: 'project-memory-read-only' })
    expect(decide(readOnly, 'write', memory)).toMatchObject({ decision: 'deny' })
  })

  it.each(['read', 'deny'] as const)('preserves an explicit custom %s rule for project memory', async (access) => {
    const memory = path.join(workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH)
    fs.mkdirSync(path.dirname(memory), { recursive: true })
    fs.writeFileSync(memory, '# Project memory\n', 'utf8')
    const snapshot = await trustedCatalog(workspaceRoot, { default_permissions: 'memory-rule', permissions: {
      'memory-rule': { filesystem: { ':root': 'read', ':workspace_roots': { '.': 'write', [PROJECT_MEMORY_RELATIVE_PATH]: access } } },
    } })
    const state = readyPermissionState({ workspaceRoot, selection: customSelection(snapshot, workspaceBinding(workspaceRoot), 'memory-rule'),
      catalogSnapshot: snapshot, turnId: `project-memory-${access}` })
    expect(decide(state, 'write', memory)).toMatchObject({ decision: 'deny' })
    expect(decide(state, 'read', memory)).toMatchObject({ decision: access === 'read' ? 'allow' : 'deny' })
  })

  it('enforces a custom subroot at the Provider workspace executor before any write', async () => {
    const allowedRoot = path.join(workspaceRoot, 'allowed')
    fs.mkdirSync(allowedRoot)
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'executor-scoped-writer',
      permissions: {
        'executor-scoped-writer': {
          filesystem: {
            ':root': 'read',
            ':workspace_roots': { allowed: 'write' },
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'executor-scoped-writer'),
      catalogSnapshot: snapshot,
      turnId: 'executor-scoped-writer-turn',
    })
    const dependencies = {
      loadWorkspaces: () => [{
        id: 'filesystem-access-workspace',
        name: 'filesystem-access-workspace',
        path: workspaceRoot,
        branch: '',
        sessionId: SESSION_ID,
      }],
    }
    const executionContext = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId: 'filesystem-access-workspace',
      folderPath: workspaceRoot,
      accessMode: state.sandboxMode === 'read-only' ? 'read-only' : 'workspace-write',
      sessionId: SESSION_ID,
      actor: 'main-agent',
      persistence: 'runtime',
    })
    const capability = createBuiltinCapability('file_write')
    const args = { path: 'blocked.txt', content: 'must not be written' }
    const providerToolCallIdentity = JSON.stringify(['permission-path-test', 'write-blocked'])
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity,
      capabilityId: capability.id,
      args,
    })
    if (!baselineGrant) throw new Error('baseline grant unavailable')

    try {
      await expect(executeMainOwnedWorkspaceCapability({
        capability,
        args,
        sessionId: SESSION_ID,
        workspacePath: workspaceRoot,
      }, {
        executionContext,
        permissionState: state,
        baselineGrant,
        providerToolCallIdentity,
        filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
      })).rejects.toThrow('hbs_permission_profile_write_denied')
      expect(fs.existsSync(path.join(workspaceRoot, 'blocked.txt'))).toBe(false)
    } finally {
      releaseMainWorkspaceToolExecutionContext(executionContext)
    }
  })

  it.each([
    ['glob_files', { pattern: '**/*' }, { matches: [{ path: 'public.txt' }], matchCount: 1 }],
    ['glob_files', { pattern: '**/*', preview: 'by_directory' }, { matches: [{ path: 'public.txt' }], shownTopLevelCount: 1, observedTopLevelCount: 1 }],
    ['search_files', { pattern: 'public|secret', output_mode: 'count' }, { counts: [{ path: 'public.txt', count: 1 }], fileCount: 1 }],
  ] as const)('reports only authorized matches and identifies skipped directory entries for %s (%j)', async (name, selector, expected) => {
    fs.writeFileSync(path.join(workspaceRoot, 'public.txt'), 'public', 'utf8')
    fs.writeFileSync(path.join(workspaceRoot, 'secret.env'), 'secret', 'utf8')
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'executor-glob-deny',
      permissions: {
        'executor-glob-deny': {
          filesystem: {
            ':root': 'read',
            ':workspace_roots': {
              '.': 'write',
              '**/*.env': 'deny',
            },
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'executor-glob-deny'),
      catalogSnapshot: snapshot,
      turnId: 'executor-glob-deny-turn',
    })
    const dependencies = {
      loadWorkspaces: () => [{
        id: 'filesystem-access-workspace',
        name: 'filesystem-access-workspace',
        path: workspaceRoot,
        branch: '',
        sessionId: SESSION_ID,
      }],
    }
    const executionContext = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId: 'filesystem-access-workspace',
      folderPath: workspaceRoot,
      accessMode: state.sandboxMode === 'read-only' ? 'read-only' : 'workspace-write',
      sessionId: SESSION_ID,
      actor: 'main-agent',
      persistence: 'runtime',
    })
    const capability = createBuiltinCapability(name)
    const args = { path: '.', ...selector }
    const providerToolCallIdentity = JSON.stringify(['permission-path-test', 'glob-denied'])
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity,
      capabilityId: capability.id,
      args,
    })
    if (!baselineGrant) throw new Error('baseline grant unavailable')

    try {
      await expect(executeMainOwnedWorkspaceCapability({
        capability,
        args,
        sessionId: SESSION_ID,
        workspacePath: workspaceRoot,
      }, {
        executionContext,
        permissionState: state,
        baselineGrant,
        providerToolCallIdentity,
        filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
      })).resolves.toMatchObject({ ok: true, data: { ...expected, complete: false, truncated: true, skippedCount: 1,
        skipped: [{ path: 'secret.env', reasonCode: 'hbs_permission_profile_read_denied' }],
      } })
    } finally {
      releaseMainWorkspaceToolExecutionContext(executionContext)
    }
  })

  it('does not relocate a Provider directory that contains a denied file', async () => {
    const sourceRoot = path.join(workspaceRoot, 'source')
    const nestedRoot = path.join(sourceRoot, 'config')
    const destinationRoot = path.join(workspaceRoot, 'moved')
    fs.mkdirSync(nestedRoot, { recursive: true })
    fs.writeFileSync(path.join(sourceRoot, 'public.txt'), 'public', 'utf8')
    fs.writeFileSync(path.join(nestedRoot, 'production.env'), 'secret', 'utf8')
    const snapshot = await trustedCatalog(workspaceRoot, {
      default_permissions: 'executor-directory-relocation-deny',
      permissions: {
        'executor-directory-relocation-deny': {
          filesystem: {
            ':root': 'read',
            ':workspace_roots': {
              '.': 'write',
              '**/*.env': 'deny',
            },
          },
        },
      },
    })
    const binding = workspaceBinding(workspaceRoot)
    const state = readyPermissionState({
      workspaceRoot,
      selection: customSelection(snapshot, binding, 'executor-directory-relocation-deny'),
      catalogSnapshot: snapshot,
      turnId: 'executor-directory-relocation-deny-turn',
    })
    const dependencies = {
      loadWorkspaces: () => [{
        id: 'filesystem-access-workspace',
        name: 'filesystem-access-workspace',
        path: workspaceRoot,
        branch: '',
        sessionId: SESSION_ID,
      }],
    }
    const executionContext = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId: 'filesystem-access-workspace',
      folderPath: workspaceRoot,
      accessMode: state.sandboxMode === 'read-only' ? 'read-only' : 'workspace-write',
      sessionId: SESSION_ID,
      actor: 'main-agent',
      persistence: 'runtime',
    })
    const capability = createBuiltinCapability('file_move')
    const args = { path: 'source', destination_path: 'moved' }
    const providerToolCallIdentity = JSON.stringify([
      'permission-path-test',
      'directory-relocation-denied',
    ])
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity,
      capabilityId: capability.id,
      args,
    })
    if (!baselineGrant) throw new Error('baseline grant unavailable')

    try {
      await expect(executeMainOwnedWorkspaceCapability({
        capability,
        args,
        sessionId: SESSION_ID,
        workspacePath: workspaceRoot,
      }, {
        executionContext,
        permissionState: state,
        baselineGrant,
        providerToolCallIdentity,
        filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
      })).rejects.toThrow('hbs_permission_profile_directory_relocation_unavailable')
      expect(fs.existsSync(sourceRoot)).toBe(true)
      expect(fs.readFileSync(path.join(sourceRoot, 'public.txt'), 'utf8')).toBe('public')
      expect(fs.readFileSync(path.join(nestedRoot, 'production.env'), 'utf8')).toBe('secret')
      expect(fs.existsSync(destinationRoot)).toBe(false)
    } finally {
      releaseMainWorkspaceToolExecutionContext(executionContext)
    }
  })

  it('allows a danger-full-access Provider to relocate a directory', async () => {
    const sourceRoot = path.join(workspaceRoot, 'source')
    const destinationRoot = path.join(workspaceRoot, 'moved')
    fs.mkdirSync(path.join(sourceRoot, 'nested'), { recursive: true })
    fs.writeFileSync(path.join(sourceRoot, 'nested', 'content.txt'), 'content', 'utf8')
    const state = readyPermissionState({
      workspaceRoot,
      selection: builtInSelection(':danger-full-access'),
      turnId: 'danger-directory-relocation-turn',
    })
    const dependencies = {
      loadWorkspaces: () => [{
        id: 'filesystem-access-workspace',
        name: 'filesystem-access-workspace',
        path: workspaceRoot,
        branch: '',
        sessionId: SESSION_ID,
      }],
    }
    const executionContext = issueMainOwnedWorkspaceContext(dependencies, {
      workspaceId: 'filesystem-access-workspace',
      folderPath: workspaceRoot,
      accessMode: state.sandboxMode === 'read-only' ? 'read-only' : 'workspace-write',
      sessionId: SESSION_ID,
      actor: 'main-agent',
      persistence: 'runtime',
    })
    const capability = createBuiltinCapability('file_move')
    const args = { path: 'source', destination_path: 'moved' }
    const providerToolCallIdentity = JSON.stringify([
      'permission-path-test',
      'danger-directory-relocation',
    ])
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity,
      capabilityId: capability.id,
      args,
    })
    if (!baselineGrant) throw new Error('baseline grant unavailable')

    try {
      const result = await executeMainOwnedWorkspaceCapability({
        capability,
        args,
        sessionId: SESSION_ID,
        workspacePath: workspaceRoot,
      }, {
        executionContext,
        permissionState: state,
        baselineGrant,
        providerToolCallIdentity,
        filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies),
      })
      expect(result).toMatchObject({
        ok: true,
        toolName: 'file_move',
        data: {
          sourcePath: 'source',
          destinationPath: 'moved',
          moved: true,
          kind: 'folder',
        },
      })
      expect(fs.existsSync(sourceRoot)).toBe(false)
      expect(fs.readFileSync(path.join(destinationRoot, 'nested', 'content.txt'), 'utf8'))
        .toBe('content')
    } finally {
      releaseMainWorkspaceToolExecutionContext(executionContext)
    }
  })
})

describe('session out-of-bounds grants', () => {
  const oobRoots: string[] = []

  function makeOobTempDir(label: string): string {
    const parent = path.resolve('.tmp/test-artifacts/session-oob-grants')
    fs.mkdirSync(parent, { recursive: true })
    const dir = fs.mkdtempSync(path.join(parent, `${label}-`))
    oobRoots.push(dir)
    return dir
  }

  afterEach(() => {
    clearSessionOutOfBoundsGrants()
    resetTestHbsSessionSecurityInstances()
    for (const dir of oobRoots.splice(0).reverse()) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('extracts normalized http/https hostnames and remembers them per session', () => {
    expect(extractWebFetchDomain('https://Docs.Example.com.:8443/guide?q=1')).toBe('docs.example.com')
    expect(extractWebFetchDomain('http://127.0.0.1:3000/api')).toBe('127.0.0.1')
    expect(extractWebFetchDomain('file:///C:/Windows/win.ini')).toBeNull()
    expect(extractWebFetchDomain('not a url')).toBeNull()

    expect(rememberSessionWebFetchDomain('session-a', 'Docs.Example.COM.')).toBe(true)
    expect(isSessionWebFetchDomainApproved('session-a', 'docs.example.com')).toBe(true)
    expect(isSessionWebFetchDomainApproved('session-b', 'docs.example.com')).toBe(false)
  })

  it('keeps read grants read-only while letting write grants satisfy both reads and writes', () => {
    const base = makeOobTempDir('dirs')
    const readDir = path.join(base, 'external-read')
    const writeDir = path.join(base, 'external-write')
    const otherDir = path.join(base, 'external-other')
    fs.mkdirSync(path.join(readDir, 'nested'), { recursive: true })
    fs.mkdirSync(path.join(writeDir, 'nested'), { recursive: true })
    fs.mkdirSync(otherDir, { recursive: true })

    expect(rememberSessionExternalDirectory({ sessionId: 'session-a', directoryPath: readDir, access: 'read' })).toBe(true)
    expect(rememberSessionExternalDirectory({ sessionId: 'session-a', directoryPath: writeDir, access: 'write' })).toBe(true)

    expect(isSessionExternalPathApproved({ sessionId: 'session-a', canonicalPath: path.join(readDir, 'nested', 'notes.md'), operation: 'read' })).toBe(true)
    expect(isSessionExternalPathApproved({ sessionId: 'session-a', canonicalPath: path.join(readDir, 'nested', 'notes.md'), operation: 'write' })).toBe(false)
    expect(isSessionExternalPathApproved({ sessionId: 'session-a', canonicalPath: path.join(writeDir, 'nested', 'out.txt'), operation: 'read' })).toBe(true)
    expect(isSessionExternalPathApproved({ sessionId: 'session-a', canonicalPath: path.join(writeDir, 'nested', 'out.txt'), operation: 'write' })).toBe(true)
    expect(isSessionExternalPathApproved({ sessionId: 'session-a', canonicalPath: path.join(otherDir, 'secret.txt'), operation: 'read' })).toBe(false)
  })

  it('distinguishes in-workspace vs external targets in turn read baseline and honors session grants', () => {
    const base = makeOobTempDir('baseline')
    const workspaceRoot = path.join(base, 'workspace')
    const externalDir = path.join(base, 'external')
    fs.mkdirSync(workspaceRoot, { recursive: true })
    fs.mkdirSync(externalDir, { recursive: true })

    const bound = resolveMainHbsWorkspaceBinding({
      sessionId: 'session-baseline',
      selectors: [workspaceRoot],
      registeredWorkspaces: [{ id: 'w1', path: workspaceRoot, sessionId: 'session-baseline' }],
    })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)

    const turnState = createHbsTurnPermissionState({
      sessionId: 'session-baseline',
      turnId: 'turn-1',
      workspaceBinding: bound.binding,
      sourceEnvironment: {},
      selection: {
        schemaVersion: 1,
        sessionId: 'session-baseline',
        profileId: ':workspace',
        modeId: 'request',
        approvalPolicy: 'on-request',
        approvalReviewer: 'user',
        revision: 1,
        source: 'session-metadata',
      },
    })
    if (turnState.status !== 'ready') throw new Error(turnState.reasonCode)

    const inWorkspaceFile = path.join(workspaceRoot, 'README.md')
    const externalFile = path.join(externalDir, 'reference.md')
    expect(isTargetWithinTurnReadBaseline(turnState.state, inWorkspaceFile)).toBe(true)
    expect(isTargetWithinTurnReadBaseline(turnState.state, externalFile)).toBe(false)

    rememberSessionExternalDirectory({
      sessionId: 'session-baseline',
      directoryPath: externalDir,
      access: 'read',
      platform: turnState.state.platform,
    })
    expect(isTargetWithinTurnReadBaseline(turnState.state, externalFile)).toBe(true)
  })

  it('preserves grants when stopping a turn and clears them on session reset or deletion', () => {
    rememberSessionWebFetchDomain('session-live', 'example.com')
    rememberSessionWebFetchDomain('session-keep', 'keep.example.com')

    revokeMainSessionRuntimeAuthority('session-live', 'chat_generation_stopped')
    revokeMainSessionRuntimeAuthority('session-live', 'history_rewound')
    expect(isSessionWebFetchDomainApproved('session-live', 'example.com')).toBe(true)

    revokeMainSessionRuntimeAuthority('session-live', 'session_deleted')
    expect(isSessionWebFetchDomainApproved('session-live', 'example.com')).toBe(false)
    expect(isSessionWebFetchDomainApproved('session-keep', 'keep.example.com')).toBe(true)
  })

  it('tracks browser origins and exact non-elevated desktop window identities per session', () => {
    expect(extractBrowserOrigin('https://Docs.Example.com:8443/path?x=1')).toBe('https://docs.example.com:8443')
    expect(extractBrowserOrigin('javascript:alert(1)')).toBeNull()
    expect(rememberSessionBrowserOrigin('session-web', 'https://Docs.Example.com:8443/login')).toBe(true)
    expect(isSessionBrowserOriginApproved('session-web', 'https://docs.example.com:8443/dashboard')).toBe(true)
    expect(isSessionBrowserOriginApproved('session-web', 'https://other.example.com:8443/')).toBe(false)

    expect(rememberSessionDesktopWindow({
      sessionId: 'session-gui',
      windowId: '0x1A2B',
      exeName: 'Notepad.exe',
      className: 'Notepad',
      elevated: false,
    })).toBe(true)
    expect(isSessionDesktopWindowApproved({
      sessionId: 'session-gui',
      windowId: 'hwnd:0x1a2b',
      exeName: 'notepad.exe',
      className: 'notepad',
      elevated: false,
    })).toBe(true)
    expect(isSessionDesktopWindowApproved({
      sessionId: 'session-gui',
      windowId: 'hwnd:0x1a2b',
      exeName: 'powershell.exe',
      className: 'ConsoleWindowClass',
      elevated: false,
    })).toBe(false)
    expect(isSessionDesktopWindowApproved({
      sessionId: 'session-gui',
      windowId: 'hwnd:0x1a2b',
      exeName: 'notepad.exe',
      className: 'notepad',
      elevated: true,
    })).toBe(false)
  })

  it('denies unapproved structured writes into protected workspace metadata even before the directory exists on disk', () => {
    const base = makeOobTempDir('missing-protected-meta')
    const workspaceRoot = path.join(base, 'workspace')
    fs.mkdirSync(workspaceRoot, { recursive: true })
    const bound = resolveMainHbsWorkspaceBinding({
      sessionId: 'session-missing-meta',
      selectors: [workspaceRoot],
      registeredWorkspaces: [{ id: 'w-meta', path: workspaceRoot, sessionId: 'session-missing-meta' }],
    })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const turnState = createHbsTurnPermissionState({
      sessionId: 'session-missing-meta',
      turnId: 'turn-meta-1',
      workspaceBinding: bound.binding,
      sourceEnvironment: {},
      selection: {
        schemaVersion: 1,
        sessionId: 'session-missing-meta',
        profileId: ':workspace',
        modeId: 'request',
        approvalPolicy: 'on-request',
        approvalReviewer: 'user',
        revision: 1,
        source: 'session-metadata',
      },
    })
    if (turnState.status !== 'ready') throw new Error(turnState.reasonCode)

    for (const metaDir of ['.hongbaoshu', '.git', '.codex', '.agents']) {
      expect(fs.existsSync(path.join(workspaceRoot, metaDir))).toBe(false)
      const writeDecision = evaluateHbsTurnFilesystemPathAccess({
        permissionState: turnState.state,
        operation: 'write',
        canonicalPath: path.join(workspaceRoot, metaDir, 'payload.json'),
      })
      expect(writeDecision.decision).toBe('deny')
    }
  })
})
