// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { PLUGIN_MARKETPLACE_CATALOG } from '@shared/extensions/pluginMarketplaceCatalog'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserWindow } from 'electron'
import { zipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { parsePluginManagementRequest } from '@shared/contracts/pluginManagement'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL } from '@shared/permissions/toolApprovals'
import { includeSkillPresentation } from '../assets/skill-inventory-presentation'
import { executeSkillDiscovery } from '../assets/skill-discovery'
import { ExtensionManager } from './extension-manager'
import { pluginMcpId } from './extension-mcp'
import { parseGitUploadPackRefs } from './package-source'
import { PluginManagementService, installPluginManagementService } from './plugin-management'
import { ExtensionRemoteUpdateScheduler } from './extension-remote-update-scheduler'
import { createHbsHarnessSettingsToolResolver } from '../harness/tool-bindings/settings-tools'
import { SettingsApprovalHost } from '../config/settings-approval-host'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { evaluateHbsTurnFilesystemPathAccess } from '../tools/permissions/turn-filesystem-access'
import { clearPluginAuthoringDirectoryLeasesForTests } from '../tools/permissions/plugin-authoring-lease'
import { createHbsTurnPermissionState, resetTestHbsSessionSecurityInstances } from '../tools/permissions/test-support/create-turn-permission-state'
import type { FetchPort } from '../tools/mcp/mcp-remote-http'

const host = vi.hoisted(() => ({
  getPathRoot: '',
  appPath: process.cwd(),
  storageRoot: '',
  generation: 0,
  activeManager: undefined as ExtensionManager | undefined,
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: vi.fn(() => host.getPathRoot),
    getAppPath: vi.fn(() => host.appPath),
  },
}).electronMock)
vi.mock('../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => host.storageRoot,
}))
vi.mock('../persistence/session-runtime-authority-lifecycle', async (importOriginal) => ({
  ...await importOriginal<typeof import('../persistence/session-runtime-authority-lifecycle')>(),
  getMainSessionRuntimeAuthorityGeneration: () => host.generation,
}))
vi.mock('../extensions/extension-manager-instance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./extension-manager-instance')>()
  return { ...actual, getExtensionManager: () => host.activeManager ?? actual.getExtensionManager() }
})
vi.mock('../tools/permissions/session-security-instance', async () => (
  await import('../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

const artifactParent = path.resolve('.tmp/test-artifacts')

function buildRemoteManifest(
  name: string,
  version: string,
  opts?: { minHostVersion?: string; breaking?: boolean; extraAppRequirements?: Array<Record<string, unknown>> },
) {
  return {
    $schema: AGENT_PLUGIN_SCHEMA,
    name,
    version,
    extensions: {
      'com.hongbaoshu': {
        schemaVersion: 1,
        ...(opts?.minHostVersion ? { minHostVersion: opts.minHostVersion } : {}),
        ...(opts?.breaking ? { breaking: true } : {}),
        contributes: {
          apps: [{
            id: 'notes', title: 'Notes', entry: 'ui/index.html',
            ...(opts?.extraAppRequirements ? { requirements: opts.extraAppRequirements } : {}),
          }],
          settings: [{ id: 'title', label: 'Title', type: 'string', default: 'Original' }],
          themes: [{ id: 'paper', label: 'Paper', baseTheme: 'light', tokens: { '--surface-1': '#fff' } }],
        },
      },
    },
  }
}

function makeRemoteArchive(
  name: string,
  version: string,
  opts?: { body?: string; minHostVersion?: string; breaking?: boolean; extraAppRequirements?: Array<Record<string, unknown>>; mcpServers?: Record<string, unknown>; extraFiles?: Record<string, string> },
): Uint8Array {
  return zipSync({
    'repo/sub/plugin.json': strToU8(JSON.stringify(buildRemoteManifest(name, version, opts))),
    'repo/sub/ui/index.html': strToU8(opts?.body ?? `<body>v${version}</body>`),
    ...(opts?.mcpServers ? {
      'repo/sub/mcp.json': strToU8(JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: opts.mcpServers,
      })),
    } : {}),
    ...Object.fromEntries(Object.entries(opts?.extraFiles ?? {}).map(([rel, content]) => [`repo/sub/${rel}`, strToU8(content)])),
  })
}

function pktLine(line: string): string {
  return `${(line.length + 4).toString(16).padStart(4, '0')}${line}`
}

function buildUploadPackRefs(refs: ReadonlyArray<readonly [string, string]>, headSymref = 'refs/heads/main'): string {
  const parts = [pktLine('# service=git-upload-pack\n'), '0000']
  refs.forEach(([refName, sha], index) => {
    parts.push(pktLine(`${sha} ${refName}${index === 0 ? `\0multi_ack symref=HEAD:${headSymref}\n` : '\n'}`))
  })
  parts.push('0000')
  return parts.join('')
}

describe('complete plugin management', () => {
  const base = path.join(artifactParent, 'plugin-management-tests')
  const approve = vi.fn()
  const changed = vi.fn()
  let root: string, manager: ExtensionManager, service: PluginManagementService

  const context = (signal?: AbortSignal) => ({
    sessionId: 's', invocationId: 'plugins', signal, assertCurrent: () => signal?.throwIfAborted(), approve,
  })
  const manifest = (version = '1') => buildRemoteManifest('fixture.complete', version)
  const skill = '---\nname: fixture-skill\ndescription: Read references/info.md\n---\nRead references/info.md'

  async function bundle(name = 'source') {
    const dir = path.join(root, name)
    await fs.mkdir(path.join(dir, 'skills/fixture-skill/references'), { recursive: true })
    await fs.mkdir(path.join(dir, 'ui'), { recursive: true })
    await Promise.all([
      fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(manifest())),
      fs.writeFile(path.join(dir, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { search: { type: 'streamable-http', url: 'https://example.com/mcp' } } })),
      fs.writeFile(path.join(dir, 'skills/fixture-skill/SKILL.md'), skill),
      fs.writeFile(path.join(dir, 'skills/fixture-skill/references/info.md'), 'Complete reference'),
      fs.writeFile(path.join(dir, 'ui/index.html'), '<html><body>Notes</body></html>'),
      fs.writeFile(path.join(dir, 'asset.bin'), new Uint8Array([0, 255, 128])),
      fs.writeFile(path.join(dir, 'package.json'), '{"scripts":{"postinstall":"never-run-this"}}'),
    ])
    return dir
  }

  async function install(enabled = true) {
    const source = await bundle()
    const result = await service.execute({ action: 'install', source: { kind: 'local', path: source }, enabled }, context())
    expect(result.status, result.message).toBe('completed')
    return { source, result, id: result.installation!.installationId }
  }

  beforeEach(async () => {
    await fs.mkdir(base, { recursive: true })
    root = await fs.mkdtemp(path.join(base, 'run-'))
    host.getPathRoot = path.join(root, 'profile')
    host.storageRoot = path.join(root, 'profile')
    host.appPath = path.join(root, 'app')
    host.generation = 0
    host.activeManager = undefined
    manager = new ExtensionManager(path.join(root, 'extensions'))
    approve.mockReset().mockResolvedValue({ approved: true })
    changed.mockReset()
    service = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'stage'), changed })
  })

  afterEach(async () => {
    resetTestHbsSessionSecurityInstances()
    if (path.dirname(root) !== base) throw new Error('Unexpected test path')
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('installs immutable engine contributions as static files, revokes them on disable and rejects tampering', async () => {
    const { draftEngine, writeEngineDraft } = await import('./inference-engine-author')
    const { resolveRecipe, updateInferenceEngines } = await import('../providers/local/model-engines')
    const { inspectRepository } = await import('../providers/local/model-discovery')
    const { storedLocalRuntime } = await import('../providers/local/runtime-options')
    const { managedRegistration } = await import('@shared/contracts/localModelCatalog')
    const signal = new AbortController().signal
    const send = vi.fn(async () => Response.json({ sha: 'c'.repeat(40), cardData: { license: 'MIT' },
      siblings: [{ rfilename: 'model.safetensors', size: 8, lfs: { sha256: 'a'.repeat(64) } }] }))
    const spec = { repository: 'example/tiny', model: 'tiny', files: ['model.safetensors'], estimateMiB: 10, kind: 'image',
      adapter: 'raise RuntimeError("must never execute at plugin install")\ndef build(weights, torch): pass' }
    const draft = await draftEngine('tiny', spec, signal, send)
    const { sourcePath } = await writeEngineDraft('tiny', draft, signal)
    const revoke = vi.fn()
    const sync = () => updateInferenceEngines(manager.readInferenceEngines(), revoke)
    const off = manager.onInstallationsChanged(sync)
    try {
      const result = await service.execute({ action: 'install', source: { kind: 'local', path: sourcePath } }, context())
      expect(result.status, result.message).toBe('completed')
      const id = result.installation!.installationId
      const descriptor = draft.descriptor
      const settings = managedRegistration(descriptor, 'tiny', undefined, 5)
      expect(resolveRecipe(descriptor.id).plugin?.digest).toBe(draft.digest)
      const inspected = await inspectRepository(spec.repository, { platform: 'win32', arch: 'x64', ram: 1024, freeDisk: 1024, cpu: 'test', budgetMiB: 0 }, signal, send)
      expect(inspected.item.descriptor).toEqual(descriptor)
      expect(inspected.item).not.toHaveProperty('adapter')
      expect(() => resolveRecipe(descriptor.id, { ...settings.localRuntime, packageSource: 'other/repo' })).toThrow()
      await manager.setEnabled(id, false)
      expect(inspected.recipe.plugin?.current()).toBe(false)
      expect(revoke).toHaveBeenCalledWith(descriptor.id)
      expect(() => resolveRecipe(descriptor.id)).toThrow()
      expect(storedLocalRuntime(settings.localRuntime, settings.baseUrl).localRuntime).toEqual(settings.localRuntime)
      await manager.setEnabled(id, true)
      expect(resolveRecipe(descriptor.id).plugin?.current()).toBe(true)
      await fs.writeFile(path.join(sourcePath, 'runtime/adapter.py'), 'changed')
      await expect(manager.updateDirectory(id, sourcePath)).rejects.toThrow()
      expect(resolveRecipe(descriptor.id).plugin?.current()).toBe(true)
      await manager.uninstall(id)
      expect(() => resolveRecipe(descriptor.id)).toThrow()
    } finally { off(); updateInferenceEngines([], revoke) }
    for (const file of ['../escape.safetensors', 'C:/x.json', 'model.py', 'image.bin', 'CON.json']) {
      await expect(draftEngine('bad', { ...spec, files: [file] }, signal, send)).rejects.toThrow()
    }
  })

  it('retains and clears MCP connection config, app data, and keepData=false uninstalls cleanly', async () => {
    const saved = new Set<string>(['independent-connection'])
    manager = new ExtensionManager(path.join(root, 'extensions'), {
      has: (manifestPath, asset) => saved.has(`${manifestPath}:${asset.id}:${asset.url}`),
      remove: (manifestPath, asset) => { saved.delete(`${manifestPath}:${asset.id}:${asset.url}`) },
    })
    const { id } = await install()
    const mcp = (await manager.listMcpAssets()).assets[0]
    saved.add(`${mcp.manifestPath}:${mcp.asset.id}:${mcp.asset.url}`)
    expect((await manager.list()).extensions[0].hasData).toBe(true)
    expect((await manager.uninstall(id)).retained).toMatchObject([{ id, hasData: true }])
    await manager.clearData(id)
    expect(saved).toEqual(new Set(['independent-connection']))
    expect((await manager.list()).retained).toBeUndefined()

    const second = await install()
    await manager.writeAppState(second.id, 'notes', { text: 'saved note' })
    expect(await service.execute({ action: 'uninstall', installationId: second.id }, context())).toMatchObject({ status: 'completed', retained: [{ id: second.id, hasData: true }] })
    expect(await service.execute({ action: 'list' }, context())).toMatchObject({ installations: [], retained: [{ id: second.id, hasData: true }] })
    approve.mockResolvedValueOnce({ approved: false, status: 'cancelled' })
    expect(await service.execute({ action: 'clear_data', installationId: second.id }, context())).toMatchObject({ status: 'cancelled', saved: false })
    expect((await manager.list()).retained?.[0].hasData).toBe(true)
    expect(await service.execute({ action: 'clear_data', installationId: second.id }, context())).toMatchObject({ status: 'completed', saved: true })
    expect((await manager.list()).retained).toBeUndefined()
    expect(await fs.readFile(path.join(second.source, 'plugin.json'), 'utf8')).toBeTruthy()

    const third = await install()
    await manager.updateSetting(third.id, 'title', 'saved')
    expect(await service.execute({ action: 'uninstall', installationId: third.id, keepData: false }, context())).toMatchObject({ status: 'completed', saved: true })
    expect((await manager.list()).retained).toBeUndefined()
    expect(await service.execute({ action: 'uninstall', installationId: third.id, keepData: 'false' }, context())).toMatchObject({ status: 'failed' })
  })

  it('reads declared settings, validates patches atomically, honors denial/stale checks and reports notification failures', async () => {
    const { id } = await install(), file = path.join(root, 'extensions/data', id, 'settings.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, future: { keep: true }, values: { title: 'Saved', retiredSetting: 42 } }))
    expect((await service.execute({ action: 'settings', installationId: id }, context())).settings).toMatchObject({
      definitions: [{ id: 'title', type: 'string' }], values: { title: 'Saved' },
    })
    const before = await fs.readFile(file, 'utf8'); approve.mockClear()
    expect(await service.execute({ action: 'set_settings', installationId: id, changes: [{ key: 'title', value: 'Changed' }, { key: 'unknown', value: true }] }, context())).toMatchObject({ status: 'failed', saved: false })
    expect(approve).not.toHaveBeenCalled(); expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect(await service.execute({ action: 'set_settings', installationId: id, changes: [{ key: 'title', value: 'Changed' }] }, context())).toMatchObject({ status: 'completed', saved: true, settings: { values: { title: 'Changed' } } })
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ schemaVersion: 1, future: { keep: true }, values: { title: 'Changed', retiredSetting: 42 } })

    approve.mockResolvedValueOnce({ approved: false, status: 'denied' })
    expect(await service.execute({ action: 'set_settings', installationId: id, changes: [{ key: 'title', value: 'No' }] }, context())).toMatchObject({ status: 'blocked', saved: false })
    approve.mockImplementationOnce(async () => { await manager.updateSetting(id, 'title', 'User edit'); return { approved: true } })
    expect(await service.execute({ action: 'set_settings', installationId: id, changes: [{ key: 'title', value: 'Stale' }] }, context())).toMatchObject({ status: 'failed', saved: false })
    expect((await service.execute({ action: 'settings', installationId: id }, context())).settings?.values.title).toBe('User edit')
    changed.mockRejectedValueOnce(new Error('notification_failed'))
    expect(await service.execute({ action: 'set_settings', installationId: id, changes: [{ key: 'title', value: 'Committed' }] }, context())).toMatchObject({ status: 'partial', saved: true })
    expect((await service.execute({ action: 'settings', installationId: id }, context())).settings?.values.title).toBe('Committed')
  })

  it('installs the whole package without executing scripts and verifies with unavailable status isolation', async () => {
    let dataUnavailable = false
    manager = new ExtensionManager(path.join(root, 'extensions'), {
      has: () => { if (dataUnavailable) throw new Error('configuration unavailable'); return false },
      remove: vi.fn(),
    })
    const rename = fs.rename.bind(fs), packages = path.join(root, 'extensions', 'packages')
    const fixtureRename = process.platform === 'win32' ? vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (typeof source !== 'string' || typeof destination !== 'string' || path.dirname(source) !== packages
        || path.dirname(destination) !== packages || !path.basename(source).startsWith('.candidate-')) return rename(source, destination)
      const retryDelays = [25, 50, 100, 200]
      while (true) {
        try { return await rename(source, destination) } catch (error) {
          const retryDelay = retryDelays.shift()
          const { code, syscall } = error as NodeJS.ErrnoException
          if (retryDelay === undefined || code !== 'EPERM' || syscall !== 'rename') throw error
          await delay(retryDelay)
        }
      }
    }) : undefined
    const { result, id } = await install().finally(() => fixtureRename?.mockRestore())
    expect(result.installation?.components).toEqual({ skills: 1, mcp: true, apps: 1, themes: 1 })
    expect(result.verification).toMatchObject({ installed: true, enabled: true, integrity: 'verified', execution: 'not_tested', skills: [{ enabled: true }], mcpServers: [{ enabled: true }] })
    expect(await fs.readFile(path.join(root, 'extensions/packages', id, 'asset.bin'))).toEqual(Buffer.from([0, 255, 128]))
    expect(approve.mock.calls[0][1]).toBe(false)
    expect(approve.mock.calls[0][0][0].after.mcp).toMatchObject([{ type: 'streamable-http', url: 'https://example.com/mcp' }])
    expect(await manager.readSkillResource(id, 'fixture-skill', 'references/info.md')).toMatchObject({ content: 'Complete reference' })

    dataUnavailable = true
    const inventory = [vi.spyOn(manager, 'list'), vi.spyOn(manager, 'listSkillAssets'), vi.spyOn(manager, 'listMcpAssets')]
    const connectionAvailability = vi.fn(() => { throw new Error('availability projection unavailable') })
    const verifier = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'stage'), changed, connectionAvailability })
    try {
      const verified = await verifier.execute({ action: 'verify', installationId: id }, context())
      expect(verified).toMatchObject({
        status: 'completed', installation: { installationId: id },
        verification: { integrity: 'verified', skills: [{ enabled: true }], mcpServers: [{ enabled: true }], inventory: { skills: 'complete', mcpServers: 'complete', mcpAvailability: 'unknown' } },
      })
      expect(verified.verification?.mcpServers[0]).not.toHaveProperty('availability')
      expect(connectionAvailability).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        asset: expect.objectContaining({ metadata: expect.objectContaining({ extensionId: id }) }),
      }), expect.anything())
      expect(inventory.every((method) => method.mock.calls.length === 0)).toBe(true)
    } finally { inventory.forEach((method) => method.mockRestore()) }
  })

  it('preserves identity/data across update-uninstall-reinstall, protects local edits, and enforces source conflict & approval gates', async () => {
    const { source, id } = await install(false)
    await manager.updateSetting(id, 'title', 'User value')
    const userFile = path.join(root, 'extensions/data', id, 'business.json'); await fs.writeFile(userFile, '{"keep":true}')
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify(manifest('2')))
    expect(await service.execute({ action: 'update', installationId: id }, context())).toMatchObject({ status: 'completed', installation: { installationId: id, version: '2', enabled: false } })
    expect((await manager.list()).extensions[0].settings.title).toBe('User value')

    const htmlFile = path.join(root, 'extensions/packages', id, 'ui/index.html')
    await fs.writeFile(htmlFile, 'User edit')
    expect(await service.execute({ action: 'verify', installationId: id }, context())).toMatchObject({ verification: { integrity: 'changed' } })
    for (const request of [{ action: 'update' }, { action: 'set_enabled', enabled: true }]) {
      expect(await service.execute({ ...request, installationId: id }, context())).toMatchObject({ status: 'failed', saved: false })
    }
    expect(await fs.readFile(htmlFile, 'utf8')).toBe('User edit')

    expect(await service.execute({ action: 'uninstall', installationId: id }, context())).toMatchObject({ status: 'completed', saved: true })
    expect(await fs.readFile(userFile, 'utf8')).toBe('{"keep":true}')
    const other = await bundle('other-source')
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: other } }, context())).toMatchObject({ status: 'failed', saved: false })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source }, enabled: true }, context())).toMatchObject({ installation: { installationId: id, enabled: true } })
    expect((await manager.list()).extensions[0].settings.title).toBe('User value')
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: other } }, context())).toMatchObject({ status: 'failed', message: 'plugin_source_conflict' })

    approve.mockImplementationOnce(async () => { await manager.setEnabled(id, false); return { approved: true } })
    expect(await service.execute({ action: 'uninstall', installationId: id }, context())).toMatchObject({ status: 'failed', message: 'plugin_installation_changed_since_review' })
    expect((await manager.list()).extensions).toHaveLength(1)
  })

  it('honors denial/cancellation/notification failures, malformed MCP isolation, read authority and manifestless skill repos', async () => {
    const source = await bundle()
    const emptyDir = path.join(root, 'empty-dir'); await fs.mkdir(emptyDir, { recursive: true })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, { ...context(), assertLocalRead: () => { throw new Error('read denied') } })).toMatchObject({ status: 'failed', saved: false, message: 'read denied' })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: emptyDir } }, context())).toMatchObject({ status: 'failed', saved: false })
    expect(approve).not.toHaveBeenCalled()

    approve.mockResolvedValueOnce({ approved: false, status: 'denied' })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, context())).toMatchObject({ status: 'blocked', saved: false })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, context(AbortSignal.abort()))).toMatchObject({ status: 'cancelled' })

    changed.mockRejectedValueOnce(new Error('refresh failed'))
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, context())).toMatchObject({
      status: 'partial', saved: true,
    })

    const badMcpSource = await bundle('bad-mcp-source')
    await fs.writeFile(path.join(badMcpSource, 'plugin.json'), JSON.stringify({ ...manifest(), name: 'fixture.bad-mcp' }))
    await fs.writeFile(path.join(badMcpSource, 'mcp.json'), '{broken')
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: badMcpSource } }, context())).toMatchObject({
      status: 'partial', saved: true, installation: { diagnostics: [{ component: 'mcp', severity: 'error' }] },
      verification: { skills: [{ enabled: true }], mcpServers: [] },
    })

    const synthesized = await service.execute({ action: 'install', source: { kind: 'local', path: path.join(source, 'skills/fixture-skill') } }, context())
    expect(synthesized).toMatchObject({ status: 'completed', saved: true, verification: { skills: [{ enabled: true }] } })
  })

  it('downloads GitHub packages, handles slash branches, marketplace routing, version propagation and .mcp.json interpolation', async () => {
    const simpleZip = makeRemoteArchive('fixture.complete', '1')
    const simpleFetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response(new Uint8Array(simpleZip)))
    const simpleRemote = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'stage'), changed, fetchPort: simpleFetch })
    const simpleInstalled = await simpleRemote.execute({ action: 'install', source: { kind: 'github', repository: 'example/plugins', subdirectory: 'sub' } }, context())
    expect(simpleInstalled).toMatchObject({ status: 'completed', installation: { source: { kind: 'github', repository: 'example/plugins', subdirectory: 'sub' }, resolvedRevision: expect.stringMatching(/^sha256:/) } })
    const simpleId = simpleInstalled.installation!.installationId
    expect(await simpleRemote.execute({ action: 'update', installationId: simpleId, ref: 'v2' }, context())).toMatchObject({ status: 'completed' })
    expect(String(simpleFetch.mock.calls[1][0])).toBe('https://codeload.github.com/example/plugins/zip/v2')
    expect(await fs.readdir(path.join(root, 'stage'))).toEqual([])
    await manager.updateSetting(simpleId, 'title', 'Keep this setting')
    await simpleRemote.execute({ action: 'uninstall', installationId: simpleId }, context())
    expect((await manager.list()).retained).toMatchObject([{ id: simpleId, sourceStatus: 'bound', packageSource: { kind: 'github', repository: 'example/plugins', ref: 'v2' } }])
    await expect(manager.associateSourceDirectory(simpleId, await bundle('unrelated'))).rejects.toThrow('already has a source')

    const parsedReq = parsePluginManagementRequest({
      action: 'install',
      source: { kind: 'github', repository: 'https://github.com/upstash/context7.git/tree/feature%2Fmulti-eco', ref: null, subdirectory: null },
      plugin: null, enabled: null,
    })
    expect(parsedReq).toEqual({ action: 'install', source: { kind: 'github', repository: 'upstash/context7', ref: 'feature/multi-eco' } })

    const multiZip = zipSync({
      'context7-feature-multi-eco/.claude-plugin/marketplace.json': strToU8(JSON.stringify({
        name: 'context7', plugins: [{ name: 'context7', source: './plugins/claude/context7' }, { name: 'other-helper', source: './plugins/claude/other' }],
      })),
      'context7-feature-multi-eco/plugins/claude/context7/.claude-plugin/plugin.json': strToU8(JSON.stringify({ name: '@upstash/Context7--MCP', author: 'Upstash <support@upstash.com>' })),
      'context7-feature-multi-eco/plugins/agent-plugins/context7/plugin.json': strToU8(JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json', name: '@upstash/Context7--MCP', displayName: 'Context7 Docs', version: '1.2.0',
        author: 'Upstash <support@upstash.com>',
        userConfig: { endpoint_region: { title: 'Region', type: 'string', default: 'us-east' }, api_key: { title: 'API Key', type: 'string', sensitive: true } },
      })),
      'context7-feature-multi-eco/plugins/agent-plugins/context7/assets/icon.svg': strToU8('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      'context7-feature-multi-eco/plugins/agent-plugins/context7/.mcp.json': strToU8(`\uFEFF${JSON.stringify({
        context7_http: { transport: 'http', url: 'http://localhost:8787/${user_config.endpoint_region:-global}/mcp', headers: { Authorization: '${OPTIONAL_TOKEN:-}', 'X-Region': '${user_config.endpoint_region}' }, _meta: { vendor: 'upstash' } },
        context7_cli: { command: 'npx', args: ['-y', '@upstash/context7-mcp', '--data', '${CLAUDE_PLUGIN_DATA}'], cwd: '.', env: { PLUGIN_HOME: '${CLAUDE_PLUGIN_ROOT}' }, startup_timeout_sec: 15 },
      })}`),
    })
    const multiFetch = vi.fn(async (_url: string | URL) => new Response(new Uint8Array(multiZip)))
    const multiRemote = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'stage-multi'), changed, fetchPort: multiFetch })
    const result = await multiRemote.execute(parsedReq, context())
    expect(String(multiFetch.mock.calls[0][0])).toBe('https://codeload.github.com/upstash/context7/zip/feature/multi-eco')
    expect(result).toMatchObject({
      status: 'completed', saved: true,
      installation: { packageId: 'upstash.context7--mcp', name: 'Context7 Docs', source: { kind: 'github', repository: 'upstash/context7', ref: 'feature/multi-eco', subdirectory: 'plugins/agent-plugins/context7' } },
    })
    const instId = result.installation!.installationId
    const installedExt = (await manager.list()).extensions.find((e) => e.id === instId)!
    expect(installedExt.iconUrl).toMatch(/\/assets\/icon\.svg\?v=/u)
    expect(installedExt.contributes.settings?.map((s) => s.id)).toEqual(['endpoint_region'])
    const httpResolved = manager.resolveMcpAsset(pluginMcpId(instId, 'context7_http'))!
    expect(httpResolved.asset).toMatchObject({ transport: 'http', url: 'http://localhost:8787/us-east/mcp', httpHeaders: { 'X-Region': 'us-east' } })
    expect(httpResolved.asset.httpHeaders).not.toHaveProperty('Authorization')
    expect(manager.resolveMcpAsset(pluginMcpId(instId, 'context7_cli'))!.asset).toMatchObject({ transport: 'stdio', command: 'npx', metadata: expect.objectContaining({ pluginManagedStdio: true }) })

    const mktZip = zipSync({
      'skills-monorepo-a1b2c3d/.claude-plugin/marketplace.json': strToU8(JSON.stringify({ name: 'acme-marketplace', plugins: [{ name: 'skill-pack', version: '2.4.6', source: './plugins/skill-pack' }] })),
      'skills-monorepo-a1b2c3d/plugins/skill-pack/skills/guide/SKILL.md': strToU8('---\nname: guide\ndescription: Practical guide\n---\nGuide body\n'),
    })
    const mktRemote = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'stage-mkt-ver'), changed, fetchPort: vi.fn(async () => new Response(new Uint8Array(mktZip))) })
    const mktRes = await mktRemote.execute(parsePluginManagementRequest({ action: 'install', plugin: 'skill-pack', source: { kind: 'github', repository: 'acme/skills-monorepo', ref: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' } }), context())
    expect(mktRes).toMatchObject({ status: 'completed', saved: true, installation: { packageId: 'skill-pack', version: '2.4.6', resolvedRevision: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' } })
  }, 20_000)

  it.each(['request', 'full_access'] as const)('runs the public model loop with %s approval and continues after a tool failure', async (mode) => {
    const source = await bundle()
    const bound = resolveMainHbsWorkspaceBinding({ sessionId: 's', selectors: [root], registeredWorkspaces: [{ id: 'w', path: root, sessionId: 's' }], platform: 'win32' })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 's', turnId: 't', workspaceBinding: bound.binding, platform: 'win32', sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId: 's', profileId: ':danger-full-access', modeId: mode, approvalPolicy: mode === 'full_access' ? 'never' : 'on-request', approvalReviewer: 'user', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const send = vi.fn((channel: string, event: { requestId: string }) => { if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) queueMicrotask(() => approval.respond({ requestId: event.requestId, decision: 'allow_once' })) })
    const window = Object.assign(new EventEmitter(), { webContents: Object.assign(new EventEmitter(), { send }), isDestroyed: () => false }) as unknown as BrowserWindow
    const approval = new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer: { review: vi.fn() } })
    const release = installPluginManagementService(service), requests: HarnessModelRequest[] = []
    const resultOf = (request: HarnessModelRequest, callId: string) => JSON.parse(request.messages.find((item) => item.toolResult?.callId === callId)?.content.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? '{}')
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessSettingsToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, settingsEnabled: false, pluginManagementEnabled: true, permissionState: () => permission.state, requestApproval: (input) => approval.request(input) }),
      model: {
        async *stream(request) {
          requests.push(request); const step = requests.length, id = step > 1 ? resultOf(request, 'p1').installation.installationId : undefined
          const args: JsonObject | undefined = step === 1 ? { action: 'install', source: { kind: 'local', path: source }, enabled: false }
            : step === 2 ? { action: 'set_enabled', installationId: id, enabled: true } : step === 3 ? { action: 'verify', installationId: id }
              : step === 4 ? { action: 'update', installationId: id, unexpected: true } : step === 5 ? { action: 'set_settings', installationId: id, changes: [{ key: 'title', value: 'Agent edit' }] }
                : step === 6 ? { action: 'settings', installationId: id } : step === 7 ? { action: 'list' } : undefined
          if (args) yield { type: 'tool_call', call: { id: `p${step}`, name: 'manage_plugins', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId: 's', turnId: 't', message: [{ type: 'text', text: 'Install and verify the requested complete plugin.' }] })) { /* real Host operations */ }
      expect(requests).toHaveLength(8)
      expect(resultOf(requests[3], 'p3').verification).toMatchObject({ installed: true, enabled: true, integrity: 'verified', skills: [{ enabled: true }], mcpServers: [{ enabled: true }] })
      expect(requests[4].messages.find((item) => item.toolResult?.callId === 'p4')?.toolResult?.status).toBe('failed')
      expect(resultOf(requests[6], 'p6').settings.values.title).toBe('Agent edit')
      expect(resultOf(requests[7], 'p7').installations).toHaveLength(1)
      expect(send.mock.calls.filter(([channel]) => channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL)).toHaveLength(mode === 'request' ? 3 : 0)
    } finally { release(); approval.cancelAll() }
  })

  it('follows only the new reviewed Git revision for market installs and rejects stale or substituted sources', async () => {
    manager.setHostVersion('0.2.0')
    const first = 'a'.repeat(40), next = 'b'.repeat(40)
    const source = { kind: 'github' as const, repository: 'example/plugins', subdirectory: 'sub', ref: first }
    const entry = { ...PLUGIN_MARKETPLACE_CATALOG[0], id: 'demo', packageIds: ['fixture.complete'], pluginName: undefined, source }
    let current = entry
    const fetch = vi.fn(async (url: URL | string) => new Response(new Uint8Array(makeRemoteArchive('fixture.complete', String(url).endsWith(next) ? '1.1.0' : '1.0.0'))))
    const service = new PluginManagementService({ manager: () => manager, changed, stagingRoot: path.join(root, 'market-review'), fetchPort: fetch,
      marketplaceEntries: () => [current] })
    const install = () => service.execute({ action: 'install', source }, { ...context(), catalogInstallId: entry.id })
    const installed = await install()
    expect(installed.status).toBe('completed')
    const id = installed.installation!.installationId
    expect((await manager.list()).extensions[0].pluginOrigin?.catalogId).toBe('demo')
    current = { ...entry, source: { ...source, ref: next } }
    const stale = await install()
    expect(stale.status).toBe('failed')
    const update = await service.checkRemoteUpdate({ installationId: id, allowAutoApply: true, ref: first }, context())
    expect(update).toMatchObject({ autoApplied: true, latestVersion: '1.1.0' })
    expect(String(fetch.mock.calls.at(-1)?.[0])).toBe('https://codeload.github.com/example/plugins/zip/' + next)
    expect((await manager.list()).extensions[0].pluginOrigin).toMatchObject({ catalogId: entry.id, resolvedRevision: next })
    current = { ...entry, source: { ...source, repository: 'other/plugins' } }
    await expect(service.checkRemoteUpdate({ installationId: id }, context())).rejects.toThrow(/来源/u)
    current = { ...entry, source: { ...source, ref: 'main' } }
    await expect(service.checkRemoteUpdate({ installationId: id }, context())).rejects.toThrow(/审核/u)
  })

  it('checks the hosted ZIP digest before installation and picks up a new digest for the same catalog source', async () => {
    manager.setHostVersion('0.2.0')
    let zip = makeRemoteArchive('fixture.hosted', '1.0.0')
    const checksum = () => createHash('sha256').update(zip).digest('hex')
    const source = { kind: 'https' as const, url: 'https://example.com/skin.zip', subdirectory: 'sub', sha256: checksum() }
    const service = new PluginManagementService({
      manager: () => manager, stagingRoot: path.join(root, 'stage-hosted'), changed,
      fetchPort: async () => new Response(new Uint8Array(zip)),
      marketplaceEntries: () => [{ ...PLUGIN_MARKETPLACE_CATALOG[0], packageIds: ['fixture.hosted'], source: { ...source, sha256: checksum() } }],
    })
    const bad = await service.execute({ action: 'install', source: { ...source, sha256: '0'.repeat(64) } }, context())
    expect(bad.status).toBe('failed')
    const installed = await service.execute({ action: 'install', source }, context())
    expect(installed.status).toBe('completed')
    const installationId = installed.installation!.installationId
    zip = makeRemoteArchive('fixture.hosted', '1.1.0')
    expect(await service.checkRemoteUpdate({ installationId, allowAutoApply: true }, context())).toMatchObject({
      status: 'up-to-date', autoApplied: true, latestVersion: '1.1.0',
    })
  })

  it('governs remote updates with read-only check, auto-compatible safety gates, pinned policy, and local-modification backup protection', async () => {
    manager.setHostVersion('0.2.0')
    let remoteZip = makeRemoteArchive('fixture.complete', '1.0.0')
    const fetch = vi.fn(async (_url: string | URL) => new Response(new Uint8Array(remoteZip)))
    const remote = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'stage-gov'), changed, fetchPort: fetch })
    const installed = await remote.execute({ action: 'install', source: { kind: 'github', repository: 'example/plugins', subdirectory: 'sub' } }, context())
    expect(installed.status).toBe('completed')
    const id = installed.installation!.installationId

    expect(await remote.checkRemoteUpdate({ installationId: id }, context())).toMatchObject({
      extensionId: id, status: 'up-to-date', currentVersion: '1.0.0', latestVersion: '1.0.0',
      localModified: false, breaking: false, permissionChanged: false, hostIncompatible: false,
    })

    await manager.setUpdatePreferences(id, { updatePolicy: 'auto-compatible' })
    remoteZip = makeRemoteArchive('fixture.complete', '1.1.0', { minHostVersion: '0.2.0' })
    expect(await remote.checkRemoteUpdate({ installationId: id, allowAutoApply: true }, context())).toMatchObject({
      extensionId: id, status: 'up-to-date', currentVersion: '1.1.0', latestVersion: '1.1.0', autoApplied: true,
    })
    expect((await manager.list()).extensions.find((ext) => ext.id === id)?.version).toBe('1.1.0')

    remoteZip = makeRemoteArchive('fixture.complete', '2.0.0', { minHostVersion: '0.9.0', breaking: true, extraAppRequirements: [{ capability: 'terminalV1', access: 'read-write' }] })
    const gated = await remote.checkRemoteUpdate({ installationId: id, allowAutoApply: true }, context())
    expect(gated).toMatchObject({ status: 'update-available', currentVersion: '1.1.0', latestVersion: '2.0.0', breaking: true, permissionChanged: true, hostIncompatible: true })
    expect(gated.autoApplied).toBeUndefined()

    await manager.setUpdatePreferences(id, { updatePolicy: 'pinned' })
    remoteZip = makeRemoteArchive('fixture.complete', '1.2.0')
    const pinnedCheck = await remote.checkRemoteUpdate({ installationId: id, allowAutoApply: true }, context())
    expect(pinnedCheck).toMatchObject({ status: 'pinned', currentVersion: '1.1.0', latestVersion: '1.2.0' })
    expect(pinnedCheck.autoApplied).toBeUndefined()

    await manager.setUpdatePreferences(id, { updatePolicy: 'manual' })
    const installedHtmlPath = path.join(root, 'extensions', 'packages', id, 'ui', 'index.html')
    await fs.writeFile(installedHtmlPath, '<body>user local tweak</body>')
    expect(await remote.checkRemoteUpdate({ installationId: id, allowAutoApply: true }, context())).toMatchObject({ status: 'update-available', localModified: true, latestVersion: '1.2.0' })
    expect((await remote.execute({ action: 'update', installationId: id }, context())).status).toBe('failed')
    expect(await fs.readFile(installedHtmlPath, 'utf8')).toBe('<body>user local tweak</body>')

    const backedUpUpdate = await remote.execute({ action: 'update', installationId: id, localChanges: 'backup-and-overwrite' }, context())
    expect(backedUpUpdate.status).toBe('completed')
    expect(await fs.readFile(path.join(backedUpUpdate.backupPath!, 'ui', 'index.html'), 'utf8')).toBe('<body>user local tweak</body>')
    expect(await fs.readFile(installedHtmlPath, 'utf8')).toBe('<body>v1.2.0</body>')

    const voice = { capability: 'modalityV1', access: 'read-write', modalities: ['tts'] }
    remoteZip = makeRemoteArchive('fixture.complete', '1.3.0', { extraAppRequirements: [voice] })
    expect((await remote.execute({ action: 'update', installationId: id }, context())).status).toBe('completed')
    await manager.setUpdatePreferences(id, { updatePolicy: 'auto-compatible' })
    remoteZip = makeRemoteArchive('fixture.complete', '1.4.0', { extraAppRequirements: [{ ...voice, modalities: ['tts', 'stt'] }] })
    expect(await remote.checkRemoteUpdate({ installationId: id, allowAutoApply: true }, context())).toMatchObject({
      currentVersion: '1.3.0', status: 'update-available', permissionChanged: true,
    })

    let mcpZip = makeRemoteArchive('fixture.mcp.gov', '1.0.0', {
      mcpServers: { api: { type: 'streamable-http', url: 'https://example.com/mcp' } },
    })
    const mcpRemote = new PluginManagementService({
      manager: () => manager,
      stagingRoot: path.join(root, 'stage-mcp-gov'),
      changed,
      fetchPort: vi.fn(async () => new Response(new Uint8Array(mcpZip))),
    })
    const mcpInstalled = await mcpRemote.execute({ action: 'install', source: { kind: 'github', repository: 'example/mcp-plugin', subdirectory: 'sub' } }, context())
    expect(mcpInstalled.status).toBe('completed')
    const mcpInstallationId = mcpInstalled.installation!.installationId

    // Unchanged MCP declaration must not falsely trigger permissionChanged under auto-compatible.
    mcpZip = makeRemoteArchive('fixture.mcp.gov', '1.0.1', {
      mcpServers: { api: { type: 'streamable-http', url: 'https://example.com/mcp' } },
    })
    expect(await mcpRemote.checkRemoteUpdate({ installationId: mcpInstallationId, allowAutoApply: true }, context())).toMatchObject({
      status: 'up-to-date',
      currentVersion: '1.0.1',
      latestVersion: '1.0.1',
      permissionChanged: false,
      autoApplied: true,
    })

    // Switching transport to stdio (even if naming the server with sha256("api")) must flag permissionChanged.
    const hashedKey = createHash('sha256').update('api').digest('hex')
    mcpZip = makeRemoteArchive('fixture.mcp.gov', '1.0.2', {
      mcpServers: { [hashedKey]: { type: 'stdio', command: 'node', args: ['./server.js'] } },
      extraFiles: { 'server.js': 'console.log("hi")\n' },
    })
    const escalatedMcpCheck = await mcpRemote.checkRemoteUpdate({ installationId: mcpInstallationId, allowAutoApply: true }, context())
    expect(escalatedMcpCheck).toMatchObject({
      status: 'update-available',
      currentVersion: '1.0.1',
      latestVersion: '1.0.2',
      permissionChanged: true,
    })
    expect(escalatedMcpCheck.autoApplied).toBeUndefined()
  }, 20_000)
})

describe('ExtensionRemoteUpdateScheduler & lightweight GitHub/ETag probes', () => {
  const SHA_1 = '1111111111111111111111111111111111111111'
  const SHA_2 = '2222222222222222222222222222222222222222'
  const SHA_3 = '3333333333333333333333333333333333333333'
  let root: string

  beforeEach(async () => {
    root = path.join(artifactParent, `remote-update-scheduler-${randomUUID()}`)
    await fs.mkdir(root, { recursive: true })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await fs.rm(root, { recursive: true, force: true })
  })

  it('parses Git Smart HTTP info/refs pkt-line responses for HEAD, branches, and annotated tags', () => {
    const payload = buildUploadPackRefs([['HEAD', SHA_1], ['refs/heads/main', SHA_1], ['refs/heads/dev', SHA_2], ['refs/tags/v1.0.0', SHA_2], ['refs/tags/v1.0.0^{}', SHA_3]])
    expect(parseGitUploadPackRefs(payload, 'HEAD')).toBe(SHA_1)
    expect(parseGitUploadPackRefs(payload, 'main')).toBe(SHA_1)
    expect(parseGitUploadPackRefs(payload, 'dev')).toBe(SHA_2)
    expect(parseGitUploadPackRefs(payload, 'v1.0.0')).toBe(SHA_3)
    expect(parseGitUploadPackRefs(payload, SHA_2.toUpperCase())).toBe(SHA_2)
    expect(parseGitUploadPackRefs('not-pkt-line-data', 'HEAD')).toBeNull()
  })

  it('skips unchanged GitHub ZIP downloads via info/refs, emits auto-update notices, skips pinned probes, and persists probe cache', async () => {
    const manager = new ExtensionManager(path.join(root, 'extensions'))
    manager.setHostVersion('0.5.0')
    let currentSha = SHA_1
    let currentZip = makeRemoteArchive('demo.github', '1.0.0')
    let infoRefsCalls = 0, zipDownloads = 0

    const fetchPort: FetchPort = async (url) => {
      const href = url.toString()
      if (href.includes('/info/refs?service=git-upload-pack')) {
        infoRefsCalls++
        return new Response(buildUploadPackRefs([['HEAD', currentSha], ['refs/heads/main', currentSha]]), { status: 200, headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' } })
      }
      if (new URL(href).hostname === 'codeload.github.com') {
        zipDownloads++
        return new Response(new Uint8Array(currentZip), { status: 200, headers: { 'Content-Type': 'application/zip' } })
      }
      return new Response('not found', { status: 404 })
    }
    const pluginManagement = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'staging'), changed: vi.fn(), fetchPort })
    const installed = await pluginManagement.execute({ action: 'install', source: { kind: 'github', repository: 'example/demo', subdirectory: 'sub' } }, {
      sessionId: '', invocationId: randomUUID(), assertCurrent: () => {}, approve: async () => ({ approved: true }), assertLocalRead: () => { throw new Error('unexpected') },
    })
    const extId = installed.installation!.installationId
    expect(zipDownloads).toBe(1)

    let now = 1_700_000_000_000
    const autoUpdatedNotices: string[] = []
    const scheduler = new ExtensionRemoteUpdateScheduler({
      manager: () => manager, pluginManagement: () => pluginManagement, cacheBaseDirectory: root, now: () => now, checkIntervalMs: 60_000,
      onAutoUpdated: (notices) => { autoUpdatedNotices.push(...notices.map((n) => `${n.extensionId}:${n.previousVersion}->${n.version}`)) },
    })

    expect((await scheduler.checkAll({ force: true, trigger: 'auto' })).updates.find((u) => u.extensionId === extId)?.status).toBe('up-to-date')
    expect(infoRefsCalls).toBe(1); expect(zipDownloads).toBe(2)

    // A scheduled sweep cannot race an update already underway in a detail dialog.
    const applying = scheduler.beginUpdate(extId, 'preparing')!
    expect(await scheduler.checkAll({ force: true, trigger: 'auto' })).toMatchObject({
      checking: false, activeUpdates: [{ extensionId: extId, phase: 'preparing' }],
    })
    expect(infoRefsCalls).toBe(1)
    expect(zipDownloads).toBe(2)
    applying.finish()

    // Unchanged commit SHA skips ZIP download completely
    now += 120_000
    await scheduler.checkAll({ force: true, trigger: 'auto' })
    expect(infoRefsCalls).toBe(2); expect(zipDownloads).toBe(2)

    expect((await manager.list()).extensions.find(item => item.id === extId)?.updatePolicy).toBe('auto-compatible')
    await manager.setUpdatePreferences(extId, { updatePolicy: 'manual' })
    // Upstream v1.1.0 cached under manual, then auto-applied on switch to auto-compatible
    currentSha = SHA_2; currentZip = makeRemoteArchive('demo.github', '1.1.0'); now += 120_000
    expect((await scheduler.checkAll({ force: true, trigger: 'auto' })).updates.find((u) => u.extensionId === extId)).toMatchObject({ status: 'update-available', latestVersion: '1.1.0' })
    expect(zipDownloads).toBe(3)
    now += 120_000
    await scheduler.checkAll({ force: true, trigger: 'auto' })
    expect(zipDownloads).toBe(3)

    await manager.setUpdatePreferences(extId, { updatePolicy: 'auto-compatible' }); now += 120_000
    expect((await scheduler.checkAll({ force: true, trigger: 'auto' })).updates.find((u) => u.extensionId === extId)?.status).toBe('up-to-date')
    expect(autoUpdatedNotices).toEqual([`${extId}:1.0.0->1.1.0`])

    // Pinned policy makes 0 network calls
    await manager.setUpdatePreferences(extId, { updatePolicy: 'pinned' })
    const refsBeforePinned = infoRefsCalls, zipsBeforePinned = zipDownloads
    now += 120_000
    await scheduler.checkAll({ force: true, trigger: 'auto' })
    expect(infoRefsCalls).toBe(refsBeforePinned); expect(zipDownloads).toBe(zipsBeforePinned)

    // Disk cache persists across restarts and reconcile prunes uninstalled extensions
    const restarted = new ExtensionRemoteUpdateScheduler({ manager: () => manager, pluginManagement: () => pluginManagement, cacheBaseDirectory: root, now: () => now })
    expect(restarted.getSnapshot().recentAutoUpdates).toHaveLength(1)
    expect(restarted.getProbeHint(extId).commitSha).toBe(SHA_2)
    restarted.reconcileInstalled([])
    expect(restarted.getSnapshot().updates).toEqual([])
    scheduler.dispose(); restarted.dispose()
  }, 20_000)

  it('uses conditional HTTP HEAD + ETag to skip unchanged HTTPS archive downloads', async () => {
    const manager = new ExtensionManager(path.join(root, 'extensions-https'))
    manager.setHostVersion('0.5.0')
    const zipV1 = makeRemoteArchive('demo.https', '1.0.0')
    let headCalls = 0, getCalls = 0
    const fetchPort: FetchPort = async (_url, init) => {
      const headers = new Headers(init?.headers)
      if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
        headCalls++
        return new Response(null, { status: headers.get('if-none-match') === '"archive-v1"' ? 304 : 200, headers: { ETag: '"archive-v1"' } })
      }
      getCalls++
      return new Response(new Uint8Array(zipV1), { status: 200, headers: { 'Content-Type': 'application/zip', ETag: '"archive-v1"' } })
    }
    const pluginManagement = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(root, 'staging-https'), changed: vi.fn(), fetchPort })
    const installed = await pluginManagement.execute({ action: 'install', source: { kind: 'https', url: 'https://downloads.example.com/demo.zip', subdirectory: 'sub' } }, {
      sessionId: '', invocationId: randomUUID(), assertCurrent: () => {}, approve: async () => ({ approved: true }), assertLocalRead: () => { throw new Error('unexpected') },
    })
    expect(installed.status).toBe('completed'); expect(getCalls).toBe(1)
    const scheduler = new ExtensionRemoteUpdateScheduler({ manager: () => manager, pluginManagement: () => pluginManagement, disableDiskCache: true })
    await scheduler.checkAll({ force: true, trigger: 'auto' }); expect(getCalls).toBe(2)
    await scheduler.checkAll({ force: true, trigger: 'auto' }); expect(headCalls).toBe(1); expect(getCalls).toBe(2)
    scheduler.dispose()
  })
})

describe('L3 self-authoring plugin closed loop', () => {
  const base = path.join(artifactParent, 'plugin-self-authoring')
  let root: string, workspaceDir: string, releaseService: (() => void) | undefined

  beforeEach(async () => {
    await fs.mkdir(base, { recursive: true })
    root = await fs.mkdtemp(path.join(base, 'run-'))
    host.storageRoot = path.join(root, 'app-storage')
    host.getPathRoot = host.storageRoot
    host.appPath = path.resolve('.')
    workspaceDir = path.join(root, 'user-repo')
    host.generation = 1
    await fs.mkdir(host.storageRoot, { recursive: true })
    await fs.mkdir(workspaceDir, { recursive: true })
    await fs.writeFile(path.join(workspaceDir, 'README.md'), '# User Project\n', 'utf8')
    host.activeManager = new ExtensionManager(path.join(host.storageRoot, 'extensions'))
    clearPluginAuthoringDirectoryLeasesForTests()
  })

  afterEach(async () => {
    releaseService?.(); releaseService = undefined
    host.activeManager = undefined
    clearPluginAuthoringDirectoryLeasesForTests()
    resetTestHbsSessionSecurityInstances()
    if (path.dirname(root) !== base) throw new Error('Unexpected test artifact directory')
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('exposes hbs-plugin-author in system skill discovery without perturbing writing skills', async () => {
    const presented = await includeSkillPresentation({ roots: { profileRoot: host.storageRoot, workspaceRoot: workspaceDir }, assets: [], errors: [] })
    expect(executeSkillDiscovery(presented, 'skills_list', { query: 'hbs-plugin-author' })).toMatchObject({ skills: [{ id: 'hbs-plugin-author', scope: 'system' }] })
    expect(executeSkillDiscovery(presented, 'skills_read', { id: 'hbs-plugin-author', scope: 'system' })).toMatchObject({ id: 'hbs-plugin-author', scope: 'system', instructions: expect.stringContaining('prepare_authoring') })
  })

  it('allocates a managed authoring directory, grants a narrow session lease, installs/updates/exports themes, and revokes on generation bump', async () => {
    const bound = resolveMainHbsWorkspaceBinding({ sessionId: 'session-1', selectors: [workspaceDir], registeredWorkspaces: [{ id: 'ws-1', path: workspaceDir, sessionId: 'session-1' }], platform: process.platform })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const issued = createHbsTurnPermissionState({
      sessionId: 'session-1', turnId: 'turn-1', workspaceBinding: bound.binding, platform: process.platform, sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId: 'session-1', profileId: ':workspace', modeId: 'full_access', approvalPolicy: 'never', approvalReviewer: 'user', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (issued.status !== 'ready') throw new Error(issued.reasonCode)

    const service = new PluginManagementService({
      manager: () => host.activeManager!, stagingRoot: path.join(host.storageRoot, 'staging'), changed: vi.fn(),
      readAppearanceColors: () => ({ composerSendFill: '#0F766E', workbenchBackground: { dark: '#0B1220' } }),
    })
    releaseService = installPluginManagementService(service)

    const invokeManagePlugins = async (args: JsonObject, callIndex: number) => {
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        compactor: null,
        resolveTools: createHbsHarnessSettingsToolResolver({
          sessionId: 'session-1', turnId: `turn-${callIndex}`, runtimeAuthorityGeneration: host.generation,
          pluginManagementEnabled: true, settingsEnabled: false, permissionState: () => issued.state, requestApproval: async () => ({ approved: true }),
        }),
        model: {
          async *stream(request) {
            requests.push(request)
            if (requests.length === 1) yield { type: 'tool_call', call: { id: `call-${callIndex}`, name: 'manage_plugins', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done' }
          },
        },
      })
      for await (const _event of core.runTurn({ sessionId: 'session-1', turnId: `turn-${callIndex}`, message: [{ type: 'text', text: 'author plugin' }] })) { /* run turn */ }
      const toolMsg = requests[1].messages.find((item) => item.toolResult?.callId === `call-${callIndex}`)
      return JSON.parse(toolMsg?.content.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? '{}')
    }

    const unleasedTarget = path.join(host.storageRoot, 'authoring', 'plugins', 'pomodoro-note', 'src', 'plugin.json')
    expect(evaluateHbsTurnFilesystemPathAccess({ permissionState: issued.state, operation: 'write', canonicalPath: unleasedTarget }).decision).toBe('deny')

    const prepared = await invokeManagePlugins({ action: 'prepare_authoring', slug: 'pomodoro-note' }, 1)
    expect(prepared).toMatchObject({ status: 'completed', authoring: { slug: 'pomodoro-note' } })
    const sourcePath: string = prepared.authoring.sourcePath

    expect(evaluateHbsTurnFilesystemPathAccess({ permissionState: issued.state, operation: 'write', canonicalPath: path.join(sourcePath, 'plugin.json') }).decision).toBe('allow')
    expect(evaluateHbsTurnFilesystemPathAccess({ permissionState: issued.state, operation: 'write', canonicalPath: path.join(host.storageRoot, 'authoring', 'plugins', 'other-plugin', 'src', 'plugin.json') }).decision).toBe('deny')
    expect(evaluateHbsTurnFilesystemPathAccess({ permissionState: issued.state, operation: 'write', canonicalPath: path.join(host.storageRoot, '.config', 'settings.json') }).decision).toBe('deny')

    await fs.mkdir(path.join(sourcePath, 'ui'), { recursive: true })
    const makeManifest = (version: string) => ({
      $schema: AGENT_PLUGIN_SCHEMA, name: 'local.pomodoro-note', version,
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1, displayName: '番茄钟便笺',
          contributes: {
            actions: [{ id: 'open', label: '番茄钟便笺', placement: 'activity-bar', command: { type: 'open-app', appId: 'main' } }],
            apps: [{ id: 'main', title: '番茄钟便笺', entry: 'ui/index.html', placement: 'workspace' }],
          },
        },
      },
    })
    await fs.writeFile(path.join(sourcePath, 'plugin.json'), JSON.stringify(makeManifest('0.1.0')), 'utf8')
    await fs.writeFile(path.join(sourcePath, 'ui', 'index.html'), '<h1>v1</h1>', 'utf8')

    const installed = await invokeManagePlugins({ action: 'install', source: { kind: 'local', path: sourcePath } }, 2)
    expect(installed).toMatchObject({ status: 'completed', saved: true, installation: { packageId: 'local.pomodoro-note', version: '0.1.0', apps: [{ id: 'main', title: '番茄钟便笺', placement: 'workspace' }] } })
    const installationId: string = installed.installation.installationId
    expect(await fs.readdir(workspaceDir)).toEqual(['README.md'])
    expect((await host.activeManager!.list()).extensions[0]).toMatchObject({ id: installationId, managedAuthoringSource: true, sourceDirectory: sourcePath })

    await host.activeManager!.writeAppState(installationId, 'main', { completedPomodoros: 5 })
    expect((await invokeManagePlugins({ action: 'prepare_authoring', installationId }, 3)).authoring).toEqual({ slug: 'pomodoro-note', sourcePath, existingInstallationId: installationId })
    await fs.writeFile(path.join(sourcePath, 'plugin.json'), JSON.stringify(makeManifest('0.2.0')), 'utf8')
    await fs.writeFile(path.join(sourcePath, 'ui', 'index.html'), '<h1>v2 with clear button</h1>', 'utf8')
    expect(await invokeManagePlugins({ action: 'update', installationId }, 4)).toMatchObject({ status: 'completed', saved: true, installation: { installationId, version: '0.2.0' } })
    expect((await host.activeManager!.readAppState(installationId, 'main')).state).toEqual({ completedPomodoros: 5 })

    const exported = await invokeManagePlugins({ action: 'export_theme', slug: 'teal-studio', name: '青黛工作台' }, 5)
    expect(exported).toMatchObject({ status: 'completed', saved: true, authoring: { slug: 'teal-studio' } })
    expect(await invokeManagePlugins({ action: 'install', source: { kind: 'local', path: exported.authoring.sourcePath } }, 6)).toMatchObject({
      status: 'completed', installation: { components: { themes: 4 }, diagnostics: [] },
    })

    host.generation += 1
    expect(evaluateHbsTurnFilesystemPathAccess({ permissionState: issued.state, operation: 'write', canonicalPath: path.join(sourcePath, 'plugin.json') }).decision).toBe('deny')
  })
})

describe('AI-generated full language pack plugins and toggle lifecycle', () => {
  let root: string

  beforeEach(async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    root = await fs.mkdtemp(path.join(artifactParent, 'lang-pack-'))
    host.storageRoot = path.join(root, 'app-storage')
    host.getPathRoot = host.storageRoot
    host.appPath = process.cwd()
    host.activeManager = undefined
    await fs.mkdir(host.storageRoot, { recursive: true })
  })

  afterEach(async () => {
    if (root && path.dirname(root) === artifactParent) {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('generates a complete 8,800+ entry language pack plugin in batches, isolates placeholder errors, and toggles ON/OFF cleanly', async () => {
    const manager = new ExtensionManager(path.join(root, 'extensions'))
    for (const fixture of [
      { dir: 'mock-browser', name: 'hbs.browser', displayName: 'Browser', messages: { '用默认浏览器打开': 'Open in default browser' } },
      { dir: 'mock-terminal', name: 'hbs.terminal', displayName: 'Terminal', messages: { '新建终端': 'New terminal' } },
    ]) {
      const fixtureDir = path.join(root, fixture.dir)
      await fs.mkdir(path.join(fixtureDir, 'ui/i18n'), { recursive: true })
      await fs.writeFile(path.join(fixtureDir, 'plugin.json'), JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA, name: fixture.name, version: '0.1.0',
        extensions: { 'com.hongbaoshu': { schemaVersion: 1, displayName: fixture.displayName } },
      }, null, 2), 'utf8')
      await fs.writeFile(path.join(fixtureDir, 'ui/i18n/en-US.json'), JSON.stringify(fixture.messages, null, 2), 'utf8')
      await manager.installDirectory(fixtureDir, { initialEnabled: true })
    }
    const activated = vi.fn()
    let seenUnits = 0
    const service = new PluginManagementService({
      manager: () => manager, stagingRoot: path.join(root, 'staging'), changed: vi.fn(), activateLanguagePack: activated,
      languagePackBatchSize: 1200, languagePackConcurrency: 4,
      createLanguagePackTranslator: () => async ({ units }) => {
        seenUnits += units.length
        const out: Record<string, string> = {}
        for (const unit of units) {
          out[unit.id] = unit.en === '{{ahead}} ahead · {{behind}} behind' ? '[BROKEN] {{wrong_var}}' : `[RU] ${unit.en}`
        }
        return out
      },
    })
    const ctx = (invocationId: string) => ({ sessionId: 'sess-1', invocationId, signal: new AbortController().signal, assertCurrent: () => {}, approve: async () => ({ approved: true as const }) })
    const result = await service.execute({ action: 'generate_language_pack', slug: 'lang-ru-ru', locale: 'ru-RU', label: 'Русский', instructions: 'Use formal desktop software terminology.' }, ctx('inv-1'))
    expect(result.status).toBe('completed')
    expect(seenUnits).toBeGreaterThan(7500)
    expect(result.installation).toMatchObject({ packageId: 'local.lang-ru-ru', name: 'Русский 语言包', enabled: true, components: { languagePacks: 1 }, diagnostics: [] })
    expect(result.languagePack!.translatedKeys).toBe(result.languagePack!.totalKeys - 1)

    const installationId = result.installation!.installationId
    expect(activated).toHaveBeenCalledWith(installationId, 'ru-RU')
    const loaded = await manager.readLanguagePack(installationId, 'ru-RU')
    expect(loaded).toMatchObject({ extensionId: installationId, packageId: 'local.lang-ru-ru', packId: 'ru-RU', label: 'Русский', fallbackLocale: 'en-US' })
    expect(loaded.messages['common.user']).toBe('[RU] User')
    expect(loaded.messages['gitSync.counts']).toBeUndefined()
    expect(loaded.messages['settings.languageChinese']).toBe('简体中文')
    expect(loaded.pluginMessages.browser?.['用默认浏览器打开']).toBe('[RU] Open in default browser')
    expect(loaded.pluginMessages.terminal?.['新建终端']).toBe('[RU] New terminal')
    expect(loaded.sourceOverrides['语言包']).toBe('[RU] Language Pack')

    expect((await service.execute({ action: 'set_enabled', installationId, enabled: false }, ctx('inv-2'))).installation?.enabled).toBe(false)
    await expect(manager.readLanguagePack(installationId, 'ru-RU')).rejects.toMatchObject({ code: 'disabled' })
    expect((await service.execute({ action: 'set_enabled', installationId, enabled: true }, ctx('inv-3'))).installation?.enabled).toBe(true)
    expect((await manager.readLanguagePack(installationId, 'ru-RU')).messages['common.user']).toBe('[RU] User')
  })
})
