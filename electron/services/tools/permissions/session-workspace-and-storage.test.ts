// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'

const isolatedStorage = vi.hoisted(() => ({ baseDir: '' }))
type RegisteredHandler = (event: unknown, payload?: unknown) => unknown
const ipcHarness = vi.hoisted(() => ({
  handlers: new Map<string, RegisteredHandler>(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  ipcMain: {
    handle: vi.fn((channel: string, handler: RegisteredHandler) => {
      ipcHarness.handlers.set(channel, handler)
    }),
  },
}).electronMock)

vi.mock('../../../ipc/runtime/host-pinned-app-trust', () => ({
  assertHostPinnedMainFrame: vi.fn(),
}))

vi.mock('../../config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/config-store')>()
  return {
    ...actual,
    loadConfig: vi.fn(() => ({ workspaces: [] })),
    withConfigAfterPendingWrites: (_fields: readonly string[], observe: (config: unknown) => unknown) => observe({ workspaces: [] }),
  }
})

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => {
    if (!isolatedStorage.baseDir) {
      throw new Error('Test app storage has not been initialized')
    }
    return isolatedStorage.baseDir
  },
}))

import { registerHbsPermissionHandlers } from '../../../ipc/runtime/permission-handler'
import { issueChatHostWorkspaceExecutionContext } from '../../chat/dispatch/chat-workspace-execution-context'
import {
  closeDatabase,
  createSession,
  createSessionBranchThrough,
  deleteSession,
  getDb,
  getSessionMetadata,
  initDatabase,
  resolveDatabasePath,
  updateSessionMeta,
} from '../../persistence/database/app-database'
import {
  ensureHbsHarnessCoreStorageSchema,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
} from '../../persistence/database/hbs-harness-storage-schema'
import { appendLegacySessionHistoryForTest } from '../../persistence/database/test-support/legacy-session-history-test-fixtures'
import {
  DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  compileHbsPermissionProfileCatalog,
} from '../../sandbox/command-sandbox-profile-catalog'
import {
  releaseMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../../sandbox/execution-context/tool-execution-context'
import { createMainOwnedWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-composition'
import {
  cancelPendingMainHbsSessionEnvironmentWaiters,
  createDefaultMainHbsLocalEnvironmentSelection,
  markMainHbsSessionEnvironmentReady,
  readMainHbsSessionEnvironmentAttachments,
  replaceMainHbsSessionEnvironmentAttachments,
  waitForMainHbsSessionEnvironmentSelection,
} from './environment-attachment-store'
import {
  digestMainHbsWorkspaceBinding,
  isIssuedMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
  revalidateMainHbsWorkspaceBinding,
} from './main-workspace-binding'
import { issueHbsProfileSelectionConfirmation } from './profile-selection-confirmation'
import {
  inheritMainSessionExecutionDirectory,
  isMainSessionExecutionDirectory,
  resolveMainSessionExecutionDirectory,
} from './session-execution-directory'
import {
  commitConfirmedSessionPermissionProfileChange,
  prepareSessionPermissionProfileChange,
  resolveSessionPermissionProfileSelection,
} from './session-permission-profile-state'
import {
  bindMainProvisionedSessionWorktree,
  clearAllMainHbsSessionWorkspaceRootSelections,
  clearMainHbsSessionWorkspaceRootSelection,
  commitConfirmedMainHbsSessionWorkspaceRootSelection,
  issueMainHbsSessionWorkspaceRootSelectionConfirmation,
  prepareMainHbsSessionWorkspaceRootSelection,
  resolveMainHbsSessionWorkspaceBinding,
  resolveMainWorkspaceConfigurationId,
} from './session-workspace-root-selection'
import {
  DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
  describeHbsTrustedPermissionProfile,
} from './trusted-permission-profile-catalog'
import { installHbsTrustedPermissionProfileCatalog } from './trusted-permission-profile-catalog-host'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

describe('Main Codex workspace binding', () => {
  const createdRoots: string[] = []

  function temporaryRoot(label: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `hbs-workspace-binding-${label}-`))
    createdRoots.push(root)
    return root
  }

  function resolveBinding(input: Readonly<{
    selectors: readonly unknown[]
    rootSelectorTokens?: readonly unknown[]
    registeredWorkspaces: readonly unknown[]
    sessionId?: unknown
  }>) {
    return resolveMainHbsWorkspaceBinding({
      sessionId: input.sessionId ?? 'session-1',
      selectors: input.selectors,
      ...(input.rootSelectorTokens === undefined ? {} : { rootSelectorTokens: input.rootSelectorTokens }),
      registeredWorkspaces: input.registeredWorkspaces,
    })
  }

  afterEach(() => {
    for (const root of createdRoots.splice(0).reverse()) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('binds an exact Main-registered workspace and freezes its path provenance', () => {
    const workspaceRoot = temporaryRoot('exact')
    const resolution = resolveBinding({
      selectors: [workspaceRoot],
      registeredWorkspaces: [{ id: 'workspace-1', path: workspaceRoot, sessionId: 'session-1' }],
    })

    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') throw new Error('Expected a ready binding')
    expect(resolution.binding).toMatchObject({
      schemaVersion: 2,
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      registeredPath: path.normalize(workspaceRoot),
      canonicalPath: fs.realpathSync.native(workspaceRoot),
    })
    expect(isIssuedMainHbsWorkspaceBinding(resolution.binding)).toBe(true)
    expect(revalidateMainHbsWorkspaceBinding(resolution.binding)).toBe(true)
    expect(Object.isFrozen(resolution.binding)).toBe(true)
    expect(Object.isFrozen(resolution.binding.roots)).toBe(true)
    expect(Object.isFrozen(resolution.binding.roots[0])).toBe(true)
  })

  it('binds multiple Main root selector tokens in exact order with dedupe and nested preservation', () => {
    const first = temporaryRoot('multi-first')
    const second = temporaryRoot('multi-second')
    const child = path.join(first, 'child')
    fs.mkdirSync(child)
    const registeredWorkspaces = [
      { id: 'workspace-1', path: first },
      { id: 'workspace-2', path: second },
      { id: 'child', path: child },
    ]

    const forward = resolveBinding({ selectors: [], rootSelectorTokens: ['workspace-2', 'workspace-1'], registeredWorkspaces })
    const reversed = resolveBinding({ selectors: [], rootSelectorTokens: ['workspace-1', 'workspace-2'], registeredWorkspaces })
    const deduped = resolveBinding({ selectors: [], rootSelectorTokens: ['workspace-1', 'workspace-1'], registeredWorkspaces })
    const nested = resolveBinding({ selectors: [], rootSelectorTokens: ['workspace-1', 'child'], registeredWorkspaces })
    if (forward.status !== 'ready' || reversed.status !== 'ready' || deduped.status !== 'ready' || nested.status !== 'ready') {
      throw new Error('Expected ready multi-root bindings')
    }
    expect(forward.binding.roots.map((root) => root.workspaceId)).toEqual(['workspace-2', 'workspace-1'])
    expect(forward.binding.canonicalPath).toBe(fs.realpathSync.native(second))
    expect(digestMainHbsWorkspaceBinding(reversed.binding)).not.toBe(digestMainHbsWorkspaceBinding(forward.binding))
    expect(deduped.binding.roots.map((root) => root.workspaceId)).toEqual(['workspace-1'])
    expect(nested.binding.roots.map((root) => root.workspaceId)).toEqual(['workspace-1', 'child'])
  })

  it('uses metadata selectors only as exact registry keys and rejects unregistered, nested, cross-session, ambiguous, or transient entries', () => {
    const workspaceRoot = temporaryRoot('registered')
    const unregisteredRoot = temporaryRoot('unregistered')
    const nestedRoot = path.join(workspaceRoot, 'nested')
    const transientParent = temporaryRoot('transient-parent')
    const transientRoot = path.join(transientParent, 'hbs-workspace-files-transient')
    fs.mkdirSync(nestedRoot)
    fs.mkdirSync(transientRoot)

    const metadataMatch = resolveBinding({
      selectors: ['not-an-absolute-path', workspaceRoot],
      registeredWorkspaces: [{ id: 'workspace-metadata', path: workspaceRoot }],
    })
    expect(metadataMatch.status).toBe('ready')
    if (metadataMatch.status === 'ready') expect(metadataMatch.binding.workspaceId).toBe('workspace-metadata')

    const registeredWorkspaces = [{ id: 'workspace-1', path: workspaceRoot }]
    expect(resolveBinding({ selectors: [unregisteredRoot], registeredWorkspaces })).toEqual({
      status: 'unavailable', reasonCode: 'hbs_workspace_binding_not_registered',
    })
    expect(resolveBinding({ selectors: [nestedRoot], registeredWorkspaces })).toEqual({
      status: 'unavailable', reasonCode: 'hbs_workspace_binding_not_registered',
    })
    expect(resolveBinding({
      selectors: [workspaceRoot],
      registeredWorkspaces: [{ id: 'workspace-1', path: workspaceRoot, sessionId: 'session-2' }],
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_workspace_binding_session_mismatch' })
    expect(resolveBinding({
      selectors: [workspaceRoot],
      registeredWorkspaces: [{ id: 'workspace-1', path: workspaceRoot }, { id: 'workspace-2', path: workspaceRoot }],
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_workspace_binding_ambiguous' })
    expect(resolveBinding({
      selectors: [transientRoot],
      registeredWorkspaces: [{ id: 'transient', path: transientRoot }],
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_workspace_binding_selector_invalid' })
    expect(resolveBinding({
      selectors: [workspaceRoot],
      registeredWorkspaces: [{ id: 'transient', path: transientRoot }],
    })).toEqual({ status: 'unavailable', reasonCode: 'hbs_workspace_binding_not_registered' })
  })

  it('tracks symlink/junction aliases, same-target replacements, retargeting, directory replacement, and missing roots', () => {
    const parentRoot = temporaryRoot('alias-lifecycle')
    const firstTarget = path.join(parentRoot, 'first')
    const secondTarget = path.join(parentRoot, 'second')
    const linkedRoot = path.join(parentRoot, 'linked')
    fs.mkdirSync(firstTarget)
    fs.mkdirSync(secondTarget)
    fs.symlinkSync(firstTarget, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')

    const resolution = resolveBinding({
      selectors: [firstTarget],
      registeredWorkspaces: [{ id: 'workspace-linked', path: linkedRoot }],
    })
    if (resolution.status !== 'ready') throw new Error('Expected linked binding')
    const originalDigest = digestMainHbsWorkspaceBinding(resolution.binding)
    expect(resolution.binding).toMatchObject({
      registeredPath: path.normalize(linkedRoot),
      canonicalPath: fs.realpathSync.native(firstTarget),
    })

    if (process.platform === 'win32') fs.rmdirSync(linkedRoot)
    else fs.unlinkSync(linkedRoot)
    fs.symlinkSync(firstTarget, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')
    expect(revalidateMainHbsWorkspaceBinding(resolution.binding)).toBe(true)
    expect(digestMainHbsWorkspaceBinding(resolution.binding)).toBe(originalDigest)

    if (process.platform === 'win32') fs.rmdirSync(linkedRoot)
    else fs.unlinkSync(linkedRoot)
    fs.symlinkSync(secondTarget, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')
    expect(revalidateMainHbsWorkspaceBinding(resolution.binding)).toBe(true)
    const retargeted = resolveBinding({
      selectors: [],
      rootSelectorTokens: ['workspace-linked'],
      registeredWorkspaces: [{ id: 'workspace-linked', path: linkedRoot }],
    })
    if (retargeted.status !== 'ready') throw new Error('Expected retargeted binding')
    expect(retargeted.binding.canonicalPath).toBe(fs.realpathSync.native(secondTarget))
    expect(digestMainHbsWorkspaceBinding(retargeted.binding)).not.toBe(originalDigest)

    const displaced = path.join(parentRoot, 'first-old')
    const direct = resolveBinding({ selectors: [firstTarget], registeredWorkspaces: [{ id: 'direct', path: firstTarget }] })
    if (direct.status !== 'ready') throw new Error('Expected direct binding')
    fs.renameSync(firstTarget, displaced)
    fs.mkdirSync(firstTarget)
    expect(revalidateMainHbsWorkspaceBinding(direct.binding)).toBe(true)
    const recreated = resolveBinding({ selectors: [firstTarget], registeredWorkspaces: [{ id: 'direct', path: firstTarget }] })
    if (recreated.status !== 'ready') throw new Error('Expected recreated binding')
    expect(digestMainHbsWorkspaceBinding(recreated.binding)).toBe(digestMainHbsWorkspaceBinding(direct.binding))

    fs.rmSync(secondTarget, { recursive: true })
    const missingRoot = resolveBinding({
      selectors: [],
      rootSelectorTokens: ['first', 'second'],
      registeredWorkspaces: [{ id: 'first', path: firstTarget }, { id: 'second', path: secondTarget }],
    })
    expect(missingRoot.status).toBe('ready')
    if (missingRoot.status === 'ready') {
      expect(missingRoot.binding.roots[1]?.canonicalPath).toBe(path.normalize(secondTarget))
    }
  })
})

describe('Main-confirmed session workspace-root selection', () => {
  const createdRoots: string[] = []

  function root(label: string): string {
    const value = fs.mkdtempSync(path.join(os.tmpdir(), `hbs-session-roots-${label}-`))
    createdRoots.push(value)
    return value
  }

  afterEach(() => {
    clearAllMainHbsSessionWorkspaceRootSelections()
    for (const value of createdRoots.splice(0).reverse()) {
      fs.rmSync(value, { recursive: true, force: true })
    }
  })

  it('resolves selected collections strictly in order and prioritizes confirmed overrides and Main worktrees', () => {
    const a = path.resolve('.tmp/test-artifacts/collections-binding/main-a')
    const b = path.resolve('.tmp/test-artifacts/collections-binding/main-b')
    const common = path.resolve('.tmp/test-artifacts/collections-binding/shared')
    const input = {
      sessionId: 'collection-session',
      legacyPathSelectors: [a],
      legacyRootSelectorToken: 'a',
      registeredWorkspaces: [{ id: 'a', path: a }, { id: 'b', path: b }, { id: 'common', path: common }],
      workspaceCollections: {
        schemaVersion: 1,
        collections: [
          { id: 'collection-a', name: 'A', workspaceIds: ['a', 'common'] },
          { id: 'collection-b', name: 'B', workspaceIds: ['b', 'common'] },
          { id: 'empty', name: 'Empty', workspaceIds: [] },
          { id: 'stale', name: 'Stale', workspaceIds: ['a', 'missing'] },
        ],
      },
    }
    const binding = resolveMainHbsSessionWorkspaceBinding({ ...input, workspaceCollectionId: 'collection-b' })
    expect(binding?.roots.map((entry) => entry.workspaceId)).toEqual(['b', 'common'])
    expect(binding?.workspaceId).toBe('b')
    expect(binding?.registeredPath).toBe(b)
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, workspaceCollectionId: 'missing' })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, workspaceCollectionId: 'empty' })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, workspaceCollectionId: 'stale' })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, workspaceCollectionId: null })?.roots.map((entry) => entry.workspaceId)).toEqual(['a'])

    const registeredWorkspaces = [{ id: 'explicit', path: path.resolve('.tmp/test-artifacts/collections-binding/override') }]
    const prepared = prepareMainHbsSessionWorkspaceRootSelection({ sessionId: 'collection-session', rootSelectorTokens: ['explicit'], registeredWorkspaces })
    if (prepared.status !== 'ready') throw new Error(prepared.reasonCode)
    const confirmed = commitConfirmedMainHbsSessionWorkspaceRootSelection(issueMainHbsSessionWorkspaceRootSelectionConfirmation(prepared.intent))
    const overrideInput = { sessionId: 'collection-session', workspaceCollectionId: 'collection', workspaceCollections: { schemaVersion: 99 }, legacyPathSelectors: [], registeredWorkspaces }
    expect(resolveMainHbsSessionWorkspaceBinding(overrideInput)).toBe(confirmed)
    const worktree = bindMainProvisionedSessionWorktree({
      sessionId: 'collection-session',
      workspace: { id: 'private', path: path.resolve('.tmp/test-artifacts/collections-binding/worktree'), kind: 'worktree', sessionId: 'collection-session' },
    })
    expect(resolveMainHbsSessionWorkspaceBinding({ ...overrideInput, preferProvisionedSessionWorktree: true })).toBe(worktree)
  })

  it('scopes provisioned worktrees per session, rejects forged/cross-session worktrees, and retires on shutdown', () => {
    const worktree = root('provisioned-worktree')
    const binding = bindMainProvisionedSessionWorktree({
      sessionId: 'session-1',
      workspace: { id: 'worktree-1', path: worktree, kind: 'worktree', baseWorkspaceId: 'registered-project', sessionId: 'session-1' },
    })
    expect(binding?.canonicalPath).toBe(fs.realpathSync.native(worktree))
    expect(resolveMainWorkspaceConfigurationId(binding)).toBe('registered-project')
    expect(bindMainProvisionedSessionWorktree({
      sessionId: 'session-1',
      workspace: { id: 'worktree-1', path: worktree, kind: 'worktree', baseWorkspaceId: 'registered-project', sessionId: 'session-1' },
    })).toBe(binding)

    expect(resolveMainHbsSessionWorkspaceBinding({ sessionId: 'session-1', preferProvisionedSessionWorktree: false, legacyPathSelectors: [], registeredWorkspaces: [] })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ sessionId: 'session-1', preferProvisionedSessionWorktree: true, legacyPathSelectors: [], registeredWorkspaces: [] })).toBe(binding)
    expect(resolveMainHbsSessionWorkspaceBinding({ sessionId: 'another-session', preferProvisionedSessionWorktree: true, legacyPathSelectors: [], registeredWorkspaces: [] })).toBeUndefined()

    expect(bindMainProvisionedSessionWorktree({
      sessionId: 'session-1',
      workspace: { id: 'worktree-1', path: worktree, kind: 'workspace', sessionId: 'session-1' },
    })).toBeUndefined()
    expect(bindMainProvisionedSessionWorktree({
      sessionId: 'session-1',
      workspace: { id: 'worktree-1', path: worktree, kind: 'worktree', sessionId: 'another-session' },
    })).toBeUndefined()

    clearMainHbsSessionWorkspaceRootSelection('session-1')
    expect(resolveMainWorkspaceConfigurationId(binding)).toBe('worktree-1')
    expect(resolveMainHbsSessionWorkspaceBinding({ sessionId: 'session-1', preferProvisionedSessionWorktree: true, legacyPathSelectors: [], registeredWorkspaces: [] })).toBeUndefined()

    for (const sessionId of ['session-1', 'session-2']) {
      expect(bindMainProvisionedSessionWorktree({
        sessionId,
        workspace: { id: `worktree-${sessionId}`, path: root(`shutdown-${sessionId}`), kind: 'worktree', sessionId },
      })).toBeDefined()
    }
    clearAllMainHbsSessionWorkspaceRootSelections()
    for (const sessionId of ['session-1', 'session-2']) {
      expect(resolveMainHbsSessionWorkspaceBinding({ sessionId, preferProvisionedSessionWorktree: true, legacyPathSelectors: [], registeredWorkspaces: [] })).toBeUndefined()
    }
  })

  it('recovers a removed legacy workspace ID by exact path but never bypasses cross-session or invalid entries', () => {
    const workspaceRoot = root('legacy-id-replaced')
    const otherRoot = root('legacy-id-cross-session')

    expect(resolveMainHbsSessionWorkspaceBinding({
      sessionId: 'session-1',
      legacyRootSelectorToken: 'workspace-removed',
      legacyPathSelectors: [workspaceRoot],
      registeredWorkspaces: [{ id: 'workspace-readded', path: workspaceRoot, sessionId: 'session-1' }],
    })).toMatchObject({
      workspaceId: 'workspace-readded',
      sessionId: 'session-1',
      registeredPath: path.normalize(workspaceRoot),
      canonicalPath: fs.realpathSync.native(workspaceRoot),
    })

    expect(resolveMainHbsSessionWorkspaceBinding({
      sessionId: 'session-1',
      legacyRootSelectorToken: 'workspace-existing',
      legacyPathSelectors: [workspaceRoot],
      registeredWorkspaces: [
        { id: 'workspace-existing', path: otherRoot, sessionId: 'another-session' },
        { id: 'workspace-replacement', path: workspaceRoot, sessionId: 'session-1' },
      ],
    })).toBeUndefined()

    expect(resolveMainHbsSessionWorkspaceBinding({
      sessionId: 'session-1',
      legacyRootSelectorToken: 'workspace-existing',
      legacyPathSelectors: [workspaceRoot],
      registeredWorkspaces: [
        { id: 'workspace-existing', path: 'relative-path' },
        { id: 'workspace-replacement', path: workspaceRoot },
      ],
    })).toBeUndefined()
  })

  it('commits one-shot ordered multi-root selections, refreshes retargeted aliases, and fails closed when removed from registry', () => {
    const first = root('first')
    const second = root('second')
    const registeredWorkspaces = [
      { id: 'workspace-1', path: first, sessionId: 'session-1' },
      { id: 'workspace-2', path: second, sessionId: 'session-1' },
    ]
    const preparation = prepareMainHbsSessionWorkspaceRootSelection({
      sessionId: 'session-1',
      rootSelectorTokens: ['workspace-2', 'workspace-1'],
      registeredWorkspaces,
    })
    if (preparation.status !== 'ready') throw new Error(preparation.reasonCode)

    expect(resolveMainHbsSessionWorkspaceBinding({ sessionId: 'session-1', legacyPathSelectors: [], registeredWorkspaces })).toBeUndefined()
    const confirmation = issueMainHbsSessionWorkspaceRootSelectionConfirmation(preparation.intent)
    const binding = commitConfirmedMainHbsSessionWorkspaceRootSelection(confirmation)
    expect(binding?.roots.map((entry) => entry.workspaceId)).toEqual(['workspace-2', 'workspace-1'])
    expect(commitConfirmedMainHbsSessionWorkspaceRootSelection(confirmation)).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ sessionId: 'session-1', legacyPathSelectors: [], registeredWorkspaces })).toBe(binding)

    fs.renameSync(second, `${second}-replaced`)
    createdRoots.push(`${second}-replaced`)
    fs.mkdirSync(second)
    expect(resolveMainHbsSessionWorkspaceBinding({ sessionId: 'session-1', legacyPathSelectors: [], registeredWorkspaces })).toBe(binding)

    expect(resolveMainHbsSessionWorkspaceBinding({
      sessionId: 'session-1',
      legacyPathSelectors: [],
      registeredWorkspaces: registeredWorkspaces.slice(0, 1),
    })).toBeUndefined()

    const parent = root('retarget-parent')
    const targetA = path.join(parent, 'first')
    const targetB = path.join(parent, 'second')
    const linked = path.join(parent, 'linked')
    fs.mkdirSync(targetA)
    fs.mkdirSync(targetB)
    fs.symlinkSync(targetA, linked, process.platform === 'win32' ? 'junction' : 'dir')
    const aliasWorkspaces = [{ id: 'workspace-alias', path: linked, sessionId: 'session-alias' }]
    const aliasPrep = prepareMainHbsSessionWorkspaceRootSelection({
      sessionId: 'session-alias',
      rootSelectorTokens: ['workspace-alias'],
      registeredWorkspaces: aliasWorkspaces,
    })
    if (aliasPrep.status !== 'ready') throw new Error(aliasPrep.reasonCode)
    const committed = commitConfirmedMainHbsSessionWorkspaceRootSelection(
      issueMainHbsSessionWorkspaceRootSelectionConfirmation(aliasPrep.intent),
    )
    expect(committed?.canonicalPath).toBe(fs.realpathSync.native(targetA))

    if (process.platform === 'win32') fs.rmdirSync(linked)
    else fs.unlinkSync(linked)
    fs.symlinkSync(targetB, linked, process.platform === 'win32' ? 'junction' : 'dir')

    const refreshed = resolveMainHbsSessionWorkspaceBinding({
      sessionId: 'session-alias',
      legacyPathSelectors: [],
      registeredWorkspaces: aliasWorkspaces,
    })
    expect(refreshed).not.toBe(committed)
    expect(refreshed?.canonicalPath).toBe(fs.realpathSync.native(targetB))
    expect(resolveMainHbsSessionWorkspaceBinding({
      sessionId: 'session-alias',
      legacyPathSelectors: [],
      registeredWorkspaces: aliasWorkspaces,
    })).toBe(refreshed)
  })
})

describe('local sessions without a project', () => {
  beforeEach(() => {
    const parent = path.resolve('.tmp/test-artifacts/session-execution-directory')
    fs.mkdirSync(parent, { recursive: true })
    isolatedStorage.baseDir = fs.mkdtempSync(path.join(parent, 'run-'))
  })

  afterEach(() => {
    clearAllMainHbsSessionWorkspaceRootSelections()
    const target = isolatedStorage.baseDir
    isolatedStorage.baseDir = ''
    if (target) fs.rmSync(target, { recursive: true, force: true })
  })

  it('retains a private cwd across rebinding, isolates sessions and inherits it for child work', () => {
    const first = resolveMainSessionExecutionDirectory('first')
    fs.writeFileSync(path.join(first.canonicalPath, 'output.txt'), 'retain')
    expect(resolveMainSessionExecutionDirectory('first').canonicalPath).toBe(first.canonicalPath)
    expect(resolveMainSessionExecutionDirectory('second').canonicalPath).not.toBe(first.canonicalPath)
    expect(resolveMainWorkspaceConfigurationId(first)).toBeUndefined()
    expect(isMainSessionExecutionDirectory({ ...first })).toBe(false)
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => [] })
    const restored = authority.resolveHostWorkspaceWriteContext({
      sessionId: 'first', workspaceId: first.workspaceId, workspaceRoot: first.canonicalPath, folderPath: first.canonicalPath,
    })
    expect(restored).not.toBeNull()
    if (restored) authority.releaseContext(restored)
    expect(authority.resolveHostWorkspaceWriteContext({
      sessionId: 'second', workspaceId: first.workspaceId, workspaceRoot: first.canonicalPath, folderPath: first.canonicalPath,
    })).toBeNull()
    const child = inheritMainSessionExecutionDirectory(first, 'child')
    const context = issueChatHostWorkspaceExecutionContext({
      binding: child, folderPath: child.canonicalPath, sessionId: 'child', accessMode: 'workspace-write', loadWorkspaces: () => [],
    })
    try {
      const target = resolvePathWithinToolExecutionContext(context, 'output.txt')
      expect(fs.readFileSync(target.absolutePath, 'utf8')).toBe('retain')
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
    }
  })

  it('provides the default only for an explicitly unbound or legacy empty-placeholder local session', () => {
    const input = {
      sessionId: 'unbound', allowSessionDirectory: true, legacyRootSelectorToken: null,
      legacyPathSelectors: [null, undefined], registeredWorkspaces: [],
    }
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, allowSessionDirectory: false })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, legacyRootSelectorToken: 'removed-project' })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, legacyPathSelectors: [path.join(isolatedStorage.baseDir, 'missing')] })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ ...input, workspaceCollectionId: 'removed' })).toBeUndefined()
    expect(isMainSessionExecutionDirectory(resolveMainHbsSessionWorkspaceBinding(input))).toBe(true)

    const legacyPlaceholder = {
      sessionId: 'old-local', allowSessionDirectory: true,
      legacyRootSelectorToken: 'default', legacyPathSelectors: ['', undefined],
      registeredWorkspaces: [],
    }
    expect(isMainSessionExecutionDirectory(resolveMainHbsSessionWorkspaceBinding(legacyPlaceholder))).toBe(true)
    expect(resolveMainHbsSessionWorkspaceBinding({ ...legacyPlaceholder, allowSessionDirectory: false })).toBeUndefined()
    expect(resolveMainHbsSessionWorkspaceBinding({ ...legacyPlaceholder, legacyPathSelectors: [path.join(isolatedStorage.baseDir, 'other')] })).toBeUndefined()
    const realWorkspace = resolveMainHbsSessionWorkspaceBinding({
      ...legacyPlaceholder, registeredWorkspaces: [{ id: 'default', path: isolatedStorage.baseDir }],
    })
    expect(realWorkspace?.workspaceId).toBe('default')
    expect(isMainSessionExecutionDirectory(realWorkspace)).toBe(false)
  })

  it('does not create session files through a replaced storage subdirectory', () => {
    const outside = path.join(isolatedStorage.baseDir, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(isolatedStorage.baseDir, 'session-work'), 'junction')
    expect(() => resolveMainSessionExecutionDirectory('first')).toThrow('session_execution_directory_invalid')
    expect(fs.readdirSync(outside)).toEqual([])
  })
})

describe('Main Codex Environment attachment store and SQLite permission lifecycle', () => {
  const WORKSPACE = String.raw`C:\workspace`
  let runDirectory = ''

  function profile(profileId: ':workspace' | ':read-only') {
    const compiled = compileHbsPermissionProfileCatalog({
      catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
      policyCwd: WORKSPACE,
      selectedProfileId: profileId,
    })
    if (compiled.status !== 'compiled') throw new Error(compiled.reasonCode)
    return compiled
  }

  function threadConfig(profileId: ':workspace' | ':read-only' = ':workspace') {
    const compiled = profile(profileId)
    return {
      cwd: WORKSPACE,
      workspaceRoots: [WORKSPACE],
      permissionProfile: compiled.permissionProfile,
      activePermissionProfile: { id: profileId },
      profileWorkspaceRoots: [],
      allowLoginShell: true,
      selectedCapabilityRoots: [],
      configuredNetworkProxyConfig: compiled.configuredNetworkProxyConfig,
      networkProxyFeatureEnabled: false,
    } as const
  }

  function readSessionInstance(sessionId: string): string | null {
    const row = getDb().prepare(`
      SELECT instance_id AS instanceId
      FROM session_security_instances
      WHERE session_id = ?
    `).get(sessionId) as { instanceId?: string } | undefined
    return row?.instanceId ?? null
  }

  beforeEach(() => {
    fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
    runDirectory = fs.mkdtempSync(path.join(ARTIFACT_ROOT, 'permission-sqlite-storage-'))
    isolatedStorage.baseDir = runDirectory
  })

  afterEach(async () => {
    await closeDatabase()
    isolatedStorage.baseDir = ''
    if (runDirectory && path.dirname(path.resolve(runDirectory)) === ARTIFACT_ROOT) {
      await rm(runDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    runDirectory = ''
  })

  it.each([
    ['malformed JSON', '{"broken":'],
    ['JSON scalar', '1'],
    ['JSON array', '[]'],
  ])('rejects %s session metadata instead of treating it as empty', (_label, raw) => {
    initDatabase()
    createSession({ id: 'invalid', title: 'Invalid', createdAt: 1, updatedAt: 1 })
    getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(raw, 'invalid')

    expect(readMainHbsSessionEnvironmentAttachments('invalid')).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_environment_attachments_invalid',
    })
  })

  it('rejects SQL NULL metadata forged over normalized Core state', () => {
    initDatabase()
    createSession({
      id: 'core-null',
      title: 'Core null',
      createdAt: 1,
      updatedAt: 1,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const database = getDb()
    ensureHbsHarnessCoreStorageSchema(database)
    database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} (
        session_id, revision, created_at, updated_at
      ) VALUES ('core-null', 0, 1, 1)
    `).run()
    database.prepare('UPDATE sessions SET metadata = NULL WHERE id = ?').run('core-null')

    expect(readMainHbsSessionEnvironmentAttachments('core-null')).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_environment_attachments_invalid',
    })
  })

  it('waits for a Pending owner notification and supports abort, removal, and session retirement cancellation', async () => {
    initDatabase()
    createSession({ id: 'pending', title: 'Pending', createdAt: 1, updatedAt: 1 })
    const selection = {
      environmentId: 'local',
      cwd: WORKSPACE,
      workspaceRoots: [WORKSPACE],
      config: { state: 'pending' as const },
    }
    expect(replaceMainHbsSessionEnvironmentAttachments({
      sessionId: 'pending', selections: [selection], threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready' })
    const waiting = waitForMainHbsSessionEnvironmentSelection({ sessionId: 'pending', environmentId: 'local' })
    let settled = false
    void waiting.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    expect(markMainHbsSessionEnvironmentReady({
      sessionId: 'pending',
      selection,
      config: {
        allowLoginShell: true,
        permissionProfile: threadConfig().permissionProfile,
        activePermissionProfile: { id: ':workspace' },
      },
      threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready' })
    await expect(waiting).resolves.toMatchObject({ config: { state: 'ready' } })

    expect(replaceMainHbsSessionEnvironmentAttachments({
      sessionId: 'pending', selections: [selection], threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready' })
    const controller = new AbortController()
    const cancelled = waitForMainHbsSessionEnvironmentSelection({ sessionId: 'pending', environmentId: 'local', signal: controller.signal })
    controller.abort()
    await expect(cancelled).resolves.toBeUndefined()

    expect(replaceMainHbsSessionEnvironmentAttachments({
      sessionId: 'pending', selections: [selection], threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready' })
    const removedWhilePending = waitForMainHbsSessionEnvironmentSelection({ sessionId: 'pending', environmentId: 'local' })
    expect(replaceMainHbsSessionEnvironmentAttachments({
      sessionId: 'pending', selections: [], threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready', selections: [] })
    await expect(removedWhilePending).resolves.toBeUndefined()

    expect(replaceMainHbsSessionEnvironmentAttachments({
      sessionId: 'pending', selections: [selection], threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready' })
    const retiredWithSession = waitForMainHbsSessionEnvironmentSelection({ sessionId: 'pending', environmentId: 'local' })
    expect(cancelPendingMainHbsSessionEnvironmentWaiters('pending')).toBe(1)
    expect(cancelPendingMainHbsSessionEnvironmentWaiters('pending')).toBe(0)
    await expect(retiredWithSession).resolves.toBeUndefined()
  })

  it('inherits an atomic branch snapshot only from its Main-validated source', () => {
    initDatabase()
    createSession({
      id: 'parent', title: 'Parent', createdAt: 1, updatedAt: 1,
      metadata: { rendererOwned: 'parent' },
    })
    const selection = createDefaultMainHbsLocalEnvironmentSelection({ cwd: WORKSPACE, workspaceRoots: [WORKSPACE] })
    expect(replaceMainHbsSessionEnvironmentAttachments({
      sessionId: 'parent', selections: [selection], threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready', revision: 1 })

    const readOnly = profile(':read-only')
    expect(markMainHbsSessionEnvironmentReady({
      sessionId: 'parent',
      selection,
      config: {
        allowLoginShell: false,
        shell: { program: 'pwsh.exe', args: ['-NoProfile', '-Command'] },
        permissionProfile: readOnly.permissionProfile,
        activePermissionProfile: { id: ':read-only' },
        selectedCapabilityRoots: [{
          id: 'owner-capability',
          location: { type: 'environment', environmentId: 'local', path: String.raw`C:\workspace\capability` },
        }],
        configuredNetworkProxyConfig: readOnly.configuredNetworkProxyConfig,
      },
      threadConfig: threadConfig(),
    })).toMatchObject({ status: 'ready', revision: 2 })

    createSession({
      id: 'generic-child', title: 'Generic child', createdAt: 2, updatedAt: 2,
      metadata: { parentSessionId: 'parent', rendererOwned: 'generic' },
    })
    expect(readMainHbsSessionEnvironmentAttachments('generic-child')).toMatchObject({ status: 'ready', revision: 0, selections: [] })

    appendLegacySessionHistoryForTest('parent', [{
      id: 'source-message', sessionId: 'parent', role: 'user', content: 'branch here', timestamp: 2, isComplete: true,
    }])
    createSessionBranchThrough({
      sourceSessionId: 'parent',
      throughMessageId: 'source-message',
      targetSession: {
        id: 'child', title: 'Child', createdAt: 3, updatedAt: 3,
        metadata: { parentSessionId: 'unrelated-session', branchedFromMessageId: 'unrelated-message', rendererOwned: 'child' },
      },
    })
    const childBefore = readMainHbsSessionEnvironmentAttachments('child')
    expect(getSessionMetadata('child')).toMatchObject({
      rendererOwned: 'child', parentSessionId: 'parent', branchedFromMessageId: 'source-message',
    })
    expect(childBefore).toMatchObject({
      status: 'ready',
      revision: 2,
      selections: [{
        config: {
          state: 'ready',
          allowLoginShell: false,
          shell: { program: 'pwsh.exe', args: ['-NoProfile', '-Command'] },
          activePermissionProfile: { id: ':read-only' },
          selectedCapabilityRoots: [{ id: 'owner-capability' }],
        },
      }],
    })

    expect(replaceMainHbsSessionEnvironmentAttachments({
      sessionId: 'parent', selections: [selection], threadConfig: threadConfig(':read-only'),
    })).toMatchObject({ status: 'ready', revision: 3 })
    expect(readMainHbsSessionEnvironmentAttachments('child')).toEqual(childBefore)

    updateSessionMeta('child', { metadata: { rendererOwned: 'updated' } })
    expect(getSessionMetadata('child')).toMatchObject({
      rendererOwned: 'updated',
      [HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]: { revision: 2 },
    })
  })

  it('initializes and rotates session instances while reserving profile persistence for confirmed Main writes', () => {
    installHbsTrustedPermissionProfileCatalog({
      status: 'ready',
      snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
    })
    expect(resolveDatabasePath()).toBe(path.join(runDirectory, '.config', 'workbench.db'))

    initDatabase()
    createSession({
      id: 'default-session', title: 'Default', createdAt: 1, updatedAt: 1,
      metadata: { fixture: 'generation-2' },
    })
    expect(readSessionInstance('default-session')).toMatch(/^[0-9a-f]{32}$/)
    const defaultSelection = resolveSessionPermissionProfileSelection('default-session', { defaultModeId: 'approve_for_me' })
    expect(defaultSelection).toMatchObject({ status: 'ready', selection: { profileId: ':read-only', approvalReviewer: 'reviewer' } })
    if (defaultSelection.status === 'ready') expect(defaultSelection.selection.modeId).toBeUndefined()

    createSession({ id: 'seeded-session', title: 'Seeded', createdAt: 2, updatedAt: 2, permissionModeSeed: 'approve_for_me' })
    expect(getSessionMetadata('seeded-session')).toMatchObject({
      [HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY]: { schemaVersion: 1, modeId: 'approve_for_me' },
    })
    const seededSelection = resolveSessionPermissionProfileSelection('seeded-session', { defaultModeId: 'request' })
    expect(seededSelection).toMatchObject({ status: 'ready', selection: { profileId: ':read-only', approvalReviewer: 'reviewer' } })
    if (seededSelection.status === 'ready') expect(seededSelection.selection.modeId).toBeUndefined()
    createSession({
      id: 'seeded-session', title: 'Seeded updated', createdAt: 2, updatedAt: 3,
      metadata: { rendererOwned: true }, permissionModeSeed: 'request',
    })
    expect(getSessionMetadata('seeded-session')).toMatchObject({
      rendererOwned: true,
      [HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY]: { modeId: 'approve_for_me' },
    })

    const forgedFullAccess = {
      schemaVersion: 2,
      profileId: ':danger-full-access',
      revision: 88,
      selectedAt: '2026-08-11T01:00:00.000Z',
      authority: 'main-native-dialog-v1',
    }
    createSession({
      id: 'profile-session', title: 'Profile', createdAt: 2, updatedAt: 2,
      metadata: { rendererOwned: 'created', [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: forgedFullAccess },
    })
    const originalInstance = readSessionInstance('profile-session')
    expect(originalInstance).toMatch(/^[0-9a-f]{32}$/)
    expect(getSessionMetadata('profile-session')).toEqual({ rendererOwned: 'created' })

    ipcHarness.handlers.clear()
    registerHbsPermissionHandlers(
      () => null,
      { kind: 'development-origin', origin: 'http://127.0.0.1:5173' },
      async () => ({ confirmed: false, rememberFullAccess: false }),
    )
    const getProfile = ipcHarness.handlers.get('permissions:session-profile:get')
    if (!getProfile) throw new Error('Expected the permission profile GET handler')

    expect(getProfile({}, { sessionId: 'missing-session' })).toEqual({ ok: false, reasonCode: 'hbs_permission_session_not_found' })
    const initialProfile = getProfile({}, { sessionId: 'profile-session' })
    expect(initialProfile).toMatchObject({
      ok: true,
      selection: { sessionId: 'profile-session', profileId: ':workspace', modeId: 'request', executionStatus: 'ready', revision: 0, source: 'default' },
    })
    if (!initialProfile || typeof initialProfile !== 'object' || !('profiles' in initialProfile)) {
      throw new Error('Expected the persisted session profile projection')
    }
    expect((initialProfile.profiles as Array<{ profileId: string; kind: string }>)
      .filter((entry) => entry.kind === 'built-in')
      .map((entry) => entry.profileId))
      .toEqual([':read-only', ':workspace', ':danger-full-access'])

    updateSessionMeta('profile-session', {
      metadata: { rendererOwned: 'updated', [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: forgedFullAccess },
    })
    expect(getSessionMetadata('profile-session')).toEqual({ rendererOwned: 'updated' })
    expect(resolveSessionPermissionProfileSelection('profile-session')).toMatchObject({
      status: 'ready', selection: { profileId: ':read-only', revision: 0, source: 'default' },
    })

    const preparation = prepareSessionPermissionProfileChange({
      sessionId: 'profile-session',
      profileId: ':danger-full-access',
      expectedRevision: 0,
      expectedCatalogDigest: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT.catalogDigest,
      expectedProfileDigest: describeHbsTrustedPermissionProfile(
        DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
        ':danger-full-access',
      )!.profileDigest,
      catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
    })
    if (preparation.status !== 'prepared') throw new Error(`Expected prepared profile change, received ${preparation.status}`)
    const confirmation = issueHbsProfileSelectionConfirmation({
      intent: preparation.intent,
      parentWindow: Object.freeze({ kind: 'test-window' }),
      webContents: Object.freeze({ kind: 'test-web-contents' }),
      mainFrame: Object.freeze({ kind: 'test-main-frame' }),
      confirmationId: 'sqlite-lifecycle-confirmation',
      confirmedAt: new Date('2026-08-11T02:00:00.000Z'),
    })
    if (!confirmation) throw new Error('Expected an issued confirmation')

    expect(commitConfirmedSessionPermissionProfileChange(confirmation)).toMatchObject({
      status: 'updated',
      selection: { sessionId: 'profile-session', profileId: ':danger-full-access', revision: 1 },
    })
    const confirmedProfile = getSessionMetadata('profile-session')?.[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]
    expect(confirmedProfile).toEqual({
      schemaVersion: 6,
      profileId: ':danger-full-access',
      approvalPolicy: 'never',
      approvalReviewer: 'user',
      profileKind: 'built-in',
      profileSelectionSource: 'explicit',
      revision: 1,
      selectedAt: '2026-08-11T02:00:00.000Z',
      authority: 'main-native-dialog-v2',
      profileDigest: describeHbsTrustedPermissionProfile(
        DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
        ':danger-full-access',
      )!.profileDigest,
      compilerVersion: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT.compilerVersion,
    })

    updateSessionMeta('profile-session', {
      metadata: {
        rendererOwned: 'cannot-overwrite',
        [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { ...forgedFullAccess, profileId: ':workspace' },
      },
    })
    expect(getSessionMetadata('profile-session')).toEqual({
      rendererOwned: 'cannot-overwrite',
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: confirmedProfile,
    })

    deleteSession('profile-session')
    expect(readSessionInstance('profile-session')).toBeNull()

    createSession({
      id: 'profile-session', title: 'Recreated', createdAt: 3, updatedAt: 3,
      metadata: { rendererOwned: 'restore-attempt', [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: confirmedProfile },
    })
    const recreatedInstance = readSessionInstance('profile-session')
    expect(recreatedInstance).toMatch(/^[0-9a-f]{32}$/)
    expect(recreatedInstance).not.toBe(originalInstance)
    expect(getSessionMetadata('profile-session')).toEqual({ rendererOwned: 'restore-attempt' })
    expect(resolveSessionPermissionProfileSelection('profile-session')).toMatchObject({
      status: 'ready', selection: { profileId: ':read-only', revision: 0, source: 'default' },
    })
  })
})
