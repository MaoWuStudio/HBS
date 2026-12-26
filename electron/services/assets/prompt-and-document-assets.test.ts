// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { USER_PROFILE_MODULE_ID } from '@shared/agents/userProfile'
import type {
  AssetInventoryEntry,
  McpServerAsset,
  PromptModuleAsset,
  SkillAsset,
} from '@shared/assets/assetContracts'
import type { AssetDocumentSource } from '@shared/assets/assetDocumentResources'
import {
  defaultPromptModulePresentationState,
  filterVisiblePromptModuleLibraryEntries,
  resolvePromptModuleTagIds,
} from '@shared/assets/promptModulePresentation'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import type { ExtensionManager as ExtensionManagerType } from '../extensions/extension-manager'

const harness = vi.hoisted(() => ({
  root: '',
  profile: '',
  workspaces: [] as Array<{ id: string; name: string; path: string; branch: string; sessionId?: string }>,
  config: {} as Record<string, unknown>,
  manager: undefined as ExtensionManagerType | undefined,
  stubInventoryPresentation: false,
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { getPath: () => harness.root, getAppPath: () => path.join(harness.root, 'app'), isPackaged: false },
}).electronMock)
vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => harness.root }))
vi.mock('../config/config-store', async (original) => ({
  ...await original<typeof import('../config/config-store')>(),
  loadConfig: () => harness.config,
}))
vi.mock('../extensions/extension-manager-instance', async (original) => {
  const actual = await original<typeof import('../extensions/extension-manager-instance')>()
  return {
    ...actual,
    getExtensionManager: () => harness.manager ?? actual.getExtensionManager(),
  }
})
vi.mock('./skill-inventory-presentation', async (original) => {
  const actual = await original<typeof import('./skill-inventory-presentation')>()
  return {
    ...actual,
    includeSkillPresentation: async (value: Parameters<typeof actual.includeSkillPresentation>[0]) => (
      harness.stubInventoryPresentation ? value : actual.includeSkillPresentation(value)
    ),
  }
})
vi.mock('./plugin-mcp-inventory', async (original) => {
  const actual = await original<typeof import('./plugin-mcp-inventory')>()
  return {
    ...actual,
    includePluginMcpAssets: async (value: Parameters<typeof actual.includePluginMcpAssets>[0]) => (
      harness.stubInventoryPresentation ? value : actual.includePluginMcpAssets(value)
    ),
  }
})
vi.mock('../persistence/database/app-database', () => ({
  getSessionMetadata: () => ({}),
  updateSessionMeta: vi.fn(),
}))
vi.mock('../tools/mcp/mcp-server-lifecycle', () => ({ listMcpServerRuntimes: () => [] }))
vi.mock('../browser/browser-control-plugin', () => ({
  ensureBrowserControlPlugin: async () => undefined,
  isBrowserControlPluginReady: () => false,
  browserControlOwnsMcp: () => false,
  browserControlUnavailableReason: () => null,
}))
vi.mock('../computer-use/computer-use-plugin', () => ({
  ensureComputerUsePlugin: async () => undefined,
  isComputerUsePluginReady: () => false,
}))
vi.mock('../browser/headless-browser-mcp', () => ({ defaultHeadlessBrowserMcpServerId: () => undefined }))
vi.mock('../tools/runtime-command/runtime-locale-guard-port', () => ({
  createRuntimeProcessLocaleGuard: (input: { env: NodeJS.ProcessEnv }) => ({ env: input.env }),
}))

import { ExtensionManager } from '../extensions/extension-manager'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { preparePluginPackage } from '../extensions/plugin-package-source'
import {
  clearSessionRuntimeAssetInventoryCacheForTest,
  refreshSessionRuntimeAssetInventory,
  resolveSessionRuntimeAssemblyForDispatch,
} from '../harness/agents/agent-runtime-assembly'
import { readRuntimePromptModules } from '../harness/prompts/runtime-prompt-module-readback'
import { listMcpCredentials, readMcpCredentialValue, saveMcpCredential } from '../persistence/mcp-credential-store'
import {
  ownerOnlySecretStoreTestHooks,
  updateOwnerOnlySecretStoreDocument,
} from '../persistence/owner-only-secret-store'
import {
  assertHostMcpProcessDefinitionBinding,
  bindHostMcpProcessDefinition,
} from '../tools/mcp/mcp-process-definition-authority'
import {
  configureDefaultHostMcpTrustedRuntimeAuthority,
  HOST_MCP_NODE_RUNTIME_ID,
} from '../tools/mcp/mcp-trusted-runtime-authority'
import {
  bindMainProvisionedSessionWorktree,
  clearMainHbsSessionWorkspaceRootSelection,
} from '../tools/permissions/session-workspace-root-selection'
import { scanFileAssets } from '../workspace/assets/asset-scanner'
import {
  openAssetDocumentLink,
  readAssetDocumentResource,
  type AssetDocumentResourcePorts,
} from './asset-document-resources'
import { readHostAssetInventory } from './host-asset-inventory'
import {
  prepareMcpAssetCredentialWrite,
  projectMcpAssetForRenderer,
  resolveMcpAssetEnvironment,
} from './mcp-asset-credentials'
import {
  mutatePromptModulePresentationState,
  readPromptModulePresentationState,
} from './prompt-module-presentation-store'
import { readPromptModuleSource, readPromptModuleSourceAsync } from './prompt-module-source'
import {
  disposePromptModuleWorkerForTest,
  getPromptModuleReadDiagnosticsForTest,
  invalidateProfilePromptModuleIndex,
  readSelectedPromptModules,
  readSelectedPromptModulesInBackground,
  resetPromptModuleReadDiagnosticsForTest,
  scanProfilePromptModulesInBackground,
} from './selected-prompt-modules'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')
const PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')

function writeFileEnsure(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function writePromptModuleFixture(
  assetRoot: string,
  id: string,
  extra: Partial<PromptModuleAsset> = {},
  bodyFile?: { name: string; content: string },
) {
  const dir = path.join(assetRoot, 'prompt-modules', id)
  fs.mkdirSync(dir, { recursive: true })
  const asset: PromptModuleAsset = {
    id,
    kind: 'prompt-module',
    schemaVersion: 1,
    version: '1.0.0',
    name: `Module ${id}`,
    source: 'local',
    scope: 'global',
    enabled: true,
    ...(bodyFile ? { contentRef: bodyFile.name } : { inlineContent: `BODY_FOR_${id}` }),
    ...extra,
  }
  const manifestPath = path.join(dir, 'module.json')
  fs.writeFileSync(manifestPath, JSON.stringify(asset))
  if (bodyFile) fs.writeFileSync(path.join(dir, bodyFile.name), bodyFile.content)
  return { dir, manifestPath, asset }
}

describe('asset-owned document resources', () => {
  let root = ''
  let ports: AssetDocumentResourcePorts
  const openPath = vi.fn<AssetDocumentResourcePorts['openPath']>()

  function skill(id = 'local', entry = 'docs/SKILL.md', scope: 'profile' | 'workspace' = 'profile', assetRoot = harness.profile) {
    const directory = path.join(assetRoot, 'skills', id)
    const asset: SkillAsset = {
      id, kind: 'skill', schemaVersion: 1, version: '1', name: id, source: 'local',
      scope: scope === 'workspace' ? 'workspace' : 'global', enabled: false, entry,
      metadata: { bodyStorage: 'asset-entry' },
    }
    writeFileEnsure(path.join(directory, 'skill.json'), JSON.stringify(asset))
    writeFileEnsure(path.join(directory, entry), '# Resource source\r\n')
    const source: AssetDocumentSource = { kind: 'skill', id, scope, ...(scope === 'workspace' ? { workspacePath: harness.workspaces[0].path } : {}) }
    return { source, directory, asset }
  }

  function promptAsset(id: string, contentRef?: string, inlineContent?: string, resourceSource?: AssetDocumentSource) {
    const directory = path.join(harness.profile, 'prompt-modules', id)
    const asset: PromptModuleAsset = {
      id, kind: 'prompt-module', schemaVersion: 1, version: '1', name: id, source: 'local', scope: 'global', enabled: true, contentRef, inlineContent,
      ...(resourceSource ? { metadata: { documentResourceSource: resourceSource } } : {}),
    }
    writeFileEnsure(path.join(directory, 'module.json'), JSON.stringify(asset))
    if (contentRef) writeFileEnsure(path.resolve(directory, contentRef), '# Prompt source\r\n')
    return { directory, source: { kind: 'prompt-module', id, scope: 'profile' } as AssetDocumentSource }
  }

  async function installPluginFixture() {
    const source = path.join(root, 'plugin-source')
    writeFileEnsure(path.join(source, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'fixture.document-resources', version: '1' }))
    writeFileEnsure(path.join(source, 'skills/view/SKILL.md'), '---\nname: view\ndescription: Inspect referenced resources.\n---\n![Image](../shared/pixel.png)\n')
    writeFileEnsure(path.join(source, 'skills/shared/pixel.png'), PIXEL_PNG)
    writeFileEnsure(path.join(source, 'skills/shared/guide.md'), '# Installed reference')
    const prepared = await preparePluginPackage({ source: { kind: 'local', path: source }, stagingRoot: path.join(root, 'stage') })
    const installed = await harness.manager!.installPluginPackage(prepared.directory, { origin: prepared.origin, contentDigest: prepared.contentDigest, assertCurrent: () => {} })
    return {
      installed,
      source: { kind: 'skill', id: 'extension:fixture.document-resources:view', scope: 'system', installationId: installed.id } as AssetDocumentSource,
      packageRoot: path.join(harness.root, 'extensions/packages', installed.id),
    }
  }

  beforeEach(() => {
    root = path.join(ARTIFACT_ROOT, `asset-document-resources-${randomUUID()}`)
    harness.root = path.join(root, 'user-data')
    harness.profile = path.join(root, 'profile')
    harness.workspaces = []
    harness.stubInventoryPresentation = false
    harness.config = { workspaces: harness.workspaces, localSpace: { profileAssetRoot: harness.profile } }
    fs.mkdirSync(harness.profile, { recursive: true })
    fs.mkdirSync(harness.root, { recursive: true })
    harness.manager = new ExtensionManager(path.join(harness.root, 'extensions'))
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', harness.profile)
    openPath.mockReset().mockResolvedValue('')
    ports = { readInventory: readHostAssetInventory, manager: () => harness.manager!, openPath }
  })

  afterEach(async () => {
    harness.manager = undefined
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    if (path.dirname(root) !== ARTIFACT_ROOT) throw new Error('Unexpected test artifact path')
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('reads nested skill, direct Markdown skill, and file-backed prompt resources while blocking escapes and inline sources', async () => {
    const fixture = skill()
    writeFileEnsure(path.join(fixture.directory, 'images/pixel.png'), PIXEL_PNG)
    writeFileEnsure(path.join(fixture.directory, 'shared/guide.md'), '# Local reference')
    expect(await readAssetDocumentResource({ source: fixture.source, href: '../images/pixel.png' }, ports))
      .toEqual({ fileName: 'pixel.png', mimeType: 'image/png', previewContentBase64: PIXEL_PNG.toString('base64') })
    await openAssetDocumentLink({ source: fixture.source, href: '../shared/guide.md#section' }, ports)
    expect(openPath).toHaveBeenCalledWith(path.join(fixture.directory, 'shared/guide.md'))
    await expect(readAssetDocumentResource({ source: fixture.source, href: '../../../outside.png' }, ports)).rejects.toThrow('outside_root')

    // Direct Markdown skill file directory
    writeFileEnsure(path.join(harness.profile, 'skills/direct.md'), '---\nid: direct\nname: Direct source\n---\n![Image](images/pixel.png)')
    writeFileEnsure(path.join(harness.profile, 'skills/images/pixel.png'), PIXEL_PNG)
    expect((await readAssetDocumentResource({ source: { kind: 'skill', id: 'direct', scope: 'profile' }, href: 'images/pixel.png' }, ports)).previewContentBase64)
      .toBe(PIXEL_PNG.toString('base64'))

    // File-backed vs inline prompt modules
    const externalPrompt = promptAsset('external', '../shared/body.md')
    writeFileEnsure(path.join(harness.profile, 'prompt-modules/images/pixel.png'), PIXEL_PNG)
    expect((await readAssetDocumentResource({ source: externalPrompt.source, href: '../images/pixel.png' }, ports)).previewContentBase64)
      .toBe(PIXEL_PNG.toString('base64'))
    const inlinePrompt = promptAsset('inline', undefined, '# Inline text')
    await expect(readAssetDocumentResource({ source: inlinePrompt.source, href: '../images/pixel.png' }, ports)).rejects.toThrow('no_file_base')
  })

  it('decodes URLs once, detects extensionless signatures, supports large snapshots, and rejects invalid URLs or tampered sources', async () => {
    const fixture = skill()
    writeFileEnsure(path.join(fixture.directory, 'docs/图 #1.png'), PIXEL_PNG)
    writeFileEnsure(path.join(fixture.directory, 'docs/%2e%2e.png'), PIXEL_PNG)
    writeFileEnsure(path.join(fixture.directory, 'docs/pixel'), PIXEL_PNG)
    const largeAvif = Buffer.alloc(2 * 1024 * 1024 + 1, 42)
    writeFileEnsure(path.join(fixture.directory, 'docs/large.avif'), largeAvif)

    expect((await readAssetDocumentResource({ source: fixture.source, href: '%E5%9B%BE%20%231.png?size=2#view' }, ports)).fileName).toBe('图 #1.png')
    expect((await readAssetDocumentResource({ source: fixture.source, href: '%252e%252e.png' }, ports)).fileName).toBe('%2e%2e.png')
    expect((await readAssetDocumentResource({ source: fixture.source, href: 'pixel' }, ports)).mimeType).toBe('image/png')
    const largeRes = await readAssetDocumentResource({ source: fixture.source, href: 'large.avif' }, ports)
    expect(largeRes.mimeType).toBe('image/avif')
    expect(Buffer.from(largeRes.previewContentBase64, 'base64')).toEqual(largeAvif)

    for (const href of [
      '/absolute.png', '//server/share.png', 'C:/private.png', 'file:///private.png',
      '%2Fprivate.png', '%5C%5Cserver%5Cshare.png', 'image.png:stream', 'image%3Apng',
      '..\\private.png', 'image%00.png', 'https://example.com/pixel.png', '%E0%A4%A',
    ]) {
      await expect(readAssetDocumentResource({ source: fixture.source, href }, ports)).rejects.toThrow('href_invalid')
    }
    expect(openPath).not.toHaveBeenCalled()

    await expect(readAssetDocumentResource({ source: { ...fixture.source, absolutePath: path.join(root, 'outside') }, href: 'pixel.png' }, ports)).rejects.toThrow('source_invalid')
    await expect(readAssetDocumentResource({ source: { ...fixture.source, id: 'missing' }, href: 'pixel.png' }, ports)).rejects.toThrow('source_not_found')
  })

  it('rejects directory symlinks, allows hardlinks, avoids buffering binaries on open, and enforces registered workspace leases', async () => {
    const fixture = skill()
    const outside = path.join(root, 'outside')
    writeFileEnsure(path.join(outside, 'pixel.png'), PIXEL_PNG)
    fs.symlinkSync(outside, path.join(fixture.directory, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(readAssetDocumentResource({ source: fixture.source, href: '../redirect/pixel.png' }, ports)).rejects.toThrow(/redirect|link|outside/u)
    fs.linkSync(path.join(outside, 'pixel.png'), path.join(fixture.directory, 'docs/linked.png'))
    expect((await readAssetDocumentResource({ source: fixture.source, href: 'linked.png' }, ports)).previewContentBase64).toBe(PIXEL_PNG.toString('base64'))

    // Opening a binary file checks descriptor identity without reading it into a Buffer
    const target = path.join(fixture.directory, 'docs/large.bin')
    writeFileEnsure(target, Buffer.alloc(2748))
    const originalRead = fs.readFileSync
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (typeof args[0] === 'number' && fs.fstatSync(args[0]).size === 2748) throw new Error('The open operation read the binary target into a Buffer')
      return Reflect.apply(originalRead, fs, args)
    }) as typeof fs.readFileSync)
    await openAssetDocumentLink({ source: fixture.source, href: 'large.bin' }, ports)
    readSpy.mockRestore()
    expect(openPath).toHaveBeenCalledWith(target)

    // Registered workspace lease
    const workspace = path.join(root, 'workspace')
    harness.workspaces = [{ id: 'workspace', name: 'Workspace', path: workspace, branch: 'main' }]
    harness.config = { workspaces: harness.workspaces, localSpace: { profileAssetRoot: harness.profile } }
    const wsFixture = skill('workspace-skill', 'docs/SKILL.md', 'workspace', path.join(workspace, '.hongbaoshu'))
    writeFileEnsure(path.join(wsFixture.directory, 'docs/pixel.png'), PIXEL_PNG)
    fs.linkSync(path.join(wsFixture.directory, 'docs/pixel.png'), path.join(wsFixture.directory, 'docs/linked.png'))
    expect((await readAssetDocumentResource({ source: wsFixture.source, href: 'linked.png' }, ports)).previewContentBase64).toBe(PIXEL_PNG.toString('base64'))
    await expect(readAssetDocumentResource({ source: { ...wsFixture.source, workspacePath: path.join(root, 'unregistered') }, href: 'pixel.png' }, ports)).rejects.toThrow('source_not_found')
    await openAssetDocumentLink({ source: wsFixture.source, href: 'pixel.png' }, ports)
    expect(openPath).toHaveBeenCalledWith(path.join(wsFixture.directory, 'docs/pixel.png'))
  })

  it.each([
    { scope: 'profile', field: 'id' },
    { scope: 'profile', field: 'entry' },
    { scope: 'workspace', field: 'id' },
    { scope: 'workspace', field: 'entry' },
  ] as const)('rejects a $scope manifest whose $field changes after fresh inventory selection', async ({ scope, field }) => {
    const workspace = path.join(root, 'workspace')
    harness.workspaces = [{ id: 'workspace', name: 'Workspace', path: workspace, branch: 'main' }]
    harness.config = { workspaces: harness.workspaces, localSpace: { profileAssetRoot: harness.profile } }
    const fixture = skill('source-race', 'docs/SKILL.md', scope, scope === 'workspace' ? path.join(workspace, '.hongbaoshu') : harness.profile)
    writeFileEnsure(path.join(fixture.directory, 'docs/pixel.png'), PIXEL_PNG)
    ports.readInventory = async (input) => {
      const selected = await readHostAssetInventory(input)
      writeFileEnsure(path.join(fixture.directory, 'skill.json'), JSON.stringify({ ...fixture.asset, [field]: field === 'id' ? 'another-source' : 'replacement/SKILL.md' }))
      return selected
    }
    await expect(readAssetDocumentResource({ source: fixture.source, href: 'pixel.png' }, ports)).rejects.toThrow('source_changed')
  })

  it('enforces copied-source races, long origin chains, cycle detection, and disabled/uninstalled/symlinked plugin boundaries', async () => {
    const original = skill('source-original')
    const copy = skill('source-copy')
    writeFileEnsure(path.join(original.directory, 'docs/pixel.png'), PIXEL_PNG)
    const manifest = path.join(copy.directory, 'skill.json')
    const copiedAsset = { ...copy.asset, metadata: { documentResourceSource: original.source } }
    const sourceBody = fs.readFileSync(path.join(copy.directory, 'docs/SKILL.md'), 'utf8')
    writeFileEnsure(manifest, JSON.stringify(copiedAsset))
    expect((await readAssetDocumentResource({ source: copy.source, href: 'pixel.png' }, ports)).previewContentBase64).toBe(PIXEL_PNG.toString('base64'))
    expect(fs.readFileSync(path.join(copy.directory, 'docs/SKILL.md'), 'utf8')).toBe(sourceBody)

    ports.readInventory = async (input) => {
      const selected = await readHostAssetInventory(input)
      fs.unlinkSync(manifest)
      return selected
    }
    await expect(readAssetDocumentResource({ source: copy.source, href: 'pixel.png' }, ports)).rejects.toThrow()
    expect(openPath).not.toHaveBeenCalled()
    writeFileEnsure(manifest, JSON.stringify(copiedAsset))
    ports.readInventory = readHostAssetInventory
    openPath.mockImplementationOnce(async () => { fs.unlinkSync(manifest); return '' })
    await expect(openAssetDocumentLink({ source: copy.source, href: 'pixel.png' }, ports)).rejects.toThrow()

    // Long origin chain and cycle detection
    const chainOrigin = skill('origin')
    writeFileEnsure(path.join(chainOrigin.directory, 'docs/pixel.png'), PIXEL_PNG)
    let chainSource = chainOrigin.source
    for (let index = 0; index < 36; index += 1) chainSource = promptAsset(`copy-${index}`, undefined, '![Image](pixel.png)', chainSource).source
    expect((await readAssetDocumentResource({ source: chainSource, href: 'pixel.png' }, ports)).previewContentBase64).toBe(PIXEL_PNG.toString('base64'))
    writeFileEnsure(path.join(chainOrigin.directory, 'skill.json'), JSON.stringify({ ...chainOrigin.asset, metadata: { documentResourceSource: chainSource } }))
    await expect(readAssetDocumentResource({ source: chainSource, href: 'pixel.png' }, ports)).rejects.toThrow('source_cycle')

    // Plugin package resources: disabled access, unrelated files tolerated, symlink escape & uninstall blocked
    const plugin = await installPluginFixture()
    await harness.manager!.setEnabled(plugin.installed.id, false)
    fs.writeFileSync(path.join(plugin.packageRoot, 'unrelated-note.txt'), 'local cache note')
    expect((await readAssetDocumentResource({ source: plugin.source, href: '../shared/pixel.png' }, ports)).previewContentBase64).toBe(PIXEL_PNG.toString('base64'))
    await openAssetDocumentLink({ source: plugin.source, href: '../shared/guide.md' }, ports)
    expect(openPath).toHaveBeenCalledWith(path.join(plugin.packageRoot, 'skills/shared/guide.md'))
    await expect(readAssetDocumentResource({ source: { ...plugin.source, installationId: 'missing-installation' }, href: '../shared/pixel.png' }, ports)).rejects.toThrow('source_not_found')
    await expect(readAssetDocumentResource({ source: plugin.source, href: '../../../../outside.png' }, ports)).rejects.toThrow()
    const outside = path.join(root, 'outside-plugin-escape')
    writeFileEnsure(path.join(outside, 'secret.png'), PIXEL_PNG)
    fs.symlinkSync(outside, path.join(plugin.packageRoot, 'skills/escape'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(readAssetDocumentResource({ source: plugin.source, href: '../escape/secret.png' }, ports)).rejects.toThrow()
    await expect(openAssetDocumentLink({ source: plugin.source, href: '../escape/secret.png' }, ports)).rejects.toThrow()
    await harness.manager!.uninstall(plugin.installed.id)
    await expect(readAssetDocumentResource({ source: plugin.source, href: '../shared/pixel.png' }, ports)).rejects.toThrow('source_not_found')
  })
})

describe('Host prompt module source authority and presentation store', () => {
  const instructions = '  Exact user instruction\r\n\tSecond line  '
  let artifacts = ''
  const sessions: string[] = []

  const syncConfig = () => {
    harness.config = {
      workspaces: harness.workspaces,
      localSpace: { profileAssetRoot: harness.profile },
      userProfile: { schemaVersion: 1, name: 'Tester', occupation: '', replyLanguage: '', instructions },
    }
  }

  beforeEach(() => {
    artifacts = path.join(ARTIFACT_ROOT, `prompt-source-${randomUUID()}`)
    harness.root = path.join(artifacts, 'user-data')
    harness.profile = path.join(artifacts, 'profile-assets')
    harness.workspaces = []
    harness.manager = undefined
    harness.stubInventoryPresentation = false
    fs.mkdirSync(harness.profile, { recursive: true })
    fs.mkdirSync(harness.root, { recursive: true })
    syncConfig()
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', harness.profile)
  })

  afterEach(async () => {
    for (const id of sessions.splice(0)) clearMainHbsSessionWorkspaceRootSelection(id)
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    if (path.dirname(artifacts) === ARTIFACT_ROOT) {
      await fs.promises.rm(artifacts, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  it('reads disabled inline originals, virtual user modules, and large paged files with revision checks', () => {
    const original = ' \tOriginal\r\n  End  '
    const { manifestPath } = writePromptModuleFixture(harness.profile, 'identity-core', { enabled: false, inlineContent: original })
    const bytes = fs.readFileSync(manifestPath)
    expect(readPromptModuleSource({ id: 'identity-core', scope: 'profile', workspacePath: path.join(artifacts, 'not-registered') }))
      .toMatchObject({ content: original, sourceKind: 'inline', scope: 'profile', totalLength: original.length, nextOffset: null })
    expect(readPromptModuleSource({ id: 'identity-core', scope: 'builtin' }).content).not.toBe(original)
    expect(readPromptModuleSource({ id: USER_PROFILE_MODULE_ID, scope: 'profile' })).toMatchObject({ sourceKind: 'user-profile', manifestPath: 'config://user-profile' })
    expect(readPromptModuleSource({ id: USER_PROFILE_MODULE_ID, scope: 'profile' }).content).toContain(instructions)
    expect(fs.readFileSync(manifestPath)).toEqual(bytes)
    expect(readRuntimePromptModules({ ids: ['identity-core'] })).toEqual([])

    const longOriginal = '\uFEFF  Start\r\n' + '文🙂\t'.repeat(40000) + '\r\n  END  '
    const longMod = writePromptModuleFixture(harness.profile, 'long-file', {}, { name: 'body.md', content: longOriginal })
    const manifestBytes = fs.readFileSync(longMod.manifestPath)
    const first = readPromptModuleSource({ id: 'long-file', scope: 'profile' })
    expect(first.nextOffset).not.toBeNull()
    expect(first.content.length).toBeLessThanOrEqual(65536)
    let content = first.content
    let next = first.nextOffset
    while (next !== null) {
      const page = readPromptModuleSource({ id: 'long-file', scope: 'profile', offset: next, expectedRevision: first.revision })
      content += page.content
      next = page.nextOffset
    }
    expect(content).toBe(longOriginal)
    fs.writeFileSync(path.join(longMod.dir, 'body.md'), longOriginal.replace('Start', 'Alter'))
    expect(() => readPromptModuleSource({ id: 'long-file', scope: 'profile', offset: first.nextOffset!, expectedRevision: first.revision })).toThrow('prompt_module_source_changed')
    expect(fs.readFileSync(longMod.manifestPath)).toEqual(manifestBytes)
    expect(() => readPromptModuleSource({ id: 'long-file', offset: 1 })).toThrow('prompt_module_source_request_invalid')
  })

  it('enforces workspace/worktree scope boundaries, rejects outside refs/junctions, and handles overrides and broken manifests', () => {
    const workspace = path.join(artifacts, 'workspace')
    const outside = path.join(artifacts, 'outside')
    harness.workspaces = [{ id: 'workspace', name: 'Workspace', path: workspace, branch: 'main' }]
    syncConfig()
    writePromptModuleFixture(path.join(workspace, '.hongbaoshu'), 'checked', {}, { name: 'body.md', content: '  Workspace\r\nOriginal  ' })
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'private.md'), 'OUTSIDE')
    const { dir } = writePromptModuleFixture(path.join(workspace, '.hongbaoshu'), 'outside', { contentRef: path.join(outside, 'private.md'), inlineContent: undefined })
    expect(readPromptModuleSource({ id: 'checked', scope: 'workspace', workspacePath: workspace, sessionId: 'session' }).content).toBe('  Workspace\r\nOriginal  ')
    expect(() => readPromptModuleSource({ id: 'outside', scope: 'workspace', workspacePath: workspace })).toThrow('asset_workspace_scan_path_outside_root')
    expect(readRuntimePromptModules({ ids: ['outside'], workspacePath: workspace })[0]).toMatchObject({ id: 'outside', readError: expect.any(String) })
    expect(readRuntimePromptModules({ ids: ['outside'], workspacePath: workspace })[0]).not.toHaveProperty('content')
    fs.symlinkSync(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    writePromptModuleFixture(path.join(workspace, '.hongbaoshu'), 'outside', { contentRef: 'linked/private.md', inlineContent: undefined })
    expect(() => readPromptModuleSource({ id: 'outside', scope: 'workspace', workspacePath: workspace })).toThrow()
    expect(() => readPromptModuleSource({ id: 'checked', scope: 'workspace', workspacePath: path.join(artifacts, 'unregistered') })).toThrow()

    // Profile outside ref & arbitrary Renderer path
    const outsideFile = path.join(artifacts, 'private.md')
    fs.writeFileSync(outsideFile, 'PRIVATE')
    writePromptModuleFixture(harness.profile, 'escape', { contentRef: outsideFile, inlineContent: undefined })
    expect(() => readPromptModuleSource({ id: 'escape', scope: 'profile' })).toThrow('prompt_module_source_file_outside_root')
    expect(() => readPromptModuleSource({ id: 'escape', path: outsideFile })).toThrow('prompt_module_source_request_invalid')

    // Session-bound private worktree
    const privateWt = path.join(artifacts, 'private-worktree')
    const sessionId = `session-${randomUUID()}`
    writePromptModuleFixture(path.join(privateWt, '.hongbaoshu'), 'private-module', {}, { name: 'body.md', content: 'PRIVATE ORIGINAL' })
    sessions.push(sessionId)
    expect(bindMainProvisionedSessionWorktree({ sessionId, workspace: { id: 'worktree', path: privateWt, kind: 'worktree', sessionId } })).toBeDefined()
    expect(readPromptModuleSource({ id: 'private-module', scope: 'workspace', workspacePath: privateWt, sessionId }).content).toBe('PRIVATE ORIGINAL')
    expect(() => readPromptModuleSource({ id: 'private-module', scope: 'workspace', workspacePath: privateWt, sessionId: 'wrong' })).toThrow()
    clearMainHbsSessionWorkspaceRootSelection(sessionId)
    expect(() => readPromptModuleSource({ id: 'private-module', scope: 'workspace', workspacePath: privateWt, sessionId })).toThrow()

    // Large workspace override + broken same-ID vs unrelated malformed manifest isolation
    writePromptModuleFixture(harness.profile, 'overridden', { inlineContent: 'PROFILE' })
    const bigOverride = 'WORKSPACE'.repeat(40000)
    writePromptModuleFixture(path.join(workspace, '.hongbaoshu'), 'overridden', { inlineContent: bigOverride })
    const first = readPromptModuleSource({ id: 'overridden', workspacePath: workspace })
    expect(first.scope).toBe('workspace')
    let text = first.content
    let offset = first.nextOffset
    while (offset !== null) {
      const page = readPromptModuleSource({ id: 'overridden', workspacePath: workspace, offset, expectedRevision: first.revision })
      text += page.content
      offset = page.nextOffset
    }
    expect(text).toBe(bigOverride)
    expect(readPromptModuleSource({ id: 'overridden', scope: 'profile', workspacePath: workspace }).content).toBe('PROFILE')

    writePromptModuleFixture(harness.profile, 'selected', { inlineContent: 'LOWER_PRIORITY' })
    const brokenUnrelated = writePromptModuleFixture(path.join(workspace, '.hongbaoshu'), 'unrelated', { inlineContent: 'WORKSPACE' })
    fs.writeFileSync(brokenUnrelated.manifestPath, '{broken manifest')
    expect(readPromptModuleSource({ id: 'selected', workspacePath: workspace }).content).toBe('LOWER_PRIORITY')
    expect(readPromptModuleSource({ id: 'identity-core', workspacePath: workspace }).scope).toBe('builtin')

    const brokenSame = writePromptModuleFixture(path.join(workspace, '.hongbaoshu'), 'selected', { inlineContent: 'WORKSPACE' })
    fs.writeFileSync(brokenSame.manifestPath, '{broken manifest')
    expect(() => readPromptModuleSource({ id: 'selected', workspacePath: workspace })).toThrow('prompt_module_source_unavailable')
    expect(readPromptModuleSource({ id: 'selected', scope: 'profile', workspacePath: workspace }).content).toBe('LOWER_PRIORITY')
  })

  it('manages prompt-module presentation tags, preserves unknown fields, and filters legacy/retired official entries', async () => {
    const filename = path.join(harness.root, 'prompt-module-presentation.json')
    expect(await readPromptModulePresentationState()).toEqual(defaultPromptModulePresentationState())
    await expect(fs.promises.stat(filename)).rejects.toMatchObject({ code: 'ENOENT' })

    await fs.promises.writeFile(filename, JSON.stringify({
      schemaVersion: 1,
      futureRoot: { keep: true },
      tags: [{ id: 'tag-existing', name: '编码', futureTag: 42 }],
      moduleOverrides: { 'identity-core': { tags: ['tag-existing'], futureOverride: 'yes' } },
    }, null, 2))

    const created = await mutatePromptModulePresentationState({ action: 'create-tag', name: '审查' })
    const reviewTag = created.tags.find((tag) => tag.name === '审查')!
    const deduped = await mutatePromptModulePresentationState({ action: 'create-tag', name: '审查' })
    expect(deduped.tags.filter((tag) => !tag.deleted && tag.name === '审查')).toHaveLength(1)

    await mutatePromptModulePresentationState({ action: 'set-module-tags', moduleId: 'identity-core', tags: ['tag-existing', reviewTag.id] })
    const makeEntry = (id: string, overrides: Partial<PromptModuleAsset> = {}): AssetInventoryEntry<PromptModuleAsset> => ({
      scope: 'profile', kind: 'prompt-module', manifestPath: `F:/profile/prompt-modules/${id}/module.json`,
      asset: { id, kind: 'prompt-module', schemaVersion: 1, version: '1.0.0', name: id, source: 'official', scope: 'global', enabled: true, inlineContent: 'content', ...overrides },
    })
    const v3Entry = makeEntry('builtin-default-v3-identity-core-1234', { metadata: { builtinDefaultModuleId: 'identity-core', agentDefaultsVersion: 3 } })
    expect(resolvePromptModuleTagIds(v3Entry, await readPromptModulePresentationState())).toEqual(['tag-existing', reviewTag.id])

    await mutatePromptModulePresentationState({ action: 'rename-tag', tagId: reviewTag.id, name: '代码审查' })
    await mutatePromptModulePresentationState({ action: 'delete-tag', tagId: 'tag-existing' })
    const afterDelete = await readPromptModulePresentationState()
    expect(resolvePromptModuleTagIds(v3Entry, afterDelete)).toEqual([reviewTag.id])
    expect(afterDelete.tags.find((tag) => tag.id === reviewTag.id)?.name).toBe('代码审查')

    await mutatePromptModulePresentationState({ action: 'set-module-tags', moduleId: 'identity-core', tags: [] })
    const rawSaved = JSON.parse(await fs.promises.readFile(filename, 'utf8')) as Record<string, unknown>
    expect(rawSaved.futureRoot).toEqual({ keep: true })
    expect((rawSaved.moduleOverrides as Record<string, unknown>)['identity-core']).toEqual({ futureOverride: 'yes' })

    // Deduplicates unreferenced legacy materialized official modules and hides retired long-document-grounding
    const v0Id = makeEntry('identity-core', { name: '基础协作身份' })
    const v1Id = makeEntry('builtin-default-v1-identity-core-aaaa', { name: '基础协作身份', metadata: { builtinDefaultModuleId: 'identity-core', agentDefaultsVersion: 1 } })
    const v3Id = makeEntry('builtin-default-v3-identity-core-bbbb', { name: '基础协作身份', metadata: { builtinDefaultModuleId: 'identity-core', agentDefaultsVersion: 3 } })
    const v1Rev = makeEntry('builtin-default-v1-review-style-cccc', { name: '审查工作方式', metadata: { builtinDefaultModuleId: 'review-style', agentDefaultsVersion: 1 } })
    const v3Rev = makeEntry('builtin-default-v3-review-style-dddd', { name: '审查工作方式', metadata: { builtinDefaultModuleId: 'review-style', agentDefaultsVersion: 3 } })
    const retired = makeEntry('long-document-grounding', { name: '长文档依据' })
    const userCopy = makeEntry('prompt-copy1234', { name: '长文档依据 副本', source: 'local' })
    const profiles = normalizeAgentProfiles([{
      id: 'master', name: '基础协作', kind: 'coordinator', model: 'gpt-5', systemPrompt: '',
      promptModuleRefs: [{ kind: 'prompt-module', id: v1Id.asset.id }],
    }])
    const visibleIds = filterVisiblePromptModuleLibraryEntries([v0Id, v1Id, v3Id, v1Rev, v3Rev, retired, userCopy], profiles).map((item) => item.asset.id)
    expect(visibleIds).toEqual(expect.arrayContaining([v1Id.asset.id, v3Rev.asset.id, userCopy.asset.id]))
    expect(visibleIds).not.toContain(v0Id.asset.id)
    expect(visibleIds).not.toContain(v3Id.asset.id)
    expect(visibleIds).not.toContain(v1Rev.asset.id)
    expect(visibleIds).not.toContain(retired.asset.id)
  })
})

describe('off-main-thread indexed prompt module resolution', () => {
  let artifactsDir = ''

  function configureProfile(selectedIds: readonly string[]) {
    const profiles = normalizeAgentProfiles([{
      id: 'perf-agent', name: 'Perf Agent', kind: 'implementer', active: true, defaultForChat: true,
      tools: {}, systemPrompt: 'Base prompt.',
      promptModuleRefs: selectedIds.map((id) => ({ kind: 'prompt-module' as const, id })),
    }])
    harness.config = {
      activeMode: 'api',
      providers: {},
      workspaces: harness.workspaces,
      localSpace: { profileAssetRoot: harness.profile },
      agentProfiles: profiles,
    }
  }

  beforeEach(() => {
    artifactsDir = path.join(ARTIFACT_ROOT, `selected-prompt-modules-${randomUUID()}`)
    harness.root = path.join(artifactsDir, 'user-data')
    harness.profile = path.join(artifactsDir, 'profile-assets')
    harness.workspaces = []
    harness.manager = undefined
    harness.stubInventoryPresentation = true
    fs.mkdirSync(harness.root, { recursive: true })
    fs.mkdirSync(harness.profile, { recursive: true })
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', harness.profile)
    getExtensionManager()
    clearSessionRuntimeAssetInventoryCacheForTest()
    resetPromptModuleReadDiagnosticsForTest()
  })

  afterEach(async () => {
    harness.stubInventoryPresentation = false
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    clearSessionRuntimeAssetInventoryCacheForTest()
    await disposePromptModuleWorkerForTest()
    if (artifactsDir && path.dirname(artifactsDir) === ARTIFACT_ROOT) {
      await fs.promises.rm(artifactsDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  it('hashes BOM manifests identically to sync scans and isolates restricted inventory roots', async () => {
    const item = writePromptModuleFixture(harness.profile, 'bom')
    fs.writeFileSync(item.manifestPath, '\uFEFF' + JSON.stringify(item.asset))
    const sync = scanFileAssets({ profileRoot: harness.profile }, { scopes: ['profile'], kinds: ['prompt-module'] })
    const background = await scanProfilePromptModulesInBackground({ profileRoot: harness.profile })
    expect(sync.errors).toEqual([])
    expect(background).toEqual(sync)

    fs.rmSync(item.dir, { recursive: true, force: true })
    resetPromptModuleReadDiagnosticsForTest()
    const allowed = writePromptModuleFixture(harness.profile, 'inside')
    const outside = writePromptModuleFixture(harness.profile, 'outside')
    fs.writeFileSync(outside.manifestPath, 'invalid JSON')
    const scan = await scanProfilePromptModulesInBackground({ profileRoot: harness.profile, canonicalReadRoot: allowed.dir })
    expect(scan.assets.map((row) => row.asset.id)).toEqual(['inside'])
    expect(scan.errors).toEqual([expect.objectContaining({ manifestPath: outside.manifestPath, message: expect.stringContaining('outside the restricted inventory root') })])
    fs.writeFileSync(outside.manifestPath, JSON.stringify(outside.asset))
    const result = await readSelectedPromptModulesInBackground({ profileRoot: harness.profile, ids: ['outside'] })
    expect(result.entries.map((row) => row.asset.id)).toEqual(['outside'])
    expect(result.errors).toEqual([])
    expect(getPromptModuleReadDiagnosticsForTest().workerFullScanCount).toBe(2)
  })

  it.each(['sync', 'background'])('reconciles in-place ID changes at an unrelated filename for %s lookups', async (mode) => {
    const a = writePromptModuleFixture(harness.profile, 'named-by-folder', { id: 'old-id' })
    // The replacement ID has the same byte length and may be written in the same clock tick.
    fs.utimesSync(a.manifestPath, 1, 1)
    writePromptModuleFixture(harness.profile, 'existing')
    const select = (id: string) => {
      const input = { profileRoot: harness.profile, ids: [id] }
      return mode === 'sync' ? readSelectedPromptModules(input) : readSelectedPromptModulesInBackground(input)
    }
    expect((await select('old-id')).entries).toHaveLength(1)
    fs.writeFileSync(a.manifestPath, JSON.stringify({ ...a.asset, id: 'new-id' }))
    expect((await select('new-id')).entries).toHaveLength(1)
    expect((await select('old-id')).entries).toHaveLength(0)
    fs.writeFileSync(a.manifestPath, JSON.stringify({ ...a.asset, id: 'existing' }))
    expect((await select('existing')).entries).toHaveLength(2)
    const b = writePromptModuleFixture(harness.profile, 'other')
    expect((await select('other')).entries).toHaveLength(1)
    fs.writeFileSync(b.manifestPath, JSON.stringify({ ...b.asset, id: 'existing' }))
    expect((await select('existing')).entries).toHaveLength(3)
    expect((await select('constructor')).entries).toHaveLength(0)
  })

  it('resolves 5 selected modules from a 1,248-module personal library off the main thread and reuses the index on consecutive sends', async () => {
    const totalModules = 1248
    const selectedIds = ['mod-0003', 'mod-0211', 'mod-0604', 'mod-0999', 'mod-1247']
    const fileBackedId = 'mod-0604'

    for (let index = 0; index < totalModules; index += 1) {
      const id = `mod-${String(index).padStart(4, '0')}`
      if (id === fileBackedId) {
        writePromptModuleFixture(harness.profile, id, {}, { name: 'body.md', content: 'FILE_BODY_INITIAL_0604' })
      } else {
        writePromptModuleFixture(harness.profile, id)
      }
    }
    configureProfile(selectedIds)

    let lastTick = performance.now()
    let maxHeartbeatGapMs = 0
    const timer = setInterval(() => {
      const now = performance.now()
      maxHeartbeatGapMs = Math.max(maxHeartbeatGapMs, now - lastTick)
      lastTick = now
    }, 10)
    let coldAssembly: Awaited<ReturnType<typeof resolveSessionRuntimeAssemblyForDispatch>>
    try {
      coldAssembly = await resolveSessionRuntimeAssemblyForDispatch('session-cold-1248')
    } finally {
      clearInterval(timer)
    }

    for (const marker of ['BODY_FOR_mod-0003', 'BODY_FOR_mod-0211', 'FILE_BODY_INITIAL_0604', 'BODY_FOR_mod-0999', 'BODY_FOR_mod-1247']) {
      expect(coldAssembly?.systemPromptAppend).toContain(marker)
    }
    const coldDiag = getPromptModuleReadDiagnosticsForTest()
    expect(coldDiag.mainThreadProfileManifestOpens).toBe(0)
    expect(coldDiag.workerFullScanCount).toBe(1)
    expect(coldDiag.lastWorkerOpenedManifests).toBe(selectedIds.length)
    expect(maxHeartbeatGapMs).toBeLessThan(1500)

    const hotAssembly = await resolveSessionRuntimeAssemblyForDispatch('session-cold-1248')
    expect(hotAssembly?.systemPromptAppend).toBe(coldAssembly?.systemPromptAppend)
    const hotDiag = getPromptModuleReadDiagnosticsForTest()
    expect(hotDiag.mainThreadProfileManifestOpens).toBe(0)
    expect(hotDiag.workerFullScanCount).toBe(1)
    expect(hotDiag.lastWorkerOpenedManifests).toBe(selectedIds.length)
    expect(hotDiag.workerIndexedReadCount).toBeGreaterThanOrEqual(2)

    const sourcePage = await readPromptModuleSourceAsync({ id: fileBackedId, scope: 'profile' })
    expect(sourcePage.content).toBe('FILE_BODY_INITIAL_0604')
    expect(getPromptModuleReadDiagnosticsForTest().mainThreadProfileManifestOpens).toBe(0)
    expect(getPromptModuleReadDiagnosticsForTest().lastWorkerOpenedManifests).toBe(1)

    clearSessionRuntimeAssetInventoryCacheForTest()
    invalidateProfilePromptModuleIndex(harness.profile)
    const controller = new AbortController()
    const abortable = resolveSessionRuntimeAssemblyForDispatch('session-abort-1248', { signal: controller.signal })
    controller.abort()
    await expect(abortable).resolves.toBeUndefined()
  }, 30_000)

  it('handles in-place external edits, renames, broken manifests, workspace overrides, and /skill refreshes', async () => {
    const selectedIds = ['mod-alpha', 'mod-beta', 'mod-gamma']
    const alpha = writePromptModuleFixture(harness.profile, 'mod-alpha', { inlineContent: 'ALPHA_V1' })
    const beta = writePromptModuleFixture(harness.profile, 'mod-beta', {}, { name: 'body.md', content: 'BETA_FILE_V1' })
    writePromptModuleFixture(harness.profile, 'mod-gamma', { inlineContent: 'GAMMA_V1' })
    for (let i = 0; i < 40; i += 1) writePromptModuleFixture(harness.profile, `extra-${i}`)
    configureProfile(selectedIds)

    const initial = await resolveSessionRuntimeAssemblyForDispatch('session-updates')
    expect(initial?.systemPromptAppend).toContain('ALPHA_V1')
    expect(initial?.systemPromptAppend).toContain('BETA_FILE_V1')
    expect(initial?.systemPromptAppend).toContain('GAMMA_V1')
    const initialScans = getPromptModuleReadDiagnosticsForTest().workerFullScanCount
    expect(initialScans).toBe(1)

    fs.writeFileSync(alpha.manifestPath, JSON.stringify({ ...alpha.asset, inlineContent: 'ALPHA_V2_EDITED' }))
    fs.writeFileSync(path.join(beta.dir, 'body.md'), 'BETA_FILE_V2_EDITED')
    const afterEdit = await resolveSessionRuntimeAssemblyForDispatch('session-updates')
    expect(afterEdit?.systemPromptAppend).toContain('ALPHA_V2_EDITED')
    expect(afterEdit?.systemPromptAppend).toContain('BETA_FILE_V2_EDITED')
    expect(afterEdit?.systemPromptAppend).not.toContain('ALPHA_V1')
    expect(getPromptModuleReadDiagnosticsForTest().workerFullScanCount).toBe(initialScans)
    expect(getPromptModuleReadDiagnosticsForTest().lastWorkerOpenedManifests).toBe(3)

    fs.unlinkSync(alpha.manifestPath)
    const renamedPath = path.join(harness.profile, 'prompt-modules', 'renamed-alpha.json')
    fs.writeFileSync(renamedPath, JSON.stringify({ ...alpha.asset, inlineContent: 'ALPHA_V3_RENAMED' }))
    expect((await resolveSessionRuntimeAssemblyForDispatch('session-updates'))?.systemPromptAppend).toContain('ALPHA_V3_RENAMED')
    expect(getPromptModuleReadDiagnosticsForTest().workerFullScanCount).toBe(initialScans + 1)

    expect((await resolveSessionRuntimeAssemblyForDispatch('session-updates'))?.systemPromptAppend).toContain('ALPHA_V3_RENAMED')
    expect(getPromptModuleReadDiagnosticsForTest().lastWorkerOpenedManifests).toBe(3)

    await refreshSessionRuntimeAssetInventory(null, 'session-updates')
    expect((await resolveSessionRuntimeAssemblyForDispatch('session-updates'))?.systemPromptAppend).toContain('ALPHA_V3_RENAMED')
    expect(getPromptModuleReadDiagnosticsForTest().mainThreadProfileManifestOpens).toBe(0)

    const workspacePath = path.join(artifactsDir, 'workspace')
    fs.mkdirSync(workspacePath, { recursive: true })
    harness.workspaces = [{ id: 'ws-1', name: 'WS', path: workspacePath, branch: 'main' }]
    configureProfile(selectedIds)
    const wsAlpha = writePromptModuleFixture(path.join(workspacePath, '.hongbaoshu'), 'mod-alpha', { scope: 'workspace', inlineContent: 'WORKSPACE_ALPHA_OVERRIDE' })
    const withWorkspace = await resolveSessionRuntimeAssemblyForDispatch('session-updates', { workspacePath })
    expect(withWorkspace?.systemPromptAppend).toContain('WORKSPACE_ALPHA_OVERRIDE')
    expect(withWorkspace?.systemPromptAppend).not.toContain('ALPHA_V3_RENAMED')

    fs.writeFileSync(wsAlpha.manifestPath, '{broken workspace manifest')
    const brokenWs = await resolveSessionRuntimeAssemblyForDispatch('session-updates', { workspacePath })
    expect(brokenWs?.promptAssemblySnapshot?.promptModuleReadErrors).toContainEqual(expect.objectContaining({ id: 'mod-alpha' }))
    expect(brokenWs?.systemPromptAppend).not.toContain('ALPHA_V3_RENAMED')

    fs.unlinkSync(wsAlpha.manifestPath)
    fs.writeFileSync(renamedPath, '{broken profile manifest')
    const brokenProfile = await resolveSessionRuntimeAssemblyForDispatch('session-updates')
    expect(brokenProfile?.promptAssemblySnapshot?.promptModuleReadErrors).toContainEqual(expect.objectContaining({ id: 'mod-alpha' }))
    expect(getPromptModuleReadDiagnosticsForTest().mainThreadProfileManifestOpens).toBe(0)
  })
})

describe('MCP credential classification, persistence, and process binding', () => {
  const legacyAsset: McpServerAsset = {
    id: 'legacy-mcp', kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Legacy MCP',
    source: 'local', scope: 'workspace', enabled: true, transport: 'stdio',
    env: { ACCESS_TOKEN: 'original-private-token', NODE_ENV: 'production', UNCLASSIFIED: 'keep-this-value' },
    metadata: { futureField: { retained: true } },
  }
  let testRoot = ''
  let secretPath = ''

  beforeEach(() => {
    fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
    testRoot = fs.mkdtempSync(path.join(ARTIFACT_ROOT, 'mcp-credentials-'))
    secretPath = path.join(testRoot, 'auth.json')
    ownerOnlySecretStoreTestHooks.setSecretStorePath(secretPath)
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(() => {})
  })

  afterEach(() => {
    ownerOnlySecretStoreTestHooks.setSecretStorePath()
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener()
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test-dev' })
    fs.rmSync(testRoot, { recursive: true, force: true })
  })

  it('projects legacy names without exposing values, classifies explicitly, rolls back uncommitted writes, and refuses conflicts', () => {
    const visible = projectMcpAssetForRenderer(legacyAsset)
    expect(visible).not.toHaveProperty('env')
    expect(JSON.stringify(visible)).not.toContain('original-private-token')
    expect(visible.legacyEnvKeys).toEqual(['ACCESS_TOKEN', 'NODE_ENV', 'UNCLASSIFIED'])

    const renamed = prepareMcpAssetCredentialWrite({ ...visible, name: 'Renamed' }, legacyAsset, {})
    expect(renamed.asset.env).toEqual(legacyAsset.env)
    expect(renamed.asset.metadata).toEqual(legacyAsset.metadata)
    expect(renamed.asset).not.toHaveProperty('legacyEnvKeys')

    updateOwnerOnlySecretStoreDocument((current) => ({ ...current, futureOwnerField: { keep: true } }))
    const prepared = prepareMcpAssetCredentialWrite(visible, legacyAsset, {
      ACCESS_TOKEN: { kind: 'credential' },
      NODE_ENV: { kind: 'plain' },
    })
    expect(listMcpCredentials()).toEqual([])
    prepared.commit()
    expect(prepared.asset.env).toEqual({ UNCLASSIFIED: 'keep-this-value' })
    expect(prepared.asset.plainEnv).toEqual({ NODE_ENV: 'production' })
    expect(JSON.stringify(prepared.asset)).not.toContain('original-private-token')
    expect(resolveMcpAssetEnvironment(prepared.asset)).toEqual(legacyAsset.env)
    expect(JSON.parse(fs.readFileSync(secretPath, 'utf8'))).toMatchObject({ futureOwnerField: { keep: true } })
    expect(projectMcpAssetForRenderer(prepared.asset).legacyEnvKeys).toEqual(['UNCLASSIFIED'])
    expect(listMcpCredentials()).toEqual([{ id: prepared.asset.envCredentialRefs!.ACCESS_TOKEN, name: 'Legacy MCP · ACCESS_TOKEN', configured: true }])

    // Rollback restores store without deleting pre-existing credentials
    const existing = saveMcpCredential({ name: 'Existing', value: 'existing-value' })
    const second = prepareMcpAssetCredentialWrite(visible, legacyAsset, { ACCESS_TOKEN: { kind: 'credential' } })
    second.commit()
    expect(listMcpCredentials()).toHaveLength(3)
    second.rollback()
    expect(listMcpCredentials().map((c) => c.id)).toContain(existing.id)
    expect(listMcpCredentials()).toHaveLength(2)
    expect(readMcpCredentialValue(existing.id)).toBe('existing-value')

    expect(() => prepareMcpAssetCredentialWrite(visible, undefined, {})).toThrow('mcp_legacy_environment_source_required')
    expect(() => prepareMcpAssetCredentialWrite({ ...visible, plainEnv: { ACCESS_TOKEN: 'overwrite' } }, legacyAsset, {})).toThrow('mcp_environment_classification_required')
    expect(() => prepareMcpAssetCredentialWrite({ ...visible, plainEnv: { NODE_ENV: 'new-value' } }, legacyAsset, { NODE_ENV: { kind: 'plain' } })).toThrow('mcp_environment_name_conflict')
  })

  it('binds plainEnv and global credential references into process definitions and invalidates stale digests on change', () => {
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test-dev' })
    fs.writeFileSync(path.join(testRoot, 'server.mjs'), 'export const ready = true\n')

    const plainConfigured: McpServerAsset = {
      ...legacyAsset, env: undefined, plainEnv: { NODE_ENV: 'server-specific' },
      cwd: testRoot, args: ['server.mjs'], launch: { kind: 'node-script', runtimeId: HOST_MCP_NODE_RUNTIME_ID, scriptArgIndex: 0 },
    }
    const plainBinding = bindHostMcpProcessDefinition(plainConfigured, testRoot, 'session-a')
    expect(plainBinding.effectiveEnv).toMatchObject({ NODE_ENV: 'server-specific' })
    expect(assertHostMcpProcessDefinitionBinding({ asset: plainConfigured, workspacePath: testRoot, sessionId: 'session-a', expectedDigest: plainBinding.digest }).digest).toBe(plainBinding.digest)
    expect(() => assertHostMcpProcessDefinitionBinding({
      asset: { ...plainConfigured, plainEnv: { NODE_ENV: 'changed-value' } },
      workspacePath: testRoot,
      sessionId: 'session-a',
      expectedDigest: plainBinding.digest,
    })).toThrow('mcp_process_definition_binding_changed')

    const credential = saveMcpCredential({ name: 'Token', value: 'first-secret-value' })
    const secretConfigured: McpServerAsset = {
      ...legacyAsset, env: undefined, plainEnv: { NODE_ENV: 'production' },
      envCredentialRefs: { ACCESS_TOKEN: credential.id },
      cwd: testRoot, args: ['server.mjs'], launch: { kind: 'node-script', runtimeId: HOST_MCP_NODE_RUNTIME_ID, scriptArgIndex: 0 },
    }
    const secretBinding = bindHostMcpProcessDefinition(secretConfigured)
    expect(secretBinding.effectiveEnv).toMatchObject({ NODE_ENV: 'production', ACCESS_TOKEN: 'first-secret-value' })
    expect(JSON.stringify(secretBinding.asset)).not.toContain('first-secret-value')
    saveMcpCredential({ id: credential.id, name: credential.name, value: 'replacement-secret-value' })
    expect(() => assertHostMcpProcessDefinitionBinding({ asset: secretBinding.asset, expectedDigest: secretBinding.digest }))
      .toThrow('mcp_process_definition_binding_changed')
  })
})
