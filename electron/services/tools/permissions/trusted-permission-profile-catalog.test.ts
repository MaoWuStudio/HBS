// SPDX-License-Identifier: MPL-2.0
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  compileHbsPermissionProfileCatalog,
} from '../../sandbox/command-sandbox-profile-catalog'
import {
  isIssuedHbsEnvironmentPermissionSnapshot,
  issueHbsEnvironmentPermissionSnapshot,
} from './environment-permission-snapshot'
import {
  consumeHbsProfileSelectionConfirmation,
  isIssuedHbsProfileSelectionIntent,
  issueHbsProfileSelectionConfirmation,
  issueHbsProfileSelectionIntent,
} from './profile-selection-confirmation'
import {
  DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
  describeHbsTrustedPermissionProfiles,
  isIssuedHbsTrustedPermissionProfileCatalogSnapshot,
  isIssuedHbsTrustedResolvedPermissionProfile,
  loadHbsTrustedPermissionProfileCatalog,
  resolveHbsTrustedPermissionProfileForWorkspace
} from './trusted-permission-profile-catalog'
import {
  getHbsTrustedPermissionProfileCatalogHostState,
  installHbsTrustedPermissionProfileCatalog,
} from './trusted-permission-profile-catalog-host'

describe('Main-only trusted Permission Profile catalog', () => {
  let testRoot: string
  let securityRoot: string
  let workspaceRoot: string
  let catalogPath: string

  beforeEach(async () => {
    testRoot = await mkdtemp(path.join(os.tmpdir(), 'hbs-trusted-permissions-'))
    securityRoot = path.join(testRoot, 'security')
    workspaceRoot = path.join(testRoot, 'workspace')
    catalogPath = path.join(securityRoot, 'permission-profiles.json')
    await Promise.all([
      mkdir(securityRoot, { recursive: true }),
      mkdir(workspaceRoot, { recursive: true }),
    ])
  })

  afterEach(async () => {
    await rm(testRoot, { recursive: true, force: true })
  })

  async function load(filePath = catalogPath) {
    return loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath: filePath,
      workspaceRoots: [workspaceRoot],
      generation: 7,
      loadedAt: '2026-08-11T00:00:00.000Z',
    })
  }

  async function writeCatalog(value: unknown, filePath = catalogPath) {
    await writeFile(filePath, JSON.stringify(value), 'utf8')
  }

  it('returns the exact issued built-in snapshot only when the file is missing', async () => {
    const result = await load()

    expect(result).toEqual({
      status: 'ready',
      snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
    })
    if (result.status !== 'ready') return
    expect(result.snapshot).toBe(DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT)
    expect(result.snapshot.defaultProfileId).toBe(':workspace')
    expect(isIssuedHbsTrustedPermissionProfileCatalogSnapshot(result.snapshot)).toBe(true)
    expect(Object.isFrozen(result.snapshot)).toBe(true)
  })

  it('loads a canonical custom snapshot and resolves it only from the exact object', async () => {
    await writeCatalog({
      permissions: {
        dev: {
          extends: 'base',
          description: 'Development profile',
          filesystem: {
            glob_scan_max_depth: 4,
            ':workspace_roots': { 'private/**/*.env': 'deny' },
          },
        },
        base: {
          extends: ':workspace',
          filesystem: { ':workspace_roots': { cache: 'write' } },
        },
      },
      default_permissions: 'dev',
    })

    const loaded = await load()
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return
    expect(loaded.snapshot.customProfiles.dev).toMatchObject({
      description: 'Development profile',
      inheritanceClosure: [':workspace', 'base', 'dev'],
      profileDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
    expect(Object.isFrozen(loaded.snapshot.customProfiles.dev.inheritanceClosure)).toBe(true)

    const forged = { ...loaded.snapshot }
    expect(resolveHbsTrustedPermissionProfileForWorkspace(forged, {
      profileId: 'dev',
      policyCwd: workspaceRoot,
    })).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_catalog_snapshot_invalid',
    })

    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'dev',
      policyCwd: workspaceRoot,
      workspaceRoots: [workspaceRoot],
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready') return
    expect(isIssuedHbsTrustedResolvedPermissionProfile(resolved.profile)).toBe(true)
    expect(resolved.profile).toMatchObject({
      profileId: 'dev',
      profileKind: 'custom',
      policyCwd: workspaceRoot,
      workspaceRoots: [workspaceRoot],
      permissionProfile: { type: 'managed', network: 'restricted' },
    })
    if (resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    const entries = resolved.profile.permissionProfile.file_system.entries
    expect(entries).toEqual(expect.arrayContaining([
      {
        path: { type: 'special', value: { kind: 'project_roots' } },
        access: 'write',
      },
      {
        path: { type: 'special', value: { kind: 'project_roots', subpath: 'cache' } },
        access: 'write',
      },
    ]))
    expect(entries.filter((entry) => entry.missing_path_behavior === 'skip')).toEqual([])
  })

  it('does not add HBS-only metadata entries to an ordinary custom writable root', async () => {
    const ordinaryRoot = path.join(testRoot, 'custom-output')
    await writeCatalog({
      default_permissions: 'writer',
      permissions: {
        writer: {
          filesystem: {
            [ordinaryRoot]: 'write',
            ':tmpdir': 'write',
          },
        },
      },
    })
    const loaded = await load()
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return
    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'writer',
      policyCwd: workspaceRoot,
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready'
      || resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    const entries = resolved.profile.permissionProfile.file_system.entries
    expect(entries).toContainEqual({ path: { type: 'path', path: ordinaryRoot }, access: 'write' })
    expect(entries.filter((entry) => entry.missing_path_behavior === 'skip')).toEqual([])
    expect(entries.filter((entry) => (
      entry.path.type === 'special' && entry.path.value.kind === 'tmpdir'
    ))).toEqual([{ path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' }])
  })

  it('allows an explicit custom write root that overlaps the Main security catalog root', async () => {
    await writeCatalog({
      default_permissions: 'self-modifying',
      permissions: {
        'self-modifying': {
          filesystem: { [securityRoot]: 'write' },
        },
      },
    })
    const loaded = await load()
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return

    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'self-modifying',
      policyCwd: workspaceRoot,
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    expect(resolved.profile.permissionProfile.file_system.entries).toContainEqual({
      path: { type: 'path', path: securityRoot },
      access: 'write',
    })
  })

  it('allows an explicit custom write root that overlaps another Main authority store', async () => {
    const authorityRoot = path.join(testRoot, 'main-authority')
    await mkdir(authorityRoot, { recursive: true })
    await writeCatalog({
      default_permissions: 'authority-modifying',
      permissions: {
        'authority-modifying': {
          filesystem: { [authorityRoot]: 'write' },
        },
      },
    })
    const loaded = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath,
      workspaceRoots: [workspaceRoot],
      generation: 7,
      loadedAt: '2026-08-11T00:00:00.000Z',
    })
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return

    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'authority-modifying',
      policyCwd: workspaceRoot,
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    expect(resolved.profile.permissionProfile.file_system.entries).toContainEqual({
      path: { type: 'path', path: authorityRoot },
      access: 'write',
    })
    expect(resolved.profile.permissionProfile.file_system.entries).not.toContainEqual({
      path: { type: 'path', path: authorityRoot },
      access: 'deny',
    })
  })

  it.each(['exact', 'child'] as const)(
    'allows a custom absolute %s read grant inside a Main authority store',
    async (scope) => {
      const authorityRoot = path.join(testRoot, 'main-authority')
      const readRoot = scope === 'exact' ? authorityRoot : path.join(authorityRoot, 'secrets')
      await mkdir(readRoot, { recursive: true })
      await writeCatalog({
        default_permissions: 'authority-reader',
        permissions: {
          'authority-reader': {
            filesystem: { [readRoot]: 'read' },
          },
        },
      })
      const loaded = await loadHbsTrustedPermissionProfileCatalog({
        securityRoot,
        catalogPath,
        workspaceRoots: [workspaceRoot],
      })
      expect(loaded.status).toBe('ready')
      if (loaded.status !== 'ready') return

      const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
        profileId: 'authority-reader',
        policyCwd: workspaceRoot,
      })
      expect(resolved.status).toBe('ready')
      if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
        || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
      expect(resolved.profile.permissionProfile.file_system.entries).toContainEqual({
        path: { type: 'path', path: readRoot },
        access: 'read',
      })
      expect(resolved.profile.permissionProfile.file_system.entries).not.toContainEqual({
        path: { type: 'path', path: authorityRoot },
        access: 'deny',
      })
    },
  )

  it('allows a materialized project-root read grant inside a Main authority store', async () => {
    const authorityRoot = path.join(workspaceRoot, '.config')
    await mkdir(path.join(authorityRoot, 'secrets'), { recursive: true })
    const relativeSecretsSubpath = path.join('.config', 'secrets')
    await writeCatalog({
      default_permissions: 'project-authority-reader',
      permissions: {
        'project-authority-reader': {
          filesystem: {
            ':workspace_roots': { [relativeSecretsSubpath]: 'read' },
          },
        },
      },
    })
    const loaded = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath,
      workspaceRoots: [workspaceRoot],
    })
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return

    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'project-authority-reader',
      policyCwd: workspaceRoot,
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    expect(resolved.profile.permissionProfile.file_system.entries).toContainEqual({
      path: {
        type: 'special',
        value: { kind: 'project_roots', subpath: path.join('.config', 'secrets') },
      },
      access: 'read',
    })
  })

  it('keeps a broad custom root read without carving out the Main authority store', async () => {
    const authorityRoot = path.join(testRoot, 'main-authority')
    await mkdir(authorityRoot, { recursive: true })
    await writeCatalog({
      default_permissions: 'broad-reader',
      permissions: {
        'broad-reader': {
          filesystem: { ':root': 'read' },
        },
      },
    })
    const loaded = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath,
      workspaceRoots: [workspaceRoot],
    })
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return

    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'broad-reader',
      policyCwd: workspaceRoot,
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    expect(resolved.profile.permissionProfile.file_system.entries).toContainEqual({
      path: { type: 'special', value: { kind: 'root' } },
      access: 'read',
    })
    expect(resolved.profile.permissionProfile.file_system.entries).not.toContainEqual({
      path: { type: 'path', path: authorityRoot },
      access: 'deny',
    })
  })

  it('does not reject the built-in workspace profile when a Main authority store overlaps it', async () => {
    const authorityRoot = path.join(workspaceRoot, '.config')
    await mkdir(authorityRoot, { recursive: true })
    const loaded = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath,
      workspaceRoots: [workspaceRoot],
    })
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return
    expect(loaded.snapshot).toBe(DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT)

    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: ':workspace',
      policyCwd: workspaceRoot,
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    expect(resolved.profile.permissionProfile.file_system.entries).toContainEqual({
      path: { type: 'special', value: { kind: 'project_roots' } },
      access: 'write',
    })
    expect(resolved.profile.permissionProfile.file_system.entries).not.toContainEqual({
      path: { type: 'path', path: authorityRoot },
      access: 'deny',
    })
  })

  it.each([':read-only', ':workspace'] as const)(
    'does not append a Main authority deny rule to managed %s',
    async (profileId) => {
      const authorityRoot = path.join(testRoot, 'main-authority')
      await mkdir(authorityRoot, { recursive: true })
      const loaded = await loadHbsTrustedPermissionProfileCatalog({
        securityRoot,
        catalogPath,
        workspaceRoots: [workspaceRoot],
      })
      expect(loaded.status).toBe('ready')
      if (loaded.status !== 'ready') return

      const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
        profileId,
        policyCwd: workspaceRoot,
      })
      expect(resolved.status).toBe('ready')
      if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
        || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
      expect(resolved.profile.permissionProfile.file_system.entries).not.toContainEqual({
        path: { type: 'path', path: authorityRoot },
        access: 'deny',
      })
    },
  )

  it('keeps explicit danger-full-access unsandboxed after native profile confirmation', async () => {
    const authorityRoot = path.join(testRoot, 'main-authority')
    await mkdir(authorityRoot, { recursive: true })
    const loaded = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot,
      catalogPath,
      workspaceRoots: [workspaceRoot],
    })
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return

    expect(resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: ':danger-full-access',
      policyCwd: workspaceRoot,
    })).toMatchObject({
      status: 'ready',
      profile: { permissionProfile: { type: 'disabled' } },
    })
  })

  it('accepts the fixed Codex custom network configuration sidecar', async () => {
    await writeCatalog({
      default_permissions: 'online',
      permissions: {
        online: {
          network: {
            enabled: true,
            mode: 'limited',
            domains: { 'Example.COM.': 'allow' },
          },
        },
      },
    })
    const loaded = await load()
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return
    expect(resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'online',
      policyCwd: workspaceRoot,
    })).toMatchObject({
      status: 'ready',
      profile: {
        permissionProfile: { type: 'managed', network: 'enabled' },
        diagnostics: [
          'Permissions profile `online` does not define any recognized filesystem entries for this version of HBS. Filesystem access will remain restricted. Upgrade HBS if this profile expects filesystem permissions.',
        ],
      },
    })
  })

  it('keeps only the explicit metadata write from fixed custom profile resolution', async () => {
    await writeCatalog({
      default_permissions: 'metadata-writer',
      permissions: {
        'metadata-writer': {
          extends: ':workspace',
          filesystem: { ':workspace_roots': { '.codex': 'write' } },
        },
      },
    })
    const loaded = await load()
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return
    const resolved = resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'metadata-writer',
      policyCwd: workspaceRoot,
    })
    expect(resolved.status).toBe('ready')
    if (resolved.status !== 'ready' || resolved.profile.permissionProfile.type !== 'managed'
      || resolved.profile.permissionProfile.file_system.type !== 'restricted') return
    const entries = resolved.profile.permissionProfile.file_system.entries
    expect(entries).toContainEqual({
      path: { type: 'special', value: { kind: 'project_roots', subpath: '.codex' } },
      access: 'write',
    })
    expect(entries).not.toContainEqual({
      path: { type: 'special', value: { kind: 'project_roots', subpath: '.codex' } },
      access: 'read',
      missing_path_behavior: 'skip',
    })
    expect(entries.filter((entry) => entry.missing_path_behavior === 'skip')).toEqual([])
  })

  it('preserves the fixed Codex full-root write profile instead of adding an HBS deny', async () => {
    await writeCatalog({
      default_permissions: 'root-writer',
      permissions: { 'root-writer': { filesystem: { ':root': 'write' } } },
    })
    const loaded = await load()
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return
    expect(resolveHbsTrustedPermissionProfileForWorkspace(loaded.snapshot, {
      profileId: 'root-writer',
      policyCwd: workspaceRoot,
    })).toMatchObject({
      status: 'ready',
      profile: {
        permissionProfile: {
          type: 'managed',
          file_system: {
            entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'write' }],
          },
        },
      },
    })
  })

  it('rejects corrupt files without a last-known-good fallback and has no HBS-only size cap', async () => {
    await writeCatalog({ default_permissions: ':workspace', permissions: {} })
    expect((await load()).status).toBe('ready')

    await writeFile(catalogPath, '{not-json', 'utf8')
    expect(await load()).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_catalog_json_invalid',
    })

    await writeFile(catalogPath, `${JSON.stringify({
      default_permissions: ':workspace',
      permissions: {},
    })}${' '.repeat(300 * 1024)}`, 'utf8')
    expect(await load()).toMatchObject({ status: 'ready' })
  })

  it('loads the configured catalog path without a control-root restriction', async () => {
    const outside = path.join(testRoot, 'outside.json')
    await writeFile(
      outside,
      JSON.stringify({ default_permissions: ':workspace', permissions: {} }),
      'utf8',
    )
    expect(await load(outside)).toMatchObject({
      status: 'ready',
      snapshot: { source: { kind: 'security-root-json', catalogPath: outside } },
    })

    const workspaceCatalog = path.join(workspaceRoot, 'permissions.json')
    await writeFile(
      workspaceCatalog,
      JSON.stringify({ default_permissions: ':workspace', permissions: {} }),
      'utf8',
    )
    const workspaceLoaded = await loadHbsTrustedPermissionProfileCatalog({
      securityRoot: workspaceRoot,
      catalogPath: workspaceCatalog,
      workspaceRoots: [workspaceRoot],
    })
    expect(workspaceLoaded).toMatchObject({
      status: 'ready',
      snapshot: {
        source: { kind: 'security-root-json', catalogPath: workspaceCatalog },
      },
    })
  })

  it('follows the configured catalog symlink like the stable config reader', async (context) => {
    const target = path.join(testRoot, 'target.json')
    await writeFile(target, JSON.stringify({ default_permissions: ':workspace', permissions: {} }), 'utf8')
    try {
      await symlink(target, catalogPath, 'file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') {
        context.skip()
        return
      }
      throw error
    }
    expect(await load()).toMatchObject({ status: 'ready' })
  })

  it('uses canonical semantic digests independent of JSON key order and file path', async () => {
    const firstPath = path.join(securityRoot, 'first.json')
    const secondPath = path.join(securityRoot, 'second.json')
    await writeCatalog({
      default_permissions: 'dev',
      permissions: {
        base: { extends: ':read-only', filesystem: { ':workspace_roots': { cache: 'write' } } },
        dev: { extends: 'base', description: 'dev' },
      },
    }, firstPath)
    await writeCatalog({
      permissions: {
        dev: { description: 'dev', extends: 'base' },
        base: { filesystem: { ':workspace_roots': { cache: 'write' } }, extends: ':read-only' },
      },
      default_permissions: 'dev',
    }, secondPath)
    const [first, second] = await Promise.all([load(firstPath), load(secondPath)])
    expect(first.status).toBe('ready')
    expect(second.status).toBe('ready')
    if (first.status !== 'ready' || second.status !== 'ready') return
    expect(first.snapshot.catalogDigest).toBe(second.snapshot.catalogDigest)
    expect(first.snapshot.customProfiles.dev.profileDigest)
      .toBe(second.snapshot.customProfiles.dev.profileDigest)
  })

  it('rejects cycles while preserving fixed names, deep inheritance and unbounded deny globs', async () => {
    await writeCatalog({
      default_permissions: 'a',
      permissions: { a: { extends: 'b' }, b: { extends: 'a' } },
    })
    expect(await load()).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_permission_profile_catalog_invalid',
    })

    const permissions: Record<string, unknown> = {}
    for (let index = 0; index < 40; index += 1) {
      permissions[`p${index}`] = {
        ...(index === 39
          ? { extends: ':read-only' }
          : { extends: `p${index + 1}` }),
      }
    }
    await writeCatalog({ default_permissions: 'p0', permissions })
    expect(await load()).toMatchObject({ status: 'ready' })

    await writeCatalog({
      default_permissions: 'deny-secrets',
      permissions: {
        'deny-secrets': { filesystem: { ':workspace_roots': { '**/*.env': 'deny' } } },
      },
    })
    const denyGlob = await load()
    expect(denyGlob).toMatchObject({ status: 'ready' })
    if (denyGlob.status === 'ready') {
      expect(denyGlob.snapshot.customProfiles['deny-secrets']?.diagnostics).toEqual([
        'Filesystem deny-read glob `:workspace_roots/**/*.env` uses `**`. Non-macOS sandboxing does not support unbounded `**` natively; set `glob_scan_max_depth` in this filesystem profile to cap Linux glob expansion and silence this warning, or enumerate explicit depths such as `*.env`, `*/*.env`, and `*/*/*.env`.',
      ])
    }

    await writeCatalog({
      default_permissions: 'team_profile/dev.v1',
      permissions: {
        'team_profile/dev.v1': {
          description: 'x'.repeat(8_192),
          extends: ':read-only',
        },
      },
    })
    const fixedName = await load()
    expect(fixedName).toMatchObject({ status: 'ready' })
    if (fixedName.status === 'ready') {
      expect(fixedName.snapshot.customProfiles['team_profile/dev.v1']).toBeDefined()
    }
  })

  it.each(['win32', 'linux', 'darwin'] as const)(
    'marks built-in profiles selectable on %s hosts without hardcoding a Windows root',
    (platform) => {
      const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
      try {
        const profiles = describeHbsTrustedPermissionProfiles(
          DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
        )
        expect(profiles.map(p => ({ id: p.profileId, selectable: p.selectable }))).toEqual([
          { id: ':read-only', selectable: false },
          { id: ':workspace', selectable: true },
          { id: ':danger-full-access', selectable: true },
        ])
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(process, 'platform', originalDescriptor)
        }
      }
    },
  )

  it('drops a prior custom host snapshot when a later catalog load is unavailable', async () => {
    await writeCatalog({
      default_permissions: 'team-safe',
      permissions: { 'team-safe': { extends: ':workspace' } },
    })
    const loaded = await load()
    expect(loaded.status).toBe('ready')
    if (loaded.status !== 'ready') return

    const ready = installHbsTrustedPermissionProfileCatalog(loaded)
    expect(ready.status).toBe('ready')
    if (ready.status !== 'ready') return
    expect(ready.snapshot).toBe(loaded.snapshot)

    const unavailable = installHbsTrustedPermissionProfileCatalog(Object.freeze({
      status: 'unavailable' as const,
      reasonCode: 'hbs_permission_profile_catalog_json_invalid' as const,
      details: Object.freeze(['catalog_json_parse_failed']),
    }))
    expect(unavailable).toMatchObject({
      status: 'unavailable',
      customCatalogStatus: 'unavailable',
      unavailableReasonCode: 'hbs_permission_profile_catalog_json_invalid',
    })
    expect('snapshot' in unavailable).toBe(false)
    expect(getHbsTrustedPermissionProfileCatalogHostState()).toBe(unavailable)
  })
})

describe('Codex profile selection confirmation capabilities', () => {
  function issueIntent() {
    return issueHbsProfileSelectionIntent({
      sessionId: 'session-1',
      sessionInstanceId: 'instance-1',
      currentProfileId: ':workspace',
      expectedRevision: 3,
      expectedSelectionDigest: `sha256:${'a'.repeat(64)}`,
      targetProfileId: ':danger-full-access',
      targetProfileKind: 'built-in',
      expectedCatalogDigest: `sha256:${'b'.repeat(64)}`,
      targetProfileDigest: `sha256:${'c'.repeat(64)}`,
      targetCompilerVersion: 'test-compiler-v1',
    })
  }

  it('recognizes only exact frozen intents and refuses confirmation issuance for structural clones', () => {
    const intent = issueIntent()
    const clone = { ...intent }
    const serializedClone = JSON.parse(JSON.stringify(intent)) as unknown

    expect(intent).toMatchObject({
      sessionId: 'session-1',
      sessionInstanceId: 'instance-1',
      currentProfileId: ':workspace',
      expectedRevision: 3,
      targetProfileId: ':danger-full-access',
    })
    expect(Object.isFrozen(intent)).toBe(true)
    expect(isIssuedHbsProfileSelectionIntent(intent)).toBe(true)
    expect(isIssuedHbsProfileSelectionIntent(clone)).toBe(false)
    expect(isIssuedHbsProfileSelectionIntent(serializedClone)).toBe(false)

    const context = {
      parentWindow: Object.freeze({ kind: 'window' }),
      webContents: Object.freeze({ kind: 'web-contents' }),
      mainFrame: Object.freeze({ kind: 'main-frame' }),
      confirmationId: 'confirmation-clone',
      confirmedAt: new Date('2026-08-11T01:02:03.000Z'),
    }
    expect(issueHbsProfileSelectionConfirmation({ ...context, intent: clone })).toBeNull()
    expect(issueHbsProfileSelectionConfirmation({ ...context, intent: serializedClone })).toBeNull()
  })

  it('binds confirmation to exact native-window identities, rejects clones/empty ids, and burns once', () => {
    const intent = issueIntent()
    const parentWindow = Object.freeze({ kind: 'window' })
    const webContents = Object.freeze({ kind: 'web-contents' })
    const mainFrame = Object.freeze({ kind: 'main-frame' })
    const baseContext = {
      intent,
      parentWindow,
      webContents,
      mainFrame,
      confirmedAt: new Date('2026-08-11T01:02:03.000Z'),
    }

    expect(issueHbsProfileSelectionConfirmation({ ...baseContext, confirmationId: '' })).toBeNull()

    const confirmation = issueHbsProfileSelectionConfirmation({
      ...baseContext,
      confirmationId: 'confirmation-exact',
    })
    if (!confirmation) throw new Error('Expected confirmation issuance')
    expect(confirmation).toMatchObject({
      intent,
      parentWindow,
      webContents,
      mainFrame,
      confirmationId: 'confirmation-exact',
      confirmedAt: '2026-08-11T01:02:03.000Z',
    })
    expect(confirmation.intent).toBe(intent)
    expect(confirmation.parentWindow).toBe(parentWindow)
    expect(confirmation.webContents).toBe(webContents)
    expect(confirmation.mainFrame).toBe(mainFrame)
    expect(Object.isFrozen(confirmation)).toBe(true)

    expect(consumeHbsProfileSelectionConfirmation({ ...confirmation })).toBeNull()
    expect(consumeHbsProfileSelectionConfirmation(
      JSON.parse(JSON.stringify(confirmation)) as unknown,
    )).toBeNull()
    expect(consumeHbsProfileSelectionConfirmation(confirmation)).toBe(confirmation)
    expect(consumeHbsProfileSelectionConfirmation(confirmation)).toBeNull()
  })
})

describe('Codex Environment permission snapshot', () => {
  const CWD = String.raw`C:\workspace`
  const OWNER_CWD = String.raw`C:\workspace\owner`

  function profile(profileId: ':read-only' | ':workspace') {
    const compilation = compileHbsPermissionProfileCatalog({
      catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
      policyCwd: CWD,
      selectedProfileId: profileId,
    })
    if (compilation.status !== 'compiled') throw new Error(compilation.reasonCode)
    return compilation.permissionProfile
  }

  function networkEnabledWorkspaceProfile() {
    const workspace = profile(':workspace')
    if (workspace.type !== 'managed') throw new Error('Expected managed workspace profile')
    return Object.freeze({ ...workspace, network: 'enabled' as const })
  }

  function threadConfig() {
    return Object.freeze({
      cwd: CWD,
      workspaceRoots: Object.freeze([CWD]),
      permissionProfile: profile(':workspace'),
      activePermissionProfile: Object.freeze({ id: ':workspace' as const }),
      profileWorkspaceRoots: Object.freeze([]),
      allowLoginShell: true,
      selectedCapabilityRoots: Object.freeze([]),
    })
  }

  it('keeps retired proxy configuration from silently becoming direct network access', () => {
    const configuredNetworkProxyConfig = { enabled: true, domains: { 'example.com': 'allow' as const } }
    const input = {
      ...threadConfig(), permissionProfile: networkEnabledWorkspaceProfile(),
      networkProxyFeatureEnabled: true, configuredNetworkProxyConfig,
    }
    expect(issueHbsEnvironmentPermissionSnapshot({ threadConfig: input })).toMatchObject({
      status: 'unavailable', reasonCode: 'hbs_environment_network_proxy_retired',
    })
    expect(input.configuredNetworkProxyConfig).toEqual(configuredNetworkProxyConfig)
    expect(issueHbsEnvironmentPermissionSnapshot({ threadConfig: { ...input, permissionProfile: profile(':workspace') } }).status).toBe('ready')
    const direct = issueHbsEnvironmentPermissionSnapshot({ threadConfig: { ...input, networkProxyFeatureEnabled: false } })
    expect(direct.status).toBe('ready')
    if (direct.status === 'ready') {
      expect(direct.snapshot.config.permissionProfile.permissionProfile).toMatchObject({ network: 'enabled' })
      expect(direct.snapshot.config).not.toHaveProperty('managedNetworkAuthority')
    }
  })

  it('retains dormant credential-broker data and copies FromThread config as a branded snapshot', () => {
    expect(issueHbsEnvironmentPermissionSnapshot({
      threadConfig: { ...threadConfig(), credentialBroker: { enabled: true } },
    })).toMatchObject({ status: 'ready', snapshot: { config: { credentialBroker: { enabled: true } } } })

    const resolution = issueHbsEnvironmentPermissionSnapshot({ threadConfig: threadConfig() })
    expect(resolution.status).toBe('ready')
    if (resolution.status !== 'ready') return
    expect(resolution.snapshot).toMatchObject({
      environmentId: 'local',
      configOrigin: 'thread',
      cwd: CWD,
      workspaceRoots: [CWD],
      config: {
        allowLoginShell: true,
        permissionProfile: {
          activePermissionProfile: { id: ':workspace' },
          permissionProfile: { type: 'managed' },
        },
        selectedCapabilityRoots: [],
      },
    })
    expect(isIssuedHbsEnvironmentPermissionSnapshot(resolution.snapshot)).toBe(true)
    expect(isIssuedHbsEnvironmentPermissionSnapshot({ ...resolution.snapshot })).toBe(false)
  })

  it('keeps a Ready owner read-only profile and binds owner shell program/args into the attachment digest', () => {
    const selection = {
      environmentId: 'local',
      cwd: OWNER_CWD,
      workspaceRoots: [CWD],
      config: {
        state: 'ready' as const,
        allowLoginShell: false,
        shell: { program: 'pwsh.exe', args: ['-NoProfile', '-Command'] },
        permissionProfile: profile(':read-only'),
        activePermissionProfile: { id: ':read-only' as const },
        selectedCapabilityRoots: [{
          id: 'owner-capability-root',
          location: { type: 'environment' as const, environmentId: 'local', path: OWNER_CWD },
        }],
      },
    }
    const resolution = issueHbsEnvironmentPermissionSnapshot({ threadConfig: threadConfig(), selection })
    const changed = issueHbsEnvironmentPermissionSnapshot({
      threadConfig: threadConfig(),
      selection: { ...selection, config: { ...selection.config, shell: { ...selection.config.shell, args: ['-Command'] } } },
    })

    expect(resolution.status).toBe('ready')
    expect(changed.status).toBe('ready')
    if (resolution.status !== 'ready' || changed.status !== 'ready') return
    expect(resolution.snapshot).toMatchObject({
      configOrigin: 'owner',
      cwd: OWNER_CWD,
      config: {
        allowLoginShell: false,
        shell: { program: 'pwsh.exe', args: ['-NoProfile', '-Command'] },
        permissionProfile: {
          activePermissionProfile: { id: ':read-only' },
          permissionProfile: { type: 'managed', network: 'restricted' },
        },
        selectedCapabilityRoots: [{ id: 'owner-capability-root' }],
      },
    })
    expect(resolution.snapshot.environmentDigest).not.toBe(changed.snapshot.environmentDigest)
    expect(resolution.snapshot.environmentProfileDigest).toBe(changed.snapshot.environmentProfileDigest)
  })

  it('reports remote as unsupported, preserves differently-rooted local Environments, and allows >1024-char ids', () => {
    for (const environmentId of ['remote-1', `remote-${'e'.repeat(1_025)}`]) {
      expect(issueHbsEnvironmentPermissionSnapshot({
        threadConfig: threadConfig(),
        selection: { environmentId, cwd: CWD, workspaceRoots: [CWD], config: { state: 'from_thread' } },
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'hbs_environment_not_supported',
        details: ['remote_environment_retired_use_local'],
      })
    }

    const differentlyRooted = issueHbsEnvironmentPermissionSnapshot({
      threadConfig: threadConfig(),
      selection: {
        environmentId: 'local',
        cwd: String.raw`D:\other`,
        workspaceRoots: [String.raw`D:\other`],
        config: { state: 'from_thread' },
      },
    })
    expect(differentlyRooted).toMatchObject({
      status: 'ready',
      snapshot: { environmentId: 'local', cwd: String.raw`D:\other`, workspaceRoots: [String.raw`D:\other`] },
    })

    const rootId = `root-${'r'.repeat(1_025)}`
    const longCapRoot = issueHbsEnvironmentPermissionSnapshot({
      threadConfig: {
        ...threadConfig(),
        selectedCapabilityRoots: [{
          id: rootId,
          location: { type: 'environment', environmentId: 'local', path: CWD },
        }],
      },
    })
    expect(longCapRoot).toMatchObject({
      status: 'ready',
      snapshot: {
        config: {
          selectedCapabilityRoots: [{
            id: rootId,
            location: { type: 'environment', environmentId: 'local', path: CWD },
          }],
        },
      },
    })
  })

  it('reports Pending/Failed owner states and does not attach network authority for restricted owners', () => {
    const selection = { environmentId: 'local', cwd: CWD, workspaceRoots: [CWD] }
    expect(issueHbsEnvironmentPermissionSnapshot({
      threadConfig: threadConfig(),
      selection: { ...selection, config: { state: 'pending' } },
    })).toMatchObject({ status: 'unavailable', reasonCode: 'hbs_environment_configuration_pending' })
    expect(issueHbsEnvironmentPermissionSnapshot({
      threadConfig: threadConfig(),
      selection: { ...selection, config: { state: 'failed', error: 'owner offline' } },
    })).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_environment_configuration_failed',
      details: ['owner offline'],
    })

    const restrictedOwner = issueHbsEnvironmentPermissionSnapshot({
      threadConfig: {
        ...threadConfig(),
        permissionProfile: networkEnabledWorkspaceProfile(),
        configuredNetworkProxyConfig: { domains: { 'api.example.com': 'allow' } },
        networkProxyFeatureEnabled: true,
      },
      selection: Object.freeze({
        environmentId: 'local',
        cwd: OWNER_CWD,
        workspaceRoots: Object.freeze([CWD]),
        config: Object.freeze({
          state: 'ready' as const,
          allowLoginShell: false,
          permissionProfile: profile(':read-only'),
          activePermissionProfile: Object.freeze({ id: ':read-only' as const }),
          selectedCapabilityRoots: Object.freeze([]),
          configuredNetworkProxyConfig: { domains: { 'api.example.com': 'allow' as const } },
        }),
      }),
    })
    expect(restrictedOwner.status).toBe('ready')
    if (restrictedOwner.status !== 'ready') return
    expect(restrictedOwner.snapshot.config.networkProxyFeatureEnabled).toBe(false)
    expect(restrictedOwner.snapshot.config).not.toHaveProperty('managedNetworkAuthority')
  })
})
