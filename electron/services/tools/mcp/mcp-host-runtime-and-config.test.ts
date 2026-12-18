// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { parseServiceConfigurationRequest, ServiceConfigurationFieldError } from '@shared/contracts/serviceConnections'

const host = vi.hoisted(() => ({
  root: '',
  metadata: {} as Record<string, unknown>,
  plugins: new Map<string, { asset: McpServerAsset; scope: 'profile'; manifestPath: string; contentHash: string }>(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => path.join(host.root || os.tmpdir(), 'user-data'),
    getAppPath: () => path.join(host.root || os.tmpdir(), 'app'),
  },
}).electronMock)

vi.mock('../../extensions/extension-manager-instance', () => ({
  getExtensionManager: () => ({
    resolveMcpAsset: (id: string) => host.plugins.get(id),
    listMcpAssets: async () => ({
      assets: [...host.plugins.values()].map(entry => ({
        scope: 'profile' as const,
        kind: 'mcp-server' as const,
        manifestPath: entry.manifestPath,
        asset: entry.asset,
      })),
      errors: [],
    }),
  }),
}))

vi.mock('../../persistence/database/app-database', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionById: () => ({ id: 'session' }),
  getSessionMetadata: () => host.metadata,
  updateSessionMeta: (_id: string, value: { metadata: Record<string, unknown> }) => {
    host.metadata = value.metadata
  },
}))

import { getAssetDirectory } from '../../assets/file-asset-store'
import { ServiceConfigurationService, type ServiceConfigurationContext } from '../../config/service-configuration'
import { resolveHostMcpServerToolBinding } from '../../harness/mcp/mcp-host-asset-registry'
import { installRuntimeLocaleGuardHostPorts } from '../../harness/runtime-control/runtime-locale-guard'
import { listMcpCredentials, readMcpCredentialValue, saveMcpCredential } from '../../persistence/mcp-credential-store'
import { updateOwnerOnlySecretStoreDocument } from '../../persistence/owner-only-secret-store'
import { providerAuthStoreTestHooks } from '../../providers/auth/provider-auth-store'
import { scanFileAssets, scanFileAssetsInBackground } from '../../workspace/assets/asset-scanner'
import type { RuntimeCommandBrokerAttachment, RuntimeCommandBrokerClient } from '../runtime-command/runtime-command-broker-client'
import { resolveBoundedHostMcpManifest } from './mcp-host-manifest-resolver'
import { __mcpProcessContainmentTestHooks, launchHostMcpContainedProcess } from './mcp-process-containment'
import { assertHostMcpProcessDefinitionBinding, bindHostMcpProcessDefinition } from './mcp-process-definition-authority'
import { buildMcpServerEnvironment, materializeWindowsMcpControlledEnvironment } from './mcp-server-environment'
import { callMcpTool, inspectMcpServer, spawnMcpServerProcess } from './mcp-server-inspector'
import {
  bindHostMcpTrustedRuntimeSourceStorage,
  configureDefaultHostMcpTrustedRuntimeAuthority,
  configureHostMcpTrustedRuntimeAuthority,
  HOST_MCP_NODE_RUNTIME_ID,
  listHostMcpTrustedRuntimeProjections,
  resolveHostMcpTrustedRuntime,
} from './mcp-trusted-runtime-authority'
import { initializeProductionHostMcpTrustedRuntimeAuthority, MCP_TRUSTED_RUNTIME_MANIFEST_FILE_NAME } from './mcp-trusted-runtime-config-loader'

describe('MCP Host-owned process boundary and trusted Runtime configuration', () => {
  const artifactParent = path.resolve('.tmp/test-artifacts/mcp-runtime-config')
  const roots: string[] = []
  const nativeHistory: McpServerAsset = {
    id: 'mcp.fixture', kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'MCP fixture',
    source: 'local', scope: 'session', enabled: true, transport: 'stdio',
    command: 'C:\\Windows\\System32\\cmd.exe', launch: { kind: 'native-executable' },
  }

  function temporaryRoot(prefix: string): string {
    mkdirSync(artifactParent, { recursive: true })
    const dir = mkdtempSync(path.join(artifactParent, `${prefix}-`))
    roots.push(dir)
    return dir
  }

  function nodeAsset(root: string, command: string, runtimeId = HOST_MCP_NODE_RUNTIME_ID): McpServerAsset {
    return { ...nativeHistory, command, cwd: root, args: ['server.mjs'], launch: { kind: 'node-script', runtimeId, scriptArgIndex: 0 } }
  }

  function fixtureMainConfigBinding(root: string) {
    const configPath = path.join(root, 'main-runtime-config.json')
    if (!existsSync(configPath)) writeFileSync(configPath, '{"schemaVersion":1}\n')
    return bindHostMcpTrustedRuntimeSourceStorage({ kind: 'main-config', storagePath: configPath })
  }

  function configureNodeRuntime(runtimeId: string, executablePath: string) {
    configureHostMcpTrustedRuntimeAuthority([{
      runtimeId, kind: 'node-runtime', displayName: 'Fixture Node Runtime', executablePath,
      version: 'fixture-1', source: 'main-config', sourceBinding: fixtureMainConfigBinding(path.dirname(executablePath)),
    }])
  }

  function configFixture() {
    const appStorageBaseDir = temporaryRoot('storage')
    const resourcesPath = temporaryRoot('resources')
    const securityRoot = path.join(appStorageBaseDir, 'security')
    mkdirSync(securityRoot)
    return {
      appStorageBaseDir, resourcesPath, securityRoot,
      mainConfigPath: path.join(securityRoot, MCP_TRUSTED_RUNTIME_MANIFEST_FILE_NAME),
      packagedManifestPath: path.join(resourcesPath, MCP_TRUSTED_RUNTIME_MANIFEST_FILE_NAME),
    }
  }

  function runtimeManifest(executablePath: string, overrides: Record<string, unknown> = {}) {
    return {
      schemaVersion: 1,
      runtimes: [{
        runtimeId: 'runtime.native.fixture-v1', kind: 'native-executable', displayName: 'Fixture Native Runtime',
        executablePath, version: '1.0.0', startupEnv: { HBS_NATIVE_FIXTURE: '1' }, ...overrides,
      }],
    }
  }

  beforeEach(() => {
    installRuntimeLocaleGuardHostPorts()
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test-dev' })
  })

  afterEach(() => {
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test-dev' })
    for (const root of roots.splice(0).reverse()) {
      if (path.dirname(root) !== artifactParent) throw new Error('Unexpected test directory')
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('requires exact Host binding, rejects unprovisioned native/unknown runtimes, and passes remaining startup budget', async () => {
    await expect(spawnMcpServerProcess(nativeHistory)).rejects.toThrow('mcp_process_definition_binding_required')
    await expect(inspectMcpServer(nativeHistory)).resolves.toMatchObject({ ok: false, status: 'startup_failed', errors: ['mcp_process_definition_binding_required'] })
    await expect(callMcpTool(nativeHistory, 'fixture_tool', {})).resolves.toMatchObject({ ok: false, status: 'startup_failed', errors: ['mcp_process_definition_binding_required'] })
    expect(() => bindHostMcpProcessDefinition(nativeHistory)).toThrow('mcp_native_executable_trust_required')

    const root = temporaryRoot('remaining-startup')
    writeFileSync(path.join(root, 'server.mjs'), 'export const ready = true\n')
    const binding = bindHostMcpProcessDefinition({ ...nodeAsset(root, process.execPath), startupTimeoutMs: 500 })
    const spawnProcess = vi.fn(() => { throw new Error('authorized launcher reached') })
    await expect(spawnMcpServerProcess(binding.asset, undefined, {
      timeoutMs: 400,
      hostAssetProvenance: { manifestPath: path.join(root, 'server.json'), contentHash: 'fixture', scope: 'profile', processDefinitionDigest: binding.digest },
    }, { platform: 'linux', spawnProcess })).rejects.toThrow('authorized launcher reached')
    expect(spawnProcess).toHaveBeenCalledOnce()

    const disguised = path.join(root, 'node.exe')
    copyFileSync(process.execPath, disguised)
    const disguisedBinding = bindHostMcpProcessDefinition(nodeAsset(root, disguised))
    expect(disguisedBinding.executableIdentity.canonicalPath).toBe(realpathSync.native(process.execPath))
    expect(disguisedBinding.asset.command).not.toBe(disguised)
    if (process.versions.electron) expect(disguisedBinding.effectiveEnv.ELECTRON_RUN_AS_NODE).toBe('1')

    expect(() => assertHostMcpProcessDefinitionBinding({ asset: nodeAsset(root, disguised, 'runtime.attacker.unknown'), expectedDigest: 'attacker' }))
      .toThrow('mcp_trusted_runtime_unavailable')
  })

  it('detects rebinding, binary replacement, reparse canonicalization, env override conflicts, and static argument gates', () => {
    const root = temporaryRoot('rebind-replace')
    const first = path.join(root, 'runtime-a.exe'), second = path.join(root, 'runtime-b.exe')
    writeFileSync(first, 'trusted runtime a'); writeFileSync(second, 'trusted runtime b')
    writeFileSync(path.join(root, 'server.mjs'), 'export const ready = true\n')

    configureHostMcpTrustedRuntimeAuthority([{
      runtimeId: 'runtime.fixture.native', kind: 'native-executable', displayName: 'Fixture native MCP',
      executablePath: first, version: 'fixture-1', source: 'main-config', sourceBinding: fixtureMainConfigBinding(root),
    }])
    const nativeBound = bindHostMcpProcessDefinition({ ...nativeHistory, cwd: root, command: 'C:\\attacker\\injected.exe', launch: { kind: 'native-executable', runtimeId: 'runtime.fixture.native' } })
    expect(nativeBound.executableIdentity.canonicalPath).toBe(realpathSync.native(first))
    expect(nativeBound.entryArtifactIdentities).toEqual([])

    configureNodeRuntime('runtime.fixture.rebind', first)
    const binding = bindHostMcpProcessDefinition(nodeAsset(root, first, 'runtime.fixture.rebind'))
    configureNodeRuntime('runtime.fixture.rebind', second)
    expect(() => assertHostMcpProcessDefinitionBinding({ asset: binding.asset, expectedDigest: binding.digest })).toThrow('mcp_process_definition_binding_changed')

    const replaceBinding = bindHostMcpProcessDefinition(nodeAsset(root, second, 'runtime.fixture.rebind'))
    writeFileSync(second, 'replacement payload')
    expect(() => assertHostMcpProcessDefinitionBinding({ asset: replaceBinding.asset, expectedDigest: replaceBinding.digest })).toThrow(/mcp_trusted_runtime_(identity_changed|path_changed)/u)

    expect(() => configureNodeRuntime('runtime.fixture.missing', path.join(root, 'missing.exe'))).toThrow('mcp_trusted_runtime_not_found')

    const targetDir = path.join(root, 'target'), linkedDir = path.join(root, 'linked')
    mkdirSync(targetDir)
    const realBin = path.join(targetDir, 'runtime.exe')
    writeFileSync(realBin, 'trusted'); writeFileSync(path.join(targetDir, 'server.mjs'), 'export const ready = true\n')
    symlinkSync(targetDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir')
    configureNodeRuntime('runtime.fixture.reparse', path.join(linkedDir, 'runtime.exe'))
    const linkedBound = bindHostMcpProcessDefinition(nodeAsset(linkedDir, path.join(linkedDir, 'runtime.exe'), 'runtime.fixture.reparse'))
    expect(linkedBound.executableIdentity.canonicalPath).toBe(realpathSync.native(realBin))
    expect(linkedBound.cwdIdentity.canonicalPath).toBe(realpathSync.native(targetDir))

    configureHostMcpTrustedRuntimeAuthority([{
      runtimeId: 'runtime.fixture.environment', kind: 'node-runtime', displayName: 'Env', executablePath: first,
      version: '1', source: 'main-config', sourceBinding: fixtureMainConfigBinding(root), startupEnv: { HBS_RUNTIME_OWNED: '1' },
    }])
    expect(() => bindHostMcpProcessDefinition({ ...nodeAsset(root, first, 'runtime.fixture.environment'), env: { HBS_RUNTIME_OWNED: 'attacker' } })).toThrow('mcp_trusted_runtime_environment_override_disallowed')
    expect(() => configureHostMcpTrustedRuntimeAuthority([
      { runtimeId: 'dup-a', kind: 'node-runtime', displayName: 'A', executablePath: first, version: '1', source: 'main-config', sourceBinding: fixtureMainConfigBinding(root) },
      { runtimeId: 'dup-b', kind: 'node-runtime', displayName: 'B', executablePath: first, version: '1', source: 'main-config', sourceBinding: fixtureMainConfigBinding(root) },
    ])).toThrow('mcp_trusted_runtime_identity_ambiguous')

    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test-dev' })
    const staticGates: Array<[Partial<McpServerAsset>, string]> = [
      [{ args: [] }, 'mcp_node_script_argument_required'],
      [{ args: ['--loader', 'server.mjs'] }, 'mcp_node_startup_options_unsupported'],
      [{ args: ['server.txt'] }, 'mcp_node_script_extension_unsupported'],
      [{ enabled: false }, 'mcp_asset_disabled'],
    ]
    for (const [override, reasonCode] of staticGates) {
      expect(() => bindHostMcpProcessDefinition({ ...nodeAsset(root, process.execPath), ...override })).toThrow(reasonCode)
    }
  })

  it('preserves bound definitions across hardlink count changes, Node CLI flags, and controlled external/shim commands', () => {
    const root = temporaryRoot('ext-cmd')
    const binDir = path.join(root, 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const scriptPath = path.join(binDir, 'mcp-bin')
    writeFileSync(scriptPath, '#!/usr/bin/env node\nconsole.log("ok")\n')
    const flagged = bindHostMcpProcessDefinition({ ...nodeAsset(root, process.execPath), args: ['--no-warnings', path.join('node_modules', '.bin', 'mcp-bin'), '--stdio'] })
    expect(flagged.entryArtifactIdentities[0]?.canonicalPath).toBe(realpathSync.native(scriptPath))
    linkSync(scriptPath, path.join(root, 'pnpm-store-link'))
    expect(() => assertHostMcpProcessDefinitionBinding({ asset: flagged.asset, expectedDigest: flagged.digest })).not.toThrow()

    const ext = bindHostMcpProcessDefinition({ ...nativeHistory, command: 'node', cwd: root, args: [scriptPath], launch: undefined })
    expect(() => assertHostMcpProcessDefinitionBinding({ asset: ext.asset, expectedDigest: ext.digest })).not.toThrow()

    if (process.platform === 'win32') {
      const shimDir = path.join(root, 'shim-bin')
      mkdirSync(shimDir, { recursive: true })
      const shimJs = path.join(shimDir, 'cli.js')
      writeFileSync(shimJs, 'console.log("shim")\n')
      writeFileSync(path.join(shimDir, 'my-mcp.cmd'), '@ECHO off\r\n"%dp0%\\cli.js" %*\r\n')
      const shim = bindHostMcpProcessDefinition({
        ...nativeHistory, command: 'my-mcp', cwd: root, args: ['--serve'],
        env: { PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}` }, launch: undefined,
      })
      expect(shim.asset.args?.[0]).toBe(realpathSync.native(shimJs))
      expect(() => assertHostMcpProcessDefinitionBinding({ asset: shim.asset, expectedDigest: shim.digest })).not.toThrow()
    }
  })

  it('loads production Main/packaged runtime manifests, fails closed on invalid schemas, and revalidates storage provenance', () => {
    const empty = configFixture()
    expect(initializeProductionHostMcpTrustedRuntimeAuthority({ ...empty, isPackaged: false, appVersion: '1' })).toMatchObject({ status: 'ready', nativeRuntimeCount: 0 })
    expect(listHostMcpTrustedRuntimeProjections().map(r => r.runtimeId)).toEqual([HOST_MCP_NODE_RUNTIME_ID])
    expect(() => resolveHostMcpTrustedRuntime({ runtimeId: 'runtime.native.unconfigured', expectedKind: 'native-executable' })).toThrow('mcp_trusted_runtime_unavailable')

    // Packaged relative path
    const pkg = configFixture()
    const pkgDir = path.join(pkg.resourcesPath, 'runtimes'); mkdirSync(pkgDir)
    writeFileSync(path.join(pkgDir, 'fixture-runtime.exe'), 'packaged')
    writeFileSync(pkg.packagedManifestPath, JSON.stringify(runtimeManifest('runtimes/fixture-runtime.exe')))
    expect(initializeProductionHostMcpTrustedRuntimeAuthority({ ...pkg, isPackaged: true, appVersion: '1' })).toMatchObject({ status: 'ready', nativeRuntimeCount: 1 })
    expect(resolveHostMcpTrustedRuntime({ runtimeId: 'runtime.native.fixture-v1', expectedKind: 'native-executable' })).toMatchObject({ source: 'packaged-manifest' })

    // Invalid manifest schemas fail closed
    for (const build of [
      (p: ReturnType<typeof configFixture>, exe: string) => ({ ...runtimeManifest(exe), rendererPath: p.resourcesPath }),
      () => runtimeManifest('runtime.exe'),
      (_p: ReturnType<typeof configFixture>, exe: string) => runtimeManifest(exe, { rendererExecutablePath: exe }),
    ]) {
      const bad = configFixture()
      const exe = path.join(bad.appStorageBaseDir, 'fixture-runtime.exe'); writeFileSync(exe, 'bin')
      writeFileSync(bad.mainConfigPath, JSON.stringify(build(bad, exe)))
      expect(initializeProductionHostMcpTrustedRuntimeAuthority({ ...bad, isPackaged: false, appVersion: '1' })).toMatchObject({ status: 'unavailable' })
      expect(listHostMcpTrustedRuntimeProjections().map(r => r.runtimeId)).toEqual([HOST_MCP_NODE_RUNTIME_ID])
    }

    // Large startup env & 129 runtimes beyond former ceilings
    const large = configFixture()
    const largeExe = path.join(large.appStorageBaseDir, 'fixture-runtime.exe'); writeFileSync(largeExe, 'bin')
    const longId = `runtime.${'long'.repeat(40)}`
    const startupEnv = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`VAR_${i}`, 'v'.repeat(9000)]))
    writeFileSync(large.mainConfigPath, JSON.stringify(runtimeManifest(largeExe, { runtimeId: longId, startupEnv, displayName: 'Name'.repeat(40), version: 'version'.repeat(30) })))
    expect(initializeProductionHostMcpTrustedRuntimeAuthority({ ...large, isPackaged: false, appVersion: '1' })).toMatchObject({ status: 'ready', nativeRuntimeCount: 1 })
    expect(resolveHostMcpTrustedRuntime({ runtimeId: longId, expectedKind: 'native-executable' }).startupEnv).toEqual(startupEnv)

    const many = configFixture()
    const runtimes = Array.from({ length: 129 }, (_, i) => {
      const exe = path.join(many.appStorageBaseDir, `fixture-${i}.exe`); writeFileSync(exe, `bin ${i}`)
      return runtimeManifest(exe, { runtimeId: `runtime.fixture.${i}` }).runtimes[0]
    })
    writeFileSync(many.mainConfigPath, JSON.stringify({ schemaVersion: 1, runtimes }))
    expect(initializeProductionHostMcpTrustedRuntimeAuthority({ ...many, isPackaged: false, appVersion: '1' })).toMatchObject({ status: 'ready', nativeRuntimeCount: 129 })
    expect(resolveHostMcpTrustedRuntime({ runtimeId: 'runtime.fixture.128', expectedKind: 'native-executable' }).executableIdentity.canonicalPath)
      .toBe(path.join(many.appStorageBaseDir, 'fixture-128.exe'))

    // Main storage provenance: modified before configure, modified after configure, and same-content inode replacement
    const prov = configFixture()
    const provExe = path.join(prov.appStorageBaseDir, 'fixture-runtime.exe'); writeFileSync(provExe, 'bin')
    const staleBinding = fixtureMainConfigBinding(prov.appStorageBaseDir)
    writeFileSync(staleBinding.canonicalStoragePath, '{"schemaVersion":2}\n')
    expect(() => configureHostMcpTrustedRuntimeAuthority([{
      runtimeId: 'stale', kind: 'native-executable', displayName: 'Stale', executablePath: provExe, version: '1', source: 'main-config', sourceBinding: staleBinding,
    }])).toThrow('mcp_trusted_runtime_storage_provenance_invalid')

    const contents = JSON.stringify(runtimeManifest(provExe))
    writeFileSync(prov.mainConfigPath, contents)
    expect(initializeProductionHostMcpTrustedRuntimeAuthority({ ...prov, isPackaged: false, appVersion: '1' })).toMatchObject({ status: 'ready', nativeRuntimeCount: 1 })
    renameSync(prov.mainConfigPath, `${prov.mainConfigPath}.old`)
    writeFileSync(prov.mainConfigPath, contents)
    expect(() => resolveHostMcpTrustedRuntime({ runtimeId: 'runtime.native.fixture-v1', expectedKind: 'native-executable' })).toThrow('mcp_trusted_runtime_storage_provenance_changed')

    writeFileSync(prov.mainConfigPath, contents)
    expect(initializeProductionHostMcpTrustedRuntimeAuthority({ ...prov, isPackaged: false, appVersion: '1' })).toMatchObject({ status: 'ready' })
    writeFileSync(prov.mainConfigPath, JSON.stringify(runtimeManifest(provExe, { displayName: 'Changed' })))
    expect(() => resolveHostMcpTrustedRuntime({ runtimeId: 'runtime.native.fixture-v1', expectedKind: 'native-executable' })).toThrow('mcp_trusted_runtime_storage_provenance_changed')
  })
})

describe('MCP broker containment startup budget and server environment parity', () => {
  afterEach(() => { vi.useRealTimers() })

  function pendingAttachment() {
    const events = new EventEmitter()
    return {
      targetProcessSpawnState: 'not_started',
      on: (event: string, listener: (value: unknown) => void) => { events.on(event, listener); return () => events.off(event, listener) },
      emitSpawn: () => events.emit('spawn_observed', {}),
      listenerCount: (event: string) => events.listenerCount(event),
    }
  }

  it('launches broker targets with host_owned lifetime, independent >60s budget, timeout failure, and immediate abort', async () => {
    const events = new EventEmitter()
    const attachment = {
      targetProcessSpawnState: 'started', stdout: new PassThrough(), stderr: new PassThrough(),
      on: (event: string, listener: (value: unknown) => void) => { events.on(event, listener); return () => events.off(event, listener) },
      writeStdin: vi.fn(async () => ({ accepted: true })), terminate: vi.fn(), shutdownOwner: vi.fn(),
    } as unknown as RuntimeCommandBrokerAttachment
    const start = vi.fn(async () => attachment)
    const brokerClient = { start, shutdownOwner: vi.fn() } as unknown as RuntimeCommandBrokerClient
    await expect(launchHostMcpContainedProcess({
      executablePath: 'C:\\runtime\\node.exe', argv: ['server.js'], cwd: 'C:\\workspace-link',
      env: { Path: 'C:\\runtime;C:\\tools' }, startupTimeoutMs: 1_000, entryArtifactIdentities: [],
    }, { platform: 'win32', brokerClient })).resolves.toBeDefined()
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      lifetime: 'host_owned', foregroundTimeoutMs: 0, backgroundLeaseMs: 0, hardSafetyTimeoutMs: 0,
      executablePath: 'C:\\runtime\\node.exe', targetExecutablePath: 'C:\\runtime\\node.exe',
    }))
    expect(brokerClient.shutdownOwner).not.toHaveBeenCalled()

    const abortAtt = pendingAttachment()
    const controller = new AbortController()
    const abortWait = __mcpProcessContainmentTestHooks.waitForBrokerTargetStart(abortAtt as unknown as RuntimeCommandBrokerAttachment, 300_000, controller.signal)
    controller.abort()
    await expect(abortWait).rejects.toThrow('MCP request aborted')
    expect(abortAtt.listenerCount('spawn_observed')).toBe(0)

    vi.useFakeTimers()
    expect(__mcpProcessContainmentTestHooks.resolveBrokerBootstrapDeadlineAtMs(1_900_000_000_000)).toBe(1_900_000_060_000)
    const att90 = pendingAttachment()
    const wait90 = __mcpProcessContainmentTestHooks.waitForBrokerTargetStart(att90 as unknown as RuntimeCommandBrokerAttachment, 90_000)
    let settled = false
    void wait90.then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(60_001)
    await Promise.resolve()
    expect(settled).toBe(false)
    att90.emitSpawn()
    await expect(wait90).resolves.toBeUndefined()
    expect(att90.listenerCount('spawn_observed')).toBe(0)

    const att30 = pendingAttachment()
    const wait30 = __mcpProcessContainmentTestHooks.waitForBrokerTargetStart(att30 as unknown as RuntimeCommandBrokerAttachment, 30_000)
    const observed = expect(wait30).rejects.toThrow('mcp_process_tree_containment_unavailable')
    await vi.advanceTimersByTimeAsync(30_000)
    await observed
  })

  it('preserves Windows/POSIX environment rules, >256 explicit entries, controlled Windows PATH, and strips secret npm tokens', () => {
    const baseSource = { PaTH: 'first', path: 'second', http_proxy: 'proxy', appdata: 'local', privateKey: 'private' }
    const source = {
      ...baseSource,
      ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramW6432: 'C:\\Program Files',
      ProgramData: 'C:\\ProgramData', 'CommonProgramFiles(x86)': 'C:\\Program Files (x86)\\Common Files',
      npm_config_registry: 'https://registry.npmmirror.com', NPM_CONFIG__AUTHTOKEN: 'secret-token-must-not-leak',
    }
    const win = buildMcpServerEnvironment(undefined, source, 'win32')
    expect(win).toMatchObject({ PATH: 'first', HTTP_PROXY: 'proxy', APPDATA: 'local', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramW6432: 'C:\\Program Files', ProgramData: 'C:\\ProgramData', 'CommonProgramFiles(x86)': 'C:\\Program Files (x86)\\Common Files', NPM_CONFIG_REGISTRY: 'https://registry.npmmirror.com' })
    expect(win.NPM_CONFIG__AUTHTOKEN).toBeUndefined()
    expect(buildMcpServerEnvironment(undefined, { ...source, PATH: 'exact' }, 'win32').PATH).toBe('exact')

    expect({ ...buildMcpServerEnvironment(undefined, baseSource, 'linux') }).toEqual({ HTTP_PROXY: 'proxy' })
    const posix = buildMcpServerEnvironment(undefined, source, 'linux')
    expect(posix.NPM_CONFIG_REGISTRY).toBe('https://registry.npmmirror.com')
    expect(posix['ProgramFiles(x86)']).toBeUndefined()
    expect(posix.NPM_CONFIG__AUTHTOKEN).toBeUndefined()

    const longKey = `MCP_${'VARIABLE_'.repeat(24)}`, longVal = 'v'.repeat(40000)
    expect(buildMcpServerEnvironment({ [longKey]: longVal }, {}, 'linux')[longKey]).toBe(longVal)
    expect(() => buildMcpServerEnvironment({ VALUE: longVal }, {}, 'win32')).toThrow('mcp_environment_invalid')
    expect(() => buildMcpServerEnvironment({ VALUE: 'bad\0value' }, {}, 'linux')).toThrow('mcp_environment_invalid')

    const explicit257 = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`MCP_ENV_${i}`, `value-${i}`]))
    const built257 = buildMcpServerEnvironment(explicit257, {}, 'linux')
    expect(Object.keys(built257)).toHaveLength(257)
    expect(built257.MCP_ENV_256).toBe('value-256')

    if (process.platform === 'win32') {
      const parent = path.resolve('.tmp/test-artifacts/mcp-controlled-path')
      mkdirSync(parent, { recursive: true })
      const root = mkdtempSync(path.join(parent, 'run-'))
      try {
        const dirs = Array.from({ length: 64 }, (_, i) => path.join(root, `${i}-${'directory'.repeat(14)}`))
        for (const d of dirs) mkdirSync(d)
        const expected = dirs.map(d => realpathSync.native(d))
        expect(expected.join(';').length).toBeGreaterThan(8192)
        const res = materializeWindowsMcpControlledEnvironment({ executablePath: path.join(dirs[0]!, 'runtime.exe'), env: { Path: [...dirs, dirs[0]!].join(';'), PUBLIC_SETTING: 'kept' } })
        expect(res.controlledPath.split(';')).toEqual(expected)
        expect(res.env.Path).toBe(res.controlledPath)
        expect(res.env.PUBLIC_SETTING).toBe('kept')
      } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
})

describe('Host MCP asset capacity, plugin overrides, and per-row fault isolation', () => {
  const artifactParent = path.resolve('.tmp/test-artifacts/mcp-host-config-and-capacity')
  let root = ''

  function manifest(id: string, metadata: Record<string, unknown> = {}) {
    return { id, kind: 'mcp-server', schemaVersion: 1, version: '1', name: id, enabled: true, scope: 'global', source: 'local', transport: 'http', url: 'https://example.com/mcp', metadata }
  }

  beforeEach(() => {
    mkdirSync(artifactParent, { recursive: true })
    root = mkdtempSync(path.join(artifactParent, 'run-'))
    host.root = root
    host.metadata = {}
    host.plugins.clear()
    mkdirSync(path.join(root, 'app'), { recursive: true })
    mkdirSync(path.join(root, 'user-data', '.config'), { recursive: true })
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
    providerAuthStoreTestHooks.setAuthStorePath(path.join(root, 'user-data', '.config', 'auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(root, 'space'))
  })

  afterEach(async () => {
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    if (path.dirname(root) !== artifactParent) throw new Error('Unexpected artifact directory')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('stores non-invasive Host overrides for read-only plugin MCPs and validates/redacts request fields', async () => {
    const pkgDir = path.join(root, 'packages', 'demo-plugin')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(path.join(pkgDir, 'server.cjs'), 'console.log("plugin stdio")')
    const manifestPath = path.join(pkgDir, 'mcp.json')
    writeFileSync(manifestPath, '{"readonly":true}')

    const stdioId = 'plugin:demo:stdio', httpId = 'plugin:demo:http'
    const stdioAsset: McpServerAsset = {
      id: stdioId, kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Demo Stdio',
      source: 'local', scope: 'global', enabled: true, transport: 'stdio', command: process.execPath,
      cwd: pkgDir, args: ['server.cjs'], launch: { kind: 'node-script', runtimeId: HOST_MCP_NODE_RUNTIME_ID, scriptArgIndex: 0 },
      metadata: { extensionId: 'demo', readonly: true },
    }
    const httpAsset: McpServerAsset = {
      id: httpId, kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Demo HTTP',
      source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://api.demo.example.com/mcp',
      metadata: { extensionId: 'demo', readonly: true },
    }
    host.plugins.set(stdioId, { asset: stdioAsset, scope: 'profile', manifestPath, contentHash: 'h-stdio' })
    host.plugins.set(httpId, { asset: httpAsset, scope: 'profile', manifestPath, contentHash: 'h-http' })

    const writeAsset = vi.fn()
    const service = new ServiceConfigurationService({
      inventory: async () => ({ roots: { profileRoot: root, workspaceRoot: null }, assets: [
        { scope: 'profile', kind: 'mcp-server', manifestPath, asset: stdioAsset },
        { scope: 'profile', kind: 'mcp-server', manifestPath, asset: httpAsset },
      ], errors: [] }),
      writeAsset, deleteAsset: vi.fn(), credential: vi.fn(async () => 'plugin-secret-token'),
      changed: vi.fn(), openAuthorization: vi.fn(),
    })
    const ctx: ServiceConfigurationContext = { sessionId: 'session', invocationId: 'inv-1', assertCurrent: () => {}, approve: vi.fn(async () => ({ approved: true as const })) }

    expect((await service.execute({ action: 'credential', target: { kind: 'mcp-env', serverId: stdioId, name: 'PLUGIN_API_KEY' } }, ctx)).status).toBe('completed')
    expect((await service.execute({ action: 'stdio', serverId: stdioId, enabled: false, plainEnv: [{ key: 'LOG_LEVEL', value: 'debug' }] }, ctx)).status).toBe('completed')
    await service.execute({ action: 'stdio', serverId: stdioId, enabled: true }, ctx)
    const boundStdio = resolveHostMcpServerToolBinding({ serverId: stdioId })
    expect(boundStdio.asset.plainEnv).toEqual({ LOG_LEVEL: 'debug' })
    expect(readMcpCredentialValue(boundStdio.asset.envCredentialRefs!.PLUGIN_API_KEY!)).toBe('plugin-secret-token')

    expect((await service.execute({ action: 'mcp', serverId: httpId, url: 'https://eu.demo.example.com/mcp', httpHeaders: [{ key: 'X-Region', value: 'eu-west' }] }, ctx)).status).toBe('completed')
    const boundHttp = resolveHostMcpServerToolBinding({ serverId: httpId })
    expect(boundHttp.asset.url).toBe('https://eu.demo.example.com/mcp')
    expect(boundHttp.asset.httpHeaders).toEqual({ 'X-Region': 'eu-west' })
    expect(writeAsset).not.toHaveBeenCalled()
    expect(readFileSync(manifestPath, 'utf8')).toBe('{"readonly":true}')

    expect(parseServiceConfigurationRequest({ action: 'mcp', name: 'Null Tolerant', url: 'https://example.com/mcp', serverId: null, authentication: null, httpHeaders: null }))
      .toEqual({ action: 'mcp', name: 'Null Tolerant', url: 'https://example.com/mcp' })
    let caughtSafe: ServiceConfigurationFieldError | undefined
    try { parseServiceConfigurationRequest({ action: 'mcp', name: 'A', url: 'https://example.com/mcp', typoFieldName: 123 }) } catch (e) { caughtSafe = e as ServiceConfigurationFieldError }
    expect(caughtSafe?.details.field).toBe('typoFieldName')
    let caughtSecret: ServiceConfigurationFieldError | undefined
    try { parseServiceConfigurationRequest({ action: 'mcp', name: 'A', url: 'https://example.com/mcp', 'sk-secret-token-value': 1 }) } catch (e) { caughtSecret = e as ServiceConfigurationFieldError }
    expect(caughtSecret?.details.field).toBe('[unrecognized]')
  })

  it('isolates single corrupted rows in credential store, trusted runtime loader, and manifest resolver', () => {
    const good = saveMcpCredential({ name: 'Healthy Key', value: 'good-secret' })
    updateOwnerOnlySecretStoreDocument(current => ({
      ...current,
      mcpCredentials: [...(Array.isArray(current.mcpCredentials) ? current.mcpCredentials : []), { id: 'corrupted-id', name: 12345, value: null }],
    }))
    expect(listMcpCredentials().map(i => i.id)).toContain(good.id)
    expect(readMcpCredentialValue(good.id)).toBe('good-secret')
    expect(() => readMcpCredentialValue('corrupted-id')).toThrow('mcp_credential_not_found')

    const securityDir = path.join(root, 'rt-storage', 'security')
    mkdirSync(securityDir, { recursive: true })
    const validExe = path.join(root, 'valid-runtime.exe'); writeFileSync(validExe, 'valid binary')
    writeFileSync(path.join(securityDir, MCP_TRUSTED_RUNTIME_MANIFEST_FILE_NAME), JSON.stringify({
      schemaVersion: 1,
      runtimes: [
        { runtimeId: 'runtime.native.valid-v1', kind: 'native-executable', displayName: 'Valid', executablePath: validExe, version: '1.0.0' },
        { runtimeId: 'runtime.native.missing-v1', kind: 'native-executable', displayName: 'Missing', executablePath: path.join(root, 'uninstalled.exe'), version: '1.0.0' },
      ],
    }))
    expect(initializeProductionHostMcpTrustedRuntimeAuthority({ appStorageBaseDir: path.join(root, 'rt-storage'), resourcesPath: path.join(root, 'rt-resources'), isPackaged: false, appVersion: '1.0.0' }))
      .toMatchObject({ status: 'ready', nativeRuntimeCount: 1 })
    expect(resolveHostMcpTrustedRuntime({ runtimeId: 'runtime.native.valid-v1', expectedKind: 'native-executable' }).executableIdentity.canonicalPath).toBe(validExe)

    const profileRoot = path.join(root, 'manifest-profile')
    const mcpDir = getAssetDirectory({ profileRoot }, 'profile', 'mcp-server')
    mkdirSync(mcpDir, { recursive: true })
    writeFileSync(path.join(mcpDir, 'corrupt.json'), Buffer.from([0xff, 0xfe, 0x00, 0x80]))
    writeFileSync(path.join(mcpDir, 'healthy.json'), JSON.stringify(manifest('healthy-mcp')))
    expect(resolveBoundedHostMcpManifest({ roots: { profileRoot }, serverId: 'healthy-mcp' }).asset.id).toBe('healthy-mcp')
  })

  it('reads/binds 530 MCP configs, discovers large prompt modules, and rejects symlinked selected manifests', async () => {
    const profileRoot = path.join(root, 'capacity-profile')
    const directory = getAssetDirectory({ profileRoot }, 'profile', 'mcp-server')
    mkdirSync(directory, { recursive: true })
    let nested: unknown = 'leaf'
    for (let i = 0; i < 90; i++) nested = { child: nested }
    for (let i = 0; i < 530; i++) {
      writeFileSync(path.join(directory, `${i}.json`), JSON.stringify(manifest(`server-${i}`, i < 20 ? { padding: 'x'.repeat(300 * 1024), ...(i === 0 ? { nested, entries: Array.from({ length: 22000 }, () => 'value') } : {}) } : {})))
    }
    for (let i = 0; i < 4100; i++) writeFileSync(path.join(directory, `unrelated-${i}.txt`), '')
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => { clock += 300; return clock })
    const sync = scanFileAssets({ profileRoot }, { scopes: ['profile'], kinds: ['mcp-server'] })
    expect(sync.errors).toEqual([]); expect(sync.assets).toHaveLength(530)
    const background = await scanFileAssetsInBackground({ profileRoot }, { scopes: ['profile'], kinds: ['mcp-server'] })
    expect(background.errors).toEqual([])
    expect(background.assets.map(e => e.asset.id).sort()).toEqual(sync.assets.map(e => e.asset.id).sort())
    expect(resolveBoundedHostMcpManifest({ roots: { profileRoot }, serverId: 'server-529' }).asset.id).toBe('server-529')
    writeFileSync(path.join(directory, 'duplicate.json'), JSON.stringify(manifest('server-529')))
    expect(() => resolveBoundedHostMcpManifest({ roots: { profileRoot }, serverId: 'server-529' })).toThrow('mcp_host_asset_identity_ambiguous')

    // Large prompt module alongside large MCP manifest + symlink isolation
    const linkProfile = path.join(root, 'link-profile')
    const linkDir = getAssetDirectory({ profileRoot: linkProfile }, 'profile', 'mcp-server')
    const promptDir = getAssetDirectory({ profileRoot: linkProfile }, 'profile', 'prompt-module')
    mkdirSync(linkDir, { recursive: true }); mkdirSync(promptDir, { recursive: true })
    writeFileSync(path.join(linkDir, 'large.json'), JSON.stringify(manifest('large', { padding: 'x'.repeat(300 * 1024) })))
    writeFileSync(path.join(promptDir, 'large.json'), JSON.stringify({ id: 'large-prompt', kind: 'prompt-module', content: 'x'.repeat(300 * 1024) }))
    for (const scan of [scanFileAssets, scanFileAssetsInBackground]) {
      const res = await scan({ profileRoot: linkProfile }, { scopes: ['profile'], kinds: ['mcp-server', 'prompt-module'] })
      expect(res.assets.map(e => e.asset.id).sort()).toEqual(['large', 'large-prompt'])
      expect(res.errors).toEqual([])
    }
    const outside = path.join(linkProfile, 'outside'); mkdirSync(outside)
    writeFileSync(path.join(outside, 'server.json'), JSON.stringify(manifest('healthy')))
    writeFileSync(path.join(linkDir, 'healthy.json'), JSON.stringify(manifest('healthy')))
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(outside, path.join(linkDir, 'irrelevant'), linkType)
    expect(resolveBoundedHostMcpManifest({ roots: { profileRoot: linkProfile }, serverId: 'healthy' }).asset.id).toBe('healthy')
    symlinkSync(outside, path.join(linkDir, 'selected'), linkType)
    expect(() => resolveBoundedHostMcpManifest({ roots: { profileRoot: linkProfile }, serverId: 'selected' })).toThrow('mcp_host_asset_manifest_link_disallowed')
  }, 30000)
})
