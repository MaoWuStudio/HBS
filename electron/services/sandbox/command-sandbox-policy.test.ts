// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  compileHbsPermissionProfile,
  compileCommandSandboxPermissionProfile,
  compileCommandSandboxPolicy,
  computeCommandSandboxPolicySha256,
  createHbsNativeWindowsSandboxBackendCapability,
  createExplicitFullAccessBackendCapability,
  createUnavailableRestrictedSandboxBackendCapability,
  normalizeHostCanonicalAbsolutePath,
  resolveHbsPermissionProfileForWindows,
  resolveHbsWorkspaceMetadataReadOnlySubpaths,
  resolveCommandSandboxPolicy,
  serializeCommandSandboxPolicy,
  type CommandSandboxBackendCapability,
  type CommandSandboxPolicy,
} from './command-sandbox-policy'

const enforcedRestrictedBackend = Object.freeze({
  kind: 'codex-compatible-native',
  available: true,
  supportedModes: Object.freeze(['read-only', 'workspace-write'] as const),
  filesystemEnforcement: 'enforced',
  networkEnforcement: 'enforced',
  processTreeEnforcement: 'enforced',
  unavailableReasons: Object.freeze([]),
}) satisfies Readonly<CommandSandboxBackendCapability>

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

function createArtifactTracker() {
  const dirs: string[] = []
  return {
    create(prefix: string): string {
      mkdirSync(ARTIFACT_ROOT, { recursive: true })
      const directory = mkdtempSync(path.join(ARTIFACT_ROOT, prefix))
      dirs.push(directory)
      return directory
    },
    cleanup(): void {
      for (const directory of dirs.splice(0)) {
        rmSync(directory, { recursive: true, force: true })
      }
    },
  }
}

function compiledPolicy(input: Parameters<typeof compileCommandSandboxPolicy>[0]) {
  const compilation = compileCommandSandboxPolicy(input)
  expect(compilation.status).toBe('compiled')
  if (compilation.status !== 'compiled') throw new Error(compilation.reasonCode)
  return compilation.policy
}

function compiledPermissionProfilePolicy(
  input: Parameters<typeof compileCommandSandboxPermissionProfile>[0],
) {
  const compilation = compileCommandSandboxPermissionProfile(input)
  expect(compilation.status).toBe('compiled')
  if (compilation.status !== 'compiled') throw new Error(compilation.reasonCode)
  return compilation.policy
}

function readyPolicy(input: {
  compile: Parameters<typeof compileCommandSandboxPolicy>[0]
  backend?: Readonly<CommandSandboxBackendCapability>
}) {
  const policy = compiledPolicy(input.compile)
  const resolution = resolveCommandSandboxPolicy({
    policy,
    backend: input.backend ?? enforcedRestrictedBackend,
  })
  expect(resolution.status).toBe('ready')
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.policy
}

describe('command sandbox policy compilation, permission profiles, and filesystem boundaries', () => {
  const artifacts = createArtifactTracker()

  afterEach(() => {
    artifacts.cleanup()
  })

  describe('built-in command SandboxPolicy compiler', () => {
    it('compiles read-only as full read, no write, and restricted network', () => {
      const policy = readyPolicy({ compile: { mode: 'read-only' } })

      expect(policy).toMatchObject({
        schemaVersion: 3,
        source: 'codex_compatible_command_sandbox_policy',
        profileKind: 'built-in',
        mode: 'read-only',
        filesystem: {
          authority: 'derived_preflight_only',
          projection: 'built_in_exact',
          readAccess: 'full',
          writeAccess: 'none',
          writableRoots: [],
        },
        network: { access: 'restricted' },
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [{
              path: { type: 'special', value: { kind: 'root' } },
              access: 'read',
            }],
          },
          network: 'restricted',
        },
        windows: {
          network: 'restricted',
          workspace_roots: [],
          temporary_write_roots: [],
        },
      })
      expect(policy.policySha256).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(computeCommandSandboxPolicySha256(policy)).toBe(policy.policySha256)
    })

    it('uses only workspace, explicit external, and TEMP/TMP roots for workspace-write', () => {
      const workspace = artifacts.create('sandbox-policy-workspace-')
      const external = artifacts.create('sandbox-policy-external-')
      const temporary = artifacts.create('sandbox-policy-temp-')
      mkdirSync(path.join(workspace, '.git'))
      mkdirSync(path.join(workspace, '.agents'))
      mkdirSync(path.join(external, '.codex'))
      mkdirSync(path.join(temporary, '.git'))

      const policy = readyPolicy({
        compile: {
          mode: 'workspace-write',
          workspaceRoots: [workspace],
          externalWriteRoots: [external],
          temporaryWriteRoots: [temporary],
        },
      })

      expect(policy.filesystem.writeAccess).toBe('roots')
      expect(policy.network.access).toBe('restricted')
      expect(policy.filesystem.writableRoots.map((entry) => entry.root).sort()).toEqual([
        workspace,
        external,
        temporary,
      ].sort())
      const byRoot = new Map(policy.filesystem.writableRoots.map((entry) => [entry.root, entry]))
      expect(byRoot.get(workspace)?.readOnlySubpaths).toEqual(expect.arrayContaining([
        path.join(workspace, '.git'),
        path.join(workspace, '.agents'),
      ]))
      expect(byRoot.get(external)?.readOnlySubpaths).toEqual([path.join(external, '.codex')])
      expect(byRoot.get(temporary)?.readOnlySubpaths).toEqual([])
      expect(byRoot.get(workspace)).not.toHaveProperty('protectedMetadataNames')
      expect(byRoot.get(external)).not.toHaveProperty('protectedMetadataNames')
      expect(byRoot.get(temporary)).not.toHaveProperty('protectedMetadataNames')
      expect(policy.windows?.workspace_roots).toEqual([workspace])
      expect(policy.windows?.temporary_write_roots).toEqual([temporary])
    })

    it('honors temporary-directory exclusion switches and lets ordinary roots win over TEMP/TMP', () => {
      const workspace = artifacts.create('sandbox-policy-excluded-temp-workspace-')
      const temporary = artifacts.create('sandbox-policy-excluded-temp-')
      const excluded = readyPolicy({
        compile: {
          mode: 'workspace-write',
          workspaceRoots: [workspace],
          temporaryWriteRoots: [temporary],
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      })

      expect(excluded.permissionProfile).toMatchObject({
        type: 'managed',
        file_system: {
          entries: [
            { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
            { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
            expect.anything(),
            expect.anything(),
            expect.anything(),
            expect.anything(),
          ],
        },
      })
      expect(JSON.stringify(excluded.permissionProfile)).not.toContain('slash_tmp')
      expect(JSON.stringify(excluded.permissionProfile)).not.toContain('tmpdir')
      expect(excluded.windows?.temporary_write_roots).toEqual([])
      expect(excluded.filesystem.writableRoots.map((entry) => entry.root)).not.toContain(temporary)

      const ordinaryAndTemporary = artifacts.create('sandbox-policy-ordinary-temp-')
      mkdirSync(path.join(ordinaryAndTemporary, '.git'))
      const overlapping = compiledPolicy({
        mode: 'workspace-write',
        workspaceRoots: [workspace],
        externalWriteRoots: [ordinaryAndTemporary],
        temporaryWriteRoots: [ordinaryAndTemporary],
      })
      const matched = overlapping.filesystem.writableRoots.filter((entry) => (
        entry.root === ordinaryAndTemporary
      ))
      expect(matched).toHaveLength(1)
      expect(matched[0]?.readOnlySubpaths).toContain(path.join(ordinaryAndTemporary, '.git'))
      expect(matched[0]).not.toHaveProperty('protectedMetadataNames')
    })

    it('requires valid absolute Session workspace roots for workspace-write', () => {
      expect(compileCommandSandboxPolicy({
        mode: 'workspace-write',
        externalWriteRoots: [path.resolve('sandbox-policy-external')],
        temporaryWriteRoots: [path.resolve('sandbox-policy-temp')],
      })).toMatchObject({
        status: 'invalid',
        reasonCode: 'sandbox_policy_workspace_roots_required',
      })

      for (const badRoot of ['relative-workspace', `${path.resolve('sandbox-policy-workspace')}\0poisoned`]) {
        expect(compileCommandSandboxPolicy({
          mode: 'workspace-write',
          workspaceRoots: [badRoot],
        })).toMatchObject({
          status: 'invalid',
          reasonCode: 'sandbox_policy_invalid_root',
        })
      }
    })

    it('resolves existing workspace metadata including .hongbaoshu and symbolic guards without materializing missing paths', () => {
      const workspace = artifacts.create('sandbox-policy-metadata-resolver-')
      const configPath = path.join(workspace, '.config')
      const agentsPath = path.join(workspace, '.agents')
      const hongbaoshuPath = path.join(workspace, '.hongbaoshu')
      mkdirSync(configPath)
      mkdirSync(agentsPath)
      mkdirSync(hongbaoshuPath)
      const beforeEntries = readdirSync(workspace).sort()

      expect(resolveHbsWorkspaceMetadataReadOnlySubpaths(workspace)).toEqual([
        agentsPath,
        hongbaoshuPath,
      ])
      expect(readdirSync(workspace).sort()).toEqual(beforeEntries)

      const policy = readyPolicy({
        compile: { mode: 'workspace-write', workspaceRoots: [workspace] },
      })
      expect(policy.filesystem.writableRoots[0]?.readOnlySubpaths).toEqual([
        path.join(workspace, '.agents'),
        path.join(workspace, '.codex'),
        path.join(workspace, '.git'),
        path.join(workspace, '.hongbaoshu'),
      ].sort())
      expect(policy.windows?.file_system.entries).toContainEqual({
        path: { type: 'path', path: hongbaoshuPath },
        access: 'read',
        missing_path_behavior: 'skip',
      })
      expect(policy.permissionProfile).toMatchObject({
        type: 'managed',
        file_system: {
          entries: expect.arrayContaining([
            {
              path: { type: 'special', value: { kind: 'project_roots', subpath: '.git' } },
              access: 'read',
              missing_path_behavior: 'skip',
            },
            {
              path: { type: 'special', value: { kind: 'project_roots', subpath: '.agents' } },
              access: 'read',
              missing_path_behavior: 'skip',
            },
            {
              path: { type: 'special', value: { kind: 'project_roots', subpath: '.codex' } },
              access: 'read',
              missing_path_behavior: 'skip',
            },
            {
              path: { type: 'special', value: { kind: 'project_roots', subpath: '.hongbaoshu' } },
              access: 'read',
              missing_path_behavior: 'skip',
            },
          ]),
        },
      })
    })

    it.each([
      'relative',
      'absolute',
      'wrong-case',
      'extra-content',
      'malformed',
      'missing-target',
    ] as const)(
      'resolves the official %s gitfile projection without filesystem side effects',
      (kind) => {
        const workspace = artifacts.create(`sandbox-policy-metadata-${kind}-`)
        const gitPath = path.join(workspace, '.git')
        let expectedGitdir: string | undefined
        let unexpectedGitdir: string | undefined

        if (kind === 'relative') {
          expectedGitdir = path.join(workspace, 'relative-gitdir')
          mkdirSync(expectedGitdir)
          writeFileSync(gitPath, 'gitdir: relative-gitdir\n', 'utf8')
        } else if (kind === 'absolute') {
          expectedGitdir = artifacts.create('sandbox-policy-absolute-gitdir-')
          writeFileSync(gitPath, `gitdir: ${expectedGitdir}\n`, 'utf8')
        } else if (kind === 'wrong-case') {
          unexpectedGitdir = path.join(workspace, 'actual-gitdir')
          mkdirSync(unexpectedGitdir)
          writeFileSync(gitPath, 'Gitdir: actual-gitdir\n', 'utf8')
        } else if (kind === 'extra-content') {
          unexpectedGitdir = path.join(workspace, 'actual-gitdir')
          mkdirSync(unexpectedGitdir)
          writeFileSync(gitPath, 'gitdir: actual-gitdir\nunexpected\n', 'utf8')
        } else if (kind === 'malformed') {
          writeFileSync(gitPath, 'not-a-git-pointer\n', 'utf8')
        } else {
          unexpectedGitdir = path.join(workspace, 'missing-gitdir')
          writeFileSync(gitPath, 'gitdir: missing-gitdir\n', 'utf8')
        }
        const beforeEntries = readdirSync(workspace).sort()

        const resolved = resolveHbsWorkspaceMetadataReadOnlySubpaths(workspace)
        expect(resolved).toContain(gitPath)
        expect(resolved).toHaveLength(expectedGitdir ? 2 : 1)
        if (expectedGitdir) expect(resolved).toContain(expectedGitdir)
        if (unexpectedGitdir) expect(resolved).not.toContain(unexpectedGitdir)
        expect(readdirSync(workspace).sort()).toEqual(beforeEntries)

        const policy = compiledPolicy({ mode: 'workspace-write', workspaceRoots: [workspace] })
        const rootSubpaths = policy.filesystem.writableRoots[0]?.readOnlySubpaths ?? []
        if (expectedGitdir) expect(rootSubpaths).toContain(expectedGitdir)
        if (unexpectedGitdir) expect(rootSubpaths).not.toContain(unexpectedGitdir)
      },
    )

    it('preserves caller root ordering and binds that ordered profile into the launch hash', () => {
      const first = path.resolve('sandbox-policy-first')
      const second = path.resolve('sandbox-policy-second')
      const left = compiledPolicy({ mode: 'workspace-write', workspaceRoots: [second, first] })
      const right = compiledPolicy({ mode: 'workspace-write', workspaceRoots: [first, second] })
      const changed = compiledPolicy({ mode: 'workspace-write', workspaceRoots: [first] })

      expect(serializeCommandSandboxPolicy(left)).not.toBe(serializeCommandSandboxPolicy(right))
      expect(left.policySha256).not.toBe(right.policySha256)
      expect(changed.policySha256).not.toBe(left.policySha256)
    })

    it('handles network access, unelevated Windows backend, unavailable backend, and Full Access capabilities', () => {
      const restricted = compiledPolicy({ mode: 'read-only' })
      const enabled = readyPolicy({
        compile: { mode: 'read-only', networkAccess: true },
        backend: { ...enforcedRestrictedBackend, networkEnforcement: 'not_enforced' },
      })
      expect(restricted.network.access).toBe('restricted')
      expect(enabled.network.access).toBe('enabled')
      expect(enabled.policySha256).not.toBe(restricted.policySha256)

      const unelevated = createHbsNativeWindowsSandboxBackendCapability({ implementation: 'unelevated' })
      expect(unelevated.networkEnforcement).toBe('environment_restricted')
      expect(resolveCommandSandboxPolicy({ policy: restricted, backend: unelevated })).toMatchObject({
        status: 'ready',
        backend: { networkEnforcement: 'environment_restricted' },
        canFallbackToUnsandboxed: false,
      })

      const workspace = artifacts.create('sandbox-policy-resolution-')
      const workspacePolicy = compiledPolicy({ mode: 'workspace-write', workspaceRoots: [workspace] })
      expect(resolveCommandSandboxPolicy({
        policy: workspacePolicy,
        backend: createUnavailableRestrictedSandboxBackendCapability(),
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'sandbox_backend_unavailable',
        canFallbackToUnsandboxed: false,
      })

      const fullAccessBackend = createExplicitFullAccessBackendCapability({ available: true })
      expect(fullAccessBackend.processTreeEnforcement).toBe('not_enforced')
      expect(resolveCommandSandboxPolicy({
        policy: compiledPolicy({ mode: 'danger-full-access' }),
        backend: fullAccessBackend,
      }).status).toBe('ready')
    })

    it('rejects tampered hashes, tampered built-in tuples, and tampered nested PermissionProfiles', () => {
      const policy = compiledPolicy({ mode: 'read-only' })

      expect(resolveCommandSandboxPolicy({
        policy: { ...policy, policySha256: `sha256:${'0'.repeat(64)}` },
        backend: enforcedRestrictedBackend,
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'sandbox_policy_binding_invalid',
      })

      const rehash = (tamperedPayload: CommandSandboxPolicy): CommandSandboxPolicy => ({
        ...tamperedPayload,
        policySha256: computeCommandSandboxPolicySha256(tamperedPayload),
      })

      const tamperedTuple = rehash({
        ...policy,
        filesystem: { ...policy.filesystem, writeAccess: 'full' },
        policySha256: '',
      } as unknown as CommandSandboxPolicy)
      expect(resolveCommandSandboxPolicy({
        policy: tamperedTuple,
        backend: enforcedRestrictedBackend,
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'sandbox_policy_binding_invalid',
        details: ['permission_profile_policy_structure_invalid'],
      })

      const tamperedProfile = rehash({
        ...policy,
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [{
              path: { type: 'special', value: { kind: 'root' } },
              access: 'write',
            }],
          },
          network: 'restricted',
        },
        policySha256: '',
      } as unknown as CommandSandboxPolicy)
      expect(resolveCommandSandboxPolicy({
        policy: tamperedProfile,
        backend: enforcedRestrictedBackend,
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'sandbox_policy_binding_invalid',
      })
    })

    it('normalizes supported Windows drive, UNC, and device aliases while rejecting raw or malformed paths', () => {
      expect(normalizeHostCanonicalAbsolutePath('C:\\repo\\..\\workspace', 'win32'))
        .toBe(path.win32.normalize('C:\\workspace'))
      expect(normalizeHostCanonicalAbsolutePath('\\\\server\\share\\workspace', 'win32'))
        .toBe(path.win32.normalize('\\\\server\\share\\workspace'))
      expect(normalizeHostCanonicalAbsolutePath('\\\\?\\C:\\repo\\..\\workspace', 'win32'))
        .toBe(path.win32.normalize('C:\\workspace'))
      expect(normalizeHostCanonicalAbsolutePath('\\\\.\\C:\\workspace', 'win32'))
        .toBe(path.win32.normalize('C:\\workspace'))
      expect(normalizeHostCanonicalAbsolutePath('\\\\?\\UNC\\server\\share\\workspace', 'win32'))
        .toBe(path.win32.normalize('\\\\server\\share\\workspace'))
      expect(normalizeHostCanonicalAbsolutePath('\\\\.\\UNC\\server\\share\\workspace', 'win32'))
        .toBe(path.win32.normalize('\\\\server\\share\\workspace'))

      const longPathTail = Array.from({ length: 200 }, () => 'nested').join('\\')
      const longDrivePath = `C:\\${longPathTail}`
      const longUncPath = `\\\\server\\share\\${longPathTail}`
      expect(new TextEncoder().encode(longDrivePath).byteLength).toBeGreaterThan(1024)
      expect(normalizeHostCanonicalAbsolutePath(longDrivePath, 'win32'))
        .toBe(path.win32.normalize(longDrivePath))
      expect(normalizeHostCanonicalAbsolutePath(longUncPath, 'win32'))
        .toBe(path.win32.normalize(longUncPath))

      for (const invalid of [
        '\\workspace',
        'C:workspace',
        '\\\\?\\C:workspace',
        '\\\\?\\UNC\\server',
        '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1',
        '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\workspace',
        '\\\\.\\pipe\\sandbox',
        '\\??\\C:\\workspace',
        '\\\\??\\C:\\workspace',
        'C:\\workspace\\file:stream',
        '\\\\server\\share\\file:stream',
        'C:\\workspace\\*.txt',
        'C:\\workspace\\file?.txt',
        'C:\\workspace\\file".txt',
        'C:\\workspace\\file<.txt',
        'C:\\workspace\\file>.txt',
        'C:\\workspace\\file|.txt',
        'C:\\workspace\\line\nbreak',
        'C:\\workspace\\tab\tbreak',
        `C:\\workspace\\delete${String.fromCharCode(0x7f)}break`,
      ]) {
        expect(normalizeHostCanonicalAbsolutePath(invalid, 'win32')).toBeUndefined()
      }
    })
  })

  describe('PermissionProfile compiler and Windows projection contract', () => {
    it('accepts Managed, Disabled, and External profiles and canonicalizes legacy input aliases', () => {
      expect(compileHbsPermissionProfile({
        type: 'managed',
        file_system: { type: 'restricted', entries: [] },
        network: 'restricted',
      })).toMatchObject({ status: 'compiled', permissionProfile: { type: 'managed' } })
      expect(compileHbsPermissionProfile({ type: 'disabled' }))
        .toEqual({ status: 'compiled', permissionProfile: { type: 'disabled' } })
      expect(compileHbsPermissionProfile({ type: 'external', network: 'enabled' }))
        .toEqual({ status: 'compiled', permissionProfile: { type: 'external', network: 'enabled' } })

      expect(compileHbsPermissionProfile({
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [
            { path: { type: 'special', value: { kind: 'current_working_directory' } }, access: 'write' },
            { path: { type: 'special', value: { kind: 'root' } }, access: 'none' },
          ],
        },
        network: 'restricted',
      })).toEqual({
        status: 'compiled',
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [
              { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
              { path: { type: 'special', value: { kind: 'root' } }, access: 'deny' },
            ],
          },
          network: 'restricted',
        },
      })
    })

    it('compiles an arbitrary Managed+Restricted profile with every SpecialPath variant as schema 3 native authority', () => {
      const workspace = artifacts.create('sandbox-profile-compiler-workspace-')
      const temporary = artifacts.create('sandbox-profile-compiler-temp-')
      const exact = path.join(workspace, 'exact')
      const profile = {
        type: 'managed',
        file_system: {
          type: 'restricted',
          glob_scan_max_depth: 5,
          entries: [
            { path: { type: 'special', value: { kind: 'minimal' } }, access: 'read' },
            {
              path: { type: 'special', value: { kind: 'project_roots', subpath: 'src' } },
              access: 'write',
              missing_path_behavior: 'skip',
            },
            { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
            { path: { type: 'special', value: { kind: 'slash_tmp' } }, access: 'write' },
            {
              path: { type: 'special', value: { kind: 'unknown', path: ':future', subpath: 'x' } },
              access: 'read',
            },
            { path: { type: 'path', path: exact }, access: 'deny' },
            {
              path: { type: 'glob_pattern', pattern: 'codex-project-roots://**/*.env' },
              access: 'deny',
            },
          ],
        },
        network: 'enabled',
      } as const

      const policy = compiledPermissionProfilePolicy({
        permissionProfile: profile,
        workspaceRoots: [workspace],
        temporaryWriteRoots: [temporary],
      })

      expect(policy).toMatchObject({
        schemaVersion: 3,
        source: 'codex_compatible_command_sandbox_policy',
        profileKind: 'permission-profile',
        mode: 'workspace-write',
        permissionProfile: profile,
        filesystem: {
          authority: 'derived_preflight_only',
          projection: 'permission_profile_fail_closed',
          readAccess: 'profile',
          writeAccess: 'none',
          writableRoots: [],
        },
        network: { access: 'enabled' },
        windows: {
          network: 'enabled',
          workspace_roots: [workspace],
          temporary_write_roots: [temporary],
          file_system: { glob_scan_max_depth: 5 },
        },
      })
      const entries = policy.windows?.file_system.entries ?? []
      expect(entries.map((candidate) => candidate.access)).toEqual([
        'read', 'write', 'write', 'write', 'read', 'deny', 'deny',
      ])
      expect(entries[1]).toEqual({
        path: { type: 'path', path: path.join(workspace, 'src') },
        access: 'write',
        missing_path_behavior: 'skip',
      })
      expect(entries[4]?.path).toEqual({
        type: 'special',
        value: { kind: 'unknown', path: ':future', subpath: 'x' },
      })
      expect(entries[6]?.path).toEqual({
        type: 'glob_pattern',
        pattern: path.join(workspace, '**', '*.env'),
      })
      expect(policy.policySha256).toBe(computeCommandSandboxPolicySha256(policy))
      expect(resolveCommandSandboxPolicy({
        policy,
        backend: enforcedRestrictedBackend,
      })).toMatchObject({ status: 'ready', canFallbackToUnsandboxed: false })
    })

    it('preserves multi-root order and never turns command cwd or ambient TEMP/TMP into implicit write authority', () => {
      const first = artifacts.create('sandbox-profile-first-')
      const second = artifacts.create('sandbox-profile-second-')
      const temporary = artifacts.create('sandbox-profile-ambient-temp-')
      const unrelatedCwd = artifacts.create('sandbox-profile-unrelated-cwd-')
      const policy = compiledPermissionProfilePolicy({
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [
              { path: { type: 'special', value: { kind: 'project_roots' } }, access: 'write' },
              { path: { type: 'special', value: { kind: 'slash_tmp' } }, access: 'write' },
              { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'read' },
            ],
          },
          network: 'restricted',
        },
        workspaceRoots: [second, first],
        temporaryWriteRoots: [temporary],
      })

      expect(policy.windows?.temporary_write_roots).toEqual([])
      expect(JSON.stringify(policy.windows)).not.toContain(unrelatedCwd)
      const expandedPaths = policy.windows?.file_system.entries
        .filter((entry) => entry.path.type === 'path')
        .map((entry) => (entry.path.type === 'path' ? entry.path.path : undefined))
      expect(expandedPaths).toEqual([second, first])
      expect(policy.windows?.file_system.entries).toContainEqual({
        path: { type: 'special', value: { kind: 'tmpdir' } },
        access: 'read',
      })
    })

    it('derives read-only mode when Windows materializes no writable roots', () => {
      const policy = compiledPermissionProfilePolicy({
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [
              { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
              { path: { type: 'special', value: { kind: 'slash_tmp' } }, access: 'write' },
              { path: { type: 'special', value: { kind: 'unknown', path: ':future' } }, access: 'write' },
            ],
          },
          network: 'restricted',
        },
      })

      expect(policy.mode).toBe('read-only')
      expect(policy.windows?.temporary_write_roots).toEqual([])
      expect(resolveCommandSandboxPolicy({
        policy,
        backend: enforcedRestrictedBackend,
      })).toMatchObject({ status: 'ready' })
    })

    it('routes Disabled only through Full Access and rejects non-managed or unrestricted profiles', () => {
      const disabled = compiledPermissionProfilePolicy({
        permissionProfile: { type: 'disabled' },
      })
      expect(disabled).toMatchObject({
        schemaVersion: 3,
        profileKind: 'permission-profile',
        mode: 'danger-full-access',
        permissionProfile: { type: 'disabled' },
        windows: null,
        filesystem: { projection: 'permission_profile_full_access' },
      })
      expect(resolveCommandSandboxPolicy({
        policy: disabled,
        backend: createExplicitFullAccessBackendCapability({ available: true }),
      })).toMatchObject({ status: 'ready' })

      expect(compileCommandSandboxPermissionProfile({
        permissionProfile: { type: 'external', network: 'restricted' },
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'windows_sandbox_managed_profile_required',
      })
      for (const network of ['enabled', 'restricted'] as const) {
        expect(compileCommandSandboxPermissionProfile({
          permissionProfile: {
            type: 'managed',
            file_system: { type: 'unrestricted' },
            network,
          },
        })).toMatchObject({
          status: 'unavailable',
          reasonCode: 'windows_sandbox_restricted_filesystem_required',
        })
      }
    })

    it('recomputes profile, Windows projection, mode, and temp capability before trusting a rehash', () => {
      const workspace = artifacts.create('sandbox-profile-recompute-workspace-')
      const temporary = artifacts.create('sandbox-profile-recompute-temp-')
      const policy = compiledPermissionProfilePolicy({
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [{
              path: { type: 'special', value: { kind: 'project_roots' } },
              access: 'read',
            }],
          },
          network: 'restricted',
        },
        workspaceRoots: [workspace],
        temporaryWriteRoots: [temporary],
      })
      const tamperedPayload = {
        ...policy,
        mode: 'workspace-write',
        windows: {
          ...policy.windows,
          temporary_write_roots: [temporary],
        },
        policySha256: '',
      } as unknown as CommandSandboxPolicy
      const tampered = {
        ...tamperedPayload,
        policySha256: computeCommandSandboxPolicySha256(tamperedPayload),
      }

      expect(resolveCommandSandboxPolicy({
        policy: tampered,
        backend: enforcedRestrictedBackend,
      })).toMatchObject({
        status: 'unavailable',
        reasonCode: 'sandbox_policy_binding_invalid',
        details: ['permission_profile_policy_structure_invalid'],
      })
    })

    it('rejects unknown fields, noncanonical paths, write globs, and symbolic glob escapes fail-closed', () => {
      expect(compileHbsPermissionProfile({ type: 'disabled', network: 'enabled' }))
        .toMatchObject({ status: 'invalid' })
      expect(compileHbsPermissionProfile({
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [{ path: { type: 'path', path: 'relative' }, access: 'read' }],
        },
        network: 'restricted',
      })).toMatchObject({ status: 'invalid' })
      expect(compileHbsPermissionProfile({
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [{ path: { type: 'glob_pattern', pattern: '**/*' }, access: 'write' }],
        },
        network: 'restricted',
      })).toMatchObject({ status: 'invalid' })
      expect(compileHbsPermissionProfile({
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [{
            path: { type: 'glob_pattern', pattern: 'codex-project-roots://../outside/**' },
            access: 'deny',
          }],
        },
        network: 'restricted',
      })).toMatchObject({ status: 'invalid' })
    })

    it('accepts only descendant subpaths, canonicalizes exact dot, and materializes nested project-root paths', () => {
      const profileWithSpecial = (value: Record<string, unknown>) => ({
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [{ path: { type: 'special', value }, access: 'write' }],
        },
        network: 'restricted',
      })
      for (const subpath of [
        '',
        '..',
        'a/../b',
        'a/./b',
        'C:foo',
        'child:stream',
        'C:\\absolute',
        '/absolute',
        '\\\\server\\share\\nested',
        '\\\\?\\C:\\device',
        'nested\0poisoned',
      ]) {
        expect(compileHbsPermissionProfile(profileWithSpecial({
          kind: 'project_roots',
          subpath,
        })), subpath).toMatchObject({ status: 'invalid' })
        expect(compileHbsPermissionProfile(profileWithSpecial({
          kind: 'unknown',
          path: ':future',
          subpath,
        })), subpath).toMatchObject({ status: 'invalid' })
      }

      const base = compileHbsPermissionProfile(profileWithSpecial({
        kind: 'project_roots',
        subpath: '.',
      }))
      expect(base).toMatchObject({
        status: 'compiled',
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [{ path: { type: 'special', value: { kind: 'project_roots' } } }],
          },
        },
      })

      const workspace = artifacts.create('sandbox-profile-nested-subpath-')
      const resolution = resolveHbsPermissionProfileForWindows({
        permissionProfile: {
          type: 'managed',
          file_system: {
            type: 'restricted',
            entries: [{
              path: { type: 'special', value: { kind: 'project_roots', subpath: 'src/components' } },
              access: 'write',
            }],
          },
          network: 'restricted',
        },
        workspaceRoots: [workspace],
      })
      expect(resolution.status).toBe('ready')
      if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
      expect(resolution.permissions.file_system.entries[0]?.path).toEqual({
        type: 'path',
        path: path.join(workspace, 'src', 'components'),
      })
    })
  })
})
