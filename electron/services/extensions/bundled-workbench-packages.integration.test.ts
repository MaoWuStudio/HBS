// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WORKBENCH_PACKAGE_IDS } from '@shared/extensions/workbenchPackages'
import { installInitialWorkbenchPackages } from './bundled-workbench-packages'
import { ExtensionManager } from './extension-manager'
import { getBuiltinModuleManager, isWorkbenchDeviceEnabled } from './builtin-module-manager'
import { getExtensionManager } from './extension-manager-instance'
import { ConversationContextPolicyService } from '../harness/context/conversation-context-policy'

const storage = vi.hoisted(() => ({ root: '' }))
vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storage.root }))

import { closeDatabase, getDb } from '../persistence/database/app-database'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'

const parent = path.resolve('.tmp/test-artifacts')

describe('bundled workbench package synchronization and upgrades', () => {
  const modules = ['browser', 'terminal', 'diff'] as const
  type Module = typeof modules[number]
  let directory: string, packagesRoot: string, root: string, manager: ExtensionManager

  function manifest(module: Module, version: string) {
    return {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: WORKBENCH_PACKAGE_IDS[module],
      version,
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            apps: [{
              id: module,
              title: module,
              entry: 'ui/index.html',
              ...(module === 'browser' ? { requirements: [{ capability: 'browserV1', access: 'read-write' }] } : {}),
            }],
            settings: [{ id: 'greeting', label: 'Greeting', type: 'string', default: 'Hello' }],
          },
        },
      },
    }
  }

  async function writeBundle(module: Module, version = '0.1.0', body = version) {
    const source = path.join(packagesRoot, module)
    await fs.mkdir(path.join(source, 'ui'), { recursive: true })
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify(manifest(module, version)))
    await fs.writeFile(path.join(source, 'ui/index.html'), `<html><body>${body}</body></html>`)
  }

  async function installed(module: Module) {
    return (await manager.list()).extensions.find((item) => item.packageId === WORKBENCH_PACKAGE_IDS[module])!
  }

  async function registry() { return JSON.parse(await fs.readFile(path.join(root, 'registry.json'), 'utf8')) }
  // The upgrade fixtures exercise a full bundle, including the optional Secretary package.
  async function synchronize() { await installInitialWorkbenchPackages(manager, packagesRoot, { includeSecretary: true }) }

  async function writeControlBundle(version = '0.1.0') {
    const source = path.join(packagesRoot, 'browser-control')
    await fs.mkdir(path.join(source, 'tools'), { recursive: true })
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'hbs.browser-control', version,
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            tools: [
              { id: 'browser', capability: 'browserAutomationV1', definition: 'tools/browser.json' },
              { id: 'present', capability: 'browserPresentationV1', definition: 'tools/present.json' },
            ],
          },
        },
      },
    }))
    for (const [file, name] of [['browser', 'browser'], ['present', 'present_browser']]) {
      await fs.writeFile(path.join(source, `tools/${file}.json`), JSON.stringify({ name, description: `Controller ${version}`, parameters: { type: 'object', properties: { action: { type: 'string' } } } }))
    }
    return source
  }

  async function writeComputerUseBundle(version = '0.1.0') {
    const source = path.join(packagesRoot, 'computer-use')
    await fs.mkdir(path.join(source, 'tools'), { recursive: true })
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'hbs.computer-use', version,
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            tools: [
              { id: 'window-manage', capability: 'desktopAutomationV1', definition: 'tools/window-manage.json' },
              { id: 'observe', capability: 'desktopAutomationV1', definition: 'tools/observe.json' },
              { id: 'inspect-visual', capability: 'desktopAutomationV1', definition: 'tools/inspect-visual.json' },
              { id: 'act', capability: 'desktopAutomationV1', definition: 'tools/act.json' },
            ],
          },
        },
      },
    }))
    for (const [file, name] of [['window-manage', 'window_manage'], ['observe', 'observe'], ['inspect-visual', 'inspect_visual'], ['act', 'act']]) {
      await fs.writeFile(path.join(source, `tools/${file}.json`), JSON.stringify({ name, description: `Desktop ${version}`, parameters: { type: 'object', properties: { title: { type: 'string' } } } }))
    }
    return source
  }

  beforeEach(async () => {
    await fs.mkdir(parent, { recursive: true })
    directory = await fs.mkdtemp(path.join(parent, 'bundled-workbench-upgrade-'))
    packagesRoot = path.join(directory, 'bundled')
    storage.root = path.join(directory, 'profile')
    root = path.join(storage.root, 'extensions')
    manager = new ExtensionManager(root)
    for (const module of modules) await writeBundle(module)
    await fs.cp(path.resolve('plugins/secretary'), path.join(packagesRoot, 'secretary'), { recursive: true })
    const office = path.join(packagesRoot, 'office')
    await fs.mkdir(path.join(office, 'skills', 'word'), { recursive: true })
    await fs.writeFile(path.join(office, 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'hbs.office', version: '0.1.0' }))
    await fs.writeFile(path.join(office, 'skills', 'word', 'SKILL.md'), '---\nname: word\ndescription: Word documents\n---\nCreate Word files.')
    await writeControlBundle()
    await writeComputerUseBundle()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (path.dirname(directory) !== parent) throw new Error('Unexpected test artifact directory')
    await fs.rm(directory, { recursive: true, force: true })
  })

  it('adds Secretary on upgrade from an earlier bundle without an uninstall marker', async () => {
    await installInitialWorkbenchPackages(manager, packagesRoot, { includeSecretary: false })
    const ids = (await manager.list()).extensions.map(item => item.packageId).sort()
    expect(ids).toEqual(['hbs.browser', 'hbs.browser-control', 'hbs.computer-use', 'hbs.diff', 'hbs.office', 'hbs.terminal'])
    expect(await manager.uninstalledPackageIds()).not.toContain('hbs.secretary')
    manager = new ExtensionManager(root)
    await installInitialWorkbenchPackages(manager, packagesRoot)
    expect((await manager.list()).extensions).toContainEqual(expect.objectContaining({ packageId: 'hbs.secretary', enabled: true }))
  }, 20_000)

  it('keeps a previously bundled Secretary dormant without losing its identity, data or preferences', async () => {
    await synchronize()
    const secretary = (await manager.list()).extensions.find(item => item.packageId === 'hbs.secretary')!
    await manager.writeAppState(secretary.id, 'secretary', { draft: 'keep' })
    const before = await registry()
    manager = new ExtensionManager(root)
    await installInitialWorkbenchPackages(manager, packagesRoot, { includeSecretary: false })
    expect((await manager.list()).extensions.some(item => item.id === secretary.id)).toBe(false)
    expect(manager.readWorkbenchInstallations().some(item => item.id === secretary.id)).toBe(false)
    expect((await manager.listSkillSources()).some(item => item.id === secretary.id)).toBe(false)
    await expect(manager.readAppDocument(secretary.id, 'secretary')).rejects.toMatchObject({ code: 'unavailable' })
    expect(await registry()).toEqual(before)
    manager = new ExtensionManager(root)
    await synchronize()
    expect((await manager.list()).extensions).toContainEqual(expect.objectContaining({ id: secretary.id, enabled: true }))
    expect((await manager.readAppState(secretary.id, 'secretary')).state).toEqual({ draft: 'keep' })
  }, 20_000)

  it('automatically installs and enables every bundled package on a fresh profile', async () => {
    await synchronize()
    const initial = await manager.list()
    expect(initial.extensions.map((item) => item.packageId).sort()).toEqual(['hbs.browser', 'hbs.browser-control', 'hbs.computer-use', 'hbs.diff', 'hbs.office', 'hbs.secretary', 'hbs.terminal'])
    expect(initial.extensions.filter((item) => item.packageId !== 'hbs.computer-use').every((item) => item.enabled)).toBe(true)
    expect(initial.extensions.find((item) => item.packageId === 'hbs.computer-use')?.enabled).toBe(process.platform === 'win32')
    const browser = await installed('browser')
    const browserDoc = await manager.readAppDocument(browser.id, 'browser', { workbench: { sessionId: null, workspaceId: null, workspacePath: null } })
    expect(await manager.readAppWorkbenchScope(browser.id, 'browser', browserDoc.url, 'browserV1')).toMatchObject({ bundledBrowser: true })
    const control = initial.extensions.find((item) => item.packageId === 'hbs.browser-control')!
    expect(await manager.resolveToolContribution('browserAutomationV1')).toMatchObject({ id: control.id, definition: { name: 'browser' } })
    expect(await manager.resolveToolContribution('browserPresentationV1')).toMatchObject({ id: control.id, definition: { name: 'present_browser' } })
    if (process.platform === 'win32') {
      const computerUse = initial.extensions.find((item) => item.packageId === 'hbs.computer-use')!
      const desktopTools = await manager.resolveToolContributions('desktopAutomationV1')
      expect(desktopTools?.id).toBe(computerUse.id)
      expect(desktopTools?.tools.map((entry) => entry.definition.name)).toEqual(['window_manage', 'observe', 'inspect_visual', 'act'])
    } else {
      expect(await manager.resolveToolContributions('desktopAutomationV1')).toBeNull()
    }
    manager = new ExtensionManager(root)
    await synchronize()
    const restarted = await manager.list()
    const stableProjection = (item: typeof initial.extensions[number]) => ({
      ...item, iconUrl: item.iconUrl && new URL(item.iconUrl).pathname, iconDarkUrl: item.iconDarkUrl && new URL(item.iconDarkUrl).pathname,
    })
    expect(restarted.extensions.map(stableProjection)).toEqual(initial.extensions.map(stableProjection))
  }, 20_000)

  it('installs missing bundles using legacy choices, then leaves current packages and live pages untouched', async () => {
    await fs.mkdir(root, { recursive: true })
    const legacyPath = path.join(root, 'builtin-modules.json')
    await fs.writeFile(legacyPath, JSON.stringify({ schemaVersion: 1, modules: { terminal: { enabled: false } } }))
    await synchronize()
    const initial = await manager.list(), browser = await installed('browser')
    expect(initial.extensions).toHaveLength(7)
    expect(await installed('terminal')).toMatchObject({ enabled: false })
    const page = await manager.readAppDocument(browser.id, 'browser', { workbench: { sessionId: null, workspaceId: null, workspacePath: null } })
    const before = await fs.readFile(path.join(root, 'registry.json'), 'utf8')
    const changed = vi.fn()
    manager.onInstallationsChanged(changed)
    await fs.writeFile(legacyPath, JSON.stringify({ schemaVersion: 2, future: true }))
    await synchronize()
    expect(await manager.list()).toEqual(initial)
    expect(await fs.readFile(path.join(root, 'registry.json'), 'utf8')).toBe(before)
    expect(changed).not.toHaveBeenCalled()
    expect(manager.matchesAppDocument(page.url, browser.id, 'browser')).toBe(true)
    expect((await fs.readdir(path.join(root, 'packages'))).sort()).toEqual(initial.extensions.map((item) => item.id).sort())
  }, 20_000)

  it('isolates a damaged legacy module choice and migrates the other modules', async () => {
    await fs.mkdir(root, { recursive: true })
    const legacyPath = path.join(root, 'builtin-modules.json')
    const legacy = { schemaVersion: 1, modules: { browser: { enabled: 'unknown' }, terminal: { enabled: false }, diff: { enabled: true } } }
    await fs.writeFile(legacyPath, JSON.stringify(legacy))
    await expect(synchronize()).rejects.toMatchObject({
      errors: [expect.objectContaining({ cause: expect.objectContaining({ code: 'storage_invalid' }) })],
    })
    expect(await installed('browser')).toBeUndefined()
    expect(await installed('terminal')).toMatchObject({ enabled: false })
    expect(await installed('diff')).toMatchObject({ enabled: true })
    expect(JSON.parse(await fs.readFile(legacyPath, 'utf8'))).toEqual(legacy)
  }, 20_000)

  it('updates installed bundles when uninstall choices are damaged without restoring missing packages', async () => {
    const terminal = await manager.installDirectory(path.join(packagesRoot, 'terminal'))
    const registryPath = path.join(root, 'registry.json'), stored = await registry()
    const uninstallChoices = { future: ['hbs.browser'] }
    stored.uninstalledPackageIds = uninstallChoices
    await fs.writeFile(registryPath, JSON.stringify(stored))
    await writeBundle('terminal', '0.2.0')
    manager = new ExtensionManager(root)
    await expect(synchronize()).rejects.toBeInstanceOf(AggregateError)
    expect((await manager.list()).extensions).toMatchObject([{ id: terminal.id, version: '0.2.0' }])
    await manager.writeAppState(terminal.id, 'terminal', { retained: 'user data' })
    expect((await manager.uninstall(terminal.id)).retained).toMatchObject([{ id: terminal.id }])
    await manager.clearData(terminal.id)
    expect(await installed('terminal')).toBeUndefined()
    expect((await registry()).uninstalledPackageIds).toEqual(uninstallChoices)
    expect((await registry()).confirmedUninstalledPackageIds).toEqual([WORKBENCH_PACKAGE_IDS.terminal])
    expect(await manager.uninstalledPackageIds()).toContain(WORKBENCH_PACKAGE_IDS.terminal)
    manager = new ExtensionManager(root)
    await expect(synchronize()).rejects.toBeInstanceOf(AggregateError)
    expect((await manager.list()).extensions).toEqual([])
  }, 20_000)

  it('reconciles healthy bundles around malformed individual choices without restoring claimed packages', async () => {
    await fs.mkdir(root, { recursive: true })
    const registryPath = path.join(root, 'registry.json')
    const choices = [{ unknown: ['retained'] }, { packageId: WORKBENCH_PACKAGE_IDS.browser, invalid: true }, WORKBENCH_PACKAGE_IDS.terminal]
    await fs.writeFile(registryPath, JSON.stringify({ schemaVersion: 1, installations: [], uninstalledPackageIds: choices }))
    await synchronize()
    expect((await manager.list()).extensions.map((item) => item.packageId).sort()).toEqual(['hbs.browser-control', 'hbs.computer-use', 'hbs.diff', 'hbs.office', 'hbs.secretary'])
    const diff = await installed('diff')
    await manager.uninstall(diff.id)
    expect((await registry()).uninstalledPackageIds).toEqual([...choices, WORKBENCH_PACKAGE_IDS.diff])
    manager = new ExtensionManager(root)
    await synchronize()
    expect((await manager.list()).extensions.map((item) => item.packageId).sort()).toEqual(['hbs.browser-control', 'hbs.computer-use', 'hbs.office', 'hbs.secretary'])
  }, 20_000)

  it('leaves an interrupted uninstall pending while updating an independently disabled bundle', async () => {
    await synchronize()
    const terminal = await installed('terminal'), browser = await installed('browser')
    await manager.setEnabled(browser.id, false)
    const registryPath = path.join(root, 'registry.json'), stored = await registry()
    const pending = stored.installations.find((item: { id: string }) => item.id === terminal.id)
    pending.enabled = false
    pending.enabledBeforeUninstall = true
    await fs.writeFile(registryPath, JSON.stringify(stored))
    await writeBundle('terminal', '0.2.0')
    await writeBundle('browser', '0.2.0')
    manager = new ExtensionManager(root)
    await synchronize()
    expect(await installed('terminal')).toMatchObject({ enabled: false, version: '0.1.0' })
    expect(await installed('browser')).toMatchObject({ enabled: false, version: '0.2.0' })
    await manager.uninstall(terminal.id)
    expect(await installed('terminal')).toBeUndefined()
  }, 20_000)

  it.each([true, false])('startup updates the installed legacy controller alongside the browser UI (enabled=%s)', async (enabled) => {
    const source = path.join(packagesRoot, 'browser-control')
    await synchronize()
    const control = (await manager.list()).extensions.find((item) => item.packageId === 'hbs.browser-control')!
    const stored = await registry(), record = stored.installations.find((entry: { id: string }) => entry.id === control.id)
    record.enabled = enabled
    delete record.sourceDirectory
    delete record.contentDigest
    delete record.manifest.contributes.tools
    record.manifest.contributes.hostRuntime = { api: 'hbs.browser-control.v1', entry: 'runtime/index.cjs', tool: 'runtime/tool.json', mcp: 'runtime/mcp.js' }
    await fs.writeFile(path.join(root, 'registry.json'), JSON.stringify(stored))
    const profileFile = path.join(storage.root, 'browser', 'headless', 'profile-marker')
    await fs.mkdir(path.dirname(profileFile), { recursive: true }); await fs.writeFile(profileFile, 'existing login')
    manager = new ExtensionManager(root)
    await synchronize()
    const updated = (await manager.list()).extensions.find((item) => item.id === control.id)!
    expect(updated).toMatchObject({ id: control.id, enabled, sourceDirectory: source, diagnostics: [] })
    expect(updated.contributes.hostRuntime).toBeUndefined()
    expect(updated.contributes.tools?.map((tool) => tool.capability)).toEqual(['browserAutomationV1', 'browserPresentationV1'])
    expect(await fs.readFile(profileFile, 'utf8')).toBe('existing login')
    if (enabled) expect(await manager.resolveToolContribution('browserAutomationV1')).toMatchObject({ id: control.id, definition: { name: 'browser' }, legacyBrowserProfile: true })
    else expect(await manager.resolveToolContribution('browserAutomationV1')).toBeNull()
    const generation = updated.generation
    await synchronize()
    expect((await manager.list()).extensions.find((item) => item.id === control.id)?.generation).toBe(generation)
    await manager.uninstall(control.id)
    await synchronize()
    expect((await manager.list()).extensions.some((item) => item.packageId === 'hbs.browser-control')).toBe(false)
  }, 30_000)

  it('updates an automatically installed controller without resetting its disabled choice or data', async () => {
    await synchronize()
    const control = (await manager.list()).extensions.find((item) => item.packageId === 'hbs.browser-control')!
    await manager.setEnabled(control.id, false)
    const data = path.join(root, 'data', control.id, 'retained.txt')
    await fs.mkdir(path.dirname(data), { recursive: true })
    await fs.writeFile(data, 'existing controller data')
    await writeControlBundle('0.2.0')
    manager = new ExtensionManager(root)
    await synchronize()
    expect((await manager.list()).extensions.find((item) => item.id === control.id)).toMatchObject({
      version: '0.2.0', enabled: false, installedAt: control.installedAt,
    })
    expect(await manager.resolveToolContribution('browserAutomationV1')).toBeNull()
    expect(await fs.readFile(data, 'utf8')).toBe('existing controller data')
  }, 20_000)

  it('upgrades an old installed bundle at startup and retains disabled choice, identity, settings, data and unknown fields', async () => {
    const source = path.join(packagesRoot, 'terminal')
    await fs.mkdir(path.join(source, '.hbs'))
    await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify({
      schemaVersion: 1, id: WORKBENCH_PACKAGE_IDS.terminal, name: 'Terminal', version: '0.1.0',
      contributes: manifest('terminal', '0.1.0').extensions['com.hongbaoshu'].contributes,
    }))
    await fs.unlink(path.join(source, 'plugin.json'))
    await synchronize()
    const terminal = await installed('terminal')
    await manager.writeAppState(terminal.id, 'terminal', { selection: 'shell-1', history: ['keep'] })
    await manager.updateSetting(terminal.id, 'greeting', 'My setting')
    await manager.setEnabled(terminal.id, false)
    const disabled = await installed('terminal')
    const settingsPath = path.join(root, 'data', terminal.id, 'settings.json')
    const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
    settings.future = { preserve: true }
    settings.values.retiredSetting = 'keep'
    const settingsBytes = JSON.stringify(settings)
    await fs.writeFile(settingsPath, settingsBytes)
    const stored = await registry()
    stored.future = { preserve: 'registry' }
    stored.installations.find((entry: { id: string }) => entry.id === terminal.id).future = { preserve: 'installation' }
    await fs.writeFile(path.join(root, 'registry.json'), JSON.stringify(stored))
    await fs.unlink(path.join(source, '.hbs/extension.json'))
    await writeBundle('terminal', '0.2.0', '引用到会话 / 交给 AI')
    manager = new ExtensionManager(root)
    await synchronize()
    expect(await installed('terminal')).toMatchObject({
      id: terminal.id, version: '0.2.0', enabled: false, installedAt: terminal.installedAt,
      manifestFormat: 'agent-plugin', settings: { greeting: 'My setting' }, generation: disabled.generation! + 1,
    })
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(settingsBytes)
    expect(await registry()).toMatchObject({
      future: { preserve: 'registry' },
      installations: expect.arrayContaining([expect.objectContaining({ id: terminal.id, future: { preserve: 'installation' } })]),
    })
    await manager.setEnabled(terminal.id, true)
    expect((await manager.readAppState(terminal.id, 'terminal')).state).toEqual({ selection: 'shell-1', history: ['keep'] })
    expect((await manager.readAppDocument(terminal.id, 'terminal')).srcDoc).toContain('引用到会话 / 交给 AI')
  }, 20_000)

  it('updates same-version changed content once, updates legacy digest-less records, and invalidates previous app documents', async () => {
    await synchronize()
    const terminal = await installed('terminal'), oldPage = await manager.readAppDocument(terminal.id, 'terminal')
    await writeBundle('terminal', terminal.version, 'new controls')
    await synchronize()
    const updated = await installed('terminal')
    expect(updated).toMatchObject({ id: terminal.id, version: terminal.version, enabled: true, generation: terminal.generation! + 1 })
    expect(updated.contentDigest).not.toBe(terminal.contentDigest)
    expect(manager.matchesAppDocument(oldPage.url, terminal.id, 'terminal')).toBe(false)
    expect((await manager.readAppDocument(terminal.id, 'terminal')).srcDoc).toContain('new controls')
    manager = new ExtensionManager(root)
    await synchronize()
    expect(await installed('terminal')).toEqual(updated)

    const stored = await registry()
    const record = stored.installations.find((entry: { id: string }) => entry.id === terminal.id)
    delete record.contentDigest
    delete record.generation
    await fs.writeFile(path.join(root, 'registry.json'), JSON.stringify(stored))
    manager = new ExtensionManager(root)
    await synchronize()
    expect(await installed('terminal')).toMatchObject({ id: terminal.id, version: updated.version, contentDigest: updated.contentDigest, generation: 1 })
  }, 20_000)

  it('never reinstalls retained uninstalls or uninstalled secretary, even with changed or missing bundled packages', async () => {
    await synchronize()
    const terminal = await installed('terminal')
    const secretary = (await manager.list()).extensions.find((item) => item.packageId === 'hbs.secretary')!
    await manager.writeAppState(terminal.id, 'terminal', { keep: true })
    await manager.uninstall(terminal.id)
    await manager.uninstall(secretary.id)
    const before = await fs.readFile(path.join(root, 'registry.json'), 'utf8')
    await writeBundle('terminal', '0.2.0')
    manager = new ExtensionManager(root)
    await synchronize()
    await fs.rename(path.join(packagesRoot, 'terminal'), path.join(directory, 'removed-bundle'))
    await synchronize()
    expect((await manager.list()).extensions).toHaveLength(5)
    expect((await manager.list()).retained).toEqual([expect.objectContaining({ id: terminal.id, packageId: WORKBENCH_PACKAGE_IDS.terminal })])
    expect(await manager.uninstalledPackageIds()).toContain('hbs.secretary')
    expect(await fs.readFile(path.join(root, 'registry.json'), 'utf8')).toBe(before)
    expect((await fs.readdir(path.join(root, 'data')))).toContain(terminal.id)
  }, 20_000)

  it('isolates candidate validation failure, recovers registry commit failures, and preserves future documents', async () => {
    await synchronize()
    const browser = await installed('browser'), page = await manager.readAppDocument(browser.id, 'browser', { workbench: { sessionId: null, workspaceId: null, workspacePath: null } })
    await fs.writeFile(path.join(packagesRoot, 'browser', 'plugin.json'), '{broken')
    await writeBundle('terminal', '0.2.0')
    await expect(synchronize()).rejects.toMatchObject({ errors: [expect.objectContaining({ cause: expect.objectContaining({ code: 'invalid_manifest' }) })] })
    expect(await installed('browser')).toEqual(browser)
    expect(manager.matchesAppDocument(page.url, browser.id, 'browser')).toBe(true)
    expect(await installed('terminal')).toMatchObject({ version: '0.2.0' })
    await writeBundle('browser', '0.1.0')

    const terminal = await installed('terminal')
    await manager.writeAppState(terminal.id, 'terminal', { keep: true })
    await manager.setEnabled(terminal.id, false)
    await writeBundle('terminal', '0.3.0')
    const rename = fs.rename.bind(fs)
    let attempts = 0
    const maxBlockedAttempts = process.platform === 'win32' ? 5 : 1
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (attempts < maxBlockedAttempts && String(to) === path.join(root, 'registry.json')) {
        attempts += 1
        throw Object.assign(new Error('Registry is occupied'), { code: 'EBUSY' })
      }
      return rename(from, to)
    })
    await expect(synchronize()).rejects.toMatchObject({ errors: [expect.objectContaining({ cause: expect.objectContaining({ code: 'EBUSY' }) })] })
    expect(attempts).toBe(maxBlockedAttempts)
    expect(await installed('terminal')).toMatchObject({ id: terminal.id, enabled: false, version: '0.2.0' })
    vi.restoreAllMocks()
    manager = new ExtensionManager(root)
    await synchronize()
    expect(await installed('terminal')).toMatchObject({ id: terminal.id, enabled: false, version: '0.3.0' })
    await manager.setEnabled(terminal.id, true)
    expect((await manager.readAppState(terminal.id, 'terminal')).state).toEqual({ keep: true })
  }, 25_000)

  it.each(['registry', 'settings'] as const)('preserves unknown-future %s documents while protecting the owning operation', async (kind) => {
    await synchronize()
    const terminal = await installed('terminal')
    await manager.updateSetting(terminal.id, 'greeting', 'keep')
    const target = kind === 'registry' ? path.join(root, 'registry.json') : path.join(root, 'data', terminal.id, 'settings.json')
    const future = JSON.parse(await fs.readFile(target, 'utf8'))
    future.schemaVersion = 99
    future.future = { keep: true }
    const bytes = JSON.stringify(future)
    await fs.writeFile(target, bytes)
    await writeBundle('terminal', '0.2.0')
    manager = new ExtensionManager(root)
    if (kind === 'registry') await expect(synchronize()).rejects.toMatchObject({ code: 'storage_incompatible' })
    else {
      await synchronize()
      await expect(manager.updateSetting(terminal.id, 'greeting', 'changed')).rejects.toMatchObject({ code: 'storage_incompatible' })
    }
    expect(await fs.readFile(target, 'utf8')).toBe(bytes)
    expect(await fs.readFile(path.join(root, 'packages', terminal.id, 'ui/index.html'), 'utf8')).toContain(kind === 'registry' ? '0.1.0' : '0.2.0')
  }, 20_000)

  it('recognizes a remounted AppImage without trusting a local copy or inheriting a different source with the same name', async () => {
    await synchronize()
    const terminal = await installed('terminal')
    await manager.updateSetting(terminal.id, 'greeting', 'keep')
    await manager.setEnabled(terminal.id, false)
    const initial = await registry()
    const remounted = path.join(directory, 'new-mount', 'resources', 'plugins')
    await fs.mkdir(path.dirname(remounted), { recursive: true })
    await fs.rename(packagesRoot, remounted)
    packagesRoot = remounted
    manager = new ExtensionManager(root)
    const source = path.join(packagesRoot, 'terminal')
    await expect(manager.updateDirectory(terminal.id, source)).rejects.toMatchObject({ code: 'invalid_manifest' })
    await synchronize()
    expect(await registry()).toEqual(initial)
    expect(await installed('terminal')).toMatchObject({ id: terminal.id, sourceDirectory: await fs.realpath(source), enabled: false })
    await writeBundle('terminal', '0.2.0')
    await synchronize()
    expect(await installed('terminal')).toMatchObject({ id: terminal.id, version: '0.2.0', enabled: false, settings: { greeting: 'keep' } })

    const isolatedRoot = path.join(directory, 'isolated-profile')
    storage.root = isolatedRoot
    const isolatedManager = new ExtensionManager(path.join(isolatedRoot, 'extensions'))
    const otherSource = path.join(directory, 'user-terminal')
    await fs.cp(path.join(packagesRoot, 'terminal'), otherSource, { recursive: true })
    const userTerminal = await isolatedManager.installDirectory(otherSource)
    await writeBundle('terminal', '0.3.0')
    await expect(installInitialWorkbenchPackages(isolatedManager, packagesRoot)).rejects.toMatchObject({
      errors: [expect.objectContaining({ cause: expect.objectContaining({ code: 'invalid_manifest' }) })],
    })
    expect((await isolatedManager.list()).extensions.find((item) => item.packageId === WORKBENCH_PACKAGE_IDS.terminal)).toEqual(userTerminal)
  }, 20_000)
})

describe('durable builtin module settings and workbench capability bindings', () => {
  const builtinParent = path.join(parent, 'builtin-modules')
  let directory: string
  let documentPath: string
  let manager: ExtensionManager

  beforeEach(async () => {
    await fs.mkdir(builtinParent, { recursive: true })
    directory = path.join(builtinParent, `run-${randomUUID()}`)
    storage.root = directory
    documentPath = path.join(directory, 'extensions', 'builtin-modules.json')
    await fs.mkdir(path.dirname(documentPath), { recursive: true })
    manager = new ExtensionManager(path.join(directory, 'extensions'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (path.dirname(directory) !== builtinParent) throw new Error('Unexpected cleanup path')
    await fs.rm(directory, { recursive: true, force: true })
  })

  async function installPackages() {
    for (const name of ['browser', 'terminal', 'diff']) await getExtensionManager().installDirectory(path.resolve('build/plugins', name))
  }

  async function makePackage(name: string, capability = 'terminalV1', access = 'read-write') {
    const pkgRoot = path.join(directory, 'packages', name)
    await fs.mkdir(pkgRoot, { recursive: true })
    await fs.writeFile(path.join(pkgRoot, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: `hbs.${name}`,
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: { apps: [{ id: name === 'browser' ? 'browser' : 'view', title: name, entry: 'index.html', requirements: [{ capability, access }] }] },
        },
      },
    }))
    await fs.writeFile(path.join(pkgRoot, 'index.html'), '<p>Isolated installed consumer</p>')
    return pkgRoot
  }

  it('tracks real enabled installations, persists module choices, and preserves incompatible settings or failed writes', async () => {
    expect(getBuiltinModuleManager().read()).toEqual({ modules: { browser: false, diff: false, terminal: false } })
    await installPackages()
    expect(getBuiltinModuleManager().read()).toEqual({ modules: { browser: true, diff: true, terminal: true } })
    await expect(fs.stat(documentPath)).rejects.toMatchObject({ code: 'ENOENT' })

    const original = { schemaVersion: 1, future: { policy: 'keep' }, modules: { browser: { enabled: false, futureFlag: 'keep' }, futureModule: { enabled: false, options: ['keep'] } } }
    await fs.writeFile(documentPath, JSON.stringify(original))
    const bm = getBuiltinModuleManager()
    const changed = vi.fn()
    const release = bm.subscribe(changed)
    expect(await bm.setEnabled('terminal', false)).toEqual({ modules: { browser: true, diff: true, terminal: false } })
    storage.root = path.join(directory, 'other-owner')
    getBuiltinModuleManager()
    storage.root = directory
    expect(getBuiltinModuleManager().read().modules).toEqual({ browser: true, diff: true, terminal: false })
    expect(JSON.parse(await fs.readFile(documentPath, 'utf8'))).toEqual(original)
    expect(changed).toHaveBeenCalledOnce()
    release()
    await bm.setEnabled('terminal', true)
    expect(changed).toHaveBeenCalledOnce()

    await bm.setEnabled('browser', false)
    const failedChanged = vi.fn()
    bm.subscribe(failedChanged)
    vi.spyOn(getExtensionManager(), 'setEnabled').mockRejectedValueOnce(new Error('disk full'))
    await expect(bm.setEnabled('browser', true)).rejects.toThrow('disk full')
    expect(bm.read().modules.browser).toBe(false)
    expect(failedChanged).not.toHaveBeenCalled()
  }, 20_000)

  it.each(['{"schemaVersion":2,"modules":{"browser":{"enabled":false}}}', '{invalid json'])('preserves incompatible or damaged legacy settings without resetting them (%s)', async (contents) => {
    await fs.writeFile(documentPath, contents)
    const bm = getBuiltinModuleManager()
    expect(() => bm.readLegacyEnabled('diff')).toThrow()
    await expect(bm.setEnabled('diff', false)).rejects.toMatchObject({ code: 'not_found' })
    expect(await fs.readFile(documentPath, 'utf8')).toBe(contents)
  })

  it('grants only requested capabilities, binds separate targets, and revokes scopes on disable, update, or retired target', async () => {
    const installed = await manager.installDirectory(await makePackage('community-terminal', 'terminalV1', 'read'))
    await expect(manager.readAppDocument(installed.id, 'view')).rejects.toThrow('target binding')
    const context = { sessionId: 'session-a', workspaceId: 'workspace-a', workspacePath: directory }
    const first = await manager.readAppDocument(installed.id, 'view', { instanceId: 'one', workbench: context })
    const second = await manager.readAppDocument(installed.id, 'view', { instanceId: 'two', workbench: { ...context, sessionId: 'session-b' } })
    const a = await manager.readAppWorkbenchScope(installed.id, 'view', first.url, 'terminalV1')
    const b = await manager.readAppWorkbenchScope(installed.id, 'view', second.url, 'terminalV1')
    expect(a).toMatchObject({ ...context, installationId: installed.id, access: 'read' })
    expect(b.sessionId).toBe('session-b')
    await expect(manager.readAppWorkbenchScope(installed.id, 'view', first.url, 'browserV1')).rejects.toThrow('no grant')
    await expect(manager.readAppWorkbenchScope('another-installation', 'view', first.url, 'terminalV1')).rejects.toThrow()
    manager.closeAppDocument(installed.id, 'view', first.url)
    expect(a.signal.aborted).toBe(true)
    expect(() => a.assertCurrent()).toThrow('no longer active')
    expect(() => b.assertCurrent()).not.toThrow()

    const source = await makePackage('terminal')
    const rwInstalled = await manager.installDirectory(source)
    let current = true
    const options = { workbench: { sessionId: null, workspaceId: 'w', workspacePath: directory }, assertWorkbenchCurrent: () => { if (!current) throw new Error('target retired') } }
    const doc = await manager.readAppDocument(rwInstalled.id, 'view', options)
    const scope = await manager.readAppWorkbenchScope(rwInstalled.id, 'view', doc.url, 'terminalV1')
    current = false
    expect(() => scope.assertCurrent()).toThrow('target retired')
    await expect(manager.readAppWorkbenchScope(rwInstalled.id, 'view', doc.url, 'terminalV1')).rejects.toThrow('target retired')
    current = true

    const abort = vi.fn(); scope.signal.addEventListener('abort', abort)
    await manager.writeAppState(rwInstalled.id, 'view', { selected: 'retained-terminal' })
    await manager.setEnabled(rwInstalled.id, false)
    expect(abort).toHaveBeenCalledTimes(1)
    expect(() => scope.assertCurrent()).toThrow()
    await manager.setEnabled(rwInstalled.id, true)
    const next = await manager.readAppDocument(rwInstalled.id, 'view', options)
    const active = await manager.readAppWorkbenchScope(rwInstalled.id, 'view', next.url, 'terminalV1')
    await fs.writeFile(path.join(source, 'index.html'), '<p>Same-version update</p>')
    await manager.updateDirectory(rwInstalled.id, source)
    expect(active.signal.aborted).toBe(true)
    await expect(manager.readAppWorkbenchScope(rwInstalled.id, 'view', next.url, 'terminalV1')).rejects.toThrow('no longer active')
    expect((await manager.readAppState(rwInstalled.id, 'view')).state.selected).toBe('retained-terminal')
  })

  it('keeps shared device services available for enabled consumers and isolates malformed unrelated installations', async () => {
    const browser = await manager.installDirectory(await makePackage('community-browser', 'browserV1'))
    expect(isWorkbenchDeviceEnabled('browser')).toBe(true)
    expect(isWorkbenchDeviceEnabled('terminal')).toBe(true)
    expect(getBuiltinModuleManager().domainEnabled('terminalV1')).toBe(false)
    expect(getBuiltinModuleManager().read().modules).toEqual({ browser: false, terminal: false, diff: false })
    await manager.setEnabled(browser.id, false)
    expect(isWorkbenchDeviceEnabled('terminal')).toBe(false)
    const source = await makePackage('community-control')
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'community.control',
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { tools: [{ id: 'browser', capability: 'browserAutomationV1', definition: 'browser.json' }] } } },
    }))
    await fs.writeFile(path.join(source, 'browser.json'), JSON.stringify({ name: 'browser', description: 'Shared device consumer', parameters: { type: 'object', properties: {} } }))
    const control = await manager.installDirectory(source)
    expect(isWorkbenchDeviceEnabled('browser')).toBe(true)
    expect(getBuiltinModuleManager().domainEnabled('browserV1')).toBe(false)
    expect(getBuiltinModuleManager().read().modules.browser).toBe(false)
    await manager.uninstall(control.id)
    expect(isWorkbenchDeviceEnabled('browser')).toBe(false)
    await manager.uninstall(browser.id)

    const healthy = await manager.installDirectory(await makePackage('browser', 'browserV1'))
    const damaged = await manager.installDirectory(await makePackage('terminal', 'terminalV1'))
    const registryPath = path.join(storage.root, 'extensions', 'registry.json')
    const stored = JSON.parse(await fs.readFile(registryPath, 'utf8'))
    stored.installations.find((row: { id: string }) => row.id === damaged.id).manifest.schemaVersion = 999
    await fs.writeFile(registryPath, JSON.stringify(stored))
    expect(getBuiltinModuleManager().read().modules).toEqual({ browser: true, terminal: false, diff: false })
    expect(isWorkbenchDeviceEnabled('browser')).toBe(true)
    expect(getBuiltinModuleManager().domainEnabled('terminalV1')).toBe(false)
    expect((await manager.list()).extensions.map((row) => row.id)).toEqual([healthy.id])
  })
})

describe('extension conversation context policy bindings', () => {
  let source: string, directory: string, manager: ExtensionManager, policy: ConversationContextPolicyService

  beforeEach(async () => {
    await fs.mkdir(parent, { recursive: true })
    directory = await fs.mkdtemp(path.join(parent, 'extension-context-'))
    source = path.join(directory, 'source')
    await fs.cp(path.resolve('examples/extensions/context-workbench'), source, { recursive: true })
    storage.root = path.join(directory, 'data')
    manager = new ExtensionManager(path.join(directory, 'extensions'))
    policy = new ConversationContextPolicyService(getDb, () => ({ status: 'known', tokens: 128_000, source: 'provider_metadata' }))
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(directory) !== parent) throw new Error('Unexpected test directory')
    await fs.rm(directory, { recursive: true, force: true })
  })

  const target = (title: string) => ({
    sessionId: createMainOwnedSession({ title, provisional: false }).id,
    selection: { backendType: 'native_agent', apiProvider: 'fixture', model: 'fixture-model' },
  })

  it('keeps two installed app documents bound to separate conversations and enforces read-only and unbound access', async () => {
    const installed = await manager.installDirectory(source)
    const a = target('A'), b = target('B')
    const first = await manager.readAppDocument(installed.id, 'workspace', { instanceId: 'one', contextPolicy: a })
    const second = await manager.readAppDocument(installed.id, 'workspace', { instanceId: 'two', contextPolicy: b })
    expect(first.url).not.toBe(second.url)
    const before = await manager.withAppContextPolicy(installed.id, 'workspace', first.url, false, (bound) => policy.read(bound))
    await manager.withAppContextPolicy(installed.id, 'workspace', first.url, true, (bound) => policy.update({ ...bound, expectedRevision: before.revision, inputBudgetTokens: 48_000 }))
    expect(policy.read(a).inputBudgetTokens).toBe(48_000)
    expect(policy.read(b).inputBudgetTokens).toBeNull()
    manager.closeAppDocument(installed.id, 'workspace', first.url)
    await expect(manager.withAppContextPolicy(installed.id, 'workspace', first.url, true, (bound) => policy.read(bound))).rejects.toThrow('no longer active')
    expect((await manager.withAppContextPolicy(installed.id, 'workspace', second.url, false, (bound) => policy.read(bound))).sessionTitle).toBe('B')

    const unbound = await manager.readAppDocument(installed.id, 'workspace')
    expect(unbound.capabilities).toBeUndefined()
    await expect(manager.withAppContextPolicy(installed.id, 'workspace', unbound.url, true, (bound) => policy.read(bound))).rejects.toThrow('not been granted')

    const readonlySource = path.join(directory, 'readonly')
    await fs.cp(source, readonlySource, { recursive: true })
    const file = path.join(readonlySource, '.hbs/extension.json')
    const roManifest = JSON.parse(await fs.readFile(file, 'utf8'))
    roManifest.id = 'another.context-viewer'
    roManifest.contributes.controls = []
    roManifest.contributes.apps[0].requirements[0].access = 'read'
    await fs.writeFile(file, JSON.stringify(roManifest))
    const readonly = await manager.installDirectory(readonlySource)
    const scope = target('Read only')
    const view = await manager.readAppDocument(readonly.id, 'workspace', { instanceId: 'reader', contextPolicy: scope })
    expect((await manager.withAppContextPolicy(readonly.id, 'workspace', view.url, false, (bound) => policy.read(bound))).scope).toBe('session')
    const mutate = vi.fn((bound) => policy.read(bound))
    await expect(manager.withAppContextPolicy(readonly.id, 'workspace', view.url, true, mutate)).rejects.toThrow('not been granted')
    expect(mutate).not.toHaveBeenCalled()
  })

  it('revokes old documents on disable and update while retaining conversation and app data', async () => {
    const installed = await manager.installDirectory(source)
    const scope = target('Retained')
    const view = await manager.readAppDocument(installed.id, 'workspace', { instanceId: 'editor', contextPolicy: scope })
    const before = policy.read(scope)
    policy.update({ ...scope, expectedRevision: before.revision, inputBudgetTokens: 72_000 })
    await manager.writeAppState(installed.id, 'workspace', { layout: { selected: 'budget' }, future: ['keep'] })
    await manager.setEnabled(installed.id, false)
    expect(manager.matchesAppDocument(view.url, installed.id, 'workspace')).toBe(false)
    await expect(manager.withAppContextPolicy(installed.id, 'workspace', view.url, true, (bound) => policy.read(bound))).rejects.toThrow('disabled')
    await manager.uninstall(installed.id)
    const file = path.join(source, '.hbs/extension.json')
    const nextManifest = JSON.parse(await fs.readFile(file, 'utf8')); nextManifest.version = '0.2.0'
    await fs.writeFile(file, JSON.stringify(nextManifest))
    const reinstalled = await manager.installDirectory(source)
    expect(reinstalled).toMatchObject({ id: installed.id, enabled: false })
    await manager.setEnabled(reinstalled.id, true)
    expect(policy.read(scope).inputBudgetTokens).toBe(72_000)
    expect((await manager.readAppState(installed.id, 'workspace')).state).toEqual({ layout: { selected: 'budget' }, future: ['keep'] })
    const reopened = await manager.readAppDocument(reinstalled.id, 'workspace', { instanceId: 'editor', contextPolicy: scope })
    expect(reopened.url).not.toBe(view.url)
    expect(manager.matchesAppDocument(view.url, installed.id, 'workspace')).toBe(false)
  })
})
